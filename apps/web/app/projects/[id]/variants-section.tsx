"use client";

import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ApiError, api, type VariantItem, type VariantPatch, type VariantsResponse } from "../../../lib/api";
import { VARIANT_FIELD_LABEL, VARIANT_STATUS_LABEL } from "../../labels";
import { styles } from "../../styles";

type TextField = "title" | "caption" | "description";

function limitOf(v: VariantItem, field: TextField): number | null {
  return field === "title"
    ? v.fields.titleLimit
    : field === "caption"
      ? v.fields.captionLimit
      : v.fields.descriptionLimit;
}

/** その SNS で使う項目（上限が無い = 使わない。必須なら表示する） */
function usedFields(v: VariantItem): TextField[] {
  return (["title", "caption", "description"] as const).filter(
    (f) => limitOf(v, f) !== null || v.fields.required.includes(f),
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <button type="button" style={styles.secondaryButton} onClick={() => void copy()}>
      {copied ? "コピーしました" : label}
    </button>
  );
}

function EditForm({
  variant,
  onSave,
  onCancel,
}: {
  variant: VariantItem;
  onSave: (patch: VariantPatch) => Promise<void>;
  onCancel: () => void;
}) {
  const m = variant.metadata;
  const fields = usedFields(variant);
  const [values, setValues] = useState<Record<TextField, string>>({
    title: m?.title ?? "",
    caption: m?.caption ?? "",
    description: m?.description ?? "",
  });
  const [hashtags, setHashtags] = useState((m?.hashtags ?? []).join(" "));
  const [cta, setCta] = useState(m?.cta ?? "");
  const [saving, setSaving] = useState(false);
  const unit = variant.fields.lengthUnit === "WEIGHTED" ? "（全角は 2 文字）" : "";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    const patch: VariantPatch = {
      cta,
      hashtags: hashtags.split(/\s+/).filter(Boolean),
    };
    for (const f of fields) patch[f] = values[f];
    try {
      await onSave(patch);
    } catch {
      // エラーは親（VariantsSection）が表示する。入力は残す
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} style={{ marginTop: 8 }}>
      {fields.map((f) => (
        <label key={f} style={styles.field}>
          {VARIANT_FIELD_LABEL[f]}
          {limitOf(variant, f) !== null && (
            <span style={styles.muted}>
              上限 {limitOf(variant, f)} 文字{unit}・今 {[...values[f]].length} 文字
            </span>
          )}
          <textarea
            style={{ ...styles.input, minHeight: f === "title" ? 48 : 96 }}
            value={values[f]}
            onChange={(e) => setValues({ ...values, [f]: e.target.value })}
          />
        </label>
      ))}
      <label style={styles.field}>
        ハッシュタグ（空白区切り・最大 {variant.fields.hashtagLimit} 個）
        <input style={styles.input} value={hashtags} onChange={(e) => setHashtags(e.target.value)} />
      </label>
      <label style={styles.field}>
        CTA
        <input style={styles.input} value={cta} onChange={(e) => setCta(e.target.value)} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" style={{ ...styles.button, width: "auto" }} disabled={saving}>
          {saving ? "保存しています…" : "保存"}
        </button>
        <button type="button" style={styles.secondaryButton} onClick={onCancel} disabled={saving}>
          やめる
        </button>
      </div>
      <p style={styles.muted}>テキストだけを直します（動画は作り直しません）。</p>
    </form>
  );
}

function VariantCard({
  variant,
  canEdit,
  onSave,
}: {
  variant: VariantItem;
  canEdit: boolean;
  onSave: (targetId: string, patch: VariantPatch) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const m = variant.metadata;
  const post = variant.postText;
  const statusColor =
    variant.status === "READY" ? "#dafbe1" : variant.status === "PENDING" ? "#fff8c5" : "#eaeef2";

  return (
    <article style={styles.item}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
        <strong style={{ marginRight: 6 }}>{variant.displayName}</strong>
        <span style={styles.badge}>{variant.aspectRatio}</span>
        <span style={{ ...styles.badge, background: statusColor }}>
          {VARIANT_STATUS_LABEL[variant.status]}
        </span>
        {variant.editedByUser && <span style={styles.badge}>手動で修正</span>}
      </div>

      {variant.status === "GENERATING" || !m || !post ? (
        <p style={styles.muted}>作成中です…</p>
      ) : (
        <>
          {post.title && (
            <div style={{ margin: "8px 0" }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>タイトル</div>
              <p style={{ margin: "4px 0", wordBreak: "break-word" }}>{post.title}</p>
              <CopyButton text={post.title} label="タイトルをコピー" />
            </div>
          )}
          <div style={{ margin: "8px 0" }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {m.description && !m.caption ? "説明文" : "投稿文"}（そのまま貼り付けられる形）
            </div>
            <p
              style={{
                margin: "4px 0",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                background: "#f6f8fa",
                padding: 8,
                borderRadius: 6,
              }}
            >
              {post.body}
            </p>
            <CopyButton text={post.body} label="投稿文をコピー" />
          </div>
          {m.cta && <p style={{ margin: "6px 0" }}>CTA: {m.cta}</p>}
          {m.hook && (
            <p style={styles.muted}>
              冒頭フック: 「{m.hook.overlayText}」（読み上げ: {m.hook.narration}）
            </p>
          )}
        </>
      )}

      {variant.issues.length > 0 && (
        <ul role="alert" style={{ ...styles.error, paddingLeft: 20, margin: "6px 0" }}>
          {variant.issues.map((i, n) => (
            <li key={n}>
              {VARIANT_FIELD_LABEL[i.field] ?? i.field}: {i.message}
              {i.limit !== undefined && i.actual !== undefined ? `（${i.actual} / 上限 ${i.limit}）` : ""}
            </li>
          ))}
        </ul>
      )}

      <div style={{ ...styles.muted, margin: "6px 0" }}>
        不確実性: {variant.uncertainty.basis === "ESTIMATED" ? "【推定】" : ""}
        {variant.uncertainty.note}
        {variant.uncertainty.fitNote && <div>AI の所見（推定）: {variant.uncertainty.fitNote}</div>}
        {!variant.verified && <div>この SNS の仕様値（文字数など）は公式情報で確認中です。</div>}
      </div>

      {canEdit &&
        m &&
        (editing ? (
          <EditForm
            variant={variant}
            onCancel={() => setEditing(false)}
            onSave={async (patch) => {
              await onSave(variant.targetId, patch);
              setEditing(false);
            }}
          />
        ) : (
          <button type="button" style={styles.secondaryButton} onClick={() => setEditing(true)}>
            テキストを直す
          </button>
        ))}
    </article>
  );
}

/** SNS 別の結果カード（タイトル・投稿文・ハッシュタグ・CTA・フック、コピーボタン、手動修正） */
export function VariantsSection({
  projectId,
  csrfToken,
  version,
}: {
  projectId: string;
  csrfToken: string;
  /** プロジェクトの状態・台本の版が変わったら読み直す */
  version: string;
}) {
  const [data, setData] = useState<VariantsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.getVariants(projectId));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "SNS 別の結果を読み込めませんでした");
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load, version]);

  async function save(targetId: string, patch: VariantPatch) {
    setError(null);
    try {
      await api.updateVariant(projectId, targetId, patch, csrfToken);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "保存できませんでした");
      throw err;
    }
  }

  if (!data || data.variants.length === 0) return null;
  return (
    <section style={styles.section}>
      <h2 style={{ fontSize: 18, marginTop: 0 }}>SNS 別の結果</h2>
      <p style={styles.muted}>{data.notice}</p>
      {error && (
        <p role="alert" style={styles.error}>
          {error}
        </p>
      )}
      {data.variants.map((v) => (
        <VariantCard key={v.targetId} variant={v} canEdit={data.canEdit} onSave={save} />
      ))}
    </section>
  );
}
