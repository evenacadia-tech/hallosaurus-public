use super::*;
use std::{
    env,
    ffi::OsString,
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::ipc::InvokeResponseBody;

#[track_caller]
fn wait_for(mut test: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(8);
    while !test() {
        assert!(Instant::now() < deadline, "timed out");
        thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn nested_repository_reports_clear_the_channel_timeout() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let folder = base.join("Projekt-B");
    let repo = folder.join("projekt-b");
    let connector = repo.join("werkzeuge/hallosaurus");
    let sibling = folder.join("projekt-b-alt");
    fs::create_dir_all(&connector).unwrap();
    fs::create_dir(&sibling).unwrap();
    let app = Controller::new(base.clone());
    lock(&app.selection).access = Access::Human("Ben".into());
    let id = app
        .attach(Channel::new(|_| Ok(())), Channel::new(|_| Ok(())))
        .unwrap();
    let session = app.session(id).unwrap();
    let service = crate::hooks::Service::bind().unwrap();
    let settings = service.settings(&base).unwrap();
    let record = Record {
        person: "Ben".into(),
        project: "projekt-b".into(),
        folder: folder.clone(),
        session: Uuid::new_v4(),
        transcript: None,
    };
    let shell = PathBuf::from(env::var_os("ComSpec").unwrap());
    let term = pty::spawn(&shell, &["/d".into(), "/q".into()], &folder, &[], 80, 24).unwrap();
    let pid = term.pid;
    let owner = format!("kanal-{pid}");
    let seat_file = base.join("seat.json");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    fs::write(
        &seat_file,
        json!({"art":"kanal","sitzung":owner,"lebenszeichen":now}).to_string(),
    )
    .unwrap();
    session.connect_terminal(
        term,
        record,
        connector.clone(),
        seat_file,
        settings,
        service,
    );
    assert_eq!(
        lock(&session.live).status.hinweis.as_deref(),
        Some("Kanal verbindet …")
    );

    let mut row = json!({"launchId":id.launch_id,"generation":id.generation,"projekt":"projekt-b",
        "sitzung":owner,"reporterPid":pid,"kanalBereit":true});
    let initial_deadline = lock(&session.live).contact_deadline.unwrap();
    for foreign in [&base, &sibling, &connector] {
        row["folder"] = json!(foreign);
        assert!(
            session.connector(&row).is_none(),
            "unexpected report from {foreign:?}"
        );
    }
    assert_eq!(lock(&session.live).contact_deadline, Some(initial_deadline));
    // Advance the deadline without delaying the test or starting a real Claude session.
    lock(&session.live).contact_deadline = Some(Instant::now());
    session.expired();
    assert_eq!(
        lock(&session.live).status.hinweis.as_deref(),
        Some("Kanal ohne Antwort · Terminal prüfen")
    );

    row["folder"] = json!(repo);
    row["kanalBereit"] = json!(false);
    assert_eq!(session.connector(&row), Some(json!({"release":false})));
    assert_eq!(
        lock(&session.live).status.hinweis.as_deref(),
        Some("Kanal verbindet …")
    );
    row["kanalBereit"] = json!(true);
    assert_eq!(session.connector(&row), Some(json!({"release":false})));
    assert_eq!(lock(&session.live).status.zustand, "bereit");
    assert!(lock(&session.live).status.hinweis.is_none());

    row["partner"] = json!({"phase":"notice","planId":1});
    assert_eq!(
        session.connector(&row),
        Some(json!({"cancel":false,"halted":false}))
    );
    row["folder"] = json!(sibling);
    assert!(session.connector(&row).is_none());
    app.write(id, "exit\r".into()).unwrap();
    app.close(id).unwrap();
}

#[test]
fn hooks_and_connector_drive_only_the_attached_terminal() {
    let root = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(root.path()).unwrap();
    let folder = base.join("projekt-b");
    let neighbor = base.join("nachbar");
    fs::create_dir(&folder).unwrap();
    fs::create_dir(&neighbor).unwrap();
    let app = Controller::new(folder.join("data"));
    assert_eq!(
        app.authorize(app.page(), "123".into()).unwrap()["demo"],
        true
    );
    let outputs = Arc::new(AtomicU64::new(0));
    let count = outputs.clone();
    let output = Channel::new(move |body| {
        if let InvokeResponseBody::Raw(bytes) = body {
            count.fetch_add(bytes.len() as u64, Ordering::SeqCst);
        } else {
            panic!("expected raw bytes")
        }
        Ok(())
    });
    let wire_status = Arc::new(Mutex::new(Value::Null));
    let latest = wire_status.clone();
    let status = Channel::new(move |body| {
        let InvokeResponseBody::Json(body) = body else {
            panic!("expected JSON status")
        };
        let message: Value = serde_json::from_str(&body).unwrap();
        assert!(message["hintergrund"]
            .as_array()
            .unwrap()
            .iter()
            .all(Value::is_string));
        *lock(&latest) = message;
        Ok(())
    });
    assert_eq!(
        app.attach(output.clone(), status.clone())
            .err()
            .unwrap()
            .code,
        "demo"
    );
    lock(&app.selection).access = Access::Human("Anna".into());
    let id = app.attach(output.clone(), status.clone()).unwrap();
    let s = app.session(id).unwrap();
    let record = Record {
        person: "Anna".into(),
        project: "projekt-b".into(),
        folder: folder.clone(),
        session: Uuid::new_v4(),
        transcript: None,
    };
    let service = crate::hooks::Service::bind().unwrap();
    let vars = service.environment(id.launch_id);
    let vars_map: std::collections::HashMap<_, _> = vars.iter().cloned().collect();
    fs::create_dir_all(&app.dir).unwrap();
    let settings = service.settings(&app.dir).unwrap();
    assert!(!fs::read_to_string(settings.path())
        .unwrap()
        .contains(&vars_map["HALLO_TOKEN"]));
    let seat_file = folder.join("seat.json");
    let module =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../session/desktop-reporter.mjs");
    let js = folder.join("connector.mjs");
    fs::write(
        &js,
        r#"import {readFileSync,writeFileSync} from 'node:fs';import {pathToFileURL} from 'node:url';
const {acceptsChannel,createDesktopReporter}=await import(pathToFileURL(process.argv[2]));
const sitzung='kanal-'+process.pid,seat={sitzung,art:'kanal',lebenszeichen:Date.now()};
const context={projekt:'projekt-b',folder:process.cwd(),sitzung};
if(await acceptsChannel({...context,projekt:'projekt-a'}) || !await acceptsChannel(context))process.exit(2);
writeFileSync('seat.json',JSON.stringify(seat));
const reporter=createDesktopReporter({...context,release(){
 writeFileSync('seat.json',JSON.stringify({...seat,lebenszeichen:0}));
}});
reporter.subscribed(true);reporter.seat(true);reporter.fetched(true);
const probe=`import {writeFileSync} from 'node:fs';import {pathToFileURL} from 'node:url';
 const {acceptsChannel}=await import(pathToFileURL(process.argv[1]));
 const answers=[];
 for(const pid of [process.pid,process.ppid]) answers.push(await acceptsChannel({projekt:'projekt-b',folder:process.cwd(),sitzung:'kanal-'+pid}));
 writeFileSync('nested-reports',JSON.stringify(answers));`;
(await import('node:child_process')).spawn(process.execPath,['--input-type=module','-e',probe,process.argv[2]],{stdio:'ignore'});
process.on('SIGHUP',()=>{
 const released=JSON.parse(readFileSync('seat.json','utf8')).lebenszeichen===0;
 writeFileSync('console-close',released?'released first':'seat occupied');
 process.exit(0);
});
let escapes=0;process.stdin.setRawMode(true);process.stdin.on('data',data=>{
 for (const b of data){if(b==27)writeFileSync('stops',String(++escapes))}
 if(data.includes(65)) process.stdout.write('output\r\n'.repeat(50000),()=>writeFileSync('drained','1'));
});"#,
    )
    .unwrap();
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join("node.exe"))
        .find(|p| p.is_file())
        .unwrap();
    let term = pty::spawn(
        &node,
        &[OsString::from(js), OsString::from(module)],
        &folder,
        &vars,
        80,
        24,
    )
    .unwrap();
    let pid = term.pid;
    s.connect_terminal(
        term,
        record.clone(),
        folder.join("werkzeuge/hallosaurus"),
        seat_file.clone(),
        settings,
        service,
    );
    wait_for(|| lock(&s.live).status.kanal_bereit);
    wait_for(|| {
        fs::read_to_string(folder.join("nested-reports")).is_ok_and(|s| s == "[false,false]")
    });
    let nested = json!({"launchId":id.launch_id,"projekt":"projekt-b","folder":folder,"sitzung":format!("kanal-{}",std::process::id()),"reporterPid":std::process::id(),"kanalBereit":false,"released":false});
    assert!(s.connector(&nested).is_none());
    let mut another = nested;
    another["sitzung"] = json!(format!("kanal-{pid}"));
    assert!(s.connector(&another).is_none());
    assert_eq!(lock(&s.live).status.zustand, "bereit");
    assert_eq!(lock(&wire_status)["hintergrund"], json!([]));
    app.write(id, "A".into()).unwrap();
    wait_for(|| outputs.load(Ordering::SeqCst) == 128 * 1024);
    thread::sleep(Duration::from_millis(120));
    assert_eq!(outputs.load(Ordering::SeqCst), 128 * 1024);
    assert!(app.ack(id, 128 * 1024 + 1).is_err());
    app.ack(id, 128 * 1024).unwrap();
    wait_for(|| outputs.load(Ordering::SeqCst) > 128 * 1024);
    wait_for(|| {
        app.ack(id, outputs.load(Ordering::SeqCst)).unwrap();
        folder.join("drained").is_file()
    });
    app.resize(id, 80, 24).unwrap();
    app.resize(id, 90, 30).unwrap();
    app.resize(id, 90, 30).unwrap();
    assert!(app.resize(id, 0, 30).is_err());
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    let transcript = folder.join(format!("{}.jsonl", record.session));
    let post = |body: Value, token: &str| {
        client
            .post(format!("http://127.0.0.1:{}/hook", vars_map["HALLO_PORT"]))
            .bearer_auth(token)
            .json(&body)
            .send()
            .unwrap()
            .status()
            .as_u16()
    };
    let send = |name: &str, token: &str, session: Uuid| {
        post(
            json!({"hook_event_name":name,"session_id":session,"cwd":neighbor,"transcript_path":transcript,"permission_mode":"auto"}),
            token,
        )
    };
    let token = &vars_map["HALLO_TOKEN"];
    assert_eq!(send("UserPromptSubmit", "wrong", record.session), 403);
    assert_eq!(send("UserPromptSubmit", token, Uuid::new_v4()), 409);
    assert_eq!(
        post(
            json!({"hook_event_name":"Stop","session_id":Uuid::new_v4(),"cwd":folder}),
            token
        ),
        409
    );
    assert_eq!(send("UserPromptSubmit", token, record.session), 204);
    assert_eq!(lock(&s.live).status.zustand, "arbeitet");
    assert_eq!(send("PermissionRequest", token, record.session), 204);
    assert_eq!(lock(&s.live).status.zustand, "wartet");
    let stop_with = |tasks: Value| {
        post(
            json!({
                "session_id":record.session, "cwd":folder, "hook_event_name":"Stop", "background_tasks":tasks,
            }),
            token,
        )
    };
    let tasks = json!([
        {"id":"t1","type":"shell","description":"Run tests","command":"npm test"},
        {"id":"t2","type":"workflow","name":"Prüfung"}
    ]);
    let expected = json!(["npm test", "Arbeitsablauf „Prüfung“"]);
    assert_eq!(stop_with(tasks), 204);
    assert_eq!(lock(&wire_status)["hintergrund"], expected);
    assert_eq!(send("Stop", token, record.session), 204);
    assert_eq!(lock(&wire_status)["hintergrund"], expected);
    assert_eq!(send("UserPromptSubmit", token, record.session), 204);
    assert_eq!(lock(&wire_status)["hintergrund"], expected);
    app.stop(id).unwrap();
    app.stop(id).unwrap();
    assert_eq!(lock(&s.live).status.zustand, "unterbrechung");
    assert_eq!(lock(&wire_status)["hinweis"], "Stopp angefordert");
    assert_eq!(lock(&wire_status)["hintergrund"], expected);
    wait_for(|| fs::read_to_string(folder.join("stops")).is_ok_and(|v| v == "1"));
    assert_eq!(send("StopFailure", token, record.session), 204);
    assert_eq!(lock(&s.live).status.zustand, "bereit");
    assert_ne!(lock(&wire_status)["hinweis"], "Stopp angefordert");
    assert_eq!(lock(&wire_status)["hintergrund"], expected);
    let activity = folder.join("activity.json");
    lock(&s.live).native.as_mut().unwrap().activity_file = Some(activity.clone());
    let state = |status: &str, stamp: u64| {
        fs::write(&activity,json!({"pid":pid,"sessionId":record.session,"cwd":neighbor,"status":status,"statusUpdatedAt":stamp}).to_string()).unwrap()
    };
    state("waiting", 1);
    assert_eq!(send("PermissionRequest", token, record.session), 204);
    app.write(id, "\x1b".into()).unwrap();
    app.stop(id).unwrap();
    state("idle", 2);
    wait_for(|| lock(&s.live).status.zustand == "bereit");
    app.stop(id).unwrap();
    wait_for(|| fs::read_to_string(folder.join("stops")).is_ok_and(|v| v == "2"));
    assert_eq!(send("PermissionRequest", token, record.session), 204);
    assert_eq!(send("PostToolUse", token, record.session), 204);
    assert_eq!(lock(&wire_status)["zustand"], "arbeitet");
    assert_eq!(stop_with(json!([])), 204);
    assert_eq!(lock(&wire_status)["hintergrund"], json!([]));
    assert_eq!(stop_with(json!([{"type":"monitor","id":"m1"}])), 204);
    assert_eq!(
        projects::records(&app.dir).unwrap()[0].transcript,
        Some(transcript.clone())
    );
    let switched = Uuid::new_v4();
    for (reason, from, to) in [
        ("clear", record.session, switched),
        ("resume", switched, record.session),
    ] {
        assert_eq!(
            post(
                json!({"hook_event_name":"SessionEnd","reason":reason,"session_id":from,"cwd":neighbor}),
                token
            ),
            204
        );
        let path = folder.join(format!("{to}.jsonl"));
        let mut start = json!({"hook_event_name":"SessionStart","source":reason,"session_id":to,
            "transcript_path":path,"cwd":neighbor});
        assert_eq!(post(start.clone(), token), 409);
        start["cwd"] = json!(folder);
        assert_eq!(post(start, token), 204);
        assert_eq!(send("UserPromptSubmit", token, from), 409);
        let saved = projects::records(&app.dir).unwrap().pop().unwrap();
        assert_eq!(saved.session, to);
        assert_eq!(saved.transcript, Some(path));
        assert!(!lock(&s.live).closing);
    }
    assert_eq!(stop_with(json!([{"type":"monitor","id":"m1"}])), 204);
    app.close(id).unwrap();
    assert_eq!(
        fs::read_to_string(folder.join("console-close")).unwrap(),
        "released first"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(seat_file).unwrap()).unwrap()["lebenszeichen"],
        0
    );
    assert_eq!(lock(&s.live).status.zustand, "aus");
    assert_eq!(
        lock(&wire_status)["hintergrund"],
        json!(["Überwachung „m1“"])
    );
    let next = app.attach(output, status).unwrap();
    assert_ne!(next.generation, id.generation);
    assert_eq!(app.write(id, "X".into()).unwrap_err().code, "stale_launch");
    app.close(next).unwrap();
    assert_eq!(lock(&wire_status)["hintergrund"], json!([]));
}

#[test]
fn stop_falls_back_to_hooks_when_the_cli_activity_record_is_unusable() {
    use std::os::windows::fs::OpenOptionsExt;
    let temp = tempfile::tempdir().unwrap();
    let folder = dunce::canonicalize(temp.path()).unwrap();
    let app = Controller::new(folder.clone());
    lock(&app.selection).access = Access::Human("Test".into());
    let id = app
        .attach(Channel::new(|_| Ok(())), Channel::new(|_| Ok(())))
        .unwrap();
    let session = app.session(id).unwrap();
    let service = crate::hooks::Service::bind().unwrap();
    let settings = service.settings(&folder).unwrap();
    let recorder = r#"const fs=require('node:fs'); let escapes=0, checks=0;
process.stdin.setRawMode(true); process.stdin.on('data', data=>{
  for(const b of data) {
    if(b===27) escapes++;
    if(b===63) fs.writeFileSync('check-'+(++checks),String(escapes));
  }
}); fs.writeFileSync('ready','1')"#;
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join("node.exe"))
        .find(|p| p.is_file())
        .unwrap();
    let term = pty::spawn(&node, &["-e".into(), recorder.into()], &folder, &[], 80, 24).unwrap();
    let pid = term.pid;
    let sid = Uuid::new_v4();
    let record = Record {
        person: "Test".into(),
        project: "projekt-b".into(),
        folder: folder.clone(),
        session: sid,
        transcript: None,
    };
    session.connect_terminal(
        term,
        record,
        folder.join("werkzeuge/hallosaurus"),
        folder.join("seat.json"),
        settings,
        service,
    );
    wait_for(|| folder.join("ready").exists());
    let file = folder.join("activity.json");
    lock(&session.live).native.as_mut().unwrap().activity_file = Some(file.clone());
    let hook = |name: &str| {
        assert!(session.hook(&json!({"hook_event_name":name,"session_id":sid,"cwd":folder})))
    };
    let row = |status: &str, stamp: u64| json!({"pid":pid,"sessionId":sid,"cwd":folder,"status":status,"statusUpdatedAt":stamp});
    let mut checks = 0;
    let mut check_stops = |expected: usize, case: &str| {
        app.stop(id).unwrap();
        app.stop(id).unwrap();
        // The marker follows both Stop commands on the same ConPTY input stream.
        app.write(id, "?".into()).unwrap();
        checks += 1;
        let result = folder.join(format!("check-{checks}"));
        wait_for(|| fs::read_to_string(&result).is_ok_and(|s| !s.is_empty()));
        assert_eq!(
            fs::read_to_string(result).unwrap(),
            expected.to_string(),
            "{case}"
        );
    };
    let mut escapes = 0;
    for case in [
        "missing",
        "locked",
        "malformed JSON",
        "changed schema",
        "unknown status",
        "foreign PID",
        "foreign session",
    ] {
        fs::write(&file, row("waiting", 1).to_string()).unwrap();
        hook("PermissionRequest");
        app.write(id, "\r".into()).unwrap();
        fs::write(&file, row("idle", 2).to_string()).unwrap();
        wait_for(|| lock(&session.live).status.zustand == "startet");
        check_stops(escapes, case);

        let _exclusive = {
            let _guard = lock(&session.live);
            match case {
                "locked" => Some(
                    fs::OpenOptions::new()
                        .read(true)
                        .share_mode(0)
                        .open(&file)
                        .unwrap(),
                ),
                "missing" => {
                    fs::remove_file(&file).unwrap();
                    None
                }
                _ => {
                    let contents = match case {
                        "malformed JSON" => "{".into(),
                        "changed schema" => json!({"status":"idle","updated":3}).to_string(),
                        "unknown status" => row("future-state", 3).to_string(),
                        "foreign PID" => {
                            let mut v = row("idle", 3);
                            v["pid"] = json!(0);
                            v.to_string()
                        }
                        "foreign session" => {
                            let mut v = row("idle", 3);
                            v["sessionId"] = json!(Uuid::new_v4());
                            v.to_string()
                        }
                        _ => unreachable!(),
                    };
                    fs::write(&file, contents).unwrap();
                    None
                }
            }
        };
        wait_for(|| lock(&session.live).status.zustand == "wartet");
        escapes += 1;
        check_stops(escapes, case);
        hook("UserPromptSubmit");
        escapes += 1;
        check_stops(escapes, case);
        hook("Stop");
        check_stops(escapes, case);
    }
    fs::write(&file, row("idle", 9).to_string()).unwrap();
    hook("UserPromptSubmit");
    check_stops(escapes + 1, "old idle record after a new prompt");
    hook("Stop");
    fs::write(&file, row("busy", 10).to_string()).unwrap();
    check_stops(escapes + 1, "busy record after the Stop hook");
    session.shutdown(false);
}

#[test]
fn reloading_revokes_launch_without_waiting_for_start_gate() {
    let app = Arc::new(Controller::new(PathBuf::new()));
    lock(&app.selection).access = Access::Human("Test".into());
    let id = app
        .attach(Channel::new(|_| Ok(())), Channel::new(|_| Ok(())))
        .unwrap();
    let guard = lock(&app.gate);
    let (done, received) = std::sync::mpsc::channel();
    app.shutdown_async(move || done.send(()).unwrap());
    assert!(received.try_recv().is_err());
    assert_eq!(app.session(id).err().unwrap().code, "not_authorized");
    drop(guard);
    received.recv_timeout(Duration::from_secs(3)).unwrap();
    assert!(lock(&app.selection).retiring.is_empty());
    assert_eq!(
        app.authorize(0, "123".into()).unwrap_err().code,
        "stale_launch"
    );
    assert_eq!(app.person().unwrap_err().code, "not_authorized");
}

#[test]
fn probe_locks_projects_folder_dialog_and_claude_start_for_a_signed_in_human() {
    let unknown = Launch {
        launch_id: Uuid::new_v4(),
        generation: 99,
    };
    // The same human passes these gates in the real app, so a probe error below is the lock,
    // not a missing login.
    let real = Controller::new(PathBuf::new());
    lock(&real.selection).access = Access::Human("Anna".into());
    assert_eq!(real.folder_picker().unwrap(), "Anna");
    assert_eq!(
        real.start(unknown, "unbekannt", 80, 24).unwrap_err().code,
        "stale_launch"
    );
    real.attach(Channel::new(|_| Ok(())), Channel::new(|_| Ok(())))
        .unwrap();

    let probe = Controller::new(PathBuf::new()).with_probe(true);
    lock(&probe.selection).access = Access::Human("Anna".into());
    assert_eq!(probe.suggestions().unwrap_err().code, "probe");
    assert_eq!(probe.folder_picker().unwrap_err().code, "probe");
    assert_eq!(probe.check_folder("unbekannt").unwrap_err().code, "probe");
    assert_eq!(
        probe
            .attach(Channel::new(|_| Ok(())), Channel::new(|_| Ok(())))
            .err()
            .unwrap()
            .code,
        "probe"
    );
    assert!(lock(&probe.selection).active.is_none());
    assert_eq!(
        probe.start(unknown, "unbekannt", 80, 24).unwrap_err().code,
        "probe"
    );
    // Chat sign-in stays untouched; only the Claude side is locked.
    assert_eq!(probe.person().unwrap(), "Anna");
}

#[test]
fn quitting_from_the_tray_ends_the_terminal_child_through_the_job_object() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let connector = base.join("konnektor");
    fs::create_dir(&connector).unwrap();
    let app = Arc::new(Controller::new(base.join("data")));
    lock(&app.selection).access = Access::Human("Anna".into());
    let id = app
        .attach(Channel::new(|_| Ok(())), Channel::new(|_| Ok(())))
        .unwrap();
    let session = app.session(id).unwrap();
    let service = crate::hooks::Service::bind().unwrap();
    let settings = service.settings(&base).unwrap();
    let record = Record {
        person: "Anna".into(),
        project: "projekt-b".into(),
        folder: base.clone(),
        session: Uuid::new_v4(),
        transcript: None,
    };
    // A harmless stand-in for claude.exe: an idle command prompt in the session's job object.
    let shell = PathBuf::from(env::var_os("ComSpec").unwrap());
    let term = pty::spawn(&shell, &["/d".into(), "/q".into()], &base, &[], 80, 24).unwrap();
    let pid = term.pid;
    assert!(pty::job_contains(&term.job, pid));
    session.connect_terminal(
        term,
        record,
        connector,
        base.join("seat.json"),
        settings,
        service,
    );
    assert!(!pty::process_gone(pid));

    // A call rings while the app is quit: the ring stops before Claude's shutdown has finished.
    let (_, ton, klingel) = crate::anruf::testhilfen::testklingel();
    klingel.starten(12, None).unwrap();
    let gate = lock(&app.gate);
    let (done, received) = std::sync::mpsc::channel();
    crate::infobereich::herunterfahren(&app, &klingel, move || done.send(()).unwrap());
    assert_eq!(ton.gezaehlt(), (1, 1), "silent before the shutdown runs");
    assert!(received.try_recv().is_err(), "the shutdown waits for the device gate");
    drop(gate);
    received.recv_timeout(Duration::from_secs(15)).unwrap();
    wait_for(|| pty::process_gone(pid));
    assert_eq!(app.person().unwrap_err().code, "not_authorized");
}
