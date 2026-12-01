use super::*;
use std::{
    env,
    process::{Child, Command, Stdio},
};
use tauri::ipc::InvokeResponseBody;

struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn two_controllers_stop_before_the_remote_updates_its_branch() {
    stop_during_push("pre-receive")
}

#[test]
fn two_controllers_stop_after_the_remote_updates_its_branch() {
    stop_during_push("post-receive")
}

fn stop_during_push(receive_hook: &str) {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join("node.exe"))
        .find(|p| p.is_file())
        .unwrap();
    let script =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/support/partner-stop.mjs");
    let _server = Server(
        Command::new(&node)
            .arg(&script)
            .arg("server")
            .arg(&root)
            .arg(receive_hook)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let wait = |label: &str, check: &mut dyn FnMut() -> bool| {
        let until = Instant::now() + Duration::from_secs(75);
        while !check() {
            for file in ["server-error", "worker-error-Anna", "worker-error-Ben"] {
                if let Ok(err) = fs::read_to_string(root.join(file)) {
                    panic!("{label}: {err}")
                }
            }
            assert!(Instant::now() < until, "{label}: timed out");
            thread::sleep(Duration::from_millis(40));
        }
    };
    let read = |name: &str| fs::read_to_string(root.join(name)).unwrap_or_default();
    wait("fixture database", &mut || {
        serde_json::from_str::<Value>(&read("config")).is_ok()
    });
    let config: Value = serde_json::from_str(&read("config")).unwrap();
    let launch = |name: &str| {
        let folder = root.join(name);
        let mut app = Controller::new(root.join(format!("data-{name}")));
        app.plan_server = PlanServer {
            url: config["url"].as_str().unwrap().into(),
            public_key: "fixture-public".into(),
        };
        lock(&app.selection).access = Access::Human(name.into());
        lock(&app.selection).key = Some(Arc::from(format!("fixture-{name}")));
        let statuses = Arc::new(Mutex::new(Vec::<Value>::new()));
        let log = statuses.clone();
        let id = app
            .attach(
                Channel::new(|_| Ok(())),
                Channel::new(move |body| {
                    if let InvokeResponseBody::Json(s) = body {
                        lock(&log).push(serde_json::from_str(&s).unwrap())
                    }
                    Ok(())
                }),
            )
            .unwrap();
        let s = app.session(id).unwrap();
        let service = crate::hooks::Service::bind().unwrap();
        let mut vars = service.environment(id.launch_id);
        vars.push(("HALLO_GENERATION".into(), id.generation.to_string()));
        fs::create_dir_all(&app.dir).unwrap();
        let settings = service.settings(&app.dir).unwrap();
        let sid = Uuid::new_v4();
        let record = Record {
            person: name.into(),
            project: "projekt-a".into(),
            folder: folder.clone(),
            session: sid,
            transcript: None,
        };
        let term = pty::spawn(
            &node,
            &[
                script.as_os_str().into(),
                "worker".into(),
                root.as_os_str().into(),
                name.into(),
                sid.to_string().into(),
            ],
            &folder,
            &vars,
            90,
            28,
        )
        .unwrap();
        s.connect_terminal(
            term,
            record,
            folder.join("tools/hallosaurus"),
            folder.join(".git/seat.json"),
            settings,
            service,
        );
        (app, id, statuses)
    };
    let (anna, launch_a, statuses) = launch("Anna");
    let (ben, launch_b, peer_statuses) = launch("Ben");
    wait(
        "parallel npm test, independent npm test and git pre-receive",
        &mut || {
            ["started-Anna", "started-independent", "push-running"]
                .iter()
                .all(|n| root.join(n).exists())
        },
    );
    // Chat selection is a renderer concern. A connector from Projekt-B or a retired launch is rejected.
    let session = anna.session(launch_a).unwrap();
    let pid = lock(&session.live).native.as_ref().unwrap().pid;
    let mut forged = json!({"launchId":launch_a.launch_id,"generation":launch_a.generation,"projekt":"projekt-b","folder":root.join("Anna"),"reporterPid":pid,"sitzung":format!("kanal-{pid}"),"partner":{"phase":"notice","planId":config["primary"]}});
    assert!(session.connector(&forged).is_none());
    forged["projekt"] = json!("projekt-a");
    forged["generation"] = json!(launch_a.generation + 1);
    assert!(session.connector(&forged).is_none());

    fs::write(root.join("browser-launch"), serde_json::to_vec(&launch_a).unwrap()).unwrap();
    wait("Stopp in the Projekt-B chat", &mut || {
        serde_json::from_str::<Launch>(&read("button-request")).is_ok()
    });
    let clicked = serde_json::from_str::<Launch>(&read("button-request")).unwrap();
    anna.stop(clicked).unwrap();
    anna.stop(clicked).unwrap();
    wait("own Esc before successful delivery", &mut || {
        read("esc-Anna") == "1" && read("attempts") == "2"
    });
    assert_eq!(read("esc-Ben"), "");
    let independent_pid: u32 = read("started-independent").parse().unwrap();
    assert!(!pty::process_gone(independent_pid));
    let has_hint = |rows: &Arc<Mutex<Vec<Value>>>, hint: &str| {
        lock(rows).last().is_some_and(|v| v["hinweis"] == hint)
    };
    wait("verified local halt and outstanding peer", &mut || {
        has_hint(
            &statuses,
            "Gestoppt · Ben bestätigt noch",
        )
    });
    fs::write(
        root.join("browser-hint"),
        serde_json::to_vec(lock(&statuses).last().unwrap()).unwrap(),
    )
    .unwrap();
    anna.stop(launch_a).unwrap(); // The older, still-running independent operation must stay untouched.
    fs::write(root.join("deliver-stop"), "1").unwrap();
    wait(
        "peer Esc, remote ref checked and identical retry",
        &mut || {
            read("esc-Ben") == "1" && root.join("verified-ref").exists() && read("attempts") == "3"
        },
    );
    wait(
        "empty push job before Claude confirms its halt",
        &mut || root.join("tool-ended-before-hook").exists(),
    );
    assert!(!root.join("receipt-attempt-Ben").exists());
    assert!(has_hint(&peer_statuses, "Stopp angefordert"));
    fs::write(root.join("release-peer-hook"), "1").unwrap();
    wait("peer local halt", &mut || {
        has_hint(
            &peer_statuses,
            "Gestoppt · Anna bestätigt noch",
        )
    });
    assert!(!root.join("both").exists());
    assert!(!pty::process_gone(independent_pid));
    fs::write(root.join("allow-peer-receipt"), "1").unwrap();
    wait("two receipts from SQL and cleared messages", &mut || {
        root.join("both").exists()
            && !has_hint(
                &statuses,
                "Gestoppt · Ben bestätigt noch",
            )
            && !has_hint(
                &peer_statuses,
                "Gestoppt · Anna bestätigt noch",
            )
    });
    fs::write(root.join("finish-independent"), "1").unwrap();
    wait("independent work finishes normally", &mut || {
        root.join("independent-done").exists()
    });
    assert_eq!(
        (read("esc-Anna"), read("esc-Ben")),
        ("1".into(), "1".into())
    );
    wait("Projekt-B visible beside the Projekt A stop hint", &mut || {
        root.join("browser-done").exists()
    });
    anna.close(launch_a).unwrap();
    ben.close(launch_b).unwrap();
}
