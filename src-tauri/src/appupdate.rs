//! Updates of Gian Claudio itself, from the GitHub releases, on a channel:
//! "stable" reads the latest release (as the updater's own endpoint does);
//! "beta" asks GitHub for the list of releases and takes the newest one, a
//! pre-release or not, so beta testers get both betas and stable versions.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const REPO: &str = "gianclaudioapp/gian-claudio";

/// The update found by the last check, until it is installed.
#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<Update>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current_version: String,
    body: Option<String>,
}

#[derive(Serialize, Clone)]
struct Progress {
    percent: Option<f64>,
}

/// Where the channel's update manifest (latest.json) is.
fn manifest_url(beta: bool) -> Result<String, String> {
    if !beta {
        return Ok(format!("https://github.com/{REPO}/releases/latest/download/latest.json"));
    }
    // The newest published release with a manifest, beta or stable (GitHub lists
    // releases newest first; drafts aren't listed without a token).
    let body = ureq::get(&format!("https://api.github.com/repos/{REPO}/releases?per_page=15"))
        .set("User-Agent", "GianClaudio-updater")
        .set("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(20))
        .call()
        .map_err(|e| e.to_string())?
        .into_string()
        .map_err(|e| e.to_string())?;
    let list: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    list.as_array()
        .into_iter()
        .flatten()
        .filter(|r| !r["draft"].as_bool().unwrap_or(false))
        .find_map(|r| {
            r["assets"].as_array()?.iter().find(|a| a["name"] == "latest.json")?["browser_download_url"].as_str().map(String::from)
        })
        .ok_or_else(|| "No release with an update manifest.".into())
}

/// Check the channel; the update found is kept for `app_update_install`.
#[tauri::command]
pub async fn app_update_check(app: AppHandle, pending: State<'_, PendingUpdate>, beta: bool) -> Result<Option<UpdateInfo>, String> {
    let url = tauri::async_runtime::spawn_blocking(move || manifest_url(beta)).await.map_err(|e| e.to_string())??;
    let url = url::Url::parse(&url).map_err(|e| e.to_string())?;
    let updater = app.updater_builder().endpoints(vec![url]).map_err(|e| e.to_string())?.build().map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    let info = update.as_ref().map(|u| UpdateInfo { version: u.version.clone(), current_version: u.current_version.clone(), body: u.body.clone() });
    *pending.0.lock().map_err(|e| e.to_string())? = update;
    Ok(info)
}

/// Download and install the update found by the last check, reporting progress
/// as "app-update-progress" events. The frontend restarts the app afterwards.
#[tauri::command]
pub async fn app_update_install(app: AppHandle, pending: State<'_, PendingUpdate>) -> Result<(), String> {
    let update = pending.0.lock().map_err(|e| e.to_string())?.take().ok_or("No update to install: check again.")?;
    let mut done: u64 = 0;
    update
        .download_and_install(
            |chunk, total| {
                done += chunk as u64;
                let percent = total.filter(|t| *t > 0).map(|t| (done as f64 / t as f64 * 100.0).min(100.0));
                let _ = app.emit("app-update-progress", Progress { percent });
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())
}
