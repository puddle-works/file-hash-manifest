# 0001: The manifest is sha256sum output, and the tree hash is its SHA-256

## Status

Accepted, 2026-12-30.

## Context

The checks this extension replaces are done by hand with `sha256sum` over
named files, and with `find . -type f -print0 | sort -z | xargs -0 sha256sum
| sha256sum` for a whole folder, with the pinned values kept in loose text
files. A manifest in a new format would need new tools to read it, and a tree
hash computed another way could not be compared with the values already
pinned. The same files must always give the same bytes (AC1).

## Decision

- One line per file, `<64 lower-case hex>  ./<path>` and a new line, the path
  relative to root with `/` between parts.
- Lines sorted by the path's UTF-8 bytes, as `LC_ALL=C sort` does, never by
  JavaScript's default string order (UTF-16 code units), which differs for
  some characters.
- A name holding a backslash, a new line or a carriage return is written as
  GNU `sha256sum` 9 writes it: a leading `\` on the line, and `\\`, `\n`, `\r`
  in the name.
- The tree hash is the SHA-256 of the manifest's bytes. An empty set has an
  empty manifest and the SHA-256 of nothing.
- A pinned file is read in the same format and in `sha256sum`'s own variants:
  a `*` before the name, a name without `./`, upper-case hex, blank lines.

## Consequences

- `sha256sum -c` reads every manifest, and a file written by `sha256sum`
  works as a pinned file.
- For a whole folder with at least one file, and apart from what ADR 0004
  skips or leaves out (a `.swamp` folder beside `.swamp.yaml`, links, the
  pinned file), the tree hash equals
  `find . -name .git -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0
  sha256sum | sha256sum` with GNU `sha256sum`. The `.git` prune matters, and
  so does `LC_ALL=C`: `sort` in another locale orders differently. For an
  empty folder GNU `xargs` runs `sha256sum` on its input anyway, so the
  pipeline and the tree hash differ there.
- macOS `shasum` writes a name with a carriage return unescaped, so for such
  a name its pipeline gives another tree hash.
