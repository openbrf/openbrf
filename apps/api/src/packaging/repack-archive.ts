import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { create, extract } from "tar";

/**
 * The time every file in a repacked archive carries, the one npm's own packs
 * carry, so one archive always repacks to the same bytes.
 */
const PACKED_MTIME = new Date("1985-10-26T08:15:00.000Z");

/**
 * A character only some tar readers read one way in a name: a control
 * character, which a pax record can be broken at, or a backslash, which some
 * take for a separator.
 */
// eslint-disable-next-line no-control-regex
const AMBIGUOUS_NAME = /[\u0000-\u001f\u007f\\]/u;

/**
 * Repacking a package archive into the one npm is given, and reading the
 * package.json it holds.
 *
 * The installer reads an archive's package.json before npm sees the archive,
 * because npm acts on what that file declares before anything else can check
 * it. Read here, a package that declares something it may not is refused while
 * npm has done nothing.
 *
 * npm does not read a package.json out of an archive. It unpacks the archive
 * with the node-tar it bundles into a directory and reads package.json from
 * there. Two tar readers can disagree about one archive - where an entry
 * ends, what a name says, where a link points - so the file read here would
 * not be the file npm acts on if npm were given the archive this read. It is
 * not. The archive is unpacked here, with the options npm's pacote passes -
 * the top directory stripped, links dropped, only files written - and in
 * strict mode, so an archive node-tar would warn about is refused. The files
 * unpacked are then packed again into `target`, and that archive is what npm
 * is given: regular files under `package/`, with names any tar reader reads
 * the same way, written by node-tar and holding nothing npm's node-tar can
 * read in a second way. npm therefore unpacks the files checked here, and
 * none of the links or unusual headers the original archive may hold reaches
 * the node-tar npm bundles, whichever version that is.
 *
 * The archive is unpacked under `scratch`, which is removed again. It should
 * be on the volume npm installs to, so the file system resolves paths the
 * same way for both.
 */
export async function repackArchive(
  archive: string,
  target: string,
  scratch: string,
): Promise<unknown> {
  const tree = join(scratch, "package");
  await rm(scratch, { recursive: true, force: true });
  await mkdir(tree, { recursive: true });
  try {
    let ambiguous = false;
    await extract({
      file: archive,
      cwd: tree,
      strict: true,
      strip: 1,
      preserveOwner: false,
      noMtime: true,
      filter: (path, entry) => {
        if (!entry.type.endsWith("File")) {
          // pacote drops links, and writes directories only as files need them.
          return false;
        }
        if (AMBIGUOUS_NAME.test(path)) {
          ambiguous = true;
          return false;
        }
        // pacote makes every file readable and writable by its owner.
        entry.mode = (entry.mode ?? 0) | 0o600;
        return true;
      },
    });
    if (ambiguous) {
      throw new Error(
        "The archive holds a file name with a control character or a backslash.",
      );
    }

    let text: string;
    try {
      text = await readFile(join(tree, "package.json"), "utf8");
    } catch {
      throw new Error("The archive holds no package.json.");
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(text) as unknown;
    } catch {
      throw new Error("The archive's package.json is not valid JSON.");
    }

    await mkdir(dirname(target), { recursive: true });
    await rm(target, { force: true });
    await create(
      {
        file: target,
        cwd: tree,
        prefix: "package",
        gzip: true,
        portable: true,
        mtime: PACKED_MTIME,
        strict: true,
      },
      // node-tar reads a name that starts with `@` as an archive to copy
      // entries from, so every name goes in as a path: `./` makes it one.
      (await readdir(tree)).sort().map((name) => `./${name}`),
    );
    return manifest;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
