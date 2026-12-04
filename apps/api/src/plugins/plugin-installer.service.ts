import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleInit,
} from "@nestjs/common";
import { pluginPackageSchema } from "@openbrf/plugin-sdk";
import { z } from "zod";

import { ENV } from "../config/config.module";
import type { Env } from "../config/env";
import { processRole } from "../config/process-role";
import { JobQueueService } from "../jobs/job-queue.service";
import { CatalogClient } from "../packaging/catalog.client";
import { type DataPaths, dataPaths } from "../packaging/data-paths";
import { npmInstall } from "../packaging/npm-install";
import { ensureArchive } from "../packaging/package-archive";
import { repackArchive } from "../packaging/repack-archive";
import {
  acquireInstallLock,
  INSTALL_LOCK_FILE,
  type InstallLock,
  InstallLockError,
} from "./install-lock";
import {
  PluginInstallError,
  pluginInstallFailure,
} from "./plugin-install-failure";
import { PluginLoaderService } from "./plugin-loader.service";
import {
  type PluginRecord,
  PluginRegistryService,
  type PluginRelease,
} from "./plugin-registry.service";
import { RestartCoordinator } from "./restart-coordinator.service";

/** The queue the admin screen and the CLI both enqueue onto. */
export const PLUGIN_INSTALL_QUEUE = "plugin-install";

/** What a run's own staging tree is called, and the file that claims it. */
const STAGING_PREFIX = "run-";
const LEASE_SUFFIX = ".lease";

/**
 * How long a staging tree may go unrenewed before another run collects it.
 *
 * Time since the last sign of life, not time since the run began, so a slow
 * npm install over a slow network is never mistaken for an abandoned one.
 */
const STAGING_LEASE_MS = 60_000;

/** Comfortably inside the lease, so a busy event loop does not lose one. */
const STAGING_RENEWAL_MS = 10_000;

/**
 * How long one plugin archive download may take before it is abandoned.
 *
 * The byte cap bounds size, not time. A release host that sends its headers
 * and then nothing would otherwise hold the install job - or the reinstall at
 * boot - for as long as it cared to, and every other run waiting for the tree
 * with it. Minutes rather than the index's seconds: a tarball may be as large
 * as the 64 MiB cap, and five minutes still lets that through at under
 * 2 Mbit/s. One deadline per archive, covering redirects and body alike.
 */
export const ARCHIVE_TIMEOUT_MS = 5 * 60_000;

/**
 * How long all of one run's downloads may take together.
 *
 * The archives are fetched one after another, so a per-archive deadline alone
 * bounds a run at one deadline per plugin: a host that stalls every tarball
 * would hold an instance with five plugins for twenty-five minutes. Each
 * download gets the shorter of its own deadline and what is left of this.
 */
export const FETCH_BUDGET_MS = 8 * 60_000;

/**
 * How long the queue gives one install job before deciding its worker is gone.
 *
 * Written down rather than left at pg-boss's fifteen minutes, because a run
 * adds up to more than that: up to fifteen minutes waiting for another run to
 * let go of the tree (install-lock.ts), the download budget above, and five
 * minutes of npm. A job that expires mid-run is started again beside the one
 * still running, and a run meant to end in a restart never completes, so the
 * restart never comes.
 */
const INSTALL_JOB_EXPIRE_SECONDS = 30 * 60;

export interface PluginInstallJob {
  /** Which plugin triggered the run. Informational: the run reconciles all. */
  reason: string;
  /** Whether to replace the process once the volume matches. */
  restart: boolean;
  /**
   * Whether that restart is skipped when the run leaves the tree as it was.
   *
   * For the run a boot queues: that process already serves the tree on the
   * volume, so replacing it with another that reads the same tree changes
   * nothing, and a tree the reconcile cannot fix would restart the instance on
   * every boot.
   */
  onlyIfChanged?: boolean;
}

export interface ReconcileOutcome {
  /** Plugin ids now present on the volume. */
  installed: string[];
  /** Plugin ids that could not be installed, with the reason. */
  failed: { id: string; error: string }[];
  /** True when the installation tree was rebuilt. */
  changed: boolean;
}

/**
 * Reconciles /data/plugins to the desired state in the database.
 *
 * The whole installation is rebuilt from the InstalledPlugin rows on every
 * run, rather than one plugin being added to whatever is already there. That
 * is forced by npm's behaviour, measured in the spike behind ADR 0003:
 * `npm install <package> --prefix /data/plugins` prunes packages the
 * directory's package.json does not name, so installing plugin B would
 * uninstall plugin A. The loader owning that package.json and installing a
 * complete dependency set is the fix, and it has a second, larger benefit -
 * the operation becomes idempotent, so a crash at any step converges on the
 * next run instead of leaving the volume and the database disagreeing.
 *
 * The sequence is: download every archive and verify its sha512, assemble the
 * whole tree in a staging directory, move it into place atomically, mark the
 * rows installed, and only then hand over to the restart coordinator.
 */
@Injectable()
export class PluginInstallerService
  implements OnModuleInit, OnApplicationBootstrap
{
  private readonly logger = new Logger(PluginInstallerService.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly registry: PluginRegistryService,
    private readonly jobs: JobQueueService,
    private readonly catalog: CatalogClient,
    private readonly restart: RestartCoordinator,
    private readonly loader: PluginLoaderService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.env.NODE_ENV === "test") {
      // Integration tests drive the reconcile directly rather than racing a
      // worker for it.
      return;
    }
    if (processRole() === "cli") {
      // The command-line tool enqueues and reconciles; it must not also
      // consume the queue. A short-lived process winning a job the server
      // needs to finish by restarting itself would leave the plugin installed
      // and the server still running the old code with no record that a
      // restart is owed.
      return;
    }
    if (!this.env.OPENBRF_PLUGINS_ENABLED) {
      return;
    }
    await this.registerWorker();
  }

  /**
   * Reinstalls what the volume is missing, when the deployment asks for it.
   *
   * Runs after every module has initialised, so the loader has already
   * finished its scan and knows whether the volume matches. Off by default:
   * on a normal deployment an empty /data/plugins means something is wrong
   * that a silent reinstall would hide.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (
      this.env.NODE_ENV === "test" ||
      !this.env.OPENBRF_PLUGINS_ENABLED ||
      !this.env.OPENBRF_PLUGINS_REINSTALL_ON_BOOT ||
      !this.loader.needsReconcile()
    ) {
      return;
    }
    this.logger.log(
      "The data volume does not match the installed plugins; queueing a " +
        "reinstall.",
    );
    await this.enqueue({ reason: "boot", restart: true, onlyIfChanged: true });
  }

  /**
   * Puts a reconcile on the queue.
   *
   * A run that ends in a restart makes the restart pending from here rather
   * than from the end of the reconcile: the caller answers "restarting" as soon
   * as this returns, and the overview has to agree with that answer for the
   * whole run. Where plugins are switched off no worker consumes the queue, so
   * nothing is pending and nothing restarts; the run waits for the first
   * process that has them on.
   */
  async enqueue(job: PluginInstallJob): Promise<void> {
    const id = await this.jobs.send(
      PLUGIN_INSTALL_QUEUE,
      { ...job },
      { expireInSeconds: INSTALL_JOB_EXPIRE_SECONDS },
    );
    if (job.restart && this.env.OPENBRF_PLUGINS_ENABLED && id !== null) {
      this.restart.expectRestart(id);
    }
  }

  /**
   * Registers the worker.
   *
   * Uses pg-boss directly rather than JobQueueService.work, because the job id
   * is needed: the restart may only happen once this job's completion has
   * been committed, and reading that back requires the id.
   */
  private async registerWorker(): Promise<void> {
    await this.jobs.ensureQueue(PLUGIN_INSTALL_QUEUE);
    const boss = this.jobs.instance;

    // The metadata says whether a failed run is the last attempt, which is
    // when the restart it was going to end in stops being owed.
    const options = { includeMetadata: true } as const;
    await boss.work<PluginInstallJob, void, typeof options>(
      PLUGIN_INSTALL_QUEUE,
      options,
      async (batch) => {
        for (const job of batch) {
          // Marked here as well as at the enqueue: a run the command-line tool
          // queued was accepted in that process, not in this one.
          if (job.data.restart) {
            this.restart.expectRestart(job.id);
          }
          let outcome: ReconcileOutcome;
          try {
            outcome = await this.reconcile();
          } catch (cause) {
            // A run with retries left is still owed its restart: pg-boss runs
            // it again, and that run ends in one.
            if (job.retryCount >= job.retryLimit) {
              this.restart.abandonRestart(job.id);
            }
            throw cause;
          }
          if (!job.data.restart) {
            continue;
          }
          /*
           * A run that failed left the tree this process already serves, so a
           * restart would come back to the same set. A run that changed
           * nothing and failed nothing still restarts unless the job asked
           * otherwise: the command-line tool reconciles in its own process and
           * leaves the restart to this one.
           */
          if (
            !outcome.changed &&
            (job.data.onlyIfChanged === true || outcome.failed.length > 0)
          ) {
            this.restart.abandonRestart(job.id);
            continue;
          }
          // Deliberately not awaited: the restart must not begin until this
          // handler has returned and pg-boss has committed the completion,
          // which is precisely what the coordinator waits for. Awaiting here
          // would deadlock on a completion that cannot happen yet.
          void this.restart.restartWhenCommitted(async () => {
            const stored = await boss.getJobById(PLUGIN_INSTALL_QUEUE, job.id);
            return stored?.state === "completed";
          });
        }
      },
    );

    this.logger.log(`Watching the ${PLUGIN_INSTALL_QUEUE} queue.`);
  }

  /**
   * Brings the data volume in line with the database.
   *
   * Safe to run at any time and from any state: it reads the desired set,
   * makes sure every archive is present and verified, and rebuilds the tree.
   *
   * One run at a time across the whole instance. Everything from reading the
   * rows to marking them installed is a single decision about a single tree,
   * and two processes reach it: the server worker consuming the queue the
   * admin screen enqueues onto, and the command-line tool reconciling
   * directly. Interleaved, one run's `node_modules` ends up described by the
   * other run's `package.json` - and the next run trusts that file, so the two
   * disagree from there on and a plugin can be marked installed while the tree
   * holds a different set entirely. The claim covers the whole decision rather
   * than the move alone, because a run acting on a registry snapshot another
   * run has already superseded commits the wrong set however carefully it
   * moves the files.
   */
  async reconcile(): Promise<ReconcileOutcome> {
    const paths = dataPaths(this.env.OPENBRF_DATA_DIR);
    // The claim sits in the installation root, beside node_modules rather than
    // inside it: the swap renames that directory and the scan only ever looks
    // in it, so the claim is neither carried off by a run nor mistaken for a
    // package.
    await mkdir(paths.plugins, { recursive: true });
    const lock = await acquireInstallLock(
      join(paths.plugins, INSTALL_LOCK_FILE),
      {
        onWait: () => {
          this.logger.log(
            "Another run is installing plugins. Waiting for it to finish.",
          );
        },
        onTakeOver: () => {
          this.logger.warn(
            "Took the plugin installation over from a run that stopped " +
              "renewing its claim.",
          );
        },
      },
    );

    try {
      return await this.converge(paths, lock);
    } finally {
      await lock.release();
    }
  }

  /** The reconcile itself. Only ever runs while this run holds the tree. */
  protected async converge(
    paths: DataPaths,
    lock: InstallLock,
  ): Promise<ReconcileOutcome> {
    const records = await this.registry.list();
    const outcome: ReconcileOutcome = {
      installed: [],
      failed: [],
      changed: false,
    };

    const archives = new Map<string, string>();
    const consented = new Map<string, ConsentedRelease>();
    // The rows as this run read them, so a release consented while it runs is
    // left for the next run rather than marked with this one's outcome.
    const fetched: PluginRecord[] = [];
    const allowUncuratedSources = this.catalog.allowsUncuratedSources();
    const fetchDeadline = Date.now() + FETCH_BUDGET_MS;

    for (const record of records) {
      try {
        const remaining = fetchDeadline - Date.now();
        if (remaining <= 0) {
          throw new PluginInstallError(
            `The plugin downloads used their ${String(FETCH_BUDGET_MS)} ms ` +
              "before this one could start.",
            "download-budget-spent",
            { budgetMs: FETCH_BUDGET_MS },
          );
        }
        const archive = await ensureArchive(
          paths.pluginArchives,
          record.id,
          record.version,
          { url: record.tarballUrl, sha512: record.checksum },
          {
            headers: this.catalog.authorizationFor(record.tarballUrl),
            allowUncuratedSources,
            timeoutMs: Math.min(ARCHIVE_TIMEOUT_MS, remaining),
          },
        );
        archives.set(record.packageName, archive);
        consented.set(record.packageName, {
          id: record.id,
          version: record.version,
        });
        fetched.push(record);
        outcome.installed.push(record.id);
      } catch (cause) {
        const failure = pluginInstallFailure(cause, "download");
        this.logger.error(
          `Plugin "${record.id}" could not be fetched: ${failure.cause}`,
        );
        await this.registry.markFailed(record, failure);
        outcome.failed.push({ id: record.id, error: failure.cause });
        // The tree is left as it is from here whatever the rest would do, so
        // the rest are not fetched: a host that stalls one tarball usually
        // stalls the next. Their rows keep the status they had.
        break;
      }
    }

    if (outcome.failed.length > 0) {
      /*
       * One archive could not be verified, so the tree is left exactly as it
       * is. Rebuilding without that plugin would uninstall it - and the usual
       * cause of a failed fetch is a release host being briefly unavailable,
       * which is no reason at all to take a working plugin off an
       * association's instance. The rows that did fetch keep the status they
       * had; the next run converges once the archive is reachable again.
       */
      this.logger.warn(
        `${String(outcome.failed.length)} plugin archive(s) could not be ` +
          "verified. The installation was left unchanged.",
      );
      return outcome;
    }

    const desired = buildDependencySet(archives);
    if (await this.alreadyInstalled(paths.plugins, desired)) {
      // The tree already matches. Marking the rows is still right: a previous
      // run may have moved the files and died before it could say so.
      await this.markInstalled(fetched);
      return outcome;
    }

    try {
      await this.rebuild(
        paths.plugins,
        paths.pluginStaging,
        desired,
        archives,
        consented,
        lock,
      );
    } catch (cause) {
      if (cause instanceof InstallLockError) {
        // Another run took the tree over and may already have recorded what
        // it installed; this run's outcome is no longer the rows' to carry.
        throw cause;
      }
      const failure = pluginInstallFailure(cause, "build");
      this.logger.error(
        `The plugin installation could not be built: ${failure.cause}`,
      );
      for (const record of fetched) {
        await this.registry.markFailed(record, failure);
      }
      return {
        installed: [],
        failed: outcome.installed.map((id) => ({ id, error: failure.cause })),
        changed: false,
      };
    }

    await this.markInstalled(fetched);
    outcome.changed = true;
    return outcome;
  }

  private async markInstalled(
    releases: readonly PluginRelease[],
  ): Promise<void> {
    for (const release of releases) {
      await this.registry.markInstalled(release);
    }
  }

  /**
   * Whether the tree on the volume already satisfies the desired set.
   *
   * Compares the package.json the last successful run wrote. Cheap, and it is
   * what makes a boot-time reconcile on an unchanged instance free.
   */
  private async alreadyInstalled(
    root: string,
    desired: Record<string, string>,
  ): Promise<boolean> {
    try {
      const raw: unknown = JSON.parse(
        await readFile(join(root, "package.json"), "utf8"),
      );
      const current = (raw as { dependencies?: Record<string, string> })
        .dependencies;
      return (
        current !== undefined &&
        JSON.stringify(sorted(current)) === JSON.stringify(sorted(desired))
      );
    } catch {
      return false;
    }
  }

  /**
   * Builds the tree in a staging directory and moves it into place.
   *
   * Three phases, in the order their names give: everything is assembled where
   * nothing reads it, the finished tree is moved into place, and only then is
   * the metadata describing it written. The boundaries are the recovery
   * points - a crash in the first leaves the instance running what it was
   * running, and a crash in either of the others leaves a tree the next run
   * rebuilds, which is why the whole operation is defined as "converge on the
   * desired set" rather than "apply this change".
   *
   * The staging tree is removed whether the run succeeds or fails, and trees
   * an earlier run abandoned are collected before this one starts. A run that
   * is killed mid-install leaves a tree nothing else knows is dead, and each
   * one holds a full copy of every archive: an unreachable registry or a
   * killed npm, repeated, would otherwise fill the data volume and take the
   * instance down.
   *
   * The staging root is shared between processes, so it is not this run's to
   * empty even while it holds the installation: a run whose claim lapsed can
   * still be writing into a tree of its own in there, and removing the root
   * would take it out from under itself. Ownership of a tree is therefore held
   * rather than assumed - see the lease below.
   */
  private async rebuild(
    root: string,
    stagingRoot: string,
    desired: Record<string, string>,
    archives: ReadonlyMap<string, string>,
    consented: ReadonlyMap<string, ConsentedRelease>,
    lock: InstallLock,
  ): Promise<void> {
    await mkdir(stagingRoot, { recursive: true });
    for (const collected of await collectAbandonedStaging(stagingRoot)) {
      this.logger.warn(`Collected an abandoned staging tree at ${collected}.`);
    }

    const staging = join(stagingRoot, `${STAGING_PREFIX}${randomUUID()}`);
    const lease = `${staging}${LEASE_SUFFIX}`;

    // Written before the tree exists, so no tree is ever seen without one and
    // a missing lease is a reliable sign of an abandoned run rather than of a
    // run that has not claimed its tree yet.
    await writeFile(lease, `${new Date().toISOString()}\n`, "utf8");
    const renewal = setInterval(() => {
      const now = new Date();
      void utimes(lease, now, now).catch(() => {
        // Nothing to renew. The run's own cleanup below is what matters.
      });
    }, STAGING_RENEWAL_MS);
    // The lease must never be a reason the process stays up.
    renewal.unref();

    try {
      await this.stage(staging, archives, consented);
      // The last moment at which nothing has moved. A run whose claim was
      // taken over stopped renewing for a full lease, so the tree it is about
      // to replace is another run's current one rather than the one it read.
      await lock.assertHeld();
      await this.swap(root, staging);
      await this.commit(root, staging, desired);
    } finally {
      clearInterval(renewal);
      await rm(staging, { recursive: true, force: true }).catch(() => {
        // A staging tree that cannot be removed is collected by a later run
        // once the lease lapses; failing here would mask the real error.
      });
      await rm(lease, { force: true }).catch(() => {
        // Same: the lease is stale from here on either way.
      });
    }
  }

  /**
   * Builds the whole dependency set in this run's staging tree.
   *
   * Nothing outside the staging tree is touched, so a failure here leaves the
   * instance running exactly what it was running.
   */
  private async stage(
    staging: string,
    archives: ReadonlyMap<string, string>,
    consented: ReadonlyMap<string, ConsentedRelease>,
  ): Promise<void> {
    await mkdir(join(staging, "archives"), { recursive: true });

    // The archives npm is given are written into the staging directory and
    // referenced from there, so npm's lockfile records paths that stay valid
    // after the move. Each is checked before npm runs, which acts on what an
    // archive's package.json declares before it can be checked; see
    // stageArchives.
    const staged = await stageArchives(
      archives,
      consented,
      join(staging, "archives"),
      join(staging, "unpacked"),
    );

    await writeFile(
      join(staging, "package.json"),
      `${JSON.stringify(
        {
          name: "openbrf-plugins",
          version: "0.0.0",
          private: true,
          description:
            "Installed Open BRF plugins. Managed by the application; edit " +
            "through the admin interface or the openbrf CLI.",
          dependencies: sorted(staged),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await npmInstall({ cwd: staging });

    /*
     * npm writes no node_modules when there is nothing to install, which is
     * exactly the state after the last plugin is removed. An empty directory
     * makes the move below one operation rather than two cases, and leaves the
     * volume in the shape the next run expects to find.
     */
    await mkdir(join(staging, "node_modules"), { recursive: true });

    await assertStagedPackages(join(staging, "node_modules"), consented);
  }

  /**
   * Moves the staged tree into place.
   *
   * Two renames rather than an overwrite, because renaming onto a non-empty
   * directory fails. The old tree is moved aside first and put back if the
   * second rename does not happen, so a failure leaves the instance running
   * what it was running rather than nothing at all. A crash between the two
   * leaves no node_modules, which the next reconcile rebuilds - the reason the
   * whole operation is defined as "converge on the desired set" rather than
   * "apply this change".
   */
  protected async swap(root: string, staging: string): Promise<void> {
    const previous = join(root, "node_modules.previous");
    const stagedModules = join(staging, "node_modules");

    await rm(previous, { recursive: true, force: true });
    const current = join(root, "node_modules");
    await mkdir(root, { recursive: true });

    const hadPrevious = await rename(current, previous).then(
      () => true,
      () => false,
    );

    try {
      await rename(stagedModules, current);
    } catch (cause) {
      // Put the working installation back rather than leaving the instance
      // with no plugins at all because a move failed.
      if (hadPrevious) {
        await rename(previous, current).catch(() => {
          // Nothing more can be done here; the next reconcile rebuilds.
        });
      }
      throw cause;
    }
  }

  /**
   * Records what was moved into place.
   *
   * Written after the move, so a package.json naming a tree that is not there
   * yet never exists: `alreadyInstalled` reads exactly this file, and a run
   * that crashes before this point simply rebuilds on the next one.
   */
  protected async commit(
    root: string,
    staging: string,
    desired: Record<string, string>,
  ): Promise<void> {
    await writeFile(
      join(root, "package.json"),
      `${JSON.stringify(
        {
          name: "openbrf-plugins",
          version: "0.0.0",
          private: true,
          dependencies: sorted(desired),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await copyFile(
      join(staging, "package-lock.json"),
      join(root, "package-lock.json"),
    ).catch(() => {
      // npm omits the lockfile when there is nothing to install.
    });

    await rm(join(root, "node_modules.previous"), {
      recursive: true,
      force: true,
    });
  }
}

/**
 * The dependency set, keyed by package name.
 *
 * Recorded with the archive's file name rather than its absolute path: the
 * comparison against a previous run has to survive the data directory being
 * mounted somewhere else, which is exactly what happens between a development
 * machine and a container.
 */
export function buildDependencySet(
  archives: ReadonlyMap<string, string>,
): Record<string, string> {
  const dependencies: Record<string, string> = {};
  for (const [packageName, archive] of archives) {
    dependencies[packageName] = `file:./archives/${basename(archive)}`;
  }
  return sorted(dependencies);
}

/** The fields of a staged package.json that must agree with its consent. */
const stagedPackageSchema = pluginPackageSchema
  .pick({
    name: true,
    version: true,
    dependencies: true,
    optionalDependencies: true,
    bundleDependencies: true,
    bundledDependencies: true,
  })
  // Only the id here: the loader reads the whole manifest, and this is about
  // which plugin the archive is, not whether its manifest is well formed.
  .extend({ openbrf: z.looseObject({ id: z.string() }) });

/** What the board consented to under one package name. */
export interface ConsentedRelease {
  id: string;
  version: string;
}

/**
 * Refuses an archive whose package.json is not the one consented to.
 *
 * npm installs an archive under the name it is given, whatever the archive's
 * own package.json says, and the loader refuses a package whose name or
 * version differs from its consent row. Letting such a tree through would
 * mark the row installed for a plugin that never loads, and leave a tree the
 * next reconcile finds already in place. A runtime dependency is refused for
 * the reason the plugin contract gives: nothing an instance installs comes
 * from anywhere but a verified archive.
 */
function assertConsentedPackage(
  packageName: string,
  { id, version }: ConsentedRelease,
  raw: unknown,
): void {
  const parsed = stagedPackageSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new PluginInstallError(
      `The archive for ${packageName} is not an installable plugin package: ${issues.join("; ")}.`,
      "archive-not-a-plugin",
      { packageName },
    );
  }
  if (parsed.data.name !== packageName || parsed.data.version !== version) {
    throw new PluginInstallError(
      `The archive for ${packageName}@${version} holds ` +
        `${parsed.data.name}@${parsed.data.version}.`,
      "archive-package-mismatch",
      {
        packageName,
        version,
        heldName: parsed.data.name,
        heldVersion: parsed.data.version,
      },
    );
  }
  if (parsed.data.openbrf.id !== id) {
    throw new PluginInstallError(
      `The archive for ${packageName} is not an installable plugin package: ` +
        `it is the plugin "${parsed.data.openbrf.id}", and consent is for "${id}".`,
      "archive-not-a-plugin",
      { packageName },
    );
  }
}

/**
 * Writes the archives npm is given, refusing any whose package is not the one
 * consented to, before npm is started.
 *
 * Read from the archive rather than the staged tree, because npm resolves what
 * a package.json declares before it can be read from the staged tree. npm is
 * not given the verified archive itself but the one repackArchive writes from
 * the files it read, so what npm unpacks is what was checked here, however
 * the verified archive was put together.
 *
 * `archives` and `consented` map each consented package name to its verified
 * archive and the release consented to. Each archive npm is given is written
 * under `directory` with the verified archive's file name, and is unpacked
 * under `scratch`, which is removed again. Returns the dependency set that
 * names them, keyed by package name.
 */
export async function stageArchives(
  archives: ReadonlyMap<string, string>,
  consented: ReadonlyMap<string, ConsentedRelease>,
  directory: string,
  scratch: string,
): Promise<Record<string, string>> {
  const staged: Record<string, string> = {};
  for (const [packageName, archive] of archives) {
    const name = basename(archive);
    let raw: unknown;
    try {
      raw = await repackArchive(archive, join(directory, name), scratch);
    } catch (cause) {
      throw new PluginInstallError(
        `The archive for ${packageName} could not be read: ${(cause as Error).message}`,
        "archive-unreadable",
        { packageName },
      );
    }
    assertConsentedPackage(
      packageName,
      consented.get(packageName) ?? { id: "", version: "" },
      raw,
    );
    staged[packageName] = `file:./archives/${name}`;
  }
  return staged;
}

/**
 * Refuses a staged tree that is not exactly the packages consented to.
 *
 * The archives were checked before npm ran; this checks what npm made of
 * them, so a package npm brought in beside them is refused rather than moved
 * into place. Checked here, before the swap, so the build fails and the
 * instance keeps what it was running.
 *
 * `consented` maps each consented package name to the release consented to.
 */
export async function assertStagedPackages(
  modules: string,
  consented: ReadonlyMap<string, ConsentedRelease>,
): Promise<void> {
  for (const [packageName, release] of consented) {
    let raw: unknown;
    try {
      raw = JSON.parse(
        await readFile(join(modules, packageName, "package.json"), "utf8"),
      );
    } catch {
      throw new PluginInstallError(
        `The archive for ${packageName} was not installed as a package.`,
        "package-not-installed",
        { packageName },
      );
    }
    assertConsentedPackage(packageName, release, raw);
  }

  const extra = (await stagedPackageNames(modules)).filter(
    (name) => !consented.has(name),
  );
  if (extra.length > 0) {
    throw new PluginInstallError(
      `npm installed packages no archive was consented for: ${extra.join(", ")}.`,
      "unconsented-packages",
      { packages: extra.join(", ") },
    );
  }
}

/**
 * The packages in a node_modules directory, scoped ones by their full name.
 *
 * npm's own bookkeeping - the hidden lockfile and the `.bin` links to a
 * package's own executables - is not a package and is left out.
 */
async function stagedPackageNames(modules: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(modules)) {
    if (entry === ".package-lock.json" || entry === ".bin") {
      continue;
    }
    if (!entry.startsWith("@")) {
      names.push(entry);
      continue;
    }
    const scoped = await readdir(join(modules, entry)).catch(() => []);
    if (scoped.length === 0) {
      names.push(entry);
    }
    for (const name of scoped) {
      names.push(`${entry}/${name}`);
    }
  }
  return names;
}

/**
 * Removes the staging trees no run is still working in, and names them.
 *
 * A run renews its lease while it works, so an unrenewed one belongs to a run
 * that stopped without cleaning up - the only kind of tree another process is
 * entitled to remove. Removing the staging root outright would be simpler and
 * is wrong: the admin screen enqueues a reconcile the server worker runs while
 * the command-line tool can be running one of its own, so a tree in there may
 * be being written to by a live process at this moment.
 *
 * A crash still converges. The trees a killed process left are collected by
 * whichever run comes along once the lease has lapsed, so repeated failures -
 * an unreachable registry, a killed npm - cannot accumulate on the volume,
 * while a run that is merely slow keeps its tree for as long as it needs it.
 */
export async function collectAbandonedStaging(
  stagingRoot: string,
): Promise<string[]> {
  const cutoff = Date.now() - STAGING_LEASE_MS;
  const collected: string[] = [];

  for (const name of await stagingRuns(stagingRoot)) {
    const tree = join(stagingRoot, name);
    const lease = `${tree}${LEASE_SUFFIX}`;
    if ((await lastRenewed(lease)) > cutoff) {
      continue;
    }
    // Asked before the removal, so a lease whose tree the run had already
    // taken away is not reported as a tree that was reclaimed.
    const held = await present(tree);
    const removed = await rm(tree, { recursive: true, force: true }).then(
      () => true,
      () => false,
    );
    await rm(lease, { force: true }).catch(() => {
      // Collected by a later run; a lease file costs nothing to leave.
    });
    if (held && removed) {
      collected.push(tree);
    }
  }

  return collected;
}

/**
 * Every run the staging root still holds, named from its tree or its lease.
 *
 * Both, because the two are removed in sequence and a process killed between
 * them leaves one without the other. Anything else in the directory is left
 * alone: this function's whole purpose is not to assume what is in there.
 */
async function stagingRuns(stagingRoot: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(stagingRoot);
  } catch {
    // Nothing has been staged here yet.
    return [];
  }

  const names = new Set<string>();
  for (const entry of entries) {
    if (!entry.startsWith(STAGING_PREFIX)) {
      continue;
    }
    names.add(
      entry.endsWith(LEASE_SUFFIX)
        ? entry.slice(0, -LEASE_SUFFIX.length)
        : entry,
    );
  }
  return [...names];
}

/** When the run last said it was alive, or 0 when it never did. */
async function lastRenewed(lease: string): Promise<number> {
  try {
    return (await stat(lease)).mtimeMs;
  } catch {
    return 0;
  }
}

/** Whether the path is there at all. */
async function present(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function sorted(input: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(input).sort(([left], [right]) => left.localeCompare(right)),
  );
}
