import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const helpersDir = path.dirname(fileURLToPath(import.meta.url));
export const workerRootDir = path.resolve(helpersDir, "../..");
export const migrationsDir = path.join(workerRootDir, "migrations");

const sortedMigrationFiles = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

const migrationSqlByFile = new Map(
  sortedMigrationFiles.map((file) => [
    file,
    fs.readFileSync(path.join(migrationsDir, file), "utf8")
  ])
);

export function loadMigrationSql(filename) {
  const cached = migrationSqlByFile.get(filename);
  if (cached !== undefined) return cached;
  return fs.readFileSync(path.join(migrationsDir, filename), "utf8");
}

function assertValidD1BindParams(sql, params) {
  for (let i = 0; i < params.length; i++) {
    const val = params[i];
    if (val === undefined) {
      throw new TypeError(
        `D1_TYPE_ERROR: Type 'undefined' not supported for value at bind index ${i + 1} in SQL: ${sql}`
      );
    }
  }
}

export function createSqliteD1({ upToMigration, beforeMigration, enableForeignKeys = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of sortedMigrationFiles) {
    if (beforeMigration && file >= beforeMigration) break;
    if (upToMigration && file > upToMigration) break;
    sqlite.exec(migrationSqlByFile.get(file));
  }
  if (enableForeignKeys) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
  }

  let batchChain = Promise.resolve();

  function createStatement(sql, boundArgs = []) {
    return {
      sql,
      boundArgs,
      bind(...params) {
        assertValidD1BindParams(sql, params);
        return createStatement(sql, params);
      },
      async first(colName) {
        const row = sqlite.prepare(sql).get(...boundArgs);
        if (row === undefined) return null;
        if (typeof colName === "string") {
          return row[colName] ?? null;
        }
        return { ...row };
      },
      async all() {
        const rows = sqlite
          .prepare(sql)
          .all(...boundArgs)
          .map((r) => ({ ...r }));
        return {
          success: true,
          results: rows,
          meta: { changes: 0 }
        };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...boundArgs);
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0)
          }
        };
      },
      async raw() {
        const rows = sqlite.prepare(sql).all(...boundArgs);
        return rows.map((r) => Object.values(r));
      }
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return createStatement(sql);
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    batch(statements) {
      const task = batchChain.then(async () => {
        sqlite.exec("BEGIN;");
        try {
          const out = [];
          for (const stmt of statements) {
            const isQuery = /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(stmt.sql ?? "");
            out.push(isQuery ? await stmt.all() : await stmt.run());
          }
          sqlite.exec("COMMIT;");
          return out;
        } catch (err) {
          try {
            sqlite.exec("ROLLBACK;");
          } catch {
            // already rolled back
          }
          throw err;
        }
      });
      batchChain = task.catch(() => {});
      return task;
    }
  };
}
