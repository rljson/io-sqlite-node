# Changelog

## [Unreleased]

### Reading many rows no longer blocks for seconds

- **`readRowsByHashes`**: the optional batch read of `Io`, a few hundred
  hashes to a query (`HASHES_PER_QUERY`). A tree read a level at a time was
  one `readRows` per hash: 4 000 hashes took 0.5 to 1.6 s of synchronous
  queries, during which `DatabaseSync` blocks the event loop; now 8 to 13 ms.
  A peer reading this Io over a socket gets a batch read to ask for, instead
  of one request per hash. The batch tests of the io conformance suite run
  here now instead of being skipped.
- **The table configs are kept until they change.** Every read asked for them,
  most reads twice, and each time the whole tableCfgs table was read and
  parsed: a single read cost 0.41 ms with five tables, 0.09 ms now. Creating
  or extending a table, writing into the tableCfgs table or executing SQL that
  is no SELECT forgets them; so does a commit of another connection to the
  same file (`PRAGMA data_version`).

## [1.0.14]

### Built on the newest `@rljson` packages

- `@rljson/io` and `@rljson/rljson` are the newest
  releases, all on `@rljson/rljson` 0.0.92, so an application that uses
  this package gets one copy of each.
- `pnpm run lint` type-checks first (`tsc --noEmit`): a type error fails
  the lint, and with it the commit check.

## [1.0.12]

### The rljson DNA 0.4.0: docs language first, no prompts hook

- `@rljson/dna-rljson` 0.4.0, on dna-gg 2.0: the guides and templates of the
  DNA live in `doc/en/`, `doc/de/` and `doc/fa/`. The Claude Code hook that
  would keep every prompt in a project management repo is gone, with
  `.claude/hooks` and `.claude/settings.json`. New are the architecture guide
  and the `/gg-review-architecture` skill.
- The own documentation follows: `doc/<file>` to `doc/en/<file>`. The links
  point to the new places.

## [1.0.11]

### CLAUDE.md keeps this repo's own rules

- The rules every rljson repo shares (coverage, pinning, docs, releases,
  reviews) come with the rljson DNA: `doc/guides/rljson-guide.md` and
  `doc/guides/for-ai/rljson-review-guide.md`. `CLAUDE.md` no longer repeats
  them and no longer describes the old `gg one` workflow.

## [1.0.9]

### Developed in gg tickets

- **Developed in gg tickets.** The repo carries the rljson DNA (`@rljson/dna-rljson`): gg's `/gg-*` skills, the guides and the quick check (`.github/workflows/quick_check.yaml`).
- **Pull requests are checked by the quick check** (`gg one did commit`: every commit went through gg's local lint, tests and coverage). `Build and Test` runs on `main` after the merge.
- **`install-conformance-tests.js`** takes the conformance tests from a linked sibling checkout, which has no `dist/`, by running that checkout's `deploy-conformance-tests.js`.
- **`tsconfig.json` lists `node` in `types`:** TypeScript 6 includes no `@types` by default.
- **vitest also runs `test/**/*.test.ts`,** where gg's release writes the version test.
- **Dependencies raised to their newest versions** (TypeScript 6 among them).

### Releases go through gg

**What changed for contributors.** The CI no longer publishes:
`.github/workflows/publish.yml` is disabled, and a release happens only when
the owner runs `gg one do publish`, which merges first and uploads only what
`main` holds (`--merge-only` merges without a release). CLAUDE.md describes
the whole workflow through gg — `gg one do create ticket`, `gg one do
commit`, `gg one do push`, `gg one do publish`. The scripts gg replaces —
`create-branch.js`, `push-branch.js`, `wait-for-pr.js`, `publish-to-npm.js`,
`add-version-tag.js` — are removed.

## [0.0.1]

Initial commit.
