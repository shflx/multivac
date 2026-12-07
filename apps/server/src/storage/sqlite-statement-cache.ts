import type { DatabaseSync, StatementSync } from 'node:sqlite';

const MAX_CACHED_STATEMENTS = 512;
const MAX_CACHED_SQL_LENGTH = 2048;
const DDL_PATTERN = /^\s*(?:CREATE|ALTER|DROP|VACUUM|ATTACH|DETACH)\b/i;

interface DatabaseRuntimeState {
  writeGen: number;
  cache: Map<string, StatementSync>;
  dataVersionStmt: StatementSync;
}

const databaseStates = new WeakMap<DatabaseSync, DatabaseRuntimeState>();

/**
 * 为 SQLite 连接配置高性能参数并安装有界 Prepared Statement 缓存与写版本追踪：
 * - 磁盘库启用 WAL + synchronous=NORMAL + 64MB 页缓存 + 内存临时表 + 256MB mmap；
 * - 透明缓存重复使用的 StatementSync，避免每次查询重编译 SQL；
 * - 任意写入或外部连接修改都会推进版本号，供只读内存缓存实现强一致失效。
 */
export function optimizeSqliteDatabase(database: DatabaseSync, databasePath: string): void {
  if (databaseStates.has(database)) return;

  if (databasePath !== ':memory:' && databasePath !== '') {
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -64000;
      PRAGMA temp_store = MEMORY;
      PRAGMA mmap_size = 268435456;
    `);
  } else {
    database.exec(`
      PRAGMA cache_size = -64000;
      PRAGMA temp_store = MEMORY;
    `);
  }

  const originalPrepare = database.prepare.bind(database);
  const originalExec = database.exec.bind(database);
  const originalClose = database.close.bind(database);

  const state: DatabaseRuntimeState = {
    writeGen: 1,
    cache: new Map<string, StatementSync>(),
    dataVersionStmt: originalPrepare('PRAGMA data_version'),
  };
  databaseStates.set(database, state);

  const hookStatementWrite = (statement: StatementSync): StatementSync => {
    const originalRun = statement.run.bind(statement);
    statement.run = ((...args: Parameters<StatementSync['run']>) => {
      try {
        return originalRun(...args);
      } finally {
        state.writeGen += 1;
      }
    }) as StatementSync['run'];
    return statement;
  };

  database.prepare = ((sql: string) => {
    const cached = state.cache.get(sql);
    if (cached) return cached;
    const statement = hookStatementWrite(originalPrepare(sql));
    if (sql.length <= MAX_CACHED_SQL_LENGTH) {
      if (state.cache.size >= MAX_CACHED_STATEMENTS) {
        const oldestKey = state.cache.keys().next().value;
        if (oldestKey !== undefined) state.cache.delete(oldestKey);
      }
      state.cache.set(sql, statement);
    }
    return statement;
  }) as DatabaseSync['prepare'];

  database.exec = ((sql: string) => {
    try {
      return originalExec(sql);
    } finally {
      state.writeGen += 1;
      if (DDL_PATTERN.test(sql)) {
        state.cache.clear();
      }
    }
  }) as DatabaseSync['exec'];

  database.close = (() => {
    state.cache.clear();
    return originalClose();
  }) as DatabaseSync['close'];
}

/**
 * 返回当前数据库连接的版本令牌（本连接写代数 + SQLite data_version）。
 * 只要本连接或其它外部连接发生写入，版本号必然变化。
 */
export function databaseReadVersion(database: DatabaseSync): string {
  const state = databaseStates.get(database);
  if (!state) return `${Date.now()}:${Math.random()}`;
  const row = state.dataVersionStmt.get() as { data_version?: number } | undefined;
  return `${state.writeGen}:${row?.data_version ?? 0}`;
}

/** 仅返回 SQLite 外部连接数据版本号（PRAGMA data_version），用于单表自有写计数与跨连接变更组合校验。 */
export function databaseExternalVersion(database: DatabaseSync): number {
  const state = databaseStates.get(database);
  if (!state) return Date.now();
  const row = state.dataVersionStmt.get() as { data_version?: number } | undefined;
  return row?.data_version ?? 0;
}

/** 仅返回本连接写代数（不查询 PRAGMA），适合单连接热路径快速对比。 */
export function databaseLocalWriteGen(database: DatabaseSync): number {
  return databaseStates.get(database)?.writeGen ?? -1;
}
