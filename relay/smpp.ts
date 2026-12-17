/**
 * The small part of SMPP 3.4 the relay needs, with no dependencies.
 *
 * Only these operations are used: bind_transceiver, submit_sm, deliver_sm,
 * enquire_link, unbind and generic_nack. The npm `smpp` package was the other
 * option, but its last release is a 2022 release candidate, and this much of
 * the protocol is short enough to own and test.
 *
 * Runs on Node 24 as TypeScript with types stripped, so only erasable syntax is
 * allowed here: no enums, no parameter properties, `import type` for types.
 */

export const CMD = {
  generic_nack: 0x80000000,
  bind_transceiver: 0x00000009,
  bind_transceiver_resp: 0x80000009,
  submit_sm: 0x00000004,
  submit_sm_resp: 0x80000004,
  deliver_sm: 0x00000005,
  deliver_sm_resp: 0x80000005,
  unbind: 0x00000006,
  unbind_resp: 0x80000006,
  enquire_link: 0x00000015,
  enquire_link_resp: 0x80000015,
} as const;

/** command_status values the relay acts on. Bliply's list is in docs/SMPP-RELAY.md. */
export const STATUS = {
  ESME_ROK: 0x00,
  ESME_RINVMSGLEN: 0x01,
  ESME_RINVBNDSTS: 0x04,
  ESME_RSYSERR: 0x08,
  ESME_RINVSRCADR: 0x0a,
  ESME_RINVDSTADR: 0x0b,
  ESME_RBINDFAIL: 0x0d,
  ESME_RINVPASWD: 0x0e,
  ESME_RINVSYSID: 0x0f,
  ESME_RINVSERTYP: 0x15,
  ESME_RTHROTTLED: 0x58,
} as const;

export const TLV = {
  receipted_message_id: 0x001e,
  message_state: 0x0427,
} as const;

export type Pdu = {
  commandId: number;
  status: number;
  sequence: number;
  body: Buffer;
};

const HEADER = 16;
/** Anything larger is not a PDU we would ever send or expect. */
export const MAX_PDU = 64 * 1024;

export function encodePdu(commandId: number, sequence: number, body: Buffer = Buffer.alloc(0), status = 0): Buffer {
  const out = Buffer.alloc(HEADER + body.length);
  out.writeUInt32BE(HEADER + body.length, 0);
  out.writeUInt32BE(commandId >>> 0, 4);
  out.writeUInt32BE(status >>> 0, 8);
  out.writeUInt32BE(sequence >>> 0, 12);
  body.copy(out, HEADER);
  return out;
}

/**
 * Splits a byte stream into PDUs. TCP delivers arbitrary chunks, so whatever is
 * left over waits for the next one.
 */
export class PduReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Pdu[] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const out: Pdu[] = [];
    while (this.buffer.length >= HEADER) {
      const length = this.buffer.readUInt32BE(0);
      if (length < HEADER || length > MAX_PDU) {
        throw new Error(`Malformed PDU length ${length}`);
      }
      if (this.buffer.length < length) break;
      out.push({
        commandId: this.buffer.readUInt32BE(4),
        status: this.buffer.readUInt32BE(8),
        sequence: this.buffer.readUInt32BE(12),
        body: Buffer.from(this.buffer.subarray(HEADER, length)),
      });
      this.buffer = this.buffer.subarray(length);
    }
    return out;
  }
}

/* --- Field helpers ------------------------------------------------------- */

export function cstring(value: string, max: number): Buffer {
  const bytes = Buffer.from(value, "latin1");
  if (bytes.length >= max) throw new Error(`Field longer than ${max - 1} octets`);
  return Buffer.concat([bytes, Buffer.from([0])]);
}

/** Reads fields in order from a PDU body. */
export class BodyReader {
  offset = 0;
  private readonly body: Buffer;

  constructor(body: Buffer) {
    this.body = body;
  }

  get remaining(): number {
    return this.body.length - this.offset;
  }

  cstring(): string {
    const end = this.body.indexOf(0, this.offset);
    if (end < 0) throw new Error("Unterminated C-octet string");
    const value = this.body.toString("latin1", this.offset, end);
    this.offset = end + 1;
    return value;
  }

  u8(): number {
    if (this.remaining < 1) throw new Error("PDU body too short");
    return this.body.readUInt8(this.offset++);
  }

  bytes(n: number): Buffer {
    if (this.remaining < n) throw new Error("PDU body too short");
    const out = this.body.subarray(this.offset, this.offset + n);
    this.offset += n;
    return Buffer.from(out);
  }

  tlvs(): Map<number, Buffer> {
    const out = new Map<number, Buffer>();
    while (this.remaining >= 4) {
      const tag = this.body.readUInt16BE(this.offset);
      const length = this.body.readUInt16BE(this.offset + 2);
      this.offset += 4;
      out.set(tag, this.bytes(Math.min(length, this.remaining)));
    }
    return out;
  }
}

/* --- Operations ---------------------------------------------------------- */

export function bindTransceiverBody(input: { systemId: string; password: string; systemType?: string }): Buffer {
  return Buffer.concat([
    cstring(input.systemId, 16),
    cstring(input.password, 9),
    cstring(input.systemType ?? "", 13),
    Buffer.from([0x34, 0, 0]), // interface_version 3.4, addr_ton, addr_npi
    cstring("", 41), // address_range
  ]);
}

export type SubmitFields = {
  sourceAddr: string;
  sourceTon: number;
  sourceNpi: number;
  destinationAddr: string;
  destTon: number;
  destNpi: number;
  esmClass: number;
  registeredDelivery: number;
  dataCoding: number;
  shortMessage: Buffer;
};

/** submit_sm and deliver_sm share one layout. */
export function smBody(f: SubmitFields): Buffer {
  if (f.shortMessage.length > 254) throw new Error("short_message over 254 octets");
  return Buffer.concat([
    cstring("", 6), // service_type
    Buffer.from([f.sourceTon, f.sourceNpi]),
    cstring(f.sourceAddr, 21),
    Buffer.from([f.destTon, f.destNpi]),
    cstring(f.destinationAddr, 21),
    Buffer.from([f.esmClass, 0, 0]), // esm_class, protocol_id, priority_flag
    cstring("", 17), // schedule_delivery_time
    cstring("", 17), // validity_period: the SMSC default
    Buffer.from([f.registeredDelivery, 0, f.dataCoding, 0, f.shortMessage.length]),
    f.shortMessage,
  ]);
}

export type SmFields = SubmitFields & { tlvs: Map<number, Buffer> };

export function parseSmBody(body: Buffer): SmFields {
  const r = new BodyReader(body);
  r.cstring(); // service_type
  const sourceTon = r.u8();
  const sourceNpi = r.u8();
  const sourceAddr = r.cstring();
  const destTon = r.u8();
  const destNpi = r.u8();
  const destinationAddr = r.cstring();
  const esmClass = r.u8();
  r.u8(); // protocol_id
  r.u8(); // priority_flag
  r.cstring(); // schedule_delivery_time
  r.cstring(); // validity_period
  const registeredDelivery = r.u8();
  r.u8(); // replace_if_present_flag
  const dataCoding = r.u8();
  r.u8(); // sm_default_msg_id
  const length = r.u8();
  const shortMessage = r.bytes(length);
  return {
    sourceAddr, sourceTon, sourceNpi, destinationAddr, destTon, destNpi,
    esmClass, registeredDelivery, dataCoding, shortMessage, tlvs: r.tlvs(),
  };
}

/** submit_sm_resp carries the message id; an error response may carry nothing. */
export function parseMessageIdBody(body: Buffer): string {
  if (body.length === 0) return "";
  return new BodyReader(body).cstring();
}

/* --- Character sets and splitting --------------------------------------- */

/** GSM 03.38 basic table, by code. 0x1B is the escape to the extension table. */
const GSM_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXTENSION: Record<string, number> = {
  "^": 0x14, "{": 0x28, "}": 0x29, "\\": 0x2f, "[": 0x3c, "~": 0x3d, "]": 0x3e, "|": 0x40, "€": 0x65,
};
const GSM_CODE = new Map<string, number>();
for (let i = 0; i < GSM_BASIC.length; i++) if (i !== 0x1b) GSM_CODE.set(GSM_BASIC[i]!, i);

/**
 * Same rule as the platform's `detectEncoding` (src/server/domain/segments.ts):
 * anything outside the GSM tables makes the whole message Unicode. The two must
 * agree, or a customer is charged for a different number of parts than sent.
 */
export function isGsm(text: string): boolean {
  for (const ch of text) if (!GSM_CODE.has(ch) && !(ch in GSM_EXTENSION)) return false;
  return true;
}

/** "gsm": unpacked GSM 03.38, one octet per septet. "ascii": Latin-1 octets. */
export type GsmCharset = "gsm" | "ascii";

function encodeGsmChar(ch: string, charset: GsmCharset): Buffer {
  if (charset === "ascii") {
    const code = ch.charCodeAt(0);
    return Buffer.from([code <= 0xff ? code : 0x3f]);
  }
  const ext = GSM_EXTENSION[ch];
  if (ext !== undefined) return Buffer.from([0x1b, ext]);
  return Buffer.from([GSM_CODE.get(ch) ?? 0x3f]);
}

export type MessagePart = { dataCoding: number; esmClass: number; shortMessage: Buffer };

const UDH_CONCAT = 0x40;

/**
 * Splits a message into submit_sm payloads: one part if it fits (160 GSM
 * septets or 70 UCS-2 units), otherwise 153 or 67 per part behind a UDH header.
 * A two-unit item (a GSM escape pair, a surrogate pair) moves whole to the next
 * part, exactly as the platform counts it.
 */
export function splitMessage(text: string, charset: GsmCharset, reference: number): MessagePart[] {
  const gsm = isGsm(text);
  const units: Buffer[] = [];
  for (const ch of text) {
    units.push(gsm ? encodeGsmChar(ch, charset) : Buffer.from(swapUtf16(ch)));
  }
  const cost = (b: Buffer) => (gsm ? b.length : b.length / 2);
  const total = units.reduce((n, b) => n + cost(b), 0);
  const single = gsm ? 160 : 70;
  const perPart = gsm ? 153 : 67;
  const dataCoding = gsm ? 0x00 : 0x08;

  if (total <= single) {
    return [{ dataCoding, esmClass: 0, shortMessage: Buffer.concat(units) }];
  }

  const chunks: Buffer[][] = [[]];
  let used = 0;
  for (const unit of units) {
    if (used + cost(unit) > perPart) {
      chunks.push([]);
      used = 0;
    }
    chunks[chunks.length - 1]!.push(unit);
    used += cost(unit);
  }
  if (chunks.length > 255) throw new Error("Message too long");
  const ref = reference & 0xff;
  return chunks.map((chunk, i) => ({
    dataCoding,
    esmClass: UDH_CONCAT,
    shortMessage: Buffer.concat([Buffer.from([0x05, 0x00, 0x03, ref, chunks.length, i + 1]), ...chunk]),
  }));
}

/** UTF-16 big-endian, which is what data_coding 8 means on the wire. */
function swapUtf16(ch: string): Buffer {
  const le = Buffer.from(ch, "utf16le");
  for (let i = 0; i < le.length; i += 2) {
    const a = le[i]!;
    le[i] = le[i + 1]!;
    le[i + 1] = a;
  }
  return le;
}

/* --- Delivery receipts ---------------------------------------------------- */

export type Receipt = {
  messageId: string;
  stat: string;
  err: string;
  doneDate: string;
};

const RECEIPT = /id:(\S+).*?stat:(\S+)(?:.*?err:(\S+))?/i;
const DONE = /done date:(\d{10,12})/i;

/** esm_class bit 2 marks an SMSC delivery receipt rather than an incoming SMS. */
export function isReceipt(esmClass: number): boolean {
  return (esmClass & 0x3c) === 0x04;
}

/**
 * Reads a receipt. The receipted_message_id TLV is preferred over the text,
 * because the text is free-form and the TLV is not. Bliply sends both.
 */
export function parseReceipt(sm: SmFields): Receipt | null {
  const text = sm.shortMessage.toString("latin1");
  const match = RECEIPT.exec(text);
  const tlvId = sm.tlvs.get(TLV.receipted_message_id);
  const messageId = tlvId ? tlvId.toString("latin1").replace(/\0+$/, "") : match?.[1];
  if (!messageId || !match) return null;
  return {
    messageId,
    stat: match[2]!.toUpperCase(),
    // Kept as text: "007" and "7" are the same code, but leading zeros are how
    // Bliply writes it, and they ask for it to be stored as a string.
    err: (match[3] ?? "000").replace(/[^0-9A-Za-z]/g, "").slice(0, 8) || "000",
    doneDate: DONE.exec(text)?.[1] ?? "",
  };
}
