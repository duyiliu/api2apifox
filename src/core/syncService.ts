import {
  ApifoxClient,
  buildEndpointLinks,
  ENDPOINT_LINK_DRY_RUN_REASON,
  ImportResult,
  RetryEvent,
  SyncEndpointLink,
} from "../apifox/client";
import { ProjectAnalysisResult, ResolvedConfig, SyncResult } from "./types";
import { computeDeletionPreview, DeletionPreview } from "../openapi/deletionPreview";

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
    scope: { type: scopeType, endpointCount: analyzed.endpoints.length },
    counters: {},
    errors: [],
    endpoints: [],
    endpointLinks: { mode: "project" },
  };
  if (request.dryRun || !analyzed.endpoints.length) {
    return { ...base, ...endpointIndex(config, analyzed, [], base.dryRun) };
  }
  const deletion = resolveDeleteUnmatchedResources(request, config, scopeType);
  // 预览必须在导入之前算:导入一旦带上 deleteUnmatchedResources,远端就已经删完了,
  // 之后再导出快照只会得到「什么都没删」的假象。
  const deletions = deletion.enabled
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
    imported = await client.importOpenapi(config.projectId, JSON.stringify(analyzed.spec), {
      targetSchemaFolderId: config.schemaFolderId > 0 ? config.schemaFolderId : undefined,
      endpointOverwriteBehavior: config.endpointConflictBehavior,
      schemaOverwriteBehavior: config.schemaConflictBehavior,
      deleteUnmatchedResources: deletion.enabled,
      updateFolderOfChangedEndpoint: config.updateFolderOfChangedEndpoint,
    });
  } finally {
    // 失败时也要回报:重试次数是「为什么慢了这么久」的唯一解释
    if (client.retryEvents.length) {
      request.onRetry?.(client.retryEvents);
    }
  }
  return {
    ...base,
    counters: imported.counters,
    errors: imported.errors,
    ...endpointIndex(config, analyzed, imported.endpoints ?? [], base.dryRun),
    ...(client.retryEvents.length ? { retries: client.retryEvents } : {}),
    ...(deletions ? { deletions } : {}),
    ...(deletion.notice ? { notices: [deletion.notice] } : {}),
  };
}

/**
 * 删除传播的范围守卫。
 *
 * deleteUnmatchedResources 按「项目里没有匹配」判定,与本次同步范围无关:
 * 用 --file / --endpoint / 勾选子集去同步时打开它,会把这次没选中的接口全部删掉。
 * 因此只允许在「整个工作区」全量同步时生效,其余范围显式关闭并留下说明。
 */
function resolveDeleteUnmatchedResources(
  request: SyncProjectRequest,
  config: ResolvedConfig,
  scopeType: SyncResult["scope"]["type"]
): { enabled: boolean; notice?: string } {
  const requested = request.deleteUnmatchedResources ?? config.deleteUnmatchedResources;
  if (!requested) {
    return { enabled: false };
  }
  if (scopeType !== "workspace") {
    return {
      enabled: false,
      notice:
        `删除传播只在「整个工作区」全量同步时生效,本次范围为 ${scopeType},` +
        "已自动关闭删除,未删除任何接口或数据模型",
    };
  }
  return { enabled: true };
}

/**
 * 删除预览:只读拉取远端 OpenAPI 快照,与本地 spec 比对出将被删除的接口与数据模型。
 * 供同步前的确认步骤使用(不写入 Apifox)。远端不可用时抛错,不静默当作「没有删除」。
 */
export async function previewDeletions(request: SyncProjectRequest): Promise<DeletionPreview> {
  const { config, analyzed } = request;
  return previewDeletionsFor(config, request, analyzed);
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
  let remote: unknown;
  try {
    remote = await client.exportOpenapi(config.projectId);
  } finally {
    if (client.retryEvents.length) {
      request.onRetry?.(client.retryEvents);
    }
  }
  return computeDeletionPreview(remote, analyzed.spec);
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
