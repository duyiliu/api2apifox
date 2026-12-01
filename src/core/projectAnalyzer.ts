import * as fs from "node:fs";
import * as path from "node:path";
import { HelperProperties, loadPropertiesFiles } from "../config/helperProperties";
import { parsePomProjectVersion } from "../config/projectVersion";
import {
  defaultGradleCacheRoot,
  discoverMavenRepos,
  discoverWorkspaceModuleClassDirs,
  GradleCoordinate,
  JarClassIndex,
  parseGradleDependencies,
  parsePomDependencies,
  resolveDependencyJars,
} from "../java/jarIndex";
import { EndpointInfo } from "../java/model";
import { analyze, analyzeSubset } from "../pipeline";
import { createJarCache, createParseCache } from "./diskCache";
import { Diagnostic, ProjectAnalysisResult, ResolvedConfig } from "./types";
import { discoverSpringPathPrefixes, findProjectFiles, scanProject, throwIfAborted } from "./projectScanner";

export interface AnalyzeProjectRequest {
  config: ResolvedConfig;
  files?: string[];
  endpoints?: string[];
  /** 按业务模块/Tag 收敛:匹配 @Api(tags)/@Tag(name) 归属 tag 或 x-apifox-folder 目录名(含根目录前缀的末段也算命中) */
  tags?: string[];
  /** 按 OpenAPI path 前缀收敛:命中 /prefix 或 /prefix/... 边界,可多个取并集 */
  pathPrefixes?: string[];
  signal?: AbortSignal;
}

export async function analyzeProject(request: AnalyzeProjectRequest): Promise<ProjectAnalysisResult> {
  const { config, signal } = request;
  const scanned = await scanProject(config, signal);
  // 扫描级诊断(反斜杠 glob 归一、文件读取失败)此前只放在 diagnostics 字段里,
  // 而 CLI/扩展都只消费 warnings,导致这些告警在任何用户可见输出中都不可达。
  // 这里把 warning 级诊断并入 warnings,保证用户看得到(结构化 consumers 仍可读 diagnostics)。
  const diagnosticWarnings = diagnosticMessagesOf(scanned.diagnostics);
  if (!scanned.files.length) {
    return {
      projectRoot: config.projectRoot,
      scannedFiles: 0,
      skippedFiles: scanned.skippedFiles,
      diagnostics: scanned.diagnostics,
      spec: emptySpec(config.title, resolveOpenapiInfoVersion(config)),
      endpoints: [],
      warnings: diagnosticWarnings,
    };
  }

  throwIfAborted(signal);
  const helperProperties = await loadProjectHelperProperties(config, signal);
  const dependency = await buildProjectJarIndex(config, signal);
  // application 配置里的接口路径前缀(开关关闭时不读配置,产物与旧行为零差异)
  const springPrefix =
    config.applySpringPathPrefix === false ? undefined : await discoverSpringPathPrefixes([config.projectRoot], signal);
  const fileSelectors = normalizeFiles(request.files ?? [], config.projectRoot);
  const endpointSelectors = new Set((request.endpoints ?? []).map(normalizeEndpointSelector));
  const tagSelectors = (request.tags ?? []).map((item) => item.trim()).filter(Boolean);
  const pathPrefixSelectors = (request.pathPrefixes ?? []).map((item) => normalizePathPrefix(item));
  const hasFilter =
    fileSelectors.size > 0 || endpointSelectors.size > 0 || tagSelectors.length > 0 || pathPrefixSelectors.length > 0;
  const folderOf = (endpoint: EndpointInfo): string => {
    const key = config.folderNameSource === "controller" ? endpoint.controller : endpoint.tag;
    return config.rootFolderName.trim() ? `${config.rootFolderName.trim()}/${key}` : key;
  };
  const tagSet = new Set(tagSelectors);
  const tagMatches = (endpoint: EndpointInfo): boolean => {
    if (tagSet.has(endpoint.tag)) {
      return true;
    }
    const folder = folderOf(endpoint);
    return tagSet.has(folder) || tagSet.has(folder.split("/").pop() ?? folder);
  };
  const pathPrefixMatches = (endpoint: EndpointInfo): boolean =>
    pathPrefixSelectors.some((prefix) => !prefix || endpoint.path === prefix || endpoint.path.startsWith(`${prefix}/`));
  const options = {
    title: config.title,
    openapiInfoVersion: resolveOpenapiInfoVersion(config),
    pageStyle: config.pageTypeStyle,
    rules: helperProperties,
    enumFieldDoc: config.enumFieldDoc,
    securityDocMode: config.securityDocMode,
    conditionDocMode: config.conditionDocMode,
    // Spring 6 声明式 HTTP 客户端解析开关:配置/环境变量已解析进 ResolvedConfig,
    // 这里不传就等于整条 #23 功能在任何产品入口都不可达
    includeHttpExchange: config.includeHttpExchange,
    folderOf,
    pathPrefixOf: springPrefix ? (file: string) => springPrefix.prefixFor(file) : undefined,
    pathPrefixWarnings: springPrefix ? [...springPrefix.warnings, ...springPrefix.messages] : undefined,
    jarLookup: dependency.index ? (name: string) => dependency.index!.lookup(name) : undefined,
    // 跨运行解析缓存(Issue #47):内容未变的文件跳过 java-parser;扩展端会话内已有
    // AnalyzeCache 进程内缓存,磁盘缓存只接 CLI/analyzeProject 这条冷启动链路
    parseCache: createParseCache(config.projectRoot, { cacheDir: config.cacheDir, cacheEnabled: config.cacheEnabled }),
  };
  try {
    const output = hasFilter
      ? analyzeSubset(scanned.files, options, (endpoint) => {
          const fileMatch = fileSelectors.size === 0 || fileSelectors.has(normalizeFsPath(endpoint.fsPath)) ||
            (!!endpoint.ownerFsPath && fileSelectors.has(normalizeFsPath(endpoint.ownerFsPath)));
          const endpointMatch = endpointSelectors.size === 0 || endpointSelectors.has(`${endpoint.method.toUpperCase()} ${normalizeEndpointPath(endpoint.path)}`);
          const tagMatch = tagSelectors.length === 0 || tagMatches(endpoint);
          const prefixMatch = pathPrefixSelectors.length === 0 || pathPrefixMatches(endpoint);
          return fileMatch && endpointMatch && tagMatch && prefixMatch;
        })
      : analyze(scanned.files, options);

    const dependencyWarnings = [...dependency.warnings, ...(dependency.index?.warnings ?? [])];
    const warnings = [...new Set([...diagnosticWarnings, ...(helperProperties?.warnings ?? []), ...dependencyWarnings, ...output.warnings])];
    return {
      ...output,
      warnings,
      projectRoot: config.projectRoot,
      scannedFiles: scanned.scannedFiles,
      skippedFiles: scanned.skippedFiles,
      diagnostics: scanned.diagnostics,
    };
  } finally {
    // JarClassIndex 持有各 jar 的 fd,解析完成后必须释放
    dependency.index?.dispose();
  }
}

async function loadProjectHelperProperties(config: ResolvedConfig, signal?: AbortSignal): Promise<HelperProperties | undefined> {
  if (!config.helperPropertiesEnabled) {
    return undefined;
  }
  const files = await findProjectFiles(config.projectRoot, "**/.apifox-helper.properties", ["**/node_modules/**"], undefined, signal);
  const contents: { path: string; content: string }[] = [];
  for (const file of files) {
    throwIfAborted(signal);
    // findProjectFiles 已按相对项目根过滤隐藏目录与嵌套 checkout;
    // 不能再按绝对路径分段判断,否则根路径自身带点目录(如 ~/.config/proj)时会误杀子模块规则文件
    try {
      contents.push({ path: normalizeFsPath(file), content: await fs.promises.readFile(file, "utf8") });
    } catch {
      // 规则文件不可读时由缺失规则自然降级，不阻断接口扫描。
    }
  }
  if (!contents.length) {
    return undefined;
  }
  contents.sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path));
  return loadPropertiesFiles(contents, (candidate) => {
    try {
      return fs.readFileSync(candidate, "utf8");
    } catch {
      return undefined;
    }
  });
}

async function buildProjectJarIndex(
  config: ResolvedConfig,
  signal?: AbortSignal
): Promise<{ index?: JarClassIndex; warnings: string[] }> {
  const warnings: string[] = [];
  const jars: string[] = [];
  for (const configured of config.dependencyJars) {
    const candidate = path.isAbsolute(configured) ? configured : path.resolve(config.projectRoot, configured);
    try {
      if (fs.statSync(candidate).isFile()) {
        jars.push(candidate);
      }
    } catch {
      warnings.push(`显式依赖 jar 不可读:${candidate}`);
    }
  }

  const repos = await discoverMavenRepos(
    config.dependencyRepos.map((repo) => (path.isAbsolute(repo) ? repo : path.resolve(config.projectRoot, repo)))
  );
  // Gradle 通道(#41):与 Maven 仓库发现无关——纯 Gradle 项目可能没有 ~/.m2,
  // 此前整段被 repos.length 门禁挡住,这类机器会完全跳过依赖解析(Q-11)。
  const gradleCacheRoot = defaultGradleCacheRoot();
  const gradleCoords = gradleCacheRoot ? await collectGradleCoordinates(config.projectRoot, signal, warnings) : [];

  const coordinates: { groupId: string; artifactId: string }[] = [];
  if (repos.length) {
    const pomFiles = await findProjectFiles(config.projectRoot, "**/pom.xml", ["**/target/**", "**/.*/**"], 200, signal);
    for (const pom of pomFiles) {
      throwIfAborted(signal);
      try {
        coordinates.push(...parsePomDependencies(await fs.promises.readFile(pom, "utf8")));
      } catch {
        warnings.push(`pom.xml 不可读:${pom}`);
      }
    }
  }
  if (coordinates.length || gradleCoords.length) {
    const resolved = await resolveDependencyJars(repos, coordinates, {
      maxJars: config.maxDependencyJars,
      ...(gradleCacheRoot && gradleCoords.length ? { gradleCacheRoot, gradleCoords } : {}),
    });
    jars.push(...resolved.jars);
    warnings.push(...resolved.warnings);
  }

  const unique = [...new Set(jars)];

  // 工作区兄弟模块(#42):把已构建的 target/classes 作为目录型类站点兜底。
  // jar 优先(版本确定性),目录仅在 jar 未命中同名类时生效;缺失/过期给 warning 不阻断。
  const classDirs: string[] = [];
  if (config.workspaceModules !== false) {
    const modules = await discoverWorkspaceModuleClassDirs(config.projectRoot, signal);
    const missing: string[] = [];
    for (const module of modules) {
      if (module.classDir) {
        classDirs.push(module.classDir);
      } else {
        missing.push(module.name);
      }
    }
    if (missing.length) {
      const shown = missing.slice(0, 5).join("、");
      warnings.push(
        `${missing.length} 个工作区模块未发现 target/classes(未构建或未 mvn compile):${shown}${missing.length > 5 ? " 等" : ""}`
      );
    }
  }

  if (!unique.length && !classDirs.length) {
    return { warnings };
  }
  // 跨运行 jar ClassInfo 缓存(Issue #47):只缓存 jar 型条目;target/classes 原地重编译不可靠不进缓存
  const index = JarClassIndex.build(
    unique,
    classDirs,
    createJarCache(config.projectRoot, { cacheDir: config.cacheDir, cacheEnabled: config.cacheEnabled })
  );
  return index.size ? { index, warnings } : { warnings: [...warnings, ...index.warnings] };
}

/**
 * 收集工作区 Gradle 构建脚本里的依赖坐标(Issue #41);解析告警并入 warnings。
 * 导出供扩展端复用,避免 CLI / 扩展两条依赖索引链路各写一份解析逻辑。
 */
export async function collectGradleCoordinates(
  projectRoot: string,
  signal: AbortSignal | undefined,
  warnings: string[]
): Promise<GradleCoordinate[]> {
  const scripts = await findProjectFiles(
    projectRoot,
    "**/{build.gradle,build.gradle.kts}",
    ["**/build/**", "**/.*/**", "**/node_modules/**"],
    200,
    signal
  );
  const coords: GradleCoordinate[] = [];
  const seen = new Set<string>();
  for (const script of scripts) {
    throwIfAborted(signal);
    let text: string;
    try {
      text = await fs.promises.readFile(script, "utf8");
    } catch {
      warnings.push(`Gradle 构建脚本不可读:${script}`);
      continue;
    }
    const parsed = parseGradleDependencies(text);
    warnings.push(...parsed.warnings);
    for (const c of parsed.coords) {
      const key = `${c.groupId}:${c.artifactId}`;
      if (!seen.has(key)) {
        seen.add(key);
        coords.push(c);
      }
    }
  }
  return coords;
}

function normalizeFiles(files: string[], projectRoot: string): Set<string> {
  return new Set(files.map((file) => normalizeFsPath(path.isAbsolute(file) ? file : path.resolve(projectRoot, file))));
}

function normalizeFsPath(file: string): string {
  const normalized = path.resolve(file).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function normalizeEndpointSelector(selector: string): string {
  const match = /^([A-Za-z]+)\s+(.+)$/.exec(selector.trim());
  return match ? `${match[1].toUpperCase()} ${normalizeEndpointPath(match[2])}` : selector.trim().toUpperCase();
}

function normalizeEndpointPath(endpointPath: string): string {
  const normalized = endpointPath.trim().replace(/\/{2,}/g, "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

/** --path-prefix 归一:补前导 /、压缩重复斜杠、去尾斜杠("/" 本身表示全量,返回 "") */
function normalizePathPrefix(prefix: string): string {
  const normalized = normalizeEndpointPath(prefix).replace(/\/+$/g, "");
  return normalized === "/" ? "" : normalized;
}

function pathDepth(file: string): number {
  return file.split("/").length;
}

/**
 * info.version 读取顺序(Issue #53):
 *  显式配置(.api2apifox.json openapiInfoVersion / CLI --openapi-version / 扩展设置)
 *  → 项目根 pom.xml 的 <version>(剔除 -SNAPSHOT)→ 兜底 "1.0.0"。
 * pom 缺失/畸形/占位符版本时静默回退,不产生新的 warning 噪声。
 */
function resolveOpenapiInfoVersion(config: ResolvedConfig): string {
  if (config.openapiInfoVersion) {
    return config.openapiInfoVersion;
  }
  try {
    const pomText = fs.readFileSync(path.join(config.projectRoot, "pom.xml"), "utf8");
    const version = parsePomProjectVersion(pomText);
    if (version) {
      return version;
    }
  } catch {
    // pom.xml 不存在或不可读:静默回退默认值
  }
  return "1.0.0";
}

function emptySpec(title: string, version = "1.0.0"): ProjectAnalysisResult["spec"] {
  return { openapi: "3.0.3", info: { title, version }, paths: {} };
}

/** warning 级扫描诊断转成告警文案(与 CLI diagnosticMessages 同口径:`CODE: message`) */
function diagnosticMessagesOf(diagnostics: Diagnostic[]): string[] {
  return diagnostics.filter((item) => item.level === "warning").map((item) => `${item.code}: ${item.message}`);
}
