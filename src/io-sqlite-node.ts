// @license
// Copyright (c) 2026 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.
import { hip, hsh } from '@rljson/hash';
import { Io, IoDbNameMapping, IoTools } from '@rljson/io';
import { IsReady } from '@rljson/is-ready';
import { Json, JsonValue, JsonValueType } from '@rljson/json';
import {
  ColumnCfg,
  ContentType,
  iterateTables,
  Rljson,
  RljsonTable,
  TableCfg,
  TableKey,
  TableType,
} from '@rljson/rljson';

import { mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import { randomDbName } from './random-db-name.ts';
import { SqlStatements } from './sql-statements.ts';

/**
 * How many hashes one query of {@link IoSqliteNode.readRowsByHashes} asks for.
 * Far below SQLite's limit on bound parameters, and a tree level of thousands
 * still takes only a few queries.
 */
export const HASHES_PER_QUERY = 500;

export class IoSqliteNode implements Io {
  private _ioTools!: IoTools;
  private _isReady = new IsReady();
  private _sql: SqlStatements;
  private _map = new IoDbNameMapping();
  private _persistence: boolean = true;
  private _dbFileName: string | undefined;
  private _undeletedFile: string | undefined;
  private _writeQueue: Promise<void> = Promise.resolve();
  // The table configs as `rawTableCfgs` last read them, `undefined` once they
  // may have changed; and the file's `data_version` at that read.
  private _tableCfgs: TableCfg[] | undefined;
  private _tableCfgsVersion = 0;
  private _dataVersion: StatementSync | undefined;
  constructor() {
    this._sql = new SqlStatements();
  }

  public get isOpen(): boolean {
    return this._isOpen;
  }

  async init(): Promise<void> {
    this._openOrCreateDatabase();
    this._ioTools = new IoTools(this);
    this._initTableCfgs();
    await this._ioTools.initRevisionsTable();
    this._isReady.resolve();
  }

  public db!: DatabaseSync;

  static example = async () => {
    const ioSqliteServer = new IoSqliteNode();
    ioSqliteServer.dbFileName = randomDbName();
    return ioSqliteServer;
  };

  async close() {
    this._isOpen = false;
    try {
      this.db.close();
    } catch (err) {
      // v8 ignore next -- @preserve
      if ((err as any).code === 'ERR_INVALID_STATE') {
        return;
      } else {
        throw err;
      }
    }
  }

  isReady() {
    return this._isReady.promise;
  }
  dump(): Promise<Rljson> {
    return this._dump();
  }

  dumpTable(request: { table: string }): Promise<Rljson> {
    return this._dumpTable(request);
  }

  async contentType(request: { table: string }): Promise<ContentType> {
    const result = this.db.prepare(this._sql.contentType()).get(request.table);

    return result?.contentType as ContentType;
  }
  async tableExists(tableKey: TableKey): Promise<boolean> {
    return this._tableExists(tableKey);
  }

  async createOrExtendTable(request: { tableCfg: TableCfg }): Promise<void> {
    return this._createOrExtendTable(request);
  }

  // The table configs are kept until they change. Every read asks for them,
  // most reads twice: `readRows` checks the table and its columns, then parses
  // its rows. Reading and parsing the whole tableCfgs table each time cost
  // four to six times the read's own query — 0.41 instead of 0.09 ms with five
  // tables, 0.66 instead of 0.11 ms with sixty — and DatabaseSync blocks the
  // event loop meanwhile, so a caller reading thousands of rows one by one
  // stopped answering for seconds at a time.
  //
  // They change when this instance creates or extends a table, writes into the
  // tableCfgs table or executes SQL that is no SELECT: each of these forgets
  // them. Another connection to the same file may change them, too; SQLite's
  // `data_version` changes whenever another connection commits.
  async rawTableCfgs(): Promise<TableCfg[]> {
    const version = Number(this._dataVersion!.get()!['data_version']);
    if (this._tableCfgs === undefined || version !== this._tableCfgsVersion) {
      const resultSet = this.db.prepare(this._sql.tableCfgs).all();
      this._tableCfgs = this._parseData(
        resultSet as Json[],
        IoTools.tableCfgsTableCfg,
      ) as TableCfg[];
      this._tableCfgsVersion = version;
    }

    // A list of its own, so a caller that sorts or extends it changes no
    // other caller's.
    return [...this._tableCfgs];
  }

  // A single connection cannot hold two transactions, and `_write` wraps its
  // inserts in one. Two overlapping `write` calls — one Io shared by several
  // writers, e.g. `Promise.all` over the parts of one import — used to let the
  // second reach `BEGIN` while the first was still inside its transaction, and
  // SQLite answered `cannot start a transaction within a transaction`. The
  // rejection travelled up an async caller that did not catch it and took the
  // process down. Writes are therefore queued per instance: they still all
  // happen, one after the other.
  async write(request: { data: Rljson }): Promise<void> {
    const result = this._writeQueue.then(() => this._write(request));

    // The queue must not stay rejected, or one failed write would fail every
    // later one. The caller still sees the rejection through `result`.
    this._writeQueue = result.then(
      () => undefined,
      () => undefined,
    );

    return result;
  }

  readRows(request: {
    table: string;
    where: { [column: string]: JsonValue };
  }): Promise<Rljson> {
    return this._readRows(request);
  }

  // The rows of many hashes, a few hundred to a query. A tree is read a level
  // at a time, by its hashes. Without this, every hash of a level was a
  // `readRows` of its own: locally thousands of queries one after the other,
  // during which DatabaseSync blocks the event loop; and a peer reading this
  // Io over a socket found no batch read to ask for, so it sent one request
  // per hash.
  async readRowsByHashes(request: {
    table: string;
    hashes: string[];
  }): Promise<Rljson> {
    await this._ioTools.throwWhenTableDoesNotExist(request.table);
    const tableCfg = await this._ioTools.tableCfg(request.table);
    const tableKeyWithSuffix = this._map.addTableSuffix(request.table);
    const hashColumn = this._map.addColumnSuffix('_hash');

    const hashes = [...new Set(request.hashes)];
    const found: Json[] = [];
    for (let start = 0; start < hashes.length; start += HASHES_PER_QUERY) {
      const chunk = hashes.slice(start, start + HASHES_PER_QUERY);
      const placeholders = chunk.map(() => '?').join(', ');
      const resultSet = this.db
        .prepare(
          `SELECT * FROM ${tableKeyWithSuffix} ` +
            `WHERE ${hashColumn} IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of resultSet) found.push(row as Json);
    }

    const table: RljsonTable<any, any> = {
      _data: this._parseData(found, tableCfg),
      _type: tableCfg.type,
    };
    this._ioTools.sortTableDataAndUpdateHash(table);
    return { [request.table]: table } as Rljson;
  }

  async rowCount(table: string): Promise<number> {
    await this._ioTools.throwWhenTableDoesNotExist(table);
    const resultSet = this.db.prepare(this._sql.rowCount(table)).all();
    const countRaw = resultSet[0]['RECORDCOUNT'];
    const count = Number(countRaw);
    return count;
  }

  // Sqlite-specific functions************************************************

  public async execute(sql: string): Promise<any> {
    try {
      const stmt = this.db.prepare(sql);
      if (sql.trim().toUpperCase().startsWith('SELECT')) {
        return stmt.all();
      } else {
        // Any statement may change the table configs.
        this._tableCfgs = undefined;
        return stmt.run();
      }
    } catch (error) {
      // v8 ignore next -- @preserve
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Malformed SQL statement: ${errorMessage}`);
    }
  }

  public get undeletedFile(): string | undefined {
    return this._undeletedFile;
  }

  public set dbFileName(fileName: string | undefined) {
    if (!fileName) {
      this._persistence = false;
      this._dbFileName = undefined;
      return;
    }
    this._persistence = true;

    // An absolute path is taken as given. Prefixing it produced
    // `./data//Users/.../tree.sqlite` — a path relative to whatever the process
    // happened to be started in, which for a service is anywhere at all. A
    // caller that has already decided where its database belongs, next to the
    // data it describes, must be able to say so.
    //
    // A bare name still lands in `./data`, so existing callers are unaffected.
    this._dbFileName = isAbsolute(fileName)
      ? fileName
      : `./data/${fileName}`;
  }

  public get dbFileName(): string | undefined {
    return this._dbFileName;
  }

  public async openOrCreateDatabase(): Promise<void> {
    this._openOrCreateDatabase();
  }

  private _openOrCreateDatabase(): string {
    if (!this._dbFileName) {
      this._persistence = false;
      this.db = new DatabaseSync(':memory:');
    } else {
      mkdirSync(dirname(`${this._dbFileName}`), { recursive: true });
      this.db = new DatabaseSync(`${this._dbFileName}`);
      this._persistence = true;
    }

    this._tableCfgs = undefined;
    this._dataVersion = this.db.prepare('PRAGMA data_version');
    this._isOpen = true;
    return this._persistence ? this._dbFileName! : 'in-memory';
  }

  public async deleteDatabase() {
    if (this._isOpen) {
      this.db.close();
      this._isOpen = false;
    }
    if (this._persistence) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      let deleted = false;
      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          await unlink(this._dbFileName!);
          deleted = true;
          break;
        } catch (error: any) {
          // v8 ignore next -- @preserve
          if (error.code === 'ENOENT') {
            deleted = true;
            break;
          }
          // v8 ignore next -- @preserve
          if (attempt < 5) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      }
      // v8 ignore next -- @preserve
      if (!deleted) {
        this._undeletedFile = this._dbFileName;
      }
    }
  }

  //********Private section */

  private _isOpen = false;

  private async _dump(): Promise<Rljson> {
    const returnFile: Rljson = {};
    const resultSet = this.db.prepare(this._sql.tableKeys).all();
    const tableNames: string[] = resultSet
      .map((row) => row.name as string)
      .filter((name): name is string => name != null);

    for (const table of tableNames) {
      const tableDump: Rljson = await this._dumpTable({
        table: this._map.removeTableSuffix(table),
      });

      returnFile[this._map.removeTableSuffix(table)] =
        tableDump[this._map.removeTableSuffix(table)];
    }
    this._addMissingHashes(returnFile);

    return returnFile;
  }

  _addMissingHashes(rljson: Json): void {
    hip(rljson, { updateExistingHashes: false, throwOnWrongHashes: false });
  }

  private _parseData(data: Json[], tableCfg: TableCfg): Json[] {
    const columnTypes = tableCfg.columns.map((col) => col.type);
    const columnKeys = tableCfg.columns.map((col) => col.key);

    const convertedResult: Json[] = [];

    for (const row of data) {
      const convertedRow: { [key: string]: any } = {};
      for (let colNum = 0; colNum < columnKeys.length; colNum++) {
        const key = columnKeys[colNum];
        const keyWithSuffix = this._map.addColumnSuffix(key);
        const type = columnTypes[colNum] as JsonValueType;
        const val = row[keyWithSuffix];

        // Null or undefined values are ignored
        // and not added to the converted row

        // v8 ignore next -- @preserve
        if (val === undefined) {
          continue;
        }

        if (val === null) {
          continue;
        }

        switch (type) {
          case 'boolean':
            convertedRow[key] = val !== 0;
            break;
          case 'jsonArray':
          case 'json':
            convertedRow[key] = JSON.parse(val as string);
            break;
          case 'string':
          case 'number':
            convertedRow[key] = val;
            break;
          /* v8 ignore next -- @preserve */
          default:
            throw new Error('Unsupported column type ' + type);
        }
      }

      convertedResult.push(convertedRow);
    }

    return convertedResult;
  }

  private _initTableCfgs = () => {
    const tableCfg = IoTools.tableCfgsTableCfg;

    //create main table if it does not exist yet
    this.db.prepare(this._sql.createTable(tableCfg)).run();

    // Write tableCfg as first row into tableCfgs table;
    // as this is the first row to be entered, it is entered manually
    // const values = this._serializeRow(tableCfg, tableCfg);

    const valuesFromTableCfg = this._serializeRow(tableCfg, tableCfg);

    this.db
      .prepare(this._sql.insertTableCfg())
      .run(...(valuesFromTableCfg as any[]));
  };

  private _serializeRow(
    rowAsJson: Json,
    tableCfg: TableCfg,
  ): (JsonValue | null)[] {
    const result: (JsonValue | null)[] = [];

    // Iterate all columns in the tableCfg
    for (const col of tableCfg.columns) {
      const key = col.key;
      let value = rowAsJson[key] ?? null;
      const valueType = typeof value;

      // Stringify objects and arrays
      if (value !== null && valueType === 'object') {
        value = JSON.stringify(value);
      }

      // Convert booleans to 1 or 0
      else if (valueType === 'boolean') {
        value = value ? 1 : 0;
      }

      result.push(value);
    }

    return result;
  }

  private async _dumpTable(request: { table: string }): Promise<Rljson> {
    await this._ioTools.throwWhenTableDoesNotExist(request.table);
    const tableKey = this._map.addTableSuffix(request.table);

    // get table's column structure
    const tableCfg = await this._ioTools.tableCfg(request.table);
    const columnKeys = tableCfg.columns.map((col) => col.key);
    const columnKeysWithSuffix = columnKeys.map((col) =>
      this._map.addColumnSuffix(col),
    );

    const resultSet = this.db
      .prepare(this._sql.allData(tableKey, columnKeysWithSuffix.join(', ')))
      .all();

    // const jsonRows = this._convertToReturn(resultSet);
    const parsedReturnData = this._parseData(resultSet as Json[], tableCfg);
    const tableCfgHash = tableCfg._hash as string;

    const table: TableType = {
      _type: tableCfg.type,
      _data: parsedReturnData as any,
      _tableCfg: tableCfgHash,
      _hash: '',
    };

    this._ioTools.sortTableDataAndUpdateHash(table);

    const returnFile: Rljson = {};
    returnFile[request.table] = table;

    return returnFile;
  }

  // ...........................................................................
  private async _write(request: { data: Rljson }): Promise<void> {
    // Preparation
    const hashedData = hsh(request.data);
    const errorStore = new Map<number, string>();
    let errorCount = 0;

    await this._ioTools.throwWhenTablesDoNotExist(request.data);
    await this._ioTools.throwWhenTableDataDoesNotMatchCfg(request.data);

    // One transaction for the whole write, and one prepared statement per table.
    //
    // Without the transaction every row is its own implicit transaction, and so
    // its own fsync. Without hoisting the prepare, an identical statement is
    // compiled again for every row. Together they made a bulk write scale
    // badly: measured against an in-memory Io, storing one tree cost 29x more
    // time at 4 003 rows and 53x more at 20 003 — the penalty growing with the
    // row count, which is the signature of per-row commits rather than of
    // SQLite.
    //
    // The columns come from the table config, so the statement is identical for
    // every row of a table. It was being rebuilt inside the row loop with a
    // comment explaining that rows might differ in shape; they do not — a row
    // that did would fail `throwWhenTableDataDoesNotMatchCfg` above.
    // The table configs are read before the transaction opens. Everything
    // between BEGIN and COMMIT has to run without an `await` in it: an await
    // inside the transaction hands the event loop to whoever else shares this
    // connection, and the next writer's BEGIN then lands inside this one.
    const plan: { tableName: string; tableCfg: TableCfg; query: string }[] = [];

    await iterateTables(hashedData, async (tableName) => {
      const tableCfg = await this._ioTools.tableCfg(tableName);

      // Create internal table name
      const tableKeyWithSuffix = this._map.addTableSuffix(tableName);

      const columnKeys = tableCfg.columns.map((col) => col.key);
      const columnKeysWithPostfix = columnKeys.map((column) =>
        this._map.addColumnSuffix(column),
      );
      const placeholders = columnKeys.map(() => '?').join(', ');
      const query = `INSERT OR IGNORE INTO ${tableKeyWithSuffix} (${columnKeysWithPostfix.join(
        ', ',
      )}) VALUES (${placeholders})`;

      plan.push({ tableName, tableCfg, query });
    });

    this.db.exec('BEGIN');
    let committed = false;

    try {
      // Loop through the tables in the data
      for (const { tableName, tableCfg, query } of plan) {
        const statement = this.db.prepare(query);
        const tableData = (hashedData as any)[tableName] as TableType;

        for (const row of tableData._data) {
          // Put values into the necessary format
          const serializedRow = this._serializeRow(row, tableCfg);

          // Run the query
          try {
            statement.run(...(serializedRow as any[]));
          } catch (error) {
            /* v8 ignore next -- @preserve */
            if ((error as any).code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
              continue;
            }
            /* v8 ignore next -- @preserve */
            const errorMessage =
              error instanceof Error ? error.message : 'Unknown error';

            /* v8 ignore next -- @preserve */
            errorCount++;

            /* v8 ignore next -- @preserve */
            errorStore.set(
              errorCount,
              `Error inserting into table ${tableName}: ${errorMessage}`,
            );
          }
        }
      }

      // Committed even when individual rows failed, so the existing behaviour
      // is preserved: row errors are collected and reported below, and the rows
      // that did insert stay inserted. A rollback here would quietly turn a
      // partial write into no write at all.
      this.db.exec('COMMIT');
      committed = true;
    } finally {
      /* v8 ignore next -- @preserve a throw before COMMIT must not leave the
         connection inside a transaction, or every later write fails too */
      if (!committed) {
        this.db.exec('ROLLBACK');
      }
      if (IoTools.tableCfgsTableCfg.key in hashedData) {
        this._tableCfgs = undefined;
      }
    }

    /* v8 ignore next -- @preserve */
    if (errorCount > 0) {
      const errorMessages = Array.from(errorStore.values()).join(', ');
      throw new Error(`Errors occurred: ${errorMessages}`);
    }
  }

  async _tableExists(tableKey: string): Promise<boolean> {
    /* v8 ignore next -- @preserve */
    const tableKeyWithSuffix = this._map.addTableSuffix(tableKey);
    const result = this.db
      .prepare(this._sql.tableExists())
      .get(tableKeyWithSuffix);
    return result?.name === tableKeyWithSuffix ? true : false;
  }
  _whereString(whereClause: [string, JsonValue][]): string {
    let whereString: string = ' ';
    for (const [column, value] of whereClause) {
      const columnWithFix = this._map.addColumnSuffix(column);

      /* v8 ignore next -- @preserve */
      if (typeof value === 'string') {
        whereString += `${columnWithFix} = '${value}' AND `;
      } else if (typeof value === 'number') {
        whereString += `${columnWithFix} = ${value} AND `;
      } else if (typeof value === 'boolean') {
        whereString += `${columnWithFix} = ${value ? 1 : 0} AND `;
      } else if (value === null) {
        whereString += `${columnWithFix} IS NULL AND `;
      } else if (typeof value === 'object') {
        whereString += `${columnWithFix} = '${JSON.stringify(value)}' AND `;
      } else {
        /* v8 ignore next -- @preserve */
        throw new Error(`Unsupported value type for column ${column}`);
      }
    }

    /* v8 ignore next -- @preserve */
    whereString = whereString.endsWith('AND ')
      ? whereString.slice(0, -5)
      : whereString; // remove last ' AND '

    return whereString;
  }

  private async _createOrExtendTable(request: {
    tableCfg: TableCfg;
  }): Promise<void> {
    // Make sure that the table config is compatible
    await this._ioTools.throwWhenTableIsNotCompatible(request.tableCfg);

    // Create table in sqlite database
    const tableKey = request.tableCfg.key;

    // Create config hash
    const tableCfgHashed = hsh(request.tableCfg);

    // Check if table exists
    const stmt = this.db.prepare(this._sql.tableCfg);
    const exists = stmt.get(tableKey);

    if (!exists) {
      this._createTable(tableCfgHashed, request);
    } else {
      await this._extendTable(tableCfgHashed);
    }
  }

  private async _readRows(request: {
    table: string;
    where: { [column: string]: JsonValue };
  }): Promise<Rljson> {
    await this._ioTools.throwWhenTableDoesNotExist(request.table);
    await this._ioTools.throwWhenColumnDoesNotExist(request.table, [
      ...Object.keys(request.where),
    ]);

    const tableKeyWithSuffix = this._map.addTableSuffix(request.table);
    const tableCfg = await this._ioTools.tableCfg(request.table);

    // No filter means EVERY row, not a syntax error. `SELECT * FROM t WHERE`
    // with nothing after it is what sqlite reports as "incomplete input", and
    // because the message names neither the table nor the statement it is
    // almost unreadable from a caller's side: on the lab it surfaced as
    // `pump e2eProbe change failed, skipped: Error: incomplete input`, three
    // documents silently never entering the edit chain and never propagating.
    //
    // `{}` is an ordinary request — `IoMem` and the other backends have always
    // answered it with the whole table — so this is this backend catching up
    // with the contract, not a change to it.
    const whereString = this._whereString(Object.entries(request.where));
    const query =
      whereString.trim().length === 0
        ? `SELECT * FROM ${tableKeyWithSuffix}`
        : `SELECT * FROM ${tableKeyWithSuffix} WHERE${whereString}`;
    const resultSet = this.db.prepare(query).all();

    const convertedResult = this._parseData(resultSet as Json[], tableCfg);

    const table: RljsonTable<any, any> = {
      _data: convertedResult,
      _type: tableCfg.type,
    };

    this._ioTools.sortTableDataAndUpdateHash(table);

    const result: Rljson = {
      [request.table]: table,
    } as any;

    return result;
  }

  private _createTable(
    tableCfgHashed: TableCfg,
    request: { tableCfg: TableCfg },
  ) {
    this._insertTableCfg(tableCfgHashed);
    this.db.exec(this._sql.createTable(request.tableCfg));
  }

  private _insertTableCfg(tableCfgHashed: TableCfg) {
    hip(tableCfgHashed);
    const values = this._serializeRow(
      tableCfgHashed,
      IoTools.tableCfgsTableCfg,
    );

    this.db.prepare(this._sql.insertTableCfg()).run(...(values as any[]));
    this._tableCfgs = undefined;
  }

  private async _extendTable(newTableCfg: TableCfg): Promise<void> {
    // Estimate added columns
    const tableKey = newTableCfg.key;

    const oldTableCfg = await this._ioTools.tableCfg(tableKey);

    const addedColumns: ColumnCfg[] = [];
    for (
      let i = oldTableCfg.columns.length;
      i < newTableCfg.columns.length;
      i++
    ) {
      const newColumn = newTableCfg.columns[i];
      addedColumns.push(newColumn);
    }

    // No columns added? Do nothing.
    if (addedColumns.length === 0) {
      return;
    }

    // Write new tableCfg into tableCfgs table
    this._insertTableCfg(newTableCfg);

    // Add new columns to the table
    const alter = this._sql.alterTable(tableKey, addedColumns);
    for (const statement of alter) {
      this.db.prepare(statement).run();
    }
  }
}
