// Offline unit tests for src/twitter.js — all HTTPS traffic is mocked locally.
// Run: node test/twitter.test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { mockHttps } = require("./helpers/http-mock");
const { saveCredentials, loadCredentials } = require("../src/credentials");
const tw = require("../src/twitter");

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const GRAPHQL_RE = /\/i\/api\/graphql\/([^/?]+)\/([^?]+)/;

function makeCreds(overrides = {}) {
  return {
    bearerToken: "test-bearer",
    ct0: "test-ct0",
    authToken: "auth-" + Math.random().toString(36).slice(2), // unique per test -> isolates module queryId cache
    queryId: "stale-qid",
    ...overrides,
  };
}

const createdTempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-tw-"));
  createdTempDirs.push(dir);
  return dir;
}

function makeTweetResult(id, text = `tweet ${id}`) {
  return {
    __typename: "Tweet",
    rest_id: String(id),
    core: {
      user_results: {
        result: {
          core: { screen_name: "author" + id, name: "Author " + id },
          avatar: { image_url: "https://pbs.twimg.com/profile_images/a_normal.jpg" },
        },
      },
    },
    legacy: {
      id_str: String(id),
      full_text: text,
      created_at: "Sun Dec 28 10:00:00 +0000 2026",
      favorite_count: 12,
      retweet_count: 3,
      reply_count: 1,
      lang: "en",
    },
    views: { count: "500" },
  };
}

function bookmarksPayload(tweets, cursor = null) {
  const entries = tweets.map((t) => ({
    entryId: `tweet-${t.rest_id}`,
    content: { itemContent: { tweet_results: { result: t } } },
  }));
  if (cursor) {
    entries.push({
      entryId: `cursor-bottom-${cursor}`,
      content: { cursorType: "Bottom", value: cursor },
    });
  }
  return {
    data: {
      bookmark_timeline_v2: {
        timeline: { instructions: [{ type: "TimelineAddEntries", entries }] },
      },
    },
  };
}

// Helper: handler that fails all Bookmarks queries with 404 and serves empty HTML for discovery pages
function allBookmarks404Handler(extra = {}) {
  return (call) => {
    if (extra.html && call.url.includes("x.com/") && !GRAPHQL_RE.test(call.url) && !call.url.includes("verify_credentials")) {
      return { status: 200, body: extra.html };
    }
    const m = call.url.match(GRAPHQL_RE);
    if (m && m[2] === "Bookmarks") {
      return { status: 404, json: { message: "Query not found" } };
    }
    if (call.url.includes("x.com/saved") || call.url.includes("x.com/i/history") || call.url.includes("x.com/i/bookmarks")) {
      return { status: 200, body: "<html><head></head><body></body></html>" };
    }
    if (call.url.includes("verify_credentials")) {
      return { status: 200, json: { screen_name: "tester", name: "Tester" } };
    }
    return { status: 404, json: { message: "Query not found" } };
  };
}

// --- makeHeaders ---

test("makeHeaders formats Bearer token, ct0 cookie and macOS UA", () => {
  const h = tw.makeHeaders({ bearerToken: "abc", ct0: "csrf", authToken: "auth" });
  assert.strictEqual(h.authorization, "Bearer abc");
  assert.strictEqual(h["x-csrf-token"], "csrf");
  assert.ok(h.cookie.includes("auth_token=auth"));
  assert.ok(h.cookie.includes("ct0=csrf"));
  assert.ok(h["user-agent"].includes("Macintosh"));

  const h2 = tw.makeHeaders({ bearerToken: "Bearer already", ct0: "c", authToken: "a" });
  assert.strictEqual(h2.authorization, "Bearer already");
  const h3 = tw.makeHeaders({ bearerToken: "", ct0: "c", authToken: "a" });
  assert.strictEqual(h3.authorization, `Bearer ${tw.FALLBACK_BEARER}`);
});

// --- extractOperationQueryId (Relay x-web + legacy formats) ---

test("extractOperationQueryId finds Relay params with backticks and quotes", () => {
  const relay1 = 'const q={params:{id:`-o3LMml9J5Q8INq3-2dxlw`,metadata:{features:[]},name:`Bookmarks`,operationKind:`query`,text:null}}';
  assert.strictEqual(tw.extractOperationQueryId(relay1, "Bookmarks"), "-o3LMml9J5Q8INq3-2dxlw");

  const relay2 = 'params: { operationKind: "mutation", name: "BookmarkDelete", metadata: { id: "nested-not-id" }, id: "jTTS9lZmxUq-eYwmY8pHiA" }';
  assert.strictEqual(tw.extractOperationQueryId(relay2, "BookmarkDelete"), "jTTS9lZmxUq-eYwmY8pHiA");

  // Must match exact operation name, not prefix (Bookmarks vs BookmarksAll / bookmarkSearchQuery)
  const exact = 'params:{id:`wrongOne`,name:`BookmarksAll`,operationKind:`query`};params:{id:`rightOne`,name:`Bookmarks`,operationKind:`query`}';
  assert.strictEqual(tw.extractOperationQueryId(exact, "Bookmarks"), "rightOne");
});

test("extractOperationQueryId supports legacy webpack formats and null-safe fallback", () => {
  assert.strictEqual(
    tw.extractOperationQueryId('{queryId:"leg1",operationName:"Bookmarks"}', "Bookmarks"),
    "leg1"
  );
  assert.strictEqual(
    tw.extractOperationQueryId('{operationName:"Bookmarks",queryId:"leg2"}', "Bookmarks"),
    "leg2"
  );
  assert.strictEqual(tw.extractOperationQueryId('params:{id:null,name:`Bookmarks`}', "Bookmarks"), null);
  assert.strictEqual(tw.extractOperationQueryId("", "Bookmarks"), null);
  assert.strictEqual(tw.extractOperationQueryId("no match here", "Bookmarks"), null);
});

// --- discoverOperationQueryId over ESM modulepreload + nested chunks ---

test("discoverOperationQueryId crawls modulepreload -> startup -> lazy Relay chunks (zero <script src>)", async () => {
  const entryUrl = "https://abs.twimg.com/x-web/x-web/entry-client-111.js";
  const startupUrl = "https://abs.twimg.com/x-web/x-web/assets/startup-222.js";
  const lazyUrl = "https://abs.twimg.com/x-web/x-web/assets/c333.js";

  const mock = mockHttps((call) => {
    if (call.url.includes("x.com/saved")) {
      return {
        status: 200,
        body: `<html><head><link rel="modulepreload" href="${entryUrl}"></head><body><script>window.__INITIAL_DATA__={"routeChunkHrefs":[]}</script></body></html>`,
      };
    }
    if (call.url === entryUrl) {
      return { status: 200, body: `import{s}from"./assets/startup-222.js";console.log(s);` };
    }
    if (call.url === startupUrl) {
      return { status: 200, body: 'const load=()=>import(`./c333.js`);' };
    }
    if (call.url === lazyUrl) {
      return { status: 200, body: 'export const op={params:{id:`relayBookmarksQID99`,metadata:{},name:`Bookmarks`,operationKind:`query`,text:null}};' };
    }
    return { status: 404, body: "" };
  });

  try {
    const id = await tw.discoverOperationQueryId(makeCreds(), "Bookmarks", { maxFetches: 20, timeoutMs: 10000 });
    assert.strictEqual(id, "relayBookmarksQID99");
  } finally {
    mock.restore();
  }
});

// --- fetchGraphQL strict status / GraphQL error handling ---

test("fetchGraphQL resolves on valid 200 data", async () => {
  const mock = mockHttps(() => ({ status: 200, json: bookmarksPayload([makeTweetResult("1")]) }));
  try {
    const res = await tw.fetchGraphQL(makeCreds(), "qid1", "Bookmarks", { count: 1 });
    assert.ok(res.data.bookmark_timeline_v2);
  } finally {
    mock.restore();
  }
});

test("fetchGraphQL rejects 404 {'message':'Query not found'} with status 404 instead of resolving empty", async () => {
  const mock = mockHttps(() => ({ status: 404, json: { message: "Query not found" } }));
  try {
    await assert.rejects(
      tw.fetchGraphQL(makeCreds(), "badQid", "Bookmarks", { count: 1 }),
      (err) => {
        assert.strictEqual(err.status, 404);
        assert.ok(/Query not found/.test(err.message));
        return true;
      }
    );
  } finally {
    mock.restore();
  }
});

test("fetchGraphQL rejects 401/403 with status preserved, and 429 as rate limit", async () => {
  for (const status of [401, 403, 429]) {
    const mock = mockHttps(() => ({ status, json: { errors: [{ message: "err" }] } }));
    try {
      await assert.rejects(
        tw.fetchGraphQL(makeCreds(), "q", "Bookmarks", {}),
        (err) => err.status === status
      );
    } finally {
      mock.restore();
    }
  }
});

test("fetchGraphQL rejects 2xx responses that carry only GraphQL errors and no data", async () => {
  const mock = mockHttps(() => ({
    status: 200,
    json: { errors: [{ message: "Query not found", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] },
  }));
  try {
    await assert.rejects(
      tw.fetchGraphQL(makeCreds(), "q", "Bookmarks", {}),
      (err) => err.graphqlCode === "GRAPHQL_VALIDATION_FAILED" && /Query not found/.test(err.message)
    );
  } finally {
    mock.restore();
  }
});

test("fetchGraphQL tolerates partial data with non-fatal field errors (e.g. folder permissions)", async () => {
  const mock = mockHttps(() => ({
    status: 200,
    json: { data: { viewer: { user_results: { result: {} } } }, errors: [{ message: "not authorized", code: 37 }] },
  }));
  try {
    const res = await tw.fetchGraphQL(makeCreds(), "q", "BookmarkFoldersSlice", {});
    assert.ok(res.data.viewer);
  } finally {
    mock.restore();
  }
});

test("fetchGraphQL rejects invalid JSON instead of resolving", async () => {
  const mock = mockHttps(() => ({ status: 502, body: "<html>Bad Gateway</html>" }));
  try {
    await assert.rejects(tw.fetchGraphQL(makeCreds(), "q", "Bookmarks", {}));
  } finally {
    mock.restore();
  }
});

// --- resolveBookmarksQueryId / fetchPage queryId rotation ---

test("resolveBookmarksQueryId skips broken stored queryId, verifies candidate and persists without clobbering disk fields", async () => {
  const dir = makeTempDir();
  const creds = makeCreds({ queryId: "stale-non-bookmarks-qid", authToken: "auth-resolve-persist" });
  const onDiskBefore = {
    ...creds,
    lastSyncAt: "2026-12-28T01:02:03.000Z",
    userHandle: "KenixFleur",
    queryIds: { BookmarkDelete: "keep-delete-qid" },
  };
  saveCredentials(dir, onDiskBefore);

  const goodQid = tw.BOOKMARKS_QUERY_ID_CANDIDATES[0];
  const mock = mockHttps((call) => {
    const m = call.url.match(GRAPHQL_RE);
    if (m && m[2] === "Bookmarks") {
      if (m[1] === goodQid) return { status: 200, json: bookmarksPayload([makeTweetResult("11")]) };
      return { status: 404, json: { message: "Query not found" } };
    }
    return { status: 404, json: { message: "Query not found" } };
  });

  try {
    const resolved = await tw.resolveBookmarksQueryId(creds, dir, { allowDiscovery: false });
    assert.strictEqual(resolved, goodQid);
    assert.strictEqual(creds.queryId, goodQid);

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
    assert.strictEqual(onDisk.queryId, goodQid);
    assert.strictEqual(onDisk.queryIds.Bookmarks, goodQid);
    assert.strictEqual(onDisk.queryIds.BookmarkDelete, "keep-delete-qid", "other queryIds preserved");
    assert.strictEqual(onDisk.lastSyncAt, "2026-12-28T01:02:03.000Z", "lastSyncAt not clobbered");
    assert.strictEqual(onDisk.userHandle, "KenixFleur", "userHandle preserved");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchPage rotates queryId when a previously working queryId starts returning 404", async () => {
  const dir = makeTempDir();
  const workingQid = tw.BOOKMARKS_QUERY_ID_CANDIDATES[0];
  const creds = makeCreds({ queryId: "expiringQid", queryIds: { Bookmarks: "expiringQid" }, authToken: "auth-rotate-mid" });

  // Prime the cache with expiringQid (it works for probe #1), then make expiringQid fail on real page fetch
  let expiringWorks = true;
  const mock = mockHttps((call) => {
    const m = call.url.match(GRAPHQL_RE);
    if (m && m[2] === "Bookmarks") {
      if (m[1] === workingQid) return { status: 200, json: bookmarksPayload([makeTweetResult("77")]) };
      if (m[1] === "expiringQid" && expiringWorks) {
        expiringWorks = false; // next real fetch will 404
        return { status: 200, json: bookmarksPayload([]) };
      }
      return { status: 404, json: { message: "Query not found" } };
    }
    return { status: 404, json: { message: "Query not found" } };
  });

  try {
    // First call resolves & caches expiringQid (probe #1 succeeds)
    await tw.resolveBookmarksQueryId(creds, dir, { allowDiscovery: false });
    // fetchPage then hits 404 with expiringQid, excludes it, and rotates to a verified one
    const page = await tw.fetchPage(creds, { count: 100 }, dir);
    assert.ok(page.data.bookmark_timeline_v2);
    assert.strictEqual(creds.queryId, workingQid, "fetchPage returned data from rotated queryId");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveBookmarksQueryId recovers from transient 404 'Query not found' on the only candidate", async () => {
  const dir = makeTempDir();
  const goodQid = tw.BOOKMARKS_QUERY_ID_CANDIDATES[0];
  const creds = makeCreds({ queryId: goodQid, authToken: "auth-transient-404" });
  let probes = 0;
  const mock = mockHttps((call) => {
    const m = call.url.match(GRAPHQL_RE);
    if (m && m[2] === "Bookmarks") {
      probes++;
      if (probes <= 2) return { status: 404, json: { message: "Query not found" } };
      return { status: 200, json: bookmarksPayload([makeTweetResult("55")]) };
    }
    return { status: 404, json: { message: "Query not found" } };
  });

  try {
    const resolved = await tw.resolveBookmarksQueryId(creds, dir, { allowDiscovery: false });
    assert.strictEqual(resolved, goodQid);
    assert.ok(probes >= 3, "transient 404 was retried before giving up");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- syncBookmarks must never wipe library or set lastSyncAt on failure ---

test("syncBookmarks does NOT overwrite bookmarks-data.json or touch lastSyncAt when all Bookmarks queries 404", async () => {
  const dir = makeTempDir();
  const creds = makeCreds({ queryId: "brokenQid", authToken: "auth-sync-404" });
  saveCredentials(dir, { ...creds, lastSyncAt: "2026-12-20T00:00:00.000Z" });
  const existing = { bookmarks: [{ id: "999", text: "keep me", postedAt: "2026-12-01T00:00:00Z" }], folders: [{ id: "f1", name: "Keep" }] };
  fs.writeFileSync(path.join(dir, "bookmarks-data.json"), JSON.stringify(existing, null, 2));

  const mock = mockHttps(allBookmarks404Handler());
  try {
    const events = [];
    await assert.rejects(
      tw.syncBookmarks(dir, (e) => events.push(e), { mode: "full" }),
      /Could not find a working Bookmarks query on X \(GraphQL Bookmarks failed: Query not found\)/
    );

    const afterFile = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
    assert.deepStrictEqual(afterFile, existing, "existing library must be untouched on failed sync");

    const afterCreds = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
    assert.strictEqual(afterCreds.lastSyncAt, "2026-12-20T00:00:00.000Z", "lastSyncAt unchanged on failed sync");
    assert.ok(!events.some((e) => e.type === "done"), "no done event emitted on failure");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncBookmarks rejects 401/403 without rotating away or wiping data", async () => {
  const dir = makeTempDir();
  const creds = makeCreds({ queryId: "someQid", authToken: "auth-sync-401" });
  saveCredentials(dir, creds);
  const existing = { bookmarks: [{ id: "1", text: "orig", postedAt: "2026-12-01T00:00:00Z" }], folders: [] };
  fs.writeFileSync(path.join(dir, "bookmarks-data.json"), JSON.stringify(existing));

  const mock = mockHttps((call) => {
    const m = call.url.match(GRAPHQL_RE);
    if (m && m[2] === "Bookmarks") return { status: 401, json: { errors: [{ message: "Unauthorized" }] } };
    return { status: 200, body: "<html></html>" };
  });

  try {
    await assert.rejects(tw.syncBookmarks(dir, () => {}, { mode: "full" }), (e) => e.status === 401);
    const after = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
    assert.deepStrictEqual(after, existing);
    const afterCreds = loadCredentials(dir);
    assert.strictEqual(afterCreds.lastSyncAt, undefined);
    // Only 1 Bookmarks probe should have been attempted — 401 aborts immediately
    const bmCalls = mock.calls.filter((c) => c.url.includes("/Bookmarks"));
    assert.strictEqual(bmCalls.length, 1, "401 must not trigger candidate fan-out");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncBookmarks full sync writes transformed bookmarks and does not set lastSyncAt itself", async () => {
  const dir = makeTempDir();
  const creds = makeCreds({ queryId: "staleQid", authToken: "auth-sync-ok" });
  saveCredentials(dir, creds);

  const mock = mockHttps((call) => {
    const m = call.url.match(GRAPHQL_RE);
    if (m && m[2] === "Bookmarks") {
      if (m[1] === "staleQid") return { status: 404, json: { message: "Query not found" } };
      const url = new URL(call.url);
      const vars = JSON.parse(url.searchParams.get("variables"));
      if (vars.count === 1) return { status: 200, json: bookmarksPayload([makeTweetResult("101")]) };
      return { status: 200, json: bookmarksPayload([makeTweetResult("101"), makeTweetResult("102")]) };
    }
    if (m && m[2] === "BookmarkFoldersSlice") {
      return { status: 200, json: { data: { viewer: { user_results: { result: {} } } } } };
    }
    return { status: 404, json: {} };
  });

  try {
    const events = [];
    await tw.syncBookmarks(dir, (e) => events.push(e), { mode: "full" });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
    assert.strictEqual(saved.bookmarks.length, 2);
    assert.deepStrictEqual(saved.bookmarks.map((b) => b.id).sort(), ["101", "102"]);
    assert.strictEqual(saved.bookmarks[0].authorHandle.startsWith("author"), true);
    assert.ok(events.some((e) => e.type === "done" && e.total === 2));
    assert.strictEqual(loadCredentials(dir).lastSyncAt, undefined, "lastSyncAt set by server layer on success");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- removeBookmark: modern BookmarkDelete + legacy DeleteBookmark + variable keys ---

test("removeBookmark uses BookmarkDelete with tweetId and persists working mutation info", async () => {
  const dir = makeTempDir();
  const creds = makeCreds({ authToken: "auth-del-1" });
  saveCredentials(dir, { ...creds, lastSyncAt: "2026-12-28T00:00:00.000Z" });

  const mock = mockHttps((call) => {
    assert.strictEqual(call.method, "REQUEST", "mutations use POST (https.request)");
    assert.strictEqual(call.jsonBody.queryId, "jTTS9lZmxUq-eYwmY8pHiA");
    assert.deepStrictEqual(call.jsonBody.variables, { tweetId: "12345" });
    return { status: 200, json: { data: { bookmark_delete: { status: "ok" } } } };
  });

  try {
    const res = await tw.removeBookmark(dir, "12345");
    assert.ok(res.data);
    assert.strictEqual(mock.calls.length, 1);
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
    assert.strictEqual(onDisk.deleteBookmarkQueryId, "jTTS9lZmxUq-eYwmY8pHiA");
    assert.strictEqual(onDisk.deleteBookmarkOperation, "BookmarkDelete");
    assert.strictEqual(onDisk.queryIds.BookmarkDelete, "jTTS9lZmxUq-eYwmY8pHiA");
    assert.strictEqual(onDisk.lastSyncAt, "2026-12-28T00:00:00.000Z", "lastSyncAt preserved on remove");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("removeBookmark falls back when stored delete queryId is 404 or variables mismatch (422)", async () => {
  const dir = makeTempDir();
  // Legacy captured deleteBookmarkQueryId with unknown operation + a dead queryIds.BookmarkDelete
  const creds = makeCreds({ authToken: "auth-del-2" });
  saveCredentials(dir, {
    ...creds,
    deleteBookmarkQueryId: "capturedDeleteWithoutOp",
    queryIds: { BookmarkDelete: "deadBookmarkDeleteQid" },
  });

  const attempted = [];
  const mock = mockHttps((call) => {
    const m = call.url.match(GRAPHQL_RE);
    const op = m ? m[2] : "unknown";
    attempted.push({ qid: call.jsonBody.queryId, op, variables: call.jsonBody.variables });

    if (call.jsonBody.queryId === "Wlmlj2-xzyS1GN3a6cj-mQ" && op === "DeleteBookmark") {
      assert.deepStrictEqual(call.jsonBody.variables, { tweet_id: "777" }, "legacy op uses tweet_id");
      return { status: 200, json: { data: { delete_bookmark: { status: "ok" } } } };
    }
    if (op === "BookmarkDelete") {
      // Simulate BookmarkDelete endpoint rejecting / not found
      return { status: 422, json: { errors: [{ message: "Variable $tweetId is required", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] } };
    }
    return { status: 404, json: { message: "Query not found" } };
  });

  try {
    const res = await tw.removeBookmark(dir, "777");
    assert.ok(res.data.delete_bookmark);
    assert.ok(attempted.some((a) => a.op === "DeleteBookmark" && a.qid === "Wlmlj2-xzyS1GN3a6cj-mQ"));

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
    assert.strictEqual(onDisk.deleteBookmarkOperation, "DeleteBookmark");
    assert.strictEqual(onDisk.deleteBookmarkQueryId, "Wlmlj2-xzyS1GN3a6cj-mQ");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("removeBookmark throws 401 immediately when credentials are missing", async () => {
  const dir = makeTempDir();
  const mock = mockHttps(() => ({ status: 200, json: {} }));
  try {
    await assert.rejects(tw.removeBookmark(dir, "123"), (e) => e.status === 401);
    assert.strictEqual(mock.calls.length, 0);
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- parseTweet / parseTimelineInstructions regression sanity ---

test("parseTweet + parseTimelineInstructions extract bottom cursor, tweets and note_tweet longform text", () => {
  const t = makeTweetResult("555", "short");
  t.note_tweet = { note_tweet_results: { result: { text: "Full longform text here", entity_set: { urls: [] } } } };
  const payload = bookmarksPayload([t], "CURSOR123");
  const { tweets, cursor } = tw.parseTimelineInstructions(payload.data.bookmark_timeline_v2.timeline.instructions);
  assert.strictEqual(tweets.length, 1);
  assert.strictEqual(cursor, "CURSOR123");
  assert.strictEqual(tweets[0].text, "Full longform text here");
  assert.strictEqual(tweets[0].isLongForm, true);
});

// --- fetchUserInfo (viewerQuery Relay) ---

test("fetchUserInfo resolves handle/name/avatar from viewerQuery core+avatar fields", async () => {
  const mock = mockHttps((call) => {
    if (call.url.includes("/viewerQuery")) {
      assert.ok(call.url.includes(encodeURIComponent("__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider")));
      return {
        status: 200,
        json: {
          data: {
            viewer: {
              user_results: {
                result: {
                  __typename: "User",
                  core: { screen_name: "KenixFleur", name: "Kenix" },
                  avatar: { image_url: "https://pbs.twimg.com/profile_images/1/abc_normal.jpg" },
                },
              },
            },
          },
        },
      };
    }
    return { status: 404, json: {} };
  });

  try {
    const info = await tw.fetchUserInfo(makeCreds());
    assert.deepStrictEqual(info, {
      userHandle: "KenixFleur",
      userName: "Kenix",
      userAvatar: "https://pbs.twimg.com/profile_images/1/abc_bigger.jpg",
    });
  } finally {
    mock.restore();
  }
});

test("fetchUserInfo returns {} (never null fields) when all user endpoints fail", async () => {
  const mock = mockHttps(() => ({ status: 404, json: { errors: [{ message: "Sorry, that page does not exist", code: 34 }] } }));
  try {
    const info = await tw.fetchUserInfo(makeCreds());
    assert.deepStrictEqual(info, {});
    assert.strictEqual(info.userHandle, undefined);
  } finally {
    mock.restore();
  }
});

// --- 429 rate limit reset awareness ---

test("fetchGraphQL attaches retryAfterMs from x-rate-limit-reset on 429", async () => {
  const resetSec = Math.floor(Date.now() / 1000) + 600;
  const mock = mockHttps(() => ({
    status: 429,
    headers: { "x-rate-limit-reset": String(resetSec) },
    json: { errors: [{ message: "Rate limit exceeded" }] },
  }));
  try {
    await assert.rejects(
      tw.fetchGraphQL(makeCreds(), "qid", "Bookmarks", {}),
      (err) => err.status === 429 && typeof err.retryAfterMs === "number" && err.retryAfterMs > 590000
    );
  } finally {
    mock.restore();
  }
});

test("fetchAllPages fails fast on long 15-min rate-limit window without burning retry requests", async () => {
  const dir = makeTempDir();
  const creds = makeCreds({ queryId: "q429", authToken: "auth-429-fast" });
  const resetSec = Math.floor(Date.now() / 1000) + 600;
  let pageFetches = 0;
  let probes = 0;

  const mock = mockHttps((call) => {
    const url = new URL(call.url);
    const vars = JSON.parse(url.searchParams.get("variables") || "{}");
    if (vars.count === 1) {
      probes++;
      return { status: 200, json: bookmarksPayload([]) };
    }
    pageFetches++;
    return {
      status: 429,
      headers: { "x-rate-limit-reset": String(resetSec) },
      json: { errors: [{ message: "Rate limit exceeded" }] },
    };
  });

  try {
    const start = Date.now();
    await assert.rejects(
      tw.fetchAllPages(creds, () => {}, {}, dir),
      (err) => err.status === 429 && /rate limit/i.test(err.message) && /library was not changed/i.test(err.message)
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 3000, `should fail fast, took ${elapsed}ms`);
    assert.strictEqual(pageFetches, 1, "must not fire doomed retries inside a 10-min reset window");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  for (const dir of createdTempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  console.log(`Twitter tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
