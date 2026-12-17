/**
 * Sending hours for promotional messages.
 *
 * Bliply, like the Philippine networks behind it, only carries marketing
 * campaigns between 7 AM and 9 PM. Order updates, reminders and other
 * informational messages may go out at any hour. The window is admin-editable
 * (`promotionalSendStartHour` / `promotionalSendEndHour`) and only applies when
 * the provider says it enforces one, so the mock keeps sending at any time.
 *
 * Asia/Manila has had no daylight saving since 1978, so a fixed UTC+8 offset is
 * exact and needs no time-zone database.
 */

const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type SendingWindow = { startHour: number; endHour: number };

/** Minutes past Manila midnight. */
function manilaMinutes(at: Date): number {
  const local = new Date(at.getTime() + MANILA_OFFSET_MS);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
}

/**
 * Whether `at` falls inside the window. The end hour is exclusive, so 7–21
 * allows 7:00 AM up to 8:59 PM. A start after the end wraps past midnight.
 */
export function withinWindow(at: Date, window: SendingWindow): boolean {
  const { startHour, endHour } = window;
  if (startHour === endHour) return false;
  const m = manilaMinutes(at);
  const start = startHour * 60;
  const end = endHour * 60;
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** The next moment the window opens, strictly after `at` unless `at` is inside it. */
export function nextWindowStart(at: Date, window: SendingWindow): Date {
  if (withinWindow(at, window)) return at;
  const local = at.getTime() + MANILA_OFFSET_MS;
  const midnight = Math.floor(local / DAY_MS) * DAY_MS;
  let candidate = midnight + window.startHour * 60 * 60 * 1000;
  if (candidate <= local) candidate += DAY_MS;
  return new Date(candidate - MANILA_OFFSET_MS);
}

/** "7:00 AM", for messages. */
export function formatHour(hour: number): string {
  const h = hour % 24;
  const suffix = h < 12 ? "AM" : "PM";
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${twelve}:00 ${suffix}`;
}
