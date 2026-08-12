/**
 * Manually recorded debts — history entered by hand rather than played through
 * the app. A night you missed, a game someone else hosted, an old IOU.
 *
 * An adjustment is the mirror image of a payment: it says the debtor owes the
 * creditor. Once recorded it feeds the same net balances as everything else, so
 * a backfilled debt gets netted and redirected exactly like a fresh one.
 */
import { Router } from "express";
import { query } from "../db.js";
import { ah, asUuid, asMoney, notFound, badRequest } from "../http.js";

export const adjustments = Router();

const ADJUSTMENT_SQL = `
  select a.id, a.amount, a.occurred_at, a.note,
         a.debtor_id,   d.name as debtor_name,
         a.creditor_id, c.name as creditor_name
    from adjustments a
    join players d on d.id = a.debtor_id
    join players c on c.id = a.creditor_id
`;

const shape = (r) => ({
  id: r.id,
  debtorId: r.debtor_id,
  debtorName: r.debtor_name,
  creditorId: r.creditor_id,
  creditorName: r.creditor_name,
  amount: Number(r.amount),
  occurredAt: r.occurred_at,
  note: r.note,
});

/** GET /api/adjustments — most recent first. */
adjustments.get(
  "/",
  ah(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const { rows } = await query(`${ADJUSTMENT_SQL} order by a.occurred_at desc limit $1`, [limit]);
    res.json(rows.map(shape));
  })
);

/**
 * POST /api/adjustments
 * { debtorId, creditorId, amount, note?, occurredAt? }
 * Reads as "debtor owes creditor <amount>".
 */
adjustments.post(
  "/",
  ah(async (req, res) => {
    const debtorId = asUuid(req.body?.debtorId, "debtorId");
    const creditorId = asUuid(req.body?.creditorId, "creditorId");
    if (debtorId === creditorId) throw badRequest("A player can't owe themselves");

    const amount = asMoney(req.body?.amount, "amount");
    if (amount <= 0) throw badRequest("amount must be greater than zero");

    const { rows: found } = await query("select id from players where id = any($1::uuid[])", [
      [debtorId, creditorId],
    ]);
    if (found.length !== 2) throw badRequest("Unknown player id");

    const { rows } = await query(
      `insert into adjustments (debtor_id, creditor_id, amount, note, occurred_at)
       values ($1, $2, $3, $4, coalesce($5, now())) returning id`,
      [debtorId, creditorId, amount, req.body?.note ?? null, req.body?.occurredAt ?? null]
    );

    const { rows: full } = await query(`${ADJUSTMENT_SQL} where a.id = $1`, [rows[0].id]);
    res.status(201).json(shape(full[0]));
  })
);

/** DELETE /api/adjustments/:id */
adjustments.delete(
  "/:id",
  ah(async (req, res) => {
    const id = asUuid(req.params.id, "id");
    const { rowCount } = await query("delete from adjustments where id = $1", [id]);
    if (!rowCount) throw notFound("No such adjustment");
    res.json({ deleted: true, id });
  })
);
