/**
 * Wipe all ledger data, keeping the schema. Requires --yes so it can't be run
 * by accident:  npm run reset -- --yes
 */
import { pool, SCHEMA } from "./db.js";

if (!process.argv.includes("--yes")) {
  console.error("Refusing to wipe data without --yes.\n  npm run reset -- --yes");
  process.exit(1);
}

const client = await pool.connect();
try {
  const before = await client.query(
    `select (select count(*) from players)     as players,
            (select count(*) from games)       as games,
            (select count(*) from payments)    as payments,
            (select count(*) from adjustments) as adjustments`
  );
  console.log("Before:", before.rows[0]);

  await client.query("begin");
  // game_entries cascades from games; truncate handles the FKs in one shot.
  await client.query(
    `truncate table ${SCHEMA}.adjustments,
                    ${SCHEMA}.payments,
                    ${SCHEMA}.game_entries,
                    ${SCHEMA}.games,
                    ${SCHEMA}.players,
                    ${SCHEMA}.active_game
     restart identity cascade`
  );
  await client.query(
    `insert into settings (key, value) values ('defaultBuyIn', '500'::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now()`
  );
  await client.query("commit");

  const after = await client.query(
    `select (select count(*) from players)     as players,
            (select count(*) from games)       as games,
            (select count(*) from payments)    as payments,
            (select count(*) from adjustments) as adjustments`
  );
  console.log("After: ", after.rows[0]);
  console.log("Ledger reset. Schema left intact.");
} catch (err) {
  await client.query("rollback").catch(() => {});
  console.error("Reset failed:", err.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
