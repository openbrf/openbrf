/**
 * Refuses a Fastify that is not the one version this repository declares.
 *
 * An override in pnpm-workspace.yaml keeps a single copy of Fastify in the
 * tree, and an override wins over every declared range: when it named a
 * version of its own, raising the range in apps/api changed nothing that was
 * installed, and nothing said so. The version is therefore written once, in
 * the `catalog`, and apps/api and the override both have to read it there.
 *
 * What is compared is what the lockfile resolved, so that an update that did
 * not land fails here. It also has to be the version @nestjs/platform-fastify
 * pins, which is the one its adapter is released against. The lockfile records
 * that dependency after the override, so the pin is read from the installed
 * package: run `pnpm install` first.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse, parseAllDocuments } from "yaml";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const ADAPTER_MANIFEST =
  "apps/api/node_modules/@nestjs/platform-fastify/package.json";

/**
 * Every Fastify version a pnpm lockfile resolves. The file holds more than one
 * YAML document: pnpm's own packages come before the workspace's.
 *
 * @param {string} lockfile
 * @returns {string[]}
 */
export function resolvedFastifyVersions(lockfile) {
  const versions = parseAllDocuments(lockfile)
    .flatMap((document) => Object.keys(document.toJS()?.packages ?? {}))
    .map((key) => /^fastify@(.+)$/.exec(key)?.[1])
    .filter((version) => version !== undefined);
  return [...new Set(versions)];
}

/**
 * What is wrong with the Fastify versions, one sentence each; empty when every
 * place agrees.
 *
 * @param {object} versions
 * @param {string | undefined} versions.catalog The `catalog` entry.
 * @param {string | undefined} versions.override The `overrides` entry.
 * @param {string | undefined} versions.declared What apps/api declares.
 * @param {string[]} versions.resolved As `resolvedFastifyVersions` returns.
 * @param {string | undefined} versions.adapterPin What
 *   @nestjs/platform-fastify declares.
 * @returns {string[]}
 */
export function fastifyFailures({
  catalog,
  override,
  declared,
  resolved,
  adapterPin,
}) {
  const failures = [];
  if (!/^\d+\.\d+\.\d+$/.test(catalog ?? "")) {
    failures.push(
      "The `catalog` in pnpm-workspace.yaml must name one exact fastify " +
        `version, and has ${String(catalog)}.`,
    );
  }
  for (const [place, value] of [
    ["The fastify override in pnpm-workspace.yaml", override],
    ["The fastify dependency in apps/api/package.json", declared],
  ]) {
    if (value !== "catalog:") {
      failures.push(
        `${place} must be "catalog:", and is ${String(value)}. A version ` +
          "written there can differ from the one that is installed.",
      );
    }
  }
  if (resolved.length !== 1 || resolved[0] !== catalog) {
    failures.push(
      `pnpm-lock.yaml resolves fastify to ${resolved.join(", ") || "nothing"}, ` +
        `and the catalog names ${String(catalog)}. Run \`pnpm install\` and ` +
        "commit the lockfile.",
    );
  }
  if (resolved.some((version) => version !== adapterPin)) {
    failures.push(
      `@nestjs/platform-fastify pins fastify ${String(adapterPin)}, and ` +
        `pnpm-lock.yaml resolves ${resolved.join(", ")}. Move the @nestjs ` +
        "packages and the fastify entry in the catalog together.",
    );
  }
  return failures;
}

/**
 * @param {string} path Relative to the repository root.
 * @returns {string}
 */
function readRepoFile(path) {
  return readFileSync(join(repoRoot, path), "utf8");
}

/**
 * The adapter's manifest, or a refusal that says how to get it.
 *
 * @returns {string}
 */
function readAdapterManifest() {
  try {
    return readRepoFile(ADAPTER_MANIFEST);
  } catch (error) {
    if (error?.code === "ENOENT") {
      process.stderr.write(
        `${ADAPTER_MANIFEST} does not exist. Run \`pnpm install\` first.\n`,
      );
      process.exit(1);
    }
    throw error;
  }
}

if (import.meta.main) {
  const workspace = parse(readRepoFile("pnpm-workspace.yaml"));
  const resolved = resolvedFastifyVersions(readRepoFile("pnpm-lock.yaml"));
  const failures = fastifyFailures({
    catalog: workspace.catalog?.fastify,
    override: workspace.overrides?.fastify,
    declared: JSON.parse(readRepoFile("apps/api/package.json")).dependencies
      ?.fastify,
    resolved,
    adapterPin: JSON.parse(readAdapterManifest()).dependencies?.fastify,
  });
  if (failures.length > 0) {
    for (const failure of failures) {
      process.stderr.write(`${failure}\n\n`);
    }
    process.exit(1);
  }
  process.stdout.write(
    `fastify resolves to ${resolved[0]} everywhere, the version ` +
      "@nestjs/platform-fastify pins.\n",
  );
}
