import { findNgWords, findOverclaims } from "@aya/core";
import type {
  HookTemplateRegistry,
  MetadataField,
  PlatformAdapter,
  TargetMetadata,
  ValidationIssue,
} from "@aya/platforms";
import { EXTERNAL_DATA_POLICY, type LlmTask } from "@aya/providers";
import type { Script } from "@aya/schemas";
import { z } from "zod";
import type { ScriptChannelInput } from "./generate-script";

export const PLATFORM_METADATA_PROMPT_VERSION = "create-platform-metadata@v1";

/**
 * Target 1 件分の出力。構造化出力で扱いやすいよう、使わない項目は省略せず空文字にさせる。
 * 文字数・ハッシュタグの個数は Adapter（設定データ）で検証するので、ここでは形式だけを決める。
 */
export const TargetMetadataOutputSchema = z.object({
  target_id: z.string().min(1),
  title: z.string(),
  caption: z.string(),
  description: z.string(),
  hashtags: z.array(z.string()).max(30),
  cta: z.string(),
  hook: z.object({
    template_id: z.string(),
    narration: z.string(),
    overlay_text: z.string(),
  }),
  /** この SNS にどの程度合いそうかの所見（推定。担当者に不確実性として見せる） */
  fit_note: z.string().max(300),
});
export type TargetMetadataOutput = z.infer<typeof TargetMetadataOutputSchema>;

export const PlatformMetadataOutputSchema = z.object({
  targets: z.array(TargetMetadataOutputSchema).min(1),
});
export type PlatformMetadataOutput = z.infer<typeof PlatformMetadataOutputSchema>;

export const PLATFORM_METADATA_RULES = `あなたは短尺動画を複数の SNS に配信する担当者です。
SNS に依存しない「マスター台本」をもとに、指定された各 SNS（target）向けのタイトル・投稿文・説明文・ハッシュタグ・CTA・冒頭フックを書き分けます。

ルール:
- 指定されたすべての target について、targets に 1 件ずつ出力してください。target_id は指定の値をそのまま使ってください。
- 各 target の文字数の上限・ハッシュタグの個数・必須項目・文体・作法を守ってください。「使わない」とされた項目は空文字（ハッシュタグは空配列）にしてください。
- ハッシュタグは # から始め、空白を入れないでください。本文には含めず hashtags に入れてください。
- hook はその SNS の冒頭テロップ（overlay_text）と読み上げ（narration）です。template_id は推奨テンプレートの ID から選んでください。
- 台本の内容と食い違うこと、台本に無い事実・数字は書かないでください。
- fit_note には、その SNS で受け入れられそうかの所見を 1〜2 文で書いてください。これは推定であり、YouTube 以外の SNS のトレンドデータは持っていない前提で書いてください。
- 指定された NG ワードは、言い換えも含めて使わないでください。
- 「必ずバズる」「確実に稼げる」のような断定、誇大な表現、誤情報は書かないでください。
- 出力は日本語で、指定の JSON Schema に従ってください。

${EXTERNAL_DATA_POLICY}`;

export interface PlatformMetadataRequest {
  channel: ScriptChannelInput;
  script: Script;
  adapters: readonly PlatformAdapter[];
  hookTemplates: HookTemplateRegistry;
  /** 直したい点（短縮の再要求など） */
  correction?: string;
}

function channelBlock(c: ScriptChannelInput): string {
  return [
    "# チャンネル設定",
    `- ジャンル: ${c.genre ?? "未設定"}`,
    `- ターゲット: ${c.targetAudience ?? "未設定"}`,
    `- トーン: ${c.tone ?? "未設定"}`,
    `- NG ワード: ${c.ngWords.length ? c.ngWords.join("、") : "なし"}`,
    ...(c.brandGuidelines ? [`- ブランドの方針: ${c.brandGuidelines}`] : []),
  ].join("\n");
}

/** 推奨されるフックテンプレートの説明（Target の設定に出てくるものだけ） */
function hookTemplateBlock(adapters: readonly PlatformAdapter[], registry: HookTemplateRegistry): string {
  const ids = [...new Set(adapters.flatMap((a) => a.config.style.preferredHookTemplates))];
  return [
    "# フックテンプレート",
    ...ids.map((id) => {
      const t = registry.get(id);
      return `- ${t.id}（${t.name}）: ${t.steps.join(" → ")}。${t.promptGuidance}`;
    }),
  ].join("\n");
}

/**
 * 選択されたすべての Target のテキストを Claude 1 回で生成するタスク（docs/multi-platform.md §3.4〜3.6）。
 * SNS ごとの作法は Adapter が設定データから組み立てるので、SNS 名による分岐は書かない。
 */
export function buildPlatformMetadataTask(req: PlatformMetadataRequest): LlmTask<PlatformMetadataOutput> {
  const prompt = [
    "# マスター台本",
    JSON.stringify(
      {
        title: req.script.title,
        hook: req.script.hook,
        target: req.script.target,
        duration_seconds: req.script.duration_seconds,
        cta: req.script.cta,
        description: req.script.description,
        hashtags: req.script.hashtags,
        scenes: req.script.scenes.map((s) => ({
          scene_number: s.scene_number,
          narration: s.narration,
          subtitle: s.subtitle,
          priority: s.priority,
        })),
      },
      null,
      2,
    ),
    "",
    "# 出力する SNS（target）",
    ...req.adapters.map((a) => a.buildMetadataPromptHints()),
    "",
    hookTemplateBlock(req.adapters, req.hookTemplates),
    "",
    `上のすべての target（${req.adapters.map((a) => a.config.id).join(", ")}）について出力してください。`,
    ...(req.correction ? ["", req.correction] : []),
  ].join("\n");
  return {
    operation: "create_platform_metadata",
    schema: PlatformMetadataOutputSchema,
    system: [
      { text: PLATFORM_METADATA_RULES, cache: true },
      { text: channelBlock(req.channel), cache: true },
    ],
    prompt,
    // テキストの書き分けは推論が軽いので low（docs/ai-orchestrator.md）
    effort: "low",
    maxTokens: 8_000,
  };
}

// ---------------------------------------------------------------- 変換と検証

const TEXT_FIELDS = ["title", "caption", "description", "cta"] as const;

/** 上限が null の項目（その SNS で使わない項目）。必須項目は除く */
function unusedFields(adapter: PlatformAdapter): Set<MetadataField> {
  const { text } = adapter.config;
  const unused = new Set<MetadataField>();
  const limits = { title: text.titleLimit, caption: text.captionLimit, description: text.descriptionLimit };
  for (const [field, limit] of Object.entries(limits) as [MetadataField, number | null][]) {
    if (limit === null && !text.requiredFields.includes(field)) unused.add(field);
  }
  return unused;
}

/**
 * Claude の出力を TargetMetadata にする。
 * - 空文字は「無し」にする。その SNS で使わない項目は捨てる（Claude が書いてしまっても検証で落とさない）
 * - 登録されていないフックテンプレートは、その SNS の推奨テンプレートの先頭に置き換える
 * - ハッシュタグの整形・固定タグ・個数の上限は Adapter の normalizeMetadata に任せる
 */
export function toTargetMetadata(
  raw: TargetMetadataOutput,
  adapter: PlatformAdapter,
  hookTemplates: HookTemplateRegistry,
): TargetMetadata {
  const unused = unusedFields(adapter);
  const text = (field: (typeof TEXT_FIELDS)[number]) => {
    const value = raw[field].trim();
    return value.length === 0 || unused.has(field) ? undefined : value;
  };
  const preferred = adapter.config.style.preferredHookTemplates;
  const templateId = hookTemplates.has(raw.hook.template_id) ? raw.hook.template_id : (preferred[0] ?? "");
  const hasHook = raw.hook.narration.trim().length > 0 || raw.hook.overlay_text.trim().length > 0;
  const metadata: TargetMetadata = {
    targetId: adapter.config.id,
    hashtags: raw.hashtags,
    ...(hasHook
      ? {
          hook: {
            templateId,
            narration: raw.hook.narration.trim(),
            overlayText: raw.hook.overlay_text.trim(),
          },
        }
      : {}),
  };
  for (const field of TEXT_FIELDS) {
    const value = text(field);
    if (value !== undefined) metadata[field] = value;
  }
  return adapter.normalizeMetadata(metadata);
}

/** Adapter の検証に、NG ワード・断定表現のチェックを加えた問題点 */
export type VariantIssue =
  | ValidationIssue
  | { field: "content"; code: "NG_WORD" | "OVERCLAIM"; message: string; words: string[] }
  | { field: "content"; code: "NOT_GENERATED"; message: string };

export function metadataTexts(m: TargetMetadata): string[] {
  return [
    m.title ?? "",
    m.caption ?? "",
    m.description ?? "",
    m.cta ?? "",
    ...m.hashtags,
    m.hook?.narration ?? "",
    m.hook?.overlayText ?? "",
  ].filter((t) => t.length > 0);
}

export function checkTargetMetadata(
  adapter: PlatformAdapter,
  metadata: TargetMetadata,
  ngWords: readonly string[],
): VariantIssue[] {
  const issues: VariantIssue[] = [...adapter.validateMetadata(metadata)];
  const texts = metadataTexts(metadata);
  const ng = findNgWords(texts, ngWords);
  if (ng.length > 0) {
    issues.push({ field: "content", code: "NG_WORD", message: `NG ワード（${ng.join("、")}）`, words: ng });
  }
  const over = findOverclaims(texts);
  if (over.length > 0) {
    issues.push({
      field: "content",
      code: "OVERCLAIM",
      message: `断定的な表現（${over.join("、")}）`,
      words: over,
    });
  }
  return issues;
}

/** 再要求のときに Claude に伝える問題点（Target ごと） */
export function describeIssuesForCorrection(
  problems: readonly { adapter: PlatformAdapter; issues: readonly VariantIssue[] }[],
): string {
  const lines = problems.map(({ adapter, issues }) => {
    const detail = issues
      .map((i) =>
        i.code === "TOO_LONG"
          ? `${i.field} が ${i.actual ?? "?"} 文字（上限 ${i.limit ?? "?"}）`
          : `${i.field}: ${i.message}`,
      )
      .join("、");
    return `- ${adapter.config.id}: ${detail}`;
  });
  return [
    "前回の出力には次の問題がありました。上限に収まるよう短くする・NG ワードや断定表現を取り除くなどして、下の target だけを出力し直してください。",
    ...lines,
  ].join("\n");
}
