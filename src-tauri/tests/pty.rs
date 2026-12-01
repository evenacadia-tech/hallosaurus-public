#![cfg(windows)]
#[path = "../src/pty.rs"]
mod pty;
use serde_json::json;
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::System::Threading::*;

#[test]
fn terminal_environment_drops_parent_session_markers_and_preserves_settings() {
    let markers = [
        "ClaudeCode",
        "claude_pid",
        "CLAUDE_EFFORT",
        "Claude_Code_Child_Session",
        "CLAUDE_CODE_SESSION_ID",
        "Claude_Code_Session_Attended",
        "claude_code_entrypoint",
        "CLAUDE_CODE_EXECPATH",
        "Claude_Code_Messaging_Socket",
        "claude_code_messaging_token",
        "CLAUDE_CODE_CHILD_NOTES_DIR",
    ];
    let inherited_markers = || markers.iter().map(|&key| (key.into(), "parent".into()));
    assert_eq!(pty::environment(inherited_markers(), &[]).unwrap(), [0, 0]);

    let settings = [
        ("Claude_Config_Dir", r"C:\Meine Projekte\Büro"),
        ("CLAUDE_CODE_GIT_BASH_PATH", r"C:\Git\bash.exe"),
        ("CLAUDE_CODE_USE_BEDROCK", "1"),
        ("CLAUDE_CODE_SESSION_ID_BACKUP", "keep"),
        ("Hallo_Launch_Id", "old"),
    ];
    let inherited =
        inherited_markers().chain(settings.map(|(key, value)| (key.into(), value.into())));
    let extra = [("HALLO_LAUNCH_ID".into(), "new".into())];
    let block = pty::environment(inherited, &extra).unwrap();
    let expected = concat!(
        "CLAUDE_CODE_GIT_BASH_PATH=C:\\Git\\bash.exe\0",
        "CLAUDE_CODE_SESSION_ID_BACKUP=keep\0",
        "CLAUDE_CODE_USE_BEDROCK=1\0",
        "Claude_Config_Dir=C:\\Meine Projekte\\Büro\0",
        "HALLO_LAUNCH_ID=new\0\0",
    );
    assert_eq!(block, expected.encode_utf16().collect::<Vec<_>>());
}

fn exe(name: &str) -> PathBuf {
    env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join(name))
        .find(|p| p.is_file())
        .unwrap()
}
fn until(mut check: impl FnMut() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed().as_secs() < 35, "probe timed out");
        thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn connector_can_recognize_channel_switch_in_windows_command_line() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("report arguments.cjs");
    fs::write(&script, r#"const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const query = '(Get-CimInstance Win32_Process -Filter "ProcessId=' + process.pid + '").CommandLine';
const line = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { windowsHide: true, encoding:'utf8' });
fs.writeFileSync('arguments.json', JSON.stringify({ args:process.argv.slice(2), line }));"#).unwrap();
    for server in ["hallosaurus-projekt-a", "hallosaurus-projekt-b"] {
        let marker = format!("server:{server}");
        let expected = [
            "--dangerously-load-development-channels",
            &marker,
            "Leer zeichen\\",
            "",
            "Ä\"Ö",
        ];
        let args = std::iter::once(script.as_os_str().to_owned())
            .chain(expected.iter().map(std::ffi::OsString::from))
            .collect::<Vec<_>>();
        let term = pty::spawn(&exe("node.exe"), &args, dir.path(), &[], 80, 24).unwrap();
        assert!(term.process.wait(12000).unwrap());
        let report: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("arguments.json")).unwrap()).unwrap();
        assert_eq!(report["args"], json!(expected));
        assert!(report["line"].as_str().unwrap().contains(&format!(
            "--dangerously-load-development-channels {marker} "
        )));
    }
}

#[test]
fn terminal_io() {
    let dir = tempfile::tempdir().unwrap();
    let body = r#"process.stdin.setRawMode(true); process.stdin.setEncoding('utf8');
process.stdout.write('READY');
process.stdin.on('data', async s => {
  if(!s.includes('Grüße')) return;
  const tty=new (require('node:tty').WriteStream)(1);
  const size=tty.getWindowSize().join('x');
  for(let i=0;i<500;i++){if(!process.stdout.write('X'.repeat(1000)+'\r\n'))await new Promise(r=>process.stdout.once('drain',r))}
  process.stdout.write('SIZE='+size+';DONE-Ä',()=>setTimeout(()=>process.exit(0),150));
});"#;
    let file = dir.path().join("echo ü.js");
    fs::write(&file, body).unwrap();
    let mut term = pty::spawn(&exe("node.exe"), &[file.into()], dir.path(), &[], 90, 30).unwrap();
    assert!(pty::job_contains(&term.job, term.pid));
    let (notify, rx) = mpsc::channel();
    let mut output = term.output;
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let mut buf = [0; 8192];
        let mut ready = false;
        while let Ok(n) = output.read(&mut buf) {
            if n == 0 {
                break;
            }
            bytes.extend(&buf[..n]);
            if !ready && bytes.windows(5).any(|s| s == b"READY") {
                ready = true;
                notify.send(()).unwrap();
                thread::sleep(Duration::from_millis(700))
            }
        }
        bytes
    });
    rx.recv_timeout(Duration::from_secs(10)).unwrap();
    term.console.resize(103, 41).unwrap();
    term.input.write_all("Grüße".as_bytes()).unwrap();
    assert!(
        !term.process.wait(160).unwrap(),
        "output should be backpressured"
    );
    assert!(term.process.wait(18000).unwrap());
    drop(term.job);
    drop(term.console);
    let bytes = reader.join().unwrap();
    let text = String::from_utf8(bytes).unwrap();
    assert!(
        text.contains("SIZE=103x41") && text.contains("DONE-Ä"),
        "tail {:?}",
        text.chars().rev().take(180).collect::<String>()
    );
    println!("UTF-8, 103x41, delayed reader: {} bytes", text.len());
}

#[test]
fn crash_owner_fixture() {
    let Some(dir) = env::var_os("HALLO_PROBE_DIRECTORY") else {
        return;
    };
    let dir = Path::new(&dir);
    let script = "const fs=require('node:fs');const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync('children',process.pid+' '+c.pid);setInterval(()=>{},1000)";
    let _owned = pty::spawn(
        &exe("node.exe"),
        &["-e".into(), script.into()],
        dir,
        &[],
        80,
        24,
    )
    .unwrap();
    thread::sleep(Duration::from_secs(40));
}
#[test]
fn owner_crash_kills_descendants() {
    let dir = tempfile::tempdir().unwrap();
    let mut owner = Command::new(env::current_exe().unwrap())
        .args(["--exact", "crash_owner_fixture"])
        .env("HALLO_PROBE_DIRECTORY", dir.path())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let path = dir.path().join("children");
    until(|| path.exists());
    let ids = fs::read_to_string(path).unwrap();
    let mut handles = Vec::new();
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    for id in ids.split_whitespace() {
        let h = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, id.parse().unwrap()) };
        assert!(!h.is_null());
        handles.push(pty::Process(unsafe { OwnedHandle::from_raw_handle(h) }));
    }
    assert_eq!(handles.len(), 2);
    owner.kill().unwrap();
    owner.wait().unwrap();
    for (h, pid) in handles.iter().zip(ids.split_whitespace()) {
        assert!(h.wait(5000).unwrap());
        assert!(pty::process_gone(pid.parse().unwrap()));
    }
    println!("Owner terminated; child and grandchild exited: {ids}");
}

#[test]
#[ignore = "interactive Claude Code installation required"]
fn real_claude_stdio_mcp_environment() {
    let dir = tempfile::tempdir().unwrap();
    let server = dir.path().join("mcp.cjs");
    fs::write(&server,r#"const fs=require('node:fs');
const keys=['HALLO_TOKEN','HALLO_PORT','HALLO_LAUNCH_ID'];
fs.writeFileSync(process.argv[2],JSON.stringify({ppid:process.ppid,values:keys.map(k=>process.env[k]||null)}));
const lines=require('node:readline').createInterface({input:process.stdin});
lines.on('line',line=>{try{const q=JSON.parse(line);if(q.id==null)return;const result=q.method==='initialize'?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}}:{tools:[]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\n')}catch{}});"#).unwrap();
    let report = dir.path().join("environment.json");
    let cfg = dir.path().join("mcp.json");
    fs::write(
        &cfg,
        json!({"mcpServers":{"probe":{"command":exe("node.exe"),"args":[server,report]}}})
            .to_string(),
    )
    .unwrap();
    let hooks = tiny_http::Server::http(("127.0.0.1", 0)).unwrap();
    let port = hooks.server_addr().to_ip().unwrap().port();
    let session = uuid::Uuid::new_v4().to_string();
    let settings = dir.path().join("hooks.json");
    fs::write(&settings, json!({"hooks":{"SessionEnd":[{"hooks":[{"type":"http","url":format!("http://127.0.0.1:{port}/hook"),"headers":{"Authorization":"Bearer $HALLO_TOKEN"},"allowedEnvVars":["HALLO_TOKEN"]}]}]}}).to_string()).unwrap();
    let values = [
        ("HALLO_TOKEN".into(), "probe-only".into()),
        ("HALLO_PORT".into(), port.to_string()),
        ("HALLO_LAUNCH_ID".into(), "test-launch".into()),
    ];
    let mut term = pty::spawn(
        &exe("claude.exe"),
        &[
            "--strict-mcp-config".into(),
            "--setting-sources".into(),
            "user".into(),
            "--mcp-config".into(),
            cfg.into(),
            "--settings".into(),
            settings.into(),
            "--session-id".into(),
            session.clone().into(),
        ],
        dir.path(),
        &values,
        100,
        34,
    )
    .unwrap();
    let (tx, rx) = mpsc::channel();
    let mut out = term.output;
    let reader = thread::spawn(move || {
        let mut buf = [0; 4096];
        while let Ok(n) = out.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut screen = String::new();
    let mut confirmed = false;
    let began = Instant::now();
    while !report.exists() && began.elapsed().as_secs() < 28 {
        if let Ok(b) = rx.recv_timeout(Duration::from_millis(100)) {
            screen.push_str(&String::from_utf8_lossy(&b));
            if b.windows(4).any(|s| s == b"\x1b[6n") {
                term.input.write_all(b"\x1b[1;1R").unwrap();
            }
            if !confirmed
                && screen.contains(&dir.path().display().to_string())
                && screen.contains("No,")
                && screen.contains("Yes,")
                && screen.contains("confirm")
            {
                // This is our empty disposable fixture, with a single generated test MCP.
                thread::sleep(Duration::from_millis(1800));
                term.input.write_all(b"\x1b[B").unwrap();
                thread::sleep(Duration::from_millis(750));
                term.input.write_all(b"\r").unwrap();
                confirmed = true
            }
        }
    }
    let event = if report.exists() {
        thread::sleep(Duration::from_secs(2));
        term.input.write_all(b"/exit").unwrap();
        thread::sleep(Duration::from_millis(220));
        term.input.write_all(b"\r").unwrap();
        hooks
            .recv_timeout(Duration::from_secs(12))
            .unwrap()
            .map(|mut req| {
                let auth = req.headers().iter().any(|h| {
                    h.field.equiv("Authorization") && h.value.as_str() == "Bearer probe-only"
                });
                let body: serde_json::Value = serde_json::from_reader(req.as_reader()).unwrap();
                req.respond(tiny_http::Response::empty(204)).unwrap();
                (
                    auth,
                    body["session_id"] == session,
                    body["transcript_path"].is_string(),
                    body["hook_event_name"] == "SessionEnd",
                )
            })
    } else {
        None
    };
    drop(term.job);
    drop(term.input);
    drop(term.console);
    drop(rx);
    reader.join().unwrap();
    let markers: Vec<_> = [
        "trust", "Enter", "folder", "login", "theme", "Welcome", "Resume", "safety", "enter",
        "[6n", "[?u", "[c", "[>c", "Yes", "confirm",
    ]
    .iter()
    .filter(|s| screen.contains(**s))
    .collect();
    assert!(report.exists(), "MCP did not start. Markers: {markers:?}.");
    let reported: serde_json::Value = serde_json::from_slice(&fs::read(report).unwrap()).unwrap();
    assert_eq!(
        reported["ppid"], term.pid,
        "stdio reporter has Claude as direct parent"
    );
    let actual: Vec<Option<String>> = serde_json::from_value(reported["values"].clone()).unwrap();
    let matches: Vec<_> = actual
        .iter()
        .zip(&values)
        .map(|(a, (_, b))| a.as_ref() == Some(b))
        .collect();
    println!(
        "Claude PID {}, PTY bytes {}, MCP inherited HALLO_TOKEN/PORT/LAUNCH_ID: {:?}",
        term.pid,
        screen.len(),
        matches
    );
    assert_eq!(matches, vec![true, true, true]);
    assert_eq!(
        event,
        Some((true, true, true, true)),
        "SessionEnd HTTP hook must authenticate and identify its transcript"
    );
}
