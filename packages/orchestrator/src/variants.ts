import type { PrismaClient } from "@aya/db";
import type { PlatformRegistry, TargetMetadata } from "@aya/platforms";
import { TargetMetadataSchema } from "@aya/platforms";
import { applyTransition, enqueueJob, type TxClient } from "@aya/queue";
import { lockProject } from "./scripts";
import { checkTargetMetadata, type VariantIssue } from "./tasks/platform-metadata";

/**
 * 出力先 Target を決める。登録されていない ID は捨て（SNS の定義が削除された場合など）、重複を除く。
 * プロジェクトに保存された Target が無ければチャンネルの既定（channel_settings.default_targets）を使う。
 */
export function resolveProjectTargets(
  registry: PlatformRegistry,
  projectTargets: readonly string[],
  channelDefaults: readonly string[] | null | undefined,
): string[] {
  const pick = (ids: readonly string[]) => [...new Set(ids.filter((id) => registry.has(id)))];
  const fromProject = pick(projectTargets);
  if (fromProject.length > 0) return fromProject;
  return pick(channelDefaults ?? []);
}

export interface StartOptimizationInput {
  projectId: string;
  channelId: string;
  from: "SCRIPT_GENERATION" | "REVISING";
  scriptVersion: number;
  /** 何をきっかけに作り直すか（初回 = "initial"、修正 = 修正 ID）。同じきっかけでは 1 回だけ登録する */
  origin: string;
  trigger: "JOB" | "USER" | "SYSTEM";
  jobId?: string;
  actorId?: string;
}

/**
 * 台本ができた（または修正された）後、PLATFORM_OPTIMIZATION に進めて optimize_platforms を登録する。
 * 状態の遷移とジョブの登録は同じトランザクションで行う（Transactional Outbox）。
 */
export async function startPlatformOptimization(tx: TxClient, input: StartOptimizationInput): Promise<void> {
  await applyTransition(tx, {
    entityType: "PROJECT",
    entityId: input.projectId,
    from: input.from,
    to: "PLATFORM_OPTIMIZATION",
    trigger: input.trigger,
    ...(input.jobId ? { jobId: input.jobId } : {}),
    ...(input.actorId ? { actorId: input.actorId } : {}),
  });
  await enqueueJob(tx, {
    jobType: "optimize_platforms",
    idempotencyKey: `optimize_platforms:${input.projectId}:v${input.scriptVersion}:${input.origin}`,
    input: { projectId: input.projectId, scriptVersion: input.scriptVersion },
    channelId: input.channelId,
    projectId: input.projectId,
  });
}

// ---------------------------------------------------------------- 手動修正

export class VariantError extends Error {
  constructor(
    readonly code: "PROJECT_NOT_FOUND" | "VARIANT_NOT_FOUND" | "NOT_EDITABLE" | "UNKNOWN_TARGET",
    message: string,
  ) {
    super(message);
    this.name = "VariantError";
  }
}

/** 手動で直せる項目。null は「消す」 */
export interface VariantTextPatch {
  title?: string | null;
  caption?: string | null;
  description?: string | null;
  cta?: string | null;
  hashtags?: string[];
  hook?: { narration: string; overlayText: string } | null;
}

/** 担当者がテキストを直せる状態。承認待ちになる前（生成中）や承認後は直せない */
export const VARIANT_EDITABLE_STATES = ["WAITING_APPROVAL"] as const;

export function applyVariantPatch(current: TargetMetadata, patch: VariantTextPatch): TargetMetadata {
  const next: TargetMetadata = { ...current };
  for (const field of ["title", "caption", "description", "cta"] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) delete next[field];
    else next[field] = trimmed;
  }
  if (patch.hashtags !== undefined) next.hashtags = patch.hashtags;
  if (patch.hook !== undefined) {
    if (patch.hook === null) delete next.hook;
    else
      next.hook = {
        templateId: current.hook?.templateId ?? "",
        narration: patch.hook.narration.trim(),
        overlayText: patch.hook.overlayText.trim(),
      };
  }
  return next;
}

/** metadata に一緒に保存している、TargetMetadata 以外の情報 */
export interface VariantExtras {
  fitNote?: string | null;
  promptVersion?: string;
  editedByUser?: boolean;
}

export function pickExtras(stored: unknown): VariantExtras {
  const m = (stored ?? {}) as Record<string, unknown>;
  return {
    ...(typeof m["fitNote"] === "string" ? { fitNote: m["fitNote"] } : {}),
    ...(typeof m["promptVersion"] === "string" ? { promptVersion: m["promptVersion"] } : {}),
    ...(m["editedByUser"] === true ? { editedByUser: true } : {}),
  };
}

export interface UpdateVariantInput {
  projectId: string;
  targetId: string;
  patch: VariantTextPatch;
  ngWords: readonly string[];
}

export interface UpdateVariantResult {
  variantId: string;
  metadata: TargetMetadata;
  issues: VariantIssue[];
  status: "READY" | "PENDING";
}

/**
 * SNS 別テキストを担当者が直す（docs/api.md: PATCH /projects/:id/variants/:targetId）。
 * テキストだけを書き換え、動画のレンダリング結果（render_asset_id / render_cache_key）には触れない。
 * 直した後も Adapter で検証し、問題が残れば status を PENDING にして画面に出す。
 */
export async function updateVariantText(
  prisma: PrismaClient,
  registry: PlatformRegistry,
  input: UpdateVariantInput,
): Promise<UpdateVariantResult> {
  if (!registry.has(input.targetId)) {
    throw new VariantError("UNKNOWN_TARGET", `登録されていない出力先です: ${input.targetId}`);
  }
  const adapter = registry.getAdapter(input.targetId);
  return prisma.$transaction(async (tx) => {
    await lockProject(tx, input.projectId);
    const project = await tx.videoProject.findFirst({ where: { id: input.projectId, deletedAt: null } });
    if (!project) throw new VariantError("PROJECT_NOT_FOUND", "動画プロジェクトが見つかりません");
    if (!(VARIANT_EDITABLE_STATES as readonly string[]).includes(project.state)) {
      throw new VariantError("NOT_EDITABLE", `今の状態（${project.state}）ではテキストを直せません`);
    }
    if (project.currentScriptVersion === null) {
      throw new VariantError("VARIANT_NOT_FOUND", "SNS 別のテキストがまだありません");
    }
    const variant = await tx.platformVariant.findUnique({
      where: {
        projectId_targetId_scriptVersion: {
          projectId: project.id,
          targetId: input.targetId,
          scriptVersion: project.currentScriptVersion,
        },
      },
    });
    if (!variant || !variant.enabled) {
      throw new VariantError("VARIANT_NOT_FOUND", "この出力先のテキストはありません");
    }
    if (variant.status === "APPROVED") {
      throw new VariantError("NOT_EDITABLE", "承認済みのテキストは直せません");
    }
    const parsed = TargetMetadataSchema.safeParse(variant.metadata ?? { targetId: input.targetId });
    const current = parsed.success ? parsed.data : { targetId: input.targetId, hashtags: [] };
    const metadata = adapter.normalizeMetadata(applyVariantPatch(current, input.patch));
    const issues = checkTargetMetadata(adapter, metadata, input.ngWords);
    const status = issues.length === 0 ? "READY" : "PENDING";
    // 生成時の付帯情報（SNS への適合の所見・プロンプトの版）は残し、人が直したことを記録する
    const extras = pickExtras(variant.metadata);
    await tx.platformVariant.update({
      where: { id: variant.id },
      // レンダリング関連の列は変えない（テキストの修正で再レンダリングは発生しない）
      data: {
        metadata: { ...extras, ...metadata, editedByUser: true },
        metadataIssues: issues as object[],
        status,
      },
    });
    return { variantId: variant.id, metadata, issues, status };
  });
}

// ---------------------------------------------------------------- 不確実性の表示

/**
 * 市場データ（Trend Score）の取得元の SNS。公式 API で他人の動画の統計を取れるのは現状 YouTube だけ
 * （docs/multi-platform.md §3.7）。TrendSource を追加したらここに足す。
 */
export const TREND_DATA_PLATFORMS: readonly string[] = ["youtube"];

export interface TrendUncertainty {
  /** MEASURED = 市場データの取得元と同じ SNS / ESTIMATED = 他の SNS（推定） */
  basis: "MEASURED" | "ESTIMATED";
  note: string;
  /** Claude の所見（推定） */
  fitNote: string | null;
}

export function trendUncertainty(platform: string, fitNote: string | null): TrendUncertainty {
  if (TREND_DATA_PLATFORMS.includes(platform)) {
    return {
      basis: "MEASURED",
      note: "Trend Score は YouTube の公開データに基づく目安で、再生数を保証するものではありません。",
      fitNote,
    };
  }
  return {
    basis: "ESTIMATED",
    note: "この SNS のトレンドデータは取得していません。適合度は YouTube のデータと AI の所見からの推定です。",
    fitNote,
  };
}
