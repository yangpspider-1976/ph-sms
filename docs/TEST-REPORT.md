# Test report

Updated 2026-12-24 (Asia/Manila), based on actual local runs with fresh test
databases. On 2026-12-24 both suites, the build, the type check and the whitespace
check were run again after Tests 17 to 24 of the testing guide were added to the
browser suite and the message for a sender ID explanation under 20 characters was
made clear (UI-03); there were no new migrations. On 2026-12-21 every check below
was run again after three changes: the
counts on the Campaigns list (UI-02), early delivery receipts (BLIPLY-03) and
documents on sender ID applications (WR-06), all described in
[FINAL-DEFECT-REPORT.md](FINAL-DEFECT-REPORT.md). On 2026-12-17 they were run
after the Bliply adapter, the SMPP relay and the sending-rule changes were added
(BLIPLY-01). Before that, every check was run after the work-request gaps were
closed (WR-01 to WR-05 and REV-07),
with migrations 0007 to 0009 applied; the message-counter fix (UI-01) was also
verified on its own. On 2026-11-23 they were run after packages with known security problems were updated, Next.js
16.3.5 to 16.4.6 among them (see the dependency scan in
[SECURITY-PRIVACY-CHECKLIST.md](SECURITY-PRIVACY-CHECKLIST.md)). The 2026-11-20
runs followed the review fixes of 2026-11-19 (see
[FINAL-DEFECT-REPORT.md](FINAL-DEFECT-REPORT.md), REV-01 to REV-06).

| Check | Result |
|---|---|
| Unit/integration suite (`npm test`) | **542 passed**, 42 files |
| Browser suite (`npm run e2e`) | **97 passed**, 12 specs, Chromium, real PostgreSQL and mock worker |
| Production build | **Passed**, executed by the Playwright web-server setup before the successful browser run |
| TypeScript (`npm run typecheck`) | **Passed** |
| Patch whitespace (`git diff --check`) | **Passed** |
| Migrations | `0007_operational_controls`, `0008_campaign_drafts_and_review`, `0009_abuse_complaints` and `0010_sender_documents` applied to fresh test databases; all four only add types, columns or tables, so the previous release still runs against them |

## Environment and boundaries

Windows, Node 24.19.0, PostgreSQL 18. The unit/integration database is `ph_sms_test`;
the browser database is `ph_sms_e2e`. Both use UTF-8 and are separate from the
existing local demo records. Tests reset their own fixtures. No production system
or live provider was exercised. Browser tests build and serve the production
Next.js app with MOCK adapters and run a separate dispatch worker.

## New behavior verified

Added 2026-12-21:

- Documents on a sender ID application: what a file is comes from its own first
  bytes, not its name. A wrong type, an empty file, a file over 4 MiB and an
  eleventh file are refused; exactly 4 MiB goes through the browser. Files are
  stored encrypted and come back unchanged.
- Only the business's Owner and Organization Admins and a platform admin can open
  a file: a Viewer gets 403, another organization 404 and a signed-out visitor
  401. Adding and removing stop at the decision, and files sent at the same
  moment cannot pass the limit of ten. The organization checks, the check that
  the application is still waiting and the lock were each taken out once, and a
  test failed each time.
- Key rotation and the 90-day deletion cover the files. A rejected name can be
  applied for again and keeps its files. The page passes the accessibility scan,
  and the form is checked in Korean.
- The Campaigns list shows each campaign's own accepted and delivered counts.
- A delivery receipt that arrives before our own result is saved is applied
  afterwards, once, with the refund when the message was refused.

Added 2026-12-17, for Bliply:

- The relay splits and encodes text exactly as the platform counts and prices
  it, for GSM, extended GSM and Unicode. It reads Bliply's receipts and
  combines a long message's parts into one result.
- Against a scripted fake SMSC, it binds, sends, reconnects, backs off when
  throttled, and never sends a repeated key twice. It answers `UNKNOWN` when an
  answer is missing, keeps receipts on disk until the platform takes them, and
  signs them.
- End to end, the platform sends through the relay to the fake SMSC and
  records delivery from the signed receipt. Forged or stale receipts are
  refused.
- Emoji are refused for a provider without emoji support. Promotional sends are
  refused at quote time outside sending hours; a running campaign pauses at the
  close of the window and resumes when it opens. A message Bliply refuses after
  accepting it is refunded once. A balance refusal fails the `provider_balance`
  check. Receipts missing after the cutoff are marked not available.

Earlier:

- Personalized fields are resolved per recipient; mixed GSM/Unicode lengths are
  priced exactly. Contact edits cannot change reviewed snapshots. Missing data,
  unsupported tokens, modified snapshots, rendered content violations and
  cross-tenant values are refused. Retention removes the new personal text.
- Promotional sending is refused while the admin switch is off (the default), at
  the quote and again at confirmation (requirement 13). With it on, promotional
  consent is required at quote, confirmation and dispatch; withdrawn consent and
  later opt-outs prevent sending/charging.
- CSV column remapping feeds a real personalized promotional browser send, with
  the switch turned on for that test and back off after it.
- A run that stops early releases its claim; one that went through every
  message keeps its lease, so an unqueryable UNKNOWN or a temporary failure is
  not re-run every second.
- Reports use tenant scope, inclusive Manila end dates and validated filters;
  aggregate totals distinguish charged amounts from authorization. Korean CSVs
  are formula-safe and exports audited.
- Email overrides/defaults/reset, unsupported syntax/header validation and audit
  events are tested. Inquiry notifications cover concurrency, repeated saves,
  assignment, localization and transactional rollback in the mail sink.
- Pricing reset/resave and concurrent changes preserve version history.
- Provider admission is shared across concurrent callers. Deadline-limited work
  remains pending, uncharged, with no consumed delivery attempt and no stranded
  lease. Alert rules report only observed unhealthy signals.
- Admin export, refused-download localization, Korean sample download/re-import,
  email editing and pricing save/reset pass in a real browser.
- Existing billing/ledger, reservation, idempotency, UNKNOWN reconciliation,
  webhook ordering, auth/RBAC, team, contact groups and localization regressions
  remain part of the complete suite.

## Browser coverage

The 12 specs cover accessibility, bulk inquiries, signup-to-send, exports,
contact groups, localization, the newly completed features, responsive layout,
scheduling/cancellation, sender ID documents, templates and the supplied testing
guide, Tests 1 to 24 with only Test 16's slow cases left out (plus the
suite's global setup/teardown are separate support files). Accessibility checks
cover the new Reports, Pricing, Emails and Health pages. Phone/tablet checks
assert no horizontal document overflow. Scheduling is checked with browser
zones Asia/Seoul and America/Los_Angeles while input remains Manila time.

Initial browser failures exposed ambiguous old Message/Pipeline selectors and
an outdated case-sensitive inquiry-confirmation assertion; those tests were
updated to the new controls/wording. The latest complete run passed all 97.
The guide's Tests 21, 22 and 24 go on with the business Test 9 signs up, as the
guide tells testers to: sign-ups are limited to five an hour from one address,
and signing up a new business for each test used the limit up.

## What this does not prove

- Gideon's guide acceptance or business-owner design approval.
- Real phone/carrier delivery, partner throughput, provider charging, payment
  settlement or SMTP delivery; those integrations remain deferred. The relay
  was tested only against a fake SMSC, not against Bliply. The first real
  sends are listed in [SMPP-RELAY.md](SMPP-RELAY.md).
- Independent penetration testing, an independent dependency review (only the
  automated `npm audit` scan of 2026-11-23 was run), legal/privacy
  approval, manual screen-reader use or physical-device testing.
- Managed-provider restore, production rollback, monitoring delivery or on-call
  response; the new documents specify the later procedures and acceptance gates.
- Korean writes to the existing WIN1252 local demo database. Migrations were
  applied without resetting its data; Korean storage needs a UTF-8 database.

Open items and ownership: [FINAL-DEFECT-REPORT.md](FINAL-DEFECT-REPORT.md).
Human acceptance: [UAT-CHECKLIST.md](UAT-CHECKLIST.md).
