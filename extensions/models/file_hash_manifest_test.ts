/**
 * Tests for @puddleworks/file-hash-manifest.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./file_hash_manifest.ts";

/** Values for the required inputs. */
const REQUIRED = { root: "example" };

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/file-hash-manifest");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), [
    "commit",
    "paths",
    "pinned",
    "root",
  ]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), {
    ...REQUIRED,
    paths: ".",
    commit: "",
    pinned: "",
  });
});

Deno.test("run arguments require root", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, root: undefined }).success,
    false,
  );
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["root", 1],
    ["paths", 1],
    ["commit", 1],
    ["pinned", 1],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

// ---------------------------------------------------------------------------
// Tests of the real behaviour: temp folders and temp git repos, made-up names.
// ---------------------------------------------------------------------------

import { assert, assertMatch, assertRejects } from "jsr:@std/assert@1.0.19";
import { HOST, type Item, run, type RunArgs } from "./file_hash_manifest.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const NOTHING =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Run `run` with the defaults filled in, and give back its one item. */
async function manifest(args: Partial<RunArgs> & { root: string }) {
  const items = await run(RunArgsSchema.parse(args), SETTINGS);
  assertEquals(items.length, 1);
  return items[0];
}

/** Make a folder of files from a map of relative path to text. */
async function tree(files: Record<string, string>, base?: string) {
  const root = base ?? await Deno.makeTempDir({ prefix: "fhm-" });
  for (const [path, text] of Object.entries(files)) {
    const full = `${root}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(full, text);
  }
  return root;
}

async function sh(
  cwd: string,
  cmd: string[],
  env: Record<string, string> = {},
) {
  const out = await new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd,
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(`${cmd.join(" ")}: ${dec.decode(out.stderr)}`);
  }
  return dec.decode(out.stdout);
}

async function have(cmd: string) {
  try {
    await new Deno.Command(cmd, {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    })
      .output();
    return true;
  } catch (e) {
    // Only a program that isn't installed counts as missing, and never in CI.
    if (e instanceof Deno.errors.NotFound && !Deno.env.get("CI")) return false;
    throw e;
  }
}

/** A git repo with one commit of `files`. */
async function repo(files: Record<string, string>) {
  const root = await tree(files);
  await sh(root, ["git", "init", "-q", "-b", "main"]);
  await sh(root, ["git", "add", "-A"]);
  await sh(root, [
    "git",
    "-c",
    "user.name=Example",
    "-c",
    "user.email=dev@example.com",
    "commit",
    "-q",
    "-m",
    "one",
  ]);
  return root;
}

async function commitAll(root: string, message: string) {
  await sh(root, ["git", "add", "-A"]);
  await sh(root, [
    "git",
    "-c",
    "user.name=Example",
    "-c",
    "user.email=dev@example.com",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return (await sh(root, ["git", "rev-parse", "HEAD"])).trim();
}

/** Every entry under `root`, .git included: kind, size, mtime and bytes. */
async function snapshot(root: string) {
  const seen: Record<string, string> = {};
  async function walk(dir: string, rel: string) {
    const st = await Deno.lstat(dir);
    seen[rel || "."] = `dir ${st.mtime?.getTime()}`;
    for await (const e of Deno.readDir(dir)) {
      const full = `${dir}/${e.name}`;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) await walk(full, r);
      else {
        const s = await Deno.lstat(full);
        const bytes = e.isFile
          ? await Deno.readFile(full)
          : enc.encode(await Deno.readLink(full));
        seen[r] = `${
          e.isFile ? "file" : "link"
        } ${s.size} ${s.mtime?.getTime()} ${Array.from(bytes).join(",")}`;
      }
    }
  }
  await walk(root, "");
  return seen;
}

const FILES = {
  "a.txt": "alpha\n",
  "dir/b.txt": "beta\n",
  "dir/deeper/c.bin": "\u0000\u0001gamma",
  "empty": "",
  "with space.txt": "space\n",
  "ünï/çödé.txt": "accents\n",
  // UTF-16 order puts U+1F600 (a surrogate pair) before U+FF61; byte order after.
  "\uFF61.txt": "halfwidth\n",
  "\u{1F600}.txt": "emoji\n",
};

Deno.test("AC1: the same files give the same manifest bytes and tree hash", async () => {
  const root = await tree(FILES);
  const one = await manifest({ root });
  const two = await manifest({ root });
  assertEquals(one.manifest, two.manifest);
  assertEquals(one.treeHash, two.treeHash);
  assertEquals(one.files, 8);
  const lines = one.manifest.trimEnd().split("\n");
  assertEquals(lines.length, 8);
  for (const line of lines) assertMatch(line, /^[0-9a-f]{64} {2}\.\/.+$/);
  assert(one.manifest.endsWith("\n"));
  // Sorted by path bytes, as LC_ALL=C sort does.
  assertEquals(lines.map((l) => l.slice(66)), [
    "./a.txt",
    "./dir/b.txt",
    "./dir/deeper/c.bin",
    "./empty",
    "./with space.txt",
    "./ünï/çödé.txt",
    "./\uFF61.txt",
    "./\u{1F600}.txt",
  ]);
  assertEquals(
    lines[3],
    `${NOTHING}  ./empty`,
  );
});

Deno.test("AC1: overlapping paths give one line per file, and the manifest reads back as pinned", async () => {
  const root = await tree(FILES);
  const whole = await manifest({ root });
  for (
    const paths of [
      "., a.txt",
      "dir, dir/b.txt, dir/deeper",
      "dir/deeper/c.bin, dir",
    ]
  ) {
    const got = await manifest({ root, paths });
    const names = got.manifest.trimEnd().split("\n").map((l) => l.slice(66));
    assertEquals(new Set(names).size, names.length, paths);
    const pins = await pinned(got.manifest);
    assertEquals(
      (await manifest({ root, paths, pinned: pins })).check?.matches,
      true,
      paths,
    );
  }
  assertEquals(
    (await manifest({ root, paths: "., a.txt" })).manifest,
    whole.manifest,
  );
});

Deno.test("AC1: the order and spelling of paths don't change the manifest", async () => {
  const root = await tree(FILES);
  const a = await manifest({ root, paths: "dir, a.txt" });
  const b = await manifest({
    root,
    paths: "./a.txt\ndir/\n\n  dir/b.txt ,dir",
  });
  assertEquals(a.manifest, b.manifest);
  assertEquals(a.treeHash, b.treeHash);
  assertEquals(a.files, 3);
  assertEquals(b.paths, ["a.txt", "dir"]);
});

Deno.test("AC1: the tree hash equals find | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum, and sha256sum -c reads the manifest", async () => {
  const root = await tree(FILES);
  await Deno.writeTextFile(`${root}/back\\slash`, "b\n");
  await Deno.writeTextFile(`${root}/new\nline`, "n\n");
  await Deno.writeTextFile(`${root}/carriage\rreturn`, "r\n");
  const got = await manifest({ root });
  const gnu = await have("sha256sum");
  const tool = gnu ? ["sha256sum"] : ["shasum", "-a", "256"];
  const sum = tool.join(" ");
  const pipeline = await sh(root, [
    "sh",
    "-c",
    `find . -name .git -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 ${sum}`,
  ]);
  if (gnu) {
    assertEquals(got.manifest, pipeline);
    const tree =
      (await sh(root, ["sh", "-c", `printf %s "$0" | ${sum}`, pipeline])).slice(
        0,
        64,
      );
    assertEquals(got.treeHash, tree);
  }
  const pins = await Deno.makeTempFile({ suffix: ".sha256" });
  await Deno.writeTextFile(pins, got.manifest);
  const checked = await sh(root, [...tool, "-c", pins]);
  assertEquals(
    checked.trim().split("\n").filter((l) => l.endsWith(": OK")).length,
    11,
  );
});

Deno.test("AC1: no files gives an empty manifest and the hash of nothing", async () => {
  const root = await tree({});
  const got = await manifest({ root });
  assertEquals(got.manifest, "");
  assertEquals(got.treeHash, NOTHING);
  assertEquals(got.files, 0);
  assertMatch(got.summary, /^No files/);
});

async function pinned(text: string) {
  const dir = await Deno.makeTempDir({ prefix: "fhm-pins-" });
  await Deno.writeTextFile(`${dir}/pins.sha256`, text);
  return `${dir}/pins.sha256`;
}

Deno.test("AC2: one changed, one missing and one extra file are reported by name and kind", async () => {
  const root = await tree(FILES);
  const first = await manifest({ root });
  const pins = await pinned(first.manifest);
  const same = await manifest({ root, pinned: pins });
  assertEquals(same.check?.matches, true);
  assertEquals(same.check?.differences, []);
  assertEquals(same.check?.pinnedTreeHash, same.treeHash);
  assertMatch(same.summary, /matches the pinned manifest/);

  await Deno.writeTextFile(`${root}/dir/b.txt`, "beta, changed\n");
  await Deno.remove(`${root}/a.txt`);
  await Deno.writeTextFile(`${root}/dir/new.txt`, "new\n");
  const got = await manifest({ root, pinned: pins });
  const check = got.check!;
  assertEquals(check.matches, false);
  assertEquals(check.pinnedFiles, 8);
  assertEquals(check.missing, ["a.txt"]);
  assertEquals(check.extra, ["dir/new.txt"]);
  assertEquals(check.changed, ["dir/b.txt"]);
  const hashOf = (m: string, p: string) =>
    m.split("\n").find((l) => l.endsWith(`  ./${p}`))!.slice(0, 64);
  assertEquals(check.differences, [
    {
      path: "a.txt",
      kind: "missing",
      expected: hashOf(first.manifest, "a.txt"),
    },
    {
      path: "dir/b.txt",
      kind: "changed",
      expected: hashOf(first.manifest, "dir/b.txt"),
      actual: hashOf(got.manifest, "dir/b.txt"),
    },
    {
      path: "dir/new.txt",
      kind: "extra",
      actual: hashOf(got.manifest, "dir/new.txt"),
    },
  ]);
  assertEquals(check.pinnedTreeHash, first.treeHash);
  assertMatch(got.summary, /1 changed, 1 missing, 1 extra/);
});

Deno.test("AC2: a pinned file in sha256sum's own form reads the same", async () => {
  const root = await tree({
    "a.txt": "alpha\n",
    "dir/b.txt": "beta\n",
    "x\\y": "z",
  });
  const got = await manifest({ root });
  const lines = got.manifest.trimEnd().split("\n");
  // Upper-case hex, "*" binary flags, paths without "./", a blank line.
  const own = lines.map((l, i) => {
    const esc = l.startsWith("\\") ? "\\" : "";
    const body = esc ? l.slice(1) : l;
    const hex = body.slice(0, 64).toUpperCase();
    const path = body.slice(68);
    return `${esc}${hex} ${i % 2 ? "*" : " "}${path}`;
  }).join("\n") + "\n\n";
  const check = (await manifest({ root, pinned: await pinned(own) })).check!;
  assertEquals(check.matches, true);
  assertEquals(check.pinnedTreeHash, got.treeHash);
});

Deno.test("AC2: a malformed or repeated pinned line is refused by its line number only", async () => {
  const root = await tree({ "a.txt": "alpha\n" });
  const bad = await pinned(
    `${NOTHING}  ./a.txt\nnot-a-hash  ./private-looking-name\n`,
  );
  const err = await assertRejects(() => manifest({ root, pinned: bad }), Error);
  assertMatch(err.message, /line 2/);
  assert(!err.message.includes("private-looking-name"));
  const twice = await pinned(`${NOTHING}  ./a.txt\n${NOTHING}  a.txt\n`);
  await assertRejects(() => manifest({ root, pinned: twice }), Error, "line 2");
});

Deno.test("AC3: the hashed files and the git state are unchanged afterwards", async () => {
  const root = await repo(FILES);
  await Deno.writeTextFile(
    `${root}/a.txt`,
    "alpha, edited and not committed\n",
  );
  await Deno.writeTextFile(`${root}/untracked.txt`, "u\n");
  const first = await manifest({ root });
  const pins = await pinned(first.manifest);
  const before = await snapshot(root);
  const status = await sh(root, ["git", "status", "--porcelain"], {
    GIT_OPTIONAL_LOCKS: "0",
  });
  const after1 = await snapshot(root);
  assertEquals(after1, before, "git status in the test itself wrote nothing");
  await manifest({ root });
  await manifest({ root, pinned: pins });
  await manifest({ root, commit: "HEAD" });
  await manifest({ root, commit: "main", paths: "dir", pinned: pins });
  assertEquals(await snapshot(root), before);
  assertEquals(
    await sh(root, ["git", "status", "--porcelain"], {
      GIT_OPTIONAL_LOCKS: "0",
    }),
    status,
  );
});

Deno.test("commit mode reads the files as they are in that commit", async () => {
  const root = await repo({
    "sub/a.txt": "one\n",
    "sub/d/b.txt": "two\n",
    "top.txt": "t\n",
  });
  const first = (await sh(root, ["git", "rev-parse", "HEAD"])).trim();
  await Deno.writeTextFile(`${root}/sub/a.txt`, "one, later\n");
  await Deno.writeTextFile(`${root}/sub/c.txt`, "three\n");
  await commitAll(root, "two");
  await Deno.writeTextFile(`${root}/sub/a.txt`, "on disk only\n");

  const sub = `${root}/sub`;
  const old = await manifest({ root: sub, commit: first });
  assertEquals(old.commit, first);
  assertEquals(old.files, 2);
  // Same bytes as the first commit's files hashed on disk.
  const copy = await tree({ "a.txt": "one\n", "d/b.txt": "two\n" });
  assertEquals(old.manifest, (await manifest({ root: copy })).manifest);

  const head = await manifest({ root: sub, commit: "main" });
  assertEquals(head.files, 3);
  assert(head.manifest.includes("  ./c.txt\n"));
  const disk = await manifest({ root: sub });
  assert(disk.manifest !== head.manifest, "the disk differs from the commit");

  const only = await manifest({ root: sub, commit: first, paths: "d, nope" });
  assertEquals(only.files, 1);
  assertEquals(only.notFound, ["nope"]);

  await assertRejects(
    () => manifest({ root: sub, commit: "no-such-branch" }),
    Error,
    "is not a commit",
  );
  await assertRejects(
    () => manifest({ root: sub, commit: "--output=x" }),
    Error,
    "is not a commit",
  );
});

Deno.test("links and submodules are skipped and listed, not hashed", async () => {
  const root = await repo({ "a.txt": "alpha\n" });
  await Deno.symlink("a.txt", `${root}/link.txt`);
  const inner = await repo({ "x.txt": "x\n" });
  const innerHead = (await sh(inner, ["git", "rev-parse", "HEAD"])).trim();
  await sh(root, [
    "git",
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${innerHead},mod`,
  ]);
  await sh(root, ["git", "add", "link.txt"]);
  await sh(root, [
    "git",
    "-c",
    "user.name=Example",
    "-c",
    "user.email=dev@example.com",
    "commit",
    "-q",
    "-m",
    "link and submodule",
  ]);

  const disk = await manifest({ root });
  assertEquals(disk.files, 1);
  assertEquals(disk.skipped, [{ path: "link.txt", kind: "symlink" }]);

  const committed = await manifest({ root, commit: "HEAD" });
  assertEquals(committed.files, 1);
  assertEquals(committed.skipped, [
    { path: "link.txt", kind: "symlink" },
    { path: "mod", kind: "submodule" },
  ]);
  assert(!disk.manifest.includes(".git"));
});

Deno.test("the record and the errors show the home folder as ~", async () => {
  const home = await Deno.makeTempDir({ prefix: "fhm-home-" });
  const real = await Deno.realPath(home);
  using _home = stub(HOST, "home", () => real);
  const root = await tree({ "a.txt": "alpha\n" }, `${real}/work`);
  const pins = `${real}/pins.sha256`;
  await Deno.writeTextFile(pins, (await manifest({ root })).manifest);
  const got = await manifest({ root, pinned: pins });
  assertEquals(got.root, "~/work");
  assertEquals(got.check?.pinned, "~/pins.sha256");
  assert(!JSON.stringify(got).includes(real));

  const writes: Array<Record<string, unknown>> = [];
  await model.methods.run.execute(RunArgsSchema.parse({ root, pinned: pins }), {
    globalArgs: SETTINGS,
    writeResource: (_s, name, data) => {
      writes.push(data);
      return Promise.resolve({ name });
    },
  });
  assert(!JSON.stringify(writes).includes(real));
  assertEquals((writes[0].args as Record<string, string>).root, "~/work");

  for (
    const args of [
      { root: `${real}/missing` },
      { root, pinned: `${real}/missing.sha256` },
      { root, commit: "HEAD" },
    ]
  ) {
    const err = await assertRejects(() => manifest(args), Error);
    assert(!err.message.includes(real), err.message);
  }
  // ~ in root and pinned is the home folder.
  assertEquals(
    (await manifest({ root: "~/work", pinned: "~/pins.sha256" })).check
      ?.matches,
    true,
  );
});

Deno.test("paths that are absolute or leave root, and roots that are not folders, are refused", async () => {
  const root = await tree({ "a.txt": "alpha\n", "dir/b.txt": "beta\n" });
  await assertRejects(
    () => manifest({ root, paths: "/etc" }),
    Error,
    "relative",
  );
  await assertRejects(
    () => manifest({ root, paths: "dir/../../x" }),
    Error,
    "outside root",
  );
  await assertRejects(
    () => manifest({ root, paths: ".." }),
    Error,
    "outside root",
  );
  await assertRejects(
    () => manifest({ root: `${root}/a.txt` }),
    Error,
    "is not a folder",
  );
  await assertRejects(
    () => manifest({ root: `${root}/nope` }),
    Error,
    "is not a folder",
  );
  const fine = await manifest({ root, paths: "dir/../a.txt" });
  assertEquals(fine.files, 1);
  assertEquals(fine.notFound, []);
});

Deno.test("the result schema takes the item run gives", async () => {
  const root = await tree({ "a.txt": "alpha\n" });
  const items: Item[] = await run(RunArgsSchema.parse({ root }), SETTINGS);
  assertEquals(
    ResultSchema.safeParse({
      args: RunArgsSchema.parse({ root }),
      items,
      ranAt: new Date().toISOString(),
    })
      .success,
    true,
  );
  assertMatch(items[0].createdAt, /^\d{4}-\d\d-\d\dT/);
});

Deno.test("pinned paths are normalised, and absolute ones or ones outside root are refused by line number", async () => {
  const root = await tree({ "a/b.txt": "b\n" });
  const got = await manifest({ root });
  const hash = got.manifest.slice(0, 64);
  for (const path of ["a//b.txt", "a/./b.txt", "./a/b.txt", "a/x/../b.txt"]) {
    const check =
      (await manifest({ root, pinned: await pinned(`${hash}  ${path}\n`) }))
        .check!;
    assertEquals(check.matches, true, path);
  }
  for (const path of [`${root}/a/b.txt`, "../a/b.txt", "/etc/hosts"]) {
    const err = await assertRejects(
      async () =>
        manifest({
          root,
          pinned: await pinned(`${hash}  ./a/b.txt\n${hash}  ${path}\n`),
        }),
      Error,
      "line 2",
    );
    assert(!err.message.includes(root), err.message);
  }
});

Deno.test("a pinned file inside root is left out of the files it checks", async () => {
  const root = await tree({ "a.txt": "alpha\n", "pins/keep.txt": "k\n" });
  const pins = `${root}/pins/root.sha256`;
  const first = await manifest({ root });
  await Deno.writeTextFile(pins, first.manifest);
  const got = await manifest({ root, pinned: "pins/root.sha256" });
  assertEquals(got.check?.matches, true);
  assertEquals(got.files, 2);
  assertMatch(got.summary, /pinned manifest left out/);
  // Without pinned it is an ordinary file.
  assertEquals((await manifest({ root })).files, 3);
});

Deno.test("a named path through a link is skipped, so nothing outside root is hashed", async () => {
  const outside = await tree({ "secret.txt": "outside\n" });
  const root = await tree({ "a.txt": "alpha\n" });
  await Deno.symlink(outside, `${root}/out`);
  const through = await manifest({ root, paths: "a.txt, out/secret.txt" });
  assertEquals(through.files, 1);
  assertEquals(through.skipped, [{ path: "out/secret.txt", kind: "symlink" }]);
  const link = await manifest({ root, paths: "out" });
  assertEquals(link.files, 0);
  assertEquals(link.skipped, [{ path: "out", kind: "symlink" }]);
  assert(!through.manifest.includes("secret"));
});

Deno.test("git ignores the caller's GIT_DIR and the like, and reads names literally", async () => {
  const root = await repo({ ":x": "colon\n", "a*": "star\n", "ab": "ab\n" });
  const other = await repo({ "other.txt": "o\n" });
  const before = Deno.env.get("GIT_DIR");
  Deno.env.set("GIT_DIR", `${other}/.git`);
  Deno.env.set("GIT_WORK_TREE", other);
  try {
    const got = await manifest({ root, commit: "HEAD", paths: ":x, a*" });
    assertEquals(got.files, 2);
    assertEquals(got.notFound, []);
    assert(got.manifest.includes("  ./:x\n"));
    assert(!got.manifest.includes("  ./ab\n"));
  } finally {
    if (before === undefined) Deno.env.delete("GIT_DIR");
    else Deno.env.set("GIT_DIR", before);
    Deno.env.delete("GIT_WORK_TREE");
  }
  await assertRejects(
    () => manifest({ root, commit: "-h" }),
    Error,
    "is not a commit",
  );
});

Deno.test("commit mode hashes the stored bytes, not the checked-out ones, and says when attributes may differ", async () => {
  const root = await tree({
    ".gitattributes": "* text eol=crlf\n",
    "a.txt": "one\ntwo\n",
  });
  await sh(root, ["git", "init", "-q", "-b", "main"]);
  await commitAll(root, "attributes");
  await Deno.remove(`${root}/a.txt`);
  await sh(root, ["git", "checkout", "--", "a.txt"]);
  assertEquals(await Deno.readTextFile(`${root}/a.txt`), "one\r\ntwo\r\n");
  const disk = await manifest({ root });
  const stored = await manifest({ root, commit: "HEAD" });
  assert(disk.treeHash !== stored.treeHash);
  const copy = await tree({
    ".gitattributes": "* text eol=crlf\n",
    "a.txt": "one\ntwo\n",
  });
  assertEquals(stored.manifest, (await manifest({ root: copy })).manifest);
  assertMatch(stored.summary, /\.gitattributes/);
  assert(!/gitattributes/.test(disk.summary));
});

Deno.test("~ stands for the home folder by its path and by its real path", async () => {
  const home = await Deno.makeTempDir({ prefix: "fhm-home-" });
  const real = await Deno.realPath(home);
  using _home = stub(HOST, "home", () => home);
  await tree({ "a.txt": "alpha\n" }, `${real}/work`);
  const got = await manifest({ root: `${home}/work` });
  assertEquals(got.root, "~/work");
  assert(
    !JSON.stringify(got).includes(real) && !JSON.stringify(got).includes(home),
  );
});

Deno.test("a file that can't be read fails the run by its root-relative path only", async () => {
  const root = await tree({ "a.txt": "alpha\n", "dir/locked.txt": "no\n" });
  await Deno.chmod(`${root}/dir/locked.txt`, 0o000);
  try {
    // Someone who can read it anyway (root, in a container) has nothing to test.
    if (
      await Deno.readFile(`${root}/dir/locked.txt`).then(
        () => true,
        () => false,
      )
    ) return;
    const err = await assertRejects(
      () => manifest({ root }),
      Error,
      "dir/locked.txt",
    );
    assert(!err.message.includes(root), err.message);
  } finally {
    await Deno.chmod(`${root}/dir/locked.txt`, 0o644);
  }
});

Deno.test("a .swamp folder beside .swamp.yaml is swamp's own data and is skipped", async () => {
  const root = await tree({
    ".swamp.yaml": "repoId: example\n",
    ".swamp/data/one.json": "{}",
    "a.txt": "alpha\n",
    "sub/.swamp/kept.txt": "no .swamp.yaml beside it\n",
  });
  const first = await manifest({ root });
  assertEquals(first.skipped, [{ path: ".swamp", kind: "swamp-data" }]);
  assert(first.manifest.includes("  ./sub/.swamp/kept.txt\n"));
  await Deno.writeTextFile(`${root}/.swamp/data/two.json`, "{}");
  const second = await manifest({ root });
  assertEquals(second.manifest, first.manifest);
  const pins = await pinned(first.manifest);
  await Deno.writeTextFile(`${root}/.swamp/data/three.json`, "{}");
  assertEquals((await manifest({ root, pinned: pins })).check?.matches, true);
});

Deno.test("~ is replaced only at a folder boundary, and never for a home of /", async () => {
  const base = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "fhm-b-" }),
  );
  const home = `${base}/user`;
  await Deno.mkdir(home);
  const sibling = await tree({ "a.txt": "alpha\n" }, `${base}/username`);
  {
    using _home = stub(HOST, "home", () => home);
    const got = await manifest({ root: sibling });
    assertEquals(got.root, sibling);
    const err = await assertRejects(
      () => manifest({ root: `${sibling}/nope` }),
      Error,
    );
    assert(err.message.includes(`${sibling}/nope`), err.message);
  }
  {
    using _home = stub(HOST, "home", () => "/");
    assertEquals((await manifest({ root: sibling })).root, sibling);
  }
});

Deno.test("a name that isn't valid UTF-8 is refused in commit mode", async () => {
  const root = await repo({ "a.txt": "alpha\n" });
  const oid = (await sh(root, ["git", "hash-object", "-w", "a.txt"])).trim();
  await sh(root, [
    "sh",
    "-c",
    `git update-index --add --cacheinfo "100644,${oid},$(printf 'bad\\377.txt')"`,
  ]);
  await sh(root, [
    "git",
    "-c",
    "user.name=Example",
    "-c",
    "user.email=dev@example.com",
    "commit",
    "-q",
    "-m",
    "bad name",
  ]);
  await assertRejects(
    () => manifest({ root, commit: "HEAD" }),
    Error,
    "isn't valid UTF-8",
  );
});

Deno.test("a named pipe is skipped, not opened", async () => {
  const root = await tree({ "a.txt": "alpha\n" });
  await sh(root, ["sh", "-c", "mkfifo pipe"]);
  const got = await manifest({ root });
  assertEquals(got.files, 1);
  assertEquals(got.skipped, [{ path: "pipe", kind: "other" }]);
});

Deno.test("commit mode leaves out a committed pinned file under root too", async () => {
  const root = await repo({ "a.txt": "alpha\n" });
  const first = await manifest({ root, commit: "HEAD" });
  await Deno.writeTextFile(`${root}/pins.sha256`, first.manifest);
  await commitAll(root, "pin");
  const got = await manifest({ root, commit: "HEAD", pinned: "pins.sha256" });
  assertEquals(got.check?.matches, true);
  assertMatch(got.summary, /pinned manifest left out/);
});

Deno.test("a pinned file with CRLF line ends reads the same, escaped names too", async () => {
  const root = await tree({ "a.txt": "alpha\n", "x\\y.txt": "xy\n" });
  const got = await manifest({ root });
  const crlf = got.manifest.replaceAll("\n", "\r\n");
  const check = (await manifest({ root, pinned: await pinned(crlf) })).check!;
  assertEquals(check.matches, true);
});

Deno.test("commit mode lists a root the commit doesn't hold as not found", async () => {
  const root = await repo({ "a.txt": "alpha\n" });
  await Deno.mkdir(`${root}/later`);
  await Deno.writeTextFile(`${root}/later/b.txt`, "b\n");
  const got = await manifest({ root: `${root}/later`, commit: "HEAD" });
  assertEquals(got.files, 0);
  assertEquals(got.notFound, ["."]);
  assertMatch(got.summary, /1 not found/);
});

Deno.test("a relative name that starts with ~ is a name, not the home folder", async () => {
  const root = await tree({ "~notes.txt": "n\n", "a.txt": "alpha\n" });
  const got = await manifest({ root, paths: "~notes.txt" });
  assertEquals(got.files, 1);
  for (const paths of ["~", "~/a.txt"]) {
    await assertRejects(() => manifest({ root, paths }), Error, "relative");
  }
});

Deno.test("a root git can't read says why", async () => {
  const root = await tree({ "a.txt": "alpha\n" });
  const err = await assertRejects(
    () => manifest({ root, commit: "HEAD" }),
    Error,
    "is not in a git checkout",
  );
  assertMatch(err.message, /not a git repository/i);
});

Deno.test("commit mode fails on a blob that isn't in the local object store, naming the file", async () => {
  const root = await repo({ "a.txt": "alpha\n", "sub/b.txt": "beta\n" });
  const oid = dec.decode(
    (await new Deno.Command("git", {
      args: ["-C", root, "rev-parse", "HEAD:sub/b.txt"],
      env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdout: "piped",
    }).output()).stdout,
  ).trim();
  await Deno.remove(`${root}/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
  await assertRejects(
    () => manifest({ root, commit: "HEAD" }),
    Error,
    "./sub/b.txt is not in the local object store",
  );
});
