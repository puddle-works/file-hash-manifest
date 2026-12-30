# 0003: A difference from the pinned manifest doesn't fail the run

## Status

Accepted, 2026-12-30, on the owner's answer 903-2 A.

## Context

`sha256sum -c` exits non-zero when a file differs. A swamp method that fails
is a failed run, and the result is the thing a person or a workflow reads
afterwards.

## Decision

The run succeeds whether or not the files match. Its record says
`check.matches`, lists each difference by path and kind (`missing`, `extra`,
`changed`) with the expected and actual hashes, and its summary gives the
counts. A run fails only when it can't do its job: root isn't a folder, a
path is outside root, the commit isn't one, the pinned file can't be read or
has a malformed line, or a file can't be read.

## Consequences

- The record is stored for every check, matching or not.
- A script or workflow step that must stop on a difference reads `matches`
  from the result rather than the exit code.
