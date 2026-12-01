import * as vscode from "vscode";
import { getToken, setToken } from "../config/secret";
import { getSettings } from "../config/settings";
import { ApifoxClient } from "../apifox/client";
import { errorMessage, TOKEN_HELP_URL } from "../apifox/uploader";
import { getNonce } from "../ui/nonce";

export class SettingsPanel {
  public static currentPanel: SettingsPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private readonly _secrets: vscode.SecretStorage;
  private _disposables: vscode.Disposable[] = [];
  private readonly _onSettingsChanged?: () => void;
  /** 多根工作区下要写入的工作区文件夹(分组节点打开时指定) */
  private readonly _scopeFolder?: vscode.WorkspaceFolder;

  public static createOrShow(
    secrets: vscode.SecretStorage,
    onSettingsChanged?: () => void,
    scopeFolder?: vscode.WorkspaceFolder
  ): SettingsPanel {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (SettingsPanel.currentPanel) {
      SettingsPanel.currentPanel._panel.reveal(column);
      SettingsPanel.currentPanel._sendInitData();
      return SettingsPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "apifoxHelperSettings",
      "api2apifox 设置中心",
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    SettingsPanel.currentPanel = new SettingsPanel(panel, secrets, onSettingsChanged, scopeFolder);
    return SettingsPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    secrets: vscode.SecretStorage,
    onSettingsChanged?: () => void,
    scopeFolder?: vscode.WorkspaceFolder
  ) {
    this._panel = panel;
    this._secrets = secrets;
    this._onSettingsChanged = onSettingsChanged;
    this._scopeFolder = scopeFolder;

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    this._panel.webview.html = this._getHtmlForWebview(this._panel.webview);

    this._panel.webview.onDidReceiveMessage(
      (message) => this.handleMessage(message),
      null,
      this._disposables
    );
  }

  /** Webview 消息入口(公开以便 Extension Host smoke 直接驱动同一套逻辑) */
  public async handleMessage(message: {
    command?: string;
    token?: string;
    apiBaseUrl?: string;
    requestKey?: string;
    teamId?: number;
    data?: Parameters<SettingsPanel["_handleSave"]>[0];
  }): Promise<void> {
    switch (message.command) {
      case "ready":
        await this._sendInitData();
        break;
      case "testConnection":
        await this._handleTestConnection(message.token ?? "", message.apiBaseUrl ?? "", message.requestKey);
        break;
      case "fetchProjects":
        await this._handleFetchProjects(message.token ?? "", message.apiBaseUrl ?? "", message.teamId ?? 0);
        break;
      case "save":
        if (message.data) {
          await this._handleSave(message.data);
        }
        break;
      case "openHelp":
        await vscode.env.openExternal(vscode.Uri.parse(TOKEN_HELP_URL));
        break;
      case "openAdvancedSettings":
        await vscode.commands.executeCommand("workbench.action.openSettings", "apifoxHelper");
        break;
    }
  }

  private async _sendInitData(): Promise<void> {
    const settings = getSettings(this._scopeFolder?.uri);
    const token = (await getToken(this._secrets)) || "";
    this._panel.webview.postMessage({
      command: "init",
      data: {
        token,
        settings,
        scopeFolderName: this._scopeFolder?.name ?? "",
      },
    });
  }

  private async _handleTestConnection(token: string, apiBaseUrl: string, requestKey?: string): Promise<void> {
    const cleanedToken = (token || "").trim();
    const cleanedUrl = (apiBaseUrl || "https://api.apifox.com").trim().replace(/\/+$/, "");

    if (!cleanedToken) {
      this._panel.webview.postMessage({
        command: "testResult",
        ok: false,
        message: "请先输入 API 访问令牌 (Access Token)",
        requestKey,
      });
      return;
    }

    try {
      const client = new ApifoxClient(cleanedUrl, cleanedToken);
      const teams = await client.listTeams();
      this._panel.webview.postMessage({
        command: "testResult",
        ok: true,
        message: `连接成功！已获取到 ${teams.length} 个团队`,
        teams,
        requestKey,
      });
    } catch (err) {
      this._panel.webview.postMessage({
        command: "testResult",
        ok: false,
        message: errorMessage(err),
        requestKey,
      });
    }
  }

  private async _handleFetchProjects(token: string, apiBaseUrl: string, teamId: number): Promise<void> {
    const cleanedToken = (token || "").trim();
    const cleanedUrl = (apiBaseUrl || "https://api.apifox.com").trim().replace(/\/+$/, "");
    if (!cleanedToken || !teamId) {
      return;
    }
    try {
      const client = new ApifoxClient(cleanedUrl, cleanedToken);
      const projects = await client.listTeamProjects(teamId);
      this._panel.webview.postMessage({
        command: "projectsResult",
        ok: true,
        teamId,
        projects,
      });
    } catch (err) {
      this._panel.webview.postMessage({
        command: "projectsResult",
        ok: false,
        teamId,
        message: errorMessage(err),
      });
    }
  }

  private async _handleSave(formData: {
    token: string;
    apiBaseUrl: string;
    teamName: string;
    projectId: number;
    projectName: string;
    endpointConflictBehavior: string;
    schemaConflictBehavior: string;
    folderNameSource: "tag" | "controller";
    pageTypeStyle: "mybatis-plus" | "spring-data";
    rootFolderName: string;
    schemaFolderId: number;
    enumFieldDoc: boolean;
  }): Promise<void> {
    try {
      const cleanedToken = (formData.token || "").trim();
      const projectId = Number(formData.projectId) || 0;
      const cleanedBaseUrl = formData.apiBaseUrl?.trim() || "https://api.apifox.com";
      if (!cleanedToken) {
        throw new Error("请先填写并验证 Apifox API 访问令牌");
      }
      if (projectId <= 0) {
        throw new Error("请选择要绑定的 Apifox 项目");
      }
      let parsedBaseUrl: URL;
      try {
        parsedBaseUrl = new URL(cleanedBaseUrl);
      } catch {
        throw new Error("Apifox API 服务地址格式无效");
      }
      if (!/^https?:$/.test(parsedBaseUrl.protocol)) {
        throw new Error("Apifox API 服务地址必须使用 http 或 https");
      }

      // 1. 保存 Token
      await setToken(this._secrets, cleanedToken || undefined);

      // 2. 保存 VS Code 配置项
      const folders = vscode.workspace.workspaceFolders;
      // 多根下从项目组进入时:绑定三件套(resource 作用域)写到文件夹级,
      // 其余键仍是窗口级配置,写文件夹无效,统一写工作区/全局
      const folderScoped = this._scopeFolder && folders && folders.length > 1;
      const cfg = vscode.workspace.getConfiguration("apifoxHelper", null);
      const target = folders
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;

      await cfg.update("apiBaseUrl", cleanedBaseUrl.replace(/\/+$/, ""), target);
      if (folderScoped) {
        const folderCfg = vscode.workspace.getConfiguration("apifoxHelper", this._scopeFolder!.uri);
        await folderCfg.update("teamName", formData.teamName || "", vscode.ConfigurationTarget.WorkspaceFolder);
        await folderCfg.update("projectId", projectId, vscode.ConfigurationTarget.WorkspaceFolder);
        await folderCfg.update("projectName", formData.projectName || "", vscode.ConfigurationTarget.WorkspaceFolder);
      } else {
        await cfg.update("teamName", formData.teamName || "", target);
        await cfg.update("projectId", projectId, target);
        await cfg.update("projectName", formData.projectName || "", target);
      }
      await cfg.update("endpointConflictBehavior", formData.endpointConflictBehavior, target);
      await cfg.update("schemaConflictBehavior", formData.schemaConflictBehavior, target);
      await cfg.update("folderNameSource", formData.folderNameSource, target);
      await cfg.update("pageTypeStyle", formData.pageTypeStyle, target);
      await cfg.update("rootFolderName", formData.rootFolderName?.trim() || "", target);
      await cfg.update("schemaFolderId", Number(formData.schemaFolderId) || 0, target);
      await cfg.update("helperProperties.enumFieldDoc", Boolean(formData.enumFieldDoc), target);

      this._panel.webview.postMessage({
        command: "saveResult",
        ok: true,
        message: "设置已成功保存并生效！",
      });

      vscode.window.showInformationMessage("api2apifox 配置已成功保存！");
      this._onSettingsChanged?.();
    } catch (err) {
      this._panel.webview.postMessage({
        command: "saveResult",
        ok: false,
        message: `保存失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  public dispose(): void {
    SettingsPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) {
        x.dispose();
      }
    }
  }

  private _getHtmlForWebview(webview: vscode.Webview): string {
    // 每次渲染生成随机 nonce,内联 <script> 携带后方可执行(替代宽松的 'unsafe-inline')
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
  <title>api2apifox 设置中心</title>
  <style>
    :root {
      --card-bg: var(--vscode-editor-background);
      --border-color: var(--vscode-widget-border, var(--vscode-sideBar-border, rgba(255, 255, 255, 0.1)));
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, rgba(255, 255, 255, 0.15));
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.08));
      --btn-sec-fg: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
      --btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(255, 255, 255, 0.15));
      --success-bg: rgba(73, 179, 107, 0.15);
      --success-border: #49b36b;
      --error-bg: rgba(241, 76, 76, 0.15);
      --error-border: #f14c4c;
      --info-bg: rgba(55, 148, 255, 0.12);
      --info-border: var(--vscode-focusBorder, #3794ff);
      --info-color: var(--vscode-descriptionForeground);
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      background-color: var(--vscode-editor-background);
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      line-height: 1.6;
      padding: 24px 32px 60px 32px;
      max-width: 860px;
      margin: 0 auto;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--border-color);
      padding-bottom: 18px;
      margin-bottom: 24px;
    }
    .header-title {
      font-size: 18px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .header-tag {
      font-size: 11px;
      background: var(--btn-sec-bg);
      border: 1px solid var(--border-color);
      border-radius: 4px;
      padding: 2px 8px;
      color: var(--info-color);
    }
    .section {
      background: var(--card-bg);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 20px 24px;
      margin-bottom: 20px;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
    }
    .section-title {
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 16px;
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--vscode-foreground);
    }
    .form-group {
      margin-bottom: 18px;
    }
    .form-group:last-child {
      margin-bottom: 0;
    }
    .form-label {
      display: block;
      font-weight: 500;
      margin-bottom: 6px;
      color: var(--vscode-foreground);
    }
    .form-desc {
      font-size: 12px;
      color: var(--info-color);
      margin-top: 4px;
    }
    .input-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    input[type="text"], input[type="password"], input[type="number"], select {
      width: 100%;
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 7px 10px;
      font-size: 13px;
      outline: none;
      transition: border-color 0.2s;
    }
    input:focus, select:focus {
      border-color: var(--vscode-focusBorder);
    }
    input:focus-visible, select:focus-visible, button:focus-visible, summary:focus-visible, .link:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 14px;
      font-size: 13px;
      font-weight: 500;
      border-radius: 4px;
      cursor: pointer;
      border: none;
      background: var(--btn-bg);
      color: var(--btn-fg);
      white-space: nowrap;
      transition: background-color 0.2s, opacity 0.2s;
    }
    .btn:hover:not(:disabled) {
      background: var(--btn-hover);
    }
    .btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .btn-secondary {
      background: var(--btn-sec-bg);
      color: var(--btn-sec-fg);
      border: 1px solid var(--border-color);
    }
    .btn-secondary:hover:not(:disabled) {
      background: var(--btn-sec-hover);
    }
    .btn-icon {
      padding: 7px 10px;
    }
    .status-box {
      margin-top: 12px;
      padding: 10px 14px;
      border-radius: 6px;
      font-size: 12px;
      display: none;
      align-items: center;
      gap: 8px;
    }
    .status-box.show {
      display: flex;
    }
    .status-success {
      background: var(--success-bg);
      border: 1px solid var(--success-border);
      color: var(--vscode-foreground);
    }
    .status-error {
      background: var(--error-bg);
      border: 1px solid var(--error-border);
      color: var(--vscode-foreground);
    }
    .status-info, .status-loading {
      background: var(--info-bg);
      border: 1px solid var(--info-border);
      color: var(--vscode-foreground);
    }
    .grid-2 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }
    details.section {
      padding: 0;
    }
    details.section > summary {
      list-style: none;
      cursor: pointer;
      padding: 18px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    details.section > summary::-webkit-details-marker {
      display: none;
    }
    details.section > summary::after {
      content: '展开';
      color: var(--info-color);
      font-size: 12px;
      font-weight: 400;
    }
    details.section[open] > summary {
      border-bottom: 1px solid var(--border-color);
    }
    details.section[open] > summary::after {
      content: '收起';
    }
    .advanced-content {
      padding: 20px 24px;
    }
    .advanced-summary {
      color: var(--info-color);
      font-size: 12px;
      font-weight: 400;
      margin-left: auto;
    }
    .link {
      color: var(--vscode-textLink-foreground);
      text-decoration: none;
      cursor: pointer;
    }
    .link:hover {
      text-decoration: underline;
    }
    .footer-bar {
      position: sticky;
      bottom: 0;
      background: var(--card-bg);
      border-top: 1px solid var(--border-color);
      padding: 16px 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 24px;
      z-index: 10;
    }
    .footer-left, .footer-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .footer-left { gap: 14px; min-width: 0; }
    .dirty-indicator {
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      white-space: nowrap;
    }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      margin-top: 6px;
    }
    .checkbox-row input {
      cursor: pointer;
    }
    .spinner {
      display: inline-block;
      width: 14px;
      height: 14px;
      border: 2px solid rgba(255,255,255,0.3);
      border-radius: 50%;
      border-top-color: #fff;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    @media (max-width: 680px) {
      body { padding: 16px 16px 40px; }
      .header { align-items: flex-start; flex-direction: column; gap: 12px; }
      .header-title { flex-wrap: wrap; }
      .section { padding: 16px; }
      .grid-2 { grid-template-columns: 1fr; gap: 0; }
      .input-row { flex-wrap: wrap; }
      .input-row input, .input-row select { flex: 1 1 240px; }
      details.section { padding: 0; }
      details.section > summary { padding: 16px; flex-wrap: wrap; }
      .advanced-content { padding: 16px; }
      .advanced-summary { flex-basis: 100%; margin-left: 0; }
      .footer-bar { align-items: stretch; flex-direction: column; gap: 12px; }
      .footer-left { align-items: flex-start; flex-direction: column; gap: 6px; }
      .footer-actions { width: 100%; }
      .footer-actions .btn { flex: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { scroll-behavior: auto !important; transition: none !important; }
      .spinner { animation: none; }
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-title">
      <span>🚀 api2apifox 配置中心</span>
      <span class="header-tag">Spring Boot ⇄ Apifox</span>
    </div>
    <button type="button" class="btn btn-secondary" id="btnHelp">查看 Token 帮助</button>
  </div>

  <!-- 账号与网络服务 -->
  <div class="section">
    <div class="section-title">🔑 账号凭据与 API 网关</div>
    
    <div class="form-group">
      <label class="form-label" for="inputToken">API 访问令牌</label>
      <div class="input-row">
        <input type="password" id="inputToken" placeholder="粘贴 APS-xxxxxxxxxxxx" autocomplete="off" />
        <button type="button" class="btn btn-secondary btn-icon" id="btnToggleToken" title="显示访问令牌" aria-label="显示访问令牌">👁</button>
        <button type="button" class="btn btn-secondary" id="btnPasteToken">粘贴</button>
      </div>
      <div class="form-desc">
        在 Apifox 客户端「头像 → 账号设置 → API 访问令牌」中生成（建议设置较长有效期）。
      </div>
    </div>

    <div class="form-group">
      <label class="form-label" for="inputBaseUrl">Apifox API 服务地址</label>
      <div class="input-row">
        <input type="text" id="inputBaseUrl" value="https://api.apifox.com" placeholder="https://api.apifox.com" />
        <button type="button" class="btn btn-secondary" id="btnResetBaseUrl">恢复默认公网</button>
      </div>
      <div class="form-desc">默认公网为 <code>https://api.apifox.com</code>；企业私有化部署请填写私有云 API 网关地址。</div>
    </div>

    <div style="margin-top: 14px;">
      <button type="button" class="btn btn-secondary" id="btnTestConn">测试连接</button>
    </div>

    <div class="status-box" id="testStatusBox" role="status" aria-live="polite">
      <span id="testStatusIcon"></span>
      <span id="testStatusMsg"></span>
    </div>
  </div>

  <!-- 团队与项目绑定 -->
  <div class="section">
    <div class="section-title">📦 绑定 Apifox 团队与项目</div>
    
    <div class="grid-2">
      <div class="form-group">
        <label class="form-label" for="selectTeam">所属团队</label>
        <div class="input-row">
          <select id="selectTeam">
            <option value="">-- 请先点击测试连接或选择团队 --</option>
          </select>
          <button type="button" class="btn btn-secondary btn-icon" id="btnRefreshTeams" title="刷新团队列表" aria-label="刷新团队列表">↻</button>
        </div>
      </div>

      <div class="form-group">
        <label class="form-label" for="selectProject">绑定项目</label>
        <select id="selectProject">
          <option value="0">-- 请先选择团队 --</option>
        </select>
      </div>
    </div>
    <div class="form-desc" id="currentBindingDesc">当前未选择项目</div>
  </div>

  <!-- 同步策略与规则 -->
  <details class="section advanced-section" id="advancedSection">
    <summary>
      <span class="section-title" style="margin-bottom: 0;">同步策略与解析偏好</span>
      <span class="advanced-summary" id="advancedSummary">覆盖已有内容 · 按注解目录</span>
    </summary>
    <div class="advanced-content">

    <div class="grid-2">
      <div class="form-group">
        <label class="form-label" for="selectEndpointConflict">接口冲突策略</label>
        <select id="selectEndpointConflict">
          <option value="OVERWRITE_EXISTING">覆盖已有接口 (推荐)</option>
          <option value="AUTO_MERGE">自动合并</option>
          <option value="KEEP_EXISTING">保留现有 (跳过已存在)</option>
          <option value="CREATE_NEW">创建新接口</option>
        </select>
      </div>

      <div class="form-group">
        <label class="form-label" for="selectSchemaConflict">数据模型冲突策略</label>
        <select id="selectSchemaConflict">
          <option value="OVERWRITE_EXISTING">覆盖已有数据模型 (推荐)</option>
          <option value="AUTO_MERGE">自动合并</option>
          <option value="KEEP_EXISTING">保留现有 (跳过已存在)</option>
          <option value="CREATE_NEW">创建新数据模型</option>
        </select>
      </div>
    </div>

    <div class="grid-2" style="margin-top: 14px;">
      <div class="form-group">
        <label class="form-label" for="selectFolderSource">接口目录命名依据</label>
        <select id="selectFolderSource">
          <option value="tag">优先使用 @Tag / @Api 注解名称</option>
          <option value="controller">使用 Controller 类名</option>
        </select>
      </div>

      <div class="form-group">
        <label class="form-label" for="selectPageStyle">分页模型格式</label>
        <select id="selectPageStyle">
          <option value="mybatis-plus">MyBatis-Plus (records, total, size, current)</option>
          <option value="spring-data">Spring Data (content, totalElements, size)</option>
        </select>
      </div>
    </div>

    <div class="grid-2" style="margin-top: 14px;">
      <div class="form-group">
        <label class="form-label" for="inputRootFolder">接口全局父目录（可选）</label>
        <input type="text" id="inputRootFolder" placeholder="例如：儿童青少年健康 / 儿保模块（留空则不加父目录）" />
      </div>

      <div class="form-group">
        <label class="form-label" for="inputSchemaFolderId">数据模型目标目录 ID（可选）</label>
        <input type="number" id="inputSchemaFolderId" placeholder="可在 Apifox 客户端目录右键复制数字 ID" />
      </div>
    </div>

    <div class="form-group" style="margin-top: 14px;">
      <label class="checkbox-row">
        <input type="checkbox" id="checkEnumDoc" />
        <span>自动在枚举字段描述后追加「(枚举类: 类名)」</span>
      </label>
    </div>
    </div>
  </details>

  <!-- 底部固定保存栏 -->
  <div class="footer-bar">
    <div class="footer-left">
      <div id="saveFeedback" role="status" aria-live="polite" style="font-size: 13px; font-weight: 500;"></div>
      <span class="dirty-indicator" id="dirtyIndicator" hidden>● 有未保存的更改</span>
      <button type="button" class="link" id="btnAdvancedSettings" style="font-size: 12px; white-space: nowrap; border: 0; background: transparent; padding: 0;">打开完整高级设置…</button>
    </div>
    <div class="footer-actions">
      <button type="button" class="btn btn-secondary" id="btnRestoreDefaults">重置默认策略</button>
      <button type="button" class="btn" id="btnSave" disabled>保存配置</button>
    </div>
  </div>

  <script nonce="${nonce}">
    // 本段 JS 位于 TS 模板字面量内:正则里的反斜杠必须写成 \\,单写 \\/ 会被模板吞成 // 而变成注释
    const vscode = acquireVsCodeApi();

    // 状态与缓存
    let teamsCache = [];
    let projectsCache = new Map(); // teamId -> projects[]
    let currentConfig = null;
    let verifiedConnectionKey = '';
    let initialConnectionKey = '';

    // DOM 元素
    const inputToken = document.getElementById('inputToken');
    const btnToggleToken = document.getElementById('btnToggleToken');
    const btnPasteToken = document.getElementById('btnPasteToken');
    const inputBaseUrl = document.getElementById('inputBaseUrl');
    const btnResetBaseUrl = document.getElementById('btnResetBaseUrl');
    const btnTestConn = document.getElementById('btnTestConn');
    const testStatusBox = document.getElementById('testStatusBox');
    const testStatusIcon = document.getElementById('testStatusIcon');
    const testStatusMsg = document.getElementById('testStatusMsg');
    const selectTeam = document.getElementById('selectTeam');
    const btnRefreshTeams = document.getElementById('btnRefreshTeams');
    const selectProject = document.getElementById('selectProject');
    const currentBindingDesc = document.getElementById('currentBindingDesc');
    const selectEndpointConflict = document.getElementById('selectEndpointConflict');
    const selectSchemaConflict = document.getElementById('selectSchemaConflict');
    const selectFolderSource = document.getElementById('selectFolderSource');
    const selectPageStyle = document.getElementById('selectPageStyle');
    const inputRootFolder = document.getElementById('inputRootFolder');
    const inputSchemaFolderId = document.getElementById('inputSchemaFolderId');
    const checkEnumDoc = document.getElementById('checkEnumDoc');
    const btnSave = document.getElementById('btnSave');
    const btnRestoreDefaults = document.getElementById('btnRestoreDefaults');
    const btnHelp = document.getElementById('btnHelp');
    const btnAdvancedSettings = document.getElementById('btnAdvancedSettings');
    const saveFeedback = document.getElementById('saveFeedback');
    const dirtyIndicator = document.getElementById('dirtyIndicator');
    const advancedSummary = document.getElementById('advancedSummary');
    let savedSignature = '';
    let savePending = false;

    function formSignature() {
      return JSON.stringify({
        token: inputToken.value.trim(),
        apiBaseUrl: inputBaseUrl.value.trim().replace(/\\/+$/, ''),
        projectId: Number(selectProject.value) || 0,
        endpointConflictBehavior: selectEndpointConflict.value,
        schemaConflictBehavior: selectSchemaConflict.value,
        folderNameSource: selectFolderSource.value,
        pageTypeStyle: selectPageStyle.value,
        rootFolderName: inputRootFolder.value.trim(),
        schemaFolderId: Number(inputSchemaFolderId.value) || 0,
        enumFieldDoc: checkEnumDoc.checked,
      });
    }

    function updateAdvancedSummary() {
      const conflict = selectEndpointConflict.selectedOptions[0]?.textContent?.replace(/ \(推荐\)$/, '') || '默认冲突策略';
      const folder = selectFolderSource.value === 'controller' ? '按 Controller 建目录' : '按注解建目录';
      advancedSummary.textContent = conflict + ' · ' + folder;
    }

    function updateDirtyState() {
      const dirty = Boolean(savedSignature) && formSignature() !== savedSignature;
      dirtyIndicator.hidden = !dirty;
      btnSave.disabled = savePending || !dirty;
      updateAdvancedSummary();
    }

    document.addEventListener('input', (event) => {
      if (event.isTrusted) { updateDirtyState(); }
    });
    document.addEventListener('change', (event) => {
      if (event.isTrusted) { updateDirtyState(); }
    });

    // 密码显隐
    btnToggleToken.addEventListener('click', () => {
      if (inputToken.type === 'password') {
        inputToken.type = 'text';
        btnToggleToken.textContent = '🔒';
        btnToggleToken.title = '隐藏访问令牌';
        btnToggleToken.setAttribute('aria-label', '隐藏访问令牌');
      } else {
        inputToken.type = 'password';
        btnToggleToken.textContent = '👁';
        btnToggleToken.title = '显示访问令牌';
        btnToggleToken.setAttribute('aria-label', '显示访问令牌');
      }
    });

    // 粘贴
    btnPasteToken.addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (text) {
          inputToken.value = text.trim();
          showStatus('testStatusBox', 'info', '已从剪贴板粘贴令牌');
          invalidateConnection();
          updateDirtyState();
        }
      } catch {
        inputToken.focus();
      }
    });

    // 重置 BaseUrl
    btnResetBaseUrl.addEventListener('click', () => {
      inputBaseUrl.value = 'https://api.apifox.com';
      invalidateConnection();
      updateDirtyState();
      updateDirtyState();
    });

    inputToken.addEventListener('input', invalidateConnection);
    inputBaseUrl.addEventListener('input', invalidateConnection);

    // 查看帮助
    btnHelp.addEventListener('click', () => {
      vscode.postMessage({ command: 'openHelp' });
    });

    // 完整高级设置(原生设置页)
    btnAdvancedSettings.addEventListener('click', () => {
      vscode.postMessage({ command: 'openAdvancedSettings' });
    });

    // 测试连接
    btnTestConn.addEventListener('click', () => {
      const token = inputToken.value.trim();
      const baseUrl = inputBaseUrl.value.trim();
      if (!token) {
        showStatus('testStatusBox', 'error', '请先填写 API 访问令牌');
        inputToken.focus();
        return;
      }
      setLoading(btnTestConn, true, '正在连接 Apifox...');
      showStatus('testStatusBox', 'loading', '正在连接 Apifox 开放 API...');
      projectsCache.clear();
      const requestKey = connectionKey();
      vscode.postMessage({
        command: 'testConnection',
        token,
        apiBaseUrl: baseUrl,
        requestKey,
      });
    });

    btnRefreshTeams.addEventListener('click', () => {
      btnTestConn.click();
    });

    // 团队选择变化 -> 拉取项目
    selectTeam.addEventListener('change', () => {
      const teamId = Number(selectTeam.value);
      if (!teamId) {
        selectProject.innerHTML = '<option value="0">-- 请先选择团队 --</option>';
        updateBindingDesc();
        return;
      }
      const cached = projectsCache.get(teamId);
      if (cached) {
        populateProjects(cached);
      } else {
        selectProject.innerHTML = '<option value="0">正在加载项目列表...</option>';
        vscode.postMessage({
          command: 'fetchProjects',
          token: inputToken.value.trim(),
          apiBaseUrl: inputBaseUrl.value.trim(),
          teamId,
        });
      }
      updateBindingDesc();
    });

    selectProject.addEventListener('change', () => {
      updateBindingDesc();
    });

    function updateBindingDesc() {
      const teamOpt = selectTeam.selectedOptions[0];
      const projOpt = selectProject.selectedOptions[0];
      // 选项文本自带「(ID: n)」后缀,这里剥掉后另附 ID,避免「儿童保健 (ID: 77)（ID: 77）」这类重复
      const teamName = teamOpt && teamOpt.value ? teamOpt.textContent.replace(/ \\(ID: \\d+\\)$/, '') : '';
      const projId = Number(selectProject.value) || 0;
      const projName = projOpt && projId > 0 ? projOpt.textContent.replace(/ \\(ID: \\d+\\)$/, '') : '';

      if (projId > 0) {
        const prefix = document.createTextNode('当前已选：');
        const strong = document.createElement('strong');
        strong.textContent = projName;
        const suffix = document.createTextNode('（ID: ' + projId + '） · 所属团队：' + teamName);
        currentBindingDesc.replaceChildren(prefix, strong, suffix);
      } else {
        currentBindingDesc.textContent = '当前未选择有效项目';
      }
    }

    function populateTeams(teams, selectedTeamName) {
      teamsCache = teams;
      selectTeam.innerHTML = '<option value="">-- 请选择团队 --</option>';
      let foundIndex = -1;
      teams.forEach((t, i) => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.name + ' (ID: ' + t.id + ')';
        if (selectedTeamName && t.name === selectedTeamName) {
          foundIndex = i;
          opt.selected = true;
        }
        selectTeam.appendChild(opt);
      });
      if (foundIndex >= 0) {
        selectTeam.dispatchEvent(new Event('change'));
      }
    }

    function populateProjects(projects, preselectedProjectId) {
      const teamId = Number(selectTeam.value);
      if (teamId) {
        projectsCache.set(teamId, projects);
      }
      selectProject.innerHTML = '<option value="0">-- 请选择项目 --</option>';
      projects.forEach((p) => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name + ' (ID: ' + p.id + ')';
        if (preselectedProjectId && p.id === preselectedProjectId) {
          opt.selected = true;
        }
        selectProject.appendChild(opt);
      });
      updateBindingDesc();
      updateDirtyState();
    }

    function connectionKey() {
      return inputToken.value.trim() + '\\n' + inputBaseUrl.value.trim().replace(/\\/+$/, '');
    }

    function invalidateConnection() {
      if (verifiedConnectionKey && verifiedConnectionKey !== connectionKey()) {
        verifiedConnectionKey = '';
      }
      projectsCache.clear();
      showStatus('testStatusBox', 'info', '令牌或 API 地址已修改，请重新测试连接');
    }

    function showSaveError(message, element) {
      saveFeedback.style.color = '#f14c4c';
      saveFeedback.textContent = '❌ ' + message;
      if (element) {
        element.focus();
      }
    }

    // 保存
    btnSave.addEventListener('click', () => {
      if (!inputToken.value.trim()) {
        showSaveError('请先填写 API 访问令牌', inputToken);
        return;
      }
      if (verifiedConnectionKey !== connectionKey() && connectionKey() !== initialConnectionKey) {
        showSaveError('令牌或 API 地址已修改，请先测试连接', btnTestConn);
        return;
      }
      const teamOpt = selectTeam.selectedOptions[0];
      const projOpt = selectProject.selectedOptions[0];
      const teamName = teamOpt && teamOpt.value ? teamOpt.textContent.replace(/ \\(ID: \\d+\\)$/, '') : (currentConfig?.settings?.teamName || '');
      const projectId = Number(selectProject.value) || 0;
      if (projectId <= 0) {
        showSaveError('请选择要绑定的 Apifox 项目', selectProject);
        return;
      }
      let projectName = '';
      if (projOpt && projectId > 0) {
        projectName = projOpt.textContent.replace(/ \\(ID: \\d+\\)$/, '');
      } else if (currentConfig?.settings?.projectId === projectId) {
        projectName = currentConfig.settings.projectName || '';
      }

      const formData = {
        token: inputToken.value.trim(),
        apiBaseUrl: inputBaseUrl.value.trim(),
        teamName,
        projectId,
        projectName,
        endpointConflictBehavior: selectEndpointConflict.value,
        schemaConflictBehavior: selectSchemaConflict.value,
        folderNameSource: selectFolderSource.value,
        pageTypeStyle: selectPageStyle.value,
        rootFolderName: inputRootFolder.value.trim(),
        schemaFolderId: Number(inputSchemaFolderId.value) || 0,
        enumFieldDoc: checkEnumDoc.checked,
      };

      // 同步到本地缓存,便于保存后自动验证时按新选择预选团队/项目
      if (currentConfig) {
        currentConfig.settings = { ...currentConfig.settings, teamName, projectName, projectId };
      }

      savePending = true;
      setLoading(btnSave, true, '正在保存...');
      vscode.postMessage({ command: 'save', data: formData });
    });

    btnRestoreDefaults.addEventListener('click', () => {
      selectEndpointConflict.value = 'OVERWRITE_EXISTING';
      selectSchemaConflict.value = 'OVERWRITE_EXISTING';
      selectFolderSource.value = 'tag';
      selectPageStyle.value = 'mybatis-plus';
      inputRootFolder.value = '';
      inputSchemaFolderId.value = '';
      checkEnumDoc.checked = false;
      saveFeedback.style.color = 'var(--info-color)';
      saveFeedback.textContent = '策略选项已重置为默认值，点击「保存配置」后生效。';
      updateDirtyState();
    });

    function showStatus(boxId, type, msg) {
      const box = document.getElementById(boxId);
      const classByType = {
        error: 'status-error',
        success: 'status-success',
        loading: 'status-loading',
        info: 'status-info',
      };
      const iconByType = { error: '❌', success: '✅', loading: '⏳', info: 'ℹ️' };
      box.className = 'status-box show ' + (classByType[type] || 'status-info');
      box.setAttribute('role', type === 'error' ? 'alert' : 'status');
      testStatusIcon.textContent = iconByType[type] || 'ℹ️';
      testStatusMsg.textContent = msg;
    }

    function setLoading(btn, loading, text) {
      btn.disabled = loading;
      if (loading) {
        btn.innerHTML = '<span class="spinner"></span> ' + text;
      } else {
        btn.textContent = text;
      }
    }

    // 接收 Extension 消息
    window.addEventListener('message', (event) => {
      const msg = event.data;
      switch (msg.command) {
        case 'init': {
          currentConfig = msg.data;
          const s = msg.data.settings || {};
          inputToken.value = msg.data.token || '';
          inputBaseUrl.value = s.apiBaseUrl || 'https://api.apifox.com';
          initialConnectionKey = connectionKey();
          selectEndpointConflict.value = s.endpointConflictBehavior || 'OVERWRITE_EXISTING';
          selectSchemaConflict.value = s.schemaConflictBehavior || 'OVERWRITE_EXISTING';
          selectFolderSource.value = s.folderNameSource || 'tag';
          selectPageStyle.value = s.pageTypeStyle || 'mybatis-plus';
          inputRootFolder.value = s.rootFolderName || '';
          inputSchemaFolderId.value = s.schemaFolderId || '';
          checkEnumDoc.checked = Boolean(s.enumFieldDoc);

          if (s.teamName || s.projectId) {
            const teamOption = document.createElement('option');
            teamOption.value = 'temp';
            teamOption.selected = true;
            teamOption.textContent = s.teamName || '已选团队';
            selectTeam.replaceChildren(teamOption);
            const projectOption = document.createElement('option');
            projectOption.value = String(s.projectId || 0);
            projectOption.selected = true;
            projectOption.textContent = (s.projectName || ('项目 ' + s.projectId)) + (s.projectId ? ' (ID: ' + s.projectId + ')' : '');
            selectProject.replaceChildren(projectOption);
            updateBindingDesc();
          }

          savedSignature = formSignature();
          updateDirtyState();

          // 如果已有 Token，自动静默测试连接并拉取团队
          if (msg.data.token) {
            setLoading(btnTestConn, true, '正在验证现有连接...');
            showStatus('testStatusBox', 'loading', '正在验证现有 Apifox 连接...');
            const requestKey = connectionKey();
            vscode.postMessage({
              command: 'testConnection',
              token: msg.data.token,
              apiBaseUrl: s.apiBaseUrl || 'https://api.apifox.com',
              requestKey,
            });
          }
          break;
        }
        case 'testResult': {
          setLoading(btnTestConn, false, '测试连接');
          if (msg.requestKey && msg.requestKey !== connectionKey()) {
            showStatus('testStatusBox', 'info', '输入内容已变化，请重新测试连接');
            break;
          }
          if (msg.ok) {
            verifiedConnectionKey = msg.requestKey || connectionKey();
            showStatus('testStatusBox', 'success', msg.message);
            if (msg.teams && msg.teams.length) {
              populateTeams(msg.teams, currentConfig?.settings?.teamName);
            }
          } else {
            verifiedConnectionKey = '';
            teamsCache = [];
            projectsCache.clear();
            showStatus('testStatusBox', 'error', '连接失败: ' + msg.message);
          }
          break;
        }
        case 'projectsResult': {
          if (msg.ok) {
            populateProjects(msg.projects, currentConfig?.settings?.projectId);
          } else {
            const errorOption = document.createElement('option');
            errorOption.value = '0';
            errorOption.textContent = '加载项目失败：' + msg.message;
            selectProject.replaceChildren(errorOption);
            updateBindingDesc();
            updateDirtyState();
          }
          break;
        }
        case 'saveResult': {
          savePending = false;
          setLoading(btnSave, false, '保存配置');
          if (msg.ok) {
            saveFeedback.style.color = '#49b36b';
            saveFeedback.textContent = '✅ ' + msg.message;
            initialConnectionKey = connectionKey();
            savedSignature = formSignature();
            updateDirtyState();
            setTimeout(() => { saveFeedback.textContent = ''; }, 4000);
            // 令牌非空时保存后自动验证连接,并刷新团队/项目下拉(按新绑定预选)
            if (inputToken.value.trim()) {
              setLoading(btnTestConn, true, '正在验证已保存连接...');
              showStatus('testStatusBox', 'loading', '已保存，正在自动验证连接...');
              vscode.postMessage({
                command: 'testConnection',
                token: inputToken.value.trim(),
                apiBaseUrl: inputBaseUrl.value.trim(),
                requestKey: connectionKey(),
              });
            }
          } else {
            saveFeedback.style.color = '#f14c4c';
            saveFeedback.textContent = '❌ ' + msg.message;
            updateDirtyState();
          }
          break;
        }
      }
    });

    // 页面就绪
    vscode.postMessage({ command: 'ready' });
  </script>
</body>
</html>`;
  }
}
