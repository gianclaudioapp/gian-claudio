import { useState } from "react";
import { Dialog } from "./ui";
import { Icon } from "./icons";
import { t } from "./i18n";
import { editors } from "./files";

/**
 * Closing a tab (one file) or quitting (all of them) with unsaved edits:
 * save, let them go, or stay. `onDone(true)` when it may close.
 */
export function UnsavedDialog({ tabs, quitting, onDone }: { tabs: string[]; quitting: boolean; onDone: (close: boolean, failed?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const names = tabs.map((id) => editors.get(id)?.name ?? id);
  const one = tabs.length === 1;
  async function save() {
    setBusy(true);
    for (const id of tabs) {
      const ok = await editors.get(id)?.save();
      if (ok === false) { setBusy(false); onDone(false, id); return; }
    }
    onDone(true);
  }
  function discard() {
    for (const id of tabs) editors.get(id)?.discard();
    onDone(true);
  }
  const title = one ? t("Save the changes to {name}?", { name: names[0] }) : t("Save the changes to {n} files?", { n: tabs.length });
  return (
    <Dialog title={title} onClose={() => !busy && onDone(false)} width={460}>
      <div className="dbody">
        <p className="ud-lead">{quitting
          ? t("If you don't save, the edits made in the app are lost when it quits. The files on the disk stay as they are.")
          : t("If you don't save, the edits made here are lost. The file on the disk stays as it is.")}</p>
        {!one && <ul className="ud-files">{names.map((n, i) => <li key={tabs[i]}><i />{n}</li>)}</ul>}
      </div>
      <div className="dfoot">
        <button className="btn ghost" disabled={busy} onClick={() => onDone(false)}>{t("Cancel")}</button>
        <div className="right">
          <button className="btn" disabled={busy} onClick={discard}>{t("Don't save")}</button>
          <button className="btn pri" disabled={busy} autoFocus onClick={save}><Icon name="save" size={14} />{one ? t("Save") : t("Save all")}</button>
        </div>
      </div>
    </Dialog>
  );
}
