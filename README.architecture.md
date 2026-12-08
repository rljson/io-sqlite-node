<!--
@license
Copyright (c) 2025 Rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Architecture

## Reads

`IoSqliteNode` runs on `node:sqlite`'s `DatabaseSync`: every query is
synchronous and holds the event loop until it returns. What reads cost
therefore decides how long a process stops answering while it reads.

- **Rows by hash, in batches.** `readRowsByHashes` asks for up to
  `HASHES_PER_QUERY` hashes in one `IN (…)` query. A tree is read a level at a
  time, by its hashes; one `readRows` per hash made a level of 4 000 nodes
  4 000 queries, and a peer reading over a socket one request per hash.
- **Table configs, kept until they change.** Every read needs the table's
  config, most reads twice. `rawTableCfgs` keeps the parsed configs and reads
  the tableCfgs table again only after this instance created or extended a
  table, wrote into the tableCfgs table or executed SQL that is no SELECT —
  or when another connection to the same file committed, which SQLite's
  `PRAGMA data_version` tells.
