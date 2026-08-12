/**
 * The ledger core.
 *
 * Debts are never stored as "A owes B". Instead every player carries one net
 * number across all history, and the list of payments is derived fresh each
 * time it's asked for:
 *
 *   balance > 0  -> the group owes them that much
 *   balance < 0  -> they owe the group that much
 *
 * That's what makes debts carry across sessions automatically. If Amit owes you
 * 500 from last week and you lose 500 to Sana tonight, your net returns to zero
 * and the derived plan simply says "Amit pays Sana 500" — you drop out of the
 * chain entirely, and nobody makes two payments that cancel out.
 */

export const EPS = 0.005;
export const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

const BALANCE_SQL = `
  select p.id,
         p.name,
         p.archived,
         coalesce(g.net, 0) + coalesce(t.net, 0) + coalesce(a.net, 0) as balance,
         coalesce(g.games, 0)                                         as games_played
    from players p
    left join (
      select player_id, sum(cash_out - buy_in) as net, count(*) as games
        from game_entries
       group by player_id
    ) g on g.player_id = p.id
    left join (
      select player_id, sum(delta) as net from (
        select from_player as player_id,  amount as delta from payments
        union all
        select to_player   as player_id, -amount as delta from payments
      ) moves
      group by player_id
    ) t on t.player_id = p.id
    left join (
      select player_id, sum(delta) as net from (
        select debtor_id   as player_id, -amount as delta from adjustments
        union all
        select creditor_id as player_id,  amount as delta from adjustments
      ) moves
      group by player_id
    ) a on a.player_id = p.id
   order by balance desc, p.name asc
`;

/** Current net position of every player, straight from the database. */
export async function readBalances(runner) {
  const { rows } = await runner.query(BALANCE_SQL);
  return rows.map((r) => ({
    playerId: r.id,
    name: r.name,
    archived: r.archived,
    balance: r2(Number(r.balance) || 0),
    gamesPlayed: Number(r.games_played) || 0,
  }));
}

/**
 * Greedy minimum-cash-flow settlement: repeatedly match the biggest debtor
 * against the biggest creditor. Produces at most (n - 1) transfers and never
 * emits a pair of payments that cancel each other out.
 */
export function settle(balances) {
  const debtors = [];
  const creditors = [];

  for (const b of balances) {
    if (b.balance < -EPS) debtors.push({ ...b, amt: -b.balance });
    else if (b.balance > EPS) creditors.push({ ...b, amt: b.balance });
  }

  debtors.sort((a, b) => b.amt - a.amt);
  creditors.sort((a, b) => b.amt - a.amt);

  const transfers = [];
  let i = 0;
  let j = 0;

  while (i < debtors.length && j < creditors.length) {
    const amount = Math.min(debtors[i].amt, creditors[j].amt);
    if (amount > EPS) {
      transfers.push({
        fromPlayerId: debtors[i].playerId,
        fromName: debtors[i].name,
        toPlayerId: creditors[j].playerId,
        toName: creditors[j].name,
        amount: r2(amount),
      });
    }
    debtors[i].amt -= amount;
    creditors[j].amt -= amount;
    if (debtors[i].amt <= EPS) i++;
    if (creditors[j].amt <= EPS) j++;
  }

  return transfers;
}

/**
 * A game only makes sense if the chips leaving the table equal the money that
 * went onto it. Returns the shortfall/surplus so callers can report it.
 */
export function reconcile(entries) {
  const totalBuyIn = r2(entries.reduce((sum, e) => sum + e.buyIn, 0));
  const totalCashOut = r2(entries.reduce((sum, e) => sum + e.cashOut, 0));
  const difference = r2(totalCashOut - totalBuyIn);
  return { totalBuyIn, totalCashOut, difference, balanced: Math.abs(difference) < EPS };
}
