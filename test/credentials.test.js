// Automated tests for src/credentials.js — run: node test/credentials.test.js
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { loadCredentials, saveCredentials, clearCredentials } = require("../src/credentials");

// Create a temporary DATA_DIR for each test run
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "collex-test-"));
const CREDENTIALS_FILE = path.join(TEST_DIR, "credentials.json");

console.log("Test dir:", TEST_DIR);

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

// --- loadCredentials with no file ---
test("loadCredentials returns null when file does not exist", () => {
  const result = loadCredentials(TEST_DIR);
  assert.strictEqual(result, null, "Expected null for missing file");
});

// --- loadCredentials with empty file ---
test("loadCredentials returns null for empty file", () => {
  fs.writeFileSync(CREDENTIALS_FILE, "", "utf8");
  const result = loadCredentials(TEST_DIR);
  assert.strictEqual(result, null, "Expected null for empty file");
});

// --- loadCredentials with invalid JSON ---
test("loadCredentials returns null for invalid JSON", () => {
  fs.writeFileSync(CREDENTIALS_FILE, "not json{", "utf8");
  const result = loadCredentials(TEST_DIR);
  assert.strictEqual(result, null, "Expected null for invalid JSON");
});

// --- loadCredentials with missing auth fields ---
test("loadCredentials returns null when authToken missing", () => {
  fs.writeFileSync(
    CREDENTIALS_FILE,
    JSON.stringify({ bearerToken: "a", ct0: "b", queryId: "c" }),
    "utf8"
  );
  const result = loadCredentials(TEST_DIR);
  assert.strictEqual(result, null, "authToken is mandatory");
});

test("loadCredentials returns null when ct0 missing", () => {
  fs.writeFileSync(
    CREDENTIALS_FILE,
    JSON.stringify({ bearerToken: "a", authToken: "b", queryId: "c" }),
    "utf8"
  );
  const result = loadCredentials(TEST_DIR);
  assert.strictEqual(result, null, "ct0 is mandatory");
});

test("loadCredentials returns null when bearerToken missing", () => {
  fs.writeFileSync(
    CREDENTIALS_FILE,
    JSON.stringify({ ct0: "a", authToken: "b", queryId: "c" }),
    "utf8"
  );
  const result = loadCredentials(TEST_DIR);
  assert.strictEqual(result, null, "bearerToken is mandatory");
});

// --- THE KEY FIX: queryId is no longer required ---
test("loadCredentials WORKS WITHOUT queryId (new behavior)", () => {
  fs.writeFileSync(
    CREDENTIALS_FILE,
    JSON.stringify({ bearerToken: "bearer123", ct0: "ct0abc", authToken: "auth456" }),
    "utf8"
  );
  const result = loadCredentials(TEST_DIR);
  assert.notStrictEqual(result, null, "queryId is optional now — must load");
  assert.strictEqual(result.bearerToken, "bearer123");
  assert.strictEqual(result.ct0, "ct0abc");
  assert.strictEqual(result.authToken, "auth456");
});

test("loadCredentials works WITH queryId too", () => {
  fs.writeFileSync(
    CREDENTIALS_FILE,
    JSON.stringify({
      bearerToken: "bearer123",
      ct0: "ct0abc",
      authToken: "auth456",
      queryId: "q789",
    }),
    "utf8"
  );
  const result = loadCredentials(TEST_DIR);
  assert.notStrictEqual(result, null);
  assert.strictEqual(result.queryId, "q789");
});

// --- saveCredentials ---
test("saveCredentials writes valid JSON to disk", () => {
  const creds = { bearerToken: "b", ct0: "c", authToken: "a" };
  saveCredentials(TEST_DIR, creds);
  const raw = fs.readFileSync(CREDENTIALS_FILE, "utf8");
  const parsed = JSON.parse(raw);
  assert.strictEqual(parsed.bearerToken, "b");
  assert.strictEqual(parsed.ct0, "c");
  assert.strictEqual(parsed.authToken, "a");
});

test("saveCredentials round-trips through loadCredentials", () => {
  const creds = {
    bearerToken: "bt",
    ct0: "t0",
    authToken: "at",
    queryId: "qid",
    userHandle: "someone",
  };
  saveCredentials(TEST_DIR, creds);
  const loaded = loadCredentials(TEST_DIR);
  assert.deepStrictEqual(loaded, creds);
});

test("saveCredentials preserves unknown fields", () => {
  const creds = {
    bearerToken: "bt",
    ct0: "t0",
    authToken: "at",
    customField: "preserved",
  };
  saveCredentials(TEST_DIR, creds);
  const loaded = loadCredentials(TEST_DIR);
  assert.strictEqual(loaded.customField, "preserved");
});

// --- clearCredentials ---
test("clearCredentials removes the file", () => {
  saveCredentials(TEST_DIR, { bearerToken: "b", ct0: "c", authToken: "a" });
  assert.ok(fs.existsSync(CREDENTIALS_FILE), "File should exist before clear");
  clearCredentials(TEST_DIR);
  assert.ok(!fs.existsSync(CREDENTIALS_FILE), "File should be gone after clear");
  assert.strictEqual(loadCredentials(TEST_DIR), null);
});

test("clearCredentials does not throw when file is missing", () => {
  clearCredentials(TEST_DIR); // no file — must not throw
});

// --- saveCredentials creates the directory if missing ---
test("saveCredentials creates missing directories", () => {
  const nested = path.join(TEST_DIR, "a", "b", "c");
  saveCredentials(nested, { bearerToken: "b", ct0: "c", authToken: "a" });
  const loaded = loadCredentials(nested);
  assert.notStrictEqual(loaded, null);
});

// --- Summary ---
console.log("");
console.log(`Credentials tests: ${passed} passed, ${failed} failed`);
fs.rmSync(TEST_DIR, { recursive: true, force: true });
process.exit(failed > 0 ? 1 : 0);
