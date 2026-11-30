import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import { t } from "./i18n";
import { api } from "./api";
import { folderName } from "./model";

interface Props {
  folders: string[];
  working: number;
}

/** How long the pointer rests on "+N" before the menu opens, and how long it may leave it. */
const OPEN_DELAY = 250;
const CLOSE_DELAY = 200;

/**
 * The context's folders in the chat header. One folder: a chip that opens it.
 * More: the working folder's chip with a "+N" part, whose menu lists them all
 * (hover, click or Enter); a click on a folder opens it.
 */
export function FolderChip({ folders, working }: Props) {
  const [open, setOpen] = useState(false);
  /** Opened by a click: stays open until a click outside or Escape. */
  const pinned = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const ref = useRef<HTMLDivElement>(null);
  const main = folders[working] ?? folders[0];

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", outside);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  function close() {
    window.clearTimeout(timer.current);
    pinned.current = false;
    setOpen(false);
  }
  function later(fn: () => void, ms: number) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, ms);
  }
  function openFolder(path: string) {
    close();
    api.openFolder(path);
  }

  const mainChip = (extra = "") => (
    <button className={`chip wd${extra}`} onClick={() => api.openFolder(main)}
      title={t("Working folder: {path} · click to open it", { path: main })}>
      <Icon name="folder" size={13} />{folderName(main)}
    </button>
  );
  if (folders.length <= 1) return mainChip();

  const others = folders.filter((_, i) => i !== working);
  return (
    <div className="fchip" ref={ref}
      onMouseLeave={() => { if (!pinned.current) later(() => setOpen(false), CLOSE_DELAY); }}
      onMouseEnter={() => { if (open) window.clearTimeout(timer.current); }}>
      <div className={`fsplit${open ? " on" : ""}`}>
        {mainChip(" fmain")}
        <button className="fmore" aria-haspopup="menu" aria-expanded={open}
          title={others.length === 1 ? t("1 more folder") : t("{n} more folders", { n: others.length })}
          onMouseEnter={() => { if (!open) later(() => setOpen(true), OPEN_DELAY); }}
          onMouseLeave={() => { if (!open) window.clearTimeout(timer.current); }}
          onClick={() => {
            window.clearTimeout(timer.current);
            if (open && pinned.current) return close();
            pinned.current = true;
            setOpen(true);
          }}>
          +{others.length}<Icon name="chevronDown" size={12} />
        </button>
      </div>
      {open && (
        <div className="fpop" role="menu" aria-label={t("Folders of this context")}>
          <div className="frows">
            <FolderRow path={main} working onOpen={openFolder} />
            <div className="fdiv" />
            {others.map((p) => <FolderRow key={p} path={p} onOpen={openFolder} />)}
          </div>
          <div className="ffoot">{t("Click a folder to open it")}</div>
        </div>
      )}
    </div>
  );
}

function FolderRow({ path, working, onOpen }: { path: string; working?: boolean; onOpen: (path: string) => void }) {
  return (
    <button className="frow" role="menuitem" title={t("Open the folder: {path}", { path })} onClick={() => onOpen(path)}>
      <span className="fic"><Icon name="folder" size={14} /></span>
      <span className="ftx">
        <span className="fnm">{folderName(path)}{working && <span className="ftag">{t("working")}</span>}</span>
        <span className="fpt">{path}</span>
      </span>
      <span className="fgo"><Icon name="arrowUpRight" size={14} /></span>
    </button>
  );
}
