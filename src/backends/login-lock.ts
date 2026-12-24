import fs from "node:fs/promises";
import path from "node:path";

/** Existing login locks are never reaped automatically: unlink cannot compare ownership atomically. */
export async function acquireLoginLock(lockPath: string, inProgressCode: string): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let handle;
  try {
    handle = await fs.open(lockPath, "wx");
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
    const raw = await fs.readFile(lockPath, "utf8").catch(() => "");
    const pid = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
    if (pid !== null && pid > 0 && isProcessAlive(pid)) throw new Error(inProgressCode);
    throw new Error(`${inProgressCode}: stale or incomplete login lock at ${lockPath}; confirm the previous login process has exited, then remove this lock manually`);
  }
  try {
    await handle.writeFile(`${process.pid}\n`, "utf8");
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.unlink(lockPath).catch(() => undefined);
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await handle.close().catch(() => undefined);
    await fs.unlink(lockPath).catch(() => undefined);
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error && typeof error === "object" && "code" in error && error.code === "ESRCH");
  }
}
