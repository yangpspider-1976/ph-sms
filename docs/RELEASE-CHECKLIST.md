# Release checklist

The work request's last three gates, as one list: **staging acceptance**, **pilot
readiness** and **production release** ("signed release checklist, tagged
version, migration plan and tested rollback"). Copy this file into the release
notes for each release and tick it there; leave this template unticked.

Nothing here has been done for a production release yet. The repository has no
version tags, and `package.json` is at `0.1.0`.

## 1. Staging acceptance

- [ ] The SMS partner's sandbox is connected (`APP_MODE=PARTNER_SANDBOX`) on a
      staging environment separate from the demo, and the
      [adapter tests](ADAPTER-CONTRACT.md#testing-an-adapter) pass with sandbox
      credentials: immediate, scheduled, retry, timeout, duplicate and
      delivery-receipt cases.
- [ ] Security tests run against staging; findings triaged in
      [FINAL-DEFECT-REPORT.md](FINAL-DEFECT-REPORT.md).
- [ ] User acceptance signed: the tester's run of the testing guide and the
      [UAT checklist](UAT-CHECKLIST.md), and the business owner's design approval.
- [ ] Backup restore demonstrated with the hosting provider's own tooling,
      following [RUNBOOK.md](RUNBOOK.md#restore-procedure), including the opt-out
      journal.
- [ ] Rollback demonstrated (section 4 below).

## 2. Pilot readiness

- [ ] Only approved companies have access; self-service limits set
      conservatively in Admin → Settings.
- [ ] Monitoring watches `/api/health?full=1`, and the alerts in
      [MONITORING.md](MONITORING.md) reach two named people.
- [ ] Support and incident contacts written down: ours, the SMS partner's and
      the payment provider's.
- [ ] Every platform admin is enrolled in two-step sign-in (`/admin/mfa`).

## 3. Production release

### Before tagging

- [ ] All checks pass on the release commit: `npm run typecheck`, `npm test`,
      `npm run e2e` (which also builds the production bundle).
- [ ] A dependency scan (`npm audit`) has been run and triaged, and the result
      recorded in [SECURITY-PRIVACY-CHECKLIST.md](SECURITY-PRIVACY-CHECKLIST.md).
- [ ] Every open defect has a disposition: fixed, accepted, or deferred with an
      owner.
- [ ] [LIVE-READINESS.md](LIVE-READINESS.md) has no unticked item that blocks
      this release.

### Version and tag

- [ ] Set `version` in `package.json` (first release `1.0.0`) and commit.
- [ ] Tag that exact reviewed commit with an annotated tag, and push the tag:
      ```bash
      git tag -a v1.0.0 -m "PH SMS 1.0.0"
      git push origin v1.0.0
      ```
- [ ] Release notes list the changes since the previous tag
      (`git log --oneline <previous-tag>..v1.0.0`) and attach this checklist,
      ticked.

### Migration plan

- [ ] List the migrations this release adds:
      `git diff --name-only <previous-tag>..v1.0.0 -- drizzle/`.
- [ ] Confirm each one is additive (new tables or nullable columns, nothing
      dropped or renamed), so the previous version still runs against the new
      schema. A migration that is not additive needs its own written plan.
- [ ] Back up the database, and export the opt-out journal
      (`npm run export-suppressions`), immediately before migrating.
- [ ] Apply the migrations:
      - on Vercel, the production build runs them (`npm run vercel-build`);
      - on a self-managed server, run `npm run db:migrate`, then restart the web
        process and the worker (`npm run worker`).
- [ ] After deploying, `/api/health?full=1` is clean and one test message is
      accepted by the partner.

### Sign-off

| Role | Name | Date | Signature |
|---|---|---|---|
| Developer | | | |
| Tester | | | |
| Business owner | | | |

## 4. Rollback plan and rehearsal

### Rolling back the application

The schema stays where it is; only the application goes back. This works
because migrations are additive.

1. Pause dispatch so nothing new leaves while versions change (see
   [DEPLOYMENT.md](DEPLOYMENT.md) for the switches on Vercel; on a server, stop
   the worker).
2. Deploy the previous tag: Vercel's Instant Rollback to the previous production
   deployment, or check out the previous tag on the server and restart.
   **Instant Rollback does not roll back migrations**, and it must not: keep the
   new tables and columns.
3. Check `/api/health?full=1`, then resume dispatch.
4. Reconcile any submissions left UNKNOWN during the switch
   ([RUNBOOK.md](RUNBOOK.md#reconciling-unknown-submissions)) before retrying
   anything.

Restore the database only for data loss or corruption, never to undo a release;
follow the runbook's restore procedure.

### Rehearsal on staging

The work request asks for "release rollback demonstrated in staging". Record the
date, both versions and the result in the release notes.

1. Deploy the previous release to staging and create test data: a contact, a
   sent campaign, a scheduled campaign and a credit purchase.
2. Deploy the new release, so its migrations apply. Confirm the test data is
   intact and the new features work.
3. Create more test data on the new release.
4. Roll the application back as above. Confirm the old version signs in, shows
   all the test data, sends a message, and runs the scheduled campaign at its
   time.
5. Roll forward to the new release again and confirm nothing was lost.
6. Note anything that broke. A failure here means a migration was not additive,
   and the release must not go out until it is fixed.
