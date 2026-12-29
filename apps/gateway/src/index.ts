import { createGateway } from "./app.js";
import { loadRootEnvFile } from "./env.js";

loadRootEnvFile();
const gateway = await createGateway();
const server = gateway.app.listen(gateway.config.port, () => {
  console.log(
    `vayuops gateway listening on :${gateway.config.port} (ai-service: ${gateway.config.aiServiceUrl})`,
  );
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[gateway] received ${signal}, shutting down`);
  server.close(() => {
    void gateway
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error("[gateway] error while closing database", error);
        process.exit(1);
      });
  });
  server.closeIdleConnections();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
