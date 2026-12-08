import { createDefaultRegistry } from "@aya/platforms";
import type { Script } from "@aya/schemas";
import { describe, expect, it } from "vitest";
import {
  applyVariantPatch,
  buildPlatformMetadataTask,
  checkTargetMetadata,
  describeIssuesForCorrection,
  PlatformMetadataOutputSchema,
  pickExtras,
  resolveProjectTargets,
  type TargetMetadataOutput,
  toTargetMetadata,
  trendUncertainty,
} from "../src";

const registry = createDefaultRegistry();
const channel = { genre: "英語", targetAudience: null, tone: null, ngWords: ["ムダ"], brandGuidelines: null };
const script: Script = {
  title: "通勤 10 分の英語練習",
  hook: "通勤時間を使おう",
  target: "会社員",
  duration_seconds: 5,
  scenes: [
    {
      scene_number: 1,
      duration: 5,
      visual_prompt: "電車",
      narration: "通勤時間を使おう",
      subtitle: "通勤時間",
      sound_effect: "",
      transition: "",
      priority: "CORE",
    },
  ],
  cta: "フォロー",
  description: "説明",
  hashtags: ["#英語"],
};

const raw = (targetId: string, overrides: Partial<TargetMetadataOutput> = {}): TargetMetadataOutput => ({
  target_id: targetId,
  title: " タイトル ",
  caption: "投稿文",
  description: "説明文",
  hashtags: ["#英語 学習", "英語学習", "#通勤"],
  cta: "保存してね",
  hook: { template_id: "shock_fact", narration: "読み上げ", overlay_text: "テロップ" },
  fit_note: "所見",
  ...overrides,
});

describe("buildPlatformMetadataTask", () => {
  it("asks for every selected target in one task, built from the config data", () => {
    const adapters = ["tiktok", "x_video"].map((id) => registry.getAdapter(id));
    const task = buildPlatformMetadataTask({
      channel,
      script,
      adapters,
      hookTemplates: registry.hookTemplates,
    });
    expect(task.operation).toBe("create_platform_metadata");
    expect(task.effort).toBe("low");
    expect(task.prompt).toContain("（target_id: tiktok）");
    expect(task.prompt).toContain("（target_id: x_video）");
    expect(task.prompt).toContain("全角は2文字として数える");
    // 推奨テンプレートの説明だけを含める
    expect(task.prompt).toContain("shock_fact（衝撃事実型）");
    expect(task.prompt).not.toContain("before_after");
    // ルールとチャンネル設定はキャッシュ対象。NG ワードを伝える
    expect(task.system.every((b) => b.cache)).toBe(true);
    expect(task.system[1]?.text).toContain("ムダ");
  });

  it("validates the output shape", () => {
    expect(PlatformMetadataOutputSchema.safeParse({ targets: [raw("tiktok")] }).success).toBe(true);
    expect(PlatformMetadataOutputSchema.safeParse({ targets: [] }).success).toBe(false);
  });
});

describe("toTargetMetadata", () => {
  it("drops fields the target does not use, trims text and normalizes hashtags", () => {
    const m = toTargetMetadata(raw("tiktok"), registry.getAdapter("tiktok"), registry.hookTemplates);
    expect(m).toEqual({
      targetId: "tiktok",
      caption: "投稿文",
      cta: "保存してね",
      hashtags: ["#英語学習", "#通勤"],
      hook: { templateId: "shock_fact", narration: "読み上げ", overlayText: "テロップ" },
    });
  });

  it("adds fixed hashtags and replaces an unknown hook template with the target's preferred one", () => {
    const adapter = registry.getAdapter("youtube_shorts");
    const m = toTargetMetadata(
      raw("youtube_shorts", {
        caption: "",
        hook: { template_id: "made_up", narration: "a", overlay_text: "" },
      }),
      adapter,
      registry.hookTemplates,
    );
    expect(m.title).toBe("タイトル");
    expect(m.caption).toBeUndefined();
    expect(m.hashtags[0]).toBe("#Shorts");
    expect(m.hook?.templateId).toBe(adapter.config.style.preferredHookTemplates[0]);
  });

  it("omits the hook when both texts are empty", () => {
    const m = toTargetMetadata(
      raw("tiktok", { hook: { template_id: "shock_fact", narration: " ", overlay_text: "" } }),
      registry.getAdapter("tiktok"),
      registry.hookTemplates,
    );
    expect(m.hook).toBeUndefined();
  });
});

describe("checkTargetMetadata / describeIssuesForCorrection", () => {
  it("reports limit, NG word and overclaim problems", () => {
    const adapter = registry.getAdapter("x_video");
    const m = { targetId: "x_video", caption: "必ずバズる。ムダを省く".repeat(20), hashtags: [] };
    const issues = checkTargetMetadata(adapter, m, ["ムダ"]);
    expect(issues.map((i) => i.code)).toEqual(["TOO_LONG", "NG_WORD", "OVERCLAIM"]);
    const text = describeIssuesForCorrection([{ adapter, issues }]);
    expect(text).toContain("x_video");
    expect(text).toContain("上限 280");
    expect(text).toContain("NG ワード（ムダ）");
  });

  it("returns no issues for valid text", () => {
    const adapter = registry.getAdapter("instagram_reels");
    expect(
      checkTargetMetadata(adapter, { targetId: "instagram_reels", caption: "a", hashtags: ["#a"] }, []),
    ).toEqual([]);
  });
});

describe("resolveProjectTargets", () => {
  it("uses the project's targets, dropping unknown ids and duplicates", () => {
    expect(resolveProjectTargets(registry, ["x_video", "nope", "x_video"], ["tiktok"])).toEqual(["x_video"]);
  });
  it("falls back to the channel defaults", () => {
    expect(resolveProjectTargets(registry, [], ["tiktok", "nope"])).toEqual(["tiktok"]);
    expect(resolveProjectTargets(registry, ["nope"], null)).toEqual([]);
  });
});

describe("applyVariantPatch / pickExtras", () => {
  const current = {
    targetId: "youtube_shorts",
    title: "前",
    description: "説明",
    hashtags: ["#a"],
    hook: { templateId: "list_teaser", narration: "n", overlayText: "o" },
  };
  it("changes only the given fields, clears empty ones and keeps the hook template", () => {
    const next = applyVariantPatch(current, {
      title: " 後 ",
      description: "",
      hashtags: ["#b"],
      hook: { narration: "n2", overlayText: "o2" },
    });
    expect(next).toEqual({
      targetId: "youtube_shorts",
      title: "後",
      hashtags: ["#b"],
      hook: { templateId: "list_teaser", narration: "n2", overlayText: "o2" },
    });
    expect(applyVariantPatch(current, { hook: null }).hook).toBeUndefined();
  });
  it("keeps only known extras", () => {
    expect(pickExtras({ fitNote: "f", promptVersion: "p", editedByUser: true, other: 1 })).toEqual({
      fitNote: "f",
      promptVersion: "p",
      editedByUser: true,
    });
    expect(pickExtras(null)).toEqual({});
  });
});

describe("trendUncertainty", () => {
  it("marks SNS without market data as estimated", () => {
    expect(trendUncertainty("youtube", null).basis).toBe("MEASURED");
    const other = trendUncertainty("tiktok", "所見");
    expect(other).toMatchObject({ basis: "ESTIMATED", fitNote: "所見" });
    expect(other.note).toContain("推定");
  });
});
