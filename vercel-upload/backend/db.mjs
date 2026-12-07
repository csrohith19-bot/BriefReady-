import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const isHosted = Boolean(process.env.DATABASE_URL);
const pool = isHosted ? new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000
}) : null;
if (pg.types?.setTypeParser) pg.types.setTypeParser(20, value => Number(value));
const transactionContext = new AsyncLocalStorage();
let sqliteDb = null;
let initialization = null;
let localTransactionQueue = Promise.resolve();

export { isHosted };

export function initDb() {
  if (!initialization) {
    initialization = (async () => {
      if (isHosted) {
        await pool.query(fs.readFileSync(path.join(HERE, "schema.postgres.sql"), "utf8"));
        return;
      }
      if (process.env.VERCEL) throw new Error("The hosted DATABASE_URL is not configured.");
      const dataDir = path.resolve(process.env.DATA_DIR || path.join(HERE, "data"));
      fs.mkdirSync(dataDir, { recursive: true });
      const { DatabaseSync } = await import("node:sqlite");
      sqliteDb = new DatabaseSync(path.join(dataDir, "briefready.sqlite"));
      sqliteDb.exec(fs.readFileSync(path.join(HERE, "schema.sql"), "utf8"));
      sqliteDb.exec("PRAGMA foreign_keys = ON");
    })();
  }
  return initialization;
}

function toPostgres(sql) {
  const ignoreConflicts = /INSERT\s+OR\s+IGNORE\s+INTO/i.test(sql);
  let index = 0;
  let text = sql
    .replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, "INSERT INTO")
    .replace(/\bAS\s+([A-Za-z_][A-Za-z0-9_]*)/gi, 'AS "$1"')
    .replace(/\?/g, () => "$" + (++index));
  if (ignoreConflicts) text = text.trim().replace(/;?$/, " ON CONFLICT DO NOTHING");
  return text;
}

export function q(sql) {
  const postgresSql = isHosted ? toPostgres(sql) : sql;
  return {
    async get(...values) {
      if (isHosted) {
        const executor = transactionContext.getStore() || pool;
        return (await executor.query(postgresSql, values)).rows[0];
      }
      return sqliteDb.prepare(sql).get(...values);
    },
    async all(...values) {
      if (isHosted) {
        const executor = transactionContext.getStore() || pool;
        return (await executor.query(postgresSql, values)).rows;
      }
      return sqliteDb.prepare(sql).all(...values);
    },
    async run(...values) {
      if (isHosted) {
        const executor = transactionContext.getStore() || pool;
        return executor.query(postgresSql, values);
      }
      return sqliteDb.prepare(sql).run(...values);
    }
  };
}

export async function transaction(fn) {
  if (isHosted) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await transactionContext.run(client, fn);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  const previous = localTransactionQueue;
  let release;
  localTransactionQueue = new Promise(resolve => { release = resolve; });
  await previous;
  sqliteDb.exec("BEGIN IMMEDIATE");
  try {
    const result = await fn();
    sqliteDb.exec("COMMIT");
    return result;
  } catch (error) {
    sqliteDb.exec("ROLLBACK");
    throw error;
  } finally {
    release();
  }
}

export async function closeDb() {
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
  if (pool) await pool.end();
}
