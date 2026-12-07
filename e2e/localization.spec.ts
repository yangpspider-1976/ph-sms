import { expect, test } from "@playwright/test";

/**
 * Localization, end to end.
 *
 * The dictionary tests prove the strings exist and are translated; these prove
 * a person can actually get to them — that the switcher changes the page, that
 * the choice survives navigation, and that `lang` follows so a screen reader
 * picks the right voice.
 *
 * The switcher is found by its own label, which is itself translated. That is
 * deliberate: a Korean reader looking for the language control sees Korean, so
 * a test that always looked for the English name would be testing something no
 * Korean speaker ever sees.
 */

/** The switcher's accessible name, in each language. */
const SWITCHER = { en: "Change language", ko: "언어 변경" } as const;

test("a visitor can switch the site to Korean and it sticks", async ({ page }) => {
  await page.goto("/pricing");

  await expect(page.getByRole("heading", { name: "Pricing" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en-PH");

  await page.getByLabel(SWITCHER.en).selectOption("ko");

  // The page it was on is now Korean, without a manual reload.
  await expect(page.getByRole("heading", { name: "요금" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko-KR");

  // And the choice survives moving to another page.
  await page.goto("/how-it-works");
  await expect(page.getByRole("heading", { name: "이용 방법" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko-KR");

  // Switching back works the same way — and the control itself is translated,
  // so it has to be found by its Korean name now.
  await page.getByLabel(SWITCHER.ko).selectOption("en");
  await expect(page.getByRole("heading", { name: "How it works" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en-PH");
});

test("the header, footer and home page follow the language too", async ({ page }) => {
  // Testing guide, Test 1 steps 4-5. The page body switched while the header
  // links, the Log in / Get started buttons and the demo line in the footer
  // stayed in English.
  await page.goto("/");
  await page.getByLabel(SWITCHER.en).selectOption("ko");

  const header = page.locator("header");
  const footer = page.locator("footer");
  await expect(header.getByRole("link", { name: "기능" })).toBeVisible();
  await expect(header.getByRole("link", { name: "로그인" })).toBeVisible();
  await expect(header.getByRole("link", { name: "시작하기" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("기업용 SMS");
  await expect(footer).toContainText("데모 — 실제 SMS 발송 및 결제 없음");

  for (const english of ["Features", "How it works", "Log in", "Get started"]) {
    await expect(header).not.toContainText(english);
  }
  await expect(footer).not.toContainText("no real SMS or payments");

  // Another page keeps it, browser tab included.
  await page.goto("/bulk");
  await expect(header.getByRole("link", { name: "이용 방법" })).toBeVisible();
  await expect(page).toHaveTitle(/대량 SMS 문의/);
  await expect(page.getByRole("button", { name: "견적 요청" })).toBeVisible();
});

test("a Korean-speaking visitor gets Korean on their first visit", async ({ browser }) => {
  // No cookie, only the browser's stated preference.
  const context = await browser.newContext({ locale: "ko-KR" });
  const page = await context.newPage();

  await page.goto("/pricing");

  await expect(page.locator("html")).toHaveAttribute("lang", "ko-KR");
  await expect(page.getByRole("heading", { name: "요금" })).toBeVisible();

  await context.close();
});

test("an explicit choice outranks the browser preference", async ({ browser }) => {
  const context = await browser.newContext({ locale: "ko-KR" });
  const page = await context.newPage();

  await page.goto("/pricing");
  // The page arrives in Korean because of the browser preference, so the
  // control is labelled in Korean before the choice is made.
  await page.getByLabel(SWITCHER.ko).selectOption("en");
  await expect(page.getByRole("heading", { name: "Pricing" })).toBeVisible();

  // Korean is still what the browser asks for, and English is still what the
  // person chose — the cookie has to win or the switcher is useless to them.
  await page.goto("/how-it-works");
  await expect(page.locator("html")).toHaveAttribute("lang", "en-PH");
  await expect(page.getByRole("heading", { name: "How it works" })).toBeVisible();

  await context.close();
});

test("the page-not-found screen is in the reader's language", async ({ browser }) => {
  // It was Next.js's built-in screen, in English whatever the language, until
  // 2 November 2026.
  const context = await browser.newContext({ locale: "ko-KR" });
  const page = await context.newPage();

  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page.locator("html")).toHaveAttribute("lang", "ko-KR");
  await expect(page.getByRole("heading", { name: "페이지를 찾을 수 없습니다" })).toBeVisible();
  await expect(page.getByRole("link", { name: "대시보드로 이동" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("could not be found");

  // It has the switcher, like every other page.
  await page.getByLabel(SWITCHER.ko).selectOption("en");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();

  await context.close();
});

test("someone who signs up in Korean gets their verification email in Korean", async ({ browser }) => {
  const context = await browser.newContext({ locale: "ko-KR" });
  const page = await context.newPage();
  const email = `ko-signup-${Date.now()}@example.test`;

  await page.goto("/signup");
  await page.locator("#fullName").fill("김민지");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill("CorrectHorse!42");
  await page.locator("#company").fill("Seoul Mart Manila");
  await page.locator("#registrationId").fill(`KO-${Date.now()}`);
  await page.locator("#address").fill("1 Sample Street, Makati City");
  await page.locator("#industry").fill("Retail");
  await page.locator("#expectedMonthlyMessages").fill("300");
  await page.locator("#intendedUsage").fill("Order and delivery updates to customers who opted in at checkout.");
  await page.locator("form:has(#fullName) button[type=submit]").click();
  await expect(page).toHaveURL(/\/verify-email/);

  // The demo shows the mail sink instead of sending: this email, in Korean.
  const mail = page.locator("li", { hasText: `받는 사람: ${email}` });
  await expect(mail).toContainText("이메일 주소 인증 안내");
  await expect(mail.getByRole("link", { name: "인증 링크 열기" })).toBeVisible();

  await context.close();
});

test("the signed-in app is translated too, not just the marketing site", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Work email").fill("owner@demo.test");
  await page.getByLabel("Password").fill("DemoPass123!");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/app\/dashboard/);

  await page.getByLabel(SWITCHER.en).selectOption("ko");

  // Navigation, page chrome and the dashboard's own copy all follow.
  await expect(page.getByRole("link", { name: "대시보드" })).toBeVisible();
  await expect(page.getByText("사용 가능 크레딧").first()).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ko-KR");
});
