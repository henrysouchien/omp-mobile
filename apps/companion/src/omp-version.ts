import { isAbsolute } from "node:path";
import { isBelowOmpFloor, ompFloorMessage } from "@omp-mobile/contracts";

/** `omp --version` answers in about 10 ms; a wrapper that does something else with the flag is cut off here. */
const VERSION_TIMEOUT_MS = 1000;

/**
 * What `<omp> --version` prints (`omp/19.2.1`), or null when the binary is not found, fails, takes longer than
 * {@link VERSION_TIMEOUT_MS} or prints something else.
 */
export async function readOmpVersion(omp: string): Promise<string | null> {
  const binary = isAbsolute(omp) ? omp : Bun.which(omp);
  if (!binary) return null;
  try {
    const child = Bun.spawn([binary, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: VERSION_TIMEOUT_MS });
    const [out, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (exitCode !== 0) return null;
    return /^omp\/\d+\.\d+\S*$/m.exec(out.trim())?.[0] ?? null;
  } catch {
    return null;
  }
}

/** The sentence to show for an OMP below the supported floor; null when it is new enough or cannot be asked. */
export async function ompFloorProblem(omp: string): Promise<string | null> {
  const version = await readOmpVersion(omp);
  return version !== null && isBelowOmpFloor(version) ? ompFloorMessage(version) : null;
}
