// ブラウザから API を呼ぶ薄いクライアント。/api/* は Next の rewrite で API サーバへ転送される（同一オリジン）。
// Secret は扱わない。認証は httpOnly Cookie、状態を変えるリクエストには CSRF トークンを付ける。

export interface ChannelSummary {
  id: string;
  name: string;
  role: "OWNER" | "EDITOR" | "APPROVER" | "VIEWER";
  permissions: string[];
}

export interface Profile {
  id: string;
  email: string;
  displayName: string;
  channels: ChannelSummary[];
}

export interface SessionResponse {
  user: Profile;
  csrfToken: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit & { csrfToken?: string } = {}): Promise<T> {
  const { csrfToken, headers, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    credentials: "same-origin",
    headers: {
      ...(rest.body ? { "content-type": "application/json" } : {}),
      ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
      ...headers,
    },
  });
  if (res.status === 204) return undefined as T;
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(res.status, error?.code ?? "UNKNOWN", error?.message ?? "エラーが発生しました");
  }
  return body as T;
}

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export interface ResearchRunSummary {
  id: string;
  state: string;
  keywords: string[];
  createdAt: string;
  completedAt: string | null;
}

export interface ResearchRunDetail extends ResearchRunSummary {
  channelId: string;
  /** かんたん生成で始めた分析は mode = "QUICK" */
  params: { mode?: string; theme?: string; targets?: string[] } | null;
  region: string;
  quotaUsed: number;
  jobs: {
    id: string;
    jobType: string;
    status: string;
    errorCode: string | null;
    errorMessage: string | null;
  }[];
  competitorVideos: { total: number; shortsEstimated: number };
}

export interface TrendItem {
  id: string;
  topic: string;
  trendType: string;
  trendScore: number;
  uncertainty: string | null;
  competitionLevel: RiskLevel | null;
  risks: unknown;
}

export interface IdeaItem {
  id: string;
  label: string;
  status: "PROPOSED" | "SELECTED" | "DISCARDED";
  title: string;
  theme: string;
  target: string;
  hook: string;
  story: string;
  durationSec: number;
  sceneCount: number;
  cta: string;
  trendScore: number;
  originalityScore: number;
  copyRisk: RiskLevel;
  policyRisk: RiskLevel;
  risks: unknown;
  autoSelectable: boolean;
  notAutoSelectableReason: string | null;
}

export interface IdeasResponse {
  state: string;
  selectionMode: "AUTO_TOP" | "MANUAL";
  canSelect: boolean;
  project: { id: string; code: string; state: string; ideaId: string | null } | null;
  notice: string;
  ideas: IdeaItem[];
}

/** ジョブを起動する POST に付ける、送信ごとに変わらないキー（二重送信しても 1 回だけ実行される） */
export function newIdempotencyKey(): string {
  return `web-${crypto.randomUUID()}`;
}

export interface SceneItem {
  scene_number: number;
  duration: number;
  visual_prompt: string;
  narration: string;
  subtitle: string;
  sound_effect: string;
  transition: string;
  priority: "CORE" | "OPTIONAL";
}

/** 指示書 §17 の台本 JSON */
export interface ScriptContent {
  title: string;
  hook: string;
  target: string;
  duration_seconds: number;
  scenes: SceneItem[];
  cta: string;
  description: string;
  hashtags: string[];
}

export type RevisionScope = "SCRIPT" | "SCENES" | "METADATA";

export interface RevisionItem {
  id: string;
  fromVersion: number;
  toVersion: number | null;
  instruction: string;
  requestedBy: string | null;
  summary: { changeSummary?: string; requestedScope?: RevisionScope; unchanged?: boolean } | null;
  createdAt: string;
}

export interface ProjectDetail {
  id: string;
  code: string;
  channelId: string;
  state: string;
  researchRunId: string | null;
  idea: { id: string; label: string; title: string; theme: string; target: string } | null;
  currentScriptVersion: number | null;
  script: ScriptContent | null;
  versions: { version: number; parentVersion: number | null; createdBy: "AI" | "USER"; createdAt: string }[];
  revisions: RevisionItem[];
  working: boolean;
  lastError: { jobType: string; message: string | null } | null;
  canRevise: boolean;
}

export interface FieldChange {
  field: string;
  before: string | number;
  after: string | number;
}

export interface ScriptDiff {
  from: number;
  to: number;
  fields: FieldChange[];
  scenes: { sceneNumber: number; change: "ADDED" | "REMOVED" | "CHANGED"; fields: FieldChange[] }[];
  unchanged: boolean;
}

export interface PlatformTargetItem {
  id: string;
  platform: string;
  displayName: string;
  aspectRatio: string;
  verified: boolean;
}

export interface ChannelSettingsSummary {
  channelId: string;
  genre: string | null;
  defaultTargets: string[];
  ideaSelectionMode: "AUTO_TOP" | "MANUAL";
}

export interface VariantMetadata {
  targetId: string;
  title?: string;
  caption?: string;
  description?: string;
  hashtags: string[];
  cta?: string;
  hook?: { templateId: string; narration: string; overlayText: string };
}

export interface VariantIssue {
  field: string;
  code: string;
  message: string;
  limit?: number;
  actual?: number;
}

export type VariantStatus = "GENERATING" | "PENDING" | "READY" | "APPROVED" | "REJECTED";

export interface VariantItem {
  targetId: string;
  platform: string;
  displayName: string;
  aspectRatio: string;
  verified: boolean;
  status: VariantStatus;
  fields: {
    required: string[];
    titleLimit: number | null;
    captionLimit: number | null;
    descriptionLimit: number | null;
    hashtagLimit: number;
    lengthUnit: "CHAR" | "WEIGHTED";
  };
  metadata: VariantMetadata | null;
  postText: { title?: string; body: string } | null;
  issues: VariantIssue[];
  editedByUser: boolean;
  uncertainty: { basis: "MEASURED" | "ESTIMATED"; note: string; fitNote: string | null };
}

export interface VariantsResponse {
  state: string;
  scriptVersion: number | null;
  canEdit: boolean;
  notice: string;
  variants: VariantItem[];
}

export interface VariantPatch {
  title?: string | null;
  caption?: string | null;
  description?: string | null;
  cta?: string | null;
  hashtags?: string[];
}

export const api = {
  login: (email: string, password: string) =>
    request<SessionResponse>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  me: () => request<SessionResponse>("/api/v1/auth/me"),
  logout: (csrfToken: string) => request<void>("/api/v1/auth/logout", { method: "POST", csrfToken }),
  listResearchRuns: (channelId: string) =>
    request<{ researchRuns: ResearchRunSummary[] }>(`/api/v1/channels/${channelId}/research-runs`),
  startResearchRun: (
    channelId: string,
    keywords: string[] | undefined,
    csrfToken: string,
    idempotencyKey: string,
  ) =>
    request<{ researchRunId: string; jobId: string }>(`/api/v1/channels/${channelId}/research-runs`, {
      method: "POST",
      csrfToken,
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify(keywords && keywords.length > 0 ? { keywords } : {}),
    }),
  getResearchRun: (id: string) => request<ResearchRunDetail>(`/api/v1/research-runs/${id}`),
  getTrends: (id: string) =>
    request<{ notice: string; trends: TrendItem[] }>(`/api/v1/research-runs/${id}/trends`),
  getIdeas: (id: string) => request<IdeasResponse>(`/api/v1/research-runs/${id}/ideas`),
  selectIdea: (ideaId: string, csrfToken: string) =>
    request<{ projectId: string; projectCode: string; swapped: boolean }>(`/api/v1/ideas/${ideaId}/select`, {
      method: "POST",
      csrfToken,
    }),
  listPlatformTargets: () => request<{ targets: PlatformTargetItem[] }>("/api/v1/platform-targets"),
  getChannelSettings: (channelId: string) =>
    request<ChannelSettingsSummary>(`/api/v1/channels/${channelId}/settings`),
  quickGenerate: (
    body: { channelId: string; theme: string; targets: string[] },
    csrfToken: string,
    idempotencyKey: string,
  ) =>
    request<{ researchRunId: string; jobId: string; targets: string[] }>("/api/v1/quick-generate", {
      method: "POST",
      csrfToken,
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify(body),
    }),
  getVariants: (projectId: string) => request<VariantsResponse>(`/api/v1/projects/${projectId}/variants`),
  updateVariant: (projectId: string, targetId: string, patch: VariantPatch, csrfToken: string) =>
    request<{ status: VariantStatus; issues: VariantIssue[] }>(
      `/api/v1/projects/${projectId}/variants/${targetId}`,
      { method: "PATCH", csrfToken, body: JSON.stringify(patch) },
    ),
  getProject: (id: string) => request<ProjectDetail>(`/api/v1/projects/${id}`),
  getScriptDiff: (id: string, from: number, to: number) =>
    request<ScriptDiff>(`/api/v1/projects/${id}/scripts/diff?from=${from}&to=${to}`),
  requestRevision: (
    id: string,
    body: { instruction: string; scope: RevisionScope },
    csrfToken: string,
    idempotencyKey: string,
  ) =>
    request<{ revisionId: string; jobId: string; fromVersion: number }>(`/api/v1/projects/${id}/revisions`, {
      method: "POST",
      csrfToken,
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify(body),
    }),
};
