fn main() {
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
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("Tauri build failed");
}
