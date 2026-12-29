/**
 * How the Fastify version check reads the lockfile and when it refuses.
 *
 * Run with `node --test` from `pnpm lint:guards`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  fastifyFailures,
  resolvedFastifyVersions,
} from "./check-fastify-version.mjs";

const AGREEING = {
  catalog: "5.12.10",
  override: "catalog:",
  declared: "catalog:",
  resolved: ["5.12.10"],
  adapterPin: "5.12.10",
};

test("one version everywhere is not refused", () => {
  assert.deepEqual(fastifyFailures(AGREEING), []);
});

test("an override that holds another version than apps/api asks for is refused", () => {
  const failures = fastifyFailures({
    catalog: undefined,
    override: "5.12.7",
    declared: "^5.12.8",
    resolved: ["5.12.7"],
    adapterPin: "5.12.8",
  });
  assert.equal(failures.length, 5);
  assert.match(failures[1], /override .* is 5\.12\.7/);
  assert.match(failures[2], /apps\/api\/package\.json .* is \^5\.12\.8/);
});

test("an override or a dependency with a version of its own is refused", () => {
  for (const place of ["override", "declared"]) {
    assert.equal(
      fastifyFailures({ ...AGREEING, [place]: "5.12.10" }).length,
      1,
      place,
    );
  }
});

test("a range in the catalog is refused", () => {
  const failures = fastifyFailures({ ...AGREEING, catalog: "^5.12.10" });
  assert.match(failures[0], /one exact fastify version/);
});

test("a lockfile that resolves another version than the catalog is refused", () => {
  const failures = fastifyFailures({
    ...AGREEING,
    resolved: ["5.12.7"],
    adapterPin: "5.12.7",
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /resolves fastify to 5\.12\.7/);
});

test("a second copy, or none, is refused", () => {
  assert.notDeepEqual(
    fastifyFailures({ ...AGREEING, resolved: ["5.12.7", "5.12.10"] }),
    [],
  );
  assert.notDeepEqual(fastifyFailures({ ...AGREEING, resolved: [] }), []);
});

test("a version the Nest adapter does not pin is refused", () => {
  for (const adapterPin of ["5.12.8", undefined]) {
    const failures = fastifyFailures({ ...AGREEING, adapterPin });
    assert.equal(failures.length, 1);
    assert.match(failures[0], /@nestjs\/platform-fastify pins/);
  }
});

test("the lockfile is read across its documents, and only fastify itself", () => {
  const lockfile = [
    "---",
    "lockfileVersion: '9.0'",
    "packages:",
    "  pnpm@12.30.1: {}",
    "---",
    "lockfileVersion: '9.0'",
    "packages:",
    "  '@fastify/static@11.0.0': {}",
    "  fastify-plugin@6.0.0: {}",
    "  fastify@5.12.10: {}",
    "",
  ].join("\n");
  assert.deepEqual(resolvedFastifyVersions(lockfile), ["5.12.10"]);
});
