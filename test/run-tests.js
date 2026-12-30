// Test runner — runs all test suites: node test/run-tests.js
const { spawnSync } = require("child_process");
const path = require("path");

const TEST_DIR = __dirname;
const suites = [
  "credentials.test.js",
  "auth-capture.test.js",
  "proxy.test.js",
  "twitter.test.js",
  "sync-server.test.js",
];

let allPassed = true;

for (const suite of suites) {
  console.log(`\n════════════════════════════════════════════════════════`);
  console.log(` Running: ${suite}`);
  console.log(`════════════════════════════════════════════════════════`);
  const result = spawnSync(process.execPath, [path.join(TEST_DIR, suite)], {
    stdio: "inherit",
    cwd: __dirname,
    timeout: 120000,
  });
  if (result.error || result.status !== 0) {
    allPassed = false;
    if (result.error) console.error(result.error.message);
  }
}

console.log("\n");
if (allPassed) {
  console.log("✓ ALL TESTS PASSED");
  process.exit(0);
} else {
  console.log("✗ SOME TESTS FAILED");
  process.exit(1);
}
