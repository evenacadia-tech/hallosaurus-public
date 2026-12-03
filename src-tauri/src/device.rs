use crate::{
    projects::{self, Project, Record},
    pty,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs,
    io::{Read, Write},
    path::PathBuf,
    sync::{
        mpsc::{sync_channel, SyncSender},
        Arc, Condvar, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::ipc::{Channel, Response};
use uuid::Uuid;

#[cfg(test)]
mod claude_tests;
mod partner;
#[cfg(test)]
mod partner_tests;
#[cfg(test)]
mod tests;
use partner::{Partner, PlanServer};

/// Name shown for the demo key, the first entry of PERSONEN in src/lib/personen.js.
const DEMO_NAME: &str = "Anna";

#[derive(Debug, Serialize)]
pub struct Failure {
    pub code: &'static str,
    pub meldung: String,
    /// The technical reason behind a plain `meldung`, for the console only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}
pub type Result<T> = std::result::Result<T, Failure>;
pub fn error(code: &'static str, msg: &str) -> Failure {
    Failure {
        code,
        meldung: msg.into(),
        detail: None,
    }
}
fn stale() -> Failure {
    error(
        "stale_launch",
        "Diese Terminalsitzung ist nicht mehr aktuell.",
    )
}
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub launch_id: Uuid,
    pub generation: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub launch: Launch,
    pub zustand: &'static str,
    pub projekt: Option<String>,
    pub kanal_bereit: bool,
    pub permission_mode: Option<String>,
    pub hinweis: Option<String>,
    pub hintergrund: Vec<String>,
}

fn background_task_label(task: &Value) -> Option<String> {
    let fields = task.as_object()?;
    let text = |key: &str| {
        fields
            .get(key)?
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    if let Some(command) = text("command") {
        return Some(command.to_owned());
    }
    let kind = match text("type") {
        Some("shell") => "Shell-Aufgabe",
        Some("subagent") => "Teilagent",
        Some("monitor") => "Überwachung",
        Some("workflow") => "Arbeitsablauf",
        Some("teammate") => "Teammitglied",
        Some("cloud session") => "Cloud-Sitzung",
        Some("MCP task") => "MCP-Aufgabe",
        _ => "Hintergrundaufgabe",
    };
    let name = ["name", "tool", "agent_type", "description", "id"]
        .into_iter()
        .find_map(text);
    Some(match name {
        Some(name) => format!("{kind} „{name}“"),
        None => kind.to_owned(),
    })
}
struct Native {
    pid: u32,
    connector_dir: PathBuf,
    seat_file: PathBuf,
    activity_file: Option<PathBuf>,
    job: std::os::windows::io::OwnedHandle,
    console: pty::Console,
    process: Arc<pty::Process>,
    sender: SyncSender<Vec<u8>>,
    _settings: tempfile::NamedTempFile,
}
#[derive(Clone, Copy)]
enum PendingInput {
    PermissionAnswer(u64),
    Escape(u64),
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum ActivityStatus {
    Busy,
    Waiting,
    Idle,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Activity {
    pid: u32,
    session_id: Uuid,
    status: ActivityStatus,
    status_updated_at: u64,
}

struct Live {
    status: Status,
    native: Option<Native>,
    record: Option<Record>,
    sent: u64,
    acknowledged: u64,
    closing: bool,
    finishing: bool,
    output_done: bool,
    ended: bool,
    released: bool,
    own_lease: Option<String>,
    contact_deadline: Option<Instant>,
    reporter_pid: Option<u32>,
    partner: Partner,
    switching: Option<String>,
    pending_input: Option<PendingInput>,
}
pub struct Session {
    key: Option<Arc<str>>,
    plan_server: PlanServer,
    launch: Launch,
    output: Channel<Response>,
    status: Channel<Status>,
    live: Mutex<Live>,
    changed: Condvar,
    dir: PathBuf,
}
impl Session {
    fn report(&self, l: &Live) {
        let mut status = l.status.clone();
        if status.zustand == "unterbrechung" {
            status.hinweis = Some("Stopp angefordert".into());
        }
        if let Some(hint) = l.partner.hint() {
            status.hinweis = Some(hint);
        }
        let _ = self.status.send(status);
    }
    fn idle(l: &Live) -> &'static str {
        if l.status.kanal_bereit {
            "bereit"
        } else {
            "startet"
        }
    }
    // Claude Code 2.1.332 writes an undocumented ~/.claude/sessions/<pid>.json
    // (or CLAUDE_CONFIG_DIR/sessions/<pid>.json). After a permission answer or Esc,
    // status (idle/busy/waiting) and statusUpdatedAt can confirm the outcome if no hook arrives.
    // Missing, unreadable, foreign or unknown records leave the hook state in charge.
    fn activity(l: &Live) -> Option<Activity> {
        let native = l.native.as_ref()?;
        let record = l.record.as_ref()?;
        let row: Activity =
            serde_json::from_slice(&fs::read(native.activity_file.as_ref()?).ok()?).ok()?;
        if row.pid != native.pid || row.session_id != record.session {
            return None;
        }
        Some(row)
    }
    fn input_stamp(l: &Live) -> u64 {
        Self::activity(l)
            .map(|row| row.status_updated_at)
            .unwrap_or_else(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64
            })
    }
    fn refresh_activity(&self, l: &mut Live) -> bool {
        if l.ended || l.closing || l.switching.is_some() {
            return false;
        }
        let Some(input) = l.pending_input else {
            return matches!(l.status.zustand, "arbeitet" | "wartet");
        };
        let baseline = match input {
            PendingInput::PermissionAnswer(t) | PendingInput::Escape(t) => t,
        };
        let activity = Self::activity(l);
        let newer = activity
            .as_ref()
            .filter(|row| row.status_updated_at > baseline);
        let (next, stoppable) = match (input, newer.map(|row| &row.status)) {
            (_, Some(ActivityStatus::Idle)) => (Self::idle(l), false),
            (PendingInput::Escape(_), _) => ("unterbrechung", false),
            (PendingInput::PermissionAnswer(_), Some(ActivityStatus::Busy)) => ("arbeitet", true),
            // A still-visible permission dialog may be processing the submitted decision.
            (PendingInput::PermissionAnswer(_), _) => (
                "wartet",
                !activity
                    .as_ref()
                    .is_some_and(|row| row.status == ActivityStatus::Waiting),
            ),
        };
        if matches!(newer.map(|row| &row.status), Some(ActivityStatus::Idle)) {
            l.partner.terminal_idle();
        }
        if l.status.zustand != next {
            l.status.zustand = next;
            self.report(l);
        }
        stoppable
    }
    pub fn expired(&self) -> bool {
        let mut l = lock(&self.live);
        self.refresh_activity(&mut l);
        if !l.closing && l.contact_deadline.is_some_and(|t| Instant::now() >= t) {
            l.contact_deadline = None;
            l.status.kanal_bereit = false;
            if l.status.zustand == "bereit" {
                l.status.zustand = "startet"
            }
            l.status.hinweis = Some("Kanal ohne Antwort · Terminal prüfen".into());
            self.report(&l);
        }
        l.ended
    }
    pub fn connector(self: &Arc<Self>, row: &Value) -> Option<Value> {
        let mut l = lock(&self.live);
        let record = l.record.as_ref()?;
        if row["launchId"].as_str()?.parse::<Uuid>().ok()? != self.launch.launch_id
            || row["projekt"].as_str()? != record.project
        {
            return None;
        }
        let native = l.native.as_ref()?;
        let folder = dunce::canonicalize(row["folder"].as_str()?).ok()?;
        // The connector reports its repository root, which can be below the registered folder.
        let nested_root = folder.starts_with(&record.folder)
            && folder != native.connector_dir
            && native.connector_dir.starts_with(&folder);
        if folder != record.folder && !nested_root {
            return None;
        }
        let owner = row["sitzung"].as_str()?;
        let owner_pid = owner.strip_prefix("kanal-")?.parse::<u32>().ok()?;
        let reporter = u32::try_from(row["reporterPid"].as_u64()?).ok()?;
        if owner_pid != native.pid
            || l.reporter_pid
                .is_some_and(|bound| bound != reporter && !pty::process_gone(bound))
            || !pty::job_contains(&native.job, reporter)
        {
            return None;
        }
        if row.get("partner").is_some() {
            if l.reporter_pid != Some(reporter) {
                return None;
            }
            return self.partner_event(&mut l, row);
        }
        let ready = row["kanalBereit"].as_bool()?;
        if l.ended {
            return None;
        }
        if ready && !l.closing {
            let data = projects::owner_matches(&native.seat_file, owner);
            if !data {
                return None;
            }
        }
        l.reporter_pid = Some(reporter);
        l.own_lease = Some(owner.to_owned());
        if row["released"] == true && l.closing {
            l.released = true;
            self.changed.notify_all()
        }
        let was_silent = l.contact_deadline.is_none();
        l.contact_deadline = Some(Instant::now() + Duration::from_secs(5));
        let ready = ready && !l.closing;
        if ready != l.status.kanal_bereit || (was_silent && !l.closing) {
            l.status.kanal_bereit = ready;
            l.status.hinweis = if ready {
                None
            } else if was_silent {
                Some("Kanal verbindet …".into())
            } else {
                Some("Verbindung oder Antwortplatz verloren.".into())
            };
            if matches!(l.status.zustand, "bereit" | "startet") {
                l.status.zustand = Self::idle(&l)
            }
            self.report(&l);
        }
        Some(json!({"release":l.closing}))
    }
    pub fn hook(self: &Arc<Self>, event: &Value) -> bool {
        let mut l = lock(&self.live);
        if l.ended {
            return false;
        }
        let Some(record) = l.record.as_ref() else {
            return false;
        };
        let Some(session) = event["session_id"]
            .as_str()
            .and_then(|v| v.parse::<Uuid>().ok())
        else {
            return false;
        };
        let name = event["hook_event_name"].as_str().unwrap_or("");
        if !matches!(
            name,
            "SessionStart"
                | "UserPromptSubmit"
                | "PermissionRequest"
                | "PostToolUse"
                | "PostToolUseFailure"
                | "Stop"
                | "StopFailure"
                | "SessionEnd"
        ) {
            return false;
        }
        let switching = name == "SessionStart"
            && matches!(event["source"].as_str(), Some("clear" | "resume"))
            && l.switching.as_deref() == event["source"].as_str();
        // The active session can change directories. Check the root when adopting a new ID.
        if session != record.session
            && (!switching
                || !event["cwd"]
                    .as_str()
                    .and_then(|v| dunce::canonicalize(v).ok())
                    .is_some_and(|p| p.starts_with(&record.folder)))
        {
            return false;
        }
        let path = event["transcript_path"]
            .as_str()
            .map(PathBuf::from)
            .filter(|p| {
                p.is_absolute()
                    && p.extension().is_some_and(|v| v == "jsonl")
                    && p.file_stem()
                        .and_then(|s| s.to_str())
                        .and_then(|s| s.parse::<Uuid>().ok())
                        == Some(session)
            });
        if switching && path.is_none() {
            return false;
        }
        if let Some(path) = path {
            if record.transcript.as_ref() != Some(&path) || record.session != session {
                let mut next = record.clone();
                next.session = session;
                next.transcript = Some(path);
                if projects::save(&self.dir, &next).is_err() {
                    l.status.hinweis = Some("Sitzung nicht gespeichert".into());
                    self.report(&l);
                    return false;
                }
                l.record = Some(next);
            }
        }
        if let Some(mode) = event["permission_mode"].as_str() {
            l.status.permission_mode = Some(mode.into())
        }
        let next = match name {
            "SessionStart" if switching => {
                l.switching = None;
                l.status.hintergrund.clear();
                Some(Self::idle(&l))
            }
            "UserPromptSubmit" => Some("arbeitet"),
            "PostToolUse" | "PostToolUseFailure"
                if l.status.zustand == "wartet"
                    || matches!(l.pending_input, Some(PendingInput::PermissionAnswer(_))) =>
            {
                Some("arbeitet")
            }
            "PermissionRequest" => Some("wartet"),
            "Stop" => {
                if let Some(tasks) = event["background_tasks"].as_array() {
                    l.status.hintergrund = tasks.iter().filter_map(background_task_label).collect();
                }
                Some(Self::idle(&l))
            }
            "StopFailure" => Some(Self::idle(&l)),
            // Only the process handle signals that this terminal actually ended.
            "SessionEnd" => event["reason"]
                .as_str()
                .filter(|r| matches!(*r, "clear" | "resume"))
                .map(|reason| {
                    l.switching = Some(reason.to_owned());
                    Self::idle(&l)
                }),
            _ => None,
        };
        if matches!(name, "Stop" | "StopFailure" | "SessionEnd") {
            l.partner.terminal_idle();
        }
        if name == "UserPromptSubmit" {
            l.partner.button_used = false;
        }
        if let Some(next) = next {
            l.status.zustand = next;
            l.pending_input = None;
        }
        self.report(&l);
        true
    }
    fn connect_terminal(
        self: &Arc<Self>,
        term: pty::Terminal,
        record: Record,
        connector_dir: PathBuf,
        seat_file: PathBuf,
        settings: tempfile::NamedTempFile,
        service: crate::hooks::Service,
    ) {
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        let mut input = term.input;
        thread::spawn(move || {
            for data in rx {
                if input.write_all(&data).is_err() {
                    break;
                }
            }
        });
        let process = term.process.clone();
        {
            let mut l = lock(&self.live);
            l.status.projekt = Some(record.project.clone());
            l.status.hinweis = Some("Kanal verbindet …".into());
            l.contact_deadline = Some(Instant::now() + Duration::from_secs(20));
            l.record = Some(record);
            l.native = Some(Native {
                pid: term.pid,
                connector_dir,
                activity_file: std::env::var_os("CLAUDE_CONFIG_DIR")
                    .map(PathBuf::from)
                    .or_else(|| projects::home().ok().map(|p| p.join(".claude")))
                    .map(|dir| dir.join("sessions").join(format!("{}.json", term.pid))),
                seat_file,
                job: term.job,
                process: term.process,
                console: term.console,
                sender: tx,
                _settings: settings,
            });
            self.report(&l);
        }
        service.serve(Arc::downgrade(self));
        let reader = self.clone();
        thread::spawn(move || reader.read_output(term.output));
        let session = self.clone();
        thread::spawn(move || {
            let _ = process.wait(u32::MAX);
            session.shutdown(true);
        });
    }
    fn interrupt(&self, l: &mut Live) -> Result<()> {
        if self.refresh_activity(l) {
            let stamp = Session::input_stamp(l);
            l.native
                .as_ref()
                .ok_or_else(stale)?
                .sender
                .try_send(vec![27])
                .map_err(|_| error("input_busy", "Stopp konnte nicht zugestellt werden."))?;
            l.status.zustand = "unterbrechung";
            l.pending_input = Some(PendingInput::Escape(stamp));
            self.report(l)
        }
        Ok(())
    }

    fn read_output(self: Arc<Self>, mut pipe: fs::File) {
        let mut buf = [0; 8192];
        loop {
            let mut l = lock(&self.live);
            while !l.closing && !l.ended && l.sent - l.acknowledged >= 128 * 1024 {
                l = self.changed.wait(l).unwrap_or_else(|e| e.into_inner());
            }
            let credit = (128 * 1024u64).saturating_sub(l.sent - l.acknowledged);
            let limit = if l.closing {
                buf.len()
            } else {
                buf.len().min(credit as usize)
            };
            drop(l);
            let n = match pipe.read(&mut buf[..limit]) {
                Ok(n) if n > 0 => n,
                _ => break,
            };
            let mut l = lock(&self.live);
            if l.ended || (l.closing && l.sent - l.acknowledged + n as u64 > 128 * 1024) {
                continue;
            }
            l.sent += n as u64;
            drop(l);
            if self.output.send(Response::new(buf[..n].to_vec())).is_err() {
                let mut l = lock(&self.live);
                if !l.closing {
                    l.closing = true;
                    let owner = self.clone();
                    thread::spawn(move || owner.shutdown(true));
                }
            }
        }
        lock(&self.live).output_done = true;
        self.changed.notify_all();
    }
    fn shutdown(&self, graceful: bool) {
        let mut l = lock(&self.live);
        if l.ended {
            return;
        }
        if l.finishing {
            drop(
                self.changed
                    .wait_while(l, |state| !state.ended)
                    .unwrap_or_else(|e| e.into_inner()),
            );
            return;
        }
        l.finishing = true;
        l.closing = true;
        self.changed.notify_all();
        if graceful && l.native.is_some() && !l.released {
            l = self
                .changed
                .wait_timeout_while(l, Duration::from_millis(1800), |l| !l.released && !l.ended)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        let native = l.native.take();
        drop(l);
        if let Some(n) = native {
            let console = thread::spawn(move || drop(n.console));
            let _ = n.process.wait(2000);
            drop(n.job);
            drop(n.sender);
            let _ = n.process.wait(u32::MAX);
            let _ = console.join();
            drop(
                self.changed
                    .wait_timeout_while(lock(&self.live), Duration::from_secs(1), |state| {
                        !state.output_done
                    })
                    .unwrap_or_else(|e| e.into_inner()),
            );
        }
        let mut l = lock(&self.live);
        l.status.kanal_bereit = false;
        l.status.zustand = "aus";
        l.ended = true;
        self.report(&l);
        self.changed.notify_all();
    }
}

#[derive(Default, PartialEq)]
enum Access {
    #[default]
    SignedOut,
    Demo,
    Human(String),
}
impl Access {
    fn person(&self) -> Result<&str> {
        match self {
            Self::Human(name) => Ok(name),
            Self::Demo => Err(error(
                "demo",
                "Im Vorführzugang läuft kein Claude. Persönlich anmelden.",
            )),
            Self::SignedOut => Err(error(
                "not_authorized",
                "Bitte mit dem persönlichen Schlüssel anmelden.",
            )),
        }
    }
}

#[derive(Default)]
struct Selection {
    access: Access,
    key: Option<Arc<str>>,
    generation: u64,
    active: Option<Arc<Session>>,
    retiring: Vec<Arc<Session>>,
    page: u64,
}
pub struct Controller {
    plan_server: PlanServer,
    dir: PathBuf,
    gate: Mutex<()>,
    selection: Mutex<Selection>,
    /// The probe app (identifier de.hallosaurus.probe) runs beside the real app and shares
    /// ~/.claude.json and ~/.hallosaurus/ with it. It never lists projects, opens the folder
    /// dialog or starts a Claude.
    probe: bool,
}
impl Controller {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            plan_server: PlanServer::default(),
            gate: Mutex::new(()),
            selection: Mutex::default(),
            probe: false,
        }
    }
    pub fn with_probe(mut self, probe: bool) -> Self {
        self.probe = probe;
        self
    }
    /// The first check of every command that could reach the project list, the folder dialog
    /// or a Claude start, so the probe app stops before any of them.
    fn unlocked(&self) -> Result<()> {
        if self.probe {
            return Err(error(
                "probe",
                "In der Probe-App startet kein Claude. Projekte und Claude laufen in der echten App.",
            ));
        }
        Ok(())
    }
    /// Gate of the folder dialog in commands::pick_folder: the person who may pick a folder.
    pub fn folder_picker(&self) -> Result<String> {
        self.unlocked()?;
        self.person()
    }
    pub fn page(&self) -> u64 {
        lock(&self.selection).page
    }
    pub fn authorize(&self, page: u64, key: String) -> Result<Value> {
        let _op = lock(&self.gate);
        self.finish_retired();
        let verified = if key.is_empty() {
            Err(error("not_authorized", "Persönlicher Schlüssel fehlt."))
        } else if key == "123" {
            Ok(None)
        } else {
            projects::identity(&key).and_then(|w| {
                if w.art == "mensch" {
                    Ok(Some(w.name))
                } else {
                    Err(error(
                        "not_authorized",
                        "Persönlicher Schlüssel eines Menschen erforderlich.",
                    ))
                }
            })
        };
        let next = match &verified {
            Ok(Some(name)) => Access::Human(name.clone()),
            Ok(None) => Access::Demo,
            Err(_) => Access::SignedOut,
        };
        let mut state = lock(&self.selection);
        if state.page != page {
            return Err(stale());
        }
        let next_key = matches!(next, Access::Human(_)).then(|| Arc::from(key));
        let changed = state.access != next || state.key != next_key;
        state.key = next_key;
        if changed {
            let old = state.active.take();
            state.access = next;
            drop(state);
            if let Some(s) = old {
                s.shutdown(true)
            }
        }
        verified.map(|name| json!({"demo":name.is_none(),"name":name.as_deref().unwrap_or(DEMO_NAME)}))
    }
    pub fn person(&self) -> Result<String> {
        lock(&self.selection).access.person().map(str::to_owned)
    }
    pub fn suggestions(&self) -> Result<Vec<Project>> {
        self.unlocked()?;
        let who = self.person()?;
        let mut list = projects::list()?;
        let saved = projects::records(&self.dir)?;
        list.sort_by_key(|p| {
            !saved
                .iter()
                .any(|r| r.person == who && r.folder == p.pfad && r.project == p.projekt)
        });
        Ok(list)
    }
    pub fn check_folder(&self, id: &str) -> Result<()> {
        self.unlocked()?;
        let person = self.person()?;
        let project = projects::find(id)?;
        let active = lock(&self.selection).active.clone();
        let lease = active.and_then(|s| {
            let l = lock(&s.live);
            if !l.ended && l.status.projekt.as_ref() == Some(&project.projekt) {
                l.own_lease.clone()
            } else {
                None
            }
        });
        projects::check(&project, &person, lease.as_deref())
    }
    pub fn attach(&self, output: Channel<Response>, status: Channel<Status>) -> Result<Launch> {
        self.unlocked()?;
        let _op = lock(&self.gate);
        self.finish_retired();
        let mut state = lock(&self.selection);
        state.access.person()?;
        if state.active.as_ref().is_some_and(|s| !lock(&s.live).ended) {
            return Err(error(
                "session_busy",
                "Zuerst die aktuelle Sitzung schließen.",
            ));
        }
        state.generation += 1;
        let launch = Launch {
            launch_id: Uuid::new_v4(),
            generation: state.generation,
        };
        let initial = Status {
            launch,
            zustand: "startet",
            projekt: None,
            kanal_bereit: false,
            permission_mode: None,
            hinweis: None,
            hintergrund: Vec::new(),
        };
        state.active = Some(Arc::new(Session {
            key: state.key.clone(),
            plan_server: self.plan_server.clone(),
            launch,
            output,
            status,
            dir: self.dir.clone(),
            changed: Condvar::new(),
            live: Mutex::new(Live {
                status: initial,
                native: None,
                record: None,
                sent: 0,
                acknowledged: 0,
                closing: false,
                finishing: false,
                output_done: false,
                ended: false,
                released: false,
                own_lease: None,
                contact_deadline: None,
                reporter_pid: None,
                partner: Partner::default(),
                switching: None,
                pending_input: None,
            }),
        }));
        Ok(launch)
    }
    fn session(&self, id: Launch) -> Result<Arc<Session>> {
        let state = lock(&self.selection);
        state.access.person()?;
        state
            .active
            .as_ref()
            .filter(|s| s.launch == id)
            .cloned()
            .ok_or_else(stale)
    }
    pub fn start(&self, id: Launch, folder: &str, cols: u16, rows: u16) -> Result<()> {
        self.unlocked()?;
        let _op = lock(&self.gate);
        let s = self.session(id)?;
        {
            let l = lock(&s.live);
            if l.ended || l.closing {
                return Err(stale());
            }
            if l.native.is_some() {
                return Err(error("session_busy", "Sitzung läuft bereits."));
            }
        }
        let result = self.launch(&s, folder, cols, rows);
        if let Err(ref e) = result {
            lock(&s.live).status.hinweis = Some(e.meldung.clone());
            s.shutdown(false)
        }
        result
    }
    fn launch(&self, s: &Arc<Session>, folder: &str, cols: u16, rows: u16) -> Result<()> {
        let person = self.person()?;
        let p = projects::find(folder)?;
        projects::check(&p, &person, None)?;
        let exe = projects::executable()?;
        projects::auth(&exe, &p.pfad)?;
        let previous = projects::records(&self.dir)?
            .into_iter()
            .find(|r| r.person == person && r.folder == p.pfad && r.project == p.projekt);
        let mut resume = false;
        if let Some(r) = &previous {
            resume = r.transcript.as_ref().is_some_and(|f| f.is_file())
                || projects::transcript_exists(r)
                || !projects::missing_conversation(&exe, r)?;
        }
        let record = previous.filter(|_| resume).unwrap_or_else(|| Record {
            person: person.clone(),
            project: p.projekt.clone(),
            folder: p.pfad.clone(),
            session: Uuid::new_v4(),
            transcript: None,
        });
        let service = crate::hooks::Service::bind()?;
        fs::create_dir_all(&self.dir).map_err(|_| error("storage", "App-Ordner fehlt."))?;
        let settings = service.settings(&self.dir)?;
        let mut args: Vec<OsString> = Vec::new();
        let role = p.role_file(&person);
        if let Some(path) = &role {
            args.push("--append-system-prompt-file".into());
            args.push(path.into())
        }
        args.extend(
            [
                "--model",
                "opus",
                "--effort",
                "xhigh",
                "--permission-mode",
                "auto",
                "--settings",
            ]
            .map(Into::into),
        );
        args.push(settings.path().into());
        args.extend([
            "--dangerously-load-development-channels".into(),
            format!("server:{}", p.server()).into(),
            if resume { "--resume" } else { "--session-id" }.into(),
            record.session.to_string().into(),
        ]);
        if role.is_some() && !resume {
            args.extend(["--", "Start der Live-Sitzung"].map(Into::into))
        }
        let mut env = service.environment(s.launch.launch_id);
        env.push(("HALLO_GENERATION".into(), s.launch.generation.to_string()));
        self.session(s.launch)?;
        projects::save(&self.dir, &record)?;
        projects::seat(&p, None)?;
        let term = pty::spawn(&exe, &args, &p.pfad, &env, cols, rows).map_err(|e| {
            error(
                "spawn",
                &format!("Claude-Terminal konnte nicht starten: {e}"),
            )
        })?;
        s.connect_terminal(
            term,
            record,
            p.connector().to_owned(),
            p.seat_file()?,
            settings,
            service,
        );
        Ok(())
    }
    pub fn write(&self, id: Launch, data: String) -> Result<()> {
        if data.len() > 1024 * 1024 {
            return Err(error("input", "Einfügetext ist zu groß."));
        }
        let s = self.session(id)?;
        let mut l = lock(&s.live);
        if l.closing {
            return Err(stale());
        }
        let escape = data == "\x1b";
        let decision = l.status.zustand == "wartet"
            && (escape
                || data.starts_with("\x1b[<")
                || data.starts_with("\x1b[M")
                || data.contains('\r')
                || data.contains('\n')
                || matches!(data.as_str(), "1" | "2" | "3" | "y" | "n"));
        let input = if escape && matches!(l.status.zustand, "arbeitet" | "wartet") {
            Some(PendingInput::Escape(Session::input_stamp(&l)))
        } else if decision {
            Some(PendingInput::PermissionAnswer(Session::input_stamp(&l)))
        } else {
            None
        };
        l.native
            .as_ref()
            .ok_or_else(stale)?
            .sender
            .try_send(data.into_bytes())
            .map_err(|_| error("input_busy", "Die Terminaleingabe ist belegt."))?;
        if let Some(input) = input {
            l.pending_input = Some(input);
            if matches!(input, PendingInput::Escape(_)) {
                l.status.zustand = "unterbrechung";
                s.report(&l);
            }
        }
        Ok(())
    }
    pub fn resize(&self, id: Launch, cols: u16, rows: u16) -> Result<()> {
        let s = self.session(id)?;
        let l = lock(&s.live);
        l.native
            .as_ref()
            .ok_or_else(stale)?
            .console
            .resize(cols, rows)
            .map_err(|_| error("size", "Ungültige Terminalgröße."))
    }
    pub fn ack(&self, id: Launch, total: u64) -> Result<()> {
        let s = self.session(id)?;
        let mut l = lock(&s.live);
        if l.ended {
            return Err(stale());
        }
        if total > l.sent {
            return Err(error("ack", "Mehr Bytes bestätigt als gesendet."));
        }
        l.acknowledged = l.acknowledged.max(total);
        s.changed.notify_all();
        Ok(())
    }
    pub fn stop(&self, id: Launch) -> Result<()> {
        let s = self.session(id)?;
        let mut l = lock(&s.live);
        if l.ended || l.closing {
            return Err(stale());
        }
        let interrupted = s.interrupt(&mut l);
        s.stop_partner(&mut l);
        interrupted
    }
    pub fn close(&self, id: Launch) -> Result<()> {
        let _op = lock(&self.gate);
        self.session(id)?.shutdown(true);
        Ok(())
    }
    fn finish_retired(&self) {
        let retired = std::mem::take(&mut lock(&self.selection).retiring);
        for session in retired {
            session.shutdown(true);
        }
    }
    pub fn shutdown_async(self: &Arc<Self>, done: impl FnOnce() + Send + 'static) {
        {
            let mut selection = lock(&self.selection);
            selection.page += 1;
            selection.access = Access::SignedOut;
            selection.key = None;
            if let Some(old) = selection.active.take() {
                selection.retiring.push(old);
            }
        }
        let controller = self.clone();
        thread::spawn(move || {
            let guard = lock(&controller.gate);
            controller.finish_retired();
            drop(guard);
            done();
        });
    }
}
