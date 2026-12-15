// Electron main-process helpers (CommonJS, matches electron/ in the template family).
const { createHash } = require("crypto"); const { execSync } = require("child_process");
const fs = require("fs"); const path = require("path");
// Stable hashed device fingerprint: MachineGuid + disk serial, hashed client-side.
// Raw identifiers never leave the device. Tolerate one component changing by
// keeping a persisted fallback id if both probes fail.
function deviceFingerprint(app) {
  const parts = [];
  try { parts.push(execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
    { encoding: "utf8", windowsHide: true }).match(/MachineGuid\s+REG_SZ\s+(\S+)/)[1]); } catch {}
  try { parts.push(execSync("wmic diskdrive get serialnumber",
    { encoding: "utf8", windowsHide: true }).split("\n")[1].trim()); } catch {}
  if (!parts.length) { const f = path.join(app.getPath("userData"), "device-id");
    if (!fs.existsSync(f)) fs.writeFileSync(f, require("crypto").randomUUID());
    parts.push(fs.readFileSync(f, "utf8")); }
  return createHash("sha256").update("licensing-device:" + parts.join("|")).digest("hex");
}
// File storage in userData (token is signed; tampering breaks the signature).
function fileStorage(app) { const f = path.join(app.getPath("userData"), "license.json");
  const read = () => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return {}; } };
  return { get: async k => read()[k] ?? null,
           set: async (k, v) => { const d = read(); d[k] = v; fs.writeFileSync(f, JSON.stringify(d)); } }; }
module.exports = { deviceFingerprint, fileStorage };
