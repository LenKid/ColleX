// --- Sync (Electron only) ---

import { showToast } from './helpers.js';

export const startSync = (btn, mode = "incremental") => {
  btn.disabled = true;
  btn.querySelector("span").textContent = "Syncing…";

  const syncMode = mode === "full" ? "full" : "incremental";
  const es = new EventSource(`/sync?mode=${syncMode}`);
  let status = showToast(`Syncing ${syncMode === "full" ? "all bookmarks" : "new bookmarks"}…`, {
    tone: "progress",
    sticky: true,
  });

  es.onmessage = (e) => {
    const d = JSON.parse(e.data);
    if (d.type === "limit") {
      const msg = `Hourly sync limit reached. Try again in ${d.minutesLeft} minute(s).`;
      btn.querySelector("span").textContent = `Next sync in ${d.minutesLeft}m`;
      btn.disabled = true;
      btn.title = msg;
      status.update(msg, { tone: "info" });
      es.close();
    } else if (d.type === "progress") {
      btn.querySelector("span").textContent = `${d.count} fetched…`;
      status.update(`Syncing… ${d.count.toLocaleString("en-US")} fetched`);
    } else if (d.type === "done") {
      const msg = d.mode === "incremental"
        ? `✓ ${d.added || 0} new bookmark${d.added === 1 ? "" : "s"} synced`
        : `✓ ${(d.total || 0).toLocaleString("en-US")} bookmarks synced`;
      btn.querySelector("span").textContent =
        d.mode === "incremental" ? `✓ +${d.added || 0} new` : `✓ ${d.total} bookmarks`;
      status.update(msg, { tone: "success", duration: 3000 });
      es.close();
      setTimeout(() => { status.dismiss(); location.reload(); }, 1200);
    } else if (d.type === "error") {
      const msg = d.message || "Sync failed. Please try again later.";
      const resetMatch = msg.match(/Resets in ~(\d+) min/i);
      btn.querySelector("span").textContent = resetMatch
        ? `Rate limited · ~${resetMatch[1]}m`
        : "Sync failed";
      btn.title = msg;
      btn.disabled = false;
      status.update(msg, { tone: "error" });
      es.close();
      console.error("[sync] Error:", d.message);
    }
  };

  es.onerror = () => {
    btn.querySelector("span").textContent = "Sync error";
    btn.title = "The sync connection was interrupted. Please try again.";
    btn.disabled = false;
    status.update("Sync connection interrupted. Please try again.", { tone: "error" });
    es.close();
  };
};
