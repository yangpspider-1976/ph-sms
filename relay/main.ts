import { readFileSync } from "node:fs";
import { Relay } from "./relay.ts";
import type { RelayConfig } from "./relay.ts";

/**
 * Starts the relay from environment variables. See relay/relay.env.example and
 * docs/SMPP-RELAY.md. Run with `node relay/main.ts` (Node 24).
 *
 * An optional env file is read first, without overriding variables the
 * service manager already set, so the systemd unit can point at one file.
 */

const envFile = process.env.RELAY_ENV_FILE;
if (envFile) {
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match && process.env[match[1]!] === undefined) {
      process.env[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
    }
  }
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`[relay] ${name} must be set`);
    process.exit(1);
  }
  return value;
}

function number(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    console.error(`[relay] ${name} must be a number`);
    process.exit(1);
  }
  return value;
}

const charset = (process.env.SMPP_GSM_CHARSET?.trim() || "gsm") as "gsm" | "ascii";
if (charset !== "gsm" && charset !== "ascii") {
  console.error('[relay] SMPP_GSM_CHARSET must be "gsm" or "ascii"');
  process.exit(1);
}

const config: RelayConfig = {
  smpp: {
    host: required("SMPP_HOST"),
    port: number("SMPP_PORT", 2775),
    systemId: required("SMPP_SYSTEM_ID"),
    password: required("SMPP_PASSWORD"),
    systemType: process.env.SMPP_SYSTEM_TYPE?.trim() ?? "",
    enquireLinkMs: number("SMPP_ENQUIRE_LINK_MS", 15_000),
    responseTimeoutMs: number("SMPP_RESPONSE_TIMEOUT_MS", 20_000),
    window: number("SMPP_WINDOW", 5),
    tps: number("SMPP_TPS", 10),
    sourceAddr: process.env.SMPP_SOURCE_ADDR?.trim() || undefined,
    sourceTon: number("SMPP_SOURCE_TON", 5),
    sourceNpi: number("SMPP_SOURCE_NPI", 0),
    destTon: number("SMPP_DEST_TON", 1),
    destNpi: number("SMPP_DEST_NPI", 1),
    charset,
  },
  apiToken: required("RELAY_API_TOKEN"),
  deliveryUrl: required("RELAY_DELIVERY_URL"),
  signingSecret: required("RELAY_SIGNING_SECRET"),
  dataPath: process.env.RELAY_DATA_PATH?.trim() || "./data/relay.sqlite",
  // Behind Caddy on the same host by default: only HTTPS is exposed.
  listenHost: process.env.RELAY_LISTEN_HOST?.trim() || "127.0.0.1",
  listenPort: number("RELAY_LISTEN_PORT", 8080),
  log: (line) => console.log(`${new Date().toISOString()} ${line}`),
};

if (config.apiToken.length < 32 || config.signingSecret.length < 32) {
  console.error("[relay] RELAY_API_TOKEN and RELAY_SIGNING_SECRET must each be at least 32 characters");
  process.exit(1);
}

const relay = new Relay(config);
const { port } = await relay.start();
config.log!(`[relay] listening on ${config.listenHost}:${port}, connecting to ${config.smpp.host}:${config.smpp.port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    config.log!(`[relay] ${signal}: unbinding and stopping`);
    void relay.stop().then(() => process.exit(0));
  });
}
