//! What a `[Pasted text #N +X lines]` or `[Image #N]` placeholder in the chat
//! stands for, so Ctrl+hover can preview it.
//!
//! Claude Code numbers text and image pastes with one counter per session and
//! keeps what was sent:
//! - text: `<config>/history.jsonl` maps the session's paste ids to a
//!   `contentHash`, whose text is in `<config>/paste-cache/<hash>.txt`
//!   (or, in some versions, inline as `content`);
//! - images: the transcript's user entries list their `imagePasteIds`, in the
//!   same order as the message's image blocks (base64).
//!
//! Pastes still in the prompt (not sent yet) are matched by the frontend.
//!
//! The counter starts again from 1 each time Claude Code starts, also when it
//! resumes a chat: the same id can then stand for an older paste too. Entries
//! written since the terminal's process started (`since`) come first; older
//! ones are only a fallback, for placeholders of the earlier runs.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use base64::Engine;
use serde::Serialize;
use serde_json::Value;

use crate::{pty, store};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Paste {
    /// "text" or "image".
    kind: &'static str,
    text: Option<String>,
    /// PNG/JPEG on disk (images only), for "Open" and "Copy".
    path: Option<String>,
    /// The image as a data URL, for the preview.
    data_url: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    bytes: u64,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Lookup {
    /// The paste sent since the process started.
    paste: Option<Paste>,
    /// The latest paste with this id sent before (an earlier run of the chat).
    older: Option<Paste>,
    /// Highest paste id sent since the process started (0 when none): higher
    /// ids are still in the prompt.
    max_sent_id: u32,
}

/// What a scan found: the latest match since the process started, the latest
/// one before, and the highest id sent since.
struct Found<T> {
    current: Option<T>,
    older: Option<T>,
    max_id: u32,
}

impl<T> Default for Found<T> {
    fn default() -> Self {
        Found { current: None, older: None, max_id: 0 }
    }
}

impl<T> Found<T> {
    fn map<U>(self, f: impl Fn(T) -> U) -> Found<U> {
        Found { current: self.current.map(&f), older: self.older.map(&f), max_id: self.max_id }
    }
}

/// Whether an entry was written since `since` (ms). Its `timestamp` is ms in
/// history.jsonl and RFC 3339 in transcripts; without one it counts as recent.
fn is_recent(v: &Value, since: Option<i64>) -> bool {
    let Some(since) = since else { return true };
    let ts = v["timestamp"]
        .as_i64()
        .or_else(|| v["timestamp"].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()));
    ts.is_none_or(|t| t >= since)
}

fn config_base(config_dir: Option<&str>) -> Option<PathBuf> {
    match config_dir.filter(|d| !d.is_empty()) {
        Some(d) => Some(PathBuf::from(d)),
        None => Some(dirs::home_dir()?.join(".claude")),
    }
}

/// Find paste `id` of a session (`kind` is "text" or "image").
#[tauri::command]
pub async fn paste_lookup(
    config_dir: Option<String>,
    cwd: String,
    session_id: String,
    kind: String,
    id: u32,
    since: Option<i64>,
) -> Result<Lookup, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = config_base(config_dir.as_deref()).ok_or("No home folder")?;
        let text = scan_history(&base, &session_id, (kind == "text").then_some(id), since).map(text_paste);
        let image = pty::transcript_path(config_dir.as_deref(), &cwd, &session_id)
            .map(|t| scan_transcript(&t, &session_id, (kind == "image").then_some(id), since))
            .unwrap_or_default();
        let max_sent_id = text.max_id.max(image.max_id);
        let found = if kind == "text" { text } else { image };
        Ok(Lookup { paste: found.current, older: found.older, max_sent_id })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Largest image file [`paste_image_file`] reads.
const MAX_IMAGE_BYTES: u64 = 25 << 20;

/// An image file pasted from the app (still in the prompt).
#[tauri::command]
pub async fn paste_image_file(path: String) -> Result<Paste, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // The preview carries the whole image as a data URL: a huge file would stall the window.
        let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
        if size > MAX_IMAGE_BYTES {
            return Err(format!("The image is too large to preview ({} MB, at most {} MB).", size >> 20, MAX_IMAGE_BYTES >> 20));
        }
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        Ok(image_paste(&bytes, mime_of(&path), path))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Write pasted text to a temporary file and open it in the default editor.
#[tauri::command]
pub async fn paste_open_text(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = store::data_dir().join("paste");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(format!("pasted-{}.txt", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f")));
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Put an image file (PNG) back on the clipboard.
#[tauri::command]
pub async fn clipboard_write_image(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let mut dec = png::Decoder::new(file);
        dec.set_transformations(png::Transformations::normalize_to_color8() | png::Transformations::ALPHA);
        let mut reader = dec.read_info().map_err(|e| format!("Only PNG images can be copied: {e}"))?;
        let mut buf = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).map_err(|e| e.to_string())?;
        buf.truncate(info.buffer_size());
        let rgba = match info.color_type {
            png::ColorType::Rgba => buf,
            png::ColorType::GrayscaleAlpha => buf.chunks(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
            _ => return Err("Unsupported PNG".into()),
        };
        arboard::Clipboard::new()
            .and_then(|mut c| c.set_image(arboard::ImageData { width: info.width as usize, height: info.height as usize, bytes: rgba.into() }))
            .map_err(|e| format!("Cannot copy: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read the session's entries of history.jsonl: note the highest paste id
/// sent since `since`, and find the text of paste `want` if asked.
fn scan_history(base: &Path, session_id: &str, want: Option<u32>, since: Option<i64>) -> Found<String> {
    let mut found = Found::default();
    let Ok(file) = std::fs::File::open(base.join("history.jsonl")) else { return found };
    for line in lossy_lines(file) {
        if !line.contains(session_id) || !line.contains("pastedContents") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if v["sessionId"].as_str() != Some(session_id) {
            continue;
        }
        let Some(pastes) = v["pastedContents"].as_object() else { continue };
        let recent = is_recent(&v, since);
        for (key, p) in pastes {
            let Ok(id) = key.parse::<u32>() else { continue };
            if recent {
                found.max_id = found.max_id.max(id);
            }
            if Some(id) == want && p["type"].as_str() == Some("text") {
                let text = p["content"].as_str().map(str::to_string).or_else(|| {
                    let hash = store::safe_name(p["contentHash"].as_str()?);
                    std::fs::read_to_string(base.join("paste-cache").join(format!("{hash}.txt"))).ok()
                });
                if text.is_some() {
                    *(if recent { &mut found.current } else { &mut found.older }) = text;
                }
            }
        }
    }
    found
}

/// Read the transcript's user entries: note the highest image id sent since
/// `since`, and find image `want` (saved to a file) if asked.
fn scan_transcript(path: &Path, session_id: &str, want: Option<u32>, since: Option<i64>) -> Found<Paste> {
    let mut found = Found::default();
    let Ok(file) = std::fs::File::open(path) else { return found };
    for line in lossy_lines(file) {
        if !line.contains("\"imagePasteIds\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(ids) = v["imagePasteIds"].as_array() else { continue };
        let ids: Vec<u32> = ids.iter().filter_map(|i| i.as_u64().map(|n| n as u32)).collect();
        let recent = is_recent(&v, since);
        if let (true, Some(&m)) = (recent, ids.iter().max()) {
            found.max_id = found.max_id.max(m);
        }
        let Some(pos) = want.and_then(|w| ids.iter().position(|&i| i == w)) else { continue };
        let images: Vec<&Value> = v["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "image").collect();
        let Some(src) = images.get(pos).map(|b| &b["source"]) else { continue };
        let (Some(data), mime) = (src["data"].as_str(), src["media_type"].as_str().unwrap_or("image/png")) else { continue };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else { continue };
        // A file too, so the image can be opened or copied.
        let ext = if mime.ends_with("jpeg") { "jpg" } else { mime.rsplit('/').next().unwrap_or("png") };
        // Named after the message too: the same id can come back in a later run.
        let dir = store::data_dir().join("paste");
        let entry: String = v["uuid"].as_str().unwrap_or("").chars().filter(char::is_ascii_alphanumeric).take(8).collect();
        let file = dir.join(format!("chat-{}-{entry}-{}.{ext}", store::safe_name(session_id), want.unwrap_or(0)));
        if !file.exists() {
            let _ = store::write_atomic(&file, &bytes);
        }
        let paste = Some(image_paste(&bytes, mime, file.to_string_lossy().into_owned()));
        *(if recent { &mut found.current } else { &mut found.older }) = paste;
    }
    found
}

/// Every line of a file; one that isn't valid UTF-8 is read lossily instead of
/// ending the reading (`lines()` stops at the first such line).
fn lossy_lines(file: std::fs::File) -> impl Iterator<Item = String> {
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();
    std::iter::from_fn(move || {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(String::from_utf8_lossy(&buf).into_owned()),
        }
    })
}

fn text_paste(text: String) -> Paste {
    Paste { kind: "text", bytes: text.len() as u64, text: Some(text), path: None, data_url: None, width: None, height: None }
}

fn image_paste(bytes: &[u8], mime: &str, path: String) -> Paste {
    let (width, height) = image_size(bytes).unzip();
    Paste {
        kind: "image",
        text: None,
        data_url: Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))),
        path: Some(path),
        width,
        height,
        bytes: bytes.len() as u64,
    }
}

fn mime_of(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        "image/png"
    }
}

/// Width and height from a PNG or JPEG header.
fn image_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() > 24 && b.starts_with(b"\x89PNG") {
        let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
        return Some((be(16), be(20)));
    }
    if b.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xFF {
                return None;
            }
            let marker = b[i + 1];
            let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
            // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
            if (0xC0..=0xCF).contains(&marker) && ![0xC4, 0xC8, 0xCC].contains(&marker) {
                let h = u16::from_be_bytes([b[i + 5], b[i + 6]]) as u32;
                let w = u16::from_be_bytes([b[i + 7], b[i + 8]]) as u32;
                return Some((w, h));
            }
            i += 2 + len;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gc-pastes-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("paste-cache")).unwrap();
        d
    }

    #[test]
    fn finds_text_in_paste_cache_and_inline() {
        let d = temp_dir("text");
        std::fs::write(d.join("paste-cache").join("abc123.txt"), "one\ntwo\n").unwrap();
        let history = [
            r#"{"display":"x [Pasted text #2 +2 lines]","pastedContents":{"2":{"id":2,"type":"text","contentHash":"abc123"}},"sessionId":"s1"}"#,
            r#"{"display":"y [Pasted text #5 +1 lines]","pastedContents":{"5":{"id":5,"type":"text","content":"inline\n"}},"sessionId":"s1"}"#,
            r#"{"display":"z","pastedContents":{"9":{"id":9,"type":"text","content":"other"}},"sessionId":"s2"}"#,
        ];
        std::fs::write(d.join("history.jsonl"), history.join("\n")).unwrap();
        let f = scan_history(&d, "s1", Some(2), None);
        assert_eq!(f.current.as_deref(), Some("one\ntwo\n"));
        assert_eq!(f.max_id, 5);
        assert_eq!(scan_history(&d, "s1", Some(5), None).current.as_deref(), Some("inline\n"));
        assert_eq!(scan_history(&d, "s1", Some(9), None).current, None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn ids_start_again_when_the_chat_resumes() {
        let d = temp_dir("resume");
        let history = [
            r#"{"pastedContents":{"1":{"id":1,"type":"text","content":"old one"},"2":{"id":2,"type":"text","content":"old two"}},"timestamp":1000,"sessionId":"s1"}"#,
            r#"{"pastedContents":{"1":{"id":1,"type":"text","content":"new one"}},"timestamp":5000,"sessionId":"s1"}"#,
        ];
        std::fs::write(d.join("history.jsonl"), history.join("\n")).unwrap();
        // Since the restart (at 3000): #1 is the new one, #2 isn't sent yet.
        let f = scan_history(&d, "s1", Some(1), Some(3000));
        assert_eq!((f.current.as_deref(), f.older.as_deref(), f.max_id), (Some("new one"), Some("old one"), 1));
        let f = scan_history(&d, "s1", Some(2), Some(3000));
        assert_eq!((f.current.as_deref(), f.older.as_deref()), (None, Some("old two")));
        // Transcripts write the time as RFC 3339.
        let old = serde_json::json!({ "timestamp": "1970-01-01T00:00:01Z" });
        let new = serde_json::json!({ "timestamp": "1970-01-01T00:00:05Z" });
        assert!(!is_recent(&old, Some(3000)) && is_recent(&new, Some(3000)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn finds_image_by_paste_id() {
        let d = temp_dir("img");
        // 1x1 PNG header is enough for the size; the data only needs to round-trip.
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend_from_slice(&[0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]);
        let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        let line = format!(
            r#"{{"type":"user","imagePasteIds":[3,4],"message":{{"content":[{{"type":"text","text":"[Image #3] [Image #4]"}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"AAAA"}}}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{b64}"}}}}]}}}}"#
        );
        let t = d.join("t.jsonl");
        std::fs::write(&t, line).unwrap();
        let f = scan_transcript(&t, "test-session", Some(4), None);
        assert_eq!(f.max_id, 4);
        let p = f.current.unwrap();
        assert_eq!((p.width, p.height), (Some(3), Some(2)));
        let path = p.path.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), png);
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(&d);
    }
}
