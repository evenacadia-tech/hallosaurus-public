use super::*;
use std::thread;
use tiny_http::{Method, Response, Server};

#[test]
fn executable_prefers_native_then_path_then_npm_prefixes() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let app_data = temp.path().join("AppData/Roaming");
    let prefix = temp.path().join("custom npm");
    let path_bin = temp.path().join("bin");
    let path = env::join_paths([&prefix, &path_bin]).unwrap();
    let find = || find_executable(&home, &path, Some(&app_data));
    let create = |file: &Path| {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, b"").unwrap();
    };

    let package_bin = Path::new("node_modules/@anthropic-ai/claude-code/bin/claude.exe");
    let default_npm = app_data.join("npm").join(package_bin);
    let custom_npm = prefix.join(package_bin);
    create(&custom_npm);
    assert_eq!(find(), None);
    create(&default_npm);
    assert_eq!(find(), Some(default_npm));
    create(&prefix.join("claude.cmd"));
    assert_eq!(find(), Some(custom_npm));
    let direct = path_bin.join("claude.exe");
    create(&direct);
    assert_eq!(find(), Some(direct));
    let native = home.join(".local/bin/claude.exe");
    create(&native);
    assert_eq!(find(), Some(native));
}

#[test]
fn unsigned_cli_reports_its_ui_error_code() {
    let dir = tempfile::tempdir().unwrap();
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|path| path.join("node.exe"))
        .find(|path| path.is_file())
        .unwrap();
    fs::write(
        dir.path().join("auth"),
        "process.exit(process.argv[2] === 'status' ? 1 : 0)",
    )
    .unwrap();
    assert_eq!(
        auth(&node, dir.path()).unwrap_err().code,
        "claude_not_logged_in"
    );
}

#[test]
#[ignore = "requires a signed-in local Claude Code installation"]
fn installed_cli_checks_login_and_recognizes_a_missing_conversation() {
    let dir = tempfile::tempdir().unwrap();
    let exe = executable().unwrap();
    auth(&exe, dir.path()).unwrap();
    let record = Record {
        person: "Test".into(),
        project: "projekt-b".into(),
        folder: dir.path().into(),
        session: Uuid::new_v4(),
        transcript: None,
    };
    assert!(missing_conversation(&exe, &record).unwrap());
}

#[test]
fn project_needs_matching_local_registration_and_server() {
    let temp = tempfile::tempdir().unwrap();
    for (channel, server, subdir) in [
        ("projekt-b", "hallosaurus-projekt-b", "werkzeuge"),
        ("projekt-a", "hallosaurus-projekt-a", "tools"),
    ] {
        let connector = temp.path().join(subdir).join("hallosaurus");
        fs::create_dir_all(&connector).unwrap();
        let file = connector.join("kanal.mjs");
        fs::write(&file, "").unwrap();
        let mut entry =
            json!({"mcpServers":{server:{"type":"stdio","command":"node","args":[file]}}});
        let mut config = json!({"url":URL, "oeffentlicher_schluessel":PUBLIC_KEY,"kanal":channel});
        let config_path = connector.join("verbindung.json");
        fs::write(&config_path, config.to_string()).unwrap();
        let found = from_registration(temp.path(), &entry, channel).unwrap();
        assert_eq!(found.server(), server);
        assert_eq!(found.pfad, dunce::canonicalize(temp.path()).unwrap());
        config["url"] = json!("https://wrong.invalid");
        fs::write(&config_path, config.to_string()).unwrap();
        assert_eq!(
            from_registration(temp.path(), &entry, channel)
                .unwrap_err()
                .code,
            "unsupported_folder"
        );
        config["url"] = json!(URL);
        config["oeffentlicher_schluessel"] = json!("other");
        fs::write(&config_path, config.to_string()).unwrap();
        assert!(from_registration(temp.path(), &entry, channel).is_err());
        config["oeffentlicher_schluessel"] = json!(PUBLIC_KEY);
        fs::write(&config_path, config.to_string()).unwrap();
        let wrong = connector.join("other.mjs");
        fs::write(&wrong, "").unwrap();
        entry["mcpServers"][server]["args"] = json!([wrong]);
        assert!(from_registration(temp.path(), &entry, channel).is_err());
    }
}

fn write_projekt_b_connector(dir: &Path) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let script = dir.join("kanal.mjs");
    fs::write(&script, "").unwrap();
    let config = json!({"url": URL, "oeffentlicher_schluessel": PUBLIC_KEY, "kanal": "projekt-b"});
    fs::write(dir.join("verbindung.json"), config.to_string()).unwrap();
    script
}

fn project_for_role_test(root: &Path) -> Project {
    let script = write_projekt_b_connector(&root.join("projekt-b/werkzeuge/hallosaurus"));
    let entry = json!({"mcpServers":{"hallosaurus-projekt-b":{"command":"node","args":[script]}}});
    from_registration(root, &entry, "projekt-b").unwrap()
}

#[test]
fn each_person_gets_only_their_own_connector_role() {
    let temp = tempfile::tempdir().unwrap();
    let project = project_for_role_test(temp.path());
    let role = project.connector().join("live-rolle-anna.md");
    assert_eq!(project.role_file("Anna"), None);
    fs::create_dir(&role).unwrap();
    assert_eq!(project.role_file("Anna"), None);
    fs::remove_dir(&role).unwrap();
    fs::write(&role, "").unwrap();
    assert_eq!(project.role_file("Anna").as_ref(), Some(&role));
    assert_eq!(project.role_file("Ben"), None);
    assert_eq!(project.role_file("Gast"), None);
    assert_eq!(project.role_file("  "), None);
}

#[test]
fn registration_uses_the_nested_connector_and_keeps_the_project_root() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("Desktop/Claude/Projekt-B");
    let connector = root.join("projekt-b/werkzeuge/hallosaurus");
    let script = write_projekt_b_connector(&connector);
    let canonical_root = dunce::canonicalize(&root).unwrap();
    let folder_key = canonical_root.to_string_lossy().to_lowercase();
    let folder_id = Uuid::new_v5(&Uuid::NAMESPACE_URL, folder_key.as_bytes()).to_string();
    for arg in [script.as_path(), script.strip_prefix(&root).unwrap()] {
        let entry = json!({"mcpServers":{"hallosaurus-projekt-b":{"command":"node","args":[arg]}}});
        let project = from_registration(&root, &entry, "projekt-b").unwrap();
        assert_eq!(
            project.connector(),
            dunce::canonicalize(&connector).unwrap()
        );
        assert_eq!(
            serde_json::to_value(&project).unwrap(),
            json!({"folderId": folder_id, "projekt": "projekt-b", "pfad": canonical_root})
        );
    }
}

#[test]
fn registration_rejects_a_connector_outside_the_project_root() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("Projekt-B");
    fs::create_dir(&root).unwrap();
    let script = write_projekt_b_connector(&temp.path().join("Projekt-B-Archiv/werkzeuge/hallosaurus"));
    for arg in [
        script.as_path(),
        Path::new("../Projekt-B-Archiv/werkzeuge/hallosaurus/kanal.mjs"),
    ] {
        let entry = json!({"mcpServers":{"hallosaurus-projekt-b":{"command":"node","args":[arg]}}});
        assert_eq!(
            from_registration(&root, &entry, "projekt-b").unwrap_err().code,
            "unsupported_folder"
        );
    }
}

#[test]
fn identity_posts_to_rpc_and_requires_one_result() {
    let server = Server::http(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}", server.server_addr());
    let handler = thread::spawn(move || {
        for rows in [json!([{"name":"Anna","art":"mensch"}]), json!([])] {
            let mut req = server
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .unwrap();
            assert_eq!(req.method(), &Method::Post);
            assert_eq!(req.url(), "/rest/v1/rpc/hallo_wer");
            assert!(req
                .headers()
                .iter()
                .any(|h| h.field.equiv("apikey") && h.value.as_str() == "test-public"));
            let body: Value = serde_json::from_reader(req.as_reader()).unwrap();
            assert_eq!(body, json!({"p_schluessel":"test-person"}));
            req.respond(Response::from_string(rows.to_string()))
                .unwrap();
        }
    });
    let person = lookup(&url, "test-public", "test-person").unwrap();
    assert_eq!(
        (person.name.as_str(), person.art.as_str()),
        ("Anna", "mensch")
    );
    assert_eq!(
        lookup(&url, "test-public", "test-person")
            .err()
            .unwrap()
            .code,
        "not_authorized"
    );
    handler.join().unwrap();
}

#[test]
fn active_foreign_seat_blocks_until_release_or_expiry() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("antwortender.json");
    assert!(check_seat(&file, None).is_ok());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let owner = format!("kanal-{}", std::process::id());
    let mut row = json!({"sitzung":owner,"art":"kanal","lebenszeichen":now});
    fs::write(&file, row.to_string()).unwrap();
    assert_eq!(
        check_seat(&file, Some("kanal-2")).unwrap_err().code,
        "seat_busy"
    );
    assert!(check_seat(&file, Some(&owner)).is_ok());
    assert!(owner_matches(&file, &owner));
    row["lebenszeichen"] = json!(now - 91_000);
    fs::write(&file, row.to_string()).unwrap();
    assert!(check_seat(&file, None).is_ok());
    assert!(!owner_matches(&file, &owner));
    let gone = Command::new("cmd.exe")
        .args(["/c", "exit", "0"])
        .spawn()
        .unwrap();
    let mut child = gone;
    let pid = child.id();
    child.wait().unwrap();
    row["sitzung"] = json!(format!("kanal-{pid}"));
    row["lebenszeichen"] = json!(now);
    fs::write(&file, row.to_string()).unwrap();
    assert!(check_seat(&file, None).is_ok());
    fs::write(&file, "{").unwrap();
    assert_eq!(check_seat(&file, None).unwrap_err().code, "seat_busy");
}

#[test]
fn live_start_replaces_an_active_observer() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("antwortender.json");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let observer = json!({"sitzung":"55cb3e50-7a36-4396-8165-5cdfaaa216b5","art":"beobachter","lebenszeichen":now});
    fs::write(&file, observer.to_string()).unwrap();
    assert!(check_seat(&file, None).is_ok());
    assert!(check_seat(&file, Some("kanal-2")).is_ok());
    // The observer never counts as the app's own live channel.
    assert!(!owner_matches(&file, "55cb3e50-7a36-4396-8165-5cdfaaa216b5"));
    // A live channel of another app or session still blocks.
    let other = json!({"sitzung":format!("kanal-{}", std::process::id()),"art":"kanal","lebenszeichen":now});
    fs::write(&file, other.to_string()).unwrap();
    assert_eq!(check_seat(&file, None).unwrap_err().code, "seat_busy");
}

#[test]
fn stalled_cli_is_killed_at_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join("node.exe"))
        .find(|p| p.is_file())
        .unwrap();
    let script = "require('fs').writeFileSync('pid',String(process.pid));setInterval(()=>{},1000)";
    let err = run_probe_with_timeout(&node, dir.path(), &["-e", script], true, 1200).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    let pid = fs::read_to_string(dir.path().join("pid"))
        .unwrap()
        .parse()
        .unwrap();
    assert!(crate::pty::process_gone(pid));
}

#[test]
fn resume_probe_does_not_wait_for_inherited_stdout_after_root_exits() {
    let dir = tempfile::tempdir().unwrap();
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|p| p.join("node.exe"))
        .find(|p| p.is_file())
        .unwrap();
    // Generous margins: under a parallel test run node alone can need more than two seconds to
    // start, while a probe that waited for the grandchild would still take its full nine.
    let script="require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},9000)'],{stdio:'inherit',windowsHide:true}).unref();console.log('probe done')";
    let start = std::time::Instant::now();
    let result = run_probe_with_timeout(&node, dir.path(), &["-e", script], true, 6000).unwrap();
    assert!(
        result.status.success() && String::from_utf8_lossy(&result.stdout).contains("probe done")
    );
    assert!(start.elapsed() < Duration::from_secs(7));
}
