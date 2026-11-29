import * as vscode from "vscode";
import { EndpointInfo } from "../java/model";
import { ApifoxSettings, getSettings } from "../config/settings";
import { checkedKeyOf } from "../core/projectScope";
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
  | {
      kind: "projectGroup";
      /** 工作区文件夹根 fsPath(勾选键/设置作用域用) */
      rootKey: string;
      name: string;
      projectId: number;
      projectName: string;
      teamName: string;
      endpoints: EndpointInfo[];
      children: FolderTree[];
    }
  | {
      kind: "filterBar";
      keyword: string;
      count: number;
      total: number;
      visibleChecked: number;
      hiddenChecked: number;
    }
  | { kind: "empty"; message: string }
  | { kind: "folder"; key: string; rootKey: string; label: string; endpoints: EndpointInfo[]; children: FolderTree[] }
  | { kind: "endpoint"; endpoint: EndpointInfo };

/** 目录树节点 → 视图节点;rootKey 记录所属项目分组(多根下同名目录按组区分) */
function toFolderNode(node: FolderTree, rootKey = ""): ApiTreeNode {
  return { kind: "folder", key: node.key, rootKey, label: node.label, endpoints: node.endpoints, children: node.children };
}

const METHOD_ICON: Record<string, { id: string; color: string }> = {
  GET: { id: "arrow-small-right", color: "testing.iconPassed" },
  POST: { id: "plus", color: "charts.blue" },
  PUT: { id: "edit", color: "charts.orange" },
  PATCH: { id: "diff", color: "charts.purple" },
  DELETE: { id: "trash", color: "testing.iconFailed" },
};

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
  private checked: Set<string>; // `${folderRoot}${method} ${path}`(单根为 `method path`)
  /** 用户主动展开(true)/收起(false)过的目录/项目组,未操作过的节点跟随默认状态 */
  private readonly nodeUserExpanded = new Map<string, boolean>();
  private analysis: { endpoints: EndpointInfo[] } | undefined;
  private filterKeyword: string = "";
  private filteredEndpoints: EndpointInfo[] = [];
  /** 勾选集合的存储作用域:多根按文件夹根键控,单根/未分组按项目 id */
  private checkedScopeKey: string;
  private refreshGeneration = 0;

  constructor(
    /** 重新解析工作区(与同步命令共用 analyzeOptions/collectFiles) */
    private readonly analyzeAll: () => Promise<{ endpoints: EndpointInfo[] } | undefined>,
    /** 目录命名(与同步 folderOf 一致;返回目录 key) */
    private readonly folderKeyOf: (ep: EndpointInfo) => string,
    /** 工作区状态存储(勾选集合跨会话保持) */
    private readonly workspaceState: vscode.Memento,
    /** 接口 → 所属工作区文件夹根;多根分组/勾选键来源(缺省或返回 undefined 退化为单作用域) */
    private readonly endpointRootOf?: (ep: EndpointInfo) => string | undefined,
    /** 分组节点读取的文件夹作用域设置(缺省走工作区级 getSettings) */
    private readonly folderSettingsOf?: (rootKey: string) => ApifoxSettings,
    /** 当前是否处于多根分组模式(动态判断,工作区文件夹增删后重评) */
    private readonly isFolderScoped?: () => boolean
  ) {
    this.checkedScopeKey = this.computeScopeKey();
    this.checked = this.loadChecked(this.checkedScopeKey);
  }

  /** 读取作用域下的勾选集合;首迁把历史全局键搬到项目作用域键(保持旧行为) */
  private loadChecked(scopeKey: string): Set<string> {
    const scopedKey = this.checkedStorageKey(scopeKey);
    const scopedSaved = this.workspaceState.get<string[]>(scopedKey);
    const migrationDone = this.workspaceState.get<boolean>("checkedEndpointsScopedV1", false);
    const legacySaved = !migrationDone ? this.workspaceState.get<string[]>("checkedEndpoints") : undefined;
    const saved = Array.isArray(scopedSaved) ? scopedSaved : legacySaved;
    if (!migrationDone) {
      void this.workspaceState.update(scopedKey, saved ?? []);
      void this.workspaceState.update("checkedEndpointsScopedV1", true);
    }
    return new Set(Array.isArray(saved) ? saved : []);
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
    this.rebuild();
    this._onDidChange.fire();
  }

  /**
   * 项目绑定变化后重载勾选集合。多根模式按文件夹根存储(一次存储服务所有项目文件夹),
   * 绑定变化无需换存储;单根保持按项目 id 隔离的历史行为。
   * projectId 形参为调用方兼容保留,实际按当前配置重算作用域。
   */
  setProjectScope(projectId?: number): void {
    void projectId;
    const next = this.computeScopeKey();
    if (next !== this.checkedScopeKey) {
      this.checkedScopeKey = next;
      this.checked = this.loadChecked(next);
    }
    this.rebuild();
    this.fireChanged();
  }

  /** 当前是否按文件夹分组(动态:文件夹集合或标记变化后重评) */
  private folderScoped(): boolean {
    return (this.isFolderScoped?.() ?? !!this.endpointRootOf) && !!this.endpointRootOf;
  }

  /** 多根:文件夹根集合稳定即一个共享存储;单根:按项目 id(历史兼容) */
  private computeScopeKey(): string {
    if (this.folderScoped()) {
      return "workspace-folders";
    }
    const projectId = getSettings().projectId;
    // 与历史存储键 `checkedEndpoints:<id|unbound>` 完全一致,存量勾选直接生效
    return projectId > 0 ? String(projectId) : "unbound";
  }

  private checkedStorageKey(scope: string): string {
    return `checkedEndpoints:${scope}`;
  }

  /** 接口的勾选键:多根加文件夹根前缀,单根/未分组退化为历史键 */
  private checkedKey(ep: EndpointInfo): string {
    return checkedKeyOf(ep, this.endpointRootOf?.(ep));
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

    if (this.folderScoped()) {
      // 多根工作区:接口先按「所属文件夹」分组成项目节点,组内再按接口目录分层
      const groups = new Map<string, EndpointInfo[]>();
      const order: string[] = [];
      for (const ep of this.filteredEndpoints) {
        const root = this.endpointRootOf!(ep) ?? "";
        if (!groups.has(root)) {
          groups.set(root, []);
          order.push(root);
        }
        groups.get(root)!.push(ep);
      }
      order.sort((a, b) => this.groupName(a).localeCompare(this.groupName(b)));
      this.roots = order.map((root) => {
        const children = buildFolderTree(groups.get(root)!, this.folderKeyOf);
        const flat = groups.get(root)!;
        const s = this.folderSettingsOf?.(root) ?? getSettings();
        return {
          kind: "projectGroup" as const,
          rootKey: root,
          name: this.groupName(root),
          projectId: s.projectId,
          projectName: s.projectName ?? "",
          teamName: s.teamName ?? "",
          endpoints: flat,
          children,
        };
      });
    } else {
      const groups = buildFolderTree(this.filteredEndpoints, this.folderKeyOf);
      this.roots = groups.map((node) => toFolderNode(node));
    }

    // 仅在确实完成过一次分析时清掉已消失接口；未扫描/扫描取消不能抹掉历史选择。
    if (this.analysis !== undefined) {
      const alive = new Set(allEndpoints.map((e) => this.checkedKey(e)));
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

  /** 项目分组显示名:取文件夹根末段;空根(文件不在任何文件夹下)归入「未分组」 */
  private groupName(rootKey: string): string {
    if (!rootKey) {
      return "未分组";
    }
    const segments = rootKey.split("/").filter(Boolean);
    return segments[segments.length - 1] || rootKey;
  }

  /** 用户显式展开/收起某目录(刷新后保持,直到用户再次切换) */
  setFolderUserExpanded(key: string, expanded: boolean): void {
    this.nodeUserExpanded.set(key, expanded);
  }

  /** 节点展开状态:用户操作优先,否则用默认值(项目组默认展开,目录默认按过滤态) */
  private isNodeExpanded(key: string, fallback: boolean): boolean {
    return this.nodeUserExpanded.get(key) ?? fallback;
  }

  /** 将勾选集合写入工作区状态(重启后恢复) */
  private persistChecked(): void {
    void this.workspaceState.update(this.checkedStorageKey(this.checkedScopeKey), [...this.checked]);
  }

  getTreeItem(element: ApiTreeNode): vscode.TreeItem {
    if (element.kind === "projectGroup") {
      const bound = element.projectId > 0;
      const item = new vscode.TreeItem(
        element.name,
        this.isNodeExpanded(`group:${element.rootKey}`, true)
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
      );
      item.iconPath = new vscode.ThemeIcon(
        bound ? "project" : "warning",
        bound ? undefined : new vscode.ThemeColor("problemsWarningIcon.foreground")
      );
      const total = element.endpoints.length;
      item.description = bound
        ? `${element.projectName || `项目 ${element.projectId}`} · ${total} 个接口`
        : `未绑定项目 · ${total} 个接口`;
      item.tooltip = bound
        ? `工作区文件夹: ${element.rootKey}\n绑定项目: ${element.projectName || `ID: ${element.projectId}`}\n所属团队: ${element.teamName || "未记录"}\n接口数: ${total}\n右键可为该文件夹单独绑定项目`
        : `工作区文件夹: ${element.rootKey}\n尚未绑定 Apifox 项目(该文件夹接口将同步到工作区级绑定)\n右键可单独绑定`;
      item.contextValue = "projectGroup";
      return item;
    }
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
      const userExpanded = this.nodeUserExpanded.get(element.rootKey ? `${element.rootKey}${element.key}` : element.key);
      const expanded = userExpanded !== undefined ? userExpanded : this.isFiltered();
      const collapsible = expanded
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
      const item = new vscode.TreeItem(element.label, collapsible);
      item.iconPath = new vscode.ThemeIcon("folder-library");
      // 统计含子目录:父目录上直接反映整棵子树的接口量与勾选情况
      const total = countFolderEndpoints(element);
      const state = folderSelectionState(element, (ep) => this.checked.has(this.checkedKey(ep)));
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
    item.description = ep.summary ?? "";
    item.tooltip = new vscode.MarkdownString(
      `**${ep.summary ?? ep.path}**\n\n\`${ep.method} ${ep.path}\`\n\n${ep.controller}.${ep.operationId}` +
        (ep.deprecated ? "\n\n⚠ 已废弃(@Deprecated)" : "")
    );
    item.checkboxState = this.checked.has(this.checkedKey(ep))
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
      const nodes: ApiTreeNode[] = [];
      // 多根模式:各项目组节点自带绑定展示,不再显示全局 banner(避免「一个 banner」误导)
      if (!this.folderScoped()) {
        const s = getSettings();
        nodes.push({
          kind: "banner",
          projectId: s.projectId,
          projectName: s.projectName || "",
          teamName: s.teamName || "",
        });
      }
      const stats = this.getFilterStats();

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
      return [...element.children.map((child) => toFolderNode(child, element.rootKey)), ...element.endpoints.map((endpoint) => ({ kind: "endpoint" as const, endpoint }))];
    }
    if (element.kind === "projectGroup") {
      // 组内接口已全部归入 children 目录节点(含「未分组」目录),只需展开子目录
      return element.children.map((child) => toFolderNode(child, element.rootKey));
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
    const visibleKeys = new Set(this.filteredEndpoints.map((e) => this.checkedKey(e)));
    const visible = allChecked.filter((e) => visibleKeys.has(this.checkedKey(e))).length;
    return { total: allChecked.length, visible, hidden: allChecked.length - visible };
  }

  /** 单个接口勾选变化(TreeView checkbox) */
  setChecked(ep: EndpointInfo, checked: boolean): void {
    const key = this.checkedKey(ep);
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
      const key = this.checkedKey(ep);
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
      this.checked.add(this.checkedKey(ep));
    }
    this.persistChecked();
    this.fireChanged();
    return targets.length;
  }

  /** 清空勾选(在过滤状态下只取消当前过滤出来的接口) */
  uncheckAll(): number {
    const targets = this.isFiltered() ? this.filteredEndpoints : (this.analysis?.endpoints ?? []);
    for (const ep of targets) {
      this.checked.delete(this.checkedKey(ep));
    }
    this.persistChecked();
    this.fireChanged();
    return targets.length;
  }

  /** 当前勾选的接口；visible 仅返回当前过滤结果中的勾选项。 */
  getCheckedEndpoints(scope: "all" | "visible" = "all"): EndpointInfo[] {
    const all = this.analysis?.endpoints ?? [];
    const checked = all.filter((e) => this.checked.has(this.checkedKey(e)));
    if (scope === "all" || !this.isFiltered()) {
      return checked;
    }
    const visibleKeys = new Set(this.filteredEndpoints.map((e) => this.checkedKey(e)));
    return checked.filter((e) => visibleKeys.has(this.checkedKey(e)));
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
