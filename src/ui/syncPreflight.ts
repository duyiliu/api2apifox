import { DeletionPreview } from "../openapi/deletionPreview";

export interface SyncPreflightInput {
  teamName: string;
  projectName: string;
  projectId: number;
  scopeLabel: string;
  endpointCount: number;
  endpointConflictBehavior: string;
  schemaConflictBehavior: string;
  visibleChecked?: number;
  hiddenChecked?: number;
  /** 删除传播预览;不传表示本次不删除任何远端资源 */
  deletions?: DeletionPreview;
}

const CONFLICT_LABELS: Record<string, string> = {
  OVERWRITE_EXISTING: "覆盖已有内容",
  AUTO_MERGE: "自动合并",
  KEEP_EXISTING: "保留已有内容（跳过冲突）",
  CREATE_NEW: "创建新内容",
};

export function conflictBehaviorLabel(value: string): string {
  return CONFLICT_LABELS[value] ?? value;
}

/** 目标项目展示名：团队 / 项目（ID: x），同步确认与同步结果共用同一口径。 */
export function syncTargetLabel(teamName: string, projectName: string, projectId: number): string {
  const targetName = projectName || `项目 ${projectId}`;
  const target = teamName ? `${teamName} / ${targetName}` : targetName;
  return `${target}（ID: ${projectId}）`;
}

/** 构建批量同步确认框的可读详情，集中保证目标、范围和覆盖策略不会被遗漏。 */
export function buildSyncPreflightDetail(input: SyncPreflightInput): string {
  const target = syncTargetLabel(input.teamName, input.projectName, input.projectId);
  const lines = [
    `目标：${target}`,
    `范围：${input.scopeLabel}，共 ${input.endpointCount} 个接口`,
  ];

  if (input.visibleChecked !== undefined || input.hiddenChecked !== undefined) {
    lines.push(`选择：当前可见 ${input.visibleChecked ?? 0} 个，过滤隐藏 ${input.hiddenChecked ?? 0} 个`);
  }

  lines.push(
    `接口冲突：${conflictBehaviorLabel(input.endpointConflictBehavior)}`,
    `模型冲突：${conflictBehaviorLabel(input.schemaConflictBehavior)}`
  );
  if (input.deletions?.hasDeletions) {
    lines.push(deletionPreviewLines(input.deletions).join("\n"));
  }
  return lines.join("\n");
}

/** 单条删除清单最多展示多少项,超出只报总数(确认框不能长到看不见按钮) */
export const DELETION_PREVIEW_MAX_ITEMS = 20;

/**
 * 删除清单的可读文本:确认框与 CLI 共用同一口径,避免两处措辞/计数不一致。
 * 没有删除时不返回任何行,调用方也就不必显示空段落。
 */
export function deletionPreviewLines(deletions: DeletionPreview): string[] {
  if (!deletions.hasDeletions) {
    return [];
  }
  const lines = [
    `⚠ 删除传播已开启：将删除 Apifox 中 ${deletions.endpoints.length} 个接口、${deletions.schemas.length} 个数据模型`,
  ];
  const endpointItems = deletions.endpoints
    .slice(0, DELETION_PREVIEW_MAX_ITEMS)
    .map((item) => `  - ${item.method} ${item.path}${item.summary ? `（${item.summary}）` : ""}`);
  if (endpointItems.length) {
    lines.push("将删除的接口：", ...endpointItems);
    if (deletions.endpoints.length > endpointItems.length) {
      lines.push(`  … 另有 ${deletions.endpoints.length - endpointItems.length} 个接口`);
    }
  }
  const schemaItems = deletions.schemas.slice(0, DELETION_PREVIEW_MAX_ITEMS).map((item) => `  - ${item.name}`);
  if (schemaItems.length) {
    lines.push("将删除的数据模型：", ...schemaItems);
    if (deletions.schemas.length > schemaItems.length) {
      lines.push(`  … 另有 ${deletions.schemas.length - schemaItems.length} 个数据模型`);
    }
  }
  return lines;
}

/** 删除清单的一句话摘要,用于通知栏/CLI 首行 */
export function deletionPreviewSummary(deletions: DeletionPreview): string {
  return `将删除 ${deletions.endpoints.length} 个接口、${deletions.schemas.length} 个数据模型`;
}
