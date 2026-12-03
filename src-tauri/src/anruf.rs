//! Native side of voice calls (docs/anrufe.md, sections 7 and 7a): the
//! microphone rule, the Windows hint for an incoming call, the native ringtone and the window
//! coming to the front. The call state itself belongs to the shell (src/anruf/, part B);
//! src/desktop/sprache.js decides when these commands run.
pub mod hinweis;

use crate::device::{error, Result};
use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    webview::{PermissionKind, PermissionResponse},
    AppHandle, Emitter, Manager, Url,
};

/// Origin of the app's own pages on Windows (Tauri 2 without useHttpsScheme).
pub const APP_ORIGIN: &str = "http://tauri.localhost";

/// The microphone rule (docs/anrufe.md 7a): Tauri passes no requesting origin, only the
/// webview, so the page URL stands for it; the app loads no foreign frames. Only the microphone
/// for the app's own origin is allowed without a prompt; everything else keeps the WebView2
/// default, so chat and vault notifications still ask.
pub fn mikrofon_regel(seite: &Url, art: PermissionKind) -> PermissionResponse {
    if art == PermissionKind::Microphone && seite.origin().ascii_serialization() == APP_ORIGIN {
        PermissionResponse::Allow
    } else {
        PermissionResponse::Default
    }
}

/// Ringing stops natively after at most 45 s, the time after which the server marks the call
/// as missed.
pub const KLINGEL_HOECHSTENS: Duration = Duration::from_secs(45);
const HINWEIS_PAUSE: Duration = Duration::from_secs(8);

pub trait Uhr: Send + Sync {
    fn jetzt(&self) -> Instant;
}
pub struct Systemuhr;
impl Uhr for Systemuhr {
    fn jetzt(&self) -> Instant {
        Instant::now()
    }
}

pub trait Ton: Send + Sync {
    fn starten(&self) -> Result<()>;
    fn stoppen(&self);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HinweisWahl {
    vorgang: u64,
    bis: Instant,
    offen: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Lauf {
    anruf: u64,
    nummer: u64,
    bis: Instant,
    hoerbar: bool,
    seite_bestaetigt: bool,
    wahl: Option<HinweisWahl>,
}

/// One ringing per incoming call. Starting the same call again neither restarts nor extends it.
/// A stop, including a Windows hint choice, applies only to its own call.
pub struct Klingel {
    uhr: Box<dyn Uhr>,
    ton: Box<dyn Ton>,
    lauf: Mutex<Option<Lauf>>,
    naechste: Mutex<u64>,
    naechste_wahl: AtomicU64,
}
impl Klingel {
    pub fn new(uhr: Box<dyn Uhr>, ton: Box<dyn Ton>) -> Self {
        Self {
            uhr,
            ton,
            lauf: Mutex::new(None),
            naechste: Mutex::new(0),
            naechste_wahl: AtomicU64::new(0),
        }
    }
    /// Starts or resumes this call without extending its deadline.
    pub fn starten(&self, id: u64, rest_ms: Option<u64>) -> Result<Option<(u64, Duration)>> {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        let jetzt = self.uhr.jetzt();
        let rest = rest_ms.map_or(KLINGEL_HOECHSTENS, Duration::from_millis).min(KLINGEL_HOECHSTENS);
        let bis = jetzt + rest;
        if !lauf.as_ref().is_some_and(|l| l.anruf == id) {
            if lauf.take().is_some_and(|l| l.hoerbar) {
                self.ton.stoppen();
            }
            let mut naechste = self.naechste.lock().unwrap_or_else(|e| e.into_inner());
            *naechste += 1;
            *lauf = Some(Lauf {
                anruf: id, nummer: *naechste, bis, hoerbar: false, seite_bestaetigt: true, wahl: None,
            });
        }
        let aktuell = lauf.as_mut().unwrap();
        let frueher = bis < aktuell.bis;
        aktuell.bis = aktuell.bis.min(bis);
        aktuell.seite_bestaetigt = true;
        self.frist_pruefen(aktuell);
        let rest = aktuell.bis.saturating_duration_since(self.uhr.jetzt());
        if rest.is_zero() {
            return Ok(None);
        }
        if aktuell.hoerbar {
            return Ok(frueher.then_some((aktuell.nummer, rest)));
        }
        if aktuell.wahl.is_some() {
            return Ok(frueher.then_some((aktuell.nummer, rest)));
        }
        self.anlaufen(aktuell, rest)
    }
    /// `None` is only used when shutting down the app.
    pub fn stoppen(&self, id: Option<u64>) {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        if lauf.take_if(|l| id.is_none_or(|id| l.anruf == id)).is_some_and(|l| l.hoerbar) {
            self.ton.stoppen();
        }
    }
    fn anlaufen(&self, lauf: &mut Lauf, rest: Duration) -> Result<Option<(u64, Duration)>> {
        if rest.is_zero() {
            return Ok(None);
        }
        self.ton.starten()?;
        lauf.hoerbar = true;
        Ok(Some((lauf.nummer, rest)))
    }

    fn stumm(&self, lauf: &mut Lauf) {
        if lauf.hoerbar {
            lauf.hoerbar = false;
            self.ton.stoppen();
        }
    }

    /// A reload keeps the deadline. The new page decides whether this call is still ringing.
    fn beim_neuladen(&self) -> Option<u64> {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        let aktuell = lauf.as_mut()?;
        self.stumm(aktuell);
        aktuell.seite_bestaetigt = false;
        aktuell.wahl = None;
        (self.uhr.jetzt() < aktuell.bis).then_some(aktuell.anruf)
    }

    fn wahl_beginnen(&self, id: u64, aktion: &'static str) -> Option<(u64, Duration)> {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        let aktuell = lauf.as_mut().filter(|l| l.anruf == id && l.seite_bestaetigt && l.wahl.is_none())?;
        let jetzt = self.uhr.jetzt();
        self.frist_pruefen(aktuell);
        let pause = HINWEIS_PAUSE.min(aktuell.bis.saturating_duration_since(jetzt));
        if pause.is_zero() {
            return None;
        }
        let vorgang = self.naechste_wahl.fetch_add(1, Ordering::Relaxed) + 1;
        aktuell.wahl = Some(HinweisWahl { vorgang, bis: jetzt + pause, offen: Some(aktion) });
        self.stumm(aktuell);
        Some((vorgang, pause))
    }

    fn wahl_bestaetigen(&self, id: u64, vorgang: u64) -> bool {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        let wahl = lauf.as_mut().filter(|l| l.anruf == id).and_then(|l| l.wahl.as_mut());
        wahl.filter(|w| w.vorgang == vorgang && self.uhr.jetzt() < w.bis)
            .is_some_and(|w| w.offen.take().is_some())
    }

    fn wahl_ablaufen(&self, id: u64, vorgang: u64) -> Result<Option<(u64, Duration)>> {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        let jetzt = self.uhr.jetzt();
        let Some(aktuell) = lauf.as_mut().filter(|l| l.anruf == id && l.seite_bestaetigt) else { return Ok(None) };
        if aktuell.wahl.is_none_or(|w| w.vorgang != vorgang || jetzt < w.bis) {
            return Ok(None);
        }
        aktuell.wahl = None;
        let rest = aktuell.bis.saturating_duration_since(jetzt);
        self.anlaufen(aktuell, rest)
    }
    fn frist_pruefen(&self, lauf: &mut Lauf) {
        if lauf.hoerbar && self.uhr.jetzt() >= lauf.bis {
            self.stumm(lauf);
        }
    }
    fn ablaufen(&self, nummer: u64) {
        let mut lauf = self.lauf.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(aktuell) = lauf.as_mut().filter(|l| l.nummer == nummer) {
            self.frist_pruefen(aktuell);
        }
    }
    #[cfg(test)]
    pub fn hoerbar(&self) -> bool {
        self.lauf
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some_and(|l| l.hoerbar)
    }
}

/// The ringtone through the Windows sound API, looped from a WAV in memory.
pub struct Windowston;
impl Ton for Windowston {
    fn starten(&self) -> Result<()> {
        use windows_sys::Win32::Media::Audio::{
            PlaySoundW, SND_ASYNC, SND_LOOP, SND_MEMORY, SND_NODEFAULT,
        };
        static WAV: OnceLock<Vec<u8>> = OnceLock::new();
        let wav = WAV.get_or_init(klingelton_wav);
        let ok = unsafe {
            PlaySoundW(
                wav.as_ptr().cast(),
                std::ptr::null_mut(),
                SND_MEMORY | SND_ASYNC | SND_LOOP | SND_NODEFAULT,
            )
        };
        if ok == 0 {
            return Err(error("klingelton", "Der Klingelton ließ sich nicht abspielen."));
        }
        Ok(())
    }
    fn stoppen(&self) {
        use windows_sys::Win32::Media::Audio::PlaySoundW;
        unsafe { PlaySoundW(std::ptr::null(), std::ptr::null_mut(), 0) };
    }
}

/// A soft double ring, 3 s long: two 0.4 s bursts of 440 + 480 Hz, then a pause. Looped by
/// Windows. 16 kHz, 16 bit mono PCM.
pub fn klingelton_wav() -> Vec<u8> {
    const RATE: u32 = 16_000;
    let samples = (RATE * 3) as usize;
    let mut pcm = Vec::with_capacity(samples * 2);
    for i in 0..samples {
        let t = i as f64 / RATE as f64;
        let burst = [(0.0, 0.4), (0.6, 1.0)].into_iter().find(|(a, b)| t >= *a && t < *b);
        let value = burst.map_or(0.0, |(a, b)| {
            let fade = ((t - a).min(b - t) / 0.01).min(1.0);
            let tau = std::f64::consts::TAU;
            0.22 * fade * ((tau * 440.0 * t).sin() + (tau * 480.0 * t).sin())
        });
        pcm.extend_from_slice(&((value * i16::MAX as f64) as i16).to_le_bytes());
    }
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&RATE.to_le_bytes());
    wav.extend_from_slice(&(RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    wav.extend_from_slice(&pcm);
    wav
}

/// What a click on the Windows hint means for the shell ('anruf-aktion').
pub fn aktion_aus(argument: Option<&str>) -> &'static str {
    match argument {
        Some("annehmen") => "annehmen",
        Some("ablehnen") => "ablehnen",
        _ => "oeffnen",
    }
}

/// Channel ids and display names of this installation, as in hallo_kanaele() (datenbank.sql) and
/// KANAELE (src/chat/kanaele.js).
const KANALNAMEN: &[(&str, &str)] = &[("projekt-a", "Projekt A"), ("projekt-b", "Projekt B")];

fn kanal_name(kanal: &str) -> Option<&'static str> {
    KANALNAMEN.iter().find(|eintrag| eintrag.0 == kanal).map(|eintrag| eintrag.1)
}

/// Texts of the hint, checked before anything reaches Windows.
pub fn hinweis_texte(von: &str, kanal: &str) -> Result<(String, String)> {
    let von = von.trim();
    if von.is_empty() || von.chars().count() > 40 || von.chars().any(char::is_control) {
        return Err(error("eingabe", "Unbekannter Anrufer."));
    }
    let kanal = kanal_name(kanal).ok_or_else(|| error("eingabe", "Unbekannter Kanal."))?;
    Ok((format!("{von} ruft an"), format!("Gespräch im Kanal {kanal}")))
}

#[derive(Clone, Serialize)]
pub struct AnrufAktion {
    pub id: u64,
    pub aktion: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vorgang: Option<u64>,
}

/// Name of the event that carries a choice from the hint to the WebView. sprache.js forwards it
/// as 'anruf-aktion' through src/lib/geraet.js.
pub const AKTION_EREIGNIS: &str = "anruf-aktion";

/// Whether this build is the probe app; main.rs manages it from the built-in identifier.
pub struct Modus {
    pub probe: bool,
}

/// A choice in the Windows hint. "Annehmen" and "Ablehnen" silence the ringtone natively at
/// once, before the hidden and throttled WebView reacts; a click on the hint
/// itself only opens the app, and the call keeps ringing until it is answered or declined.
fn bei_wahl(klingel: &Klingel, id: u64, argument: Option<&str>) -> Option<(AnrufAktion, Option<Duration>)> {
    let aktion = aktion_aus(argument);
    if aktion == "oeffnen" {
        return Some((AnrufAktion { id, aktion, vorgang: None }, None));
    }
    let (vorgang, pause) = klingel.wahl_beginnen(id, aktion)?;
    Some((AnrufAktion { id, aktion, vorgang: Some(vorgang) }, Some(pause)))
}

/// Windows identifies the sender of a hint by its AppUserModelID. A portable EXE has none
/// registered, so the real app registers its identifier with its product name for the current
/// user (HKCU\Software\Classes\AppUserModelId). The probe leaves no registry entry and uses
/// PowerShell's id, as does the real app when the registration fails.
pub fn absender_id(probe: bool, kennung: &str, registrieren: impl FnOnce() -> bool) -> String {
    if !probe && registrieren() {
        kennung.to_owned()
    } else {
        hinweis::POWERSHELL_APP_ID.into()
    }
}

fn absender(app: &AppHandle) -> String {
    // Without a known mode the safe side is the probe's: no registry entry.
    let probe = app.try_state::<Modus>().map_or(true, |modus| modus.probe);
    let id = app.config().identifier.clone();
    let name = app
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "Hallosaurus".into());
    absender_id(probe, &id, || registrieren(&id, &name))
}

fn registrieren(id: &str, name: &str) -> bool {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return false;
    }
    let pfad = wide(&format!("Software\\Classes\\AppUserModelId\\{id}"));
    let wert = wide("DisplayName");
    let text = wide(name);
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        if RegCreateKeyExW(
            HKEY_CURRENT_USER,
            pfad.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            std::ptr::null(),
            &mut key,
            std::ptr::null_mut(),
        ) != 0
        {
            return false;
        }
        let ok = RegSetValueExW(
            key,
            wert.as_ptr(),
            0,
            REG_SZ,
            text.as_ptr().cast(),
            (text.len() * 2) as u32,
        ) == 0;
        RegCloseKey(key);
        ok
    }
}

/// The hints on screen; main.rs manages them.
pub type Hinweise = hinweis::Hinweise<hinweis::Toast>;

pub fn hinweise() -> Arc<Hinweise> {
    Arc::new(Hinweise::default())
}

/// Shows "Anna ruft an" as an incoming-call hint with "Annehmen" and "Ablehnen". If Windows
/// refuses that form, a plain hint follows; a click on it opens the app. The ringtone comes
/// from anruf_klingelton, so the hint itself stays silent. A call that stopped ringing in the
/// meantime gets no hint, and one that ends while Windows shows it loses it at once.
fn hinweis_zeigen(app: &AppHandle, generation: u64, id: u64, von: &str, kanal: &str) -> Result<()> {
    let (titel, text) = hinweis_texte(von, kanal)?;
    let hinweise = app.state::<Arc<Hinweise>>().inner().clone();
    if !hinweise.noch_aktuell(id, generation) {
        return Ok(());
    }
    let absender = absender(app);
    let melden = |app: AppHandle| {
        let hinweise = hinweise.clone();
        move |argument: Option<String>| {
            let klingel = app.state::<Arc<Klingel>>().inner().clone();
            let Some((wahl, pause)) = hinweise.bei_aktueller_wahl(id, generation, || {
                bei_wahl(&klingel, id, argument.as_deref())
            }).flatten() else {
                return;
            };
            if let Some((vorgang, pause)) = wahl.vorgang.zip(pause) {
                // Arm this before dispatch. A successful emit does not promise a JS listener.
                thread::spawn(move || {
                    thread::sleep(pause);
                    if let Ok(Some((nummer, rest))) = klingel.wahl_ablaufen(id, vorgang) {
                        nach_frist_abschalten(klingel, nummer, rest);
                    }
                });
            }
            if hinweise.noch_aktuell(id, generation) {
                nach_vorn(&app, true);
                let _ = app.emit_to("main", AKTION_EREIGNIS, wahl);
            }
        }
    };
    let zeigen = |anruf: bool| {
        let inhalt = hinweis::xml(&titel, &text, anruf);
        hinweis::zeigen(&absender, id, generation, &inhalt, melden(app.clone()))
    };
    let gezeigt = zeigen(true)
        .or_else(|_| zeigen(false))
        .map_err(|_| error("hinweis", "Der Windows-Hinweis ließ sich nicht zeigen."))?;
    if let Some(alt) = hinweise.merken(id, generation, gezeigt) {
        alt.entfernen();
    }
    Ok(())
}

/// Takes down every call hint; "Hallosaurus beenden" calls it before Claude shuts down.
pub fn hinweise_entfernen(app: &AppHandle) {
    if let Some(hinweise) = app.try_state::<Arc<Hinweise>>() {
        for gezeigt in hinweise.alle() {
            gezeigt.entfernen();
        }
    }
}

/// A new WebView must confirm the call again before it can ring for the remaining time.
pub fn beim_neuladen(app: &AppHandle) {
    let id = app.state::<Arc<Klingel>>().beim_neuladen();
    let hinweise = app.state::<Arc<Hinweise>>().beim_neuladen(id);
    for gezeigt in hinweise {
        gezeigt.entfernen();
    }
}

/// Restore, show and focus the main window; the second-launch handler, the tray and a choice in
/// the call hint do this, always after a click. Without `fokus` (the probe's self-test) the
/// window only becomes visible and never takes the foreground.
pub fn nach_vorn(app: &AppHandle, fokus: bool) {
    if let Some(main) = app.get_webview_window("main") {
        if !fokus {
            if let Ok(hwnd) = main.hwnd() {
                ohne_fokus_zeigen(hwnd.0);
            }
            return;
        }
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

/// Tauri's show() ends in ShowWindow(SW_SHOW), which activates the window; Windows lets a
/// background app take the foreground once the foreground lock timeout has passed, which is the
/// normal state on an idle PC. SW_SHOWNOACTIVATE shows (and restores) without activating. Tauri does
/// not learn about this, so `verstecken` hides with Win32 as well.
pub fn ohne_fokus_zeigen(hwnd: *mut std::ffi::c_void) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
    unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
}

pub fn klingel() -> Arc<Klingel> {
    Arc::new(Klingel::new(Box::new(Systemuhr), Box::new(Windowston)))
}

#[tauri::command]
pub async fn anruf_melden(app: AppHandle, id: u64, von: String, kanal: String) -> Result<()> {
    let generation = app.state::<Arc<Hinweise>>().generation();
    tauri::async_runtime::spawn_blocking(move || hinweis_zeigen(&app, generation, id, &von, &kanal))
        .await
        .map_err(|_| error("internal", "Der Hinweis wurde abgebrochen."))?
}

/// The call stopped ringing (answered, declined, ended or missed): its hint leaves the screen
/// and the action center.
#[tauri::command]
pub async fn anruf_hinweis_weg(hinweise: tauri::State<'_, Arc<Hinweise>>, id: u64) -> Result<()> {
    let hinweise = hinweise.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(gezeigt) = hinweise.vorbei(id) {
            gezeigt.entfernen();
        }
    })
    .await
    .map_err(|_| error("internal", "Der Hinweis wurde abgebrochen."))
}

#[tauri::command]
pub fn anruf_klingelton(klingel: tauri::State<'_, Arc<Klingel>>, id: u64, an: bool, rest_ms: Option<u64>) -> Result<()> {
    if !an {
        klingel.stoppen(Some(id));
    } else if let Some((nummer, rest)) = klingel.starten(id, rest_ms)? {
        nach_frist_abschalten(klingel.inner().clone(), nummer, rest);
    }
    Ok(())
}

fn nach_frist_abschalten(klingel: Arc<Klingel>, nummer: u64, rest: Duration) {
    thread::spawn(move || {
        thread::sleep(rest);
        klingel.ablaufen(nummer);
    });
}

#[tauri::command]
pub fn anruf_hinweis_bestaetigen(klingel: tauri::State<'_, Arc<Klingel>>, id: u64, vorgang: u64) -> bool {
    klingel.wahl_bestaetigen(id, vorgang)
}

#[tauri::command]
pub fn fenster_nach_vorn(app: AppHandle) -> Result<()> {
    nach_vorn(&app, true);
    Ok(())
}

/// A clock and a ringtone that count, for the tests here and in device/tests.rs.
#[cfg(test)]
pub mod testhilfen {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub struct Testuhr(pub Mutex<Instant>);
    impl Testuhr {
        pub fn neu() -> Arc<Self> {
            Arc::new(Self(Mutex::new(Instant::now())))
        }
        pub fn vor(&self, sekunden: u64) {
            *self.0.lock().unwrap() += Duration::from_secs(sekunden);
        }
    }
    impl Uhr for Arc<Testuhr> {
        fn jetzt(&self) -> Instant {
            *self.0.lock().unwrap()
        }
    }
    #[derive(Default)]
    pub struct Zaehler {
        pub an: AtomicUsize,
        pub aus: AtomicUsize,
    }
    impl Zaehler {
        pub fn gezaehlt(&self) -> (usize, usize) {
            (self.an.load(Ordering::SeqCst), self.aus.load(Ordering::SeqCst))
        }
    }
    impl Ton for Arc<Zaehler> {
        fn starten(&self) -> Result<()> {
            self.an.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn stoppen(&self) {
            self.aus.fetch_add(1, Ordering::SeqCst);
        }
    }
    pub fn testklingel() -> (Arc<Testuhr>, Arc<Zaehler>, Klingel) {
        let uhr = Testuhr::neu();
        let ton = Arc::new(Zaehler::default());
        let klingel = Klingel::new(Box::new(uhr.clone()), Box::new(ton.clone()));
        (uhr, ton, klingel)
    }
}

#[cfg(test)]
mod tests {
    use super::testhilfen::*;
    use super::*;
    use std::cell::Cell;

    #[test]
    fn only_the_microphone_of_the_own_origin_is_allowed() {
        let app = Url::parse("http://tauri.localhost/index.html#projekt-b").unwrap();
        assert_eq!(
            mikrofon_regel(&app, PermissionKind::Microphone),
            PermissionResponse::Allow
        );
        for fremd in [
            "https://tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://localhost:5173/",
            "https://example.com/",
            "http://tauri.localhost.example.com/",
        ] {
            let seite = Url::parse(fremd).unwrap();
            assert_eq!(
                mikrofon_regel(&seite, PermissionKind::Microphone),
                PermissionResponse::Default,
                "{fremd}"
            );
        }
        for art in [
            PermissionKind::Camera,
            PermissionKind::Notifications,
            PermissionKind::DisplayCapture,
            PermissionKind::Geolocation,
            PermissionKind::ClipboardRead,
            PermissionKind::Other,
        ] {
            assert_eq!(mikrofon_regel(&app, art), PermissionResponse::Default, "{art:?}");
        }
    }

    #[test]
    fn answering_or_declining_in_the_hint_silences_the_ring_at_once() {
        let (_, ton, klingel) = testklingel();
        klingel.starten(12, None).unwrap();
        let (wahl, pause) = bei_wahl(&klingel, 12, None).unwrap();
        assert_eq!((wahl.id, wahl.aktion), (12, "oeffnen"));
        assert!(pause.is_none());
        assert!(klingel.hoerbar(), "opening the app keeps the call ringing");
        let (wahl, pause) = bei_wahl(&klingel, 12, Some("annehmen")).unwrap();
        assert_eq!(wahl.aktion, "annehmen");
        assert_eq!(pause, Some(HINWEIS_PAUSE));
        assert!(!klingel.hoerbar());
        assert_eq!(ton.gezaehlt(), (1, 1));
        klingel.starten(13, None).unwrap();
        assert_eq!(bei_wahl(&klingel, 13, Some("ablehnen")).unwrap().0.aktion, "ablehnen");
        assert!(!klingel.hoerbar());
        // A second choice on a silent ringer changes nothing.
        assert!(bei_wahl(&klingel, 13, Some("ablehnen")).is_none());
        assert_eq!(ton.gezaehlt(), (2, 2));
    }

    #[test]
    fn a_delayed_hint_choice_does_not_silence_the_next_call() {
        let (_, ton, klingel) = testklingel();
        klingel.starten(12, None).unwrap();
        let alte_wahl = || bei_wahl(&klingel, 12, Some("ablehnen"));
        klingel.stoppen(Some(12));
        klingel.starten(13, None).unwrap();

        assert!(alte_wahl().is_none());
        klingel.stoppen(Some(12));
        assert!(klingel.hoerbar());
        assert_eq!(ton.gezaehlt(), (2, 1));
    }

    #[test]
    fn a_dropped_windows_event_resumes_the_same_call_without_extending_its_deadline() {
        let (uhr, ton, klingel) = testklingel();
        klingel.starten(12, None).unwrap();
        uhr.vor(26);
        // Windows delivers the click, but drop the event on its way to the WebView.
        let (wahl, pause) = bei_wahl(&klingel, 12, Some("annehmen")).unwrap();
        let vorgang = wahl.vorgang.unwrap();
        assert_eq!(pause, Some(Duration::from_secs(8)));
        assert_eq!(klingel.starten(12, None).unwrap(), None, "refresh cannot bypass the pause");
        uhr.vor(7);
        assert_eq!(klingel.wahl_ablaufen(12, vorgang).unwrap(), None);
        assert!(!klingel.hoerbar());
        uhr.vor(1);
        assert_eq!(klingel.wahl_ablaufen(12, vorgang).unwrap(), Some((1, Duration::from_secs(11))));
        assert!(klingel.hoerbar());
        assert!(!klingel.wahl_bestaetigen(12, vorgang), "the dropped event cannot be accepted late");
        uhr.vor(11);
        klingel.ablaufen(1);
        assert!(!klingel.hoerbar());
        assert_eq!(ton.gezaehlt(), (2, 2));
    }

    #[test]
    fn a_receipt_is_single_use_and_a_pause_cannot_restart_a_replaced_or_expired_call() {
        let (uhr, _, klingel) = testklingel();
        klingel.starten(12, None).unwrap();
        let (wahl, _) = bei_wahl(&klingel, 12, Some("ablehnen")).unwrap();
        let vorgang = wahl.vorgang.unwrap();
        assert!(klingel.wahl_bestaetigen(12, vorgang));
        assert!(!klingel.wahl_bestaetigen(12, vorgang));
        klingel.starten(13, Some(3_000)).unwrap();
        let (wahl, pause) = bei_wahl(&klingel, 13, Some("annehmen")).unwrap();
        assert_eq!(pause, Some(Duration::from_secs(3)));
        uhr.vor(8);
        assert_eq!(klingel.wahl_ablaufen(12, vorgang).unwrap(), None);
        assert_eq!(klingel.wahl_ablaufen(13, wahl.vorgang.unwrap()).unwrap(), None);
        assert!(!klingel.hoerbar());
    }

    #[test]
    fn the_probe_leaves_no_registry_entry_for_its_hints() {
        let geschrieben = Cell::new(0);
        let schreiben = |ok: bool| {
            let geschrieben = &geschrieben;
            move || {
                geschrieben.set(geschrieben.get() + 1);
                ok
            }
        };
        let powershell = hinweis::POWERSHELL_APP_ID;
        assert_eq!(absender_id(true, "de.hallosaurus.probe", schreiben(true)), powershell);
        assert_eq!(geschrieben.get(), 0, "the probe never writes the registry");
        assert_eq!(
            absender_id(false, "de.hallosaurus.desktop", schreiben(true)),
            "de.hallosaurus.desktop"
        );
        assert_eq!(absender_id(false, "de.hallosaurus.desktop", schreiben(false)), powershell);
        assert_eq!(geschrieben.get(), 2);
    }

    #[test]
    fn the_ringtone_stops_after_45_s_and_a_repeated_call_does_not_extend_it() {
        let (uhr, ton, klingel) = testklingel();
        let gezaehlt = || ton.gezaehlt();

        assert_eq!(klingel.starten(12, None).unwrap(), Some((1, KLINGEL_HOECHSTENS)));
        uhr.vor(30);
        assert_eq!(klingel.starten(12, None).unwrap(), None, "no new run, no extension");
        klingel.ablaufen(1);
        assert!(klingel.hoerbar());
        uhr.vor(14);
        klingel.ablaufen(1);
        assert!(klingel.hoerbar(), "44 s after the first start");
        uhr.vor(1);
        klingel.ablaufen(1);
        assert!(!klingel.hoerbar(), "45 s after the first start, not after the second call");
        assert_eq!(gezaehlt(), (1, 1));

        // After the 45 s only 'aus' ends the session; another 'an' stays silent.
        uhr.vor(5);
        assert_eq!(klingel.starten(12, None).unwrap(), None);
        assert!(!klingel.hoerbar());
        klingel.stoppen(Some(12));
        assert_eq!(gezaehlt(), (1, 1), "nothing left to stop");

        // The next incoming call rings again, and 'aus' stops it at once.
        assert_eq!(klingel.starten(13, None).unwrap(), Some((2, KLINGEL_HOECHSTENS)));
        klingel.stoppen(Some(13));
        assert!(!klingel.hoerbar());
        assert_eq!(gezaehlt(), (2, 2));
        // A late watchdog of an earlier run does nothing.
        klingel.starten(14, None).unwrap();
        uhr.vor(60);
        klingel.ablaufen(2);
        assert!(klingel.hoerbar(), "run 3 is not run 2");
        klingel.ablaufen(3);
        assert!(!klingel.hoerbar());
        klingel.stoppen(Some(14));
        assert_eq!(gezaehlt(), (3, 3));
    }

    #[test]
    fn a_reloaded_window_only_resumes_the_remaining_ring() {
        let (uhr, ton, klingel) = testklingel();
        klingel.starten(12, None).unwrap();
        uhr.vor(26);
        assert_eq!(klingel.beim_neuladen(), Some(12));
        assert!(!klingel.hoerbar(), "the old window no longer rings");
        uhr.vor(9);
        assert_eq!(klingel.starten(12, None).unwrap(), Some((1, Duration::from_secs(10))));
        uhr.vor(10);
        klingel.ablaufen(1);
        assert!(!klingel.hoerbar());
        assert_eq!(klingel.starten(12, None).unwrap(), None);
        assert_eq!(ton.gezaehlt(), (2, 2));
        assert_eq!(klingel.starten(13, Some(2500)).unwrap(), Some((2, Duration::from_millis(2500))));
    }

    #[test]
    fn the_ringtone_is_a_valid_looping_wav() {
        let wav = klingelton_wav();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize, wav.len() - 8);
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), 16_000 * 3 * 2);
        let sample = |s: f64| {
            let at = 44 + 2 * (s * 16_000.0) as usize;
            i16::from_le_bytes([wav[at], wav[at + 1]])
        };
        assert_eq!(sample(0.0), 0, "starts silent, so the loop does not click");
        assert_eq!(sample(2.5), 0, "pause after the second burst");
        assert!((0..400).any(|i| sample(0.2 + i as f64 / 16_000.0).abs() > 3000));
    }

    #[test]
    fn hint_texts_and_actions() {
        assert_eq!(
            hinweis_texte("Anna", "projekt-b").unwrap(),
            ("Anna ruft an".into(), "Gespräch im Kanal Projekt B".into())
        );
        assert_eq!(hinweis_texte(" Ben ", "projekt-a").unwrap().0, "Ben ruft an");
        for (von, kanal) in [("", "projekt-b"), ("Anna", "quatsch"), ("An\nna", "projekt-b")] {
            assert_eq!(hinweis_texte(von, kanal).unwrap_err().code, "eingabe");
        }
        assert_eq!(aktion_aus(Some("annehmen")), "annehmen");
        assert_eq!(aktion_aus(Some("ablehnen")), "ablehnen");
        assert_eq!(aktion_aus(None), "oeffnen");
        assert_eq!(aktion_aus(Some("<fremd>")), "oeffnen");
    }
}
