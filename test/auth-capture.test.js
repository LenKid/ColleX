// Unit tests for src/auth-capture.js — pure interceptor helpers (no Electron, no network).
const assert = require("assert");
const {
  GRAPHQL_URL_PATTERNS,
  isXHost,
  parseGraphQlRequestUrl,
  isGraphQlUrl,
  extractTokensFromHeaders,
  extractCookieValue,
  mergeCapturedTokens,
  isBookmarksOperation,
  isDeleteBookmarkOperation,
  variablesForDeleteOperation,
  collectBundleUrls,
  extractChunkUrlsFromJs,
} = require("../src/auth-capture");

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("parseGraphQlRequestUrl handles x.com/i/api, api.x.com/graphql and api.x.com/i/api", () => {
  assert.deepStrictEqual(
    parseGraphQlRequestUrl("https://x.com/i/api/graphql/-o3LMml9J5Q8INq3-2dxlw/Bookmarks?variables=%7B%7D"),
    { queryId: "-o3LMml9J5Q8INq3-2dxlw", operation: "Bookmarks" }
  );
  assert.deepStrictEqual(
    parseGraphQlRequestUrl("https://api.x.com/graphql/Bi7A2IU0dEvgBEs0KR_hzQ/bookmarkSearchQuery?variables=%7B%7D"),
    { queryId: "Bi7A2IU0dEvgBEs0KR_hzQ", operation: "bookmarkSearchQuery" }
  );
  assert.deepStrictEqual(
    parseGraphQlRequestUrl("https://api.x.com/i/api/graphql/jTTS9lZmxUq-eYwmY8pHiA/BookmarkDelete"),
    { queryId: "jTTS9lZmxUq-eYwmY8pHiA", operation: "BookmarkDelete" }
  );
  assert.deepStrictEqual(
    parseGraphQlRequestUrl("https://twitter.com/i/api/graphql/abc123XYZ/UserByScreenName"),
    { queryId: "abc123XYZ", operation: "UserByScreenName" }
  );
  assert.ok(isGraphQlUrl("https://api.x.com/graphql/abc/Viewer"));
  assert.ok(GRAPHQL_URL_PATTERNS.some((p) => p.includes("api.x.com/graphql")));
  assert.ok(GRAPHQL_URL_PATTERNS.some((p) => p.includes("x.com/i/api/graphql")));
});

test("parseGraphQlRequestUrl rejects non-GraphQL and non-X hosts", () => {
  assert.strictEqual(parseGraphQlRequestUrl("https://x.com/i/api/1.1/account/verify_credentials.json"), null);
  assert.strictEqual(parseGraphQlRequestUrl("https://evilx.com/i/api/graphql/qid/Bookmarks"), null);
  assert.strictEqual(parseGraphQlRequestUrl("https://x.com.evil.example/i/api/graphql/qid/Bookmarks"), null);
  assert.strictEqual(parseGraphQlRequestUrl("https://notx.com/i/api/graphql/qid/Bookmarks"), null);
  assert.strictEqual(parseGraphQlRequestUrl("https://abs.twimg.com/x-web/x-web/entry.js"), null);
  assert.strictEqual(parseGraphQlRequestUrl("not a url"), null);
  assert.strictEqual(parseGraphQlRequestUrl(""), null);
  assert.strictEqual(parseGraphQlRequestUrl(null), null);
  assert.strictEqual(isXHost("x.com"), true);
  assert.strictEqual(isXHost("api.x.com"), true);
  assert.strictEqual(isXHost("evilx.com"), false);
});

test("extractTokensFromHeaders handles mixed-case headers, Bearer prefix and cookies", () => {
  const t1 = extractTokensFromHeaders({
    Authorization: "Bearer AAAA%3Dtoken",
    "X-Csrf-Token": "ct0-header",
    Cookie: "guest_id=v1%3A123; auth_token=auth-xyz-789; ct0=ct0-cookie; twid=u%3D1",
  });
  assert.deepStrictEqual(t1, {
    bearerToken: "AAAA%3Dtoken",
    ct0: "ct0-header",
    authToken: "auth-xyz-789",
  });

  // Lowercase + no Cookie header (Chromium may strip Cookie in onBeforeSendHeaders)
  const t2 = extractTokensFromHeaders({
    authorization: "Bearer abc",
    "x-csrf-token": "tok-ct0",
  });
  assert.deepStrictEqual(t2, { bearerToken: "abc", ct0: "tok-ct0", authToken: "" });

  // ct0 can fall back to cookie value when header missing
  const t3 = extractTokensFromHeaders({ cookie: "auth_token=a1; ct0=c_from_cookie" });
  assert.strictEqual(t3.ct0, "c_from_cookie");
  assert.strictEqual(t3.authToken, "a1");

  // Never throws on missing input
  assert.deepStrictEqual(extractTokensFromHeaders(undefined), { bearerToken: "", ct0: "", authToken: "" });
  assert.deepStrictEqual(extractTokensFromHeaders({}), { bearerToken: "", ct0: "", authToken: "" });
  assert.strictEqual(extractCookieValue("a=1; auth_token=xyz; b=2", "auth_token"), "xyz");
  assert.strictEqual(extractCookieValue("author=bad; x_auth_token=nope", "auth_token"), "");
});

test("mergeCapturedTokens never overwrites non-empty values with empty ones", () => {
  const prev = { bearerToken: "b1", ct0: "c1", authToken: "a1" };
  assert.deepStrictEqual(
    mergeCapturedTokens(prev, { bearerToken: "", ct0: undefined, authToken: "" }),
    prev
  );
  assert.deepStrictEqual(
    mergeCapturedTokens(prev, { bearerToken: "b2" }),
    { bearerToken: "b2", ct0: "c1", authToken: "a1" }
  );
});

test("operation matchers only treat real Bookmarks / delete ops as their queryIds", () => {
  assert.strictEqual(isBookmarksOperation("Bookmarks"), true);
  assert.strictEqual(isBookmarksOperation("bookmarkSearchQuery"), false);
  assert.strictEqual(isBookmarksOperation("bookmarkFolderPagesQuery"), false);
  assert.strictEqual(isBookmarksOperation("BookmarksAll"), false);

  assert.strictEqual(isDeleteBookmarkOperation("BookmarkDelete"), true);
  assert.strictEqual(isDeleteBookmarkOperation("DeleteBookmark"), true);
  assert.strictEqual(isDeleteBookmarkOperation("BookmarkAdd"), false);

  assert.deepStrictEqual(variablesForDeleteOperation("BookmarkDelete", "123456"), { tweetId: "123456" });
  assert.deepStrictEqual(variablesForDeleteOperation("DeleteBookmark", 123456), { tweet_id: "123456" });
});

test("collectBundleUrls finds script src, modulepreload (any order), and routeChunkHrefs", () => {
  const html = `
    <!DOCTYPE html><html><head>
    <link rel="modulepreload" href="https://abs.twimg.com/x-web/x-web/entry-client-abc.js">
    <link href="https://abs.twimg.com/x-web/x-web/styles.css" rel="stylesheet">
    <link rel="preload" as="script" href="https://abs.twimg.com/x-web/x-web/assets/preload-only.js">
    <script defer nonce="x" src="https://abs.twimg.com/responsive-web/client-web/main.123.js"></script>
    </head><body>
    <script nonce="y">window.__INITIAL_DATA__={"routeChunkHrefs":["https://abs.twimg.com/x-web/x-web/assets/r1.js","https://abs.twimg.com/x-web/x-web/assets/r2.js","https://abs.twimg.com/x-web/x-web/assets/r1.js"]};</script>
    </body></html>
  `;
  const urls = collectBundleUrls(html);
  assert.ok(urls.includes("https://abs.twimg.com/x-web/x-web/entry-client-abc.js"));
  assert.ok(urls.includes("https://abs.twimg.com/x-web/x-web/assets/r1.js"));
  assert.ok(urls.includes("https://abs.twimg.com/x-web/x-web/assets/r2.js"));
  assert.ok(urls.includes("https://abs.twimg.com/responsive-web/client-web/main.123.js"));
  assert.ok(!urls.some((u) => u.endsWith(".css")));
  // Deduplicated
  assert.strictEqual(urls.filter((u) => u.endsWith("/r1.js")).length, 1);
});

test("extractChunkUrlsFromJs resolves Vite relative imports and mapDeps assets", () => {
  const entryUrl = "https://abs.twimg.com/x-web/x-web/entry-client-abc.js";
  const entryJs = `
    const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/c1.js","assets/c2.js"])))=>i.map(i=>d[i]);
    import{a}from"./assets/startup-vendor-xyz.js";
  `;
  const u1 = extractChunkUrlsFromJs(entryJs, entryUrl);
  assert.ok(u1.includes("https://abs.twimg.com/x-web/x-web/assets/startup-vendor-xyz.js"));
  assert.ok(u1.includes("https://abs.twimg.com/x-web/x-web/assets/c1.js"));

  const startupUrl = "https://abs.twimg.com/x-web/x-web/assets/startup-dynamic-123.js";
  const startupJs = `W(()=>import(\`./c2a8b5222cdd5.js\`),__vite__mapDeps([1]))`;
  const u2 = extractChunkUrlsFromJs(startupJs, startupUrl);
  assert.ok(u2.includes("https://abs.twimg.com/x-web/x-web/assets/c2a8b5222cdd5.js"));
});

async function main() {
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log("  ✓", name);
      passed++;
    } catch (e) {
      console.error("  ✗", name);
      console.error("    ", e.stack || e.message);
      failed++;
    }
  }
  console.log("");
  console.log(`Auth capture tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
