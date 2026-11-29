import { AnalyzeOutput } from "../pipeline";
import { EndpointInfo } from "../java/model";
import type { BaselineDiff } from "./syncBaseline";

export type ConflictBehavior = "OVERWRITE_EXISTING" | "AUTO_MERGE" | "KEEP_EXISTING" | "CREATE_NEW";

export interface Diagnostic {
  level: "warning" | "error";
  code: string;
  message: string;
  file?: string;
  line?: number;
}

export interface ResolvedConfig {
  projectRoot: string;
  title: string;
  /**
   * OpenAPI info.version 显式配置值;undefined 表示未显式配置,
   * 此时由分析层回退读取项目根 pom.xml 的 <version>(剔除 -SNAPSHOT),
   * 再取不到则兜底 "1.0.0"。
   */
  openapiInfoVersion?: string;
  projectId: number;
  apiBaseUrl: string;
  endpointConflictBehavior: ConflictBehavior;
  schemaConflictBehavior: ConflictBehavior;
  include: string[];
  exclude: string[];
  exportPath: string;
  pageTypeStyle: "mybatis-plus" | "spring-data";
  folderNameSource: "tag" | "controller";
  rootFolderName: string;
  /** 覆盖已存在接口时,是否按 x-apifox-folder 同步更新其目录 */
  updateFolderOfChangedEndpoint: boolean;
  schemaFolderId: number;
  helperPropertiesEnabled: boolean;
  enumFieldDoc: boolean;
  /** 鉴权注解输出方式:description(默认) 写进接口描述尾部;extension 写入 x-permission/x-roles */
  securityDocMode: "description" | "extension";
  /**
   * 是否读取 application 配置并把 server.servlet.context-path / spring.mvc.servlet.path /
   * spring.webflux.base-path 拼到接口路径前。缺省视为开启;false 回到不读取配置的旧行为。
   */
  applySpringPathPrefix?: boolean;
  dependencyRepos: string[];
  dependencyJars: string[];
  /** 依赖 jar 解析总数上限(直接 + 传递依赖);0 表示不做依赖解析 */
  maxDependencyJars: number;
  timeoutMs: number;
  /**
   * Apifox 请求失败后的重试次数;默认 2,0 表示完全关闭。
   * 只对 429/502/503/504、导入接口的 403 互斥冲突与瞬时网络错误生效;
   * timeoutMs 仍只约束单次尝试,退避等待不计入。
   */
  retryCount: number;
  /**
   * 是否维护本地同步基线(默认 true):记录上次成功同步的 operation 摘要,
   * --dry-run 给出新增/已变更/未变化/源码已删除差异清单,增量同步据此裁剪导入包。
   */
  syncBaseline?: boolean;
  /**
   * 导入时是否清理 Apifox 侧未匹配资源(默认 false):仅在显式开启时生效,
   * 关闭时基线中已消失的接口只按「疑似过期」告警,不删除远端内容。
   */
  deleteUnmatchedResources?: boolean;
}

export type ConfigSource = "default" | `file:${string}` | `env:${string}` | "cli";

export interface ResolvedConfigResult {
  config: ResolvedConfig;
  sources: Record<keyof Omit<ResolvedConfig, "projectRoot">, ConfigSource>;
  configFile?: string;
  token?: string;
  tokenSource?: `env:${string}` | "cli";
  diagnostics: Diagnostic[];
}

export interface ProjectAnalysisResult extends AnalyzeOutput {
  projectRoot: string;
  scannedFiles: number;
  skippedFiles: number;
  diagnostics: Diagnostic[];
}

export interface EndpointSummary {
  method: string;
  path: string;
  summary?: string;
  folder: string;
  controller: string;
  file: string;
  line?: number;
  flavor: EndpointInfo["flavor"];
}

export interface SyncResult {
  dryRun: boolean;
  target: {
    projectId: number;
    apiBaseUrl: string;
  };
  scope: {
    type: "workspace" | "file" | "endpoint" | "selection";
    endpointCount: number;
  };
  counters: Record<string, number>;
  errors: { message?: string; code?: string }[];
  /** 与本地基线的差异清单;未启用/未提供基线存储时不出现 */
  baseline?: BaselineDiff;
}
