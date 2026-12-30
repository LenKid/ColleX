// --- Sync (Electron only) ---

export const startSync = (btn, mode = "incremental") => {
  btn.disabled = true;
  btn.querySelector("span").textContent = "Syncing…";

  const syncMode = mode === "full" ? "full" : "incremental";
  const es = new EventSource(`/sync?mode=${syncMode}`);

  es.onmessage = (e) => {
    const d = JSON.parse(e.data);
    if (d.type === "limit") {
      btn.querySelector("span").textContent = `Next sync in ${d.minutesLeft}m`;
      btn.disabled = true;
      btn.title = `Hourly limit reached. Try again in ${d.minutesLeft} minute(s).`;
      es.close();
    } else if (d.type === "progress") {
      btn.querySelector("span").textContent = `${d.count} fetched…`;
    } else if (d.type === "done") {
      btn.querySelector("span").textContent =
        d.mode === "incremental" ? `✓ +${d.added || 0} new` : `✓ ${d.total} bookmarks`;
      es.close();
      setTimeout(() => location.reload(), 1200);
    } else if (d.type === "error") {
      const msg = d.message || "";
      const resetMatch = msg.match(/Resets in ~(\d+) min/i);
      if (resetMatch) {
        btn.querySelector("span").textContent = `Rate limited · ~${resetMatch[1]}m`;
      } else {
        btn.querySelector("span").textContent = "Sync failed";
      }
      btn.title = msg;
      btn.disabled = false;
      es.close();
      console.error("[sync] Error:", d.message);
    }
  };

  es.onerror = () => {
    btn.querySelector("span").textContent = "Sync error";
    btn.disabled = false;
    es.close();
  };
};
