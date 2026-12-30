const fs = require("fs");
const path = require("path");

const FILENAME = "credentials.json";

function credentialsPath(dataDir) {
  return path.join(dataDir, FILENAME);
}

// Reads credentials.json without requiring completeness — useful when merging
// partial captures (queryIds, lastSyncAt) so fields are never clobbered.
function readRawCredentials(dataDir) {
  try {
    const raw = fs.readFileSync(credentialsPath(dataDir), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

function loadCredentials(dataDir) {
  const creds = readRawCredentials(dataDir);
  const queryId = creds.queryId || creds.queryIds?.Bookmarks || "";
  if (creds.bearerToken && creds.ct0 && creds.authToken && queryId) {
    return { ...creds, queryId };
  }
  return null;
}

function saveCredentials(dataDir, creds) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(credentialsPath(dataDir), JSON.stringify(creds, null, 2), "utf8");
}

function clearCredentials(dataDir) {
  try { fs.unlinkSync(credentialsPath(dataDir)); } catch {}
}

module.exports = { loadCredentials, readRawCredentials, saveCredentials, clearCredentials };
