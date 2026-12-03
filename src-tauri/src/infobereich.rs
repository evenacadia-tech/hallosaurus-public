//! The notification area: the × hides the
//! window, Claude and the call ringer keep running; "Hallosaurus beenden" in the tray menu ends
//! the app with Claude (and from stage 2 Codex) like the × did before. Autostart is a switch in
//! the settings, off by default, and locked in the probe app. The probe also has a headless
//! self-test (HALLOSAURUS_PROBE_SELFTEST) for unattended checks.
use crate::{
    anruf,
    device::{error, Controller, Result},
};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
use tauri_plugin_autostart::ManagerExt;

/// Started by Windows at sign-in: the app comes up hidden in the tray.
pub const AUTOSTART_ARG: &str = "--autostart";

pub fn tooltip(probe: bool) -> &'static str {
    if probe {
        "Hallosaurus PROBE"
    } else {
        "Hallosaurus"
    }
}

/// Silences a ringing call at once, then ends Claude through the device controller (its job
/// object takes the process tree along) and calls `fertig`. The tray's "Hallosaurus beenden"
/// passes the app exit. The ring stops before the shutdown, which can take seconds.
pub fn herunterfahren(
    controller: &Arc<Controller>,
    klingel: &anruf::Klingel,
    fertig: impl FnOnce() + Send + 'static,
) {
    klingel.stoppen(None);
    controller.shutdown_async(fertig)
}

pub fn beenden(app: &AppHandle) {
    let controller = app.state::<Arc<Controller>>().inner().clone();
    let klingel = app.state::<Arc<anruf::Klingel>>().inner().clone();
    // No call hint stays on screen for an app that is gone, and Codex ends
    // with the app (stage 2).
    anruf::hinweise_entfernen(app);
    crate::codex::stoppen(app);
    let app = app.clone();
    herunterfahren(&controller, &klingel, move || app.exit(0));
}

/// "Hallosaurus beenden" for scripts/desktop-check.mjs: the same path as the tray menu.
#[tauri::command]
pub fn hallosaurus_beenden(app: AppHandle) {
    beenden(&app);
}

/// Hides through Tauri and, for a window that anruf::ohne_fokus_zeigen showed behind Tauri's
/// back, through Win32 as well.
pub fn verstecken(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
        if let Ok(hwnd) = main.hwnd() {
            use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
            unsafe { ShowWindow(hwnd.0, SW_HIDE) };
        }
    }
}

pub fn einrichten(app: &tauri::App, probe: bool) -> tauri::Result<()> {
    let oeffnen = MenuItem::with_id(app, "oeffnen", "Öffnen", true, None::<&str>)?;
    let ende = MenuItem::with_id(app, "beenden", "Hallosaurus beenden", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&oeffnen, &ende])?;
    let mut tray = TrayIconBuilder::with_id("hallosaurus")
        .tooltip(tooltip(probe))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "oeffnen" => anruf::nach_vorn(app, true),
            "beenden" => beenden(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                anruf::nach_vorn(tray.app_handle(), true);
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// Autostart: the probe never touches the Windows Run key; it does not even load the plugin.
pub struct Autostart {
    pub probe: bool,
}
impl Autostart {
    fn frei(&self) -> Result<()> {
        if self.probe {
            return Err(error(
                "probe",
                "In der Probe-App bleibt der Autostart aus.",
            ));
        }
        Ok(())
    }
    pub fn lesen(&self, lesen: impl FnOnce() -> Result<bool>) -> Result<bool> {
        self.frei()?;
        lesen()
    }
    /// Only a person signed in with a personal key changes it; the demo key 123 and a signed-out
    /// page get the device's own refusal.
    pub fn setzen(
        &self,
        person: impl FnOnce() -> Result<String>,
        an: bool,
        schalten: impl FnOnce(bool) -> Result<()>,
        lesen: impl FnOnce() -> Result<bool>,
    ) -> Result<bool> {
        self.frei()?;
        person()?;
        schalten(an)?;
        lesen()
    }
}

fn plugin_fehler(_: tauri_plugin_autostart::Error) -> crate::device::Failure {
    error("autostart", "Der Autostart ließ sich nicht ändern.")
}

#[tauri::command]
pub fn autostart_lesen(app: AppHandle, autostart: tauri::State<'_, Autostart>) -> Result<bool> {
    autostart.lesen(|| app.autolaunch().is_enabled().map_err(plugin_fehler))
}

#[tauri::command]
pub fn autostart_setzen(
    app: AppHandle,
    autostart: tauri::State<'_, Autostart>,
    controller: tauri::State<'_, Arc<Controller>>,
    an: bool,
) -> Result<bool> {
    autostart.setzen(
        || controller.person(),
        an,
        |an| {
            let manager = app.autolaunch();
            if an {
                manager.enable()
            } else {
                manager.disable()
            }
            .map_err(plugin_fehler)
        },
        || app.autolaunch().is_enabled().map_err(plugin_fehler),
    )
}

/// The self-test runs only in a probe build and only when HALLOSAURUS_PROBE_SELFTEST names the
/// result file. The real app ignores the variable.
pub fn selbsttest_pfad(probe: bool, wert: Option<OsString>) -> Option<PathBuf> {
    let pfad = PathBuf::from(wert.filter(|_| probe)?);
    (!pfad.as_os_str().is_empty()).then_some(pfad)
}

/// Runs in the page before the app's own scripts: asks for the microphone without a click,
/// checks the live track, stops it at once and reports to probe_selbsttest. The device label is
/// never reported.
pub const SELBSTTEST_SKRIPT: &str = r#"
window.addEventListener('DOMContentLoaded', async () => {
  const beginn = performance.now()
  let ton
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const spuren = stream.getAudioTracks()
    const spur = spuren[0]
    ton = { ok: !!spur && spur.readyState === 'live' && spur.enabled, spuren: spuren.length,
      zustand: spur ? spur.readyState : null, ms: Math.round(performance.now() - beginn) }
    stream.getTracks().forEach(t => t.stop())
    ton.gestoppt = stream.getTracks().every(t => t.readyState === 'ended')
  } catch (e) {
    ton = { ok: false, fehler: String(e && e.name || 'Fehler'), meldung: String(e && e.message || e),
      ms: Math.round(performance.now() - beginn) }
  }
  window.__TAURI__.core.invoke('probe_selbsttest', { ton })
}, { once: true })
"#;

pub struct Selbsttest {
    pub pfad: PathBuf,
    ton: Mutex<Option<mpsc::Sender<Value>>>,
}
impl Selbsttest {
    pub fn starten(app: &AppHandle, pfad: PathBuf) -> Arc<Self> {
        let (sender, empfang) = mpsc::channel();
        let test = Arc::new(Self {
            pfad,
            ton: Mutex::new(Some(sender)),
        });
        let app = app.clone();
        let pfad = test.pfad.clone();
        thread::spawn(move || {
            let ton = empfang
                .recv_timeout(Duration::from_secs(15))
                .unwrap_or_else(|_| json!({"ok": false, "fehler": "zeitueberschreitung"}));
            let fenster = fensterlauf(&app);
            let ergebnis = json!({
                "version": 1,
                "app": app.config().identifier,
                "ton": ton,
                "fenster": fenster,
                "beenden": "Hallosaurus beenden angefordert",
            });
            let _ = schreiben(&pfad, &ergebnis);
            beenden(&app);
        });
        test
    }
    fn ton(&self, ton: Value) -> Result<()> {
        let sender = self.ton.lock().unwrap_or_else(|e| e.into_inner()).take();
        sender
            .ok_or_else(|| error("selbsttest", "Der Selbsttest hat schon ein Ergebnis."))?
            .send(ton)
            .map_err(|_| error("selbsttest", "Der Selbsttest läuft nicht mehr."))
    }
}

/// × (CloseRequested) → hidden → shown again without the focus. Records whether the probe's
/// window was ever the active window of its thread or the foreground window: while unattended it
/// must never take the focus from the windows of the person working on this PC.
fn fensterlauf(app: &AppHandle) -> Value {
    let Some(main) = app.get_webview_window("main") else {
        return json!({"fehler": "Kein Hauptfenster."});
    };
    let hwnd = main.hwnd().map_or(std::ptr::null_mut(), |hwnd| hwnd.0);
    let (aktiv_vorher, vorn_vorher) = fokuslage(hwnd);
    let vorher = main.is_visible().unwrap_or(false);
    let _ = main.close();
    thread::sleep(Duration::from_millis(800));
    let versteckt = !main.is_visible().unwrap_or(true);
    anruf::nach_vorn(app, false);
    thread::sleep(Duration::from_millis(800));
    let wieder = main.is_visible().unwrap_or(false);
    let (aktiv_danach, vorn_danach) = fokuslage(hwnd);
    json!({
        "sichtbar_vorher": vorher, "versteckt_nach_schliessen": versteckt, "wieder_sichtbar": wieder,
        "aktiv": {"vorher": aktiv_vorher, "nach_oeffnen": aktiv_danach},
        "vordergrund": {"vorher": vorn_vorher, "nach_oeffnen": vorn_danach},
    })
}

/// Whether the window is the active window of its own thread and whether it is the foreground
/// window. A window that is active without being in the foreground only lacks the permission of
/// the foreground lock, which runs out on an idle PC.
fn fokuslage(hwnd: *mut std::ffi::c_void) -> (bool, bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
    };
    if hwnd.is_null() {
        return (true, true);
    }
    unsafe {
        let faden = GetWindowThreadProcessId(hwnd, std::ptr::null_mut());
        let mut info: GUITHREADINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
        let aktiv = GetGUIThreadInfo(faden, &mut info) == 0 || info.hwndActive == hwnd;
        (aktiv, GetForegroundWindow() == hwnd)
    }
}

fn schreiben(pfad: &Path, ergebnis: &Value) -> std::io::Result<()> {
    let teil = pfad.with_extension("teil");
    fs::write(&teil, serde_json::to_vec_pretty(ergebnis)?)?;
    fs::rename(&teil, pfad)
}

#[tauri::command]
pub fn probe_selbsttest(
    test: tauri::State<'_, Option<Arc<Selbsttest>>>,
    ton: Value,
) -> Result<()> {
    test.as_ref()
        .ok_or_else(|| error("selbsttest", "Kein Selbsttest aktiv."))?
        .ton(ton)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn the_probe_never_reaches_the_autostart_registry() {
        let aufgerufen = Cell::new(0);
        let anna = || Ok("Anna".to_owned());
        let probe = Autostart { probe: true };
        assert_eq!(
            probe
                .setzen(anna, true, |_| { aufgerufen.set(1); Ok(()) }, || Ok(true))
                .unwrap_err()
                .code,
            "probe"
        );
        assert_eq!(probe.lesen(|| { aufgerufen.set(2); Ok(true) }).unwrap_err().code, "probe");
        assert_eq!(aufgerufen.get(), 0);

        let echt = Autostart { probe: false };
        // The demo key 123 never reaches the Run key.
        let vorfuehrung = || Err(error("demo", "Im Vorführzugang läuft kein Claude."));
        assert_eq!(
            echt.setzen(vorfuehrung, true, |_| { aufgerufen.set(3); Ok(()) }, || Ok(true))
                .unwrap_err()
                .code,
            "demo"
        );
        assert_eq!(aufgerufen.get(), 0);
        let geschaltet = Cell::new(None);
        assert!(echt.setzen(anna, true, |an| { geschaltet.set(Some(an)); Ok(()) }, || Ok(true)).unwrap());
        assert_eq!(geschaltet.get(), Some(true));
        assert!(!echt.lesen(|| Ok(false)).unwrap());
        assert_eq!(tooltip(true), "Hallosaurus PROBE");
        assert_eq!(tooltip(false), "Hallosaurus");
    }

    #[test]
    fn only_a_probe_build_runs_the_self_test() {
        let wert = || Some(OsString::from("C:\\temp\\selbsttest.json"));
        assert_eq!(
            selbsttest_pfad(true, wert()),
            Some(PathBuf::from("C:\\temp\\selbsttest.json"))
        );
        assert_eq!(selbsttest_pfad(false, wert()), None);
        assert_eq!(selbsttest_pfad(true, None), None);
        assert_eq!(selbsttest_pfad(true, Some(OsString::new())), None);
    }

    #[test]
    fn the_self_test_result_lands_whole_in_its_file() {
        let ordner = tempfile::tempdir().unwrap();
        let pfad = ordner.path().join("ergebnis.json");
        schreiben(&pfad, &json!({"ton": {"ok": true}})).unwrap();
        let gelesen: Value = serde_json::from_slice(&fs::read(&pfad).unwrap()).unwrap();
        assert_eq!(gelesen["ton"]["ok"], true);
        assert!(!pfad.with_extension("teil").exists());
    }
}
