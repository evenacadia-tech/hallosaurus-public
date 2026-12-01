use crate::device::{error, Result, Session};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::Path,
    sync::{Arc, Weak},
    thread,
    time::Duration,
};
use tiny_http::{Method, Request, Response, Server};
use uuid::Uuid;

pub struct Service {
    server: Server,
    port: u16,
    token: String,
}
impl Service {
    pub fn bind() -> Result<Self> {
        let server = Server::http(("127.0.0.1", 0))
            .map_err(|_| error("hooks", "Lokaler Hook-Port konnte nicht geöffnet werden."))?;
        let port = server.server_addr().to_ip().unwrap().port();
        Ok(Self {
            server,
            port,
            token: Uuid::new_v4().simple().to_string(),
        })
    }
    pub fn environment(&self, launch: Uuid) -> Vec<(String, String)> {
        vec![
            ("HALLO_PORT".into(), self.port.to_string()),
            ("HALLO_TOKEN".into(), self.token.clone()),
            ("HALLO_LAUNCH_ID".into(), launch.to_string()),
        ]
    }
    pub fn settings(&self, dir: &Path) -> Result<tempfile::NamedTempFile> {
        let mut hooks = serde_json::Map::new();
        for name in [
            "UserPromptSubmit",
            "PermissionRequest",
            "PostToolUse",
            "PostToolUseFailure",
            "Stop",
            "StopFailure",
            "SessionEnd",
        ] {
            hooks.insert(name.into(),json!([{"hooks":[{"type":"http","url":format!("http://127.0.0.1:{}/hook",self.port),
                "headers":{"Authorization":"Bearer $HALLO_TOKEN"},"allowedEnvVars":["HALLO_TOKEN"],"timeout":1,"onFailure":"continue"}]}]));
        }
        // SessionStart supports command hooks. The launch credential stays in the environment.
        let command = r#"node -e "let b=[];process.stdin.on('data',d=>b.push(d));process.stdin.on('end',async()=>{try{await fetch('http://127.0.0.1:'+process.env.HALLO_PORT+'/hook',{method:'POST',headers:{Authorization:'Bearer '+process.env.HALLO_TOKEN},body:Buffer.concat(b),signal:AbortSignal.timeout(1500)})}catch{process.exitCode=1}})""#;
        hooks.insert("SessionStart".into(),json!([{"matcher":"clear|resume","hooks":[{"type":"command","command":command,"timeout":3}]}]));
        let failure = || {
            error(
                "settings",
                "Lokale Hook-Datei konnte nicht geschrieben werden.",
            )
        };
        let mut file = tempfile::Builder::new()
            .prefix("hooks-")
            .suffix(".json")
            .tempfile_in(dir)
            .map_err(|_| failure())?;
        serde_json::to_writer(&mut file, &json!({"hooks":hooks})).map_err(|_| failure())?;
        file.flush().map_err(|_| failure())?;
        Ok(file)
    }
    pub fn serve(self, session: Weak<Session>) {
        thread::spawn(move || {
            let auth = format!("Bearer {}", self.token);
            while let Some(s) = session.upgrade() {
                if s.expired() {
                    break;
                }
                match self.server.recv_timeout(Duration::from_millis(220)) {
                    Ok(Some(req)) => handle(req, &s, &auth),
                    Ok(None) => (),
                    Err(_) => break,
                }
            }
        });
    }
}
fn handle(mut request: Request, s: &Arc<Session>, auth: &str) {
    let route = request.url().to_owned();
    let authorized = request.method() == &Method::Post
        && matches!(route.as_str(), "/hook" | "/channel")
        && !request.headers().iter().any(|h| h.field.equiv("Origin"))
        && request
            .headers()
            .iter()
            .any(|h| h.field.equiv("Authorization") && h.value.as_str() == auth);
    if !authorized {
        let _ = request.respond(Response::empty(403));
        return;
    }
    let mut data = Vec::new();
    const LIMIT: u64 = 4 * 1024 * 1024;
    if request
        .as_reader()
        .take(LIMIT + 1)
        .read_to_end(&mut data)
        .is_err()
        || data.len() as u64 > LIMIT
    {
        let _ = request.respond(Response::empty(413));
        return;
    }
    let Ok(row) = serde_json::from_slice::<Value>(&data) else {
        let _ = request.respond(Response::empty(400));
        return;
    };
    if route == "/channel" {
        if let Some(reply) = s.connector(&row) {
            let _ = request.respond(Response::from_string(reply.to_string()));
            return;
        }
    } else if s.hook(&row) {
        let _ = request.respond(Response::empty(204));
        return;
    }
    let _ = request.respond(Response::empty(409));
}
