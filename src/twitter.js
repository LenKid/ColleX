// Twitter/X bookmark sync via the internal GraphQL API.
// Captures bearer token + queryId dynamically via Electron session interception.
const https = require("https");
const fs = require("fs");
const path = require("path");
const { loadCredentials, readRawCredentials, saveCredentials } = require("./credentials");
const { collectBundleUrls, extractChunkUrlsFromJs, variablesForDeleteOperation } = require("./auth-capture");
const { withProxyOptions } = require("./proxy");

// Fallback bearer token (public, embedded in Twitter's JS bundle)
const FALLBACK_BEARER =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

// Claimed Chrome major version for UA + client-hint headers. Using stable-1
// (one behind current stable) so the UA matches the largest real-user slice
// and avoids bleeding-edge fingerprint mismatches. Bump periodically.
const CHROME_MAJOR = 146;

// Feature flags required by X's GraphQL API
const GRAPHQL_FEATURES = {
  rweb_video_screen_enabled: false,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: false,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  premium_content_api_read_enabled: false,
  communities_web_enable_tweet_community_results_fetch: true,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: true,
  responsive_web_jetfuel_frame: true,
  responsive_web_grok_share_attachment_enabled: true,
  responsive_web_grok_annotations_enabled: true,
  articles_preview_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  content_disclosure_indicator_enabled: true,
  content_disclosure_ai_generated_indicator_enabled: true,
  responsive_web_grok_show_grok_translated_post: true,
  responsive_web_grok_analysis_button_from_backend: true,
  post_ctas_fetch_enabled: true,
  freedom_of_speech_not_reach_fetch_enabled: true,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: false,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_grok_imagine_annotation_enabled: true,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_enhance_cards_enabled: false,
};

function makeHeaders({ bearerToken, ct0, authToken }) {
  const bearer = bearerToken.startsWith("Bearer ") ? bearerToken : `Bearer ${bearerToken || FALLBACK_BEARER}`;
  return {
    authorization: bearer,
    "x-csrf-token": ct0,
    "x-twitter-auth-type": "OAuth2Session",
    "x-twitter-active-user": "yes",
    "x-twitter-client-language": "en",
    cookie: `auth_token=${authToken}; ct0=${ct0}`,
    "user-agent":
      `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
    "content-type": "application/json",
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    referer: "https://x.com/i/bookmarks",
    origin: "https://x.com",
    "sec-ch-ua": `"Google Chrome";v="${CHROME_MAJOR}", "Chromium";v="${CHROME_MAJOR}", "Not?A_Brand";v="24"`,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
  };
}

// Folder endpoint queryIds — X rotates these occasionally. If they expire,
// folder enrichment fails gracefully and the main sync still completes.
const FOLDERS_SLICE_QUERY_ID = "i78YDd0Tza-dV4SYs58kRg";
const FOLDER_TIMELINE_QUERY_ID = "LML09uXDwh87F1zd7pbf2w";
// TweetDetail queryId — rotates too. Failure bubbles to /thread as a 502 and
// the UI hides the "Show thread" state.
const TWEET_DETAIL_QUERY_ID = "nBS-WpgA6ZG0CyNHD517JQ";

// Legacy persisted operations still served by X's backend even though the
// x-web Relay client migrated to new operation names. Known IDs below are
// verified at runtime against the user's account before being trusted.
const DELETE_BOOKMARK_QUERY_ID = "Wlmlj2-xzyS1GN3a6cj-mQ";
const BOOKMARK_DELETE_QUERY_ID = "jTTS9lZmxUq-eYwmY8pHiA";
const BOOKMARKS_QUERY_ID_CANDIDATES = ["-o3LMml9J5Q8INq3-2dxlw"];

const BOOKMARKS_PROBE_VARIABLES = {
  count: 1,
  includePromotedContent: false,
  withClientEventToken: false,
  withBirdwatchNotes: false,
  withVoice: true,
  withV2Timeline: true,
};

function isRetryableQueryError(err) {
  if (!err) return false;
  return (
    err.status === 404 ||
    err.status === 422 ||
    err.graphqlCode === "GRAPHQL_VALIDATION_FAILED" ||
    /Query not found/i.test(err.message || "")
  );
}

function fetchGraphQL(creds, queryId, operation, variables, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      variables: JSON.stringify(variables),
      features: JSON.stringify(GRAPHQL_FEATURES),
    });
    const url = `https://x.com/i/api/graphql/${queryId}/${operation}?${params}`;
    const headers = makeHeaders(creds);

    console.log(`[twitter] GET GraphQL ${operation} (queryId: ${queryId})`);

    const req = https.get(url, withProxyOptions(url, { headers, timeout: timeoutMs }), (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        let json = null;
        try { json = body ? JSON.parse(body) : {}; } catch {}

        if (res.statusCode === 429) {
          const resetSec = Number(res.headers?.["x-rate-limit-reset"]) || null;
          const retryAfterSec = Number(res.headers?.["retry-after"]) || null;
          let retryAfterMs = null;
          if (retryAfterSec) retryAfterMs = retryAfterSec * 1000;
          else if (resetSec) retryAfterMs = Math.max(0, resetSec * 1000 - Date.now()) + 1500;
          reject(Object.assign(new Error("Rate limited"), {
            status: 429,
            retryAfterMs,
            rateLimitReset: resetSec,
          }));
          return;
        }
        if (res.statusCode === 401 || res.statusCode === 403) {
          reject(Object.assign(new Error("Authentication expired — please re-login"), { status: res.statusCode }));
          return;
        }
        if (!json) {
          reject(new Error(`JSON parse failed (${res.statusCode}): ${body.slice(0, 300)}`));
          return;
        }

        const firstError = Array.isArray(json.errors) ? json.errors[0] : null;
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg = firstError?.message || json.message || `HTTP ${res.statusCode}`;
          reject(Object.assign(new Error(`GraphQL ${operation} failed: ${msg}`), {
            status: res.statusCode,
            graphqlCode: firstError?.extensions?.code,
          }));
          return;
        }
        // 2xx with only errors and no data is still a failed query (e.g. 404-style
        // "Query not found" or GRAPHQL_VALIDATION_FAILED wrapped in 200).
        if (firstError && !json.data) {
          reject(Object.assign(new Error(`GraphQL ${operation} error: ${firstError.message || "unknown error"}`), {
            status: res.statusCode,
            graphqlCode: firstError.extensions?.code || firstError.code,
          }));
          return;
        }

        resolve(json);
      });
    });

    req.on("error", (err) => {
      console.error(`[twitter] Network error on ${operation}:`, err.message);
      reject(err);
    });
    req.on("timeout", () => {
      console.error(`[twitter] Request timeout on ${operation}`);
      req.destroy();
      reject(new Error("Request timed out"));
    });
  });
}

function postGraphQL(creds, queryId, operation, variables) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      variables,
      queryId,
    });
    const headers = {
      ...makeHeaders(creds),
      "content-length": Buffer.byteLength(body),
    };

    const url = `https://x.com/i/api/graphql/${queryId}/${operation}`;
    const req = https.request(
      url,
      withProxyOptions(url, { method: "POST", headers, timeout: 30000 }),
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          if (res.statusCode === 429) {
            reject(Object.assign(new Error("Rate limited"), { status: 429 }));
            return;
          }
          if (res.statusCode === 401 || res.statusCode === 403) {
            reject(Object.assign(new Error("Authentication expired — please re-login"), { status: res.statusCode }));
            return;
          }
          let json;
          try { json = raw ? JSON.parse(raw) : {}; }
          catch { reject(new Error(`JSON parse failed (${res.statusCode}): ${raw.slice(0, 300)}`)); return; }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(Object.assign(new Error(json?.errors?.[0]?.message || json?.message || `GraphQL mutation failed (${res.statusCode})`), {
              status: res.statusCode,
              graphqlCode: json?.errors?.[0]?.extensions?.code,
            }));
            return;
          }
          if (Array.isArray(json?.errors) && json.errors.length > 0) {
            reject(Object.assign(new Error(json.errors[0]?.message || "GraphQL mutation failed"), {
              status: 200,
              graphqlCode: json.errors[0]?.extensions?.code,
            }));
            return;
          }
          resolve(json);
        });
      }
    );

    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timed out")); });
    req.write(body);
    req.end();
  });
}

function fetchText(url, headers, maxBytes = 5 * 1024 * 1024, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, withProxyOptions(url, { headers, timeout: timeoutMs }), (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).href;
        fetchText(nextUrl, headers, maxBytes, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
        return;
      }
      let body = "";
      let bytes = 0;
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes <= maxBytes) body += chunk;
        if (bytes > maxBytes) req.destroy();
      });
      res.on("end", () => resolve(body));
      res.on("close", () => resolve(body));
    });
    req.on("error", (err) => {
      if (err.code === "ECONNRESET") resolve("");
      else reject(err);
    });
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timed out")); });
  });
}

// Parse top-level `key: value` entries of an object literal body (starting after
// the opening `{` and ending before its matching `}`). Skips nested objects and
// quoted strings so `metadata:{id:...}` is never confused with top-level `id`.
function parseTopLevelProps(body) {
  const props = {};
  let i = 0;
  const n = body.length;

  const skipWsAndCommas = () => {
    while (i < n && (/\s/.test(body[i]) || body[i] === ",")) i++;
  };

  while (i < n) {
    skipWsAndCommas();
    if (i >= n) break;

    let key = null;
    if (body[i] === '"' || body[i] === "'" || body[i] === "`") {
      const q = body[i++];
      let buf = "";
      while (i < n && body[i] !== q) {
        if (body[i] === "\\" && i + 1 < n) { buf += body[i + 1]; i += 2; }
        else { buf += body[i++]; }
      }
      i++; // closing quote
      key = buf;
    } else {
      const m = body.slice(i).match(/^[$A-Za-z_][$\w]*/);
      if (!m) { i++; continue; }
      key = m[0];
      i += m[0].length;
    }

    while (i < n && /\s/.test(body[i])) i++;
    if (body[i] !== ":") {
      while (i < n && body[i] !== ",") i++;
      continue;
    }
    i++; // ':'
    while (i < n && /\s/.test(body[i])) i++;

    if (body[i] === '"' || body[i] === "'" || body[i] === "`") {
      const q = body[i++];
      let buf = "";
      while (i < n && body[i] !== q) {
        if (body[i] === "\\" && i + 1 < n) { buf += body[i + 1]; i += 2; }
        else { buf += body[i++]; }
      }
      i++; // closing quote
      props[key] = buf;
    } else {
      // Skip a non-string value (number, boolean, null, object, array)
      let depth = 0;
      while (i < n) {
        const ch = body[i];
        if (ch === "{") depth++;
        else if (ch === "}") { if (depth === 0) break; depth--; }
        if (ch === "," && depth === 0) break;
        i++;
      }
    }
  }

  return props;
}

// Extracts every balanced `params:{...}` object literal from compiled Relay code.
function extractRelayParamsBlocks(source) {
  const out = [];
  const re = /\bparams\s*:\s*\{/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    let i = re.lastIndex;
    const start = i;
    let depth = 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        const q = ch;
        i++;
        while (i < source.length && source[i] !== q) {
          if (source[i] === "\\") i++;
          i++;
        }
        i++;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      i++;
    }
    if (depth === 0) {
      out.push(source.slice(start, i - 1));
      re.lastIndex = i;
    }
  }
  return out;
}

// Supports both legacy web client (queryId + operationName) and the x-web
// Relay persisted-query format:
//   params:{id:`<queryId>`,metadata:{...},name:`<Operation>`,operationKind:`query`,text:null}
function extractOperationQueryId(source, operation) {
  if (typeof source !== "string" || !source) return null;

  for (const block of extractRelayParamsBlocks(source)) {
    const props = parseTopLevelProps(block);
    if (props.name === operation && typeof props.id === "string" && props.id) {
      return props.id;
    }
  }

  const escaped = operation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const Q = '["\'`]';
  const patterns = [
    new RegExp(`queryId["'\`]?\\s*[:=]\\s*${Q}([^"'\`]+)${Q}[\\s\\S]{0,500}?operationName["'\`]?\\s*[:=]\\s*${Q}${escaped}${Q}`),
    new RegExp(`operationName["'\`]?\\s*[:=]\\s*${Q}${escaped}${Q}[\\s\\S]{0,500}?queryId["'\`]?\\s*[:=]\\s*${Q}([^"'\`]+)${Q}`),
    new RegExp(`${Q}${escaped}${Q}\\s*,\\s*queryId\\s*:\\s*${Q}([^"'\`]+)${Q}`),
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (match?.[1] && match[1] !== "null") return match[1];
  }
  return null;
}

// Crawl X's ESM bundles (modulepreload links, routeChunkHrefs in __INITIAL_DATA__,
// and nested ./chunk.js / assets/chunk.js imports) to find an operation's queryId.
async function discoverOperationQueryId(creds, operation, { maxFetches = 90, timeoutMs = 25000 } = {}) {
  const headers = makeHeaders(creds);
  headers.accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

  const deadline = Date.now() + timeoutMs;
  let seedUrls = [];
  for (const pageUrl of ["https://x.com/saved", "https://x.com/i/history", "https://x.com/i/bookmarks"]) {
    try {
      const html = await fetchText(pageUrl, headers, 2 * 1024 * 1024, Math.min(10000, Math.max(1000, deadline - Date.now())));
      const fromHtml = extractOperationQueryId(html, operation);
      if (fromHtml) return fromHtml;
      const urls = collectBundleUrls(html, pageUrl);
      if (urls.length > seedUrls.length) seedUrls = urls;
    } catch {}
    if (seedUrls.length) break;
  }
  if (!seedUrls.length) return null;

  const queue = [
    ...seedUrls.filter((u) => /entry-client|startup|main|ondemand/i.test(u)),
    ...seedUrls.filter((u) => !/entry-client|startup|main|ondemand/i.test(u)),
  ];
  const queued = new Set(queue);
  const visited = new Set();
  let foundId = null;

  async function worker() {
    while (!foundId && queue.length && visited.size < maxFetches && Date.now() < deadline) {
      const url = queue.shift();
      if (visited.has(url)) continue;
      visited.add(url);
      try {
        const js = await fetchText(url, { ...headers, accept: "*/*" }, 8 * 1024 * 1024, Math.min(8000, Math.max(1000, deadline - Date.now())));
        if (foundId) return;
        const found = extractOperationQueryId(js, operation);
        if (found) { foundId = found; return; }
        for (const dep of extractChunkUrlsFromJs(js, url)) {
          if (!visited.has(dep) && !queued.has(dep)) {
            queued.add(dep);
            // Prioritize startup/entry chunks, which link to the rest of the graph
            if (/startup/i.test(dep)) queue.unshift(dep);
            else queue.push(dep);
          }
        }
      } catch {}
    }
  }

  await Promise.all(Array.from({ length: 6 }, () => worker()));
  return foundId;
}

let verifiedBookmarksCache = { authToken: "", queryId: "", expiresAt: 0 };
const BOOKMARKS_CACHE_TTL_MS = 10 * 60 * 1000;

function cacheVerifiedBookmarksQueryId(authToken, queryId) {
  verifiedBookmarksCache = { authToken: authToken || "", queryId, expiresAt: Date.now() + BOOKMARKS_CACHE_TTL_MS };
}

function invalidateBookmarksQueryIdCache(queryId) {
  if (verifiedBookmarksCache.queryId === queryId) {
    verifiedBookmarksCache = { authToken: "", queryId: "", expiresAt: 0 };
  }
}

function persistBookmarksQueryId(dataDir, creds, queryId) {
  creds.queryId = queryId;
  creds.queryIds = { ...(creds.queryIds || {}), Bookmarks: queryId };
  if (!dataDir) return;
  try {
    const onDisk = readRawCredentials(dataDir);
    saveCredentials(dataDir, {
      ...creds,
      lastSyncAt: onDisk.lastSyncAt ?? creds.lastSyncAt,
      userHandle: creds.userHandle || onDisk.userHandle,
      userName: creds.userName || onDisk.userName,
      userAvatar: creds.userAvatar || onDisk.userAvatar,
      queryId,
      queryIds: { ...(creds.queryIds || {}), ...(onDisk.queryIds || {}), Bookmarks: queryId },
    });
  } catch (e) {
    console.warn("[twitter] Could not persist resolved Bookmarks queryId:", e.message);
  }
}

// Finds a Bookmarks queryId that actually returns bookmark_timeline_v2 for this
// account. Never trusts an arbitrary operation's queryId (which causes X's
// 404 {"message":"Query not found"} on /Bookmarks).
async function resolveBookmarksQueryId(creds, dataDir, {
  preferredQueryId = null,
  exclude = [],
  force = false,
  timeoutMs = 10000,
  allowDiscovery = true,
  probeRetries = 3,
  onError = null,
} = {}) {
  const excluded = new Set(exclude.filter(Boolean));

  if (!force && verifiedBookmarksCache.queryId &&
      verifiedBookmarksCache.authToken === (creds.authToken || "") &&
      verifiedBookmarksCache.expiresAt > Date.now() &&
      !excluded.has(verifiedBookmarksCache.queryId)) {
    return verifiedBookmarksCache.queryId;
  }

  const rawCandidates = [
    preferredQueryId,
    creds.queryIds?.Bookmarks,
    creds.queryId,
    ...BOOKMARKS_QUERY_ID_CANDIDATES,
  ];
  const candidates = [...new Set(rawCandidates.filter((q) => typeof q === "string" && q.length > 0))].filter((q) => !excluded.has(q));

  let lastErr = null;
  const probeCandidates = async () => {
    for (const queryId of candidates) {
      try {
        const json = await fetchGraphQL(creds, queryId, "Bookmarks", BOOKMARKS_PROBE_VARIABLES, { timeoutMs });
        if (json?.data?.bookmark_timeline_v2) {
          persistBookmarksQueryId(dataDir, creds, queryId);
          cacheVerifiedBookmarksQueryId(creds.authToken, queryId);
          return queryId;
        }
        console.warn(`[twitter] Bookmarks candidate ${queryId} returned unexpected payload shape`);
      } catch (err) {
        lastErr = err;
        console.warn(`[twitter] Bookmarks candidate ${queryId} failed (${err.status || "network"}): ${err.message}`);
        if (err.status === 429 || err.status === 401 || err.status === 403) throw err;
      }
    }
    return null;
  };

  // X's persisted-query registry can briefly return 404 "Query not found" at
  // edge nodes during a rollout. Retry the known-good candidates with a short
  // pause before falling back to bundle discovery or failing the sync.
  for (let round = 0; round < probeRetries; round++) {
    const found = await probeCandidates();
    if (found) return found;
    if (round + 1 < probeRetries && candidates.length) {
      await sleep(700 + jitter(0, 500));
    }
  }

  if (allowDiscovery) {
    try {
      const discovered = await discoverOperationQueryId(creds, "Bookmarks");
      if (discovered && !excluded.has(discovered) && !candidates.includes(discovered)) {
        const json = await fetchGraphQL(creds, discovered, "Bookmarks", BOOKMARKS_PROBE_VARIABLES, { timeoutMs });
        if (json?.data?.bookmark_timeline_v2) {
          persistBookmarksQueryId(dataDir, creds, discovered);
          cacheVerifiedBookmarksQueryId(creds.authToken, discovered);
          return discovered;
        }
      }
    } catch (err) {
      if (err.status === 429 || err.status === 401 || err.status === 403) throw err;
      lastErr = err;
      console.warn("[twitter] Bookmarks discovery fallback failed:", err.message);
    }
    // Discovery no longer declares the legacy `Bookmarks` operation in x-web,
    // so give the known candidates one more chance after the discovery window.
    const retry = await probeCandidates();
    if (retry) return retry;
  }

  if (typeof onError === "function" && lastErr) onError(lastErr);
  return null;
}

async function getOperationQueryId(creds, dataDir, operation) {
  if (operation === "Bookmarks") {
    return resolveBookmarksQueryId(creds, dataDir);
  }

  const stored =
    creds.queryIds?.[operation] ||
    (operation === "DeleteBookmark" ? creds.deleteBookmarkQueryId : null);
  if (stored) return stored;

  const discovered = await discoverOperationQueryId(creds, operation);
  if (discovered) {
    if (dataDir) {
      try {
        const onDisk = readRawCredentials(dataDir);
        saveCredentials(dataDir, {
          ...onDisk,
          ...creds,
          lastSyncAt: onDisk.lastSyncAt ?? creds.lastSyncAt,
          queryIds: { ...(onDisk.queryIds || {}), ...(creds.queryIds || {}), [operation]: discovered },
        });
      } catch {}
    }
    return discovered;
  }

  if (operation === "DeleteBookmark") return DELETE_BOOKMARK_QUERY_ID;
  return null;
}

const fetchPage = async (creds, variables, dataDir) => {
  const excluded = [];
  let lastErr = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    let probeErr = null;
    const queryId = await resolveBookmarksQueryId(creds, dataDir, {
      exclude: excluded,
      force: attempt > 0,
      probeRetries: attempt === 0 ? 3 : 2,
      onError: (err) => { probeErr = err; },
    });
    if (!queryId) {
      if (probeErr && attempt < 2) {
        await sleep(800 + jitter(0, 500));
        continue;
      }
      const detail = probeErr?.message || lastErr?.message;
      throw Object.assign(
        new Error(detail
          ? `Could not find a working Bookmarks query on X (${detail}). Please try Sync again later.`
          : "Could not find a working Bookmarks query on X. Please try Sync again later."),
        { status: probeErr?.status ?? lastErr?.status, graphqlCode: probeErr?.graphqlCode ?? lastErr?.graphqlCode }
      );
    }

    try {
      const json = await fetchGraphQL(creds, queryId, "Bookmarks", variables);
      if (!json?.data?.bookmark_timeline_v2 && json?.errors?.length) {
        throw Object.assign(new Error(json.errors[0]?.message || "Bookmarks query returned an error"), { status: 422 });
      }
      return json;
    } catch (err) {
      lastErr = err;
      if (!isRetryableQueryError(err)) throw err;
      console.warn(`[twitter] Bookmarks queryId ${queryId} failed mid-fetch — rotating candidate`);
      excluded.push(queryId);
      invalidateBookmarksQueryIdCache(queryId);
    }
  }

  throw lastErr || new Error("Bookmarks request failed");
};

// Pull a normalized { title, description, url, image } out of X's card
// binding_values (link preview). Card shapes vary (summary / summary_large_image /
// player / unified_card) — we probe common keys and return null if nothing useful.
function parseCard(tweet) {
  const card = tweet?.card?.legacy;
  if (!card) return null;

  const bindings = card.binding_values || [];
  const get = (key) => bindings.find((b) => b.key === key)?.value;
  const getString = (key) => get(key)?.string_value || null;
  const getImage = (key) => {
    const v = get(key)?.image_value;
    return v && v.url ? { url: v.url, width: v.width || 0, height: v.height || 0 } : null;
  };

  const image =
    getImage("thumbnail_image_large") ||
    getImage("thumbnail_image_original") ||
    getImage("thumbnail_image") ||
    getImage("photo_image_full_size_large") ||
    getImage("photo_image_full_size_original") ||
    getImage("summary_photo_image_large") ||
    getImage("summary_photo_image_original") ||
    null;

  const title = getString("title");
  const description = getString("description");
  const vanityUrl = getString("vanity_url");
  const cardUrl = card.url || getString("card_url");

  if (!title && !description && !image) return null;
  return { title, description, url: cardUrl, vanityUrl, image };
}

function parseTweet(tweetResult) {
  const tweet = tweetResult?.tweet ?? tweetResult;
  const legacy = tweet?.legacy;
  if (!legacy) return null;

  const tweetId = legacy.id_str ?? tweet?.rest_id;
  if (!tweetId) return null;

  // Twitter migrated user fields from `legacy.*` to `core.*` / `avatar.*` — check both
  const userResult = tweet?.core?.user_results?.result;
  const authorHandle =
    userResult?.core?.screen_name ??
    userResult?.legacy?.screen_name ??
    "";
  const authorName =
    userResult?.core?.name ??
    userResult?.legacy?.name ??
    "";
  const authorProfileImageUrl =
    userResult?.avatar?.image_url ??
    userResult?.legacy?.profile_image_url_https ??
    "";

  const mediaEntities = legacy.extended_entities?.media ?? legacy.entities?.media ?? [];
  const mediaObjects = mediaEntities.map((m) => ({
    type: m.type,
    url: m.media_url_https,
    width: m.original_info?.width ?? m.sizes?.large?.w,
    height: m.original_info?.height ?? m.sizes?.large?.h,
    videoVariants: m.video_info?.variants?.filter((v) => v.content_type === "video/mp4") ?? [],
  }));

  // Longform note tweets carry the untruncated body in note_tweet — legacy.full_text
  // is cut off at ~280 chars for these. Prefer note_tweet when present.
  const noteTweet = tweet?.note_tweet?.note_tweet_results?.result;
  const text = noteTweet?.text ?? legacy.full_text ?? "";

  // URL entities — note_tweet has its own entity_set aligned with the longform text
  const urlEntities =
    noteTweet?.entity_set?.urls ??
    legacy.entities?.urls ??
    [];
  // Longform detection: X injects a "read more" self-URL into entities when
  // full_text is truncated. If note_tweet came back, we already have the full
  // body. If not, the UI can lazy-fetch via TweetDetail to unfurl it.
  const selfUrlMarker = urlEntities.some(
    (u) => typeof u.expanded_url === "string" && u.expanded_url.includes(`/status/${tweetId}`)
  );
  const isLongForm = !!noteTweet || selfUrlMarker;
  const textIsTruncated = isLongForm && !noteTweet;

  const urls = urlEntities
    .filter(
      (u) =>
        u.expanded_url &&
        // Strip the "show more" self-URL marker so it doesn't show up as a user-facing chip
        !u.expanded_url.includes(`/status/${tweetId}`)
    )
    .map((u) => ({
      tco: u.url || "",
      expanded: u.expanded_url,
      display: u.display_url || u.expanded_url,
    }));

  // Quoted tweet — recurse through parseTweet. Wrapper handling (TweetWithVisibilityResults,
  // { tweet: … }) is done at the top of parseTweet, so passing the raw result is safe.
  const quotedResult = tweet?.quoted_status_result?.result;
  const quotedTweet = quotedResult ? parseTweet(quotedResult) : null;

  return {
    tweetId,
    text,
    url: `https://x.com/${authorHandle}/status/${tweetId}`,
    authorHandle: authorHandle ?? "",
    authorName: authorName ?? "",
    authorProfileImageUrl: authorProfileImageUrl ?? "",
    postedAt: legacy.created_at ?? "",
    mediaObjects,
    urls,
    card: parseCard(tweet),
    quotedTweet,
    isLongForm,
    textIsTruncated,
    lang: legacy.lang || "",
    conversationId: legacy.conversation_id_str || null,
    inReplyToStatusId: legacy.in_reply_to_status_id_str || null,
    inReplyToScreenName: legacy.in_reply_to_screen_name || null,
    engagement: {
      likeCount: legacy.favorite_count ?? 0,
      repostCount: legacy.retweet_count ?? 0,
      replyCount: legacy.reply_count ?? 0,
      quoteCount: legacy.quote_count ?? 0,
      bookmarkCount: legacy.bookmark_count ?? 0,
      viewCount: parseInt(tweet?.views?.count, 10) || 0,
    },
  };
}

function parseTimelineInstructions(instructions) {
  const tweets = [];
  let cursor = null;

  for (const instruction of instructions) {
    for (const entry of instruction.entries ?? []) {
      const result = entry.content?.itemContent?.tweet_results?.result;
      if (result) {
        const parsed =
          result.__typename === "TweetWithVisibilityResults"
            ? parseTweet(result.tweet)
            : parseTweet(result);
        if (parsed) tweets.push(parsed);
      }
      // Extract bottom cursor for pagination
      if (
        entry.content?.cursorType === "Bottom" ||
        entry.entryId?.startsWith("cursor-bottom")
      ) {
        cursor = entry.content?.value ?? null;
      }
    }
  }

  return { tweets, cursor };
}

function extractImages(mediaObjects) {
  const filtered = (mediaObjects || []).filter(
    (m) => (m.type === "photo" || m.type === "video" || m.type === "animated_gif") && m.url
  );
  return filtered.map((m) => {
    const entry = {
      url: m.url,
      width: m.width || 1,
      height: m.height || 1,
      type: m.type || "photo",
    };
    if ((m.type === "video" || m.type === "animated_gif") && m.videoVariants?.length) {
      const mp4s = m.videoVariants
        .filter((v) => v.url && v.url.includes(".mp4"))
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      if (mp4s.length > 0) entry.videoUrl = mp4s[0].url;
    }
    return entry;
  });
}

// Lighter shape for embedded quoted tweets — no folders, no engagement counts,
// just what the UI needs to render a compact preview.
function transformQuoted(raw) {
  if (!raw) return null;
  return {
    id: raw.tweetId,
    text: raw.text || "",
    url: raw.url || `https://x.com/${raw.authorHandle}/status/${raw.tweetId}`,
    authorHandle: raw.authorHandle || "",
    authorName: raw.authorName || "",
    authorAvatar: raw.authorProfileImageUrl || "",
    postedAt: raw.postedAt || "",
    images: extractImages(raw.mediaObjects),
    urls: raw.urls || [],
  };
}

// Transform raw tweet (from parseTweet) → app bookmark format
function transformBookmark(raw) {
  const images = extractImages(raw.mediaObjects);

  return {
    id: raw.tweetId,
    text: raw.text || "",
    url: raw.url || `https://x.com/${raw.authorHandle}/status/${raw.tweetId}`,
    authorHandle: raw.authorHandle || "",
    authorName: raw.authorName || "",
    authorAvatar: raw.authorProfileImageUrl || "",
    postedAt: raw.postedAt || "",
    images,
    mediaCount: images.length,
    likeCount: raw.engagement?.likeCount ?? 0,
    repostCount: raw.engagement?.repostCount ?? 0,
    replyCount: raw.engagement?.replyCount ?? 0,
    quoteCount: raw.engagement?.quoteCount ?? 0,
    viewCount: raw.engagement?.viewCount ?? 0,
    bookmarkCount: raw.engagement?.bookmarkCount ?? 0,
    urls: raw.urls || [],
    card: raw.card || null,
    quotedTweet: transformQuoted(raw.quotedTweet),
    isLongForm: !!raw.isLongForm,
    textIsTruncated: !!raw.textIsTruncated,
    lang: raw.lang || "",
    conversationId: raw.conversationId || null,
    inReplyTo: raw.inReplyToScreenName
      ? { screenName: raw.inReplyToScreenName, statusId: raw.inReplyToStatusId }
      : null,
    folders: [],
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min));

function readBookmarksData(dataDir) {
  const outPath = path.join(dataDir, "bookmarks-data.json");
  try {
    const data = JSON.parse(fs.readFileSync(outPath, "utf8"));
    if (Array.isArray(data)) return { bookmarks: data, folders: [] };
    return {
      bookmarks: Array.isArray(data.bookmarks) ? data.bookmarks : [],
      folders: Array.isArray(data.folders) ? data.folders : [],
    };
  } catch {
    return { bookmarks: [], folders: [] };
  }
}

async function fetchAllPages(creds, onProgress, { stopAtIds = null } = {}, dataDir) {
  let cursor = null;
  let page = 0;
  const all = [];
  let reachedKnownBookmark = false;

  while (true) {
    page++;
    const variables = {
      count: 100,
      includePromotedContent: false,
      withClientEventToken: false,
      withBirdwatchNotes: false,
      withVoice: true,
      withV2Timeline: true,
    };
    if (cursor) variables.cursor = cursor;

    onProgress({ type: "progress", message: `Fetching page ${page}…`, count: all.length });

    let json;
    let attempts = 0;
    while (attempts < 3) {
      try {
        json = await fetchPage(creds, variables, dataDir);
        break;
      } catch (err) {
        if (err.status === 429) {
          // X's GraphQL limits usually reset on a ~15 min window; blind 30s/60s
          // retries inside that window only burn quota and extend the limit.
          // Auto-retry only short burst windows; otherwise fail fast cleanly.
          const resetMs = typeof err.retryAfterMs === "number" ? err.retryAfterMs : null;
          if (resetMs !== null && resetMs > 60000) {
            const mins = Math.max(1, Math.ceil(resetMs / 60000));
            throw Object.assign(
              new Error(`X rate limit reached on page ${page} (${all.length} fetched). Resets in ~${mins} min — your library was not changed. Try again after the reset.`),
              { status: 429 }
            );
          }
          if (attempts < 2) {
            const backoff = 20000 * Math.pow(2, attempts) + jitter(0, 5000);
            const sleepMs = resetMs !== null ? Math.max(2000, resetMs) : backoff;
            onProgress({ type: "progress", message: `Rate limited — waiting ${Math.round(sleepMs / 1000)}s…`, count: all.length });
            await sleep(sleepMs);
            attempts++;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
    }

    const instructions =
      json?.data?.bookmark_timeline_v2?.timeline?.instructions ?? [];
    const { tweets, cursor: nextCursor } = parseTimelineInstructions(instructions);

    for (const tweet of tweets) {
      if (stopAtIds?.has(tweet.tweetId)) {
        reachedKnownBookmark = true;
        break;
      }
      all.push(tweet);
    }

    if (reachedKnownBookmark || !nextCursor || tweets.length === 0) break;
    cursor = nextCursor;
    await sleep(jitter(800, 2000));
  }

  return { tweets: all, reachedKnownBookmark, pages: page };
}

async function fetchFolderList(creds) {
  const json = await fetchGraphQL(creds, FOLDERS_SLICE_QUERY_ID, "BookmarkFoldersSlice", {});
  const items =
    json?.data?.viewer?.user_results?.result?.bookmark_collections_slice?.items ?? [];
  return items.map((f) => ({ id: f.id, name: f.name }));
}

async function fetchFolderTweetIds(creds, folderId, folderName, onProgress) {
  const ids = [];
  let cursor = null;
  let page = 0;

  while (true) {
    page++;
    const variables = { bookmark_collection_id: folderId, includePromotedContent: true };
    if (cursor) variables.cursor = cursor;

    onProgress({
      type: "progress",
      message: `Fetching folder "${folderName}" (page ${page})…`,
      count: ids.length,
    });

    const json = await fetchGraphQL(creds, FOLDER_TIMELINE_QUERY_ID, "BookmarkFolderTimeline", variables);
    const instructions =
      json?.data?.bookmark_collection_timeline?.timeline?.instructions ?? [];
    const { tweets, cursor: nextCursor } = parseTimelineInstructions(instructions);

    for (const t of tweets) if (t.tweetId) ids.push(t.tweetId);

    if (!nextCursor || tweets.length === 0) break;
    cursor = nextCursor;
    await sleep(jitter(700, 1800));
  }

  return ids;
}

// Attaches folder names to each bookmark in-place and returns the folder list.
// Never throws — folder endpoints rotate queryIds, so failure degrades to "no folders"
// rather than breaking the whole sync.
async function enrichWithFolders(creds, bookmarks, onProgress) {
  try {
    const folders = await fetchFolderList(creds);
    if (folders.length === 0) return [];

    const bookmarkById = new Map(bookmarks.map((b) => [b.id, b]));

    let firstFolder = true;
    for (const folder of folders) {
      // Space out folder requests so we don't burst-enumerate the whole list.
      if (!firstFolder) await sleep(jitter(2000, 5000));
      firstFolder = false;

      let tweetIds;
      try {
        tweetIds = await fetchFolderTweetIds(creds, folder.id, folder.name, onProgress);
      } catch (e) {
        onProgress({
          type: "progress",
          message: `Folder "${folder.name}" fetch failed: ${e.message}`,
          count: 0,
        });
        continue;
      }
      for (const tid of tweetIds) {
        const bm = bookmarkById.get(tid);
        if (!bm) continue;
        if (!bm.folders.includes(folder.name)) bm.folders.push(folder.name);
      }
    }

    return folders;
  } catch (e) {
    onProgress({
      type: "progress",
      message: `Folder sync skipped: ${e.message}`,
      count: 0,
    });
    return [];
  }
}

async function syncBookmarks(dataDir, onProgress, { mode = "incremental" } = {}) {
  const creds = loadCredentials(dataDir);
  if (!creds) {
    throw new Error("Not authenticated — please re-login through the app");
  }

  // Use fallback bearer if captured one is missing
  if (!creds.bearerToken) creds.bearerToken = FALLBACK_BEARER;

  const existingData = readBookmarksData(dataDir);
  const existingBookmarks = existingData.bookmarks;
  const existingIds = new Set(existingBookmarks.map((b) => String(b.id)));
  const shouldFullSync = mode === "full" || existingBookmarks.length === 0;

  const { tweets: rawTweets, reachedKnownBookmark, pages } = await fetchAllPages(
    creds,
    onProgress,
    shouldFullSync ? {} : { stopAtIds: existingIds },
    dataDir
  );
  const fetchedBookmarks = rawTweets.map(transformBookmark);

  let bookmarks;
  let folders = existingData.folders;

  if (shouldFullSync) {
    bookmarks = fetchedBookmarks;

    // Pause before switching to folder enumeration so the two phases don't look
    // like one continuous burst.
    await sleep(jitter(3000, 6000));

    // Tag bookmarks with folder names (best-effort — folders stay empty on failure)
    folders = await enrichWithFolders(creds, bookmarks, onProgress);
  } else {
    const existingById = new Map(existingBookmarks.map((b) => [String(b.id), b]));
    for (const bm of fetchedBookmarks) existingById.set(String(bm.id), bm);
    bookmarks = Array.from(existingById.values());
  }

  // Keep the existing UI's default sort semantics. Incremental boundary
  // detection does not depend on this order; it uses the X timeline order
  // before we merge and sort.
  bookmarks.sort((a, b) => new Date(b.postedAt) - new Date(a.postedAt));

  const output = { bookmarks, folders };
  const outPath = path.join(dataDir, "bookmarks-data.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(output, null, 2), "utf8");

  onProgress({
    type: "done",
    mode: shouldFullSync ? "full" : "incremental",
    total: bookmarks.length,
    added: fetchedBookmarks.length,
    pages,
    reachedKnownBookmark,
  });
}

// Fetches the full threaded conversation around `tweetId` via TweetDetail GraphQL.
// Returns an array of bookmark-shaped tweets in conversation order (ancestors first,
// focal tweet in the middle, replies after). No pagination — first page only, which
// already covers the visible thread for most tweets.
async function fetchThread(creds, tweetId) {
  if (!creds.bearerToken) creds.bearerToken = FALLBACK_BEARER;

  const variables = {
    focalTweetId: String(tweetId),
    with_rux_injections: false,
    includePromotedContent: false,
    withCommunity: true,
    withQuickPromoteEligibilityTweetFields: true,
    withBirdwatchNotes: true,
    withVoice: true,
    withV2Timeline: true,
  };

  const json = await fetchGraphQL(creds, TWEET_DETAIL_QUERY_ID, "TweetDetail", variables);
  const instructions =
    json?.data?.threaded_conversation_with_injections_v2?.instructions ?? [];

  const tweets = [];
  const seen = new Set();
  const push = (result) => {
    const parsed = parseTweet(result);
    if (!parsed || seen.has(parsed.tweetId)) return;
    seen.add(parsed.tweetId);
    tweets.push(transformBookmark(parsed));
  };

  for (const instruction of instructions) {
    if (instruction.type !== "TimelineAddEntries") continue;
    for (const entry of instruction.entries ?? []) {
      const direct = entry.content?.itemContent?.tweet_results?.result;
      if (direct) { push(direct); continue; }
      // Module-style entries (conversationthread-<id>) wrap multiple reply tweets
      const items = entry.content?.items;
      if (Array.isArray(items)) {
        for (const it of items) {
          const r = it.item?.itemContent?.tweet_results?.result;
          if (r) push(r);
        }
      }
    }
  }

  return tweets;
}

function buildDeleteBookmarkCandidates(creds) {
  const candidates = [];
  const push = (queryId, operation) => {
    if (!queryId || typeof queryId !== "string") return;
    candidates.push({ queryId, operation });
  };

  if (creds.queryIds?.BookmarkDelete) push(creds.queryIds.BookmarkDelete, "BookmarkDelete");
  if (creds.queryIds?.DeleteBookmark) push(creds.queryIds.DeleteBookmark, "DeleteBookmark");

  if (creds.deleteBookmarkQueryId) {
    if (creds.deleteBookmarkOperation === "BookmarkDelete" || creds.deleteBookmarkOperation === "DeleteBookmark") {
      push(creds.deleteBookmarkQueryId, creds.deleteBookmarkOperation);
    } else {
      // Unknown captured delete queryId — try modern variable shape, then legacy
      push(creds.deleteBookmarkQueryId, creds.deleteBookmarkQueryId === DELETE_BOOKMARK_QUERY_ID ? "DeleteBookmark" : "BookmarkDelete");
      push(creds.deleteBookmarkQueryId, creds.deleteBookmarkQueryId === DELETE_BOOKMARK_QUERY_ID ? "BookmarkDelete" : "DeleteBookmark");
    }
  }

  push(BOOKMARK_DELETE_QUERY_ID, "BookmarkDelete");
  push(DELETE_BOOKMARK_QUERY_ID, "DeleteBookmark");

  const seen = new Set();
  return candidates.filter((c) => {
    const key = `${c.operation}:${c.queryId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function removeBookmark(dataDir, tweetId) {
  const creds = loadCredentials(dataDir);
  if (!creds) {
    throw Object.assign(new Error("Not authenticated — please re-login through the app"), { status: 401 });
  }
  if (!creds.bearerToken) creds.bearerToken = FALLBACK_BEARER;

  const candidates = buildDeleteBookmarkCandidates(creds);
  let lastErr = null;

  for (const candidate of candidates) {
    try {
      const json = await postGraphQL(
        creds,
        candidate.queryId,
        candidate.operation,
        variablesForDeleteOperation(candidate.operation, tweetId)
      );

      // Persist the working mutation queryId + operation name for next time
      try {
        const onDisk = readRawCredentials(dataDir);
        saveCredentials(dataDir, {
          ...onDisk,
          deleteBookmarkQueryId: candidate.queryId,
          deleteBookmarkOperation: candidate.operation,
          queryIds: { ...(onDisk.queryIds || {}), [candidate.operation]: candidate.queryId },
        });
      } catch {}

      return json;
    } catch (err) {
      lastErr = err;
      if (!isRetryableQueryError(err)) throw err;
      console.warn(`[twitter] Delete mutation ${candidate.operation} (${candidate.queryId}) failed — trying fallback`);
    }
  }

  throw lastErr || new Error("Could not find a working X bookmark delete mutation.");
}

// X retired REST v1.1 verify_credentials.json (404 code 34). The current x-web
// Relay client fetches the signed-in user via `viewerQuery` with its Relay
// providedVariables flag. Verified live; never throws and never returns null
// fields (so callers merging into credentials can't clobber saved user info).
const VIEWER_QUERY_ID = "sUuqkmiut_Gy0VhiipdyZw";
const VIEWER_PV_VARIABLE = "__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider";

function getJsonSimple(url, headers, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, withProxyOptions(url, { headers, timeout: timeoutMs }), (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        let json = null;
        try { json = body ? JSON.parse(body) : null; } catch {}
        if (res.statusCode < 200 || res.statusCode >= 300 || !json) {
          reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
          return;
        }
        resolve(json);
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timed out")); });
  });
}

async function fetchUserInfo(creds) {
  const headers = makeHeaders(creds);

  const viewerCandidates = [...new Set([creds?.queryIds?.viewerQuery, VIEWER_QUERY_ID].filter(Boolean))];
  for (const qid of viewerCandidates) {
    try {
      const vars = { [VIEWER_PV_VARIABLE]: true };
      const url = `https://x.com/i/api/graphql/${qid}/viewerQuery?variables=${encodeURIComponent(JSON.stringify(vars))}`;
      const json = await getJsonSimple(url, headers, 8000);
      const result = json?.data?.viewer?.user_results?.result;
      const userHandle = result?.core?.screen_name || result?.legacy?.screen_name || "";
      if (userHandle) {
        const userName = result?.core?.name || result?.legacy?.name || userHandle;
        const avatarRaw = result?.avatar?.image_url || result?.legacy?.profile_image_url_https || null;
        return {
          userHandle,
          userName,
          userAvatar: avatarRaw ? avatarRaw.replace("_normal", "_bigger") : null,
        };
      }
    } catch {}
  }

  // Legacy fallback (harmless fast no-op if X keeps returning 404 code 34)
  try {
    const d = await getJsonSimple("https://x.com/i/api/1.1/account/verify_credentials.json", headers, 6000);
    if (d && d.screen_name) {
      return {
        userHandle: d.screen_name,
        userName: d.name || d.screen_name,
        userAvatar: d.profile_image_url_https ? d.profile_image_url_https.replace("_normal", "_bigger") : null,
      };
    }
  } catch {}

  return {};
}

module.exports = {
  syncBookmarks,
  fetchUserInfo,
  fetchThread,
  removeBookmark,
  FALLBACK_BEARER,
  makeHeaders,
  // Exported for login resolution and unit tests
  fetchGraphQL,
  postGraphQL,
  fetchPage,
  fetchAllPages,
  fetchText,
  parseTweet,
  parseTimelineInstructions,
  transformBookmark,
  extractOperationQueryId,
  discoverOperationQueryId,
  getOperationQueryId,
  resolveBookmarksQueryId,
  isRetryableQueryError,
  buildDeleteBookmarkCandidates,
  BOOKMARKS_QUERY_ID_CANDIDATES,
};
