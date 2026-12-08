import { hasPermission } from "@aya/core";
import type { PrismaClient } from "@aya/db";
import {
  pickExtras,
  resolveProjectTargets,
  trendUncertainty,
  updateVariantText,
  VARIANT_EDITABLE_STATES,
  VariantError,
} from "@aya/orchestrator";
import { type PlatformRegistry, TargetMetadataSchema } from "@aya/platforms";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { writeAuditLog } from "../audit";
import { requireAuth } from "../auth/guards";
import { AppError, forbidden } from "../errors";

const Params = z.object({ id: z.uuid() });
const TargetParams = z.object({ id: z.uuid(), targetId: z.string().regex(/^[a-z][a-z0-9_]*$/) });

const text = (max: number) => z.string().max(max).nullable().optional();
/** 手動修正の入力。上限は SNS ごとの検証（Adapter）で確かめるので、ここでは極端に長い入力だけを止める */
const PatchBody = z
  .object({
    title: text(1000),
    caption: text(10_000),
    description: text(10_000),
    cta: text(1000),
    hashtags: z.array(z.string().max(100)).max(50).optional(),
    hook: z
      .object({ narration: z.string().max(500), overlayText: z.string().max(200) })
      .nullable()
      .optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: "直す項目を 1 つ以上指定してください" });

const notFound = () => new AppError(404, "NOT_FOUND", "見つかりません");

const VARIANT_ERROR_STATUS: Record<VariantError["code"], number> = {
  PROJECT_NOT_FOUND: 404,
  VARIANT_NOT_FOUND: 404,
  UNKNOWN_TARGET: 404,
  NOT_EDITABLE: 409,
};

export async function variantRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  platforms: PlatformRegistry,
): Promise<void> {
  /** プロジェクトを読み込み権限を確かめる（所属していないチャンネルは 404、権限が足りなければ 403） */
  async function loadProject(request: FastifyRequest, permission: "channel:read" | "channel:edit") {
    const params = Params.safeParse(request.params);
    if (!params.success) throw notFound();
    const auth = requireAuth(request);
    const project = await prisma.videoProject.findFirst({
      where: { id: params.data.id, deletedAt: null },
      include: { channel: { include: { settings: true } } },
    });
    if (!project) throw notFound();
    const membership = await prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId: project.channelId, userId: auth.userId } },
    });
    if (!membership || project.channel.deletedAt || !hasPermission(membership.role, "channel:read")) {
      throw notFound();
    }
    if (!hasPermission(membership.role, permission)) throw forbidden();
    return { project, auth, role: membership.role };
  }

  /** Target 別の成果物（Phase 1 はテキストのみ）。今の台本の版のものを返す */
  app.get("/api/v1/projects/:id/variants", async (request) => {
    const { project, role } = await loadProject(request, "channel:read");
    const targetIds = resolveProjectTargets(
      platforms,
      project.targets,
      project.channel.settings?.defaultTargets,
    );
    const rows =
      project.currentScriptVersion === null
        ? []
        : await prisma.platformVariant.findMany({
            where: { projectId: project.id, scriptVersion: project.currentScriptVersion, enabled: true },
          });
    const byTarget = new Map(rows.map((r) => [r.targetId, r]));
    const editable =
      hasPermission(role, "channel:edit") &&
      (VARIANT_EDITABLE_STATES as readonly string[]).includes(project.state);

    // 表示順は Registry の順（UI のチェックボックスと同じ）。Registry から消えた Target の行は出さない
    const ordered = platforms.list().filter((c) => targetIds.includes(c.id) || byTarget.has(c.id));
    return {
      projectId: project.id,
      state: project.state,
      scriptVersion: project.currentScriptVersion,
      canEdit: editable,
      notice:
        "市場データは YouTube から取得しています。他の SNS への適合度は推定です。SNS の仕様値（文字数など）は公式情報で確認中のものを含みます。",
      variants: ordered.map((config) => {
        const row = byTarget.get(config.id);
        const adapter = platforms.getAdapter(config.id);
        const parsed = row?.metadata ? TargetMetadataSchema.safeParse(row.metadata) : null;
        const metadata = parsed?.success ? parsed.data : null;
        const extras = pickExtras(row?.metadata);
        return {
          targetId: config.id,
          platform: config.platform,
          displayName: config.displayName,
          aspectRatio: config.video.aspectRatio,
          verified: config.verified,
          specVersion: config.specVersion,
          /** GENERATING = まだ生成されていない（生成中） */
          status: row ? row.status : "GENERATING",
          fields: {
            required: config.text.requiredFields,
            titleLimit: config.text.titleLimit,
            captionLimit: config.text.captionLimit,
            descriptionLimit: config.text.descriptionLimit,
            hashtagLimit: config.text.hashtagLimit,
            lengthUnit: config.text.textLengthUnit,
          },
          metadata,
          postText: metadata ? adapter.formatPostText(metadata) : null,
          issues: row?.metadataIssues ?? [],
          editedByUser: extras.editedByUser ?? false,
          uncertainty: trendUncertainty(config.platform, extras.fitNote ?? null),
          updatedAt: row?.updatedAt ?? null,
        };
      }),
    };
  });

  /** テキストの手動修正（再レンダリングは発生しない） */
  app.patch("/api/v1/projects/:id/variants/:targetId", async (request) => {
    const params = TargetParams.safeParse(request.params);
    if (!params.success) throw notFound();
    const { project, auth } = await loadProject(request, "channel:edit");
    const body = PatchBody.safeParse(request.body ?? {});
    if (!body.success) {
      throw new AppError(400, "VALIDATION_ERROR", "入力が正しくありません", body.error.issues);
    }
    try {
      const result = await updateVariantText(prisma, platforms, {
        projectId: project.id,
        targetId: params.data.targetId,
        patch: body.data,
        ngWords: project.channel.settings?.ngWords ?? [],
      });
      await writeAuditLog(prisma, request, {
        level: "INFO",
        category: "WORKFLOW",
        message: "platform variant text edited",
        actorId: auth.userId,
        channelId: project.channelId,
        context: {
          projectId: project.id,
          targetId: params.data.targetId,
          fields: Object.keys(body.data).join(","),
          status: result.status,
        },
      });
      return {
        targetId: params.data.targetId,
        status: result.status,
        metadata: result.metadata,
        postText: platforms.getAdapter(params.data.targetId).formatPostText(result.metadata),
        issues: result.issues,
      };
    } catch (err) {
      if (err instanceof VariantError) {
        throw new AppError(VARIANT_ERROR_STATUS[err.code], err.code, err.message);
      }
      throw err;
    }
  });
}
