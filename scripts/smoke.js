/**
 * End-to-end check against a running server and the real database.
 *   npm start        (in one terminal)
 *   npm run smoke    (in another)
 *
 * Safe to run against a database with real data in it:
 *   - every player it creates is prefixed "ZZ " and deleted afterwards
 *   - it only ever deletes records it created itself
 *   - it refuses to run while a game is in progress, so it can't disturb a table
 *
 * Assertions are on per-player balances rather than the global settlement plan,
 * because settlement matches debtors to creditors across the whole ledger — with
 * real data present, test players legitimately get matched against real ones.
 * The settlement algorithm itself is covered by scripts/ledger.test.js.
 */
const BASE = process.env.BASE_URL || "http://localhost:3000";
const TAG = "ZZ ";

let passed = 0;
let failed = 0;
const created = { players: [], games: [], payments: [], adjustments: [] };

const ok = (label) => { passed++; console.log(`  \x1b[32mPASS\x1b[0m ${label}`); };
const no = (label, extra) => {
  failed++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${label}`);
  if (extra !== undefined) console.log("       " + JSON.stringify(extra));
};
const check = (cond, label, extra) => (cond ? ok(label) : no(label, extra));
const section = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

/** Balances keyed by name, for just our test players. */
async function ours() {
  const r = await api("GET", "/api/balances");
  return Object.fromEntries(
    r.body.balances.filter((b) => b.name.startsWith(TAG)).map((b) => [b.name.slice(3), b.balance])
  );
}

async function main() {
  section("Health");
  let r = await api("GET", "/api/health");
  check(r.status === 200 && r.body.ok, "GET /api/health reaches Postgres", r.body);

  r = await api("GET", "/api/active-game");
  if (r.body !== null) {
    console.log("\n  \x1b[33mA game is currently in progress — refusing to run.\x1b[0m");
    console.log("  Finish or cancel it first so this test can't disturb the table.");
    process.exit(2);
  }
  ok("no game in progress, safe to proceed");

  section("Players");
  const P = {};
  for (const who of ["Me", "Amit", "Raj", "Sana", "Dev"]) {
    const res = await api("POST", "/api/players", { name: TAG + who });
    if (res.status !== 201) return no(`create ${who}`, res.body);
    P[who] = res.body.id;
    created.players.push(res.body.id);
  }
  ok("created 5 test players");

  r = await api("POST", "/api/players", { name: TAG + "Amit" });
  check(r.status === 409, "duplicate name rejected with 409", r.body);

  r = await api("POST", "/api/players", { name: "   " });
  check(r.status === 400, "blank name rejected with 400", r.body);

  let bal = await ours();
  check(Object.values(bal).every((v) => v === 0), "new players start at zero", bal);

  section("Settings");
  r = await api("PUT", "/api/settings", { defaultBuyIn: 500 });
  check(r.status === 200 && r.body.defaultBuyIn === 500, "default buy-in saved", r.body);

  section("Night 1 — active game");
  r = await api("POST", "/api/active-game", {
    entries: Object.values(P).map((playerId) => ({ playerId, buyIn: 500 })),
  });
  check(r.status === 201 && r.body.totalBuyIn === 2500, "started game, pot = 2500", r.body);

  r = await api("POST", "/api/active-game", { entries: [] });
  check(r.status === 409 || r.status === 400, "cannot start a second game while one runs");

  r = await api("PATCH", "/api/active-game", { action: "rebuy", playerId: P.Amit, amount: 500 });
  check(r.status === 200 && r.body.totalBuyIn === 3000, "re-buy adds to the pot", r.body);

  r = await api("PATCH", "/api/active-game", { action: "setBuyIn", playerId: P.Amit, amount: 500 });
  check(r.status === 200 && r.body.totalBuyIn === 2500, "setBuyIn overwrites", r.body);

  r = await api("PATCH", "/api/active-game", { action: "removePlayer", playerId: P.Dev });
  check(r.status === 200 && r.body.entries.length === 4, "removePlayer works");

  r = await api("PATCH", "/api/active-game", { action: "addPlayer", playerId: P.Dev, amount: 500 });
  check(r.status === 200 && r.body.entries.length === 5, "late joiner re-added");

  section("Night 1 — finishing");
  r = await api("POST", "/api/active-game/finish", { results: [{ playerId: P.Me, cashOut: 9999 }] });
  check(r.status === 422, "unbalanced chip count rejected with 422", r.body?.error);
  check(r.body?.details?.difference !== undefined, "422 says how far off it is", r.body?.details);

  r = await api("POST", "/api/active-game/finish", {
    results: [
      { playerId: P.Me, cashOut: 1000 },
      { playerId: P.Amit, cashOut: 0 },
      { playerId: P.Raj, cashOut: 500 },
      { playerId: P.Sana, cashOut: 500 },
      { playerId: P.Dev, cashOut: 500 },
    ],
  });
  check(r.status === 201, "balanced game saved", r.body);
  if (r.body?.id) created.games.push(r.body.id);

  r = await api("GET", "/api/active-game");
  check(r.body === null, "active game cleared after finishing");

  bal = await ours();
  check(bal.Me === 500 && bal.Amit === -500, "Night 1: Amit owes 500, I'm owed 500", bal);

  section("Night 2 — Amit sits out, entered as win/loss");
  r = await api("POST", "/api/active-game", {
    entries: [P.Me, P.Raj, P.Sana].map((playerId) => ({ playerId, buyIn: 500 })),
  });
  check(r.status === 201, "second game started");

  r = await api("POST", "/api/active-game/finish", {
    results: [
      { playerId: P.Me, net: -500 },
      { playerId: P.Raj, net: 0 },
      { playerId: P.Sana, net: 500 },
    ],
  });
  check(r.status === 201, "net win/loss entry accepted", r.body?.error);
  if (r.body?.id) created.games.push(r.body.id);

  section("*** The carry-over ***");
  bal = await ours();
  console.log("   balances:", JSON.stringify(bal));
  check(bal.Me === 0, "I am square again (owed 500, then lost 500)");
  check(bal.Amit === -500, "Amit still owes 500 from last night");
  check(bal.Sana === 500, "Sana is owed 500 from tonight");

  r = await api("GET", "/api/balances");
  check(r.body.totals.sum === 0, "the whole ledger still sums to zero", r.body.totals);

  section("Backfilled history (manual debts)");
  r = await api("POST", "/api/adjustments", {
    debtorId: P.Dev, creditorId: P.Me, amount: 400, note: "night I missed",
  });
  check(r.status === 201, "recorded: Dev owes Me 400", r.body);
  if (r.body?.id) created.adjustments.push(r.body.id);

  bal = await ours();
  check(bal.Dev === -400 && bal.Me === 400, "manual debt moves both balances", bal);

  r = await api("POST", "/api/adjustments", {
    debtorId: P.Me, creditorId: P.Raj, amount: 400,
  });
  check(r.status === 201, "recorded: Me owes Raj 400");
  if (r.body?.id) created.adjustments.push(r.body.id);

  bal = await ours();
  check(bal.Me === 0, "backfilled debts net against each other through me", bal);
  check(bal.Dev === -400 && bal.Raj === 400, "Dev now effectively owes Raj", bal);

  r = await api("POST", "/api/adjustments", { debtorId: P.Me, creditorId: P.Me, amount: 50 });
  check(r.status === 400, "cannot owe yourself");

  r = await api("POST", "/api/adjustments", { debtorId: P.Me, creditorId: P.Raj, amount: -50 });
  check(r.status === 400, "negative debt rejected");

  r = await api("GET", "/api/adjustments");
  check(
    r.status === 200 && r.body.filter((a) => a.debtorName.startsWith(TAG)).length === 2,
    "GET /api/adjustments lists them"
  );

  r = await api("DELETE", `/api/adjustments/${created.adjustments[1]}`);
  check(r.status === 200, "adjustment deleted");
  created.adjustments.pop();
  bal = await ours();
  check(bal.Me === 400 && bal.Raj === 0, "deleting it reverts the balances", bal);

  section("Payments");
  r = await api("POST", "/api/payments", { fromPlayerId: P.Amit, toPlayerId: P.Amit, amount: 100 });
  check(r.status === 400, "self-payment rejected");

  r = await api("POST", "/api/payments", { fromPlayerId: P.Amit, toPlayerId: P.Sana, amount: -5 });
  check(r.status === 400, "negative amount rejected");

  r = await api("POST", "/api/payments", {
    fromPlayerId: P.Amit, toPlayerId: P.Sana, amount: 500, note: "smoke test",
  });
  check(r.status === 201, "payment recorded", r.body);
  if (r.body?.id) created.payments.push(r.body.id);

  bal = await ours();
  check(bal.Amit === 0 && bal.Sana === 0, "paying up squares them both off", bal);

  section("Settlement invariants (hold whatever else is in the ledger)");
  const before = await api("GET", "/api/balances");
  const plan = await api("GET", "/api/settlement");
  const net = Object.fromEntries(before.body.balances.map((b) => [b.playerId, b.balance]));
  for (const t of plan.body.transfers) {
    net[t.fromPlayerId] = Math.round((net[t.fromPlayerId] + t.amount) * 100) / 100;
    net[t.toPlayerId] = Math.round((net[t.toPlayerId] - t.amount) * 100) / 100;
  }
  check(
    Object.values(net).every((v) => Math.abs(v) < 0.005),
    "applying the plan zeroes every balance",
    Object.entries(net).filter(([, v]) => Math.abs(v) >= 0.005)
  );
  check(plan.body.transfers.every((t) => t.amount > 0), "every transfer is positive");
  check(
    plan.body.transfers.length <= before.body.balances.length - 1,
    `plan uses at most n-1 transfers (${plan.body.transfers.length} for ${before.body.balances.length})`
  );

  // The balance query lives in SQL, so it can drift from the JS math independently.
  // Throw randomised history at it and recompute the answer here to compare.
  section("Cross-checking the database's arithmetic");
  const names = Object.keys(P);
  const expect = { ...(await ours()) };
  const r2f = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  for (let round = 0; round < 6; round++) {
    const seats = names.slice().sort(() => Math.random() - 0.5)
      .slice(0, 2 + Math.floor(Math.random() * (names.length - 1)));

    const buyIns = seats.map(() => Math.ceil(Math.random() * 8) * 100);
    const pot = r2f(buyIns.reduce((a, b) => a + b, 0));

    const cuts = seats.slice(0, -1).map(() => Math.random()).sort((a, b) => a - b);
    const cashOuts = [];
    let prev = 0;
    for (const c of [...cuts, 1]) { cashOuts.push(r2f(pot * (c - prev))); prev = c; }
    cashOuts[0] = r2f(cashOuts[0] + r2f(pot - cashOuts.reduce((a, b) => a + b, 0)));

    const res = await api("POST", "/api/games", {
      entries: seats.map((s, i) => ({ playerId: P[s], buyIn: buyIns[i], cashOut: cashOuts[i] })),
    });
    if (res.status !== 201) { no(`random game ${round} rejected`, res.body); break; }
    created.games.push(res.body.id);
    seats.forEach((s, i) => { expect[s] = r2f(expect[s] + cashOuts[i] - buyIns[i]); });
  }
  ok("6 randomised games recorded");

  for (let round = 0; round < 4; round++) {
    const [a, b] = names.slice().sort(() => Math.random() - 0.5);
    const amount = r2f(Math.ceil(Math.random() * 400) + Math.round(Math.random() * 99) / 100);

    const pay = await api("POST", "/api/payments", { fromPlayerId: P[a], toPlayerId: P[b], amount });
    if (pay.status === 201) {
      created.payments.push(pay.body.id);
      expect[a] = r2f(expect[a] + amount);
      expect[b] = r2f(expect[b] - amount);
    }

    const adj = await api("POST", "/api/adjustments", {
      debtorId: P[b], creditorId: P[a], amount,
    });
    if (adj.status === 201) {
      created.adjustments.push(adj.body.id);
      expect[b] = r2f(expect[b] - amount);
      expect[a] = r2f(expect[a] + amount);
    }
  }
  ok("4 payments and 4 manual debts recorded, with paise");

  const actual = await ours();
  const mismatched = names.filter((n) => Math.abs(actual[n] - expect[n]) >= 0.005);
  check(
    mismatched.length === 0,
    "database balances match an independent recomputation",
    mismatched.map((n) => ({ player: n, db: actual[n], expected: expect[n] }))
  );

  r = await api("GET", "/api/balances");
  check(r.body.totals.sum === 0, "ledger still sums to zero after randomised history", r.body.totals);

  const plan2 = await api("GET", "/api/settlement");
  const net2 = Object.fromEntries(r.body.balances.map((b) => [b.playerId, b.balance]));
  for (const t of plan2.body.transfers) {
    net2[t.fromPlayerId] = r2f(net2[t.fromPlayerId] + t.amount);
    net2[t.toPlayerId] = r2f(net2[t.toPlayerId] - t.amount);
  }
  check(
    Object.values(net2).every((v) => Math.abs(v) < 0.005),
    "settlement still clears everyone after randomised history"
  );

  section("Guard rails");
  r = await api("GET", "/api/players");
  const me = r.body.find((p) => p.name === TAG + "Me");
  check(me.gamesPlayed >= 2, "games played counted", me);

  r = await api("POST", "/api/games", {
    entries: [
      { playerId: P.Me, buyIn: 500, cashOut: 1000 },
      { playerId: P.Raj, buyIn: 500, cashOut: 0 },
    ],
    playedAt: "2026-01-15T20:00:00.000Z",
  });
  check(r.status === 201, "back-dated game creation works", r.body?.error);
  const extraGame = r.body?.id;
  if (extraGame) created.games.push(extraGame);

  r = await api("DELETE", `/api/players/${P.Me}`);
  check(r.status === 409, "cannot delete a player who still owes/is owed", r.body?.error);

  r = await api("DELETE", `/api/games/${extraGame}`);
  check(r.status === 200, "game deleted");
  created.games = created.games.filter((g) => g !== extraGame);

  r = await api("GET", "/api/players/not-a-uuid");
  check(r.status === 404, "unknown route under /api returns JSON 404");

  r = await api("PATCH", `/api/players/${P.Raj}`, { name: TAG + "Rajesh" });
  check(r.status === 200 && r.body.name === TAG + "Rajesh", "rename works");

  section("State + export");
  r = await api("GET", "/api/state");
  check(
    r.status === 200 && ["players", "games", "payments", "adjustments", "settlement"]
      .every((k) => Array.isArray(r.body[k])),
    "GET /api/state returns the whole app state in one call",
    Object.keys(r.body ?? {})
  );

  r = await api("GET", "/api/export");
  check(r.status === 200 && Array.isArray(r.body.adjustments), "export includes adjustments");
  check(r.body.games.length >= 2, "export includes the games");
}

async function cleanup() {
  section("Cleanup");
  for (const id of created.adjustments) await api("DELETE", `/api/adjustments/${id}`);
  for (const id of created.payments) await api("DELETE", `/api/payments/${id}`);
  for (const id of created.games) await api("DELETE", `/api/games/${id}`);

  let removed = 0;
  for (const id of created.players) {
    const res = await api("DELETE", `/api/players/${id}`);
    if (res.status === 200 && res.body.deleted) removed++;
    else console.log(`  \x1b[33mleft behind\x1b[0m player ${id}: ${res.body?.error ?? "archived"}`);
  }
  console.log(
    `  removed ${removed}/${created.players.length} players, ${created.games.length} games, ` +
    `${created.payments.length} payments, ${created.adjustments.length} adjustments`
  );

  const left = await api("GET", "/api/players");
  const strays = (left.body ?? []).filter((p) => p.name.startsWith(TAG));
  check(strays.length === 0, "no test data left behind", strays.map((s) => s.name));
}

main()
  .catch((err) => { failed++; console.error("\nCrashed:", err.message); })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed:", e.message));
    console.log(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m`);
    process.exit(failed ? 1 : 0);
  });
