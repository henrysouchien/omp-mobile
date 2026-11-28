/**
 * The oldest OMP release OMP Mobile runs on. A floor, not a ceiling: on anything newer the bridge checks the OMP
 * surfaces each feature needs and turns off only what is missing.
 */
export const OMP_MIN_VERSION = "19.0";

const [FLOOR_MAJOR = 0, FLOOR_MINOR = 0] = OMP_MIN_VERSION.split(".").map(Number);

/**
 * Whether `version` is older than {@link OMP_MIN_VERSION}. Reads OMP's own `VERSION` (`19.2.1`, `19.0.0-rc.1`) and
 * the `omp --version` line (`omp/19.2.1`). False when no version can be read from it: an unreadable version is not
 * evidence of an old OMP.
 */
export function isBelowOmpFloor(version: string): boolean {
  const match = /^(?:omp\/)?(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < FLOOR_MAJOR || (major === FLOOR_MAJOR && minor < FLOOR_MINOR);
}

/** What to tell the user about an OMP below the floor. */
export function ompFloorMessage(version: string): string {
  return `OMP ${version.trim().replace(/^omp\//, "")} is older than ${OMP_MIN_VERSION}, the oldest release OMP Mobile supports; update OMP`;
}
