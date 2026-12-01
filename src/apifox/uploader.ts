import * as vscode from "vscode";
import {
  ApifoxApiError,
  ApifoxClient,
  ApifoxProject,
  ApifoxTeam,
  describeErrorChain,
  ImportEndpointResult,
  ImportResult,
  RetryEvent,
} from "./client";
import { getToken, setToken } from "../config/secret";
import { saveProjectId, ApifoxSettings } from "../config/settings";
import { AnalyzeOutput } from "../pipeline";
import { resolveDeletionScope } from "../core/deletionScope";
import {
  BaselineDiff,
  BaselineStore,
  diffBaseline,
  loadBaselineFile,
  operationKey,
  specForEndpoints,
  updateBaseline,
} from "../core/syncBaseline";

export const TOKEN_HELP_URL = "https://apifox.com/help/settings/personal-access-token";

/** 确保拿到访问令牌,没有则引导输入 */
export async function ensureToken(secrets: vscode.SecretStorage): Promise<string | undefined> {
  let token = await getToken(secrets);
  if (token) {
    return token;
  }
  const picked = await vscode.window.showInformationMessage(
    "api2apifox:尚未配置 Apifox 访问令牌。可在 Apifox 客户端「头像 → 账号设置 → API 访问令牌」生成。",
    "设置令牌",
    "查看帮助"
  );
  if (picked === "查看帮助") {
    await vscode.env.openExternal(vscode.Uri.parse(TOKEN_HELP_URL));
    return undefined;
  }
  if (picked !== "设置令牌") {
    return undefined;
  }
  token = await vscode.window.showInputBox({
    prompt: "粘贴 Apifox API 访问令牌(Access Token)",
    password: true,
    ignoreFocusOut: true,
    placeHolder: "APS-xxxxxxxx",
  });
  if (!token) {
    return undefined;
  }
  await setToken(secrets, token);
  return token.trim();
}

interface TeamQuickPickItem extends vscode.QuickPickItem {
  team?: ApifoxTeam;
}

interface ProjectQuickPickItem extends vscode.QuickPickItem {
  project?: ApifoxProject;
  isBackItem?: boolean;
}

/**
 * 分步向导在线选择 Apifox 项目并写入配置:
 *  - 步骤 1/2: 选择团队 (支持右上角刷新、输入搜索)
 *  - 步骤 2/2: 选择项目 (支持左上角返回上级重新选团队、右上角刷新)
 */
export async function selectProject(client: ApifoxClient, scopeFolder?: vscode.WorkspaceFolder): Promise<boolean> {
  const refreshButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon("refresh"),
    tooltip: "刷新列表",
  };
  // 多根工作区按文件夹绑定时在向导标题里点明目标,避免绑错
  const scopeHint = scopeFolder ? ` → ${scopeFolder.name}` : "";

  let cachedTeams: ApifoxTeam[] | undefined;

  const pickTeam = (preselectedTeamId?: number): Promise<ApifoxTeam | undefined> => {
    return new Promise<ApifoxTeam | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<TeamQuickPickItem>();
      qp.title = `选择 Apifox 项目 (1/2: 选择团队)${scopeHint}`;
      qp.placeholder = "请选择所属团队 (支持输入过滤)";
      qp.step = 1;
      qp.totalSteps = 2;
      qp.ignoreFocusOut = true;
      qp.buttons = [refreshButton];

      let isResolved = false;
      const safeResolve = (val: ApifoxTeam | undefined) => {
        if (!isResolved) {
          isResolved = true;
          qp.dispose();
          resolve(val);
        }
      };

      const loadTeams = async (force = false) => {
        qp.busy = true;
        try {
          if (!cachedTeams || force) {
            cachedTeams = await client.listTeams();
          }
          if (!cachedTeams.length) {
            const version = vscode.extensions.getExtension("duyiliu.api2apifox")?.packageJSON.version ?? "?";
            vscode.window.showWarningMessage(`当前访问令牌下未获取到任何可用团队(插件版本 ${version})`);
            safeResolve(undefined);
            return;
          }
          qp.items = cachedTeams.map((t) => ({
            label: `$(organization) ${t.name}`,
            description: `团队 ID: ${t.id}`,
            team: t,
          }));
          if (preselectedTeamId) {
            const found = qp.items.find((it) => it.team?.id === preselectedTeamId);
            if (found) {
              qp.activeItems = [found];
            }
          }
        } catch (err) {
          vscode.window.showErrorMessage(`获取团队列表失败:${errorMessage(err)}`);
          safeResolve(undefined);
        } finally {
          qp.busy = false;
        }
      };

      qp.onDidTriggerButton((btn) => {
        if (btn === refreshButton) {
          loadTeams(true);
        }
      });

      qp.onDidAccept(() => {
        const selected = qp.selectedItems[0];
        if (selected?.team) {
          safeResolve(selected.team);
        }
      });

      qp.onDidHide(() => {
        safeResolve(undefined);
      });

      qp.show();
      loadTeams(false);
    });
  };

  const pickProject = (
    team: ApifoxTeam
  ): Promise<{ action: "selected" | "back" | "cancel"; project?: ApifoxProject }> => {
    return new Promise((resolve) => {
      const qp = vscode.window.createQuickPick<ProjectQuickPickItem>();
      qp.title = `选择 Apifox 项目 (2/2: ${team.name})${scopeHint}`;
      qp.placeholder = `请选择「${team.name}」下的项目 (支持输入过滤)`;
      qp.step = 2;
      qp.totalSteps = 2;
      qp.ignoreFocusOut = true;
      qp.buttons = [vscode.QuickInputButtons.Back, refreshButton];

      let isResolved = false;
      const safeResolve = (val: { action: "selected" | "back" | "cancel"; project?: ApifoxProject }) => {
        if (!isResolved) {
          isResolved = true;
          qp.dispose();
          resolve(val);
        }
      };

      const loadProjects = async () => {
        qp.busy = true;
        qp.items = [];
        try {
          const projects = await client.listTeamProjects(team.id);
          if (!projects.length) {
            qp.items = [
              {
                label: `$(info) 该团队下暂无可用项目`,
                description: "点击返回重新选择团队",
                isBackItem: true,
              },
            ];
            return;
          }
          qp.items = projects.map((p) => ({
            label: `$(project) ${p.name}`,
            description: `项目 ID: ${p.id}`,
            detail: `所属团队: ${team.name}`,
            project: { ...p, teamName: team.name },
          }));
        } catch (err) {
          vscode.window.showErrorMessage(`获取团队「${team.name}」的项目列表失败:${errorMessage(err)}`);
          safeResolve({ action: "back" });
        } finally {
          qp.busy = false;
        }
      };

      qp.onDidTriggerButton((btn) => {
        if (btn === vscode.QuickInputButtons.Back) {
          safeResolve({ action: "back" });
        } else if (btn === refreshButton) {
          loadProjects();
        }
      });

      qp.onDidAccept(() => {
        const selected = qp.selectedItems[0];
        if (!selected) {
          return;
        }
        if (selected.isBackItem) {
          safeResolve({ action: "back" });
        } else if (selected.project) {
          safeResolve({ action: "selected", project: selected.project });
        }
      });

      qp.onDidHide(() => {
        safeResolve({ action: "cancel" });
      });

      qp.show();
      loadProjects();
    });
  };

  let currentTeam: ApifoxTeam | undefined;
  while (true) {
    currentTeam = await pickTeam(currentTeam?.id);
    if (!currentTeam) {
      return false; // 用户在第一步取消
    }

    const result = await pickProject(currentTeam);
    if (result.action === "back") {
      continue; // 返回重新选择团队
    }
    if (result.action === "cancel") {
      return false; // 用户在第二步取消
    }
    if (result.action === "selected" && result.project) {
      await saveProjectId(result.project.id, result.project.name, currentTeam.name, scopeFolder);
      vscode.window.showInformationMessage(
        `已选择 Apifox 项目「${result.project.name}」(ID: ${result.project.id} · 所属团队: ${currentTeam.name}${scopeFolder ? ` · 绑定到文件夹 ${scopeFolder.name}` : ""})`
      );
      return true;
    }
  }
}

export interface SyncOutcome {
  ok: boolean;
  message: string;
  /** Apifox 导入接口返回的原始计数(键名与开放 API 一致,结果面板据此成表) */
  counters: Record<string, number>;
  /** Apifox 返回的导入错误 */
  errors: { message?: string; code?: string }[];
  /** Apifox 回传的逐接口映射；官方接口不返回时为空数组（报告据此降级） */
  endpoints: ImportEndpointResult[];
  /** 本次同步实际发生的重试（空数组表示一次成功） */
  retries: RetryEvent[];
  /** 本次导入是否会删除未匹配资源(仅整个工作区全量同步才可能为 true) */
  deleteUnmatchedResources?: boolean;
  /** 相对本地基线的四类差异(启用基线时出现,Issue #9) */
  baseline?: BaselineDiff;
  /** 本次是否为「仅同步变更」模式(schema 兜底全量时也算增量语义) */
  incremental?: boolean;
  /** 本次导入实际包含的接口数(增量模式下可能小于 analyzed.endpoints) */
  uploadedCount?: number;
}

/** syncToApifox 的增量/基线选项(Issue #9),与原 workspaceScope/quiet 合并传递 */
export interface SyncToApifoxOptions {
  /**
   * 本次同步是否覆盖整个工作区。删除传播按「项目里没有匹配」判定,
   * 用子集(单文件/单接口/勾选)同步时打开它会把没选中的接口一起删掉,
   * 因此非全量范围一律不删除。
   */
  workspaceScope?: boolean;
  /** 后台自动同步:进度只进状态栏,不弹通知 */
  quiet?: boolean;
  /** 基线存储(扩展侧 workspaceState);settings.syncBaseline=false 或未传时不维护基线 */
  baselineStore?: BaselineStore;
  /** 基线分区键(调用方按同步范围自定);缺省 "workspace" */
  baselineScopeKey?: string;
  /** 仅同步变更:相对该 scope 基线的新增/已变更接口才进入导入包;无基线时按全量 */
  incrementalOnly?: boolean;
}

/**
 * 同步:依赖 Apifox 导入的官方目录机制。
 * 官方导入 OpenAPI 时,operation 上的 x-apifox-folder(优先)或 tags[0] 会作为接口目录,
 * 不存在时自动创建(计数 endpointFolderCreated)。目录值在生成 spec 时由 builder 按
 * folderNameSource/rootFolderName 写入 x-apifox-folder,因此这里做一次全量导入即可,
 * 不再调用 /endpoint-folders 等非开放 API 预建目录。
 * schema 目录:导入仅支持单个 targetSchemaFolderId(数字 ID,可从 Apifox 客户端目录右键复制),
 * 原「按名查找目录」接口 GET /v1/projects/{id}/schema-folders 已被 Apifox 下线。
 */
export async function syncToApifox(
  client: ApifoxClient,
  settings: ApifoxSettings,
  analyzed: AnalyzeOutput,
  options: SyncToApifoxOptions = {}
): Promise<SyncOutcome> {
  const { spec, endpoints, warnings } = analyzed;
  if (!endpoints.length) {
    return { ok: true, message: "未发现任何 REST 接口,未同步任何内容", counters: {}, errors: [], endpoints: [], retries: [] };
  }

  // 本地基线差异(Issue #9):纯本地比对,先于一切网络操作
  const scopeKey = options.baselineScopeKey ?? "workspace";
  const baselineEnabled = settings.syncBaseline !== false && options.baselineStore !== undefined;
  const baselineFile = baselineEnabled && options.baselineStore ? loadBaselineFile(options.baselineStore) : undefined;
  const previous = baselineFile?.projects[String(settings.projectId)]?.[scopeKey];
  const baselineDiff = baselineEnabled ? diffBaseline(previous, spec, endpoints) : undefined;

  // 仅同步变更:新增/已变更进入导入包。components 始终整体随包上传,schema 变更不需要全量兜底;
  // 唯一需要全量的情形是没有任何接口变脏、但模型变了(窄包为空,模型变化必须靠全量带上去)。
  let uploadEndpoints = endpoints;
  let uploadSpec = spec;
  let incremental = false;
  if (options.incrementalOnly && baselineDiff?.hasBaseline) {
    incremental = true;
    const dirty = new Set(
      [...baselineDiff.added, ...baselineDiff.changed].map((entry) => operationKey(entry.method, entry.path))
    );
    const dirtyEndpoints = endpoints.filter((ep) => dirty.has(operationKey(ep.method, ep.path)));
    if (dirtyEndpoints.length) {
      uploadEndpoints = dirtyEndpoints;
      uploadSpec = specForEndpoints(spec, uploadEndpoints);
    } else if (!baselineDiff.schemasChanged) {
      // 接口与模型都没变:裁剪为空,下面的零变化早退会跳过网络请求
      uploadEndpoints = [];
      uploadSpec = specForEndpoints(spec, uploadEndpoints);
    }
    // dirty 为空但 schemasChanged:导入包保持全量(模型变更必须随全量包传播)
  }

  if (incremental && !uploadEndpoints.length) {
    return {
      ok: true,
      message: "相对上次成功同步没有变化,未上传任何接口",
      counters: {},
      errors: [],
      endpoints: [],
      retries: [],
      baseline: baselineDiff,
      incremental: true,
      uploadedCount: 0,
    };
  }

  // 与 CLI 共用同一个守卫:扫描范围被 apifoxHelper.include/exclude 收窄时,
  // 虽然仍是「整个工作区」命令,实际只覆盖了部分源码,删除会连范围外的接口一起清掉。
  const scopeGuard = resolveDeletionScope({
    requested: settings.deleteUnmatchedResources === true,
    scopeType: options.workspaceScope === true ? "workspace" : "selection",
    include: settings.include,
    exclude: settings.exclude,
  });
  // 「仅同步变更」与删除传播互斥:增量导入包通常是子集,开删除会把未上传接口误删;
  // 即使 schema 兜底为全量,「仅同步变更」也是最小 footprint 语义,删除请走普通全量同步。
  const deleteUnmatchedResources = scopeGuard.enabled && !incremental;
  const incrementalDeletionNotice =
    scopeGuard.enabled && incremental
      ? "「仅同步变更」不执行删除传播:deleteUnmatchedResources 已在本次忽略(删除请用普通全量同步)"
      : undefined;

  const result = await vscode.window.withProgress(
    {
      location: options.quiet ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
      title: "api2apifox:同步中...",
      cancellable: false,
    },
    async (progress) => {
      // 可选的数据模型目录:仅支持数字 ID 直配(Apifox 已下线目录列表接口,无法按名查找)
      let schemaFolderId: number | undefined;
      if (settings.schemaFolderId > 0) {
        schemaFolderId = settings.schemaFolderId;
      } else if (settings.schemaFolderName.trim()) {
        warnings.push(
          `schemaFolderName 已不被支持(Apifox 下线了目录查询接口),请在设置中改用 schemaFolderId(数字 ID);本次模型将导入根目录`
        );
      }

      progress.report({
        message: incremental ? `导入变更接口(${uploadEndpoints.length}/${endpoints.length})...` : "导入全部接口...",
      });
      // x-apifox-folder 已在 spec 各 operation 中,Apifox 会自动建目录;此处只做一次全量导入
      return client.importOpenapi(settings.projectId, JSON.stringify(uploadSpec), {
        targetEndpointFolderId: undefined,
        targetSchemaFolderId: schemaFolderId,
        endpointOverwriteBehavior: settings.endpointConflictBehavior as never,
        schemaOverwriteBehavior: settings.schemaConflictBehavior as never,
        deleteUnmatchedResources,
        updateFolderOfChangedEndpoint: settings.updateFolderOfChangedEndpoint,
      });
    }
  );

  // 有失败项时不回写基线:失败接口下次仍会出现在差异清单里,避免把半失败状态记成已同步
  const importClean =
    result.errors.length === 0 && !Object.keys(result.counters).some((k) => /Failed$/i.test(k) && result.counters[k] > 0);
  if (baselineEnabled && options.baselineStore && importClean) {
    try {
      const next = updateBaseline(baselineFile, {
        projectId: settings.projectId,
        scopeKey,
        spec,
        endpoints,
        merge: incremental,
        // removedKeys 语义 = 本次导入确实清理掉的基线键;增量模式下删除被忽略,恒为空
        clearedRemoved: deleteUnmatchedResources,
        removedKeys: deleteUnmatchedResources && baselineDiff
          ? baselineDiff.removed.map((entry) => operationKey(entry.method, entry.path))
          : [],
      });
      options.baselineStore.save(next);
    } catch {
      // 基线写失败不阻断同步:下一次按无基线处理即可
    }
  }

  return {
    ok: true,
    message: [
      formatResult(result, warnings, retryMessages(client.retryEvents)),
      ...(incrementalDeletionNotice ? [`⚠ ${incrementalDeletionNotice}`] : []),
    ].join("\n"),
    counters: result.counters,
    errors: result.errors,
    endpoints: result.endpoints ?? [],
    retries: client.retryEvents,
    ...(deleteUnmatchedResources ? { deleteUnmatchedResources } : {}),
    ...(baselineDiff ? { baseline: baselineDiff } : {}),
    ...(incremental ? { incremental } : {}),
    uploadedCount: uploadEndpoints.length,
  };
}

/** 重试记录 → 通知栏文案:让「重试过」可见,而不是只表现为同步变慢 */
export function retryMessages(retries: RetryEvent[]): string[] {
  return retries.map((event) => {
    const cause = event.status > 0 ? `HTTP ${event.status}` : "网络错误";
    const basis = event.delaySource === "retry-after" ? "按 Retry-After" : "指数退避";
    return `已自动重试第 ${event.attempt} 次(${cause},${basis}等待 ${event.delayMs}ms)`;
  });
}

export function formatResult(result: ImportResult, warnings: string[], retries: string[] = []): string {
  const c = result.counters;
  const parts: string[] = [];
  const endpointPart = [
    c.endpointCreated ? `新增 ${c.endpointCreated}` : "",
    c.endpointUpdated ? `更新 ${c.endpointUpdated}` : "",
    c.endpointIgnored ? `未变化 ${c.endpointIgnored}` : "",
    c.endpointFailed ? `失败 ${c.endpointFailed}` : "",
  ].filter(Boolean);
  if (endpointPart.length) {
    parts.push(`接口(${endpointPart.join(", ")})`);
  }
  const schemaPart = [
    c.schemaCreated ? `新增 ${c.schemaCreated}` : "",
    c.schemaUpdated ? `更新 ${c.schemaUpdated}` : "",
    c.schemaIgnored ? `未变化 ${c.schemaIgnored}` : "",
    c.schemaFailed ? `失败 ${c.schemaFailed}` : "",
  ].filter(Boolean);
  if (schemaPart.length) {
    parts.push(`数据模型(${schemaPart.join(", ")})`);
  }
  // 目录由 Apifox 导入时按 x-apifox-folder/tags 自动创建/更新
  const folderPart = [
    c.endpointFolderCreated ? `新建目录 ${c.endpointFolderCreated}` : "",
    c.endpointFolderUpdated ? `更新目录 ${c.endpointFolderUpdated}` : "",
  ].filter(Boolean);
  if (folderPart.length) {
    parts.push(folderPart.join(", "));
  }
  let msg = parts.length ? `同步完成:${parts.join(";")}` : "同步完成";
  for (const e of result.errors) {
    msg += `\n⚠ ${e.message ?? e.code ?? "未知错误"}`;
  }
  for (const r of retries) {
    msg += `\n⚠ ${r}`;
  }
  for (const w of warnings) {
    msg += `\n⚠ ${w}`;
  }
  return msg;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApifoxApiError) {
    return err.message;
  }
  // 非开放 API 抛出的错误同样展开 cause 链,避免只剩一句 "fetch failed"
  return describeErrorChain(err);
}

