// Automated tests for src/credentials.js — run: node test/credentials.test.js
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { loadCredentials, readRawCredentials, saveCredentials, clearCredentials } = require("../src/credentials");

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const write = (dir, content) => fs.writeFileSync(path.join(dir, "credentials.json"), content, "utf8");

test("loadCredentials returns null when file does not exist", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    assert.strictEqual(loadCredentials(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCredentials returns null for empty file and invalid JSON", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    write(dir, "");
    assert.strictEqual(loadCredentials(dir), null);
    write(dir, "not json{");
    assert.strictEqual(loadCredentials(dir), null);
    write(dir, "[]");
    assert.strictEqual(loadCredentials(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCredentials requires bearerToken, ct0, authToken and a queryId", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    write(dir, JSON.stringify({ ct0: "b", authToken: "c", queryId: "q" }));
    assert.strictEqual(loadCredentials(dir), null, "bearerToken is mandatory");

    write(dir, JSON.stringify({ bearerToken: "a", authToken: "c", queryId: "q" }));
    assert.strictEqual(loadCredentials(dir), null, "ct0 is mandatory");

    write(dir, JSON.stringify({ bearerToken: "a", ct0: "b", queryId: "q" }));
    assert.strictEqual(loadCredentials(dir), null, "authToken is mandatory");

    write(dir, JSON.stringify({ bearerToken: "a", ct0: "b", authToken: "c" }));
    assert.strictEqual(loadCredentials(dir), null, "queryId is required");

    write(dir, JSON.stringify({ bearerToken: "a", ct0: "b", authToken: "c", queryId: "" }));
    assert.strictEqual(loadCredentials(dir), null, "empty queryId is rejected");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCredentials accepts queryIds.Bookmarks when legacy queryId is missing and normalizes it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    const creds = { bearerToken: "b", ct0: "c", authToken: "a", queryIds: { Bookmarks: "bm-qid" } };
    saveCredentials(dir, creds);
    const loaded = loadCredentials(dir);
    assert.notStrictEqual(loaded, null);
    assert.strictEqual(loaded.queryId, "bm-qid");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readRawCredentials returns partial JSON and never throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    assert.deepStrictEqual(readRawCredentials(dir), {});
    write(dir, JSON.stringify({ queryIds: { Bookmarks: "q1" }, lastSyncAt: "2026-12-01T00:00:00.000Z" }));
    assert.deepStrictEqual(readRawCredentials(dir).queryIds, { Bookmarks: "q1" });
    write(dir, "{broken");
    assert.deepStrictEqual(readRawCredentials(dir), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveCredentials round-trips, preserves unknown fields and creates dirs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    const nested = path.join(dir, "a", "b", "c");
    const creds = { bearerToken: "bt", ct0: "t0", authToken: "at", queryId: "qid", customField: "preserved" };
    saveCredentials(nested, creds);
    assert.deepStrictEqual(loadCredentials(nested), creds);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("clearCredentials removes the file and does not throw when missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
  try {
    saveCredentials(dir, { bearerToken: "b", ct0: "c", authToken: "a", queryId: "q" });
    assert.strictEqual(loadCredentials(dir).queryId, "q");
    clearCredentials(dir);
    assert.strictEqual(loadCredentials(dir), null);
    clearCredentials(dir);
  } finally {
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
      console.error("    ", e.message);
      failed++;
    }
  }
  console.log("");
  console.log(`Credentials tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
