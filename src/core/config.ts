import * as fs from "node:fs";
import * as path from "node:path";
import { ConfigSource, ConflictBehavior, Diagnostic, ResolvedConfig, ResolvedConfigResult } from "./types";
import { DEFAULT_SCAN_EXCLUDE, DEFAULT_SCAN_INCLUDE } from "./deletionScope";

// 默认扫描范围只有一处定义:删除传播的范围守卫要拿它判断「是否被 include/exclude 收窄」
const DEFAULT_INCLUDE = DEFAULT_SCAN_INCLUDE;
const DEFAULT_EXCLUDE = DEFAULT_SCAN_EXCLUDE;
const CONFLICT_BEHAVIORS: ConflictBehavior[] = ["OVERWRITE_EXISTING", "AUTO_MERGE", "KEEP_EXISTING", "CREATE_NEW"];

interface FileConfig {
  token?: unknown;
  openapiInfoVersion?: unknown;
  projectId?: unknown;
  apiBaseUrl?: unknown;
  endpointConflictBehavior?: unknown;
  schemaConflictBehavior?: unknown;
  include?: unknown;
  exclude?: unknown;
  exportPath?: unknown;
  pageTypeStyle?: unknown;
  folderNameSource?: unknown;
  rootFolderName?: unknown;
  updateFolderOfChangedEndpoint?: unknown;
  deleteUnmatchedResources?: unknown;
  schemaFolderId?: unknown;
  helperProperties?: unknown;
  securityDocMode?: unknown;
  conditionDocMode?: unknown;
  includeHttpExchange?: unknown;
  applySpringPathPrefix?: unknown;
  dependencyRepos?: unknown;
  dependencyJars?: unknown;
  maxDependencyJars?: unknown;
  cacheDir?: unknown;
  cacheEnabled?: unknown;
  workspaceModules?: unknown;
  timeoutMs?: unknown;
  retryCount?: unknown;
  syncBaseline?: unknown;
  title?: unknown;
  $schema?: unknown;
}

export interface ConfigOverrides {
  configFile?: string;
  token?: string;
  openapiInfoVersion?: string;
  projectId?: number;
  apiBaseUrl?: string;
  endpointConflictBehavior?: ConflictBehavior;
  schemaConflictBehavior?: ConflictBehavior;
  include?: string[];
  exclude?: string[];
  exportPath?: string;
  pageTypeStyle?: "mybatis-plus" | "spring-data";
  folderNameSource?: "tag" | "controller";
  rootFolderName?: string;
  updateFolderOfChangedEndpoint?: boolean;
  deleteUnmatchedResources?: boolean;
  schemaFolderId?: number;
  helperPropertiesEnabled?: boolean;
  enumFieldDoc?: boolean;
  securityDocMode?: "description" | "extension";
  conditionDocMode?: "off" | "description" | "query";
  includeHttpExchange?: boolean;
  applySpringPathPrefix?: boolean;
  dependencyRepos?: string[];
  dependencyJars?: string[];
  maxDependencyJars?: number;
  cacheDir?: string;
  cacheEnabled?: boolean;
  workspaceModules?: boolean;
  timeoutMs?: number;
  retryCount?: number;
  syncBaseline?: boolean;
  title?: string;
}

export class ConfigError extends Error {
  constructor(readonly diagnostics: Diagnostic[]) {
    super(diagnostics.map((item) => item.message).join("\n"));
  }
}

export function resolveConfig(
  projectRoot: string,
  overrides: ConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env
): ResolvedConfigResult {
  const root = path.resolve(projectRoot);
  const diagnostics: Diagnostic[] = [];
  const explicitConfig = overrides.configFile ?? env.API2APIFOX_CONFIG;
  const configPath = explicitConfig
    ? path.resolve(root, explicitConfig)
    : path.join(root, ".api2apifox.json");
  const requiredConfig = explicitConfig !== undefined;
  const fileConfig = readConfigFile(configPath, requiredConfig, diagnostics);
  const fileSource = `file:${toPosix(path.relative(root, configPath) || path.basename(configPath))}` as const;
  validateKnownKeys(fileConfig, configPath, diagnostics);

  if (Object.prototype.hasOwnProperty.call(fileConfig, "token")) {
    diagnostics.push({
      level: "error",
      code: "CONFIG_TOKEN_FORBIDDEN",
      message: `${configPath} 不允许包含 token，请使用 API2APIFOX_TOKEN 环境变量`,
      file: configPath,
    });
  }

  const defaults: ResolvedConfig = {
    projectRoot: root,
    title: path.basename(root) || "API",
    // 显式置空:派生 sources 键集合需要这个键存在;语义上 undefined 表示未显式配置,
    // 由分析层回退 pom.xml <version> / 兜底 1.0.0
    openapiInfoVersion: undefined,
    projectId: 0,
    apiBaseUrl: "https://api.apifox.com",
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "OVERWRITE_EXISTING",
    include: [...DEFAULT_INCLUDE],
    exclude: [...DEFAULT_EXCLUDE],
    exportPath: "openapi.gen.json",
    pageTypeStyle: "mybatis-plus",
    folderNameSource: "tag",
    rootFolderName: "",
    // 默认同步目录:改 tag/rootFolderName 后,已存在接口的目录也跟着迁移
    // (对应 Apifox 导入选项 updateFolderOfChangedEndpoint)
    updateFolderOfChangedEndpoint: true,
    // 默认只增改不删除:删除传播是破坏性操作,必须显式开启并先看删除预览
    deleteUnmatchedResources: false,
    schemaFolderId: 0,
    helperPropertiesEnabled: true,
    enumFieldDoc: false,
    securityDocMode: "description",
    conditionDocMode: "off",
    includeHttpExchange: false,
    // 默认读取 application 配置补齐真实路径前缀(网关/context-path 项目);关闭后产物与旧版本一致
    applySpringPathPrefix: true,
    dependencyRepos: [],
    dependencyJars: [],
    // 依赖解析的资源预算:默认 120 已覆盖常见项目;超出时告警列出被丢弃的 jar
    maxDependencyJars: 120,
    // 工作区兄弟模块 target/classes 默认纳入类型索引(#42);超大仓库可关
    workspaceModules: true,
    // OpenAPI 导入首次创建目录、接口和模型可能超过一分钟；CLI 默认等待五分钟。
    timeoutMs: 300_000,
    // 429/5xx 与瞬时网络错误默认再试 2 次(1s、3s),0 完全关闭
    retryCount: 2,
    // 本地同步基线默认开启(Issue #9):--dry-run 差异清单与「仅同步变更」都靠它;false 退回无基线旧行为
    syncBaseline: true,
  };

  type SourceKey = keyof Omit<ResolvedConfig, "projectRoot" | "title">;
  const sources = Object.fromEntries(
    (Object.keys(defaults) as (keyof ResolvedConfig)[])
      .filter((key): key is SourceKey => key !== "projectRoot" && key !== "title")
      .map((key) => [key, "default"])
  ) as Record<string, ConfigSource>;
  sources.title = "default";
  const config: ResolvedConfig = { ...defaults };

  const helper = isRecord(fileConfig.helperProperties) ? fileConfig.helperProperties : {};
  applyFile(config, sources, "projectId", numberValue(fileConfig.projectId, "projectId", diagnostics), fileSource);
  applyFile(config, sources, "apiBaseUrl", stringValue(fileConfig.apiBaseUrl, "apiBaseUrl", diagnostics), fileSource);
  applyFile(config, sources, "endpointConflictBehavior", conflictValue(fileConfig.endpointConflictBehavior, "endpointConflictBehavior", diagnostics), fileSource);
  applyFile(config, sources, "schemaConflictBehavior", conflictValue(fileConfig.schemaConflictBehavior, "schemaConflictBehavior", diagnostics), fileSource);
  applyFile(config, sources, "include", stringArrayValue(fileConfig.include, "include", diagnostics), fileSource);
  applyFile(config, sources, "exclude", stringArrayValue(fileConfig.exclude, "exclude", diagnostics), fileSource);
  applyFile(config, sources, "exportPath", stringValue(fileConfig.exportPath, "exportPath", diagnostics), fileSource);
  applyFile(config, sources, "pageTypeStyle", enumValue(fileConfig.pageTypeStyle, "pageTypeStyle", ["mybatis-plus", "spring-data"], diagnostics), fileSource);
  applyFile(config, sources, "folderNameSource", enumValue(fileConfig.folderNameSource, "folderNameSource", ["tag", "controller"], diagnostics), fileSource);
  applyFile(config, sources, "rootFolderName", stringValue(fileConfig.rootFolderName, "rootFolderName", diagnostics), fileSource);
  applyFile(config, sources, "updateFolderOfChangedEndpoint", booleanValue(fileConfig.updateFolderOfChangedEndpoint, "updateFolderOfChangedEndpoint", diagnostics), fileSource);
  applyFile(config, sources, "deleteUnmatchedResources", booleanValue(fileConfig.deleteUnmatchedResources, "deleteUnmatchedResources", diagnostics), fileSource);
  applyFile(config, sources, "schemaFolderId", numberValue(fileConfig.schemaFolderId, "schemaFolderId", diagnostics), fileSource);
  applyFile(config, sources, "helperPropertiesEnabled", booleanValue(helper.enabled, "helperProperties.enabled", diagnostics), fileSource);
  applyFile(config, sources, "enumFieldDoc", booleanValue(helper.enumFieldDoc, "helperProperties.enumFieldDoc", diagnostics), fileSource);
  applyFile(config, sources, "securityDocMode", enumValue(fileConfig.securityDocMode, "securityDocMode", ["description", "extension"], diagnostics), fileSource);
  applyFile(config, sources, "conditionDocMode", enumValue(fileConfig.conditionDocMode, "conditionDocMode", ["off", "description", "query"], diagnostics), fileSource);
  applyFile(config, sources, "includeHttpExchange", booleanValue(fileConfig.includeHttpExchange, "includeHttpExchange", diagnostics), fileSource);
  applyFile(config, sources, "applySpringPathPrefix", booleanValue(fileConfig.applySpringPathPrefix, "applySpringPathPrefix", diagnostics), fileSource);
  applyFile(config, sources, "dependencyRepos", stringArrayValue(fileConfig.dependencyRepos, "dependencyRepos", diagnostics), fileSource);
  applyFile(config, sources, "dependencyJars", stringArrayValue(fileConfig.dependencyJars, "dependencyJars", diagnostics), fileSource);
  applyFile(config, sources, "maxDependencyJars", numberValue(fileConfig.maxDependencyJars, "maxDependencyJars", diagnostics), fileSource);
  applyFile(config, sources, "cacheDir", stringValue(fileConfig.cacheDir, "cacheDir", diagnostics), fileSource);
  applyFile(config, sources, "cacheEnabled", booleanValue(fileConfig.cacheEnabled, "cacheEnabled", diagnostics), fileSource);
  // Q-13:workspaceModules 进了 FileConfig/knownKeys/schema/defaults 却从未来到 applyFile,
  // CLI 侧配置文件里的开关被静默丢弃(#42 接线缺口,与 Q-3/Q-6 同类)
  applyFile(config, sources, "workspaceModules", booleanValue(fileConfig.workspaceModules, "workspaceModules", diagnostics), fileSource);
  applyFile(config, sources, "timeoutMs", numberValue(fileConfig.timeoutMs, "timeoutMs", diagnostics), fileSource);
  applyFile(config, sources, "retryCount", numberValue(fileConfig.retryCount, "retryCount", diagnostics), fileSource);
  applyFile(config, sources, "syncBaseline", booleanValue(fileConfig.syncBaseline, "syncBaseline", diagnostics), fileSource);
  applyFile(config, sources, "openapiInfoVersion", openapiInfoVersionValue(fileConfig.openapiInfoVersion, diagnostics), fileSource);
  if (typeof fileConfig.title === "string" && fileConfig.title.trim()) {
    config.title = fileConfig.title.trim();
    sources.title = fileSource;
  } else if (fileConfig.title !== undefined) {
    invalid("title 必须是非空字符串", diagnostics);
  }

  applyEnv(config, sources, "projectId", env.API2APIFOX_PROJECT_ID, "API2APIFOX_PROJECT_ID", parseEnvNumber, diagnostics);
  applyEnv(config, sources, "apiBaseUrl", env.API2APIFOX_API_BASE_URL, "API2APIFOX_API_BASE_URL", parseEnvString, diagnostics);
  applyEnv(config, sources, "endpointConflictBehavior", env.API2APIFOX_ENDPOINT_CONFLICT, "API2APIFOX_ENDPOINT_CONFLICT", parseEnvConflict, diagnostics);
  applyEnv(config, sources, "schemaConflictBehavior", env.API2APIFOX_SCHEMA_CONFLICT, "API2APIFOX_SCHEMA_CONFLICT", parseEnvConflict, diagnostics);
  applyEnv(config, sources, "applySpringPathPrefix", env.API2APIFOX_APPLY_SPRING_PATH_PREFIX, "API2APIFOX_APPLY_SPRING_PATH_PREFIX", parseEnvBoolean, diagnostics);
  applyEnv(config, sources, "conditionDocMode", env.API2APIFOX_CONDITION_DOC_MODE, "API2APIFOX_CONDITION_DOC_MODE",
    (raw) => (["off", "description", "query"].includes(raw) ? (raw as "off" | "description" | "query") : undefined), diagnostics);
  applyEnv(config, sources, "includeHttpExchange", env.API2APIFOX_INCLUDE_HTTP_EXCHANGE, "API2APIFOX_INCLUDE_HTTP_EXCHANGE", parseEnvBoolean, diagnostics);

  for (const [key, value] of Object.entries(overrides) as [keyof ConfigOverrides, ConfigOverrides[keyof ConfigOverrides]][]) {
    if (key === "configFile" || key === "token" || value === undefined || key === "title" || key === "openapiInfoVersion") {
      continue;
    }
    (config as unknown as Record<string, unknown>)[key] = value;
    sources[key as SourceKey] = "cli";
  }
  if (overrides.title?.trim()) {
    config.title = overrides.title.trim();
    sources.title = "cli";
  }
  // CLI --openapi-version 只接受非空值(空串视为未指定,交由 pom/默认回退);
  // 空白入参在 parseCliArgs 处拒绝,这里再兜底 trim 一致性
  if (overrides.openapiInfoVersion !== undefined && overrides.openapiInfoVersion.trim()) {
    config.openapiInfoVersion = overrides.openapiInfoVersion.trim();
    sources.openapiInfoVersion = "cli";
  }

  validateResolvedConfig(config, diagnostics);
  if (diagnostics.some((item) => item.level === "error")) {
    throw new ConfigError(diagnostics);
  }

  const token = overrides.token ?? env.API2APIFOX_TOKEN;
  const tokenSource = overrides.token ? "cli" : env.API2APIFOX_TOKEN ? "env:API2APIFOX_TOKEN" : undefined;
  return {
    config,
    sources: sources as ResolvedConfigResult["sources"],
    configFile: fs.existsSync(configPath) ? configPath : undefined,
    token,
    tokenSource,
    diagnostics,
  };
}

function validateKnownKeys(config: FileConfig, configPath: string, diagnostics: Diagnostic[]): void {
  const known = new Set([
    "$schema",
    "title",
    "openapiInfoVersion",
    "projectId",
    "apiBaseUrl",
    "endpointConflictBehavior",
    "schemaConflictBehavior",
    "include",
    "exclude",
    "exportPath",
    "pageTypeStyle",
    "folderNameSource",
    "rootFolderName",
    "updateFolderOfChangedEndpoint",
    "deleteUnmatchedResources",
    "schemaFolderId",
    "helperProperties",
    "securityDocMode",
    "conditionDocMode",
    "includeHttpExchange",
    "applySpringPathPrefix",
    "dependencyRepos",
    "dependencyJars",
    "maxDependencyJars",
    "cacheDir",
    "cacheEnabled",
    "workspaceModules",
    "timeoutMs",
    "retryCount",
    "syncBaseline",
    "token",
  ]);
  for (const key of Object.keys(config)) {
    if (!known.has(key)) {
      invalid(`未知配置字段:${key}`, diagnostics, configPath);
    }
  }
  if (config.helperProperties !== undefined) {
    if (!isRecord(config.helperProperties) || Array.isArray(config.helperProperties)) {
      invalid("helperProperties 必须是对象", diagnostics, configPath);
    } else {
      for (const key of Object.keys(config.helperProperties)) {
        if (key !== "enabled" && key !== "enumFieldDoc") {
          invalid(`未知配置字段:helperProperties.${key}`, diagnostics, configPath);
        }
      }
    }
  }
}

function readConfigFile(configPath: string, required: boolean, diagnostics: Diagnostic[]): FileConfig {
  if (!fs.existsSync(configPath)) {
    if (required) {
      diagnostics.push({ level: "error", code: "CONFIG_NOT_FOUND", message: `配置文件不存在:${configPath}`, file: configPath });
    }
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!isRecord(parsed) || Array.isArray(parsed)) {
      invalid("配置文件根节点必须是对象", diagnostics, configPath);
      return {};
    }
    return parsed as FileConfig;
  } catch (error) {
    diagnostics.push({
      level: "error",
      code: "CONFIG_INVALID_JSON",
      message: `配置文件解析失败:${error instanceof Error ? error.message : String(error)}`,
      file: configPath,
    });
    return {};
  }
}

function applyFile<K extends keyof ResolvedConfig>(
  config: ResolvedConfig,
  sources: Record<string, ConfigSource>,
  key: K,
  value: ResolvedConfig[K] | undefined,
  source: ConfigSource
): void {
  if (value !== undefined) {
    config[key] = value;
    sources[key] = source;
  }
}

function applyEnv<K extends keyof ResolvedConfig>(
  config: ResolvedConfig,
  sources: Record<string, ConfigSource>,
  key: K,
  raw: string | undefined,
  envName: string,
  parser: (raw: string) => ResolvedConfig[K] | undefined,
  diagnostics: Diagnostic[]
): void {
  if (raw === undefined) {
    return;
  }
  const value = parser(raw);
  if (value === undefined) {
    invalid(`${envName} 的值无效:${raw}`, diagnostics);
    return;
  }
  config[key] = value;
  sources[key] = `env:${envName}`;
}

function validateResolvedConfig(config: ResolvedConfig, diagnostics: Diagnostic[]): void {
  // 冲突策略：file/env 各自有校验，但 overrides 是直接赋值，必须在这里统一兜底，
  // 否则手改 settings / 代码传入非法值时会被静默发给 Apifox。
  if (!CONFLICT_BEHAVIORS.includes(config.endpointConflictBehavior)) {
    invalid(`endpointConflictBehavior 必须是 ${CONFLICT_BEHAVIORS.join(" | ")}`, diagnostics);
  }
  if (!CONFLICT_BEHAVIORS.includes(config.schemaConflictBehavior)) {
    invalid(`schemaConflictBehavior 必须是 ${CONFLICT_BEHAVIORS.join(" | ")}`, diagnostics);
  }
  if (!Number.isInteger(config.projectId) || config.projectId < 0) {
    invalid("projectId 必须是大于等于 0 的整数", diagnostics);
  }
  if (!Number.isInteger(config.schemaFolderId) || config.schemaFolderId < 0) {
    invalid("schemaFolderId 必须是大于等于 0 的整数", diagnostics);
  }
  if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) {
    invalid("timeoutMs 必须是正数", diagnostics);
  }
  // 重试次数允许 0(完全关闭);负数与小数会静默改变重试语义,必须拒绝
  if (!Number.isInteger(config.retryCount) || config.retryCount < 0) {
    invalid("retryCount 必须是大于等于 0 的整数", diagnostics);
  }
  if (!Number.isInteger(config.maxDependencyJars) || config.maxDependencyJars < 0) {
    invalid("maxDependencyJars 必须是大于等于 0 的整数", diagnostics);
  }
  try {
    const protocol = new URL(config.apiBaseUrl).protocol;
    if (protocol !== "http:" && protocol !== "https:") {
      invalid("apiBaseUrl 只允许 http 或 https", diagnostics);
    }
  } catch {
    invalid("apiBaseUrl 不是合法 URL", diagnostics);
  }
  if (!config.include.length) {
    invalid("include 至少需要一个 glob", diagnostics);
  }
}

function openapiInfoVersionValue(value: unknown, diagnostics: Diagnostic[]): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  // 空串语义等同未配置(回退 pom.xml / 默认值),不视为非法;
  // 非空时必须是非空字符串,否则静默丢弃会掩盖配置笔误
  if (typeof value === "string") {
    return value.trim() ? value.trim() : undefined;
  }
  invalid("openapiInfoVersion 必须是字符串", diagnostics);
  return undefined;
}

function invalid(message: string, diagnostics: Diagnostic[], file?: string): void {
  diagnostics.push({ level: "error", code: "CONFIG_INVALID", message, file });
}

function stringValue(value: unknown, name: string, diagnostics: Diagnostic[]): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    invalid(`${name} 必须是字符串`, diagnostics);
    return undefined;
  }
  return value;
}

function numberValue(value: unknown, name: string, diagnostics: Diagnostic[]): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    invalid(`${name} 必须是数字`, diagnostics);
    return undefined;
  }
  return value;
}

function booleanValue(value: unknown, name: string, diagnostics: Diagnostic[]): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    invalid(`${name} 必须是布尔值`, diagnostics);
    return undefined;
  }
  return value;
}

function stringArrayValue(value: unknown, name: string, diagnostics: Diagnostic[]): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    invalid(`${name} 必须是字符串数组`, diagnostics);
    return undefined;
  }
  return value;
}

function conflictValue(value: unknown, name: string, diagnostics: Diagnostic[]): ConflictBehavior | undefined {
  return enumValue(value, name, CONFLICT_BEHAVIORS, diagnostics);
}

function enumValue<T extends string>(value: unknown, name: string, values: readonly T[], diagnostics: Diagnostic[]): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !values.includes(value as T)) {
    invalid(`${name} 必须是 ${values.join(" | ")}`, diagnostics);
    return undefined;
  }
  return value as T;
}

function parseEnvNumber(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function parseEnvString(raw: string): string | undefined {
  return raw;
}

function parseEnvBoolean(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1") {
    return true;
  }
  if (value === "false" || value === "0") {
    return false;
  }
  return undefined;
}

function parseEnvConflict(raw: string): ConflictBehavior | undefined {
  return CONFLICT_BEHAVIORS.includes(raw as ConflictBehavior) ? (raw as ConflictBehavior) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}
