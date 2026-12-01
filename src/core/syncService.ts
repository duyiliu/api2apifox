import {
  ApifoxClient,
  buildEndpointLinks,
  ENDPOINT_LINK_DRY_RUN_REASON,
  EndpointStatuses,
  ImportResult,
  RetryEvent,
  SyncEndpointLink,
} from "../apifox/client";
import { ProjectAnalysisResult, ResolvedConfig, SyncResult } from "./types";
import { computeDeletionPreview, DeletionPreview } from "../openapi/deletionPreview";
import { resolveDeletionScope } from "./deletionScope";
import {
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
  /** 逐接口同步结果的归因口径（同步命令提供;见 buildEndpointLinks 的同名说明） */
  statuses?: EndpointStatuses;
}

/** syncProject 的结果：在通用 SyncResult 之上附带 Issue #40 要求的逐接口字段 */
export type SyncProjectResult = SyncResult & {
  endpoints: SyncEndpointLink[];
  endpointLinks: EndpointLinks;
  /** 本次同步实际发生的重试;调用方转成 warnings,避免重试静默拖长耗时 */
  retries?: RetryEvent[];
  /** 开启删除传播时,本次导入会删掉的接口与数据模型(未开启时不出现) */
  deletions?: DeletionPreview;
  /** 需要让用户知道、但不构成失败的说明(如删除传播被范围守卫关闭) */
  notices?: string[];
};

export interface SyncProjectRequest {
  config: ResolvedConfig;
  token: string;
  analyzed: ProjectAnalysisResult;
  dryRun?: boolean;
  /**
   * 覆盖配置里的 deleteUnmatchedResources(CLI 开关用)。
   * 仍受范围守卫约束:只有「整个工作区」全量同步才会真正删除。
   */
  deleteUnmatchedResources?: boolean;
  /**
   * 调用方已经算好的删除预览(通常用于「先预览、用户确认、再执行」)。
   * 传了就复用,避免为了预览再拉一次远端快照。
   */
  deletions?: DeletionPreview;
  scopeType?: SyncResult["scope"]["type"];
  /** 范围筛选明细(--tag/--path-prefix/--file/--endpoint);写入 result.scope.filters */
  scopeFilters?: SyncResult["scope"]["filters"];
  /**
   * 仅同步变更(Issue #9):只把相对本地基线「新增/已变更」的接口放进导入包。
   * 需要 baselineStore;无基线时按全量处理(首次同步本身就是全量)。
   * 增量导入包是子集,deleteUnmatchedResources 在其中永不生效(会误删未上传接口)。
   */
  incrementalOnly?: boolean;
  /**
   * 基线存储(按 projectRoot/项目隔离,由调用方构造:CLI 用文件,扩展用 workspaceState)。
   * 传入后:dry-run 与真实同步结果附带四类差异清单,真实同步成功后回写基线。
   * config.syncBaseline=false 时忽略该存储。
   */
  baselineStore?: BaselineStore;
  /**
   * 同步范围的基线分区键(由调用方用 baselineScopeKey 生成或自定义前缀),
   * 保证同一项目下不同 scope 的基线互不覆盖;缺省按 scopeType 定稿为 "workspace"。
   */
  baselineScopeKey?: string;
  signal?: AbortSignal;
  /**
   * 重试记录回调:成功与失败两条路径都会调用一次(失败时没有返回值可读)。
   * CLI 靠它把重试写进信封的 warnings,避免重试静默拖长耗时。
   */
  onRetry?: (events: RetryEvent[]) => void;
}

export async function syncProject(request: SyncProjectRequest): Promise<SyncProjectResult> {
  const { config, analyzed } = request;
  const scopeType = request.scopeType ?? "workspace";
  const base: SyncProjectResult = {
    dryRun: request.dryRun ?? false,
    target: { projectId: config.projectId, apiBaseUrl: config.apiBaseUrl },
    scope: {
      type: scopeType,
      endpointCount: analyzed.endpoints.length,
      ...(request.scopeFilters?.length ? { filters: request.scopeFilters } : {}),
    },
    counters: {},
    errors: [],
    endpoints: [],
    endpointLinks: { mode: "project" },
  };
  // 本地基线差异(Issue #9):dry-run 与真实同步都算,先于一切网络操作(纯本地比对)
  const scopeKey = request.baselineScopeKey ?? "workspace";
  const baselineEnabled = config.syncBaseline !== false && request.baselineStore !== undefined;
  const baselineFile = baselineEnabled && request.baselineStore ? loadBaselineFile(request.baselineStore) : undefined;
  const previous = baselineFile?.projects[String(config.projectId)]?.[scopeKey];
  const baselineDiff = baselineEnabled ? diffBaseline(previous, analyzed.spec, analyzed.endpoints) : undefined;
  if (baselineDiff) {
    base.baseline = baselineDiff;
  }

  if (request.dryRun || !analyzed.endpoints.length) {
    return { ...base, ...endpointIndex(config, analyzed, [], base.dryRun) };
  }

  // 仅同步变更:新增/已变更进入导入包。components 始终整体随包上传,因此 schema 变更
  // 不需要全量兜底——裁剪后的包里照样带着新模型。真正需要全量的唯一情形:
  // 没有任何接口变脏、但模型变了(此时窄包是空的,必须全量把模型变化带上去)。
  // 无基线时本身就是首次同步,导入包保持全量。
  let uploadEndpoints = analyzed.endpoints;
  let uploadSpec = analyzed.spec;
  let incremental = false;
  if (request.incrementalOnly && baselineDiff?.hasBaseline) {
    incremental = true;
    const dirty = new Set(
      [...baselineDiff.added, ...baselineDiff.changed].map((entry) => operationKey(entry.method, entry.path))
    );
    const dirtyEndpoints = analyzed.endpoints.filter((ep) => dirty.has(operationKey(ep.method, ep.path)));
    if (dirtyEndpoints.length) {
      uploadEndpoints = dirtyEndpoints;
      uploadSpec = specForEndpoints(analyzed.spec, uploadEndpoints);
    } else if (!baselineDiff.schemasChanged) {
      // 接口与模型都没变:裁剪为空,下面的零变化早退会跳过网络请求
      uploadEndpoints = [];
      uploadSpec = specForEndpoints(analyzed.spec, uploadEndpoints);
    }
    // dirty 为空但 schemasChanged:导入包保持全量(「仅同步变更」语义内传播模型变更的最小安全集)
  }
  if (incremental && !uploadEndpoints.length) {
    // 相对基线零变化:不发请求,结果与 dry-run 同形但 dryRun 标记为 false(调用方确实要求执行)
    return {
      ...base,
      ...endpointIndex(config, analyzed, [], base.dryRun),
      notices: [...(base.notices ?? []), "相对上次成功同步没有变化,未上传任何接口"],
    };
  }

  const deletion = resolveDeletionScope({
    requested: request.deleteUnmatchedResources ?? config.deleteUnmatchedResources,
    scopeType,
    include: config.include,
    exclude: config.exclude,
  });
  // 「仅同步变更」与删除传播互斥:增量导入包通常是子集,开删除会把未上传接口当成「未匹配」误删;
  // 即使 schema 兜底为全量,「仅同步变更」语义也是最小 footprint,删除请走一次普通全量同步。
  const deletionEnabled = deletion.enabled && !incremental;
  const incrementalDeletionNotice =
    deletion.enabled && incremental
      ? "「仅同步变更」不执行删除传播:deleteUnmatchedResources 已在本次忽略(删除请用普通全量同步)"
      : undefined;
  // 预览必须在导入之前算:导入一旦带上 deleteUnmatchedResources,远端就已经删完了,
  // 之后再导出快照只会得到「什么都没删」的假象。
  const deletions = deletionEnabled
    ? request.deletions ?? (await previewDeletionsFor(config, request, analyzed))
    : undefined;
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
      deleteUnmatchedResources: deletionEnabled,
      updateFolderOfChangedEndpoint: config.updateFolderOfChangedEndpoint,
    });
  } finally {
    // 失败时也要回报:重试次数是「为什么慢了这么久」的唯一解释
    if (client.retryEvents.length) {
      request.onRetry?.(client.retryEvents);
    }
  }
  // 有失败项时不回写基线:失败接口下次仍会出现在差异清单里,避免把半失败状态记成已同步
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
        // 增量(merge)模式下分不清「未上传的未变接口」与「源码已删除接口」,
        // 必须显式点名本次真正被清出远端的基线键(仅全量删除语义下才可能非空)
        clearedRemoved: deletionEnabled,
        removedKeys:
          deletionEnabled && baselineDiff ? baselineDiff.removed.map((entry) => operationKey(entry.method, entry.path)) : [],
      });
      request.baselineStore.save(next);
    } catch {
      // 基线写失败不阻断同步:下一次同步按无基线处理即可
    }
  }
  const notices = [deletion.notice, incrementalDeletionNotice].filter((item): item is string => Boolean(item));
  return {
    ...base,
    counters: imported.counters,
    errors: imported.errors,
    ...endpointIndex(config, analyzed, imported.endpoints ?? [], base.dryRun, imported),
    ...(client.retryEvents.length ? { retries: client.retryEvents } : {}),
    ...(deletions ? { deletions } : {}),
    ...(notices.length ? { notices } : {}),
  };
}

/**
 * 删除预览:只读拉取远端 OpenAPI 快照,与本地 spec 比对出将被删除的接口与数据模型。
 * 供同步前的确认步骤使用(不写入 Apifox)。远端不可用时抛错,不静默当作「没有删除」。
 */
export async function previewDeletions(request: SyncProjectRequest): Promise<DeletionPreview> {
  const { config, analyzed } = request;
  return previewDeletionsFor(config, request, analyzed);
}

/**
 * 删除预览(调用方已持有 client 时用这个)。
 *
 * 扩展侧在命令入口就已经建好登录好的 client,不必为了预览再造一个;
 * CLI 没有现成 client,走 previewDeletions。两条路径共用这一份「拉只读快照 + 比对」实现,
 * 避免扩展与 CLI 各写一份删除清单口径。远端不可用时抛错,不静默当作「没有删除」。
 */
export async function previewDeletionsWithClient(
  client: ApifoxClient,
  projectId: number,
  analyzed: Pick<ProjectAnalysisResult, "spec">
): Promise<DeletionPreview> {
  return computeDeletionPreview(await client.exportOpenapi(projectId), analyzed.spec);
}

async function previewDeletionsFor(
  config: ResolvedConfig,
  request: SyncProjectRequest,
  analyzed: ProjectAnalysisResult
): Promise<DeletionPreview> {
  const client = new ApifoxClient(
    config.apiBaseUrl,
    request.token,
    undefined,
    config.timeoutMs,
    request.signal,
    { retryCount: config.retryCount }
  );
  try {
    return await previewDeletionsWithClient(client, config.projectId, analyzed);
  } finally {
    if (client.retryEvents.length) {
      request.onRetry?.(client.retryEvents);
    }
  }
}

/** 报告用的逐接口索引：dry-run 只给清单不给链接，真实同步按导入响应生成并归因降级。 */
function endpointIndex(
  config: ResolvedConfig,
  analyzed: ProjectAnalysisResult,
  imported: Parameters<typeof buildEndpointLinks>[0]["imported"],
  dryRun: boolean,
  result?: ImportResult
): Pick<SyncProjectResult, "endpoints" | "endpointLinks"> {
  if (dryRun) {
    return {
      endpoints: analyzed.endpoints.map((endpoint) => ({
        name: endpoint.summary?.trim() || endpoint.operationId,
        method: endpoint.method,
        path: endpoint.path,
      })),
      endpointLinks: { mode: "project", reason: ENDPOINT_LINK_DRY_RUN_REASON, statuses: { source: "none" } },
    };
  }
  const links = buildEndpointLinks({
    endpoints: analyzed.endpoints,
    imported,
    apiBaseUrl: config.apiBaseUrl,
    projectId: config.projectId,
    ...(result ? { counters: result.counters, errors: result.errors } : {}),
  });
  const { mode, reason, statuses } = links;
  return { endpoints: links.links, endpointLinks: { mode, ...(reason ? { reason } : {}), ...(statuses ? { statuses } : {}) } };
}

export function hasImportFailures(result: Pick<SyncResult, "errors" | "counters">): boolean {
  if (result.errors.length > 0) {
    return true;
  }
  return Object.entries(result.counters).some(([key, value]) => /Failed$/i.test(key) && value > 0);
}
