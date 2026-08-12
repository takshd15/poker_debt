/** Shared game persistence: used by both the /games routes and "finish game". */
import { query } from "./db.js";
import { asUuid, asMoney, asArray, badRequest } from "./http.js";

export const GAME_SQL = `
  select g.id,
         g.played_at,
         g.note,
         coalesce(sum(e.buy_in), 0)   as total_buy_in,
         coalesce(sum(e.cash_out), 0) as total_cash_out,
         count(e.id)                  as player_count,
         coalesce(
           json_agg(
             json_build_object(
               'playerId', e.player_id,
               'name',     p.name,
               'buyIn',    e.buy_in,
               'cashOut',  e.cash_out,
               'net',      e.cash_out - e.buy_in
             ) order by (e.cash_out - e.buy_in) desc
           ) filter (where e.id is not null), '[]'
         ) as entries
    from games g
    left join game_entries e on e.game_id = g.id
    left join players p      on p.id = e.player_id
`;

export const shapeGame = (r) => ({
  id: r.id,
  playedAt: r.played_at,
  note: r.note,
  playerCount: Number(r.player_count),
  totalBuyIn: Number(r.total_buy_in),
  totalCashOut: Number(r.total_cash_out),
  entries: r.entries,
});

/** Validate an entry list and confirm every referenced player actually exists. */
export async function parseEntries(raw, runner = { query }) {
  const list = asArray(raw, "entries");
  if (list.length < 2) throw badRequest("A game needs at least 2 players");

  const entries = list.map((e, i) => ({
    playerId: asUuid(e?.playerId, `entries[${i}].playerId`),
    buyIn: asMoney(e?.buyIn, `entries[${i}].buyIn`),
    cashOut: asMoney(e?.cashOut ?? 0, `entries[${i}].cashOut`),
  }));

  const ids = entries.map((e) => e.playerId);
  if (new Set(ids).size !== ids.length)
    throw badRequest("The same player appears twice in this game");

  const { rows } = await runner.query("select id from players where id = any($1::uuid[])", [ids]);
  if (rows.length !== ids.length) {
    const known = new Set(rows.map((r) => r.id));
    throw badRequest("Unknown player id in entries", { unknown: ids.filter((i) => !known.has(i)) });
  }
  return entries;
}

/** Insert a finished game plus its entries. Must run inside a transaction. */
export async function insertGame(client, { playedAt = null, note = null, entries }) {
  const { rows } = await client.query(
    "insert into games (played_at, note) values (coalesce($1, now()), $2) returning id",
    [playedAt, note]
  );
  const gameId = rows[0].id;

  for (const e of entries) {
    await client.query(
      "insert into game_entries (game_id, player_id, buy_in, cash_out) values ($1, $2, $3, $4)",
      [gameId, e.playerId, e.buyIn, e.cashOut]
    );
  }

  const full = await client.query(`${GAME_SQL} where g.id = $1 group by g.id`, [gameId]);
  return shapeGame(full.rows[0]);
}
