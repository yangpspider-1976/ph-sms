import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * The papers on a sender ID application, from the business attaching them to
 * the reviewer reading them. They include government IDs, so who is refused is
 * tested as carefully as who is let in.
 */

const PDF = Buffer.from("%PDF-1.4\n% sample authorization letter\n%%EOF\n", "latin1");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const LETTER = { name: "letter.pdf", mimeType: "application/pdf", buffer: PDF };
const CERTIFICATE = { name: "sec-certificate.pdf", mimeType: "application/pdf", buffer: PDF };
const PASSPORT = { name: "passport.png", mimeType: "image/png", buffer: PNG };
const UMID = { name: "umid.png", mimeType: "image/png", buffer: PNG };

const RELATION = "This is our registered trading name.";

/** Unique per run, and within the eleven characters a sender ID may have. */
const senderName = () =>
  `D${Date.now().toString(36).slice(-6)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase();

async function signIn(browser: Browser, email: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/login");
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Password").fill("DemoPass123!");
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForURL(/\/(app|admin)/);
  return page;
}

async function openForm(page: Page, name: string) {
  await page.goto("/app/settings/senders");
  await page.getByLabel("Sender ID").fill(name);
  await page.getByLabel("How does this relate to your business?").fill(RELATION);
}

const apply = (page: Page) => page.getByRole("button", { name: "Apply for review" }).click();

/** One application's papers, on either side. */
const papers = (page: Page, name: string) => page.getByRole("group", { name: `Documents: ${name}` });

/** One application: on the business's page a row of the list, on the reviewer's a card. */
const application = (page: Page, name: string) =>
  page.locator("div.divide-y > div").filter({ has: page.getByText(name, { exact: true }) });

const link = async (page: Page, name: string, file: string) =>
  (await papers(page, name).getByRole("link", { name: file }).getAttribute("href"))!;

/**
 * Opens an address as this page's user, from inside the page: Playwright's own
 * request client leaves the secure session cookie out over plain http.
 */
const open = (page: Page, url: string) =>
  page.evaluate(async (address) => {
    const response = await fetch(address);
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers) as Record<string, string>,
      body: String.fromCharCode(...new Uint8Array(await response.arrayBuffer())),
    };
  }, url);

test("a business attaches its papers and the reviewer reads them", async ({ browser }) => {
  const name = senderName();
  const owner = await signIn(browser, "owner@demo.test");

  /* --- Applying, with two of the three papers -------------------------- */

  await openForm(owner, name);
  await expect(owner.getByText("Demo site: attach sample files only")).toBeVisible();
  await owner.getByLabel("Authorization letter", { exact: true }).setInputFiles(LETTER);
  await owner
    .getByLabel("Valid IDs of the signatory", { exact: true })
    .setInputFiles([PASSPORT, UMID]);
  await expect(owner.getByText("2 files: passport.png, umid.png")).toBeVisible();
  await apply(owner);
  await expect(owner.getByText(`${name} submitted for review.`)).toBeVisible();

  const mine = papers(owner, name);
  await expect(mine.getByRole("link")).toHaveText([
    /^letter\.pdf/,
    /^passport\.png/,
    /^umid\.png/,
  ]);
  await expect(mine.getByText("Still needed: SEC or DTI registration.")).toBeVisible();
  // The form is ready for another name, with nothing left chosen in it.
  await expect(owner.getByText("2 files:")).toHaveCount(0);

  /* --- Adding what was missing, and taking one away -------------------- */

  await mine.getByLabel("Add file: SEC or DTI registration").setInputFiles(CERTIFICATE);
  await expect(mine.getByRole("link", { name: "sec-certificate.pdf" })).toBeVisible();
  await expect(mine.getByText("Still needed")).toHaveCount(0);
  await mine.getByRole("button", { name: "Remove umid.png" }).click();
  await expect(mine.getByRole("link", { name: "umid.png" })).toHaveCount(0);

  const scan = await new AxeBuilder({ page: owner })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(scan.violations).toEqual([]);

  /* --- The reviewer reads them, and turns the application down --------- */

  const admin = await signIn(browser, "admin@phsms.test");
  await admin.goto("/admin/senders");
  await expect(papers(admin, name).getByRole("link")).toHaveCount(3);
  await expect(papers(admin, name).getByRole("button")).toHaveCount(0);
  await expect(admin.getByText("Attached files are not checked for viruses.")).toBeVisible();

  const pdf = await open(admin, await link(admin, name, "letter.pdf"));
  expect(pdf.status).toBe(200);
  expect(pdf.headers).toMatchObject({
    "content-type": "application/pdf",
    "content-disposition": `inline; filename="${name.toLowerCase()}-authorization-letter.pdf"`,
    "cache-control": "private, no-store, max-age=0",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });
  expect(pdf.body).toBe(PDF.toString("latin1"));

  const image = await open(admin, await link(admin, name, "passport.png"));
  expect(image.headers["content-type"]).toBe("image/png");
  expect(image.headers["content-security-policy"]).toContain("sandbox");
  expect(image.body).toBe(PNG.toString("latin1"));

  const card = application(admin, name);
  await card.getByLabel("Decision").selectOption("REJECTED");
  await card.getByLabel("Reason").fill("The letter is not signed.");
  await card.getByRole("button", { name: `Record for ${name}` }).click();
  const decided = admin.getByRole("row").filter({ hasText: name });
  await decided.getByText("3 documents").click();
  await expect(decided.getByRole("link", { name: "letter.pdf" })).toBeVisible();

  /* --- The business sees why, and applies again with a better letter --- */

  await owner.reload();
  await expect(application(owner, name).getByText("The letter is not signed.")).toBeVisible();
  await expect(
    application(owner, name).getByText("You can apply again with the same name."),
  ).toBeVisible();
  // Decided on, so it stays as the reviewer saw it.
  await expect(mine.getByRole("link")).toHaveCount(3);
  await expect(mine.getByRole("button")).toHaveCount(0);
  await expect(mine.locator("input")).toHaveCount(0);

  await openForm(owner, name);
  await owner
    .getByLabel("Authorization letter", { exact: true })
    .setInputFiles({ ...LETTER, name: "signed letter.pdf" });
  await apply(owner);
  await expect(owner.getByText(`${name} submitted for review.`)).toBeVisible();
  await expect(application(owner, name).getByText("Awaiting review")).toBeVisible();
  await expect(mine.getByRole("link")).toHaveCount(4);
  await mine.getByRole("button", { name: "Remove letter.pdf", exact: true }).click();
  await expect(mine.getByRole("link")).toHaveCount(3);

  /* --- What was opened and decided is on record ------------------------ */

  await admin.goto("/admin/audit?action=sender_document_opened");
  await expect(admin.getByRole("row").filter({ hasText: name }).first()).toBeVisible();
  await admin.goto("/admin/audit?action=sender_decision");
  await expect(
    admin
      .getByRole("row")
      .filter({ hasText: `sender=${name} · decision=REJECTED · documentsMissing=none` }),
  ).toBeVisible();
});

test("only the business's owner and admins, and the reviewer, can open a paper", async ({
  browser,
}) => {
  const name = senderName();
  const owner = await signIn(browser, "owner@demo.test");
  await openForm(owner, name);
  await owner.getByLabel("Valid IDs of the signatory", { exact: true }).setInputFiles(PASSPORT);
  await apply(owner);
  await expect(papers(owner, name).getByRole("link")).toHaveCount(1);
  const href = await link(owner, name, "passport.png");
  expect((await open(owner, href)).status).toBe(200);

  // The same business, but a role that cannot apply: not even the file names.
  const viewer = await signIn(browser, "viewer@demo.test");
  await viewer.goto("/app/settings/senders");
  await expect(viewer.getByText(name, { exact: true })).toBeVisible();
  await expect(papers(viewer, name)).toHaveCount(0);
  await expect(viewer.getByText("passport.png")).toHaveCount(0);

  const stranger = await signIn(browser, "owner@demoretail.test");
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto("/login");
  for (const [page, status] of [
    [viewer, 403],
    [stranger, 404],
    [visitor, 401],
  ] as const) {
    const refused = await open(page, href);
    expect(refused.status).toBe(status);
    expect(refused.headers["content-type"]).toContain("text/html");
  }

  // The reviewer's address opens every business's papers, so it is for reviewers only.
  const reviewer = href.replace("/app/settings/senders/", "/admin/senders/");
  for (const page of [owner, stranger, visitor]) {
    const refused = await open(page, reviewer);
    expect(refused.headers["content-type"]).toContain("text/html");
    expect(refused.body).not.toContain("PNG");
  }

  for (const id of ["00000000-0000-4000-8000-000000000000", "not-an-id"]) {
    const missing = await open(owner, `/app/settings/senders/documents/${id}`);
    expect(missing.status).toBe(404);
    expect(missing.body).toContain("That document is no longer there.");
  }
});

test("a file that will not do is named, with the reason", async ({ browser }) => {
  const name = senderName();
  const page = await signIn(browser, "owner@demo.test");

  // Found before anything is sent, so the application waits for a better file.
  await openForm(page, name);
  const letter = page.getByLabel("Authorization letter", { exact: true });
  await letter.setInputFiles({ name: "letter.docx", mimeType: "", buffer: Buffer.from("words") });
  await apply(page);
  await expect(page.getByText("letter.docx: Attach a PDF, JPG or PNG file.")).toBeVisible();
  await letter.setInputFiles({ ...LETTER, buffer: Buffer.alloc(4 * 1024 * 1024 + 1, PDF) });
  await apply(page);
  await expect(page.getByText("letter.pdf: That file is larger than the 4 MiB limit.")).toBeVisible();
  await expect(page.getByLabel("Sender ID")).toHaveValue(name);
  await expect(papers(page, name)).toHaveCount(0);

  // Called a PDF, but not one: only the server can tell. The rest still goes.
  await letter.setInputFiles({ ...LETTER, buffer: Buffer.from("<html>not a letter</html>") });
  await page.getByLabel("SEC or DTI registration", { exact: true }).setInputFiles(CERTIFICATE);
  await apply(page);
  await expect(page.getByText("Some files were not attached")).toBeVisible();
  await expect(page.getByText("letter.pdf: Attach a PDF, JPG or PNG file.")).toBeVisible();
  await expect(papers(page, name).getByRole("link")).toHaveText([/^sec-certificate\.pdf/]);

  // The largest file allowed does go through.
  await papers(page, name)
    .getByLabel("Add file: Authorization letter")
    .setInputFiles({ ...LETTER, buffer: Buffer.concat([PDF, Buffer.alloc(4 * 1024 * 1024 - PDF.length)]) });
  await expect(papers(page, name).getByText("4 MiB")).toBeVisible();
});

test("the papers are explained in Korean too", async ({ browser }) => {
  const name = senderName();
  const page = await signIn(browser, "owner@demo.test");
  await openForm(page, name);
  await apply(page);
  await expect(papers(page, name)).toBeVisible();

  await page.getByLabel("Change language").selectOption("ko");
  const mine = page.getByRole("group", { name: `서류: ${name}` });
  await expect(mine).toContainText(
    "아직 필요한 서류: 위임장(LOA), SEC 또는 DTI 등록증, 서명자의 유효한 신분증",
  );
  await mine
    .getByLabel("파일 추가: 위임장(LOA)")
    .setInputFiles({ ...LETTER, buffer: Buffer.from("not a letter") });
  await expect(page.getByText("letter.pdf: PDF, JPG 또는 PNG 파일을 첨부하세요.")).toBeVisible();
  await expect(page.getByText("데모 사이트입니다. 샘플 파일만 첨부하세요")).toBeVisible();
});
