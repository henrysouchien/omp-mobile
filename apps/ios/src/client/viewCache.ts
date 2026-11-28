import { File, Paths } from "expo-file-system";

import type { ViewCacheStorage } from "@omp-mobile/client-core";

/**
 * client-core's last known view (Home lists + conversations) in `<documents>/view-cache.json`, so a cold
 * launch without the Mac shows them stale. Contents are opaque here; client-core validates them.
 */
const cacheFile = new File(Paths.document, "view-cache.json");

/** Serializes writes so the latest view always lands last. */
let writes: Promise<void> = Promise.resolve();

function enqueue(write: () => void): void {
  writes = writes.then(write).catch(() => undefined);
}

export const viewCache: ViewCacheStorage = {
  async load() {
    try {
      return cacheFile.exists ? await cacheFile.text() : null;
    } catch {
      return null;
    }
  },
  save(json) {
    enqueue(() => {
      // Write-then-rename so a crash never leaves a truncated cache. A fresh temp File per write: moveSync
      // repoints the instance at its destination (see useDraft.ts).
      const temp = new File(Paths.document, "view-cache.json.tmp");
      temp.write(json);
      temp.moveSync(cacheFile, { overwrite: true });
    });
  },
  clear() {
    enqueue(() => {
      if (cacheFile.exists) cacheFile.delete();
    });
  },
};
