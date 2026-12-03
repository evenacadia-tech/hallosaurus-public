use crate::{
    device::{error, Controller, Launch, Result, Status},
    projects::{self, Project},
};
use std::{path::PathBuf, sync::Arc};
use tauri::{
    ipc::{Channel, InvokeBody, Request, Response},
    AppHandle, State,
};
use tauri_plugin_dialog::DialogExt;

type Device<'a> = State<'a, Arc<Controller>>;
async fn run<T: Send + 'static>(task: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| error("internal", "Der Gerätebefehl wurde abgebrochen."))?
}

fn raw_key(body: &InvokeBody) -> Result<&str> {
    let key = match body {
        InvokeBody::Raw(bytes) if bytes.len() <= 4096 => std::str::from_utf8(bytes).ok(),
        _ => None,
    };
    key.ok_or_else(|| {
        error(
            "not_authorized",
            "Der Schlüssel muss als UTF-8-Rohdaten vorliegen (höchstens 4096 Bytes).",
        )
    })
}

#[tauri::command]
pub async fn authorize(device: Device<'_>, request: Request<'_>) -> Result<serde_json::Value> {
    let key = raw_key(request.body())?.to_owned();
    let device = device.inner().clone();
    let page = device.page();
    run(move || device.authorize(page, key)).await
}
#[tauri::command]
pub async fn suggestions(device: Device<'_>) -> Result<Vec<Project>> {
    let d = device.inner().clone();
    run(move || d.suggestions()).await
}
#[tauri::command]
pub async fn pick_folder(app: AppHandle, device: Device<'_>) -> Result<Option<Project>> {
    device.folder_picker()?;
    run(move || {
        let Some(path) = app
            .dialog()
            .file()
            .set_title("Projektordner auswählen")
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let path: PathBuf = path
            .into_path()
            .map_err(|_| error("unsupported_folder", "Lokalen Ordner auswählen."))?;
        projects::picked(&path).map(Some)
    })
    .await
}
#[tauri::command]
pub async fn check_folder(device: Device<'_>, folder_id: String) -> Result<()> {
    let d = device.inner().clone();
    run(move || d.check_folder(&folder_id)).await
}
#[tauri::command]
pub fn attach(
    device: Device<'_>,
    output: Channel<Response>,
    status: Channel<Status>,
) -> Result<Launch> {
    device.attach(output, status)
}
#[tauri::command]
pub async fn start(
    device: Device<'_>,
    launch: Launch,
    folder_id: String,
    cols: u16,
    rows: u16,
) -> Result<()> {
    let d = device.inner().clone();
    run(move || d.start(launch, &folder_id, cols, rows)).await
}
#[tauri::command]
pub fn write(device: Device<'_>, launch: Launch, data: String) -> Result<()> {
    device.write(launch, data)
}
#[tauri::command]
pub fn resize(device: Device<'_>, launch: Launch, cols: u16, rows: u16) -> Result<()> {
    device.resize(launch, cols, rows)
}
#[tauri::command]
pub fn stop(device: Device<'_>, launch: Launch) -> Result<()> {
    device.stop(launch)
}
#[tauri::command]
pub fn ack(device: Device<'_>, launch: Launch, total_bytes: u64) -> Result<()> {
    device.ack(launch, total_bytes)
}
#[tauri::command]
pub async fn close(device: Device<'_>, launch: Launch) -> Result<()> {
    let d = device.inner().clone();
    run(move || d.close(launch)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn authorize_accepts_only_a_utf8_raw_body() {
        assert_eq!(
            raw_key(&InvokeBody::Raw("Prüfung".as_bytes().to_vec())).unwrap(),
            "Prüfung"
        );
        for body in [
            InvokeBody::Json(json!({"key":"123"})),
            InvokeBody::Json(json!("123")),
            InvokeBody::Json(json!([49, 50, 51])),
            InvokeBody::Raw(vec![0xff]),
            InvokeBody::Raw(vec![b'a'; 4097]),
        ] {
            assert_eq!(raw_key(&body).unwrap_err().code, "not_authorized");
        }
    }
}
