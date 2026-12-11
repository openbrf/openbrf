import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { getRollbackPlans, PgBoss } from "pg-boss";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from "vite-plus/test";

import { PrismaClient } from "../generated/prisma/client";
import { loadEnvForIntegrationTests } from "../testing/integration-env";
import { scratchDatabases, withClient } from "../testing/scratch-databases";
import { JOB_SCHEMA } from "./job-queue.service";

/**
 * Runs scripts/install-job-schema.mjs against a job schema that already
 * exists, the way a deploy upgrading pg-boss does.
 *
 * A migration that adds an index to an existing job table does not build it:
 * it records one build per job table in pgboss.bam, for pg-boss's background
 * runner. The application runs with migration disabled in production, so the
 * installer is the only process that runs those builds, and a deploy that goes
 * on before they finish leaves the schema without the index. The fresh install
 * the integration template gets queues nothing, so it cannot show any of this.
 *
 * Each test gets a database of its own: the installer always works on the
 * "pgboss" schema, and the worker's database already holds one.
 */

/** The migration whose index builds the tests leave to the installer. */
const UPGRADE_VERSION = 45;
/**
 * The schema version the installed pg-boss ends on. Migrations after
 * UPGRADE_VERSION queue builds of their own, which the installer finishes too,
 * so the tests start from the version before UPGRADE_VERSION and expect this
 * one after. A pg-boss release that adds a migration fails them until it is
 * raised, so its builds are looked at before the upgrade ships.
 */
const LATEST_VERSION = 48;
/** The index that migration adds to every job table. */
const INDEX_SUFFIX = "_i13";

/** The package root, where `pnpm test:int` runs. */
const apiDirectory = process.cwd();

/** Empty databases on the test cluster, dropped again after each test. */
const scratch = scratchDatabases();

interface InstallerRun {
  code: number | null;
  output: string;
}

/**
 * How long one installer run may take before the test stops it. Below every
 * test's own timeout, with each run in a test counted, so an installer that
 * waits on something fails the test with what it printed rather than with a
 * bare timeout. A run takes ten to twenty seconds: the runner polls every ten.
 */
const INSTALLER_DEADLINE_MS = 50_000;

/**
 * Runs the installer to its exit, as the deploy does. `onOutput` sees its
 * output as it arrives, all of it so far each time.
 */
function runInstaller(
  databaseUrl: string,
  onOutput?: (output: string) => void,
): Promise<InstallerRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [join("scripts", "install-job-schema.mjs")],
      {
        cwd: apiDirectory,
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl,
          DATABASE_URL_RUNTIME: undefined,
        },
      },
    );
    let output = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString();
      onOutput?.(output);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `The installer had not exited after ${String(INSTALLER_DEADLINE_MS / 1000)} s. ` +
            `Its output so far:\n${output}`,
        ),
      );
    }, INSTALLER_DEADLINE_MS);
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      resolve({ code, output });
    });
  });
}

/**
 * A job schema at the version before UPGRADE_VERSION, with a job table that
 * already exists: the shared one every queue writes to. The install refuses a
 * partitioned queue, which would have a job table of its own, so there is only
 * the one. Returns the names of the job tables.
 *
 * The schema is installed current, given its queues and then rolled back,
 * which leaves exactly what a database still on the older pg-boss holds.
 */
async function schemaBeforeUpgrade(
  databaseUrl: string,
  queues: string[],
): Promise<string[]> {
  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: JOB_SCHEMA,
    migrate: true,
    supervise: false,
    schedule: false,
  });
  await boss.start();
  try {
    for (const name of queues) {
      await boss.createQueue(name);
    }
  } finally {
    await boss.stop({ graceful: false });
  }

  return withClient(databaseUrl, async (client) => {
    for (let version = LATEST_VERSION; version >= UPGRADE_VERSION; version--) {
      await client.query(getRollbackPlans(JOB_SCHEMA, version));
    }
    const { rows } = await client.query<{ table_name: string }>(
      `select 'job_common' as table_name`,
    );
    return rows.map((row) => row.table_name);
  });
}

/** The queue whose jobs the unique index the upgrade adds cannot take. */
const DUPLICATES_QUEUE = "install-test-duplicates";

/**
 * A job schema before the upgrade, as schemaBeforeUpgrade leaves it, holding
 * two jobs that the unique index the upgrade adds cannot both satisfy. The
 * migration adds its column only if it is missing, so it can be put in place
 * first; the build on job_common then fails on the duplicate.
 */
async function schemaWithDuplicateJobs(databaseUrl: string): Promise<string[]> {
  const tables = await schemaBeforeUpgrade(databaseUrl, [DUPLICATES_QUEUE]);
  await withClient(databaseUrl, async (client) => {
    await client.query(
      `alter table ${JOB_SCHEMA}.job add column upsert_by_key bool`,
    );
    await client.query(
      `insert into ${JOB_SCHEMA}.job (name, singleton_key, upsert_by_key)
       values ($1, 'apartment-1201', true), ($1, 'apartment-1201', true)`,
      [DUPLICATES_QUEUE],
    );
  });
  return tables;
}

/** Takes the duplicate jobs away again, so the build can succeed. */
async function deleteDuplicateJobs(client: Client): Promise<void> {
  await client.query(`delete from ${JOB_SCHEMA}.job where name = $1`, [
    DUPLICATES_QUEUE,
  ]);
}

async function schemaVersion(client: Client): Promise<number> {
  const { rows } = await client.query<{ version: number }>(
    `select version from ${JOB_SCHEMA}.version`,
  );
  return rows[0]?.version ?? 0;
}

interface BamRow {
  table_name: string;
  status: string;
  error: string | null;
}

async function indexBuilds(client: Client): Promise<BamRow[]> {
  const { rows } = await client.query<BamRow>(
    `select table_name, status, error from ${JOB_SCHEMA}.bam
     where version = $1 order by table_name`,
    [UPGRADE_VERSION],
  );
  return rows;
}

interface IndexState {
  table: string;
  valid: boolean;
  ready: boolean;
}

/** The UPGRADE_VERSION index on each job table, as the catalog has it. */
async function upgradeIndexes(client: Client): Promise<IndexState[]> {
  const { rows } = await client.query<IndexState>(
    `select t.relname as table, x.indisvalid as valid, x.indisready as ready
     from pg_index x
     join pg_class i on i.oid = x.indexrelid
     join pg_class t on t.oid = x.indrelid
     join pg_namespace n on n.oid = t.relnamespace
     where n.nspname = $1 and i.relname = t.relname || $2
     order by t.relname`,
    [JOB_SCHEMA, INDEX_SUFFIX],
  );
  return rows;
}

/**
 * The upgrade is complete: every build it queued is done, and the index it
 * adds is on every job table, valid and ready for use.
 */
async function expectUpgradeFinished(
  databaseUrl: string,
  tables: string[],
): Promise<void> {
  await withClient(databaseUrl, async (client) => {
    expect(await schemaVersion(client)).toBe(LATEST_VERSION);
    expect(await indexBuilds(client)).toEqual(
      tables.map((table) => ({
        table_name: table,
        status: "completed",
        error: null,
      })),
    );
    expect(await upgradeIndexes(client)).toEqual(
      tables.map((table) => ({ table, valid: true, ready: true })),
    );
  });
}

afterEach(async () => {
  await scratch.dropAll();
});

/**
 * The job schema install, scripts/install-job-schema.mjs, as the migrate
 * service runs it: as the owner, before the application starts.
 *
 * pg-boss, migrating as the owner, turns two kinds of row into SQL of its own:
 * a queue's job table name, which it splices into index statements for every
 * partitioned queue, and a pending index build in pgboss.bam, which it runs as
 * written. The runtime role writes queue rows by design, and could write index
 * builds until the hardening took that away, so the install has to look at
 * both before pg-boss does. The rows here are planted as the suite's owner
 * connection, standing in for whatever the runtime role could have written.
 */

const env = loadEnvForIntegrationTests();

const suffix = process.hrtime.bigint().toString(36);
const QUEUE = `install-probe-${suffix}`;
const BUILD = `install_probe_${suffix}`;
const PROBE_ROLE = `openbrf_bam_probe_${suffix.replace(/[^a-z0-9]/gi, "")}`;
/** What a planted index build would leave behind, had it run. */
const PLANTED_TABLE = `public.install_probe_${suffix.replace(/[^a-z0-9]/gi, "")}`;
/** A role holding the runtime role's writes on pgboss.queue. */
const WRITER_ROLE = `openbrf_queue_probe_${suffix.replace(/[^a-z0-9]/gi, "")}`;
const WRITER_PASSWORD = randomBytes(16).toString("hex");
/** A role handed TRIGGER on a table it does not own. */
const TRIGGER_ROLE = `openbrf_trigger_probe_${suffix.replace(/[^a-z0-9]/gi, "")}`;
/** The trigger the install puts on pgboss.queue. */
const QUEUE_GUARD = "refuse_own_job_table";
/** PostgreSQL's check_violation, which that trigger raises. */
const CHECK_VIOLATION = "23514";

let owner: PrismaClient;

/** Whether the install's trigger is on pgboss.queue, and switched on. */
async function queueGuarded(): Promise<boolean> {
  const [row] = await owner.$queryRawUnsafe<{ present: boolean }[]>(
    `SELECT EXISTS (
       SELECT FROM pg_trigger
       WHERE tgrelid = 'pgboss.queue'::regclass
         AND tgname = $1 AND tgenabled = 'O'
     ) AS present`,
    QUEUE_GUARD,
  );
  return row?.present === true;
}

/** Runs the install the way the migrate service does, and says how it went. */
function install(): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), "scripts", "install-job-schema.mjs")],
    {
      env: { ...process.env, DATABASE_URL: env.DATABASE_URL },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * The index builds this suite planted, whatever became of them: by name for
 * the ones that carry the suite's own, by id for the ones that carry a
 * migration's.
 */
async function plantedBuilds(): Promise<number> {
  const [row] = await owner.$queryRawUnsafe<{ count: number }[]>(
    "SELECT count(*)::int AS count FROM pgboss.bam WHERE name = $1 OR id = ANY($2::uuid[])",
    BUILD,
    migrationBuildIds,
  );
  return row?.count ?? 0;
}

/**
 * Roles other than the owner that can write pgboss.bam, by the install
 * script's own test: a table or column grant of INSERT or UPDATE.
 */
async function foreignWriters(): Promise<string[]> {
  const rows = await owner.$queryRawUnsafe<{ grantee: string }[]>(
    `SELECT DISTINCT pg_get_userbyid(g.grantee) AS grantee
     FROM pg_class c
     CROSS JOIN LATERAL (
       SELECT c.relacl AS acl
       UNION ALL
       SELECT a.attacl FROM pg_attribute a WHERE a.attrelid = c.oid
     ) AS acls
     CROSS JOIN LATERAL aclexplode(acls.acl) AS g
     WHERE c.oid = 'pgboss.bam'::regclass
       AND g.grantee <> c.relowner
       AND g.privilege_type IN ('INSERT', 'UPDATE')`,
  );
  return rows.map((row) => row.grantee);
}

/** The rows `plantMigrationBuild` planted, for the cleanup and the count. */
const migrationBuildIds: string[] = [];

/**
 * A pending index build that is the one pg-boss's own migration 45 queues for
 * the shared job table, which is already built on this schema, so running it
 * again changes nothing. From 12.41 pg-boss runs only a command that matches
 * one of its migrations, by name, version, table and text, and leaves any
 * other pending, so a made-up command can no longer stand in for an owner's
 * build that is left to run.
 */
async function plantMigrationBuild(): Promise<void> {
  const [row] = await owner.$queryRawUnsafe<{ id: string }[]>(
    `INSERT INTO pgboss.bam (name, version, status, table_name, command)
     VALUES ('upsert_index_build', $1, 'pending', 'job_common', $2)
     RETURNING id`,
    UPGRADE_VERSION,
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS job_common_i13 ON pgboss.job_common (name, singleton_key) WHERE state = 'created' AND upsert_by_key`,
  );
  if (row === undefined) {
    throw new Error("The index build was not planted.");
  }
  migrationBuildIds.push(row.id);
}

/** A pending index build with a command of the suite's own. */
async function plantBuild(command: string): Promise<void> {
  await owner.$executeRawUnsafe(
    `INSERT INTO pgboss.bam (name, version, status, table_name, command)
     VALUES ($1, 0, 'pending', 'job_common', $2)`,
    BUILD,
    command,
  );
}

beforeAll(async () => {
  owner = new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
  });
  await owner.$executeRawUnsafe(`CREATE ROLE ${TRIGGER_ROLE} NOLOGIN`);
  // The schema the cases below plant rows in, installed as a deploy would.
  const installed = install();
  expect(installed.status, installed.output).toBe(0);
}, 90_000);

afterAll(async () => {
  await owner.$executeRawUnsafe(
    "DELETE FROM pgboss.queue WHERE name = $1",
    QUEUE,
  );
  await owner.$executeRawUnsafe(
    "DELETE FROM pgboss.bam WHERE name = $1 OR id = ANY($2::uuid[])",
    BUILD,
    migrationBuildIds,
  );
  await owner.$executeRawUnsafe(`DROP TABLE IF EXISTS ${PLANTED_TABLE}`);
  await owner.$executeRawUnsafe(`DROP ROLE IF EXISTS ${PROBE_ROLE}`);
  await owner.$executeRawUnsafe(`DROP ROLE IF EXISTS ${WRITER_ROLE}`);
  await owner.$executeRawUnsafe(`DROP ROLE IF EXISTS ${TRIGGER_ROLE}`);
  await owner.$disconnect();
});

describe("install-job-schema", () => {
  it("installs a fresh schema with no index builds left over", async () => {
    const databaseUrl = await scratch.create("job_fresh");

    const run = await runInstaller(databaseUrl);

    expect(run.output).toContain('Job schema "pgboss" is installed');
    expect(run.code).toBe(0);
    await withClient(databaseUrl, async (client) => {
      expect(await schemaVersion(client)).toBe(LATEST_VERSION);
      expect(await indexBuilds(client)).toEqual([]);
      expect(await upgradeIndexes(client)).toEqual([
        { table: "job_common", valid: true, ready: true },
      ]);
    });
  }, 60_000);

  it("stops a fresh install whose tables would give another role TRIGGER by default", async () => {
    const databaseUrl = await scratch.create("job_default_trigger");
    // A default privilege of the owner's, which every table pg-boss creates
    // takes on. No table holds it before the install, so the defaults are
    // read before pg-boss creates any.
    await withClient(databaseUrl, (client) =>
      client.query(
        `alter default privileges grant trigger on tables to ${TRIGGER_ROLE}`,
      ),
    );

    const run = await runInstaller(databaseUrl);

    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain(
      `${TRIGGER_ROLE} is given TRIGGER by default on the tables the schema ` +
        "owner creates in every schema.",
    );
    expect(run.output).toContain("So the install stops here.");
    expect(run.output).not.toContain('Job schema "pgboss" is installed');
    await withClient(databaseUrl, async (client) => {
      const { rows } = await client.query<{ queue: boolean }>(
        "select to_regclass('pgboss.queue') is not null as queue",
      );
      expect(rows, "pg-boss created nothing").toEqual([{ queue: false }]);
    });
  }, 60_000);

  it("finishes every index build an upgrade queues before it exits", async () => {
    const databaseUrl = await scratch.create("job_upgrade");
    const tables = await schemaBeforeUpgrade(databaseUrl, [
      "install-test-plain",
    ]);
    expect(tables).toEqual(["job_common"]);

    const run = await runInstaller(databaseUrl);

    expect(run.output).toContain('Job schema "pgboss" is installed');
    expect(run.code).toBe(0);
    await expectUpgradeFinished(databaseUrl, tables);
  }, 120_000);

  it("fails on an index build that fails, and finishes it on the next run", async () => {
    const databaseUrl = await scratch.create("job_failed_build");
    const tables = await schemaWithDuplicateJobs(databaseUrl);

    const failed = await runInstaller(databaseUrl);

    expect(failed.output).toContain(
      'Job schema "pgboss" was not fully migrated',
    );
    expect(failed.code).not.toBe(0);
    await withClient(databaseUrl, async (client) => {
      const builds = await indexBuilds(client);
      expect(builds.find((build) => build.table_name === "job_common")).toEqual(
        {
          table_name: "job_common",
          status: "failed",
          error: expect.stringContaining("job_common_i13") as unknown,
        },
      );
      expect(
        (await upgradeIndexes(client)).find(
          (index) => index.table === "job_common",
        )?.valid,
      ).not.toBe(true);

      await deleteDuplicateJobs(client);
    });

    const retried = await runInstaller(databaseUrl);

    expect(retried.output).toContain('Job schema "pgboss" is installed');
    expect(retried.code).toBe(0);
    await expectUpgradeFinished(databaseUrl, tables);
  }, 180_000);

  it("waits for an index build already running when another one fails", async () => {
    const databaseUrl = await scratch.create("job_failed_beside_running");
    const tables = await schemaWithDuplicateJobs(databaseUrl);
    // A transaction holding a snapshot from before the install. A concurrent
    // index build waits at its end for every older snapshot in the database,
    // so the build the runner goes on to after the failed one is still running
    // when the install stops on the failure. Stopped without waiting for it,
    // the install left its row in progress, and the next install built nothing
    // until the row was five minutes old. The snapshot is let go once the
    // install has reported the failure, so the build can finish while the
    // install stops.
    const holder = new Client({ connectionString: databaseUrl });
    await holder.connect();
    let released: Promise<unknown> | undefined;
    try {
      await holder.query("begin isolation level repeatable read");
      await holder.query("select 1");

      const failed = await runInstaller(databaseUrl, (output) => {
        if (
          released === undefined &&
          output.includes('Job schema "pgboss" was not fully migrated')
        ) {
          released = holder.query("commit");
        }
      });

      expect(failed.code, failed.output).toBe(1);
      await withClient(databaseUrl, async (client) => {
        const { rows } = await client.query<{ name: string }>(
          `select name from ${JOB_SCHEMA}.bam where status = 'in_progress'`,
        );
        expect(rows, "index builds left in progress").toEqual([]);
        await deleteDuplicateJobs(client);
      });
    } finally {
      await released;
      await holder.end();
    }

    const retried = await runInstaller(databaseUrl);

    expect(retried.output).toContain('Job schema "pgboss" is installed');
    expect(retried.code).toBe(0);
    await expectUpgradeFinished(databaseUrl, tables);
  }, 180_000);
});

describe("the job schema install", () => {
  it.each([
    { what: "a partitioned queue", change: "partition = true" },
    {
      what: "a queue naming a job table of its own",
      change: `table_name = 'job_${suffix}'`,
    },
  ])(
    "stops on $what",
    async ({ change }) => {
      // An ordinary queue first, as a feature module declares one at runtime,
      // then rewritten as it could have been before the install's trigger
      // was there: the trigger refuses the owner too, so it is dropped first,
      // and the install puts it back before it looks.
      await owner.$executeRawUnsafe(
        `SELECT pgboss.create_queue($1, '{"policy": "standard"}'::jsonb)`,
        QUEUE,
      );
      try {
        await owner.$executeRawUnsafe(
          `DROP TRIGGER ${QUEUE_GUARD} ON pgboss.queue`,
        );
        await owner.$executeRawUnsafe(
          `UPDATE pgboss.queue SET ${change} WHERE name = $1`,
          QUEUE,
        );

        const refused = install();
        expect(refused.status, refused.output).toBe(1);
        expect(refused.output).toContain("pgboss.queue holds 1 queue(s)");
        expect(await queueGuarded(), "the trigger is back").toBe(true);
      } finally {
        await owner.$executeRawUnsafe(
          "DELETE FROM pgboss.queue WHERE name = $1",
          QUEUE,
        );
      }
    },
    90_000,
  );

  it.each([
    { grantee: TRIGGER_ROLE, table: "pgboss.queue" },
    { grantee: "PUBLIC", table: "public.member_register_entry" },
  ])(
    "stops while $grantee holds TRIGGER on $table",
    async ({ grantee, table }) => {
      // TRIGGER is all CREATE OR REPLACE TRIGGER asks for, so whoever holds it
      // can replace the queue's guard, or the archive's, without owning the
      // table. Nothing Open BRF runs grants it; a grant made by hand is what
      // this stands for.
      await owner.$executeRawUnsafe(`GRANT TRIGGER ON ${table} TO ${grantee}`);
      try {
        const refused = install();
        expect(refused.status, refused.output).toBe(1);
        expect(refused.output).toContain(
          `${grantee} holds TRIGGER on ${table}.`,
        );
        expect(refused.output).toContain("So the install stops here.");
      } finally {
        await owner.$executeRawUnsafe(
          `REVOKE TRIGGER ON ${table} FROM ${grantee}`,
        );
      }
    },
    90_000,
  );

  it("stops on the trigger on pgboss.queue replaced while no grant is left to show it, rather than putting it back", async () => {
    // What a role that held TRIGGER could have done before the hardening, or
    // an operator's REVOKE, took the grant away again: the trigger keeps its
    // name and its function and fires on nothing it guards. The install would
    // put it back as it goes on, so it has to look first.
    const replaced = `CREATE TRIGGER ${QUEUE_GUARD} BEFORE DELETE ON pgboss.queue FOR EACH ROW EXECUTE FUNCTION pgboss.refuse_own_job_table()`;
    await owner.$executeRawUnsafe(
      replaced.replace("CREATE TRIGGER", "CREATE OR REPLACE TRIGGER"),
    );
    try {
      const refused = install();
      expect(refused.status, refused.output).toBe(1);
      expect(refused.output).toContain(
        "pgboss.queue has a trigger that is not one the migrations or the " +
          `job schema install create: ${replaced}`,
      );
      expect(refused.output).toContain("So the install stops here.");
      const [row] = await owner.$queryRawUnsafe<{ definition: string }[]>(
        `SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
         WHERE tgrelid = 'pgboss.queue'::regclass AND tgname = $1`,
        QUEUE_GUARD,
      );
      expect(row?.definition, "left for a person to look at").toContain(
        "BEFORE DELETE ON pgboss.queue",
      );
    } finally {
      await owner.$executeRawUnsafe(
        `DROP TRIGGER ${QUEUE_GUARD} ON pgboss.queue`,
      );
      const installed = install();
      expect(installed.status, installed.output).toBe(0);
    }
    expect(await queueGuarded(), "the install put the trigger back").toBe(true);
  }, 90_000);

  it("leaves a role that writes queues unable to make one partitioned or give it a job table of its own", async () => {
    // What harden-runtime-role.sql leaves the application on the queue table:
    // it declares its queues at runtime, so it keeps every write.
    await owner.$executeRawUnsafe(
      `CREATE ROLE ${WRITER_ROLE} LOGIN PASSWORD '${WRITER_PASSWORD}'`,
    );
    await owner.$executeRawUnsafe(
      `GRANT USAGE ON SCHEMA pgboss TO ${WRITER_ROLE}`,
    );
    await owner.$executeRawUnsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON pgboss.queue TO ${WRITER_ROLE}`,
    );
    await owner.$executeRawUnsafe(
      `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO ${WRITER_ROLE}`,
    );
    const url = new URL(env.DATABASE_URL);
    url.username = WRITER_ROLE;
    url.password = WRITER_PASSWORD;
    try {
      await withClient(url.href, async (client) => {
        const sqlState = (statement: string, values: unknown[]) =>
          client.query(statement, values).then(
            () => undefined,
            (error: unknown) => (error as { code?: string }).code,
          );

        await client.query(
          `SELECT pgboss.create_queue($1, '{"policy": "standard"}'::jsonb)`,
          [QUEUE],
        );
        expect(
          await sqlState(
            "UPDATE pgboss.queue SET partition = true WHERE name = $1",
            [QUEUE],
          ),
          "made partitioned",
        ).toBe(CHECK_VIOLATION);
        expect(
          await sqlState(
            "UPDATE pgboss.queue SET table_name = $2 WHERE name = $1",
            [QUEUE, `job_${suffix}`],
          ),
          "given a job table of its own",
        ).toBe(CHECK_VIOLATION);
        expect(
          await sqlState(
            `INSERT INTO pgboss.queue (name, policy, retry_limit, retry_delay,
               retry_backoff, expire_seconds, retention_seconds,
               deletion_seconds, partition, table_name)
             VALUES ($1, 'standard', 0, 0, false, 900, 900, 900, true, $2)`,
            [`${QUEUE}-inserted`, `job_${suffix}`],
          ),
          "inserted partitioned",
        ).toBe(CHECK_VIOLATION);

        const { rows } = await client.query<{
          partition: boolean;
          table_name: string;
        }>("SELECT partition, table_name FROM pgboss.queue WHERE name = $1", [
          QUEUE,
        ]);
        expect(rows, "the queue is unchanged").toEqual([
          { partition: false, table_name: "job_common" },
        ]);
      });
    } finally {
      await owner.$executeRawUnsafe(
        "DELETE FROM pgboss.queue WHERE name = $1",
        QUEUE,
      );
      await owner.$executeRawUnsafe(`DROP OWNED BY ${WRITER_ROLE}`);
      await owner.$executeRawUnsafe(`DROP ROLE ${WRITER_ROLE}`);
    }
  }, 90_000);

  it("removes an index build that had not run while another role could write the queue of them", async () => {
    // What every instance looked like before the hardening revoked the
    // runtime role's writes: a grant on pgboss.bam to a role that is not its
    // owner, so a pending build there may be that role's.
    await owner.$executeRawUnsafe(`CREATE ROLE ${PROBE_ROLE} NOLOGIN`);
    await owner.$executeRawUnsafe(
      `GRANT INSERT ON pgboss.bam TO ${PROBE_ROLE}`,
    );
    try {
      await plantBuild(`CREATE TABLE ${PLANTED_TABLE} (id integer)`);

      const installed = install();
      expect(installed.status, installed.output).toBe(0);
      expect(await plantedBuilds(), "the build is gone").toBe(0);
      const [planted] = await owner.$queryRawUnsafe<{ present: boolean }[]>(
        `SELECT to_regclass('${PLANTED_TABLE}') IS NOT NULL AS present`,
      );
      expect(planted?.present, "the build never ran").toBe(false);
    } finally {
      await owner.$executeRawUnsafe(
        `REVOKE INSERT ON pgboss.bam FROM ${PROBE_ROLE}`,
      );
      await owner.$executeRawUnsafe(
        "DELETE FROM pgboss.bam WHERE name = $1",
        BUILD,
      );
    }
  }, 90_000);

  it("leaves an index build alone once only the owner can write the queue of them", async () => {
    // The owner's own builds, enqueued by a pg-boss upgrade, are what the
    // queue is for once the hardening has run. The database is shared, so a
    // grant left by another suite would remove the build for a reason this
    // test is not about; it is named here rather than as a missing build.
    expect(
      await foreignWriters(),
      "roles other than the owner that can write pgboss.bam",
    ).toEqual([]);
    await plantMigrationBuild();

    const installed = install();
    expect(installed.status, installed.output).toBe(0);
    expect(await plantedBuilds(), "the build is still there").toBe(1);
    const [build] = await owner.$queryRawUnsafe<{ status: string }[]>(
      "SELECT status FROM pgboss.bam WHERE id = ANY($1::uuid[])",
      migrationBuildIds,
    );
    expect(build?.status, "the owner's build ran").toBe("completed");
  }, 90_000);
});
