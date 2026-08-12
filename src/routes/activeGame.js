/**
 * The game currently being played, held as a single row so every device at the
 * table sees the same buy-ins. Nothing here touches balances until /finish.
 */
import { Router } from "express";
import { query, tx } from "../db.js";
import { reconcile, r2 } from "../ledger.js";
import { insertGame } from "../gameStore.js";
import {
  ah, asUuid, asMoney, asArray, badRequest, notFound, conflict, unprocessable,
} from "../http.js";

export const activeGame = Router();

async function readActive(runner = { query }) {
  const { rows } = await runner.query(
    `select a.started_at, a.entries
       from active_game a
      where a.id = true`
  );
  if (!rows.length) return null;

  const entries = rows[0].entries ?? [];
  const ids = entries.map((e) => e.playerId);
  const names = new Map();
  if (ids.length) {
    const { rows: ps } = await runner.query(
      "select id, name from players where id = any($1::uuid[])",
      [ids]
    );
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

async function writeEntries(runner, entries) {
  await runner.query(
    `update active_game set entries = $1::jsonb where id = true`,
    [JSON.stringify(entries)]
  );
}

async function requireActive(runner = { query }) {
  const game = await readActive(runner);
  if (!game) throw notFound("No game is currently in progress");
  return game;
}

/** GET /api/active-game — null when no game is running. */
activeGame.get(
  "/",
  ah(async (_req, res) => res.json(await readActive()))
);

/** POST /api/active-game { entries:[{ playerId, buyIn }] } — start a game. */
activeGame.post(
  "/",
  ah(async (req, res) => {
    if (await readActive()) throw conflict("A game is already in progress");

    const list = asArray(req.body?.entries, "entries");
    if (list.length < 2) throw badRequest("Pick at least 2 players to start a game");

    const entries = list.map((e, i) => ({
      playerId: asUuid(e?.playerId, `entries[${i}].playerId`),
      buyIn: asMoney(e?.buyIn, `entries[${i}].buyIn`),
    }));

    const ids = entries.map((e) => e.playerId);
    if (new Set(ids).size !== ids.length) throw badRequest("The same player was added twice");

    const { rows } = await query("select id from players where id = any($1::uuid[])", [ids]);
    if (rows.length !== ids.length) throw badRequest("Unknown player id in entries");

    await query(
      `insert into active_game (id, started_at, entries)
       values (true, now(), $1::jsonb)
       on conflict (id) do update set started_at = now(), entries = excluded.entries`,
      [JSON.stringify(entries)]
    );

    res.status(201).json(await readActive());
  })
);

/**
 * PATCH /api/active-game — mid-game adjustments.
 * Either { entries: [...] } to replace the lot, or a single action:
 *   { action:"rebuy",      playerId, amount }   add to someone's buy-in
 *   { action:"setBuyIn",   playerId, amount }   overwrite someone's buy-in
 *   { action:"addPlayer",  playerId, amount }   late joiner
 *   { action:"removePlayer", playerId }         someone never actually played
 */
activeGame.patch(
  "/",
  ah(async (req, res) => {
    const current = await requireActive();
    const entries = current.entries.map((e) => ({ playerId: e.playerId, buyIn: e.buyIn }));

    if (req.body?.entries) {
      const list = asArray(req.body.entries, "entries").map((e, i) => ({
        playerId: asUuid(e?.playerId, `entries[${i}].playerId`),
        buyIn: asMoney(e?.buyIn, `entries[${i}].buyIn`),
      }));
      await writeEntries({ query }, list);
      return res.json(await readActive());
    }

    const action = req.body?.action;
    const playerId = asUuid(req.body?.playerId, "playerId");
    const idx = entries.findIndex((e) => e.playerId === playerId);

    if (action === "addPlayer") {
      if (idx >= 0) throw conflict("That player is already in this game");
      const known = await query("select id from players where id = $1", [playerId]);
      if (!known.rowCount) throw badRequest("Unknown player id");
      entries.push({ playerId, buyIn: asMoney(req.body?.amount ?? 0, "amount") });
    } else if (action === "removePlayer") {
      if (idx < 0) throw notFound("That player isn't in this game");
      entries.splice(idx, 1);
    } else if (action === "rebuy") {
      if (idx < 0) throw notFound("That player isn't in this game");
      entries[idx].buyIn = r2(entries[idx].buyIn + asMoney(req.body?.amount, "amount"));
    } else if (action === "setBuyIn") {
      if (idx < 0) throw notFound("That player isn't in this game");
      entries[idx].buyIn = asMoney(req.body?.amount, "amount");
    } else {
      throw badRequest(
        'action must be one of "rebuy", "setBuyIn", "addPlayer", "removePlayer" — or send an "entries" array'
      );
    }

    await writeEntries({ query }, entries);
    res.json(await readActive());
  })
);

/** DELETE /api/active-game — abandon it, recording nothing. */
activeGame.delete(
  "/",
  ah(async (_req, res) => {
    await requireActive();
    await query("delete from active_game where id = true");
    res.json({ cancelled: true });
  })
);

/**
 * POST /api/active-game/finish
 * { results:[{ playerId, cashOut }] }  — or use `net` instead of `cashOut`
 * for straight win/loss entry. Anyone omitted is treated as cashing out zero.
 *
 * Writes the game and clears the active row in one transaction, so a failure
 * can't lose the table state.
 */
activeGame.post(
  "/finish",
  ah(async (req, res) => {
    const current = await requireActive();
    const results = new Map();

    for (const [i, r] of asArray(req.body?.results ?? [], "results").entries()) {
      const pid = asUuid(r?.playerId, `results[${i}].playerId`);
      if (!current.entries.some((e) => e.playerId === pid))
        throw badRequest(`results[${i}] refers to someone who isn't in this game`);
      results.set(pid, r);
    }

    const entries = current.entries.map((e) => {
      const r = results.get(e.playerId);
      let cashOut;
      if (r && r.cashOut !== undefined && r.cashOut !== null && r.cashOut !== "") {
        cashOut = asMoney(r.cashOut, `cashOut for ${e.name}`);
      } else if (r && r.net !== undefined && r.net !== null && r.net !== "") {
        // net can legitimately be negative; the resulting cash-out cannot.
        const net = asMoney(r.net, `net for ${e.name}`, { min: -9_999_999 });
        cashOut = r2(e.buyIn + net);
        if (cashOut < 0)
          throw badRequest(`${e.name} can't lose more than they bought in for`, {
            buyIn: e.buyIn, net,
          });
      } else {
        cashOut = 0;
      }
      return { playerId: e.playerId, buyIn: e.buyIn, cashOut };
    });

    const summary = reconcile(entries);
    if (!summary.balanced && req.body?.allowUnbalanced !== true) {
      throw unprocessable(
        `Chips counted are ${Math.abs(summary.difference)} ${summary.difference > 0 ? "over" : "under"} the pot`,
        { ...summary, hint: "Recount, or resend with allowUnbalanced: true" }
      );
    }

    const game = await tx(async (client) => {
      const saved = await insertGame(client, {
        playedAt: current.startedAt,
        note: req.body?.note ?? null,
        entries,
      });
      await client.query("delete from active_game where id = true");
      return saved;
    });

    res.status(201).json({ ...game, reconciliation: summary });
  })
);
