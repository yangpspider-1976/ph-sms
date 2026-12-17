import { randomUUID } from "node:crypto";
import net from "node:net";
import { CMD, PduReader, STATUS, TLV, cstring, encodePdu, parseSmBody, smBody } from "./smpp.ts";
import type { SmFields } from "./smpp.ts";

/**
 * A stand-in for Bliply's SMSC, for tests and for a dry run of the relay on a
 * laptop (`node relay/fake-smsc.ts`). It answers the way Bliply's written
 * answers of 14 December 2026 say their SMSC does: UUID message ids, receipts
 * as deliver_sm with esm_class 0x04 and both TLVs.
 *
 * What happens to a message depends on the last four digits of the number:
 *   0001  refused: invalid destination (ESME_RINVDSTADR)
 *   0002  no answer at all (the relay must report UNKNOWN)
 *   0004  accepted, then UNDELIV
 *   0007  accepted, then REJECTD err 007 (our balance ran out)
 *   0013  accepted, then REJECTD err 013 (blacklisted number)
 *   0058  throttled once, then accepted and delivered
 *   0099  accepted, no receipt ever
 *   other accepted, then DELIVRD
 */

export type FakeSmsc = {
  port: number;
  submitted: Array<SmFields & { messageId: string }>;
  /** Drops every connection, as a network fault would. */
  dropConnections(): void;
  close(): Promise<void>;
};

export async function startFakeSmsc(options: { systemId: string; password: string; receiptDelayMs?: number; port?: number }): Promise<FakeSmsc> {
  const submitted: FakeSmsc["submitted"] = [];
  const sockets = new Set<net.Socket>();
  const throttled = new Set<string>();
  let sequence = 0;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const reader = new PduReader();
    let bound = false;

    socket.on("data", (chunk: Buffer) => {
      for (const pdu of reader.push(chunk)) {
        const reply = (commandId: number, body: Buffer = Buffer.alloc(0), status = 0) =>
          socket.write(encodePdu(commandId, pdu.sequence, body, status));

        switch (pdu.commandId) {
          case CMD.bind_transceiver: {
            const fields = pdu.body.toString("latin1").split("\0");
            const ok = fields[0] === options.systemId && fields[1] === options.password;
            bound = ok;
            reply(CMD.bind_transceiver_resp, cstring("FAKE", 16), ok ? 0 : STATUS.ESME_RINVPASWD);
            break;
          }
          case CMD.enquire_link:
            reply(CMD.enquire_link_resp);
            break;
          case CMD.unbind:
            reply(CMD.unbind_resp);
            socket.end();
            break;
          case CMD.submit_sm: {
            if (!bound) {
              reply(CMD.submit_sm_resp, Buffer.alloc(0), STATUS.ESME_RINVBNDSTS);
              break;
            }
            const sm = parseSmBody(pdu.body);
            const ending = sm.destinationAddr.slice(-4);
            if (ending === "0002") break; // never answered
            if (ending === "0001") {
              reply(CMD.submit_sm_resp, Buffer.alloc(0), STATUS.ESME_RINVDSTADR);
              break;
            }
            if (ending === "0058" && !throttled.has(sm.destinationAddr + sm.shortMessage.toString("hex"))) {
              throttled.add(sm.destinationAddr + sm.shortMessage.toString("hex"));
              reply(CMD.submit_sm_resp, Buffer.alloc(0), STATUS.ESME_RTHROTTLED);
              break;
            }
            const messageId = randomUUID();
            submitted.push({ ...sm, messageId });
            reply(CMD.submit_sm_resp, cstring(messageId, 65));

            const outcome =
              ending === "0099" ? null
                : ending === "0004" ? { stat: "UNDELIV", err: "001", state: 5 }
                  : ending === "0007" ? { stat: "REJECTD", err: "007", state: 8 }
                    : ending === "0013" ? { stat: "REJECTD", err: "013", state: 8 }
                      : { stat: "DELIVRD", err: "000", state: 2 };
            if (outcome) {
              setTimeout(() => {
                if (socket.destroyed) return;
                const text =
                  `id:${messageId} sub:001 dlvrd:${outcome.stat === "DELIVRD" ? "001" : "000"} ` +
                  `submit date:2612141000 done date:2612141001 stat:${outcome.stat} err:${outcome.err} text:`;
                const body = Buffer.concat([
                  smBody({
                    sourceAddr: sm.destinationAddr, sourceTon: 1, sourceNpi: 1,
                    destinationAddr: sm.sourceAddr, destTon: 5, destNpi: 0,
                    esmClass: 0x04, registeredDelivery: 0, dataCoding: 0,
                    shortMessage: Buffer.from(text, "latin1"),
                  }),
                  tlv(TLV.receipted_message_id, cstring(messageId, 65)),
                  tlv(TLV.message_state, Buffer.from([outcome.state])),
                ]);
                sequence += 1;
                socket.write(encodePdu(CMD.deliver_sm, sequence, body));
              }, options.receiptDelayMs ?? 20);
            }
            break;
          }
          default:
            break; // deliver_sm_resp and the rest need no answer
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    submitted,
    dropConnections() {
      for (const s of sockets) s.destroy();
    },
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function tlv(tag: number, value: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(tag, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([head, value]);
}

// Run directly, it listens on 2775 for a local dry run of the relay.
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/").replace(/^(?=[A-Za-z]:)/, "/")}`) {
  const smsc = await startFakeSmsc({ systemId: "test", password: "test", port: 2775 });
  console.log(`Fake SMSC listening on 127.0.0.1:${smsc.port} (system id "test", password "test")`);
}
