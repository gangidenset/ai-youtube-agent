import { randomUUID } from "node:crypto";
import { createPrismaClient } from "@aya/db";
import {
  type PlatformMetadataOutput,
  requestRevision,
  type TargetMetadataOutput,
  updateVariantText,
  VariantError,
} from "@aya/orchestrator";
import { createDefaultRegistry } from "@aya/platforms";
import { type LlmTask, MockClaudeProvider } from "@aya/providers";
import { enqueueJobOnce, JobRunner } from "@aya/queue";
import type { Script } from "@aya/schemas";
import { afterAll, describe, expect, it } from "vitest";
import { optimizePlatformsHandler } from "../src/jobs/optimize-platforms";
import { reviseHandler } from "../src/jobs/revise";
import { createMockClaude } from "../src/mock-claude";

// 実際の PostgreSQL（マイグレーション適用済み）に対して実行する。CI では必須。
const databaseUrl = process.env["DATABASE_URL"];
if (process.env["CI"] && !databaseUrl) throw new Error("CI では DATABASE_URL が必要です");

const script: Script = {
  title: "通勤 10 分の英語練習",
  hook: "通勤時間、ムダにしていませんか？",
  target: "20 代の会社員",
  duration_seconds: 10,
  scenes: [
    {
      scene_number: 1,
      duration: 5,
      visual_prompt: "電車でスマホを見る人",
      narration: "通勤時間、ムダにしていませんか？",
      subtitle: "通勤時間、ムダにしてない？",
      sound_effect: "",
      transition: "",
      priority: "CORE",
    },
    {
      scene_number: 2,
      duration: 5,
      visual_prompt: "イヤホンで音声を聞く人",
      narration: "1 日 10 分のシャドーイングから",
      subtitle: "1 日 10 分",
      sound_effect: "",
      transition: "cut",
      priority: "CORE",
    },
  ],
  cta: "フォローしてね",
  description: "通勤時間でできる英語の練習法",
  hashtags: ["#英語"],
};

/** Target 1 件分の、どの SNS の上限にも収まる出力 */
const out = (targetId: string, overrides: Partial<TargetMetadataOutput> = {}): TargetMetadataOutput => ({
  target_id: targetId,
  title: "通勤 10 分で英語力アップ",
  caption: "通勤時間を英語の練習に",
  description: "通勤中にできる英語の練習法を紹介します",
  hashtags: ["#英語 学習", "#通勤"],
  cta: "保存して見返してね",
  hook: {
    template_id: "question_loss",
    narration: "通勤時間、ムダにしてない？",
    overlay_text: "通勤時間ムダ？",
  },
  fit_note: "短い学習ネタは保存されやすい傾向がありそうです",
  ...overrides,
});

/** プロンプトに含まれる target_id の一覧 */
const requestedTargets = (task: LlmTask<unknown>) =>
  [...task.prompt.matchAll(/（target_id: ([a-z0-9_]+)）/g)].map((m) => m[1] ?? "");

describe.runIf(databaseUrl)("optimize_platforms job (integration)", () => {
  const prisma = createPrismaClient(databaseUrl ?? "");
  const platforms = createDefaultRegistry();
  const testId = randomUUID();
  const channels: string[] = [];
  let users: string[] = [];

  afterAll(async () => {
    const projects = await prisma.videoProject.findMany({ where: { channelId: { in: channels } } });
    const jobs = await prisma.workflowJob.findMany({ where: { channelId: { in: channels } } });
    for (const job of jobs) {
      await prisma.outboxEvent.deleteMany({
        where: { payload: { path: ["workflowJobId"], equals: job.id } },
      });
    }
    await prisma.workflowTransition.deleteMany({ where: { entityId: { in: projects.map((p) => p.id) } } });
    await prisma.workflowJob.deleteMany({ where: { channelId: { in: channels } } });
    await prisma.channel.deleteMany({ where: { id: { in: channels } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  /** 台本（版 1）ができて PLATFORM_OPTIMIZATION にいるプロジェクトと、登録済みの optimize_platforms */
  async function prepare(opts: { targets: string[]; ngWords?: string[]; defaultTargets?: string[] }) {
    const n = channels.length;
    const channel = await prisma.channel.create({
      data: {
        name: `optimize-${testId}-${n}`,
        settings: {
          create: {
            genre: "英語学習",
            ngWords: opts.ngWords ?? [],
            ...(opts.defaultTargets ? { defaultTargets: opts.defaultTargets } : {}),
          },
        },
      },
    });
    channels.push(channel.id);
    const run = await prisma.researchRun.create({
      data: { channelId: channel.id, state: "SCRIPT_GENERATION", keywords: ["英語"] },
    });
    const idea = await prisma.videoIdea.create({
      data: {
        researchRunId: run.id,
        channelId: channel.id,
        label: "A",
        title: script.title,
        theme: "通勤時間の英語学習",
        target: script.target,
        hook: script.hook,
        story: "問題提起 → 方法",
        durationSec: 10,
        sceneCount: 2,
        cta: script.cta,
        trendScore: 70,
        originalityScore: 80,
        copyRisk: "LOW",
        policyRisk: "LOW",
        status: "SELECTED",
      },
    });
    const project = await prisma.videoProject.create({
      data: {
        channelId: channel.id,
        ideaId: idea.id,
        code: `O-${testId.slice(0, 8)}-${n}`,
        state: "PLATFORM_OPTIMIZATION",
        currentScriptVersion: 1,
        targets: opts.targets,
        scripts: { create: { version: 1, content: script, createdBy: "AI" } },
      },
    });
    const job = await enqueue(project.id, channel.id, 1, "initial");
    return { channel, project, job };
  }

  async function enqueue(projectId: string, channelId: string, scriptVersion: number, origin: string) {
    const { job } = await enqueueJobOnce(prisma, {
      jobType: "optimize_platforms",
      idempotencyKey: `test:${testId}:${projectId}:${origin}`,
      input: { projectId, scriptVersion },
      channelId,
      projectId,
    });
    return job;
  }

  const runner = (claude: MockClaudeProvider) =>
    new JobRunner(prisma, {
      optimize_platforms: optimizePlatformsHandler({ prisma, claude, platforms }),
      revise: reviseHandler({ prisma, claude }),
    });

  const variants = (projectId: string, scriptVersion = 1) =>
    prisma.platformVariant.findMany({ where: { projectId, scriptVersion }, orderBy: { targetId: "asc" } });

  it("generates every selected target in one Claude call and moves to WAITING_APPROVAL", async () => {
    const { project, job } = await prepare({ targets: ["tiktok", "youtube_shorts", "x_video"] });
    const claude = new MockClaudeProvider({
      create_platform_metadata: (task): PlatformMetadataOutput => ({
        targets: requestedTargets(task).map((id) => out(id, id === "x_video" ? { title: "" } : {})),
      }),
    });
    expect(await runner(claude).run(job.id)).toEqual({ status: "SUCCEEDED" });

    // 3 つの SNS を選んでも Claude の呼び出しは 1 回
    expect(claude.calls).toHaveLength(1);
    expect(requestedTargets(claude.calls[0] as LlmTask<unknown>)).toEqual([
      "tiktok",
      "youtube_shorts",
      "x_video",
    ]);
    expect(claude.calls[0]?.effort).toBe("low");

    const rows = await variants(project.id);
    expect(rows.map((r) => [r.targetId, r.status])).toEqual([
      ["tiktok", "READY"],
      ["x_video", "READY"],
      ["youtube_shorts", "READY"],
    ]);
    const byId = new Map(rows.map((r) => [r.targetId, r.metadata as Record<string, unknown>]));
    // TikTok はタイトル・説明文を使わない → 捨てる。ハッシュタグは整形する
    expect(byId.get("tiktok")).toMatchObject({
      caption: "通勤時間を英語の練習に",
      hashtags: ["#英語学習", "#通勤"],
    });
    expect(byId.get("tiktok")?.["title"]).toBeUndefined();
    expect(byId.get("tiktok")?.["description"]).toBeUndefined();
    // YouTube Shorts は固定のハッシュタグを先頭に付ける
    expect(byId.get("youtube_shorts")).toMatchObject({
      title: "通勤 10 分で英語力アップ",
      hashtags: ["#Shorts", "#英語学習", "#通勤"],
      fitNote: "短い学習ネタは保存されやすい傾向がありそうです",
    });
    expect(rows.every((r) => r.configSpecVersion === platforms.getConfig(r.targetId).specVersion)).toBe(true);

    const fresh = await prisma.videoProject.findUniqueOrThrow({ where: { id: project.id } });
    expect(fresh.state).toBe("WAITING_APPROVAL");
  });

  it("asks again only for the targets over the limit, with the problem in the prompt", async () => {
    const { project, job } = await prepare({ targets: ["tiktok", "x_video"] });
    const long = "とても長い投稿文です。".repeat(20); // 全角 200 文字 = 加重 400（X の上限 280 を超える）
    let call = 0;
    const claude = new MockClaudeProvider({
      create_platform_metadata: (task): PlatformMetadataOutput => {
        call++;
        return {
          targets: requestedTargets(task).map((id) =>
            out(id, call === 1 && id === "x_video" ? { caption: long, title: "" } : { title: "" }),
          ),
        };
      },
    });
    expect(await runner(claude).run(job.id)).toEqual({ status: "SUCCEEDED" });
    expect(claude.calls).toHaveLength(2);
    // 2 回目は問題のあった X だけ
    expect(requestedTargets(claude.calls[1] as LlmTask<unknown>)).toEqual(["x_video"]);
    expect(claude.calls[1]?.prompt).toContain("上限 280");
    const rows = await variants(project.id);
    expect(rows.map((r) => [r.targetId, r.status])).toEqual([
      ["tiktok", "READY"],
      ["x_video", "READY"],
    ]);
  });

  it("keeps the other targets when one still has problems (PENDING with the issues)", async () => {
    const { project, job } = await prepare({ targets: ["tiktok", "instagram_reels"], ngWords: ["ムダ"] });
    const claude = new MockClaudeProvider({
      // Instagram の分だけ毎回 NG ワードを含め、TikTok の分は返さない
      create_platform_metadata: (task): PlatformMetadataOutput => ({
        targets: requestedTargets(task)
          .filter((id) => id === "instagram_reels")
          .map((id) => out(id, { title: "", caption: "通勤時間のムダをなくす" })),
      }),
    });
    expect(await runner(claude).run(job.id)).toEqual({ status: "SUCCEEDED" });
    expect(claude.calls).toHaveLength(2);
    const rows = await variants(project.id);
    const insta = rows.find((r) => r.targetId === "instagram_reels");
    const tiktok = rows.find((r) => r.targetId === "tiktok");
    expect(insta?.status).toBe("PENDING");
    expect(insta?.metadataIssues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "NG_WORD", words: ["ムダ"] })]),
    );
    expect(tiktok).toMatchObject({ status: "PENDING", metadata: null });
    expect(tiktok?.metadataIssues).toEqual([expect.objectContaining({ code: "NOT_GENERATED" })]);
    // 他の Target の問題でワークフローは止めない（担当者が直せる）
    expect((await prisma.videoProject.findUniqueOrThrow({ where: { id: project.id } })).state).toBe(
      "WAITING_APPROVAL",
    );
  });

  it("falls back to the channel's default targets and skips stale or finished jobs", async () => {
    const { project, job, channel } = await prepare({ targets: [], defaultTargets: ["instagram_reels"] });
    const stale = await enqueue(project.id, channel.id, 2, "stale");
    const claude = createMockClaude();
    expect(await runner(claude).run(stale.id)).toEqual({ status: "SUCCEEDED" });
    expect(claude.calls).toHaveLength(0);

    expect(await runner(claude).run(job.id)).toEqual({ status: "SUCCEEDED" });
    expect((await variants(project.id)).map((r) => [r.targetId, r.status])).toEqual([
      ["instagram_reels", "READY"],
    ]);
    // 既に承認待ちなら何もしない
    const again = await enqueue(project.id, channel.id, 1, "again");
    await runner(claude).run(again.id);
    expect(claude.calls).toHaveLength(1);
  });

  it("reuses the texts when a revision changed nothing, and lets people edit them without re-rendering", async () => {
    const { project, job } = await prepare({ targets: ["tiktok", "youtube_shorts"], ngWords: ["絶対"] });
    const claude = createMockClaude();
    claude.register("revise", () => ({ scope: "SCRIPT", change_summary: "変更なし", new_script: script }));
    await runner(claude).run(job.id);
    expect(claude.calls).toHaveLength(1);

    const u = await prisma.user.create({
      data: { email: `optimize-${randomUUID()}@example.com`, displayName: "担当者", passwordHash: "x" },
    });
    users = [...users, u.id];
    const req = await requestRevision(prisma, {
      projectId: project.id,
      instruction: "そのままでいい",
      scope: "SCRIPT",
      actorId: u.id,
      idempotencyKey: `opt-${testId}-noop`,
    });
    await runner(claude).run(req.jobId);
    // 版は増えず、同じ版の SNS 別テキストをそのまま使って承認待ちに戻る（Claude は修正の 1 回だけ）
    const reOptimize = await prisma.workflowJob.findFirstOrThrow({
      where: { projectId: project.id, jobType: "optimize_platforms", status: "QUEUED" },
    });
    expect(await runner(claude).run(reOptimize.id)).toEqual({ status: "SUCCEEDED" });
    expect(claude.calls.map((c) => c.operation)).toEqual(["create_platform_metadata", "revise"]);
    expect((await prisma.videoProject.findUniqueOrThrow({ where: { id: project.id } })).state).toBe(
      "WAITING_APPROVAL",
    );

    // 手動修正: テキストだけ変わり、レンダリングの列はそのまま。検証し直して問題を返す
    await prisma.platformVariant.updateMany({
      where: { projectId: project.id, targetId: "youtube_shorts" },
      data: { renderCacheKey: "render-key-1" },
    });
    const edited = await updateVariantText(prisma, platforms, {
      projectId: project.id,
      targetId: "youtube_shorts",
      patch: { title: "絶対に伸びる英語術", hashtags: ["#英語"] },
      ngWords: ["絶対"],
    });
    expect(edited.status).toBe("PENDING");
    expect(edited.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["NG_WORD", "OVERCLAIM"]));
    const row = await prisma.platformVariant.findFirstOrThrow({
      where: { projectId: project.id, targetId: "youtube_shorts" },
    });
    expect(row).toMatchObject({ renderCacheKey: "render-key-1", status: "PENDING" });
    expect(row.metadata).toMatchObject({
      title: "絶対に伸びる英語術",
      hashtags: ["#Shorts", "#英語"],
      editedByUser: true,
      fitNote: expect.any(String),
    });

    const fixed = await updateVariantText(prisma, platforms, {
      projectId: project.id,
      targetId: "youtube_shorts",
      patch: { title: "通勤 10 分の英語術" },
      ngWords: ["絶対"],
    });
    expect(fixed).toMatchObject({ status: "READY", issues: [] });

    // 承認待ち以外では直せない。選んでいない SNS は無い
    await expect(
      updateVariantText(prisma, platforms, {
        projectId: project.id,
        targetId: "x_video",
        patch: { caption: "x" },
        ngWords: [],
      }),
    ).rejects.toMatchObject({ code: "VARIANT_NOT_FOUND" });
    await prisma.videoProject.update({ where: { id: project.id }, data: { state: "REVISING" } });
    await expect(
      updateVariantText(prisma, platforms, {
        projectId: project.id,
        targetId: "tiktok",
        patch: { caption: "x" },
        ngWords: [],
      }),
    ).rejects.toBeInstanceOf(VariantError);
  });
});
