import {
  LABEL_KEY_RE,
  LABEL_VALUE_RE,
  MAX_LABEL_FILTERS,
  MAX_RUN_LABEL_VALUE_CHARS
} from "@ahub/contracts";
import { create } from "zustand";
import type { AgentName, ApiScope, EffortLevel, NotifyTarget, RunRecord } from "@/types";

export { LABEL_KEY_RE, LABEL_VALUE_RE, MAX_LABEL_FILTERS };

export function parseLabelFilterKv(
  raw: string
): { ok: true; kv: string; key: string; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, error: "标签筛选格式须为 key=value" };
  }
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) {
    return { ok: false, error: "标签筛选格式须为 key=value" };
  }
  const key = raw.slice(0, eqIdx);
  const value = raw.slice(eqIdx + 1);
  if (!LABEL_KEY_RE.test(key)) {
    return { ok: false, error: "标签键须为 1-64 位小写字母、数字或 . _ / -" };
  }
  if ([...value].length > MAX_RUN_LABEL_VALUE_CHARS || !LABEL_VALUE_RE.test(value)) {
    return { ok: false, error: `标签值须 <= ${MAX_RUN_LABEL_VALUE_CHARS} 字符且不含控制字符` };
  }
  return { ok: true, kv: `${key}=${value}`, key, value };
}

export function runMatchesLabelFilters(run: RunRecord, filters: string[]): boolean {
  if (filters.length === 0) return true;
  if (!run.labels) return false;
  for (const kv of filters) {
    const eqIdx = kv.indexOf("=");
    if (eqIdx <= 0) return false;
    const key = kv.slice(0, eqIdx);
    const value = kv.slice(eqIdx + 1);
    if (run.labels[key] !== value) return false;
  }
  return true;
}

export function areLabelFiltersEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

export function computeMatchedRunIds(
  fetchedRuns: RunRecord[],
  allRuns: RunRecord[],
  filters: string[]
): Set<string> {
  const nextIds = new Set(fetchedRuns.map((r) => r.id));
  for (const r of allRuns) {
    if (runMatchesLabelFilters(r, filters)) {
      nextIds.add(r.id);
    } else if (r.labels !== undefined) {
      nextIds.delete(r.id);
    }
  }
  return nextIds;
}

export type ThemeMode = "dark" | "light";
export type AuthStatus = "checking" | "authenticated" | "unauthenticated";
export type AuthScope = ApiScope;

export function hasAuthenticatedSession(authStatus: AuthStatus): boolean {
  return authStatus === "authenticated";
}
export type WorkspaceMode = "board" | "inbox" | "runs";
export type LeftRailTab = "threads" | "native" | "nodes";
export type CenterPaneMode = "controlled" | "native";
export type InspectorTab = "events" | "queue" | "lineage" | "control" | "deliveries";
export type NotifyDialogTab = "webpush" | "channels" | "routes";
export type StreamStatus = "connecting" | "connected" | "disconnected";

export interface ComposerDraft {
  mode: "new" | "reply";
  nodeId: string;
  workdir: string;
  agent: AgentName;
  model: string;
  effort: EffortLevel;
  sandbox: boolean;
  notifyTarget: NotifyTarget;
  notifyChannelId?: string;
  boardTopicId: string | null;
  prompt: string;
}

interface WorkbenchState {
  theme: ThemeMode;
  token: string;
  authRevision: number;
  authStatus: AuthStatus;
  authKind: string | null;
  authScope: AuthScope | null;
  allowedBoardPrefixes: string[] | undefined;
  sessionExpired: boolean;
  streamStatus: StreamStatus;
  workspaceMode: WorkspaceMode;
  pendingDrawerOpen: boolean;
  nativeInspectorPinned: boolean;
  selectedInboxItemKey: string | null;
  leftTab: LeftRailTab;
  centerMode: CenterPaneMode;
  activeTab: InspectorTab;
  threadQuery: string;
  labelFilters: string[];
  labelMatchedRunIds: Set<string> | null;
  labelFilterLoading: boolean;
  labelFilterError: string | null;
  onboardingOpen: boolean;
  keysDialogOpen: boolean;
  browserNotifyOpen: boolean;
  notifyDialogTab: NotifyDialogTab;
  mobileLeftOpen: boolean;
  mobileRightOpen: boolean;
  boardMobileLeftOpen: boolean;
  boardMobileRightOpen: boolean;
  boardMobileShowDetail: boolean;
  errorBanner: string | null;
  composerNotice: string | null;
  versionDriftTarget: string | null;
  dismissedVersionDrift: string | null;
  composer: ComposerDraft;
  submittingRun: boolean;
  retryingRunIds: Record<string, boolean>;
  redeliveringIds: Record<string, boolean>;
  acknowledgingIds: Record<string, boolean>;
  answeringQuestionIds: Record<string, boolean>;
  submittingBoardMessage: boolean;
  updatingBoardTopic: boolean;
  boardDispatchingRun: boolean;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setToken: (token: string) => void;
  setAuthState: (
    authStatus: AuthStatus,
    authKind?: string | null,
    authScope?: AuthScope | null,
    allowedBoardPrefixes?: string[]
  ) => void;
  markSessionExpired: (message: string) => void;
  setStreamStatus: (status: StreamStatus) => void;
  setWorkspaceMode: (mode: WorkspaceMode) => void;
  setPendingDrawerOpen: (open: boolean) => void;
  setNativeInspectorPinned: (pinned: boolean) => void;
  setSelectedInboxItemKey: (key: string | null) => void;
  setLeftTab: (tab: LeftRailTab) => void;
  setCenterMode: (mode: CenterPaneMode) => void;
  setActiveTab: (tab: InspectorTab) => void;
  setThreadQuery: (q: string) => void;
  setLabelFilters: (filters: string[]) => void;
  addLabelFilter: (kv: string) => void;
  removeLabelFilter: (kv: string) => void;
  clearLabelFilters: () => void;
  setLabelMatchedRunIds: (ids: Set<string> | null) => void;
  setLabelFilterLoading: (loading: boolean) => void;
  setLabelFilterError: (err: string | null) => void;
  syncRunInLabelMatches: (run: RunRecord) => void;
  setOnboardingOpen: (open: boolean) => void;
  setKeysDialogOpen: (open: boolean) => void;
  setBrowserNotifyOpen: (open: boolean) => void;
  openBrowserNotify: (tab?: NotifyDialogTab) => void;
  setMobileLeftOpen: (open: boolean) => void;
  setMobileRightOpen: (open: boolean) => void;
  setBoardMobileLeftOpen: (open: boolean) => void;
  setBoardMobileRightOpen: (open: boolean) => void;
  setBoardMobileShowDetail: (show: boolean) => void;
  setErrorBanner: (msg: string | null) => void;
  setComposerNotice: (msg: string | null) => void;
  setVersionDriftTarget: (version: string | null) => void;
  dismissVersionDrift: (version?: string) => void;
  patchComposer: (patch: Partial<ComposerDraft>) => void;
  setSubmittingRun: (submitting: boolean) => void;
  setRetryingRun: (runId: string, busy: boolean) => void;
  setRedelivering: (key: string, busy: boolean) => void;
  setAcknowledging: (eventId: string, busy: boolean) => void;
  setAnsweringQuestion: (messageId: string, busy: boolean) => void;
  setSubmittingBoardMessage: (submitting: boolean) => void;
  setUpdatingBoardTopic: (updating: boolean) => void;
  setBoardDispatchingRun: (dispatching: boolean) => void;
}

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem("ahub-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore storage restriction
  }
  return "dark";
}

function readInitialToken(): string {
  try {
    const url = new URL(window.location.href);
    const paramToken = url.searchParams.get("token");
    if (paramToken && paramToken.trim()) {
      localStorage.setItem("ahub-token", paramToken.trim());
      url.searchParams.delete("token");
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
      return paramToken.trim();
    }
    return localStorage.getItem("ahub-token") ?? "";
  } catch {
    return "";
  }
}

function applyThemeToDom(theme: ThemeMode): void {
  try {
    localStorage.setItem("ahub-theme", theme);
  } catch {
    // ignore
  }
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.style.colorScheme = theme;
}

function patchBusyRecord(
  prev: Record<string, boolean>,
  key: string,
  busy: boolean
): Record<string, boolean> {
  if (busy) {
    if (prev[key]) return prev;
    return { ...prev, [key]: true };
  }
  if (!(key in prev)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  theme: readInitialTheme(),
  token: readInitialToken(),
  authRevision: 0,
  authStatus: "checking",
  authKind: null,
  authScope: null,
  allowedBoardPrefixes: undefined,
  sessionExpired: false,
  streamStatus: "connecting",
  workspaceMode: "runs",
  pendingDrawerOpen: false,
  nativeInspectorPinned: false,
  selectedInboxItemKey: null,
  leftTab: "threads",
  centerMode: "controlled",
  activeTab: "events",
  threadQuery: "",
  labelFilters: [],
  labelMatchedRunIds: null,
  labelFilterLoading: false,
  labelFilterError: null,
  onboardingOpen: false,
  keysDialogOpen: false,
  browserNotifyOpen: false,
  notifyDialogTab: "webpush",
  mobileLeftOpen: false,
  mobileRightOpen: false,
  boardMobileLeftOpen: false,
  boardMobileRightOpen: false,
  boardMobileShowDetail: false,
  errorBanner: null,
  composerNotice: null,
  versionDriftTarget: null,
  dismissedVersionDrift: null,
  composer: {
    mode: "reply",
    nodeId: "",
    workdir: "",
    agent: "",
    model: "",
    effort: "",
    sandbox: true,
    notifyTarget: "none",
    notifyChannelId: "",
    boardTopicId: null,
    prompt: ""
  },
  submittingRun: false,
  retryingRunIds: {},
  redeliveringIds: {},
  acknowledgingIds: {},
  answeringQuestionIds: {},
  submittingBoardMessage: false,
  updatingBoardTopic: false,
  boardDispatchingRun: false,

  setTheme: (theme) => {
    applyThemeToDom(theme);
    set({ theme });
  },
  toggleTheme: () =>
    set((state) => {
      const next: ThemeMode = state.theme === "dark" ? "light" : "dark";
      applyThemeToDom(next);
      return { theme: next };
    }),
  setToken: (token) => {
    const cleaned = token.trim();
    try {
      localStorage.setItem("ahub-token", cleaned);
    } catch {
      // ignore
    }
    set((state) => ({
      token: cleaned,
      authRevision: state.authRevision + 1,
      authStatus: "checking",
      authKind: null,
      authScope: null,
      allowedBoardPrefixes: undefined,
      sessionExpired: false,
      errorBanner: null
    }));
  },
  setAuthState: (authStatus, authKind = null, authScope = null, allowedBoardPrefixes) =>
    set((state) => ({
      authStatus,
      authKind,
      authScope,
      allowedBoardPrefixes: authStatus === "authenticated" ? allowedBoardPrefixes : undefined,
      sessionExpired: authStatus === "authenticated" ? false : state.sessionExpired
    })),
  markSessionExpired: (message) =>
    set({
      authStatus: "unauthenticated",
      authKind: null,
      authScope: null,
      allowedBoardPrefixes: undefined,
      sessionExpired: true,
      errorBanner: message
    }),
  setStreamStatus: (streamStatus) => set({ streamStatus }),
  setWorkspaceMode: (workspaceMode) => set({ workspaceMode }),
  setPendingDrawerOpen: (pendingDrawerOpen) => set({ pendingDrawerOpen }),
  setNativeInspectorPinned: (nativeInspectorPinned) => set({ nativeInspectorPinned }),
  setSelectedInboxItemKey: (selectedInboxItemKey) => set({ selectedInboxItemKey }),
  setLeftTab: (leftTab) =>
    set((state) => ({
      leftTab,
      ...(leftTab === "threads" && state.nativeInspectorPinned
        ? { nativeInspectorPinned: false }
        : {})
    })),
  setCenterMode: (centerMode) => set({ centerMode }),
  setActiveTab: (activeTab) => set({ activeTab }),
  setThreadQuery: (threadQuery) => set({ threadQuery }),
  setLabelFilters: (filters) => {
    const normalized: string[] = [];
    for (const item of filters) {
      const parsed = parseLabelFilterKv(item);
      if (parsed.ok && !normalized.includes(parsed.kv)) {
        normalized.push(parsed.kv);
        if (normalized.length >= MAX_LABEL_FILTERS) break;
      }
    }
    set({ labelFilters: normalized });
  },
  addLabelFilter: (kv) =>
    set((state) => {
      const parsed = parseLabelFilterKv(kv);
      if (!parsed.ok) return state;
      if (state.labelFilters.includes(parsed.kv)) return state;
      if (state.labelFilters.length >= MAX_LABEL_FILTERS) return state;
      return { labelFilters: [...state.labelFilters, parsed.kv] };
    }),
  removeLabelFilter: (kv) =>
    set((state) => {
      const parsed = parseLabelFilterKv(kv);
      const target = parsed.ok ? parsed.kv : kv;
      const next = state.labelFilters.filter((item) => item !== target);
      if (next.length === state.labelFilters.length) return state;
      return { labelFilters: next };
    }),
  clearLabelFilters: () => set({ labelFilters: [] }),
  setLabelMatchedRunIds: (labelMatchedRunIds) => set({ labelMatchedRunIds }),
  setLabelFilterLoading: (labelFilterLoading) => set({ labelFilterLoading }),
  setLabelFilterError: (labelFilterError) => set({ labelFilterError }),
  syncRunInLabelMatches: (run) =>
    set((state) => {
      if (state.labelFilters.length === 0 || state.labelMatchedRunIds === null) {
        return state;
      }
      const matches = runMatchesLabelFilters(run, state.labelFilters);
      const currentlyIncluded = state.labelMatchedRunIds.has(run.id);
      if (matches === currentlyIncluded) {
        return state;
      }
      const nextIds = new Set(state.labelMatchedRunIds);
      if (matches) {
        nextIds.add(run.id);
      } else {
        nextIds.delete(run.id);
      }
      return { labelMatchedRunIds: nextIds };
    }),
  setOnboardingOpen: (onboardingOpen) => set({ onboardingOpen }),
  setKeysDialogOpen: (keysDialogOpen) => set({ keysDialogOpen }),
  setBrowserNotifyOpen: (browserNotifyOpen) => set({ browserNotifyOpen }),
  openBrowserNotify: (tab = "webpush") =>
    set({ notifyDialogTab: tab, browserNotifyOpen: true }),
  setMobileLeftOpen: (mobileLeftOpen) => set({ mobileLeftOpen }),
  setMobileRightOpen: (mobileRightOpen) => set({ mobileRightOpen }),
  setBoardMobileLeftOpen: (boardMobileLeftOpen) => set({ boardMobileLeftOpen }),
  setBoardMobileRightOpen: (boardMobileRightOpen) => set({ boardMobileRightOpen }),
  setBoardMobileShowDetail: (boardMobileShowDetail) => set({ boardMobileShowDetail }),
  setErrorBanner: (errorBanner) => set({ errorBanner }),
  setComposerNotice: (composerNotice) => set({ composerNotice }),
  setVersionDriftTarget: (versionDriftTarget) => set({ versionDriftTarget }),
  dismissVersionDrift: (version) =>
    set((state) => ({
      dismissedVersionDrift: version ?? state.versionDriftTarget
    })),
  patchComposer: (patch) =>
    set((state) => ({
      composer: { ...state.composer, ...patch }
    })),
  setSubmittingRun: (submittingRun) => set({ submittingRun }),
  setRetryingRun: (runId, busy) =>
    set((state) => ({
      retryingRunIds: patchBusyRecord(state.retryingRunIds, runId, busy)
    })),
  setRedelivering: (key, busy) =>
    set((state) => ({
      redeliveringIds: patchBusyRecord(state.redeliveringIds, key, busy)
    })),
  setAcknowledging: (eventId, busy) =>
    set((state) => ({
      acknowledgingIds: patchBusyRecord(state.acknowledgingIds, eventId, busy)
    })),
  setAnsweringQuestion: (messageId, busy) =>
    set((state) => ({
      answeringQuestionIds: patchBusyRecord(state.answeringQuestionIds, messageId, busy)
    })),
  setSubmittingBoardMessage: (submittingBoardMessage) => set({ submittingBoardMessage }),
  setUpdatingBoardTopic: (updatingBoardTopic) => set({ updatingBoardTopic }),
  setBoardDispatchingRun: (boardDispatchingRun) => set({ boardDispatchingRun })
}));
