import type { PrismaClient } from "@aya/db";
import type { PlatformRegistry } from "@aya/platforms";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireChannelPermission } from "../auth/guards";
import { AppError } from "../errors";
import { createResearchRun, idempotencyKeyOf } from "./research-runs";

const QuickBody = z.object({
  channelId: z.uuid(),
  theme: z.string().trim().min(1).max(100),
  /** 省略時はチャンネルの既定（channel_settings.default_targets） */
  targets: z.array(z.string().min(1).max(50)).min(1).max(20).optional(),
});

const ChannelParams = z.object({ id: z.uuid() });

/** 市場分析の期間（かんたん生成は既定の 7 日） */
const QUICK_LOOKBACK_DAYS = 7;

export async function quickGenerateRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  platforms: PlatformRegistry,
): Promise<void> {
  /**
   * シンプルフロー（docs/multi-platform.md §2 の 11）: テーマと出力先 SNS を受け取り、
   * 市場分析 → 企画の自動採用（AUTO_TOP）→ 台本 → SNS 別テキスト を順に進める。最初のジョブを登録して 202 を返す。
   */
  app.post("/api/v1/quick-generate", async (request, reply) => {
    const body = QuickBody.safeParse(request.body ?? {});
    if (!body.success) {
      throw new AppError(400, "VALIDATION_ERROR", "テーマ（1〜100 文字）と出力先を指定してください");
    }
    const { channelId, theme } = body.data;
    const { auth } = await requireChannelPermission(prisma, request, channelId, "channel:edit");
    const idempotencyKey = `quick_generate:${channelId}:${idempotencyKeyOf(request)}`;

    const settings = await prisma.channelSettings.findUnique({ where: { channelId } });
    // 既定を使うときは、登録されていない Target（SNS の定義が削除された場合）を黙って除く
    const requested = body.data.targets ?? (settings?.defaultTargets ?? []).filter((id) => platforms.has(id));
    const unknown = requested.filter((id) => !platforms.has(id));
    if (unknown.length > 0) {
      throw new AppError(400, "UNKNOWN_TARGET", `登録されていない出力先です: ${unknown.join(", ")}`);
    }
    if (requested.length === 0) {
      throw new AppError(400, "TARGETS_REQUIRED", "出力先の SNS を 1 つ以上選んでください");
    }
    const targets = platforms.resolveSelection(requested).map((c) => c.id);

    const result = await createResearchRun(prisma, {
      channelId,
      actorId: auth.userId,
      idempotencyKey,
      keywords: [theme],
      region: settings?.region ?? "JP",
      params: { lookbackDays: QUICK_LOOKBACK_DAYS, mode: "QUICK", theme, targets },
    });
    return reply.status(202).send({ ...result, targets });
  });

  /** 制作条件のうち、画面で使う項目（docs/api.md: GET /channels/:id/settings） */
  app.get("/api/v1/channels/:id/settings", async (request) => {
    const params = ChannelParams.safeParse(request.params);
    if (!params.success) throw new AppError(404, "NOT_FOUND", "見つかりません");
    await requireChannelPermission(prisma, request, params.data.id, "channel:read");
    const settings = await prisma.channelSettings.findUnique({ where: { channelId: params.data.id } });
    return {
      channelId: params.data.id,
      genre: settings?.genre ?? null,
      language: settings?.language ?? "ja",
      region: settings?.region ?? "JP",
      defaultDurationSec: settings?.defaultDurationSec ?? 30,
      ideaSelectionMode: settings?.ideaSelectionMode ?? "AUTO_TOP",
      // 登録されていない Target は除く（SNS の定義が削除された場合）
      defaultTargets: (settings?.defaultTargets ?? []).filter((id) => platforms.has(id)),
    };
  });
}
