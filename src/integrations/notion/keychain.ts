import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function assertMacOsKeychain(): void {
  if (process.platform !== "darwin") {
    throw new Error("nexus notion currently supports macOS Keychain only");
  }
}

export async function keychainReadJson<T>(service: string, account: string): Promise<T | undefined> {
  assertMacOsKeychain();

  try {
    const result = await execFileAsync("security", [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
      "-w"
    ]);
    const value = result.stdout.trim();
    if (!value) {
      return undefined;
    }
    return JSON.parse(value) as T;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? "";
    if (stderr.includes("could not be found") || stderr.includes("The specified item could not be found")) {
      return undefined;
    }
    throw error;
  }
}

export async function keychainWriteJson(service: string, account: string, value: unknown): Promise<void> {
  assertMacOsKeychain();
  const helper = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/macos-keychain-write.swift");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("xcrun", ["swift", helper, service, account], {
      stdio: ["pipe", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`macOS Keychain write failed: exit=${code ?? "unknown"}${stderr.trim() ? ` ${stderr.trim()}` : ""}`));
    });
    child.stdin.end(JSON.stringify(value));
  });
}

export async function keychainDelete(service: string, account: string): Promise<boolean> {
  assertMacOsKeychain();

  try {
    await execFileAsync("security", [
      "delete-generic-password",
      "-a",
      account,
      "-s",
      service
    ]);
    return true;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? "";
    if (stderr.includes("could not be found") || stderr.includes("The specified item could not be found")) {
      return false;
    }
    throw error;
  }
}
