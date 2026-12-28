// Test runner — runs all test suites: node test/run-tests.js
const { execFileSync } = require("child_process");
const path = require("path");

const TEST_DIR = path.join(__dirname);
const suites = ["credentials.test.js", "twitter.test.js"];

let allPassed = true;

for (const suite of suites) {
  console.log(`\n════════════════════════════════════════════════════════`);
  console.log(` Running: ${suite}`);
  console.log(`════════════════════════════════════════════════════════`);
  try {
    const output = execFileSync("node", [path.join(TEST_DIR, suite)], {
      stdio: "inherit",
      cwd: __dirname,
    });
  } catch (e) {
    allPassed = false;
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
