import type { PrismaClient } from "@aya/db";
import {
  buildPlatformMetadataTask,
  checkTargetMetadata,
  completeAndRecord,
  describeIssuesForCorrection,
  lockProject,
  PLATFORM_METADATA_PROMPT_VERSION,
  type PlatformMetadataOutput,
  type PlatformMetadataRequest,
  resolveProjectTargets,
  toTargetMetadata,
  type VariantIssue,
} from "@aya/orchestrator";
import type { PlatformAdapter, PlatformRegistry, TargetMetadata } from "@aya/platforms";
import type { ClaudeProvider } from "@aya/providers";
import { applyTransition, type JobHandler, NonRetryableError } from "@aya/queue";
import { ScriptSchema } from "@aya/schemas";
import { z } from "zod";
import { toChannelInput } from "./generate-script";

export const OptimizePlatformsInput = z.object({
  projectId: z.uuid(),
  scriptVersion: z.number().int().positive(),
});

export interface OptimizePlatformsDeps {
  prisma: PrismaClient;
  claude: ClaudeProvider;
  platforms: PlatformRegistry;
}

interface Generated {
  adapter: PlatformAdapter;
  metadata: TargetMetadata | null;
  fitNote: string | null;
  issues: VariantIssue[];
}

const NOT_GENERATED: VariantIssue = {
  field: "content",
  code: "NOT_GENERATED",
  message: "この出力先のテキストが生成されませんでした",
};

/** Claude の出力から、指定した Target の分だけを取り出して検証する */
function evaluate(
  output: PlatformMetadataOutput,
  adapters: readonly PlatformAdapter[],
  platforms: PlatformRegistry,
  ngWords: readonly string[],
): Generated[] {
  return adapters.map((adapter) => {
    // 同じ target_id が複数あれば最初のものを使う。頼んでいない target は無視する
    const raw = output.targets.find((t) => t.target_id === adapter.config.id);
    if (!raw) return { adapter, metadata: null, fitNote: null, issues: [NOT_GENERATED] };
    const metadata = toTargetMetadata(raw, adapter, platforms.hookTemplates);
    return {
      adapter,
      metadata,
      fitNote: raw.fit_note.trim() || null,
      issues: checkTargetMetadata(adapter, metadata, ngWords),
    };
  });
}

/**
 * SNS 別最適化ジョブ（docs/workflow.md: PLATFORM_OPTIMIZATION。Phase 1 はテキストのみ）。
 * 1. 選択された全 Target のタイトル・投稿文・説明文・ハッシュタグ・CTA・フックを Claude 1 回で生成する
 * 2. Adapter（設定データ）で文字数・個数・必須項目を検証し、NG ワード・断定表現も確かめる
 * 3. 問題があった Target だけ、問題点を添えて 1 回だけ作り直しを頼む（小さい呼び出し）
 * 4. platform_variants に保存する。問題が残った Target は PENDING にして担当者が直せるようにする（他の Target は続行）
 * 5. 承認待ち（WAITING_APPROVAL）へ進める
 */
export function optimizePlatformsHandler(deps: OptimizePlatformsDeps): JobHandler {
  return async (ctx) => {
    const input = OptimizePlatformsInput.parse(ctx.input);
    const project = await deps.prisma.videoProject.findUnique({
      where: { id: input.projectId },
      include: { channel: { include: { settings: true } } },
    });
    if (!project || project.deletedAt) {
      throw new NonRetryableError(
        "PROJECT_NOT_FOUND",
        `動画プロジェクト ${input.projectId} が見つかりません`,
      );
    }
    // 状態が進んだ・台本が新しくなった場合は何もしない（冪等。新しい台本には別のジョブが登録される）
    if (project.state !== "PLATFORM_OPTIMIZATION") return { outputRef: `skipped:${project.state}` };
    if (project.currentScriptVersion !== input.scriptVersion) {
      return { outputRef: `skipped:stale_version:v${input.scriptVersion}` };
    }
    const scriptRow = await deps.prisma.script.findUnique({
      where: { projectId_version: { projectId: project.id, version: input.scriptVersion } },
    });
    if (!scriptRow) {
      throw new NonRetryableError("NO_SCRIPT", `台本の版 ${input.scriptVersion} が見つかりません`);
    }
    const script = ScriptSchema.parse(scriptRow.content);

    const settings = project.channel.settings;
    const targetIds = resolveProjectTargets(deps.platforms, project.targets, settings?.defaultTargets);
    if (targetIds.length === 0) throw new NonRetryableError("NO_TARGETS", "出力先の SNS が選ばれていません");
    const adapters = targetIds.map((id) => deps.platforms.getAdapter(id));

    // 同じ版のテキストが既にある Target は作り直さない（再実行・変更の無い修正のとき）
    const existing = await deps.prisma.platformVariant.findMany({
      where: { projectId: project.id, scriptVersion: input.scriptVersion },
      select: { targetId: true, metadata: true },
    });
    const done = new Set(existing.filter((v) => v.metadata !== null).map((v) => v.targetId));
    const todo = adapters.filter((a) => !done.has(a.config.id));

    const channel = toChannelInput(settings);
    const callCtx = { jobId: ctx.job.id, channelId: project.channelId, projectId: project.id };
    let costUsd = 0;
    let generated: Generated[] = [];
    if (todo.length > 0) {
      const base: PlatformMetadataRequest = {
        channel,
        script,
        adapters: todo,
        hookTemplates: deps.platforms.hookTemplates,
      };
      // 全 Target を 1 回で生成する
      const first = await completeAndRecord(
        deps.prisma,
        deps.claude,
        buildPlatformMetadataTask(base),
        callCtx,
      );
      costUsd += first.costUsd;
      generated = evaluate(first.result.data, todo, deps.platforms, channel.ngWords);

      // 問題があった Target だけ作り直しを頼む（1 回だけ。残った問題は担当者に見せる）
      const problems = generated.filter((g) => g.issues.length > 0);
      if (problems.length > 0) {
        const retry = await completeAndRecord(
          deps.prisma,
          deps.claude,
          buildPlatformMetadataTask({
            ...base,
            adapters: problems.map((p) => p.adapter),
            correction: describeIssuesForCorrection(problems),
          }),
          callCtx,
        );
        costUsd += retry.costUsd;
        const fixed = evaluate(
          retry.result.data,
          problems.map((p) => p.adapter),
          deps.platforms,
          channel.ngWords,
        );
        generated = generated.map((g) => {
          const next = fixed.find((f) => f.adapter.config.id === g.adapter.config.id);
          // 作り直しで問題が減らなかった場合は、元の出力を残す
          return next && next.metadata && next.issues.length <= g.issues.length ? next : g;
        });
      }
    }

    const saved = await deps.prisma.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const fresh = await tx.videoProject.findUniqueOrThrow({ where: { id: project.id } });
      if (fresh.state !== "PLATFORM_OPTIMIZATION" || fresh.currentScriptVersion !== input.scriptVersion) {
        return null;
      }
      for (const g of generated) {
        const data = {
          enabled: true,
          metadata: g.metadata
            ? {
                ...g.metadata,
                fitNote: g.fitNote,
                promptVersion: PLATFORM_METADATA_PROMPT_VERSION,
              }
            : undefined,
          metadataIssues: g.issues as object[],
          configSpecVersion: g.adapter.config.specVersion,
          status: g.issues.length === 0 ? ("READY" as const) : ("PENDING" as const),
        };
        await tx.platformVariant.upsert({
          where: {
            projectId_targetId_scriptVersion: {
              projectId: project.id,
              targetId: g.adapter.config.id,
              scriptVersion: input.scriptVersion,
            },
          },
          create: {
            projectId: project.id,
            targetId: g.adapter.config.id,
            scriptVersion: input.scriptVersion,
            ...data,
          },
          update: data,
        });
      }
      await applyTransition(tx, {
        entityType: "PROJECT",
        entityId: project.id,
        from: "PLATFORM_OPTIMIZATION",
        to: "WAITING_APPROVAL",
        trigger: "JOB",
        jobId: ctx.job.id,
      });
      return generated;
    });
    if (!saved) return { outputRef: "skipped:changed_while_generating", costUsd };
    const ready = saved.filter((g) => g.issues.length === 0).length;
    return {
      outputRef: `platform_variants:v${input.scriptVersion}:generated=${saved.length},ready=${ready},reused=${done.size}`,
      costUsd,
    };
  };
}
