import { Router } from "express";
import { query } from "../db.js";
import { ah, asUuid, asMoney, notFound, badRequest } from "../http.js";

export const payments = Router();

const PAYMENT_SQL = `
  select p.id, p.amount, p.paid_at, p.note,
         p.from_player as from_player_id, f.name as from_name,
         p.to_player   as to_player_id,   t.name as to_name
    from payments p
    join players f on f.id = p.from_player
    join players t on t.id = p.to_player
`;

const shape = (r) => ({
  id: r.id,
  fromPlayerId: r.from_player_id,
  fromName: r.from_name,
  toPlayerId: r.to_player_id,
  toName: r.to_name,
  amount: Number(r.amount),
  paidAt: r.paid_at,
  note: r.note,
});

/** GET /api/payments — newest first. */
payments.get(
  "/",
  ah(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const { rows } = await query(`${PAYMENT_SQL} order by p.paid_at desc limit $1`, [limit]);
    res.json(rows.map(shape));
  })
);

/**
 * POST /api/payments { fromPlayerId, toPlayerId, amount, note?, paidAt? }
 * Records cash actually changing hands, which settles part of the ledger.
 */
payments.post(
  "/",
  ah(async (req, res) => {
    const fromPlayerId = asUuid(req.body?.fromPlayerId, "fromPlayerId");
    const toPlayerId = asUuid(req.body?.toPlayerId, "toPlayerId");
    if (fromPlayerId === toPlayerId) throw badRequest("A player can't pay themselves");

    const amount = asMoney(req.body?.amount, "amount");
    if (amount <= 0) throw badRequest("amount must be greater than zero");

    const { rows: found } = await query("select id from players where id = any($1::uuid[])", [
      [fromPlayerId, toPlayerId],
    ]);
    if (found.length !== 2) throw badRequest("Unknown player id");

    const { rows } = await query(
      `insert into payments (from_player, to_player, amount, note, paid_at)
       values ($1, $2, $3, $4, coalesce($5, now())) returning id`,
      [fromPlayerId, toPlayerId, amount, req.body?.note ?? null, req.body?.paidAt ?? null]
    );

    const { rows: full } = await query(`${PAYMENT_SQL} where p.id = $1`, [rows[0].id]);
    res.status(201).json(shape(full[0]));
  })
);

/** DELETE /api/payments/:id — undo a payment logged by mistake. */
payments.delete(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");
    const { rowCount } = await query("delete from payments where id = $1", [id]);
    if (!rowCount) throw notFound("No such payment");
    res.json({ deleted: true, id });
  })
);
