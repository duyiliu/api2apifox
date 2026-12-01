import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { analyzeProject } from "../../../src/core/projectAnalyzer";
import { ConfigOverrides, resolveConfig } from "../../../src/core/config";
import { EndpointSummary, ProjectAnalysisResult, ResolvedConfigResult, SyncResult } from "../../../src/core/types";
import { hasImportFailures, previewDeletions, syncProject } from "../../../src/core/syncService";
import { baselineScopeKey, fileBaselineStore } from "../../../src/core/syncBaseline";
import { resolveDeletionScope } from "../../../src/core/deletionScope";
import { deletionPreviewLines, deletionPreviewSummary } from "../../../src/ui/syncPreflight";
import { DeletionPreview } from "../../../src/openapi/deletionPreview";
import { CliOptions, parseCliArgs } from "./args";
import { CliError, toCliError } from "./errors";
import { diagnosticMessages, FailureEnvelope, SuccessEnvelope, writeJson, writeText } from "./output";
import { buildCliSyncReport, folderOfEndpoint, writeReportAndOpen } from "./report";
import { runWatch, type WatchResult } from "./watch";
import {
  checkAuthAndProject,
  checkConfig,
  checkDependencies,
  checkScan,
  discoverDependencyRepos,
  DoctorCollector,
  DoctorReport,
} from "./doctor";
import { ApiDiffResult, diffOpenApiScoped, formatDiffText } from "../../../src/openapi/diff";
import { RetryEvent } from "../../../src/apifox/client";

const VERSION = (require("../package.json") as { version: string }).version;

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  const startedAt = Date.now();
  // 参数解析失败时拿不到 options,但仍需按调用方要求的格式回报,
  // 否则 AI 调用方在传错参数时只能收到 stderr 文本而拿不到 JSON 信封。
  const requestedFormat = detectRequestedFormat(argv);
  let options: CliOptions | undefined;
  // 重试记录独立于命令结果:失败信封同样要带上,否则"为什么慢了 4 秒"无从解释
  const retries: RetryEvent[] = [];
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    options = parseCliArgs(argv);
    if (options.version) {
      writeText(VERSION);
      return 0;
    }
    if (options.help || !options.command) {
      writeText(helpText(options.command));
      return 0;
    }
    const resolved = resolveConfig(path.resolve(options.project), configOverrides(options));
    let result: unknown;
    let warnings: string[] = [];
    switch (options.command) {
      case "config":
        result = configResult(resolved, options.projectSource);
        warnings = diagnosticMessages(resolved.diagnostics);
        if (options.check || options.baseline) {
          throw new CliError("INVALID_ARGUMENT", "--baseline / --check 仅用于 export 命令", 2);
        }
        break;
      case "doctor": {
        if (options.check || options.baseline) {
          throw new CliError("INVALID_ARGUMENT", "--baseline / --check 仅用于 export 命令", 2);
        }
        const analyzed = await analyzeSelected(resolved, options, controller.signal);
        const repos = await discoverDependencyRepos(resolved);
        result = await doctorResult(resolved, analyzed, repos, controller.signal);
        warnings = [...diagnosticMessages(resolved.diagnostics), ...analyzed.warnings];
        // 有 FAIL 时退出码 1（不占用现有 2–6 语义化退出码），其余（含 WARN）为 0。
        // 走失败信封，保证信封 ok 与退出码一致（避免 ok:true 却 exit 1 的歧义）。
        const report = result as DoctorReport;
        if (!report.ok) {
          const failed = report.checks.filter((item) => item.status === "fail");
          throw new CliError(
            "DOCTOR_CHECKS_FAILED",
            `doctor 检出 ${failed.length} 项阻断问题：${failed.map((item) => item.name).join("、")}`,
            1,
            false,
            undefined,
            report
          );
        }
        break;
      }
      case "watch": {
        if (options.check || options.baseline) {
          throw new CliError("INVALID_ARGUMENT", "--baseline / --check 仅用于 export 命令", 2);
        }
        if (options.watchAction === "sync") {
          // sync 的必填校验在启动前做一次，避免监听跑起来后每轮都失败
          validateSyncConfig(resolved, options);
          // 每轮自动写 Apifox 属于「无人值守的外部写入」：必须显式 -y，不能靠交互确认
          // （监听起来后没有终端可问），也不接受「跑起来再问」。--dry-run 不写入，放行。
          if (!options.dryRun && !options.yes) {
            throw new CliError(
              "INVALID_ARGUMENT",
              "watch --command sync 会每轮自动写入 Apifox，需显式 -y/--yes（或先 --dry-run 预检）",
              2
            );
          }
        }
        const watchResult = await watchLoop(resolved, options, controller.signal);
        result = watchResult;
        break;
      }
      case "scan": {
        const analyzed = await analyzeSelected(resolved, options, controller.signal);
        ensureEndpoints(analyzed, options);
        if (options.check || options.baseline) {
          throw new CliError("INVALID_ARGUMENT", "--baseline / --check 仅用于 export 命令", 2);
        }
        result = scanResult(analyzed, resolved, options);
        warnings = analyzed.warnings;
        break;
      }
      case "export": {
        const analyzed = await analyzeSelected(resolved, options, controller.signal);
        // --check 且显式用 --endpoint 选择时，「当前接口为空」可能正是「所选接口被删」的
        // 结果，必须交给基线比对判定为破坏性变更，不能提前抛 NO_ENDPOINT_MATCHED。
        // 其余情况（无筛选、--file、扫描层面无 Java 文件）保持原有守卫，避免把配置/扫描
        // 出错导致的空结果误报成破坏性变更。
        const selectedByEndpoint = options.check && options.endpoints.length > 0;
        if (!selectedByEndpoint || analyzed.scannedFiles === 0) {
          ensureEndpoints(analyzed, options);
        }
        if (options.baseline && !options.check) {
          throw new CliError("INVALID_ARGUMENT", "--baseline 需要与 --check 一起使用", 2);
        }
        if (options.check && options.stdout) {
          throw new CliError("INVALID_ARGUMENT", "--check 不能与 --stdout 同时使用", 2);
        }
        if (options.check && options.output) {
          throw new CliError("INVALID_ARGUMENT", "--check 不写输出文件，不能与 --output 同时使用", 2);
        }
        warnings = analyzed.warnings;
        if (options.check) {
          const diff = await checkResult(analyzed, resolved, options);
          if (diff.summary.breaking > 0) {
            throw new CliError(
              "BREAKING_CHANGES_DETECTED",
              `检测到 ${diff.summary.breaking} 项破坏性 API 变更`,
              6,
              false,
              undefined,
              diff
            );
          }
          result = diff;
          break;
        }
        result = await exportResult(analyzed, resolved, options, controller.signal);
        break;
      }
      case "sync": {
        const analyzed = await analyzeSelected(resolved, options, controller.signal);
        ensureEndpoints(analyzed, options);
        if (options.check || options.baseline) {
          throw new CliError("INVALID_ARGUMENT", "--baseline / --check 仅用于 export 命令", 2);
        }
        validateSyncConfig(resolved, options);
        const scope = scopeType(options);
        // 删除传播只在「整个工作区 + 默认扫描范围」时生效:子集同步或 --include/--exclude
        // 收窄扫描都会让 Apifox 把范围外仍存在的接口当成未匹配删除,必须显式关闭。
        const deletionScope = resolveDeletionScope({
          requested: options.deleteUnmatchedResources ?? resolved.config.deleteUnmatchedResources,
          scopeType: scope,
          include: resolved.config.include,
          exclude: resolved.config.exclude,
        });
        const deleting = deletionScope.enabled;
        const deletionNotice = deletionScope.notice;
        // 开关被守卫关掉必须让人看见:否则「配置开着却没删」会被误读成功能失效
        if (deletionNotice) {
          process.stderr.write(`api2apifox: ${deletionNotice}\n`);
        }
        let deletions: DeletionPreview | undefined;
        // 「仅同步变更」与删除传播互斥(syncService 强制忽略删除):预览拉远端快照没有意义,
        // 但必须让用户知道删除被忽略了,避免「配置开着却没删」被误读成功能失效
        if (deleting && options.incremental && !options.noIncremental) {
          process.stderr.write("api2apifox: 「仅同步变更」不执行删除传播,deleteUnmatchedResources 本次忽略(删除请用普通全量同步)\n");
        }
        // dry-run 承诺「不联网」:不预览、不导入
        if (deleting && !options.dryRun && !(options.incremental && !options.noIncremental)) {
          // 破坏性操作前必须给出「将删除什么」:拉不到远端就失败,不带着未知范围去删
          deletions = await previewDeletions({
            config: resolved.config,
            token: resolved.token ?? "",
            analyzed,
            signal: controller.signal,
            onRetry: (events) => retries.push(...events),
          });
        }
        if (!options.dryRun) {
          await confirmSync(resolved, analyzed, options, deletions);
        }
        const baselineStore =
          resolved.config.syncBaseline !== false ? fileBaselineStore(resolved.config.projectRoot) : undefined;
        const synced = await syncProject({
          config: resolved.config,
          token: resolved.token ?? "",
          analyzed,
          dryRun: options.dryRun,
          deleteUnmatchedResources: options.deleteUnmatchedResources,
          deletions,
          incrementalOnly: options.incremental && !options.noIncremental,
          baselineStore,
          baselineScopeKey: baselineScopeKey(scope, {
            files: options.files,
            endpoints: options.endpoints,
            tags: options.tags,
            pathPrefixes: options.pathPrefixes,
          }),
          scopeType: scope,
          scopeFilters: scopeFilters(options),
          signal: controller.signal,
          onRetry: (events) => retries.push(...events),
        });
        result = {
          ...synced,
          ...(deletions ? { deletions } : {}),
          ...(deletionNotice ? { notices: [deletionNotice] } : {}),
        };
        warnings = [...analyzed.warnings, ...(deletionNotice ? [deletionNotice] : [])];
        // 真实同步落地后生成浏览器报告页(部分失败也要展示,便于排查);--no-report 可关闭
        if (!options.dryRun && !options.noReport) {
          const reportPath = await writeReportAndOpen(buildCliSyncReport({ synced, analyzed, resolved }));
          if (reportPath) {
            result = { ...synced, reportPath };
          }
        }
        if (hasImportFailures(synced)) {
          throw new CliError("IMPORT_PARTIAL_FAILURE", "Apifox 导入完成，但存在失败项", 6, false, undefined, result);
        }
        break;
      }
    }
    outputSuccess(options, result, [...warnings, ...retryWarnings(retries)], Date.now() - startedAt);
    return 0;
  } catch (error) {
    const cliError = toCliError(error);
    // doctor 的失败信封本身就是体检报告（error.details 是 DoctorReport），
    // 文本模式要把逐项结论打出来，而不是只报一行汇总。
    if (options?.command === "doctor" && cliError.code === "DOCTOR_CHECKS_FAILED" && (options.format ?? requestedFormat) !== "json") {
      writeText(formatDoctorReport(cliError.details as DoctorReport));
    }
    if ((options?.format ?? requestedFormat) !== "json" && isBreakingDiff(cliError)) {
      writeText(formatDiffText(cliError.details as ApiDiffResult));
    }
    outputFailure(options, cliError, Date.now() - startedAt, requestedFormat, retryWarnings(retries));
    return cliError.exitCode;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}

function isBreakingDiff(error: CliError): boolean {
  return error.code === "BREAKING_CHANGES_DETECTED" && error.details !== undefined;
}

async function analyzeSelected(
  resolved: ResolvedConfigResult,
  options: CliOptions,
  signal: AbortSignal
): Promise<ProjectAnalysisResult> {
  return analyzeProject({
    config: resolved.config,
    files: options.files,
    endpoints: options.endpoints,
    tags: options.tags,
    pathPrefixes: options.pathPrefixes,
    signal,
  });
}

function ensureEndpoints(analyzed: ProjectAnalysisResult, options: CliOptions): void {
  if (analyzed.scannedFiles === 0) {
    throw new CliError("NO_JAVA_FILES", "没有扫描到任何 Java 源文件，请检查 include/exclude 配置", 3);
  }
  if (!analyzed.endpoints.length) {
    const filtered =
      options.files.length || options.endpoints.length || options.tags.length || options.pathPrefixes.length;
    const code = filtered ? "NO_ENDPOINT_MATCHED" : "NO_ENDPOINTS_FOUND";
    throw new CliError(code, "未发现符合范围的 REST 接口", 3);
  }
}

function scanResult(
  analyzed: ProjectAnalysisResult,
  resolved: ResolvedConfigResult,
  options: CliOptions
): Record<string, unknown> {
  const schemas = analyzed.spec.components?.schemas ?? {};
  return {
    projectRoot: analyzed.projectRoot,
    scannedFiles: analyzed.scannedFiles,
    skippedFiles: analyzed.skippedFiles,
    endpointCount: analyzed.endpoints.length,
    schemaCount: Object.keys(schemas).length,
    scope: scopeResult(analyzed, options),
    endpoints: analyzed.endpoints.map((endpoint): EndpointSummary => ({
      method: endpoint.method,
      path: endpoint.path,
      summary: endpoint.summary,
      folder: folderOfEndpoint(endpoint, resolved),
      controller: endpoint.controller,
      file: relativeFile(analyzed.projectRoot, endpoint.fsPath),
      line: endpoint.methodRange?.startLine,
      flavor: endpoint.flavor,
    })),
  };
}

async function exportResult(
  analyzed: ProjectAnalysisResult,
  resolved: ResolvedConfigResult,
  options: CliOptions,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  if (options.stdout) {
    if (options.format === "json") {
      throw new CliError("INVALID_ARGUMENT", "--stdout 不能与 --format json 同时使用", 2);
    }
    process.stdout.write(`${JSON.stringify(analyzed.spec, null, 2)}\n`);
    return { stdout: true, endpointCount: analyzed.endpoints.length, scope: scopeResult(analyzed, options) };
  }
  const output = path.resolve(resolved.config.projectRoot, options.output ?? resolved.config.exportPath);
  if (fs.existsSync(output) && !options.force) {
    throw new CliError("OUTPUT_EXISTS", `输出文件已存在:${output}，使用 --force 覆盖`, 2);
  }
  if (signal.aborted) {
    throw new CliError("CANCELLED", "操作已取消", 130);
  }
  await fs.promises.mkdir(path.dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, `${JSON.stringify(analyzed.spec, null, 2)}\n`, "utf8");
    if (signal.aborted) {
      throw new CliError("CANCELLED", "操作已取消", 130);
    }
    await fs.promises.rename(temporary, output);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    output,
    endpointCount: analyzed.endpoints.length,
    schemaCount: Object.keys(analyzed.spec.components?.schemas ?? {}).length,
    scope: scopeResult(analyzed, options),
  };
}

/**
 * export --check：把当前生成的 OpenAPI 与基线文件按「操作 + schema」比对。
 * 基线缺失或非法必须显式失败，不能静默当作无变更通过。
 */
async function checkResult(
  analyzed: ProjectAnalysisResult,
  resolved: ResolvedConfigResult,
  options: CliOptions
): Promise<ApiDiffResult> {
  if (!options.baseline) {
    throw new CliError("BASELINE_REQUIRED", "--check 需要 --baseline <file> 指定基线 OpenAPI 文件", 2);
  }
  const baselinePath = path.resolve(resolved.config.projectRoot, options.baseline);
  let raw: string;
  try {
    raw = await fs.promises.readFile(baselinePath, "utf8");
  } catch {
    throw new CliError("BASELINE_NOT_FOUND", `基线文件不存在或不可读:${baselinePath}`, 2);
  }
  let baseline: unknown;
  try {
    baseline = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      "BASELINE_INVALID",
      `基线文件不是合法 JSON:${baselinePath}（${error instanceof Error ? error.message : String(error)}）`,
      2
    );
  }
  if (!isOpenApiDocument(baseline)) {
    throw new CliError("BASELINE_INVALID", `基线文件不是有效的 OpenAPI 文档（缺少 paths 对象）:${baselinePath}`, 2);
  }
  return diffOpenApiScoped(baseline, analyzed.spec, baselinePath, selectionScope(analyzed, options));
}

function isOpenApiDocument(value: unknown): boolean {
  return typeof value === "object" && value !== null && typeof (value as { paths?: unknown }).paths === "object";
}

/**
 * 过滤参数只产出子集；比对范围必须收敛到同一选择，否则未选中的接口会被误报成删除。
 * --endpoint 的选取范围可由参数本身确定（因此仍能检测选中接口被删）；
 * --file 只能从当前分析结果反推路径，用于避免误报，但无法检测「文件里最后一个接口被删」。
 */
function selectionScope(
  analyzed: ProjectAnalysisResult,
  options: CliOptions
): Map<string, Set<string>> | undefined {
  if (options.endpoints.length) {
    const scope = new Map<string, Set<string>>();
    for (const raw of options.endpoints) {
      const trimmed = raw.trim();
      const separator = trimmed.indexOf(" ");
      if (separator <= 0) {
        continue;
      }
      const method = trimmed.slice(0, separator).toUpperCase();
      const apiPath = trimmed.slice(separator + 1).trim();
      const methods = scope.get(apiPath) ?? new Set<string>();
      methods.add(method);
      scope.set(apiPath, methods);
    }
    return scope;
  }
  if (!options.files.length) {
    return undefined;
  }
  const scope = new Map<string, Set<string>>();
  for (const endpoint of analyzed.endpoints) {
    const methods = scope.get(endpoint.path) ?? new Set<string>();
    methods.add(endpoint.method.toUpperCase());
    scope.set(endpoint.path, methods);
  }
  return scope;
}

function validateSyncConfig(resolved: ResolvedConfigResult, options: CliOptions): void {
  if (resolved.config.projectId <= 0) {
    throw new CliError("PROJECT_ID_REQUIRED", "sync 需要 projectId，可通过配置、环境变量或 --project-id 提供", 2);
  }
  if (!options.dryRun && !resolved.token) {
    throw new CliError("TOKEN_REQUIRED", "sync 需要 API2APIFOX_TOKEN 环境变量或 --token", 2);
  }
}

async function confirmSync(
  resolved: ResolvedConfigResult,
  analyzed: ProjectAnalysisResult,
  options: CliOptions,
  deletions?: DeletionPreview
): Promise<void> {
  const destructive = deletions?.hasDeletions === true;
  // 删除清单必须先落到 stderr:即使调用方带了 --yes,也要能在日志里看到到底删了什么
  if (destructive) {
    for (const line of deletionPreviewLines(deletions!)) {
      process.stderr.write(`${line}\n`);
    }
  } else if (deletions) {
    // 空预览同样是结论:镜像同步会开启,但这次没有东西会被删
    process.stderr.write("删除传播已开启:本次没有将被删除的接口或数据模型\n");
  }
  if (options.yes) {
    return;
  }
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new CliError(
      "CONFIRMATION_REQUIRED",
      destructive
        ? "非交互环境执行删除传播必须显式传入 --yes(删除清单见 stderr)"
        : "非交互环境执行同步必须显式传入 --yes",
      2
    );
  }
  const prompt = destructive
    ? `将 ${analyzed.endpoints.length} 个接口同步到 Apifox 项目 ${resolved.config.projectId}，` +
      `并${deletionPreviewSummary(deletions!)}（不可撤销），继续？ [y/N] `
    : `将 ${analyzed.endpoints.length} 个接口同步到 Apifox 项目 ${resolved.config.projectId}，继续？ [y/N] `;
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(prompt)).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      throw new CliError("CANCELLED", "用户取消同步", 130);
    }
  } finally {
    rl.close();
  }
}

/**
 * watch：每轮按 --watch-command 跑一次 export 或 sync（Issue #51）。
 * 单轮失败只累计 failedRuns，不退出；Ctrl+C 或 --watch-max-runs 正常结束。
 */
async function watchLoop(
  resolved: ResolvedConfigResult,
  options: CliOptions,
  signal: AbortSignal
): Promise<WatchResult & { action: "export" | "sync" }> {
  const projectRoot = resolved.config.projectRoot;
  const write = (line: string) => process.stderr.write(`${line}\n`);
  const scope = scopeType(options);
  if (options.watchAction === "sync" && (options.deleteUnmatchedResources ?? resolved.config.deleteUnmatchedResources)) {
    // 删除是破坏性操作，需要「先预览再确认」；watch 每轮无人值守，不能删。
    write("[watch] 注意：watch 模式不做删除同步，deleteUnmatchedResources 已忽略；需要删除请单独跑一次 sync");
  }
  // 全量分析（增量解析属 #9/#47 范畴）；changed 仅用于状态日志，不改变解析范围
  const run = async (_changed: string[]): Promise<{ ok: boolean; summary: string }> => {
    try {
      const analyzed = await analyzeSelected(resolved, options, signal);
      ensureEndpoints(analyzed, options);
      if (options.watchAction === "export") {
        const out = await exportResult(analyzed, resolved, options, signal);
        return { ok: true, summary: `${analyzed.endpoints.length} 个接口 -> ${String(out.output ?? "stdout")}` };
      }
      const watchBaselineStore =
        resolved.config.syncBaseline !== false ? fileBaselineStore(resolved.config.projectRoot) : undefined;
      const synced = await syncProject({
        config: resolved.config,
        token: resolved.token ?? "",
        analyzed,
        dryRun: options.dryRun,
        // 无人值守轮次绝不删除；删除必须走一次性 sync 的预览+确认
        deleteUnmatchedResources: false,
        baselineStore: watchBaselineStore,
        baselineScopeKey: baselineScopeKey(scope, {
          files: options.files,
          endpoints: options.endpoints,
          tags: options.tags,
          pathPrefixes: options.pathPrefixes,
        }),
        scopeType: scope,
        scopeFilters: scopeFilters(options),
        signal,
      });
      const failed = hasImportFailures(synced);
      return {
        ok: !failed,
        summary: `项目 ${synced.target.projectId}，${synced.scope.endpointCount} 个接口${failed ? "，存在失败项" : ""}`,
      };
    } catch (error) {
      return { ok: false, summary: error instanceof Error ? error.message : String(error) };
    }
  };

  const watch = (onChange: (paths: string[]) => void) => {
    const watcher = fs.watch(projectRoot, { recursive: true }, (_event, filename) => {
      if (!filename) {
        return;
      }
      onChange([path.resolve(projectRoot, filename.toString())]);
    });
    // fs.watch 的错误(如 inotify 句柄耗尽)默认会抛出；监听场景下只报告不中断，
    // 但必须让人看见，否则「一直没反应」会被误读成没有变更。
    watcher.on("error", (error) => write(`[watch] 监听出错:${error.message}`));
    // 注册完成后再宣告监听：调用方(含测试)看到这行就可以安全改文件，不会漏事件
    write(
      `[watch] 监听 ${projectRoot}（${options.watchAction}，防抖 ${options.watchDebounceMs}ms，${
        options.watchMaxRuns > 0 ? `最多 ${options.watchMaxRuns} 轮` : "Ctrl+C 退出"
      }）`
    );
    return { close: () => watcher.close() };
  };
  const result = await runWatch(
    {
      projectRoot,
      debounceMs: options.watchDebounceMs,
      maxRuns: options.watchMaxRuns,
      include: resolved.config.include,
      exclude: resolved.config.exclude,
      run,
      log: write,
      signal,
    },
    { watch }
  );
  write(
    `[watch] 退出：共 ${result.runs} 轮（成功 ${result.okRuns} / 失败 ${result.failedRuns}），变更文件 ${result.changedFiles} 个`
  );
  return { ...result, action: options.watchAction };
}

/**
 * doctor：逐项体检（只读）。鉴权/项目归属失败不中断其余检查——
 * 用户最需要的是「一次看到所有问题」，而不是修一个再撞下一个。
 */
async function doctorResult(
  resolved: ResolvedConfigResult,
  analyzed: ProjectAnalysisResult,
  repos: string[],
  signal: AbortSignal
): Promise<DoctorReport> {
  const collector = new DoctorCollector();
  checkConfig(resolved, collector);
  if (signal.aborted) {
    throw new CliError("CANCELLED", "操作已取消", 130);
  }
  await checkAuthAndProject(resolved, collector);
  checkDependencies(analyzed, collector, repos);
  checkScan(analyzed, collector);
  return collector.report();
}

function configResult(resolved: ResolvedConfigResult, projectSource: "default" | "cli"): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(resolved.config)) {
    if (key === "projectRoot") {
      fields[key] = { value, source: projectSource };
    } else {
      fields[key] = { value, source: resolved.sources[key as keyof typeof resolved.sources] };
    }
  }
  fields.token = { configured: Boolean(resolved.token), source: resolved.tokenSource };
  return { configFile: resolved.configFile, fields };
}

function configOverrides(options: CliOptions): ConfigOverrides {
  return {
    configFile: options.configFile,
    token: options.token,
    projectId: options.projectId,
    endpointConflictBehavior: options.endpointConflictBehavior,
    schemaConflictBehavior: options.schemaConflictBehavior,
    include: options.includes.length ? options.includes : undefined,
    exclude: options.excludes.length ? options.excludes : undefined,
    dependencyRepos: options.dependencyRepos.length ? options.dependencyRepos : undefined,
    dependencyJars: options.dependencyJars.length ? options.dependencyJars : undefined,
    maxDependencyJars: options.dependencyMaxJars,
    cacheDir: options.cacheDir,
    cacheEnabled: options.noCache ? false : undefined,
    exportPath: options.output,
    timeoutMs: options.timeoutMs,
    retryCount: options.retryCount,
    updateFolderOfChangedEndpoint: options.updateFolderOfChangedEndpoint,
    deleteUnmatchedResources: options.deleteUnmatchedResources,
    openapiInfoVersion: options.openapiInfoVersion,
    conditionDocMode: options.conditionDocMode,
  };
}

function outputSuccess(options: CliOptions, result: unknown, warnings: string[], durationMs: number): void {
  if (options.command === "export" && options.stdout) {
    return;
  }
  if (options.format === "json") {
    const envelope: SuccessEnvelope = {
      schemaVersion: 1,
      ok: true,
      command: options.command ?? "help",
      version: VERSION,
      durationMs,
      result,
      warnings,
    };
    writeJson(envelope);
    return;
  }
  writeText(formatTextResult(options.command, result, options.quiet ? [] : warnings));
}

function outputFailure(
  options: CliOptions | undefined,
  error: CliError,
  durationMs: number,
  fallbackFormat: "text" | "json",
  warnings: string[] = []
): void {
  if ((options?.format ?? fallbackFormat) === "json") {
    const envelope: FailureEnvelope = {
      schemaVersion: 1,
      ok: false,
      command: options?.command ?? "unknown",
      version: VERSION,
      durationMs,
      error: {
        code: error.code,
        message: error.message,
        status: error.status,
        retryable: error.retryable,
        details: error.details,
      },
      warnings,
    };
    writeJson(envelope);
    return;
  }
  // 文本模式:重试告警不能只藏在 JSON 里,失败时一并写到 stderr
  for (const warning of warnings) {
    process.stderr.write(`api2apifox: ${warning}\n`);
  }
  process.stderr.write(`api2apifox: ${error.message}\n`);
}

/** doctor 体检报告的文本渲染：成功与失败信封共用 */
function formatDoctorReport(report: DoctorReport): string {
  const label = { ok: "OK", warn: "WARN", fail: "FAIL" } as const;
  const lines = report.checks.map((check) => {
    const head = `[${label[check.status]}] ${check.name}: ${check.message}`;
    return check.hint ? `${head}\n        建议: ${check.hint}` : head;
  });
  const fail = report.checks.filter((item) => item.status === "fail").length;
  const warn = report.checks.filter((item) => item.status === "warn").length;
  const summary = report.ok ? "体检通过" : "体检发现阻断项";
  return `${summary}（${fail} FAIL / ${warn} WARN）\n${lines.join("\n")}`;
}

function formatTextResult(command: CliOptions["command"], result: unknown, warnings: string[]): string {
  const value = result as Record<string, unknown>;
  const warningText = warnings.length ? `\n警告:\n${warnings.map((item) => `- ${item}`).join("\n")}` : "";
  if (command === "scan") {
    return `扫描完成: ${value.scannedFiles} 个 Java 文件，${value.endpointCount} 个接口，${value.schemaCount} 个模型${warningText}`;
  }
  if (command === "export") {
    if (value && typeof value === "object" && "summary" in value) {
      return `${formatDiffText(result as ApiDiffResult)}${warningText}`;
    }
    return `OpenAPI 已导出到 ${value.output}，共 ${value.endpointCount} 个接口${warningText}`;
  }
  if (command === "sync") {
    const sync = result as unknown as SyncResult & { reportPath?: string; deletions?: DeletionPreview };
    const base = sync.dryRun
      ? `同步预检完成:项目 ${sync.target.projectId}，${sync.scope.endpointCount} 个接口，未写入 Apifox`
      : `同步完成:项目 ${sync.target.projectId}，${sync.scope.endpointCount} 个接口`;
    const baselineText = sync.baseline ? formatBaselineText(sync.baseline) : "";
    const reportText = sync.reportPath ? `\n同步报告:${sync.reportPath}` : "";
    const deletionText = sync.deletions?.hasDeletions ? `\n${deletionPreviewSummary(sync.deletions)}` : "";
    return `${base}${baselineText}${deletionText}${reportText}${warningText}`;
  }
  if (command === "doctor") {
    return `${formatDoctorReport(result as DoctorReport)}${warningText}`;
  }
  if (command === "watch") {
    const w = result as WatchResult & { action: "export" | "sync" };
    return `watch 结束（${w.action}）：共 ${w.runs} 轮，成功 ${w.okRuns}，失败 ${w.failedRuns}，变更文件 ${w.changedFiles} 个${warningText}`;
  }
  return `${JSON.stringify(result, null, 2)}${warningText}`;
}

/** 基线差异 → 文本清单:四类各列出接口,过长列表截断到前 20 条 */
function formatBaselineText(baseline: NonNullable<SyncResult["baseline"]>): string {
  const sections: [string, { method: string; path: string; name: string }[]][] = [
    ["新增", baseline.added],
    ["已变更", baseline.changed],
    ["未变化", baseline.unchanged],
    ["源码已删除(Apifox 侧疑似过期)", baseline.removed],
  ];
  const head = baseline.hasBaseline ? "" : "\n本地基线:该范围首次同步,尚无上次成功记录(全部按新增处理)";
  const lines: string[] = [];
  for (const [label, items] of sections) {
    lines.push(`${label}: ${items.length} 个`);
    for (const item of items.slice(0, 20)) {
      lines.push(`  - ${item.method} ${item.path}${item.name ? `(${item.name})` : ""}`);
    }
    if (items.length > 20) {
      lines.push(`  … 其余 ${items.length - 20} 条见 JSON 输出`);
    }
  }
  if (baseline.schemasChanged) {
    lines.push("数据模型:有变更");
  }
  return `${head}\n基线差异:\n${lines.join("\n")}`;
}

function relativeFile(root: string, file: string): string {
  return path.relative(root, file).replace(/\\/g, "/");
}

/** 重试记录 → 用户可读告警:第几次、失败原因、等了多久、依据是什么 */
function retryWarnings(retries: RetryEvent[] | undefined): string[] {
  return (retries ?? []).map((event) => {
    const cause = event.status > 0 ? `HTTP ${event.status}` : "网络错误";
    const basis = event.delaySource === "retry-after" ? "按 Retry-After" : "指数退避";
    return `同步已重试第 ${event.attempt} 次(${cause},${basis}等待 ${event.delayMs}ms):${event.reason}`;
  });
}

/** result.scope:scan/export/sync 共用同一口径,无筛选时不输出 filters */
function scopeResult(analyzed: ProjectAnalysisResult, options: CliOptions): SyncResult["scope"] {
  const filters = scopeFilters(options);
  return {
    type: scopeType(options),
    endpointCount: analyzed.endpoints.length,
    ...(filters.length ? { filters } : {}),
  };
}

function scopeType(options: CliOptions): SyncResult["scope"]["type"] {
  const extras = (options.tags.length ? 1 : 0) + (options.pathPrefixes.length ? 1 : 0) +
    (options.files.length ? 1 : 0) + (options.endpoints.length ? 1 : 0);
  if (extras > 1) {
    return "selection";
  }
  if (options.tags.length) {
    return "tag";
  }
  if (options.pathPrefixes.length) {
    return "path";
  }
  if (options.endpoints.length) {
    return "endpoint";
  }
  return options.files.length ? "file" : "workspace";
}

/** result.scope.filters:scan/export/sync --dry-run 同一口径的实际范围描述 */
function scopeFilters(options: CliOptions): NonNullable<SyncResult["scope"]["filters"]> {
  const filters: NonNullable<SyncResult["scope"]["filters"]> = [];
  for (const value of options.tags) {
    filters.push({ kind: "tag", value });
  }
  for (const value of options.pathPrefixes) {
    filters.push({ kind: "path", value });
  }
  for (const value of options.files) {
    filters.push({ kind: "file", value });
  }
  for (const value of options.endpoints) {
    filters.push({ kind: "endpoint", value });
  }
  return filters;
}

/** 从原始 argv 兜底识别输出格式,供参数解析失败时仍能按调用方要求回报错误 */
function detectRequestedFormat(argv: string[]): "text" | "json" {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--format=json" || (argv[i] === "--format" && argv[i + 1] === "json")) {
      return "json";
    }
  }
  return "text";
}

const DEFAULT_INCLUDE_TEXT = "**/src/main/java/**/*.java";
const DEFAULT_EXCLUDE_TEXT = "**/target/**、**/build/**、**/src/test/**、**/sample/** 等 5 项";

/** 公共筛选参数说明：多个命令共用，避免各命令帮助文案彼此漂移 */
const FILTER_HELP = `  --file <path>             只保留该源文件（相对项目根或绝对路径）里的接口，可重复
  --endpoint <METHOD PATH>  只保留该接口，如 "GET /api/users"，可重复
  --tag <名称>              只保留该业务模块/Tag（@Api(tags)/@Tag(name) 或 x-apifox-folder 目录名）的接口，可重复
  --path-prefix <前缀>      只保留 OpenAPI path 以该前缀开头的接口（如 /api/v1/orders），可重复
  --include <glob>          扫描包含的 glob，可重复；传入即整体替换默认值 ${DEFAULT_INCLUDE_TEXT}
  --exclude <glob>          扫描排除的 glob，可重复；传入即整体替换默认值 ${DEFAULT_EXCLUDE_TEXT}`;

const COMMON_HELP = `  --project <dir>           项目根目录，默认当前目录
  --config <file>           配置文件，默认 <project>/.api2apifox.json
  --format text|json        输出格式，默认 text；json 时 stdout 只输出一个 JSON 信封
  --quiet                   text 模式隐藏非致命警告；json 信封内容不变`;

const HELP_FLAG = `  -h, --help                显示帮助`;

const FILTER_NOTE = `说明:
  --file / --endpoint / --tag / --path-prefix 是解析后过滤，不会减少扫描量；
  想加快速度请用 --include / --exclude 收敛范围。四种过滤可同时使用，命中条件为「交集」。
  --include / --exclude 不是追加：传入即整体替换默认列表，需要保留默认范围时请显式写全。`;

function helpText(command?: CliOptions["command"]): string {
  if (command) {
    return commandHelp(command);
  }
  return `api2apifox ${VERSION}

用法:
  api2apifox <command> [options]

命令:
  scan     扫描 Java 项目并输出接口摘要（只读，不联网）
  export   生成 OpenAPI JSON 文件（只读，不联网）
  sync     --dry-run 预检，或真正同步到 Apifox
  config   输出最终配置及其来源（Token 只显示是否已配置）
  doctor   只读体检：配置、令牌、项目归属、依赖发现与干跑扫描
  watch    监听 Java 源码变更，防抖后自动重新 export / sync

公共参数:
${COMMON_HELP}
${FILTER_HELP}
  --dependency-repo <dir>   额外的本地 Maven 仓库目录，可重复（传入即替换配置值）
  --dependency-jar <path>   显式依赖 jar 的绝对路径，可重复（传入即替换配置值）
  --dependency-max-jars <n> 依赖 jar 解析总数上限，默认 120；0 表示不做依赖解析
  --cache-dir <dir>         跨运行解析缓存目录；缺省在系统临时目录下按项目根隔离
  --no-cache                完全关闭跨运行解析缓存
  --timeout-ms <ms>         Apifox 请求等待上限，默认 300000
  --retry-count <n>         Apifox 请求失败后的重试次数，默认 2；0 表示完全关闭
  --openapi-version <ver>   OpenAPI info.version 显式值；缺省自动读取项目根 pom.xml 的 <version>，取不到时为 1.0.0
${HELP_FLAG}
  -v, --version             显示版本

退出码:
  0 成功        1 doctor 检出 FAIL   2 参数/配置/确认错误   3 没有 Java 文件或目标接口
  4 鉴权/权限   5 网络/超时/服务错误   6 导入部分失败或检测到破坏性 API 变更
  7 本地 I/O 或内部错误              130 取消

配置优先级: 命令行参数 > API2APIFOX_* 环境变量 > .api2apifox.json > 默认值

运行 api2apifox <command> --help 查看该命令的完整参数。`;
}

function commandHelp(command: NonNullable<CliOptions["command"]>): string {
  switch (command) {
    case "scan":
      return `api2apifox scan [options]

扫描 Java 项目并输出接口摘要。只读：不写文件、不联网。

选项:
${COMMON_HELP}
${FILTER_HELP}
${HELP_FLAG}

${FILTER_NOTE}
  没有匹配到接口时退出码为 3。`;
    case "export":
      return `api2apifox export [options]

把扫描结果导出为 OpenAPI 3.0 JSON。只读：不联网。

选项:
${COMMON_HELP}
  -o, --output <file>       输出文件，默认取配置 exportPath（openapi.gen.json）
  --force                   目标文件已存在时覆盖
  --stdout                  把 OpenAPI 直接写到 stdout（不能与 --format json 同时使用）
  --check                   基线比对模式：不写文件，按操作+schema 检测破坏性变更
  --baseline <file>         基线 OpenAPI 文件（相对项目根或绝对路径），必须与 --check 同用
${FILTER_HELP}
${HELP_FLAG}

${FILTER_NOTE}
  --check 检测到破坏性变更时退出码为 6（BREAKING_CHANGES_DETECTED），变更清单在 JSON 信封的 error.details。
  --check 只比对 --file / --endpoint 选中的范围；--file 无法检测「文件里最后一个接口被删」。
  --endpoint 选中的接口已被删除时按破坏性变更处理（退出码 6），而不是 NO_ENDPOINT_MATCHED（3）。`;
    case "sync":
      return `api2apifox sync [options]

把接口同步到 Apifox；加 --dry-run 只预检、不写入。

选项:
${COMMON_HELP}
  --dry-run                 只预检，不写入 Apifox（无需 token）
  --incremental             仅同步变更：相对本地基线的新增/已变更接口才进入导入包
  --no-incremental          关闭「仅同步变更」（与 --incremental 互斥）
  -y, --yes                 跳过交互确认；非交互环境必须显式传入
  --no-report               不生成并打开同步结果报告页（默认真实同步后在浏览器弹出总结）
  --project-id <id>         目标 Apifox 项目 ID
  --token <token>           Apifox 访问令牌，推荐改用 API2APIFOX_TOKEN 环境变量
  --endpoint-conflict <模式> 接口冲突处理：OVERWRITE_EXISTING | AUTO_MERGE | KEEP_EXISTING | CREATE_NEW
  --schema-conflict <模式>   数据模型冲突处理：取值同上
  --condition-doc-mode <模式> 同 method+path 条件路由(params/headers)被去重丢弃时的文档化：off | description | query
  --update-folder           覆盖已存在接口时同步更新其目录（默认开启）
  --no-update-folder        保持已存在接口的原目录，不随 tag/rootFolderName 迁移
  --delete-unmatched-resources  镜像同步：删除 Apifox 中「本次导入数据里不存在」的接口与数据模型
  --keep-unmatched-resources    只增改不删除（默认；覆盖配置文件里的开关）
  --timeout-ms <ms>         等待上限，默认 300000；首次全量导入偏慢，可调大
  --retry-count <n>         失败重试次数，默认 2（429/502/503/504、导入 403 互斥、瞬时网络错误）；0 关闭
${FILTER_HELP}
${HELP_FLAG}

${FILTER_NOTE}
  --timeout-ms 只约束单次尝试；重试的退避等待（1s、3s）不计入该上限，总耗时另计。
  本地基线（配置 syncBaseline，默认开）：真实同步成功后按「项目 + 同步范围」记录接口摘要，
  存于项目根的 .api2apifox-sync-baseline.json；--dry-run 会附带与基线的差异清单
  （新增 / 已变更 / 未变化 / 源码已删除）。全量与 --file/--endpoint/--tag/--path-prefix
  等筛选同步各有独立基线分区，小范围同步不会冲刷整项目基线。
  --incremental 需要本地基线：首次同步无基线时按全量处理，数据模型变更也退回全量；
  相对基线零变化时不发请求。「仅同步变更」与删除传播互斥，deleteUnmatchedResources 会被忽略。
  --delete-unmatched-resources 是破坏性操作：同步前会先拉取 Apifox 现有接口与模型，把将被删除的清单
  打印到 stderr 并要求确认；远端拉不到时直接失败。它只在「整个工作区 + 默认扫描范围」时生效，
  --file / --endpoint 等局部同步、以及用 --include / --exclude 收窄扫描范围的同步都会自动关闭删除。
  对应配置键 deleteUnmatchedResources（默认 false）。
  返回 REQUEST_TIMEOUT 表示本地已停止等待，服务端可能仍在导入：请先查询目标项目确认结果，不要立即重试。`;
    case "config":
      return `api2apifox config [options]

输出每个配置字段的最终值与来源（default / file:... / env:... / cli），
Token 只显示是否已配置，不输出明文。

选项:
${COMMON_HELP}
${HELP_FLAG}`;
    case "doctor":
      return `api2apifox doctor [options]

只读体检：逐项检查配置、令牌鉴权、项目归属、依赖发现与干跑扫描，
输出 OK / WARN / FAIL 与修复建议。绝不写入 Apifox。

选项:
${COMMON_HELP}
${FILTER_HELP}
  --project-id <id>         待校验的 Apifox 项目 ID
  --token <token>           Apifox 访问令牌，推荐改用 API2APIFOX_TOKEN 环境变量
${HELP_FLAG}

退出码：全部 OK / 仅有 WARN 为 0；存在 FAIL 为 1。`;
    case "watch":
      return `api2apifox watch [options]

监听工作区 Java 源码变更，防抖后自动重新执行 export 或 sync。

选项:
${COMMON_HELP}
  --command <export|sync>        每轮执行的动作，默认 export（别名 --watch-command）
  --watch-debounce <ms>          变更合并窗口，默认 800
  --watch-max-runs <n>           最多执行轮次（0 = 一直监听，默认 0）
  --project-id <id>              --command sync 时的目标项目
  --token <token>                --command sync 时的令牌（推荐 API2APIFOX_TOKEN）
  --dry-run                      --command sync 时只预检，不写入
  -y, --yes                      --command sync 时每轮自动写入，必须显式传入
${FILTER_HELP}
${HELP_FLAG}

${FILTER_NOTE}
  每轮输出一行状态（含本轮变更文件数与结果）；Ctrl+C 优雅退出并打印统计。
  每轮都是全量分析（增量解析见 #9/#47），变更文件数只用于状态展示。
  watch 不执行删除同步：需要 deleteUnmatchedResources 时请单独跑一次 sync。
  --watch-max-runs 供 CI/测试使用，达到轮次后正常退出。`;
  }
}

if (require.main === module) {
  void runCli().then((code) => {
    process.exitCode = code;
  });
}

// 供测试与脚本复用(不影响 CLI 执行语义:主入口仍由 require.main 保护)
export { buildCliSyncReport, renderReportHtml, syncReportPath } from "./report";
export { matchesWatchScope, runWatch } from "./watch";
