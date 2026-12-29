import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SIPS_PATH = "/usr/bin/sips";
const MAX_CONCURRENT_JOBS = 2;
/** Waiting jobs hold their source bytes in memory, so the queue is bounded. */
const MAX_QUEUED_JOBS = 32;
const SIPS_TIMEOUT_MS = 10_000;

let activeJobs = 0;
const waiting: Array<() => void> = [];

export function isSipsAvailable(): boolean {
  return process.platform === "darwin" && fs.existsSync(SIPS_PATH);
}

export class SipsBusyError extends Error {
  constructor() {
    super("sips_queue_full");
  }
}

async function acquireSlot(): Promise<void> {
  if (activeJobs < MAX_CONCURRENT_JOBS) {
    activeJobs += 1;
    return;
  }
  if (waiting.length >= MAX_QUEUED_JOBS) throw new SipsBusyError();
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot(): void {
  // Hand the slot directly to the next waiter so a newcomer cannot overtake it.
  const next = waiting.shift();
  if (next) next();
  else activeJobs -= 1;
}

export interface SipsJob {
  inputPath: string;
  outputPath: string;
  /** Runs `/usr/bin/sips` with an explicit argv; never through a shell. */
  run: (args: string[]) => Promise<string>;
}

/**
 * Runs one bounded `sips` job over a private copy of `source`. The temp directory is removed
 * whether the job succeeds or fails.
 */
export async function withSipsJob<T>(
  source: Buffer,
  extension: string,
  task: (job: SipsJob) => Promise<T>
): Promise<T> {
  await acquireSlot();
  try {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "nexus-sips-"));
    try {
      const inputPath = path.join(tmpDir, `input${extension}`);
      await fs.promises.writeFile(inputPath, source, { mode: 0o600 });
      return await task({
        inputPath,
        outputPath: path.join(tmpDir, "output"),
        run: async (args) => {
          const { stdout } = await execFileAsync(SIPS_PATH, args, {
            timeout: SIPS_TIMEOUT_MS,
            killSignal: "SIGKILL",
            maxBuffer: 1024 * 1024
          });
          return stdout;
        }
      });
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    releaseSlot();
  }
}
