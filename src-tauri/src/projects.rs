use crate::device::{error, Failure, Result};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env,
    ffi::OsStr,
    fs,
    io::Write,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub(crate) const URL: &str = env!("VITE_SUPABASE_URL");
pub(crate) const PUBLIC_KEY: &str = env!("VITE_SUPABASE_ANON");

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub folder_id: String,
    pub projekt: String,
    pub pfad: PathBuf,
    #[serde(skip)]
    connector_dir: PathBuf,
}
impl Project {
    pub fn connector(&self) -> &Path {
        &self.connector_dir
    }
    /// Optional start role for one person: live-rolle-<name>.md in the connector folder,
    /// appended to the system prompt of a new conversation.
    pub fn role_file(&self, person: &str) -> Option<PathBuf> {
        let slug: String = person
            .to_lowercase()
            .chars()
            .map(|c| if c.is_alphanumeric() { c } else { '-' })
            .collect();
        if slug.trim_matches('-').is_empty() {
            return None;
        }
        let path = self.connector().join(format!("live-rolle-{slug}.md"));
        path.is_file().then_some(path)
    }
    /// The connector of channel <id> registers as MCP server hallosaurus-<id>.
    pub fn server(&self) -> String {
        server_name(&self.projekt)
    }
    fn data_dir(&self) -> Result<PathBuf> {
        Ok(home()?.join(".hallosaurus").join(&self.projekt))
    }
    pub fn seat_file(&self) -> Result<PathBuf> {
        Ok(self.data_dir()?.join("antwortender.json"))
    }
}
pub fn home() -> Result<PathBuf> {
    env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .ok_or_else(|| error("config", "Benutzerordner fehlt."))
}
fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}
fn unsupported() -> Failure {
    error("unsupported_folder","In diesem Ordner ist kein Hallosaurus-Konnektor eingerichtet.")
}
const SERVER_PREFIX: &str = "hallosaurus-";
fn server_name(channel: &str) -> String {
    format!("{SERVER_PREFIX}{channel}")
}
/// Channel ids follow the connector: lowercase letters, digits and hyphens.
fn valid_channel(channel: &str) -> bool {
    !channel.is_empty()
        && channel
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}
fn canonical(path: &Path) -> Result<PathBuf> {
    dunce::canonicalize(path).map_err(|_| unsupported())
}
fn from_registration(path: &Path, entry: &Value, channel: &str) -> Result<Project> {
    if !valid_channel(channel) {
        return Err(unsupported());
    }
    let cfg = &entry["mcpServers"][server_name(channel).as_str()];
    let args = cfg["args"]
        .as_array()
        .filter(|args| args.len() == 1)
        .ok_or_else(unsupported)?;
    let cmd = cfg["command"].as_str().unwrap_or("");
    let runtime = Path::new(cmd)
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if cfg["type"].as_str().unwrap_or("stdio") != "stdio"
        || !matches!(runtime.as_str(), "node" | "node.exe")
    {
        return Err(unsupported());
    }
    let root = canonical(path)?;
    let script = canonical(&root.join(args[0].as_str().ok_or_else(unsupported)?))?;
    let connector_dir = script.parent().ok_or_else(unsupported)?;
    if script.file_name() != Some(OsStr::new("kanal.mjs"))
        || !script.is_file()
        || !connector_dir.starts_with(&root)
    {
        return Err(unsupported());
    }
    let config = read_json(&connector_dir.join("verbindung.json")).ok_or_else(unsupported)?;
    if config["url"].as_str().map(|s| s.trim_end_matches('/')) != Some(URL.trim_end_matches('/'))
        || config["oeffentlicher_schluessel"] != PUBLIC_KEY
        || config["kanal"].as_str() != Some(channel)
    {
        return Err(unsupported());
    }
    let key = root.to_string_lossy().to_lowercase();
    Ok(Project {
        folder_id: Uuid::new_v5(&Uuid::NAMESPACE_URL, key.as_bytes()).to_string(),
        projekt: channel.into(),
        pfad: root,
        connector_dir: connector_dir.to_path_buf(),
    })
}
pub fn list() -> Result<Vec<Project>> {
    let path = env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or(home()?)
        .join(".claude.json");
    let mut result = Vec::new();
    if let Some(config) = read_json(&path) {
        if let Some(entries) = config["projects"].as_object() {
            for (folder, entry) in entries {
                // Never pick an ambiguous root with two registered Hallosaurus channels.
                let servers = entry["mcpServers"].as_object().into_iter().flatten();
                let mut valid = servers
                    .filter_map(|(server, _)| server.strip_prefix(SERVER_PREFIX))
                    .filter_map(|channel| from_registration(Path::new(folder), entry, channel).ok());
                if let Some(p) = valid.next() {
                    if valid.next().is_none() {
                        result.push(p)
                    }
                }
            }
        }
    }
    result.sort_by(|a, b| a.pfad.cmp(&b.pfad));
    result.dedup_by(|a, b| a.folder_id == b.folder_id);
    Ok(result)
}
pub fn find(id: &str) -> Result<Project> {
    list()?
        .into_iter()
        .find(|p| p.folder_id == id)
        .ok_or_else(unsupported)
}
pub fn picked(path: &Path) -> Result<Project> {
    let selected = canonical(path)?;
    list()?
        .into_iter()
        .find(|p| p.pfad == selected)
        .ok_or_else(unsupported)
}
#[derive(Deserialize)]
pub struct Identity {
    pub name: String,
    pub art: String,
}
pub fn identity(key: &str) -> Result<Identity> {
    let url = reqwest::Url::parse(URL).map_err(|_| error("config", "Ungültige Serveradresse."))?;
    if url.scheme() != "https" {
        return Err(error("config", "Die Serveradresse benötigt HTTPS."));
    }
    lookup(URL, PUBLIC_KEY, key)
}

fn lookup(url: &str, publishable: &str, key: &str) -> Result<Identity> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| error("network", "Der Server ist nicht erreichbar."))?;
    let response = client
        .post(format!(
            "{}/rest/v1/rpc/hallo_wer",
            url.trim_end_matches('/')
        ))
        .header("apikey", publishable)
        .json(&json!({"p_schluessel":key}))
        .send()
        .map_err(|_| error("network", "Die Identität konnte nicht geprüft werden."))?;
    if !response.status().is_success() {
        return Err(error(
            "not_authorized",
            "Der Schlüssel wurde nicht bestätigt.",
        ));
    }
    let mut rows: Vec<Identity> = response
        .json()
        .map_err(|_| error("not_authorized", "Ungültige Identitätsantwort."))?;
    if rows.len() != 1 {
        return Err(error("not_authorized", "Keine eindeutige Identität."));
    }
    Ok(rows.remove(0))
}
pub fn seat(project: &Project, own_lease: Option<&str>) -> Result<()> {
    check_seat(&project.seat_file()?, own_lease)
}
fn check_seat(path: &Path, own_lease: Option<&str>) -> Result<()> {
    let data = match fs::read(path) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(error(
                "seat_busy",
                "Der Antwortplatz lässt sich nicht prüfen.",
            ))
        }
    };
    let row: Value = serde_json::from_slice(&data)
        .map_err(|_| error("seat_busy", "Die Platzdatei ist unlesbar."))?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let dead_channel = row["art"] == "kanal"
        && row["sitzung"]
            .as_str()
            .and_then(|id| id.strip_prefix("kanal-")?.parse::<u32>().ok())
            .is_some_and(|pid| pid != 0 && crate::pty::process_gone(pid));
    // An observer (a session without a live channel, `beobachten.mjs` in the connector) yields its seat:
    // the live channel claims it on start (`antwortenUebernehmen(…, 'kanal')` in `chat.mjs`) and the
    // observer ends at its next heartbeat. Only another live channel keeps the seat (30 November 2026).
    let observer = row["art"] == "beobachter";
    if !dead_channel
        && !observer
        && row["sitzung"].is_string()
        && row["sitzung"].as_str() != own_lease
        && row["lebenszeichen"]
            .as_u64()
            .is_some_and(|t| t > now.saturating_sub(90_000))
    {
        return Err(error(
            "seat_busy",
            "Bitte die externe Sitzung geordnet beenden und den Platz erneut prüfen.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
pub fn check(project: &Project, person: &str, own_lease: Option<&str>) -> Result<()> {
    seat(project, own_lease)?;
    let access = read_json(&project.data_dir()?.join("zugang.json")).ok_or_else(|| {
        error(
            "not_authorized",
            "Der Claude-Zugang für diesen Kanal fehlt.",
        )
    })?;
    let key = access["schluessel"]
        .as_str()
        .ok_or_else(|| error("not_authorized", "Der Claude-Zugang ist unvollständig."))?;
    let who = identity(key)?;
    if who.art != "claude" || who.name != format!("Claude ({person})") || access["name"] != who.name
    {
        return Err(error(
            "not_authorized",
            "Der Gerätezugang gehört nicht zur angemeldeten Person.",
        ));
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Record {
    pub person: String,
    pub project: String,
    pub folder: PathBuf,
    pub session: Uuid,
    pub transcript: Option<PathBuf>,
}
pub fn records(dir: &Path) -> Result<Vec<Record>> {
    match fs::read(dir.join("projekte.json")) {
        Ok(data) => serde_json::from_slice(&data)
            .map_err(|_| error("storage", "Gespeicherte Sitzungen sind nicht lesbar.")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(error(
            "storage",
            "Die Sitzungsdatei lässt sich nicht öffnen.",
        )),
    }
}
pub fn save(dir: &Path, record: &Record) -> Result<()> {
    let mut all = records(dir)?;
    all.retain(|r| {
        !(r.folder == record.folder && r.project == record.project && r.person == record.person)
    });
    all.push(record.clone());
    let fail = || error("storage", "Die Sitzung konnte nicht gespeichert werden.");
    fs::create_dir_all(dir).map_err(|_| fail())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| fail())?;
    serde_json::to_writer(&mut tmp, &all).map_err(|_| fail())?;
    tmp.flush().map_err(|_| fail())?;
    tmp.as_file().sync_all().map_err(|_| fail())?;
    tmp.persist(dir.join("projekte.json")).map_err(|_| fail())?;
    Ok(())
}
pub fn executable() -> Result<PathBuf> {
    find_executable(
        &home()?,
        &env::var_os("PATH").unwrap_or_default(),
        env::var_os("APPDATA").as_deref().map(Path::new),
    )
    .ok_or_else(|| error("cli", "claude.exe fehlt im Suchpfad."))
}

fn find_executable(home: &Path, path: &OsStr, app_data: Option<&Path>) -> Option<PathBuf> {
    let dirs: Vec<_> = env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .collect();
    let npm_binary = Path::new("node_modules/@anthropic-ai/claude-code/bin/claude.exe");
    std::iter::once(home.join(".local/bin/claude.exe"))
        .chain(dirs.iter().map(|dir| dir.join("claude.exe")))
        .chain(
            dirs.iter()
                .filter(|dir| dir.join("claude.cmd").is_file())
                .map(|dir| dir.join(npm_binary)),
        )
        .chain(app_data.map(|dir| dir.join("npm").join(npm_binary)))
        .find(|file| file.is_absolute() && file.is_file())
}
fn run_probe(exe: &Path, cwd: &Path, args: &[&str], capture: bool) -> std::io::Result<Output> {
    run_probe_with_timeout(exe, cwd, args, capture, 12_000)
}
// Only read bytes already buffered. A helper inheriting stdout cannot hold the start gate open.
fn drain_probe<R: std::io::Read + std::os::windows::io::AsRawHandle>(
    pipe: Option<&mut R>,
    bytes: &mut Vec<u8>,
) -> std::io::Result<()> {
    use windows_sys::Win32::System::Pipes::PeekNamedPipe;
    let Some(pipe) = pipe else {
        return Ok(());
    };
    let mut available = 0;
    let ok = unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        let e = std::io::Error::last_os_error();
        return if e.kind() == std::io::ErrorKind::BrokenPipe {
            Ok(())
        } else {
            Err(e)
        };
    }
    let mut buf = [0; 4096];
    while available > 0 {
        let limit = buf.len().min(available as usize);
        pipe.read_exact(&mut buf[..limit])?;
        let keep = limit.min((64 * 1024usize).saturating_sub(bytes.len()));
        bytes.extend_from_slice(&buf[..keep]);
        available -= limit as u32;
    }
    Ok(())
}
fn run_probe_with_timeout(
    exe: &Path,
    cwd: &Path,
    args: &[&str],
    capture: bool,
    timeout_ms: u32,
) -> std::io::Result<Output> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::WaitForSingleObject,
    };
    let output = || {
        if capture {
            Stdio::piped()
        } else {
            Stdio::null()
        }
    };
    let mut command = Command::new(exe);
    for name in crate::pty::PARENT_SESSION_VARS {
        command.env_remove(name);
    }
    let mut child = command
        .args(args)
        .current_dir(cwd)
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(output())
        .stderr(output())
        .spawn()?;
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms.into());
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let result = (|| loop {
        let left = deadline
            .saturating_duration_since(std::time::Instant::now())
            .as_millis() as u32;
        let interval = if capture { left.min(20) } else { left };
        let wait = unsafe { WaitForSingleObject(child.as_raw_handle(), interval) };
        drain_probe(child.stdout.as_mut(), &mut stdout)?;
        drain_probe(child.stderr.as_mut(), &mut stderr)?;
        match wait {
            WAIT_OBJECT_0 => return child.wait(),
            WAIT_TIMEOUT if std::time::Instant::now() < deadline => (),
            WAIT_TIMEOUT => return Err(std::io::ErrorKind::TimedOut.into()),
            _ => return Err(std::io::Error::last_os_error()),
        }
    })();
    match result {
        Ok(status) => Ok(Output {
            status,
            stdout,
            stderr,
        }),
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(err)
        }
    }
}
pub fn auth(exe: &Path, cwd: &Path) -> Result<()> {
    let out = run_probe(exe, cwd, &["auth", "status"], false)
        .map_err(|_| error("cli", "Claude-Anmeldung konnte nicht geprüft werden."))?;
    if !out.status.success() {
        return Err(error(
            "claude_not_logged_in",
            "Bitte zuerst Claude Code anmelden.",
        ));
    }
    Ok(())
}

pub fn owner_matches(file: &Path, owner: &str) -> bool {
    let Some(row) = read_json(file) else {
        return false;
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    row["art"] == "kanal"
        && row["sitzung"] == owner
        && row["lebenszeichen"]
            .as_u64()
            .is_some_and(|t| t > now.saturating_sub(90_000))
}

pub fn transcript_exists(record: &Record) -> bool {
    // A crash can precede the first hook. Search for this exact random session ID only.
    let Ok(default) = home().map(|p| p.join(".claude")) else {
        return false;
    };
    let root = env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or(default)
        .join("projects");
    let name = format!("{}.jsonl", record.session);
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| entry.path().join(&name).is_file())
}

pub fn missing_conversation(exe: &Path, record: &Record) -> Result<bool> {
    // Closed stdin and print mode perform the lookup without submitting a model turn.
    let id = record.session.to_string();
    let result = run_probe(
        exe,
        &record.folder,
        &[
            "--strict-mcp-config",
            "--setting-sources",
            "user",
            "-p",
            "--resume",
            &id,
        ],
        true,
    )
    .map_err(|_| {
        error(
            "resume",
            "Die gespeicherte Unterhaltung konnte nicht geprüft werden.",
        )
    })?;
    let missing = format!("No conversation found with session ID: {id}");
    Ok(!result.status.success()
        && [&result.stdout, &result.stderr].iter().any(|bytes| {
            String::from_utf8_lossy(bytes)
                .lines()
                .any(|line| line.trim() == missing)
        }))
}
