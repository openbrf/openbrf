import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { repositoryRoot } from "./theme-fixtures";

/**
 * The fixture plugin's catalog, which the plugin suites install from.
 *
 * The integration global setup builds it before any worker starts, and the
 * suites only read it. They run in parallel, and two builds at once share the
 * fixture's dist and fixtures/.artifacts, so each removes what the other is
 * writing.
 */

const run = promisify(execFile);

export const PLUGIN_FIXTURE_CATALOG = join(
  repositoryRoot(),
  "fixtures",
  "catalog",
  "catalog.json",
);

/**
 * Builds the fixtures and their catalog when the catalog is not already there.
 *
 * The catalog and the tarball are build output rather than committed files -
 * the digest changes whenever the fixture's source does, and a committed
 * digest would be wrong the first time somebody edited it. Building on demand
 * keeps the suites runnable from a clean clone. The script writes the catalog
 * last, so one that is there names tarballs that were packed.
 */
export async function ensurePluginFixtureCatalog(): Promise<void> {
  if (existsSync(PLUGIN_FIXTURE_CATALOG)) {
    return;
  }
  const root = repositoryRoot();
  await run("node", [join(root, "scripts", "build-fixture-catalog.mjs")], {
    cwd: root,
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}
