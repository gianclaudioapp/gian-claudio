// Updates of Gian Claudio itself, from the GitHub releases, on a channel:
// stable versions only, or betas too (see appupdate.rs).
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { relaunch } from "@tauri-apps/plugin-process";

/** An update found on the channel. */
export interface Update {
  version: string;
  currentVersion: string;
  body: string | null;
}

export type UpdateChannel = "stable" | "beta";

/** Result of an update check: the update, none, or a failed check (offline, no release yet). */
export type AppUpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "none" }
  | { status: "failed" }
  | { status: "available"; update: Update }
  | { status: "installing"; update: Update; percent: number | null };

export async function appVersion(): Promise<string | null> {
  try {
    return await getVersion();
  } catch {
    return null;
  }
}

/** A beta (or other pre-release) version: it has a "-" suffix, as in 0.3.2-beta.1. */
export const isBeta = (version: string | null | undefined) => !!version && version.includes("-");

export async function checkAppUpdate(channel: UpdateChannel): Promise<AppUpdateState> {
  try {
    const update = await invoke<Update | null>("app_update_check", { beta: channel === "beta" });
    return update ? { status: "available", update } : { status: "none" };
  } catch {
    return { status: "failed" };
  }
}

/**
 * Download and install the update found by the last check, then restart. On
 * Windows the installer closes the app while it runs; open chats resume when
 * it starts again.
 */
export async function installAppUpdate(onProgress: (percent: number | null) => void): Promise<void> {
  const off = await listen<{ percent: number | null }>("app-update-progress", (e) => onProgress(e.payload.percent));
  try {
    await invoke("app_update_install");
  } finally {
    off();
  }
  await relaunch();
}
