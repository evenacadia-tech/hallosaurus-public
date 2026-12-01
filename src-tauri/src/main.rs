#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod device;
mod hooks;
mod projects;
mod pty;
mod shape;
use std::sync::Arc;
use tauri::{plugin::Plugin, webview::NewWindowResponse, Manager, WebviewWindowBuilder};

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
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
        }))
        .setup(|app| {
            app.manage(Arc::new(device::Controller::new(
                app.path().app_local_data_dir()?,
            )));
            // Initialize DialogExt for Rust without installing the plugin's JS alert/confirm overrides.
            tauri_plugin_dialog::init().initialize(app.handle(), Default::default())?;
            let config = app.config().app.windows[0].clone();
            let (width, height) = device_size(app, config.width, config.height);
            WebviewWindowBuilder::from_config(app, &config)?
                .inner_size(width, height)
                .prevent_overflow()
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                        window
                            .state::<Arc<device::Controller>>()
                            .shutdown_async(|| {});
                    }
                })
                .on_new_window(|url, _| {
                    if matches!(url.scheme(), "http" | "https") {
                        let _ = open::that_detached(url.as_str());
                    }
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let controller = window.state::<Arc<device::Controller>>();
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let window = window.clone();
                    controller.shutdown_async(move || {
                        let _ = window.destroy();
                    });
                }
                tauri::WindowEvent::Destroyed => controller.shutdown_async(|| {}),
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
            commands::close
        ])
        .run(tauri::generate_context!())
        .expect("Hallosaurus desktop failed to start");
}
