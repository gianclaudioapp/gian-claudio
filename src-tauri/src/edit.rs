//! Editing files in the internal editor: saving (same encoding, never over a
//! newer version on the disk), the unsaved edits kept between runs ("evergreen"),
//! formatting with the project's formatter, and asking Claude to format a file or
//! to resolve the conflicts of a merge.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Some tab has edits that a quit would lose (not kept by "evergreen").
pub static UNSAVED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn set_unsaved(on: bool) {
    UNSAVED.store(on, Ordering::Relaxed);
}

/// Size and last change, as "size:mtime": what the tab read last.
fn stamp_of(path: &Path) -> Option<String> {
    let m = std::fs::metadata(path).ok()?;
    let mtime = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    Some(format!("{}:{}", m.len(), mtime))
}

/// The text as bytes in the file's encoding.
fn encode(text: &str, encoding: &str) -> Result<Vec<u8>, String> {
    Ok(match encoding {
        "UTF-8 BOM" => [&[0xEF, 0xBB, 0xBF][..], text.as_bytes()].concat(),
        "UTF-16 LE" => [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        "UTF-16 BE" => [0xFE, 0xFF].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
        "ISO-8859-1" => text
            .chars()
            .map(|c| u8::try_from(c as u32).map_err(|_| format!("«{c}» can't be written in ISO-8859-1.")))
            .collect::<Result<_, _>>()?,
        _ => text.as_bytes().to_vec(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    /// The file's new "size:mtime".
    stamp: String,
    /// The file had changed on the disk since `expect`: nothing was written.
    changed: bool,
}

/// Write the tab's text. `expect` is the version the tab read ("size:mtime",
/// "" for a file that isn't there yet): if the disk has another one, nothing
/// is written and `changed` says so.
#[tauri::command]
pub async fn file_write(path: String, text: String, encoding: String, expect: String) -> Result<Saved, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        let now = stamp_of(p).unwrap_or_default();
        if now != expect {
            return Ok(Saved { stamp: now, changed: true });
        }
        let bytes = encode(&text, &encoding)?;
        std::fs::write(p, bytes).map_err(|e| e.to_string())?;
        Ok(Saved { stamp: stamp_of(p).unwrap_or_default(), changed: false })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---- unsaved edits kept between runs ("evergreen") --------------------------------

fn buffers_dir() -> PathBuf {
    crate::store::data_dir().join("unsaved")
}

/// A stable file name for a tab (FNV-1a of its id: same name on every run).
fn buffer_file(tab: &str) -> PathBuf {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in tab.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    buffers_dir().join(format!("{h:016x}.json"))
}

/// Keep a tab's unsaved edits (JSON from the page: text, the disk's version, undo history).
#[tauri::command]
pub async fn buffer_keep(tab: String, data: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(buffers_dir()).map_err(|e| e.to_string())?;
        let f = buffer_file(&tab);
        let tmp = f.with_extension("tmp");
        std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &f).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn buffer_load(tab: String) -> Option<String> {
    std::fs::read_to_string(buffer_file(&tab)).ok()
}

#[tauri::command]
pub fn buffer_drop(tab: String) {
    let _ = std::fs::remove_file(buffer_file(&tab));
}

// ---- formatting ---------------------------------------------------------------------

/// A formatter found for a file: its name, and how to run it (reads stdin, writes stdout).
struct Formatter {
    name: &'static str,
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
}

/// The nearest folder (from the file's up) that has one of `names`.
fn find_up(start: &Path, names: &[&str]) -> Option<(PathBuf, PathBuf)> {
    let mut dir = start;
    loop {
        for n in names {
            let f = dir.join(n);
            if f.exists() {
                return Some((dir.to_path_buf(), f));
            }
        }
        dir = dir.parent()?;
    }
}

const PRETTIER_EXT: &[&str] = &[
    "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "json", "jsonc", "json5", "css", "scss", "less", "html", "htm", "vue", "md", "markdown", "mdx", "yaml",
    "yml", "graphql", "gql", "hbs", "handlebars",
];
const PRETTIER_CONFIGS: &[&str] = &[
    ".prettierrc", ".prettierrc.json", ".prettierrc.json5", ".prettierrc.yaml", ".prettierrc.yml", ".prettierrc.toml", ".prettierrc.js", ".prettierrc.cjs",
    ".prettierrc.mjs", ".prettierrc.ts", "prettier.config.js", "prettier.config.cjs", "prettier.config.mjs", "prettier.config.ts",
];

/// A program on the PATH (with Windows' extensions).
fn on_path(name: &str) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ""] } else { &[""] };
    std::env::split_paths(&std::env::var_os("PATH")?).find_map(|d| exts.iter().map(|e| d.join(format!("{name}{e}"))).find(|p| p.is_file()))
}

fn formatter_for(path: &Path) -> Option<Formatter> {
    let dir = path.parent()?;
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    let file = path.to_string_lossy().into_owned();
    if PRETTIER_EXT.contains(&ext.as_str()) {
        // The project's own prettier: node_modules/.bin, in the folder of its package.json.
        let bin = if cfg!(windows) { "node_modules/.bin/prettier.cmd" } else { "node_modules/.bin/prettier" };
        if let Some((root, program)) = find_up(dir, &[bin]) {
            return Some(Formatter { name: "Prettier", program, args: vec!["--stdin-filepath".into(), file], cwd: root });
        }
        if let Some((root, _)) = find_up(dir, PRETTIER_CONFIGS)
            && let Some(program) = on_path("prettier")
        {
            return Some(Formatter { name: "Prettier", program, args: vec!["--stdin-filepath".into(), file], cwd: root });
        }
    }
    match ext.as_str() {
        "rs" => {
            let (root, cargo) = find_up(dir, &["Cargo.toml"])?;
            let program = on_path("rustfmt")?;
            let edition = std::fs::read_to_string(cargo)
                .ok()
                .and_then(|t| t.lines().find_map(|l| l.trim().strip_prefix("edition").map(|r| r.trim_start_matches([' ', '=']).trim().trim_matches('"').to_string())))
                .unwrap_or_else(|| "2021".into());
            Some(Formatter { name: "rustfmt", program, args: vec!["--edition".into(), edition, "--emit".into(), "stdout".into()], cwd: root })
        }
        "go" => Some(Formatter { name: "gofmt", program: on_path("gofmt")?, args: vec![], cwd: dir.to_path_buf() }),
        "py" | "pyi" => {
            let (root, _) = find_up(dir, &["pyproject.toml", "ruff.toml", ".ruff.toml", "setup.cfg"])?;
            if let Some(program) = on_path("ruff") {
                return Some(Formatter { name: "Ruff", program, args: vec!["format".into(), "--stdin-filename".into(), file, "-".into()], cwd: root });
            }
            let program = on_path("black")?;
            Some(Formatter { name: "Black", program, args: vec!["-q".into(), "--stdin-filename".into(), file, "-".into()], cwd: root })
        }
        _ => None,
    }
}

/// The formatter the file would use ("Prettier", "rustfmt"…), or None: then Claude formats it.
#[tauri::command]
pub async fn file_formatter(path: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || formatter_for(Path::new(&path)).map(|f| f.name.to_string())).await.ok().flatten()
}

/// Run `cmd` with `input` on stdin; its stdout, or its error text. Stopped after `secs`.
fn run_with_input(mut cmd: Command, input: &str, secs: u64) -> Result<String, String> {
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::store::no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("No stdin")?;
    let input = input.to_string();
    std::thread::spawn(move || {
        let _ = stdin.write_all(input.as_bytes());
    });
    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(Duration::from_secs(secs)) {
        Ok(Ok(out)) if out.status.success() => Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
        Ok(Ok(out)) => {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            Err(if err.is_empty() { "The formatter failed.".into() } else { err.lines().take(6).collect::<Vec<_>>().join("\n") })
        }
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => {
            crate::history::kill_tree(pid);
            Err("The formatter took too long.".into())
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeAccess {
    config_dir: Option<String>,
    api_key_account: Option<String>,
    model: String,
}

/// Larger files aren't sent to Claude to format.
const MAX_CLAUDE_FORMAT: usize = 200 * 1024;

const FORMAT_PROMPT: &str = "Format this file ({name}) the way the usual formatter for its language would: indentation, spacing, line breaks. Don't change what the code does, don't rename anything, don't add or remove comments.\n\nReply with ONLY the whole formatted file: no prose, no code fence.\n\nThe file:\n";

/// Format the tab's text: with the project's formatter, or else with Claude.
/// Returns the formatted text (the page puts it in, as one undoable change).
#[tauri::command]
pub async fn file_format(path: String, text: String, claude: Option<ClaudeAccess>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if let Some(f) = formatter_for(p) {
            let mut cmd = if cfg!(windows) && f.program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat")) {
                let mut c = Command::new("cmd");
                c.arg("/C").arg(&f.program);
                c
            } else {
                Command::new(&f.program)
            };
            cmd.args(&f.args).current_dir(&f.cwd);
            return run_with_input(cmd, &text, 60);
        }
        let c = claude.ok_or("No formatter for this file.")?;
        if text.len() > MAX_CLAUDE_FORMAT {
            return Err("The file is too large to ask Claude.".into());
        }
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let prompt = FORMAT_PROMPT.replace("{name}", &name) + &text;
        let cwd = p.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into());
        let out = crate::history::ask_claude(&[], &cwd, c.config_dir.as_deref(), c.api_key_account.as_deref(), &c.model, &prompt).ok_or("Claude didn't answer.")?;
        Ok(strip_fence(&out, text.ends_with('\n')))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Claude's reply without a code fence around it, ending with a newline like the original.
fn strip_fence(reply: &str, newline: bool) -> String {
    let mut s = reply.trim_matches('\n');
    if s.starts_with("```") {
        s = s.split_once('\n').map(|(_, r)| r).unwrap_or("");
        s = s.trim_end().strip_suffix("```").unwrap_or(s).trim_end_matches('\n');
    }
    if newline { format!("{s}\n") } else { s.to_string() }
}

// ---- conflicts of a merge, resolved by Claude -----------------------------------------

#[derive(Deserialize)]
pub struct Conflict {
    /// The lines just before and after, to understand where it is.
    before: String,
    after: String,
    base: String,
    mine: String,
    theirs: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeAsk {
    path: String,
    conflicts: Vec<Conflict>,
    claude: ClaudeAccess,
}

const MERGE_PROMPT: &str = "Two people changed the same lines of the file {name}. For each conflict below you get: the original lines (BASE), one person's version (MINE), the other's (THEIRS, now on the disk), and a few lines around it. Merge each conflict into the lines that keep both people's intent; when they can't both be kept, prefer THEIRS for what it changed and keep MINE's other changes.\n\nReply with ONLY a JSON array of strings, one per conflict and in the same order: the merged lines of that conflict (without the lines around it). No prose, no code fence.\n";

/// Ask Claude to resolve a merge's conflicts: one text per conflict.
#[tauri::command]
pub async fn merge_ask(req: MergeAsk) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&req.path);
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut prompt = MERGE_PROMPT.replace("{name}", &name);
        for (i, c) in req.conflicts.iter().enumerate() {
            prompt.push_str(&format!(
                "\n=== Conflict {} ===\n--- around, before ---\n{}\n--- BASE ---\n{}\n--- MINE ---\n{}\n--- THEIRS ---\n{}\n--- around, after ---\n{}\n",
                i + 1,
                c.before,
                c.base,
                c.mine,
                c.theirs,
                c.after
            ));
        }
        let cwd = p.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into());
        let c = &req.claude;
        let out = crate::history::ask_claude(&[], &cwd, c.config_dir.as_deref(), c.api_key_account.as_deref(), &c.model, &prompt).ok_or("Claude didn't answer.")?;
        let json = out.trim().trim_start_matches("```json").trim_start_matches("```").trim_end_matches("```").trim();
        let list: Vec<String> = serde_json::from_str(json).map_err(|_| "Claude's answer can't be read.".to_string())?;
        if list.len() != req.conflicts.len() {
            return Err("Claude's answer doesn't match the conflicts.".into());
        }
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes() {
        assert_eq!(encode("a", "UTF-8 BOM").unwrap(), vec![0xEF, 0xBB, 0xBF, b'a']);
        assert_eq!(encode("a", "UTF-16 LE").unwrap(), vec![0xFF, 0xFE, b'a', 0]);
        assert_eq!(encode("a", "UTF-16 BE").unwrap(), vec![0xFE, 0xFF, 0, b'a']);
        assert_eq!(encode("é", "ISO-8859-1").unwrap(), vec![0xE9]);
        assert!(encode("€", "ISO-8859-1").is_err());
        assert_eq!(encode("é", "UTF-8").unwrap(), "é".as_bytes());
    }

    #[test]
    fn writes_only_over_the_version_read() {
        let d = std::env::temp_dir().join(format!("gc-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("a.txt");
        std::fs::write(&f, "one").unwrap();
        let read = stamp_of(&f).unwrap();
        let rt = tauri::async_runtime::block_on(file_write(f.to_string_lossy().into(), "two".into(), "UTF-8".into(), read.clone())).unwrap();
        assert!(!rt.changed);
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two");
        // Written meanwhile by someone else: the old stamp no longer matches.
        let again = tauri::async_runtime::block_on(file_write(f.to_string_lossy().into(), "three".into(), "UTF-8".into(), "1:1".into())).unwrap();
        assert!(again.changed);
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two");
        // A new file: expected "" (not there).
        let n = d.join("new.txt");
        assert!(!tauri::async_runtime::block_on(file_write(n.to_string_lossy().into(), "x".into(), "UTF-8".into(), String::new())).unwrap().changed);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn fences() {
        assert_eq!(strip_fence("```ts\nlet a = 1;\n```", true), "let a = 1;\n");
        assert_eq!(strip_fence("let a = 1;", false), "let a = 1;");
    }

    #[test]
    fn buffer_names_are_stable() {
        assert_eq!(buffer_file("file:x:C:\\a.ts"), buffer_file("file:x:C:\\a.ts"));
        assert_ne!(buffer_file("file:x:C:\\a.ts"), buffer_file("file:x:C:\\b.ts"));
    }
}

// ---- "Ask Claude" on a file -----------------------------------------------------------

/// Running asks, by id: their process, for "Stop".
static ASKS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, u32>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAsk {
    /// Chosen by the page: progress events and "Stop" use it.
    id: String,
    path: String,
    /// The tab's text (with its unsaved edits).
    text: String,
    prompt: String,
    /// "selection", "folder" or "context".
    scope: String,
    /// Selected lines (1-based, inclusive), for "selection".
    sel_from: Option<usize>,
    sel_to: Option<usize>,
    /// The context's folders (the working one first), for "context".
    dirs: Vec<String>,
    claude: ClaudeAccess,
}

#[derive(Serialize, Clone)]
struct AskProgress {
    id: String,
    text: String,
}

const ASK_PROMPT: &str = r#"You change one file for the user: {file}. You may read other files with your read-only tools to understand the code ({where}), but you must NOT change any file yourself: you only answer, in the format below, and the user reviews your changes before they are applied.

{scope}

The user asks:
{prompt}

Answer ONLY in this format, no prose around it, no code fence:

@@SUMMARY
<what you changed, in one or two sentences>
@@EDIT <short title of this change> | <why, in one short sentence>
<<<<<<<
<the exact lines of the file to replace: whole lines, copied exactly, unique in the file>
=======
<the new lines>
>>>>>>>

One @@EDIT per separate change, in the order they appear in the file, never overlapping. Keep each one small: only the lines that change, plus one line around if needed to make it unique. To add lines, replace a line next to where they go with itself plus the new lines.
If, to do the job well, other files must change too, add at the end one line for each:
@@OTHER <path of the file, relative to the folder> | <why, in one short sentence>
Write the summary, the titles and the reasons in the language of the user's request.

The file as it is now in the editor (it may have unsaved changes):
"#;

/// Ask Claude to change the file; the answer (in ASK_PROMPT's format) comes back
/// whole at the end, and piece by piece as `file-ask-progress` events meanwhile.
#[tauri::command]
pub async fn file_ask(app: tauri::AppHandle, req: FileAsk) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ask_run(&app, req)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn file_ask_stop(id: String) {
    if let Some(pid) = ASKS.lock().ok().and_then(|mut m| m.remove(&id)) {
        crate::history::kill_tree(pid);
    }
}

fn ask_run(app: &tauri::AppHandle, req: FileAsk) -> Result<String, String> {
    use std::io::{BufRead, BufReader};
    use tauri::Emitter;

    let path = Path::new(&req.path);
    let folder = path.parent().ok_or("No folder")?.to_path_buf();
    let (cwd, add): (PathBuf, Vec<String>) = match req.scope.as_str() {
        "context" if !req.dirs.is_empty() => (PathBuf::from(&req.dirs[0]), req.dirs[1..].to_vec()),
        _ => (folder.clone(), vec![]),
    };
    let rel = path.strip_prefix(&cwd).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| req.path.clone());
    let where_ = match req.scope.as_str() {
        "context" => "the folders of the user's project",
        _ => "the file's folder",
    };
    let scope = match (req.scope.as_str(), req.sel_from, req.sel_to) {
        ("selection", Some(a), Some(b)) => {
            let lines: Vec<&str> = req.text.split('\n').collect();
            let sel = lines.get(a.saturating_sub(1)..b.min(lines.len())).map(|l| l.join("\n")).unwrap_or_default();
            format!("Change ONLY lines {a} to {b} of the file (the user selected them); every @@EDIT must be inside them. The selected lines:\n{sel}")
        }
        _ => "You may change anything in this file.".to_string(),
    };
    let prompt = ASK_PROMPT.replace("{file}", &rel).replace("{where}", where_).replace("{scope}", &scope).replace("{prompt}", req.prompt.trim()) + &req.text;

    let mut cmd = crate::store::claude_std_command();
    cmd.args(["-p", "--no-session-persistence", "--output-format", "stream-json", "--verbose", "--include-partial-messages"])
        .args(["--model", &req.claude.model])
        .args(["--allowedTools", "Read", "Grep", "Glob", "LS"])
        .args(["--disallowedTools", "Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"]);
    for d in &add {
        cmd.args(["--add-dir", d]);
    }
    cmd.current_dir(&cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    if let Some(dir) = req.claude.config_dir.as_deref().filter(|d| !d.is_empty()) {
        cmd.env("CLAUDE_CONFIG_DIR", dir);
    }
    if let Some(key) = req.claude.api_key_account.as_deref().filter(|a| !a.is_empty()).and_then(crate::store::api_key) {
        cmd.env("ANTHROPIC_API_KEY", key);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    if let Ok(mut m) = ASKS.lock() {
        m.insert(req.id.clone(), pid);
    }
    let mut stdin = child.stdin.take().ok_or("No stdin")?;
    std::thread::spawn(move || {
        let _ = stdin.write_all(prompt.as_bytes());
    });
    // Stopped if it takes too long.
    let id_t = req.id.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(600));
        file_ask_stop(id_t);
    });

    let out = child.stdout.take().ok_or("No stdout")?;
    let (mut text, mut result) = (String::new(), None::<String>);
    let mut last = std::time::Instant::now();
    for line in BufReader::new(out).lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        match v["type"].as_str() {
            Some("stream_event") => {
                let ev = &v["event"];
                if ev["type"] == "content_block_delta" && ev["delta"]["type"] == "text_delta" {
                    text.push_str(ev["delta"]["text"].as_str().unwrap_or(""));
                    if last.elapsed() > Duration::from_millis(120) {
                        last = std::time::Instant::now();
                        let _ = app.emit("file-ask-progress", AskProgress { id: req.id.clone(), text: text.clone() });
                    }
                } else if ev["type"] == "message_start" {
                    // A new turn (after reading files): its text is the answer, not the earlier one.
                    text.clear();
                }
            }
            Some("result") => result = v["result"].as_str().map(str::to_string),
            _ => {}
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let stopped = ASKS.lock().map(|mut m| m.remove(&req.id).is_none()).unwrap_or(false);
    if stopped {
        return Err("stopped".into());
    }
    let answer = result.filter(|r| !r.trim().is_empty()).unwrap_or(text);
    if answer.trim().is_empty() {
        return Err(if status.success() { "Claude didn't answer.".into() } else { "Claude stopped with an error.".into() });
    }
    Ok(answer)
}

/// The task for a new chat started from "Ask Claude" (too long and multi-line for an
/// argument): written to a file, the chat is told to read it. Returns its path.
#[tauri::command]
pub fn ask_handoff(text: String) -> Result<String, String> {
    let dir = crate::store::data_dir().join("handoff");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Old ones (a day) go.
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d > Duration::from_secs(86_400));
            if old {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("task-{ms}.md"));
    std::fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}
