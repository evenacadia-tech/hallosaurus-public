//! The Windows hint for an incoming call as a WinRT toast. The call number and WebView generation
//! identify the hint so it can be removed from the screen and the action center.
use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, MutexGuard},
};
use windows::{
    core::{IInspectable, Interface, Ref, HSTRING},
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{
        ToastActivatedEventArgs, ToastNotification, ToastNotificationManager, ToastNotifier,
    },
};

/// PowerShell's AppUserModelID. Windows shows hints of a sender without its own registration
/// under it.
pub const POWERSHELL_APP_ID: &str =
    "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

fn xml_text(text: &str) -> String {
    let mut sicher = String::with_capacity(text.len());
    for zeichen in text.chars() {
        match zeichen {
            '&' => sicher.push_str("&amp;"),
            '<' => sicher.push_str("&lt;"),
            '>' => sicher.push_str("&gt;"),
            '"' => sicher.push_str("&quot;"),
            '\'' => sicher.push_str("&apos;"),
            _ => sicher.push(zeichen),
        }
    }
    sicher
}

/// The toast content. `anruf` asks for the incoming-call form with "Annehmen" and "Ablehnen";
/// without it the hint is plain and a click on it opens the app. Always silent: the ringtone
/// comes from anruf_klingelton.
pub fn xml(titel: &str, text: &str, anruf: bool) -> String {
    let (szenario, knoepfe) = if anruf {
        (
            r#" scenario="incomingCall""#,
            r#"<actions><action content="Annehmen" arguments="annehmen"/><action content="Ablehnen" arguments="ablehnen"/></actions>"#,
        )
    } else {
        ("", "")
    };
    format!(
        r#"<toast{szenario}><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual><audio silent="true"/>{knoepfe}</toast>"#,
        xml_text(titel),
        xml_text(text)
    )
}

/// How many ended calls are remembered, so a hint that appears only after its call ended is
/// taken down at once.
const VORBEI_MERKEN: usize = 32;

struct Stand<T> {
    generation: u64,
    offen: HashMap<u64, T>,
    vorbei: VecDeque<u64>,
}

/// The hints on screen, by call number.
pub struct Hinweise<T> {
    stand: Mutex<Stand<T>>,
}
impl<T> Default for Hinweise<T> {
    fn default() -> Self {
        Self {
            stand: Mutex::new(Stand {
                generation: 0,
                offen: HashMap::new(),
                vorbei: VecDeque::new(),
            }),
        }
    }
}
impl<T> Hinweise<T> {
    fn stand(&self) -> MutexGuard<'_, Stand<T>> {
        self.stand.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn generation(&self) -> u64 {
        self.stand().generation
    }
    /// False once the call stopped ringing; its hint is no longer shown.
    pub fn noch_aktuell(&self, id: u64, generation: u64) -> bool {
        let stand = self.stand();
        stand.generation == generation && !stand.vorbei.contains(&id)
    }
    pub fn bei_aktueller_wahl<R>(&self, id: u64, generation: u64, wahl: impl FnOnce() -> R) -> Option<R> {
        let stand = self.stand();
        (stand.generation == generation && !stand.vorbei.contains(&id)).then(wahl)
    }
    /// Keeps a hint that just went up. Returns what has to come down: the hint itself when its
    /// call ended while Windows was showing it, or an older hint of the same call.
    pub fn merken(&self, id: u64, generation: u64, hinweis: T) -> Option<T> {
        let mut stand = self.stand();
        if stand.generation != generation || stand.vorbei.contains(&id) {
            return Some(hinweis);
        }
        stand.offen.insert(id, hinweis)
    }
    /// The call stopped ringing: returns its hint to take down, if one is up.
    pub fn vorbei(&self, id: u64) -> Option<T> {
        let mut stand = self.stand();
        if !stand.vorbei.contains(&id) {
            stand.vorbei.push_back(id);
            if stand.vorbei.len() > VORBEI_MERKEN {
                stand.vorbei.pop_front();
            }
        }
        stand.offen.remove(&id)
    }
    /// Hide every hint and reject any still being shown.
    pub fn alle(&self) -> Vec<T> {
        self.beim_neuladen(None)
    }

    /// The new page may show a fresh hint for the call with a retained ringing deadline.
    pub fn beim_neuladen(&self, klingelt: Option<u64>) -> Vec<T> {
        let mut stand = self.stand();
        if let Some(id) = klingelt {
            stand.vorbei.retain(|vorbei| *vorbei != id);
        }
        stand.generation += 1;
        stand.offen.drain().map(|(_, hinweis)| hinweis).collect()
    }
}

struct ToastAdresse {
    tag: HSTRING,
    gruppe: HSTRING,
}

/// A hint Windows shows.
pub struct Toast {
    adresse: ToastAdresse,
    absender: HSTRING,
    notifier: ToastNotifier,
    toast: ToastNotification,
}

/// Builds the toast with tag and group, without showing it.
fn bauen(
    id: u64,
    generation: u64,
    inhalt: &str,
) -> windows::core::Result<(ToastNotification, ToastAdresse)> {
    let dokument = XmlDocument::new()?;
    dokument.LoadXml(&HSTRING::from(inhalt))?;
    let toast = ToastNotification::CreateToastNotification(&dokument)?;
    let adresse = ToastAdresse {
        tag: HSTRING::from(id.to_string()),
        // A late show from the previous page must use a separate history entry for the same call.
        gruppe: HSTRING::from(format!("hallosaurus-anruf-{generation}")),
    };
    toast.SetTag(&adresse.tag)?;
    toast.SetGroup(&adresse.gruppe)?;
    Ok((toast, adresse))
}

/// Shows the hint. `gewaehlt` gets the argument of the clicked button, None for a click on the
/// hint itself.
pub fn zeigen(
    absender: &str,
    id: u64,
    generation: u64,
    inhalt: &str,
    gewaehlt: impl Fn(Option<String>) + Send + 'static,
) -> windows::core::Result<Toast> {
    let (toast, adresse) = bauen(id, generation, inhalt)?;
    toast.Activated(&TypedEventHandler::new(
        move |_: Ref<ToastNotification>, args: Ref<IInspectable>| {
            let argument = args
                .as_ref()
                .and_then(|args| args.cast::<ToastActivatedEventArgs>().ok())
                .and_then(|args| args.Arguments().ok())
                .map(|argument| argument.to_string())
                .filter(|argument| !argument.is_empty());
            gewaehlt(argument);
            Ok(())
        },
    ))?;
    let absender = HSTRING::from(absender);
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&absender)?;
    notifier.Show(&toast)?;
    Ok(Toast {
        adresse,
        absender,
        notifier,
        toast,
    })
}

impl Toast {
    /// Off the screen and out of the action center. A hint the person already clicked away is
    /// gone anyway, so errors are ignored.
    pub fn entfernen(self) {
        let _ = self.notifier.Hide(&self.toast);
        if let Ok(verlauf) = ToastNotificationManager::History() {
            let _ = verlauf.RemoveGroupedTagWithId(
                &self.adresse.tag,
                &self.adresse.gruppe,
                &self.absender,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hint_text_is_escaped_and_the_call_form_has_both_buttons() {
        let anruf = xml("An<n>a & \"Co\" ruft an", "Gespräch im Kanal Projekt B", true);
        assert!(
            anruf.starts_with(r#"<toast scenario="incomingCall">"#),
            "{anruf}"
        );
        assert!(anruf.contains("<text>An&lt;n&gt;a &amp; &quot;Co&quot; ruft an</text>"));
        assert!(anruf.contains("<text>Gespräch im Kanal Projekt B</text>"));
        assert!(anruf.contains(r#"<audio silent="true"/>"#));
        assert!(anruf.contains(r#"<action content="Annehmen" arguments="annehmen"/>"#));
        assert!(anruf.contains(r#"<action content="Ablehnen" arguments="ablehnen"/>"#));
        let schlicht = xml("Ben ruft an", "Gespräch im Kanal Projekt A", false);
        assert!(schlicht.starts_with("<toast><visual>"));
        assert!(!schlicht.contains("<actions>") && !schlicht.contains("scenario"));
        assert!(schlicht.contains(r#"<audio silent="true"/>"#));
    }

    #[test]
    fn windows_accepts_the_hint_with_its_call_number_and_group() {
        // Builds the toast through WinRT without showing it.
        for anruf in [true, false] {
            let (toast, _) = bauen(
                12,
                7,
                &xml("Anna & Ben ruft an", "Gespräch im Kanal Projekt B", anruf),
            )
            .expect("Windows parses the hint");
            assert_eq!(toast.Tag().unwrap().to_string(), "12");
            assert_eq!(toast.Group().unwrap().to_string(), "hallosaurus-anruf-7");
        }
    }

    #[test]
    fn a_late_hint_from_the_old_page_leaves_the_new_hint_in_the_action_center() {
        let hinweise = Hinweise::default();
        let inhalt = xml("Ben ruft an", "Gespräch im Kanal Projekt B", true);
        let alte_generation = hinweise.generation();
        let (alter_toast, alte_adresse) = bauen(12, alte_generation, &inhalt).unwrap();

        assert!(hinweise.beim_neuladen(Some(12)).is_empty());
        let neue_generation = hinweise.generation();
        let (neuer_toast, neue_adresse) = bauen(12, neue_generation, &inhalt).unwrap();

        // Model Windows history for one AppID using the WinRT tag and group of each shown toast.
        let windows_adresse = |toast: &ToastNotification| {
            (toast.Tag().unwrap().to_string(), toast.Group().unwrap().to_string())
        };
        let neue_windows_adresse = windows_adresse(&neuer_toast);
        let mut verlauf = HashMap::from([(neue_windows_adresse.clone(), "new hint")]);
        assert!(hinweise.merken(12, neue_generation, neue_adresse).is_none());

        verlauf.insert(windows_adresse(&alter_toast), "old hint");
        let entfernt = hinweise.merken(12, alte_generation, alte_adresse).unwrap();
        assert_eq!(
            verlauf.remove(&(entfernt.tag.to_string(), entfernt.gruppe.to_string())),
            Some("old hint")
        );
        assert_eq!(verlauf, HashMap::from([(neue_windows_adresse, "new hint")]));
    }

    #[test]
    fn a_new_page_can_show_the_ringing_calls_hint_again_without_reviving_old_callbacks() {
        let hinweise = Hinweise::<&str>::default();
        let alt = hinweise.generation();
        assert_eq!(hinweise.merken(12, alt, "first hint"), None);
        assert_eq!(hinweise.vorbei(12), Some("first hint"));
        hinweise.vorbei(13);
        assert!(hinweise.beim_neuladen(Some(12)).is_empty());
        let neu = hinweise.generation();
        assert_ne!(alt, neu);
        assert_eq!(hinweise.bei_aktueller_wahl(12, alt, || "outdated"), None);
        assert_eq!(hinweise.merken(12, neu, "new hint"), None);
        assert!(!hinweise.noch_aktuell(13, neu), "a different ended call stays dismissed");
        assert_eq!(hinweise.vorbei(12), Some("new hint"));
    }

    #[test]
    fn a_hint_comes_down_when_its_call_ends_even_if_windows_shows_it_late() {
        let hinweise = Hinweise::<&str>::default();
        let generation = hinweise.generation();
        assert!(hinweise.noch_aktuell(1, generation));
        assert_eq!(hinweise.merken(1, generation, "a"), None);
        assert_eq!(
            hinweise.vorbei(1),
            Some("a"),
            "the hint of the ended call comes down"
        );
        assert_eq!(hinweise.vorbei(1), None, "only once");
        assert!(!hinweise.noch_aktuell(1, generation));

        // The call ended while Windows was still showing its hint: it comes down right away.
        assert_eq!(hinweise.vorbei(2), None);
        assert_eq!(hinweise.merken(2, generation, "b"), Some("b"));

        // A second hint of the same call replaces the first one.
        assert_eq!(hinweise.merken(3, generation, "c"), None);
        assert_eq!(hinweise.merken(3, generation, "c2"), Some("c"));
        assert_eq!(hinweise.merken(4, generation, "d"), None);
        let mut alle = hinweise.alle();
        alle.sort();
        assert_eq!(alle, ["c2", "d"]);
        assert_eq!(hinweise.merken(4, generation, "old window"), Some("old window"));
        assert!(!hinweise.noch_aktuell(4, generation));
        assert_eq!(hinweise.bei_aktueller_wahl(4, generation, || "action"), None);
        assert!(hinweise.alle().is_empty());

        // Only the last ended calls are remembered.
        for id in 100..100 + VORBEI_MERKEN as u64 + 1 {
            hinweise.vorbei(id);
        }
        let generation = hinweise.generation();
        assert!(hinweise.noch_aktuell(100, generation));
        assert!(!hinweise.noch_aktuell(101, generation));
    }
}
