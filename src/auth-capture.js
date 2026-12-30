// Pure helpers for capturing X auth tokens and operation queryIds during login.
// Kept free of Electron imports so they can be unit-tested with plain Node.

const GRAPHQL_URL_PATTERNS = [
  "*://x.com/i/api/graphql/*",
  "*://x.com/graphql/*",
  "*://api.x.com/i/api/graphql/*",
  "*://api.x.com/graphql/*",
  "*://twitter.com/i/api/graphql/*",
  "*://twitter.com/graphql/*",
  "*://api.twitter.com/i/api/graphql/*",
  "*://api.twitter.com/graphql/*",
];

function isXHost(hostname) {
  if (!hostname) return false;
  const h = String(hostname).toLowerCase();
  return (
    h === "x.com" ||
    h.endsWith(".x.com") ||
    h === "twitter.com" ||
    h.endsWith(".twitter.com")
  );
}

// Extract { queryId, operation } from any X GraphQL endpoint URL:
//   https://x.com/i/api/graphql/<queryId>/<operation>?variables=...
//   https://api.x.com/graphql/<queryId>/<operation>
function parseGraphQlRequestUrl(url) {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url);
    if (!isXHost(u.hostname)) return null;
    const m = u.pathname.match(/\/graphql\/([^/?]+)\/([^/?]+)\/?$/);
    if (!m) return null;
    const queryId = decodeURIComponent(m[1]);
    const operation = decodeURIComponent(m[2]);
    if (!queryId || !operation) return null;
    return { queryId, operation };
  } catch {
    return null;
  }
}

function isGraphQlUrl(url) {
  return parseGraphQlRequestUrl(url) !== null;
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      const val = headers[key];
      if (Array.isArray(val)) return val.join("; ");
      return val == null ? "" : String(val);
    }
  }
  return "";
}

function extractCookieValue(cookieHeader, name) {
  if (!cookieHeader || typeof cookieHeader !== "string") return "";
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return "";
}

// Extract bearerToken, ct0, authToken from request headers (never throws).
// Note: Chromium may omit `Cookie` from webRequest headers; callers should
// supplement missing authToken/ct0 from session.cookies.
function extractTokensFromHeaders(headers) {
  const authRaw = getHeaderCaseInsensitive(headers, "authorization").trim();
  const bearerToken = authRaw.replace(/^Bearer\s+/i, "").trim();
  let ct0 = getHeaderCaseInsensitive(headers, "x-csrf-token").trim();
  const cookieHeader = getHeaderCaseInsensitive(headers, "cookie");
  const authToken = extractCookieValue(cookieHeader, "auth_token");
  if (!ct0) ct0 = extractCookieValue(cookieHeader, "ct0");
  return { bearerToken, ct0, authToken };
}

// Merge token fragments — never overwrite a non-empty value with an empty one.
function mergeCapturedTokens(prev = {}, next = {}) {
  return {
    bearerToken: next.bearerToken || prev.bearerToken || "",
    ct0: next.ct0 || prev.ct0 || "",
    authToken: next.authToken || prev.authToken || "",
  };
}

const BOOKMARKS_OPERATION = "Bookmarks";

function isBookmarksOperation(operation) {
  return operation === BOOKMARKS_OPERATION;
}

function isDeleteBookmarkOperation(operation) {
  return operation === "BookmarkDelete" || operation === "DeleteBookmark";
}

// New Relay BookmarkDelete uses `tweetId`; legacy DeleteBookmark uses `tweet_id`.
function variablesForDeleteOperation(operation, tweetId) {
  const id = String(tweetId);
  if (operation === "BookmarkDelete") return { tweetId: id };
  return { tweet_id: id };
}

// Extract static bundle URLs from an X HTML document:
//  - classic <script src="...js">
//  - ESM <link rel="modulepreload" href="...js"> (any attribute order)
//  - window.__INITIAL_DATA__ routeChunkHrefs and any absolute abs.twimg.com *.js URLs
function collectBundleUrls(html, baseUrl = "https://x.com/") {
  if (typeof html !== "string" || !html) return [];
  const found = new Set();
  const add = (raw) => {
    if (!raw || typeof raw !== "string") return;
    try {
      const u = new URL(raw, baseUrl);
      if (!u.pathname.endsWith(".js")) return;
      found.add(u.href);
    } catch {}
  };

  for (const m of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = m[0].match(/\bsrc\s*=\s*["']([^"']+)["']/i) || m[0].match(/\bsrc\s*=\s*([^\s>]+)/i);
    if (src?.[1]) add(src[1]);
  }

  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\brel\s*=\s*["'][^"']*modulepreload[^"']*["']/i.test(tag)) continue;
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i) || tag.match(/\bhref\s*=\s*([^\s>]+)/i);
    if (href?.[1]) add(href[1]);
  }

  const unescaped = html.replace(/\\\//g, "/");
  for (const m of unescaped.matchAll(/https:\/\/abs\.twimg\.com\/[^\s"'`<>\\]+\.js/g)) {
    add(m[0]);
  }

  return [...found];
}

// Extract dynamically imported / preloaded JS chunk URLs from a Vite/Rollup ESM chunk.
function extractChunkUrlsFromJs(source, scriptUrl) {
  if (typeof source !== "string" || !scriptUrl) return [];
  const out = new Set();
  let base;
  try {
    base = new URL(scriptUrl).origin + "/";
    const marker = "/x-web/x-web/";
    const idx = scriptUrl.indexOf(marker);
    if (idx >= 0) base = scriptUrl.slice(0, idx + marker.length);
  } catch {
    return [];
  }

  const add = (spec, isRelative) => {
    if (!spec || typeof spec !== "string") return;
    if (!spec.endsWith(".js")) return;
    if (spec.startsWith("http://") || spec.startsWith("https://") || spec.startsWith("//")) return;
    try {
      const u = isRelative ? new URL(spec, scriptUrl) : new URL(spec, base);
      out.add(u.href);
    } catch {}
  };

  // Relative module specifiers: from"./x.js", from"./assets/x.js", import("./x.js")
  for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)["'`](\.[^"'`]+\.js)["'`]/g)) {
    add(m[1], true);
  }

  // Vite dep-map style entries: "assets/<hash>.js"
  for (const m of source.matchAll(/["'`](assets\/[a-zA-Z0-9_./-]+\.js)["'`]/g)) {
    add(m[1], false);
  }

  return [...out];
}

module.exports = {
  GRAPHQL_URL_PATTERNS,
  isXHost,
  parseGraphQlRequestUrl,
  isGraphQlUrl,
  getHeaderCaseInsensitive,
  extractCookieValue,
  extractTokensFromHeaders,
  mergeCapturedTokens,
  BOOKMARKS_OPERATION,
  isBookmarksOperation,
  isDeleteBookmarkOperation,
  variablesForDeleteOperation,
  collectBundleUrls,
  extractChunkUrlsFromJs,
};
