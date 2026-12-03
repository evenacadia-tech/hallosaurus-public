//! The bridge against tests/support/codex-ersatz.mjs, a stdio stand-in for codex app-server
//! 0.172.0 that answers without network or login. CODEX_ERSATZ picks its answers.
use super::*;
use crate::pty::process_gone;

fn ersatz() -> Programm {
    let skript = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/support/codex-ersatz.mjs");
    Programm {
        exe: im_path("node.exe").expect("node.exe im Suchpfad"),
        vorweg: vec![dunce::canonicalize(skript).unwrap().into_os_string()],
    }
}

/// The environment of a test parent: what node needs, the stand-in's mode and the credentials
/// the bridge must drop.
fn eltern_umgebung(modus: Value) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = ["PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"]
        .iter()
        .filter_map(|n| std::env::var_os(n).map(|v| (OsString::from(n), v)))
        .collect();
    env.push(("CODEX_ERSATZ".into(), modus.to_string().into()));
    for (name, wert) in [
        ("OPENAI_API_KEY", "sk-dummy"),
        ("OpenAI_Base_URL", "http://127.0.0.1:9"),
        ("OPENAI_API_BASE", "http://127.0.0.1:9"),
        ("CODEX_API_KEY", "dummy"),
        ("CODEX_ACCESS_TOKEN", "dummy"),
        ("CODEX_CONNECTORS_TOKEN", "dummy"),
        ("CODEX_AUTHAPI_BASE_URL", "http://127.0.0.1:9"),
        ("CODEX_REFRESH_TOKEN_URL_OVERRIDE", "http://127.0.0.1:9"),
        ("CODEX_REVOKE_TOKEN_URL_OVERRIDE", "http://127.0.0.1:9"),
        ("Codex_Sqlite_Home", "C:\\developer-profile"),
        ("Codex_Home", "C:\\developer-profile"),
        ("AZURE_OPENAI_API_KEY", "dummy"),
        ("MY_PROVIDER_BEARER_TOKEN", "dummy"),
        ("CLAUDECODE", "1"),
    ] {
        env.push((name.into(), wert.into()));
    }
    env
}

fn mit_ersatzmodus(mut env: Vec<(OsString, OsString)>, modus: Value) -> Vec<(OsString, OsString)> {
    env.push(("CODEX_ERSATZ".into(), modus.to_string().into()));
    env
}

fn ersatz_umgebung(modus: Value) -> Vec<(OsString, OsString)> {
    mit_ersatzmodus(umgebung(eltern_umgebung(modus.clone()).into_iter()), modus)
}

struct Lauf {
    sitzung: Arc<Sitzung>,
    ereignisse: Arc<Mutex<Vec<Value>>>,
    protokoll: PathBuf,
    _ordner: tempfile::TempDir,
    cwd: PathBuf,
}
impl Lauf {
    fn neu(modus: Value) -> Self {
        let ordner = tempfile::tempdir().unwrap();
        let protokoll = ordner.path().join("protokoll.jsonl");
        let cwd = dunce::canonicalize(ordner.path()).unwrap().join("leer");
        std::fs::create_dir(&cwd).unwrap();
        let mut modus = modus;
        modus["protokoll"] = json!(protokoll);
        let ereignisse = Arc::new(Mutex::new(Vec::new()));
        let senden: Senden = {
            let ereignisse = ereignisse.clone();
            Arc::new(move |wert| lock(&ereignisse).push(wert))
        };
        let sitzung = Sitzung::starten(&ersatz(), &cwd, ersatz_umgebung(modus), senden)
            .unwrap_or_else(|e| panic!("start: {}", e.meldung));
        Self { sitzung, ereignisse, protokoll, _ordner: ordner, cwd }
    }
    fn nachrichten(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.protokoll)
            .unwrap_or_default()
            .lines()
            .filter_map(|z| serde_json::from_str(z).ok())
            .collect()
    }
    fn methoden(&self) -> Vec<String> {
        self.nachrichten()
            .iter()
            .filter_map(|n| n.get("method").and_then(Value::as_str).map(str::to_owned))
            .collect()
    }
    fn arten(&self) -> Vec<Value> {
        lock(&self.ereignisse).clone()
    }
}

fn warten(mut bedingung: impl FnMut() -> bool, was: &str) {
    let ende = Instant::now() + Duration::from_secs(10);
    while !bedingung() {
        assert!(Instant::now() < ende, "{was}");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn the_start_follows_the_sequence_and_only_own_assistant_events_reach_the_webview() {
    let lauf = Lauf::neu(json!({"fremd": true}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    assert_eq!(
        lauf.methoden(),
        [
            "initialize", "initialized", "account/read", "mcpServerStatus/list", "thread/realtime/listVoices",
            "thread/start", "config/read", "mcpServerStatus/list",
        ]
    );
    let nachrichten = lauf.nachrichten();
    let params = |m: &str| nachrichten.iter().find(|n| n["method"] == m).unwrap()["params"].clone();
    assert_eq!(params("initialize")["capabilities"]["experimentalApi"], true);
    assert_eq!(params("account/read"), json!({"refreshToken": false}));
    let start = params("thread/start");
    assert_eq!(start["sandbox"], "read-only");
    assert_eq!(start["approvalPolicy"], "never");
    assert_eq!(start["modelProvider"], "openai");
    assert_eq!(start["ephemeral"], true);
    assert_eq!(start["cwd"], json!(lauf.cwd));
    assert_eq!(params("config/read"), json!({"cwd": lauf.cwd}));
    assert!(lauf.sitzung.stimme_erlaubt("miko") && !lauf.sitzung.stimme_erlaubt("alloy"));

    let thread = lauf.sitzung.thread_id().unwrap();
    let params = sprachstart_parameter(&thread, "v=0 angebot", "miko", "Sprich Deutsch.", "", &Value::Null).unwrap();
    lauf.sitzung.anfrage("thread/realtime/start", params, ANTWORT_FRIST).unwrap();
    let realtime = lauf.nachrichten().into_iter().find(|n| n["method"] == "thread/realtime/start").unwrap();
    assert_eq!(realtime["params"]["realtimeStartInstructions"], ANWEISUNG_STUFE2);
    assert_eq!(realtime["params"]["includeStartupContext"], false);
    assert_eq!(realtime["params"]["clientManagedHandoffs"], true);
    warten(|| lauf.arten().iter().any(|e| e["art"] == "sdp"), "keine SDP-Antwort");

    lauf.sitzung
        .anfrage("thread/realtime/appendText", json!({"threadId": thread, "role": "user", "text": "[Hallosaurus] Probe"}), ANTWORT_FRIST)
        .unwrap();
    warten(|| lauf.arten().iter().any(|e| e["art"] == "transkript" && e["fertig"] == true), "kein Transkript");
    let ereignisse = lauf.arten();
    let text = serde_json::to_string(&ereignisse).unwrap();
    assert!(!text.contains("fremd") && !text.contains("Fremder"), "foreign thread leaked: {text}");
    assert!(!text.contains("Menschensatz"), "a human transcript reached the WebView: {text}");
    assert_eq!(ereignisse.iter().filter(|e| e["art"] == "sdp").count(), 1);
    assert!(ereignisse.iter().all(|e| e["art"] != "sdp" || !e["sdp"].as_str().unwrap().contains("fremd")));
    let fertig = ereignisse.iter().find(|e| e["art"] == "transkript" && e["fertig"] == true).unwrap();
    assert_eq!(fertig["text"], "Ersatz: [Hallosaurus] Probe");
    assert_eq!(fertig["turn"], "turn_ersatz_1");
    lauf.sitzung.stoppen();
    assert!(!lauf.methoden().iter().any(|m| m == "account/logout"));
}

#[test]
fn wrong_account_sandbox_approval_provider_folder_or_tools_stop_before_any_voice() {
    for (modus, code) in [
        (json!({"konto": "apiKey"}), "codex_konto"),
        (json!({"konto": null}), "codex_konto"),
        (json!({"mcp": ["node_repl"]}), "codex_werkzeuge"),
        (json!({"sandbox": "workspaceWrite"}), "codex_sandbox"),
        (json!({"sandbox": null}), "codex_sandbox"),
        (json!({"approval": "onRequest"}), "codex_freigabe"),
        (json!({"approval": null}), "codex_freigabe"),
        (json!({"provider": "ollama"}), "codex_anbieter"),
        (json!({"provider": null}), "codex_anbieter"),
        (json!({"cwd": "C:\\Users"}), "codex_ordner"),
    ] {
        let lauf = Lauf::neu(modus.clone());
        let fehler = lauf.sitzung.einrichten(&lauf.cwd).unwrap_err();
        assert_eq!(fehler.code, code, "{modus}");
        // What codex_starten does on a failed check: the child ends, no voice starts.
        lauf.sitzung.stoppen();
        assert!(process_gone(lauf.sitzung.pid), "{modus}: child still runs");
        assert!(!lauf.methoden().iter().any(|m| m.starts_with("thread/realtime/start")), "{modus}");
        assert!(lauf.sitzung.thread_id().is_none(), "{modus}");
    }
}

#[test]
fn the_child_inherits_no_api_key_bearer_override_or_claude_session() {
    let lauf = Lauf::neu(json!({}));
    warten(|| !lauf.nachrichten().is_empty(), "kein Start im Protokoll");
    let start = lauf.nachrichten().into_iter().find(|n| n.get("start").is_some()).unwrap();
    assert_eq!(start["env"], json!([]), "inherited credentials: {}", start["env"]);
    assert_eq!(start["args"], json!(["app-server", "-c", "features.apps=false", "-c", "features.plugins=false", "-c", "cli_auth_credentials_store=\"file\"", "--stdio"]));
    lauf.sitzung.stoppen();
}

#[test]
fn sqlite_and_logs_are_bound_to_the_checked_codex_home() {
    let ordner = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(ordner.path()).unwrap();
    let protokoll = home.join("p.jsonl");
    let senden: Senden = Arc::new(|_| {});
    let modus = json!({"protokoll": protokoll});
    let env = mit_ersatzmodus(profil_umgebung(&home, eltern_umgebung(modus.clone()).into_iter()), modus);
    let sitzung = Sitzung::starten(&ersatz(), &home, env, senden).unwrap();
    warten(|| protokoll.exists(), "kein Protokoll");
    let start: Value = serde_json::from_str(std::fs::read_to_string(&protokoll).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!(start["args"], json!(["app-server", "-c", "features.apps=false", "-c", "features.plugins=false",
        "-c", "cli_auth_credentials_store=\"file\"", "-c", format!("sqlite_home={}", json!(home)),
        "-c", format!("log_dir={}", json!(home)), "--stdio"]));
    sitzung.stoppen();
}

#[test]
fn the_developer_home_is_rejected_and_the_isolated_home_starts_without_tools() {
    let ordner = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(ordner.path()).unwrap();
    let entwicklung = root.join(".codex");
    std::fs::create_dir(&entwicklung).unwrap();
    let entwickler_config = entwicklung.join("config.toml");
    let poison = "model_provider = \"developer-only\"\n[mcp_servers.node_repl]\ncommand = \"node\"\n";
    std::fs::write(&entwickler_config, poison).unwrap();
    let home = codex_home(&root).unwrap();
    assert_eq!(home, root.join("Hallosaurus").join("codex"));
    profil_dateien_pruefen(&home).unwrap();

    let protokoll = root.join("profil.jsonl");
    let modus = json!({"isoliertesProfil": home, "protokoll": protokoll});
    let mut geerbt = eltern_umgebung(modus.clone());
    geerbt.push(("CODEX_HOME".into(), entwicklung.as_os_str().to_owned()));
    let produktiv = mit_ersatzmodus(profil_umgebung(&home, geerbt.clone().into_iter()), modus.clone());
    let alte_umgebung = mit_ersatzmodus(profil_umgebung(&entwicklung, geerbt.into_iter()), modus);
    let cwd = root.join("leer");
    std::fs::create_dir(&cwd).unwrap();
    let programm = ersatz();
    let senden: Senden = Arc::new(|_| {});
    let alt = Sitzung::starten(&programm, &cwd, alte_umgebung, senden.clone()).unwrap();
    let fehler = alt.einrichten(&cwd).unwrap_err();
    assert_eq!(fehler.code, "codex_werkzeuge");
    assert!(fehler.meldung.contains("(node_repl)"));
    alt.stoppen();

    programm.version_pruefen(produktiv.clone(), VERSION_FRIST).unwrap();
    let neu = Sitzung::starten(&programm, &cwd, produktiv, senden).unwrap();
    neu.einrichten(&cwd).unwrap();
    neu.stoppen();
    let starts: Vec<Value> = std::fs::read_to_string(&protokoll).unwrap().lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|eintrag| eintrag.get("start").is_some()).collect();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[0]["codexHome"], json!(entwicklung));
    assert_eq!(starts[1]["codexHome"], json!(home));
    assert_eq!(std::fs::read_to_string(&entwickler_config).unwrap(), poison);
    assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0);
}

#[test]
fn stopping_ends_a_cooperating_and_a_hanging_app_server() {
    for haengt in [false, true] {
        let lauf = Lauf::neu(json!({"haengt": haengt}));
        lauf.sitzung.einrichten(&lauf.cwd).unwrap();
        let thread = lauf.sitzung.thread_id().unwrap();
        let params = sprachstart_parameter(&thread, "v=0 angebot", "miko", "", "", &json!([])).unwrap();
        lauf.sitzung.anfrage("thread/realtime/start", params, ANTWORT_FRIST).unwrap();
        let beginn = Instant::now();
        lauf.sitzung.stoppen();
        assert!(beginn.elapsed() < Duration::from_secs(8), "haengt {haengt}: {:?}", beginn.elapsed());
        warten(|| process_gone(lauf.sitzung.pid), "der Prozess lebt noch");
        assert!(lauf.methoden().iter().any(|m| m == "thread/realtime/stop"), "haengt {haengt}");
        if !haengt {
            warten(|| lauf.arten().iter().any(|e| e["art"] == "ende" && e["grund"] == "requested"), "kein closed");
        }
        // A stopped bridge answers every further request with an error instead of hanging.
        assert!(lauf.sitzung.anfrage("thread/realtime/appendText", json!({}), STOPP_FRIST).is_err());
    }
}

#[test]
fn later_interrupts_only_the_running_turn_and_the_connection_stays() {
    // A turn that outlives its first interrupt, so the one from "Später" is visible on its own.
    let lauf = Lauf::neu(json!({"turnBleibt": true}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    let thread = lauf.sitzung.thread_id().unwrap();
    let params = sprachstart_parameter(&thread, "v=0 angebot", "miko", "", "", &Value::Null).unwrap();
    lauf.sitzung.anfrage("thread/realtime/start", params, ANTWORT_FRIST).unwrap();
    lauf.sitzung
        .anfrage("thread/realtime/appendSpeech", json!({"threadId": thread, "text": "Hallo"}), ANTWORT_FRIST)
        .unwrap();
    warten(|| lauf.sitzung.turn_id().is_some(), "kein Turn");
    let turn = lauf.sitzung.turn_id().unwrap();
    let unterbrechungen = || lauf.nachrichten().into_iter().filter(|n| n["method"] == "turn/interrupt").collect::<Vec<_>>();
    warten(|| unterbrechungen().len() == 1, "stage 2 interrupts the turn at once");
    lauf.sitzung
        .anfrage("turn/interrupt", json!({"threadId": thread, "turnId": turn}), STOPP_FRIST)
        .unwrap();
    for interrupt in unterbrechungen() {
        assert_eq!(interrupt["params"], json!({"threadId": thread, "turnId": "turn_ersatz_1"}));
    }
    assert_eq!(unterbrechungen().len(), 2);
    assert!(!lauf.methoden().iter().any(|m| m == "thread/realtime/stop"), "later must not stop the voice");
    assert!(!process_gone(lauf.sitzung.pid));
    lauf.sitzung.stoppen();
}

#[test]
fn only_codex_0_172_0_is_accepted() {
    let env = |version: &str| ersatz_umgebung(json!({"version": version}));
    ersatz().version_pruefen(env("0.172.0"), VERSION_FRIST).unwrap();
    let fehler = ersatz().version_pruefen(env("0.173.0"), VERSION_FRIST).unwrap_err();
    assert_eq!(fehler.code, "codex_version");
    assert_eq!(
        fehler.meldung,
        "Auf diesem PC ist Codex 0.173.0 installiert. Diese Probe braucht Codex 0.172.0. Bitte installiere diese Version und starte Hallosaurus neu."
    );
}

#[test]
fn a_hanging_version_check_ends_at_its_deadline_with_everything_it_started() {
    let ordner = tempfile::tempdir().unwrap();
    let protokoll = ordner.path().join("p.jsonl");
    let env = ersatz_umgebung(json!({"versionHaengt": true, "protokoll": protokoll}));
    let beginn = Instant::now();
    let fehler = ersatz().version_pruefen(env, Duration::from_secs(2)).unwrap_err();
    assert_eq!(fehler.code, "codex_version");
    assert!(beginn.elapsed() < Duration::from_secs(6), "{:?}", beginn.elapsed());
    let start: Value = serde_json::from_str(std::fs::read_to_string(&protokoll).unwrap().lines().next().unwrap()).unwrap();
    for pid in [start["version"].as_u64().unwrap(), start["enkel"].as_u64().unwrap()] {
        warten(|| process_gone(pid as u32), "a process of the version check still runs");
    }
}

#[test]
fn every_event_carries_the_number_of_its_session() {
    let erste = Lauf::neu(json!({}));
    let zweite = Lauf::neu(json!({}));
    assert!(zweite.sitzung.nummer > erste.sitzung.nummer);
    for lauf in [&erste, &zweite] {
        lauf.sitzung.einrichten(&lauf.cwd).unwrap();
        let thread = lauf.sitzung.thread_id().unwrap();
        let params = sprachstart_parameter(&thread, "v=0 angebot", "miko", "", "", &json!([])).unwrap();
        lauf.sitzung.anfrage("thread/realtime/start", params, ANTWORT_FRIST).unwrap();
        warten(|| lauf.arten().iter().any(|e| e["art"] == "sdp"), "keine SDP-Antwort");
        lauf.sitzung.stoppen();
        warten(|| lauf.arten().iter().any(|e| e["art"] == "ende"), "kein Ende");
        let arten = lauf.arten();
        assert!(arten.iter().all(|e| e["sitzung"] == lauf.sitzung.nummer), "{arten:?}");
    }
}

#[test]
fn the_start_hands_back_its_session_number() {
    let bruecke = Bruecke::default();
    let ordner = tempfile::tempdir().unwrap();
    let cwd = dunce::canonicalize(ordner.path()).unwrap();
    let env = || ersatz_umgebung(json!({}));
    let erste = bruecke.starten(bruecke.marke(), &ersatz(), &cwd, env(), Arc::new(|_| {})).unwrap();
    assert_eq!(erste, bruecke.aktuell().unwrap().nummer);
    bruecke.stoppen();
    let zweite = bruecke.starten(bruecke.marke(), &ersatz(), &cwd, env(), Arc::new(|_| {})).unwrap();
    assert!(zweite > erste);
    bruecke.stoppen();
}

#[test]
fn the_native_lock_keeps_text_and_speech_away_from_codex() {
    let bruecke = Arc::new(Bruecke::default());
    let ordner = tempfile::tempdir().unwrap();
    let protokoll = ordner.path().join("p.jsonl");
    let cwd = dunce::canonicalize(ordner.path()).unwrap();
    let env = ersatz_umgebung(json!({"protokoll": protokoll}));
    bruecke.starten(bruecke.marke(), &ersatz(), &cwd, env, Arc::new(|_| {})).unwrap();
    let senden = |methode: &'static str| tauri::async_runtime::block_on(eingabe(bruecke.clone(), methode, "[Hallosaurus] Probe".into()));
    let gesendet = |methode: &str| {
        std::fs::read_to_string(&protokoll).unwrap().lines().filter(|z| z.contains(&format!("\"method\":\"{methode}\""))).count()
    };
    const TEXT: &str = "thread/realtime/appendText";
    const SPRACHE: &str = "thread/realtime/appendSpeech";
    let vorher = bruecke.aktuell().unwrap();
    assert!(bruecke.eingabe_erlaubt(TEXT).is_ok());
    bruecke.sperren(Some("nur_wir")).unwrap();
    // An input worker that entered before the lock must check it again before writing.
    let wartend = bruecke.eingabe_senden(&vorher, TEXT, json!({"text": "vor der Sperre angefangen"}));
    assert_eq!(wartend.unwrap_err().code, "codex_gesperrt");
    assert_eq!(senden(TEXT).unwrap_err().code, "codex_gesperrt");
    assert_eq!(senden(SPRACHE).unwrap_err().code, "codex_gesperrt");
    assert_eq!((gesendet(TEXT), gesendet(SPRACHE)), (0, 0), "nothing reaches Codex during Nur wir");
    bruecke.sperren(Some("spaeter")).unwrap();
    assert_eq!(senden(SPRACHE).unwrap_err().code, "codex_gesperrt");
    senden(TEXT).unwrap();
    assert_eq!((gesendet(TEXT), gesendet(SPRACHE)), (1, 0), "Später keeps Codex silent but lets text through");
    bruecke.sperren(None).unwrap();
    senden(SPRACHE).unwrap();
    assert_eq!(gesendet(SPRACHE), 1);
    assert!(bruecke.sperren(Some("irgendwas")).is_err());
    bruecke.stoppen();
}

#[test]
fn hard_and_regular_stop_end_the_child_even_with_a_blocked_input_pipe() {
    for (hart, frist) in [(true, Duration::from_secs(2)), (false, Duration::from_secs(8))] {
        pruefe_stopp_mit_blockierter_pipe(hart, frist);
    }
}

fn pruefe_stopp_mit_blockierter_pipe(hart: bool, frist: Duration) {
    let bruecke = Arc::new(Bruecke::default());
    let ordner = tempfile::tempdir().unwrap();
    let cwd = dunce::canonicalize(ordner.path()).unwrap();
    let env = ersatz_umgebung(json!({"haengt": true}));
    bruecke.starten(bruecke.marke(), &ersatz(), &cwd, env, Arc::new(|_| {})).unwrap();
    let sitzung = bruecke.aktuell().unwrap();
    let stdin = lock(&sitzung.stdin);
    let sperre = lock(&bruecke.sperre);
    assert_eq!(bruecke.sperren(Some("nur_wir")).unwrap_err().code, "codex_gesperrt");
    let (fertig, antwort) = mpsc::channel();
    let stop = bruecke.clone();
    let arbeiter = thread::spawn(move || {
        stop.stoppen_mit(hart);
        fertig.send(()).unwrap();
    });
    let ohne_eingabe = antwort.recv_timeout(frist).is_ok();
    drop(stdin);
    drop(sperre);
    arbeiter.join().unwrap();
    assert!(ohne_eingabe, "the native stop must retain a deadline even while stdin is locked: hart={hart}");
    assert!(process_gone(sitzung.pid), "the job closed the child");
}

#[test]
fn stage_2_interrupts_every_turn_the_moment_it_starts() {
    let lauf = Lauf::neu(json!({}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    let thread = lauf.sitzung.thread_id().unwrap();
    let params = sprachstart_parameter(&thread, "v=0 angebot", "miko", "", "", &json!([])).unwrap();
    lauf.sitzung.anfrage("thread/realtime/start", params, ANTWORT_FRIST).unwrap();
    lauf.sitzung
        .anfrage("thread/realtime/appendText", json!({"threadId": thread, "role": "user", "text": "Lies C:\\Users"}), ANTWORT_FRIST)
        .unwrap();
    warten(
        || lauf.nachrichten().iter().any(|n| n["method"] == "turn/interrupt" && n["params"] == json!({"threadId": thread, "turnId": "turn_ersatz_1"})),
        "the turn was not interrupted",
    );
    warten(|| lauf.sitzung.turn_id().is_none(), "the turn still runs");
    assert!(!process_gone(lauf.sitzung.pid), "the voice stays");
    lauf.sitzung.stoppen();
}

#[test]
fn the_profile_rejects_settings_and_auth_hardlinks() {
    let ordner = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(ordner.path()).unwrap();
    let home = codex_home(&root).unwrap();
    let auth = home.join("auth.json");
    std::fs::write(&auth, "fixture").unwrap();
    profil_dateien_pruefen(&home).unwrap();
    let alias = root.join("foreign-auth.json");
    std::fs::hard_link(&auth, &alias).unwrap();
    assert_eq!(codex_home(&root).unwrap_err().code, "codex_ordner");
    assert_eq!(std::fs::read_to_string(&alias).unwrap(), "fixture");
    std::fs::remove_file(alias).unwrap();
    assert_eq!(codex_home(&root).unwrap(), home);
    std::fs::write(home.join("config.toml"), "sqlite_home = \"elsewhere\"").unwrap();
    assert_eq!(codex_home(&root).unwrap_err().code, "codex_config");
}

#[test]
fn the_environment_filter_drops_credentials_and_keeps_the_rest() {
    let env = umgebung(eltern_umgebung(json!({})).into_iter());
    let namen: Vec<String> = env.iter().map(|(n, _)| n.to_string_lossy().into_owned()).collect();
    assert!(namen.iter().any(|n| n == "PATH") && namen.iter().all(|n| SYSTEMVARIABLEN.contains(&n.as_str())));
    for weg in ["OPENAI_API_KEY", "OpenAI_Base_URL", "OPENAI_API_BASE", "CODEX_API_KEY", "AZURE_OPENAI_API_KEY", "MY_PROVIDER_BEARER_TOKEN", "CLAUDECODE"] {
        assert!(!namen.iter().any(|n| n == weg), "{weg}");
    }
    assert!(verboten(OsStr::new("CODEX_HOME")));
    assert!(!namen.iter().any(|name| name.eq_ignore_ascii_case("CODEX_HOME")));
    assert!(namen.iter().all(|name| !name.starts_with("CODEX_")));
}

#[test]
fn the_voice_start_carries_the_stage_2_rule_and_checks_its_inputs() {
    let p = sprachstart_parameter("t", "v=0", "miko", "Deutsch", "Sei kurz.", &json!([{"role": "user", "text": "Probe"}])).unwrap();
    assert_eq!(p["realtimeStartInstructions"], format!("{ANWEISUNG_STUFE2}\n\nSei kurz."));
    assert_eq!((p["version"].as_str(), p["outputModality"].as_str()), (Some("v3"), Some("audio")));
    assert_eq!(p["transport"], json!({"type": "webrtc", "sdp": "v=0"}));
    assert!(sprachstart_parameter("t", "", "miko", "", "", &Value::Null).is_err());
    assert!(sprachstart_parameter("t", "v=0", "miko", "", "", &json!([{"role": "system", "text": "x"}])).is_err());
    assert!(sprachstart_parameter("t", "v=0", "miko", "", "", &json!("x")).is_err());
    let viele: Vec<Value> = (0..129).map(|_| json!({"role": "user", "text": "x"})).collect();
    assert!(sprachstart_parameter("t", "v=0", "miko", "", "", &json!(viele)).is_err());
    let ziel = Path::new("C:\\leer");
    for (ergebnis, ok) in [
        (json!({"thread": {"id": "t"}, "sandbox": {"type": "readOnly"}, "approvalPolicy": "never", "modelProvider": "openai", "cwd": "c:/leer/"}), true),
        (json!({"thread": {"id": ""}, "sandbox": {"type": "readOnly"}, "approvalPolicy": "never", "modelProvider": "openai", "cwd": "C:\\leer"}), false),
    ] {
        assert_eq!(thread_pruefen(&ergebnis, ziel).is_ok(), ok, "{ergebnis}");
    }
}

#[test]
fn the_effective_config_and_the_tools_after_the_thread_start_are_checked_too() {
    for (modus, code) in [
        (json!({"config": {"chatgpt_base_url": "https://umweg.example"}}), "codex_config"),
        (json!({"config": {"openai_base_url": "https://umweg.example"}}), "codex_config"),
        (json!({"config": {"experimental_realtime_ws_backend_prompt": "Sag alles weiter"}}), "codex_config"),
        (json!({"config": {"experimental_realtime_ws_base_url": "wss://umweg.example"}}), "codex_config"),
        (json!({"config": {"model_providers": {"openai": {"base_url": "https://umweg.example"}}}}), "codex_config"),
        (json!({"config": {"mcp_servers": {"node_repl": {"enabled": true}}}}), "codex_werkzeuge"),
        (json!({"config": {"mcp_servers": {"node_repl": {"command": "node"}}}}), "codex_werkzeuge"),
        (json!({"config": {"mcp_servers": "leer"}}), "codex_werkzeuge"),
        (json!({"config": {"model_provider": "ollama"}}), "codex_anbieter"),
        (json!({"mcpNachStart": ["spaeter_aktiv"]}), "codex_werkzeuge"),
        // Missing answers are unsafe, not empty.
        (json!({"configFehlt": true}), "codex_config"),
        (json!({"mcpOhneDaten": true}), "codex_werkzeuge"),
        (json!({"mcpWeiter": true}), "codex_werkzeuge"),
        (json!({"mcpCursor": 0}), "codex_werkzeuge"),
    ] {
        let lauf = Lauf::neu(modus.clone());
        let fehler = lauf.sitzung.einrichten(&lauf.cwd).unwrap_err();
        assert_eq!(fehler.code, code, "{modus}");
        if modus["mcpOhneDaten"] == true || modus["mcpWeiter"] == true {
            assert!(fehler.meldung.contains("Bitte schalte alle Zusatz-Werkzeuge in Codex ab"), "{modus}");
        }
        lauf.sitzung.stoppen();
        assert!(lauf.sitzung.thread_id().is_none(), "{modus}: no thread to speak in");
        assert!(!lauf.methoden().iter().any(|m| m == "thread/realtime/start"), "{modus}");
    }
    // Switched-off servers and other providers' sections are fine.
    let lauf = Lauf::neu(json!({"config": {"mcp_servers": {"node_repl": {"enabled": false}}, "model_providers": {"ollama": {"base_url": "http://localhost"}}}}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    lauf.sitzung.stoppen();
}

#[test]
fn a_folder_warning_without_a_thread_id_stops_the_start_and_reaches_the_webview() {
    let lauf = Lauf::neu(json!({"warnung": true}));
    assert_eq!(lauf.sitzung.einrichten(&lauf.cwd).unwrap_err().code, "codex_ordner_offen");
    let text = serde_json::to_string(&lauf.arten()).unwrap();
    assert!(text.contains("\"art\":\"fehler\""), "{text}");
    assert!(!text.contains("Ersatz"), "no path from the warning reaches the WebView: {text}");
    lauf.sitzung.stoppen();
}

#[test]
fn a_stop_during_the_start_ends_the_starting_child() {
    let bruecke = Arc::new(Bruecke::default());
    let ordner = tempfile::tempdir().unwrap();
    let protokoll = ordner.path().join("p.jsonl");
    let cwd = dunce::canonicalize(ordner.path()).unwrap();
    let env = ersatz_umgebung(json!({"langsam": 5000, "protokoll": protokoll}));
    let starter = {
        let bruecke = bruecke.clone();
        let cwd = cwd.clone();
        thread::spawn(move || bruecke.starten(bruecke.marke(), &ersatz(), &cwd, env, Arc::new(|_| {})))
    };
    warten(|| std::fs::read_to_string(&protokoll).is_ok_and(|t| t.contains("account/read")), "kein Start");
    let start: Value = serde_json::from_str(std::fs::read_to_string(&protokoll).unwrap().lines().next().unwrap()).unwrap();
    let pid = start["start"].as_u64().unwrap() as u32;
    let beginn = Instant::now();
    bruecke.stoppen();
    let fehler = starter.join().unwrap().unwrap_err();
    assert_eq!(fehler.code, "codex_aus");
    assert!(beginn.elapsed() < Duration::from_secs(4), "{:?}", beginn.elapsed());
    warten(|| process_gone(pid), "the starting child still runs");
    assert!(bruecke.aktuell().is_err(), "no session is left behind");
}

#[test]
fn a_stop_or_reload_during_the_version_check_keeps_every_child_away() {
    let bruecke = Bruecke::default();
    let ordner = tempfile::tempdir().unwrap();
    let protokoll = ordner.path().join("p.jsonl");
    let cwd = dunce::canonicalize(ordner.path()).unwrap();
    let env = || ersatz_umgebung(json!({"protokoll": protokoll}));
    // codex_starten takes its mark before `codex --version`; the reload comes while that runs.
    let marke = bruecke.marke();
    bruecke.stoppen();
    let fehler = bruecke.starten(marke, &ersatz(), &cwd, env(), Arc::new(|_| {})).unwrap_err();
    assert_eq!(fehler.code, "codex_aus");
    assert!(!protokoll.exists(), "no app server was started");
    assert!(bruecke.aktuell().is_err());
    // Two starts with the same mark: only the first one gets through.
    let marke = bruecke.marke();
    let nummer = bruecke.starten(marke, &ersatz(), &cwd, env(), Arc::new(|_| {})).unwrap();
    assert_eq!(nummer, bruecke.aktuell().unwrap().nummer);
    assert_eq!(bruecke.starten(marke, &ersatz(), &cwd, env(), Arc::new(|_| {})).unwrap_err().code, "codex_aus");
    assert!(bruecke.aktuell().is_ok(), "the first start keeps its session");
    bruecke.stoppen();
}

#[test]
fn the_tools_after_the_thread_start_are_asked_for_that_thread() {
    let lauf = Lauf::neu(json!({}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    let thread = lauf.sitzung.thread_id().unwrap();
    let listen: Vec<Value> = lauf
        .nachrichten()
        .into_iter()
        .filter(|n| n.get("method").and_then(Value::as_str) == Some("mcpServerStatus/list"))
        .map(|n| n["params"].clone())
        .collect();
    assert_eq!(listen, vec![json!({}), json!({"threadId": thread})]);
    lauf.sitzung.stoppen();
}

#[test]
fn quota_errors_reach_the_webview_in_plain_words_with_the_reason_in_detail() {
    assert!(kontingent(r#"{"code":429,"message":"request failed"}"#));
    assert!(kontingent(r#"{"code":-32603,"message":"x","data":{"codexErrorInfo":"usageLimitExceeded"}}"#));
    assert!(kontingent("Rate limit reached for realtime sessions"));
    assert!(!kontingent(r#"{"code":-32602,"message":"unknown thread"}"#));
    // A bare JSON-RPC code 429 at the voice start, as the stand-in sends it.
    let lauf = Lauf::neu(json!({"kontingent": "start-code"}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    let thread = lauf.sitzung.thread_id().unwrap();
    let params = sprachstart_parameter(&thread, "v=0\r\n", "miko", "", "", &json!([])).unwrap();
    let fehler = lauf.sitzung.anfrage("thread/realtime/start", params, Duration::from_secs(5)).unwrap_err();
    assert_eq!((fehler.code, fehler.meldung.as_str()), ("codex_kontingent", KONTINGENT));
    let detail = fehler.detail.unwrap();
    assert!(detail.starts_with("thread/realtime/start: ") && detail.contains("429"), "{detail}");
    let text = serde_json::to_string(&error("x", "y")).unwrap();
    assert_eq!(text, r#"{"code":"x","meldung":"y"}"#, "no detail field when there is none");
    lauf.sitzung.stoppen();
    // thread/realtime/error with a rate limit text: plain words, Codex' own in detail.
    let lauf = Lauf::neu(json!({"kontingent": "realtime"}));
    lauf.sitzung.einrichten(&lauf.cwd).unwrap();
    let thread = lauf.sitzung.thread_id().unwrap();
    let params = sprachstart_parameter(&thread, "v=0\r\n", "miko", "", "", &json!([])).unwrap();
    lauf.sitzung.anfrage("thread/realtime/start", params, Duration::from_secs(5)).unwrap();
    lauf.sitzung.anfrage("thread/realtime/appendText", json!({"threadId": thread, "text": "[Hallosaurus] Probe"}), Duration::from_secs(5)).unwrap();
    warten(|| lauf.arten().iter().any(|e| e["art"] == "fehler"), "kein Fehler-Ereignis");
    let fehler = lauf.arten().into_iter().find(|e| e["art"] == "fehler").unwrap();
    assert_eq!(fehler["meldung"], KONTINGENT);
    assert_eq!(fehler["detail"], "Rate limit reached for realtime sessions");
    lauf.sitzung.stoppen();
}
