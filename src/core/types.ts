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
  /**
   * 是否让 Apifox 删除「项目中已存在、但本次导入的 spec 里不存在」的接口与数据模型
   * (对应 import-openapi 的 deleteUnmatchedResources)。
   * 默认 false:只增改不删除;开启后同步变为镜像,必须先看删除预览再确认。
   */
  deleteUnmatchedResources: boolean;
  schemaFolderId: number;
  helperPropertiesEnabled: boolean;
  enumFieldDoc: boolean;
  /** 鉴权注解输出方式:description(默认) 写进接口描述尾部;extension 写入 x-permission/x-roles */
  securityDocMode: "description" | "extension";
  /**
   * 同 method+path 条件路由(params/headers)被 dedupe 丢弃时的文档化方式:
   * off(默认)仅告警;description 把条件写进保留端点描述;query 再把可解析条件提升为 required 参数。
   * 可选:测试/外部调用方的 config 字面量未提供时按 off 处理。
   */
  conditionDocMode?: "off" | "description" | "query";
  /**
  /**
   * 是否读取 application 配置并把 server.servlet.context-path / spring.mvc.servlet.path /
   * spring.webflux.base-path 拼到接口路径前。缺省视为开启;false 回到不读取配置的旧行为。
   */
  applySpringPathPrefix?: boolean;
  /** 是否解析 Spring 6 声明式 HTTP 客户端(@HttpExchange + @GetExchange/...),默认关。 */
  includeHttpExchange?: boolean;
  dependencyRepos: string[];
  dependencyJars: string[];
  /** 依赖 jar 解析总数上限(直接 + 传递依赖);0 表示不做依赖解析 */
  maxDependencyJars: number;
  /**
   * 跨运行解析缓存目录(Issue #47):源码 CST 与 jar ClassInfo 的磁盘缓存。
   * undefined 表示按项目根 hash 隔离到 os.tmpdir()/api2apifox-cache/ 下;
   * 相对路径按项目根解析。想加速 CI 时可固定目录并在流水线间复用。
   */
  cacheDir?: string;
  /**
   * 跨运行解析缓存总开关(默认开启);false 完全退化为每次全量解析。
   * 缓存命中产物与全量解析同构,只影响耗时不影响结果。
   */
  cacheEnabled?: boolean;
  /**
   * 是否把工作区内兄弟模块已构建的 target/classes 纳入类型索引(Issue #42)。
   * 默认开启(undefined 视为开启);超大仓库可关闭。缺失/过期目录给出告警,不阻断。
   */
  workspaceModules?: boolean;
  timeoutMs: number;
  /**
   * Apifox 请求失败后的重试次数;默认 2,0 表示完全关闭。
   * 只对 429/502/503/504、导入接口的 403 互斥冲突与瞬时网络错误生效;
   * timeoutMs 仍只约束单次尝试,退避等待不计入。
   */
  retryCount: number;
  /**
   * 是否维护本地同步基线(Issue #9,默认开启):记录上次成功同步的 operation 摘要,
   * --dry-run 给出新增/已变更/未变化/源码已删除差异清单,「仅同步变更」据此裁剪导入包。
   * false 退回无基线旧行为。与 deleteUnmatchedResources 无关:基线只是本地记忆,
   * 不会触发任何远端删除。
   */
  syncBaseline?: boolean;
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
    type: "workspace" | "file" | "endpoint" | "tag" | "path" | "selection";
    endpointCount: number;
    /** 实际生效的范围筛选(scan/export/sync --dry-run 口径一致);无筛选时不出现 */
    filters?: { kind: "tag" | "path" | "file" | "endpoint"; value: string }[];
  };
  counters: Record<string, number>;
  errors: { message?: string; code?: string }[];
  /** 与本地基线的差异清单(新增/已变更/未变化/源码已删除);未启用基线或未提供存储时不出现 */
  baseline?: BaselineDiff;
}
