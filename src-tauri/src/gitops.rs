//! Git actions from the chip in the chat header, on the context's working
//! folder: commit (only the files picked), push, pull, fetch, stash and
//! branches. The repo's settings kept by the app (author, signing, SSH key,
//! remote) are passed to each command (`git -c`, `GIT_SSH_COMMAND`), so neither
//! the repo's configuration nor the global one changes. Git never
//! prompts in a terminal (there is none): credentials come from the credential
//! manager, which may open its own sign-in window, or fail with git's message.

use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::store;

/// Git settings of a repo (or of a sandbox) kept by the app, not by git: each
/// field left empty means "as git would do".
#[derive(Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct GitPrefs {
    pub author_name: String,
    pub author_email: String,
    /// None: git's commit.gpgsign.
    pub sign: Option<bool>,
    /// Private key for SSH remotes; None: ssh's own choice.
    pub ssh_key: Option<String>,
    /// Remote for push and fetch without an upstream; None: origin, else the first one.
    pub remote: Option<String>,
}

impl GitPrefs {
    /// `-c` options for this command only.
    fn config_args(&self) -> Vec<String> {
        let mut out = vec![];
        for (k, v) in [("user.name", &self.author_name), ("user.email", &self.author_email)] {
            if !v.trim().is_empty() {
                out.extend(["-c".to_string(), format!("{k}={}", v.trim())]);
            }
        }
        if let Some(sign) = self.sign {
            out.extend(["-c".to_string(), format!("commit.gpgsign={sign}")]);
            if !sign {
                out.extend(["-c".to_string(), "tag.gpgsign=false".to_string()]);
            }
        }
        out
    }

    /// The ssh command for the chosen key. Never waits on a prompt: a key with a
    /// passphrase works through ssh-agent, or fails with ssh's message.
    fn ssh_command(&self) -> Option<String> {
        let key = self.ssh_key.as_deref().map(str::trim).filter(|k| !k.is_empty())?;
        Some(format!(
            "ssh -i \"{}\" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
            key.replace('\\', "/")
        ))
    }
}

/// Run git in `dir`; trimmed stdout on success, git's message as the error.
pub(crate) fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    git_with(dir, &GitPrefs::default(), args)
}

/// `git`, with the settings kept by the app for the repo.
pub fn git_with(dir: &Path, prefs: &GitPrefs, args: &[&str]) -> Result<String, String> {
    output_text(command(dir, prefs, args).output().map_err(|e| format!("git: {e}"))?)
}

/// How long a command that talks to a remote (push, pull, fetch) may take. Generous:
/// the credential manager may be waiting on its sign-in window meanwhile.
const REMOTE_LIMIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// `git_with` for commands that talk to a remote: stopped after [`REMOTE_LIMIT`],
/// so a network or a credential prompt that never answers can't hang forever.
pub fn git_remote(dir: &Path, prefs: &GitPrefs, args: &[&str]) -> Result<String, String> {
    output_text(run_for(&mut command(dir, prefs, args), REMOTE_LIMIT)?)
}

fn output_text(out: std::process::Output) -> Result<String, String> {
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim_end().to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() { String::from_utf8_lossy(&out.stdout).trim().to_string() } else { err })
    }
}

fn command(dir: &Path, prefs: &GitPrefs, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    // No terminal to prompt in (stdin is closed, so git can't wait on it), but the
    // credential manager may show its own sign-in window: GIT_TERMINAL_PROMPT=0
    // would make it refuse to, and so would these when the app inherits them
    // from a tool that launched it.
    cmd.stdin(std::process::Stdio::null()).env_remove("GIT_TERMINAL_PROMPT").env_remove("GCM_INTERACTIVE");
    if std::env::var_os("GIT_ASKPASS").is_some_and(|v| v.is_empty()) {
        cmd.env_remove("GIT_ASKPASS");
    }
    if let Some(ssh) = prefs.ssh_command() {
        cmd.env("GIT_SSH_COMMAND", ssh);
    }
    cmd.arg("-C").arg(dir).args(prefs.config_args()).args(args);
    store::no_window(&mut cmd);
    cmd
}

pub(crate) async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

fn has_upstream(dir: &Path) -> bool {
    git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok()
}

/// The remote to use: the one picked in the settings, else origin, else the first.
pub(crate) fn pick_remote(dir: &Path, prefs: &GitPrefs) -> Result<String, String> {
    let list = git(dir, &["remote"])?;
    let names: Vec<&str> = list.lines().filter(|l| !l.is_empty()).collect();
    if let Some(r) = prefs.remote.as_deref().filter(|r| names.contains(r)) {
        return Ok(r.to_string());
    }
    names.iter().find(|n| **n == "origin").or(names.first()).map(|n| n.to_string()).ok_or_else(|| "The repository has no remote.".into())
}

/// Push the current branch: to its upstream, or to the settings' remote (setting the upstream).
/// With `--follow-tags`: the new annotated tags of the commits sent go too. Returns those tags.
fn push(dir: &Path, prefs: &GitPrefs) -> Result<Vec<String>, String> {
    let remote;
    let args: Vec<&str> = if has_upstream(dir) {
        vec!["push", "--follow-tags"]
    } else {
        remote = pick_remote(dir, prefs)?;
        vec!["push", "--follow-tags", "-u", &remote, "HEAD"]
    };
    let out = run_for(&mut command(dir, prefs, &args), REMOTE_LIMIT)?;
    let err = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        let e = err.trim();
        return Err(if e.is_empty() { String::from_utf8_lossy(&out.stdout).trim().to_string() } else { e.to_string() });
    }
    Ok(new_tags(&err))
}

/// The tags git reports as sent: "* [new tag]         v1.0 -> v1.0".
pub(crate) fn new_tags(push_output: &str) -> Vec<String> {
    push_output
        .lines()
        .filter_map(|l| l.split_once("[new tag]").map(|(_, rest)| rest))
        .filter_map(|rest| rest.split("->").next().map(|n| n.trim().to_string()))
        .filter(|n| !n.is_empty())
        .collect()
}

// ---- commit -------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRequest {
    dir: String,
    /// The files picked, as the chip lists them (renames include the old path too).
    paths: Vec<String>,
    message: String,
    #[serde(default)]
    prefs: GitPrefs,
    push: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDone {
    commit: String,
    pushed: bool,
    /// What went wrong after the commit was made (the push).
    warning: Option<String>,
}

#[tauri::command]
pub async fn git_commit(req: CommitRequest) -> Result<CommitDone, String> {
    blocking(move || commit(&req)).await
}

fn commit(req: &CommitRequest) -> Result<CommitDone, String> {
    let dir = Path::new(&req.dir);
    if req.paths.is_empty() {
        return Err("Pick at least one file.".into());
    }
    if req.message.trim().is_empty() {
        return Err("Write the commit message.".into());
    }
    // Stage just the picked paths (new and deleted files too), then commit only
    // them: whatever else is in the index stays there, untouched.
    // A file already deleted with `git rm` is neither on the disk nor in the index:
    // `git add` refuses its path, but `git commit -- <path>` takes the deletion.
    let addable = addable_paths(dir, &req.paths)?;
    if !addable.is_empty() {
        let mut add = vec!["add", "-A", "--"];
        add.extend(addable.iter().map(String::as_str));
        git(dir, &add)?;
    }
    let msg_file = std::env::temp_dir().join(format!("gc-commit-{}-{}.txt", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)));
    std::fs::write(&msg_file, req.message.trim()).map_err(|e| e.to_string())?;
    let msg_path = msg_file.to_string_lossy().into_owned();
    let mut args = vec!["commit", "-q", "-F", &msg_path, "--"];
    args.extend(req.paths.iter().map(String::as_str));
    let res = git_with(dir, &req.prefs, &args);
    let _ = std::fs::remove_file(&msg_file);
    res?;
    let mut done = CommitDone { commit: git(dir, &["rev-parse", "--short", "HEAD"])?, pushed: false, warning: None };
    if req.push {
        match push(dir, &req.prefs) {
            Ok(_) => done.pushed = true,
            Err(e) => done.warning = Some(e),
        }
    }
    Ok(done)
}

/// The paths `git add` accepts: on the disk, or still in the index (a deletion not staged yet).
fn addable_paths(dir: &Path, paths: &[String]) -> Result<Vec<String>, String> {
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(paths.iter().map(String::as_str));
    let listed = git(dir, &args)?;
    let in_index: std::collections::HashSet<&str> = listed.split('\0').filter(|s| !s.is_empty()).collect();
    Ok(paths.iter().filter(|p| dir.join(p).exists() || in_index.contains(p.as_str())).cloned().collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRequest {
    dir: String,
    paths: Vec<String>,
    session_id: String,
    cwd: String,
    config_dir: Option<String>,
    api_key_account: Option<String>,
    model: String,
    /// "Italian" or "English"; None: the language of the recent commits.
    #[serde(default)]
    language: Option<String>,
    /// "S", "M" or "L" (see `length_rule`); None: M.
    #[serde(default)]
    length: Option<String>,
}

/// The shape of a proposed commit message: "S" the subject only, "L" a subject and a
/// detailed body, anything else (M) a subject and a short body.
pub fn length_rule(length: Option<&str>) -> &'static str {
    match length {
        Some("S") => "the subject line only, at most 72 characters, with no body",
        Some("L") => "a subject line of at most 72 characters, a blank line, then a detailed body: what changed and why, \
                      grouped by area, with a short list when several things changed",
        _ => "a subject line of at most 72 characters, a blank line, then a short body of 2 or 3 lines",
    }
}

/// What to ask about the language of a proposed commit message.
pub fn language_rule(language: Option<&str>) -> String {
    match language {
        Some(l) => format!("Write it in {l}, in the style of the repository's recent subjects"),
        None => "Match the language and style of the repository's recent subjects".into(),
    }
}

/// A commit message proposed by Claude for the picked files, in the style of the
/// repo's recent commits. Reads the changes without touching the index.
#[tauri::command]
pub async fn git_commit_message(req: MessageRequest) -> Result<Option<String>, String> {
    blocking(move || {
        let dir = Path::new(&req.dir);
        let mut diff_args = vec!["diff", "HEAD", "--stat", "--"];
        diff_args.extend(req.paths.iter().map(String::as_str));
        let mut stat = git(dir, &diff_args).unwrap_or_default();
        let mut new_args = vec!["ls-files", "--others", "--exclude-standard", "--"];
        new_args.extend(req.paths.iter().map(String::as_str));
        let new_files = git(dir, &new_args).unwrap_or_default();
        if !new_files.is_empty() {
            stat.push_str("\nNew files:\n");
            stat.push_str(&new_files);
        }
        if stat.trim().is_empty() {
            return Ok(None);
        }
        let recent = git(dir, &["log", "-8", "--format=%s"]).unwrap_or_default();
        let prompt = format!(
            "Write the git commit message for these changes, made in this chat. Reply with the message only: \
             {}. No quotes, no code fences. \
             {}:\n{recent}\n\nThe changed files:\n{stat}",
            length_rule(req.length.as_deref()),
            language_rule(req.language.as_deref())
        );
        let text = crate::history::ask_session(&req.session_id, &req.cwd, req.config_dir.as_deref(), req.api_key_account.as_deref(), &req.model, &prompt);
        Ok(text.map(|t| t.trim().trim_matches('`').trim().to_string()))
    })
    .await
}

// ---- sync ----------------------------------------------------------------------------

#[tauri::command]
pub async fn git_push(dir: String, prefs: Option<GitPrefs>) -> Result<Vec<String>, String> {
    blocking(move || push(Path::new(&dir), &prefs.unwrap_or_default())).await
}

/// Fast-forward only: a pull never makes a merge commit or leaves conflicts behind.
#[tauri::command]
pub async fn git_pull(dir: String, prefs: Option<GitPrefs>) -> Result<(), String> {
    blocking(move || git_remote(Path::new(&dir), &prefs.unwrap_or_default(), &["pull", "--ff-only"]).map(drop)).await
}

/// From the upstream's remote, or from the settings' remote when there's no upstream.
#[tauri::command]
pub async fn git_fetch(dir: String, prefs: Option<GitPrefs>) -> Result<(), String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let prefs = prefs.unwrap_or_default();
        if has_upstream(dir) || prefs.remote.is_none() {
            return git_remote(dir, &prefs, &["fetch", "--prune"]).map(drop);
        }
        let remote = pick_remote(dir, &prefs)?;
        git_remote(dir, &prefs, &["fetch", "--prune", &remote]).map(drop)
    })
    .await
}

// ---- settings ------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    name: String,
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKey {
    /// Full path of the private key.
    path: String,
    name: String,
    /// "RSA", "ED25519", "ECDSA"…
    kind: String,
    comment: String,
}

/// What git does on its own, shown next to each setting ("as git").
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDefaults {
    /// The repo's root: the settings are kept by it.
    root: String,
    author_name: String,
    author_email: String,
    /// "global", "local", "system"…: where the author comes from.
    author_source: Option<String>,
    sign: bool,
    remotes: Vec<Remote>,
    keys: Vec<SshKey>,
}

fn git_config(dir: &Path, key: &str) -> Option<String> {
    git(dir, &["config", "--get", key]).ok().filter(|v| !v.is_empty())
}

#[tauri::command]
pub async fn git_defaults(dir: String) -> Result<GitDefaults, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let root = git(dir, &["rev-parse", "--show-toplevel"])?;
        let remotes = git(dir, &["remote"]).unwrap_or_default().lines().filter(|l| !l.is_empty())
            .map(|name| Remote { name: name.to_string(), url: git(dir, &["remote", "get-url", name]).unwrap_or_default() })
            .collect();
        Ok(GitDefaults {
            root: root.replace('/', "\\"),
            author_name: git_config(dir, "user.name").unwrap_or_default(),
            author_email: git_config(dir, "user.email").unwrap_or_default(),
            author_source: git(dir, &["config", "--show-scope", "--get", "user.email"]).ok().and_then(|s| s.split_whitespace().next().map(String::from)),
            sign: git_config(dir, "commit.gpgsign").is_some_and(|v| v == "true"),
            remotes,
            keys: ssh_keys(),
        })
    })
    .await
}

/// The private keys in ~/.ssh: the files with a `.pub` next to them.
fn ssh_keys() -> Vec<SshKey> {
    let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) else { return vec![] };
    let dir = Path::new(&home).join(".ssh");
    let Ok(rd) = std::fs::read_dir(&dir) else { return vec![] };
    let mut out: Vec<SshKey> = rd
        .flatten()
        .filter_map(|e| {
            let file = e.file_name().to_string_lossy().into_owned();
            let name = file.strip_suffix(".pub")?;
            let private = dir.join(name);
            if !private.is_file() {
                return None;
            }
            let (kind, comment) = describe_pub(&std::fs::read_to_string(e.path()).unwrap_or_default());
            Some(SshKey { path: private.to_string_lossy().into_owned(), name: name.to_string(), kind, comment })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// "ssh-ed25519 AAAA… comment" → ("ED25519", "comment").
fn describe_pub(text: &str) -> (String, String) {
    let mut it = text.split_whitespace();
    let algo = it.next().unwrap_or_default();
    let _ = it.next();
    let comment = it.collect::<Vec<_>>().join(" ");
    let kind = match algo {
        "ssh-rsa" => "RSA".to_string(),
        "ssh-ed25519" => "ED25519".to_string(),
        "ssh-dss" => "DSA".to_string(),
        a if a.starts_with("ecdsa-") => "ECDSA".to_string(),
        a if a.starts_with("sk-") => "FIDO".to_string(),
        a => a.to_string(),
    };
    (kind, comment)
}

/// Try the remote with settings not saved yet (`git ls-remote --heads`, at most
/// 30 seconds): the number of branches it has.
#[tauri::command]
pub async fn git_test_remote(dir: String, prefs: GitPrefs) -> Result<usize, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let remote = pick_remote(dir, &prefs)?;
        let mut cmd = command(dir, &prefs, &["ls-remote", "--heads", &remote]);
        let out = run_for(&mut cmd, std::time::Duration::from_secs(30))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).lines().filter(|l| !l.is_empty()).count())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    })
    .await
}

/// Run a command, killing it when it takes longer than `limit`.
pub(crate) fn run_for(cmd: &mut Command, limit: std::time::Duration) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("git: {e}"))?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut p) = pipe {
                let _ = p.read_to_end(&mut buf);
            }
            buf
        })
    };
    let out = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let start = std::time::Instant::now();
    let status = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break st;
        }
        if start.elapsed() > limit {
            // With the helpers git started (remote-https, ssh), which hold the pipes open.
            crate::history::kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            let secs = limit.as_secs();
            let span = if secs >= 120 { format!("{} minutes", secs / 60) } else { format!("{secs} seconds") };
            return Err(format!("No answer from the remote within {span}: stopped. Check the connection and the credentials, then try again."));
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    Ok(std::process::Output { status, stdout: out.join().unwrap_or_default(), stderr: err.join().unwrap_or_default() })
}

// ---- stash ---------------------------------------------------------------------------

/// What the app keeps next to a stash: Claude's title and summary. Git has no
/// place for them, so they live in the app's data folder, by the stash's commit
/// (which never changes), and go away with the stash.
#[derive(Serialize, Deserialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StashNote {
    title: String,
    summary: String,
    /// Unix ms.
    at: u64,
}

fn note_path(sha: &str) -> std::path::PathBuf {
    store::data_dir().join("stash-notes").join(format!("{}.json", store::safe_name(sha)))
}

fn read_note(sha: &str) -> Option<StashNote> {
    serde_json::from_str(&std::fs::read_to_string(note_path(sha)).ok()?).ok()
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    index: u32,
    /// The stash's commit: its identity (the index shifts as stashes come and go).
    sha: String,
    /// The name given, or git's "WIP on …" text.
    message: String,
    branch: Option<String>,
    /// Unix seconds.
    time: i64,
    files: u32,
    /// Subject of the commit the stash was made on.
    base: Option<String>,
    note: Option<StashNote>,
}

#[tauri::command]
pub async fn git_stash_list(dir: String) -> Result<Vec<Stash>, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let list = git(dir, &["stash", "list", "--format=%gd%x00%H%x00%gs%x00%ct"])?;
        let mut out = parse_stashes(&list);
        for s in &mut out {
            s.files = git(dir, &["stash", "show", "--include-untracked", "--name-only", &s.sha])
                .or_else(|_| git(dir, &["stash", "show", "--name-only", &s.sha]))
                .map(|t| t.lines().filter(|l| !l.is_empty()).count() as u32)
                .unwrap_or(0);
            s.base = git(dir, &["log", "-1", "--format=%s", &format!("{}^1", s.sha)]).ok().filter(|b| !b.is_empty());
            s.note = read_note(&s.sha);
        }
        Ok(out)
    })
    .await
}

/// `stash@{0}\0<sha>\0On main: name\0<time>` per line; "WIP on main: abc subject" without a name.
fn parse_stashes(s: &str) -> Vec<Stash> {
    s.lines()
        .filter_map(|l| {
            let mut it = l.splitn(4, '\0');
            let index = it.next()?.strip_prefix("stash@{")?.strip_suffix('}')?.parse().ok()?;
            let sha = it.next()?.to_string();
            let subject = it.next()?;
            let time = it.next()?.parse().unwrap_or(0);
            let (branch, message) = match subject.split_once(": ") {
                Some((head, rest)) if head.starts_with("On ") => (Some(head[3..].to_string()), rest.to_string()),
                Some((head, _)) if head.starts_with("WIP on ") => (Some(head[7..].to_string()), subject.to_string()),
                _ => (None, subject.to_string()),
            };
            Some(Stash { index, sha, message, branch, time, files: 0, base: None, note: None })
        })
        .collect()
}

/// Stash the changes; resolves with the new stash's commit.
#[tauri::command]
pub async fn git_stash_push(dir: String, message: String, untracked: bool) -> Result<String, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let before = git(dir, &["rev-parse", "-q", "--verify", "refs/stash"]).ok();
        let mut args = vec!["stash", "push"];
        if untracked {
            args.push("--include-untracked");
        }
        let message = message.trim().to_string();
        if !message.is_empty() {
            args.extend(["-m", &message]);
        }
        git(dir, &args)?;
        let after = git(dir, &["rev-parse", "-q", "--verify", "refs/stash"]).ok();
        match after {
            Some(sha) if Some(&sha) != before.as_ref() => Ok(sha),
            _ => Err("No local changes to save.".into()),
        }
    })
    .await
}

/// `action`: "apply", "pop" or "drop", on the stash at `index` once it is checked
/// to still be `sha`. Pop and drop forget the stash's note.
#[tauri::command]
pub async fn git_stash_do(dir: String, index: u32, sha: String, action: String) -> Result<(), String> {
    blocking(move || {
        if !["apply", "pop", "drop"].contains(&action.as_str()) {
            return Err(format!("Unknown stash action: {action}"));
        }
        let dir = Path::new(&dir);
        let r = format!("stash@{{{index}}}");
        if git(dir, &["rev-parse", &r]).ok().as_deref() != Some(sha.as_str()) {
            return Err("The stashes changed in the meantime: open the list again.".into());
        }
        git(dir, &["stash", &action, &r])?;
        if action != "apply" {
            let _ = std::fs::remove_file(note_path(&sha));
        }
        Ok(())
    })
    .await
}

/// git's empty tree: the "before" of the untracked files a stash keeps.
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StashFile {
    path: String,
    /// "A", "M" or "D".
    status: String,
    added: Option<u32>,
    removed: Option<u32>,
    /// A new file stashed with --include-untracked (its diff is against nothing).
    untracked: bool,
}

/// The files a stash holds, with their line counts.
#[tauri::command]
pub async fn git_stash_files(dir: String, sha: String) -> Result<Vec<StashFile>, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let parent = format!("{sha}^1");
        let mut out = vec![];
        let names = git(dir, &["diff", "--name-status", "-z", "--no-renames", &parent, &sha])?;
        let counts = numstat(&git(dir, &["diff", "--numstat", "-z", "--no-renames", &parent, &sha]).unwrap_or_default());
        let mut it = names.split('\0').filter(|s| !s.is_empty());
        while let (Some(st), Some(path)) = (it.next(), it.next()) {
            let status = match st.chars().next() {
                Some('A') => "A",
                Some('D') => "D",
                _ => "M",
            };
            let (added, removed) = counts.iter().find(|c| c.0 == path).map(|c| (c.1, c.2)).unwrap_or((None, None));
            out.push(StashFile { path: path.to_string(), status: status.into(), added, removed, untracked: false });
        }
        let third = format!("{sha}^3");
        if git(dir, &["rev-parse", "-q", "--verify", &third]).is_ok() {
            for (path, added, removed) in numstat(&git(dir, &["diff", "--numstat", "-z", EMPTY_TREE, &third]).unwrap_or_default()) {
                out.push(StashFile { path, status: "A".into(), added, removed, untracked: true });
            }
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    })
    .await
}

/// "added\tremoved\tpath\0" records; binary files show "-".
fn numstat(s: &str) -> Vec<(String, Option<u32>, Option<u32>)> {
    s.split('\0')
        .filter_map(|r| {
            let mut it = r.splitn(3, '\t');
            let (a, d, p) = (it.next()?, it.next()?, it.next()?);
            Some((p.to_string(), a.parse().ok(), d.parse().ok()))
        })
        .collect()
}

/// The diff of one file of a stash.
#[tauri::command]
pub async fn git_stash_diff(dir: String, sha: String, path: String, untracked: bool) -> Result<String, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        if untracked {
            git(dir, &["diff", EMPTY_TREE, &format!("{sha}^3"), "--", &path])
        } else {
            git(dir, &["diff", &format!("{sha}^1"), &sha, "--", &path])
        }
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashSummaryRequest {
    dir: String,
    sha: String,
    /// The name the user gave: kept as the title (Claude only writes the summary).
    title: Option<String>,
    session_id: String,
    cwd: String,
    config_dir: Option<String>,
    api_key_account: Option<String>,
    model: String,
    /// "Italian" or "English".
    language: String,
}

/// Ask Claude for a title and a short summary of a stash, and keep them with it.
#[tauri::command]
pub async fn git_stash_summarize(req: StashSummaryRequest) -> Result<Option<StashNote>, String> {
    blocking(move || {
        let dir = Path::new(&req.dir);
        let stat = git(dir, &["stash", "show", "--include-untracked", "--stat", &req.sha])
            .or_else(|_| git(dir, &["stash", "show", "--stat", &req.sha]))
            .unwrap_or_default();
        if stat.trim().is_empty() {
            return Ok(None);
        }
        let prompt = format!(
            "These changes, made in this chat, were just put aside with git stash. Reply in {} with: \
             on the first line, a short title (at most 60 characters) saying what the changes do; then a blank line; \
             then 2 or 3 sentences summarizing them for the user. Plain prose: no headings, no lists, no quotes, \
             no file-by-file detail. The stashed files:\n\n{stat}",
            req.language
        );
        let Some(text) = crate::history::ask_session(&req.session_id, &req.cwd, req.config_dir.as_deref(), req.api_key_account.as_deref(), &req.model, &prompt) else {
            return Ok(None);
        };
        let (title, summary) = split_note(&text);
        let title = req.title.filter(|t| !t.trim().is_empty()).unwrap_or(title);
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let note = StashNote { title, summary, at };
        store::write_atomic(&note_path(&req.sha), serde_json::to_string(&note).unwrap_or_default().as_bytes()).map_err(|e| e.to_string())?;
        Ok(Some(note))
    })
    .await
}

/// Claude's reply: the title on the first line, the summary after it.
fn split_note(text: &str) -> (String, String) {
    let text = text.trim().trim_matches('`').trim();
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    let title = first.trim().trim_start_matches('#').trim().trim_matches(|c| c == '"' || c == '*').trim().to_string();
    (title, rest.trim().to_string())
}
// ---- branches ------------------------------------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    name: String,
    /// The remote, for a branch only on a remote (no local branch with that name).
    remote: Option<String>,
    current: bool,
    /// Unix seconds of its last commit.
    time: i64,
}

#[tauri::command]
pub async fn git_branches(dir: String) -> Result<Vec<Branch>, String> {
    blocking(move || {
        let out = git(Path::new(&dir), &["for-each-ref", "--sort=-committerdate", "--format=%(refname)%00%(committerdate:unix)%00%(HEAD)", "refs/heads", "refs/remotes"])?;
        Ok(parse_branches(&out))
    })
    .await
}

fn parse_branches(s: &str) -> Vec<Branch> {
    let mut local = vec![];
    let mut remote = vec![];
    for l in s.lines() {
        let mut it = l.splitn(3, '\0');
        let (Some(r), Some(t), head) = (it.next(), it.next(), it.next()) else { continue };
        let time = t.parse().unwrap_or(0);
        if let Some(name) = r.strip_prefix("refs/heads/") {
            local.push(Branch { name: name.to_string(), remote: None, current: head == Some("*"), time });
        } else if let Some(rest) = r.strip_prefix("refs/remotes/") {
            let Some((rem, name)) = rest.split_once('/') else { continue };
            if name != "HEAD" {
                remote.push(Branch { name: name.to_string(), remote: Some(rem.to_string()), current: false, time });
            }
        }
    }
    remote.retain(|b| !local.iter().any(|l| l.name == b.name));
    remote.dedup_by(|a, b| a.name == b.name);
    local.extend(remote);
    local
}

/// Switch to a branch. `create`: a new branch from HEAD; `remote`: a branch only
/// on that remote, which gets a local branch tracking it. Uncommitted changes
/// follow, or git refuses with its message.
#[tauri::command]
pub async fn git_switch(dir: String, name: String, create: bool, remote: Option<String>) -> Result<(), String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let name = name.trim();
        if create {
            if git(dir, &["check-ref-format", "--branch", name]).is_err() {
                return Err(format!("\"{name}\" is not a valid branch name."));
            }
            return git(dir, &["switch", "-c", name]).map(drop);
        }
        match remote {
            Some(r) => git(dir, &["switch", "--track", &format!("{r}/{name}")]).map(drop),
            None => git(dir, &["switch", name]).map(drop),
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stashes() {
        let s = "stash@{0}\x00aaa\x00On main: header cartelle\x001764000000\nstash@{1}\x00bbb\x00WIP on feature/x: c79fe82 Release v0.1.0\x001763000000";
        assert_eq!(parse_stashes(s), [
            Stash { index: 0, sha: "aaa".into(), message: "header cartelle".into(), branch: Some("main".into()), time: 1764000000, files: 0, base: None, note: None },
            Stash { index: 1, sha: "bbb".into(), message: "WIP on feature/x: c79fe82 Release v0.1.0".into(), branch: Some("feature/x".into()), time: 1763000000, files: 0, base: None, note: None },
        ]);
    }

    #[test]
    fn prefs_become_options_and_ssh_command() {
        let p = GitPrefs { author_name: " Ann ".into(), sign: Some(true), ssh_key: Some(r"C:\Users\a b\.ssh\k".into()), ..Default::default() };
        assert_eq!(p.config_args(), ["-c", "user.name=Ann", "-c", "commit.gpgsign=true"]);
        assert!(p.ssh_command().unwrap().starts_with(r#"ssh -i "C:/Users/a b/.ssh/k" -o IdentitiesOnly=yes"#));
        assert!(GitPrefs::default().config_args().is_empty() && GitPrefs::default().ssh_command().is_none());
        assert_eq!(describe_pub("ssh-ed25519 AAAA marco@pc\n"), ("ED25519".into(), "marco@pc".into()));
    }

    #[test]
    fn splits_claude_note() {
        assert_eq!(split_note("**Branch name check**\n\nAdds a check.\nAnd more."), ("Branch name check".into(), "Adds a check.\nAnd more.".into()));
        assert_eq!(split_note("Only a title"), ("Only a title".into(), String::new()));
    }

    #[test]
    fn parses_branches_and_hides_remote_copies() {
        let s = "refs/heads/main\x00100\x00*\nrefs/heads/fix/a\x0090\x00 \nrefs/remotes/origin/HEAD\x00100\x00 \nrefs/remotes/origin/main\x00100\x00 \nrefs/remotes/origin/spike\x0080\x00 ";
        let b = parse_branches(s);
        let names: Vec<(&str, Option<&str>, bool)> = b.iter().map(|b| (b.name.as_str(), b.remote.as_deref(), b.current)).collect();
        assert_eq!(names, [("main", None, true), ("fix/a", None, false), ("spike", Some("origin"), false)]);
    }

    #[test]
    fn commits_files_removed_with_git_rm() {
        let d = std::env::temp_dir().join(format!("gc-gitops-rm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let g = |args: &[&str]| git(&d, args).unwrap();
        g(&["init", "-q", "-b", "main"]);
        for f in ["a.txt", "b.txt", "c.txt"] { std::fs::write(d.join(f), "x\n").unwrap(); }
        g(&["add", "."]);
        g(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "First"]);
        g(&["rm", "-q", "a.txt"]); // deleted and staged
        std::fs::remove_file(d.join("b.txt")).unwrap(); // deleted, not staged
        std::fs::write(d.join("c.txt"), "y\n").unwrap();
        let req = CommitRequest {
            dir: d.to_string_lossy().into(),
            paths: vec!["a.txt".into(), "b.txt".into(), "c.txt".into()],
            message: "Remove".into(),
            prefs: GitPrefs { author_name: "t".into(), author_email: "t@t".into(), sign: Some(false), ..Default::default() },
            push: false,
        };
        commit(&req).unwrap();
        assert_eq!(g(&["show", "--name-status", "--format=", "HEAD"]), "D\ta.txt\nD\tb.txt\nM\tc.txt");
        assert_eq!(g(&["status", "--porcelain"]), "");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn commits_only_the_picked_files_and_stashes() {
        let d = std::env::temp_dir().join(format!("gc-gitops-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let g = |args: &[&str]| git(&d, args).unwrap();
        g(&["init", "-q", "-b", "main"]);
        std::fs::write(d.join("a.txt"), "one\n").unwrap();
        std::fs::write(d.join("b.txt"), "two\n").unwrap();
        g(&["add", "."]);
        g(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "First"]);
        std::fs::write(d.join("a.txt"), "ONE\n").unwrap();
        std::fs::write(d.join("b.txt"), "TWO\n").unwrap();
        std::fs::write(d.join("c.txt"), "new\n").unwrap();
        let req = CommitRequest {
            dir: d.to_string_lossy().into(),
            paths: vec!["a.txt".into(), "c.txt".into()],
            message: "Second\n\nBody".into(),
            prefs: GitPrefs { author_name: "Someone".into(), author_email: "someone@example.com".into(), sign: Some(false), ..Default::default() },
            push: false,
        };
        let done = commit(&req).unwrap();
        assert!(!done.commit.is_empty());
        assert_eq!(g(&["log", "-1", "--format=%an <%ae> %s"]), "Someone <someone@example.com> Second");
        assert_eq!(g(&["show", "--name-only", "--format=", "HEAD"]), "a.txt\nc.txt");
        assert_eq!(g(&["status", "--porcelain"]), " M b.txt");
        // The repo's own configuration is untouched.
        assert!(git(&d, &["config", "--local", "--get", "user.name"]).is_err());

        let dir = d.to_string_lossy().into_owned();
        let sha = tauri::async_runtime::block_on(git_stash_push(dir.clone(), "later".into(), true)).unwrap();
        assert_eq!(g(&["status", "--porcelain"]), "");
        assert!(tauri::async_runtime::block_on(git_stash_push(dir.clone(), "".into(), true)).is_err());
        let list = tauri::async_runtime::block_on(git_stash_list(dir.clone())).unwrap();
        assert_eq!((list.len(), list[0].message.as_str(), list[0].files, list[0].sha.as_str()), (1, "later", 1, sha.as_str()));
        assert_eq!(list[0].base.as_deref(), Some("Second"));
        let files = tauri::async_runtime::block_on(git_stash_files(dir.clone(), sha.clone())).unwrap();
        let names: Vec<(&str, &str)> = files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(names, [("b.txt", "M")]);
        assert!(tauri::async_runtime::block_on(git_stash_diff(dir.clone(), sha.clone(), "b.txt".into(), false)).unwrap().contains("+TWO"));
        assert!(tauri::async_runtime::block_on(git_stash_do(dir.clone(), 0, "wrong".into(), "pop".into())).is_err());
        tauri::async_runtime::block_on(git_stash_do(dir.clone(), 0, sha, "pop".into())).unwrap();
        assert_eq!(g(&["status", "--porcelain"]), " M b.txt");

        tauri::async_runtime::block_on(git_switch(dir.clone(), "feature/x".into(), true, None)).unwrap();
        assert_eq!(g(&["branch", "--show-current"]), "feature/x");
        assert_eq!(g(&["status", "--porcelain"]), " M b.txt");
        let _ = std::fs::remove_dir_all(&d);
    }
}
