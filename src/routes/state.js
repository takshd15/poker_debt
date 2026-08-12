/** Aggregate + settings endpoints: one round trip to hydrate the whole UI. */
import { Router } from "express";
import { query, tx } from "../db.js";
import { readBalances, settle, r2 } from "../ledger.js";
import { GAME_SQL, shapeGame } from "../gameStore.js";
import { ah, asMoney, badRequest } from "../http.js";

export const state = Router();

async function readSettings() {
  const { rows } = await query("select key, value from settings");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

async function readActiveGame() {
  const { rows } = await query("select started_at, entries from active_game where id = true");
  if (!rows.length) return null;

  const entries = rows[0].entries ?? [];
  const ids = entries.map((e) => e.playerId);
  const names = new Map();
  if (ids.length) {
    const { rows: ps } = await query("select id, name from players where id = any($1::uuid[])", [ids]);
    ps.forEach((p) => names.set(p.id, p.name));
  }
  const withNames = entries.map((e) => ({
    playerId: e.playerId,
    name: names.get(e.playerId) ?? "(removed player)",
    buyIn: Number(e.buyIn) || 0,
  }));
  return {
    startedAt: rows[0].started_at,
    entries: withNames,
    totalBuyIn: r2(withNames.reduce((s, e) => s + e.buyIn, 0)),
  };
}

/** GET /api/state — players+balances, settlement plan, games, payments, active game. */
state.get(
  "/state",
  ah(async (_req, res) => {
    const [balances, gamesResult, paymentsResult, adjustmentsResult, activeGame, settings] =
      await Promise.all([
        readBalances({ query }),
        query(`${GAME_SQL} group by g.id order by g.played_at desc limit 100`),
        query(
          `select p.id, p.amount, p.paid_at, p.note,
                  p.from_player as from_player_id, f.name as from_name,
                  p.to_player   as to_player_id,   t.name as to_name
             from payments p
             join players f on f.id = p.from_player
             join players t on t.id = p.to_player
            order by p.paid_at desc limit 200`
        ),
        query(
          `select a.id, a.amount, a.occurred_at, a.note,
                  a.debtor_id, d.name as debtor_name,
                  a.creditor_id, c.name as creditor_name
             from adjustments a
             join players d on d.id = a.debtor_id
             join players c on c.id = a.creditor_id
            order by a.occurred_at desc limit 200`
        ),
        readActiveGame(),
        readSettings(),
      ]);

    res.json({
      players: balances,
      settlement: settle(balances),
      games: gamesResult.rows.map(shapeGame),
      payments: paymentsResult.rows.map((r) => ({
        id: r.id,
        fromPlayerId: r.from_player_id,
        fromName: r.from_name,
        toPlayerId: r.to_player_id,
        toName: r.to_name,
        amount: Number(r.amount),
        paidAt: r.paid_at,
        note: r.note,
      })),
      adjustments: adjustmentsResult.rows.map((r) => ({
        id: r.id,
        debtorId: r.debtor_id,
        debtorName: r.debtor_name,
        creditorId: r.creditor_id,
        creditorName: r.creditor_name,
        amount: Number(r.amount),
        occurredAt: r.occurred_at,
        note: r.note,
      })),
      activeGame,
      settings,
      serverTime: new Date().toISOString(),
    });
  })
);

/** GET /api/settings */
state.get("/settings", ah(async (_req, res) => res.json(await readSettings())));

/** PUT /api/settings { defaultBuyIn } */
state.put(
  "/settings",
  ah(async (req, res) => {
    if (req.body?.defaultBuyIn === undefined) throw badRequest("Nothing to update");
    const value = asMoney(req.body.defaultBuyIn, "defaultBuyIn");
    await query(
      `insert into settings (key, value, updated_at) values ('defaultBuyIn', $1::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [JSON.stringify(value)]
    );
    res.json(await readSettings());
  })
);

/** GET /api/export — full backup as JSON. */
state.get(
  "/export",
  ah(async (_req, res) => {
    const [players, gameRows, paymentRows, adjustmentRows] = await Promise.all([
      query("select id, name, archived, created_at from players order by created_at"),
      query(`${GAME_SQL} group by g.id order by g.played_at`),
      query("select id, from_player, to_player, amount, paid_at, note from payments order by paid_at"),
      query(
        "select id, debtor_id, creditor_id, amount, occurred_at, note from adjustments order by occurred_at"
      ),
    ]);
    res.json({
      exportedAt: new Date().toISOString(),
      version: 2,
      players: players.rows,
      games: gameRows.rows.map(shapeGame),
      payments: paymentRows.rows,
      adjustments: adjustmentRows.rows,
      settings: await readSettings(),
    });
  })
);

/**
 * POST /api/import — restore a backup produced by /api/export.
 * Destructive by design: wipes games, payments and players first.
 */
state.post(
  "/import",
  ah(async (req, res) => {
    const data = req.body;
    if (!data || !Array.isArray(data.players)) throw badRequest("That doesn't look like a backup file");

    const summary = await tx(async (client) => {
      await client.query("delete from active_game");
      await client.query("delete from adjustments");
      await client.query("delete from payments");
      await client.query("delete from game_entries");
      await client.query("delete from games");
      await client.query("delete from players");

      for (const p of data.players) {
        await client.query(
          "insert into players (id, name, archived) values (coalesce($1, gen_random_uuid()), $2, coalesce($3,false))",
          [p.id ?? null, String(p.name ?? "").trim() || "Unnamed", p.archived ?? false]
        );
      }
      for (const g of data.games ?? []) {
        const { rows } = await client.query(
          "insert into games (id, played_at, note) values (coalesce($1, gen_random_uuid()), coalesce($2, now()), $3) returning id",
          [g.id ?? null, g.playedAt ?? g.played_at ?? null, g.note ?? null]
        );
        for (const e of g.entries ?? []) {
          await client.query(
            "insert into game_entries (game_id, player_id, buy_in, cash_out) values ($1,$2,$3,$4)",
            [rows[0].id, e.playerId ?? e.player_id, Number(e.buyIn ?? e.buy_in) || 0, Number(e.cashOut ?? e.cash_out) || 0]
          );
        }
      }
      for (const t of data.payments ?? []) {
        await client.query(
          "insert into payments (id, from_player, to_player, amount, paid_at, note) values (coalesce($1, gen_random_uuid()),$2,$3,$4,coalesce($5, now()),$6)",
          [
            t.id ?? null,
            t.fromPlayerId ?? t.from_player,
            t.toPlayerId ?? t.to_player,
            Number(t.amount) || 0,
            t.paidAt ?? t.paid_at ?? null,
            t.note ?? null,
          ]
        );
      }
      for (const a of data.adjustments ?? []) {
        await client.query(
          `insert into adjustments (id, debtor_id, creditor_id, amount, occurred_at, note)
           values (coalesce($1, gen_random_uuid()), $2, $3, $4, coalesce($5, now()), $6)`,
          [
            a.id ?? null,
            a.debtorId ?? a.debtor_id,
            a.creditorId ?? a.creditor_id,
            Number(a.amount) || 0,
            a.occurredAt ?? a.occurred_at ?? null,
            a.note ?? null,
          ]
        );
      }
      return {
        players: data.players.length,
        games: (data.games ?? []).length,
        payments: (data.payments ?? []).length,
        adjustments: (data.adjustments ?? []).length,
      };
    });

    res.json({ imported: true, ...summary });
  })
);
