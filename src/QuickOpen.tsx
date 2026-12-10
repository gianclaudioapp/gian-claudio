import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./icons";
import { t } from "./i18n";
import { useEscape } from "./escape";
import { useModalFocus } from "./ui";
import { filesApi, type ListedFile } from "./files";
import { baseName, extOf } from "./formats";

interface Props {
  /** The context's folders, first the working one. */
  dirs: string[];
  /** Files opened lately in this context (full paths, newest first). */
  recent: string[];
  /** Files with changes not committed yet (full paths), with their git letter. */
  changed: { path: string; status: string }[];
  onOpen: (path: string, system: boolean) => void;
  onClose: () => void;
}

/** Files listed again after this long (new files appear). */
const CACHE_MS = 20_000;
const cache = new Map<string, { at: number; files: ListedFile[] }>();
const MAX_ROWS = 60;

const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();
const join = (root: string, rel: string) => `${root.replace(/[\\/]+$/, "")}\\${rel.replace(/\//g, "\\")}`;

/** Fuzzy score: every query letter in order; a match in the name, at word starts or in a row scores higher. -1 = no match. */
function score(q: string, name: string, rel: string): number {
  const inName = subseq(q, name.toLowerCase());
  if (inName >= 0) return 1000 + inName + (name.toLowerCase().startsWith(q) ? 500 : 0);
  return subseq(q, rel.toLowerCase());
}
function subseq(q: string, s: string): number {
  let i = 0, run = 0, total = 0, prev = -2;
  for (let j = 0; j < s.length && i < q.length; j++) {
    if (s[j] !== q[i]) continue;
    run = j === prev + 1 ? run + 1 : 1;
    total += run * 2 + (j === 0 || "/\\._- ".includes(s[j - 1]) ? 6 : 0);
    prev = j;
    i++;
  }
  return i === q.length ? total - s.length * 0.05 : -1;
}

interface Row { full: string; rel: string; name: string; status?: string; group: "recent" | "changed" | "other" }

export function QuickOpen(p: Props) {
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [files, setFiles] = useState<ListedFile[] | null>(null);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  useEscape(p.onClose);
  useModalFocus(box);

  const key = p.dirs.join("|");
  useEffect(() => {
    const hit = cache.get(key);
    if (hit) setFiles(hit.files);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
      filesApi.list(p.dirs).then((f) => { cache.set(key, { at: Date.now(), files: f }); setFiles(f); });
    }
  }, [key]);

  const relOf = (full: string) => {
    const n = norm(full);
    for (const d of p.dirs) {
      const r = norm(d).replace(/\\+$/, "") + "\\";
      if (n.startsWith(r)) return full.slice(r.length).replace(/\\/g, "/");
    }
    return full;
  };

  const rows: Row[] = useMemo(() => {
    const query = q.trim().toLowerCase().replace(/\\/g, "/");
    const seen = new Set<string>();
    const out: (Row & { s: number })[] = [];
    const push = (r: Row) => {
      const k = norm(r.full);
      if (seen.has(k)) return;
      const s = query ? score(query, r.name, r.rel) : 0;
      if (s < 0) return;
      seen.add(k);
      out.push({ ...r, s });
    };
    p.recent.forEach((full) => push({ full, rel: relOf(full), name: baseName(full), group: "recent" }));
    p.changed.forEach((c) => push({ full: c.path, rel: relOf(c.path), name: baseName(c.path), status: c.status, group: "changed" }));
    const status = new Map(p.changed.map((c) => [norm(c.path), c.status]));
    const others: (Row & { s: number })[] = [];
    for (const f of files ?? []) {
      if (!query && others.length >= MAX_ROWS) break;
      const full = join(f.root, f.path);
      if (seen.has(norm(full))) continue;
      const name = baseName(f.path);
      const s = query ? score(query, name, f.path) : 0;
      if (s < 0) continue;
      others.push({ full, rel: f.path, name, status: status.get(norm(full)), group: "other", s });
    }
    if (query) {
      // With a query the best matches come first, recent and changed ones a little ahead.
      const all = [...out.map((r) => ({ ...r, s: r.s + (r.group === "recent" ? 40 : 20) })), ...others];
      return all.sort((a, b) => b.s - a.s).slice(0, MAX_ROWS);
    }
    return [...out, ...others].slice(0, MAX_ROWS);
  }, [q, files, p.recent, p.changed]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => { list.current?.querySelector(".qo-row.on")?.scrollIntoView({ block: "nearest" }); }, [sel]);

  const open = (r: Row | undefined, system: boolean) => { if (r) { p.onClose(); p.onOpen(r.full, system); } };
  const grouped = !q.trim();
  const label = { recent: t("Opened recently"), changed: t("Changed"), other: t("Other files") };

  return (
    <div className="ov qo-ov" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="qo" ref={box} role="dialog" aria-label={t("Open a file")} tabIndex={-1}>
        <label className="qo-in">
          <Icon name="search" />
          <input autoFocus value={q} placeholder={t("Find a file by name")} spellCheck={false}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(rows.length - 1, s + 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
              else if (e.key === "Enter") { e.preventDefault(); open(rows[sel], e.shiftKey); }
            }} />
          <span className="qo-scope" title={p.dirs.join("\n")}><Icon name="folder" size={13} />{baseName(p.dirs[0] ?? "")}{files ? ` · ${t("{n} files", { n: files.length.toLocaleString() })}` : ""}</span>
        </label>
        <div className="qo-list" ref={list}>
          {rows.map((r, i) => (
            <div key={r.full}>
              {grouped && (i === 0 || rows[i - 1].group !== r.group) && <div className="qo-grp">{label[r.group]}</div>}
              <button className={`qo-row${i === sel ? " on" : ""}`} onMouseMove={() => i !== sel && setSel(i)} onClick={(e) => open(r, e.shiftKey)}>
                <span className={`qo-fi k-${kindOf(r.name)}`}>{(extOf(r.name) || "·").slice(0, 4).toUpperCase()}</span>
                <span className="qo-nm">{highlightName(r.name, q.trim())}</span>
                <span className="qo-pt">{r.rel.includes("/") ? r.rel.slice(0, r.rel.lastIndexOf("/")) : ""}</span>
                {r.status && <span className={`qo-gs s-${r.status}`}>{r.status}</span>}
              </button>
            </div>
          ))}
          {files && rows.length === 0 && <p className="qo-empty">{t("No file matches.")}</p>}
          {!files && <p className="qo-empty">{t("Listing the files…")}</p>}
        </div>
        <div className="qo-ft">
          <span><kbd>↑</kbd> <kbd>↓</kbd> {t("choose")}</span>
          <span><kbd>Enter</kbd> {t("open")}</span>
          <span><kbd>Shift</kbd>+<kbd>Enter</kbd> {t("Windows app")}</span>
          <span className="r"><kbd>Esc</kbd> {t("close")}</span>
        </div>
      </div>
    </div>
  );
}

function kindOf(name: string): string {
  const e = extOf(name);
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(e)) return "ts";
  if (["css", "scss", "less", "sass"].includes(e)) return "css";
  if (["json", "yaml", "yml", "toml", "xml", "ini"].includes(e)) return "data";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp"].includes(e)) return "img";
  return "other";
}

/** The query's letters in the name, emphasized (first match of each, in order). */
function highlightName(name: string, q: string) {
  if (!q) return name;
  const lq = q.toLowerCase();
  const out: React.ReactNode[] = [];
  let i = 0;
  for (let j = 0; j < name.length; j++) {
    if (i < lq.length && name[j].toLowerCase() === lq[i]) { out.push(<u key={j}>{name[j]}</u>); i++; }
    else out.push(name[j]);
  }
  return i === lq.length ? out : name;
}
