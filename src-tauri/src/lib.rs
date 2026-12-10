mod appupdate;
mod clipboard;
mod edit;
mod files;
mod gitextra;
mod gitinfo;
mod gitops;
mod history;
mod links;
mod pastes;
mod pty;
mod sandbox;
mod shells;
mod status;
mod store;
mod usage;

pub use status::{hook_main, statusline_main};

use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    // First: a second launch (Start menu, autostart, shortcut) only brings the running
    // app forward, instead of a second app sharing the same files. Not in a dev build:
    // it has the installed app's identifier, and must run next to it (see store::DEV).
    if !store::DEV {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| status::show_main(app)));
    }
    let app = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // In-app updates from the GitHub releases (see plugins.updater in tauri.conf.json).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .manage(pty::PtyState::default())
        .manage(appupdate::PendingUpdate::default())
        .setup(|app| {
            history::migrate_legacy_layout();
            status::prune_status_files();
            status::setup_tray(app)?;
            status::setup_shortcut(app)?;
            if store::DEV
                && let Some(w) = app.get_webview_window("main")
            {
                let _ = w.set_title("Gian Claudio (dev)");
            }
            // Started with Windows: stay in the tray until called.
            if std::env::args().any(|a| a == "--minimized")
                && let Some(w) = app.get_webview_window("main")
            {
                let _ = w.hide();
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing hides to the tray, so running chats keep going. Not in a
            // dev build: there the × really quits, like any test run.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !store::DEV && status::CLOSE_TO_TRAY.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                } else if edit::UNSAVED.load(Ordering::Relaxed) {
                    // Files with unsaved edits: the page asks first, then quits.
                    api.prevent_close();
                    let _ = window.emit("quit-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::session_exists,
            pty::session_titles,
            store::app_paths,
            store::state_load,
            store::state_save,
            store::account_dir,
            store::account_status,
            store::apikey_set,
            store::account_remove,
            store::context_remove_files,
            store::open_folder,
            store::reveal_file,
            links::link_resolve,
            links::link_open,
            shells::shells_list,
            sandbox::sandbox_scan,
            sandbox::sandbox_git_trust,
            sandbox::sandbox_create,
            sandbox::sandbox_remove,
            sandbox::sandbox_prompt_file,
            sandbox::sandbox_changes,
            sandbox::sandbox_diff,
            sandbox::sandbox_summary,
            sandbox::sandbox_summary_read,
            sandbox::sandbox_apply,
            sandbox::sandbox_fork,
            sandbox::sandbox_git_info,
            sandbox::sandbox_commit_message,
            sandbox::sandbox_branch,
            store::claude_latest,
            store::claude_check,
            usage::context_base,
            history::history_save,
            history::history_list,
            history::transcript_read,
            history::history_read_file,
            history::history_set_important,
            history::context_prompt_file,
            history::history_search,
            status::status_settings_file,
            status::global_hotkey_set,
            status::status_read,
            status::status_forget,
            status::status_line_read,
            status::account_limits_read,
            status::notify,
            status::tray_set_labels,
            status::set_close_to_tray,
            status::autostart_get,
            status::autostart_set,
            clipboard::clipboard_read,
            clipboard::clipboard_write,
            gitinfo::git_info,
            gitops::git_commit,
            gitops::git_commit_message,
            gitops::git_push,
            gitops::git_pull,
            gitops::git_fetch,
            gitops::git_defaults,
            appupdate::app_update_check,
            appupdate::app_update_install,
            gitops::git_test_remote,
            gitops::git_stash_list,
            gitops::git_stash_push,
            gitops::git_stash_do,
            gitops::git_stash_files,
            gitops::git_stash_diff,
            gitops::git_stash_summarize,
            gitops::git_branches,
            gitops::git_switch,
            gitextra::git_discard,
            gitextra::git_discard_undo,
            gitextra::git_tag_info,
            gitextra::git_tags_remote,
            gitextra::git_tag_create,
            gitextra::git_tag_push,
            gitextra::git_push_tags,
            files::file_read,
            files::file_stat,
            files::file_git_marks,
            files::file_git_base,
            files::files_list,
            files::paste_text_file,
            files::format_rules_ask,
            edit::set_unsaved,
            edit::file_write,
            edit::buffer_keep,
            edit::buffer_load,
            edit::buffer_drop,
            edit::file_formatter,
            edit::file_format,
            edit::merge_ask,
            edit::file_ask,
            edit::file_ask_stop,
            edit::ask_handoff,
            pastes::paste_lookup,
            pastes::paste_image_file,
            pastes::paste_open_text,
            pastes::clipboard_write_image,
            usage::usage_sessions,
            quit_app,
            quit_now
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application");
    app.run(|app, event| {
        // However the app ends (tray Quit, last window closed), the chats' processes end with it.
        if let tauri::RunEvent::Exit = event {
            app.state::<pty::PtyState>().kill_all();
        }
    });
}

/// Really quit (the close button only hides to the tray). With unsaved files
/// the page asks first (`quit-requested`), then calls `quit_now`.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    if edit::UNSAVED.load(Ordering::Relaxed) {
        let _ = app.emit("quit-requested", ());
    } else {
        app.exit(0);
    }
}

/// Quit without asking: the unsaved files were saved or let go.
#[tauri::command]
fn quit_now(app: tauri::AppHandle) {
    app.exit(0);
}
