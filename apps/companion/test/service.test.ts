import { describe, expect, test } from "bun:test";
import { renderLaunchAgentPlist, SERVICE_LABEL, servicePath } from "../src/service";

describe("LaunchAgent plist", () => {
  test("is a valid plist that runs `bun cli.ts serve` at load, kept alive, with PATH, home and log paths", () => {
    const xml = renderLaunchAgentPlist({
      label: SERVICE_LABEL,
      program: ["/Users/me/.bun/bin/bun", "/Users/me/src/omp mobile/apps/companion/src/cli.ts"],
      ompMobileHome: "/Users/me/.omp-mobile",
      path: servicePath("/Users/me"),
      stdoutPath: "/Users/me/.omp-mobile/companion/service.out.log",
      stderrPath: "/Users/me/.omp-mobile/companion/service.err.log & more",
    });
    // plutil is macOS's own parser: it rejects malformed XML (e.g. an unescaped `&`).
    const converted = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", "-"], { stdin: new TextEncoder().encode(xml) });
    expect(converted.exitCode, converted.stderr.toString()).toBe(0);
    expect(JSON.parse(converted.stdout.toString())).toEqual({
      Label: "dev.omp.mobile.companion",
      ProgramArguments: ["/Users/me/.bun/bin/bun", "/Users/me/src/omp mobile/apps/companion/src/cli.ts", "serve"],
      EnvironmentVariables: {
        PATH: "/Users/me/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        OMP_MOBILE_HOME: "/Users/me/.omp-mobile",
      },
      RunAtLoad: true,
      KeepAlive: true,
      ProcessType: "Interactive",
      StandardOutPath: "/Users/me/.omp-mobile/companion/service.out.log",
      StandardErrorPath: "/Users/me/.omp-mobile/companion/service.err.log & more",
    });
  });
});
