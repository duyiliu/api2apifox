import {
  ApifoxClient,
  buildEndpointLinks,
  ENDPOINT_LINK_DRY_RUN_REASON,
  ImportResult,
  RetryEvent,
  SyncEndpointLink,
} from "../apifox/client";
import { ProjectAnalysisResult, ResolvedConfig, SyncResult } from "./types";
import {
  baselineScopeKey,
  BaselineStore,
  diffBaseline,
  loadBaselineFile,
  operationKey,
  specForEndpoints,
  updateBaseline,
} from "./syncBaseline";

/** 同步结果里的逐接口索引与链接口径（JSON 信封消费者据此判断该不该逐条引用） */
export interface EndpointLinks {
  /** per-endpoint 全可定位 / partial 部分可定位 / project 至多项目页 */
  mode: "per-endpoint" | "partial" | "project";
  reason?: string;
}

/** syncProject 的结果：在通用 SyncResult 之上附带 Issue #40 要求的逐接口字段 */
export type SyncProjectResult = SyncResult & {
  endpoints: SyncEndpointLink[];
  endpointLinks: EndpointLinks;
  /** 本次同步实际发生的重试;调用方转成 warnings,避免重试静默拖长耗时 */
  retries?: RetryEvent[];
};

export interface SyncProjectRequest {
  config: ResolvedConfig;
  token: string;
  analyzed: ProjectAnalysisResult;
  dryRun?: boolean;
  scopeType?: SyncResult["scope"]["type"];
  signal?: AbortSignal;
  /**
   * 仅同步变更:只把相对本地基线「新增/已变更」的接口放进导入包。
   * 需要 baselineStore;无基线时按全量处理(首次同步本身就是全量)。
   */
  incrementalOnly?: boolean;
  /**
   * 基线存储(按 projectRoot/项目隔离,由调用方构造:CLI 用文件,扩展用 workspaceState)。
   * 传入后:dry-run 结果附带四类差异清单,真实同步成功后回写基线。
   * config.syncBaseline=false 时忽略该存储。
   */
  baselineStore?: BaselineStore;
  /**
   * 同步范围的基线分区键(由调用方用 baselineScopeKey 生成或自定义前缀),
   * 保证同一项目下不同 scope 的基线互不覆盖。
   */
  baselineScopeKey?: string;
  /**
   * 重试记录回调:成功与失败两条路径都会调用一次(失败时没有返回值可读)。
   * CLI 靠它把重试写进信封的 warnings,避免重试静默拖长耗时。
   */
  onRetry?: (events: RetryEvent[]) => void;
}

export async function syncProject(request: SyncProjectRequest): Promise<SyncProjectResult> {
  const { config, analyzed } = request;
  const base: SyncProjectResult = {
    dryRun: request.dryRun ?? false,
    target: { projectId: config.projectId, apiBaseUrl: config.apiBaseUrl },
    scope: { type: request.scopeType ?? "workspace", endpointCount: analyzed.endpoints.length },
    counters: {},
    errors: [],
    endpoints: [],
    endpointLinks: { mode: "project" },
  };

  const scopeKey = request.baselineScopeKey ?? baselineScopeKey(base.scope.type);
  const baselineEnabled = config.syncBaseline !== false && request.baselineStore !== undefined;
  const baselineFile = baselineEnabled ? loadBaselineFile(request.baselineStore as BaselineStore) : undefined;
  const previous = baselineFile?.projects[String(config.projectId)]?.[scopeKey];
  const baselineDiff = baselineEnabled ? diffBaseline(previous, analyzed.spec, analyzed.endpoints) : undefined;
  if (baselineDiff) {
    base.baseline = baselineDiff;
  }

  if (request.dryRun || !analyzed.endpoints.length) {
    return { ...base, ...endpointIndex(config, analyzed, [], base.dryRun) };
  }

  // 仅同步变更:新增/已变更进入导入包;schema 摘要变了时全量兜底,保证模型变更不被裁剪掉。
  // 无基线时本身就是首次同步,导入包保持全量。
  let uploadEndpoints = analyzed.endpoints;
  let uploadSpec = analyzed.spec;
  let incremental = false;
  if (request.incrementalOnly && baselineDiff?.hasBaseline) {
    incremental = true;
    if (baselineDiff.schemasChanged) {
      // schema 变更无法用 method+path 表达,退回全量(仍是「仅同步变更」语义内的最小安全集)
      uploadEndpoints = analyzed.endpoints;
    } else {
      const dirty = new Set(
        [...baselineDiff.added, ...baselineDiff.changed].map((entry) => operationKey(entry.method, entry.path))
      );
      uploadEndpoints = analyzed.endpoints.filter((ep) => dirty.has(operationKey(ep.method, ep.path)));
      uploadSpec = specForEndpoints(analyzed.spec, uploadEndpoints);
    }
  }
  if (incremental && !uploadEndpoints.length) {
    // 相对基线零变化:不发请求,结果与 dry-run 同形但标记已执行
    return { ...base, ...endpointIndex(config, analyzed, [], base.dryRun) };
  }

  const client = new ApifoxClient(
    config.apiBaseUrl,
    request.token,
    undefined,
    config.timeoutMs,
    request.signal,
    { retryCount: config.retryCount }
  );
  let imported: ImportResult;
  try {
    imported = await client.importOpenapi(config.projectId, JSON.stringify(uploadSpec), {
      targetSchemaFolderId: config.schemaFolderId > 0 ? config.schemaFolderId : undefined,
      endpointOverwriteBehavior: config.endpointConflictBehavior,
      schemaOverwriteBehavior: config.schemaConflictBehavior,
      // 远端清理默认 false(Issue #9:仅在显式开启时才允许删除未匹配资源)
      // 增量导入包是子集,开了会把未上传接口误删——清理只在全量语义下生效
      deleteUnmatchedResources: config.deleteUnmatchedResources === true && !incremental,
      updateFolderOfChangedEndpoint: config.updateFolderOfChangedEndpoint,
    });
  } finally {
    // 失败时也要回报:重试次数是「为什么慢了这么久」的唯一解释
    if (client.retryEvents.length) {
      request.onRetry?.(client.retryEvents);
    }
  }
  // 有失败项时不回写基线:失败接口下次仍会出现在差异清单里
  const importClean =
    imported.errors.length === 0 &&
    !Object.keys(imported.counters).some((k) => /Failed$/i.test(k) && imported.counters[k] > 0);
  if (baselineEnabled && request.baselineStore && importClean) {
    try {
      const next = updateBaseline(baselineFile, {
        projectId: config.projectId,
        scopeKey,
        spec: analyzed.spec,
        endpoints: analyzed.endpoints,
        merge: incremental,
        // removedKeys = 本次导入确实清掉的基线键;增量子集导入清理不生效
        clearedRemoved: config.deleteUnmatchedResources === true && !incremental,
      });
      request.baselineStore.save(next);
    } catch {
      // 基线写失败不阻断同步:下一次同步按无基线处理即可
    }
  }
  return {
    ...base,
    counters: imported.counters,
    errors: imported.errors,
    ...endpointIndex(config, analyzed, imported.endpoints ?? [], base.dryRun),
    ...(client.retryEvents.length ? { retries: client.retryEvents } : {}),
  };
}

/** 报告用的逐接口索引：dry-run 只给清单不给链接，真实同步按导入响应生成并归因降级。 */
function endpointIndex(
  config: ResolvedConfig,
  analyzed: ProjectAnalysisResult,
  imported: Parameters<typeof buildEndpointLinks>[0]["imported"],
  dryRun: boolean
): Pick<SyncProjectResult, "endpoints" | "endpointLinks"> {
  if (dryRun) {
    return {
      endpoints: analyzed.endpoints.map((endpoint) => ({
        name: endpoint.summary?.trim() || endpoint.operationId,
        method: endpoint.method,
        path: endpoint.path,
      })),
      endpointLinks: { mode: "project", reason: ENDPOINT_LINK_DRY_RUN_REASON },
    };
  }
  const links = buildEndpointLinks({
    endpoints: analyzed.endpoints,
    imported,
    apiBaseUrl: config.apiBaseUrl,
    projectId: config.projectId,
  });
  const { mode, reason } = links;
  return { endpoints: links.links, endpointLinks: reason ? { mode, reason } : { mode } };
}

export function hasImportFailures(result: SyncResult): boolean {
  if (result.errors.length > 0) {
    return true;
  }
  return Object.entries(result.counters).some(([key, value]) => /Failed$/i.test(key) && value > 0);
}
