import { Router } from "express";
import { query } from "../db.js";
import { readBalances, settle, EPS, r2 } from "../ledger.js";
import { ah } from "../http.js";

export const ledger = Router();

/**
 * GET /api/balances
 * Everyone's net position across all history. Positive means the group owes
 * them; negative means they owe. These always sum to zero.
 */
ledger.get(
  "/balances",
  ah(async (req, res) => {
    const rows = await readBalances({ query });
    const visible = req.query.includeSettled === "false"
      ? rows.filter((r) => Math.abs(r.balance) > EPS)
      : rows;

    res.json({
      balances: visible,
      totals: {
        owed: r2(rows.filter((r) => r.balance > 0).reduce((s, r) => s + r.balance, 0)),
        sum: r2(rows.reduce((s, r) => s + r.balance, 0)), // sanity check: should be 0
      },
    });
  })
);

/**
 * GET /api/settlement
 * The minimum set of payments that clears every debt. Derived live from the
 * balances above, which is why a debt owed to you from a previous night is
 * automatically redirected to whoever you owe now.
 */
ledger.get(
  "/settlement",
  ah(async (_req, res) => {
    const balances = await readBalances({ query });
    const transfers = settle(balances);
    res.json({
      transfers,
      transferCount: transfers.length,
      totalMoving: r2(transfers.reduce((s, t) => s + t.amount, 0)),
      settled: transfers.length === 0,
    });
  })
);
