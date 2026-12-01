import * as fs from "node:fs";
import * as path from "node:path";
import { ApifoxSettings } from "./settings";

export const CLI_CONFIG_FILENAME = ".api2apifox.json";
export const CLI_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/duyiliu/api2apifox/main/packages/cli/schema/config.schema.json";

/** 漂移条目:字段名 + 扩展有效值 + 文件当前值(undefined 表示文件缺失该字段) */
export interface CliConfigDrift {
  key: string;
  extension: unknown;
  file: unknown;
}

export type CliConfigFileStatus =
  | { kind: "missing" }
  | { kind: "invalid"; message: string }
  | { kind: "ok"; config: Record<string, unknown> };

/**
 * 扩展有效设置 → `.api2apifox.json` 字段。
 * 单向生成:token 不写入(SecretStorage/环境变量语义不同);扩展特有键
 * (projectName/teamName/schemaFolderName/baseUrl/enableCodeLens)没有 CLI 对应项,不导出。
 * openapiInfoVersion 空串与 CLI 的「未显式配置」语义一致,跳过而不是写非法空值。
 */
export function buildCliConfig(settings: ApifoxSettings, title?: string): Record<string, unknown> {
  const config: Record<string, unknown> = { $schema: CLI_CONFIG_SCHEMA_URL };
  if (title?.trim()) {
    config.title = title.trim();
  }
  if (settings.projectId > 0) {
    config.projectId = settings.projectId;
  }
  config.apiBaseUrl = settings.apiBaseUrl;
  config.endpointConflictBehavior = settings.endpointConflictBehavior;
  config.schemaConflictBehavior = settings.schemaConflictBehavior;
  config.include = [...settings.include];
  config.exclude = [...settings.exclude];
  config.exportPath = settings.exportPath;
  config.pageTypeStyle = settings.pageTypeStyle;
  config.folderNameSource = settings.folderNameSource;
  config.securityDocMode = settings.securityDocMode;
  config.conditionDocMode = settings.conditionDocMode;
  config.includeHttpExchange = settings.includeHttpExchange;
  if (settings.rootFolderName.trim()) {
    config.rootFolderName = settings.rootFolderName.trim();
  }
  config.updateFolderOfChangedEndpoint = settings.updateFolderOfChangedEndpoint;
  config.deleteUnmatchedResources = settings.deleteUnmatchedResources;
  if (settings.schemaFolderId > 0) {
    config.schemaFolderId = settings.schemaFolderId;
  }
  if (settings.openapiInfoVersion.trim()) {
    config.openapiInfoVersion = settings.openapiInfoVersion.trim();
  }
  config.helperProperties = {
    enabled: settings.helperProperties,
    enumFieldDoc: settings.enumFieldDoc,
  };
  config.dependencyRepos = [...settings.dependencyRepos];
  config.dependencyJars = [...settings.dependencyJars];
  config.maxDependencyJars = settings.maxDependencyJars;
  config.workspaceModules = settings.workspaceModules;
  config.retryCount = settings.retryCount;
  config.syncBaseline = settings.syncBaseline;
  return config;
}

/** 等效 CLI 调用:与导出的 .api2apifox.json 配套,供复制到终端/CI 使用(不含 token) */
export function equivalentCliCommand(): string {
  return "api2apifox config --project .";
}

/** 读取目标配置文件状态:不存在 / JSON 非法或根节点非对象 / 正常对象 */
export function readCliConfigFile(configPath: string): CliConfigFileStatus {
  if (!fs.existsSync(configPath)) {
    return { kind: "missing" };
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "invalid", message: "根节点必须是 JSON 对象" };
    }
    return { kind: "ok", config: parsed as Record<string, unknown> };
  } catch (error) {
    return { kind: "invalid", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 逐字段比较期望配置与文件现有值,返回漂移清单。
 * 展开嵌套对象(helperProperties.enabled)为扁平键,数组按顺序全等比较;
 * 文件里期望配置未覆盖的额外字段不算漂移(单向导出,不接管未知键)。
 */
export function detectCliConfigDrift(expected: Record<string, unknown>, file: Record<string, unknown>): CliConfigDrift[] {
  const drift: CliConfigDrift[] = [];
  for (const [key, expectedValue] of flattenEntries(expected)) {
    const fileValue = flattenGet(file, key);
    if (!configValueEqual(expectedValue, fileValue)) {
      drift.push({ key, extension: expectedValue, file: fileValue });
    }
  }
  return drift;
}

/** 写入 `.api2apifox.json`:显式覆盖,UTF-8 两空格缩进,末尾换行 */
export async function writeCliConfig(configPath: string, config: Record<string, unknown>): Promise<void> {
  await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
  await fs.promises.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function flattenEntries(config: Record<string, unknown>, prefix = ""): [string, unknown][] {
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(config)) {
    const flatKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      entries.push(...flattenEntries(value, flatKey));
    } else {
      entries.push([flatKey, value]);
    }
  }
  return entries;
}

function flattenGet(config: Record<string, unknown>, flatKey: string): unknown {
  let current: unknown = config;
  for (const segment of flatKey.split(".")) {
    if (!isPlainObject(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function configValueEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => configValueEqual(item, right[index]))
    );
  }
  return left === right;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
