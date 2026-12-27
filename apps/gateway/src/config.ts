export interface GatewayConfig {
  port: number;
  aiServiceUrl: string;
  webOrigin: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  return {
    port,
    aiServiceUrl: (env.AI_SERVICE_URL ?? "http://localhost:8000").replace(/\/+$/, ""),
    webOrigin: env.WEB_ORIGIN ?? "http://localhost:3000",
  };
}
