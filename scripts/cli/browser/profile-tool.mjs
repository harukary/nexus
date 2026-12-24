#!/usr/bin/env node
import { ChromeProfiles, DEFAULT_PROFILE_ID, ProfileError } from "./chrome-profiles.mjs";
import { loadNexusDotenv } from "../lib/cli-common.mjs";

const usage = `Usage:
  nexusctl browser list
  nexusctl browser login [nexus]
  nexusctl browser status [id]
  nexusctl browser stop [id]
  nexusctl browser remove <id> --confirm

The only persistent profile for new operations is nexus. Legacy IDs can be inspected, stopped or removed.
login opens the shared Chrome (or a new tab in it) for manual sign-in. Automation can keep running.
Profile removal permanently deletes its Chrome data. Active session leases block stop and removal.
Managed authenticated profiles currently support macOS.`;

function invalid() {
  throw new ProfileError("PROFILE_INVALID_COMMAND", "Invalid profile command. Use nexusctl browser help.");
}
async function main(args) {
  if (args.length === 0 || (args.length === 1 && ["help", "--help", "-h"].includes(args[0]))) {
    console.log(usage);
    return;
  }
  const [command, id = DEFAULT_PROFILE_ID, confirmation] = args;
  if (command === "list" ? args.length !== 1 :
      command === "remove" ? args.length < 2 || args.length > 3 || (args.length === 3 && confirmation !== "--confirm") :
      !["login", "status", "stop"].includes(command) || args.length > 2) invalid();
  if (command === "login" && id !== DEFAULT_PROFILE_ID)
    throw new ProfileError("PROFILE_RETIRED", "Only the nexus profile can be created or used for login.");
  const { nexusHome } = loadNexusDotenv();
  const profiles = new ChromeProfiles(nexusHome);
  const result = command === "list" ? await profiles.list() :
    command === "remove" ? await profiles.remove(id, confirmation === "--confirm") :
    await profiles[command](id);
  console.log(JSON.stringify({ ok: true, command, ...(command === "list" ? { profiles: result } : result) }));
}
main(process.argv.slice(2)).catch(error => {
  const known = error instanceof ProfileError;
  console.error(JSON.stringify({ ok: false, error: {
    code: known ? error.code : "PROFILE_IO_ERROR",
    message: known ? error.message : "Could not complete the managed profile operation. Check local profile permissions and status."
  }}));
  process.exitCode = 1;
});
