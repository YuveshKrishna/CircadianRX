import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });
// .env.example ships with blank values. A blank credential would hide the SDK's other sign-in methods.
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE"]) {
  if (!process.env[name]?.trim()) delete process.env[name];
}

let config, service;
try {
  config = loadConfig();
  service = createApp(config);
} catch (error) {
  console.error("CircadianRx could not start: " + error.message);
  process.exit(1);
}

const server = service.app.listen(config.port, config.host, error => {
  if (error) {
    console.error(`CircadianRx could not listen on ${config.host}:${config.port}: ${error.code}`);
    process.exit(1);
  }
  const { port } = server.address();
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  console.log(`CircadianRx backend listening at http://${host}:${port}/api/health`);
  console.log(`Open http://${host}:${port}/ for the app. Planner: ${service.provider.name}${service.provider.model ? " (" + service.provider.model + ")" : ", no Claude credentials configured"}.`);
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), 5000).unref();
  await service.close();
  server.close(() => process.exit(0));
  server.closeAllConnections();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
