/**
 * The build id of the quota daemon's code: a hash of every .js file under src/, read
 * from disk. A daemon started from older files hashes differently from a window that
 * loaded newer ones, so the window can tell it is stale.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listJsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listJsFiles(path);
    return entry.name.endsWith(".js") ? [path] : [];
  });
}

/**
 * @param {string} [dir]
 * @returns {string}
 */
export function computeBuildId(dir = SRC_DIR) {
  const hash = createHash("sha256");
  for (const file of listJsFiles(dir).sort()) {
    hash.update(relative(dir, file));
    hash.update(readFileSync(file));
  }
  return hash.digest("hex");
}
