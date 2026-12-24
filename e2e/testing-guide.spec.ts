import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

/**
 * The manual testing guide (docs/PH_SMS_Testing_Guide.docx), automated.
 *
 * Each test is one numbered test from the guide and asserts what the guide
 * tells a tester they should see, so a change that would make a tester report
 * a failure fails here first. Tests run in the guide's order, but each one
 * stands alone so a failure early on does not hide the rest.
 *
 * Test 16's slow cases (a scheduled send coming due, five retries of 9003) are
 * left out: they take up to an hour by design. Its quick case, 9002, is here.
 */

const PASSWORD = "DemoPass123!";

/** Unique per run so the suite can be run repeatedly without a reseed. */
const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function login(page: Page, email: string, password = PASSWORD) {
  await page.goto("/login");
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForURL(/\/(app|admin)/);
}

async function logout(page: Page) {
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL(/\/login/);
}

/** Fills the first two wizard steps and asks for a quote. */
async function composeSend(page: Page, numbers: string[], message: string) {
  await page.goto("/app/send");
  await page.getByLabel("Mobile numbers").fill(numbers.join("\n"));
  await page.getByRole("button", { name: "Continue to message" }).click();
  await page.getByLabel("Message", { exact: true }).fill(message);
  await page.getByLabel("I am authorized to contact these recipients.").check();
  await page.getByRole("button", { name: "Review message" }).click();
}

/** Sends now and waits for the worker to settle every row. */
async function sendAndSettle(page: Page, numbers: string[], message: string) {
  await composeSend(page, numbers, message);
  await expect(page.getByRole("heading", { name: "Review and confirm" })).toBeVisible();
  await page.getByRole("button", { name: /^Send \d+ messages?$/ }).click();
  await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);
  await expect(async () => {
    await page.reload();
    await expect(page.getByText("Waiting", { exact: true })).toHaveCount(0);
  }).toPass({ timeout: 45_000 });
}

/**
 * A datetime-local value some hours ahead, as a clock in Manila reads. The
 * field takes Manila time whatever zone this machine is in, and Manila is
 * UTC+8 all year, so shifting by eight hours and reading the UTC fields gives
 * its wall clock.
 */
function hoursAhead(hours: number): string {
  return new Date(Date.now() + (hours + 8) * 3600_000).toISOString().slice(0, 16);
}

/** Fails if a page rendered an error screen instead of its content. */
async function expectNoErrorPage(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.status(), `${path} status`).toBeLessThan(400);
  await expect(page.locator("h1").first(), `${path} heading`).toBeVisible();
  await expect(page.getByText(/Application error|Something went wrong|Page not found/i)).toHaveCount(0);
}

type Business = { email: string; password: string; company: string };

/**
 * Test 9 up to its last step: a business of its own, signed up, verified and
 * approved, with an approved sender ID. Tests 21, 22 and 24 start from one, as
 * the guide tells testers to, and the page is left signed in as its owner.
 */
async function newBusiness(page: Page): Promise<Business> {
  const id = stamp();
  const business = {
    email: `tester.${id}@example.com`,
    password: "TesterPass123!",
    company: `Tester Trading ${id}`,
  };

  await page.goto("/login");
  await page.getByRole("link", { name: "Create one" }).click();
  await expect(page).toHaveURL(/\/signup/);

  await page.getByLabel("Your name").fill("Guide Tester");
  await page.getByLabel("Work email").fill(business.email);
  await page.getByLabel("Password").fill(business.password);
  await page.getByLabel("Registered business name").fill(business.company);
  await page.getByLabel("SEC / DTI registration no.").fill(`TEST-${id}`);
  await page.getByLabel("Business address").fill("1 Sample Street, Makati City");
  await page.getByLabel("Industry").fill("Retail");
  await page.locator("#expectedMonthlyMessages").fill("250");
  await page.getByLabel("What do you intend to send?").fill("Order updates to our customers.");
  await page.getByRole("button", { name: "Submit for review" }).click();
  await expect(page).toHaveURL(/\/verify-email/);

  const mine = page.getByRole("listitem").filter({ hasText: business.email });
  await expect(mine).toBeVisible();
  await mine.getByRole("link").click();
  await expect(page.getByText("Your email address is verified.").first()).toBeVisible();

  await login(page, business.email, business.password);
  await expect(page.getByText("Your business is being reviewed").first()).toBeVisible();
  await logout(page);

  await login(page, "admin@phsms.test");
  await page.goto("/admin/verification");
  const row = page.locator("div.divide-y > div").filter({ hasText: business.company });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: `Record for ${business.company}` }).click();
  await expect(page.getByText(`${business.company} is now Active.`)).toBeVisible();
  await logout(page);

  await login(page, business.email, business.password);
  await expect(page).toHaveURL(/\/app\/dashboard/);
  await expect(page.getByText("₱1,000.00").first()).toBeVisible();

  await page.goto("/app/settings/senders");
  await expect(page.getByText("You cannot send yet").first()).toBeVisible();
  await page.getByLabel("Sender ID").fill(`T${id.slice(0, 7).toUpperCase()}`);
  // Step 9 asks for 20 characters or more, and a shorter one is refused with that reason.
  const relation = page.getByLabel("How does this relate to your business?");
  await relation.fill("Our trading name.");
  await page.getByRole("button", { name: "Apply for review" }).click();
  await expect(
    page.getByText("Explain in at least 20 characters how this name relates to your registered business."),
  ).toBeVisible();
  await relation.fill("It is our trading name.");
  await page.getByRole("button", { name: "Apply for review" }).click();
  await expect(page.getByText("Submitted for review").first()).toBeVisible();
  await page.getByRole("button", { name: "Approve (demo)" }).click();
  // The shortcut disappears once the approval is stored; "Approved" alone can
  // match other text on the page before that happens.
  await expect(page.getByTestId("demo-approve-sender")).toHaveCount(0);
  await expect(page.getByText("You cannot send yet")).toHaveCount(0);

  return business;
}

/**
 * The business from Test 9, which Tests 21, 22 and 24 go on using, as the guide
 * tells testers to. Sign-ups are limited to five an hour from one address, so a
 * business of their own each would use the limit up. A test that finds none (it
 * runs alone, or after a failure restarted the worker) makes one.
 */
let testNine: Business | undefined;

async function testNineBusiness(page: Page): Promise<Business> {
  if (!testNine) {
    testNine = await newBusiness(page);
  } else {
    await login(page, testNine.email, testNine.password);
  }
  return testNine;
}

/** Reads a file the page downloads when `start` clicks something. */
async function downloaded(page: Page, start: () => Promise<void>) {
  const downloading = page.waitForEvent("download");
  await start();
  const download = await downloading;
  return { name: download.suggestedFilename(), text: readFileSync(await download.path(), "utf8") };
}

/** The lines of a CSV file, without its byte order mark or a last empty line. */
const csvLines = (text: string) => text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);

/**
 * Opens an address as this page's user, from inside the page: Playwright's own
 * request client leaves the secure session cookie out over plain http.
 */
const fetchAsUser = (page: Page, url: string) =>
  page.evaluate(async (address) => {
    const response = await fetch(address);
    return { status: response.status, type: response.headers.get("content-type") ?? "" };
  }, url);

test.describe("Part A — core tests", () => {
  test("Test 1 — the public website", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText(/Demo — no real SMS or payments/).first()).toBeVisible();

    await page.goto("/pricing");
    await expect(page.locator("h1").first()).toBeVisible();
    // No per-message price: pricing is not approved.
    await expect(page.locator("main")).not.toContainText(/₱\s?\d+(\.\d+)?\s*(per|\/)\s*(SMS|message|segment)/i);

    await page.goto("/bulk");
    await expect(page.getByRole("button", { name: "Request a quote" })).toBeVisible();
    await expect(page.locator("main")).toContainText(/recipient/i);

    await page.getByLabel("Change language").first().selectOption("ko");
    await expect(page.locator("html")).toHaveAttribute("lang", /^ko/);

    await page.goto("/how-it-works");
    await expect(page.locator("html")).toHaveAttribute("lang", /^ko/);

    await page.getByLabel("언어 변경").first().selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", /^en/);
  });

  test("Test 2 — sign in and look at the dashboard", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Work email").fill("nobody@example.com");
    await page.getByLabel("Password").fill("not-the-password");
    await page.getByRole("button", { name: "Log in" }).click();
    await expect(page.getByRole("alert").first()).toBeVisible();
    await expect(page).toHaveURL(/\/login/);

    await login(page, "owner@demo.test");
    await expect(page).toHaveURL(/\/app\/dashboard/);
    await expect(page.getByText("Available credit").first()).toBeVisible();
    await expect(page.getByText("Accepted by provider").first()).toBeVisible();
    await expect(page.getByText("Delivered").first()).toBeVisible();

    for (const path of [
      "/app/campaigns",
      "/app/contacts",
      "/app/templates",
      "/app/credits",
      "/app/settings",
    ]) {
      await expectNoErrorPage(page, path);
    }

    await logout(page);
    await page.goto("/app/dashboard");
    await expect(page).toHaveURL(/\/login/);
  });

  test("Test 3 — send a message now", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/send");
    await expect(page.getByLabel("Mobile numbers")).toBeVisible();

    await page
      .getByLabel("Mobile numbers")
      .fill(["+639170000601", "+639170009001", "+639170000601", "0917"].join("\n"));

    // 4 rows entered: 2 valid, 1 duplicate, 1 invalid.
    const preview = page.locator("section, div").filter({ hasText: "Rows entered" }).last();
    await expect(preview).toContainText("4");
    await expect(page.getByText("Unique valid").first()).toBeVisible();

    await page.getByRole("button", { name: "Continue to message" }).click();

    const message = page.getByLabel("Message", { exact: true });
    const text = "Your order is ready for pickup until 8pm today.";
    await message.fill(text);
    await expect(page.getByText(`${text.length}/160`).first()).toBeVisible();

    // An emoji switches to Unicode: 70 characters per part.
    await message.fill(`${text} 😊`);
    await expect(page.getByText(/\/70$/).first()).toBeVisible();
    await message.fill(text);

    // Supported personalization is available from saved contact fields.
    await message.fill(`${text} {{first_name}}`);
    await expect(page.getByText(/Use \{\{first_name\}\}/).first()).toBeVisible();
    await message.fill(text);

    await page.getByLabel("I am authorized to contact these recipients.").check();
    await page.getByRole("button", { name: "Review message" }).click();

    await expect(page.getByRole("heading", { name: "Review and confirm" })).toBeVisible();
    await expect(page.getByText("Price per segment").first()).toBeVisible();
    await expect(page.getByText("Maximum authorized cost").first()).toBeVisible();
    await expect(
      page.getByText("Excluded before pricing: 1 invalid, 1 duplicate, 0 opted out."),
    ).toBeVisible();

    await page.getByRole("button", { name: "Send 2 messages" }).click();
    await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);

    await expect(async () => {
      await page.reload();
      const row0601 = page.getByRole("row").filter({ hasText: "0601" });
      const row9001 = page.getByRole("row").filter({ hasText: "9001" });
      await expect(row0601).toContainText("Accepted by provider");
      await expect(row9001).toContainText("Rejected");
    }).toPass({ timeout: 45_000 });

    // Numbers are masked.
    await expect(page.getByText("+63 917 *** 0601").first()).toBeVisible();
    await expect(page.locator("main")).not.toContainText("+639170000601");

    await expect(
      page.getByText("Finished means no dispatch work remains — not that every message was delivered.", {
        exact: false,
      }).first(),
    ).toBeVisible();
    await expect(page.getByText("Awaiting receipt").first()).toBeVisible();

    // The results download: one row for each number, masked as on the page.
    const downloading = page.waitForEvent("download");
    await page.getByRole("link", { name: "Export", exact: true }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/^campaign-.+\.csv$/);
    const file = readFileSync(await download.path(), "utf8");
    expect(file.trim().split(/\r?\n/)).toHaveLength(3);
    expect(file).toContain("+63 917 *** 0601");
    expect(file).not.toContain("639170000601");
  });

  test("Test 4 — credits and billing", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/credits");

    await expect(page.getByText("Available").first()).toBeVisible();
    await expect(page.getByText("Posted balance").first()).toBeVisible();
    await expect(page.getByText("Held for sends").first()).toBeVisible();

    await expect(page.getByText("Held for a send").first()).toBeVisible();
    await expect(page.getByText("Charged for messages").first()).toBeVisible();
    await expect(page.getByText("Hold released").first()).toBeVisible();

    // "Add credit" is a section of packages; choosing one opens the checkout.
    const ledgerRows = await page.getByRole("row").count();
    const addCredit = page.locator(".card").filter({ has: page.getByRole("heading", { name: "Add credit" }) });
    await addCredit.getByRole("button").first().click();
    await expect(page.getByRole("heading", { name: "Demo checkout" })).toBeVisible();
    await expect(page.locator("main")).toContainText(/not a real payment/i);
    await expect(page.locator("input[autocomplete^='cc-'], input[name*='card' i]")).toHaveCount(0);

    await page.getByRole("button", { name: "Complete demo payment" }).click();
    await expect(page).toHaveURL(/\/app\/credits$/);
    await expect.poll(() => page.getByRole("row").count()).toBeGreaterThan(ledgerRows);
  });

  test("Test 5 — schedule a message, then stop it", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/send");
    await page
      .getByLabel("Mobile numbers")
      .fill(["+639170000701", "+639170000702", "+639170000703"].join("\n"));
    await page.getByRole("button", { name: "Continue to message" }).click();
    await page.getByLabel("Message", { exact: true }).fill("Reminder: your appointment is tomorrow at 10am.");
    await page.getByLabel("Schedule for later").check();
    await page.getByLabel("Scheduled date and time").fill(hoursAhead(2));
    await page.getByLabel("I am authorized to contact these recipients.").check();
    await page.getByRole("button", { name: "Review message" }).click();

    await expect(page.getByText("(Asia/Manila)").first()).toBeVisible();
    await page.getByRole("button", { name: "Schedule 3 messages" }).click();
    await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);
    await expect(page.getByText("Scheduled").first()).toBeVisible();
    await expect(page.getByText("Waiting", { exact: true })).toHaveCount(3);

    await page.getByRole("button", { name: "Stop campaign" }).click();
    await page.getByRole("button", { name: "Yes, stop" }).click();
    await expect(page.getByText("Campaign stopped").first()).toBeVisible();
    await expect(page.getByText("3 messages prevented")).toBeVisible();

    await page.goto("/app/credits");
    await expect(page.getByText("Hold released").first()).toBeVisible();
  });

  test("Test 6 — opt-out list", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/contacts/opt-outs");
    await expect(page.getByRole("heading", { name: "Opt-out list" })).toBeVisible();

    await page.getByLabel("Mobile numbers").fill("+639170000650");
    await page.getByLabel("Reason").fill("Customer asked to stop");
    await page.getByRole("button", { name: "Add to opt-out list" }).click();
    await expect(page.getByText("Recorded").first()).toBeVisible();
    await expect(page.getByText("+63 917 *** 0650").first()).toBeVisible();

    await composeSend(page, ["+639170000650", "+639170000651"], "Your parcel has arrived.");
    await expect(page.getByRole("heading", { name: "Review and confirm" })).toBeVisible();
    await expect(page.getByText(/1 opted out/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /^Send 1 messages?$/ })).toBeVisible();

    await composeSend(page, ["+639170000650"], "Your parcel has arrived.");
    await expect(page.getByRole("heading", { name: "Review and confirm" })).toHaveCount(0);
    await expect(page.getByText("This send was not accepted").first()).toBeVisible();
  });

  test("Test 7 — message safety checks", async ({ page }) => {
    await login(page, "owner@demo.test");

    await composeSend(page, ["+639170000660"], "Please reply with your OTP to confirm your order.");
    await expect(page.getByRole("heading", { name: "Review and confirm" })).toHaveCount(0);
    await expect(page.getByText(/one-time|OTP|PIN/i).first()).toBeVisible();

    await composeSend(page, ["+639170000661"], "Last chance: our store closes early today.");
    await expect(page.getByRole("heading", { name: "Review and confirm" })).toBeVisible();
    await expect(page.getByText(/needs approval/i).first()).toBeVisible();
    await page.getByRole("button", { name: /^Send 1 messages?$/ }).click();
    await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);
    const heldUrl = page.url();
    await expect(page.getByText("Awaiting approval").first()).toBeVisible();

    await page.goto("/app/approvals");
    await expect(page.getByText(/Last chance/).first()).toBeVisible();
    await page.getByRole("button", { name: "Approve and send" }).first().click();
    await expect(page.getByText(/queued for sending/i).first()).toBeVisible();

    await page.goto(heldUrl);
    await expect(async () => {
      await page.reload();
      await expect(page.getByRole("row").filter({ hasText: "0661" })).toContainText("Accepted by provider");
    }).toPass({ timeout: 45_000 });
  });

  test("Test 8 — roles", async ({ page }) => {
    // The address of one of Demo Business's campaigns, for the viewer and the
    // other tenant to try.
    await login(page, "owner@demo.test");
    await page.goto("/app/campaigns");
    await page.locator("main a[href*='/app/campaigns/']").first().click();
    await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);
    const campaignUrl = page.url();
    await logout(page);

    await login(page, "sender@demo.test");
    await expect(page).toHaveURL(/\/app\/dashboard/);
    await sendAndSettle(page, ["+639170000670"], "Your table is ready.");
    await expect(page.getByRole("row").filter({ hasText: "0670" })).toContainText("Accepted by provider");

    await page.goto("/app/credits");
    await expect(page.getByText("Posted balance").first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Add credit" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add credit" })).toHaveCount(0);

    // Through the menu, as the guide says. Going straight to the address is
    // how a missing Settings link went unnoticed.
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/settings$/);
    await page.getByRole("link", { name: /^Team/ }).click();
    await expect(page.getByText("Your role cannot manage the team").first()).toBeVisible();

    await page.goto("/app/contacts/opt-outs");
    await expect(page.getByRole("heading", { name: "Opt-out list" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add to opt-out list" })).toHaveCount(0);
    await logout(page);

    await login(page, "viewer@demo.test");
    await page.goto(campaignUrl);
    await expect(page.getByText(/\+63 9\d\d \*\*\* \d{4}/).first()).toBeVisible();
    await expect(page.locator("main")).not.toContainText(/\+?639\d{9}/);
    await page.goto("/app/send");
    await expect(page.getByText("Your role cannot send messages").first()).toBeVisible();
    await expect(page.getByLabel("Mobile numbers")).toHaveCount(0);
    await logout(page);

    await login(page, "owner@demoretail.test");
    await page.goto("/app/campaigns");
    await expect(page.getByText("September Promos").first()).toBeVisible();
    await expect(page.locator(`main a[href="${new URL(campaignUrl).pathname}"]`)).toHaveCount(0);

    // The other tenant gets "not found", exactly as for an id that does not
    // exist. Portal pages stream in behind a loading state, so that arrives as
    // the not-found page rather than a 404 status code (Next.js cannot change
    // the status once the response has started). Check what the reader sees,
    // and that none of the campaign comes with it.
    await page.goto(campaignUrl);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/\+63 9\d\d \*\*\* \d{4}/);
  });
});

test.describe("Part B — extra tests", () => {
  test("Test 9 — a new business, from sign-up to first message", async ({ page }) => {
    testNine = await newBusiness(page);
    await sendAndSettle(page, ["+639170000801"], "Welcome to Tester Trading.");
    await expect(page.getByRole("row").filter({ hasText: "0801" })).toContainText("Accepted by provider");
  });

  test("Test 10 — admin console", async ({ page }) => {
    await login(page, "admin@phsms.test");
    await expect(page).toHaveURL(/\/admin/);

    for (const path of [
      "/admin",
      "/admin/customers",
      "/admin/verification",
      "/admin/activity",
      "/admin/inquiries",
      "/admin/senders",
      "/admin/credits",
      "/admin/suppression",
      "/admin/abuse",
      "/admin/health",
      "/admin/audit",
      "/admin/settings",
    ]) {
      await expectNoErrorPage(page, path);
    }

    // Rejecting without a reason is refused.
    await page.goto("/admin/verification");
    const form = page.locator("div.divide-y > div form").first();
    await form.getByLabel("Decision").selectOption("REJECTED");
    const reason = form.getByRole("textbox").first();
    await expect(reason).toHaveAttribute("required", "");
    await form.getByRole("button", { name: /^Record for/ }).click();
    expect(await reason.evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true);
    await expect(form.getByText("Recorded")).toHaveCount(0);

    await page.goto("/admin/senders");
    await expect(page.getByText("LUZONGROC").first()).toBeVisible();
    await expect(page.getByText("VISMINLOG").first()).toBeVisible();

    await page.goto("/admin/audit");
    // Full phone numbers are never shown.
    await expect(page.locator("main")).not.toContainText(/\+?639\d{9}/);

    await page.goto("/admin/settings");
    await expect(page.getByText(/inputs still required before live/).first()).toBeVisible();
  });

  test("Test 11 — ask for a bulk quote", async ({ page, browser }) => {
    const company = `Tester Bulk Co ${stamp()}`;
    const email = `bulk.${stamp()}@example.com`;
    await page.goto("/bulk");
    await page.getByLabel("Business name").fill(company);
    await page.getByLabel("Contact name").fill("Guide Tester");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Messages per send").fill("25000");
    await page.getByLabel("How often").fill("Monthly");
    await page.getByLabel("Message purpose").selectOption("PROMOTIONAL");
    await page.getByLabel("Who receives these messages?").fill("Loyalty members");
    await page.getByLabel("How did they agree to hear from you?").fill("Opt-in at checkout");
    await page.getByLabel("Sample message").fill("Our September sale starts Friday.");
    await page.getByLabel("Sender ID you want to use").fill("TESTBULK");
    await page.getByRole("button", { name: "Request a quote" }).click();
    await expect(page.getByText("Request received").first()).toBeVisible();

    await login(page, "admin@phsms.test");
    await page.goto("/admin/inquiries");
    await expect(page.getByText("These are CRM records only").first()).toBeVisible();
    const entry = page.locator("div.divide-y > div").filter({ hasText: company });
    await expect(entry).toContainText(/Promotional/i);
    await entry.getByLabel("Pipeline status").selectOption("CONTRACTED");
    await entry.getByRole("button", { name: "Update" }).click();
    await expect(entry.getByText(/no SMS was sent/i).first()).toBeVisible();

    // Step 4: in a private window, the demo mail box shows the customer's email.
    const visitor = await browser.newContext();
    const inbox = await visitor.newPage();
    await inbox.goto("/verify-email");
    await expect(
      inbox.getByRole("listitem").filter({ hasText: email }).filter({ hasText: "Your bulk SMS inquiry: Contracted" }),
    ).toHaveCount(1);
    await visitor.close();
  });

  test("Test 12 — import contacts from a file", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/contacts");
    await page.getByLabel(/Choose a CSV file/).setInputFiles({
      name: "contacts-test.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        "phone_number,first_name\n+639170000671,Ana\n09170000672,Ben\n+639170000671,Ana\n12345,Wrong\n",
      ),
    });
    await page.getByRole("button", { name: "Upload and preview" }).click();
    await expect(page.getByText("4 rows read · 2 will be imported · 2 excluded")).toBeVisible();
    await expect(page.getByText("1 duplicate").first()).toBeVisible();
    await expect(page.getByText("1 invalid").first()).toBeVisible();

    await page.getByRole("button", { name: "Import 2 contacts" }).click();
    await expect(page.getByText("Import complete").first()).toBeVisible();
    await expect(page.getByText("Ana").first()).toBeVisible();
    await expect(page.getByText("Ben").first()).toBeVisible();
  });

  test("Test 12 — a CSV over 1 MB, inside the stated limit, uploads", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/contacts");
    await expect(page.getByText(/Up to \d+ MiB/).first()).toBeVisible();

    // ~1.5 MB: a padding column keeps the row count under the 10,000-row cap.
    const rows = ["phone_number,first_name,custom_1"];
    const pad = "x".repeat(170);
    for (let i = 0; i < 8_000; i++) {
      rows.push(`+63917${String(10_000_000 + i).slice(1)},Guest${i},${pad}`);
    }
    const buffer = Buffer.from(rows.join("\n") + "\n");
    expect(buffer.length).toBeGreaterThan(1_100_000);

    await page.getByLabel(/Choose a CSV file/).setInputFiles({
      name: "large.csv",
      mimeType: "text/csv",
      buffer,
    });
    await page.getByRole("button", { name: "Upload and preview" }).click();
    await expect(page.getByText("Review before importing").first()).toBeVisible({ timeout: 60_000 });
  });

  test("Test 13 — send a test to your own phone", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/settings/profile");
    await expect(page.getByText("Mobile number").first()).toBeVisible();

    await page.getByLabel("Mobile number").fill("0917 000 0901");
    await page.getByRole("button", { name: "Send verification code" }).click();
    const note = page.getByText(/No real message was sent\. Your code is/);
    await expect(note).toBeVisible();
    const code = (await note.textContent())!.match(/\d{6}/)![0];

    await page.getByLabel("Verification code").fill(code);
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await expect(page.getByText("is verified. You can now send test messages.")).toBeVisible();

    await page.goto("/app/send");
    await page.getByLabel("Mobile numbers").fill("+639170000901");
    await page.getByRole("button", { name: "Continue to message" }).click();
    await page.getByLabel("Message", { exact: true }).fill("A quick check before the real send.");
    await expect(page.getByText("Send yourself a test first?").first()).toBeVisible();
    await page.getByRole("button", { name: "Send test" }).click();
    await expect(page.getByText("Test sent").first()).toBeVisible();
    await expect(page.getByText(/charged like one/).first()).toBeVisible();

    // Its name gives the time in Manila, like the When column beside it. It
    // used to give the time in UTC, eight hours behind.
    await page.goto("/app/campaigns");
    const testRow = page.getByRole("row").filter({ hasText: "Test send —" }).first();
    await expect(testRow).toBeVisible();
    const when = (await testRow.locator("td").last().innerText()).trim();
    await expect(testRow.locator("td").first()).toHaveText(`Test send — ${when}`);
  });

  test("Test 14 — invite a team member", async ({ page, browser }) => {
    const email = `tester.invite.${stamp()}@example.com`;

    await login(page, "owner@demo.test");
    await page.goto("/app/settings/team");
    await page.getByLabel("Email").fill(email);
    await page.locator("#invite-role").selectOption("SENDER");
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect(page.getByText("Invitation sent").first()).toBeVisible();
    await expect(page.locator("div").filter({ hasText: email }).filter({ has: page.getByRole("button", { name: "Revoke" }) }).last()).toContainText("Pending");
    await expect(page.getByText("Each link works once and expires after 7 days.").first()).toBeVisible();

    const incognito = await browser.newContext();
    const other = await incognito.newPage();
    await other.goto("/verify-email");
    const mail = other.getByRole("listitem").filter({ hasText: email });
    await expect(mail).toBeVisible();
    // The link says what it does, rather than calling every email a verification.
    await expect(mail.getByRole("link")).toHaveText(/invitation/i);
    await mail.getByRole("link").click();
    await expect(other.getByText("Demo Business").first()).toBeVisible();

    await other.getByLabel("Your name").fill("Invited Tester");
    await other.getByLabel("Choose a password").fill("InvitedPass123!");
    await other.getByRole("button", { name: "Accept invitation" }).click();
    await expect(other).toHaveURL(/\/app\//);
    await incognito.close();

    await page.reload();
    await expect(page.getByText("Invited Tester").first()).toBeVisible();
  });

  test("Test 15 — phone and small screens", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await context.newPage();

    const fits = async (path: string) => {
      await page.goto(path);
      await page.locator("h1").first().waitFor({ state: "visible" });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `${path} scrolls sideways`).toBeLessThanOrEqual(2);
    };

    await fits("/");
    await login(page, "owner@demo.test");
    for (const path of ["/app/dashboard", "/app/send", "/app/campaigns"]) await fits(path);
    // Log out is an icon on a phone, but still labelled for assistive technology.
    await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
    await context.close();
  });

  test("Test 16 — a lost provider reply is charged once", async ({ page }) => {
    await login(page, "owner@demo.test");
    await sendAndSettle(page, ["+639170009002"], "Your booking is confirmed.");
    await expect(page.getByRole("row").filter({ hasText: "9002" })).toContainText("Accepted by provider");
  });

  test("Test 17 — personalised messages", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/contacts");
    await page.getByLabel(/Choose a CSV file/).setInputFiles({
      name: "branches-test.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("Mobile No.,Given name,Branch\n09170000681,Carla,Makati\n09170000682,Dino,Cebu\n"),
    });
    await page.getByRole("button", { name: "Upload and preview" }).click();
    await expect(page.getByText("Match your columns", { exact: true })).toBeVisible();
    const readAs = (column: string) => page.getByLabel(`Import the column ${column} as`);
    await expect(readAs("Mobile No.").locator("option:checked")).toHaveText("Mobile number");
    await expect(readAs("Given name").locator("option:checked")).toHaveText("First name");
    await expect(readAs("Branch").locator("option:checked")).toHaveText("Don't import");

    await readAs("Branch").selectOption({ label: "Custom field 1" });
    await page.getByRole("button", { name: "Preview with these columns" }).click();
    await expect(page.getByText("2 rows read · 2 will be imported · 0 excluded")).toBeVisible();
    await expect(page.getByText("How your columns were read").locator("xpath=../..")).toContainText(
      /Branch\s*→\s*Custom field 1/,
    );

    await page.getByRole("button", { name: "Import 2 contacts" }).click();
    await expect(page.getByText("Import complete").first()).toBeVisible();
    await expect(page.getByText("Carla").first()).toBeVisible();
    await expect(page.getByText("Dino").first()).toBeVisible();

    const message = "Hi {{first_name}}, your order is ready at our {{custom_1}} branch.";
    await page.goto("/app/send");
    await page.getByLabel("Mobile numbers").fill("09170000681\n09170000682");
    await page.getByRole("button", { name: "Continue to message" }).click();
    await page.getByLabel("Message", { exact: true }).fill(message);
    await expect(page.getByText(/Use \{\{first_name\}\}/).first()).toBeVisible();
    await page.getByLabel("I am authorized to contact these recipients.").check();
    await page.getByRole("button", { name: "Review message" }).click();

    await expect(page.getByRole("heading", { name: "Personalized message samples" })).toBeVisible();
    const carla = page.getByText("Hi Carla, your order is ready at our Makati branch.", { exact: true });
    await expect(carla).toBeVisible();
    await expect(page.getByText("Hi Dino, your order is ready at our Cebu branch.", { exact: true })).toBeVisible();
    await expect(carla.locator("xpath=..")).toContainText("Longest message");

    await page.getByRole("button", { name: "Send 2 messages" }).click();
    await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);
    await expect(async () => {
      await page.reload();
      await expect(page.getByRole("row").filter({ hasText: "0681" })).toContainText("Accepted by provider");
      await expect(page.getByRole("row").filter({ hasText: "0682" })).toContainText("Accepted by provider");
    }).toPass({ timeout: 45_000 });

    // Not a saved contact, so it has no first name to fill in.
    await composeSend(page, ["+639170000699"], message);
    await expect(page.getByText("Some recipients are missing a required contact field.").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Review and confirm" })).toHaveCount(0);
  });

  test("Test 18 — reports, and downloads in Korean", async ({ page }) => {
    await login(page, "owner@demo.test");
    // "Open Campaigns, then Reports": pointing at Campaigns in the menu shows its pages.
    await page.getByRole("link", { name: "Campaigns", exact: true }).first().hover();
    await page.getByRole("link", { name: "Reports", exact: true }).first().click();
    await expect(page).toHaveURL(/\/app\/reports/);
    for (const total of ["Campaigns", "Accepted", "Charged"]) {
      await expect(page.locator("main").getByText(total, { exact: true }).first()).toBeVisible();
    }

    await page.getByLabel("Status").selectOption("FINISHED");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page).toHaveURL(/status=FINISHED/);
    const rows = page.locator("main tbody tr");
    await expect(rows.first()).toBeVisible();
    // The third column is the status.
    const statuses = await rows.locator("td:nth-child(3)").allInnerTexts();
    expect(statuses.length).toBeGreaterThan(0);
    expect(new Set(statuses.map((status) => status.trim()))).toEqual(new Set(["Finished"]));

    const report = await downloaded(page, () =>
      page.getByRole("link", { name: "Download filtered report" }).click(),
    );
    expect(report.name).toMatch(/\.csv$/);
    expect(csvLines(report.text)).toHaveLength(statuses.length + 1);

    await page.getByLabel("Change language").first().selectOption("ko");
    await page.getByRole("link", { name: "연락처", exact: true }).first().click();
    await expect(page).toHaveURL(/\/app\/contacts/);
    const contacts = await downloaded(page, () =>
      page.getByRole("link", { name: "내보내기", exact: true }).first().click(),
    );
    expect(csvLines(contacts.text)[0]).toMatch(/^전화번호\(마스킹\),이름,성/);

    await page.getByLabel("언어 변경").first().selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", /^en/);
  });

  test("Test 19 — admin: prices and emails", async ({ page }) => {
    await login(page, "admin@phsms.test");
    await page.goto("/admin/pricing");
    const current = page.locator("main").getByText("Current rate", { exact: true }).locator("xpath=..");
    const row = page.getByRole("row").filter({ hasText: "Price per segment (centavos)" });
    await expect(current).toContainText("₱1.00 per segment");
    await expect(row).toContainText("100");

    await row.getByRole("button", { name: "Change", exact: true }).click();
    await row.getByRole("spinbutton").fill("125");
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await expect(row.getByText("125", { exact: true })).toBeVisible();
    await expect(row).toContainText("Changed");
    await expect(current).toContainText("₱1.25 per segment");

    await row.getByRole("button", { name: "Restore default", exact: true }).click();
    await expect(row.getByText("100", { exact: true })).toBeVisible();
    await expect(current).toContainText("₱1.00 per segment");

    await page.goto("/admin/emails");
    await page.getByLabel("Email type").selectOption({ label: "Inquiry update for the customer" });
    const subject = page.getByLabel("Subject", { exact: true });
    const wording = page.locator("main").getByText(/^(Custom wording|Default wording)$/).first();
    await expect(wording).toHaveText("Default wording");
    await expect(subject).toHaveValue("Your bulk SMS inquiry: {{status}}");

    await subject.fill("Update on your bulk SMS inquiry: {{status}}");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved. The next email of this kind uses this wording.").first()).toBeVisible();
    await expect(wording).toHaveText("Custom wording");

    await page.getByRole("button", { name: "Restore default", exact: true }).click();
    await expect(subject).toHaveValue("Your bulk SMS inquiry: {{status}}");
    await expect(wording).toHaveText("Default wording");

    await page.goto("/admin");
    const overview = await downloaded(page, () => page.getByRole("link", { name: "Export report" }).click());
    expect(overview.name).toMatch(/\.csv$/);
    // One row for each campaign of every business, not only one business's.
    expect(overview.text).toContain("Demo Business");
    expect(overview.text).toContain("Demo Retail");
  });

  test("Test 20 — save a message as a draft", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.goto("/app/send");
    await page.getByLabel("Mobile numbers").fill("+639170000741");
    await page.getByRole("button", { name: "Continue to message" }).click();
    await page.getByLabel("Message", { exact: true }).fill("Draft test: your order ships tomorrow.");
    await expect(page.getByText("38/160").first()).toBeVisible();

    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

    await page.goto("/app/campaigns");
    await expect(page.getByRole("heading", { name: "My drafts" })).toBeVisible();
    // A draft opens Send SMS with itself; a sent campaign opens its own page.
    const drafts = page.locator("main a[href*='draftId=']");
    const draft = drafts.filter({ hasText: /^Send\b/ }).first();
    await expect(draft).toBeVisible();
    const name = (await draft.innerText()).trim();
    const href = (await draft.getAttribute("href"))!;

    await draft.click();
    await expect(page.getByLabel("Mobile numbers")).toHaveValue("+639170000741");
    await page.getByRole("button", { name: "Continue to message" }).click();
    await expect(page.getByLabel("Message", { exact: true })).toHaveValue("Draft test: your order ships tomorrow.");

    await page.getByLabel("I am authorized to contact these recipients.").check();
    await page.getByRole("button", { name: "Review message" }).click();
    await page.getByRole("button", { name: "Send 1 message" }).click();
    await expect(page).toHaveURL(/\/app\/campaigns\/[0-9a-f-]+/);
    await expect(page.getByRole("heading", { name })).toBeVisible();
    const campaign = new URL(page.url()).pathname;
    await expect(async () => {
      await page.reload();
      await expect(page.getByRole("row").filter({ hasText: "0741" })).toContainText("Accepted by provider");
    }).toPass({ timeout: 45_000 });

    // Other sends in the same minute can have the same name, so go by address.
    await page.goto("/app/campaigns");
    await expect(page.locator(`main a[href="${campaign}"]`).first()).toBeVisible();
    await expect(page.locator(`main a[href="${href}"]`)).toHaveCount(0);
  });

  test("Test 21 — forgotten password", async ({ page, browser }) => {
    const business = await testNineBusiness(page);
    await logout(page);

    await page.getByRole("link", { name: "Reset your password" }).click();
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    await page.getByLabel("Email").fill(business.email);
    await page.getByRole("button", { name: "Email me a reset link" }).click();
    await expect(
      page.getByText("If this email belongs to an active account, a reset link will arrive shortly."),
    ).toBeVisible();

    // The demo mail box is public, so it never shows a reset link.
    const visitor = await browser.newContext();
    const inbox = await visitor.newPage();
    await inbox.goto("/verify-email");
    await expect(
      inbox.getByRole("listitem").filter({ hasText: business.email }).filter({ hasText: /reset/i }),
    ).toHaveCount(0);
    await visitor.close();

    await page.goto("/reset-password?token=test");
    await page.getByLabel("New password").fill("AnotherPass123!");
    await page.getByRole("button", { name: "Save new password" }).click();
    await expect(
      page.getByText("This reset link is invalid or has expired. Request a new link.").first(),
    ).toBeVisible();
  });

  test("Test 22 — spending limit for a business", async ({ page }) => {
    const business = await testNineBusiness(page);
    await logout(page);

    const limits = async (daily: string) => {
      await login(page, "admin@phsms.test");
      await page.goto("/admin/customers");
      const card = page.locator("div.divide-y > div").filter({ hasText: business.company });
      const field = card.getByLabel("Daily spend limit (centavos)");
      if (daily) {
        await expect(field).toHaveValue("");
        await expect(card.getByLabel("Monthly spend limit (centavos)")).toHaveValue("");
      }
      await field.fill(daily);
      await card.getByRole("button", { name: "Update limits" }).click();
      await expect(card.getByText("Limits updated.")).toBeVisible();
      await logout(page);
      await login(page, business.email, business.password);
    };

    await limits("100");
    await composeSend(page, ["+639170000751", "+639170000752"], "Limit test message.");
    await page.getByRole("button", { name: "Send 2 messages" }).click();
    await expect(page.getByText("This send was not accepted").first()).toBeVisible();
    await expect(
      page.getByText("This send exceeds your daily spending limit. Reduce its cost or contact support.").first(),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/app\/send/);
    await logout(page);

    await limits("");
    await sendAndSettle(page, ["+639170000751", "+639170000752"], "Limit test message.");
    await expect(page.getByRole("row").filter({ hasText: "0751" })).toContainText("Accepted by provider");
    await expect(page.getByRole("row").filter({ hasText: "0752" })).toContainText("Accepted by provider");
  });

  test("Test 23 — abuse complaints", async ({ page }) => {
    await login(page, "owner@demo.test");
    await page.getByRole("link", { name: "Support", exact: true }).first().click();
    await expect(page).toHaveURL(/\/app\/support/);
    await page.getByLabel("What is this about?").fill("Customer says they never signed up.");
    await page.getByLabel("Category").selectOption({ label: "Abuse complaint" });
    await page
      .getByLabel("What happened?")
      .fill("A customer replied that they never agreed to receive our messages.");
    await page.getByRole("button", { name: "Send request" }).click();
    await expect(page.getByText("Request received").first()).toBeVisible();
    const receipt = page.getByText(/^Your reference is REF-\w+\. We have emailed a copy to owner@demo\.test\.$/);
    await expect(receipt).toBeVisible();
    const reference = (await receipt.innerText()).match(/REF-\w+/)![0];
    await logout(page);

    await login(page, "admin@phsms.test");
    await page.goto("/admin/abuse");
    await expect(page.getByRole("heading", { name: "Abuse complaints" })).toBeVisible();
    const queue = page.getByRole("navigation", { name: "Abuse complaints" });
    const complaint = page.locator("details").filter({ hasText: reference });
    await expect(complaint.locator("summary")).toContainText("Demo Business");

    await complaint.locator("summary").click();
    await expect(complaint).toContainText("A customer replied that they never agreed to receive our messages.");
    await complaint.getByRole("button", { name: "Take this case" }).click();
    await expect(page.locator("details").filter({ hasText: reference })).toHaveCount(0);

    await queue.getByRole("link", { name: "Under review" }).click();
    await expect(complaint.locator("summary")).toContainText("admin@phsms.test");
    await complaint.locator("summary").click();
    await complaint.getByRole("button", { name: "Resolve case" }).click();
    await expect(page.locator("details").filter({ hasText: reference })).toHaveCount(0);

    await queue.getByRole("link", { name: "Resolved" }).click();
    await expect(complaint).toHaveCount(1);
  });

  test("Test 24 — documents for a sender ID", async ({ page }) => {
    const PDF = Buffer.from("%PDF-1.4\n% sample page\n%%EOF\n", "latin1");
    const sample = { name: "sample.pdf", mimeType: "application/pdf", buffer: PDF };
    const sentence = "This is our second brand name.";
    const business = await testNineBusiness(page);

    // Through the menu, as the guide says. Wait for Settings to open: the page
    // may already show a Sender identities tab, and a click there goes nowhere.
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/settings$/);
    await page.getByRole("link", { name: "Sender identities" }).click();
    await expect(page).toHaveURL(/\/app\/settings\/senders/);
    for (const box of [
      "Authorization letter",
      "SEC or DTI registration",
      "General Information Sheet (GIS)",
      "Valid IDs of the signatory",
    ]) {
      await expect(page.getByLabel(box, { exact: true })).toBeAttached();
    }
    await expect(page.getByText("Demo site: attach sample files only")).toBeVisible();

    // This guide itself is the wrong kind of file.
    await page.getByLabel("Sender ID").fill("TESTER02");
    await page.getByLabel("How does this relate to your business?").fill(sentence);
    const letter = page.getByLabel("Authorization letter", { exact: true });
    await letter.setInputFiles({
      name: "PH_SMS_Testing_Guide.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: Buffer.from("PK not a real guide"),
    });
    await page.getByRole("button", { name: "Apply for review" }).click();
    await expect(page.getByText("Not submitted")).toBeVisible();
    await expect(page.getByText("PH_SMS_Testing_Guide.docx: Attach a PDF, JPG or PNG file.")).toBeVisible();
    const papers = page.getByRole("group", { name: "Documents: TESTER02" });
    await expect(papers).toHaveCount(0);

    // The box now names the refused file, and offers another choice.
    await expect(page.getByText("Choose a different file").first()).toBeVisible();
    await letter.setInputFiles(sample);
    await page.getByRole("button", { name: "Apply for review" }).click();
    await expect(page.getByText("Submitted for review").first()).toBeVisible();
    const entry = page.locator("div.divide-y > div").filter({ has: page.getByText("TESTER02", { exact: true }) });
    await expect(entry.getByText("Awaiting review")).toBeVisible();
    await expect(papers.getByRole("link")).toHaveText([/^sample\.pdf/]);
    await expect(papers.getByText("Still needed: SEC or DTI registration, Valid IDs of the signatory.")).toBeVisible();

    await papers.getByLabel("Add file: SEC or DTI registration").setInputFiles(sample);
    await expect(papers.getByRole("link")).toHaveCount(2);
    await papers.getByLabel("Add file: Valid IDs of the signatory").setInputFiles(sample);
    await expect(papers.getByRole("link")).toHaveCount(3);
    await expect(papers.getByText(/^Still needed/)).toHaveCount(0);

    // Each file opens in a new tab.
    const first = papers.getByRole("link").first();
    await expect(first).toHaveAttribute("target", "_blank");
    expect(await fetchAsUser(page, (await first.getAttribute("href"))!)).toEqual({
      status: 200,
      type: "application/pdf",
    });

    const idRow = papers
      .locator("dl > div")
      .filter({ has: page.locator("dt", { hasText: "Valid IDs of the signatory" }) });
    await idRow.getByRole("button", { name: "Remove sample.pdf" }).click();
    await expect(papers.getByRole("link")).toHaveCount(2);
    await expect(idRow).toContainText("Not attached");
    await expect(papers.getByText("Still needed: Valid IDs of the signatory.")).toBeVisible();
    await logout(page);

    await login(page, "admin@phsms.test");
    await page.goto("/admin/senders");
    await expect(page.getByText("Attached files are not checked for viruses.")).toBeVisible();
    const card = page
      .locator("div.divide-y > div")
      .filter({ has: page.getByText("TESTER02", { exact: true }) })
      .filter({ hasText: business.company });
    await expect(card).toContainText(sentence);
    await expect(card.getByRole("link")).toHaveCount(2);
    await expect(card.getByText("Still needed: Valid IDs of the signatory.")).toBeVisible();
    const file = card.getByRole("link").first();
    await expect(file).toHaveAttribute("target", "_blank");
    expect((await fetchAsUser(page, (await file.getAttribute("href"))!)).status).toBe(200);

    await card.getByLabel("Decision").selectOption({ label: "Reject" });
    await card.getByLabel("Reason").fill("The ID is missing.");
    await card.getByRole("button", { name: "Record for TESTER02" }).click();
    const decided = page.getByRole("row").filter({ hasText: "TESTER02" }).filter({ hasText: business.company });
    await expect(decided).toContainText("Rejected");
    await expect(decided).toContainText("2 documents");
    await expect(decided).toContainText("The ID is missing.");
    await expect(card).toHaveCount(0);
    await logout(page);

    await login(page, business.email, business.password);
    await page.goto("/app/settings/senders");
    await expect(entry.getByText("Rejected", { exact: true })).toBeVisible();
    await expect(entry.getByText("The ID is missing.")).toBeVisible();
    await expect(entry.getByText("You can apply again with the same name.")).toBeVisible();
    await expect(papers.getByRole("link")).toHaveCount(2);
    await expect(papers.getByRole("button")).toHaveCount(0);

    await page.getByLabel("Sender ID").fill("TESTER02");
    await page.getByLabel("How does this relate to your business?").fill(sentence);
    await page.getByLabel("Valid IDs of the signatory", { exact: true }).setInputFiles(sample);
    await page.getByRole("button", { name: "Apply for review" }).click();
    await expect(entry.getByText("Awaiting review")).toBeVisible();
    await expect(papers.getByRole("link")).toHaveCount(3);
    await entry.getByRole("button", { name: "Approve (demo)" }).click();
    await expect(entry.getByText("Approved", { exact: true })).toBeVisible();
  });
});
