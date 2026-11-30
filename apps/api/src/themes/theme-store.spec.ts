import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type { Env } from "../config/env";
import type { ThemeArchiveFiles } from "@openbrf/theme-tools";
import { ThemeStore } from "./theme-store";

/**
 * The data volume.
 *
 * A theme's files are written from a downloaded archive and later served back
 * to browsers, so one property under test is containment: nothing a package
 * names may be written or read outside the theme's own directory, whatever the
 * path looks like.
 *
 * The other is that the version already installed survives everything an
 * install can do to it short of succeeding. It is what every open page is
 * rendering, so a staged install that is discarded, and a swap that cannot be
 * completed, both have to leave it exactly where it was.
 */

/** Lets one test refuse the rename that moves a staged theme into place. */
const hooks = vi.hoisted(() => ({
  failRenameInto: null as string | null,
  failStatOf: null as string | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: async (path: string, ...rest: unknown[]) => {
      if (hooks.failStatOf !== null && path.includes(hooks.failStatOf)) {
        hooks.failStatOf = null;
        throw Object.assign(new Error("Input/output error."), { code: "EIO" });
      }
      return (actual.stat as (...args: unknown[]) => unknown)(path, ...rest);
    },
    rename: async (from: string, to: string): Promise<void> => {
      if (hooks.failRenameInto !== null && to.endsWith(hooks.failRenameInto)) {
        // Once only: what follows a refused swap is the restore, and the
        // restore is the thing under test.
        hooks.failRenameInto = null;
        throw new Error("The rename was refused.");
      }
      await actual.rename(from, to);
    },
  };
});

const encoder = new TextEncoder();

let dataDirectory: string;
let store: ThemeStore;

beforeEach(async () => {
  hooks.failRenameInto = null;
  hooks.failStatOf = null;
  dataDirectory = await mkdtemp(join(tmpdir(), "openbrf-theme-store-"));
  store = new ThemeStore({
    NODE_ENV: "test",
    OPENBRF_DATA_DIR: dataDirectory,
  } as Env);
});

afterEach(async () => {
  await rm(dataDirectory, { recursive: true, force: true });
});

function filesOf(entries: Record<string, string>): Map<string, Uint8Array> {
  return new Map(
    Object.entries(entries).map(([path, contents]) => [
      path,
      encoder.encode(contents),
    ]),
  );
}

/** Both halves of an install that succeeds, which most tests only need. */
async function install(
  themeId: string,
  files: ThemeArchiveFiles,
): Promise<void> {
  const staged = await store.stage(themeId, files);
  await staged.commit();
  await staged.finalize();
}

describe("ThemeStore", () => {
  it("writes a theme's files under its own directory", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/body.woff2": "font bytes" }),
    );

    const asset = await store.readAsset("example-theme", "fonts/body.woff2");
    expect(asset?.toString("utf8")).toBe("font bytes");
    expect(
      await readFile(
        join(dataDirectory, "themes", "example-theme", "theme.json"),
        "utf8",
      ),
    ).toBe("{}");
  });

  it("replaces an earlier version rather than merging into it", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    expect(
      await store.readAsset("example-theme", "fonts/new.woff2"),
    ).not.toBeNull();
    // A file the new version does not carry must not survive the replacement:
    // a stale font would still be served from the instance's own origin.
    expect(
      await store.readAsset("example-theme", "fonts/old.woff2"),
    ).toBeNull();
  });

  it("removes a theme", async () => {
    await install("example-theme", filesOf({ "theme.json": "{}" }));
    const detached = await store.detach("example-theme");
    expect(await store.readAsset("example-theme", "theme.json")).toBeNull();

    await detached.finalize();
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([]);
  });

  it("removes a theme that has no files on the volume", async () => {
    const detached = await store.detach("example-theme");
    await detached.finalize();
    await detached.restore();
    expect(await store.readAsset("example-theme", "theme.json")).toBeNull();
  });

  it("refuses to write a path that escapes the theme directory", async () => {
    await expect(
      store.stage("example-theme", filesOf({ "../escaped.json": "{}" })),
    ).rejects.toThrow(/unusable path/);
  });

  it("does not read a path that escapes the theme directory", async () => {
    await writeFile(join(dataDirectory, "secret.txt"), "not yours", "utf8");
    await install("example-theme", filesOf({ "theme.json": "{}" }));

    for (const path of [
      "../secret.txt",
      "../../secret.txt",
      "/etc/passwd",
      "fonts/../../secret.txt",
    ]) {
      expect(await store.readAsset("example-theme", path)).toBeNull();
    }
  });

  it("leaves no staging directory behind after a failed write", async () => {
    await expect(
      store.stage("example-theme", filesOf({ "../escaped.json": "{}" })),
    ).rejects.toThrow();

    expect(await readdir(join(dataDirectory, "themes"))).toEqual([]);
  });
});

/**
 * What survives an install that does not finish.
 *
 * Staging is only worth the extra step if the version already installed is
 * untouched until the moment the new one replaces it, and comes back if that
 * moment fails. Otherwise a refused install would take the association's fonts
 * and logo down with it.
 */
describe("an install that does not complete", () => {
  it("leaves the installed version alone while a new one is staged", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );

    const staged = await store.stage(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    expect(
      (await store.readAsset("example-theme", "fonts/old.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("old");
    expect(
      await store.readAsset("example-theme", "fonts/new.woff2"),
    ).toBeNull();

    await staged.discard();

    expect(
      (await store.readAsset("example-theme", "fonts/old.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("old");
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });

  it("puts the previous version back when the transaction around the commit fails", async () => {
    // The swap happens inside the database transaction, which can still fail
    // to commit after it; the previous version must still be there to return.
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );
    const staged = await store.stage(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    await staged.commit();
    await staged.discard();

    expect(
      (await store.readAsset("example-theme", "fonts/old.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("old");
    expect(
      await store.readAsset("example-theme", "fonts/new.woff2"),
    ).toBeNull();
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });

  it("leaves the previous version in place when the staged directory cannot be read", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );

    const staged = await store.stage(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    hooks.failStatOf = ".staging-example-theme-";
    await expect(staged.commit()).rejects.toThrow(/Input\/output error/);
    await staged.discard();

    // The failure came before anything was moved, so the discard that follows
    // has no displaced version to bring back: it must not have been needed.
    expect(
      (await store.readAsset("example-theme", "fonts/old.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("old");
    expect(
      await store.readAsset("example-theme", "fonts/new.woff2"),
    ).toBeNull();
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });

  it("puts the previous version back when the swap into place fails", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );

    const staged = await store.stage(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    hooks.failRenameInto = join("themes", "example-theme");
    await expect(staged.commit()).rejects.toThrow(/rename was refused/);

    // The version the interface is rendering is back where it was, none of the
    // refused install survives, and nothing is left on the volume to clean up.
    expect(
      (await store.readAsset("example-theme", "fonts/old.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("old");
    expect(
      await store.readAsset("example-theme", "fonts/new.woff2"),
    ).toBeNull();
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });

  /*
   * The transaction around the commit failed, and before the undo another
   * install of the same id committed its row and its files. Those are what the
   * row describes now, so the undo leaves them and drops the version it had
   * moved aside rather than putting it back under the later row.
   */
  it("leaves a later install's files in place when it is undone", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );
    const failed = await store.stage(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/failed.woff2": "failed" }),
    );
    await failed.commit();

    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/later.woff2": "later" }),
    );
    await failed.discard();

    expect(
      (await store.readAsset("example-theme", "fonts/later.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("later");
    expect(
      await store.readAsset("example-theme", "fonts/old.woff2"),
    ).toBeNull();
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });
});

/**
 * What a removal does to the files, which it moves aside in its transaction
 * and deletes once that has committed.
 */
describe("a removal", () => {
  it("puts the files back when its transaction does not commit", async () => {
    await install("example-theme", filesOf({ "theme.json": "{}" }));
    const detached = await store.detach("example-theme");

    await detached.restore();

    expect(
      (await store.readAsset("example-theme", "theme.json"))?.toString("utf8"),
    ).toBe("{}");
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });

  it("deletes only its own files, not a reinstall's", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );
    const detached = await store.detach("example-theme");
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    await detached.finalize();

    expect(
      (await store.readAsset("example-theme", "fonts/new.woff2"))?.toString(
        "utf8",
      ),
    ).toBe("new");
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });

  it("does not put its files back over a reinstall's", async () => {
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/old.woff2": "old" }),
    );
    const detached = await store.detach("example-theme");
    await install(
      "example-theme",
      filesOf({ "theme.json": "{}", "fonts/new.woff2": "new" }),
    );

    await detached.restore();

    expect(
      await store.readAsset("example-theme", "fonts/new.woff2"),
    ).not.toBeNull();
    expect(
      await store.readAsset("example-theme", "fonts/old.woff2"),
    ).toBeNull();
    expect(await readdir(join(dataDirectory, "themes"))).toEqual([
      "example-theme",
    ]);
  });
});

/**
 * A theme id is the one segment of every path the store builds that comes from
 * a request. The controller's schema holds it to the package rules; the store
 * holds it to being one literal segment, whatever reached it. The aliases are
 * the ones a check on the resolved path alone lets through: they normalize to a
 * directory directly under the root, but not to the one the id names.
 */
describe("a theme id that is not one literal directory name", () => {
  const RESERVED = ".staging-example-theme-000000000000";
  const refused =
    /may not be empty|may not start with a dot|may not hold a separator|does not name a directory/;
  const refusedIds = [
    "",
    ".",
    "..",
    "../outside",
    "nested/theme",
    "nested\\theme",
    "/etc",
    "other/../example-theme",
    `other/../${RESERVED}`,
    "other\\..\\example-theme",
    "example-theme/",
    "example-theme/.",
    "example\0-theme",
    RESERVED,
    ".replaced-example-theme-000000000000",
    ".removed-example-theme-000000000000",
  ];

  /** A theme and a reserved working directory that no alias may reach. */
  async function seedVictims(): Promise<string[]> {
    await install("example-theme", filesOf({ "theme.json": "victim" }));
    await install("other", filesOf({ "theme.json": "other" }));
    await mkdir(join(dataDirectory, "themes", RESERVED), { recursive: true });
    await writeFile(
      join(dataDirectory, "themes", RESERVED, "theme.json"),
      "reserved",
      "utf8",
    );
    await mkdir(join(dataDirectory, "outside"), { recursive: true });
    await writeFile(join(dataDirectory, "outside", "theme.json"), "{}", "utf8");
    return (await readdir(dataDirectory, { recursive: true })).sort();
  }

  it("names no directory", () => {
    for (const themeId of refusedIds) {
      expect(
        () => store.directoryFor(themeId),
        JSON.stringify(themeId),
      ).toThrow(refused);
    }
  });

  it("reads nothing", async () => {
    await seedVictims();

    for (const themeId of refusedIds) {
      expect(
        await store.readAsset(themeId, "theme.json"),
        JSON.stringify(themeId),
      ).toBeNull();
    }
    // The volume's own files, one level above the themes, stay unreachable.
    expect(await store.readAsset("..", "outside/theme.json")).toBeNull();
    // The aliases would have returned these two if they had been resolved.
    expect(
      await store.readAsset("other/../example-theme", "theme.json"),
    ).toBeNull();
    expect(
      await store.readAsset(`other/../${RESERVED}`, "theme.json"),
    ).toBeNull();
    // The themes themselves still read.
    expect(
      (await store.readAsset("example-theme", "theme.json"))?.toString(),
    ).toBe("victim");
  });

  it("writes nothing", async () => {
    const before = await seedVictims();

    for (const themeId of refusedIds) {
      await expect(
        store.stage(themeId, filesOf({ "theme.json": "{}" })),
        JSON.stringify(themeId),
      ).rejects.toThrow(refused);
    }
    expect((await readdir(dataDirectory, { recursive: true })).sort()).toEqual(
      before,
    );
  });

  it("moves nothing", async () => {
    const before = await seedVictims();

    for (const themeId of refusedIds) {
      await expect(
        store.detach(themeId),
        JSON.stringify(themeId),
      ).rejects.toThrow(refused);
    }
    expect((await readdir(dataDirectory, { recursive: true })).sort()).toEqual(
      before,
    );
    expect(
      await readFile(
        join(dataDirectory, "themes", RESERVED, "theme.json"),
        "utf8",
      ),
    ).toBe("reserved");
    expect(
      await readFile(
        join(dataDirectory, "themes", "example-theme", "theme.json"),
        "utf8",
      ),
    ).toBe("victim");
  });
});
