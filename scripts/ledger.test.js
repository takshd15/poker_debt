/**
 * Unit tests for the ledger math. No database, no server — these exercise the
 * settlement algorithm directly, so they hold regardless of what's in the DB.
 *   node --test scripts/
 */
import test from "node:test";
import assert from "node:assert/strict";
import { settle, reconcile, r2, EPS } from "../src/ledger.js";

const P = (name, balance) => ({ playerId: name, name, balance });

/** Apply a settlement plan to the balances and return what's left. */
function applyPlan(balances, transfers) {
  const net = Object.fromEntries(balances.map((b) => [b.playerId, b.balance]));
  for (const t of transfers) {
    net[t.fromPlayerId] = r2(net[t.fromPlayerId] + t.amount);
    net[t.toPlayerId] = r2(net[t.toPlayerId] - t.amount);
  }
  return net;
}

test("nobody owes anything -> no transfers", () => {
  assert.deepEqual(settle([P("a", 0), P("b", 0)]), []);
});

test("the carry-over: an old debt is redirected to tonight's winner", () => {
  // Amit owed Me 500 last night. Tonight I lost 500 to Sana, so my net is zero.
  const plan = settle([P("Me", 0), P("Amit", -500), P("Sana", 500), P("Raj", 0)]);

  assert.equal(plan.length, 1, "should collapse to a single payment");
  assert.equal(plan[0].fromName, "Amit");
  assert.equal(plan[0].toName, "Sana");
  assert.equal(plan[0].amount, 500);
  assert.ok(
    !plan.some((t) => t.fromName === "Me" || t.toName === "Me"),
    "I should drop out of the chain entirely"
  );
});

test("a manually backfilled debt nets the same way", () => {
  // Recorded by hand: Dev owes Me 400. Then separately: I owe Raj 400.
  const plan = settle([P("Dev", -400), P("Me", 0), P("Raj", 400)]);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].fromName, "Dev");
  assert.equal(plan[0].toName, "Raj");
  assert.equal(plan[0].amount, 400);
});

test("never emits two payments that cancel each other out", () => {
  const plan = settle([P("a", -100), P("b", 0), P("c", 100)]);
  const pairs = plan.map((t) => [t.fromPlayerId, t.toPlayerId].join(">"));
  for (const t of plan) {
    assert.ok(
      !pairs.includes([t.toPlayerId, t.fromPlayerId].join(">")),
      "found a payment and its reverse"
    );
  }
});

test("settles everyone, in at most n-1 transfers", () => {
  const balances = [P("a", -750), P("b", -250), P("c", 300), P("d", 700)];
  const plan = settle(balances);
  const left = applyPlan(balances, plan);

  for (const [who, amt] of Object.entries(left))
    assert.ok(Math.abs(amt) < EPS, `${who} left holding ${amt}`);
  assert.ok(plan.length <= balances.length - 1, `${plan.length} transfers for 4 players`);
});

test("randomised: any zero-sum ledger settles completely", () => {
  for (let run = 0; run < 300; run++) {
    const n = 2 + Math.floor(Math.random() * 8);
    const balances = [];
    let running = 0;
    for (let i = 0; i < n - 1; i++) {
      const v = r2((Math.random() - 0.5) * 4000);
      running = r2(running + v);
      balances.push(P("p" + i, v));
    }
    balances.push(P("p" + (n - 1), r2(-running))); // force the ledger to sum to zero

    const plan = settle(balances);
    const left = applyPlan(balances, plan);

    for (const [who, amt] of Object.entries(left))
      assert.ok(Math.abs(amt) < EPS, `run ${run}: ${who} left holding ${amt}`);
    assert.ok(plan.every((t) => t.amount > 0), "every transfer must be positive");
    assert.ok(plan.length <= n - 1, `run ${run}: ${plan.length} transfers for ${n} players`);
  }
});

test("ignores sub-paise dust rather than emitting silly transfers", () => {
  assert.deepEqual(settle([P("a", 0.001), P("b", -0.001)]), []);
});

test("one big loser funds several winners", () => {
  const balances = [P("loser", -1000), P("a", 300), P("b", 300), P("c", 400)];
  const plan = settle(balances);
  assert.equal(plan.length, 3);
  assert.ok(plan.every((t) => t.fromName === "loser"));
  assert.equal(plan.reduce((s, t) => s + t.amount, 0), 1000);
  assert.ok(Object.values(applyPlan(balances, plan)).every((v) => Math.abs(v) < EPS));
});

test("several losers fund one big winner", () => {
  const balances = [P("winner", 1000), P("a", -300), P("b", -300), P("c", -400)];
  const plan = settle(balances);
  assert.equal(plan.length, 3);
  assert.ok(plan.every((t) => t.toName === "winner"));
  assert.ok(Object.values(applyPlan(balances, plan)).every((v) => Math.abs(v) < EPS));
});

test("moves the least cash possible", () => {
  // No plan can move less than the total owed to creditors.
  const balances = [P("a", -750), P("b", -250), P("c", 300), P("d", 700)];
  const plan = settle(balances);
  const moved = r2(plan.reduce((s, t) => s + t.amount, 0));
  const owed = r2(balances.filter((b) => b.balance > 0).reduce((s, b) => s + b.balance, 0));
  assert.equal(moved, owed);
});

test("never pays a player who owes, or bills a player who is owed", () => {
  const balances = [P("a", -500), P("b", -200), P("c", 350), P("d", 350)];
  const owes = new Set(balances.filter((b) => b.balance < 0).map((b) => b.playerId));
  const isOwed = new Set(balances.filter((b) => b.balance > 0).map((b) => b.playerId));
  for (const t of settle(balances)) {
    assert.ok(owes.has(t.fromPlayerId), `${t.fromName} doesn't owe anything`);
    assert.ok(isOwed.has(t.toPlayerId), `${t.toName} isn't owed anything`);
    assert.notEqual(t.fromPlayerId, t.toPlayerId, "self-transfer");
  }
});

test("settled players are left out of the plan entirely", () => {
  const plan = settle([P("a", -500), P("idle", 0), P("b", 500)]);
  assert.ok(!plan.some((t) => t.fromName === "idle" || t.toName === "idle"));
});

test("handles paise without leaving a remainder", () => {
  const balances = [P("a", -33.33), P("b", -33.33), P("c", 66.66)];
  const plan = settle(balances);
  assert.ok(Object.values(applyPlan(balances, plan)).every((v) => Math.abs(v) < EPS));
  assert.equal(r2(plan.reduce((s, t) => s + t.amount, 0)), 66.66);
});

test("handles large stakes without float drift", () => {
  const balances = [P("a", -1234567.89), P("b", 1234567.89)];
  const plan = settle(balances);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].amount, 1234567.89);
  assert.ok(Object.values(applyPlan(balances, plan)).every((v) => Math.abs(v) < EPS));
});

test("is deterministic — same ledger, same plan", () => {
  const balances = [P("a", -400), P("b", -400), P("c", 500), P("d", 300)];
  assert.deepEqual(settle(balances), settle(balances));
});

test("does not mutate the balances it was given", () => {
  const balances = [P("a", -500), P("b", 500)];
  const copy = JSON.parse(JSON.stringify(balances));
  settle(balances);
  assert.deepEqual(balances, copy);
});

test("ties between equal debtors still settle cleanly", () => {
  const balances = [P("a", -250), P("b", -250), P("c", 250), P("d", 250)];
  const plan = settle(balances);
  assert.equal(plan.length, 2, "equal pairs should match one-to-one");
  assert.ok(Object.values(applyPlan(balances, plan)).every((v) => Math.abs(v) < EPS));
});

test("a two-player game is a single transfer", () => {
  const plan = settle([P("a", -500), P("b", 500)]);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].amount, 500);
});

test("empty ledger settles trivially", () => {
  assert.deepEqual(settle([]), []);
});

test("randomised with paise: still exact, never over-pays", () => {
  for (let run = 0; run < 300; run++) {
    const n = 2 + Math.floor(Math.random() * 10);
    const balances = [];
    let running = 0;
    for (let i = 0; i < n - 1; i++) {
      const v = r2((Math.random() - 0.5) * 5000);
      running = r2(running + v);
      balances.push(P("p" + i, v));
    }
    balances.push(P("p" + (n - 1), r2(-running)));

    const plan = settle(balances);
    const left = applyPlan(balances, plan);
    const owed = r2(balances.filter((b) => b.balance > EPS).reduce((s, b) => s + b.balance, 0));
    const moved = r2(plan.reduce((s, t) => s + t.amount, 0));

    for (const [who, amt] of Object.entries(left))
      assert.ok(Math.abs(amt) < EPS, `run ${run}: ${who} left holding ${amt}`);
    assert.ok(Math.abs(moved - owed) < EPS, `run ${run}: moved ${moved}, owed ${owed}`);
    assert.ok(plan.every((t) => t.fromPlayerId !== t.toPlayerId), "self-transfer");
  }
});

test("reconcile: an empty game is trivially balanced", () => {
  const out = reconcile([]);
  assert.equal(out.balanced, true);
  assert.equal(out.totalBuyIn, 0);
});

test("reconcile: paise-level surplus is still caught", () => {
  const out = reconcile([
    { buyIn: 500, cashOut: 500.01 },
    { buyIn: 500, cashOut: 500 },
  ]);
  assert.equal(out.balanced, false);
  assert.equal(out.difference, 0.01);
});

test("reconcile: re-buys count toward the pot", () => {
  const out = reconcile([
    { buyIn: 1500, cashOut: 0 },     // bought in twice, busted
    { buyIn: 500, cashOut: 2000 },
  ]);
  assert.equal(out.balanced, true);
  assert.equal(out.totalBuyIn, 2000);
});

test("a game's nets always sum to zero, so the ledger stays balanced", () => {
  for (let run = 0; run < 200; run++) {
    const n = 2 + Math.floor(Math.random() * 6);
    const buyIns = Array.from({ length: n }, () => r2(Math.ceil(Math.random() * 10) * 100));
    const pot = r2(buyIns.reduce((a, b) => a + b, 0));

    // Split the pot into cash-outs that add back up to it exactly.
    const cuts = Array.from({ length: n - 1 }, () => Math.random()).sort((a, b) => a - b);
    const cashOuts = [];
    let prev = 0;
    for (const c of [...cuts, 1]) {
      cashOuts.push(r2(pot * (c - prev)));
      prev = c;
    }
    const drift = r2(pot - cashOuts.reduce((a, b) => a + b, 0));
    cashOuts[0] = r2(cashOuts[0] + drift); // absorb rounding into the first seat

    const entries = buyIns.map((buyIn, i) => ({ buyIn, cashOut: cashOuts[i] }));
    assert.equal(reconcile(entries).balanced, true, `run ${run}: pot didn't reconcile`);

    const nets = entries.map((e) => r2(e.cashOut - e.buyIn));
    assert.ok(Math.abs(r2(nets.reduce((a, b) => a + b, 0))) < EPS, `run ${run}: nets don't cancel`);
  }
});

test("reconcile spots chips that don't match the pot", () => {
  const short = reconcile([
    { buyIn: 500, cashOut: 400 },
    { buyIn: 500, cashOut: 500 },
  ]);
  assert.equal(short.balanced, false);
  assert.equal(short.difference, -100);
  assert.equal(short.totalBuyIn, 1000);

  const even = reconcile([
    { buyIn: 500, cashOut: 1000 },
    { buyIn: 500, cashOut: 0 },
  ]);
  assert.equal(even.balanced, true);
  assert.equal(even.difference, 0);
});

test("rounds to paise without float drift", () => {
  assert.equal(r2(0.1 + 0.2), 0.3);
  assert.equal(r2(1333.335), 1333.34);
});
