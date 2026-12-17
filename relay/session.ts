import { EventEmitter } from "node:events";
import net from "node:net";
import {
  CMD,
  PduReader,
  STATUS,
  bindTransceiverBody,
  encodePdu,
  parseMessageIdBody,
  parseSmBody,
  smBody,
} from "./smpp.ts";
import type { Pdu, SmFields, SubmitFields } from "./smpp.ts";

/**
 * One SMPP transceiver session, kept open for as long as the process runs.
 *
 * Bliply drops delivery receipts for good if no session is bound when they are
 * ready, so this binds at start-up and rebinds on any loss, instead of waiting
 * for the next message the way the voucher project's worker does.
 */

export type SessionOptions = {
  host: string;
  port: number;
  systemId: string;
  password: string;
  systemType?: string;
  /** Keep-alive interval. Bliply's default is 15 s. */
  enquireLinkMs: number;
  /** How long to wait for any response before treating the session as dead. */
  responseTimeoutMs: number;
  /** Unanswered submit_sm allowed at once. Bliply allows 5–10. */
  window: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  log?: (line: string) => void;
};

/** Thrown when nothing was written to the socket, so a retry cannot duplicate. */
export class NotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotSentError";
  }
}

/** Thrown when the request may have reached the SMSC but no answer came back. */
export class NoResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoResponseError";
  }
}

type Waiter = { resolve: (pdu: Pdu) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

export type DeliverHandler = (sm: SmFields) => Promise<number>;

export class SmppSession extends EventEmitter {
  private readonly options: SessionOptions;
  private socket: net.Socket | null = null;
  private reader = new PduReader();
  private sequence = 0;
  private readonly waiting = new Map<number, Waiter>();
  private keepAlive: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs: number;
  private stopped = false;
  private inFlight = 0;
  private readonly slotQueue: Array<() => void> = [];
  private deliverHandler: DeliverHandler = async () => STATUS.ESME_ROK;

  bound = false;
  lastBindError = "";

  constructor(options: SessionOptions) {
    super();
    this.options = options;
    this.backoffMs = options.reconnectMinMs ?? 1_000;
  }

  /** Called for every deliver_sm. Its result is the status sent back. */
  onDeliver(handler: DeliverHandler): void {
    this.deliverHandler = handler;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.socket && this.bound) {
      try {
        await this.request(CMD.unbind, Buffer.alloc(0), 2_000);
      } catch {
        // Closing anyway.
      }
    }
    this.teardown("stopped");
  }

  /**
   * Sends one submit_sm and resolves with its message id, or rejects with the
   * error status. Waits for a window slot first.
   */
  async submit(fields: SubmitFields): Promise<{ status: number; messageId: string }> {
    if (!this.bound) throw new NotSentError("Not bound to the SMSC");
    await this.acquireSlot();
    try {
      if (!this.bound) throw new NotSentError("Not bound to the SMSC");
      const resp = await this.request(CMD.submit_sm, smBody(fields), this.options.responseTimeoutMs);
      return { status: resp.status, messageId: resp.status === 0 ? parseMessageIdBody(resp.body) : "" };
    } finally {
      this.releaseSlot();
    }
  }

  /* --- Connection ---------------------------------------------------------- */

  private connect(): void {
    const { host, port, log } = this.options;
    const socket = net.connect({ host, port });
    this.socket = socket;
    this.reader = new PduReader();
    socket.setNoDelay(true);
    socket.setTimeout(this.options.responseTimeoutMs * 2);

    socket.on("connect", () => {
      void this.bind();
    });
    socket.on("data", (chunk: Buffer) => {
      let pdus: Pdu[];
      try {
        pdus = this.reader.push(chunk);
      } catch (err) {
        log?.(`[smpp] ${(err as Error).message}; dropping the connection`);
        this.teardown("malformed data");
        return;
      }
      for (const pdu of pdus) this.handle(pdu);
    });
    socket.on("timeout", () => {
      // Idle sockets are normal between messages; keep-alives stop this firing
      // on a healthy session, so reaching it means the link is gone.
      this.teardown("socket timeout");
    });
    socket.on("error", (err) => {
      this.lastBindError = this.bound ? this.lastBindError : err.message;
      log?.(`[smpp] socket error: ${err.message}`);
    });
    socket.on("close", () => this.teardown("connection closed"));
  }

  private async bind(): Promise<void> {
    const { log } = this.options;
    try {
      const resp = await this.request(
        CMD.bind_transceiver,
        bindTransceiverBody(this.options),
        this.options.responseTimeoutMs,
        true,
      );
      if (resp.status !== STATUS.ESME_ROK) {
        this.lastBindError = `bind refused, command_status 0x${resp.status.toString(16).padStart(8, "0")}`;
        log?.(`[smpp] ${this.lastBindError}`);
        this.teardown("bind refused");
        return;
      }
      this.bound = true;
      this.lastBindError = "";
      this.backoffMs = this.options.reconnectMinMs ?? 1_000;
      log?.("[smpp] bound as transceiver");
      this.keepAlive = setInterval(() => void this.ping(), this.options.enquireLinkMs);
      this.emit("bound");
    } catch (err) {
      this.lastBindError = (err as Error).message;
      this.teardown("bind failed");
    }
  }

  private async ping(): Promise<void> {
    try {
      await this.request(CMD.enquire_link, Buffer.alloc(0), this.options.responseTimeoutMs);
    } catch {
      this.options.log?.("[smpp] keep-alive unanswered; reconnecting");
      this.teardown("keep-alive unanswered");
    }
  }

  private teardown(reason: string): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
    const wasBound = this.bound;
    this.bound = false;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners("close");
      socket.destroy();
    }
    for (const [, waiter] of this.waiting) {
      clearTimeout(waiter.timer);
      waiter.reject(new NoResponseError(`No response: ${reason}`));
    }
    this.waiting.clear();
    if (wasBound) {
      this.options.log?.(`[smpp] unbound (${reason})`);
      this.emit("unbound", reason);
    }
    if (!this.stopped && !this.reconnectTimer) {
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, this.options.reconnectMaxMs ?? 30_000);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.stopped) this.connect();
      }, delay);
    }
  }

  /* --- PDUs ---------------------------------------------------------------- */

  private nextSequence(): number {
    this.sequence = this.sequence >= 0x7fffffff ? 1 : this.sequence + 1;
    return this.sequence;
  }

  private request(commandId: number, body: Buffer, timeoutMs: number, beforeBind = false): Promise<Pdu> {
    const socket = this.socket;
    if (!socket || (!this.bound && !beforeBind)) {
      return Promise.reject(new NotSentError("Not connected to the SMSC"));
    }
    const sequence = this.nextSequence();
    return new Promise<Pdu>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(sequence);
        reject(new NoResponseError(`No response within ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiting.set(sequence, { resolve, reject, timer });
      socket.write(encodePdu(commandId, sequence, body));
    });
  }

  private send(commandId: number, sequence: number, body: Buffer = Buffer.alloc(0), status = 0): void {
    this.socket?.write(encodePdu(commandId, sequence, body, status));
  }

  private handle(pdu: Pdu): void {
    // Responses, including generic_nack, settle whoever is waiting on them.
    if ((pdu.commandId & 0x80000000) !== 0) {
      const waiter = this.waiting.get(pdu.sequence);
      if (waiter) {
        this.waiting.delete(pdu.sequence);
        clearTimeout(waiter.timer);
        waiter.resolve(pdu);
      }
      return;
    }

    switch (pdu.commandId) {
      case CMD.enquire_link:
        this.send(CMD.enquire_link_resp, pdu.sequence);
        return;
      case CMD.unbind:
        this.send(CMD.unbind_resp, pdu.sequence);
        this.teardown("SMSC unbound");
        return;
      case CMD.deliver_sm: {
        let sm: SmFields;
        try {
          sm = parseSmBody(pdu.body);
        } catch {
          // Unreadable: refuse it so the SMSC knows, rather than losing it quietly.
          this.send(CMD.deliver_sm_resp, pdu.sequence, Buffer.from([0]), STATUS.ESME_RSYSERR);
          return;
        }
        // Acknowledged only after the handler has stored it: a crash before the
        // write means no ack, and the SMSC sends it again. Run on the next turn
        // so a submit_sm_resp parsed from the same packet is recorded first.
        void new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.deliverHandler(sm)).then(
          (status) => this.send(CMD.deliver_sm_resp, pdu.sequence, Buffer.from([0]), status),
          () => this.send(CMD.deliver_sm_resp, pdu.sequence, Buffer.from([0]), STATUS.ESME_RSYSERR),
        );
        return;
      }
      default:
        this.send(CMD.generic_nack, pdu.sequence, Buffer.alloc(0), 0x03); // ESME_RINVCMDID
    }
  }

  /* --- Window -------------------------------------------------------------- */

  private acquireSlot(): Promise<void> {
    if (this.inFlight < this.options.window) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.slotQueue.push(() => {
      this.inFlight += 1;
      resolve();
    }));
  }

  private releaseSlot(): void {
    this.inFlight -= 1;
    this.slotQueue.shift()?.();
  }
}
