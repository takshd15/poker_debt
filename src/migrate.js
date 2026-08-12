import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool, SCHEMA } from "./db.js";

const here = dirname(fileURLToPath(import.meta.url));

const sql = (await readFile(join(here, "schema.sql"), "utf8")).replaceAll("{{schema}}", SCHEMA);

const client = await pool.connect();
try {
  const { rows: [info] } = await client.query(
    "select current_database() as db, version() as version"
  );
  console.log(`Connected to ${info.db}`);
  console.log(`  ${info.version.split(",")[0]}`);

  await client.query(sql);
  console.log(`Schema "${SCHEMA}" is up to date.`);

  const { rows: tables } = await client.query(
    `select table_name,
            (select count(*) from information_schema.columns c
              where c.table_schema = t.table_schema and c.table_name = t.table_name) as cols
       from information_schema.tables t
      where table_schema = $1
      order by table_name`,
    [SCHEMA]
  );
  for (const t of tables) console.log(`  - ${SCHEMA}.${t.table_name} (${t.cols} columns)`);
} catch (err) {
  console.error("\nMigration failed:", err.message);
  if (err.code === "28P01") console.error("  -> Wrong password. Check DATABASE_URL in .env.");
  if (err.code === "ENOTFOUND") console.error("  -> Host not reachable. Check the hostname.");
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
