"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Minor and patch are decimal digits. The major component may keep growing.
function nextVersion(version) {
  if (!/^(0|[1-9]\d*)\.\d\.\d$/.test(version)) throw Error("Expected major.minor.patch with single-digit minor and patch");
  const [major, minor, patch] = version.split(".").map(Number);
  if (patch < 9) return `${major}.${minor}.${patch + 1}`;
  if (minor < 9) return `${major}.${minor + 1}.0`;
  return `${major + 1}.0.0`;
}

function bump(root) {
  const manifest = path.join(root, "package.json");
  const lockfile = path.join(root, "package-lock.json");
  const gradle = path.join(root, "android/app/build.gradle");
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const lock = JSON.parse(fs.readFileSync(lockfile, "utf8"));
  const android = fs.readFileSync(gradle, "utf8");
  const version = pkg.version;
  const next = nextVersion(version);
  const code = /^\s*versionCode (\d+)\s*$/m.exec(android)?.[1];
  if (!code || !android.includes(`versionName "${version}"`) ||
      lock.version !== version || lock.packages[""].version !== version) {
    throw Error("Check package.json, package-lock.json and Android versions before bumping");
  }
  const updated = android.replace(`versionCode ${code}`, `versionCode ${Number(code) + 1}`)
    .replace(`versionName "${version}"`, `versionName "${next}"`);
  pkg.version = lock.version = lock.packages[""].version = next;
  fs.writeFileSync(manifest, JSON.stringify(pkg, null, 2) + "\n");
  fs.writeFileSync(lockfile, JSON.stringify(lock, null, 2) + "\n");
  fs.writeFileSync(gradle, updated);
  console.log(`Courier ${version} -> ${next} (Android ${Number(code) + 1})`);
}

if (require.main === module) bump(path.join(__dirname, ".."));
module.exports = { nextVersion };
