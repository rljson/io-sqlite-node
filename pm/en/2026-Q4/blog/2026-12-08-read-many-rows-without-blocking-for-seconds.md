<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Read many rows without blocking for seconds

## Motivation

- `IoSqliteNode` runs on `node:sqlite`'s `DatabaseSync`: every query is
  synchronous and holds the event loop until it returns. What a read costs
  is how long the process stops answering.
- A tree is read a level at a time, by the hashes of its nodes. The Io had
  no batch read, so a caller fell back to one `readRows` per hash: a level
  of 4,000 nodes was 4,000 queries in a row.
- Every one of them asked for the table's config, most twice — to check the
  table and its columns, then to parse the rows — and each time the whole
  tableCfgs table was read and parsed.
- A process reading a large tree stood still for two to six seconds at a
  time, and reads others sent to it ran out meanwhile. A peer reading this
  Io over a socket found no batch read to ask for and sent one request per
  hash.

## Strategy

- Implement the optional batch read of `Io`, `readRowsByHashes`, with a few
  hundred hashes to a query.
- Keep the parsed table configs until they can have changed, and name every
  way they can.
- Measure before and after on the same machine.

## The batch read

- `readRowsByHashes({ table, hashes })` asks for up to `HASHES_PER_QUERY`
  (500) hashes in one `SELECT … WHERE _hash IN (…)`, with bound parameters.
- Duplicates are asked once; hashes without a row are left out; a table
  that does not exist throws, as `IoMem` does.
- The batch tests of the io conformance suite run here now instead of being
  skipped.

## Table configs, kept until they change

- `rawTableCfgs` keeps the parsed configs. They are read again after this
  instance created or extended a table, wrote into the tableCfgs table or
  executed SQL that is no SELECT.
- Another connection to the same file can change them too. SQLite's
  `PRAGMA data_version` changes whenever another connection commits; the
  configs are read again then.
- Each caller gets a list of its own; the configs inside are shared, as
  `IoMem` shares its own.

## Result

| Read | Before | Now |
| --- | --- | --- |
| one `readRows`, five tables | 0.41 ms | 0.09 ms |
| one `readRows`, sixty tables | 0.66 ms | 0.11 ms |
| a level of 4,000 hashes | 0.5–1.6 s | 8–13 ms |

- `README.architecture.md` describes both under "Reads".

## Open Points

- `readRows` still builds its `WHERE` with the values written into the SQL
  and prepares a statement per call; a cache of prepared statements would
  save about a fifth more and is left out.
