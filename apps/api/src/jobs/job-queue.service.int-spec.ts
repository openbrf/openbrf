import { randomBytes } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  financeEventQueue,
  FinanceEventsService,
} from "../finance-events/finance-events.service";
import { PrismaClient } from "../generated/prisma/client";
import {
  JOB_SCHEMA,
  JobQueueService,
  pluginQueuePrefix,
} from "./job-queue.service";
import { waitFor } from "../testing/advisory-locks";
import { loadEnvForIntegrationTests } from "../testing/integration-env";

/**
 * Verifies the queue against a real database.
 *
 * Beyond the obvious round trip, this is the test that proves pg-boss (which
 * ships as ESM only) loads from the CommonJS API build at runtime.
 */

const env = loadEnvForIntegrationTests();

let prisma: PrismaClient;
let queue: JobQueueService;

const suffix = process.hrtime.bigint().toString(36);
const QUEUE_NAME = `test-queue-${suffix}`;
const SCHEDULED_QUEUE = `test-scheduled-${suffix}`;
const TRANSACTION_QUEUE = `test-transaction-${suffix}`;
const RACE_QUEUES = [`test-race-a-${suffix}`, `test-race-b-${suffix}`];

/** Jobs waiting on a queue, counted in the queue's own table. */
async function queuedJobs(name: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
    "SELECT count(*)::bigint AS count FROM pgboss.job WHERE name = $1",
    name,
  );
  return Number(rows[0]?.count ?? 0);
}

/** Resolves when the handler runs, so the test never sleeps blindly. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeAll(async () => {
  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
  });
  queue = new JobQueueService(env);
  await queue.start();
}, 60_000);

afterAll(async () => {
  // Every queue this file creates is removed again. createQueue writes a row
  // that outlives the process, and the names carry a per-run suffix, so a suite
  // that only stopped the service would leave one behind on every run.
  for (const name of [QUEUE_NAME, SCHEDULED_QUEUE, TRANSACTION_QUEUE]) {
    await queue.instance.deleteQueue(name);
  }
  await queue.onModuleDestroy();
  await prisma.$disconnect();
});

describe("JobQueueService", () => {
  it("delivers a job payload to its worker", async () => {
    const received = deferred<{ personId: string; attempt: number }>();

    await queue.work<{ personId: string; attempt: number }>(
      QUEUE_NAME,
      (data) => {
        received.resolve(data);
      },
    );
    await queue.send(QUEUE_NAME, { personId: "person-1", attempt: 1 });

    await expect(received.promise).resolves.toEqual({
      personId: "person-1",
      attempt: 1,
    });
  }, 30_000);

  it("runs a job scheduled for a time already past", async () => {
    const received = deferred<{ apartmentNumber: string }>();

    await queue.work<{ apartmentNumber: string }>(SCHEDULED_QUEUE, (data) => {
      received.resolve(data);
    });
    // The board's move-out reminder is scheduled for the move-out date, which
    // may already have passed when the move is entered late.
    await queue.sendAt(
      SCHEDULED_QUEUE,
      { apartmentNumber: "1201" },
      new Date(Date.now() - 60_000),
    );

    await expect(received.promise).resolves.toEqual({
      apartmentNumber: "1201",
    });
  }, 30_000);

  it("creates an existing queue again without failing", async () => {
    await queue.ensureQueue(QUEUE_NAME);

    // A second service has an empty cache, so this call reaches pg-boss with a
    // queue name that already exists. Repeating the call on the same instance
    // would prove nothing: the cache returns before pg-boss is touched, so the
    // assertion would hold even if createQueue were not idempotent. Idempotence
    // is what matters, because every send() calls this.
    const second = new JobQueueService(env);
    await second.start();
    try {
      await expect(second.ensureQueue(QUEUE_NAME)).resolves.toBeUndefined();
    } finally {
      await second.onModuleDestroy();
    }
  }, 30_000);

  it("starts the backend once when two callers race to ensure a queue", async () => {
    // ensureQueue starts the backend, and several feature modules call it. Two
    // that overlap would both read `started === false` across the await and
    // start pg-boss twice.
    const service = new JobQueueService(env);
    const boss = service.instance;
    const realStart = boss.start.bind(boss);
    let starts = 0;
    boss.start = async () => {
      starts += 1;
      return realStart();
    };

    try {
      await Promise.all(RACE_QUEUES.map((name) => service.ensureQueue(name)));

      expect(starts).toBe(1);
    } finally {
      // In the finally, so a failed assertion still takes the two queues with
      // it rather than leaving them for the next run.
      for (const name of RACE_QUEUES) {
        await service.instance.deleteQueue(name);
      }
      await service.onModuleDestroy();
    }
  }, 30_000);

  it("stops a backend that was still starting when the process closed", async () => {
    // Shutdown decides what to do from `started`, and start() sets that only in
    // the continuation after boss.start() resolves. A destroy arriving inside
    // that window used to return at once, and the backend finished starting
    // into a process that had already closed: a pool held open and a worker
    // still polling, with nothing left that would ever stop it.
    const service = new JobQueueService(env);
    const boss = service.instance;
    const realStart = boss.start.bind(boss);
    const realStop = boss.stop.bind(boss);

    // Resolves when the start is under way; held until the shutdown has been
    // asked for, so the two overlap by construction rather than by timing.
    const underway = deferred<undefined>();
    const release = deferred<undefined>();
    let stops = 0;

    boss.start = async () => {
      underway.resolve(undefined);
      await release.promise;
      return realStart();
    };
    boss.stop = async (options?: Parameters<typeof realStop>[0]) => {
      stops += 1;
      await realStop(options);
    };

    const starting = service.start();
    await underway.promise;

    const destroying = service.onModuleDestroy();
    release.resolve(undefined);

    await starting;
    await destroying;

    expect(stops).toBe(1);
  }, 30_000);

  it("writes a job with the transaction that sent it", async () => {
    // The durability the move-out reminder and the import apply both rest on:
    // the job row is inserted by the caller's transaction, so it is there if
    // and only if the rows that decided to send it are.
    await queue.ensureQueue(TRANSACTION_QUEUE);

    await prisma.$transaction(async (tx) => {
      await queue.sendInTransaction(tx, TRANSACTION_QUEUE, { attempt: 1 });
    });

    expect(await queuedJobs(TRANSACTION_QUEUE)).toBe(1);
  }, 30_000);

  it("takes the job back when the transaction rolls back", async () => {
    await queue.ensureQueue(TRANSACTION_QUEUE);

    await expect(
      prisma.$transaction(async (tx) => {
        await queue.sendInTransaction(tx, TRANSACTION_QUEUE, { attempt: 2 });
        throw new Error("the write this job belonged to failed");
      }),
    ).rejects.toThrow("the write this job belonged to failed");

    // Still only the one from the case above: a job sent by a transaction that
    // did not commit was never sent.
    expect(await queuedJobs(TRANSACTION_QUEUE)).toBe(1);
  }, 30_000);

  it("keeps its tables out of the application schema", async () => {
    const rows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      "SELECT count(*)::bigint AS count FROM information_schema.tables WHERE table_schema = 'pgboss'",
    );

    // A queue table landing in public would collide with Prisma migrations.
    expect(Number(rows[0]?.count ?? 0)).toBeGreaterThan(0);
  });
});

/**
 * A removed plugin's queues, deleted by the connection that has to do it in
 * production: the runtime role, which owns nothing in the job schema and may
 * create nothing there.
 *
 * The role here is one of the suite's own, given on the job schema what
 * prisma/sql/harden-runtime-role.sql gives the runtime role and nothing else,
 * because applying that script would close the worker's database to every
 * other role on the cluster.
 */
describe("deleting a removed plugin's queues as the runtime role", () => {
  const tag = suffix.replace(/[^a-z0-9]/gi, "").toLowerCase();
  const role = `openbrf_jobs_probe_${tag}`;
  const password = randomBytes(16).toString("hex");
  // Plugin ids, the second one starting with the first: what is deleted under
  // one must not reach the other.
  const pluginId = `probe_${tag}`;
  const siblingId = `${pluginId}x`;
  const prefix = pluginQueuePrefix(pluginId);
  const siblingPrefix = pluginQueuePrefix(siblingId);
  const siblingQueue = `${siblingPrefix}notify`;
  let runtime: JobQueueService;
  let runtimePrisma: PrismaClient;

  /**
   * The cron expression of a schedule no pass may send: 03:00 UTC on the first
   * of the month six months from now. A time of day alone, with no date, is due
   * for a minute every day, and a run during it has a pass send the occurrence
   * beside the one a case forwards by hand.
   */
  const notDue = `0 3 1 ${((new Date().getUTCMonth() + 6) % 12) + 1} *`;

  /**
   * Puts a cron occurrence on pg-boss's own queue, as a cron pass of pg-boss
   * before 12.40 did.
   */
  async function forward(
    occurrence: { name: string; key: string; data: unknown; options: unknown },
    startAfter?: number,
  ): Promise<string> {
    const id = await runtime.instance.send(
      "__pgboss__send-it",
      occurrence as object,
      startAfter === undefined ? {} : { startAfter },
    );
    if (id === null) {
      throw new Error("pg-boss declined the occurrence.");
    }
    return id;
  }

  /**
   * A pg-boss instance of the runtime role's whose cron pass runs every
   * second, where the service's runs every 30. A pass sends the schedules'
   * due occurrences, and sends on what an earlier release left on pg-boss's
   * own queue, so a case waits seconds for either rather than a pass of the
   * service's own. Not started; whoever starts it stops it.
   */
  function cronPasses(): PgBoss {
    const boss = new PgBoss({
      connectionString: asRole(),
      schema: JOB_SCHEMA,
      migrate: false,
      max: 2,
      application_name: "openbrf-jobs-probe",
      cronMonitorIntervalSeconds: 1,
    });
    boss.on("error", (error) => {
      passErrors.push(error);
    });
    return boss;
  }

  /** What the cron passes of {@link cronPasses} reported as failed. */
  const passErrors: unknown[] = [];

  /**
   * Runs cron passes until none of the occurrences waits or is being sent.
   */
  async function sentOn(ids: string[]): Promise<void> {
    const passes = cronPasses();
    await passes.start();
    try {
      await waitFor(async () => {
        const [row] = await prisma.$queryRawUnsafe<{ pending: bigint }[]>(
          `SELECT count(*)::bigint AS pending FROM pgboss.job
           WHERE name = '__pgboss__send-it' AND id = ANY($1::uuid[])
             AND state IN ('created', 'retry', 'active')`,
          ids,
        );
        return row?.pending === 0n;
      }, 25_000);
    } finally {
      await passes.stop();
    }
  }

  function asRole(): string {
    const url = new URL(env.DATABASE_URL);
    url.username = role;
    url.password = password;
    return url.href;
  }

  /** Rows of a job schema table under a queue name prefix. */
  async function rowsUnder(
    table: "queue" | "job" | "schedule",
    under: string,
  ): Promise<number> {
    const rows = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT count(*)::bigint AS count FROM pgboss.${table} WHERE starts_with(name, $1)`,
      under,
    );
    return Number(rows[0]?.count ?? 0);
  }

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}'`,
    );
    // The job schema half of harden-runtime-role.sql: rows, sequences and
    // functions, the version and the index builds read only, and no CREATE.
    for (const statement of [
      `GRANT USAGE ON SCHEMA pgboss TO ${role}`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO ${role}`,
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO ${role}`,
      `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO ${role}`,
      `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON pgboss.version FROM ${role}`,
      `REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON pgboss.bam FROM ${role}`,
    ]) {
      await prisma.$executeRawUnsafe(statement);
    }
    const [stamps] = await prisma.$queryRawUnsafe<{ columns: string | null }[]>(
      `SELECT string_agg(quote_ident(attname), ', ') AS columns
       FROM pg_attribute
       WHERE attrelid = 'pgboss.version'::regclass
         AND attnum > 0 AND NOT attisdropped AND attname <> 'version'`,
    );
    if (stamps?.columns) {
      await prisma.$executeRawUnsafe(
        `GRANT UPDATE (${stamps.columns}) ON pgboss.version TO ${role}`,
      );
    }

    // Production, so the queue starts with migration off as the runtime role
    // does: it could not install anything if it tried.
    runtime = new JobQueueService({
      ...env,
      NODE_ENV: "production",
      DATABASE_URL_RUNTIME: asRole(),
    });
    await runtime.start();
    runtimePrisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: asRole() }),
    });
  }, 60_000);

  afterAll(async () => {
    // As the owner, so a failed case still takes every queue with it.
    for (const under of [prefix, siblingPrefix]) {
      await queue.deleteQueuesUnder(under);
    }
    await runtime.onModuleDestroy();
    // What this file's occurrences left on pg-boss's own queue, which is
    // shared: one sent on stays there as completed, and a cron pass files a
    // completed row there beside each job it sends for a schedule of minute
    // precision.
    await prisma.$executeRawUnsafe(
      `DELETE FROM pgboss.job
       WHERE name = '__pgboss__send-it'
         AND (starts_with(data->>'name', $1) OR starts_with(data->>'name', $2))`,
      prefix,
      siblingPrefix,
    );
    await runtimePrisma.$disconnect();
    await prisma.$executeRawUnsafe(`DROP OWNED BY ${role}`);
    await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS ${role}`);
  }, 60_000);

  it("holds no CREATE on the job schema and owns nothing in it", async () => {
    // What makes the case below mean anything: a role that owned the tables
    // could delete a queue whatever its grants said.
    const [held] = await prisma.$queryRawUnsafe<
      { create: boolean; owned: bigint }[]
    >(
      `SELECT has_schema_privilege($1, 'pgboss', 'CREATE') AS create,
         (SELECT count(*) FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'pgboss'
             AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1))::bigint AS owned`,
      role,
    );
    expect(held).toEqual({ create: false, owned: 0n });
  });

  it("deletes every queue under the plugin's prefix, with its jobs and its schedules", async () => {
    // What a plugin leaves behind: a job it sent itself, with a worker on the
    // queue in this process, a cron schedule, and a finance event waiting on
    // the queue core sends those to.
    await runtime.work(`${prefix}notify`, () => undefined);
    await runtime.sendAt(
      `${prefix}notify`,
      { attempt: 1 },
      new Date(Date.now() + 3_600_000),
    );
    await runtime.schedule(`${prefix}nightly`, notDue, { run: 1 });
    const events = new FinanceEventsService(runtime);
    events.bindServing((id) => id === pluginId);
    await events.listen(pluginId, () => undefined);
    // The worker would take the event at once; stopped first, so it is still
    // waiting when the queue is deleted.
    await runtime.instance.offWork(financeEventQueue(pluginId));
    await runtimePrisma.$transaction(async (tx) => {
      await events.publish(tx, {
        type: "memberCharge.recorded",
        chargeId: "charge-1",
      });
    });
    await runtime.send(siblingQueue, { attempt: 1 });

    expect(await rowsUnder("queue", prefix)).toBe(3);
    expect(await rowsUnder("job", prefix)).toBe(2);
    expect(await rowsUnder("schedule", prefix)).toBe(1);

    await runtime.deleteQueuesUnder(prefix);

    expect(await rowsUnder("queue", prefix)).toBe(0);
    expect(await rowsUnder("job", prefix)).toBe(0);
    expect(await rowsUnder("schedule", prefix)).toBe(0);
    // The plugin whose id starts with this one's keeps its queue and its job.
    expect(await rowsUnder("queue", siblingQueue)).toBe(1);
    expect(await queuedJobs(siblingQueue)).toBe(1);
  }, 30_000);

  it("creates a deleted queue again on its next use", async () => {
    // The service remembers which queues it has created, so it does not ask
    // again on every send. A queue deleted and still remembered would fail the
    // next package's first send under the id. The queue is the one the case
    // above deleted.
    await runtime.send(`${prefix}notify`, { attempt: 2 });

    expect(await queuedJobs(`${prefix}notify`)).toBe(1);
  }, 30_000);

  it("deletes the cron occurrences an earlier release queued for its queues, and no other plugin's", async () => {
    // A cron pass of pg-boss before 12.40 put a due occurrence on pg-boss's
    // own queue, naming the schedule's queue in its data, and a later
    // release's pass sends it on from there without asking whether the
    // schedule is still there. Held back here, so the occurrences are still
    // waiting when the queues are deleted and when the next package creates
    // its queue again under the same name.
    const nightly = `${prefix}nightly`;
    const siblingNightly = `${siblingPrefix}nightly`;
    await runtime.schedule(nightly, notDue, { run: 1 });
    await runtime.ensureQueue(siblingNightly);
    const occurrence = (name: string) => ({
      name,
      key: "",
      data: { run: 1 },
      options: {},
    });
    const removed = await forward(occurrence(nightly), 3_600);
    const kept = await forward(occurrence(siblingNightly), 3_600);

    await runtime.deleteQueuesUnder(prefix);
    // The next package's queue under the same name.
    await runtime.ensureQueue(nightly);
    // Both made due, and a cron pass sends on what is still waiting.
    await prisma.$executeRawUnsafe(
      `UPDATE pgboss.job SET start_after = now()
       WHERE name = '__pgboss__send-it' AND id = ANY($1::uuid[])`,
      [removed, kept],
    );
    // A pass sends a batch's occurrences side by side, so one job landing
    // says nothing of the other.
    await sentOn([removed, kept]);

    expect(await queuedJobs(siblingNightly)).toBe(1);
    expect(await queuedJobs(nightly)).toBe(0);
  }, 40_000);

  it("never hands the next package an occurrence a cron pass read before the deletion", async () => {
    // A cron pass reads every schedule, then sends their due occurrences in a
    // statement of its own. Held between the two here, while this plugin's
    // queues are deleted and the next package under the id makes its own
    // queue and schedule under the same name: the statement finds neither the
    // schedule it read nor one it may send for in its place.
    const pass = `${prefix}pass`;
    const siblingPass = `${siblingPrefix}pass`;
    const received: unknown[] = [];
    const siblingReceived: unknown[] = [];
    await runtime.work(siblingPass, (data) => {
      siblingReceived.push(data);
    });
    // Every minute and made two minutes ago, so a pass finds an occurrence of
    // each due whenever it runs.
    const madeEarlier = (name: string) =>
      prisma.$executeRawUnsafe(
        `UPDATE pgboss.schedule SET sent_on = now() - interval '2 minutes'
         WHERE name = $1`,
        name,
      );
    // Whichever cron pass sends first is the one held: this case's own, every
    // second, or the service's own, every 30. Both are real passes, so the
    // service's sending the due occurrences ahead of the probe leaves the case
    // as valid as the other way round.
    const passes = cronPasses();
    let held = false;
    const hold = (boss: PgBoss) => {
      const db = boss.getDb();
      const executeSql = db.executeSql.bind(db);
      return vi
        .spyOn(db, "executeSql")
        .mockImplementation(async (text: string, values?: unknown[]) => {
          const payload = values?.[0];
          const sending =
            text.includes("claimed AS (") &&
            typeof payload === "string" &&
            payload.includes(JSON.stringify(pass));
          if (sending && !held) {
            held = true;
            await runtime.deleteQueuesUnder(prefix);
            // The next package under the id.
            await runtime.work(pass, (data) => {
              received.push(data);
            });
            await runtime.schedule(pass, "* * * * *", { from: "next" });
            await madeEarlier(pass);
          }
          return executeSql(text, values);
        });
    };
    const spies = [hold(passes), hold(runtime.instance)];
    try {
      // Scheduled only now that both passes are held, so neither sent them
      // before.
      for (const [name, from] of [
        [pass, "removed"],
        [siblingPass, "sibling"],
      ] as const) {
        await runtime.schedule(name, "* * * * *", { from });
        await madeEarlier(name);
      }

      await passes.start();
      // The held pass sends now, and a later pass the next package's own.
      await waitFor(async () => {
        const [row] = await prisma.$queryRawUnsafe<{ waiting: bigint }[]>(
          `SELECT count(*)::bigint AS waiting FROM pgboss.job
           WHERE name = ANY($1::text[]) AND state IN ('created', 'retry', 'active')`,
          [pass, siblingPass],
        );
        return (
          held &&
          row?.waiting === 0n &&
          received.length > 0 &&
          siblingReceived.length > 0
        );
      }, 25_000);
    } finally {
      await passes.stop();
      for (const spy of spies) {
        spy.mockRestore();
      }
    }

    // One a minute, so a case that crosses a minute may see two.
    expect(new Set(received.map((data) => JSON.stringify(data)))).toEqual(
      new Set([JSON.stringify({ from: "next" })]),
    );
    // The plugin whose id starts with this one's keeps what it scheduled.
    expect(
      new Set(siblingReceived.map((data) => JSON.stringify(data))),
    ).toEqual(new Set([JSON.stringify({ from: "sibling" })]));
    expect(passErrors).toEqual([]);
  }, 60_000);

  it("never hands the next package an occurrence an earlier release queued after the deletion", async () => {
    // A process still running pg-boss before 12.40 against the same database
    // reads every schedule, then puts their due occurrences on pg-boss's own
    // queue in a statement of its own. One that read this plugin's schedule
    // before its queues were deleted puts the occurrence on after, where the
    // deletion can neither see it nor wait for it, and a later release's pass
    // sends it on to the queue made again under the name.
    const late = `${prefix}late`;
    const siblingLate = `${siblingPrefix}late`;
    await runtime.schedule(late, notDue, { from: "removed" });
    await runtime.schedule(siblingLate, notDue, { from: "sibling" });
    const read = async (name: string) => {
      const schedule = await runtime.instance.getSchedule(name);
      if (schedule === null) {
        throw new Error("The schedule is not there.");
      }
      return schedule;
    };
    // What the pass read, held until the deletion is over.
    const held = [await read(late), await read(siblingLate)];

    await runtime.deleteQueuesUnder(prefix);

    // The next package under the id: its own worker and schedule on the queue
    // of the same name, made again.
    const received: unknown[] = [];
    const siblingReceived: unknown[] = [];
    await runtime.work(late, (data) => {
      received.push(data);
    });
    await runtime.work(siblingLate, (data) => {
      siblingReceived.push(data);
    });
    await runtime.schedule(late, notDue, { from: "next" });
    const next = await read(late);

    // The held pass puts its occurrences on now, and a later pass the next
    // package's own. Then a pass sends them on, and the handlers run.
    const ids: string[] = [];
    for (const { name, key, data, options } of [...held, next]) {
      ids.push(await forward({ name, key, data, options }));
    }
    await sentOn(ids);
    await waitFor(async () => {
      const [row] = await prisma.$queryRawUnsafe<{ waiting: bigint }[]>(
        `SELECT count(*)::bigint AS waiting FROM pgboss.job
         WHERE name = ANY($1::text[]) AND state IN ('created', 'retry', 'active')`,
        [late, siblingLate],
      );
      return (
        row?.waiting === 0n && received.length + siblingReceived.length > 1
      );
    }, 25_000);

    expect(received).toEqual([{ from: "next" }]);
    // The plugin whose id starts with this one's keeps what it scheduled.
    expect(siblingReceived).toEqual([{ from: "sibling" }]);
  }, 60_000);

  it("never hands the next package what a schedule an earlier release made holds", async () => {
    // Schedules as an earlier release wrote them, with the data on its own:
    // one of this plugin's, left by a removal made on that release or one it
    // never schedules again, and one of the plugin whose id starts with this
    // one's.
    const legacy = `${prefix}legacy`;
    const siblingLegacy = `${siblingPrefix}legacy`;
    for (const [name, from] of [
      [legacy, "removed"],
      [siblingLegacy, "sibling"],
    ] as const) {
      await runtime.ensureQueue(name);
      await prisma.$executeRawUnsafe(
        `INSERT INTO pgboss.schedule (name, key, cron, data, options)
         VALUES ($1, '', $3, $2::jsonb, '{}'::jsonb)`,
        name,
        JSON.stringify({ privateFromPreviousPackage: from }),
        notDue,
      );
    }

    // This release starting on the host, as the runtime role: its cron passes
    // read the schedules from here on.
    const upgraded = new JobQueueService({
      ...env,
      NODE_ENV: "production",
      DATABASE_URL_RUNTIME: asRole(),
    });
    try {
      await upgraded.start();
    } finally {
      await upgraded.onModuleDestroy();
    }
    const read = async (name: string) => {
      const schedule = await runtime.instance.getSchedule(name);
      if (schedule === null) {
        throw new Error("The schedule is not there.");
      }
      return schedule;
    };
    // What a pass of pg-boss before 12.40, in a process still running an
    // earlier release, read: held until the deletion and the next package's
    // queue.
    const held = [await read(legacy), await read(siblingLegacy)];

    await runtime.deleteQueuesUnder(prefix);

    // The next package under the id: its worker on the queue of the same
    // name, made again, a schedule of its own and a job it sends directly.
    const received: unknown[] = [];
    const siblingReceived: unknown[] = [];
    await runtime.work(legacy, (data) => {
      received.push(data);
    });
    await runtime.work(siblingLegacy, (data) => {
      siblingReceived.push(data);
    });
    await runtime.schedule(legacy, notDue, { from: "next" });
    const next = await read(legacy);
    await runtime.send(legacy, { sent: "next" });

    // The held pass puts its occurrences on now, a later pass the next
    // package's own, and a pass sends them on to the handlers.
    const ids: string[] = [];
    for (const { name, key, data, options } of [...held, next]) {
      ids.push(await forward({ name, key, data, options }));
    }
    await sentOn(ids);
    await waitFor(async () => {
      const [row] = await prisma.$queryRawUnsafe<{ waiting: bigint }[]>(
        `SELECT count(*)::bigint AS waiting FROM pgboss.job
         WHERE name = ANY($1::text[]) AND state IN ('created', 'retry', 'active')`,
        [legacy, siblingLegacy],
      );
      return (
        row?.waiting === 0n &&
        received.length >= 2 &&
        siblingReceived.length >= 1
      );
    }, 25_000);

    expect(received).toHaveLength(2);
    expect(received).toEqual(
      expect.arrayContaining([{ from: "next" }, { sent: "next" }]),
    );
    // The sibling's schedule hands its handler the data it was given.
    expect(siblingReceived).toEqual([
      { privateFromPreviousPackage: "sibling" },
    ]);
  }, 60_000);

  it("deletes an occurrence that fails while being sent, once it waits again", async () => {
    // An occurrence an earlier release queued, which a cron pass is sending
    // on, waits again where that pass stops before it is done. Being sent
    // while the deletion reads, it is waited for; waiting again just after a
    // statement that deleted, it is waiting before the deletion next counts
    // what is left, and is neither being sent nor among what that statement
    // deleted.
    const failing = await forward(
      { name: `${prefix}failing`, key: "", data: {}, options: {} },
      3_600,
    );
    await prisma.$executeRawUnsafe(
      `UPDATE pgboss.job SET state = 'active', started_on = now()
       WHERE name = '__pgboss__send-it' AND id = $1::uuid`,
      failing,
    );

    const db = runtime.instance.getDb();
    const executeSql = db.executeSql.bind(db);
    // A while into the deletion rather than at once: a deletion that stopped
    // looking after a fixed wait would have stopped by then.
    const failsAfter = Date.now() + 1_500;
    let failed = false;
    const spy = vi
      .spyOn(db, "executeSql")
      .mockImplementation(async (text: string, values?: unknown[]) => {
        const result = await executeSql(text, values);
        const deleting =
          values?.[0] === "__pgboss__send-it" &&
          values?.[1] === prefix &&
          text.includes("DELETE");
        if (deleting && !failed && Date.now() >= failsAfter) {
          failed = true;
          await prisma.$executeRawUnsafe(
            `UPDATE pgboss.job SET state = 'retry', started_on = NULL
             WHERE name = '__pgboss__send-it' AND id = $1::uuid`,
            failing,
          );
        }
        return result;
      });

    try {
      await runtime.deleteQueuesUnder(prefix);
    } finally {
      spy.mockRestore();
    }

    expect(failed).toBe(true);
    const [left] = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT count(*)::bigint AS count FROM pgboss.job
       WHERE name = '__pgboss__send-it' AND id = $1::uuid`,
      failing,
    );
    expect(left?.count).toBe(0n);
  }, 30_000);

  it("refuses a prefix that would reach other queues", async () => {
    await expect(runtime.deleteQueuesUnder("")).rejects.toThrow(RangeError);
    await expect(runtime.deleteQueuesUnder("/")).rejects.toThrow(RangeError);
    await expect(
      runtime.deleteQueuesUnder(`plugin/${pluginId}`),
    ).rejects.toThrow(RangeError);
  });
});
