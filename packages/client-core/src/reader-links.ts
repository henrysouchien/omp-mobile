/** Where a link inside a file opened in the reader points. */
export type ReaderLinkTarget =
  /** A file, resolved against the linking document's directory; `line`/`column` are 1-based. */
  | { path: string; line?: number; column?: number }
  /** A heading (or other fragment) in the same file. */
  | { anchor: string };

/** A URI scheme; `name:12` / `name:12:3` / `name:12-20` is a file position suffix, not a scheme. */
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):(?!\d+(?:[:-]\d+)?$)/;
const POSITION_SUFFIX = /:(\d+)(?::(\d+)|-\d+)?$/;
const LINE_FRAGMENT = /^L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i;
const LOCAL_PREFIX = "local://";

/**
 * Resolves `href`, as written in the document at `baseFilePath`, to a reader target. Relative hrefs resolve
 * against the document's own directory (the way a Markdown viewer does), not the workspace root; `~/…`,
 * absolute and `local://…` hrefs stay rooted where they are. A bare `#L12` is a line in the same document,
 * any other bare `#fragment` an in-document anchor. External or unknown schemes are null, so the caller
 * hands them to the platform. A relative `baseFilePath` keeps the result relative (to the same root).
 */
export function resolveReaderLink(baseFilePath: string, href: string): ReaderLinkTarget | null {
  const target = href.trim();
  if (!target) return null;
  const hashAt = target.indexOf("#");
  const fragment = hashAt >= 0 ? safeDecode(target.slice(hashAt + 1)) : "";
  let rawPath = hashAt >= 0 ? target.slice(0, hashAt) : target;
  const queryAt = rawPath.indexOf("?");
  if (queryAt >= 0) rawPath = rawPath.slice(0, queryAt);
  const lineMatch = LINE_FRAGMENT.exec(fragment);

  if (!rawPath) {
    if (lineMatch) return withPosition(baseFilePath, lineMatch[1], lineMatch[2]);
    return fragment ? { anchor: fragment } : null;
  }
  if (rawPath.startsWith("//")) return null;

  let path: string;
  const scheme = SCHEME.exec(rawPath)?.[1]?.toLowerCase();
  if (scheme === "file") {
    // file:///abs or file://localhost/abs; a remote host is not a local file.
    const rest = rawPath.slice("file:".length);
    const authority = rest.startsWith("//") ? rest.slice(2).split("/", 1)[0]! : "";
    if (authority && authority.toLowerCase() !== "localhost") return null;
    path = safeDecode(rest.startsWith("//") ? rest.slice(2 + authority.length) : rest);
    if (!path.startsWith("/")) return null;
  } else if (scheme === "local") {
    path = safeDecode(rawPath.replace(/^local:(?:\/\/)?/i, LOCAL_PREFIX));
  } else if (scheme) {
    return null;
  } else {
    path = safeDecode(rawPath);
  }

  const position = POSITION_SUFFIX.exec(path);
  if (position) path = path.slice(0, position.index);
  const resolved = resolvePath(baseFilePath, path);
  if (resolved === null) return null;
  if (position) return withPosition(resolved, position[1], position[2]);
  if (lineMatch) return withPosition(resolved, lineMatch[1], lineMatch[2]);
  return { path: resolved };
}

function withPosition(path: string, line: string | undefined, column: string | undefined): ReaderLinkTarget {
  const target: { path: string; line?: number; column?: number } = { path };
  const l = line ? Number(line) : 0;
  if (l > 0) {
    target.line = l;
    const c = column ? Number(column) : 0;
    if (c > 0) target.column = c;
  }
  return target;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** `[prefix, segments]`: prefix is `/`, `~/`, `local://` or "" (relative to the caller's root). */
function splitRoot(path: string): [string, string] {
  if (path.startsWith(LOCAL_PREFIX)) return [LOCAL_PREFIX, path.slice(LOCAL_PREFIX.length)];
  if (path === "~" || path.startsWith("~/")) return ["~/", path.slice(2)];
  if (path.startsWith("/")) return ["/", path.slice(1)];
  return ["", path];
}

function resolvePath(baseFilePath: string, path: string): string | null {
  const [prefix, rest] = splitRoot(path);
  if (prefix) return normalize(prefix, rest.split("/"));
  const [basePrefix, baseRest] = splitRoot(baseFilePath.trim());
  const baseDir = baseRest.split("/").slice(0, -1);
  return normalize(basePrefix, [...baseDir, ...path.split("/")]);
}

/** Collapses `.`, `..` and empty segments. `..` above `/` or `local://` is dropped; above `~/` or a relative root it is kept. */
function normalize(prefix: string, segments: string[]): string | null {
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (prefix === "" || prefix === "~/") out.push("..");
      continue;
    }
    out.push(segment);
  }
  if (out.length === 0) return prefix === "/" ? null : prefix === "~/" ? "~" : null;
  return prefix + out.join("/");
}
