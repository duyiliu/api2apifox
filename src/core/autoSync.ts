import { createHash } from "node:crypto";

/**
 * Java 文件保存后的自动同步调度(Issue #21)。
 *
 * 纯逻辑模块,不依赖 vscode:扩展侧注入「当前模式 / 是否已有同步在跑 / 文件是否在扫描范围 /
 * 执行文件同步或勾选同步 / 结果回调」,这里只负责防抖、内容指纹去重、忙时抑制与结果归因。
 */
export type AutoSyncMode = "off" | "file" | "checked";

export const AUTO_SYNC_MODES: readonly AutoSyncMode[] = ["off", "file", "checked"];

/** 与接口树刷新同一防抖窗口(保存后 800ms 才动,连续保存只同步最后一次) */
export const AUTO_SYNC_DEBOUNCE_MS = 800;

/** 被抑制(手动同步进行中/让位)时的重试间隔:轮询很轻,但不必跟防抖一样密 */
export const AUTO_SYNC_BUSY_RETRY_MS = 1_500;

/** 配置值归一:未知/非法取值一律按 off,避免拼错把自动同步打开 */
export function normalizeAutoSyncMode(raw: unknown): AutoSyncMode {
  if (typeof raw !== "string") {
    return "off";
  }
  const trimmed = raw.trim();
  return (AUTO_SYNC_MODES as readonly string[]).includes(trimmed) ? (trimmed as AutoSyncMode) : "off";
}

/** 保存事件里自动同步需要的部分(不直接依赖 vscode.TextDocument) */
export interface SavedDocumentInfo {
  fsPath: string;
  languageId: string;
  content: string;
}

/** 一次自动同步的执行结果:ok=false 表示「没有可同步的内容」,不记为已同步 */
export interface AutoSyncRunResult {
  ok: boolean;
  /** 状态栏弱提示用的单行摘要 */
  message: string;
  /** 失败/跳过细节(写入输出面板) */
  detail?: string;
  /** 部分接口导入失败等「完成了但有告警」的情况用 warning */
  level?: "info" | "warning";
  /** 本次因外部原因(如手动同步正在跑)根本没执行:保留待同步稍后重试 */
  retry?: boolean;
}

export type AutoSyncOutcomeStatus = "done" | "empty" | "failed";

export interface AutoSyncOutcome {
  mode: Exclude<AutoSyncMode, "off">;
  /** 本次同步范围:当前文件 / 已勾选接口 */
  scope: "file" | "checked";
  status: AutoSyncOutcomeStatus;
  level: "info" | "warning";
  message: string;
  detail?: string;
  /** 触发本次同步的文件(file 模式) */
  fsPath?: string;
}

export interface AutoSyncDeps {
  /** 读取当前配置(每次执行都重新读,改设置立即生效) */
  getMode: () => AutoSyncMode;
  /** 任一同步(含 syncWorkspace 等手动同步)正在进行:此时抑制自动同步 */
  isBusy: () => boolean;
  /** 文件是否在 include/exclude 扫描范围内 */
  isInScope: (fsPath: string) => boolean;
  runFile: (fsPath: string) => Promise<AutoSyncRunResult>;
  runChecked: () => Promise<AutoSyncRunResult>;
  onOutcome?: (outcome: AutoSyncOutcome) => void;
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface AutoSyncController {
  /** 保存事件入口:非 Java/超范围/内容未变/关闭时直接忽略 */
  notifySave(doc: SavedDocumentInfo): void;
  /** 立即执行待同步(测试与扩展停用前使用);无待同步时为 no-op */
  flush(): Promise<void>;
  /** 丢弃待同步(配置切回 off 时使用) */
  cancelPending(): void;
  isPending(): boolean;
  pendingFile(): string | undefined;
  dispose(): void;
}

function fingerprintOf(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export function createAutoSyncController(deps: AutoSyncDeps): AutoSyncController {
  const debounceMs = deps.debounceMs ?? AUTO_SYNC_DEBOUNCE_MS;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { fsPath: string; fingerprint: string } | undefined;
  /** 每个文件最近一次成功同步的内容指纹:内容未变不再重复上传 */
  const synced = new Map<string, string>();
  let running = false;
  let disposed = false;

  const cancelTimer = () => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const arm = (delayMs: number = debounceMs) => {
    cancelTimer();
    timer = setTimer(() => {
      timer = undefined;
      void flush();
    }, delayMs);
  };

  const emit = (outcome: AutoSyncOutcome) => {
    deps.onOutcome?.(outcome);
  };

  const notifySave = (doc: SavedDocumentInfo) => {
    if (disposed || deps.getMode() === "off" || doc.languageId !== "java") {
      return;
    }
    if (!deps.isInScope(doc.fsPath)) {
      return;
    }
    const fingerprint = fingerprintOf(doc.content);
    if (synced.get(doc.fsPath) === fingerprint) {
      return;
    }
    pending = { fsPath: doc.fsPath, fingerprint };
    arm();
  };

  const flush = async (): Promise<void> => {
    if (disposed || running || !pending) {
      return;
    }
    const mode = deps.getMode();
    if (mode === "off") {
      pending = undefined;
      cancelTimer();
      return;
    }
    if (deps.isBusy()) {
      // 抑制但不丢弃:大范围同步结束后仍会补上这次保存
      arm(AUTO_SYNC_BUSY_RETRY_MS);
      return;
    }

    const target = pending;
    pending = undefined;
    running = true;
    let retryLater = false;
    try {
      const result = mode === "file" ? await deps.runFile(target.fsPath) : await deps.runChecked();
      const level = result.level ?? "info";
      if (result.retry) {
        // 没真正执行(例如手动同步正在跑):放回队列稍后重试,且不打扰用户
        pending = pending ?? target;
        retryLater = true;
        return;
      }
      if (result.ok) {
        synced.set(target.fsPath, target.fingerprint);
        emit({ mode, scope: mode, status: "done", level, message: result.message, detail: result.detail, fsPath: target.fsPath });
      } else {
        // 没有可同步内容/未配置:不记为已同步,下次保存仍会尝试
        emit({ mode, scope: mode, status: "empty", level, message: result.message, detail: result.detail, fsPath: target.fsPath });
      }
    } catch (err) {
      const message = errorText(err);
      emit({ mode, scope: mode, status: "failed", level: "warning", message, detail: message, fsPath: target.fsPath });
    } finally {
      running = false;
      // 执行期间又保存了别的文件:补一次,避免最后一次保存被吞掉
      if (pending && !disposed) {
        arm(retryLater ? AUTO_SYNC_BUSY_RETRY_MS : debounceMs);
      }
    }
  };

  return {
    notifySave,
    flush,
    cancelPending: () => {
      pending = undefined;
      cancelTimer();
    },
    isPending: () => pending !== undefined,
    pendingFile: () => pending?.fsPath,
    dispose: () => {
      disposed = true;
      pending = undefined;
      cancelTimer();
    },
  };
}
