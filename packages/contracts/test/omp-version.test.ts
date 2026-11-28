import { expect, test } from "bun:test";
import { isBelowOmpFloor, ompFloorMessage } from "../src/omp-version";

test("releases before 19.0 are below the floor; 19.0 and everything after are not", () => {
  for (const old of ["18.16.0", "18.4.12", "9.9.9", "omp/18.8.3", " 18.10.0\n"]) expect([old, isBelowOmpFloor(old)]).toEqual([old, true]);
  for (const ok of ["19.0.0", "19.0.0-rc.1", "19.2.1", "omp/19.2.1", "20.0.0", "100.0.0"]) expect([ok, isBelowOmpFloor(ok)]).toEqual([ok, false]);
});

test("a version that cannot be read is not treated as old", () => {
  for (const unreadable of ["", "unknown", "dev", "omp", "v19"]) expect([unreadable, isBelowOmpFloor(unreadable)]).toEqual([unreadable, false]);
});

test("the message names the version found and the oldest one supported", () => {
  expect(ompFloorMessage("omp/18.4.12\n")).toBe("OMP 18.4.12 is older than 19.0, the oldest release OMP Mobile supports; update OMP");
});
