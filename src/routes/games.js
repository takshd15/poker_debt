import { Router } from "express";
import { query, tx } from "../db.js";
import { reconcile } from "../ledger.js";
import { GAME_SQL, shapeGame, parseEntries, insertGame } from "../gameStore.js";
import { ah, asUuid, notFound, unprocessable } from "../http.js";

export const games = Router();

/** GET /api/games — newest first. */
games.get(
  "/",
  ah(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const { rows } = await query(
      `${GAME_SQL} group by g.id order by g.played_at desc limit $1`,
      [limit]
    );
    res.json(rows.map(shapeGame));
  })
);

/** GET /api/games/:id */
games.get(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");
    const { rows } = await query(`${GAME_SQL} where g.id = $1 group by g.id`, [id]);
    if (!rows.length) throw notFound("No such game");
    res.json(shapeGame(rows[0]));
  })
);

/**
 * POST /api/games
 * { entries:[{ playerId, buyIn, cashOut }], playedAt?, note?, allowUnbalanced? }
 *
 * Rejects a game whose cash-outs don't match its buy-ins — that would leave
 * money floating in the ledger forever. Send allowUnbalanced to override.
 */
games.post(
  "/",
  ah(async (req, res) => {
    const entries = await parseEntries(req.body?.entries);
    const summary = reconcile(entries);

    if (!summary.balanced && req.body?.allowUnbalanced !== true) {
      throw unprocessable(
        `Cash-outs are ${Math.abs(summary.difference)} ${summary.difference > 0 ? "over" : "under"} the total buy-ins`,
        { ...summary, hint: "Fix the numbers, or resend with allowUnbalanced: true" }
      );
    }

    const game = await tx((client) =>
      insertGame(client, {
        playedAt: req.body?.playedAt ?? null,
        note: req.body?.note ?? null,
        entries,
      })
    );

    res.status(201).json({ ...game, reconciliation: summary });
  })
);

/** PATCH /api/games/:id — fix a mis-typed result. Replaces the entry list. */
games.patch(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");
    const exists = await query("select id from games where id = $1", [id]);
    if (!exists.rowCount) throw notFound("No such game");

    const entries = req.body?.entries ? await parseEntries(req.body.entries) : null;
    if (entries) {
      const summary = reconcile(entries);
      if (!summary.balanced && req.body?.allowUnbalanced !== true)
        throw unprocessable("Cash-outs don't match buy-ins", summary);
    }

    const game = await tx(async (client) => {
      if (req.body?.note !== undefined)
        await client.query("update games set note = $1 where id = $2", [req.body.note, id]);
      if (req.body?.playedAt !== undefined)
        await client.query("update games set played_at = $1 where id = $2", [req.body.playedAt, id]);
      if (entries) {
        await client.query("delete from game_entries where game_id = $1", [id]);
        for (const e of entries) {
          await client.query(
            "insert into game_entries (game_id, player_id, buy_in, cash_out) values ($1,$2,$3,$4)",
            [id, e.playerId, e.buyIn, e.cashOut]
          );
        }
      }
      const full = await client.query(`${GAME_SQL} where g.id = $1 group by g.id`, [id]);
      return shapeGame(full.rows[0]);
    });

    res.json(game);
  })
);

/** DELETE /api/games/:id — entries cascade, so balances recompute automatically. */
games.delete(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");
    const { rowCount } = await query("delete from games where id = $1", [id]);
    if (!rowCount) throw notFound("No such game");
    res.json({ deleted: true, id });
  })
);
