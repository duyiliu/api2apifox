import { parseArgs, ParseArgsConfig } from "node:util";
import { ConflictBehavior } from "../../../src/core/types";
import { CliError } from "./errors";

export type CommandName = "scan" | "export" | "sync" | "config" | "doctor" | "watch";

export interface CliOptions {
  command?: CommandName;
  help: boolean;
  version: boolean;
  project: string;
  projectSource: "default" | "cli";
  configFile?: string;
  format: "text" | "json";
  quiet: boolean;
  files: string[];
  endpoints: string[];
  /** 按业务模块/Tag 收敛范围：匹配 @Api(tags)/@Tag(name) 或 x-apifox-folder 目录名，可重复 */
  tags: string[];
  /** 按 OpenAPI path 前缀收敛范围，可重复 */
  pathPrefixes: string[];
  output?: string;
  stdout: boolean;
  force: boolean;
  /** 基线 OpenAPI 文件；与 --check 一起使用 */
  baseline?: string;
  /** export 基线比对模式（CI 破坏性变更检测） */
  check: boolean;
  projectId?: number;
  token?: string;
  dryRun: boolean;
  yes: boolean;
  /** 仅同步变更(Issue #9):相对本地基线的新增/已变更接口才进入导入包;无基线时按全量 */
  incremental: boolean;
  /** 显式关闭「仅同步变更」(覆盖增量习惯用法;与 --incremental 互斥校验) */
  noIncremental: boolean;
  /** 不生成并打开同步结果报告页(sync 专用) */
  noReport: boolean;
  endpointConflictBehavior?: ConflictBehavior;
  schemaConflictBehavior?: ConflictBehavior;
  includes: string[];
  excludes: string[];
  dependencyRepos: string[];
  dependencyJars: string[];
  dependencyMaxJars?: number;
  /** 跨运行解析缓存目录；undefined 表示沿用配置文件/默认(tmpdir 下按项目根隔离) */
  cacheDir?: string;
  /** --no-cache：完全关闭跨运行解析缓存 */
  noCache: boolean;
  /** Apifox 请求等待上限（毫秒）；导入首次建目录/接口/模型可能较慢 */
  timeoutMs?: number;
  /** Apifox 请求失败后的重试次数；默认 2，0 表示完全关闭 */
  retryCount?: number;
  /** 覆盖已存在接口时是否同步更新其目录；undefined 表示沿用配置文件/默认值 */
  updateFolderOfChangedEndpoint?: boolean;
  /** 删除传播:让 Apifox 删除未匹配的接口与模型；undefined 表示沿用配置文件/默认值 */
  deleteUnmatchedResources?: boolean;
  /** OpenAPI info.version 显式覆盖；undefined 表示沿用配置文件/pom.xml/默认值 */
  openapiInfoVersion?: string;
  /** 同 method+path 条件路由(params/headers)被 dedupe 丢弃时的文档化方式 */
  conditionDocMode?: "off" | "description" | "query";
  /** watch 专用:每轮执行的动作(export / sync),默认 export */
  watchAction: "export" | "sync";
  /** watch 专用:防抖窗口(毫秒),默认 800 */
  watchDebounceMs: number;
  /** watch 专用:最多执行轮次(测试/CI 用);0 表示一直监听 */
  watchMaxRuns: number;
}

const conflictBehaviors: ConflictBehavior[] = ["OVERWRITE_EXISTING", "AUTO_MERGE", "KEEP_EXISTING", "CREATE_NEW"];

const argumentOptions = {
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
  project: { type: "string", default: "." },
  config: { type: "string" },
  format: { type: "string", default: "text" },
  quiet: { type: "boolean", default: false },
  file: { type: "string", multiple: true, default: [] },
  endpoint: { type: "string", multiple: true, default: [] },
  tag: { type: "string", multiple: true, default: [] },
  "path-prefix": { type: "string", multiple: true, default: [] },
  output: { type: "string", short: "o" },
  stdout: { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  baseline: { type: "string" },
  check: { type: "boolean", default: false },
  "project-id": { type: "string" },
  token: { type: "string" },
  "dry-run": { type: "boolean", default: false },
  yes: { type: "boolean", short: "y", default: false },
  incremental: { type: "boolean", default: false },
  "no-incremental": { type: "boolean", default: false },
  "no-report": { type: "boolean", default: false },
  "endpoint-conflict": { type: "string" },
  "schema-conflict": { type: "string" },
  include: { type: "string", multiple: true, default: [] },
  exclude: { type: "string", multiple: true, default: [] },
  "dependency-repo": { type: "string", multiple: true, default: [] },
  "dependency-jar": { type: "string", multiple: true, default: [] },
  "dependency-max-jars": { type: "string" },
  "cache-dir": { type: "string" },
  "no-cache": { type: "boolean", default: false },
  "timeout-ms": { type: "string" },
  "retry-count": { type: "string" },
  "openapi-version": { type: "string" },
  "condition-doc-mode": { type: "string" },
  "update-folder": { type: "boolean" },
  "no-update-folder": { type: "boolean" },
  "delete-unmatched-resources": { type: "boolean" },
  "keep-unmatched-resources": { type: "boolean" },
  // watch 的每轮动作：issue #51 里写作 --command，同时保留 --watch-command 以免与
  // 位置参数 <command> 混淆的调用方无处可去。
  command: { type: "string" },
  "watch-command": { type: "string" },
  "watch-debounce": { type: "string" },
  "watch-max-runs": { type: "string" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

type ParsedArguments = ReturnType<typeof parseArgs<{ options: typeof argumentOptions }>>;

export function parseCliArgs(argv: string[]): CliOptions {
  const first = argv[0];
  const command = first && !first.startsWith("-") ? first : undefined;
  if (command && !isCommand(command)) {
    throw new CliError("INVALID_ARGUMENT", `未知命令:${command}`, 2);
  }
  const rest = command ? argv.slice(1) : argv;
  let parsed: ParsedArguments;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: false,
      strict: true,
      options: argumentOptions,
    });
  } catch (error) {
    throw new CliError("INVALID_ARGUMENT", error instanceof Error ? error.message : String(error), 2);
  }

  const format = parsed.values.format;
  if (format !== "text" && format !== "json") {
    throw new CliError("INVALID_ARGUMENT", "--format 只支持 text 或 json", 2);
  }
  if (command !== "export" && (parsed.values.check || parsed.values.baseline !== undefined)) {
    throw new CliError("INVALID_ARGUMENT", "--baseline / --check 仅用于 export 命令", 2);
  }
  if (parsed.values.incremental && parsed.values["no-incremental"]) {
    throw new CliError("INVALID_ARGUMENT", "--incremental 与 --no-incremental 不能同时使用", 2);
  }
  if ((parsed.values.incremental || parsed.values["no-incremental"]) && command !== "sync") {
    throw new CliError("INVALID_ARGUMENT", "--incremental / --no-incremental 仅用于 sync 命令", 2);
  }
  const projectId = parsed.values["project-id"] === undefined ? undefined : parsePositiveInteger(parsed.values["project-id"], "--project-id");
  return {
    command: command as CommandName | undefined,
    help: parsed.values.help ?? false,
    version: parsed.values.version ?? false,
    project: parsed.values.project ?? ".",
    projectSource: hasOption(rest, "--project") ? "cli" : "default",
    configFile: parsed.values.config,
    format,
    quiet: parsed.values.quiet ?? false,
    files: parsed.values.file ?? [],
    endpoints: parsed.values.endpoint ?? [],
    tags: parseNonEmptyList(parsed.values.tag ?? [], "--tag"),
    pathPrefixes: parseNonEmptyList(parsed.values["path-prefix"] ?? [], "--path-prefix"),
    output: parsed.values.output,
    stdout: parsed.values.stdout ?? false,
    force: parsed.values.force ?? false,
    baseline: parsed.values.baseline,
    check: parsed.values.check ?? false,
    projectId,
    token: parsed.values.token,
    dryRun: parsed.values["dry-run"] ?? false,
    yes: parsed.values.yes ?? false,
    incremental: parsed.values.incremental ?? false,
    noIncremental: parsed.values["no-incremental"] ?? false,
    noReport: parsed.values["no-report"] ?? false,
    endpointConflictBehavior: parseConflict(parsed.values["endpoint-conflict"], "--endpoint-conflict"),
    schemaConflictBehavior: parseConflict(parsed.values["schema-conflict"], "--schema-conflict"),
    includes: parsed.values.include ?? [],
    excludes: parsed.values.exclude ?? [],
    dependencyRepos: parsed.values["dependency-repo"] ?? [],
    dependencyJars: parsed.values["dependency-jar"] ?? [],
    dependencyMaxJars:
      parsed.values["dependency-max-jars"] === undefined
        ? undefined
        : parseNonNegativeInteger(parsed.values["dependency-max-jars"], "--dependency-max-jars"),
    cacheDir: parseCacheDir(parsed.values["cache-dir"]),
    noCache: parsed.values["no-cache"] ?? false,
    timeoutMs: parsed.values["timeout-ms"] === undefined ? undefined : parsePositiveInteger(parsed.values["timeout-ms"], "--timeout-ms"),
    retryCount:
      parsed.values["retry-count"] === undefined
        ? undefined
        : parseNonNegativeInteger(parsed.values["retry-count"], "--retry-count"),
    openapiInfoVersion: parseOpenapiVersion(parsed.values["openapi-version"]),
    conditionDocMode: parseConditionDocMode(parsed.values["condition-doc-mode"]),
    updateFolderOfChangedEndpoint: parsed.values["no-update-folder"] ? false : parsed.values["update-folder"] ? true : undefined,
    deleteUnmatchedResources: parseDeleteUnmatchedResources(parsed.values),
    watchAction: parseWatchAction(parsed.values["watch-command"] ?? parsed.values["command"]),
    watchDebounceMs:
      parsed.values["watch-debounce"] === undefined
        ? 800
        : parseNonNegativeInteger(parsed.values["watch-debounce"], "--watch-debounce"),
    watchMaxRuns:
      parsed.values["watch-max-runs"] === undefined
        ? 0
        : parseNonNegativeInteger(parsed.values["watch-max-runs"], "--watch-max-runs"),
  };
}

/** watch 的每轮动作:只允许 export / sync(scan 不产产物、config 无需监听) */
function parseWatchAction(raw: string | undefined): "export" | "sync" {
  if (raw === undefined) {
    return "export";
  }
  if (raw !== "export" && raw !== "sync") {
    throw new CliError("INVALID_ARGUMENT", "--command / --watch-command 只支持 export 或 sync", 2);
  }
  return raw;
}

/**
 * --delete-unmatched-resources / --keep-unmatched-resources 互斥。
 * 两个都不传时返回 undefined,由配置文件/默认值决定(默认 false,只增改不删除)。
 */
function parseDeleteUnmatchedResources(values: {
  "delete-unmatched-resources"?: boolean;
  "keep-unmatched-resources"?: boolean;
}): boolean | undefined {
  const on = values["delete-unmatched-resources"] === true;
  const off = values["keep-unmatched-resources"] === true;
  if (on && off) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "--delete-unmatched-resources 不能与 --keep-unmatched-resources 同时使用",
      2
    );
  }
  if (on) {
    return true;
  }
  if (off) {
    return false;
  }
  return undefined;
}

function parseOpenapiVersion(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!raw.trim()) {
    throw new CliError("INVALID_ARGUMENT", "--openapi-version 不能为空", 2);
  }
  return raw.trim();
}

function parseCacheDir(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!raw.trim()) {
    throw new CliError("INVALID_ARGUMENT", "--cache-dir 不能为空", 2);
  }
  return raw.trim();
}

function parseConditionDocMode(raw: string | undefined): "off" | "description" | "query" | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!["off", "description", "query"].includes(raw)) {
    throw new CliError("INVALID_ARGUMENT", `--condition-doc-mode 的值无效:${raw}(支持 off|description|query)`, 2);
  }
  return raw as "off" | "description" | "query";
}

function hasOption(args: string[], name: string): boolean {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

function isCommand(value: string): value is CommandName {
  return (
    value === "scan" || value === "export" || value === "sync" || value === "config" || value === "doctor" || value === "watch"
  );
}

/** --tag / --path-prefix 只取非空白值；全空视为参数错误而不是「筛不到」 */
function parseNonEmptyList(raw: string[], option: string): string[] {
  const values = raw.map((item) => item.trim()).filter(Boolean);
  if (raw.length && !values.length) {
    throw new CliError("INVALID_ARGUMENT", `${option} 不能为空`, 2);
  }
  return values;
}

function parsePositiveInteger(raw: string, option: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new CliError("INVALID_ARGUMENT", `${option} 必须是正整数`, 2);
  }
  return value;
}

function parseNonNegativeInteger(raw: string, option: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new CliError("INVALID_ARGUMENT", `${option} 必须是大于等于 0 的整数`, 2);
  }
  return value;
}

function parseConflict(raw: string | undefined, option: string): ConflictBehavior | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!conflictBehaviors.includes(raw as ConflictBehavior)) {
    throw new CliError("INVALID_ARGUMENT", `${option} 的值无效:${raw}`, 2);
  }
  return raw as ConflictBehavior;
}
