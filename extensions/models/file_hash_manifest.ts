/**
 * @puddleworks/file-hash-manifest — Create and verify file hash manifests
 *
 * Create a stable SHA-256 manifest of named files, folders or the files of a
 * git commit, and check the same set later against a pinned manifest, reporting
 * missing, extra and changed files.
 *
 * Output: One dated record in swamp data for each run: the manifest in
 * sha256sum format (one ./path line per file, sorted by path), its file count
 * and tree hash (the SHA-256 of the manifest bytes); with pinned, also each
 * missing, extra and changed file by name and kind, and whether the set
 * matches.
 *
 * Out of scope:
 * - Signing manifests
 * - Changing the hashed files
 *
 * It only reads: files on disk, or a commit's files through `git ls-tree` and
 * `git cat-file`, with optional locks and hooks off. The manifest is in
 * sha256sum format, so `sha256sum -c` reads it, and its tree hash (the
 * SHA-256 of the manifest bytes) equals that of
 * `find . -name .git -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum`
 * for a whole folder with at least one file, apart from what is skipped or
 * left out. Paths in the record are relative to root, and root and the
 * pinned file are shown with the home folder as `~`.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { z } from "npm:zod@4";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  root: z.string().min(1).describe(
    "The folder the paths are read from and named relative to. With commit, a folder inside a git checkout.",
  ),
  paths: z.string().default(".").describe(
    "Files and folders to hash, relative to root, separated by commas or new lines; a folder means every file under it, and .git folders are skipped. The default, ., is all of root.",
  ),
  commit: z.string().default("").describe(
    "A commit, tag or branch of the git checkout root is in. When given, the files are read as they are in that commit instead of on disk. Empty reads the files on disk.",
  ),
  pinned: z.string().default("").describe(
    "The path of a pinned manifest to check against, in sha256sum format, such as one saved from an earlier result or written by sha256sum. Empty only creates the manifest.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** A file that is not hashed: a link, a submodule or another kind of entry. */
export const SkippedSchema = z.object({
  path: z.string(),
  kind: z.enum(["symlink", "submodule", "swamp-data", "other"]),
});

/** One difference from the pinned manifest. */
export const DifferenceSchema = z.object({
  path: z.string(),
  kind: z.enum(["missing", "extra", "changed"]),
  expected: z.string().optional(),
  actual: z.string().optional(),
});

/** The check against a pinned manifest. */
export const CheckSchema = z.object({
  pinned: z.string(),
  pinnedFiles: z.number().int(),
  pinnedTreeHash: z.string(),
  matches: z.boolean(),
  missing: z.array(z.string()),
  extra: z.array(z.string()),
  changed: z.array(z.string()),
  differences: z.array(DifferenceSchema),
});

/** What one run produces. */
export const ItemSchema = z.object({
  root: z.string(),
  paths: z.array(z.string()),
  commit: z.string().nullable(),
  files: z.number().int(),
  treeHash: z.string(),
  manifest: z.string(),
  skipped: z.array(SkippedSchema),
  notFound: z.array(z.string()),
  check: CheckSchema.nullable(),
  summary: z.string(),
  createdAt: z.iso.datetime(),
});
/** What one run produces. */
export type Item = z.infer<typeof ItemSchema>;

/**
 * One run's result. One dated record in swamp data for each run: the manifest
 * in sha256sum format (one ./path line per file, sorted by path), its file
 * count and tree hash (the SHA-256 of the manifest bytes); with pinned, also
 * each missing, extra and changed file by name and kind, and whether the set
 * matches.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(ItemSchema),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** Where the home folder is. Tests swap `home` to check how paths are shown. */
export const HOST = {
  /** The home folder's absolute path, or an empty string when unknown. */
  home(): string {
    try {
      return Deno.env.get("HOME") ?? "";
    } catch {
      return "";
    }
  },
};

/** The SHA-256 of no bytes: the tree hash of an empty manifest. */
const NOTHING_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Refuses bytes that aren't UTF-8, so two names never become one. */
const strict = new TextDecoder("utf-8", { fatal: true });

/** The home folder as given and as its real path (they differ when it is reached through a link), longest first. */
function homes(): string[] {
  const home = HOST.home().replace(/\/+$/, "");
  if (!home) return [];
  let real = home;
  try {
    real = Deno.realPathSync(home);
  } catch {
    // An unreadable or missing home folder has no other spelling.
  }
  return [...new Set([home, real])].sort((a, b) => b.length - a.length);
}

/** A path with the home folder written as `~`. */
export function tilde(path: string): string {
  for (const home of homes()) {
    if (path === home) return "~";
    if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  }
  return path;
}

/** Every mention of the home folder in a text written as `~`, only where a path part ends. */
function scrub(text: string): string {
  for (const home of homes()) {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`${escaped}(?![A-Za-z0-9._-])`, "g"), "~");
  }
  return text;
}

/** A leading `~` or `~/` as the home folder. */
function expandHome(path: string): string {
  const home = HOST.home();
  if (path === "~") return home || path;
  return path.startsWith("~/") && home ? `${home}${path.slice(1)}` : path;
}

/** Normalise a relative path: `.` and empty parts dropped, `..` resolved. Null when it leaves its base. */
function normalise(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

/** The named paths: split on commas and new lines, checked, normalised and de-duplicated. "" is all of root. */
function namedPaths(paths: string): string[] {
  const seen = new Set<string>();
  for (const raw of paths.split(/[,\n]/)) {
    const part = raw.trim();
    if (!part) continue;
    if (part.startsWith("/") || part === "~" || part.startsWith("~/")) {
      throw new Error(`The path "${scrub(part)}" must be relative to root.`);
    }
    const n = normalise(part);
    if (n === null) {
      throw new Error(`The path "${part}" is outside root.`);
    }
    seen.add(n);
  }
  if (seen.size === 0) seen.add("");
  // A path inside another named folder adds nothing.
  const all = [...seen].sort();
  return all.filter((p) =>
    !all.some((q) => q !== p && (q === "" || p.startsWith(`${q}/`)))
  );
}

/** Compare two strings by their UTF-8 bytes, as `LC_ALL=C sort` does. */
function byBytes(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/** One manifest line, written as sha256sum writes it (names with `\`, CR or LF escaped). */
function line(hash: string, path: string): string {
  const name = `./${path}`;
  if (!/[\\\n\r]/.test(name)) return `${hash}  ${name}\n`;
  const escaped = name.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(
    /\r/g,
    "\\r",
  );
  return `\\${hash}  ${escaped}\n`;
}

function sha256(text: string): string {
  return createHash("sha256").update(encoder.encode(text)).digest("hex");
}

/** The manifest text of a set of path to hash. */
function render(hashes: Map<string, string>): string {
  return [...hashes.keys()].sort(byBytes).map((p) => line(hashes.get(p)!, p))
    .join("");
}

/** What was found under root: path to hash, the skipped entries, and the named paths not found. */
interface Found {
  hashes: Map<string, string>;
  skipped: Array<z.infer<typeof SkippedSchema>>;
  notFound: string[];
  /** Whether the pinned file was under root and left out. */
  pinnedLeftOut: boolean;
  /** Whether a .gitattributes may make the stored bytes differ from the disk (commit mode). */
  attributes: boolean;
}

function unreadable(rel: string): Error {
  return new Error(
    `The file ./${rel} can't be read, or went away while it was read.`,
  );
}

async function hashFile(path: string, rel: string): Promise<string> {
  try {
    const hash = createHash("sha256");
    using file = await Deno.open(path, { read: true });
    for await (const chunk of file.readable) hash.update(chunk);
    return hash.digest("hex");
  } catch {
    throw unreadable(rel);
  }
}

/** Whether `rel` is a `.swamp` folder beside a `.swamp.yaml`: swamp's own data, which changes on every run. */
async function isSwampData(root: string, rel: string): Promise<boolean> {
  const at = rel.lastIndexOf("/");
  if (rel.slice(at + 1) !== ".swamp") return false;
  const parent = at < 0 ? root : `${root}/${rel.slice(0, at)}`;
  try {
    return (await Deno.lstat(`${parent}/.swamp.yaml`)).isFile;
  } catch {
    return false;
  }
}

/**
 * Read the named paths from the disk, never following a link: a named path
 * through a link, or a link met in a folder, is skipped. `leaveOut` is the
 * pinned file's real path, which is not hashed.
 */
async function fromDisk(
  root: string,
  named: string[],
  leaveOut: string | null,
): Promise<Found> {
  const found: Found = {
    hashes: new Map(),
    skipped: [],
    notFound: [],
    pinnedLeftOut: false,
    attributes: false,
  };
  async function visit(rel: string): Promise<void> {
    const full = rel ? `${root}/${rel}` : root;
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(full);
    } catch {
      if (rel.includes("\uFFFD")) {
        throw new Error(
          `A file name in ./${
            rel.slice(0, rel.lastIndexOf("/") + 1)
          } isn't valid UTF-8.`,
        );
      }
      throw unreadable(rel);
    }
    if (info.isSymlink) found.skipped.push({ path: rel, kind: "symlink" });
    else if (info.isDirectory && await isSwampData(root, rel)) {
      found.skipped.push({ path: rel, kind: "swamp-data" });
    } else if (info.isFile) {
      if (full === leaveOut) found.pinnedLeftOut = true;
      else found.hashes.set(rel, await hashFile(full, rel));
    } else if (info.isDirectory) {
      const names: string[] = [];
      try {
        for await (const entry of Deno.readDir(full)) {
          if (entry.name !== ".git") names.push(entry.name);
        }
      } catch {
        throw unreadable(rel || ".");
      }
      for (const name of names.sort(byBytes)) {
        await visit(rel ? `${rel}/${name}` : name);
      }
    } else found.skipped.push({ path: rel, kind: "other" });
  }
  named: for (const rel of named) {
    const parts = rel ? rel.split("/") : [];
    if (parts.includes(".git")) {
      found.notFound.push(rel);
      continue;
    }
    // Every folder on the way must be a real folder, not a link.
    for (let i = 1; i < parts.length; i++) {
      let info: Deno.FileInfo;
      try {
        info = await Deno.lstat(`${root}/${parts.slice(0, i).join("/")}`);
      } catch {
        found.notFound.push(rel);
        continue named;
      }
      if (info.isSymlink) {
        found.skipped.push({ path: rel, kind: "symlink" });
        continue named;
      }
      if (!info.isDirectory) {
        found.notFound.push(rel);
        continue named;
      }
    }
    try {
      await Deno.lstat(rel ? `${root}/${rel}` : root);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        found.notFound.push(rel);
        continue;
      }
      throw unreadable(rel);
    }
    await visit(rel);
  }
  return found;
}

/** Arguments that make git only read: no optional locks, no hooks, no fsmonitor, no prompts, names taken literally. */
const GIT_READ = [
  "--no-optional-locks",
  "--literal-pathspecs",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
];
const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_NO_LAZY_FETCH: "1",
  LC_ALL: "C",
};

/**
 * Git's environment: cleared, so a caller's GIT_DIR, GIT_WORK_TREE,
 * GIT_INDEX_FILE or GIT_OBJECT_DIRECTORY can't point it at another repo.
 */
function gitEnv(): Record<string, string> {
  const keep: Record<string, string> = {};
  for (const name of ["PATH", "HOME"]) {
    try {
      const value = Deno.env.get(name);
      if (value !== undefined) keep[name] = value;
    } catch {
      // Without env access git gets only the read-only variables.
    }
  }
  return { ...keep, ...GIT_ENV };
}

async function git(root: string, args: string[]): Promise<Uint8Array> {
  // swamp-quality-ignore deno-command: commit mode reads a commit through git, read-only (ls-tree, cat-file, rev-parse); arguments are passed as an array, never through a shell
  const out = await new Deno.Command("git", {
    args: ["-C", root, ...GIT_READ, ...args],
    clearEnv: true,
    env: gitEnv(),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args[0]} failed: ${scrub(decoder.decode(out.stderr).trim())}`,
    );
  }
  return out.stdout;
}

/** Reads a stream: one line at a time, or a set number of bytes. */
class Reader {
  #buffer = new Uint8Array(0);
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }
  async #more(): Promise<void> {
    const { value, done } = await this.#reader.read();
    if (done) throw new Error("git cat-file ended early");
    const next = new Uint8Array(this.#buffer.length + value.length);
    next.set(this.#buffer);
    next.set(value, this.#buffer.length);
    this.#buffer = next;
  }
  async line(): Promise<string> {
    while (true) {
      const at = this.#buffer.indexOf(10);
      if (at >= 0) {
        const text = decoder.decode(this.#buffer.subarray(0, at));
        this.#buffer = this.#buffer.slice(at + 1);
        return text;
      }
      await this.#more();
    }
  }
  /** Feed exactly `size` bytes to `take`. */
  async bytes(size: number, take: (chunk: Uint8Array) => void): Promise<void> {
    let left = size;
    while (left > 0) {
      if (this.#buffer.length === 0) await this.#more();
      const n = Math.min(left, this.#buffer.length);
      take(this.#buffer.subarray(0, n));
      this.#buffer = this.#buffer.slice(n);
      left -= n;
    }
  }
  release(): void {
    this.#reader.releaseLock();
  }
}

/** Read the named paths as they are in a commit, through git's object store only. */
async function fromCommit(
  root: string,
  commit: string,
  named: string[],
  leaveOut: string | null,
): Promise<{ id: string; found: Found }> {
  let prefix: string;
  try {
    prefix = decoder.decode(await git(root, ["rev-parse", "--show-prefix"]))
      .trim();
  } catch (e) {
    const why = e instanceof Error ? scrub(e.message) : "";
    throw new Error(
      `root ${tilde(root)} is not in a git checkout${why ? ` (${why})` : ""}.`,
    );
  }
  let id = "";
  if (!commit.startsWith("-")) {
    try {
      id = decoder.decode(
        await git(root, [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${commit}^{commit}`,
        ]),
      ).trim();
    } catch {
      id = "";
    }
  }
  if (!/^[0-9a-f]{40,64}$/.test(id)) {
    throw new Error(`"${scrub(commit)}" is not a commit in root's checkout.`);
  }
  const specs = named.flatMap((rel) => {
    const spec = `${prefix}${rel}`.replace(/\/$/, "");
    return spec ? [spec] : [];
  });
  let listing: string;
  try {
    listing = strict.decode(
      await git(root, [
        "ls-tree",
        "-r",
        "-z",
        "--full-tree",
        id,
        "--",
        ...specs,
      ]),
    );
  } catch (e) {
    if (e instanceof TypeError) {
      throw new Error("A file name in the commit isn't valid UTF-8.");
    }
    throw e;
  }
  const found: Found = {
    hashes: new Map(),
    skipped: [],
    notFound: [],
    pinnedLeftOut: false,
    attributes: false,
  };
  const blobs: Array<{ path: string; oid: string }> = [];
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    const full = entry.slice(tab + 1);
    if (!full.startsWith(prefix)) continue;
    const path = full.slice(prefix.length);
    if (path.split("/").includes(".git")) continue;
    if (mode === "120000") found.skipped.push({ path, kind: "symlink" });
    else if (mode === "160000" || type === "commit") {
      found.skipped.push({ path, kind: "submodule" });
    } else if (type === "blob") {
      if (path === leaveOut) found.pinnedLeftOut = true;
      else blobs.push({ path, oid });
    } else found.skipped.push({ path, kind: "other" });
  }
  const listed = [
    ...blobs.map((b) => b.path),
    ...found.skipped.map((s) => s.path),
  ];
  for (const rel of named) {
    if (rel && !listed.some((p) => p === rel || p.startsWith(`${rel}/`))) {
      found.notFound.push(rel);
    }
  }
  // A root folder the commit doesn't hold: git lists nothing under it.
  if (prefix && named.includes("") && listed.length === 0) {
    found.notFound.push(".");
  }
  found.attributes = blobs.some((b) =>
    b.path.split("/").pop() === ".gitattributes"
  );
  if (!found.attributes) {
    try {
      await git(root, ["cat-file", "-e", `${id}:.gitattributes`]);
      found.attributes = true;
    } catch {
      // No .gitattributes at the top of the commit.
    }
  }
  if (blobs.length > 0) {
    // swamp-quality-ignore deno-command: commit mode reads a commit through git, read-only (ls-tree, cat-file, rev-parse); arguments are passed as an array, never through a shell
    const child = new Deno.Command("git", {
      args: ["-C", root, ...GIT_READ, "cat-file", "--batch"],
      clearEnv: true,
      env: gitEnv(),
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const writer = child.stdin.getWriter();
    const reader = new Reader(child.stdout);
    try {
      for (const blob of blobs) {
        await writer.write(encoder.encode(`${blob.oid}\n`));
        const head = (await reader.line()).split(" ");
        if (head[1] !== "blob") {
          throw new Error(
            `The file ./${blob.path} is not in the local object store (${
              head[1] === "missing"
                ? "missing, as in a partial clone"
                : "not a file"
            }); nothing is fetched.`,
          );
        }
        const hash = createHash("sha256");
        await reader.bytes(Number(head[2]), (chunk) => hash.update(chunk));
        await reader.line();
        found.hashes.set(blob.path, hash.digest("hex"));
      }
    } finally {
      await writer.close().catch(() => {});
      reader.release();
      await child.status;
    }
  }
  return { id, found };
}

/** Read a pinned manifest in sha256sum format: path (without ./) to hash. */
async function readPinned(path: string): Promise<Map<string, string>> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch {
    throw new Error(`The pinned manifest ${tilde(path)} can't be read.`);
  }
  const pins = new Map<string, string>();
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  lines.forEach((raw, i) => {
    // A name holding a CR is written escaped as \r, so a trailing CR is
    // always a CRLF line end.
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text.trim() === "") return;
    const m = /^(\\?)([0-9a-fA-F]{64}) [ *](.+)$/.exec(text);
    if (!m) {
      throw new Error(
        `The pinned manifest ${
          tilde(path)
        } has a line that isn't in sha256sum format: line ${i + 1}.`,
      );
    }
    let name = m[3];
    if (m[1]) {
      name = name.replace(
        /\\(.)/g,
        (_, c: string) => c === "n" ? "\n" : c === "r" ? "\r" : c,
      );
    }
    const rel = name.startsWith("/") ? null : normalise(name);
    if (!rel) {
      throw new Error(
        `The pinned manifest ${tilde(path)} names a path outside root: line ${
          i + 1
        }.`,
      );
    }
    if (pins.has(rel)) {
      throw new Error(
        `The pinned manifest ${tilde(path)} names a path twice: line ${i + 1}.`,
      );
    }
    pins.set(rel, m[2].toLowerCase());
  });
  return pins;
}

function compare(
  pinned: string,
  pins: Map<string, string>,
  now: Map<string, string>,
): z.infer<typeof CheckSchema> {
  const differences: Array<z.infer<typeof DifferenceSchema>> = [];
  for (const [path, expected] of pins) {
    const actual = now.get(path);
    if (actual === undefined) {
      differences.push({ path, kind: "missing", expected });
    } else if (actual !== expected) {
      differences.push({ path, kind: "changed", expected, actual });
    }
  }
  for (const [path, actual] of now) {
    if (!pins.has(path)) differences.push({ path, kind: "extra", actual });
  }
  differences.sort((a, b) => byBytes(a.path, b.path));
  const of = (kind: string) =>
    differences.filter((d) => d.kind === kind).map((d) => d.path);
  return {
    pinned: tilde(pinned),
    pinnedFiles: pins.size,
    pinnedTreeHash: sha256(render(pins)),
    matches: differences.length === 0,
    missing: of("missing"),
    extra: of("extra"),
    changed: of("changed"),
    differences,
  };
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function summarise(item: Omit<Item, "summary">, found: Found): string {
  const parts = [
    item.files === 0
      ? `No files, tree ${item.treeHash}`
      : `${plural(item.files, "file")}, tree ${item.treeHash}`,
  ];
  if (item.check) {
    const c = item.check;
    if (c.matches) parts.push("matches the pinned manifest");
    else {
      const counts = [
        c.changed.length ? `${c.changed.length} changed` : "",
        c.missing.length ? `${c.missing.length} missing` : "",
        c.extra.length ? `${c.extra.length} extra` : "",
      ].filter(Boolean).join(", ");
      parts.push(`differs from the pinned manifest: ${counts}`);
    }
  }
  if (found.pinnedLeftOut) {
    parts.push("the pinned manifest left out of the files");
  }
  if (found.attributes) {
    parts.push(
      "the commit has a .gitattributes, so files on disk may differ from the stored bytes",
    );
  }
  if (item.skipped.length) parts.push(`${item.skipped.length} skipped`);
  if (item.notFound.length) parts.push(`${item.notFound.length} not found`);
  return parts.join("; ");
}

/**
 * Create the manifest of the named files under root, from the disk or from a
 * commit, and check it against the pinned manifest when one is given.
 * Reads only; returns one item.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<Result["items"]> {
  try {
    return [await manifestOf(args)];
  } catch (e) {
    throw new Error(scrub(e instanceof Error ? e.message : String(e)));
  }
}

async function manifestOf(args: RunArgs): Promise<Item> {
  const given = expandHome(args.root);
  let root: string;
  try {
    root = await Deno.realPath(given);
    if (!(await Deno.stat(root)).isDirectory) throw new Error();
  } catch {
    throw new Error(`root ${tilde(given)} is not a folder.`);
  }
  const named = namedPaths(args.paths);
  const pinnedPath = args.pinned.trim();
  let pinnedFull: string | null = null;
  let pins: Map<string, string> | null = null;
  if (pinnedPath) {
    const at = expandHome(pinnedPath);
    pinnedFull = at.startsWith("/") ? at : `${root}/${at}`;
    pins = await readPinned(pinnedFull);
  }
  let commit: string | null = null;
  let found: Found;
  if (args.commit.trim()) {
    let leaveOut: string | null = null;
    if (pinnedFull) {
      const real = await Deno.realPath(pinnedFull).catch(() => "");
      if (real.startsWith(`${root}/`)) leaveOut = real.slice(root.length + 1);
    }
    const read = await fromCommit(root, args.commit.trim(), named, leaveOut);
    commit = read.id;
    found = read.found;
  } else {
    let leaveOut: string | null = null;
    if (pinnedFull) {
      try {
        leaveOut = await Deno.realPath(pinnedFull);
      } catch {
        leaveOut = null;
      }
    }
    found = await fromDisk(root, named, leaveOut);
  }
  const manifest = render(found.hashes);
  const check: Item["check"] = pins && pinnedFull
    ? compare(pinnedFull, pins, found.hashes)
    : null;
  const item = {
    root: tilde(root),
    paths: named.map((p) => p || "."),
    commit,
    files: found.hashes.size,
    treeHash: manifest ? sha256(manifest) : NOTHING_HASH,
    manifest,
    skipped: found.skipped.sort((a, b) => byBytes(a.path, b.path)),
    notFound: found.notFound,
    check,
    createdAt: new Date().toISOString(),
  };
  return { ...item, summary: summarise(item, found) };
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/file-hash-manifest` model: one `run` method that writes one result. */
export const model = {
  type: "@puddleworks/file-hash-manifest",
  version: "2026.12.30.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "One dated record in swamp data for each run: the manifest in " +
        "sha256sum format (one ./path line per file, sorted by path), its " +
        "file count and tree hash (the SHA-256 of the manifest bytes); with " +
        "pinned, also each missing, extra and changed file by name and " +
        "kind, and whether the set matches.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "Create a stable SHA-256 manifest of named files, folders or the " +
        "files of a git commit, and check the same set later against a " +
        "pinned manifest, reporting missing, extra and changed files.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.run(args, context.globalArgs);
        const shown = {
          ...args,
          root: tilde(args.root),
          pinned: tilde(args.pinned),
        };
        const result: Result = {
          args: shown,
          items,
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
