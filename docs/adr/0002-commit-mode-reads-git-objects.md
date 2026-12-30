# 0002: Commit mode reads git's objects, and checks nothing out

## Status

Accepted, 2026-12-30.

## Context

The request asks for a manifest of "a commit's inputs" as well as of files on
disk, and the extension must change nothing outside its own results. Checking
a commit out, even into a throwaway folder, writes files and can run hooks,
filters and git-lfs, which may use the network. Git calls also take their
repository from the caller's environment (`GIT_DIR`, `GIT_WORK_TREE`,
`GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`), which a run from a git hook
inherits.

## Decision

- The commit is resolved with `git rev-parse --verify --end-of-options
  <commit>^{commit}`; a value starting with `-` is refused.
- Files are listed with `git ls-tree -r -z --full-tree`, limited to root and
  the named paths, and read with one `git cat-file --batch`; each blob is
  hashed as it streams.
- Every git call runs with a cleared environment (only `PATH` and `HOME`
  kept), `--no-optional-locks`, `--literal-pathspecs`, hooks and fsmonitor
  off, no prompts and no lazy fetch of missing objects.
- No checkout, no throwaway folder, no smudge or eol filter.

## Consequences

- The work tree, the index and `.git` are not written (AC3), and a name such
  as `:x` or `a*` is matched literally.
- Commit mode hashes the bytes git stores. A file on disk can differ from
  them when `.gitattributes` converts line endings or runs a filter at
  checkout (git-lfs pointers against real content, for example), so a
  manifest pinned in one mode can show `changed` files in the other. The
  summary says when the commit has a `.gitattributes`.
- In a partial clone a missing blob fails the run, naming the file,
  instead of being fetched.
- A named path that goes through a symbolic link is listed in `skipped` on
  disk, but in `notFound` in commit mode: `git ls-tree` lists nothing under a
  link. Either way nothing through the link is hashed.
- A root folder the commit doesn't hold (one added later, or a typo) is
  listed as `.` in `notFound`, not given as an empty manifest without a word.
