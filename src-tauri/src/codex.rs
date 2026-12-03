//! Codex bridge (part A; docs/anrufe.md, 7a and 7b):
//! `codex app-server --stdio` of codex-cli 0.172.0 as a child in a job object that ends with the
//! app, spoken to line by line in its JSON-RPC dialect. The WebView owns the WebRTC peer; this
//! bridge only hands over the SDP offer and answer and forwards the Codex side's own events.
//!
//! What the child never gets: the developer's Codex profile, API keys or bearer overrides from
//! the environment, active MCP servers, a project folder (stage 2 works in an empty
//! scratch folder), write access (sandbox read-only, approvals never) or a login or logout.
//! Transcripts of the humans (role other than "assistant") stop here and never reach the
//! WebView. Nothing here logs tokens, account data, SDP or spoken text.
use crate::device::{error, Controller, Failure, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    io::{self, BufRead, BufReader, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT, GetFileInformationByHandle};

/// The only Codex version the bridge talks to.
pub const CODEX_VERSION: &str = "codex-cli 0.172.0";
const CODEX_ANMELDEBEFEHL: &str = "node scripts/codex-hallosaurus-anmelden.mjs";
const CODEX_FLAGS: [&str; 6] = ["-c", "features.apps=false", "-c", "features.plugins=false", "-c", r#"cli_auth_credentials_store="file""#];
/// The one event the bridge sends to the WebView, with `art` sdp, gestartet, transkript, turn,
/// fehler or ende.
pub const EREIGNIS: &str = "codex-ereignis";
/// The channel ids of this installation, as in hallo_kanaele() (datenbank.sql).
const KANAELE: &[&str] = &["projekt-a", "projekt-b"];
const ANTWORT_FRIST: Duration = Duration::from_secs(20);
const STOPP_FRIST: Duration = Duration::from_secs(2);
/// windows/worldWritableWarning names no thread; it stops Codex all the same.
const WARNUNG_ORDNER: &str = "Windows meldet Ordner, in die jeder schreiben darf. Aus Sicherheitsgründen startet Codex so nicht. Bitte lass die Ordnerrechte prüfen.";
const NICHT_GEFUNDEN: &str = "Codex wurde auf diesem PC nicht gefunden. Bitte installiere Codex in Version 0.172.0 und starte Hallosaurus neu.";
const EINSTELLUNGEN: &str = "In deinen Codex-Einstellungen ist ein eigener Server, Anbieter oder eine eigene Sprachanweisung eingetragen. Für Gespräche braucht Hallosaurus die Standardeinstellungen mit ChatGPT.";
const NICHT_BEREIT: &str = "Die Codex-Sitzung ist nicht bereit. Hol Codex bitte über „Codex holen“ wieder dazu.";
const NUR_LESEN: &str = "Codex startet nicht im sicheren Nur-Lesen-Modus. Bitte prüfe deine Codex-Einstellungen und versuch es noch einmal.";
const VORBEREITEN: &str = "Die Sprachverbindung zu Codex konnte nicht vorbereitet werden. Bitte versuch es noch einmal.";
const KONTINGENT: &str = "Dein Codex-Kontingent ist gerade aufgebraucht. Bitte versuch es später noch einmal.";
const VERBINDUNGSFEHLER: &str = "Codex meldet einen Verbindungsfehler. Hol Codex bitte über „Codex holen“ wieder dazu.";

/// A plain text for a person, the technical reason in `detail`.
fn mit_detail(code: &'static str, meldung: &str, detail: String) -> Failure {
    let mut fehler = error(code, meldung);
    fehler.detail = Some(detail.chars().take(600).collect());
    fehler
}

/// Whether an error of Codex speaks of an exhausted quota or a 429, in its code, data or words.
pub fn kontingent(text: &str) -> bool {
    let text = text.to_lowercase();
    ["429", "too many requests", "rate limit", "rate_limit", "ratelimit", "usage limit", "usagelimit", "quota", "spendlimit", "sessionbudget"]
        .iter()
        .any(|zeichen| text.contains(zeichen))
}

/// A failed request as a person reads it; the method and Codex' own words go to `detail`.
fn antwort_fehler(method: &str, roh: &str) -> Failure {
    if kontingent(roh) {
        mit_detail("codex_kontingent", KONTINGENT, format!("{method}: {roh}"))
    } else {
        mit_detail("codex_antwort", VERBINDUNGSFEHLER, format!("{method}: {roh}"))
    }
}

/// Stage 2 gives Codex no file or command work: the voice only talks.
pub const ANWEISUNG_STUFE2: &str = "Hallosaurus-Regel für diese Probe: Lies keine Dateien, führe keine Befehle und keine Werkzeuge aus, schreibe nichts. Sprich nur.";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

// Keep this allowlist in step with the Node bridge.
const SYSTEMVARIABLEN: &[&str] = &[
    "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "PATH", "PATHEXT", "COMSPEC", "TEMP", "TMP",
    "USERPROFILE", "LOCALAPPDATA", "APPDATA", "HOMEDRIVE", "HOMEPATH", "PROGRAMDATA",
    "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "PUBLIC",
    "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432",
];

pub fn verboten(name: &OsStr) -> bool {
    !SYSTEMVARIABLEN.contains(&name.to_string_lossy().to_ascii_uppercase().as_str())
}

pub fn umgebung(geerbt: impl Iterator<Item = (OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let mut env = HashMap::new();
    for (name, wert) in geerbt.filter(|(name, _)| !verboten(name)) {
        env.entry(name.to_ascii_uppercase()).or_insert(wert);
    }
    env.into_iter().collect()
}

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

fn gleicher_windows_pfad(a: &Path, b: &Path) -> bool {
    dunce::simplified(a).to_string_lossy().eq_ignore_ascii_case(&dunce::simplified(b).to_string_lossy())
}

/// Same directory as the automatic proof, so both can use the one Hallosaurus sign-in.
fn codex_home(lokal: &Path) -> Result<PathBuf> {
    let fehlgeschlagen = || error("codex_ordner", "Der Codex-Ordner für Hallosaurus konnte nicht eingerichtet werden. Bitte prüfe den lokalen App-Datenordner.");
    let pruefe_ordner = |pfad: &Path| -> Result<()> {
        let daten = std::fs::symlink_metadata(pfad).map_err(|_| fehlgeschlagen())?;
        if !daten.is_dir() || daten.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(fehlgeschlagen());
        }
        let wirklich = dunce::canonicalize(pfad).map_err(|_| fehlgeschlagen())?;
        if !gleicher_windows_pfad(pfad, &wirklich) {
            return Err(fehlgeschlagen());
        }
        Ok(())
    };
    pruefe_ordner(lokal)?;
    if let Some(benutzer) = std::env::var_os("USERPROFILE") {
        let entwicklung = PathBuf::from(benutzer).join(".codex");
        let ziel = lokal.join("Hallosaurus").join("codex");
        let innerhalb = |profil: &Path| ziel.ancestors().any(|pfad| gleicher_windows_pfad(profil, pfad));
        if innerhalb(&entwicklung) {
            return Err(fehlgeschlagen());
        }
        match dunce::canonicalize(&entwicklung) {
            Ok(profil) if innerhalb(&profil) => return Err(fehlgeschlagen()),
            Err(fehler) if fehler.kind() != io::ErrorKind::NotFound => return Err(fehlgeschlagen()),
            _ => {}
        }
    }
    let mut ordner = lokal.to_path_buf();
    for teil in ["Hallosaurus", "codex"] {
        ordner.push(teil);
        if let Err(fehler) = std::fs::create_dir(&ordner) {
            if fehler.kind() != io::ErrorKind::AlreadyExists {
                return Err(fehlgeschlagen());
            }
        }
        pruefe_ordner(&ordner)?;
    }
    profil_dateien_pruefen(&ordner)?;
    Ok(ordner)
}

fn profil_umgebung(home: &Path, geerbt: impl Iterator<Item = (OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let mut env = umgebung(geerbt);
    env.push(("CODEX_HOME".into(), home.as_os_str().to_owned()));
    env
}

fn profil_dateien_pruefen(home: &Path) -> Result<()> {
    if !matches!(std::fs::symlink_metadata(home.join("config.toml")), Err(fehler) if fehler.kind() == io::ErrorKind::NotFound) {
        return Err(error("codex_config", "Der eigene Codex-Ordner für Hallosaurus muss ohne Einstellungsdatei auskommen. Bitte prüfe, woher die Datei config.toml dort stammt."));
    }
    let fehlgeschlagen = || error("codex_ordner", "Die Anmeldedatei im eigenen Codex-Ordner konnte nicht sicher geprüft werden. Bitte prüfe den Ordner.");
    let pfad = home.join("auth.json");
    let daten = match std::fs::symlink_metadata(&pfad) {
        Ok(daten) => daten,
        Err(fehler) if fehler.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(fehlgeschlagen()),
    };
    if !daten.is_file() || daten.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(fehlgeschlagen());
    }
    // Metadata-only handle. Do not follow a reparse point or read the token file.
    let datei = std::fs::OpenOptions::new().access_mode(0).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&pfad).map_err(|_| fehlgeschlagen())?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let ok = unsafe { GetFileInformationByHandle(datei.as_raw_handle(), &mut info) } != 0;
    if !ok || info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(fehlgeschlagen());
    }
    Ok(())
}

fn codex_argumente(env: &[(OsString, OsString)]) -> Vec<String> {
    let mut args = Vec::from(CODEX_FLAGS.map(str::to_owned));
    if let Some((_, home)) = env.iter().find(|(name, _)| name == "CODEX_HOME") {
        let pfad = json!(home.to_string_lossy());
        for schluessel in ["sqlite_home", "log_dir"] {
            args.extend(["-c".into(), format!("{schluessel}={pfad}")]);
        }
    }
    args
}

/// The program that becomes the app server: in a debug build the package from package.json run
/// by node, in the built probe a codex.exe from PATH.
#[derive(Clone, Debug)]
pub struct Programm {
    pub exe: PathBuf,
    pub vorweg: Vec<OsString>,
}
impl Programm {
    fn befehl(&self, args: &[&str]) -> Command {
        let mut befehl = Command::new(&self.exe);
        befehl.args(&self.vorweg).args(args);
        befehl
    }
    /// Runs `--version` once with the cleaned environment; anything but exactly 0.172.0 stops.
    /// Runs in a job object of its own, so a hanging `--version` and everything it started end
    /// with the deadline.
    pub fn version_pruefen(&self, env: Vec<(OsString, OsString)>, frist: Duration) -> Result<()> {
        let mut argumente = codex_argumente(&env);
        argumente.push("--version".into());
        let argumente: Vec<&str> = argumente.iter().map(String::as_str).collect();
        let mut befehl = self.befehl(&argumente);
        befehl
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let mut kind = befehl.spawn().map_err(|_| error("codex_fehlt", NICHT_GEFUNDEN))?;
        let job = match job_fuer(&kind).and_then(|job| fortsetzen(kind.id()).map(|_| job)) {
            Ok(job) => job,
            Err(_) => {
                let _ = kind.kill();
                let _ = kind.wait();
                return Err(mit_detail("codex_start", "Codex konnte nicht sicher gestartet werden. Starte Hallosaurus bitte neu und versuch es noch einmal.", "Job-Objekt beim Versionstest".into()));
            }
        };
        let mut stdout = kind.stdout.take();
        let (fertig, ergebnis) = mpsc::channel();
        thread::spawn(move || {
            let mut text = String::new();
            if let Some(stdout) = stdout.as_mut() {
                let _ = io::Read::read_to_string(stdout, &mut text);
            }
            let _ = fertig.send(text);
        });
        let gelesen = ergebnis.recv_timeout(frist);
        // Closing the job ends the process tree (KILL_ON_JOB_CLOSE), also after a timeout.
        drop(job);
        let _ = kind.wait();
        let version = gelesen
            .map_err(|_| mit_detail("codex_version", "Codex antwortet beim Versionstest nicht. Bitte starte Hallosaurus neu und versuch es noch einmal.", "codex --version ohne Antwort".into()))?
            .trim()
            .to_owned();
        if version != CODEX_VERSION {
            return Err(error(
                "codex_version",
                &format!(
                    "Auf diesem PC ist {} installiert. Diese Probe braucht Codex 0.172.0. Bitte installiere diese Version und starte Hallosaurus neu.",
                    if version.is_empty() { "eine unbekannte Codex-Version".to_owned() } else { format!("Codex {}", version.trim_start_matches("codex-cli ")) }
                ),
            ));
        }
        Ok(())
    }
}

fn im_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|ordner| ordner.join(name))
        .find(|pfad| pfad.is_file())
}

pub fn programm_finden() -> Result<Programm> {
    let programm = if cfg!(debug_assertions) {
        let paket = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("node_modules/@openai/codex/bin/codex.js");
        let node = im_path("node.exe")
            .ok_or_else(|| mit_detail("codex_fehlt", NICHT_GEFUNDEN, "node.exe fehlt im Suchpfad".into()))?;
        if !paket.is_file() {
            return Err(mit_detail("codex_fehlt", NICHT_GEFUNDEN, "node_modules/@openai/codex fehlt; npm install".into()));
        }
        Programm { exe: node, vorweg: vec![paket.into_os_string()] }
    } else {
        let exe = im_path("codex.exe").ok_or_else(|| {
            mit_detail("codex_fehlt", NICHT_GEFUNDEN, format!("kein codex.exe im Suchpfad, gebraucht {CODEX_VERSION}"))
        })?;
        Programm { exe: dunce::canonicalize(&exe).unwrap_or(exe), vorweg: Vec::new() }
    };
    Ok(programm)
}

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;

/// A job object that kills its processes when the bridge drops it, like pty.rs.
fn job_fuer(kind: &Child) -> io::Result<OwnedHandle> {
    use windows_sys::Win32::System::JobObjects::*;
    unsafe {
        let roh = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if roh.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(roh);
        let mut grenzen = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        grenzen.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            roh,
            JobObjectExtendedLimitInformation,
            &grenzen as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&grenzen) as u32,
        ) == 0
            || AssignProcessToJobObject(roh, kind.as_raw_handle()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

/// The child starts suspended, so it can spawn nothing before it sits in the job.
fn fortsetzen(pid: u32) -> io::Result<()> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD},
            Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
        },
    };
    unsafe {
        let bild = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if bild == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut eintrag: THREADENTRY32 = std::mem::zeroed();
        eintrag.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut weiter = Thread32First(bild, &mut eintrag) != 0;
        let mut gefunden = 0;
        while weiter {
            if eintrag.th32OwnerProcessID == pid {
                let faden = OpenThread(THREAD_SUSPEND_RESUME, 0, eintrag.th32ThreadID);
                if !faden.is_null() {
                    ResumeThread(faden);
                    CloseHandle(faden);
                    gefunden += 1;
                }
            }
            weiter = Thread32Next(bild, &mut eintrag) != 0;
        }
        CloseHandle(bild);
        if gefunden == 0 {
            return Err(io::Error::other("Codex-Prozess ohne Faden"));
        }
    }
    Ok(())
}

pub type Senden = Arc<dyn Fn(Value) + Send + Sync>;

/// How long `codex --version` may take.
pub const VERSION_FRIST: Duration = Duration::from_secs(15);
/// Numbers the native sessions; every event carries its session's number, so the WebView never
/// lets an event of an ended session touch a newer one.
static SITZUNGEN: AtomicU64 = AtomicU64::new(0);
/// Stage 2 hands Codex no work: every turn is interrupted the moment it starts, before it can read
/// beyond its empty folder.
const STUFE2_OHNE_TURNS: bool = true;
type Antwort = std::result::Result<Value, String>;
type Offen = HashMap<u64, mpsc::Sender<Antwort>>;

/// One running app server.
pub struct Sitzung {
    kind: Mutex<Option<Child>>,
    /// The own child's PID; the tests check with it that a stop really ended the process.
    #[cfg_attr(not(test), allow(dead_code))]
    pub pid: u32,
    pub nummer: u64,
    job: Mutex<Option<OwnedHandle>>,
    stdin: Mutex<Option<ChildStdin>>,
    offen: Mutex<Offen>,
    naechste: AtomicU64,
    thread: Mutex<Option<String>>,
    turn: Mutex<Option<String>>,
    stimmen: Mutex<Vec<String>>,
    warnung: Mutex<Option<&'static str>>,
}

impl Sitzung {
    pub fn starten(
        programm: &Programm,
        cwd: &Path,
        env: Vec<(OsString, OsString)>,
        senden: Senden,
    ) -> Result<Arc<Self>> {
        let mut args = vec!["app-server".to_owned()];
        args.extend(codex_argumente(&env));
        args.push("--stdio".into());
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let mut befehl = programm.befehl(&args);
        befehl
            .env_clear()
            .envs(env)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let mut kind = befehl
            .spawn()
            .map_err(|_| error("codex_fehlt", "Codex konnte nicht gestartet werden. Bitte versuch es gleich noch einmal."))?;
        let pid = kind.id();
        let job = match job_fuer(&kind).and_then(|job| fortsetzen(pid).map(|_| job)) {
            Ok(job) => job,
            Err(_) => {
                let _ = kind.kill();
                return Err(mit_detail("codex_start", "Codex konnte nicht sicher gestartet werden. Starte Hallosaurus bitte neu und versuch es noch einmal.", "Job-Objekt".into()));
            }
        };
        let stdin = kind.stdin.take();
        let stdout = kind.stdout.take();
        let nummer = SITZUNGEN.fetch_add(1, Ordering::SeqCst) + 1;
        let senden: Senden = Arc::new(move |mut wert: Value| {
            if let Some(felder) = wert.as_object_mut() {
                felder.insert("sitzung".into(), json!(nummer));
            }
            senden(wert)
        });
        let sitzung = Arc::new(Self {
            kind: Mutex::new(Some(kind)),
            pid,
            nummer,
            job: Mutex::new(Some(job)),
            stdin: Mutex::new(stdin),
            offen: Mutex::new(HashMap::new()),
            naechste: AtomicU64::new(1),
            thread: Mutex::new(None),
            turn: Mutex::new(None),
            stimmen: Mutex::new(Vec::new()),
            warnung: Mutex::new(None),
        });
        if let Some(stdout) = stdout {
            let leser = sitzung.clone();
            thread::spawn(move || leser.lesen(stdout, senden));
        }
        Ok(sitzung)
    }

    fn schreiben(&self, nachricht: &Value) -> Result<()> {
        let mut stdin = lock(&self.stdin);
        let stdin = stdin
            .as_mut()
            .ok_or_else(|| error("codex_aus", "Codex läuft nicht mehr."))?;
        let mut zeile = serde_json::to_vec(nachricht).map_err(|_| error("internal", "JSON"))?;
        zeile.push(b'\n');
        stdin
            .write_all(&zeile)
            .and_then(|_| stdin.flush())
            .map_err(|_| error("codex_aus", "Codex läuft nicht mehr."))
    }

    pub fn anfrage(&self, method: &str, params: Value, frist: Duration) -> Result<Value> {
        let (id, empfang) = self.anfrage_starten(method, params)?;
        self.anfrage_abwarten(method, id, empfang, frist)
    }

    fn anfrage_starten(&self, method: &str, params: Value) -> Result<(u64, mpsc::Receiver<Antwort>)> {
        let id = self.naechste.fetch_add(1, Ordering::SeqCst);
        let (sender, empfang) = mpsc::channel();
        lock(&self.offen).insert(id, sender);
        if let Err(e) = self.schreiben(&json!({"id": id, "method": method, "params": params})) {
            lock(&self.offen).remove(&id);
            return Err(e);
        }
        Ok((id, empfang))
    }

    fn anfrage_abwarten(&self, method: &str, id: u64, empfang: mpsc::Receiver<Antwort>, frist: Duration) -> Result<Value> {
        match empfang.recv_timeout(frist) {
            Ok(Ok(wert)) => Ok(wert),
            Ok(Err(roh)) => Err(antwort_fehler(method, &roh)),
            Err(_) => {
                lock(&self.offen).remove(&id);
                Err(mit_detail("codex_antwort", "Codex antwortet gerade nicht. Bitte versuch es in einem Moment noch einmal.", format!("keine Antwort auf {method}")))
            }
        }
    }

    fn mitteilen(&self, method: &str) -> Result<()> {
        self.schreiben(&json!({"method": method}))
    }

    pub fn thread_id(&self) -> Option<String> {
        lock(&self.thread).clone()
    }
    pub fn turn_id(&self) -> Option<String> {
        lock(&self.turn).clone()
    }

    /// Reads the app server's output. Answers go to their request; notifications only when they
    /// belong to the bridge's own thread, and transcripts only with role "assistant".
    fn lesen(self: Arc<Self>, stdout: impl io::Read, senden: Senden) {
        let mut leser = BufReader::new(stdout);
        let mut zeile = Vec::new();
        loop {
            zeile.clear();
            match leser.read_until(b'\n', &mut zeile) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let Ok(nachricht) = serde_json::from_slice::<Value>(&zeile) else {
                continue;
            };
            if let Some(id) = nachricht.get("id").and_then(Value::as_u64) {
                if nachricht.get("method").is_none() {
                    if let Some(sender) = lock(&self.offen).remove(&id) {
                        let antwort = match nachricht.get("error") {
                            Some(fehler) => Err(fehler.to_string().chars().take(600).collect()),
                            None => Ok(nachricht.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = sender.send(antwort);
                    }
                    continue;
                }
            }
            let Some(method) = nachricht.get("method").and_then(Value::as_str) else {
                continue;
            };
            let params = nachricht.get("params").cloned().unwrap_or(Value::Null);
            if method == "windows/worldWritableWarning" {
                *lock(&self.warnung) = Some(WARNUNG_ORDNER);
                senden(json!({"art": "fehler", "meldung": WARNUNG_ORDNER}));
                continue;
            }
            if let Some(ereignis) = self.ereignis(method, &params) {
                senden(ereignis);
            }
        }
        // The app server ended: every waiting request fails, the WebView learns it.
        lock(&self.offen).clear();
        lock(&self.stdin).take();
        senden(json!({"art": "ende", "grund": "prozess"}));
    }

    /// What reaches the WebView from one notification, or nothing.
    pub fn ereignis(&self, method: &str, params: &Value) -> Option<Value> {
        let eigen = self.thread_id()?;
        if params.get("threadId").and_then(Value::as_str) != Some(eigen.as_str()) {
            return None;
        }
        let text = |feld: &str| params.get(feld).and_then(Value::as_str).unwrap_or("").to_owned();
        match method {
            "thread/realtime/started" => Some(json!({"art": "gestartet"})),
            "thread/realtime/sdp" => Some(json!({"art": "sdp", "sdp": text("sdp")})),
            "thread/realtime/transcript/delta" | "thread/realtime/transcript/done" => {
                if params.get("role").and_then(Value::as_str) != Some("assistant") {
                    return None;
                }
                let fertig = method.ends_with("done");
                Some(json!({
                    "art": "transkript", "fertig": fertig, "turn": self.turn_id(),
                    "text": if fertig { text("text") } else { text("delta") },
                }))
            }
            "turn/started" | "turn/completed" => {
                let id = params.pointer("/turn/id").and_then(Value::as_str)?.to_owned();
                let laeuft = method == "turn/started";
                let mut turn = lock(&self.turn);
                if laeuft {
                    *turn = Some(id.clone());
                } else if turn.as_deref() == Some(id.as_str()) {
                    *turn = None;
                }
                drop(turn);
                if laeuft && STUFE2_OHNE_TURNS {
                    if let Some(thread) = self.thread_id() {
                        let nr = self.naechste.fetch_add(1, Ordering::SeqCst);
                        let _ = self.schreiben(&json!({"id": nr, "method": "turn/interrupt", "params": {"threadId": thread, "turnId": id}}));
                    }
                }
                Some(json!({"art": "turn", "turn": id, "laeuft": laeuft}))
            }
            "thread/realtime/error" => {
                let roh: String = text("message").chars().take(300).collect();
                let meldung = if kontingent(&roh) { KONTINGENT } else { VERBINDUNGSFEHLER };
                Some(json!({"art": "fehler", "meldung": meldung, "detail": roh}))
            }
            "thread/realtime/closed" => Some(json!({"art": "ende", "grund": text("reason")})),
            _ => None,
        }
    }

    /// The start sequence (docs/anrufe.md, 7b) up to thread/start, with every check before any
    /// voice starts. On a failure the caller ends the child.
    pub fn einrichten(&self, cwd: &Path) -> Result<()> {
        self.anfrage(
            "initialize",
            json!({
                "clientInfo": {"name": "hallosaurus", "title": "Hallosaurus", "version": env!("CARGO_PKG_VERSION")},
                "capabilities": {"experimentalApi": true},
            }),
            ANTWORT_FRIST,
        )?;
        self.mitteilen("initialized")?;
        let konto = self.anfrage("account/read", json!({"refreshToken": false}), ANTWORT_FRIST)?;
        if konto.pointer("/account/type").and_then(Value::as_str) != Some("chatgpt") {
            return Err(error("codex_konto", &format!("Melde Codex für Hallosaurus einmal im Hallosaurus-Projektordner an:\n{CODEX_ANMELDEBEFEHL}")));
        }
        self.werkzeuge_pruefen(json!({}))?;
        let stimmen = self.anfrage("thread/realtime/listVoices", json!({}), ANTWORT_FRIST)?;
        *lock(&self.stimmen) = stimmen
            .pointer("/voices/v3")
            .and_then(Value::as_array)
            .map(|liste| liste.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default();
        let ergebnis = self.anfrage(
            "thread/start",
            json!({
                "cwd": cwd, "modelProvider": "openai", "sandbox": "read-only",
                "approvalPolicy": "never", "ephemeral": true,
            }),
            ANTWORT_FRIST,
        )?;
        thread_pruefen(&ergebnis, cwd)?;
        // What really holds for this thread: the effective config (endpoint, prompt, MCP), the
        // tools after the start and no warning about the folder.
        let wirksam = self.anfrage("config/read", json!({"cwd": cwd}), ANTWORT_FRIST)?;
        let config = wirksam
            .get("config")
            .filter(|config| config.is_object())
            .ok_or_else(|| mit_detail("codex_config", EINSTELLUNGEN, "config/read ohne config".into()))?;
        wirksam_pruefen(config)?;
        // The tools as this very thread sees them, project layers of its folder included.
        let thread = ergebnis.pointer("/thread/id").cloned().unwrap_or(Value::Null);
        self.werkzeuge_pruefen(json!({"threadId": thread}))?;
        self.warnung_pruefen()?;
        *lock(&self.thread) = ergebnis.pointer("/thread/id").and_then(Value::as_str).map(str::to_owned);
        Ok(())
    }

    fn werkzeuge_pruefen(&self, params: Value) -> Result<()> {
        let mcp = self.anfrage("mcpServerStatus/list", params, ANTWORT_FRIST)?;
        // No list, or a list that goes on, is no proof of "no tools".
        let liste = mcp
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| mit_detail("codex_werkzeuge", "Codex meldet seine Zusatz-Werkzeuge nicht. Bitte schalte alle Zusatz-Werkzeuge in Codex ab.", "mcpServerStatus/list ohne data".into()))?;
        if mcp.get("nextCursor").is_some_and(|weiter| {
            !weiter.is_null() && weiter.as_str() != Some("")
        }) {
            return Err(mit_detail("codex_werkzeuge", "Codex meldet seine Zusatz-Werkzeuge nicht vollständig. Bitte schalte alle Zusatz-Werkzeuge in Codex ab.", "mcpServerStatus/list mit nextCursor".into()));
        }
        let aktiv: Vec<String> = liste
            .iter()
            .map(|s| s.get("name").and_then(Value::as_str).unwrap_or("ohne Namen").to_owned())
            .collect();
        if !aktiv.is_empty() {
            return Err(error("codex_werkzeuge", &format!("In Codex sind noch Zusatz-Werkzeuge aktiv ({}). Bitte schalte sie ab. Im Gespräch startet Codex nur ohne Zusatz-Werkzeuge.", aktiv.join(", "))));
        }
        Ok(())
    }

    pub fn warnung_pruefen(&self) -> Result<()> {
        match *lock(&self.warnung) {
            Some(meldung) => Err(error("codex_ordner_offen", meldung)),
            None => Ok(()),
        }
    }

    pub fn stimme_erlaubt(&self, stimme: &str) -> bool {
        lock(&self.stimmen).iter().any(|s| s == stimme)
    }

    /// realtime/stop, turn/interrupt for a running turn, stdin closed, and after a short grace
    /// period the job object ends the process tree.
    pub fn stoppen(self: &Arc<Self>) {
        let sitzung = self.clone();
        let (fertig, antwort) = mpsc::channel();
        let gestartet = thread::Builder::new().spawn(move || {
            sitzung.regulaer_stoppen();
            let _ = fertig.send(());
        });
        // Even a write stuck in the Windows pipe has a deadline outside the writing thread.
        if gestartet.is_err() || antwort.recv_timeout(3 * STOPP_FRIST).is_err() {
            self.hart_stoppen();
        }
    }

    fn regulaer_stoppen(&self) {
        if let Some(thread) = self.thread_id() {
            let _ = self.anfrage("thread/realtime/stop", json!({"threadId": thread}), STOPP_FRIST);
            if let Some(turn) = self.turn_id() {
                let _ = self.anfrage("turn/interrupt", json!({"threadId": thread, "turnId": turn}), STOPP_FRIST);
            }
        }
        lock(&self.stdin).take();
        let ende = Instant::now() + STOPP_FRIST;
        while Instant::now() < ende {
            let fertig = lock(&self.kind).as_mut().map_or(true, |k| matches!(k.try_wait(), Ok(Some(_))));
            if fertig {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        if let Some(mut kind) = lock(&self.kind).take() {
            let _ = kind.kill();
            let _ = kind.wait();
        }
        lock(&self.job).take();
    }

    fn hart_stoppen(&self) {
        // A failed privacy lock can mean stdin is blocked. Closing the job does not write to it.
        lock(&self.job).take();
        if let Some(mut kind) = lock(&self.kind).take() {
            let _ = kind.wait();
        }
    }
}

/// The effective config from config/read: the default openai provider without a changed
/// endpoint, no realtime prompt or URL override, no bearer token, every MCP server off.
pub fn wirksam_pruefen(config: &Value) -> Result<()> {
    let gesetzt = |wert: Option<&Value>| !matches!(wert, None | Some(Value::Null)) && wert != Some(&json!(""));
    if gesetzt(config.get("model_provider")) && config.get("model_provider") != Some(&json!("openai")) {
        return Err(mit_detail("codex_anbieter", EINSTELLUNGEN, "wirksamer model_provider ist nicht openai".into()));
    }
    for schluessel in [
        "chatgpt_base_url",
        "openai_base_url",
        "experimental_realtime_ws_base_url",
        "experimental_realtime_ws_backend_prompt",
        "experimental_bearer_token",
    ] {
        if gesetzt(config.get(schluessel)) {
            return Err(mit_detail("codex_config", EINSTELLUNGEN, format!("wirksam gesetzt: {schluessel}")));
        }
    }
    if gesetzt(config.pointer("/model_providers/openai")) {
        return Err(mit_detail("codex_config", EINSTELLUNGEN, "model_providers.openai geändert".into()));
    }
    if let Some(server) = config.get("mcp_servers") {
        let server = server.as_object().ok_or_else(|| {
            mit_detail("codex_werkzeuge", "Codex meldet seine Zusatz-Werkzeuge nicht. Bitte schalte alle Zusatz-Werkzeuge in Codex ab.", "mcp_servers ist kein Objekt".into())
        })?;
        if let Some((name, _)) = server.iter().find(|(_, s)| s.get("enabled") != Some(&Value::Bool(false))) {
            return Err(error("codex_werkzeuge", &format!("In Codex ist noch ein Zusatz-Werkzeug aktiv ({name}). Bitte schalte es ab. Im Gespräch startet Codex nur ohne Zusatz-Werkzeuge.")));
        }
    }
    Ok(())
}

/// Codex's own report about the thread must match what Hallosaurus asked for, or no voice starts
/// (docs/anrufe.md, 7b).
pub fn thread_pruefen(ergebnis: &Value, cwd: &Path) -> Result<()> {
    let feld = |zeiger: &str| ergebnis.pointer(zeiger).and_then(Value::as_str);
    if feld("/thread/id").is_none_or(str::is_empty) {
        return Err(mit_detail("codex_thread", NICHT_BEREIT, "thread/start ohne thread.id".into()));
    }
    if feld("/sandbox/type") != Some("readOnly") {
        return Err(mit_detail("codex_sandbox", NUR_LESEN, "sandbox.type ist nicht readOnly".into()));
    }
    if feld("/approvalPolicy") != Some("never") {
        return Err(mit_detail("codex_freigabe", NUR_LESEN, "approvalPolicy ist nicht never".into()));
    }
    if feld("/modelProvider") != Some("openai") {
        return Err(mit_detail("codex_anbieter", NUR_LESEN, "modelProvider ist nicht openai".into()));
    }
    let gleich = feld("/cwd").is_some_and(|ist| {
        let norm = |p: &str| p.replace('/', "\\").trim_end_matches('\\').to_lowercase();
        norm(ist) == norm(&cwd.to_string_lossy())
    });
    if !gleich {
        return Err(mit_detail("codex_ordner", NUR_LESEN, "cwd ist nicht der leere Arbeitsordner".into()));
    }
    Ok(())
}

/// What the WebView may hand over to start the voice. Stage 2 rules come first in the start
/// instructions; initial items carry neither keys nor chat (checked by the caller in JS) and stay
/// within the limits of docs/anrufe.md, 7b.
pub fn sprachstart_parameter(
    thread: &str,
    sdp: &str,
    stimme: &str,
    prompt: &str,
    anweisung: &str,
    eintraege: &Value,
) -> Result<Value> {
    if sdp.is_empty() || sdp.len() > 64 * 1024 {
        return Err(mit_detail("eingabe", VORBEREITEN, "kein gültiges SDP-Angebot".into()));
    }
    if prompt.len() > 16 * 1024 || anweisung.len() > 16 * 1024 {
        return Err(mit_detail("eingabe", VORBEREITEN, "Anweisung zu lang".into()));
    }
    let liste = match eintraege {
        Value::Null => Vec::new(),
        Value::Array(liste) => liste.clone(),
        _ => return Err(mit_detail("eingabe", VORBEREITEN, "initialItems ist keine Liste".into())),
    };
    if liste.len() > 128
        || liste.iter().any(|e| {
            !matches!(e.get("role").and_then(Value::as_str), Some("user" | "developer" | "assistant"))
                || e.get("text").and_then(Value::as_str).is_none_or(|t| t.len() > 8 * 1024)
        })
    {
        return Err(mit_detail("eingabe", VORBEREITEN, "initialItems passen nicht".into()));
    }
    let anweisung = if anweisung.trim().is_empty() {
        ANWEISUNG_STUFE2.to_owned()
    } else {
        format!("{ANWEISUNG_STUFE2}\n\n{anweisung}")
    };
    Ok(json!({
        "threadId": thread, "version": "v3", "outputModality": "audio", "voice": stimme,
        "transport": {"type": "webrtc", "sdp": sdp}, "includeStartupContext": false,
        "clientManagedHandoffs": true, "prompt": prompt,
        "realtimeStartInstructions": anweisung, "initialItems": liste,
    }))
}

/// The bridge of this app: at most one app server.
#[derive(Default)]
pub struct Bruecke {
    sitzung: Mutex<Option<Arc<Sitzung>>>,
    /// The WebView's lock: 'nur_wir' shuts text and stand-in speech, 'spaeter' the speech.
    sperre: Mutex<Option<&'static str>>,
    /// Counts stops; a start that sees a newer count than its own gives up.
    stopps: AtomicU64,
}
impl Bruecke {
    /// The stop count a start takes before its first step, the version check; a stop or reload
    /// after it makes that start give up.
    pub fn marke(&self) -> u64 {
        self.stopps.load(Ordering::SeqCst)
    }
    /// Starts the app server and runs the start checks. The start claims the next stop count only
    /// if no stop came since `marke`, and the child is known to the bridge from its spawn on, so
    /// a stop or reload at any point ends it, and the start gives up.
    pub fn starten(
        &self,
        marke: u64,
        programm: &Programm,
        cwd: &Path,
        env: Vec<(OsString, OsString)>,
        senden: Senden,
    ) -> Result<u64> {
        let abgebrochen = || error("codex_aus", "Codex wurde während des Starts beendet.");
        let eigen = marke + 1;
        if self.stopps.compare_exchange(marke, eigen, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return Err(abgebrochen());
        }
        let alt = lock(&self.sitzung).take();
        if let Some(alt) = alt {
            alt.stoppen();
        }
        let sitzung = Sitzung::starten(programm, cwd, env, senden)?;
        {
            let mut aktuell = lock(&self.sitzung);
            if self.stopps.load(Ordering::SeqCst) != eigen {
                drop(aktuell);
                sitzung.stoppen();
                return Err(abgebrochen());
            }
            *aktuell = Some(sitzung.clone());
        }
        let ergebnis = sitzung.einrichten(cwd);
        if ergebnis.is_err() || self.stopps.load(Ordering::SeqCst) != eigen {
            {
                let mut aktuell = lock(&self.sitzung);
                if aktuell.as_ref().is_some_and(|s| Arc::ptr_eq(s, &sitzung)) {
                    aktuell.take();
                }
            }
            sitzung.stoppen();
            // A stop explains the failed checks better than their own error.
            if self.stopps.load(Ordering::SeqCst) != eigen {
                return Err(abgebrochen());
            }
            return ergebnis.map(|_| sitzung.nummer);
        }
        Ok(sitzung.nummer)
    }
    fn aktuell(&self) -> Result<Arc<Sitzung>> {
        lock(&self.sitzung)
            .clone()
            .ok_or_else(|| error("codex_aus", "Codex läuft nicht."))
    }
    /// Ends the running app server, if any; the tray's "Hallosaurus beenden", a reload and the
    /// end of the window call it as well.
    pub fn stoppen(&self) {
        self.stoppen_mit(false);
    }

    fn stoppen_mit(&self, hart: bool) {
        self.stopps.fetch_add(1, Ordering::SeqCst);
        let alt = lock(&self.sitzung).take();
        if let Some(sitzung) = alt {
            if hart {
                sitzung.hart_stoppen();
            } else {
                sitzung.stoppen();
            }
        }
    }

    fn sitzung_stoppen(&self, nummer: u64) {
        let alt = lock(&self.sitzung).take_if(|sitzung| sitzung.nummer == nummer);
        if let Some(sitzung) = alt {
            sitzung.stoppen();
        }
    }
}

fn kanal_pruefen(kanal: &str) -> Result<()> {
    if KANAELE.contains(&kanal) {
        Ok(())
    } else {
        Err(error("eingabe", "Unbekannter Kanal."))
    }
}

/// Stage 2 works in an empty scratch folder of the app, never in a project.
fn leerer_ordner(app: &AppHandle, kanal: &str) -> Result<PathBuf> {
    let ordner = app
        .path()
        .app_local_data_dir()
        .map_err(|_| error("internal", "Kein Datenordner."))?
        .join("codex-leer")
        .join(kanal);
    let anlegen = || error("internal", "Der Arbeitsordner für Codex konnte nicht angelegt werden. Bitte starte Hallosaurus neu.");
    std::fs::create_dir_all(&ordner).map_err(|_| anlegen())?;
    let ordner = dunce::canonicalize(&ordner).map_err(|_| anlegen())?;
    let leer = std::fs::read_dir(&ordner).map(|mut d| d.next().is_none()).unwrap_or(false);
    if !leer {
        return Err(error("codex_ordner", "Im Arbeitsordner von Codex liegen fremde Dateien. Aus Sicherheitsgründen startet Codex so nicht. Bitte melde das an Claude."));
    }
    Ok(ordner)
}

fn blockierend<T: Send + 'static>(arbeit: impl FnOnce() -> Result<T> + Send + 'static) -> impl std::future::Future<Output = Result<T>> {
    async move {
        tauri::async_runtime::spawn_blocking(arbeit)
            .await
            .map_err(|_| error("internal", "Codex-Auftrag abgebrochen."))?
    }
}

/// Starts the app server for a call in channel `kanal` and runs every start check. Only a person
/// signed in with a personal key may start it; the demo key 123 never does. The probe app signs its
/// device in like the real one (A1) and starts Codex only from its switch "Codex (Probe)".
#[tauri::command]
pub async fn codex_starten(
    app: AppHandle,
    bruecke: tauri::State<'_, Arc<Bruecke>>,
    controller: tauri::State<'_, Arc<Controller>>,
    kanal: String,
) -> Result<u64> {
    kanal_pruefen(&kanal)?;
    controller.person()?;
    let bruecke = bruecke.inner().clone();
    let marke = bruecke.marke();
    blockierend(move || {
        let lokal = app.path().local_data_dir().map_err(|_| error("internal", "Kein lokaler Datenordner."))?;
        let home = codex_home(&lokal)?;
        let env = profil_umgebung(&home, std::env::vars_os());
        let cwd = leerer_ordner(&app, &kanal)?;
        let programm = programm_finden()?;
        programm.version_pruefen(env.clone(), VERSION_FRIST)?;
        codex_home(&lokal)?;
        let senden: Senden = {
            let app = app.clone();
            Arc::new(move |wert| {
                let _ = app.emit_to("main", EREIGNIS, wert);
            })
        };
        bruecke.starten(marke, &programm, &cwd, env, senden)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn codex_sprache_starten(
    bruecke: tauri::State<'_, Arc<Bruecke>>,
    controller: tauri::State<'_, Arc<Controller>>,
    sdp: String,
    voice: String,
    prompt: String,
    realtime_start_instructions: String,
    initial_items: Value,
) -> Result<()> {
    controller.person()?;
    let sitzung = bruecke.aktuell()?;
    blockierend(move || {
        let thread = sitzung.thread_id().ok_or_else(|| mit_detail("codex_aus", NICHT_BEREIT, "kein Thread".into()))?;
        sitzung.warnung_pruefen()?;
        if !sitzung.stimme_erlaubt(&voice) {
            return Err(error("codex_stimme", "Diese Stimme bietet Codex nicht an."));
        }
        let params = sprachstart_parameter(&thread, &sdp, &voice, &prompt, &realtime_start_instructions, &initial_items)?;
        sitzung.anfrage("thread/realtime/start", params, ANTWORT_FRIST).map(|_| ())
    })
    .await
}

fn eingabe(bruecke: Arc<Bruecke>, methode: &'static str, text: String) -> impl std::future::Future<Output = Result<()>> {
    let sitzung = bruecke.aktuell();
    blockierend(move || {
        let sitzung = sitzung?;
        if text.trim().is_empty() || text.len() > 8 * 1024 {
            return Err(error("eingabe", "Text leer oder zu lang."));
        }
        let thread = sitzung.thread_id().ok_or_else(|| mit_detail("codex_aus", NICHT_BEREIT, "kein Thread".into()))?;
        let mut params = json!({"threadId": thread, "text": text});
        if methode == "thread/realtime/appendText" {
            params["role"] = json!("user");
        }
        bruecke.eingabe_senden(&sitzung, methode, params)
    })
}

/// The WebView's lock for text and stand-in speech: `nur_wir`, `spaeter` or none.
#[tauri::command]
pub fn codex_sperre(bruecke: tauri::State<'_, Arc<Bruecke>>, grund: Option<String>) -> Result<()> {
    bruecke.sperren(grund.as_deref())
}

impl Bruecke {
    pub fn sperren(&self, grund: Option<&str>) -> Result<()> {
        let grund = match grund {
            None => None,
            Some("nur_wir") => Some("nur_wir"),
            Some("spaeter") => Some("spaeter"),
            Some(_) => return Err(error("eingabe", "Unbekannte Sperre.")),
        };
        // Never block the WebView behind a stalled input pipe. A failed lock has no confirmation.
        let mut sperre = self.sperre.try_lock().map_err(|_| error("codex_gesperrt", "Codex ließ sich gerade nicht sicher sperren."))?;
        *sperre = grund;
        Ok(())
    }
    fn eingabe_pruefen(grund: Option<&str>, methode: &str) -> Result<()> {
        match grund {
            Some("nur_wir") => Err(error("codex_gesperrt", "Während „Nur wir“ geht nichts an Codex.")),
            Some(_) if methode == "thread/realtime/appendSpeech" => Err(error("codex_gesperrt", "Codex darf gerade nicht sprechen.")),
            _ => Ok(()),
        }
    }
    #[cfg(test)]
    pub fn eingabe_erlaubt(&self, methode: &str) -> Result<()> {
        Self::eingabe_pruefen(*lock(&self.sperre), methode)
    }
    fn eingabe_senden(&self, sitzung: &Arc<Sitzung>, methode: &str, params: Value) -> Result<()> {
        // A queued worker must check the lock again, under the same mutex as the pipe write.
        // The reply itself must never delay setting the lock.
        let (id, empfang) = {
            let sperre = lock(&self.sperre);
            Self::eingabe_pruefen(*sperre, methode)?;
            if !Arc::ptr_eq(sitzung, &self.aktuell()?) {
                return Err(error("codex_aus", "Codex läuft nicht mehr."));
            }
            sitzung.anfrage_starten(methode, params)?
        };
        sitzung.anfrage_abwarten(methode, id, empfang, ANTWORT_FRIST).map(|_| ())
    }
}

/// A text for Codex (appendText); the app marks the sender in the text ("[Hallosaurus] …").
#[tauri::command]
pub async fn codex_text(bruecke: tauri::State<'_, Arc<Bruecke>>, text: String) -> Result<()> {
    eingabe(bruecke.inner().clone(), "thread/realtime/appendText", text).await
}

/// A text Codex speaks (appendSpeech).
#[tauri::command]
pub async fn codex_sprechen(bruecke: tauri::State<'_, Arc<Bruecke>>, text: String) -> Result<()> {
    eingabe(bruecke.inner().clone(), "thread/realtime/appendSpeech", text).await
}

/// "Später": interrupts only the running turn; the voice connection stays.
#[tauri::command]
pub async fn codex_beitrag_abbrechen(bruecke: tauri::State<'_, Arc<Bruecke>>) -> Result<()> {
    let sitzung = bruecke.aktuell()?;
    blockierend(move || {
        if let (Some(thread), Some(turn)) = (sitzung.thread_id(), sitzung.turn_id()) {
            sitzung.anfrage("turn/interrupt", json!({"threadId": thread, "turnId": turn}), STOPP_FRIST)?;
        }
        Ok(())
    })
    .await
}

/// Ends the voice and the app server. The WebView has silenced its media before.
#[tauri::command]
pub async fn codex_stoppen(bruecke: tauri::State<'_, Arc<Bruecke>>, sitzung: Option<u64>, hart: Option<bool>) -> Result<()> {
    let bruecke = bruecke.inner().clone();
    blockierend(move || {
        if let Some(nummer) = sitzung {
            bruecke.sitzung_stoppen(nummer);
        } else {
            bruecke.stoppen_mit(hart.unwrap_or(false));
        }
        Ok(())
    })
    .await
}

/// For main.rs and the tray: stops Codex of this app, if one runs.
pub fn stoppen(app: &AppHandle) {
    if let Some(bruecke) = app.try_state::<Arc<Bruecke>>() {
        let bruecke = bruecke.inner().clone();
        thread::spawn(move || bruecke.stoppen());
    }
}

#[cfg(test)]
mod tests;
