//! Git actions of the chip beyond commit, stash and branch: discarding changes
//! (with a copy kept aside, so it can be undone) and tags.

use crate::gitops::{blocking, git, git_remote, git_with, pick_remote, GitPrefs};
use crate::store;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

// ---- discard ---------------------------------------------------------------------------

/// How long the copies of discarded files are kept.
const KEEP_SECS: u64 = 24 * 60 * 60;

#[derive(Serialize, Deserialize)]
struct Saved {
    path: String,
    /// The file was on the disk (and is copied under `files/`); else undo removes it.
    existed: bool,
}

fn discard_root() -> PathBuf {
    store::data_dir().join("discarded")
}

/// A path from git's status, relative to the repo folder: no way out of it.
fn inside(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    let p = Path::new(rel);
    if rel.is_empty() || p.is_absolute() || p.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::Prefix(_))) {
        return Err(format!("Not a path inside the repository: {rel}"));
    }
    Ok(dir.join(p))
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)? {
            let e = e?;
            copy_tree(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(from, to).map(drop)
    }
}

fn remove_any(p: &Path) -> std::io::Result<()> {
    if p.is_dir() { std::fs::remove_dir_all(p) } else if p.exists() { std::fs::remove_file(p) } else { Ok(()) }
}

/// Copies older than a day go.
fn prune_old() {
    let Ok(list) = std::fs::read_dir(discard_root()) else { return };
    let now = std::time::SystemTime::now();
    for e in list.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| now.duration_since(t).ok()).is_some_and(|d| d.as_secs() > KEEP_SECS);
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Paths (of the given ones) that are in HEAD's tree, a file or a folder of it.
fn in_head(dir: &Path, paths: &[String]) -> std::collections::HashSet<String> {
    let mut args = vec!["ls-tree", "-r", "--name-only", "-z", "HEAD", "--"];
    args.extend(paths.iter().map(String::as_str));
    let listed = git(dir, &args).unwrap_or_default();
    let files: Vec<&str> = listed.split('\0').filter(|s| !s.is_empty()).collect();
    paths
        .iter()
        .filter(|p| {
            let dir_prefix = format!("{}/", p.trim_end_matches('/'));
            files.iter().any(|f| *f == p.as_str() || f.starts_with(&dir_prefix))
        })
        .cloned()
        .collect()
}

/// Throw away the uncommitted changes of these paths (staged ones too): files in
/// the last commit go back to it, the others (new files) are deleted. A copy of
/// what was on the disk is kept first; the returned id undoes it.
#[tauri::command]
pub async fn git_discard(dir: String, paths: Vec<String>) -> Result<String, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        if paths.is_empty() {
            return Err("Pick at least one file.".into());
        }
        let targets: Vec<PathBuf> = paths.iter().map(|p| inside(dir, p)).collect::<Result<_, _>>()?;
        prune_old();
        let id = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
        let root = discard_root().join(&id);
        let mut saved = Vec::new();
        for (rel, abs) in paths.iter().zip(&targets) {
            let existed = abs.exists();
            if existed {
                copy_tree(abs, &root.join("files").join(rel)).map_err(|e| format!("Couldn't keep a copy of {rel}: {e}"))?;
            }
            saved.push(Saved { path: rel.clone(), existed });
        }
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        std::fs::write(root.join("saved.json"), serde_json::to_vec(&saved).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;

        let tracked = in_head(dir, &paths);
        let (old, new): (Vec<&String>, Vec<&String>) = paths.iter().partition(|p| tracked.contains(*p));
        if !old.is_empty() {
            let mut args = vec!["restore", "--source=HEAD", "--staged", "--worktree", "--"];
            args.extend(old.iter().map(|s| s.as_str()));
            git(dir, &args)?;
        }
        if !new.is_empty() {
            // Out of the index if they were added there, then off the disk.
            let mut args = vec!["rm", "-r", "-q", "--cached", "--ignore-unmatch", "-f", "--"];
            args.extend(new.iter().map(|s| s.as_str()));
            git(dir, &args)?;
            for p in &new {
                remove_any(&inside(dir, p)?).map_err(|e| format!("Couldn't delete {p}: {e}"))?;
            }
        }
        Ok(id)
    })
    .await
}

/// Put the files back as they were before `git_discard` (on the disk only: the index stays).
#[tauri::command]
pub async fn git_discard_undo(dir: String, id: String) -> Result<(), String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let root = discard_root().join(store::safe_name(&id));
        let saved: Vec<Saved> = serde_json::from_slice(&std::fs::read(root.join("saved.json")).map_err(|_| "The copy of the discarded files isn't there anymore.".to_string())?)
            .map_err(|e| e.to_string())?;
        for s in &saved {
            let target = inside(dir, &s.path)?;
            remove_any(&target).map_err(|e| e.to_string())?;
            if s.existed {
                copy_tree(&root.join("files").join(&s.path), &target).map_err(|e| format!("Couldn't put back {}: {e}", s.path))?;
            }
        }
        let _ = std::fs::remove_dir_all(&root);
        Ok(())
    })
    .await
}

// ---- tags ------------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagEntry {
    name: String,
    time: i64,
    /// Short sha of the commit it marks.
    commit: String,
    subject: String,
    /// Annotated (has a message) or lightweight.
    annotated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagInfo {
    /// Name proposed from the project's version ("v1.2.0"), and the file it comes from.
    suggested: Option<String>,
    source: Option<String>,
    /// The commit the tag goes on.
    head: Option<String>,
    head_subject: Option<String>,
    /// Every tag, the most recent first.
    tags: Vec<TagEntry>,
}

/// The project's version, from the files that usually hold it (at the repo's root).
fn project_version(root: &Path) -> Option<(String, String)> {
    let json_version = |file: &str| -> Option<String> {
        let v: serde_json::Value = serde_json::from_slice(&std::fs::read(root.join(file)).ok()?).ok()?;
        v.get("version")?.as_str().map(str::to_string)
    };
    if let Some(v) = json_version("package.json") {
        return Some((v, "package.json".into()));
    }
    for f in ["src-tauri/tauri.conf.json", "tauri.conf.json"] {
        if let Some(v) = json_version(f) {
            return Some((v, f.into()));
        }
    }
    for f in ["Cargo.toml", "src-tauri/Cargo.toml"] {
        let text = std::fs::read_to_string(root.join(f)).ok();
        let Some(text) = text else { continue };
        // The [package] section's version = "x".
        let mut in_package = false;
        for line in text.lines() {
            let l = line.trim();
            if l.starts_with('[') {
                in_package = l == "[package]";
            } else if in_package
                && let Some(rest) = l.strip_prefix("version")
                && let Some(v) = rest.trim_start().strip_prefix('=').map(|r| r.trim().trim_matches('"'))
            {
                return Some((v.to_string(), f.into()));
            }
        }
    }
    None
}

#[tauri::command]
pub async fn git_tag_info(dir: String) -> Result<TagInfo, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let root = git(dir, &["rev-parse", "--show-toplevel"]).map(PathBuf::from).unwrap_or_else(|_| dir.to_path_buf());
        let (suggested, source) = match project_version(&root) {
            Some((v, f)) => (Some(if v.starts_with('v') { v } else { format!("v{v}") }), Some(f)),
            None => (None, None),
        };
        let head = git(dir, &["log", "-1", "--format=%h%x00%s"]).ok();
        let (head, head_subject) = match head.as_deref().and_then(|h| h.split_once('\0')) {
            Some((h, s)) => (Some(h.to_string()), Some(s.to_string())),
            None => (None, None),
        };
        let list = git(dir, &["for-each-ref", "refs/tags", "--sort=-creatordate",
            "--format=%(refname:short)%00%(creatordate:unix)%00%(objecttype)%00%(if)%(*objectname)%(then)%(*objectname:short)%(else)%(objectname:short)%(end)%00%(contents:subject)"]).unwrap_or_default();
        let mut tags = Vec::new();
        for line in list.lines() {
            let mut it = line.splitn(5, '\0');
            let name = it.next().unwrap_or("").to_string();
            if name.is_empty() {
                continue;
            }
            let time = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
            let annotated = it.next() == Some("tag");
            let commit = it.next().unwrap_or("").to_string();
            let subject = if annotated { it.next().unwrap_or("").to_string() } else { String::new() };
            tags.push(TagEntry { name, time, commit, subject, annotated });
        }
        Ok(TagInfo { suggested, source, head, head_subject, tags })
    })
    .await
}

/// The tags on the remote (asked over the network: slow, may fail).
#[tauri::command]
pub async fn git_tags_remote(dir: String, prefs: Option<GitPrefs>) -> Result<Vec<String>, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let prefs = prefs.unwrap_or_default();
        let remote = pick_remote(dir, &prefs)?;
        let out = git_remote(dir, &prefs, &["ls-remote", "--tags", "--refs", &remote])?;
        Ok(out.lines().filter_map(|l| l.split('\t').nth(1)).filter_map(|r| r.strip_prefix("refs/tags/")).map(str::to_string).collect())
    })
    .await
}

/// The annotated tags on the commits a push would send (`--follow-tags` takes them along).
#[tauri::command]
pub async fn git_push_tags(dir: String) -> Result<Vec<String>, String> {
    blocking(move || {
        let dir = Path::new(&dir);
        let commits: std::collections::HashSet<String> = git(dir, &["rev-list", "@{u}..HEAD"]).unwrap_or_default().lines().map(str::to_string).collect();
        if commits.is_empty() {
            return Ok(Vec::new());
        }
        let refs = git(dir, &["for-each-ref", "refs/tags", "--format=%(objecttype) %(*objectname) %(refname:short)"])?;
        Ok(refs
            .lines()
            .filter_map(|l| {
                let mut it = l.splitn(3, ' ');
                (it.next()? == "tag").then_some(())?;
                let target = it.next()?;
                let name = it.next()?;
                commits.contains(target).then(|| name.to_string())
            })
            .collect())
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagRequest {
    dir: String,
    name: String,
    /// With a message the tag is annotated.
    message: String,
    push: bool,
    prefs: Option<GitPrefs>,
}

#[derive(Serialize)]
pub struct TagDone {
    pushed: bool,
    /// What went wrong after the tag was made (the push).
    warning: Option<String>,
}

#[tauri::command]
pub async fn git_tag_create(req: TagRequest) -> Result<TagDone, String> {
    blocking(move || {
        let dir = Path::new(&req.dir);
        let prefs = req.prefs.unwrap_or_default();
        let name = req.name.trim();
        if name.is_empty() {
            return Err("Write the tag's name.".into());
        }
        if git(dir, &["check-ref-format", &format!("refs/tags/{name}")]).is_err() {
            return Err(format!("\"{name}\" isn't a valid tag name."));
        }
        if git(dir, &["rev-parse", "-q", "--verify", &format!("refs/tags/{name}")]).is_ok() {
            return Err(format!("The tag {name} exists already."));
        }
        let message = req.message.trim();
        if message.is_empty() {
            git_with(dir, &prefs, &["tag", name])?;
        } else {
            let file = std::env::temp_dir().join(format!("gc-tag-{}-{}.txt", std::process::id(), chrono::Local::now().timestamp_millis()));
            std::fs::write(&file, message).map_err(|e| e.to_string())?;
            let path = file.to_string_lossy().into_owned();
            let res = git_with(dir, &prefs, &["tag", "-a", name, "-F", &path]);
            let _ = std::fs::remove_file(&file);
            res?;
        }
        let mut done = TagDone { pushed: false, warning: None };
        if req.push {
            match push_tag(dir, &prefs, name) {
                Ok(()) => done.pushed = true,
                Err(e) => done.warning = Some(e),
            }
        }
        Ok(done)
    })
    .await
}

fn push_tag(dir: &Path, prefs: &GitPrefs, name: &str) -> Result<(), String> {
    let remote = pick_remote(dir, prefs)?;
    git_remote(dir, prefs, &["push", &remote, &format!("refs/tags/{name}")]).map(drop)
}

#[tauri::command]
pub async fn git_tag_push(dir: String, name: String, prefs: Option<GitPrefs>) -> Result<(), String> {
    blocking(move || push_tag(Path::new(&dir), &prefs.unwrap_or_default(), &name)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gc-gitextra-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let g = |args: &[&str]| git(&d, args).unwrap();
        g(&["init", "-q", "-b", "main"]);
        std::fs::write(d.join("a.txt"), "one\n").unwrap();
        std::fs::write(d.join("b.txt"), "two\n").unwrap();
        std::fs::write(d.join("package.json"), r#"{"name":"x","version":"1.4.0"}"#).unwrap();
        g(&["add", "."]);
        g(&["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "First"]);
        d
    }

    #[test]
    fn discards_and_undoes() {
        let d = repo("discard");
        let g = |args: &[&str]| git(&d, args).unwrap();
        std::fs::write(d.join("a.txt"), "changed\n").unwrap();
        g(&["add", "a.txt"]); // staged too
        std::fs::remove_file(d.join("b.txt")).unwrap();
        std::fs::create_dir_all(d.join("new")).unwrap();
        std::fs::write(d.join("new/c.txt"), "new\n").unwrap();
        std::fs::write(d.join("d.txt"), "added\n").unwrap();
        g(&["add", "d.txt"]);
        let paths = vec!["a.txt".to_string(), "b.txt".into(), "new/".into(), "d.txt".into()];
        let id = tauri::async_runtime::block_on(git_discard(d.to_string_lossy().into(), paths)).unwrap();
        assert_eq!(g(&["status", "--porcelain"]), "");
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap().replace('\r', ""), "one\n");
        assert!(d.join("b.txt").exists() && !d.join("new").exists() && !d.join("d.txt").exists());

        tauri::async_runtime::block_on(git_discard_undo(d.to_string_lossy().into(), id)).unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "changed\n");
        assert!(!d.join("b.txt").exists());
        assert_eq!(std::fs::read_to_string(d.join("new/c.txt")).unwrap(), "new\n");
        assert!(d.join("d.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn refuses_paths_outside() {
        assert!(inside(Path::new("C:/r"), "../x").is_err());
        assert!(inside(Path::new("C:/r"), "C:/x").is_err());
        assert!(inside(Path::new("C:/r"), "src/a.ts").is_ok());
    }

    #[test]
    fn tags() {
        let d = repo("tags");
        let s = d.to_string_lossy().to_string();
        let info = tauri::async_runtime::block_on(git_tag_info(s.clone())).unwrap();
        assert_eq!(info.suggested.as_deref(), Some("v1.4.0"));
        assert_eq!(info.source.as_deref(), Some("package.json"));
        assert_eq!(info.head_subject.as_deref(), Some("First"));
        let req = |name: &str, message: &str| TagRequest { dir: s.clone(), name: name.into(), message: message.into(), push: false, prefs: Some(GitPrefs { author_name: "t".into(), author_email: "t@t".into(), sign: Some(false), ..Default::default() }) };
        tauri::async_runtime::block_on(git_tag_create(req("v1.4.0", "Release v1.4.0"))).unwrap();
        tauri::async_runtime::block_on(git_tag_create(req("light", ""))).unwrap();
        assert!(tauri::async_runtime::block_on(git_tag_create(req("v1.4.0", ""))).is_err());
        assert!(tauri::async_runtime::block_on(git_tag_create(req("bad name", ""))).is_err());
        let info = tauri::async_runtime::block_on(git_tag_info(s.clone())).unwrap();
        assert_eq!(info.tags.len(), 2);
        let v = info.tags.iter().find(|t| t.name == "v1.4.0").unwrap();
        assert!(v.annotated && v.subject == "Release v1.4.0");
        let l = info.tags.iter().find(|t| t.name == "light").unwrap();
        assert!(!l.annotated && l.commit == v.commit && v.commit == info.head.clone().unwrap());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn reads_new_tags_from_push() {
        let out = "To github.com:a/b.git\n   0a27194..5b682a4  main -> main\n * [new tag]         v0.3.2 -> v0.3.2\n";
        assert_eq!(crate::gitops::new_tags(out), ["v0.3.2"]);
    }
}
