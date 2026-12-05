/**
 * The fingerprint code must be identical to the cloud scanner's, or CI and the
 * app would disagree about which issues are "the same". Run before releasing:
 *
 *   npm run check-sync -- <path to the scanner's issueFingerprint.js>
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const source = process.argv[2];
if (!source) {
  console.error("Pass the path to the scanner's issueFingerprint.js");
  process.exit(2);
}
const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const ours = path.join(__dirname, "..", "src", "issueFingerprint.js");

if (hash(ours) !== hash(source)) {
  console.error("src/issueFingerprint.js differs from the scanner's copy. Copy it over before releasing.");
  process.exit(1);
}
console.log("issueFingerprint.js is in sync.");
