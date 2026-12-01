use super::*;
use reqwest::blocking::Client;
use std::collections::BTreeMap;

#[derive(Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Operation {
    operation_id: Uuid,
    plan_id: Option<u64>,
    revision: Option<u32>,
    peer: Option<String>,
    work: bool,
}
struct Entry {
    op: Operation,
    ended: bool,
    cancel: bool,
    waiting_for_terminal: bool,
}
struct Pending {
    peer: String,
    error: Option<&'static str>,
}
#[derive(Default)]
pub(super) struct Partner {
    entries: Vec<Entry>,
    pub(super) button_used: bool,
    pending: BTreeMap<u64, Pending>,
}

impl Partner {
    pub(super) fn terminal_idle(&mut self) {
        for entry in &mut self.entries {
            entry.waiting_for_terminal = false;
        }
    }
    fn foreground(&self) -> Option<&Entry> {
        self.entries.iter().rev().find(|e| !e.ended && e.op.work)
    }
    pub(super) fn hint(&self) -> Option<String> {
        let (plan, pending) = self.pending.last_key_value()?;
        if let Some(error) = pending.error {
            return Some(error.into());
        }
        if self.entries.iter().any(|e| {
            e.op.plan_id == Some(*plan) && e.op.work && (!e.ended || e.waiting_for_terminal)
        }) {
            return Some("Stopp angefordert".into());
        }
        Some(format!(
            "Gestoppt · {} bestätigt noch",
            pending.peer
        ))
    }
}

#[derive(Clone)]
pub(super) struct PlanServer {
    pub url: String,
    pub public_key: String,
}
impl Default for PlanServer {
    fn default() -> Self {
        Self {
            url: projects::URL.into(),
            public_key: projects::PUBLIC_KEY.into(),
        }
    }
}

impl Session {
    pub(super) fn stop_partner(self: &Arc<Self>, l: &mut Live) {
        if l.partner.button_used {
            return;
        }
        let Some(op) = l.partner.foreground().map(|e| e.op.clone()) else {
            return;
        };
        l.partner.button_used = true;
        let wait = matches!(l.status.zustand, "arbeitet" | "wartet" | "unterbrechung");
        self.cancel_partner(l, &op, wait);
        self.watch_plan(l, &op, true);
    }
    fn cancel_partner(&self, l: &mut Live, op: &Operation, wait: bool) {
        for entry in &mut l.partner.entries {
            if !entry.ended
                && entry.op.work
                && (entry.op.operation_id == op.operation_id
                    || (op.plan_id.is_some() && entry.op.plan_id == op.plan_id))
            {
                if !entry.cancel {
                    entry.waiting_for_terminal = wait;
                    entry.cancel = true;
                }
            }
        }
    }
    pub(super) fn partner_event(self: &Arc<Self>, l: &mut Live, row: &Value) -> Option<Value> {
        if l.closing || row["generation"].as_u64()? != self.launch.generation {
            return None;
        }
        let data = &row["partner"];
        // A lease without a matching operation is observable but cannot interrupt or acknowledge.
        if data["phase"] == "notice" && data["planId"].as_u64().is_some() {
            return Some(json!({"cancel":false,"halted":false}));
        }
        let op: Operation = serde_json::from_value(data.clone()).ok()?;
        let phase = data["phase"].as_str()?;
        if op.plan_id == Some(0)
            || (op.work
                && op.plan_id.is_some()
                && (op.revision.unwrap_or(0) == 0
                    || !op
                        .peer
                        .as_deref()
                        .is_some_and(|p| p.starts_with("Claude (") && p.ends_with(')'))))
        {
            return None;
        }
        let i = l
            .partner
            .entries
            .iter()
            .position(|e| e.op.operation_id == op.operation_id);
        if phase == "begin" && i.is_none() {
            if op.work
                && op
                    .plan_id
                    .is_some_and(|p| l.partner.pending.contains_key(&p))
            {
                return None;
            }
            if op.work {
                l.partner.button_used = false;
                l.partner
                    .entries
                    .retain(|entry| !entry.ended || entry.op.plan_id != op.plan_id);
            }
            l.partner.entries.push(Entry {
                op: op.clone(),
                ended: false,
                cancel: false,
                waiting_for_terminal: false,
            });
        }
        if phase == "end" && !op.work {
            if let Some(i) = i {
                if l.partner.entries[i].op != op {
                    return None;
                }
                l.partner.entries.remove(i);
            }
            return Some(json!({"cancel":false,"halted":false}));
        }
        let i = i.or_else(|| {
            l.partner
                .entries
                .iter()
                .position(|e| e.op.operation_id == op.operation_id)
        })?;
        if l.partner.entries[i].op != op {
            return None;
        }
        match phase {
            "begin" | "poll" => (),
            "end" => {
                l.partner.entries[i].ended = true;
                self.report(l);
            }
            "stopSeen" if op.work && op.plan_id.is_some() => {
                if !l.partner.entries[i].ended {
                    let foreground = l
                        .partner
                        .foreground()
                        .is_some_and(|e| e.op.plan_id == op.plan_id);
                    if foreground && !l.partner.entries[i].cancel {
                        self.interrupt(l).ok()?;
                    }
                    let wait = foreground
                        && matches!(l.status.zustand, "arbeitet" | "wartet" | "unterbrechung");
                    self.cancel_partner(l, &op, wait);
                    self.watch_plan(l, &op, false);
                }
            }
            _ => return None,
        }
        let entry = &l.partner.entries[i];
        let halted = entry.ended
            && !entry.waiting_for_terminal
            && (entry.cancel || matches!(l.status.zustand, "bereit" | "startet"))
            && op.work
            && !l
                .partner
                .entries
                .iter()
                .any(|e| !e.ended && e.op.work && e.op.plan_id == op.plan_id);
        Some(json!({"cancel":l.partner.entries[i].cancel,"halted":halted}))
    }
    fn watch_plan(self: &Arc<Self>, l: &mut Live, op: &Operation, request: bool) {
        let Some(plan) = op.plan_id else { return };
        if l.partner.pending.contains_key(&plan) {
            return;
        }
        let Some(record) = &l.record else { return };
        let project = record.project.clone();
        let revision = op.revision.unwrap_or_default();
        let peer = op
            .peer
            .as_deref()
            .unwrap_or("")
            .trim_start_matches("Claude (")
            .trim_end_matches(')')
            .to_owned();
        l.partner
            .pending
            .insert(plan, Pending { peer, error: None });
        self.report(l);
        let Some(key) = self.key.clone() else {
            l.partner.pending.get_mut(&plan).unwrap().error =
                Some("Persönliche Anmeldung für den Planstopp fehlt.");
            self.report(l);
            return;
        };
        let session = Arc::downgrade(self);
        let server = self.plan_server.clone();
        thread::spawn(move || {
            let fail = |message| {
                if let Some(s) = session.upgrade() {
                    let mut live = lock(&s.live);
                    if let Some(pending) = live.partner.pending.get_mut(&plan) {
                        pending.error = Some(message);
                        s.report(&live);
                    }
                }
            };
            let Ok(client) = Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(6))
                .build()
            else {
                fail("Die Verbindung zum Planserver konnte nicht eingerichtet werden.");
                return;
            };
            let read = json!({"p_schluessel":&*key,"p_kanal":project,"p_plan":plan});
            let mut stop = read.clone();
            stop["p_aktion"] = json!("stoppen");
            stop["p_revision"] = json!(revision);
            let mut submit = request;
            let mut backoff = Duration::from_millis(250);
            loop {
                let (method, data) = if submit {
                    ("hallo_arbeit_plan", &stop)
                } else {
                    ("hallo_arbeit_lesen", &read)
                };
                let response = client
                    .post(format!(
                        "{}/rest/v1/rpc/{method}",
                        server.url.trim_end_matches('/')
                    ))
                    .header("apikey", &server.public_key)
                    .json(data)
                    .send();
                if let Ok(response) = response {
                    let code = response.status();
                    if code.is_client_error() && !matches!(code.as_u16(), 408 | 429) {
                        fail("Der Server hat den Planstopp nicht bestätigt.");
                        break;
                    }
                    if code.is_success() {
                        if let Ok(body) = response.json::<Value>() {
                            if body["id"].as_u64() == Some(plan) && body["kanal"] == project {
                                if body["status"] == "gestoppt"
                                    && body["teile"].as_array().is_some_and(|a| {
                                        a.len() == 2
                                            && a.iter().all(|p| p["stopp_quittiert"] == true)
                                    })
                                {
                                    if let Some(s) = session.upgrade() {
                                        let mut live = lock(&s.live);
                                        live.partner.pending.remove(&plan);
                                        s.report(&live);
                                    }
                                    break;
                                }
                                if body["status"] == "stopp_angefordert" {
                                    submit = false;
                                    backoff = Duration::from_millis(500);
                                }
                            }
                        }
                    }
                }
                // A captured human request survives a page reload until the server accepts it.
                if !submit && session.upgrade().is_none() {
                    break;
                }
                thread::sleep(backoff);
                backoff = (backoff * 2).min(Duration::from_secs(5));
            }
        });
    }
}
