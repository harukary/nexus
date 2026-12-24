import fs from "node:fs";
import { createPrivateKey } from "node:crypto";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadNexusDotenv } from "./cli/lib/cli-common.mjs";
import { createSecretResolver, loadSecretSettings, SecretResolutionError } from "../src/config/secret-resolver.mjs";

const usage = "Usage: scripts/bitwarden-materialize-asc.sh --prefix PREFIX --target-root PATH [--shared-root PATH] [--project-id ID] [--account ACCOUNT] [--dry-run]";
function writePrivate(file, body) {
  const temp = file + ".tmp-" + process.pid;
  try {
    fs.writeFileSync(temp, body, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
function link(target, destination) {
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink()) throw new Error("Existing credential file must be migrated explicitly");
  if (stat && fs.readlinkSync(destination) === target) return;
  const temp = destination + ".tmp-" + process.pid;
  try { fs.symlinkSync(target, temp); fs.renameSync(temp, destination); }
  finally { fs.rmSync(temp, { force: true }); }
}
try {
  const { values: a } = parseArgs({ options: {
    prefix: { type: "string" }, "target-root": { type: "string" }, "shared-root": { type: "string" },
    "project-id": { type: "string" }, account: { type: "string" },
    "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" }
  } });
  if (a.help) { console.log(usage); process.exit(0); }
  if (!/^[A-Z][A-Z0-9_]*$/.test(a.prefix ?? "") || !a["target-root"]) throw new Error(usage);
  const { nexusHome, dotenv } = loadNexusDotenv();
  const settings = loadSecretSettings(dotenv);
  if (settings.provider !== "bitwarden") throw new Error("Bitwarden is not configured");
  if (a["project-id"] && a["project-id"] !== settings.projectId) throw new Error("Configured project mismatch");
  if (a.account && settings.accessToken.source === "keychain" && a.account !== settings.accessToken.account) throw new Error("Configured account mismatch");
  const resolver = createSecretResolver(dotenv, settings);
  function first(suffixes) {
    for (const suffix of suffixes) {
      const value = resolver.resolve(a.prefix + "__" + suffix);
      if (value !== undefined) return value;
    }
  }
  const keyId = first(["KEY_ID", "ASC_KEY_ID"]);
  const issuerId = first(["ISSUER_ID", "ASC_ISSUER_ID"]);
  const plain = first(["P8_CONTENT", "ASC_P8_CONTENT"]);
  const encoded = plain ? undefined : first(["P8_BASE64", "ASC_P8_BASE64"]);
  const p8 = plain ?? (encoded ? Buffer.from(encoded, "base64").toString("utf8") : "");
  if (!keyId || !/^[A-Za-z0-9_-]+$/.test(keyId) || !issuerId || !p8) throw new Error("ASC credential missing or invalid");
  const privateKey = createPrivateKey({ key: p8, format: "pem" });
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("ASC credential missing or invalid");
  const shared = path.resolve(a["shared-root"] || path.join(nexusHome, "artifacts/secrets/appstoreconnect", a.prefix.toLowerCase().replace(/[^a-z0-9]+/g, "-")));
  const target = path.resolve(a["target-root"]);
  const names = ["AuthKey_" + keyId + ".p8", "api-key.json"];
  if (a["dry-run"]) { console.log(JSON.stringify({ status: "ready", shared, target })); process.exit(0); }
  // Validate both destinations before modifying either shared file.
  for (const name of names) {
    const stat = fs.lstatSync(path.join(target, name), { throwIfNoEntry: false });
    if (target !== shared && stat && !stat.isSymbolicLink()) throw new Error("Existing credential file must be migrated explicitly");
  }
  fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  writePrivate(path.join(shared, names[0]), p8);
  writePrivate(path.join(shared, names[1]), JSON.stringify({ key_id: keyId, issuer_id: issuerId, key_filepath: path.join(shared, names[0]) }, null, 2) + "\n");
  if (target !== shared) for (const name of names) link(path.join(shared, name), path.join(target, name));
  console.log(JSON.stringify({ status: "materialized", shared, target }));
} catch (error) {
  console.error(error instanceof SecretResolutionError ? error.message : "ASC credential materialization failed");
  process.exitCode = 2;
}
