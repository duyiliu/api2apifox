import { parseControllers } from "./java/controllerParser";
import { EndpointInfo, MappingCondition, ParameterInfo, SourceFile } from "./java/model";
import { ClassInfo } from "./java/model";
import { buildIndex, parseJava, ParsedFile } from "./java/typeIndex";
import type { ParseCacheStore } from "./core/diskCache";
import { buildOpenApi, OpenApiSpec } from "./openapi/builder";
import { HelperProperties } from "./config/helperProperties";

/**
 * 同 method+path 的跨风格重复(如 Feign 接口与 Controller 声明了同一接口):
 * 保留 Spring MVC Controller 版本(文档的 source of truth),其余丢弃。
 * 不去重会导致上传时把 Controller 接口传进 Feign 接口名的目录。
 *
 * 同 flavor 的同 method+path 重复分两种:
 *  - 带 params/headers 路由条件的条件路由(如同一个 Controller 的 @GetMapping(params="v=1") 与
 *    @GetMapping(params="v=2")):OpenAPI 的 method+path 键无法区分,只保留先出现者,
 *    丢弃项记录在 dropped 里由调用方产出告警/可选写入文档,不再静默。
 *  - 无条件的真重复:保持现状静默语义(Spring sticky),不产生 dropped 记录。
 */
export function dedupeEndpoints(endpoints: EndpointInfo[]): EndpointInfo[] {
  return dedupeEndpointsWithDropped(endpoints).kept;
}

export interface DedupeResult {
  kept: EndpointInfo[];
  /** 同 method+path 同 flavor 冲突下被丢弃的端点(顺序与输入一致) */
  dropped: EndpointInfo[];
}

export function dedupeEndpointsWithDropped(endpoints: EndpointInfo[]): DedupeResult {
  const seen = new Map<string, EndpointInfo>();
  const dropped: EndpointInfo[] = [];
  for (const ep of endpoints) {
    const key = `${ep.method} ${ep.path}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, ep);
      continue;
    }
    if (existing.flavor !== "spring-mvc" && ep.flavor === "spring-mvc") {
      seen.set(key, ep);
    } else if (existing.flavor === ep.flavor) {
      dropped.push(ep);
    }
  }
  return { kept: [...seen.values()], dropped };
}

/** 条件路由文档化模式:off(默认)只告警;description 把条件写进描述;query 把条件提升为参数 */
export type ConditionDocMode = "off" | "description" | "query";

/** 端点是否声明了 params/headers 路由条件 */
function hasMappingConditions(ep: EndpointInfo): boolean {
  return !!ep.mappingConditions?.length;
}

/** 路由条件的可读文本(告警与描述共用):params="v=1"、"v=2";headers="X-V=1" */
function conditionTextOf(ep: EndpointInfo): string {
  return (ep.mappingConditions ?? [])
    .map((c) => `${c.kind}=${c.expressions.map((e) => `"${e}"`).join(",")}`)
    .join("; ");
}

/** dedupe 丢弃的条件路由端点告警:指明两处 Controller.method 与各自条件 */
function conditionDropWarnings(dropped: EndpointInfo[], kept: EndpointInfo[]): string[] {
  const keptByKey = new Map(kept.map((e) => [`${e.method} ${e.path}`, e]));
  const warnings: string[] = [];
  for (const ep of dropped) {
    if (!hasMappingConditions(ep)) {
      continue;
    }
    const winner = keptByKey.get(`${ep.method} ${ep.path}`);
    const winnerName = winner ? `${winner.controller}.${winner.methodName ?? winner.operationId}` : "(未知)";
    warnings.push(
      `${ep.controller}.${ep.methodName ?? ep.operationId}: 条件路由与 ${winnerName} 冲突(${ep.method} ${ep.path}),` +
        `已按声明顺序保留 ${winnerName};被丢弃条件:${conditionTextOf(ep)};` +
        `保留方条件:${winner && hasMappingConditions(winner) ? conditionTextOf(winner) : "无"}`
    );
  }
  return warnings;
}

/**
 * 把单条 Spring 条件表达式转成参数描述。
 * 支持 `name`、`!name`、`name=value`、`name!=value`;其余形态返回 undefined(表达式原文进描述)。
 */
function parseConditionParam(
  raw: string,
  kind: MappingCondition["kind"]
): { name: string; in: "query" | "header"; enumValue?: string } | undefined {
  const trimmed = raw.trim();
  const match = /^(!?)([A-Za-z0-9_\-.]+)\s*(?:(!?=)\s*(.+))?$/.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const [, neg, rawName, op, rawValue] = match;
  const name = rawName.trim();
  if (!name) {
    return undefined;
  }
  const loc: "query" | "header" = kind === "headers" ? "header" : "query";
  if (!op || rawValue === undefined) {
    return { name, in: loc };
  }
  const value = rawValue.trim().replace(/^["']|["']$/g, "");
  // 仅正条件 name=value 保守标注单值 enum;!= 与 !name 没有确定取值
  const enumValue = neg === "!" || op === "!=" ? undefined : value;
  return { name, in: loc, enumValue };
}

/**
 * 应用条件路由文档化(作用于 dedupe 后被丢弃的同 flavor 条件端点,以及保留端点):
 *  - description:把被丢弃接口的条件文本追加进保留端点的描述;
 *  - query:在 description 基础上,额外把可解析为参数名的条件提升为 query/header 参数
 *    (required,单值条件保守标注 enum);
 *  - off/未设置:不改任何端点(仅告警,历史语义)。
 * 返回新的保留端点列表(浅拷贝后修改,不改入参)。
 */
function applyConditionDoc(kept: EndpointInfo[], dropped: EndpointInfo[], mode: ConditionDocMode | undefined): EndpointInfo[] {
  if (!mode || mode === "off") {
    return kept;
  }
  const keptOut = kept.map((e) => ({ ...e }));
  const keptOutByKey = new Map(keptOut.map((e) => [`${e.method} ${e.path}`, e]));
  for (const ep of dropped) {
    if (!hasMappingConditions(ep)) {
      continue;
    }
    const target = keptOutByKey.get(`${ep.method} ${ep.path}`);
    if (!target) {
      continue;
    }
    const droppedName = `${ep.controller}.${ep.methodName ?? ep.operationId}`;
    const note =
      `条件路由:${droppedName}(仅当 ${conditionTextOf(ep)} 时生效)` +
      `与本接口共用 ${ep.method} ${ep.path},未单独生成 operation`;
    target.description = target.description ? `${target.description}\n${note}` : note;
    if (mode === "query") {
      for (const cond of ep.mappingConditions ?? []) {
        const loc: "query" | "header" = cond.kind === "headers" ? "header" : "query";
        for (const expr of cond.expressions) {
          const parsed = parseConditionParam(expr, cond.kind);
          const label = `路由条件 ${cond.kind}="${expr}"(${droppedName})`;
          if (!parsed) {
            target.description += `\n无法参数化的路由条件:${label}`;
            continue;
          }
          const existingParam = target.parameters.find((p) => p.name === parsed.name && p.in === loc);
          if (existingParam) {
            existingParam.description = existingParam.description
              ? `${existingParam.description}\n${label}`
              : label;
            continue;
          }
          const param: ParameterInfo = {
            name: parsed.name,
            in: loc,
            typeText: "String",
            required: true,
            description: label,
            annotations: [],
          };
          if (parsed.enumValue !== undefined) {
            // 单值条件保守标注 enum(经 extension 字段进 schema,builder 侧处理)
            param.description += `(取值 ${parsed.enumValue})`;
            param.enumValue = parsed.enumValue;
          }
          target.parameters.push(param);
        }
      }
    }
  }
  return keptOut;
}

export interface AnalyzeOptions {
  title: string;
  /** OpenAPI info.version;未指定时保持历史默认 "1.0.0" */
  openapiInfoVersion?: string;
  /** 简单名为 Page 的分页包装展开风格 */
  pageStyle?: "spring-data" | "mybatis-plus";
  /** .apifox-helper.properties 规则 */
  rules?: HelperProperties;
  /** 枚举字段自动追加「(枚举类:X)」(默认关) */
  enumFieldDoc?: boolean;
  /** 鉴权注解的输出方式:description(默认) 追加到接口描述尾部;extension 写入 x-permission/x-roles */
  securityDocMode?: "description" | "extension";
  /**
   * 同 method+path 条件路由(params/headers)被 dedupe 丢弃时的文档化方式:
   * off(默认)仅告警;description 把条件写进保留端点描述;query 再把可解析条件提升为 required 参数。
   */
  conditionDocMode?: ConditionDocMode;
  /** 是否解析 Spring 6 声明式 HTTP 客户端(@HttpExchange + @GetExchange/...),默认关。 */
  includeHttpExchange?: boolean;
  /** 接口路径前缀(按 Controller 源文件取所属模块);未命中或为空时不拼接(与旧行为一致) */
  pathPrefixOf?: (fsPath: string) => string;
  /** 前缀来源与解析失败(如 `已应用 context-path=/api-xxx（application.yml）`),并入 warnings 让用户可见 */
  pathPrefixWarnings?: string[];
  /** 接口目录:x-apifox-folder(优先于 tags 用于 Apifox 建目录) */
  folderOf?: (ep: EndpointInfo) => string;
  /** 源码未覆盖的类型,从依赖 jar 的 .class 按需解析(框架类识别) */
  jarLookup?: (simpleName: string) => ClassInfo | undefined;
  /**
   * 结果级缓存键:外部配置(如目录命名、依赖 jar 索引)无法从源码派生时由调用方汇总。
   * 与 title/pageStyle/rules/enumFieldDoc 一起参与缓存失效判断。
   */
  cacheKey?: string;
  /**
   * 跨运行解析缓存(Issue #47):内容未变的文件直接复用 CST,跳过 java-parser。
   * 只影响性能不影响结果——缓存命中产物与 parseJava 的输出同构(序列化往返见 cstCodec)。
   */
  parseCache?: ParseCacheStore;
}

export interface AnalyzeOutput {
  spec: OpenApiSpec;
  endpoints: EndpointInfo[];
  warnings: string[];
}

/** 给接口路径拼接真实前缀(空前缀直接返回原路径,保证零差异) */
export function withPathPrefix(path: string, prefix: string | undefined): string {
  const trimmed = (prefix ?? "").trim();
  const normalized = trimmed && trimmed !== "/" ? `/${trimmed.replace(/^\/+|\/+$/g, "")}`.replace(/\/{2,}/g, "/") : "";
  if (!normalized) {
    return path;
  }
  const joined = `${normalized}${path.startsWith("/") ? path : `/${path}`}`.replace(/\/{2,}/g, "/");
  return joined === "" ? "/" : joined;
}

/** 按 Controller 源文件(继承接口时为 Controller 自身文件)补齐前缀 */
function applyPathPrefix(endpoints: EndpointInfo[], pathPrefixOf?: (fsPath: string) => string): EndpointInfo[] {
  if (!pathPrefixOf) {
    return endpoints;
  }
  return endpoints.map((ep) => {
    const prefix = pathPrefixOf(ep.ownerFsPath ?? ep.fsPath);
    const path = withPathPrefix(ep.path, prefix);
    return path === ep.path ? ep : { ...ep, path };
  });
}

export function filterWarningsForEndpoints(warnings: string[], kept: EndpointInfo[]): string[] {
  const keptControllers = new Set(kept.map((e) => e.controller));
  const keptOperations = new Set(kept.map((e) => `${e.controller}.${e.operationId}`));
  // 告警正文按 Controller.methodName 书写(controllerParser 的 warnings)。
  // methodName 是可选字段:继承/下游重建的端点可能没有它,此时从 operationId
  // (`Controller_method` 口径)反推方法名。此前直接用 operationId 拼接,
  // 兜底键变成 `Controller.Controller_method`,parser 口径告警(C-D4)被静默丢弃。
  const methodNameOf = (e: EndpointInfo): string => {
    if (e.methodName) return e.methodName;
    const prefix = `${e.controller}_`;
    return e.operationId.startsWith(prefix) ? e.operationId.slice(prefix.length) : e.operationId;
  };
  const keptMethodNames = new Set(kept.map((e) => `${e.controller}.${methodNameOf(e)}`));

  return warnings.filter((w) => {
    // 形式 1: "UserController.patchUser: ..."
    const methodMatch = /^([A-Za-z0-9_$]+)\.([A-Za-z0-9_$]+)\s*[:：]/.exec(w);
    if (methodMatch) {
      const [, ctrl, method] = methodMatch;
      if (!keptControllers.has(ctrl)) {
        return false;
      }
      return keptOperations.has(`${ctrl}.${method}`) || keptMethodNames.has(`${ctrl}.${method}`);
    }
    // 形式 2: "UserController: ..." 或 "类 UserController 的字段 age: ..."
    const ctrlMatch = /(?:^|类\s*)([A-Za-z0-9_$]+Controller|[A-Za-z0-9_$]+Service)\b/.exec(w);
    if (ctrlMatch) {
      const [, ctrl] = ctrlMatch;
      return keptControllers.has(ctrl);
    }
    // 全局系统级告警保留
    return true;
  });
}

/** 解析失败文件转成用户可定位的告警(不阻断其余文件的接口提取) */
function parseErrorWarnings(parsed: ParsedFile[]): string[] {
  return parsed
    .filter((pf) => pf.parseError)
    .map((pf) => `${pf.fsPath}: Java 语法解析失败,已跳过该文件的接口提取(${pf.parseError})`);
}

/**
 * 汇总原始告警并做子集过滤。
 * 解析失败告警是**项目级事实**(坏文件可能正是用户想同步的文件),不属于任何接口,
 * 因此不参与 filterWarningsForEndpoints:其文本以文件路径开头,当路径是裸文件名
 * (如 `UserController.java: ...`)时会命中形式 1 正则被当成 `Controller.method`
 * 归属告警,在子集模式下被误删,用户看不到坏文件的存在。
 */
function collectWarnings(parsed: ParsedFile[], parseWarnings: string[], kept: EndpointInfo[], endpointFilter?: (ep: EndpointInfo) => boolean): string[] {
  const parseErrors = parseErrorWarnings(parsed);
  const others = [...new Set(parseWarnings)];
  const all = [...new Set([...parseErrors, ...others])];
  return endpointFilter ? [...new Set([...parseErrors, ...filterWarningsForEndpoints(others, kept)])] : all;
}

/**
 * 逐文件解析;有跨运行缓存时先查缓存(内容寻址,内容变了必然换键,不存在陈旧命中)。
 * 缓存读写异常一律静默回退直接解析——缓存是优化不是依赖。
 */
function parseFiles(files: SourceFile[], cache?: ParseCacheStore): ParsedFile[] {
  if (!cache) {
    return files.map((f) => parseJava(f.fsPath, f.content));
  }
  return files.map((f) => {
    try {
      const hit = cache.get(f.fsPath, f.content);
      if (hit) {
        return hit;
      }
    } catch {
      // 读缓存失败不影响解析
    }
    const parsed = parseJava(f.fsPath, f.content);
    try {
      cache.set(f.fsPath, f.content, parsed);
    } catch {
      // 写缓存失败不影响解析
    }
    return parsed;
  });
}

function run(files: SourceFile[], options: AnalyzeOptions, endpointFilter?: (ep: EndpointInfo) => boolean): AnalyzeOutput {
  const parsed = parseFiles(files, options.parseCache);
  const index = buildIndex(parsed);
  index.jarLookup = options.jarLookup;
  const parseResult = parseControllers(parsed, options.rules, index, { includeHttpExchange: options.includeHttpExchange });
  const deduped = dedupeEndpointsWithDropped(parseResult.endpoints);
  const all = applyPathPrefix(applyConditionDoc(deduped.kept, deduped.dropped, options.conditionDocMode), options.pathPrefixOf);
  const kept = endpointFilter ? all.filter(endpointFilter) : all;
  const filtered = { ...parseResult, endpoints: kept };
  const { spec } = buildOpenApi(filtered, index, {
    title: options.title,
    openapiInfoVersion: options.openapiInfoVersion,
    pageStyle: options.pageStyle,
    rules: options.rules,
    enumFieldDoc: options.enumFieldDoc,
    securityDocMode: options.securityDocMode,
    folderOf: options.folderOf,
  });
  const warnings = collectWarnings(
    parsed,
    [...parseResult.warnings, ...conditionDropWarnings(deduped.dropped, deduped.kept)],
    kept,
    endpointFilter
  );
  return { spec, endpoints: kept, warnings: mergePrefixWarnings(warnings, options) };
}

/** 前缀诊断是项目级事实(不归属任何接口),子集模式下也必须保留 */
function mergePrefixWarnings(warnings: string[], options: AnalyzeOptions): string[] {
  const extra = options.pathPrefixWarnings ?? [];
  return extra.length ? [...new Set([...extra, ...warnings])] : warnings;
}

/** 解析 -> 索引 -> 提取接口 -> 生成 OpenAPI(纯逻辑,便于测试) */
export function analyze(files: SourceFile[], options: AnalyzeOptions | string): AnalyzeOutput {
  const opts = typeof options === "string" ? { title: options } : options;
  return run(files, opts);
}

/** 只构建满足条件的接口子集(单接口/单文件同步用) */
export function analyzeSubset(files: SourceFile[], options: AnalyzeOptions, endpointFilter: (ep: EndpointInfo) => boolean): AnalyzeOutput {
  return run(files, options, endpointFilter);
}

/** 影响分析结果的配置指纹(函数型配置由调用方的 cacheKey 负责) */
function optionsCacheKey(opts: AnalyzeOptions): string {
  return JSON.stringify([
    opts.title,
    opts.openapiInfoVersion ?? "",
    opts.pageStyle ?? "",
    opts.enumFieldDoc ?? false,
    opts.securityDocMode ?? "",
    opts.conditionDocMode ?? "",
    String(opts.includeHttpExchange ?? false),
    (opts.pathPrefixWarnings ?? []).join("\u0000"),
    opts.cacheKey ?? "",
    opts.rules
      ? {
          files: opts.rules.files,
          warnings: opts.rules.warnings,
          entries: opts.rules.entries.map((e) => [e.key, e.cond ?? "", e.value, e.file, e.line]),
        }
      : null,
  ]);
}

/**
 * 带缓存的解析器:同一会话内,内容未变的文件不重复解析。
 * java-parser 单文件毫秒级,缓存只是优化,不影响正确性。
 */
export class AnalyzeCache {
  private readonly cache = new Map<string, { content: string; parsed: ParsedFile; version: number }>();
  /** 文件集代际:文件列表/顺序变化或任一文件重新解析时递增,作为结果缓存的 O(1) 签名 */
  private epoch = 0;
  /** 上一轮文件路径列表(含顺序),用于发现文件增删/重排 */
  private lastPaths: string[] = [];
  private lastResult?: { key: string; output: AnalyzeOutput };
  private readonly filterIds = new WeakMap<(ep: EndpointInfo) => boolean, number>();
  private nextFilterId = 0;

  /** 写入缓存条目时记录解析版本(= 当前代际),供上层判断缓存是否被复用 */
  private remember(fsPath: string, content: string, parsed: ParsedFile): void {
    this.epoch++;
    this.cache.set(fsPath, { content, parsed, version: this.epoch });
  }

  private parsedOf(files: SourceFile[]): ParsedFile[] {
    let changed = this.lastPaths.length !== files.length;
    if (!changed) {
      for (let i = 0; i < files.length; i++) {
        if (this.lastPaths[i] !== files[i].fsPath) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.lastPaths = files.map((f) => f.fsPath);
      this.epoch++;
      // 文件集变化时清掉不在新集合内的解析缓存:已删除/移出扫描范围的文件不会再被引用,避免长会话无界增长
      const alive = new Set(this.lastPaths);
      for (const key of this.cache.keys()) {
        if (!alive.has(key)) {
          this.cache.delete(key);
        }
      }
    }
    return files.map((f) => {
      const hit = this.cache.get(f.fsPath);
      if (hit && hit.content === f.content) {
        return hit.parsed;
      }
      const parsed = parseJava(f.fsPath, f.content);
      this.remember(f.fsPath, f.content, parsed);
      return parsed;
    });
  }

  private resultKey(opts: AnalyzeOptions, endpointFilter?: (ep: EndpointInfo) => boolean, filterKey?: string): string {
    let filterId: string | number = 0;
    if (endpointFilter) {
      if (filterKey !== undefined) {
        // 调用方给出稳定的语义键(如 file:/x/y.java):闭包身份每次新建,按函数身份计键必然 miss
        filterId = `k:${filterKey}`;
      } else {
        const known = this.filterIds.get(endpointFilter);
        if (known === undefined) {
          filterId = ++this.nextFilterId;
          this.filterIds.set(endpointFilter, filterId);
        } else {
          filterId = known;
        }
      }
    }
    return `${this.epoch}\u0000${optionsCacheKey(opts)}\u0000${filterId}`;
  }

  private runCached(files: SourceFile[], opts: AnalyzeOptions, endpointFilter?: (ep: EndpointInfo) => boolean, filterKey?: string): AnalyzeOutput {
    const parsed = this.parsedOf(files);
    const key = this.resultKey(opts, endpointFilter, filterKey);
    if (this.lastResult && this.lastResult.key === key) {
      // warnings 返回副本:syncToApifox 会原地 push 提示语,不能污染缓存结果
      return { ...this.lastResult.output, warnings: [...this.lastResult.output.warnings] };
    }
    const index = buildIndex(parsed);
    index.jarLookup = opts.jarLookup;
    const parseResult = parseControllers(parsed, opts.rules, index, { includeHttpExchange: opts.includeHttpExchange });
    const deduped = dedupeEndpointsWithDropped(parseResult.endpoints);
    const all = applyPathPrefix(applyConditionDoc(deduped.kept, deduped.dropped, opts.conditionDocMode), opts.pathPrefixOf);
    const kept = endpointFilter ? all.filter(endpointFilter) : all;
    const filtered = { ...parseResult, endpoints: kept };
    const { spec } = buildOpenApi(filtered, index, {
      title: opts.title,
      openapiInfoVersion: opts.openapiInfoVersion,
      pageStyle: opts.pageStyle,
      rules: opts.rules,
      enumFieldDoc: opts.enumFieldDoc,
      securityDocMode: opts.securityDocMode,
      folderOf: opts.folderOf,
    });
    const warnings = collectWarnings(
      parsed,
      [...parseResult.warnings, ...conditionDropWarnings(deduped.dropped, deduped.kept)],
      kept,
      endpointFilter
    );
    const output = { spec, endpoints: kept, warnings: mergePrefixWarnings(warnings, opts) };
    // 缓存存副本:调用方(如 syncToApifox)会原地 push warnings,不能污染缓存
    this.lastResult = { key, output: { ...output, warnings: [...output.warnings] } };
    return output;
  }

  analyze(files: SourceFile[], options: AnalyzeOptions | string): AnalyzeOutput {
    const opts = typeof options === "string" ? { title: options } : options;
    return this.runCached(files, opts);
  }

  /**
   * 只构建满足条件的接口子集;与 analyze 共用 CST 缓存,勾选/单文件同步不再全量重解析。
   * endpointFilter 是每次调用新建的闭包时,传 filterKey(谓词内容对应的稳定语义键)
   * 才能让结果缓存命中;否则按函数身份计键必然 miss 退化为全量重算。
   */
  analyzeSubset(files: SourceFile[], options: AnalyzeOptions | string, endpointFilter: (ep: EndpointInfo) => boolean, filterKey?: string): AnalyzeOutput {
    const opts = typeof options === "string" ? { title: options } : options;
    return this.runCached(files, opts, endpointFilter, filterKey);
  }

  /** 单文件轻量解析(CodeLens 用,不做类型解析与去重);解析结果回写缓存并推进代际,防止结果缓存漏失效 */
  endpointsOfFile(fsPath: string, content: string): EndpointInfo[] {
    const hit = this.cache.get(fsPath);
    if (hit && hit.content === content) {
      return parseControllers([hit.parsed]).endpoints;
    }
    const parsed = parseJava(fsPath, content);
    this.remember(fsPath, content, parsed);
    return parseControllers([parsed]).endpoints;
  }
}

/** 找到包含给定源码 offset 的接口(单接口上传) */
export function endpointAt(endpoints: EndpointInfo[], fsPath: string, offset: number): EndpointInfo | undefined {
  const inFile = endpoints.filter((e) => e.fsPath === fsPath && e.methodRange);
  // 包含光标的声明优先;否则取光标之前最近的一个
  const containing = inFile.find((e) => offset >= e.methodRange!.startOffset && offset <= e.methodRange!.endOffset);
  if (containing) {
    return containing;
  }
  let best: EndpointInfo | undefined;
  for (const e of inFile) {
    if (e.methodRange!.startOffset <= offset && (!best || e.methodRange!.startOffset > best.methodRange!.startOffset)) {
      best = e;
    }
  }
  return best;
}
