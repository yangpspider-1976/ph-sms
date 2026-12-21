import { enServerText } from "./locales/en-server-text";
import type { Dictionary } from "./dictionaries";

/**
 * Translates the fixed English messages the server writes.
 *
 * Health checks, go-live gaps, ledger notes, import reasons and the reason a
 * campaign was held are all composed in English by the domain layer, and many
 * are already stored in rows that were written before anyone chose a language.
 * Rewriting the stored rows would not help the next reader in the other
 * language, and the JSON health endpoint should keep saying what it says. So
 * the text is recognised where it is shown and rendered from the dictionary.
 *
 * Only messages the platform composed are recognised. Anything a person typed
 * (an opt-out reason, a reviewer's note) comes back exactly as it was written.
 */

type Text = Dictionary["serverText"];
type Pattern = [RegExp, (text: Text, match: RegExpMatchArray, t: Dictionary) => string];

/**
 * Every fixed sentence, keyed by its English wording.
 *
 * Built from the English messages alone, not the whole English dictionary:
 * three client components import this file, and the full dictionary would
 * follow it into the browser for Korean readers too.
 */
const EXACT = new Map<string, keyof Text>(
  (Object.entries(enServerText) as Array<[keyof Text, unknown]>)
    .filter(([, value]) => typeof value === "string")
    .map(([key, value]) => [value as string, key]),
);

/** A stored status inside a message: its label if there is one. */
function statusLabel(t: Dictionary, raw: string): string {
  if (raw === "missing") return t.serverText.missing;
  const labels = { ...t.status.org, ...t.status.sender } as Record<string, string>;
  return labels[raw] ?? raw;
}

/** A status an action named in lower-case words ("quotation sent"): its label in one list. */
function labelFor(labels: Record<string, string>, words: string): string {
  return labels[words.toUpperCase().replace(/ /g, "_")] ?? words;
}

/** What a rate limit counts ("sign-in attempts"), in the reader's language. */
function limitSubject(t: Dictionary, english: string): string {
  const key = (Object.keys(enServerText.limitSubjects) as Array<keyof Text["limitSubjects"]>).find(
    (k) => enServerText.limitSubjects[k] === english,
  );
  return key ? t.serverText.limitSubjects[key] : english;
}

const PATTERNS: Pattern[] = [
  [/^(\d+) job\(s\) due more than (\d+)s ago and unclaimed\. Is the worker running\?$/, (s, m) => s.overdueJobs(m[1]!, m[2]!)],
  [/^(\d+) submission\(s\) unresolved; their cost stays held pending reconciliation\.$/, (s, m) => s.unresolvedSubmissions(m[1]!)],
  [/^(\d+) delivery event\(s\) could not be matched to a message\.$/, (s, m) => s.quarantinedEvents(m[1]!)],
  [/^(\d+) campaign\(s\) paused for review\. They do not resume on their own\.$/, (s, m) => s.pausedCampaigns(m[1]!)],
  [/^(\d+) account\(s\) cannot send\.$/, (s, m) => s.frozenAccounts(m[1]!)],
  [/^(\d+) payment event\(s\) rejected\. Check merchant configuration, or investigate\.$/, (s, m) => s.rejectedPayments(m[1]!)],
  [/^(\d+) job\(s\) exhausted their retries\.$/, (s, m) => s.failedJobs(m[1]!)],
  [/^(\d+) message\(s\) refused in 24 hours because the SMS provider balance ran out\. Top up the provider account\.$/, (s, m) => s.providerBalanceRefusals(m[1]!)],
  [/^Promotional messages can only be sent between (.+) and (.+), Philippine time\. Schedule it inside those hours\.$/, (s, m) => s.promotionalHours(m[1]!, m[2]!)],
  [/^(\d+) input\(s\) still required before live\.$/, (s, m) => s.gapsRemaining(m[1]!)],
  [/^([A-Z][A-Z0-9_]+) is not set$/, (s, m) => s.envNotSet(m[1]!)],
  [/^Top-up (\S+)$/, (s, m) => s.topUp(m[1]!)],
  [/^Same number as row (\d+)$/, (s, m) => s.sameAsRow(m[1]!)],
  [/^Link to a blocked domain \((.+)\)$/, (s, m) => s.blockedDomain(m[1]!)],
  [/^Shortened link hides its destination \((.+)\)$/, (s, m) => s.shortenedLink(m[1]!)],
  [/^Link to a domain that is not on the allow list \((.+)\)$/, (s, m) => s.unlistedDomain(m[1]!)],
  [/^(\d+) recipients is at or above the review threshold of (\d+)$/, (s, m) => s.recipientThreshold(m[1]!, m[2]!)],
  [/^Organization is (\w+)$/, (s, m, t) => s.organizationIs(statusLabel(t, m[1]!))],
  [/^Sender identity is (\w+)$/, (s, m, t) => s.senderIs(statusLabel(t, m[1]!))],
  // A verification decision's notification names the status in words
  // ("needs information"); show the status's own label instead.
  [
    /^Your account status is now ([a-z ]+)$/,
    (s, m, t) => s.accountStatusNow(statusLabel(t, m[1]!.toUpperCase().replace(/ /g, "_"))),
  ],
  [/^Must be at least (\d+)\.$/, (s, m) => s.mustBeAtLeast(m[1]!)],
  [/^Must be at most (\d+)\.$/, (s, m) => s.mustBeAtMost(m[1]!)],
  // The send page's refusal ends with what to do; read before the summary alone.
  [/^(.+\.) Edit the message and try again\.$/, (s, m, t) => s.refusedEditMessage(localizeServerText(m[1]!, t))],
  // A held or refused campaign lists its reasons, each one a message above.
  [/^Held for approval: (.+)\.$/, (s, m, t) => s.held(m[1]!.split("; ").map((r) => localizeServerText(r, t)).join("; "))],
  [/^Refused: (.+)\.$/, (s, m, t) => s.refused(m[1]!.split("; ").map((r) => localizeServerText(r, t)).join("; "))],
  // What a form says once it has worked.
  [/^"(.+)" created\.$/, (s, m) => s.groupCreated(m[1]!)],
  [/^(\d+) contacts? added\.$/, (s, m) => s.membersAdded(m[1]!)],
  [/^(\d+) added\. (\d+) (?:was|were) already in the group\.$/, (s, m) => s.membersAddedSomeSkipped(m[1]!, m[2]!)],
  [/^(\d+) removed from the group\. (?:It is|They are) still in your contacts\.$/, (s, m) => s.membersRemoved(m[1]!)],
  [/^(\d+) numbers? added to your opt-out list\.$/, (s, m) => s.optOutsAdded(m[1]!)],
  [/^(\d+) added\. (\d+) entr(?:y was|ies were) not a valid Philippine mobile number\.$/, (s, m) => s.optOutsAddedSomeInvalid(m[1]!, m[2]!)],
  [/^Test sent to (.+)\. It is charged like any other message \((.+)\)\.$/, (s, m) => s.testSent(m[1]!, m[2]!)],
  [/^We sent a 6-digit code to (.+)\. It expires in 10 minutes\.$/, (s, m) => s.mobileCodeSent(m[1]!)],
  [/^(.+) is verified\. You can now send test messages\.$/, (s, m) => s.mobileVerified(m[1]!)],
  [/^(.+) submitted for review\. You cannot send under it until it is approved\.$/, (s, m) => s.senderSubmitted(m[1]!)],
  [/^Invitation sent to (.+)\. It expires in 7 days and can be used once\.$/, (s, m) => s.invitationSent(m[1]!)],
  [/^Your reference is (\S+)\. We have emailed a copy to (.+)\.$/, (s, m) => s.supportReference(m[1]!, m[2]!)],
  [/^Saved\. (\d+) rules are now in force\.$/, (s, m) => s.policySaved(m[1]!)],
  [/^Inquiry moved to ([a-z ]+)\. No SMS was sent\.$/, (s, m, t) => s.inquiryMoved(labelFor(t.status.inquiry, m[1]!))],
  [
    /^Inquiry moved to ([a-z ]+)\. The customer was emailed; no SMS was sent\.$/,
    (s, m, t) => s.inquiryMovedEmailed(labelFor(t.status.inquiry, m[1]!)),
  ],
  [
    /^Keep the subject within (\d+) characters and the message within (\d+)\.$/,
    (s, m) => s.emailTemplateTooLong(m[1]!, m[2]!),
  ],
  [/^This email cannot fill (.+)\. It can use: (.+)\.$/, (s, m) => s.emailTemplateUnknownPlaceholder(m[1]!, m[2]!)],
  [/^This email cannot fill (.+)\. It has no placeholders\.$/, (s, m) => s.emailTemplateNoPlaceholders(m[1]!)],
  [/^Sender (approved|rejected|revoked)\.$/, (s, m, t) => s.senderDecided(labelFor(t.status.sender, m[1]!))],
  [/^(\d+) blocked platform-wide\.$/, (s, m) => s.platformBlocked(m[1]!)],
  [/^(\d+) blocked platform-wide, (\d+) not valid\.$/, (s, m) => s.platformBlockedSomeInvalid(m[1]!, m[2]!)],
  [/^Recovery code accepted\. (\d+) remaining — re-enrol soon\.$/, (s, m) => s.recoveryCodeAccepted(m[1]!)],
  [/^Recorded: ([a-z ]+)\.$/, (s, m, t) => s.decisionRecorded(labelFor(t.status.org, m[1]!))],
  // What a form says when it has not worked.
  [
    /^Your role \(([A-Z_]+)\) cannot perform this action\.$/,
    (s, m, t) => s.roleCannot((t.roles.labels as Record<string, string>)[m[1]!] ?? m[1]!),
  ],
  [
    /^This organization is ([a-z ]+) and cannot perform this action\.$/,
    (s, m, t) => s.organizationCannot(labelFor(t.status.org, m[1]!)),
  ],
  [/^Too many (.+)\. Try again in about (\d+) minutes?\.$/, (s, m, t) => s.tooMany(limitSubject(t, m[1]!), m[2]!)],
  [/^"(.+)" has no contacts in it yet\.$/, (s, m) => s.groupEmpty(m[1]!)],
  [/^You already have a group called "(.+)"\.$/, (s, m) => s.groupNameTaken(m[1]!)],
  [/^That file is larger than the (\d+) MiB limit\.$/, (s, m) => s.uploadTooLarge(m[1]!)],
  [/^The file is larger than the (\d+) MiB limit\.$/, (s, m) => s.fileTooLarge(m[1]!)],
  [/^The header row repeats a column: (.+)\.$/, (s, m) => s.repeatedColumn(m[1]!)],
  [/^Row (\d+): a quoted value is never closed\.$/, (s, m) => s.quoteNotClosed(m[1]!)],
  [/^Row (\d+): a closing quote is followed by more text\.$/, (s, m) => s.quoteMalformed(m[1]!)],
  [
    /^"(.+)" is chosen for more than one column\. Choose it once\.$/,
    (s, m, t) => s.columnChosenTwice(localizeServerText(m[1]!, t)),
  ],
  [/^The file has ([\d,]+) data rows; the limit is ([\d,]+)\.$/, (s, m) => s.tooManyRows(m[1]!, m[2]!)],
  [/^Custom field (\d+)$/, (s, m) => s.columnCustom(m[1]!)],
  [/^Scheduling is limited to (\d+) days ahead\.$/, (s, m) => s.scheduleTooFar(m[1]!)],
  [
    /^This send has ([\d,]+) unique destinations, above the self-service limit of ([\d,]+)\. Request a bulk quote for a list this size\.$/,
    (s, m) => s.overSelfServiceLimit(m[1]!, m[2]!),
  ],
  [
    /^This send needs (\d+) destinations but only (\d+) remain in today's limit \((\d+)\)\.$/,
    (s, m) => s.dailyQuota(m[1]!, m[2]!, m[3]!),
  ],
  [
    /^This send needs (\d+) destinations but only (\d+) remain in this month's limit \((\d+)\)\.$/,
    (s, m) => s.monthlyQuota(m[1]!, m[2]!, m[3]!),
  ],
  [/^This message is (\d+) segments; the limit is (\d+)\.$/, (s, m) => s.tooManySegments(m[1]!, m[2]!)],
  [
    /^This campaign is ([a-z ]+), not awaiting approval\.$/,
    (s, m, t) => s.notAwaitingApproval(labelFor(t.status.campaign, m[1]!)),
  ],
  [/^That code did not match\. (\d+) attempts? left\.$/, (s, m) => s.codeMismatchAttemptsLeft(m[1]!)],
  [/^You have already applied for (.+)\.$/, (s, m) => s.alreadyApplied(m[1]!)],
  [/^An application can hold at most (\d+) files\.$/, (s, m) => s.tooManyDocuments(m[1]!)],
  [/^This payment is already ([a-z ]+)\.$/, (s, m, t) => s.paymentAlready(labelFor(t.status.payment, m[1]!))],
  [/^The gateway event was not accepted \((.+)\)\.$/, (s, m) => s.gatewayNotAccepted(m[1]!)],
  [/^(.+) approved \(demo mode only\)\.$/, (s, m) => s.senderApprovedDemo(m[1]!)],
  // Last: the policy editor's "field: problem", where only the problem is wording.
  [/^([A-Za-z0-9_.]+): (.+)$/, (s, m, t) => s.policyIssue(m[1]!, localizeServerText(m[2]!, t))],
];

export function localizeServerText(text: string, t: Dictionary): string;
export function localizeServerText(text: string | null | undefined, t: Dictionary): string | null;
export function localizeServerText(text: string | null | undefined, t: Dictionary): string | null {
  if (text == null) return null;

  const key = EXACT.get(text);
  if (key) return t.serverText[key] as string;

  for (const [pattern, render] of PATTERNS) {
    const match = text.match(pattern);
    if (match) return render(t.serverText, match, t);
  }
  return text;
}
