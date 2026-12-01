import * as vscode from "vscode";
import { EndpointInfo } from "../java/model";
import { getSettings } from "../config/settings";
import {
  BaselineDiff,
  BaselineStore,
  diffBaseline,
  loadBaselineFile,
  operationKey,
} from "../core/syncBaseline";
import { OpenApiSpec } from "../openapi/builder";
import {
  buildFolderTree,
  countFolderEndpoints,
  flattenFolderEndpoints,
  folderSelectionState,
  FolderTree,
} from "./folderTree";

/**
 * 侧边栏「接口列表」树:
 * - 顶部置顶项:当前绑定的项目与团队(点击直达设置中心)
 * - 目录(按 folderKey 分组,`/` 路径逐级嵌套)→ 接口(方法+路径)
 * - 点击接口跳转到源码定义
 * - 勾选接口后可用标题栏「同步勾选的接口」批量同步
 * - 过滤入口在标题栏漏斗图标(命令面板/右键同名命令),过滤状态显示在树标题 description
 * - 数据来自与同步一致的解析管线(含规则/jar 识别),保证所见即所同步
 */

export type ApiTreeNode =
  | { kind: "banner"; projectId: number; projectName: string; teamName: string }
  | { kind: "baselineBar"; added: number; changed: number; unchanged: number; removed: number }
  | {
      kind: "filterBar";
      keyword: string;
      count: number;
      total: number;
      visibleChecked: number;
      hiddenChecked: number;
    }
  | { kind: "empty"; message: string }
  | { kind: "folder"; key: string; label: string; endpoints: EndpointInfo[]; children: FolderTree[] }
  | { kind: "endpoint"; endpoint: EndpointInfo };

/** 目录树节点 → 视图节点 */
function toFolderNode(node: FolderTree): ApiTreeNode {
  return { kind: "folder", key: node.key, label: node.label, endpoints: node.endpoints, children: node.children };
}

const METHOD_ICON: Record<string, { id: string; color: string }> = {
  GET: { id: "arrow-small-right", color: "testing.iconPassed" },
  POST: { id: "plus", color: "charts.blue" },
  PUT: { id: "edit", color: "charts.orange" },
  PATCH: { id: "diff", color: "charts.purple" },
  DELETE: { id: "trash", color: "testing.iconFailed" },
};

/** 接口行的基线状态徽标(拼进 description 前缀,Issue #9) */
const BASELINE_BADGE: Record<"added" | "changed" | "unchanged", string> = {
  added: "🆕 新增",
  changed: "✏️ 已变更",
  unchanged: "✔ 未变化",
};

/** 按基线差异给接口分类(纯函数,可单测):无基线时一律 untracked,removed 不在源码清单里故不在此分类 */
export function endpointBaselineStatus(
  ep: EndpointInfo,
  diff: BaselineDiff | undefined
): "added" | "changed" | "unchanged" | "untracked" {
  if (!diff?.hasBaseline) {
    return "untracked";
  }
  const key = operationKey(ep.method, ep.path);
  const inList = (items: { method: string; path: string }[]) =>
    items.some((item) => operationKey(item.method, item.path) === key);
  if (inList(diff.added)) {
    return "added";
  }
  if (inList(diff.changed)) {
    return "changed";
  }
  return "unchanged";
}

/** 关键字匹配高亮区间计算(纯函数,可单测) */
export function computeHighlights(text: string, tokens: string[]): [number, number][] {
  if (!text || !tokens.length) {
    return [];
  }
  const lower = text.toLowerCase();
  const ranges: [number, number][] = [];
  for (const token of tokens) {
    if (!token) {
      continue;
    }
    let idx = 0;
    while ((idx = lower.indexOf(token, idx)) !== -1) {
      ranges.push([idx, idx + token.length]);
      idx += token.length;
    }
  }
  if (!ranges.length) {
    return [];
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = ranges[i];
    if (curr[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/** 接口是否匹配全部过滤词(纯函数,可单测) */
export function matchEndpoint(ep: EndpointInfo, folderKey: string, tokens: string[]): boolean {
  if (!tokens.length) {
    return true;
  }
  const searchableText = [
    ep.path,
    ep.summary ?? "",
    ep.method,
    ep.controller,
    ep.operationId,
    folderKey,
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => searchableText.includes(token));
}

export class ApiTreeProvider implements vscode.TreeDataProvider<ApiTreeNode> {
  private readonly _onDidChange = new vscode.EventEmitter<ApiTreeNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private roots: ApiTreeNode[] = [];
  private checked: Set<string>; // `${method} ${path}`
  /** 用户主动展开(true)/收起(false)过的目录,未操作过的目录跟随默认状态 */
  private readonly folderUserExpanded = new Map<string, boolean>();
  private analysis: { endpoints: EndpointInfo[]; spec?: OpenApiSpec } | undefined;
  /** 当前项目 workspace scope 的基线差异(Issue #9;仅整项目同步维护,子集同步不更新它) */
  private baselineDiff: BaselineDiff | undefined;
  /** 当前 analysis 的 spec(基线 diff 需要 operation 摘要) */
  private analysisSpec: OpenApiSpec | undefined;
  private filterKeyword: string = "";
  private filteredEndpoints: EndpointInfo[] = [];
  private checkedProjectId: number;
  private refreshGeneration = 0;

  constructor(
    /** 重新解析工作区(与同步命令共用 analyzeOptions/collectFiles) */
    private readonly analyzeAll: () => Promise<{ endpoints: EndpointInfo[]; spec?: OpenApiSpec } | undefined>,
    /** 目录命名(与同步 folderOf 一致;返回目录 key) */
    private readonly folderKeyOf: (ep: EndpointInfo) => string,
    /** 工作区状态存储(勾选集合跨会话保持) */
    private readonly workspaceState: vscode.Memento
  ) {
    this.checkedProjectId = getSettings().projectId;
    const scopedKey = this.checkedStorageKey(this.checkedProjectId);
    const scopedSaved = workspaceState.get<string[]>(scopedKey);
    const migrationDone = workspaceState.get<boolean>("checkedEndpointsScopedV1", false);
    const legacySaved = !migrationDone ? workspaceState.get<string[]>("checkedEndpoints") : undefined;
    const saved = Array.isArray(scopedSaved) ? scopedSaved : legacySaved;
    this.checked = new Set(Array.isArray(saved) ? saved : []);
    if (!migrationDone) {
      void workspaceState.update(scopedKey, [...this.checked]);
      void workspaceState.update("checkedEndpointsScopedV1", true);
    }
  }

  /** 重新解析并刷新树 */
  async refresh(): Promise<void> {
    const generation = ++this.refreshGeneration;
    const analysis = await this.analyzeAll();
    // 多次刷新并发时只接纳最后一轮结果，避免旧扫描覆盖新配置/新源码。
    if (generation !== this.refreshGeneration) {
      return;
    }
    this.analysis = analysis;
    this.analysisSpec = analysis?.spec;
    this.refreshBaseline();
    this.rebuild();
    this._onDidChange.fire();
  }

  /** workspaceState 下的基线存储(与 CLI 文件基线同一 JSON 结构,存储互不相通) */
  private mementoBaselineStore(): BaselineStore {
    const memento = this.workspaceState;
    return {
      load: () => memento.get("syncBaseline") as never,
      save: (file) => {
        void memento.update("syncBaseline", file);
      },
    };
  }

  /** 重算 workspace scope 基线差异:解析刷新、项目切换或同步完成后调用 */
  refreshBaseline(): void {
    const settings = getSettings();
    if (settings.syncBaseline === false || !this.analysis || !this.analysisSpec) {
      this.baselineDiff = undefined;
      return;
    }
    try {
      const file = loadBaselineFile(this.mementoBaselineStore());
      const scope = file?.projects[String(settings.projectId)]?.["workspace"];
      this.baselineDiff = diffBaseline(scope, this.analysisSpec, this.analysis.endpoints);
    } catch {
      this.baselineDiff = undefined;
    }
  }

  /** 同步成功后由命令侧调用:重新计算差异并刷新徽标 */
  notifyBaselineUpdated(): void {
    this.refreshBaseline();
    this.fireChanged();
  }

  /** 对外暴露的基线存储(同步命令写入用;按 projectId + scopeKey 两级隔离) */
  get baselineStore(): BaselineStore {
    return this.mementoBaselineStore();
  }

  /** Apifox 项目切换后加载该项目独立的勾选集合，避免跨项目误同步。 */
  setProjectScope(projectId: number): void {
    const normalized = Number(projectId) || 0;
    if (normalized === this.checkedProjectId) {
      return;
    }
    this.checkedProjectId = normalized;
    const saved = this.workspaceState.get<string[]>(this.checkedStorageKey(normalized));
    this.checked = new Set(Array.isArray(saved) ? saved : []);
    // 基线按 projectId 分区:换项目后旧项目的差异徽标必须一并换走
    this.refreshBaseline();
    this.rebuild();
    this.fireChanged();
  }

  private checkedStorageKey(projectId: number): string {
    return `checkedEndpoints:${projectId > 0 ? projectId : "unbound"}`;
  }

  /** 获取当前拆分后的过滤词 tokens */
  get filterTokens(): string[] {
    if (!this.filterKeyword) {
      return [];
    }
    return this.filterKeyword.toLowerCase().split(/\s+/).filter(Boolean);
  }

  /** 数据重建(纯逻辑,便于测试) */
  private rebuild(): void {
    const allEndpoints = this.analysis?.endpoints ?? [];
    const tokens = this.filterTokens;

    if (tokens.length > 0) {
      this.filteredEndpoints = allEndpoints.filter((ep) =>
        matchEndpoint(ep, this.folderKeyOf(ep) || "未分组", tokens)
      );
    } else {
      this.filteredEndpoints = [...allEndpoints];
    }

    const groups = buildFolderTree(this.filteredEndpoints, this.folderKeyOf);
    this.roots = groups.map(toFolderNode);

    // 仅在确实完成过一次分析时清掉已消失接口；未扫描/扫描取消不能抹掉历史选择。
    if (this.analysis !== undefined) {
      const alive = new Set(allEndpoints.map((e) => `${e.method} ${e.path}`));
      let pruned = false;
      for (const k of [...this.checked]) {
        if (!alive.has(k)) {
          this.checked.delete(k);
          pruned = true;
        }
      }
      if (pruned) {
        this.persistChecked();
      }
    }
  }

  /** 用户显式展开/收起某目录(刷新后保持,直到用户再次切换) */
  setFolderUserExpanded(key: string, expanded: boolean): void {
    this.folderUserExpanded.set(key, expanded);
  }

  /** 将勾选集合写入工作区状态(重启后恢复) */
  private persistChecked(): void {
    void this.workspaceState.update(this.checkedStorageKey(this.checkedProjectId), [...this.checked]);
  }

  getTreeItem(element: ApiTreeNode): vscode.TreeItem {
    if (element.kind === "banner") {
      const configured = element.projectId > 0;
      const title = configured
        ? `项目: ${element.projectName || `项目 ${element.projectId}`}`
        : "未绑定 Apifox 项目 (点击设置)";
      const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon(
        configured ? "project" : "warning",
        configured ? undefined : new vscode.ThemeColor("problemsWarningIcon.foreground")
      );
      item.description = configured
        ? `${element.teamName ? `团队: ${element.teamName}` : `ID: ${element.projectId}`} · 点击配置`
        : "点击打开设置中心";
      item.tooltip = configured
        ? `当前绑定项目: ${element.projectName || `ID: ${element.projectId}`}\n所属团队: ${element.teamName || "未记录"}\n项目 ID: ${element.projectId}\n点击打开设置中心修改`
        : "尚未绑定 Apifox 项目，点击打开设置中心进行配置";
      item.command = {
        command: "apifoxHelper.openSettingsPanel",
        title: "打开设置中心",
      };
      item.contextValue = "banner";
      return item;
    }
    if (element.kind === "filterBar") {
      // 过滤激活时常驻:关键字 + 命中数一目了然,点击改关键字,行内按钮一键清除
      const item = new vscode.TreeItem(`🔍 "${element.keyword}" · ${element.count}/${element.total} 个接口`, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon("filter", new vscode.ThemeColor("charts.yellow"));
      item.description = element.hiddenChecked > 0
        ? `可见已选 ${element.visibleChecked} · 隐藏已选 ${element.hiddenChecked}`
        : `可见已选 ${element.visibleChecked} · 点击修改`;
      item.tooltip =
        `当前过滤: "${element.keyword}"\n匹配 ${element.count} / 共 ${element.total} 个接口` +
        `\n当前可见已选: ${element.visibleChecked}\n过滤隐藏已选: ${element.hiddenChecked}` +
        "\n点击重新输入关键字,行内 ✕ 一键清除";
      item.command = {
        command: "apifoxHelper.filterApi",
        title: "修改过滤关键字",
      };
      item.contextValue = "filterBar";
      return item;
    }
    if (element.kind === "baselineBar") {
      const item = new vscode.TreeItem(
        `基线: 🆕${element.added} ✏️${element.changed} ✔${element.unchanged} ⚠${element.removed}`,
        vscode.TreeItemCollapsibleState.None
      );
      item.iconPath = new vscode.ThemeIcon("diff");
      item.description = "上次成功同步的差异";
      item.tooltip =
        `相对上次成功同步(整项目基线):\n🆕 新增 ${element.added} · ✏️ 已变更 ${element.changed} · ` +
        `✔ 未变化 ${element.unchanged} · ⚠ 远端疑似过期 ${element.removed}` +
        "\n子集同步(单文件/单接口/勾选)不影响该基线;疑似过期接口默认只标记不删除";
      item.contextValue = "baselineBar";
      return item;
    }
    if (element.kind === "empty") {
      const isFiltered = this.isFiltered();
      const item = new vscode.TreeItem(element.message, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon(isFiltered ? "info" : "search-stop");
      item.description = isFiltered ? "点击清除过滤" : "点击检查设置";
      item.tooltip = isFiltered
        ? "没有找到匹配的接口，点击清除过滤以恢复完整列表"
        : "未扫描到接口，请确保包含 Spring Boot Controller，或在设置中心检查扫描路径配置";
      item.command = isFiltered
        ? { command: "apifoxHelper.clearFilter", title: "清除过滤" }
        : { command: "apifoxHelper.openSettingsPanel", title: "打开设置中心" };
      item.contextValue = "empty";
      return item;
    }
    if (element.kind === "folder") {
      // 默认:过滤模式下展开,便于直接看到匹配结果;非过滤模式收起,保持树清爽。
      // 用户手动展开/收起过的目录以用户状态为准(刷新/重建后保持)。
      const userExpanded = this.folderUserExpanded.get(element.key);
      const expanded = userExpanded !== undefined ? userExpanded : this.isFiltered();
      const collapsible = expanded
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
      const item = new vscode.TreeItem(element.label, collapsible);
      item.iconPath = new vscode.ThemeIcon("folder-library");
      // 统计含子目录:父目录上直接反映整棵子树的接口量与勾选情况
      const total = countFolderEndpoints(element);
      const state = folderSelectionState(element, (ep) => this.checked.has(`${ep.method} ${ep.path}`));
      const checkedInFolder = state === "all" ? total : state === "some" ? undefined : 0;
      const direct = element.endpoints.length;
      const scope = direct === total ? `${total} 个接口` : `含子目录 ${total} 个`;
      if (checkedInFolder === total && total > 0) {
        item.checkboxState = vscode.TreeItemCheckboxState.Checked;
        item.description = `已全选 · ${scope}`;
      } else if (checkedInFolder === undefined) {
        item.checkboxState = vscode.TreeItemCheckboxState.Unchecked;
        item.description = `部分已选 · ${scope}`;
      } else {
        item.checkboxState = vscode.TreeItemCheckboxState.Unchecked;
        item.description = scope;
      }
      item.contextValue = "folder";
      item.tooltip = `目录: ${element.key}\n接口数: ${total}(含子目录)${direct === total ? "" : `\n直属接口: ${direct}`}`;
      return item;
    }
    const ep = element.endpoint;
    const labelText = `${ep.method}  ${ep.path}`;
    const item = new vscode.TreeItem(labelText, vscode.TreeItemCollapsibleState.None);

    // 关键字匹配高亮
    if (this.isFiltered()) {
      const highlights = computeHighlights(labelText, this.filterTokens);
      if (highlights.length > 0) {
        item.label = { label: labelText, highlights };
      }
    }

    const icon = METHOD_ICON[ep.method] ?? { id: "circle-filled", color: "charts.blue" };
    item.iconPath = new vscode.ThemeIcon(icon.id, new vscode.ThemeColor(icon.color));
    const status = endpointBaselineStatus(ep, this.baselineDiff);
    const badge = status === "untracked" ? "" : `${BASELINE_BADGE[status]} `;
    item.description = `${badge}${ep.summary ?? ""}`.trim();
    item.tooltip = new vscode.MarkdownString(
      `**${ep.summary ?? ep.path}**\n\n\`${ep.method} ${ep.path}\`\n\n${ep.controller}.${ep.operationId}` +
        (ep.deprecated ? "\n\n⚠ 已废弃(@Deprecated)" : "") +
        (status !== "untracked" ? `\n\n同步状态:${BASELINE_BADGE[status]}(相对上次成功同步)` : "")
    );
    item.checkboxState = this.checked.has(`${ep.method} ${ep.path}`)
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
    if (ep.fsPath && ep.methodRange) {
      item.command = {
        command: "apifoxHelper.gotoEndpoint",
        title: "跳转到定义",
        arguments: [ep],
      };
    }
    item.contextValue = "endpoint";
    return item;
  }

  getChildren(element?: ApiTreeNode): ApiTreeNode[] {
    if (!element) {
      const s = getSettings();
      const bannerNode: ApiTreeNode = {
        kind: "banner",
        projectId: s.projectId,
        projectName: s.projectName || "",
        teamName: s.teamName || "",
      };

      const nodes: ApiTreeNode[] = [bannerNode];
      const stats = this.getFilterStats();

      // 有 workspace 基线时挂一行差异概览(纯展示;「仅同步变更」走命令)
      if (!this.isFiltered() && this.baselineDiff?.hasBaseline) {
        nodes.push({
          kind: "baselineBar",
          added: this.baselineDiff.added.length,
          changed: this.baselineDiff.changed.length,
          unchanged: this.baselineDiff.unchanged.length,
          removed: this.baselineDiff.removed.length,
        });
      }

      // 过滤激活时在 banner 下常驻一行:关键字 + 命中数,附行内清除按钮
      if (this.isFiltered()) {
        const selection = this.getSelectionStats();
        nodes.push({
          kind: "filterBar",
          keyword: this.filterKeyword,
          count: stats.count,
          total: stats.total,
          visibleChecked: selection.visible,
          hiddenChecked: selection.hidden,
        });
      }

      if (this.isFiltered() && stats.count === 0) {
        nodes.push({
          kind: "empty",
          message: `未找到与 "${this.filterKeyword}" 匹配的接口`,
        });
        return nodes;
      }

      if (!this.isFiltered() && this.analysis !== undefined && stats.total === 0) {
        nodes.push({
          kind: "empty",
          message: "未扫描到接口 (点击检查配置或刷新)",
        });
        return nodes;
      }
      return [...nodes, ...this.roots];
    }
    if (element.kind === "folder") {
      // 先子目录后直属接口:与 Apifox 目录树一致
      return [...element.children.map(toFolderNode), ...element.endpoints.map((endpoint) => ({ kind: "endpoint" as const, endpoint }))];
    }
    return [];
  }

  /** 设置过滤关键字 */
  setFilter(keyword: string): void {
    this.filterKeyword = keyword.trim();
    this.rebuild();
    this.fireChanged();
  }

  /** 清除过滤 */
  clearFilter(): void {
    if (this.filterKeyword) {
      this.filterKeyword = "";
      this.rebuild();
      this.fireChanged();
    }
  }

  getFilterKeyword(): string {
    return this.filterKeyword;
  }

  isFiltered(): boolean {
    return this.filterKeyword.length > 0;
  }

  getFilterStats(): { count: number; total: number } {
    const total = this.analysis?.endpoints.length ?? 0;
    const count = this.filteredEndpoints.length;
    return { count, total };
  }

  /** 勾选统计；过滤时 visible/hidden 用于防止隐藏选择被误同步。 */
  getSelectionStats(): { total: number; visible: number; hidden: number } {
    const allChecked = this.getCheckedEndpoints("all");
    if (!this.isFiltered()) {
      return { total: allChecked.length, visible: allChecked.length, hidden: 0 };
    }
    const visibleKeys = new Set(this.filteredEndpoints.map((e) => `${e.method} ${e.path}`));
    const visible = allChecked.filter((e) => visibleKeys.has(`${e.method} ${e.path}`)).length;
    return { total: allChecked.length, visible, hidden: allChecked.length - visible };
  }

  /** 单个接口勾选变化(TreeView checkbox) */
  setChecked(ep: EndpointInfo, checked: boolean): void {
    const key = `${ep.method} ${ep.path}`;
    if (checked) {
      this.checked.add(key);
    } else {
      this.checked.delete(key);
    }
    this.persistChecked();
  }

  /** 目录勾选变化(联动该目录及其子目录下的所有接口) */
  setFolderChecked(folder: FolderTree, checked: boolean): void {
    for (const ep of flattenFolderEndpoints(folder)) {
      const key = `${ep.method} ${ep.path}`;
      if (checked) {
        this.checked.add(key);
      } else {
        this.checked.delete(key);
      }
    }
    this.persistChecked();
  }

  /** 全选接口(在过滤状态下只勾选当前过滤出来的接口) */
  checkAll(): number {
    const targets = this.isFiltered() ? this.filteredEndpoints : (this.analysis?.endpoints ?? []);
    for (const ep of targets) {
      this.checked.add(`${ep.method} ${ep.path}`);
    }
    this.persistChecked();
    this.fireChanged();
    return targets.length;
  }

  /** 清空勾选(在过滤状态下只取消当前过滤出来的接口) */
  uncheckAll(): number {
    const targets = this.isFiltered() ? this.filteredEndpoints : (this.analysis?.endpoints ?? []);
    for (const ep of targets) {
      this.checked.delete(`${ep.method} ${ep.path}`);
    }
    this.persistChecked();
    this.fireChanged();
    return targets.length;
  }

  /** 当前勾选的接口；visible 仅返回当前过滤结果中的勾选项。 */
  getCheckedEndpoints(scope: "all" | "visible" = "all"): EndpointInfo[] {
    const all = this.analysis?.endpoints ?? [];
    const checked = all.filter((e) => this.checked.has(`${e.method} ${e.path}`));
    if (scope === "all" || !this.isFiltered()) {
      return checked;
    }
    const visibleKeys = new Set(this.filteredEndpoints.map((e) => `${e.method} ${e.path}`));
    return checked.filter((e) => visibleKeys.has(`${e.method} ${e.path}`));
  }

  get checkedCount(): number {
    return this.getSelectionStats().total;
  }

  /** 用于搜索的扁平列表 */
  allEndpoints(): EndpointInfo[] {
    return this.analysis?.endpoints ?? [];
  }

  fireChanged(): void {
    this._onDidChange.fire();
  }
}
