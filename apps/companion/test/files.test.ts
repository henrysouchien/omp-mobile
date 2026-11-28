import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CompanionRoutes, FILE_LIST_LIMIT, FILE_READ_TEXT_MAX, FileListResponse, FileReadResponse, HttpError, KnownCapabilityIds } from "@omp-mobile/contracts";
import { companionCapabilities } from "../src/capabilities";
import { canonicalPath } from "../src/config";
import { FileReadError, readWorkspaceFile, type ReadWorkspaceFileOptions } from "../src/files";
import { WorkspaceIndex, listWorkspaceEntries, type ListWorkspaceEntriesOptions } from "../src/files-list";
import { SecureDirectory } from "../src/secure-files";
import { FakeExtension } from "./fakes/fake-extension";
import { authed, pairDevice, startTestCompanion } from "./helpers";

const scratch: string[] = [];
const tempDir = (prefix: string) => {
  const dir = canonicalPath(mkdtempSync(`/tmp/${prefix}`));
  scratch.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function put(file: string, content: string | Uint8Array): string {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  return file;
}

async function failure(opts: ReadWorkspaceFileOptions): Promise<string> {
  try {
    await readWorkspaceFile(opts);
  } catch (error) {
    if (error instanceof FileReadError) return error.code;
    throw error;
  }
  throw new Error("expected the read to fail");
}

/** `code/outcome` of a refused read: the HTTP code and what the request log records. */
async function refusal(opts: ReadWorkspaceFileOptions): Promise<string> {
  try {
    await readWorkspaceFile(opts);
  } catch (error) {
    if (error instanceof FileReadError) return `${error.code}/${error.outcome}`;
    throw error;
  }
  throw new Error(`expected ${opts.path} to be refused`);
}
const SENSITIVE = "forbidden/forbidden-sensitive";

/** The typed reason of a refused read (`HttpError.error.reason`). */
async function reasonOf(opts: ReadWorkspaceFileOptions): Promise<string | null> {
  try {
    await readWorkspaceFile(opts);
  } catch (error) {
    if (error instanceof FileReadError) return error.reason;
    throw error;
  }
  throw new Error(`expected ${opts.path} to be refused`);
}

describe("readWorkspaceFile", () => {
  // home/          ← the home directory (any file under it is readable)
  //   proj/        ← allowed root (request root)
  //   other/       ← allowed root
  //   notes.md     ← under home, in no root
  // outside/       ← neither home nor a root
  const home = tempDir("ompm-fh-");
  const proj = join(home, "proj");
  const other = join(home, "other");
  const outside = tempDir("ompm-fo-");
  put(join(proj, "docs", "a.md"), "# A\n\nbody\n");
  put(join(other, "b.ts"), "export const b = 1;\n");
  put(join(home, "notes.md"), "notes\n");
  const secret = put(join(outside, "secret.txt"), "secret\n");
  const roots = [proj, other];
  const base = { roots, root: proj, home };

  test("relative paths join the root; ~/ expands to home; display path is root-relative inside a root", async () => {
    const relative = await readWorkspaceFile({ ...base, path: "docs/a.md" });
    expect(FileReadResponse.parse(relative)).toEqual(relative);
    expect(relative).toMatchObject({ path: "docs/a.md", absolutePath: join(proj, "docs", "a.md"), root: proj, size: 10 });
    expect(relative.content).toEqual({ kind: "text", text: "# A\n\nbody\n", truncated: false });

    expect(await readWorkspaceFile({ ...base, path: "~/proj/docs/a.md" })).toEqual(relative);
    expect(await readWorkspaceFile({ ...base, path: "./docs/../docs/a.md" })).toEqual(relative);

    const homeFile = await readWorkspaceFile({ ...base, path: "~/notes.md" });
    expect(homeFile).toMatchObject({ path: join(home, "notes.md"), absolutePath: join(home, "notes.md"), root: null });
  });

  test("an absolute path inside another allowed root is shown relative to that root", async () => {
    const result = await readWorkspaceFile({ ...base, path: join(other, "b.ts") });
    expect(result).toMatchObject({ path: "b.ts", root: other, content: { kind: "text", text: "export const b = 1;\n", truncated: false } });
  });

  test("paths that leave home and the roots are forbidden, lexically or through a symlink", async () => {
    expect(await failure({ ...base, path: secret })).toBe("forbidden");
    expect(await failure({ ...base, path: `../../${outside.split("/").pop()}/secret.txt` })).toBe("forbidden");
    expect(await failure({ ...base, path: "/etc/hosts" })).toBe("forbidden");
    // Missing outside files are refused, not reported missing.
    expect(await failure({ ...base, path: join(outside, "nope.txt") })).toBe("forbidden");

    symlinkSync(secret, join(proj, "link.txt"));
    symlinkSync(outside, join(proj, "linkdir"));
    expect(await failure({ ...base, path: "link.txt" })).toBe("forbidden");
    expect(await failure({ ...base, path: "linkdir/secret.txt" })).toBe("forbidden");
    expect(await failure({ ...base, path: "linkdir/nope.txt" })).toBe("forbidden");
    expect(await reasonOf({ ...base, path: secret })).toBe("outside-roots");
    expect(await reasonOf({ ...base, path: "linkdir/nope.txt" })).toBe("outside-roots");
  });

  test("a configured root outside home is readable, but only its own files", async () => {
    const result = await readWorkspaceFile({ roots: [outside], root: outside, home, path: "secret.txt" });
    expect(result).toMatchObject({ path: "secret.txt", root: outside });
  });

  test("the request root must be an allowed root", async () => {
    expect(await failure({ ...base, root: home, path: "notes.md" })).toBe("forbidden");
    expect(await failure({ ...base, root: outside, path: "secret.txt" })).toBe("forbidden");
    expect(await failure({ ...base, root: "proj", path: "docs/a.md" })).toBe("invalid-request");
    expect(await reasonOf({ ...base, root: outside, path: "secret.txt" })).toBe("unknown-root");
  });

  test("a file macOS will not let the companion resolve is refused as permission-denied", async () => {
    const locked = join(proj, "locked");
    put(join(locked, "inner.txt"), "inner\n");
    chmodSync(locked, 0o000);
    try {
      expect(await refusal({ ...base, path: "locked/inner.txt" })).toBe("forbidden/forbidden");
      expect(await reasonOf({ ...base, path: "locked/inner.txt" })).toBe("permission-denied");
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("missing, directory, over-long and non-file-URL paths", async () => {
    expect(await failure({ ...base, path: "docs/missing.md" })).toBe("not-found");
    expect(await failure({ ...base, path: "docs/a.md/child" })).toBe("not-found");
    expect(await failure({ ...base, path: "docs" })).toBe("invalid-request");
    expect(await failure({ ...base, path: "a".repeat(513) })).toBe("invalid-request");
    expect(await failure({ ...base, path: "" })).toBe("invalid-request");
    expect(await failure({ ...base, path: "agent://Scout" })).toBe("invalid-request");
    expect(await failure({ ...base, path: "https://example.com/a.md" })).toBe("invalid-request");
  });

  test("a NUL in the first 8 KiB or invalid UTF-8 is binary; a NUL later is not sniffed", async () => {
    put(join(proj, "nul.bin"), new Uint8Array([0x89, 0x50, 0x00, 0x47]));
    put(join(proj, "latin1.txt"), new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect((await readWorkspaceFile({ ...base, path: "nul.bin" })).content).toEqual({ kind: "binary" });
    expect((await readWorkspaceFile({ ...base, path: "latin1.txt" })).content).toEqual({ kind: "binary" });
    expect((await readWorkspaceFile({ ...base, path: "nul.bin" })).size).toBe(4);
  });

  test("text over the cap is cut after the last newline, keeps the real size and sets truncated", async () => {
    const line = `${"é".repeat(99)}\n`; // 199 bytes
    const lines = Math.ceil(FILE_READ_TEXT_MAX / Buffer.byteLength(line)) + 10;
    put(join(proj, "big.md"), line.repeat(lines));
    const result = await readWorkspaceFile({ ...base, path: "big.md" });
    expect(result.size).toBe(Buffer.byteLength(line) * lines);
    if (result.content.kind !== "text") throw new Error("expected text");
    expect(result.content.truncated).toBe(true);
    expect(result.content.text.endsWith("\n")).toBe(true);
    expect(result.content.text).toBe(line.repeat(Math.floor(FILE_READ_TEXT_MAX / Buffer.byteLength(line))));

    // One long line: cut on a character boundary, never mid-sequence.
    put(join(proj, "wide.txt"), "é".repeat(FILE_READ_TEXT_MAX));
    const wide = await readWorkspaceFile({ ...base, path: "wide.txt" });
    expect(wide.content).toEqual({ kind: "text", text: "é".repeat(FILE_READ_TEXT_MAX / 2), truncated: true });
  });

  test("revision is stable for unchanged content and changes with it", async () => {
    const file = put(join(proj, "rev.md"), "one\n");
    const first = await readWorkspaceFile({ ...base, path: "rev.md" });
    expect((await readWorkspaceFile({ ...base, path: "rev.md" })).revision).toBe(first.revision);
    writeFileSync(file, "two\n");
    expect((await readWorkspaceFile({ ...base, path: "rev.md" })).revision).not.toBe(first.revision);
  });

  test("local:// resolves inside the session's artifacts local/ directory and needs the session file", async () => {
    const sessionDir = join(home, ".omp", "agent", "sessions", "--proj--");
    const session = put(join(sessionDir, "2026-10-01T00-00-00-000Z_abc.jsonl"), "{}\n");
    const plan = put(join(sessionDir, "2026-10-01T00-00-00-000Z_abc", "local", "fix-plan.md"), "# Plan\n");
    put(join(sessionDir, "2026-10-01T00-00-00-000Z_abc", "draft.txt"), "draft\n");

    const result = await readWorkspaceFile({ ...base, path: "local://fix-plan.md", session });
    expect(result).toMatchObject({ absolutePath: plan, root: null, content: { kind: "text", text: "# Plan\n", truncated: false } });
    expect((await readWorkspaceFile({ ...base, path: "local:///fix%2Dplan.md", session })).absolutePath).toBe(plan);

    expect(await failure({ ...base, path: "local://fix-plan.md" })).toBe("invalid-request");
    expect(await failure({ ...base, path: "local://fix-plan.md", session: "relative.jsonl" })).toBe("invalid-request");
    expect(await failure({ ...base, path: "local://missing.md", session })).toBe("not-found");
    expect(await failure({ ...base, path: "local://../draft.txt", session })).toBe("forbidden");
    expect(await failure({ ...base, path: "local://%2E%2E/draft.txt", session })).toBe("forbidden");
    expect(await reasonOf({ ...base, path: "local://../draft.txt", session })).toBe("outside-roots");
  });

  test("local:// of a known session is readable when the session lives outside home and the roots", async () => {
    const sessionsDir = tempDir("ompm-fs-");
    const session = put(join(sessionsDir, "--tmp-proj--", "s2.jsonl"), "{}\n");
    const plan = put(join(sessionsDir, "--tmp-proj--", "s2", "local", "plan.md"), "# Plan\n");
    put(join(sessionsDir, "--tmp-proj--", "s2", "draft.txt"), "draft\n");
    put(join(sessionsDir, "--tmp-proj--", "s2", "local", ".env"), "KEY=1\n");
    const known = { ...base, session, isKnownSession: (file: string) => file === session };

    expect((await readWorkspaceFile({ ...known, path: "local://plan.md" })).absolutePath).toBe(plan);
    expect(await failure({ ...known, path: "local://missing.md" })).toBe("not-found");
    expect(await failure({ ...known, path: "local://../draft.txt" })).toBe("forbidden");
    expect(await refusal({ ...known, path: "local://.env" })).toBe(SENSITIVE);
    expect(await reasonOf({ ...known, path: "local://.env" })).toBe("sensitive");
    expect(await reasonOf({ ...known, path: "local://../draft.txt" })).toBe("outside-roots");
    // The session's directory is a root only for local://, never for a plain path.
    expect(await failure({ ...known, path: plan })).toBe("forbidden");

    const unknown = { ...base, session, isKnownSession: () => false };
    await expect(readWorkspaceFile({ ...unknown, path: "local://plan.md" })).rejects.toThrow("the session is not a live or saved OMP session");
    expect(await reasonOf({ ...unknown, path: "local://plan.md" })).toBe("local-without-session");
    expect(await failure({ ...base, session, path: "local://missing.md" })).toBe("forbidden");
  });

  test("known local:// context never grants symlinked artifacts or local directories, even into an existing root", async () => {
    const sessionsDir = tempDir("ompm-local-boundary-");
    const artifactSession = put(join(sessionsDir, "artifact-alias.jsonl"), "{}\n");
    put(join(proj, "local", "plan.md"), "workspace-local file\n");
    symlinkSync(proj, join(sessionsDir, "artifact-alias"));
    const artifactAlias = { ...base, session: artifactSession, isKnownSession: () => true, path: "local://plan.md" };
    expect(await failure(artifactAlias)).toBe("forbidden");
    expect(await reasonOf(artifactAlias)).toBe("outside-roots");

    const localSession = put(join(sessionsDir, "local-alias.jsonl"), "{}\n");
    mkdirSync(join(sessionsDir, "local-alias"));
    symlinkSync(proj, join(sessionsDir, "local-alias", "local"));
    const localAlias = { ...base, session: localSession, isKnownSession: () => true, path: "local://docs/a.md" };
    expect(await failure(localAlias)).toBe("forbidden");
    expect(await reasonOf(localAlias)).toBe("outside-roots");
  });

  test("a final pathname substitution after authorization cannot redirect the opened file", async () => {
    const file = put(join(proj, "race.txt"), "admitted original\n");
    const outsideFile = put(join(outside, "substituted.txt"), "not authorized by this path\n");
    const original = SecureDirectory.prototype.file;
    let substituted = false;
    const swap = spyOn(SecureDirectory.prototype, "file").mockImplementation(async function (this: SecureDirectory, name, expected) {
      if (expected && name === "race.txt") {
        substituted = true;
        renameSync(file, `${file}.previous`);
        symlinkSync(outsideFile, file);
      }
      return original.call(this, name, expected);
    });
    try {
      expect(await failure({ ...base, path: "race.txt" })).toBe("forbidden");
      expect(substituted).toBe(true);
    } finally { swap.mockRestore(); }
  });

  describe("credential locations are refused on the realpath, under any root", () => {
    const homeDirs = [".ssh", ".gnupg", ".aws", ".azure", ".config/gh", ".config/gcloud", ".kube", ".docker", ".omp-mobile", "Library/Keychains"];
    const homeFiles = [".netrc", ".npmrc", ".pypirc"];
    for (const dir of homeDirs) put(join(home, dir, "config"), "secret\n");
    for (const file of homeFiles) put(join(home, file), "secret\n");
    put(join(home, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
    const ompSecrets = [
      ".omp/agent/agent.db",
      ".omp/agent/agent.db-wal",
      ".omp/agent/auth.json",
      ".omp/agent/config.yml",
      ".omp/agent/models.yml",
      ".omp/agent/mcp.json",
      ".omp/cache/auth-broker-snapshot.enc",
      ".omp/profiles/work/agent/agent.db",
      // A profile named `sessions` is not a sessions directory.
      ".omp/profiles/sessions/agent/agent.db",
      ".local/share/omp/agent.db",
    ];
    for (const file of ompSecrets) put(join(home, file), "token\n");

    test("each denied home directory and file, directly, via ~/ and via ../ traversal", async () => {
      for (const entry of [...homeDirs.map((dir) => `${dir}/config`), ...homeFiles, ".ssh/id_ed25519"]) {
        expect(await refusal({ ...base, path: join(home, entry) })).toBe(SENSITIVE);
        expect(await refusal({ ...base, path: `~/${entry}` })).toBe(SENSITIVE);
        expect(await refusal({ ...base, path: `../${entry}` })).toBe(SENSITIVE);
        expect(await refusal({ ...base, path: `docs/../../proj/../${entry}` })).toBe(SENSITIVE);
      }
      // The directory itself is refused before it is reported as a directory.
      expect(await refusal({ ...base, path: "~/.ssh" })).toBe(SENSITIVE);
    });

    test("an absent file in a credential location is refused like a present one, never reported missing", async () => {
      symlinkSync(join(home, ".ssh"), join(proj, "link-to-ssh"));
      for (const path of [
        "~/.ssh/qa-absent-file.txt",
        join(home, ".aws", "absent", "deeper"),
        "../.gnupg/absent.gpg",
        "link-to-ssh/absent",
        "~/.omp/agent/models.json",
        "secrets/absent/.env",
        "missing-dir/id_rsa",
      ]) {
        expect(await refusal({ ...base, path })).toBe(SENSITIVE);
      }
      // Not a credential location: still an honest not-found.
      expect(await failure({ ...base, path: "~/.omp/agent/sessions/--proj--/absent.jsonl" })).toBe("not-found");
    });

    test("OMP credential stores are refused; session transcripts and artifacts still read", async () => {
      for (const file of ompSecrets) {
        expect(await refusal({ ...base, path: `~/${file}` })).toBe(SENSITIVE);
        expect(await refusal({ ...base, path: `../${file}` })).toBe(SENSITIVE);
      }
      const sessions = join(home, ".omp", "agent", "sessions", "--proj--");
      const session = put(join(sessions, "s1.jsonl"), "{}\n");
      put(join(sessions, "s1", "local", "plan.md"), "# Plan\n");
      put(join(sessions, "s1", "local", "config.yml"), "draft: true\n");
      expect((await readWorkspaceFile({ ...base, path: `~/.omp/agent/sessions/--proj--/s1/local/plan.md` })).content).toMatchObject({ text: "# Plan\n" });
      expect((await readWorkspaceFile({ ...base, path: "local://plan.md", session })).content).toMatchObject({ text: "# Plan\n" });
      expect((await readWorkspaceFile({ ...base, path: "local://config.yml", session })).content).toMatchObject({ text: "draft: true\n" });
      expect((await readWorkspaceFile({ ...base, path: session })).content).toMatchObject({ text: "{}\n" });
    });

    test("secret basenames anywhere; templates, public keys and look-alike sources still read", async () => {
      for (const name of ["id_rsa", "id_github", "server.pem", "tls.KEY", "cert.p12", "cert.pfx", ".env", ".env.local", ".env.production", "login.keychain-db"]) {
        put(join(proj, "secrets", name), "secret\n");
        expect(await refusal({ ...base, path: `secrets/${name}` })).toBe(SENSITIVE);
      }
      for (const name of [".env.example", ".env.sample", "id_ed25519.pub", "id_map.ts", "keys.md", "env.ts"]) {
        put(join(proj, "public", name), "fine\n");
        expect((await readWorkspaceFile({ ...base, path: `public/${name}` })).content).toMatchObject({ text: "fine\n" });
      }
    });

    test("a symlink inside a project to an ssh key or into ~/.ssh is refused", async () => {
      symlinkSync(join(home, ".ssh", "id_ed25519"), join(proj, "deploy-key"));
      symlinkSync(join(home, ".ssh"), join(proj, "sshdir"));
      symlinkSync(join(home, ".omp", "agent", "auth.json"), join(proj, "notes.txt"));
      expect(await refusal({ ...base, path: "deploy-key" })).toBe(SENSITIVE);
      expect(await refusal({ ...base, path: "sshdir/config" })).toBe(SENSITIVE);
      expect(await refusal({ ...base, path: "notes.txt" })).toBe(SENSITIVE);
    });

    test("a configured root inside a denied directory does not unlock it", async () => {
      const aws = join(home, ".aws");
      expect(await refusal({ roots: [aws], root: aws, home, path: "config" })).toBe(SENSITIVE);
    });

    test("a denied directory that is itself a symlink stays denied at its target", async () => {
      const linkedHome = tempDir("ompm-fl-");
      put(join(linkedHome, "dotfiles", "ssh", "config"), "Host *\n");
      put(join(linkedHome, "proj", "a.md"), "a\n");
      symlinkSync(join(linkedHome, "dotfiles", "ssh"), join(linkedHome, ".ssh"));
      const opts = { roots: [join(linkedHome, "proj")], root: join(linkedHome, "proj"), home: linkedHome };
      expect(await refusal({ ...opts, path: "~/.ssh/config" })).toBe(SENSITIVE);
      expect(await refusal({ ...opts, path: "~/dotfiles/ssh/config" })).toBe(SENSITIVE);
    });
  });
});

describe("GET /v1/files", () => {
  test("auth, root confinement, project and live-host roots, local:// without a session, sensitive paths; logs never carry content", async () => {
    const project = tempDir("ompm-fp-");
    const hostCwd = tempDir("ompm-fc-");
    put(join(project, "README.md"), "project secret words\n");
    put(join(hostCwd, "main.ts"), "live host file\n");
    put(join(project, ".env.ompm-log-probe"), "API_KEY=env secret\n");
    const t = await startTestCompanion({ config: { projects: [{ name: "proj", cwd: project }] } });
    const fake = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, cwd: hostCwd });
    try {
      const pairing = await pairDevice(t.companion);
      const get = (root: string, path: string, session?: string) => fetch(`${t.companion.url}${CompanionRoutes.fileRead(root, path, session)}`, authed(pairing.token));

      expect((await fetch(`${t.companion.url}${CompanionRoutes.fileRead(project, "README.md")}`)).status).toBe(401);

      const ok = await get(project, "README.md");
      expect(ok.status).toBe(200);
      const body = FileReadResponse.parse(await ok.json());
      expect(body).toMatchObject({ path: "README.md", root: project, content: { kind: "text", text: "project secret words\n", truncated: false } });

      const live = await get(hostCwd, "main.ts");
      expect(live.status).toBe(200);
      expect(FileReadResponse.parse(await live.json())).toMatchObject({ path: "main.ts", root: hostCwd });

      const notRoot = await get("/etc", "hosts");
      expect(notRoot.status).toBe(403);
      expect(HttpError.parse(await notRoot.json()).error).toMatchObject({ code: "forbidden", reason: "unknown-root" });
      expect((await get(project, "missing.md")).status).toBe(404);
      expect((await get(project, "local://plan.md")).status).toBe(422);
      expect((await fetch(`${t.companion.url}/v1/files?root=${encodeURIComponent(project)}`, authed(pairing.token))).status).toBe(422);

      const sensitive = await get(project, ".env.ompm-log-probe");
      expect(sensitive.status).toBe(403);
      expect(HttpError.parse(await sensitive.json()).error).toEqual({ code: "forbidden", detail: "sensitive path", reason: "sensitive" });

      const log = readFileSync(t.companion.paths.logFile, "utf8");
      expect(log).toContain('"files.read"');
      expect(log).toContain('"forbidden-sensitive"');
      expect(log).not.toContain("ompm-log-probe");
      expect(log).not.toContain("env secret");
      expect(log).not.toContain("project secret words");
      expect(log).not.toContain("live host file");
    } finally {
      fake.stop({ cleanup: true });
      await t.close();
    }
  });

  test("the companion advertises files.read with or without a host", () => {
    expect(companionCapabilities(null).operations).toContainEqual({ id: KnownCapabilityIds.filesRead, support: "supported" });
  });

  test("the companion advertises files.list with or without a host", () => {
    expect(companionCapabilities(null).operations).toContainEqual({ id: KnownCapabilityIds.filesList, support: "supported" });
  });
});

describe("GET /v1/files local://", () => {
  test("a live host's session outside home and the roots serves its local:// files; an unknown session's do not", async () => {
    const hostCwd = tempDir("ompm-fc-");
    const sessionsDir = tempDir("ompm-fs-");
    const session = put(join(sessionsDir, "live.jsonl"), "{}\n");
    put(join(sessionsDir, "live", "local", "plan.md"), "# Plan\n");
    const stranger = put(join(sessionsDir, "other.jsonl"), "{}\n");
    put(join(sessionsDir, "other", "local", "plan.md"), "# Other\n");
    const t = await startTestCompanion();
    const fake = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, cwd: hostCwd, sessionFile: session });
    try {
      const pairing = await pairDevice(t.companion);
      const get = (session: string) => fetch(`${t.companion.url}${CompanionRoutes.fileRead(hostCwd, "local://plan.md", session)}`, authed(pairing.token));

      const ok = await get(session);
      expect(ok.status).toBe(200);
      expect(FileReadResponse.parse(await ok.json())).toMatchObject({ root: null, content: { kind: "text", text: "# Plan\n" } });
      const refused = await get(stranger);
      expect(refused.status).toBe(403);
      expect(HttpError.parse(await refused.json()).error.detail).toContain("not a live or saved OMP session");
    } finally {
      fake.stop({ cleanup: true });
      await t.close();
    }
  });
});

/** `code/reason` of a refused listing. */
async function listRefusal(opts: ListWorkspaceEntriesOptions): Promise<string> {
  try {
    await listWorkspaceEntries(opts);
  } catch (error) {
    if (error instanceof FileReadError) return `${error.code}/${error.reason}`;
    throw error;
  }
  throw new Error("expected the listing to be refused");
}

describe("listWorkspaceEntries", () => {
  const home = tempDir("ompm-lh-");
  const proj = join(home, "proj");
  for (const file of [
    "src/components/FileList.tsx",
    "docs/file-list.md",
    "lib/listing.ts",
    "README.md",
    "notes/readme-old.txt",
    "space dir/my notes.md",
  ]) {
    put(join(proj, file), "x\n");
  }
  const base = { roots: [proj], root: proj, home };
  const paths = async (query: string, opts: Partial<ListWorkspaceEntriesOptions> = {}) =>
    (await listWorkspaceEntries({ ...base, index: new WorkspaceIndex(), query, ...opts })).entries.map((e) => e.path);

  test("fuzzy subsequence matches rank basename hits first, exact and prefix names highest; dirs are listed", async () => {
    const body = await listWorkspaceEntries({ ...base, index: new WorkspaceIndex(), query: "filelist" });
    expect(FileListResponse.parse(body)).toEqual(body);
    expect(body.entries.map((e) => e.path)).toEqual(["src/components/FileList.tsx", "docs/file-list.md"]);
    expect(body.entries.every((e) => typeof e.score === "number")).toBe(true);
    expect(body).toMatchObject({ root: proj, query: "filelist", truncated: false });

    expect((await paths("readme"))[0]).toBe("README.md");
    expect(await paths("readme")).toContain("notes/readme-old.txt");
    expect((await paths("list"))[0]).toBe("lib/listing.ts");
    // A query with a slash matches the whole path; a basename miss falls back to it.
    expect(await paths("comp/fl")).toEqual(["src/components/FileList.tsx"]);
    expect(await paths("docsfile")).toEqual(["docs/file-list.md"]);
    expect(await paths("my notes")).toEqual(["space dir/my notes.md"]);
    expect(await paths("zzz")).toEqual([]);

    const dirs = await listWorkspaceEntries({ ...base, index: new WorkspaceIndex(), query: "components" });
    expect(dirs.entries[0]).toMatchObject({ path: "src/components", kind: "dir" });
  });

  test("a file's exact or prefix name outranks a folder's; equal scores list files first; short queries need a word start", async () => {
    const root = join(home, "ranked");
    for (const file of ["lib/planner/index.js", "docs/PLAN.md", "docs/planning/roadmap.md", "data/plans.csv", "src/apply.ts", "scripts/deploy.sh", "api/client.ts", "palette.json", "ui/Panel.tsx", "p/xabcd/inner.txt", "q/xabcd"]) {
      put(join(root, file), "x\n");
    }
    const ranked = (query: string) => paths(query, { roots: [root], root });
    const pl = await ranked("pl");
    expect(pl.slice(0, 4)).toEqual(["docs/PLAN.md", "data/plans.csv", "lib/planner", "docs/planning"]);
    for (const weak of ["src/apply.ts", "scripts/deploy.sh", "api/client.ts", "palette.json", "ui/Panel.tsx"]) expect(pl).not.toContain(weak);
    // A file whose name without its extension is the query counts as an exact name.
    expect((await ranked("plan"))[0]).toBe("docs/PLAN.md");
    expect((await ranked("PLAN"))[0]).toBe("docs/PLAN.md");
    // Same name, depth and length: the file first, though its path sorts after the folder's.
    expect((await ranked("abcd")).slice(0, 2)).toEqual(["q/xabcd", "p/xabcd"]);
    // Longer queries still match scattered subsequences.
    expect(await ranked("aply")).toContain("src/apply.ts");
  });

  test("an empty or blank query lists nothing", async () => {
    for (const query of ["", "   "]) {
      expect(await listWorkspaceEntries({ ...base, query })).toEqual({ root: proj, query, entries: [], truncated: false });
    }
  });

  test(".gitignore files apply below their directory; .git and node_modules are never listed", async () => {
    const root = join(home, "ignored");
    put(join(root, ".gitignore"), "# build output\ndist/\n*.log\n!keep.log\n/top-only.txt\ncache/**\n");
    put(join(root, "sub", ".gitignore"), "generated.ts\n");
    for (const file of ["dist/out.js", "debug.log", "keep.log", "top-only.txt", "sub/top-only.txt", "cache/blob.bin", "sub/generated.ts", "generated.ts", ".git/HEAD", "node_modules/pkg/index.js", "src/dist.ts"]) {
      put(join(root, file), "x\n");
    }
    const all = async (query: string) => paths(query, { roots: [root], root });
    expect(await all("log")).toEqual(["keep.log"]);
    expect(await all("dist")).toEqual(["src/dist.ts"]);
    expect((await all("top-only")).sort()).toEqual(["sub/top-only.txt"]);
    expect(await all("blob")).toEqual([]);
    expect(await all("generated")).toEqual(["generated.ts"]);
    expect(await all("head")).toEqual([]);
    expect(await all("index")).toEqual([]);
  });

  test("credential locations are left out of results, symlinks included; symlinks leaving home are left out", async () => {
    const outside = tempDir("ompm-lo-");
    put(join(outside, "elsewhere.md"), "x\n");
    for (const file of [".ssh/config", ".ssh/known_hosts", ".env", ".env.example", "server.pem", "keys/id_rsa", ".omp/agent/agent.db", ".omp/agent/sessions/s/notes.md", "secretless.md"]) {
      put(join(home, file), "x\n");
    }
    symlinkSync(join(home, ".ssh", "config"), join(proj, "ssh-link"));
    symlinkSync(join(outside, "elsewhere.md"), join(proj, "elsewhere-link.md"));
    symlinkSync(join(home, "secretless.md"), join(proj, "secretless-link.md"));
    const atHome = (query: string) => paths(query, { roots: [home], root: home });

    expect(await atHome("config")).not.toContain(".ssh/config");
    expect(await atHome("known")).toEqual([]);
    expect(await atHome(".ssh")).toEqual([]);
    expect(await atHome("env")).toEqual([".env.example"]);
    expect(await atHome("server.pem")).toEqual([]);
    expect(await atHome("id_rsa")).toEqual([]);
    expect(await atHome("agent.db")).toEqual([]);
    expect(await atHome("sessions/s/notes")).toEqual([".omp/agent/sessions/s/notes.md"]);
    expect(await paths("link")).toEqual(["secretless-link.md"]);
  });

  test("at most limit entries come back, best first; more matches or a capped walk set truncated", async () => {
    const root = join(home, "many");
    for (let i = 0; i < FILE_LIST_LIMIT + 10; i++) put(join(root, `match-${String(i).padStart(2, "0")}.ts`), "x\n");
    put(join(root, "match.ts"), "x\n");
    const many = await listWorkspaceEntries({ roots: [root], root, home, query: "match", index: new WorkspaceIndex() });
    expect(many.entries).toHaveLength(FILE_LIST_LIMIT);
    expect(many.entries[0]!.path).toBe("match.ts");
    expect(many.truncated).toBe(true);
    expect((await listWorkspaceEntries({ roots: [root], root, home, query: "match-29", index: new WorkspaceIndex() })).truncated).toBe(false);

    const capped = await listWorkspaceEntries({ roots: [root], root, home, query: "match", index: new WorkspaceIndex({ maxEntries: 5 }) });
    expect(capped.entries.map((e) => e.path)).toEqual(["match-00.ts", "match-01.ts", "match-02.ts", "match-03.ts", "match-04.ts"]);
    expect(capped.truncated).toBe(true);
  });

  test("a walk stops at its time budget, keeping the shallow entries it reached", async () => {
    const root = join(home, "slow");
    put(join(root, "top.md"), "x\n");
    put(join(root, "deep", "deeper", "bottom.md"), "x\n");
    let clock = 0;
    // Every clock read advances 1 s: the root directory is read, its subdirectories are past the 2 s budget.
    const index = new WorkspaceIndex({ now: () => (clock += 1000) });
    const body = await listWorkspaceEntries({ roots: [root], root, home, query: "md", index });
    expect(body.entries.map((e) => e.path)).toEqual(["top.md"]);
    expect(body.truncated).toBe(true);
  });

  test("a root's walk is reused within the TTL and redone after it", async () => {
    const root = join(home, "cached");
    put(join(root, "first.md"), "x\n");
    let clock = 0;
    const index = new WorkspaceIndex({ ttlMs: 30_000, now: () => clock });
    const list = async () => (await listWorkspaceEntries({ roots: [root], root, home, query: "md", index })).entries.map((e) => e.path);
    expect(await list()).toEqual(["first.md"]);
    put(join(root, "second.md"), "x\n");
    clock = 29_999;
    expect(await list()).toEqual(["first.md"]);
    clock = 30_000;
    expect((await list()).sort()).toEqual(["first.md", "second.md"]);
  });

  test("the root must be an allowed root, given absolute; the query has a length cap", async () => {
    expect(await listRefusal({ ...base, root: home, query: "a" })).toBe("forbidden/unknown-root");
    expect(await listRefusal({ ...base, root: "proj", query: "a" })).toBe("invalid-request/null");
    expect(await listRefusal({ ...base, query: "a".repeat(257) })).toBe("invalid-request/null");
    const alias = join(tempDir("ompm-la-"), "proj-link");
    symlinkSync(proj, alias);
    expect((await listWorkspaceEntries({ ...base, root: alias, query: "readme", index: new WorkspaceIndex() })).root).toBe(proj);
  });
});

describe("GET /v1/files/list", () => {
  test("auth, root confinement, query required; logs carry counts, never paths", async () => {
    const project = tempDir("ompm-lp-");
    const hostCwd = tempDir("ompm-lc-");
    put(join(project, "ompm-list-probe.md"), "x\n");
    put(join(hostCwd, "live-host-probe.ts"), "x\n");
    const t = await startTestCompanion({ config: { projects: [{ name: "proj", cwd: project }] } });
    const fake = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, cwd: hostCwd });
    try {
      const pairing = await pairDevice(t.companion);
      const get = (root: string, query: string) => fetch(`${t.companion.url}${CompanionRoutes.fileList(root, query)}`, authed(pairing.token));

      expect((await fetch(`${t.companion.url}${CompanionRoutes.fileList(project, "probe")}`)).status).toBe(401);
      const ok = await get(project, "probe");
      expect(ok.status).toBe(200);
      expect(FileListResponse.parse(await ok.json())).toEqual({
        root: project,
        query: "probe",
        entries: [expect.objectContaining({ path: "ompm-list-probe.md", kind: "file" })],
        truncated: false,
      });
      const live = FileListResponse.parse(await (await get(hostCwd, "probe")).json());
      expect(live.entries.map((e) => e.path)).toEqual(["live-host-probe.ts"]);

      const notRoot = await get("/etc", "hosts");
      expect(notRoot.status).toBe(403);
      expect(HttpError.parse(await notRoot.json()).error).toMatchObject({ code: "forbidden", reason: "unknown-root" });
      expect((await fetch(`${t.companion.url}/v1/files/list?root=${encodeURIComponent(project)}`, authed(pairing.token))).status).toBe(422);
      expect((await get(project, "x".repeat(257))).status).toBe(422);

      expect((await get(project, "probe")).status).toBe(200);

      const log = readFileSync(t.companion.paths.logFile, "utf8");
      expect(log).toContain('"files.list"');
      expect(log).toContain('"count":1');
      expect(log).not.toContain("ompm-list-probe");
      expect(log).not.toContain("live-host-probe");
      // Each line carries the route time and whether the root's walk ran or was reused; no walk before a refusal.
      const lines = log
        .split("\n")
        .filter((line) => line.includes('"files.list"'))
        .map((line) => JSON.parse(line) as { outcome: string; ms: unknown; walk: unknown });
      expect(lines.map((line) => [line.outcome, line.walk])).toEqual([
        ["ok", "cold"],
        ["ok", "cold"],
        ["forbidden", null],
        ["invalid-request", null],
        ["ok", "cached"],
      ]);
      expect(lines.every((line) => typeof line.ms === "number" && line.ms >= 0)).toBe(true);
    } finally {
      fake.stop({ cleanup: true });
      await t.close();
    }
  });
});
