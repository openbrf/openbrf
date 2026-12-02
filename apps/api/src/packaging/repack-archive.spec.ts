import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

import { extract } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { repackArchive } from "./repack-archive";

/**
 * The installer reads an archive's package.json with this before npm sees
 * anything, and gives npm the archive this writes rather than the one it was
 * given. So the property under test is that npm, unpacking what it is given
 * with the node-tar it bundles, ends up with exactly the files that were
 * checked - whatever the original archive held - and that an archive which
 * cannot be read one way only is refused.
 *
 * npm's reading is reproduced below as pacote does it - npm's own node-tar,
 * not strict, the top directory stripped, links dropped, only files written.
 */

const run = promisify(execFile);

/** The parts of npm's node-tar used here, whichever version npm bundles. */
interface NpmTar {
  extract(options: Record<string, unknown>): Promise<void>;
  list(options: Record<string, unknown>): Promise<void>;
}

let npmTar: NpmTar;
let directory: string;
let scratch: string;
let target: string;

beforeEach(async () => {
  if (npmTar === undefined) {
    const { stdout } = await run("npm", ["root", "--global"]);
    npmTar = createRequire(join(stdout.trim(), "npm", "package.json"))(
      "tar",
    ) as NpmTar;
  }
  directory = await mkdtemp(join(tmpdir(), "openbrf-repack-"));
  scratch = join(directory, "scratch");
  target = join(directory, "given", "package.tgz");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

interface Entry {
  /** The name field, as bytes when it has to hold something odd. */
  path: string | Buffer;
  body?: string | Buffer;
  type?: string;
  prefix?: string;
  linkname?: string;
  /** The checksum written without the terminator tar tools add. */
  unterminatedChecksum?: boolean;
}

function header(entry: Entry, size: number): Buffer {
  const block = Buffer.alloc(512);
  (typeof entry.path === "string"
    ? Buffer.from(entry.path, "utf8")
    : entry.path
  ).copy(block, 0, 0, 100);
  block.write("0000644\0", 100, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  block.write(entry.type ?? "0", 156, "ascii");
  block.write(entry.linkname ?? "", 157, 100, "utf8");
  block.write("ustar\u000000", 257, "binary");
  block.write(entry.prefix ?? "", 345, 155, "utf8");
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) {
    sum += byte;
  }
  block.write(
    entry.unterminatedChecksum === true
      ? sum.toString(8).padStart(8, "0")
      : `${sum.toString(8).padStart(6, "0")}\0 `,
    148,
    "ascii",
  );
  return block;
}

/** One entry as it sits in an archive: its header, its body, its padding. */
function entryBytes(entry: Entry): Buffer {
  const body = Buffer.isBuffer(entry.body)
    ? entry.body
    : Buffer.from(entry.body ?? "", "utf8");
  return Buffer.concat([
    header(entry, body.length),
    body,
    Buffer.alloc((512 - (body.length % 512)) % 512),
  ]);
}

/** A gzipped tar archive holding exactly `entries`, in order. */
async function archive(entries: Entry[]): Promise<string> {
  const path = join(directory, `archive-${String(Math.random())}.tgz`);
  await writeFile(
    path,
    gzipSync(Buffer.concat([...entries.map(entryBytes), Buffer.alloc(1024)])),
  );
  return path;
}

function pax(records: Record<string, string>): string {
  return Object.entries(records)
    .map(([key, value]) => {
      // The length counts its own digits.
      const record = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(record);
      while (String(length).length + Buffer.byteLength(record) !== length) {
        length = String(length).length + Buffer.byteLength(record);
      }
      return `${String(length)}${record}`;
    })
    .join("");
}

/** The digest of `bytes`, as `tree` gives one. */
function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Every file under `root`, by its path there, with a digest of its bytes. */
async function tree(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const name of await readdir(root, { recursive: true })) {
    const path = join(root, name);
    if ((await stat(path)).isFile()) {
      files[relative(root, path)] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    }
  }
  return files;
}

/** The files npm unpacks from `path`, as pacote has npm's node-tar do it. */
async function npmUnpacks(path: string): Promise<string> {
  const cwd = join(directory, `npm-${String(Math.random())}`);
  await mkdir(cwd);
  await npmTar.extract({
    file: path,
    cwd,
    strip: 1,
    preserveOwner: false,
    noChmod: true,
    noMtime: true,
    onwarn: () => {
      // pacote logs these and carries on.
    },
    filter: (_path: string, entry: { type: string; mode?: number }) => {
      if (!entry.type.endsWith("File")) {
        return false;
      }
      entry.mode = (entry.mode ?? 0) | 0o600;
      return true;
    },
  });
  return cwd;
}

/** The package.json npm reads from `path`, or undefined when there is none. */
async function npmReads(path: string): Promise<unknown> {
  try {
    return JSON.parse(
      await readFile(join(await npmUnpacks(path), "package.json"), "utf8"),
    );
  } catch {
    return undefined;
  }
}

/** The type and path of every entry npm's node-tar finds in `path`. */
async function npmLists(path: string): Promise<string[]> {
  const entries: string[] = [];
  await npmTar.list({
    file: path,
    onReadEntry: (entry: { type: string; path: string }) => {
      entries.push(`${entry.type} ${entry.path}`);
    },
  });
  return entries;
}

/** The files this module's own node-tar unpacks from `path`, strictly. */
async function unpacks(path: string): Promise<string> {
  const cwd = join(directory, `own-${String(Math.random())}`);
  await mkdir(cwd);
  await extract({ file: path, cwd, strict: true, strip: 1 });
  return cwd;
}

/** What the repack makes of `path`: the package.json, or the refusal. */
function repack(path: string): Promise<unknown> {
  return repackArchive(path, target, scratch).catch((cause: unknown) => cause);
}

const manifest = JSON.stringify({ name: "openbrf-plugin-x", version: "1.0.0" });

/** A second package.json, declaring what the first one does not. */
const smuggled = JSON.stringify({
  name: "openbrf-plugin-x",
  version: "1.0.0",
  dependencies: { x: "file:../x" },
});

const root = { path: "package/package.json", body: manifest };

describe("repackArchive", () => {
  it("reads the package.json of an archive npm packed, and keeps its files", async () => {
    const source = join(directory, "source");
    await mkdir(join(source, "dist"), { recursive: true });
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({
        name: "openbrf-plugin-packed",
        version: "2.1.0",
        dependencies: { "local-package": "file:/elsewhere" },
      }),
    );
    await writeFile(join(source, "dist", "server.cjs"), "module.exports={}\n");
    const { stdout } = await run(
      "npm",
      ["pack", "--json", "--pack-destination", directory],
      { cwd: source },
    );
    const packed = join(
      directory,
      (JSON.parse(stdout) as { filename: string }[])[0]?.filename ?? "",
    );

    await expect(repackArchive(packed, target, scratch)).resolves.toMatchObject(
      {
        name: "openbrf-plugin-packed",
        version: "2.1.0",
        dependencies: { "local-package": "file:/elsewhere" },
      },
    );
    expect(await tree(await npmUnpacks(target))).toEqual(
      await tree(await npmUnpacks(packed)),
    );
  });

  it("reads past the files in front of it", async () => {
    const path = await archive([
      { path: "package/dist/server.cjs", body: "x".repeat(70_000) },
      root,
    ]);

    await expect(repackArchive(path, target, scratch)).resolves.toEqual(
      JSON.parse(manifest),
    );
  });

  it("does not take a nested package.json for the package's own", async () => {
    const path = await archive([
      { path: "package/node_modules/x/package.json", body: "{}" },
      root,
    ]);

    await expect(repackArchive(path, target, scratch)).resolves.toEqual(
      JSON.parse(manifest),
    );
  });

  it("follows a pax path, as npm does", async () => {
    const path = await archive([
      {
        path: "PaxHeader",
        type: "x",
        body: pax({ path: "package/package.json" }),
      },
      { path: "package/innocent.txt", body: manifest },
    ]);

    await expect(repackArchive(path, target, scratch)).resolves.toEqual(
      JSON.parse(manifest),
    );
  });

  it("gives npm only the files, under package/", async () => {
    const path = await archive([
      root,
      { path: "package/dist/", type: "5" },
      { path: "package/dist/index.js", body: "module.exports={}\n" },
      { path: "package/escape", type: "2", linkname: "../../etc/passwd" },
      { path: "package/same", type: "1", linkname: "package/package.json" },
      { path: "package/fifo", type: "6" },
    ]);

    await repackArchive(path, target, scratch);

    expect((await npmLists(target)).sort()).toEqual([
      "Directory package/dist/",
      "File package/dist/index.js",
      "File package/package.json",
    ]);
  });

  it("packs a file whose name starts with @ as the file it is", async () => {
    const path = await archive([
      root,
      { path: "package/@asset.txt", body: "an asset\n" },
      { path: "package/@dir/inner.txt", body: "inner\n" },
    ]);

    await repackArchive(path, target, scratch);

    expect((await npmLists(target)).sort()).toEqual([
      "Directory package/@dir/",
      "File package/@asset.txt",
      "File package/@dir/inner.txt",
      "File package/package.json",
    ]);
    expect(await tree(await unpacks(target))).toEqual({
      "@asset.txt": sha256("an asset\n"),
      "@dir/inner.txt": sha256("inner\n"),
      "package.json": sha256(manifest),
    });
  });

  it("does not read a file named @x as an archive to copy entries from", async () => {
    // What a name starting with @ would pull in if it were read as an
    // archive: a link, and a name only some tar readers read one way.
    const nested = gzipSync(
      Buffer.concat([
        entryBytes({
          path: "package/link",
          type: "2",
          linkname: "../../outside",
        }),
        entryBytes({ path: "package/a\nb.txt", body: "ambiguous" }),
        Buffer.alloc(1024),
      ]),
    );
    const path = await archive([
      root,
      // Ordinary text under @payload.tgz, and a tar under payload.tgz, the
      // name an @-reading of the first would point at.
      { path: "package/@payload.tgz", body: "not an archive\n" },
      { path: "package/payload.tgz", body: nested },
    ]);

    await repackArchive(path, target, scratch);

    expect((await npmLists(target)).sort()).toEqual([
      "File package/@payload.tgz",
      "File package/package.json",
      "File package/payload.tgz",
    ]);
    expect(await tree(await unpacks(target))).toEqual({
      "@payload.tgz": sha256("not an archive\n"),
      "package.json": sha256(manifest),
      "payload.tgz": sha256(nested),
    });
  });

  it("writes the same archive for the same files", async () => {
    const path = await archive([
      root,
      { path: "package/dist/index.js", body: "module.exports={}\n" },
    ]);
    const again = join(directory, "again.tgz");

    await repackArchive(path, target, scratch);
    await repackArchive(path, again, scratch);

    expect(await readFile(again)).toEqual(await readFile(target));
  });

  it("leaves nothing unpacked behind", async () => {
    const path = await archive([root]);

    await repackArchive(path, target, scratch);

    await expect(readdir(scratch)).rejects.toThrow("ENOENT");
  });

  it("refuses a corrupt header, and gives npm nothing", async () => {
    const path = join(directory, "corrupt.tgz");
    await writeFile(path, gzipSync(Buffer.alloc(512, 0x41)));

    await expect(repackArchive(path, target, scratch)).rejects.toThrow();
    await expect(readFile(target)).rejects.toThrow("ENOENT");
  });

  it("refuses an archive with no package.json", async () => {
    const path = await archive([{ path: "package/index.js", body: "" }]);

    await expect(repackArchive(path, target, scratch)).rejects.toThrow(
      "holds no package.json",
    );
    await expect(readFile(target)).rejects.toThrow("ENOENT");
  });

  it("refuses a package.json that is a link, which npm does not unpack", async () => {
    const path = await archive([
      { path: "package/package.json", type: "2", linkname: "elsewhere" },
    ]);

    await expect(repackArchive(path, target, scratch)).rejects.toThrow(
      "holds no package.json",
    );
  });

  it("refuses a package.json that is not JSON", async () => {
    const path = await archive([
      { path: "package/package.json", body: "{ not json" },
    ]);

    await expect(repackArchive(path, target, scratch)).rejects.toThrow(
      "not valid JSON",
    );
  });

  it.each([
    ["a newline", "package/a\nb.js"],
    ["a tab", "package/a\tb.js"],
    ["a backslash", "package/a\\b.js"],
  ])("refuses a file name with %s", async (_case, name) => {
    const path = await archive([root, { path: name, body: "" }]);

    await expect(repackArchive(path, target, scratch)).rejects.toThrow(
      "control character or a backslash",
    );
    await expect(readFile(target)).rejects.toThrow("ENOENT");
  });
});

/**
 * Archives holding a plain package.json and, after it, a second one only some
 * tar readers take for the package's own, or something else only some read
 * one way. Whatever the repack returns, npm has to unpack exactly the files it
 * checked from the archive it is given - or the archive has to be refused.
 */
describe("repackArchive against npm", () => {
  // A whole entry, held as the body of another so only some readers see it.
  const carried = entryBytes({ path: "package/package.json", body: smuggled });

  it.each<[string, Entry[]]>([
    ["the same path twice", [root, { ...root, body: smuggled }]],
    [
      "a copy behind a dot segment",
      [root, { path: "package/./package.json", body: smuggled }],
    ],
    [
      "a copy behind a doubled slash",
      [root, { path: "package//package.json", body: smuggled }],
    ],
    [
      "a copy under another top directory",
      [root, { path: "other/package.json", body: smuggled }],
    ],
    [
      "a copy a ustar prefix places",
      [root, { path: "package.json", prefix: "package", body: smuggled }],
    ],
    [
      "a name that continues past a NUL",
      [
        root,
        {
          path: Buffer.from(`\0\n${"/".repeat(86)}package.json`, "binary"),
          body: smuggled,
        },
      ],
    ],
    [
      "a pax path broken by a newline",
      [
        root,
        {
          path: "PaxHeader",
          type: "x",
          body: pax({ path: "package/x\ny" }),
        },
        { path: "package/package.json", body: smuggled },
      ],
    ],
    [
      "a pax path that continues past a NUL",
      [
        root,
        {
          path: "PaxHeader",
          type: "x",
          body: pax({ path: "package/package.json\0z" }),
        },
        { path: "package/other", body: smuggled },
      ],
    ],
    [
      "a pax size on a meta entry",
      [
        root,
        { path: "PaxHeader", type: "x", body: pax({ size: "0" }) },
        { path: "././@LongLink", type: "L", body: "package/other" },
        { path: "package/package.json", body: smuggled },
      ],
    ],
    [
      "a global pax record naming a link",
      [
        {
          path: "pax_global",
          type: "g",
          body: pax({ linkpath: "../../outside" }),
        },
        root,
        { path: "package/link", type: "2" },
      ],
    ],
    [
      "a Windows drive in the path",
      [root, { path: "package/c:package.json", body: smuggled }],
    ],
    [
      "a backslash in the top directory",
      [root, { path: "pkg\\x/package.json", body: smuggled }],
    ],
    [
      "a file entry carrying a link name",
      [root, { path: "package/carrier", linkname: "anything", body: carried }],
    ],
    [
      "a checksum that runs into the type",
      [
        root,
        { path: "package/carrier", unterminatedChecksum: true, body: carried },
      ],
    ],
    [
      "a GNU long name",
      [
        root,
        { path: "././@LongLink", type: "L", body: "package/package.json" },
        { path: "package/other", body: smuggled },
      ],
    ],
    [
      "a directory entry that carries content",
      [root, { path: "package/dist/", type: "5", body: carried }],
    ],
    [
      "a link through a link",
      [
        root,
        { path: "package/a", type: "2", linkname: "." },
        { path: "package/a/b", type: "2", linkname: "../.." },
        { path: "package/a/b/package.json", body: smuggled },
      ],
    ],
  ])(
    "gives npm exactly the files it read, or refuses, for %s",
    async (_case, entries) => {
      const path = await archive(entries);

      const result = await repack(path);
      if (result instanceof Error) {
        await expect(readFile(target)).rejects.toThrow("ENOENT");
        return;
      }

      expect(await npmReads(target)).toEqual(result);
      expect(await tree(await npmUnpacks(target))).toEqual(
        await tree(await unpacks(target)),
      );
      for (const entry of await npmLists(target)) {
        expect(entry).toMatch(/^(File|Directory) package\/[^\\]*$/u);
      }
    },
  );
});
