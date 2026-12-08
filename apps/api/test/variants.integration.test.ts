import { randomUUID } from "node:crypto";
import { createPrismaClient, hashPassword } from "@aya/db";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "../src/auth/plugin";
import { buildServer } from "../src/server";
import { APP_ORIGIN, testConfig } from "./helpers";

// 実際の PostgreSQL（マイグレーション適用済み）に対して実行する。CI では必須。
const databaseUrl = process.env["DATABASE_URL"];
if (process.env["CI"] && !databaseUrl) throw new Error("CI では DATABASE_URL が必要です");

describe.runIf(databaseUrl)("quick-generate / variants API (integration)", () => {
  const prisma = createPrismaClient(databaseUrl ?? "");
  const runId = randomUUID();
  const password = `password-${runId}`;
  const emails = {
    editor: `v-editor-${runId}@example.com`,
    viewer: `v-viewer-${runId}@example.com`,
    outsider: `v-outsider-${runId}@example.com`,
  };
  let channelId = "";
  let otherChannelId = "";
  let n = 0;
  let app: FastifyInstance;
  const sessions: Record<string, { cookies: Record<string, string>; csrf: string }> = {};

  beforeAll(async () => {
    const passwordHash = await hashPassword(password);
    const [editor, viewer, outsider] = await Promise.all(
      Object.values(emails).map((email) =>
        prisma.user.create({ data: { email, displayName: email, passwordHash } }),
      ),
    );
    channelId = (
      await prisma.channel.create({
        data: {
          name: `variants-${runId}`,
          settings: { create: { genre: "英語", defaultTargets: ["tiktok", "x_video", "removed_sns"] } },
          members: {
            create: [
              { userId: editor!.id, role: "EDITOR" },
              { userId: viewer!.id, role: "VIEWER" },
            ],
          },
        },
      })
    ).id;
    otherChannelId = (
      await prisma.channel.create({
        data: {
          name: `variants-other-${runId}`,
          members: { create: [{ userId: outsider!.id, role: "OWNER" }] },
        },
      })
    ).id;

    app = await buildServer({ config: testConfig(), prisma });
    for (const [name, email] of Object.entries(emails)) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        headers: { origin: APP_ORIGIN },
        remoteAddress: `10.20.0.${Object.keys(sessions).length + 1}`,
        payload: { email, password },
      });
      const token = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? "";
      sessions[name] = { cookies: { [SESSION_COOKIE]: token }, csrf: res.json().csrfToken };
    }
  });

  afterAll(async () => {
    const ids = [channelId, otherChannelId];
    const jobs = await prisma.workflowJob.findMany({ where: { channelId: { in: ids } } });
    for (const job of jobs) {
      await prisma.outboxEvent.deleteMany({
        where: { payload: { path: ["workflowJobId"], equals: job.id } },
      });
    }
    const runs = await prisma.researchRun.findMany({ where: { channelId: { in: ids } } });
    const projects = await prisma.videoProject.findMany({ where: { channelId: { in: ids } } });
    await prisma.workflowTransition.deleteMany({
      where: { entityId: { in: [...projects.map((p) => p.id), ...runs.map((r) => r.id)] } },
    });
    await prisma.workflowJob.deleteMany({ where: { channelId: { in: ids } } });
    await prisma.systemLog.deleteMany({ where: { channelId: { in: ids } } });
    await prisma.channel.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } });
    await prisma.$disconnect();
  });

  const get = (who: string, url: string) =>
    app.inject({ method: "GET", url, cookies: sessions[who]?.cookies ?? {} });
  const send = (
    who: string,
    method: "POST" | "PATCH",
    url: string,
    payload: unknown,
    key: string | null = `k-${randomUUID()}`,
  ) =>
    app.inject({
      method,
      url,
      cookies: sessions[who]?.cookies ?? {},
      headers: {
        origin: APP_ORIGIN,
        "x-csrf-token": sessions[who]?.csrf ?? "",
        ...(key ? { "idempotency-key": key } : {}),
      },
      payload: payload as Record<string, unknown>,
    });

  /** 承認待ちで、TikTok と YouTube Shorts のテキストがあるプロジェクト */
  async function project(state: "WAITING_APPROVAL" | "PLATFORM_OPTIMIZATION" = "WAITING_APPROVAL") {
    return prisma.videoProject.create({
      data: {
        channelId,
        code: `V-${runId.slice(0, 8)}-${n++}`,
        state,
        currentScriptVersion: 1,
        targets: ["tiktok", "youtube_shorts", "x_video"],
        variants: {
          create: [
            {
              targetId: "tiktok",
              scriptVersion: 1,
              configSpecVersion: "test",
              status: "READY",
              metadata: {
                targetId: "tiktok",
                caption: "通勤時間を英語に",
                hashtags: ["#英語"],
                cta: "保存してね",
                fitNote: "保存されやすそう",
              },
              metadataIssues: [],
            },
            {
              targetId: "youtube_shorts",
              scriptVersion: 1,
              configSpecVersion: "test",
              status: "READY",
              renderCacheKey: "render-1",
              metadata: {
                targetId: "youtube_shorts",
                title: "通勤英語",
                description: "説明",
                hashtags: ["#Shorts", "#英語"],
              },
              metadataIssues: [],
            },
          ],
        },
      },
    });
  }

  it("returns the channel's default targets, dropping unknown ones", async () => {
    const res = await get("viewer", `/api/v1/channels/${channelId}/settings`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      defaultTargets: ["tiktok", "x_video"],
      ideaSelectionMode: "AUTO_TOP",
    });
    expect((await get("outsider", `/api/v1/channels/${channelId}/settings`)).statusCode).toBe(403);
  });

  it("starts the quick flow: a research run on the theme with the chosen targets", async () => {
    const body = { channelId, theme: "通勤時間の英語学習", targets: ["x_video", "tiktok", "x_video"] };
    expect((await send("editor", "POST", "/api/v1/quick-generate", body, null)).statusCode).toBe(400);
    expect((await send("viewer", "POST", "/api/v1/quick-generate", body)).statusCode).toBe(403);
    expect((await send("outsider", "POST", "/api/v1/quick-generate", body)).statusCode).toBe(403);
    const unknown = await send("editor", "POST", "/api/v1/quick-generate", { ...body, targets: ["nope"] });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error.code).toBe("UNKNOWN_TARGET");
    expect((await send("editor", "POST", "/api/v1/quick-generate", { ...body, theme: " " })).statusCode).toBe(
      400,
    );

    const key = `k-${randomUUID()}`;
    const res = await send("editor", "POST", "/api/v1/quick-generate", body, key);
    expect(res.statusCode).toBe(202);
    const { researchRunId, jobId, targets } = res.json();
    expect(targets).toEqual(["x_video", "tiktok"]);
    const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: researchRunId } });
    expect(run).toMatchObject({ state: "MARKET_RESEARCH", keywords: ["通勤時間の英語学習"] });
    expect(run.params).toMatchObject({ mode: "QUICK", targets: ["x_video", "tiktok"], lookbackDays: 7 });
    const job = await prisma.workflowJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job).toMatchObject({ jobType: "market_research", status: "QUEUED", researchRunId });

    // 同じキーの再送は同じ分析を返す
    const again = await send("editor", "POST", "/api/v1/quick-generate", body, key);
    expect(again.json().researchRunId).toBe(researchRunId);

    // 出力先を省略したらチャンネルの既定（登録済みのものだけ）
    const defaults = await send("editor", "POST", "/api/v1/quick-generate", { channelId, theme: "英語" });
    expect(defaults.statusCode).toBe(202);
    expect(defaults.json().targets).toEqual(["tiktok", "x_video"]);
  });

  it("lists the variants in registry order with post text, issues and the uncertainty note", async () => {
    const p = await project();
    const res = await get("viewer", `/api/v1/projects/${p.id}/variants`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ state: "WAITING_APPROVAL", scriptVersion: 1, canEdit: false });
    expect(body.notice).toContain("推定");
    expect(body.variants.map((v: { targetId: string; status: string }) => [v.targetId, v.status])).toEqual([
      ["tiktok", "READY"],
      ["youtube_shorts", "READY"],
      ["x_video", "GENERATING"],
    ]);
    const [tiktok, shorts] = body.variants;
    expect(tiktok.postText).toEqual({ body: "通勤時間を英語に\n\n#英語" });
    expect(tiktok.uncertainty).toMatchObject({ basis: "ESTIMATED", fitNote: "保存されやすそう" });
    expect(tiktok.uncertainty.note).toContain("推定");
    expect(shorts.uncertainty.basis).toBe("MEASURED");
    expect(shorts.postText).toEqual({ title: "通勤英語", body: "説明\n\n#Shorts #英語" });
    expect((await get("editor", `/api/v1/projects/${p.id}/variants`)).json().canEdit).toBe(true);
    expect((await get("outsider", `/api/v1/projects/${p.id}/variants`)).statusCode).toBe(404);
  });

  it("lets an editor fix the text without touching the render, and re-validates it", async () => {
    const p = await project();
    const url = `/api/v1/projects/${p.id}/variants/youtube_shorts`;
    expect((await send("viewer", "PATCH", url, { title: "新" })).statusCode).toBe(403);
    expect((await send("outsider", "PATCH", url, { title: "新" })).statusCode).toBe(404);
    expect((await send("editor", "PATCH", url, {})).statusCode).toBe(400);
    expect((await send("editor", "PATCH", url, { unknownField: "x" })).statusCode).toBe(400);
    expect(
      (await send("editor", "PATCH", `/api/v1/projects/${p.id}/variants/x_video`, { caption: "x" }))
        .statusCode,
    ).toBe(404);

    const tooLong = await send("editor", "PATCH", url, { title: "あ".repeat(101) });
    expect(tooLong.statusCode).toBe(200);
    expect(tooLong.json()).toMatchObject({
      status: "PENDING",
      issues: [expect.objectContaining({ field: "title", code: "TOO_LONG", limit: 100, actual: 101 })],
    });

    const ok = await send("editor", "PATCH", url, { title: "通勤 10 分の英語", hashtags: ["英語 学習"] });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      status: "READY",
      issues: [],
      metadata: { title: "通勤 10 分の英語", hashtags: ["#Shorts", "#英語学習"] },
      postText: { title: "通勤 10 分の英語", body: "説明\n\n#Shorts #英語学習" },
    });
    const row = await prisma.platformVariant.findFirstOrThrow({
      where: { projectId: p.id, targetId: "youtube_shorts" },
    });
    expect(row.renderCacheKey).toBe("render-1");
    const log = await prisma.systemLog.findFirst({
      where: { channelId, message: "platform variant text edited" },
    });
    expect(log).not.toBeNull();

    // 生成中は直せない
    const busy = await project("PLATFORM_OPTIMIZATION");
    const conflict = await send("editor", "PATCH", `/api/v1/projects/${busy.id}/variants/tiktok`, {
      caption: "x",
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("NOT_EDITABLE");
  });
});
