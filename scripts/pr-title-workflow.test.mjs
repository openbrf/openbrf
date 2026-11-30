/**
 * How .github/workflows/pr-title.yml shortens a Dependabot title over the
 * header limit, and what title `Validate PR title` then lints.
 *
 * Runs the `Shorten the title` step's own script, read out of the workflow,
 * under `bash -e` as the runner does for a `run` step that names no shell.
 * Only `gh` is replaced, by a stub that answers the title the test chose and
 * records every call, so no pull request is read or changed. The title the
 * step leaves in `$GITHUB_OUTPUT` is then linted by the workflow's own lint
 * step, with the real commitlint. Run with `node --test` from
 * `pnpm lint:guards`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = parse(
  readFileSync(join(root, ".github/workflows/pr-title.yml"), "utf8"),
);
const shortenJob = workflow.jobs["dependabot-title"];
const shortenStep = shortenJob.steps.find(({ id }) => id === "shorten");
const validateJob = workflow.jobs["pr-title"];
const lintStep = validateJob.steps.find(
  ({ name }) => name === "Lint PR title with commitlint",
);

const REPOSITORY = "openbrf/openbrf";
const PR_NUMBER = "791";
const PULL = `repos/${REPOSITORY}/pulls/${PR_NUMBER}`;

/** #791's title as Dependabot wrote it, 105 characters. */
const GROUPED =
  "chore(deps): bump axllent/mailpit from v1.33.0 to v1.34.0 in /e2e in the compose group across 1 directory";
/** The same title without the group and the directory count, 65 characters. */
const SHORTENED =
  "chore(deps): bump axllent/mailpit from v1.33.0 to v1.34.0 in /e2e";

let directory;

before(() => {
  directory = mkdtempSync(join(tmpdir(), "pr-title-workflow-"));
  // Records each call as its arguments, NUL-separated, one record per call.
  // A read prints the title the test chose, or fails when the test says so;
  // a write prints nothing, as `--silent` asks.
  writeFileSync(
    join(directory, "gh"),
    `#!/usr/bin/env bash
{ printf '%s\\0' "$@"; printf '\\036'; } >> "$GH_LOG"
for argument in "$@"; do
  if [ "$argument" = "PATCH" ]; then
    exit 0
  fi
done
if [ -n "$GH_READ_FAILS" ]; then
  echo "HTTP 502: Bad Gateway" >&2
  exit 1
fi
printf '%s\\n' "$GH_TITLE"
`,
  );
  chmodSync(join(directory, "gh"), 0o755);
  writeFileSync(join(directory, "shorten.sh"), shortenStep.run);
});

after(() => rmSync(directory, { recursive: true, force: true }));

/** Runs the step against a pull request titled `title`. */
const shorten = (title, { readFails = false } = {}) => {
  const log = join(directory, "gh.log");
  const output = join(directory, "output");
  rmSync(log, { force: true });
  writeFileSync(output, "");
  const run = spawnSync("bash", ["-e", join(directory, "shorten.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      GH_LOG: log,
      GH_TITLE: title,
      GH_READ_FAILS: readFails ? "1" : "",
      GH_TOKEN: "test-token",
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: REPOSITORY,
      PR_NUMBER,
    },
  });
  const calls = existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\x1e")
        .filter(Boolean)
        .map((call) => call.split("\0").slice(0, -1))
    : [];
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    calls,
    patches: calls.filter((call) => call.includes("PATCH")),
    outputs,
  };
};

/** Runs the workflow's lint step on `title`, with the real commitlint. */
const lint = (title) =>
  spawnSync("bash", ["-e", "-c", lintStep.run], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PR_TITLE: title },
  });

/** The job's `title` output, read from the step outputs it names. */
const jobTitle = (outputs) => {
  const step = /^\$\{\{\s*steps\.shorten\.outputs\.(\w+)\s*\}\}$/.exec(
    shortenJob.outputs.title,
  );
  assert.ok(step, "the job's title output is the shorten step's output");
  return outputs[step[1]];
};

test("the title the job leaves is the one Validate PR title lints", () => {
  assert.ok(shortenStep, "the dependabot-title job has a step `shorten`");
  assert.ok(lintStep, "the pr-title job lints the title");
  assert.deepEqual([validateJob.needs].flat(), ["dependabot-title"]);
  // Never skipped: a skipped required check counts as passed.
  assert.match(validateJob.if, /^\$\{\{\s*!cancelled\(\)\s*\}\}$/);
  // The job's output first, and the event's title only when it left none.
  assert.match(
    lintStep.env.PR_TITLE,
    /^\$\{\{\s*needs\.dependabot-title\.outputs\.title\s*\|\|\s*github\.event\.pull_request\.title\s*\}\}$/,
  );
  // The title reaches commitlint through the environment, not the script.
  assert.match(lintStep.run, /"\$PR_TITLE"/);
  assert.doesNotMatch(lintStep.run, /\$\{\{/);
});

test("a grouped title over the limit is saved without the group and directory count", () => {
  assert.equal(GROUPED.length, 105);
  assert.equal(SHORTENED.length, 65);

  const run = shorten(GROUPED);

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.patches, [
    ["api", "--method", "PATCH", PULL, "-f", `title=${SHORTENED}`, "--silent"],
  ]);
  assert.equal(jobTitle(run.outputs), SHORTENED);

  // The title Dependabot wrote fails the header limit; the one left passes.
  const before = lint(GROUPED);
  assert.notEqual(before.status, 0, "the grouped title fails commitlint");
  assert.match(before.stdout + before.stderr, /header-max-length/);
  const after = lint(jobTitle(run.outputs));
  assert.equal(after.status, 0, after.stdout + after.stderr);
});

test("the title is read from the pull request, not taken from the event", () => {
  const run = shorten(GROUPED);

  assert.deepEqual(run.calls[0], ["api", PULL, "--jq", ".title"]);
});

test("a title over the limit across several directories loses both suffixes", () => {
  const title =
    "chore(deps): bump semgrep/semgrep from 1.184.0 to 1.185.0 in /docker/semgrep in the semgrep group across 2 directories";
  const short =
    "chore(deps): bump semgrep/semgrep from 1.184.0 to 1.185.0 in /docker/semgrep";
  assert.ok(title.length > 100);

  const run = shorten(title);

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    run.patches.map((call) => call.at(-2)),
    [`title=${short}`],
  );
  assert.equal(jobTitle(run.outputs), short);
});

test("a title within the limit is left as it is and not written", () => {
  for (const title of [
    SHORTENED,
    "chore(deps): bump the actions group across 1 directory with 4 updates",
  ]) {
    const run = shorten(title);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.patches, [], title);
    assert.equal(jobTitle(run.outputs), title);
  }
});

test("a grouped title of exactly 100 characters is not shortened", () => {
  const head = "chore(deps): bump ";
  const tail = " from 1.0.0 to 1.0.1 in the compose group across 1 directory";
  const title = `${head}${"a".repeat(100 - head.length - tail.length)}${tail}`;
  assert.equal(title.length, 100);

  const run = shorten(title);

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.patches, []);
  assert.equal(jobTitle(run.outputs), title);
});

test("a title over the limit without the suffixes is left for commitlint to refuse", () => {
  const title = `chore(deps): bump ${"a".repeat(80)} from 1.0.0 to 1.0.1`;
  assert.ok(title.length > 100);

  const run = shorten(title);

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.patches, []);
  assert.equal(jobTitle(run.outputs), title);
  assert.notEqual(lint(jobTitle(run.outputs)).status, 0);
});

test("a title holding shell syntax is written as text and never run", () => {
  const marker = join(directory, "ran");
  const title = `chore(deps): bump "quoted" $(touch ${marker}) \`touch ${marker}\` from 1.0.0 to 1.0.1 in the compose group across 1 directory`;
  const short = `chore(deps): bump "quoted" $(touch ${marker}) \`touch ${marker}\` from 1.0.0 to 1.0.1`;
  assert.ok(title.length > 100);

  const run = shorten(title);

  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(marker), false, "nothing in the title ran");
  assert.deepEqual(
    run.patches.map((call) => call.at(-2)),
    [`title=${short}`],
  );
  assert.equal(jobTitle(run.outputs), short);
});

test("a failed read fails the step and leaves no title", () => {
  const run = shorten(GROUPED, { readFails: true });

  assert.notEqual(run.status, 0);
  assert.deepEqual(run.patches, []);
  // Validate PR title then lints the event's title instead.
  assert.equal(jobTitle(run.outputs), undefined);
});
