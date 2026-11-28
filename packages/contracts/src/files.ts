import { z } from "zod";
import { IsoTimestamp } from "./identity";

/**
 * Workspace file reads (`GET /v1/files`) and listings (`GET /v1/files/list`), docs/PROTOCOL.md. Product-neutral: a
 * file is named by a workspace `root` (base for relative paths) and a path as authored (relative, `~/…`, absolute, or
 * `local://…` with a session file).
 */

/** Longest accepted `path` query value, in characters. */
export const FILE_READ_PATH_MAX = 512;

/** Largest text payload returned; longer files are cut at the last newline before this many bytes. */
export const FILE_READ_TEXT_MAX = 1024 * 1024;

/** `binary`: a NUL in the first 8 KiB or bytes that are not UTF-8; no content is sent. */
export const FileReadContent = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string(), truncated: z.boolean() }),
  z.strictObject({ kind: z.literal("binary") }),
]);
export type FileReadContent = z.infer<typeof FileReadContent>;

/** `GET /v1/files?root=<abs dir>&path=<as authored>[&session=<session file>]`. */
export const FileReadResponse = z.strictObject({
  /** Display path: relative to `root` when the file is inside it, else absolute. */
  path: z.string().min(1),
  absolutePath: z.string().startsWith("/"),
  /** The allowed workspace root that contains the file; null for other files under the home directory. */
  root: z.string().nullable(),
  /** Bytes on disk (the real size even when `content` is truncated). */
  size: z.number().int().nonnegative(),
  modifiedAt: IsoTimestamp,
  /** SHA-256 hex prefix over the size and the bytes read: unchanged revision = nothing to re-render. */
  revision: z.string().min(1),
  content: FileReadContent,
});
export type FileReadResponse = z.infer<typeof FileReadResponse>;

/** Most entries one `GET /v1/files/list` returns. */
export const FILE_LIST_LIMIT = 20;

/** Longest accepted `query` value, in characters. */
export const FILE_LIST_QUERY_MAX = 256;

/** One workspace file or directory matching a listing query. */
export const FileListEntry = z.strictObject({
  /** Relative to the response `root`, POSIX separators, no leading `/` or trailing `/`. */
  path: z
    .string()
    .min(1)
    .refine((path) => !path.startsWith("/") && !path.endsWith("/"), "path must be relative, without a trailing slash"),
  kind: z.enum(["file", "dir"]),
  /** Fuzzy match score; higher ranks first. */
  score: z.number().optional(),
});
export type FileListEntry = z.infer<typeof FileListEntry>;

/**
 * `GET /v1/files/list?root=<abs dir>&query=<text>`: fuzzy file/directory matches under `root`, best first. An empty
 * query lists nothing. `truncated`: more matches exist than `entries` holds, or the walk stopped at its entry or time
 * cap, so a longer query may find entries not shown.
 */
export const FileListResponse = z.strictObject({
  /** The allowed workspace root the entries are relative to. */
  root: z.string().startsWith("/"),
  /** The query as received. */
  query: z.string().max(FILE_LIST_QUERY_MAX),
  entries: z.array(FileListEntry).max(FILE_LIST_LIMIT),
  truncated: z.boolean(),
});
export type FileListResponse = z.infer<typeof FileListResponse>;
