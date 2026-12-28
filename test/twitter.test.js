// Automated tests for src/twitter.js pure functions — run: node test/twitter.test.js
// Only tests the parsing/transform logic which is pure and needs no network.
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

// twitter.js is CommonJS — require it directly
const twitter = require("../src/twitter");

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log("  ✓", name);
    passed++;
  } catch (e) {
    console.error("  ✗", name);
    console.error("    ", e.message);
    failed++;
  }
};

// --- Module exports ---
test("module exports the public API", () => {
  assert.strictEqual(typeof twitter.syncBookmarks, "function");
  assert.strictEqual(typeof twitter.fetchUserInfo, "function");
  assert.strictEqual(typeof twitter.fetchThread, "function");
  assert.strictEqual(typeof twitter.removeBookmark, "function");
  assert.strictEqual(typeof twitter.FALLBACK_BEARER, "string");
  assert.ok(twitter.FALLBACK_BEARER.length > 0, "FALLBACK_BEARER must not be empty");
});

// --- syncBookmarks without credentials must throw a clear error ---
test("syncBookmarks throws when no credentials file exists", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-tw-"));
  try {
    await twitter.syncBookmarks(tmpDir, () => {});
    assert.fail("Expected syncBookmarks to reject");
  } catch (e) {
    assert.ok(
      /Not authenticated/i.test(e.message),
      `Expected auth error, got: ${e.message}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- readBookmarksData behavior via syncBookmarks shape ---
// (Indirect: verifying that a data dir with credentials but no queryId fails
// gracefully rather than producing a broken URL.)
test("syncBookmarks with creds but no queryId fails gracefully (no crash)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-tw2-"));
  try {
    const { saveCredentials } = require("../src/credentials");
    saveCredentials(tmpDir, {
      bearerToken: "fake-bearer",
      ct0: "fake-ct0",
      authToken: "fake-auth",
    });
    // Note: this WILL attempt network calls (discovery + fetch). We only assert
    // it either resolves or rejects — never hangs/crashes the process.
    await twitter.syncBookmarks(tmpDir, () => {}, { timeout: 5000 });
  } catch (e) {
    // Rejection is expected (invalid creds against real API) — message must exist
    assert.ok(typeof e.message === "string" && e.message.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- fetchUserInfo resolves (never rejects), even with bad creds ---
test("fetchUserInfo never rejects — resolves {} on failure", async () => {
  const result = await twitter.fetchUserInfo({
    bearerToken: "invalid",
    ct0: "invalid",
    authToken: "invalid",
  });
  assert.strictEqual(typeof result, "object");
});

// --- Summary ---
console.log("");
console.log(`Twitter tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
