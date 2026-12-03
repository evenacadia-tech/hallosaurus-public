// scripts/desktop-build.mjs sets these for --probe and --testbackend and removes them otherwise.
// A change of any of them rebuilds the app, so a probe or test build never reuses the other.
const PROBE_IDENTIFIER: &str = "de.hallosaurus.probe";
const TEST_BACKEND: [(&str, &str); 2] = [
    ("VITE_SUPABASE_URL", "http://127.0.0.1:9"),
    ("VITE_SUPABASE_ANON", "test"),
];

fn flag(name: &str) -> bool {
    println!("cargo:rerun-if-env-changed={name}");
    std::env::var(name).is_ok_and(|v| v == "1")
}

fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rustc-check-cfg=cfg(hallosaurus_probe)");
    // The probe is a separate app only with its own identifier: with the real one it would share
    // the real app's data folder and single-instance lock.
    if flag("HALLOSAURUS_PROBE") {
        let config = std::env::var("TAURI_CONFIG").unwrap_or_default();
        if !config.contains(PROBE_IDENTIFIER) {
            panic!("HALLOSAURUS_PROBE=1 verlangt TAURI_CONFIG mit {PROBE_IDENTIFIER}. Bitte über scripts/desktop-build.mjs --probe bauen.");
        }
        println!("cargo:rustc-cfg=hallosaurus_probe");
    }
    if flag("HALLOSAURUS_TESTBACKEND") {
        // Test builds talk to an unreachable test server, never to the real one.
        for (name, value) in TEST_BACKEND {
            println!("cargo:rustc-env={name}={value}");
        }
    } else {
        println!("cargo:rerun-if-changed=../.env");
        // Values set in the environment win over .env, so checks can run with fixture values.
        let values: std::collections::HashMap<String, String> = match dotenvy::from_path_iter("../.env") {
            Ok(lines) => lines
                .collect::<Result<_, _>>()
                .unwrap_or_else(|_| panic!("Ungültige .env im Projektordner.")),
            Err(_) => Default::default(),
        };
        for name in ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON"] {
            println!("cargo:rerun-if-env-changed={name}");
            let value = std::env::var(name)
                .ok()
                .or_else(|| values.get(name).cloned())
                .filter(|v| !v.trim().is_empty() && !v.contains(['\r', '\n']))
                .unwrap_or_else(|| panic!("Für den Desktop-Build fehlt {name} in .env (Vorlage: .env.example)."));
            println!("cargo:rustc-env={name}={value}");
        }
    }
    let manifest = tauri_build::AppManifest::new().commands(&[
        "shape",
        "authorize",
        "suggestions",
        "pick_folder",
        "check_folder",
        "attach",
        "start",
        "write",
        "resize",
        "ack",
        "stop",
        "close",
        "anruf_melden",
        "anruf_klingelton",
        "anruf_hinweis_weg",
        "anruf_hinweis_bestaetigen",
        "fenster_nach_vorn",
        "codex_starten",
        "codex_sprache_starten",
        "codex_text",
        "codex_sprechen",
        "codex_beitrag_abbrechen",
        "codex_stoppen",
        "codex_sperre",
        "autostart_lesen",
        "autostart_setzen",
        "probe_selbsttest",
        "hallosaurus_beenden",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("Tauri build failed");
}
