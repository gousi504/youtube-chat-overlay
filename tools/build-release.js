// Builds dist/youtube-chat-overlay.zip : a ready-to-run package (Node.js runtime bundled).
// Usage: node tools/build-release.js
const fs = require("fs");
const path = require("path");
const { execSync, execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const dist = path.join(root, "dist");
const name = "youtube-chat-overlay";
const stage = path.join(dist, name);
const zip = path.join(dist, name + ".zip");
const version = require(path.join(root, "package.json")).version;

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, "runtime"), { recursive: true });

for (const f of ["server.js", "viewers.js", "package.json", "package-lock.json", "start.bat", "update.bat", "update.ps1", "README.md"]) {
  fs.copyFileSync(path.join(root, f), path.join(stage, f));
}
fs.cpSync(path.join(root, "public"), path.join(stage, "public"), { recursive: true });
fs.copyFileSync(process.execPath, path.join(stage, "runtime", "node.exe"));
fs.writeFileSync(path.join(stage, "version.txt"), "v" + version + "\r\n");

execSync("npm ci --omit=dev --no-audit --no-fund", { cwd: stage, stdio: "inherit" });

// The launchers must be plain ASCII with CRLF, and update.ps1 must carry a UTF-8 BOM
// (cmd.exe / Windows PowerShell 5.1 misread them otherwise). Refuse to ship a broken one.
for (const f of ["start.bat", "update.bat"]) {
  const b = fs.readFileSync(path.join(stage, f));
  if (b.some((c) => c > 126)) throw new Error(f + " must be ASCII only");
  if (b.some((c, i) => c === 10 && b[i - 1] !== 13)) throw new Error(f + " must use CRLF line endings");
}
const ps = fs.readFileSync(path.join(stage, "update.ps1"));
if (!(ps[0] === 0xef && ps[1] === 0xbb && ps[2] === 0xbf)) throw new Error("update.ps1 must start with a UTF-8 BOM");

// never ship personal settings
for (const f of fs.readdirSync(stage)) {
  if (f === "config.json" || /^viewers.*\.json/.test(f)) throw new Error(f + " must not be in the package");
}

execFileSync("C:\\Windows\\System32\\tar.exe", ["-a", "-cf", zip, "-C", dist, name], { stdio: "inherit" });
console.log("built:", zip, (fs.statSync(zip).size / 1048576).toFixed(1) + " MB", "v" + version, "node " + process.version);
