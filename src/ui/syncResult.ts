import { buildEndpointLinks, EndpointLinks, ImportEndpointResult, projectWebUrl } from "../apifox/client";
import type { BaselineDiff } from "../core/syncBaseline";
import { operationKey } from "../core/syncBaseline";
import { EndpointInfo } from "../java/model";
import { conflictBehaviorLabel } from "./syncPreflight";

/** Apifox 导入接口返回的计数（键名与 Apifox 开放 API 一致） */
export type ImportCounters = Record<string, number>;

/** Apifox 返回的导入错误条目 */
export interface ImportErrorItem {
  message?: string;
  code?: string;
}

export interface SyncSummaryRow {
  /** 分类：接口 / 数据模型 / 接口目录 / 数据模型目录 */
  category: string;
  created: number;
  updated: number;
  ignored: number;
  /** ignored 的展示别名（“未变化/跳过”）；与 ignored 同值，展示层用更贴近语义的词 */
  unchanged: number;
  failed: number;
  total: number;
}

export interface SyncEndpointRow {
  /** 接口名（summary 优先，其次 operationId） */
  name: string;
  method: string;
  path: string;
  /** 目标目录（与写入 spec 的 x-apifox-folder 一致） */
  folder: string;
  controller: string;
  /** 源文件（相对工作区根目录，取不到根目录时为绝对路径） */
  file: string;
  /** 源文件绝对路径，仅用于结果面板跳转，不进入复制内容。 */
  fsPath: string;
  /** 方法起始偏移，缺失时打开文件但不定位。 */
  startOffset?: number;
  /** 接口文档页；无接口级依据时为项目页（degraded=true），都推导不出时不出现 */
  apifoxUrl?: string;
  degraded?: boolean;
  apifoxEndpointId?: number;
  /** Apifox 回传的 Mock 地址；未回传时不出现（不猜测拼装） */
  mockUrl?: string;
  /** 相对本地基线的状态(Issue #9,启用基线时出现);removed 行只出现在疑似过期清单,不在本表 */
  baselineStatus?: "added" | "changed" | "unchanged";
  /** 本次同步的接口级结果；无法归因时不出现（见 SyncReport.endpointStatuses 归因说明） */
  status?: "created" | "updated" | "failed";
  /** 失败原因文案；Apifox 不指明失败接口时退化为导入错误列表 */
  statusReason?: string;
}

/** 链接口径；reason 在 partial 时也可能出现 */
export interface SyncEndpointLinkSummary {
  mode: EndpointLinks["mode"];
  reason?: string;
  /** 逐接口同步结果的归因口径（apifox/partial/inferred/none） */
  statuses?: EndpointLinks["statuses"];
}

/** 基线差异 → 结果面板展示模型(随 SyncReport 进 webview) */
export interface SyncBaselineSummary {
  /** false = 该 scope 首次同步,全部按新增 */
  hasBaseline: boolean;
  added: { method: string; path: string; name: string }[];
  changed: { method: string; path: string; name: string }[];
  unchanged: { method: string; path: string; name: string }[];
  /** 源码已删除、Apifox 侧疑似过期(只展示告警,不清理远端;清理由 deleteUnmatchedResources 显式开启) */
  removed: { method: string; path: string; name: string }[];
  schemasChanged: boolean;
}

/** 一次同步的结果快照，用于结果面板/通知展示 */
export interface SyncReport {
  /** 目标项目 ID（0 表示未绑定，面板不提供跳转） */
  projectId: number;
  /** 项目 Web 跳转地址(仅公网可推导;私有化部署缺省,面板隐藏跳转按钮) */
  projectUrl?: string;
  /** 目标：团队 / 项目（ID: x） */
  target: string;
  /** 本次同步范围，如“整个工作区” */
  scope: string;
  /** 完成时间（本地时间文本） */
  finishedAt: string;
  /** 冲突策略说明，用于解释“忽略”计数从何而来 */
  conflict: string;
  summary: SyncSummaryRow[];
  endpointLinks: SyncEndpointLinkSummary;
  endpoints: SyncEndpointRow[];
  /** 本地基线差异摘要(启用基线时出现);疑过期接口清单见 removed */
  baseline?: SyncBaselineSummary;
  errors: string[];
  warnings: string[];
}

export interface BuildSyncReportInput {
  counters: ImportCounters;
  errors: ImportErrorItem[];
  warnings: string[];
  endpoints: EndpointInfo[];
  target: string;
  projectId: number;
  /** 项目 Web 跳转地址(由调用方按 apiBaseUrl 推导,见 projectWebUrl) */
  projectUrl?: string;
  /** 项目 API 地址(推导接口级链接用) */
  apiBaseUrl?: string;
  /** Apifox 导入响应回传的逐接口映射（官方当前不返回，缺省即降级） */
  importedEndpoints?: ImportEndpointResult[];
  /** 已算好的逐接口索引（CLI 的 syncProject 结果）；传了就直接用 */
  resolvedLinks?: EndpointLinks;
  scope: string;
  endpointConflictBehavior: string;
  schemaConflictBehavior: string;
  /** 目录命名（与同步时写入 x-apifox-folder 的规则一致） */
  folderOf: (ep: EndpointInfo) => string;
  /** 本地基线差异(由同步侧算好,这里只透传 + 给接口行标状态) */
  baseline?: BaselineDiff;
  /** 工作区根目录：把源文件路径显示为相对路径 */
  workspaceRoot?: string;
  finishedAt?: Date;
}

/** 汇总行定义：报告分类 → Apifox counters 键前缀 */
const SUMMARY_CATEGORIES: { category: string; base: string }[] = [
  { category: "接口", base: "endpoint" },
  { category: "数据模型", base: "schema" },
  { category: "接口目录", base: "endpointFolder" },
  { category: "数据模型目录", base: "schemaFolder" },
];

function counterOf(counters: ImportCounters, key: string): number {
  const value = counters[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * 汇总计数 → 表格行。
 * 接口/数据模型始终保留（0 也是有效信息）；目录只在确有变化时展示，避免空行噪音。
 */
function toSummaryRows(counters: ImportCounters): SyncSummaryRow[] {
  const rows: SyncSummaryRow[] = [];
  for (const { category, base } of SUMMARY_CATEGORIES) {
    const created = counterOf(counters, `${base}Created`);
    const updated = counterOf(counters, `${base}Updated`);
    const ignored = counterOf(counters, `${base}Ignored`);
    const failed = counterOf(counters, `${base}Failed`);
    const total = created + updated + ignored + failed;
    if (total === 0 && base !== "endpoint" && base !== "schema") {
      continue;
    }
    rows.push({ category, created, updated, ignored, unchanged: ignored, failed, total });
  }
  return rows;
}

/** 本地时间文本（yyyy-MM-dd HH:mm:ss） */
export function formatSyncTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function relativePath(file: string, root: string): string {
  const normalized = file.replace(/\\/g, "/");
  if (!root) {
    return normalized;
  }
  return normalized.startsWith(root + "/") ? normalized.slice(root.length + 1) : normalized;
}

/** 公网 Apifox 项目页地址；实现与接口级链接同源于 apifox/client */
export { projectWebUrl };

export function buildSyncReport(input: BuildSyncReportInput): SyncReport {
  const root = (input.workspaceRoot ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const endpointLinks =
    input.resolvedLinks ??
    buildEndpointLinks({
      endpoints: input.endpoints,
      imported: input.importedEndpoints,
      apiBaseUrl: input.apiBaseUrl ?? "",
      projectId: input.projectId,
      counters: input.counters,
      errors: input.errors,
    });
  const endpoints: SyncEndpointRow[] = input.endpoints.map((ep, index) => {
    const link = endpointLinks.links[index];
    const baselineStatus = baselineStatusOf(ep, input.baseline);
    return {
      name: ep.summary?.trim() || ep.operationId,
      method: ep.method,
      path: ep.path,
      ...(baselineStatus ? { baselineStatus } : {}),
      folder: input.folderOf(ep),
      controller: ep.controller,
      file: relativePath(ep.fsPath, root),
      fsPath: ep.fsPath,
      startOffset: ep.methodRange?.startOffset,
      ...(link?.apifoxUrl ? { apifoxUrl: link.apifoxUrl } : {}),
      ...(link?.degraded ? { degraded: true } : {}),
      ...(link?.apifoxEndpointId ? { apifoxEndpointId: link.apifoxEndpointId } : {}),
      ...(link?.mockUrl ? { mockUrl: link.mockUrl } : {}),
      ...(link?.status ? { status: link.status } : {}),
      ...(link?.statusReason ? { statusReason: link.statusReason } : {}),
    };
  });

  return {
    projectId: input.projectId,
    projectUrl: input.projectUrl,
    target: input.target,
    scope: input.scope,
    finishedAt: formatSyncTime(input.finishedAt ?? new Date()),
    conflict: `接口=${conflictBehaviorLabel(input.endpointConflictBehavior)}；数据模型=${conflictBehaviorLabel(
      input.schemaConflictBehavior
    )}`,
    summary: toSummaryRows(input.counters),
    endpointLinks: {
      mode: endpointLinks.mode,
      ...(endpointLinks.reason ? { reason: endpointLinks.reason } : {}),
      ...(endpointLinks.statuses ? { statuses: endpointLinks.statuses } : {}),
    },
    endpoints,
    ...(input.baseline
      ? {
          baseline: {
            hasBaseline: input.baseline.hasBaseline,
            added: input.baseline.added,
            changed: input.baseline.changed,
            unchanged: input.baseline.unchanged,
            removed: input.baseline.removed,
            schemasChanged: input.baseline.schemasChanged,
          } as SyncBaselineSummary,
        }
      : {}),
    errors: input.errors.map((e) => e.message || e.code || "未知错误"),
    warnings: [...input.warnings],
  };
}

/** 单接口的基线状态;diff 缺省或无基线(undefined)则不标注 */
function baselineStatusOf(ep: EndpointInfo, diff: BaselineDiff | undefined): SyncEndpointRow["baselineStatus"] {
  if (!diff?.hasBaseline) {
    return undefined;
  }
  const key = operationKey(ep.method, ep.path);
  const hit = (items: { method: string; path: string }[]) =>
    items.some((item) => operationKey(item.method, item.path) === key);
  if (hit(diff.added)) {
    return "added";
  }
  if (hit(diff.changed)) {
    return "changed";
  }
  return "unchanged";
}
