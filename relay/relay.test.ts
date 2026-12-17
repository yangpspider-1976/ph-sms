import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { analyzeMessage } from "@/server/domain/segments";
import { startFakeSmsc } from "./fake-smsc.ts";
import type { FakeSmsc } from "./fake-smsc.ts";
import { Relay } from "./relay.ts";
import { combine } from "./store.ts";
import { isGsm, parseReceipt, parseSmBody, smBody, splitMessage } from "./smpp.ts";

const TOKEN = "t".repeat(40);
const SECRET = "s".repeat(40);

describe("splitting matches the platform's segment count", () => {
  const samples = [
    "Your order is ready.",
    "a".repeat(160),
    "a".repeat(161),
    "a".repeat(306),
    "a".repeat(307),
    "Price: €5 {promo} [today]".repeat(8),
    "€".repeat(80),
    "a".repeat(152) + "€" + "b".repeat(10),
    "Sale: ₱100 off today",
    "₱".repeat(70),
    "₱".repeat(71),
    "안녕하세요 ".repeat(30),
    "x".repeat(66) + "😀" + "y".repeat(10),
    "Ñandú, ¿qué tal? Ümlaut çà",
  ];
  for (const text of samples) {
    it(`${JSON.stringify(text.slice(0, 24))}… (${[...text].length} chars)`, () => {
      const parts = splitMessage(text, "gsm", 7);
      expect(parts.length).toBe(analyzeMessage(text).segments);
      expect(isGsm(text)).toBe(analyzeMessage(text).encoding === "GSM7");
      for (const p of parts) expect(p.shortMessage.length).toBeLessThanOrEqual(160);
    });
  }

  it("encodes GSM text as unpacked GSM 03.38, with escapes for the extension table", () => {
    const [part] = splitMessage("@$_€", "gsm", 0);
    expect([...part!.shortMessage]).toEqual([0x00, 0x02, 0x11, 0x1b, 0x65]);
    expect(part!.dataCoding).toBe(0);
  });

  it("encodes Unicode as UTF-16 big-endian with data_coding 8", () => {
    const [part] = splitMessage("₱1", "gsm", 0);
    expect(part!.dataCoding).toBe(8);
    expect([...part!.shortMessage]).toEqual([0x20, 0xb1, 0x00, 0x31]);
  });

  it("numbers long-message parts behind a concatenation header", () => {
    const parts = splitMessage("a".repeat(200), "gsm", 0x2a);
    expect(parts.map((p) => p.esmClass)).toEqual([0x40, 0x40]);
    expect([...parts[1]!.shortMessage.subarray(0, 6)]).toEqual([0x05, 0x00, 0x03, 0x2a, 2, 2]);
  });
});

describe("receipts", () => {
  it("reads Bliply's receipt format", () => {
    const text =
      "id:550e8400-e29b-41d4-a716-446655440000 sub:001 dlvrd:000 submit date:2612141000 done date:2612141001 stat:REJECTD err:007 text:Your OTP is 123456";
    const sm = parseSmBody(smBody({
      sourceAddr: "639171234567", sourceTon: 1, sourceNpi: 1, destinationAddr: "X", destTon: 5, destNpi: 0,
      esmClass: 0x04, registeredDelivery: 0, dataCoding: 0, shortMessage: Buffer.from(text, "latin1"),
    }));
    expect(parseReceipt(sm)).toEqual({
      messageId: "550e8400-e29b-41d4-a716-446655440000", stat: "REJECTD", err: "007", doneDate: "2612141001",
    });
  });

  it("combines a long message's parts: worst result wins, but a half-delivered one is never a refusal", () => {
    const d = { stat: "DELIVRD", err: "000", doneDate: "2612141001" };
    expect(combine([d, d]).stat).toBe("DELIVRD");
    expect(combine([d, { stat: "EXPIRED", err: "001", doneDate: "2612141030" }])).toMatchObject({ stat: "EXPIRED" });
    expect(combine([{ stat: "REJECTD", err: "007", doneDate: "1" }, { stat: "REJECTD", err: "007", doneDate: "1" }]).stat).toBe("REJECTD");
    expect(combine([d, { stat: "REJECTD", err: "031", doneDate: "1" }])).toMatchObject({ stat: "UNDELIV", err: "031" });
  });
});

describe("relay against a fake SMSC", () => {
  let smsc: FakeSmsc;
  let relay: Relay;
  let base: string;
  let dir: string;
  let platform: http.Server;
  let received: Array<{ body: string; headers: http.IncomingHttpHeaders }> = [];
  let platformStatus = 200;

  beforeAll(async () => {
    platform = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ body, headers: req.headers });
        res.writeHead(platformStatus).end();
      });
    });
    await new Promise<void>((r) => platform.listen(0, "127.0.0.1", r));
  });
  afterAll(() => new Promise<void>((r) => platform.close(() => r())));

  beforeEach(async () => {
    received = [];
    platformStatus = 200;
    dir = mkdtempSync(join(tmpdir(), "relay-test-"));
    smsc = await startFakeSmsc({ systemId: "acct", password: "pw" });
    const platformPort = (platform.address() as { port: number }).port;
    relay = new Relay({
      smpp: {
        host: "127.0.0.1", port: smsc.port, systemId: "acct", password: "pw",
        enquireLinkMs: 200, responseTimeoutMs: 400, window: 5, tps: 200,
        sourceTon: 5, sourceNpi: 0, destTon: 1, destNpi: 1, charset: "gsm",
      },
      apiToken: TOKEN,
      deliveryUrl: `http://127.0.0.1:${platformPort}/api/webhooks/sms`,
      signingSecret: SECRET,
      dataPath: join(dir, "relay.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    const { port } = await relay.start();
    base = `http://127.0.0.1:${port}`;
    await until(() => relay.session.bound);
  });

  afterEach(async () => {
    await relay.stop();
    await smsc.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const send = (key: string, to: string, text = "Your order is ready.", token = TOKEN) =>
    fetch(`${base}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ key, to, from: "SHOPNAME", text }),
    });

  it("refuses a caller without the token", async () => {
    expect((await send("k0", "+639171230000", "hi", "wrong")).status).toBe(401);
  });

  it("sends, then forwards the signed delivery receipt", async () => {
    const res = await (await send("k1", "+639171230000")).json();
    expect(res).toMatchObject({ outcome: "ACCEPTED", parts: 1 });
    expect(smsc.submitted[0]).toMatchObject({ destinationAddr: "639171230000", sourceAddr: "SHOPNAME", registeredDelivery: 1 });

    await until(() => received.length === 1);
    const { body, headers } = received[0]!;
    expect(JSON.parse(body)).toMatchObject({ reference: res.reference, stat: "DELIVRD", err: "000" });
    const expected = createHmac("sha256", SECRET).update(`${headers["x-relay-timestamp"]}.${body}`).digest("hex");
    expect(headers["x-relay-signature"]).toBe(`sha256=${expected}`);
    expect(relay.store.pendingEvents()).toBe(0);
  });

  it("answers the same key twice without sending twice", async () => {
    const first = await (await send("k2", "+639171230000")).json();
    const second = await (await send("k2", "+639171230000")).json();
    expect(second).toMatchObject({ outcome: "ACCEPTED", reference: first.reference });
    expect(smsc.submitted).toHaveLength(1);
    const lookup = await (await fetch(`${base}/messages/k2`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    expect(lookup).toEqual({ outcome: "ACCEPTED", reference: first.reference });
  });

  it("reports a refusal with its SMPP status", async () => {
    const res = await (await send("k3", "+639171230001")).json();
    expect(res).toMatchObject({ outcome: "REJECTED", commandStatus: 0x0b, retryable: false });
  });

  it("reports UNKNOWN when the SMSC never answers, and never resends it", async () => {
    const res = await (await send("k4", "+639171230002")).json();
    expect(res).toMatchObject({ outcome: "UNKNOWN", code: "NO_RESPONSE" });
    const again = await (await send("k4", "+639171230002")).json();
    expect(again).toMatchObject({ outcome: "UNKNOWN", code: "KEY_UNRESOLVED" });
  });

  it("backs off and retries a throttled part", async () => {
    const res = await (await send("k5", "+639171230058")).json();
    expect(res).toMatchObject({ outcome: "ACCEPTED" });
    expect(smsc.submitted).toHaveLength(1);
  });

  it("sends a long message in parts and reports it once", async () => {
    const res = await (await send("k6", "+639171230000", "a".repeat(400))).json();
    expect(res).toMatchObject({ outcome: "ACCEPTED", parts: 3 });
    await until(() => received.length === 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!.body)).toMatchObject({ reference: res.reference, stat: "DELIVRD" });
  });

  it("passes on a refusal after acceptance, with Bliply's error code", async () => {
    await send("k7", "+639171230007");
    await until(() => received.length === 1);
    expect(JSON.parse(received[0]!.body)).toMatchObject({ stat: "REJECTD", err: "007" });
  });

  it("keeps a receipt until the platform accepts it", async () => {
    platformStatus = 503;
    await send("k8", "+639171230000");
    await until(() => received.length === 1);
    expect(relay.store.pendingEvents()).toBe(1);
    platformStatus = 200;
    await until(() => received.length === 2, 5_000);
    await until(() => relay.store.pendingEvents() === 0);
  });

  it("says plainly when it is not connected, so the platform may retry safely", async () => {
    await smsc.close();
    await until(() => !relay.session.bound);
    const res = await (await send("k9", "+639171230000")).json();
    expect(res).toMatchObject({ outcome: "REJECTED", code: "NOT_BOUND", retryable: true });
  });

  it("rebinds after the connection drops", async () => {
    smsc.dropConnections();
    await until(() => !relay.session.bound);
    await until(() => relay.session.bound, 5_000);
    const res = await (await send("k10", "+639171230000")).json();
    expect(res).toMatchObject({ outcome: "ACCEPTED" });
  });

  it("reports health without secrets", async () => {
    const health = await (await fetch(`${base}/health`)).json();
    expect(health).toMatchObject({ ok: true, bound: true, receiptsWaiting: 0 });
  });
});

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}
