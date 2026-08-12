import express from "express";
import cors from "cors";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { query } from "./db.js";
import { HttpError, ah } from "./http.js";
import { players } from "./routes/players.js";
import { games } from "./routes/games.js";
import { activeGame } from "./routes/activeGame.js";
import { payments } from "./routes/payments.js";
import { adjustments } from "./routes/adjustments.js";
import { ledger } from "./routes/ledger.js";
import { state } from "./routes/state.js";

const here = dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: "2mb" }));

  app.get(
    "/api/health",
    ah(async (_req, res) => {
      const { rows } = await query("select now() as now");
      res.json({ ok: true, database: "connected", time: rows[0].now });
    })
  );

  app.use("/api/players", players);
  app.use("/api/games", games);
  app.use("/api/active-game", activeGame);
  app.use("/api/payments", payments);
  app.use("/api/adjustments", adjustments);
  app.use("/api", ledger); // /api/balances, /api/settlement
  app.use("/api", state); // /api/state, /api/settings, /api/export, /api/import

  app.use(express.static(join(here, "..", "public")));

  app.use("/api", (_req, res) => res.status(404).json({ error: "No such endpoint" }));

  // Central error handler. Postgres constraint violations get translated into
  // something a human can act on rather than a 500.
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    if (err?.code === "23505") return res.status(409).json({ error: "That already exists" });
    if (err?.code === "23503") return res.status(400).json({ error: "Referenced record does not exist" });
    if (err?.code === "23514") return res.status(400).json({ error: "A value failed a database constraint" });
    if (err?.code === "22P02") return res.status(400).json({ error: "Malformed id or number" });
    if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON body" });

    console.error("Unhandled error:", err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
