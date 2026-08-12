import { Router } from "express";
import { query } from "../db.js";
import { readBalances, EPS } from "../ledger.js";
import { ah, asName, asUuid, asBool, notFound, conflict, badRequest } from "../http.js";

export const players = Router();

/** GET /api/players — roster with each player's net balance and games played. */
players.get(
  "/",
  ah(async (req, res) => {
    const includeArchived = req.query.includeArchived !== "false";
    const rows = await readBalances({ query });
    res.json(rows.filter((p) => includeArchived || !p.archived));
  })
);

/** POST /api/players { name } */
players.post(
  "/",
  ah(async (req, res) => {
    const name = asName(req.body?.name);

    // Reviving an archived player is friendlier than rejecting the name.
    const existing = await query(
      "select id, name, archived from players where lower(btrim(name)) = lower($1)",
      [name]
    );
    if (existing.rowCount) {
      const p = existing.rows[0];
      if (!p.archived) throw conflict(`${p.name} is already on the roster`, { playerId: p.id });
      const revived = await query(
        "update players set archived = false where id = $1 returning id, name, archived, created_at",
        [p.id]
      );
      return res.status(200).json({ ...revived.rows[0], revived: true });
    }

    const { rows } = await query(
      "insert into players (name) values ($1) returning id, name, archived, created_at",
      [name]
    );
    res.status(201).json(rows[0]);
  })
);

/** PATCH /api/players/:id { name?, archived? } */
players.patch(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");
    const sets = [];
    const vals = [];

    if (req.body?.name !== undefined) {
      const name = asName(req.body.name);
      const clash = await query(
        "select id from players where lower(btrim(name)) = lower($1) and id <> $2",
        [name, id]
      );
      if (clash.rowCount) throw conflict(`Another player is already called ${name}`);
      vals.push(name);
      sets.push(`name = $${vals.length}`);
    }
    if (req.body?.archived !== undefined) {
      vals.push(asBool(req.body.archived, "archived"));
      sets.push(`archived = $${vals.length}`);
    }
    if (!sets.length) throw badRequest("Nothing to update. Send name and/or archived.");

    vals.push(id);
    const { rows } = await query(
      `update players set ${sets.join(", ")} where id = $${vals.length}
       returning id, name, archived, created_at`,
      vals
    );
    if (!rows.length) throw notFound("No such player");
    res.json(rows[0]);
  })
);

/**
 * DELETE /api/players/:id
 * Refuses while money is outstanding. Players who appear in past games are
 * archived instead of deleted so history stays intact.
 */
players.delete(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");

    const found = await query("select id, name from players where id = $1", [id]);
    if (!found.rowCount) throw notFound("No such player");
    const player = found.rows[0];

    const balances = await readBalances({ query });
    const me = balances.find((b) => b.playerId === id);
    if (me && Math.abs(me.balance) > EPS) {
      throw conflict(
        `${player.name} still has an unsettled balance of ${me.balance}. Settle up first.`,
        { balance: me.balance }
      );
    }

    const used = await query(
      `select (select count(*) from game_entries where player_id = $1)                       as games,
              (select count(*) from payments where from_player = $1 or to_player = $1)       as payments,
              (select count(*) from adjustments where debtor_id = $1 or creditor_id = $1)    as adjustments`,
      [id]
    );
    const { games, payments: pays, adjustments: adjs } = used.rows[0];

    if (Number(games) > 0 || Number(pays) > 0 || Number(adjs) > 0) {
      await query("update players set archived = true where id = $1", [id]);
      return res.json({
        archived: true,
        deleted: false,
        message: `${player.name} appears in past games, so they were archived instead of deleted.`,
      });
    }

    await query("delete from players where id = $1", [id]);
    res.json({ archived: false, deleted: true });
  })
);
