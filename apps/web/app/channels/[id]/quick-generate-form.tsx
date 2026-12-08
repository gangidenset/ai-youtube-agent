"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { ApiError, api, newIdempotencyKey, type PlatformTargetItem } from "../../../lib/api";
import { styles } from "../../styles";

/**
 * かんたん生成: ① テーマ ② 出力先 SNS（既定はチャンネル設定）③ [動画を生成]。
 * Phase 1 は市場分析 → 企画の自動採用 → 台本 → SNS 別テキストまで進む（動画の生成は Phase 2）。
 */
export function QuickGenerateForm({ channelId, csrfToken }: { channelId: string; csrfToken: string }) {
  const router = useRouter();
  const [targets, setTargets] = useState<PlatformTargetItem[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [theme, setTheme] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 二重に押しても 1 回だけ始まるよう、入力ごとにキーを固定する
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);

  useEffect(() => {
    Promise.all([api.listPlatformTargets(), api.getChannelSettings(channelId)]).then(
      ([t, s]) => {
        setTargets(t.targets);
        setSelected(s.defaultTargets);
      },
      (err: unknown) => setError(err instanceof ApiError ? err.message : "出力先を読み込めませんでした"),
    );
  }, [channelId]);

  function toggle(id: string) {
    setSelected((cur) => (cur.includes(id) ? cur.filter((t) => t !== id) : [...cur, id]));
    setIdempotencyKey(newIdempotencyKey());
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (theme.trim().length === 0 || selected.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      // 表示順（Registry の順）にそろえて送る
      const ordered = (targets ?? []).map((t) => t.id).filter((id) => selected.includes(id));
      const res = await api.quickGenerate(
        { channelId, theme: theme.trim(), targets: ordered },
        csrfToken,
        idempotencyKey,
      );
      router.push(`/research-runs/${res.researchRunId}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "開始できませんでした");
      setSubmitting(false);
    }
  }

  return (
    <section style={styles.section}>
      <h2 style={{ fontSize: 18, marginTop: 0 }}>かんたん生成</h2>
      <form onSubmit={submit}>
        <label style={styles.field}>
          ① テーマ
          <input
            style={styles.input}
            value={theme}
            maxLength={100}
            placeholder="例: AI副業の始め方"
            onChange={(e) => {
              setTheme(e.target.value);
              setIdempotencyKey(newIdempotencyKey());
            }}
          />
        </label>
        <fieldset style={{ ...styles.field, border: "none", padding: 0, margin: "0 0 16px" }}>
          <legend style={{ marginBottom: 6 }}>② 出力先の SNS</legend>
          {targets === null ? (
            <span style={styles.muted}>読み込み中…</span>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {targets.map((t) => (
                <label
                  key={t.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "8px 10px",
                    border: "1px solid #d0d7de",
                    borderRadius: 8,
                    background: selected.includes(t.id) ? "#ddf4ff" : "#fff",
                  }}
                >
                  <input type="checkbox" checked={selected.includes(t.id)} onChange={() => toggle(t.id)} />
                  {t.displayName}
                  <span style={styles.muted}>{t.aspectRatio}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        {error && (
          <p role="alert" style={styles.error}>
            {error}
          </p>
        )}
        <button
          style={styles.button}
          type="submit"
          disabled={submitting || theme.trim().length === 0 || selected.length === 0}
        >
          {submitting ? "開始しています…" : "③ 動画を生成"}
        </button>
      </form>
      <p style={styles.muted}>
        市場分析 → 企画の自動採用 → 台本 → SNS
        別のタイトル・投稿文を作ります（現在は台本とテキストまで。動画の生成は今後対応）。投稿前に必ず内容を確認してください。
      </p>
    </section>
  );
}
