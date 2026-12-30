// Integration tests for server.js /sync SSE endpoint: hourly limit semantics,
// lastSyncAt only set on real success, and library never wiped on failure.
// Uses real local HTTP (127.0.0.1) + mocked outbound https.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { once } = require("events");
const { mockHttps } = require("./helpers/http-mock");
const { saveCredentials } = require("../src/credentials");
const { createServer } = require("../server");

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "collex-srv-"));
}

function seedCreds(dir, extra = {}) {
  const creds = {
    bearerToken: "bearer",
    ct0: "ct0",
    authToken: "auth-srv-" + Math.random().toString(36).slice(2),
    queryId: "brokenQid",
    ...extra,
  };
  saveCredentials(dir, creds);
  return creds;
}

// Incremental-friendly existing library containing bookmark "1001"
function seedLibrary(dir) {
  const data = {
    bookmarks: [{ id: "1001", text: "existing bookmark", postedAt: "2026-12-01T00:00:00Z" }],
    folders: [],
  };
  fs.writeFileSync(path.join(dir, "bookmarks-data.json"), JSON.stringify(data, null, 2), "utf8");
  return data;
}

function timelineWith(ids, cursor = null) {
  const entries = ids.map((id) => ({
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            __typename: "Tweet",
            rest_id: String(id),
            core: { user_results: { result: { core: { screen_name: "u", name: "U" } } } },
            legacy: { id_str: String(id), full_text: `t${id}`, created_at: "2026-12-28T10:00:00Z" },
          },
        },
      },
    },
  }));
  if (cursor) entries.push({ entryId: `cursor-bottom-${cursor}`, content: { cursorType: "Bottom", value: cursor } });
  return {
    data: {
      bookmark_timeline_v2: { timeline: { instructions: [{ type: "TimelineAddEntries", entries }] } },
    },
  };
}

function fetchSse(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: route, timeout: 15000 }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        const events = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("data: ")) {
            try { events.push(JSON.parse(line.slice(6))); } catch {}
          }
        }
        resolve({ status: res.statusCode, raw, events });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("SSE request timed out")); });
  });
}

async function withServer(dir, fn) {
  const server = createServer(0, dir);
  await once(server, "listening");
  const port = server.address().port;
  try {
    await fn(port);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("GET /sync within 60 min of lastSyncAt returns limit event and makes ZERO network calls", async () => {
  const dir = makeTempDir();
  seedCreds(dir, { lastSyncAt: new Date(Date.now() - 10 * 60000).toISOString() });
  const existing = seedLibrary(dir);

  const mock = mockHttps(() => ({ status: 500, body: "should not be called" }));
  try {
    await withServer(dir, async (port) => {
      const { status, events } = await fetchSse(port, "/sync");
      assert.strictEqual(status, 200);
      const limit = events.find((e) => e.type === "limit");
      assert.ok(limit, "expected a limit event");
      assert.ok(limit.minutesLeft > 40 && limit.minutesLeft <= 50, `minutesLeft ~50, got ${limit.minutesLeft}`);
    });
    assert.strictEqual(mock.calls.length, 0, "rate-limited sync must not call X");
    const after = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
    assert.deepStrictEqual(after, existing);
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /sync failed sync emits error event, does NOT set lastSyncAt and does NOT wipe library", async () => {
  const dir = makeTempDir();
  seedCreds(dir); // no lastSyncAt
  const existing = seedLibrary(dir);

  const mock = mockHttps((call) => {
    if (call.url.includes("/graphql/")) {
      return { status: 404, json: { message: "Query not found" } };
    }
    return { status: 200, body: "<html></html>" };
  });

  try {
    await withServer(dir, async (port) => {
      const { events } = await fetchSse(port, "/sync");
      assert.ok(events.some((e) => e.type === "error"), "expected error event over SSE");
      assert.ok(!events.some((e) => e.type === "done"), "no done event on failure");
    });

    const credsOnDisk = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
    assert.strictEqual(credsOnDisk.lastSyncAt, undefined, "failed sync must not set lastSyncAt");

    const libOnDisk = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
    assert.deepStrictEqual(libOnDisk, existing, "failed sync must not overwrite library");
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /sync auth-expired (401) emits error, keeps credentials file without lastSyncAt and never auto-clears them", async () => {
  const dir = makeTempDir();
  seedCreds(dir, { queryId: "anyQid" });
  seedLibrary(dir);

  const mock = mockHttps((call) => {
    if (call.url.includes("/Bookmarks")) return { status: 401, json: { message: "Unauthorized" } };
    return { status: 200, body: "<html></html>" };
  });

  try {
    await withServer(dir, async (port) => {
      const { events } = await fetchSse(port, "/sync");
      assert.ok(events.some((e) => e.type === "error"));
    });
    const credsOnDisk = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
    assert.ok(credsOnDisk.authToken, "authToken not wiped on 401");
    assert.strictEqual(credsOnDisk.lastSyncAt, undefined);
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /sync successful sync emits done, sets lastSyncAt once, and next immediate sync is limited", async () => {
  const dir = makeTempDir();
  seedCreds(dir);
  seedLibrary(dir);

  let goodQid = null;
  const mock = mockHttps((call) => {
    if (call.url.includes("/Bookmarks")) {
      if (call.url.includes("/brokenQid/")) return { status: 404, json: { message: "Query not found" } };
      goodQid = decodeURIComponent(call.url.match(/\/graphql\/([^/]+)\//)[1]);
      const url = new URL(call.url);
      const vars = JSON.parse(url.searchParams.get("variables"));
      if (vars.count === 1) return { status: 200, json: timelineWith(["1001"]) };
      // Page 1 includes a new tweet + 1001 -> incremental stops at 1001 immediately
      return { status: 200, json: timelineWith(["1002", "1001"]) };
    }
    return { status: 200, body: "<html></html>" };
  });

  try {
    await withServer(dir, async (port) => {
      const first = await fetchSse(port, "/sync");
      assert.ok(first.events.some((e) => e.type === "done"), `expected done, got ${JSON.stringify(first.events)}`);
      assert.ok(goodQid, "Bookmarks query succeeded after rotation");

      const credsAfter = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
      assert.ok(credsAfter.lastSyncAt, "lastSyncAt saved after success");

      const lib = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
      const ids = lib.bookmarks.map((b) => String(b.id));
      assert.ok(ids.includes("1002") && ids.includes("1001"), "new merged with existing");

      const beforeCalls = mock.calls.length;
      const second = await fetchSse(port, "/sync");
      assert.ok(second.events.some((e) => e.type === "limit"), "second sync within an hour is limited");
      assert.strictEqual(mock.calls.length, beforeCalls, "rate-limited second sync made no X calls");
    });
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /bookmark/remove removes bookmark from disk only after remote mutation succeeds", async () => {
  const dir = makeTempDir();
  seedCreds(dir);
  seedLibrary(dir);

  let failRemote = true;
  const mock = mockHttps(() => {
    if (failRemote) return { status: 404, json: { message: "Query not found" } };
    return { status: 200, json: { data: { bookmark_delete: { status: "ok" } } } };
  });

  const postJson = (port, route, bodyObj) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify(bodyObj);
      const req = http.request(
        { hostname: "127.0.0.1", port, path: route, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        (res) => {
          let raw = "";
          res.on("data", (c) => { raw += c; });
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
        }
      );
      req.on("error", reject);
      req.end(body);
    });

  try {
    await withServer(dir, async (port) => {
      const r1 = await postJson(port, "/bookmark/remove", { id: "1001" });
      assert.strictEqual(r1.status, 502);
      let lib = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
      assert.strictEqual(lib.bookmarks.length, 1, "local bookmark kept when remote delete fails");

      failRemote = false;
      const r2 = await postJson(port, "/bookmark/remove", { id: "1001" });
      assert.strictEqual(r2.status, 200);
      lib = JSON.parse(fs.readFileSync(path.join(dir, "bookmarks-data.json"), "utf8"));
      assert.strictEqual(lib.bookmarks.length, 0, "local bookmark removed after remote success");
    });
  } finally {
    mock.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /user-info lazily resolves missing user info via viewerQuery and persists it", async () => {
  const dir = makeTempDir();
  const creds = seedCreds(dir);
  const mock = mockHttps((call) => {
    if (call.url.includes("/viewerQuery")) {
      return {
        status: 200,
        json: {
          data: {
            viewer: {
              user_results: {
                result: {
                  core: { screen_name: "LazyUser", name: "Lazy Name" },
                  avatar: { image_url: "https://pbs.twimg.com/profile_images/1/abc_normal.jpg" },
                },
              },
            },
          },
        },
      };
    }
    return { status: 404, json: { errors: [{ message: "not found" }] } };
  });

  const getJson = (port, route) =>
    new Promise((resolve, reject) => {
      http.get({ hostname: "127.0.0.1", port, path: route }, (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      }).on("error", reject);
    });

  try {
    await withServer(dir, async (port) => {
      const r1 = await getJson(port, "/user-info");
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r1.body.handle, "LazyUser");
      assert.strictEqual(r1.body.name, "Lazy Name");
      assert.strictEqual(r1.body.avatar, "https://pbs.twimg.com/profile_images/1/abc_bigger.jpg");

      const saved = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json"), "utf8"));
      assert.strictEqual(saved.userHandle, "LazyUser");
      assert.strictEqual(saved.authToken, creds.authToken, "other credential fields preserved");

      const callsBefore = mock.calls.length;
      const r2 = await getJson(port, "/user-info");
      assert.strictEqual(r2.body.handle, "LazyUser");
      assert.strictEqual(mock.calls.length, callsBefore, "no extra network calls once persisted");
    });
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
  console.log(`Sync server tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
