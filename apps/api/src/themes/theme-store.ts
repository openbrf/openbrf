import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import { Inject, Injectable, Logger } from "@nestjs/common";
import { isPackagePath, type ThemeArchiveFiles } from "@openbrf/theme-tools";

import { ENV } from "../config/config.module";
import type { Env } from "../config/env";

/** A theme's files written to the volume but not yet the installed version. */
export interface StagedTheme {
  /**
   * Moves the staged files into place. Any earlier version is kept aside until
   * `finalize` or `discard` says what became of the transaction around it.
   */
  commit(): Promise<void>;
  /** Removes the earlier version, once the transaction has committed. */
  finalize(): Promise<void>;
  /**
   * Undoes the stage, and the commit when there was one: the earlier version
   * is put back exactly as it was.
   *
   * Only while the files in place are still the ones this commit put there.
   * Once another install or a removal of the same id has replaced them, the
   * row beside them is that one's, so they stay and the version this commit
   * moved aside is dropped. The caller holds the theme lock, so nothing
   * replaces them between the check and the undo.
   */
  discard(): Promise<void>;
}

/** A theme's files moved out of place by a removal that has not committed yet. */
export interface DetachedTheme {
  /** Deletes the files, once the removal has committed. */
  finalize(): Promise<void>;
  /**
   * Puts the files back, for a removal that did not commit. Not over files an
   * install of the same id has written since, which belong to that install's
   * row. The caller holds the theme lock.
   */
  restore(): Promise<void>;
}

/**
 * Installed themes on the data volume, under <data dir>/themes/<theme id>.
 *
 * A theme's files are served back to browsers - fonts and a logo - so every
 * path that reaches the filesystem is checked twice: once against the package
 * path rules, and once by resolving it and proving the result is still inside
 * the theme's own directory. The second check is what makes the first one
 * safe to rely on, because it holds regardless of what the first one missed.
 *
 * Writing is staged, and committing it is a separate step the caller takes once
 * the database has accepted the install. Two systems cannot share a
 * transaction, so the database is made the decider: a transaction that fails
 * leaves the previous version untouched, and a crash halfway through an install
 * leaves a staging directory behind rather than a half-written theme the
 * interface would try to render.
 */
@Injectable()
export class ThemeStore {
  private readonly logger = new Logger(ThemeStore.name);

  constructor(@Inject(ENV) private readonly env: Env) {}

  /** The directory every installed theme sits under. */
  get root(): string {
    return resolve(join(this.env.OPENBRF_DATA_DIR, "themes"));
  }

  /**
   * The directory a theme's files sit in.
   *
   * A theme id is checked by the package rules before it gets here, but it is
   * also the one segment of every path below that comes from a request, so the
   * store proves on its own that it is one literal path segment - no separator,
   * no NUL, not `.` or `..` and not an absolute path - and not one of the
   * store's own `.staging-`, `.replaced-` or `.removed-` names. That is checked
   * on the id as given, before anything resolves it: `other/../example-theme`
   * normalizes to a directory directly under the root, and so would pass a
   * check made only on the resolved path, while naming a different theme than
   * the id says.
   */
  directoryFor(themeId: string): string {
    if (typeof themeId !== "string" || themeId === "") {
      throw new Error("A theme id may not be empty.");
    }
    if (themeId.startsWith(".")) {
      throw new Error("A theme id may not start with a dot.");
    }
    if (["/", "\\", "\0"].some((character) => themeId.includes(character))) {
      throw new Error(
        "A theme id is one path segment and may not hold a separator.",
      );
    }
    return this.entryUnderRoot(themeId);
  }

  /**
   * Writes a theme's files to a staging directory beside the installed one.
   *
   * The staging directory is a sibling rather than a temporary directory
   * elsewhere, so the move into place is a rename within one filesystem and
   * therefore atomic. Nothing the interface reads changes until the returned
   * handle is committed, so a caller that fails after staging - a refused
   * database transaction, say - discards it and the installed version is
   * exactly what it was.
   */
  async stage(themeId: string, files: ThemeArchiveFiles): Promise<StagedTheme> {
    const suffix = randomBytes(6).toString("hex");
    const target = this.directoryFor(themeId);
    const staging = this.entryUnderRoot(`.staging-${themeId}-${suffix}`);
    const displaced = this.entryUnderRoot(`.replaced-${themeId}-${suffix}`);

    await mkdir(staging, { recursive: true });

    try {
      for (const [path, contents] of files) {
        if (!isPackagePath(path)) {
          throw new Error(`The package contains an unusable path: ${path}`);
        }
        const destination = this.containedPath(staging, path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, contents);
      }
    } catch (cause) {
      await rm(staging, { recursive: true, force: true });
      throw cause;
    }

    /*
     * The previous version is moved aside rather than deleted, and it goes back
     * if the swap fails or the transaction the commit ran in does not. It is
     * the version the interface is rendering: losing it would leave the
     * association's fonts and logo answering 404 on every page until somebody
     * reinstalled the theme.
     */
    let displacedPrevious = false;
    let placed: DirectoryIdentity | null = null;

    return {
      commit: async () => {
        // Taken before anything is displaced, so a failure to read it leaves
        // the installed version where it is. The move keeps it: a rename
        // within one filesystem leaves the directory the same one.
        const identity = await directoryIdentity(staging);

        try {
          await rename(target, displaced);
          displacedPrevious = true;
        } catch {
          // Nothing to displace: this is a first install.
        }

        try {
          await rename(staging, target);
        } catch (cause) {
          if (displacedPrevious) {
            await rename(displaced, target).catch(() => undefined);
          }
          await rm(staging, { recursive: true, force: true });
          throw cause;
        }
        placed = identity;
        this.logger.log(`Wrote theme ${themeId} to ${target}`);
      },
      finalize: async () => {
        if (displacedPrevious) {
          await rm(displaced, { recursive: true, force: true });
        }
      },
      discard: async () => {
        if (placed === null) {
          await rm(staging, { recursive: true, force: true });
          return;
        }
        if (!sameDirectory(await directoryIdentity(target), placed)) {
          if (displacedPrevious) {
            await rm(displaced, { recursive: true, force: true });
          }
          return;
        }
        await rm(target, { recursive: true, force: true });
        if (displacedPrevious) {
          await rename(displaced, target);
        }
      },
    };
  }

  /**
   * Moves a theme's files out of place for a removal, to a name of this
   * removal's own.
   *
   * A move rather than a delete, so the caller can make it the last step of
   * the transaction that deletes the row, under the theme lock: deleting the
   * directory after the commit would reach whatever an install of the same id
   * had written there in the meantime.
   */
  async detach(themeId: string): Promise<DetachedTheme> {
    const target = this.directoryFor(themeId);
    const tombstone = this.entryUnderRoot(
      `.removed-${themeId}-${randomBytes(6).toString("hex")}`,
    );

    try {
      await rename(target, tombstone);
    } catch (cause) {
      if (!isMissing(cause)) {
        throw cause;
      }
      // Nothing on the volume: the row is removed all the same.
      return {
        finalize: async () => undefined,
        restore: async () => undefined,
      };
    }

    return {
      finalize: async () => {
        await rm(tombstone, { recursive: true, force: true });
        this.logger.log(`Removed theme ${themeId}`);
      },
      restore: async () => {
        if ((await directoryIdentity(target)) !== null) {
          await rm(tombstone, { recursive: true, force: true });
          return;
        }
        await rename(tombstone, target);
      },
    };
  }

  /**
   * Reads one file from an installed theme.
   *
   * Returns null rather than throwing for a file that is not there, because
   * the caller is answering an HTTP request and a missing asset is a 404, not
   * a fault.
   */
  async readAsset(themeId: string, path: string): Promise<Buffer | null> {
    if (!isPackagePath(path)) {
      return null;
    }
    try {
      return await readFile(
        this.containedPath(this.directoryFor(themeId), path),
      );
    } catch {
      return null;
    }
  }

  /**
   * Resolves a name and proves the result is one directory directly under the
   * root.
   *
   * Every directory the store touches - a theme's own, and the staging,
   * displaced and removed ones beside it - is named through here, so an id
   * that is `..`, holds a slash or is an absolute path names nothing on the
   * volume, whichever check before this one let it through.
   */
  private entryUnderRoot(name: string): string {
    const root = this.root;
    const target = resolve(root, name);
    if (!target.startsWith(root + sep) || dirname(target) !== root) {
      throw new Error(`A theme path does not name a directory under ${root}.`);
    }
    return target;
  }

  /**
   * Joins a path and proves the result stays inside the directory.
   *
   * The package path rules already refuse `..`, an absolute path and a
   * backslash. This is the check that does not depend on those rules being
   * complete: whatever the path was, the resolved result must be strictly
   * below the theme's own directory, and so below the root, or nothing is read
   * or written. The directory itself is not a file and is refused as well.
   */
  private containedPath(directory: string, path: string): string {
    const root = this.root;
    const base = resolve(directory);
    const target = resolve(base, path);
    if (!target.startsWith(base + sep) || !target.startsWith(root + sep)) {
      throw new Error(`The path ${path} escapes ${base}.`);
    }
    return target;
  }
}

/** Which directory a path names, or null for a path naming none. */
interface DirectoryIdentity {
  dev: number;
  ino: number;
}

async function directoryIdentity(
  path: string,
): Promise<DirectoryIdentity | null> {
  try {
    const { dev, ino } = await stat(path);
    return { dev, ino };
  } catch (cause) {
    if (isMissing(cause)) {
      return null;
    }
    throw cause;
  }
}

function sameDirectory(
  current: DirectoryIdentity | null,
  expected: DirectoryIdentity,
): boolean {
  return (
    current !== null &&
    current.dev === expected.dev &&
    current.ino === expected.ino
  );
}

/** Whether a rejected file operation is Node's "no such file". */
function isMissing(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as NodeJS.ErrnoException).code === "ENOENT"
  );
}
