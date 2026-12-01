use super::*;
use serde_json::json;
use std::sync::mpsc;
use tauri::ipc::InvokeResponseBody;
use tiny_http::{Header, Response as HttpResponse, Server};

// The CLI, permission dialog, hooks and transcript are real. The localhost model only asks
// to write a file in this test's disposable directory. No external account is used.
fn model(folder: PathBuf) -> (String, mpsc::Sender<()>) {
    let server = Server::http(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}", server.server_addr());
    let (stop, done) = mpsc::channel();
    thread::spawn(move || {
        let mut turns = 0;
        let mut served = String::new();
        while done.try_recv() == Err(mpsc::TryRecvError::Empty) {
            let Some(mut req) = server.recv_timeout(Duration::from_millis(200)).unwrap() else {
                continue;
            };
            let data: Value = serde_json::from_reader(req.as_reader()).unwrap_or(Value::Null);
            if !req.url().contains("/messages") {
                let _ = req.respond(HttpResponse::from_string("{}"));
                continue;
            }
            let phase = fs::read_to_string(folder.join("phase")).unwrap_or_default();
            let has_write = data["tools"]
                .as_array()
                .is_some_and(|t| t.iter().any(|v| v["name"] == "Write"));
            let write = data["stream"] == true && has_write && phase != served && !phase.is_empty();
            if write {
                served = phase.clone();
            }
            let file = if phase == "allow" {
                "allow.txt"
            } else {
                "deny.txt"
            };
            turns += 1;
            let input = json!({"file_path":folder.join(file),"content":"fixture"});
            let block = if write {
                json!({"type":"tool_use","id":format!("toolu_{turns}"),"name":"Write","input":{}})
            } else {
                json!({"type":"text","text":""})
            };
            let delta = if write {
                json!({"type":"input_json_delta","partial_json":input.to_string()})
            } else {
                json!({"type":"text_delta","text":"Fertig."})
            };
            let reason = if write { "tool_use" } else { "end_turn" };
            let mut msg = json!({"id":format!("msg_{turns}"),"type":"message","role":"assistant","model":"claude-sonnet-4-6","usage":{"input_tokens":20,"output_tokens":10},"stop_sequence":null,"stop_reason":null,"content":[]});
            if data["stream"] != true {
                msg["stop_reason"] = json!("end_turn");
                msg["content"] = json!([{"type":"text","text":"Fixture"}]);
                let _ =
                    req.respond(HttpResponse::from_string(msg.to_string()).with_header(
                        Header::from_bytes("Content-Type", "application/json").unwrap(),
                    ));
                continue;
            }
            if has_write && !write {
                thread::sleep(Duration::from_millis(1100));
            }
            let events = [
                json!({"type":"message_start","message":msg}),
                json!({"type":"content_block_start","index":0,"content_block":block}),
                json!({"type":"content_block_delta","index":0,"delta":delta}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":reason,"stop_sequence":null},"usage":{"output_tokens":10}}),
                json!({"type":"message_stop"}),
            ];
            let body: String = events
                .iter()
                .map(|v| format!("event: {}\ndata: {v}\n\n", v["type"].as_str().unwrap()))
                .collect();
            let _ = req.respond(
                HttpResponse::from_string(body)
                    .with_header(Header::from_bytes("Content-Type", "text/event-stream").unwrap()),
            );
        }
    });
    (url, stop)
}

#[test]
#[ignore = "requires installed Claude Code and Node (localhost model fixture)"]
fn real_claude_permission_decisions_clear_and_resume() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let folder = base.join("project");
    let config = base.join("config");
    fs::create_dir(&folder).unwrap();
    fs::create_dir(&config).unwrap();
    let key = folder.to_string_lossy().replace('\\', "/");
    fs::write(config.join(".claude.json"),json!({"theme":"dark","hasCompletedOnboarding":true,"projects":{key:{"hasTrustDialogAccepted":true,"hasCompletedProjectOnboarding":true}}}).to_string()).unwrap();
    let (url, _model) = model(folder.clone());
    let app = Controller::new(base.join("data"));
    fs::create_dir(&app.dir).unwrap();
    lock(&app.selection).access = Access::Human("Test".into());
    let (output, bytes) = mpsc::channel();
    let id = app
        .attach(
            Channel::new(move |body| {
                if let InvokeResponseBody::Raw(chunk) = body {
                    let _ = output.send(chunk);
                }
                Ok(())
            }),
            Channel::new(|_| Ok(())),
        )
        .unwrap();
    let session = app.session(id).unwrap();
    let service = crate::hooks::Service::bind().unwrap();
    let settings = service.settings(&app.dir).unwrap();
    let mut value: Value = serde_json::from_slice(&fs::read(settings.path()).unwrap()).unwrap();
    value["hooks"]["SessionStart"][0]["matcher"] = json!("startup|clear|resume");
    value["hooks"]["SessionEnd"][0]["hooks"].as_array_mut().unwrap().push(json!({"type":"command","command":r#"node -e "let b='';process.stdin.on('data',d=>b+=d);process.stdin.on('end',()=>require('node:fs').writeFileSync('last-end',JSON.parse(b).reason))""#,"timeout":2}));
    value["permissions"] = json!({"ask":["Write"]});
    fs::write(settings.path(), value.to_string()).unwrap();
    let mut env = service.environment(id.launch_id);
    env.extend([
        ("CLAUDE_CONFIG_DIR".into(), config.display().to_string()),
        ("ANTHROPIC_BASE_URL".into(), url),
        ("ANTHROPIC_AUTH_TOKEN".into(), "local-fixture".into()),
        (
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
            "1".into(),
        ),
        ("DISABLE_AUTOUPDATER".into(), "1".into()),
    ]);
    let first = Uuid::new_v4();
    let record = Record {
        person: "Test".into(),
        project: "projekt-b".into(),
        folder: folder.clone(),
        session: first,
        transcript: None,
    };
    let args = [
        "--strict-mcp-config",
        "--setting-sources",
        "user",
        "--settings",
        settings.path().to_str().unwrap(),
        "--permission-mode",
        "default",
        "--tools",
        "Write",
        "--session-id",
        &first.to_string(),
    ]
    .map(OsString::from);
    let term = pty::spawn(
        &projects::executable().unwrap(),
        &args,
        &folder,
        &env,
        110,
        38,
    )
    .unwrap();
    let pid = term.pid;
    let process = term.process.clone();
    session.connect_terminal(
        term,
        record,
        folder.join("werkzeuge/hallosaurus"),
        base.join("seat.json"),
        settings,
        service,
    );
    struct CloseOnDrop(Arc<Session>);
    impl Drop for CloseOnDrop {
        fn drop(&mut self) {
            self.0.shutdown(false);
        }
    }
    let _cleanup = CloseOnDrop(session.clone());
    let (tee, inputs) = sync_channel::<Vec<u8>>(64);
    let original = {
        let mut l = lock(&session.live);
        let native = l.native.as_mut().unwrap();
        native.activity_file = Some(config.join("sessions").join(format!("{pid}.json")));
        std::mem::replace(&mut native.sender, tee)
    };
    let escapes = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let counter = escapes.clone();
    thread::spawn(move || {
        for packet in inputs {
            if packet == [27] {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            if original.send(packet).is_err() {
                break;
            }
        }
    });
    let mut screen = String::new();
    let mut sent = 0u64;
    let mut trusted = false;
    let mut until = |label: &str, check: &dyn Fn() -> bool| {
        let limit = Instant::now() + Duration::from_secs(26);
        while !check() {
            assert!(
                Instant::now() < limit,
                "{label}: state={}, screen tail={:?}",
                lock(&session.live).status.zustand,
                screen
                    .chars()
                    .rev()
                    .take(600)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<String>()
            );
            if let Ok(chunk) = bytes.recv_timeout(Duration::from_millis(40)) {
                sent += chunk.len() as u64;
                app.ack(id, sent).unwrap();
                screen.push_str(&String::from_utf8_lossy(&chunk));
                if chunk.windows(4).any(|s| s == b"\x1b[6n") {
                    app.write(id, "\x1b[1;1R".into()).unwrap();
                }
                if !trusted
                    && screen.contains("confirm")
                    && screen.contains("Yes,")
                    && screen.contains("No,")
                {
                    thread::sleep(Duration::from_millis(900));
                    app.write(id, "\x1b[B".into()).unwrap();
                    thread::sleep(Duration::from_millis(300));
                    app.write(id, "\r".into()).unwrap();
                    trusted = true;
                }
            }
        }
    };
    let enter = |s: &str| {
        app.write(id, s.into()).unwrap();
        thread::sleep(Duration::from_millis(320));
        app.write(id, "\r".into()).unwrap();
    };
    let state = |name: &str| lock(&session.live).status.zustand == name;
    until("startup", &|| {
        lock(&session.live)
            .record
            .as_ref()
            .unwrap()
            .transcript
            .is_some()
    });
    until("activity file for this session", &|| {
        Session::activity(&lock(&session.live)).is_some()
    });
    // The UI paints after the registry is first created.
    thread::sleep(Duration::from_millis(1200));
    fs::write(folder.join("phase"), "allow").unwrap();
    enter("PROBE_ALLOW");
    until("allow prompt", &|| state("wartet"));
    thread::sleep(Duration::from_millis(1400));
    app.write(id, "\r".into()).unwrap();
    until("approval resumes work", &|| {
        state("arbeitet") && folder.join("allow.txt").exists()
    });
    until("stop after approval", &|| state("startet"));
    fs::write(folder.join("phase"), "deny").unwrap();
    enter("PROBE_DENY");
    until("denial prompt", &|| state("wartet"));
    thread::sleep(Duration::from_millis(1400));
    app.write(id, "\x1b".into()).unwrap();
    app.stop(id).unwrap();
    until("idle after manual denial", &|| state("startet"));
    app.stop(id).unwrap();
    assert!(!folder.join("deny.txt").exists());
    assert_eq!(escapes.load(std::sync::atomic::Ordering::SeqCst), 1);
    enter("/clear");
    until("clear", &|| {
        projects::records(&app.dir)
            .unwrap()
            .first()
            .is_some_and(|r| r.session != first && r.transcript.is_some())
    });
    let switched = projects::records(&app.dir).unwrap().remove(0);
    assert_eq!(
        switched.transcript.unwrap().file_stem().unwrap().to_str(),
        Some(switched.session.to_string().as_str())
    );
    thread::sleep(Duration::from_millis(600));
    enter(&format!("/resume {first}"));
    until("resume", &|| {
        projects::records(&app.dir)
            .unwrap()
            .first()
            .is_some_and(|r| r.session == first && r.transcript.is_some())
    });
    assert!(!process.wait(2200).unwrap());
    assert!(!lock(&session.live).closing);
    app.close(id).unwrap();
    let end = fs::read_to_string(folder.join("last-end")).unwrap();
    assert!(!matches!(end.as_str(), "clear" | "resume" | ""));
    let transcript = projects::records(&app.dir)
        .unwrap()
        .pop()
        .unwrap()
        .transcript
        .unwrap();
    let history = fs::read_to_string(transcript).unwrap();
    assert!(
        history
            .lines()
            .all(|s| serde_json::from_str::<Value>(s).is_ok())
            && history.contains("PROBE_DENY")
    );
    println!("Last SessionEnd reason after console close: {end:?}; transcript complete");
    assert!(process.wait(0).unwrap());
    println!(
        "Claude PID {pid}: approval, denial, one manual Escape, /clear, /resume and close passed"
    );
}
