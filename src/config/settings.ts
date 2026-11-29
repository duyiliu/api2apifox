import * as vscode from "vscode";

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
  /** 可选:所有目录放到该父目录下(不存在则创建) */
  rootFolderName: string;
  /** 覆盖已存在接口时,是否按 x-apifox-folder 同步更新其目录(默认 true) */
  updateFolderOfChangedEndpoint: boolean;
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
  /** 额外的本地 Maven 仓库目录(自动发现 ~/.m2 之外再补充,如 D:/repository) */
  dependencyRepos: string[];
  /** 显式依赖 jar 路径(优先于仓库发现) */
  dependencyJars: string[];
  /** 依赖 jar 解析总数上限(默认 120;0 表示不做依赖解析) */
  maxDependencyJars: number;
  /** Apifox 请求失败后的重试次数(默认 2;0 表示完全关闭) */
  retryCount: number;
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
    include: cfg.get<string[]>("include", ["**/src/main/java/**/*.java"]),
    exclude: cfg.get<string[]>("exclude", ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"]),
    exportPath: cfg.get<string>("exportPath", "openapi.gen.json"),
    pageTypeStyle: cfg.get<"mybatis-plus" | "spring-data">("pageTypeStyle", "mybatis-plus"),
    folderNameSource: cfg.get<"tag" | "controller">("folderNameSource", "tag"),
    rootFolderName: cfg.get<string>("rootFolderName", ""),
    updateFolderOfChangedEndpoint: cfg.get<boolean>("updateFolderOfChangedEndpoint", true),
    schemaFolderId: cfg.get<number>("schemaFolderId", 0),
    schemaFolderName: cfg.get<string>("schemaFolderName", ""),
    helperProperties: cfg.get<boolean>("helperProperties.enabled", true),
    enumFieldDoc: cfg.get<boolean>("helperProperties.enumFieldDoc", false),
    securityDocMode: cfg.get<"description" | "extension">("securityDocMode", "description"),
    dependencyRepos: cfg.get<string[]>("dependencyRepos", []),
    dependencyJars: cfg.get<string[]>("dependencyJars", []),
    maxDependencyJars: cfg.get<number>("maxDependencyJars", 120),
    retryCount: cfg.get<number>("retryCount", 2),
    enableCodeLens: cfg.get<boolean>("enableCodeLens", true),
    baseUrl: cfg.get<string>("baseUrl", "http://localhost:8080"),
    openapiInfoVersion: cfg.get<string>("openapiInfoVersion", ""),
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
  const cfg = vscode.workspace.getConfiguration(
    "apifoxHelper",
    scopeFolder ? scopeFolder.uri : null
  );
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
