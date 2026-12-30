# Create and verify file hash manifests

Create a stable SHA-256 manifest of named files, folders or the files of a git commit, and check the same set later against a pinned manifest, reporting missing, extra and changed files.

## What it is for

When you need to show that a set of files is exactly the set you checked
before (review inputs, a release bundle, a package folder), the usual way is
by hand: `sha256sum` over a list of files, or
`find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum`, and a
pinned value kept in a loose text file. This extension does the same job in
one step and keeps a dated record of every run in swamp data:

- **Create** a manifest: one line per file, sorted, in `sha256sum`'s own
  format, and a **tree hash** over the whole manifest.
- **Check** the same files against a pinned manifest: it names every file
  that is **missing**, **extra** or **changed**, and says whether the set
  matches.
- Read the files **as they are on disk**, or **as they are in a git
  commit**, without checking anything out.

It only reads. It never changes, moves or signs a file, calls no model and
uses no network.

## For the user

Your builder will give you a one-line command to run it. It asks for the values below.

| What to enter | Kind | Default |
|---|---|---|
| The folder the paths are read from and named relative to. With commit, a folder inside a git checkout. | string | required |
| Files and folders to hash, relative to root, separated by commas or new lines; a folder means every file under it, and .git folders are skipped. The default, ., is all of root. | string | `"."` |
| A commit, tag or branch of the git checkout root is in. When given, the files are read as they are in that commit instead of on disk. Empty reads the files on disk. | string | empty |
| The path of a pinned manifest to check against, in sha256sum format, such as one saved from an earlier result or written by sha256sum. Empty only creates the manifest. | string | empty |

**You get:** One dated record in swamp data for each run: the manifest in sha256sum format (one ./path line per file, sorted by path), its file count and tree hash (the SHA-256 of the manifest bytes); with pinned, also each missing, extra and changed file by name and kind, and whether the set matches.

### Make a manifest, pin it, check it later

Set it up once in your swamp repo:

```bash
swamp extension pull @puddleworks/file-hash-manifest
swamp model create @puddleworks/file-hash-manifest file-hash-manifest-model
```

Make a manifest of a whole folder, or of some files and folders in it. Keep
the quotes round an input that starts with `~`: bash expands an unquoted `~`
after `=`, and swamp then keeps your home folder's full path in its own run
records.

```bash
swamp workflow run @puddleworks/file-hash-manifest --input 'root=~/work/kit'
swamp workflow run @puddleworks/file-hash-manifest --input 'root=~/work/kit' --input 'paths=src, README.md'
```

Read the result, and save its manifest as the pinned file. Keep the pinned
file outside the files you hash (if it is inside, a check leaves it out and
says so):

```bash
swamp data query 'modelName == "file-hash-manifest-model" && name == "result"' \
  --select content --single --json | jq -r '.items[0].summary'
mkdir -p ~/pins
swamp data query 'modelName == "file-hash-manifest-model" && name == "result"' \
  --select content --single --json | jq -j '.items[0].manifest' > ~/pins/kit.sha256
```

Later, check the same files against it:

```bash
swamp workflow run @puddleworks/file-hash-manifest --input 'root=~/work/kit' --input 'pinned=~/pins/kit.sha256'
swamp data query 'modelName == "file-hash-manifest-model" && name == "result"' \
  --select content --single --json | jq '.items[0] | {summary, matches: .check.matches, differences: .check.differences}'
```

`matches` is `true` when nothing differs. Otherwise `differences` lists each
file with its kind (`missing`, `extra` or `changed`) and the expected and
actual hashes. The run itself succeeds either way, so read `matches`. A file
written by `sha256sum` works as the pinned file too.

To hash a folder as a commit holds it, give the commit, a tag or a branch:

```bash
swamp workflow run @puddleworks/file-hash-manifest --input 'root=~/work/repo/kit' --input commit=v1.2.0
```

### What to know

- **Format.** Each line is `<sha256>  ./<path>`, sorted by the bytes of the
  path (as `LC_ALL=C sort` does). `sha256sum -c` reads the manifest. A name
  holding a backslash, a new line or a carriage return is written as GNU
  `sha256sum` writes it, with a leading backslash.
- **Tree hash.** The SHA-256 of the manifest's bytes. For a whole folder with
  at least one file it equals
  `find . -name .git -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum`
  with GNU `sha256sum`, apart from what is skipped or left out (below), which
  `find` would list. An empty set has an empty manifest and the SHA-256 of
  nothing.
- **Skipped.** `.git` folders are never read, nor a `.swamp` folder that has
  a `.swamp.yaml` beside it (swamp's own data, which changes on every run). Symbolic links (and paths
  through them), submodules and anything but plain files (such as named
  pipes) are not followed or hashed: the record lists
  them under `skipped`. A named path that isn't there is listed under
  `notFound`.
- **Commit mode** hashes the bytes git stores. A file on disk can differ from
  them when `.gitattributes` converts line endings or runs a filter at
  checkout; the summary says when the commit has a `.gitattributes`.
- **Privacy.** Paths in the record are relative to root, and root and the
  pinned file are shown with your home folder as `~`. A pinned file that
  names an absolute path, or one outside root, is refused by its line
  number.

## For the builder

First draft generated by puddleworks-factory from the app spec `file-hash-manifest`.
See `CLAUDE.md` in the app's repository for the bounded purpose and what is
out of scope, and `docs/adr/` for the decisions behind it.

Spec: version 1, hash `a9313e8e27a68007ba54e4e77526376fc435cc8b08ca950188fb1df03cbf6616`.

- Extension: `@puddleworks/file-hash-manifest` in `extensions/models/file_hash_manifest.ts`
- Entry point: workflow `@puddleworks/file-hash-manifest` in
  `workflows/workflow-file-hash-manifest.yaml`
- Delivery method: `packaged_script`

Create the model instance the workflow runs:

```bash
swamp model create @puddleworks/file-hash-manifest file-hash-manifest-model
```

Run it:

```bash
swamp workflow run @puddleworks/file-hash-manifest --input root=<root>
```

Test it:

```bash
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/file_hash_manifest.ts
$DENO test --allow-read --allow-write --allow-env --allow-run=git,sh,sha256sum,shasum extensions/models/file_hash_manifest_test.ts
```

The tests need git. The tree hash cross-check runs the real `find`, `sort`,
`xargs` and GNU `sha256sum`; where `sha256sum` isn't installed it uses
`shasum -a 256` for the `-c` check only, and in CI a missing tool fails the
test.

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The
dry run needs two repository secrets, `SWAMP_API_KEY` and
`SWAMP_SIGNIN_TOKEN`: `swamp auth token create` prints both.
