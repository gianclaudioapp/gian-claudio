// The working folder's stashes: which one's detail panel is open per context,
// and Claude's title and summary written for each stash.
import { MutableRefObject, useState } from "react";
import { api } from "./api";
import { lang } from "./i18n";
import { workingDir, type Account, type AppState, type Context } from "./model";

export function useStashes(stateRef: MutableRefObject<AppState | null>, accountOf: (id: string) => Account) {
  /** Context id → the stash (commit) whose panel is open. */
  const [stashOpen, setStashOpen] = useState<Record<string, string>>({});
  /** Stash commit → Claude is writing its summary. */
  const [stashSumm, setStashSumm] = useState<Record<string, boolean>>({});
  /** Bumped when stashes change, so the lists reload. */
  const [stashVer, setStashVer] = useState(0);
  const canSummarizeStash = (ctx: Context) => !!ctx.chat && stateRef.current?.settings.summaryModel !== "off";

  /** Claude's title (unless the user named it) and summary of a stash, kept with it. */
  async function summarizeStash(ctx: Context, sha: string, title: string | null) {
    const s = stateRef.current;
    if (!ctx.chat || !s || s.settings.summaryModel === "off") return;
    const acc = accountOf(ctx.accountId);
    setStashSumm((x) => ({ ...x, [sha]: true }));
    try {
      await api.gitStashSummarize({
        dir: workingDir(ctx), sha, title, sessionId: ctx.chat.sessionId, cwd: workingDir(ctx),
        configDir: acc.configDir, apiKeyAccount: acc.kind === "apikey" ? acc.id : null,
        model: s.settings.summaryModel, language: lang() === "it" ? "Italian" : "English",
      });
    } catch {
      /* no summary: the stash keeps git's name */
    } finally {
      setStashSumm((x) => ({ ...x, [sha]: false }));
      setStashVer((v) => v + 1);
    }
  }

  const openStash = (ctxId: string, sha: string) => setStashOpen((x) => ({ ...x, [ctxId]: sha }));
  const closeStash = (ctxId: string) => setStashOpen((x) => { const next = { ...x }; delete next[ctxId]; return next; });
  const stashesChanged = () => setStashVer((v) => v + 1);

  return { stashOpen, stashSumm, stashVer, canSummarizeStash, summarizeStash, openStash, closeStash, stashesChanged };
}
