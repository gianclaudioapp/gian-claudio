//! The internal file viewer: reading a file for its tab, the git marks next to
//! its lines, and the list of files for "open a file" (Ctrl+P).

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use base64::Engine;
use serde::Serialize;

use crate::gitops;

/// Text files larger than this are not shown (the tab offers the default app).
const MAX_TEXT: u64 = 20 * 1024 * 1024;
/// Same for images, sent to the page as a data URL.
const MAX_IMAGE: u64 = 40 * 1024 * 1024;
/// At most this many files are listed for Ctrl+P per folder.
const MAX_LISTED: usize = 50_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    /// "text", "image", "binary", "large", "missing" or "dir".
    kind: &'static str,
    text: Option<String>,
    data_url: Option<String>,
    /// "UTF-8", "UTF-8 BOM", "UTF-16 LE", "UTF-16 BE".
    encoding: Option<&'static str>,
    size: u64,
    /// Last change, in ms since 1970: polled to reload the tab.
    mtime: u64,
}

impl FileContent {
    fn empty(kind: &'static str, size: u64, mtime: u64) -> Self {
        FileContent { kind, text: None, data_url: None, encoding: None, size, mtime }
    }
}

fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        _ => return None,
    })
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Read a file for the viewer. Images come as a data URL; text is decoded
/// (UTF-8, or UTF-16 with a BOM); anything else is "binary".
#[tauri::command]
pub async fn file_read(path: String) -> Result<FileContent, String> {
    tauri::async_runtime::spawn_blocking(move || read(Path::new(&path))).await.map_err(|e| e.to_string())?
}

fn read(path: &Path) -> Result<FileContent, String> {
    let Ok(meta) = std::fs::metadata(path) else { return Ok(FileContent::empty("missing", 0, 0)) };
    let (size, mtime) = (meta.len(), mtime_ms(&meta));
    if meta.is_dir() {
        return Ok(FileContent::empty("dir", 0, mtime));
    }
    if let Some(mime) = image_mime(path) {
        if size > MAX_IMAGE {
            return Ok(FileContent::empty("large", size, mtime));
        }
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        return Ok(FileContent { data_url: Some(format!("data:{mime};base64,{data}")), ..FileContent::empty("image", size, mtime) });
    }
    if size > MAX_TEXT {
        return Ok(FileContent::empty("large", size, mtime));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    Ok(match decode(&bytes) {
        Some((text, encoding)) => FileContent { text: Some(text), encoding: Some(encoding), ..FileContent::empty("text", size, mtime) },
        None => FileContent::empty("binary", size, mtime),
    })
}

/// Text and its encoding, or None for a binary file.
fn decode(bytes: &[u8]) -> Option<(String, &'static str)> {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return Some((String::from_utf8_lossy(rest).into_owned(), "UTF-8 BOM"));
    }
    let utf16 = |rest: &[u8], le: bool| {
        let units: Vec<u16> = rest.as_chunks::<2>().0.iter().map(|&c| if le { u16::from_le_bytes(c) } else { u16::from_be_bytes(c) }).collect();
        String::from_utf16_lossy(&units)
    };
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return Some((utf16(rest, true), "UTF-16 LE"));
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return Some((utf16(rest, false), "UTF-16 BE"));
    }
    // A NUL byte early on: a binary file (text never has one).
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => Some((s.to_string(), "UTF-8")),
        // Not UTF-8 but no NUL either: an old 8-bit encoding; shown as best we can.
        Err(_) => Some((bytes.iter().map(|&b| b as char).collect(), "ISO-8859-1")),
    }
}

/// Size, last change and "is a folder": whether a tab must reload, or a path goes to Explorer.
#[tauri::command]
pub fn file_stat(path: String) -> Option<(u64, u64, bool)> {
    std::fs::metadata(&path).ok().map(|m| (m.len(), mtime_ms(&m), m.is_dir()))
}

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LineMark {
    /// 1-based line in the current file.
    line: usize,
    /// "add", "mod", or "del" (lines removed just above this one).
    kind: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitMarks {
    /// "M" changed, "A" new (not in HEAD), "" unchanged.
    status: &'static str,
    added: usize,
    removed: usize,
    marks: Vec<LineMark>,
}

/// How the file differs from the last commit, line by line; None outside a
/// git repo or for an ignored file.
#[tauri::command]
pub async fn file_git_marks(path: String) -> Option<GitMarks> {
    tauri::async_runtime::spawn_blocking(move || git_marks(Path::new(&path))).await.ok().flatten()
}

fn git_marks(path: &Path) -> Option<GitMarks> {
    let dir = path.parent()?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    // Tracked in HEAD? Otherwise new (or ignored, which gets no marks).
    if gitops::git(dir, &["cat-file", "-e", &format!("HEAD:./{name}")]).is_err() {
        gitops::git(dir, &["rev-parse", "--is-inside-work-tree"]).ok()?;
        if gitops::git(dir, &["check-ignore", "-q", "--", &name]).is_ok() {
            return None;
        }
        let lines = std::fs::read_to_string(path).map(|t| t.lines().count()).unwrap_or(0);
        let marks = (1..=lines).map(|line| LineMark { line, kind: "add" }).collect();
        return Some(GitMarks { status: "A", added: lines, removed: 0, marks });
    }
    let diff = gitops::git(dir, &["diff", "--no-color", "--no-ext-diff", "-U0", "HEAD", "--", &name]).ok()?;
    let (marks, added, removed) = parse_hunks(&diff);
    Some(GitMarks { status: if diff.is_empty() { "" } else { "M" }, added, removed, marks })
}

/// Marks from the `@@ -a,b +c,d @@` headers of a `-U0` diff: lines only in
/// the new file are "add", replaced lines "mod" (any extra new ones "add"),
/// and a pure removal marks the line after it as "del".
fn parse_hunks(diff: &str) -> (Vec<LineMark>, usize, usize) {
    let (mut marks, mut added, mut removed) = (Vec::new(), 0, 0);
    for line in diff.lines().filter(|l| l.starts_with("@@ ")) {
        let mut parts = line.split(' ').skip(1);
        let (Some(old), Some(new)) = (parts.next(), parts.next()) else { continue };
        let range = |s: &str| -> Option<(usize, usize)> {
            let s = &s[1..];
            Some(match s.split_once(',') {
                Some((a, b)) => (a.parse().ok()?, b.parse().ok()?),
                None => (s.parse().ok()?, 1),
            })
        };
        let (Some((_, old_n)), Some((new_start, new_n))) = (range(old), range(new)) else { continue };
        removed += old_n;
        added += new_n;
        if new_n == 0 {
            marks.push(LineMark { line: new_start + 1, kind: "del" });
            continue;
        }
        for i in 0..new_n {
            marks.push(LineMark { line: new_start + i, kind: if i < old_n { "mod" } else { "add" } });
        }
    }
    (marks, added, removed)
}

/// A file as it is in a commit (or a stash), for the diff view.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBase {
    /// The file's text there; None when the file isn't in it (a new file).
    text: Option<String>,
    /// Short sha and subject of the commit.
    commit: Option<String>,
    subject: Option<String>,
}

/// The file at `path` as it is in `rev` ("HEAD", a stash's sha, "<sha>^3" for
/// its untracked files). Fails outside a git repo or for a binary file.
#[tauri::command]
pub async fn file_git_base(path: String, rev: String) -> Result<GitBase, String> {
    tauri::async_runtime::spawn_blocking(move || git_base(Path::new(&path), &rev)).await.map_err(|e| e.to_string())?
}

fn git_base(path: &Path, rev: &str) -> Result<GitBase, String> {
    let dir = path.parent().ok_or("No folder")?;
    let name = path.file_name().ok_or("No file name")?.to_string_lossy().into_owned();
    if rev.starts_with('-') {
        return Err("Not a revision".into());
    }
    let log = gitops::git(dir, &["log", "-1", "--format=%h%x00%s", rev, "--"]).map_err(|_| "Not in a git repository".to_string())?;
    let (commit, subject) = match log.split_once('\0') {
        Some((h, s)) => (Some(h.to_string()), Some(s.to_string())),
        None => (None, None),
    };
    // `rev:./name` is relative to `dir`, wherever the repo's root is.
    let spec = format!("{rev}:./{name}");
    let text = match git_bytes(dir, &["cat-file", "blob", &spec]) {
        Some(bytes) => Some(decode(&bytes).ok_or("This file isn't text.")?.0),
        None => None,
    };
    Ok(GitBase { text, commit, subject })
}

/// git's raw output (a file's bytes), or None when it fails.
fn git_bytes(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(dir).args(args).stdin(std::process::Stdio::null());
    crate::store::no_window(&mut cmd);
    cmd.output().ok().filter(|o| o.status.success()).map(|o| o.stdout)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedFile {
    /// The context folder the file is in.
    root: String,
    /// Path inside it, with forward slashes.
    path: String,
}

/// Every file of the context's folders, for Ctrl+P: in a git repo what git
/// knows plus new files not ignored; elsewhere a walk that skips the usual
/// heavy folders.
#[tauri::command]
pub async fn files_list(dirs: Vec<String>) -> Vec<ListedFile> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for root in dirs {
            let files = git_files(Path::new(&root)).unwrap_or_else(|| walk(Path::new(&root)));
            out.extend(files.into_iter().take(MAX_LISTED).map(|path| ListedFile { root: root.clone(), path }));
        }
        out
    })
    .await
    .unwrap_or_default()
}

fn git_files(root: &Path) -> Option<Vec<String>> {
    let out = gitops::git(root, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).ok()?;
    let mut files: Vec<String> = out.split('\0').filter(|s| !s.is_empty()).map(str::to_string).collect();
    files.dedup();
    // Deleted but not committed yet: listed by git, gone from the disk.
    files.retain(|f| root.join(f).is_file());
    Some(files)
}

const SKIP_DIRS: &[&str] = &["node_modules", ".git", "target", "dist", "build", "bin", "obj", ".next", ".venv", "venv", "__pycache__", ".idea", ".vs"];

fn walk(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            let p = e.path();
            if ft.is_dir() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(p);
                }
            } else if ft.is_file() {
                if let Ok(rel) = p.strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
                if out.len() >= MAX_LISTED {
                    return out;
                }
            }
        }
    }
    out
}

/// Write a pasted text to a file of the data folder, for opening it in a tab.
#[tauri::command]
pub async fn paste_text_file(text: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::store::data_dir().join("paste");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(format!("pasted-{}.txt", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f")));
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesRequest {
    /// The file being opened: Claude reads a sample of it.
    path: String,
    ext: String,
    config_dir: Option<String>,
    api_key_account: Option<String>,
    model: String,
    /// What the user asks, in words: new rules to add, or a change to `target`.
    instruction: Option<String>,
    /// The rules there are now (JSON), when asking for more or for a change.
    rules: Option<String>,
    /// The one rule to change (JSON); without it, the reply is rules to add.
    target: Option<String>,
}

/// How Claude is asked for coloring rules: the reply is a JSON array that the
/// page checks before using (see formats.ts for the rule kinds).
const RULES_PROMPT: &str = r##"You write syntax-coloring rules for a file viewer, for files with the extension "{ext}". Below is a sample of one such file.

Reply with ONLY a JSON array, no prose and no code fence. Each item is one rule:
{"type": T, "match": M, ...}
T is one of: "comment", "string", "keyword", "number", "section", "key", "variable", "type", "function", "operator".
M is one of:
- "line-start" with "text": the whole line is colored when it starts (after spaces) with text. Example: {"type":"comment","match":"line-start","text":"#"}
- "after" with "text": from text to the end of the line, anywhere in it. Example: {"type":"comment","match":"after","text":"//"}
- "between" with "open" and "close": from open to close, may span lines. Example: {"type":"string","match":"between","open":"\"","close":"\""}
- "line-between" with "open" and "close": a whole line that starts with open and ends with close. Example: {"type":"section","match":"line-between","open":"[","close":"]"}
- "words" with "words" (array of strings): these whole words. Example: {"type":"keyword","match":"words","words":["if","else"]}
- "before" with "text": the name at the start of a line, before text. Example: {"type":"key","match":"before","text":"="}
- "prefix" with "text": a word that starts with text. Example: {"type":"variable","match":"prefix","text":"$"}
- "numbers": numbers. Example: {"type":"number","match":"numbers"}

{task}

Sample:
{sample}"##;

const TASK_NEW: &str = "Rules are tried in order: put comments and strings first. Use between 3 and 12 rules, only for what the sample really contains.";

const TASK_ADD: &str = "These rules exist already, in this order:
{rules}

The user asks: {instruction}

Reply with ONLY the NEW rules this request needs, to add after the existing ones. Don't repeat an existing rule.";

const TASK_CHANGE: &str = "These rules exist already, in this order:
{rules}

Change only this one:
{target}

The user asks: {instruction}

Reply with ONLY the changed rule, as an array of one item (or a few, if the request needs it split). Don't include the other rules.";

/// Ask Claude (with the context's account) for coloring rules for an unknown format.
#[tauri::command]
pub async fn format_rules_ask(req: RulesRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&req.path);
        let text = std::fs::read(path).ok().and_then(|b| decode(&b)).map(|(t, _)| t).ok_or("The file can't be read as text.")?;
        let sample: String = text.lines().take(150).map(|l| l.chars().take(300).collect::<String>()).collect::<Vec<_>>().join("\n");
        let instruction = req.instruction.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let task = match (instruction, &req.target) {
            (Some(i), Some(target)) => TASK_CHANGE.replace("{rules}", req.rules.as_deref().unwrap_or("[]")).replace("{target}", target).replace("{instruction}", i),
            (Some(i), None) => TASK_ADD.replace("{rules}", req.rules.as_deref().unwrap_or("[]")).replace("{instruction}", i),
            _ => TASK_NEW.to_string(),
        };
        // {sample} last: the file's text must not be read as a placeholder.
        let prompt = RULES_PROMPT.replace("{ext}", &req.ext).replace("{task}", &task).replace("{sample}", &sample);
        let cwd = path.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into());
        crate::history::ask_claude(&[], &cwd, req.config_dir.as_deref(), req.api_key_account.as_deref(), &req.model, &prompt)
            .ok_or_else(|| "Claude didn't answer.".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {

    #[test]
    fn reads_the_file_in_head() {
        let d = std::env::temp_dir().join(format!("gc-files-base-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("src")).unwrap();
        let g = |args: &[&str]| crate::gitops::git(&d, args).unwrap();
        g(&["init", "-q"]);
        std::fs::write(d.join("src/a.txt"), "one\n").unwrap();
        g(&["add", "."]);
        g(&["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "First"]);
        std::fs::write(d.join("src/a.txt"), "two\n").unwrap();
        std::fs::write(d.join("src/b.txt"), "new\n").unwrap();
        let a = git_base(&d.join("src/a.txt"), "HEAD").unwrap();
        assert_eq!(a.text.as_deref(), Some("one\n"));
        assert_eq!(a.subject.as_deref(), Some("First"));
        assert!(git_base(&d.join("src/b.txt"), "HEAD").unwrap().text.is_none());
        assert!(git_base(&std::env::temp_dir().join("gc-nowhere-xyz/a.txt"), "HEAD").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
    use super::*;

    #[test]
    fn hunks() {
        let diff = "diff --git a/x b/x\n@@ -2,0 +3,2 @@\n+a\n+b\n@@ -10,2 +12,3 @@\n-x\n-y\n+1\n+2\n+3\n@@ -20 +21,0 @@\n-z\n";
        let (marks, added, removed) = parse_hunks(diff);
        assert_eq!((added, removed), (5, 3));
        let kinds: Vec<(usize, &str)> = marks.iter().map(|m| (m.line, m.kind)).collect();
        assert_eq!(kinds, vec![(3, "add"), (4, "add"), (12, "mod"), (13, "mod"), (14, "add"), (22, "del")]);
    }

    #[test]
    fn decoding() {
        assert_eq!(decode(b"ciao").unwrap(), ("ciao".to_string(), "UTF-8"));
        assert_eq!(decode(&[0xEF, 0xBB, 0xBF, b'a']).unwrap(), ("a".to_string(), "UTF-8 BOM"));
        assert_eq!(decode(&[0xFF, 0xFE, b'a', 0]).unwrap(), ("a".to_string(), "UTF-16 LE"));
        assert!(decode(&[b'M', b'Z', 0, 1]).is_none());
        assert_eq!(decode(&[b'c', 0xE0]).unwrap().1, "ISO-8859-1");
    }
}
