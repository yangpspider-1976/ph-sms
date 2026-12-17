import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The relay's own small database (SQLite, built into Node 24).
 *
 * It holds no phone numbers and no message text: only the platform's message
 * keys, Bliply's message ids and delivery states. Enough to answer "did you
 * send this key?", to join a long message's parts back together, and to keep
 * a receipt until the platform has confirmed it, across restarts.
 */

export type SubmissionState = "IN_FLIGHT" | "ACCEPTED" | "REJECTED" | "UNKNOWN";

export type Submission = {
  key: string;
  state: SubmissionState;
  reference: string | null;
  detail: string | null;
};

export type OutboxEvent = { id: number; body: string; attempts: number };

export type FinalState = { stat: string; err: string; doneDate: string };

/** States after which a part will not change again. */
const FINAL = new Set(["DELIVRD", "UNDELIV", "EXPIRED", "REJECTD", "DELETED", "UNKNOWN"]);

export function isFinal(stat: string): boolean {
  return FINAL.has(stat);
}

export class RelayStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma synchronous = full;
      create table if not exists submissions (
        key text primary key,
        state text not null,
        reference text,
        detail text,
        created_at integer not null
      );
      create table if not exists parts (
        part_id text primary key,
        reference text not null,
        part_no integer not null,
        part_count integer not null,
        stat text,
        err text,
        done_date text,
        created_at integer not null
      );
      create index if not exists parts_reference on parts(reference);
      create table if not exists early_receipts (
        part_id text primary key,
        stat text not null,
        err text not null,
        done_date text not null,
        created_at integer not null
      );
      create table if not exists outbox (
        id integer primary key autoincrement,
        event_id text not null unique,
        body text not null,
        attempts integer not null default 0,
        next_at integer not null,
        last_error text,
        created_at integer not null
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getSubmission(key: string): Submission | null {
    const row = this.db
      .prepare("select key, state, reference, detail from submissions where key = ?")
      .get(key) as Submission | undefined;
    return row ?? null;
  }

  setSubmission(key: string, state: SubmissionState, reference: string | null = null, detail: string | null = null): void {
    this.db
      .prepare(
        `insert into submissions (key, state, reference, detail, created_at) values (?, ?, ?, ?, ?)
         on conflict(key) do update set state = excluded.state, reference = excluded.reference, detail = excluded.detail`,
      )
      .run(key, state, reference, detail, Date.now());
  }

  /**
   * Records one accepted part, as soon as Bliply accepts it. The first part's
   * id is the message's reference. A receipt that arrived before this (they can
   * come in the same packet as the acceptance) is applied now. Returns the
   * message's combined result if that completes it.
   */
  recordPart(partId: string, reference: string, partNo: number, partCount: number): FinalState | null {
    return this.transaction(() => {
      this.db
        .prepare("insert or ignore into parts (part_id, reference, part_no, part_count, created_at) values (?, ?, ?, ?, ?)")
        .run(partId, reference, partNo, partCount, Date.now());
      const early = this.db
        .prepare("select stat, err, done_date as doneDate from early_receipts where part_id = ?")
        .get(partId) as FinalState | undefined;
      if (!early) return null;
      this.db.prepare("delete from early_receipts where part_id = ?").run(partId);
      return this.applyKnown(partId, reference, early);
    });
  }

  /**
   * Applies one part's receipt. When every part of its message has a final
   * state, returns the message's combined result; otherwise null. A receipt for
   * an id not (yet) recorded is kept aside and returns "unmatched".
   */
  applyReceipt(partId: string, state: FinalState): { reference: string; result: FinalState | null } | "unmatched" {
    return this.transaction(() => {
      const part = this.db
        .prepare("select reference from parts where part_id = ?")
        .get(partId) as { reference: string } | undefined;
      if (!part) {
        this.db
          .prepare(
            `insert into early_receipts (part_id, stat, err, done_date, created_at) values (?, ?, ?, ?, ?)
             on conflict(part_id) do update set stat = excluded.stat, err = excluded.err, done_date = excluded.done_date`,
          )
          .run(partId, state.stat, state.err, state.doneDate, Date.now());
        return "unmatched";
      }
      return { reference: part.reference, result: this.applyKnown(partId, part.reference, state) };
    });
  }

  private applyKnown(partId: string, reference: string, state: FinalState): FinalState | null {
    this.db
      .prepare("update parts set stat = ?, err = ?, done_date = ? where part_id = ?")
      .run(state.stat, state.err, state.doneDate, partId);
    if (!isFinal(state.stat)) return null;

    const parts = this.db
      .prepare("select stat, err, done_date as doneDate, part_count as partCount from parts where reference = ? order by part_no")
      .all(reference) as Array<{ stat: string | null; err: string | null; doneDate: string | null; partCount: number }>;
    // Every part must be recorded and final; a long message's later parts may
    // not even be submitted yet.
    if (parts.length < (parts[0]?.partCount ?? 1)) return null;
    if (parts.some((p) => !p.stat || !isFinal(p.stat))) return null;
    return combine(parts as FinalState[]);
  }

  /**
   * Receipts that matched nothing for over a minute. On a shared account these
   * are usually another system's messages.
   */
  unmatchedReceipts(): number {
    return (this.db
      .prepare("select count(*) as n from early_receipts where created_at < ?")
      .get(Date.now() - 60_000) as { n: number }).n;
  }

  /** Queues an event for the platform. The same event id is only queued once. */
  enqueue(eventId: string, body: string): void {
    this.db
      .prepare("insert or ignore into outbox (event_id, body, next_at, created_at) values (?, ?, ?, ?)")
      .run(eventId, body, Date.now(), Date.now());
  }

  dueEvents(limit = 20): OutboxEvent[] {
    return this.db
      .prepare("select id, body, attempts from outbox where next_at <= ? order by id limit ?")
      .all(Date.now(), limit) as OutboxEvent[];
  }

  delivered(id: number): void {
    this.db.prepare("delete from outbox where id = ?").run(id);
  }

  retryLater(id: number, attempts: number, error: string): void {
    // 2, 4, 8 … seconds, capped at ten minutes: a platform that is down for an
    // afternoon gets its receipts within minutes of coming back.
    const delay = Math.min(2 ** attempts * 1000, 10 * 60 * 1000);
    this.db
      .prepare("update outbox set attempts = ?, next_at = ?, last_error = ? where id = ?")
      .run(attempts, Date.now() + delay, error.slice(0, 300), id);
  }

  pendingEvents(): number {
    return (this.db.prepare("select count(*) as n from outbox").get() as { n: number }).n;
  }

  /**
   * Forgets records older than `days`. Receipts come within Bliply's validity
   * period, so a week is generous; an event still undelivered after that is
   * dropped and counted, because the platform's own cut-off has long passed.
   */
  prune(days: number): { dropped: number } {
    const before = Date.now() - days * 24 * 60 * 60 * 1000;
    return this.transaction(() => {
      this.db.prepare("delete from submissions where created_at < ?").run(before);
      this.db.prepare("delete from parts where created_at < ?").run(before);
      this.db.prepare("delete from early_receipts where created_at < ?").run(before);
      const dropped = this.db.prepare("delete from outbox where created_at < ?").run(before);
      return { dropped: Number(dropped.changes) };
    });
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("begin immediate");
    try {
      const result = work();
      this.db.exec("commit");
      return result;
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }
}

/** Worst first: a message is only as delivered as its least delivered part. */
const SEVERITY = ["REJECTD", "UNDELIV", "EXPIRED", "DELETED", "UNKNOWN"];

/**
 * One result for a long message. All parts delivered is DELIVRD. If any part
 * was delivered, the message reached the phone in pieces: UNDELIV, never
 * REJECTD, because REJECTD triggers a refund for a message never sent.
 */
export function combine(parts: FinalState[]): FinalState {
  const failed = parts.filter((p) => p.stat !== "DELIVRD");
  const last = parts.reduce((a, b) => (b.doneDate > a.doneDate ? b : a));
  if (failed.length === 0) return { stat: "DELIVRD", err: "000", doneDate: last.doneDate };
  failed.sort((a, b) => rank(a.stat) - rank(b.stat));
  const worst = failed[0]!;
  if (worst.stat === "REJECTD" && failed.length < parts.length) {
    return { stat: "UNDELIV", err: worst.err, doneDate: last.doneDate };
  }
  return { stat: worst.stat, err: worst.err, doneDate: last.doneDate };
}

function rank(stat: string): number {
  const i = SEVERITY.indexOf(stat);
  return i < 0 ? SEVERITY.length : i;
}
