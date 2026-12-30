# 0004: What is skipped, and what is refused

## Status

Accepted, 2026-12-30.

## Context

A folder can hold things that are not plain files: `.git`, symbolic links,
submodules, sockets. Following a link can reach files outside root under a
root-relative name. A pinned file kept inside the hashed folder would always
show as extra or changed. The record must hold no home-folder path, and a
pinned file written by `sha256sum` with absolute arguments names such paths.

## Decision

- Any folder or file named `.git` is never read.
- A `.swamp` folder with a `.swamp.yaml` beside it is swamp's own data,
  which changes on every run (records, logs, locks): it is listed in
  `skipped` as `swamp-data` and not read. A `.swamp` folder anywhere else
  is hashed like any other.
- Symbolic links are never followed, on disk or in a commit. A link, and a
  named path that goes through one, is listed in `skipped` as `symlink`; a
  submodule as `submodule`; any other kind of entry, such as a named pipe,
  a socket or a device, as `other`. Only plain files are opened.
- A named path that isn't there is listed in `notFound`.
- The pinned file is left out of the files hashed when it lies under root,
  on disk and in commit mode, and the summary says so.
- A file name that isn't valid UTF-8 is refused with a plain message, so
  two names never become one.
- Paths in `paths` and in the pinned file are normalised (`a//b`, `a/./b`,
  `./a`); an absolute path or one that leaves root is refused, the pinned
  file's by its line number only.
- A file that can't be read, or goes away during the walk, fails the run
  with its root-relative path.

## Consequences

- Nothing outside root is ever hashed, and the record names files only
  relative to root.
- A manifest never lists a link or a submodule, as `find -type f` doesn't.
