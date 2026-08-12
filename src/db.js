import "dotenv/config";
import pg from "pg";

const { Pool, types } = pg;

// pg hands back numeric/decimal as strings to protect precision. Every money
// value here is well inside float range (numeric(12,2)), so parse to Number and
// keep the rest of the codebase free of string-vs-number bugs.
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Copy .env.example to .env and fill it in.");
  process.exit(1);
}

export const SCHEMA = (process.env.DB_SCHEMA || "poker").replace(/[^a-zA-Z0-9_]/g, "");

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Supabase terminates TLS at the pooler with a cert this client has no CA for.
  // The connection is still encrypted; we just don't verify the chain.
  ssl: { rejectUnauthorized: false },
  // Scope every connection to our schema during startup, so queries can say
  // `players` instead of `poker.players`. This has to happen as a startup
  // parameter rather than in a `connect` handler: that handler can't be awaited,
  // so the first real query could otherwise race ahead of the search_path.
  options: `-c search_path=${SCHEMA},public`,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
});

pool.on("error", (err) => {
  console.error("Unexpected idle client error:", err.message);
});

export const query = (text, params) => pool.query(text, params);

/** Run a set of statements in a single transaction, rolling back on any throw. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
