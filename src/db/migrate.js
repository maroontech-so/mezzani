import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPool, closePool } from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationDir = path.join(__dirname, "migrations");

export async function migrateDatabase() {
  const pool = getPool();
  await pool.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  const files = (await fs.readdir(migrationDir)).filter((name) => name.endsWith(".sql")).sort();

  for (const name of files) {
    const exists = await pool.query("SELECT 1 FROM schema_migrations WHERE name=$1", [name]);
    if (exists.rowCount) continue;

    const sql = await fs.readFile(path.join(migrationDir, name), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(74120511)");
      const check = await client.query("SELECT 1 FROM schema_migrations WHERE name=$1", [name]);
      if (!check.rowCount) {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(name) VALUES($1)", [name]);
      }
      await client.query("COMMIT");
      console.log("Applied migration:", name);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrateDatabase().catch((error) => {
    console.error("Database migration failed:", error);
    process.exitCode = 1;
  }).finally(() => closePool());
}
