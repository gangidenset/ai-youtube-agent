import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

/**
 * かんたん生成の一連の流れ（Issue #14）をスマホ幅で確認する。
 * テーマ → SNS 選択 → [動画を生成] → 市場分析 → 企画の自動採用 → 台本 → SNS 別の結果 → コピー → 手動修正
 * Claude / YouTube は mock なので、文言の中身ではなく画面の動きと表示を確かめる。
 */

const SCREENSHOTS = join(import.meta.dirname, "..", "screenshots");
mkdirSync(SCREENSHOTS, { recursive: true });

const email = process.env["E2E_EMAIL"] ?? "owner@example.com";
const password = process.env["E2E_PASSWORD"] ?? "";

async function shot(page: Page, name: string) {
  await page.screenshot({ path: join(SCREENSHOTS, `${name}.png`), fullPage: true });
}

/** 横スクロールが出ていないこと（スマホ幅で崩れていない） */
async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, "横スクロールが出ています").toBeLessThanOrEqual(0);
}

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test("テーマと SNS を選んで生成し、SNS 別の結果を確認・修正できる", async ({ page }) => {
  test.skip(password === "", "E2E_PASSWORD が必要です（seed で作った OWNER のパスワード）");
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  await test.step("ログイン", async () => {
    await page.goto("/login");
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname === "/");
  });

  await test.step("チャンネル画面: ① テーマ ② SNS（既定にチェック済み）", async () => {
    await page.locator('a[href^="/channels/"]').first().click();
    await expect(page.getByRole("heading", { name: "かんたん生成" })).toBeVisible();
    // 既定の出力先（seed のチャンネル設定: TikTok / Instagram Reels / YouTube Shorts）にチェックが入っている
    await expect(page.getByRole("checkbox", { name: /TikTok/ })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /YouTube Shorts/ })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /^X/ })).not.toBeChecked();
    await expectNoHorizontalScroll(page);
    await shot(page, "1-channel");

    await page.getByPlaceholder("例: AI副業の始め方").fill("通勤時間の英語学習");
    await page.getByRole("checkbox", { name: /^X/ }).check();
    await shot(page, "2-selected");
  });

  await test.step("③ 動画を生成 → 企画が自動採用されたらプロジェクト画面へ", async () => {
    await page.getByRole("button", { name: "③ 動画を生成" }).click();
    await page.waitForURL(/\/research-runs\//);
    // 読み込みが終わってから撮る（自動採用が速いと、撮る前にプロジェクト画面へ移ることがある）
    await page
      .getByRole("heading", { name: /市場分析/ })
      .waitFor({ timeout: 10_000 })
      .then(() => shot(page, "3-research-run"))
      .catch(() => undefined);
    await page.waitForURL(/\/projects\//, { timeout: 120_000 });
  });

  const section = page.locator("section", { has: page.getByRole("heading", { name: "SNS 別の結果" }) });

  await test.step("SNS 別の結果カード", async () => {
    // 選んだ 4 つの SNS すべてのテキストができるまで待つ（作成中は自動更新）
    await expect(section.getByRole("button", { name: "投稿文をコピー" })).toHaveCount(4, {
      timeout: 120_000,
    });
    for (const name of ["TikTok", "Instagram Reels", "YouTube Shorts", "X"]) {
      await expect(section.getByText(name, { exact: true })).toBeVisible();
    }
    // YouTube 系にはタイトルがある
    await expect(section.getByRole("button", { name: "タイトルをコピー" })).toHaveCount(1);
    // 他の SNS のトレンドは推定である旨を不確実性欄に出す
    await expect(section.getByText(/【推定】/)).toHaveCount(3);
    await expect(page.getByText("承認待ち").first()).toBeVisible();
    await expectNoHorizontalScroll(page);
    await shot(page, "4-variants");
  });

  await test.step("コピーボタン", async () => {
    await section.getByRole("button", { name: "投稿文をコピー" }).first().click();
    await expect(section.getByRole("button", { name: "コピーしました" })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain("#");
  });

  await test.step("テキストを直す（再レンダリングなし）", async () => {
    const card = section.locator("article").filter({ hasText: "YouTube Shorts" });
    await card.getByRole("button", { name: "テキストを直す" }).click();
    await card.locator("textarea").first().fill("通勤 10 分で英語に慣れる方法");
    await shot(page, "5-editing");
    await card.getByRole("button", { name: "保存", exact: true }).click();
    await expect(card.getByText("手動で修正")).toBeVisible();
    await expect(card.getByText("通勤 10 分で英語に慣れる方法")).toBeVisible();
    await expectNoHorizontalScroll(page);
    await shot(page, "6-edited");
  });

  expect(errors, "画面でエラーが発生しました").toEqual([]);
});
