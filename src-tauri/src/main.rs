#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod anruf;
mod codex;
mod commands;
mod device;
mod hooks;
mod infobereich;
mod projects;
mod pty;
mod shape;
use std::sync::Arc;
use tauri::{
    plugin::Plugin,
    webview::{NewWindowResponse, PermissionResponse},
    Manager, WebviewWindowBuilder,
};

/// Identifier of the probe app (scripts/desktop-build.mjs --probe sets it through TAURI_CONFIG):
/// own data folder, WebView2 profile and single-instance lock beside the real app.
const PROBE_IDENTIFIER: &str = "de.hallosaurus.probe";

/// Probe mode is fixed when the app is built, from the compiled-in identifier or the
/// hallosaurus_probe flag that build.rs sets for HALLOSAURUS_PROBE=1. The environment of the
/// running process never switches it, so a probe EXE started by hand stays a probe.
fn is_probe(identifier: &str) -> bool {
    cfg!(hallosaurus_probe) || identifier == PROBE_IDENTIFIER
}

/// The device keeps the proportions of the design template. On a small or scaled screen it shrinks
/// as a whole to fit the work area instead of being cut off at the bottom.
fn device_size(app: &tauri::App, width: f64, height: f64) -> (f64, f64) {
    const GUTTERS: f64 = 10.0; // both side-key gutters, --geraet-seite in desktop.css
    let Ok(Some(monitor)) = app.primary_monitor() else {
        return (width, height);
    };
    let available = monitor.work_area().size.height as f64 / monitor.scale_factor() * 0.94;
    if !available.is_finite() || available <= 0.0 || height <= available {
        return (width, height);
    }
    let ratio = available / height;
    (((width - GUTTERS) * ratio + GUTTERS).round(), available.floor())
}

fn main() {
    let context = tauri::generate_context!();
    let probe = is_probe(&context.config().identifier);
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_single_instance::init(
        |app, _, _| anruf::nach_vorn(app, true),
    ));
    // The probe never registers for autostart, so it does not even load the plugin.
    if !probe {
        builder = builder.plugin(
            tauri_plugin_autostart::Builder::new()
                .arg(infobereich::AUTOSTART_ARG)
                .build(),
        );
    }
    builder
        .manage(anruf::klingel())
        .manage(anruf::hinweise())
        .manage(Arc::new(codex::Bruecke::default()))
        .manage(anruf::Modus { probe })
        .manage(infobereich::Autostart { probe })
        .setup(move |app| {
            app.manage(Arc::new(
                device::Controller::new(app.path().app_local_data_dir()?).with_probe(probe),
            ));
            // Initialize DialogExt for Rust without installing the plugin's JS alert/confirm overrides.
            tauri_plugin_dialog::init().initialize(app.handle(), Default::default())?;
            let selbsttest = infobereich::selbsttest_pfad(
                probe,
                std::env::var_os("HALLOSAURUS_PROBE_SELFTEST"),
            );
            let autostart = std::env::args().any(|a| a == infobereich::AUTOSTART_ARG);
            let config = app.config().app.windows[0].clone();
            let (width, height) = device_size(app, config.width, config.height);
            let mut window = WebviewWindowBuilder::from_config(app, &config)?
                .inner_size(width, height)
                .prevent_overflow()
                .on_permission_request(|webview, art| match webview.url() {
                    Ok(seite) => anruf::mikrofon_regel(&seite, art),
                    Err(_) => PermissionResponse::Default,
                })
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                        window
                            .state::<Arc<device::Controller>>()
                            .shutdown_async(|| {});
                        // A reload loses the WebView's media; its Codex ends with it.
                        codex::stoppen(window.app_handle());
                        anruf::beim_neuladen(window.app_handle());
                    }
                })
                .on_new_window(|url, _| {
                    if matches!(url.scheme(), "http" | "https") {
                        let _ = open::that_detached(url.as_str());
                    }
                    NewWindowResponse::Deny
                });
            // Started by Windows at sign-in, the app waits in the tray.
            if autostart {
                window = window.visible(false);
            }
            if selbsttest.is_some() {
                window = window.initialization_script(infobereich::SELBSTTEST_SKRIPT);
            }
            window.build()?;
            infobereich::einrichten(app, probe)?;
            let test = selbsttest.map(|pfad| infobereich::Selbsttest::starten(app.handle(), pfad));
            app.manage(test);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                // The × only hides (ADR 0001, addendum of 2 December 2026); "Hallosaurus
                // beenden" in the tray menu ends the app.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    infobereich::verstecken(window.app_handle());
                }
                tauri::WindowEvent::Destroyed => {
                    codex::stoppen(window.app_handle());
                    window
                        .state::<Arc<device::Controller>>()
                        .shutdown_async(|| {})
                }
                _ => (),
            }
        })
        .invoke_handler(tauri::generate_handler![
            shape::shape,
            commands::authorize,
            commands::suggestions,
            commands::pick_folder,
            commands::check_folder,
            commands::attach,
            commands::start,
            commands::write,
            commands::resize,
            commands::ack,
            commands::stop,
            commands::close,
            anruf::anruf_melden,
            anruf::anruf_klingelton,
            anruf::anruf_hinweis_weg,
            anruf::anruf_hinweis_bestaetigen,
            anruf::fenster_nach_vorn,
            codex::codex_starten,
            codex::codex_sprache_starten,
            codex::codex_text,
            codex::codex_sprechen,
            codex::codex_beitrag_abbrechen,
            codex::codex_stoppen,
            codex::codex_sperre,
            infobereich::autostart_lesen,
            infobereich::autostart_setzen,
            infobereich::probe_selbsttest,
            infobereich::hallosaurus_beenden
        ])
        .run(context)
        .expect("Hallosaurus desktop failed to start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_mode_follows_the_built_in_identifier_or_the_build_flag() {
        assert!(is_probe(PROBE_IDENTIFIER));
        assert_eq!(is_probe("de.hallosaurus.desktop"), cfg!(hallosaurus_probe));
        // The configured identifier of this build decides; tauri.conf.json is the real app.
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"], "de.hallosaurus.desktop");
        assert_eq!(config["app"]["windows"][0]["create"], false);
    }
}
