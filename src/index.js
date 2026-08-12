import "dotenv/config";
import { createApp } from "./app.js";
import { pool, SCHEMA } from "./db.js";

const PORT = Number(process.env.PORT) || 3000;

const app = createApp();

try {
  const { rows } = await pool.query("select current_database() as db");
  console.log(`Database: ${rows[0].db} (schema "${SCHEMA}")`);
} catch (err) {
  console.error("Could not reach the database:", err.message);
  console.error("Check DATABASE_URL in .env, then run: npm run migrate");
  process.exit(1);
}

const server = app.listen(PORT, () => {
  console.log(`Poker Ledger running at http://localhost:${PORT}`);
  console.log(`API base:                http://localhost:${PORT}/api`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.log(`\n${signal} received, shutting down.`);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  });
}
