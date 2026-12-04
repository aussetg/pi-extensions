# Local Pi runtime and source

Use this reference for Pi internals and extension development on this host.

## Installation

This host uses the standalone Earendil release: `/usr/bin/pi` resolves to
`/opt/pi-coding-agent/pi`, a Bun-compiled ELF executable.
`/opt/pi-coding-agent` contains runtime assets, documentation, examples, and
npm-oriented metadata. It has no Pi `src/`, `dist/`, or physical
`@earendil-works/pi-*` package tree; official imports are virtual modules.
Do not probe those absent paths, historical `@mariozechner` global-package
paths, or read the executable as source.

## Implementation source

Read the installed version from `/opt/pi-coding-agent/package.json` and use
the matching `v<version>` at `https://github.com/earendil-works/pi`, principally
`packages/{coding-agent,tui,ai,agent}/src`. Verify the version before using a
local checkout or dependency copy.

## Extension subprocesses

Extensions run under embedded Bun, detectable with `process.versions.bun`.
`process.execPath` points to Pi and `process.argv[1]` may be a `/$bunfs/...`
path. Launch Node subprocesses with an explicit `node` executable.
Do not assume a separate `bun` command exists.
