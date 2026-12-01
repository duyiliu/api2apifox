import * as vscode from "vscode";
import { normalizeAutoSyncMode } from "../core/autoSync";
import { DEFAULT_SCAN_EXCLUDE, DEFAULT_SCAN_INCLUDE } from "../core/deletionScope";

export interface ApifoxSettings {
  projectId: number;
  projectName?: string;
  teamName?: string;
  apiBaseUrl: string;
  endpointConflictBehavior: string;
  schemaConflictBehavior: string;
  include: string[];
  exclude: string[];
  exportPath: string;
  /** 简单名为 Page 的分页包装按哪个库展开 */
  pageTypeStyle: "mybatis-plus" | "spring-data";
  /** 接口目录命名来源:@Tag 还是 Controller 类名 */
  folderNameSource: "tag" | "controller";
  /**
   * 是否解析 Spring 6 声明式 HTTP 客户端(@HttpExchange + @GetExchange/...),默认关。
   * 它是出站调用契约而非服务端接口;开启后产出的接口目录带 client: 前缀与服务端 API 区分。
   */
  includeHttpExchange: boolean;
  /** 可选:所有目录放到该父目录下(不存在则创建) */
  rootFolderName: string;
  /** 覆盖已存在接口时,是否按 x-apifox-folder 同步更新其目录(默认 true) */
  updateFolderOfChangedEndpoint: boolean;
  /**
   * 是否让 Apifox 删除「已存在但本次导入数据里没有」的接口与数据模型(默认 false)。
   * 开启后同步变为镜像:同步前必须展示删除清单并显式确认。
   */
  deleteUnmatchedResources: boolean;
  /** 可选:数据模型导入到该目录(数字 ID,Apifox 已不支持按名查找) */
  schemaFolderId: number;
  /** @deprecated 已废弃:Apifox 下线了目录查询接口,请改用 schemaFolderId */
  schemaFolderName: string;
  /** 是否启用 .apifox-helper.properties(默认 true) */
  helperProperties: boolean;
  /** 枚举字段自动追加「(枚举类:X)」(默认 false,对应团队 groovy 规则意图) */
  enumFieldDoc: boolean;
  /** 鉴权注解输出方式:description(默认) 写进接口描述尾部;extension 写入 x-permission/x-roles */
  securityDocMode: "description" | "extension";
  /**
   * 同 method+path 条件路由(@GetMapping(params=.../headers=...))被 dedupe 丢弃时的文档化方式:
   * off(默认)仅告警;description 把条件写进保留端点描述;query 再把可解析条件提升为 required 参数。
   */
  conditionDocMode: "off" | "description" | "query";
  /** Java 文件保存后是否自动同步:off(默认)/ file(当前文件)/ checked(已勾选接口) */
  autoSync: "off" | "file" | "checked";
  /** 额外的本地 Maven 仓库目录(自动发现 ~/.m2 之外再补充,如 D:/repository) */
  dependencyRepos: string[];
  /** 显式依赖 jar 路径(优先于仓库发现) */
  dependencyJars: string[];
  /** 依赖 jar 解析总数上限(默认 120;0 表示不做依赖解析) */
  maxDependencyJars: number;
  /** 是否把工作区兄弟模块已构建的 target/classes 纳入类型索引(默认开启,undefined 视为开启,#42) */
  workspaceModules?: boolean;
  /** Apifox 请求失败后的重试次数(默认 2;0 表示完全关闭) */
  retryCount: number;
  /**
   * 是否维护本地同步基线(默认 true,Issue #9):记录上次成功同步的接口摘要,
   * 接口树标记「新增/已变更/未变化」,并支持「仅同步变更」命令。
   * 基线按 Apifox 项目与同步范围隔离,换项目互不污染;false 退回无基线旧行为。
   */
  syncBaseline: boolean;
  /** 是否在 Java Controller 方法上方显示 CodeLens「同步此接口」(默认 true) */
  enableCodeLens: boolean;
  /** 「复制为 cURL」生成命令时使用的基础 URL(缺省 http://localhost:8080) */
  baseUrl: string;
  /** OpenAPI info.version 显式值;空串表示未配置(回退 pom.xml <version> / 默认 1.0.0) */
  openapiInfoVersion: string;
}

/**
 * 读取扩展设置。scopeUri 传入工作区文件夹/文件 URI 时,projectId/projectName/teamName
 * 按「文件夹 → 工作区 → 用户」链解析(resource 作用域):多根工作区每个文件夹可绑定
 * 自己的 Apifox 项目,未按文件夹配置时回落到工作区级绑定(单根配置无需迁移)。
 */
export function getSettings(scopeUri?: vscode.Uri): ApifoxSettings {
  const cfg = vscode.workspace.getConfiguration("apifoxHelper", scopeUri ?? null);
  return {
    projectId: cfg.get<number>("projectId", 0),
    projectName: cfg.get<string>("projectName", ""),
    teamName: cfg.get<string>("teamName", ""),
    apiBaseUrl: cfg.get<string>("apiBaseUrl", "https://api.apifox.com"),
    endpointConflictBehavior: cfg.get<string>("endpointConflictBehavior", "OVERWRITE_EXISTING"),
    schemaConflictBehavior: cfg.get<string>("schemaConflictBehavior", "OVERWRITE_EXISTING"),
    // 默认值与删除传播的范围守卫同源:各自写一份会让「默认范围」的定义悄悄分叉
    include: cfg.get<string[]>("include", [...DEFAULT_SCAN_INCLUDE]),
    exclude: cfg.get<string[]>("exclude", [...DEFAULT_SCAN_EXCLUDE]),
    exportPath: cfg.get<string>("exportPath", "openapi.gen.json"),
    pageTypeStyle: cfg.get<"mybatis-plus" | "spring-data">("pageTypeStyle", "mybatis-plus"),
    folderNameSource: cfg.get<"tag" | "controller">("folderNameSource", "tag"),
    includeHttpExchange: cfg.get<boolean>("includeHttpExchange", false),
    rootFolderName: cfg.get<string>("rootFolderName", ""),
    updateFolderOfChangedEndpoint: cfg.get<boolean>("updateFolderOfChangedEndpoint", true),
    deleteUnmatchedResources: cfg.get<boolean>("deleteUnmatchedResources", false),
    schemaFolderId: cfg.get<number>("schemaFolderId", 0),
    schemaFolderName: cfg.get<string>("schemaFolderName", ""),
    helperProperties: cfg.get<boolean>("helperProperties.enabled", true),
    enumFieldDoc: cfg.get<boolean>("helperProperties.enumFieldDoc", false),
    securityDocMode: cfg.get<"description" | "extension">("securityDocMode", "description"),
    conditionDocMode: cfg.get<"off" | "description" | "query">("conditionDocMode", "off"),
    dependencyRepos: cfg.get<string[]>("dependencyRepos", []),
    dependencyJars: cfg.get<string[]>("dependencyJars", []),
    maxDependencyJars: cfg.get<number>("maxDependencyJars", 120),
    workspaceModules: cfg.get<boolean>("workspaceModules", true),
    retryCount: cfg.get<number>("retryCount", 2),
    syncBaseline: cfg.get<boolean>("syncBaseline", true),
    enableCodeLens: cfg.get<boolean>("enableCodeLens", true),
    baseUrl: cfg.get<string>("baseUrl", "http://localhost:8080"),
    openapiInfoVersion: cfg.get<string>("openapiInfoVersion", ""),
    autoSync: normalizeAutoSyncMode(cfg.get<string>("autoSync", "off")),
  };
}

/**
 * 写入项目绑定。scopeFolder 指定工作区文件夹时写入该文件夹级配置(多根工作区
 * 各文件夹独立绑定);否则保持旧行为:有工作区写工作区,无工作区写全局。
 */
export async function saveProjectId(
  projectId: number,
  projectName?: string,
  teamName?: string,
  scopeFolder?: vscode.WorkspaceFolder
): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  const cfg = vscode.workspace.getConfiguration("apifoxHelper", scopeFolder ? scopeFolder.uri : null);
  const target = scopeFolder && folders && folders.length > 1
    ? vscode.ConfigurationTarget.WorkspaceFolder
    : folders
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await cfg.update("projectId", projectId, target);
  if (projectName !== undefined) {
    await cfg.update("projectName", projectName, target);
  }
  if (teamName !== undefined) {
    await cfg.update("teamName", teamName, target);
  }
}
