# Final defect report — demo feature completion

Updated 2026-12-24 (Asia/Manila). Scope: the requested remaining demo features and
handover documents, with later findings added as they were fixed. This is an
engineering report; client UAT sign-off remains open. See
[TEST-REPORT.md](TEST-REPORT.md) for final automated results.

## Fixed in this change

| ID | Defect / gap | Resolution and evidence |
|---|---|---|
| DEMO-01 | Admin Overview export did nothing | Authenticated, rate-limited, audited CSV route; browser download check |
| DEMO-02 | File contents and download/upload errors stayed English | Dictionary-backed export fields/status/reasons and refusal HTML; Korean sample re-import and browser checks |
| DEMO-03 | Scheduling across time zones was difficult to compare | Current Manila clock beside schedule; existing Seoul/Los Angeles browser cases |
| SEND-01 | Personalization rejected by design | Saved contact fields, exact rendered segment/cost pricing, encrypted immutable snapshots, privacy jobs and domain/browser regressions |
| SEND-02 | The promotional route was fixed in code | Admin → Settings → Promotional messages, off by default so promotions keep the inquiry route the client's request specifies; when on, consent is checked at the quote, at confirmation and before dispatch, with suppression |
| DATA-01 | Unrecognized CSV columns could not be mapped | Explicit matching/ignore controls, preview, server validation and mapping-to-send browser journey |
| ADMIN-01 | Email wording could not be edited | Localized admin editor, validation, preview, audit and reset; protected actions |
| ADMIN-02 | Inquiry status changes did not notify people | Serialized change detection; localized customer/assigned-operator mail; repeated/concurrent saves do not duplicate the change notification |
| ADMIN-03 | Resetting a price then saving reused a history version | Allocate from retained history and serialize per-key updates; reset/resave and concurrency tests |
| REPORT-01 | No dedicated Reports page | Tenant-scoped filtering, aggregates, pagination and matching audited export; Manila boundary/isolation tests |
| OPS-01 | No shared provider pace | Database admission clock across workers; bounded run pauses before SUBMITTING and releases its lease without charge/retry consumption |
| OPS-02 | Monitoring had no alert definitions | Dashboard, active severity/response links, JSON alert list and documented external routing work |
| LOC-01 | Korean support-confirmation subject remained untranslated | Localized subject; dictionary coverage test |
| SEC-01 | A same-origin referrer path beginning // could create an external back link | Refused-download page rejects protocol-relative paths; regression test |
| QA-01 | Older browser selectors became ambiguous with new controls | Use explicit Message and Pipeline status labels; update changed inquiry wording assertion |
| REV-01 | Found in review (2026-11-19): promotional self-service had been switched on for every business | Restored the inquiry route as the default behind the admin switch (SEND-02); requirement 13's test restored |
| REV-02 | Found in review: a campaign whose message stayed UNKNOWN (a provider that cannot be queried, as the partner adapter is) was re-run about every second, indefinitely, with its attempts reset; a temporary failure was retried every second instead of after the lease | A claim is released early only when a run stopped early (deadline or no provider slot); otherwise it keeps its lease, as before; regression tests fail on the earlier behaviour |
| REV-03 | Found in review: the review showed the first five messages, not the longest (MSG-03) | The longest message is always among the samples, marked; tested |
| REV-04 | Found in review: a personalized test send failed unless the member's number was a saved contact | Filled from the receiving member's contact, or their profile name for the name fields; a missing custom field is refused with its own message; tested |
| REV-05 | Found in review: the send page estimated with the built-in price, not the admin's | The page reads the settings in force, as the quote does |
| UI-01 | Found in the testing-guide run of 2026-11-23 (Test 3 step 5): the message counter counted an emoji as one character, though the SMS, its segments and its price count two | The Send SMS counter, its phone preview and the template form show the units the SMS uses; the guide's wording for that step was corrected |
| UI-02 | Found 2026-12-18: the Campaigns list showed 0 accepted and 0 delivered for every campaign. In a query without joins Drizzle leaves the table name off columns in a `sql` template, so the counting subquery compared a message's campaign with the message's own id | Counted with `$count` and ordinary conditions; a test with campaigns that have different counts, and a check of the list in the core browser journey. The campaign's own page, reports and exports were right |
| UI-03 | Found 2026-12-24 while walking the new testing-guide Test 24: a sender ID explanation under 20 characters was refused with “Explain how this name relates to your registered business.”, which does not say what is wrong with a short one that does explain it | The message now says “Explain in at least 20 characters how this name relates to your registered business.”, in English and Korean. Guide Test 9 step 9 asks for 20 characters or more, and its browser check tries a shorter one first |
| WR-01 | Found against the work request (2026-12-04): a campaign the content checks flagged was always released inside the organization, even where platform policy needs an admin decision (MSG-05) | A content-policy setting (off by default) that holds flagged campaigns for a Platform Admin, who releases or stops them with an incident note; tested |
| WR-02 | Daily and monthly credit limits per organization were not enforced (administration controls) | Limits editable in Admin → Customers and checked when a campaign is submitted, including two sends competing for the same budget; tested |
| WR-03 | Send SMS read an uploaded CSV differently from Contacts (REC-02) | The send flow uses the Contacts parser and column matching; quoted fields tested |
| WR-04 | Retention did not cover contacts, drafts or resolved complaints (SEC-08) | The daily job also expires contacts after the contact retention period (730 days), drafts, resolved complaints and old quote recipient lists, using the admin's settings |
| WR-05 | Smaller missing pieces | Saved drafts; password reset; expected messages per month at sign-up (AUTH-03) and on bulk inquiries; admin-editable credit packages and credit adjustments; abuse complaint handling; a delivery failure-rate alert; exponential retry backoff, so the guide's number ending 9003 now takes about 15 minutes to be rejected |
| WR-06 | Found against the work request (administration controls: "Sender-ID status and supporting documents") and needed by the networks for every sender name: an application took only a short note | Added 2026-12-21. A business attaches the authorization letter, SEC or DTI papers, GIS and valid IDs when it applies or while the application waits; files are encrypted, opened by the reviewer in the browser, and deleted 90 days after the decision. A rejected name can now be applied for again; before, it was blocked for that business for good. The reviewer's page lists waiting applications first; it used to show the 50 newest names of any status, so one that waited long enough dropped out of sight, and its papers would never have been deleted. Tested, including who is refused |
| BLIPLY-01 | Added 2026-12-17: Bliply sends only over SMPP, from one whitelisted IP; refuses emoji; limits promotions to 7 AM–9 PM; refuses some accepted messages later; loses receipts during disconnections | SMPP relay in `relay/` and `BliplySmsProvider` (`SMS_PROVIDER=bliply`); emoji refusal; promotional sending hours at quote and dispatch; automatic refund for a refused message; `provider_balance` alert; missing-receipt cutoff. Unit, relay and end-to-end tests against a fake SMSC. Deployment and first phone tests in [SMPP-RELAY.md](SMPP-RELAY.md) |
| BLIPLY-03 | Found 2026-12-21: a receipt that arrived before our own send result was saved was set aside and never applied, because nothing ran the retry; run by hand, the retry lost that Bliply had refused the message, so the customer was not refunded | Every dispatch run ends with the retry and the worker repeats it every 10 minutes (the scheduled dispatch each time it runs); events are mapped again from their stored payload; tests for a receipt that beats the write, an early refusal and its single refund |
| REV-07 | Found in review (2026-12-07): the public demo mail box had been narrowed to verification and invitation emails, hiding the inquiry update the testing guide checks (Test 11 step 4); a browser test opened an admin page before sign-in finished | The mail box hides only password-reset links, which must never be public; Test 11 step 4 is now an automated check; the test waits for sign-in |
| REV-06 | Found in review: smaller gaps | CONSENT_MISSING shown by its label; Emails page labels styled; its reset no longer loads both dictionaries in the browser; the acceptance checklist names the current guide |

## Open limitations and acceptance work

| ID | State / owner | Required next evidence |
|---|---|---|
| ENV-01 | Existing local `ph_sms` database is WIN1252; engineering/environment owner | Move preserved data to UTF-8 before saving Korean text there. This change did not reset or replace that database. Additive migration was applied; isolated test databases are UTF-8. |
| UAT-01 | Gideon: pending (the 24 December guide is ready for his next run) | Run the 24 December testing guide, in which Tests 17–24 are new since his 11 November run, and complete [UAT-CHECKLIST.md](UAT-CHECKLIST.md). Claude ran Tests 17–19 on the live demo on 2026-11-23 and Test 24's checks on 2026-12-24; neither is human acceptance |
| DESIGN-01 | Business owner: pending | Accept or return feedback on the design, including new pages |
| A11Y-01 | Human accessibility review: pending | Real device and screen-reader review; automated axe/responsive tests are not a manual audit |
| LIVE-01 | Explicitly deferred by user | Provider contracts/integrations, commercial/privacy approval, managed infrastructure, external email/alerts and sandbox UAT; see [implementation progress](../IMPLEMENTATION_STATUS.md) |
| SECURITY-01 | Independent review: pending | Security/privacy sign-off and release-specific dependency scan; no independent audit was performed |
| BLIPLY-02 | Bliply's answers pending; engineering | Many sender names on one account, billing of refused messages, Unicode on every network and the agreed rate. Then a relay server with a fixed IP, whitelisting, and the first phone tests in [SMPP-RELAY.md](SMPP-RELAY.md). The test-send mobile code counts as OTP for Bliply, which needs a separate account: still to decide |

No live SMS, payment capture, external mail delivery or deployment was exercised.
Demo inquiry emails are checked in the database sink. No messages were sent to
Gideon, the business owner or other external contacts. All open items above must
retain their owner and disposition in the eventual release record.
