import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { EndpointInfo } from "../java/model";
import { OpenApiSpec } from "../openapi/builder";

/**
 * 增量同步的本地基线(Issue #9):
 * 上次成功同步时,按 `projectId + 同步 scope` 记录每个 operation 的摘要(SHA-256)。
 * 下一次同步(尤其 --dry-run)据此给出「新增 / 已变更 / 未变化 / 源码已删除」四类清单;
 * 开启「仅同步变更」时只有新增与变更的接口进入导入包。
 *
 * 与 Apifox 侧 deleteUnmatchedResources 的区别:那是「远端现状 vs 本次导入包」的镜像清理;
 * 本基线是「本地源码现状 vs 上次成功同步」的差异记忆,两者独立共存——
 * 基线只负责 diff 清单与增量裁剪,远端清理仍只由 deleteUnmatchedResources 显式开启。
 *
 * 隔离口径:基线文件按 projectRoot 存放,内部按 projectId → scopeKey 两级分区——
 * 切换 Apifox 项目(或同名项目换 ID)后该项目的基线自然不存在,相当于重置,互不污染;
 * 同一项目下全量 / 单文件 / 单接口 / 勾选同步各自的 scopeKey 独立,
 * 小范围同步不会把整项目基线冲刷掉。接口改名(method+path 变化)表现为
 * 「旧键 removed + 新键 added」,下次成功同步后基线随之更新。
 */

export const SYNC_BASELINE_VERSION = 1;
/** CLI 侧基线文件名(项目根目录下);扩展侧同一结构存进 workspaceState */
export const SYNC_BASELINE_FILENAME = ".api2apifox-sync-baseline.json";

const HTTP_METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

/** 单个接口在基线里的记录 */
export interface BaselineOperation {
  method: string;
  path: string;
  /** 展示名(summary 优先,其次 operationId) */
  name: string;
  /** 归一化 operation JSON 的 SHA-256 */
  digest: string;
}

/** 一个同步 scope 上次成功同步留下的快照 */
export interface BaselineScope {
  /** ISO 时间串 */
  syncedAt: string;
  /** components 整体摘要:schema 变了而 operation 没变时也要触发同步 */
  schemaDigest: string;
  /** key = `${METHOD} ${path}` */
  operations: Record<string, BaselineOperation>;
}

export interface BaselineFile {
  version: number;
  /** projectId → scopeKey → 快照 */
  projects: Record<string, Record<string, BaselineScope>>;
}

/** 差异清单里的单条记录 */
export interface BaselineDiffEntry {
  method: string;
  path: string;
  name: string;
}

/** 与本地基线的四类差异;hasBaseline=false 表示该项目该 scope 首次同步 */
export interface BaselineDiff {
  hasBaseline: boolean;
  added: BaselineDiffEntry[];
  changed: BaselineDiffEntry[];
  unchanged: BaselineDiffEntry[];
  /** 基线里有、当前源码里没有(疑似的 Apifox 过期接口;deleteUnmatchedResources 才能确认清理) */
  removed: BaselineDiffEntry[];
  /** 数据模型整体是否变化(operation 未变时也可能是 schema 变了) */
  schemasChanged: boolean;
}

/** 基线读写抽象:CLI 用文件,扩展用 workspaceState */
export interface BaselineStore {
  load(): BaselineFile | undefined;
  save(file: BaselineFile): void;
}

/** 规范路由键:与 buildEndpointLinks 的 routeKey 同口径(方法大写 + 去尾斜杠) */
export function operationKey(method: string, apiPath: string): string {
  const trimmed = apiPath.trim();
  return `${method.trim().toUpperCase()} ${trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed}`;
}

/** 对象键递归排序的稳定序列化:同一 operation 重排字段后摘要不变 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/** 从已生成的 spec 中取某个接口的 operation 对象(取不到按空对象处理,保证有摘要) */
function operationOf(spec: OpenApiSpec, method: string, apiPath: string): unknown {
  const item = spec.paths?.[apiPath];
  if (!item || typeof item !== "object") {
    return {};
  }
  return (item as Record<string, unknown>)[method.toLowerCase()] ?? {};
}

/** 接口清单 + spec → 本次待写入的 operation 摘要集合 */
export function fingerprintOperations(spec: OpenApiSpec, endpoints: EndpointInfo[]): Record<string, BaselineOperation> {
  const operations: Record<string, BaselineOperation> = {};
  for (const ep of endpoints) {
    const key = operationKey(ep.method, ep.path);
    operations[key] = {
      method: ep.method.toUpperCase(),
      path: ep.path,
      name: ep.summary?.trim() || ep.operationId,
      digest: sha256(stableJson(operationOf(spec, ep.method, ep.path))),
    };
  }
  return operations;
}

/** components/schemas 整体摘要 */
export function schemaDigestOf(spec: OpenApiSpec): string {
  return sha256(stableJson(spec.components ?? {}));
}

/**
 * 同步范围 → 基线分区键。选择器内部排序后定稿,保证同一次选择键稳定。
 * 带任何筛选(--file/--endpoint/--tag/--path-prefix)都归入 selection 语义:
 * 键里带上全部选择器,避免不同筛选同步互相覆盖基线。
 */
export function baselineScopeKey(
  scopeType: "workspace" | "file" | "endpoint" | "tag" | "path" | "selection",
  selectors: { files?: string[]; endpoints?: string[]; tags?: string[]; pathPrefixes?: string[] } = {}
): string {
  const files = [...(selectors.files ?? [])].map((file) => file.replace(/\\/g, "/")).sort();
  const endpoints = [...(selectors.endpoints ?? [])].map((item) => item.trim()).sort();
  const tags = [...(selectors.tags ?? [])].map((item) => item.trim()).sort();
  const pathPrefixes = [...(selectors.pathPrefixes ?? [])].map((item) => item.trim()).sort();
  switch (scopeType) {
    case "file":
      return `file:${files.join("|")}`;
    case "endpoint":
      return `endpoint:${endpoints.join("|")}`;
    case "tag":
      return `tag:${tags.join("|")}`;
    case "path":
      return `path:${pathPrefixes.join("|")}`;
    case "selection":
      return `selection:${files.join("|")}::${endpoints.join("|")}::${tags.join("|")}::${pathPrefixes.join("|")}`;
    default:
      return "workspace";
  }
}

/** 读取基线:文件缺失/损坏/版本不符都视为无基线(首次同步),绝不阻断同步 */
export function loadBaselineFile(store: BaselineStore): BaselineFile | undefined {
  const file = store.load();
  if (!file || file.version !== SYNC_BASELINE_VERSION || typeof file.projects !== "object" || file.projects === null) {
    return undefined;
  }
  return file;
}

/** 项目根目录下的基线文件存储(CLI 用) */
export function fileBaselineStore(projectRoot: string): BaselineStore & { filePath: string } {
  const filePath = path.join(projectRoot, SYNC_BASELINE_FILENAME);
  return {
    filePath,
    load(): BaselineFile | undefined {
      let raw: string;
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch {
        return undefined;
      }
      try {
        const parsed = JSON.parse(raw) as BaselineFile;
        return typeof parsed === "object" && parsed !== null ? parsed : undefined;
      } catch {
        return undefined;
      }
    },
    save(file: BaselineFile): void {
      const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, "utf8");
      fs.renameSync(temporary, filePath);
    },
  };
}

/** 计算当前接口集相对基线的四类差异(纯函数,便于测试) */
export function diffBaseline(
  baseline: BaselineScope | undefined,
  spec: OpenApiSpec,
  endpoints: EndpointInfo[]
): BaselineDiff {
  const current = fingerprintOperations(spec, endpoints);
  const previous = baseline?.operations ?? {};
  const diff: BaselineDiff = {
    hasBaseline: baseline !== undefined,
    added: [],
    changed: [],
    unchanged: [],
    removed: [],
    schemasChanged: baseline !== undefined && baseline.schemaDigest !== schemaDigestOf(spec),
  };
  for (const [key, op] of Object.entries(current)) {
    const before = previous[key];
    const entry: BaselineDiffEntry = { method: op.method, path: op.path, name: op.name };
    if (!before) {
      diff.added.push(entry);
    } else if (before.digest !== op.digest) {
      diff.changed.push(entry);
    } else {
      diff.unchanged.push(entry);
    }
  }
  for (const [key, op] of Object.entries(previous)) {
    if (!(key in current)) {
      diff.removed.push({ method: op.method, path: op.path, name: op.name });
    }
  }
  const byKey = (a: BaselineDiffEntry, b: BaselineDiffEntry) =>
    a.path.localeCompare(b.path) || a.method.localeCompare(b.method);
  diff.added.sort(byKey);
  diff.changed.sort(byKey);
  diff.unchanged.sort(byKey);
  diff.removed.sort(byKey);
  return diff;
}

/**
 * 把 spec 的 paths 收敛到给定接口子集(增量同步的导入包)。
 * components 整体保留:operation 只持有 $ref,被改动的 schema 必须随包上传。
 */
export function specForEndpoints(spec: OpenApiSpec, endpoints: EndpointInfo[]): OpenApiSpec {
  const wanted = new Map<string, Set<string>>();
  for (const ep of endpoints) {
    const methods = wanted.get(ep.path) ?? new Set<string>();
    methods.add(ep.method.toLowerCase());
    wanted.set(ep.path, methods);
  }
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [apiPath, item] of Object.entries(spec.paths ?? {})) {
    const keep = wanted.get(apiPath);
    if (!keep || typeof item !== "object" || item === null) {
      continue;
    }
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
      // path item 级别字段(parameters 等)随任一 operation 保留
      if (keep.has(key) || !HTTP_METHODS.has(key)) {
        filtered[key] = value;
      }
    }
    if (Object.keys(filtered).length) {
      paths[apiPath] = filtered;
    }
  }
  return { ...spec, paths };
}

/**
 * 同步成功后更新基线:
 *  - 当前接口集合原样落盘;merge=true(增量同步)时保留未上传的未变接口记录;
 *  - 之前判为 removed 的条目默认继续保留(接口在 Apifox 里仍是过期状态,持续告警),
 *    仅在本次开启 deleteUnmatchedResources 时才随成功导入一起清出基线。
 *  - removedKeys 由调用方按本次 diff 给出:增量(merge)模式下函数自身分不清
 *    「未上传的未变接口」与「源码已删除接口」,必须显式点名要清掉的键。
 */
export function updateBaseline(
  file: BaselineFile | undefined,
  input: {
    projectId: number;
    scopeKey: string;
    spec: OpenApiSpec;
    endpoints: EndpointInfo[];
    merge?: boolean;
    clearedRemoved?: boolean;
    /** 开启清理后本次确实已从 Apifox 清掉的基线键(merge 模式必传) */
    removedKeys?: string[];
    syncedAt?: Date;
  }
): BaselineFile {
  const next: BaselineFile = file ?? { version: SYNC_BASELINE_VERSION, projects: {} };
  next.version = SYNC_BASELINE_VERSION;
  if (typeof next.projects !== "object" || next.projects === null) {
    next.projects = {};
  }
  const projectKey = String(input.projectId);
  const scopes = (next.projects[projectKey] ??= {});
  const previous = scopes[input.scopeKey];
  const current = fingerprintOperations(input.spec, input.endpoints);
  const operations: Record<string, BaselineOperation> = { ...(input.merge ? previous?.operations : {}) };
  // 前一轮判为 removed 的条目:未开清理则保留(继续告警),开清理并成功导入后清出
  if (previous && !input.clearedRemoved) {
    for (const [key, op] of Object.entries(previous.operations)) {
      if (!(key in current)) {
        operations[key] = op;
      }
    }
  }
  for (const [key, op] of Object.entries(current)) {
    operations[key] = op;
  }
  for (const key of input.removedKeys ?? []) {
    delete operations[key];
  }
  scopes[input.scopeKey] = {
    syncedAt: (input.syncedAt ?? new Date()).toISOString(),
    schemaDigest: schemaDigestOf(input.spec),
    operations,
  };
  return next;
}
