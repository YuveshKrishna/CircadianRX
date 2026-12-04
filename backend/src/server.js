import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import express from "express";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });

const app = express();
app.get("/api/health", (_request, response) => {
  response.json({ status: "ok" });
});

const port = Number(process.env.PORT || 3001);
app.listen(port, "127.0.0.1", () => {
  console.log(`CircadianRx backend listening at http://127.0.0.1:${port}/api/health`);
});
