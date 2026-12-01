import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ApifoxClient } from "./apifox/client";
import { errorMessage, ensureToken, retryMessages, selectProject, syncToApifox } from "./apifox/uploader";
import { getToken, setToken } from "./config/secret";
import {
  buildCliConfig,
  CLI_CONFIG_FILENAME,
  detectCliConfigDrift,
  equivalentCliCommand,
  readCliConfigFile,
  writeCliConfig,
} from "./config/cliConfig";
import { getSettings } from "./config/settings";
import { HelperProperties, loadPropertiesFiles } from "./config/helperProperties";
import { fileSetFingerprint } from "./config/fileFingerprint";
import { parsePomProjectVersion } from "./config/projectVersion";
import { EndpointInfo, SourceFile } from "./java/model";
import { specForEndpoints } from "./core/syncBaseline";
import {
  baselineScopeKeyOf,
  checkedKeyOf,
  folderKeyOfEndpoint,
  groupEndpointsByFolder,
  projectFoldersOf,
} from "./core/projectScope";
import { ApiTreeNode, ApiTreeProvider } from "./providers/ApiTreeProvider";
import { buildCurlCommand, CURL_BODY_TRUNCATE_BYTES, OperationLike } from "./providers/curlBuilder";
import { SettingsPanel } from "./views/SettingsPanel";
import { SyncResultPanel } from "./views/SyncResultPanel";
import { AnalyzeCache, AnalyzeOutput, endpointAt, withPathPrefix } from "./pipeline";
import { createSingleFlight } from "./core/singleFlight";
import { createAutoSyncController, AutoSyncOutcome, AutoSyncRunResult } from "./core/autoSync";
import { hasImportFailures, previewDeletionsWithClient } from "./core/syncService";
import { loadSpringPathPrefixes, resetSpringPathPrefixCache, SpringPathPrefixes } from "./core/projectScanner";
import {
  defaultGradleCacheRoot,
  discoverMavenRepos,
  discoverWorkspaceModuleClassDirs,
  GradleCoordinate,
  JarClassIndex,
  parsePomDependencies,
  resolveDependencyJars,
} from "./java/jarIndex";
import { collectGradleCoordinates } from "./core/projectAnalyzer";
import { createGitEntryProbe, findNestedCheckoutRoot, isInHiddenDirectory, isSkippedCheckout } from "./java/scanScope";
import { buildSyncPreflightDetail, deletionPreviewSummary, syncTargetLabel } from "./ui/syncPreflight";
import { DeletionPreview } from "./openapi/deletionPreview";
import { resolveDeletionScope } from "./core/deletionScope";
import { buildSyncReport, projectWebUrl } from "./ui/syncResult";
import { importErrorEntries, problemEntriesOf } from "./ui/problems";
import { ProblemsPanel } from "./diagnostics";

const cache = new AnalyzeCache();

/**
 * 依赖 jar 索引的会话级缓存:jar 文件集合与内容指纹未变时直接复用,
 * 避免每次保存 Java 文件刷新树都同步重读一遍 jar(大仓下保存后会卡一下)。
 * 显式 jar / 额外仓库目录配置变化、任一匹配 jar 的 mtime/size 变化即失效。
 */
let jarIndexCache: { key: string; index: JarClassIndex | undefined } | undefined;
/** 最近一次 jar 索引指纹,参与 AnalyzeCache 结果级缓存键;jar 变化时分析结果需重算 */
let activeJarIndexKey = "";

const MAX_POMS = 200;

/**
 * Maven 仓库发现结果与工作区 pom.xml 列表的会话缓存:
 * dependencyRepos / 工作区根未变时不再重复扫描 IDEA 配置、读取 ~/.m2 或 findFiles。
 * pom 路径由文件监听器在新增/删除/改名时失效;内容变化不影响路径列表,坐标仍每次重读。
 */
let mavenReposCache: { key: string; repos: string[] } | undefined;
let pomFilesCache: { key: string; files: vscode.Uri[] } | undefined;

async function cachedMavenRepos(configured: string[]): Promise<string[]> {
  const key = configured.join("\n");
  if (mavenReposCache?.key === key) {
    return mavenReposCache.repos;
  }
  const repos = await discoverMavenRepos(configured);
  mavenReposCache = { key, repos };
  return repos;
}

/**
 * 扩展侧 OpenAPI info.version 解析:显式设置优先,否则读工作区根 pom.xml 的 <version>,
 * 都取不到返回 undefined(由 builder 兜底 "1.0.0")。pom 缺失/畸形静默回退,不产生告警(Issue #53)。
 */
async function resolveOpenapiInfoVersion(explicit: string): Promise<string | undefined> {
  const trimmed = explicit.trim();
  if (trimmed) {
    return trimmed;
  }
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) {
    return undefined;
  }
  try {
    return parsePomProjectVersion(await fs.promises.readFile(path.join(root, "pom.xml"), "utf8"));
  } catch {
    return undefined;
  }
}

async function cachedPomFiles(): Promise<vscode.Uri[]> {
  const key = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath).join("\n");
  if (pomFilesCache?.key === key) {
    return pomFilesCache.files;
  }
  const files = await vscode.workspace.findFiles("**/pom.xml", "**/target/**", MAX_POMS);
  pomFilesCache = { key, files };
  return files;
}

/** pom.xml 新增/删除/改名后失效路径列表缓存;内容变化无需失效(坐标每次重读) */
function invalidatePomFilesCache(): void {
  pomFilesCache = undefined;
}

/**
 * rules 文件的会话缓存:路径集合 + 各文件 size/mtime 未变时直接复用解析结果,
 * 避免每次保存 Java 文件刷新树都逐文件重读。properties.additional 已加载/已引用的
 * 文件一并纳入指纹,引用文件变化或缺失文件重新出现时同样失效。
 */
let helperPropertiesCache: { key: string; props: HelperProperties } | undefined;

/** application 配置(spring 路径前缀);开关关闭时不读配置,产物与旧行为一致 */
async function springPrefixes(): Promise<SpringPathPrefixes | undefined> {
  if (!vscode.workspace.getConfiguration("apifoxHelper").get<boolean>("applySpringPathPrefix", true)) {
    resetSpringPathPrefixCache();
    return undefined;
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  return folders.length ? loadSpringPathPrefixes(folders) : undefined;
}

/**
 * 依赖索引类提示每次保存都会重算一次,直接弹通知会变成骚扰:同一内容只提示一次,
 * 内容变化(模块名/告警文本变化)或会话内超过 50 条后重新允许提示。
 */
const shownJarIndexWarnings = new Set<string>();
function warnJarIndexOnce(message: string): void {
  if (shownJarIndexWarnings.has(message)) {
    return;
  }
  if (shownJarIndexWarnings.size >= 50) {
    shownJarIndexWarnings.clear();
  }
  shownJarIndexWarnings.add(message);
  vscode.window.showWarningMessage(`api2apifox:${message}`);
}

function jarIndexCacheKey(configSignature: string, jars: string[], classDirs: string[]): string {
  const parts: string[] = [configSignature];
  for (const j of jars) {
    try {
      const st = fs.statSync(j);
      parts.push(`${j}|${st.size}|${st.mtimeMs}`);
    } catch {
      parts.push(`${j}|missing`);
    }
  }
  for (const d of classDirs) {
    parts.push(`${d}|${classDirFingerprint(d)}`);
  }
  return parts.join("\n");
}

/**
 * 目录型类站点的内容指纹：递归取 `.class` 的数量与最大 mtime。
 *
 * 不能用目录自身 mtime —— 原地重写 `.class`（重新 mvn/gradle compile）不会改变
 * 父目录 mtime，旧实现会让索引与 AnalyzeCache 都继续复用旧 schema（Q-12，静默错误输出）。
 */
function classDirFingerprint(dir: string): string {
  let maxMtime = 0;
  let count = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".class")) {
        count += 1;
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > maxMtime) {
            maxMtime = st.mtimeMs;
          }
        } catch {
          // 并发删除：忽略该文件即可
        }
      }
    }
  }
  return `${count}|${maxMtime}`;
}

/** 构建依赖 jar / 目录的类索引(源码之外的类型按需从 .class 解析,如框架的 ResponseDto) */
async function buildJarClassIndex(): Promise<JarClassIndex | undefined> {
  const settings = getSettings();
  const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  // workspaceModules 开关决定是否把兄弟模块 target/classes 纳入索引,必须进缓存指纹,
  // 否则切换设置后会复用旧索引(与 CLI 的 config.workspaceModules 同义)。
  const configSignature = [
    ...settings.dependencyJars,
    ...settings.dependencyRepos,
    `workspaceModules=${settings.workspaceModules !== false}`,
  ].join("\n");
  const jars: string[] = [];
  // 1. 显式 jar 优先
  for (const j of settings.dependencyJars) {
    try {
      if (fs.existsSync(j) && fs.statSync(j).isFile()) {
        jars.push(j);
      }
    } catch {
      // 忽略无效路径
    }
  }
  const repos = await cachedMavenRepos(settings.dependencyRepos);
  // 2. Gradle 通道(#41):与 Maven 并列,不依赖 pom 坐标;坐标解析复用 CLI 的同一实现
  const gradleCacheRoot = defaultGradleCacheRoot();
  const gradleCoords: GradleCoordinate[] = [];
  if (gradleCacheRoot) {
    const seen = new Set<string>();
    const gradleWarnings: string[] = [];
    for (const root of workspaceRoots) {
      for (const coord of await collectGradleCoordinates(root, undefined, gradleWarnings)) {
        const key = `${coord.groupId}:${coord.artifactId}`;
        if (!seen.has(key)) {
          seen.add(key);
          gradleCoords.push(coord);
        }
      }
    }
    if (gradleWarnings.length) {
      warnJarIndexOnce(gradleWarnings.join(";"));
    }
  }
  // 3. 仓库 + 工作区 pom 坐标
  const coords: { groupId: string; artifactId: string }[] = [];
  if (repos.length) {
    const poms = await cachedPomFiles();
    if (poms.length >= MAX_POMS) {
      vscode.window.showWarningMessage(`pom.xml 数量达到上限 ${MAX_POMS},部分模块的依赖 jar 未纳入识别(可用 dependencyJars 显式补充)`);
    }
    for (const p of withoutIgnoredSources(poms)) {
      try {
        coords.push(...parsePomDependencies(await fs.promises.readFile(p.fsPath, "utf8")));
      } catch {
        // 不可读跳过
      }
    }
  }
  if (coords.length || gradleCoords.length) {
    const { jars: resolved, warnings: depWarnings } = await resolveDependencyJars(repos, coords, {
      maxJars: settings.maxDependencyJars,
      ...(gradleCacheRoot && gradleCoords.length ? { gradleCacheRoot, gradleCoords } : {}),
    });
    if (depWarnings.length) {
      vscode.window.showWarningMessage(`api2apifox:${depWarnings.join(";")}`);
    }
    jars.push(...resolved);
  }
  // 4. 工作区兄弟模块(target/classes,#42):jar 优先,目录仅在 jar 未命中时兜底
  const classDirs: string[] = [];
  if (settings.workspaceModules !== false) {
    const missing: string[] = [];
    for (const root of workspaceRoots) {
      for (const module of await discoverWorkspaceModuleClassDirs(root)) {
        if (module.classDir) {
          classDirs.push(module.classDir);
        } else {
          missing.push(module.name);
        }
      }
    }
    if (missing.length) {
      const shown = missing.slice(0, 5).join("、");
      warnJarIndexOnce(
        `${missing.length} 个工作区模块未发现 target/classes(未构建或未 mvn compile):${shown}${missing.length > 5 ? " 等" : ""}`
      );
    }
  }
  // jar/目录集合与文件指纹未变时复用会话缓存,大仓保存刷新不再同步重读
  const key = jarIndexCacheKey(configSignature, jars, classDirs);
  activeJarIndexKey = key;
  if (jarIndexCache && jarIndexCache.key === key) {
    return jarIndexCache.index;
  }
  // 索引持有各 jar 的 fd,被替换前先释放
  jarIndexCache?.index?.dispose();
  if (!jars.length && !classDirs.length) {
    jarIndexCache = { key, index: undefined };
    return undefined;
  }
  const idx = JarClassIndex.build(jars, classDirs);
  const result = idx.size ? idx : undefined;
  if (!result) {
    idx.dispose();
  }
  jarIndexCache = { key, index: result };
  return result;
}

/** 找到工作区内的 .apifox-helper.properties 并读取(整包同步/导出用) */
async function loadHelperProperties(): Promise<HelperProperties | undefined> {
  const settings = getSettings();
  if (!settings.helperProperties) {
    return undefined;
  }
  // 隐藏目录/副本内的同名 rules 会因路径更深而覆盖工作区根配置,先剔除
  const uris = withoutIgnoredSources(await vscode.workspace.findFiles("**/.apifox-helper.properties", "**/node_modules/**", 100));
  const paths = uris.map((uri) => uri.fsPath.replace(/\\/g, "/"));
  if (!paths.length) {
    helperPropertiesCache = undefined;
    return undefined;
  }
  // 指纹含上次 properties.additional 已加载/已引用的文件:引用文件新增或变化都会重新读取
  const watched = new Set(paths);
  for (const file of helperPropertiesCache?.props.watchedFiles ?? helperPropertiesCache?.props.files ?? []) {
    watched.add(file);
  }
  const cacheKey = fileSetFingerprint(watched);
  if (helperPropertiesCache?.key === cacheKey) {
    return helperPropertiesCache.props;
  }
  const contents: { path: string; content: string }[] = [];
  let readAll = true;
  for (const uri of uris) {
    try {
      contents.push({ path: uri.fsPath.replace(/\\/g, "/"), content: await fs.promises.readFile(uri.fsPath, "utf8") });
    } catch {
      // 忽略不可读文件;本次不写缓存,下次刷新重试
      readAll = false;
    }
  }
  if (!contents.length) {
    helperPropertiesCache = undefined;
    return undefined;
  }
  // 更深的路径视为更具体的模块,后加载(优先级高);同级按文件名
  contents.sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path));
  // properties.additional 引用的文件(常与 .apifox-helper.properties 不同名)在此回填内容
  const props = loadPropertiesFiles(contents, (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  });
  helperPropertiesCache = readAll
    ? { key: fileSetFingerprint([...paths, ...(props.watchedFiles ?? props.files)]), props }
    : undefined;
  return props;
}

function pathDepth(p: string): number {
  return p.split("/").length;
}

/** `.git` 探针:整包扫描跳过 Agent 工作树/嵌套仓库副本,每次收集前 reset 以感知新建的工作树 */
const gitEntryProbe = createGitEntryProbe((p) => fs.existsSync(p));

const hasGitEntry = (dir: string): boolean => gitEntryProbe.hasGitEntry(dir);

/**
 * 剔除工作区根下任意隐藏目录与另一个 git 检出下的文件,避免 AI 工具工作树等副本
 * 被解析成重复接口。keepCheckoutOf 指向的非隐藏副本保留,使显式同步仍可解析类型。
 */
function withoutIgnoredSources(uris: vscode.Uri[], keepCheckoutOf?: vscode.Uri): vscode.Uri[] {
  gitEntryProbe.reset();
  const allowed = new Map<string, string | undefined>();
  if (keepCheckoutOf) {
    const root = vscode.workspace.getWorkspaceFolder(keepCheckoutOf)?.uri.fsPath;
    if (root) {
      allowed.set(root, findNestedCheckoutRoot(path.dirname(keepCheckoutOf.fsPath), root, hasGitEntry));
    }
  }
  return uris.filter((uri) => {
    const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    if (!root) {
      return true;
    }
    const sourceDir = path.dirname(uri.fsPath);
    return !isInHiddenDirectory(sourceDir, root) && !isSkippedCheckout(sourceDir, root, hasGitEntry, allowed.get(root));
  });
}

export function activate(context: vscode.ExtensionContext): void {
  const secrets = context.secrets;
  // 解析告警 / 同步错误的 Problems 面板入口(集合名 apifox-helper)
  const problems = new ProblemsPanel();
  context.subscriptions.push(problems);
  // 同步命令的上下文键:同步期间禁用入口,结束后恢复
  const setSyncingContext = (syncing: boolean) => {
    void vscode.commands.executeCommand("setContext", "apifoxHelper.syncing", syncing).then(undefined, () => undefined);
  };
  setSyncingContext(false);
  // 批量/勾选/单文件/单接口/目录/状态栏菜单共用同一个 single-flight 实例
  const syncFlight = createSingleFlight<void>(setSyncingContext);
  // 扩展停用时释放 jar 索引持有的 fd 并清空会话缓存
  context.subscriptions.push({
    dispose: () => {
      jarIndexCache?.index?.dispose();
      jarIndexCache = undefined;
      mavenReposCache = undefined;
      pomFilesCache = undefined;
      helperPropertiesCache = undefined;
      resetSpringPathPrefixCache();
    },
  });

  // pom.xml / build.gradle 路径列表缓存:新增/删除/改名时失效(避免新模块依赖漏识别);
  // 标记文件出现/消失也会改变「可绑定项目的文件夹」判定与树分组,一并刷新
  const pomWatcher = vscode.workspace.createFileSystemWatcher("**/{pom.xml,build.gradle,build.gradle.kts}");
  const invalidateMarkers = () => {
    invalidatePomFilesCache();
    scopedFoldersCache = undefined;
    clearTimeout(saveRefreshTimer);
    saveRefreshTimer = setTimeout(() => refreshApiTreeIfVisible(), 800);
  };
  context.subscriptions.push(
    pomWatcher,
    pomWatcher.onDidCreate(invalidateMarkers),
    pomWatcher.onDidDelete(invalidateMarkers),
    pomWatcher.onDidChange(invalidatePomFilesCache)
  );

  // .apifox-helper.properties 的新增/修改/删除都会改变字段规则与目录规则;
  // 指纹缓存要等下一次分析才感知,这里主动失效并触发树刷新,避免改完规则界面不更新。
  // (properties.additional 引用的其他文件名不在本 glob 内,其内容变化仍由指纹比对兜底)
  const propsWatcher = vscode.workspace.createFileSystemWatcher("**/.apifox-helper.properties");
  const invalidateHelperProps = () => {
    helperPropertiesCache = undefined;
    clearTimeout(saveRefreshTimer);
    saveRefreshTimer = setTimeout(() => refreshApiTreeIfVisible(), 800);
  };
  context.subscriptions.push(
    propsWatcher,
    propsWatcher.onDidCreate(invalidateHelperProps),
    propsWatcher.onDidChange(invalidateHelperProps),
    propsWatcher.onDidDelete(invalidateHelperProps)
  );

  /** 多根工作区中需独立绑定的工作区文件夹(含 pom.xml/build.gradle 的工程根);
   *  结果按「文件夹集合」缓存,树重建/勾选循环里频繁调用不重复 stat */
  let scopedFoldersCache: { key: string; folders: vscode.WorkspaceFolder[] } | undefined;
  const scopedFolders = (): vscode.WorkspaceFolder[] => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const key = folders.map((f) => f.uri.fsPath).join("\n");
    if (scopedFoldersCache?.key === key) {
      return scopedFoldersCache.folders;
    }
    const markers = new Set(
      projectFoldersOf(folders, (p) => fs.existsSync(p)).map((f) => f.uri.fsPath)
    );
    const result = folders.filter((f) => markers.has(f.uri.fsPath));
    scopedFoldersCache = { key, folders: result };
    return result;
  };

  const isMultiRootScoped = () => scopedFolders().length > 0;

  /** 接口所属的项目作用域文件夹;不在受管文件夹下返回 undefined(走工作区级绑定) */
  const scopeFolderOf = (rootKey: string | undefined): vscode.WorkspaceFolder | undefined =>
    scopedFolders().find((f) => f.uri.fsPath.replace(/\\/g, "/").replace(/\/+$/, "") === rootKey);

  /** 文件夹作用域设置:projectId/projectName/teamName 为 resource 配置,未覆盖时回落工作区级 */
  const settingsFor = (folder?: vscode.WorkspaceFolder) => getSettings(folder?.uri);

  const makeClient = async (
    folder?: vscode.WorkspaceFolder
  ): Promise<{ client: ApifoxClient; settings: ReturnType<typeof getSettings> } | undefined> => {
    let settings = settingsFor(folder);
    const token = await ensureToken(secrets);
    if (!token) {
      return undefined;
    }
    if (!settings.projectId) {
      // 工作区级也没有绑定时,首次选择仍写工作区(单根/升级迁移路径不变);
      // 只有存在工作区级回落、而文件夹显式覆盖为 0 时才写文件夹级绑定。
      const workspaceProjectId = getSettings().projectId;
      const selectionFolder = folder && workspaceProjectId > 0 ? folder : undefined;
      const ok = await selectProject(new ApifoxClient(settings.apiBaseUrl, token), selectionFolder);
      if (!ok) {
        return undefined;
      }
      settings = settingsFor(selectionFolder ?? folder);
    }
    // 扩展与 CLI 共用同一 client:重试次数来自设置,默认 2,0 表示关闭
    return {
      client: new ApifoxClient(settings.apiBaseUrl, token, undefined, undefined, undefined, {
        retryCount: settings.retryCount,
      }),
      settings,
    };
  };

  /**
   * 后台(保存自动同步)用的 client:令牌/项目缺失时直接返回原因,不弹输入框与项目选择,
   * 避免保存一次 Java 文件就被打断去配置账号。
   */
  const makeQuietClient = async (
    folder?: vscode.WorkspaceFolder
  ): Promise<{ client: ApifoxClient; settings: ReturnType<typeof getSettings> } | { skipped: string }> => {
    const settings = settingsFor(folder);
    const token = await getToken(secrets);
    if (!token) {
      return { skipped: "未配置 Apifox 访问令牌,已跳过自动同步" };
    }
    if (!settings.projectId) {
      return { skipped: "未绑定 Apifox 项目,已跳过自动同步" };
    }
    return {
      client: new ApifoxClient(settings.apiBaseUrl, token, undefined, undefined, undefined, {
        retryCount: settings.retryCount,
      }),
      settings,
    };
  };

  /** 收集要分析的 Java 文件;singleFile 限定为一个文件(token 取消即中断读文件循环) */
  const collectFiles = async (
    singleFile?: vscode.Uri,
    token?: vscode.CancellationToken,
    keepCheckoutOf?: vscode.Uri
  ): Promise<SourceFile[] | undefined> => {
    const settings = getSettings();
    let uris: vscode.Uri[];
    if (singleFile) {
      uris = [singleFile];
    } else {
      const MAX_FILES = 5000;
      uris = await vscode.workspace.findFiles(
        `{${settings.include.join(",")}}`,
        `{${settings.exclude.join(",")}}`,
        MAX_FILES
      );
      // findFiles 命中数达到上限即静默截断;大仓被截断会丢接口,明确提示
      if (uris.length >= MAX_FILES) {
        vscode.window.showWarningMessage(`Java 源文件数达到扫描上限 ${MAX_FILES},超出部分未纳入解析(可用 include/exclude 收敛范围)`);
      }
    }
    // 工作区根下的隐藏目录与 Agent 工作树等副本不参与源码扫描
    uris = withoutIgnoredSources(uris, keepCheckoutOf ?? singleFile);
    const files: SourceFile[] = [];
    for (const uri of uris) {
      if (token?.isCancellationRequested) {
        return undefined;
      }
      try {
        files.push({ fsPath: uri.fsPath, content: await fs.promises.readFile(uri.fsPath, "utf8") });
      } catch {
        // 文件可能已被删除/占用,跳过
      }
    }
    return files.length ? files : undefined;
  };

  const analyzeOptions = async () => {
    const settings = getSettings();
    const rootFolder = settings.rootFolderName.trim();
    const jarIndex = await buildJarClassIndex();
    // OpenAPI info.version:显式设置 > 工作区根 pom.xml <version>(剔除 -SNAPSHOT) > 默认 1.0.0
    const openapiInfoVersion = await resolveOpenapiInfoVersion(settings.openapiInfoVersion);
    const springPrefix = await springPrefixes();
    return {
      title: vscode.workspace.name ?? "API",
      openapiInfoVersion,
      pageStyle: settings.pageTypeStyle,
      rules: await loadHelperProperties(),
      enumFieldDoc: settings.enumFieldDoc,
      securityDocMode: settings.securityDocMode,
      conditionDocMode: settings.conditionDocMode,
      // Spring 6 声明式 HTTP 客户端解析:设置里已声明 apifoxHelper.includeHttpExchange,不传等于开关无效
      includeHttpExchange: settings.includeHttpExchange,
      // 目录命名、依赖 jar 索引与 application 路径前缀无法从 Java 源码派生,纳入结果缓存键,避免设置变化后复用旧结果
      cacheKey: [settings.folderNameSource, rootFolder, settings.enumFieldDoc, settings.securityDocMode, settings.conditionDocMode, activeJarIndexKey, openapiInfoVersion, springPrefix?.key ?? ""].join("\u0000"),
      // 接口路径前缀:按 Controller 源文件所属模块取 application 配置里的 context-path / servlet.path / base-path
      pathPrefixOf: springPrefix ? (file: string) => springPrefix.prefixFor(file) : undefined,
      pathPrefixWarnings: springPrefix ? [...springPrefix.warnings, ...springPrefix.messages] : undefined,
      // 接口目录(x-apifox-folder):folderNameSource=controller 用类名,否则 tag;rootFolderName 作前缀
      folderOf: (ep: { tag: string; controller: string }) => {
        const key = settings.folderNameSource === "controller" ? ep.controller : ep.tag;
        return rootFolder ? `${rootFolder}/${key}` : key;
      },
      // 框架类识别:源码未覆盖的类型按需从依赖 jar 的 .class 解析
      jarLookup: jarIndex ? (name: string) => jarIndex.lookup(name) : undefined,
    };
  };

  const analyzeWorkspace = async (singleFile?: vscode.Uri, token?: vscode.CancellationToken) => {
    const files = await collectFiles(singleFile, token);
    if (token?.isCancellationRequested) {
      return undefined;
    }
    if (!files) {
      vscode.window.showWarningMessage(singleFile ? "该文件不可读" : "没有扫描到任何 Java 源文件(检查 include/exclude 配置)");
      return undefined;
    }
    const analyzed = await cache.analyze(files, await analyzeOptions());
    // 全量分析后刷新 Problems 面板:保存 Java 文件触发的防抖刷新走这里。
    // 单文件/单接口同步只解析子集,不能用它覆盖其它文件的告警。
    if (!singleFile) {
      problems.setAnalysis(problemEntriesOf(analyzed.warnings, analyzed.endpoints));
    }
    return analyzed;
  };

  type SyncOptions = {
    scopeLabel: string;
    confirm?: boolean;
    selection?: { visible: number; hidden: number };
    /** 本次同步是否覆盖整个工作区(只有它为 true 时删除传播才会生效) */
    workspaceScope?: boolean;
    /** 基线分区键(Issue #9,默认 workspace 全量);子集同步各自独立,互不覆盖 */
    baselineScopeKey?: string;
    /** 仅同步变更(相对该 scope 的基线) */
    incrementalOnly?: boolean;
  };

  type SyncTarget = {
    /** 目标项目的文件夹根(可能多个同项目文件夹合并) */
    rootKeys: string[];
    /** 组内接口 */
    endpoints: EndpointInfo[];
    /** 目标设置(projectId 已按文件夹/工作区链解析) */
    settings: ReturnType<typeof getSettings>;
    /** 选择项目/读取配置的为代表文件夹;同项目多文件夹合并时只用第一个 */
    folder?: vscode.WorkspaceFolder;
    /** 展示用文件夹名 */
    folderLabel: string;
    /** 本目标的基线 scope(多根下含文件夹分区) */
    baselineScopeKey: string;
  };

  /**
   * 把解析结果按所属工作区文件夹分组成同步目标。
   * 多根下同 projectId 的文件夹必须合并成一个导入目标:deleteUnmatchedResources 是项目级镜像,
   * 分开同步会让第一组把第二组接口当成「未匹配」删除。绑定不同的文件夹才逐项目导入。
   */
  const buildSyncTargets = (endpoints: EndpointInfo[]): SyncTarget[] => {
    const multi = isMultiRootScoped();
    if (!multi) {
      return [{
        rootKeys: [],
        endpoints,
        settings: getSettings(),
        folder: undefined,
        folderLabel: "",
        baselineScopeKey: "workspace",
      }];
    }
    const groups = groupEndpointsByFolder(endpoints, scopedFolders());
    const byProject = new Map<number, SyncTarget>();
    for (const [rootKey, groupEndpoints] of groups) {
      const folder = scopeFolderOf(rootKey || undefined);
      const settings = settingsFor(folder);
      const key = settings.projectId;
      const label = rootKey ? rootKey.split("/").filter(Boolean).pop() ?? rootKey : "未分组";
      const existing = byProject.get(key);
      if (existing) {
        existing.rootKeys.push(rootKey);
        existing.endpoints.push(...groupEndpoints);
        existing.folderLabel = [...new Set([...existing.folderLabel.split("、"), label])].filter(Boolean).join("、");
        // 合并目标沿用第一个文件夹的 scope 分区;同 projectId 的同范围同步本来共享同一远端项目状态
        continue;
      }
      const joinedRootKey = rootKey;
      byProject.set(key, {
        rootKeys: [rootKey],
        endpoints: [...groupEndpoints],
        settings,
        folder,
        folderLabel: label,
        baselineScopeKey: baselineScopeKeyOf("workspace", joinedRootKey || undefined, true),
      });
    }
    return [...byProject.values()];
  };

  /** 子集同步的多根基线键:保留原子集 scope,同时附加文件夹分区,避免跨文件夹互相覆盖 */
  const scopedSubsetBaselineKey = (base: string, target: SyncTarget): string => {
    if (!isMultiRootScoped()) {
      return base;
    }
    const rootKey = target.rootKeys[0] || undefined;
    if (base === "workspace") {
      return target.baselineScopeKey;
    }
    return baselineScopeKeyOf(base, rootKey, true);
  };

  /** 同步一组接口(整包/单文件/单接口共用):先解析,再按文件夹绑定项目分组上传。 */
  const doSync = (
    emptyHint: string,
    prepare: (token?: vscode.CancellationToken) => Promise<Awaited<ReturnType<typeof analyzeWorkspace>> | undefined>,
    options: SyncOptions
  ): Promise<void> => {
    return syncFlight.run(async () => {
      try {
        // token 缺失先引导;项目绑定在每个分组目标内按文件夹解析。
        if (!(await ensureToken(secrets))) {
          return;
        }
        const analyzed = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "api2apifox: 解析 Java 源码与依赖索引...", cancellable: true },
          (progress, token) => {
            progress.report({ message: "扫描 Java 文件..." });
            return prepare(token);
          }
        );
        if (!analyzed) {
          return;
        }
        if (!analyzed.endpoints.length) {
          vscode.window.showWarningMessage(emptyHint);
          return;
        }
        for (const target of buildSyncTargets(analyzed.endpoints)) {
          await doSyncTarget(analyzed, target, options);
        }
      } catch (err) {
        // 覆盖 token/解析/进度阶段的任意拒绝值,避免单飞 promise 把 rejection 抛给多个命令入口
        vscode.window.showErrorMessage(`同步失败:${errorMessage(err)}`);
      }
    }, () => {
      vscode.window.showInformationMessage("正在同步中，请等待当前同步完成");
    });
  };

  /** 单个同步目标(一个 Apifox 项目)的删除预览、确认与上传 */
  const doSyncTarget = async (
    analyzed: NonNullable<Awaited<ReturnType<typeof analyzeWorkspace>>>,
    target: SyncTarget,
    options: SyncOptions
  ): Promise<void> => {
    try {
      const made = await makeClient(target.folder);
      if (!made) {
        return;
      }
      const { client } = made;
      const settings = made.settings;
      const targetLabel = target.folderLabel && isMultiRootScoped() ? ` · ${target.folderLabel}` : "";
      const scopeLabel = `${options.scopeLabel}${targetLabel}`;
      const targetAnalysis = {
        spec: specForEndpoints(analyzed.spec, target.endpoints),
        endpoints: target.endpoints,
        // warnings 会被 syncToApifox 原地追加提示语,分组时各组传副本互不污染
        warnings: [...analyzed.warnings],
      };
      // 与 CLI 共用同一个守卫:--include/--exclude 类扫描收窄同样会放行删除的范围外接口。
      const deletionScope = resolveDeletionScope({
        requested: settings.deleteUnmatchedResources === true,
        scopeType: options.workspaceScope === true ? "workspace" : "selection",
        scopeLabel,
        include: settings.include,
        exclude: settings.exclude,
      });
      const deleting = deletionScope.enabled;
      if (deletionScope.notice) {
        vscode.window.showWarningMessage(`api2apifox:${deletionScope.notice}`);
      }
      // 删除传播是破坏性操作:先拉远端快照算出「会删掉什么」,再让用户对着清单确认。
      // 预览必须用目标项目自己的接口子集,不能把其他文件夹/项目的接口纳入判定。
      let deletions: DeletionPreview | undefined;
      if (deleting) {
        try {
          deletions = await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "api2apifox: 获取 Apifox 现有接口与数据模型...",
              cancellable: false,
            },
            () => previewDeletionsWithClient(client, settings.projectId, targetAnalysis)
          );
        } catch (err) {
          vscode.window.showErrorMessage(`无法获取删除预览,已取消同步:${errorMessage(err)}`);
          return;
        }
      }
      if (options.confirm) {
        const picked = await vscode.window.showWarningMessage(
          deletions?.hasDeletions ? "确认删除并同步到 Apifox？" : "确认批量同步到 Apifox？",
          {
            modal: true,
            detail: buildSyncPreflightDetail({
              teamName: settings.teamName ?? "",
              projectName: settings.projectName ?? "",
              projectId: settings.projectId,
              scopeLabel,
              endpointCount: target.endpoints.length,
              endpointConflictBehavior: settings.endpointConflictBehavior,
              schemaConflictBehavior: settings.schemaConflictBehavior,
              visibleChecked: options.selection?.visible,
              hiddenChecked: options.selection?.hidden,
              deletions,
            }),
          },
          deletions?.hasDeletions ? "删除并同步" : "开始同步"
        );
        const confirmLabel = deletions?.hasDeletions ? "删除并同步" : "开始同步";
        if (picked !== confirmLabel) {
          return;
        }
      }
      try {
        const outcome = await syncToApifox(client, settings, targetAnalysis, {
          workspaceScope: options.workspaceScope === true,
          baselineStore: settings.syncBaseline ? treeProvider.baselineStore : undefined,
          baselineScopeKey: scopedSubsetBaselineKey(options.baselineScopeKey ?? "workspace", target),
          incrementalOnly: options.incrementalOnly,
        });
        // 同步成功后接口树的基线徽标要跟着刷新(子集同步不影响 workspace 基线)
        treeProvider.notifyBaselineUpdated();
        // 导入错误能归属到接口时挂到声明行;解析告警已在 analyzeWorkspace 全量分析时写入。
        problems.setSyncErrors(importErrorEntries(outcome.errors, target.endpoints));
        // 结果面板：汇总计数与本次同步的接口清单（Apifox 只返回聚合计数，不做逐接口状态推断）
        SyncResultPanel.createOrShow(
          buildSyncReport({
            counters: outcome.counters,
            errors: outcome.errors,
            // 重试必须出现在结果面板的「需要关注」里,否则同步变慢看起来毫无原因
            warnings: [
              ...analyzed.warnings,
              ...retryMessages(outcome.retries),
              ...(deletions?.hasDeletions ? [`删除传播:${deletionPreviewSummary(deletions)}`] : []),
            ],
            endpoints: target.endpoints,
            importedEndpoints: outcome.endpoints,
            apiBaseUrl: settings.apiBaseUrl,
            target: syncTargetLabel(settings.teamName ?? "", settings.projectName ?? "", settings.projectId),
            projectId: settings.projectId,
            projectUrl: projectWebUrl(settings.apiBaseUrl, settings.projectId),
            scope: scopeLabel,
            endpointConflictBehavior: settings.endpointConflictBehavior,
            schemaConflictBehavior: settings.schemaConflictBehavior,
            folderOf: folderKeyForTree,
            // 基线差异随报告进面板(Issue #9):接口行状态徽标 + 「本地基线差异」小节
            baseline: outcome.baseline,
            workspaceRoot: (target.folder?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? "",
          })
        );
        showResult(outcome.message, () => SyncResultPanel.showLast(), settings.apiBaseUrl, settings.projectId);
      } catch (err) {
        vscode.window.showErrorMessage(`同步失败:${errorMessage(err)}`);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`同步失败:${errorMessage(err)}`);
    }
  };

  type QuietSyncRequest = {
    scopeLabel: string;
    prepare: (token?: vscode.CancellationToken) => Promise<AnalyzeOutput | undefined>;
    /** 基线分区键(与手动同步同口径):文件自动同步与手动单文件同步共用一条基线 */
    baselineScopeKey?: string;
  };

  /**
   * 保存自动同步的同步路径(Issue #21):不弹确认框、不打开结果面板、进度只进状态栏。
   * 与手动同步共用同一个 single-flight,因此不会并发写同一项目。
   */
  const quietSync = async (request: QuietSyncRequest): Promise<AutoSyncRunResult> => {
    // 已有同步(含「同步整个项目」)在跑时直接让位,不排队等待、不弹提示:
    // retry=true 让调度器把这次保存放回队列,等当前同步结束后补上
    let result: AutoSyncRunResult = {
      ok: false,
      retry: true,
      message: `${request.scopeLabel}:已有同步在进行,本次自动同步已跳过`,
    };
    await syncFlight.run(
      async () => {
        const analyzed = await request.prepare();
        if (!analyzed) {
          result = { ok: false, message: `${request.scopeLabel}:解析未完成,已跳过自动同步` };
          return;
        }
        if (!analyzed.endpoints.length) {
          result = { ok: false, message: `${request.scopeLabel}:未发现可同步的接口` };
          return;
        }
        const details: string[] = [];
        const summaries: string[] = [];
        let anyFailed = false;
        let syncedTargets = 0;
        for (const target of buildSyncTargets(analyzed.endpoints)) {
          const made = await makeQuietClient(target.folder);
          if ("skipped" in made) {
            anyFailed = true;
            details.push(target.folderLabel ? `${target.folderLabel}:${made.skipped}` : made.skipped);
            continue;
          }
          const settings = made.settings;
          const targetAnalysis = {
            spec: specForEndpoints(analyzed.spec, target.endpoints),
            endpoints: target.endpoints,
            warnings: [...analyzed.warnings],
          };
          try {
            const outcome = await syncToApifox(made.client, settings, targetAnalysis, {
              quiet: true,
              baselineStore: settings.syncBaseline ? treeProvider.baselineStore : undefined,
              baselineScopeKey: scopedSubsetBaselineKey(request.baselineScopeKey ?? "workspace", target),
            });
            syncedTargets += 1;
            const failed = hasImportFailures(outcome);
            anyFailed ||= failed;
            details.push(...[outcome.message, ...analyzed.warnings, ...retryMessages(outcome.retries)]);
            // 摘要去掉 outcome 自带的「同步完成:」前缀,避免状态栏出现「同步完成:同步完成:」
            const summary = (outcome.message.split("\n")[0] ?? "").trim().replace(/^同步完成[:：]?/, "").trim();
            summaries.push(target.folderLabel && isMultiRootScoped() ? `${target.folderLabel}${summary ? `:${summary}` : ""}` : summary);
          } catch (err) {
            anyFailed = true;
            details.push(`${target.folderLabel || "工作区"}:${errorMessage(err)}`);
          }
        }
        treeProvider.notifyBaselineUpdated();
        if (!syncedTargets) {
          result = {
            ok: false,
            level: "warning",
            message: `${request.scopeLabel}:没有可同步的已绑定项目,已跳过自动同步`,
            detail: details.join("\n"),
          };
          return;
        }
        const summary = summaries.filter(Boolean).join(";");
        result = {
          ok: true,
          level: anyFailed ? "warning" : "info",
          message: `${request.scopeLabel}自动同步${anyFailed ? "有失败项" : "完成"}${summary ? `:${summary}` : ""}`,
          detail: details.join("\n"),
        };
      },
      // 后台场景不弹「正在同步中」提示:忙时静默让位,由调用方决定是否补同步
      () => undefined
    );
    return result;
  };

  /* ---------- 侧边栏「接口列表」树 ---------- */
  let saveRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** 保存自动同步的状态栏弱提示定时器(提示几秒后恢复项目名) */
  let autoSyncStatusTimer: ReturnType<typeof setTimeout> | undefined;
  const folderKeyForTree = (ep: { tag: string; controller: string }): string => {
    const settings = getSettings();
    const rootFolder = settings.rootFolderName.trim();
    const key = settings.folderNameSource === "controller" ? ep.controller : ep.tag;
    return rootFolder ? `${rootFolder}/${key}` : key;
  };

  /** 勾选/目录子集匹配键:多根下同 method+path 可分布在不同项目文件夹,键里必须带文件夹根 */
  const endpointMatchKey = (ep: EndpointInfo): string =>
    isMultiRootScoped()
      ? checkedKeyOf(ep, folderKeyOfEndpoint(ep, scopedFolders()))
      : `${ep.method} ${ep.path}`;

  const treeProvider = new ApiTreeProvider(
    analyzeWorkspace,
    folderKeyForTree,
    context.workspaceState,
    (ep: EndpointInfo) => folderKeyOfEndpoint(ep, scopedFolders()),
    (rootKey: string) => settingsFor(scopeFolderOf(rootKey)),
    isMultiRootScoped
  );

  // 设置中心一次保存会连续更新多个配置项；仅合并真正影响解析结果的变化。
  const treeAnalysisConfigKeys = [
    "apifoxHelper.include",
    "apifoxHelper.exclude",
    "apifoxHelper.pageTypeStyle",
    "apifoxHelper.folderNameSource",
    "apifoxHelper.rootFolderName",
    "apifoxHelper.helperProperties.enabled",
    "apifoxHelper.helperProperties.enumFieldDoc",
    "apifoxHelper.securityDocMode",
    "apifoxHelper.conditionDocMode",
    "apifoxHelper.includeHttpExchange",
    "apifoxHelper.maxDependencyJars",
    "apifoxHelper.dependencyRepos",
    "apifoxHelper.dependencyJars",
    "apifoxHelper.workspaceModules",
    "apifoxHelper.openapiInfoVersion",
  ];
  let configRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleConfigRefresh = () => {
    clearTimeout(configRefreshTimer);
    configRefreshTimer = setTimeout(() => {
      configRefreshTimer = undefined;
      treeProvider.refresh().catch(() => undefined);
    }, 500);
  };

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  const updateStatusBar = () => {
    const s = getSettings();
    const checked = treeProvider.checkedCount;
    if (isMultiRootScoped()) {
      // 多根:逐文件夹汇总绑定状态;未显式绑定的文件夹会回落到工作区级 projectId
      const scoped = scopedFolders();
      const parts = scoped.map((f) => {
        const fs = settingsFor(f);
        return `${f.name}: ${fs.projectName || fs.projectId || "未绑定"}`;
      });
      const boundCount = scoped.filter((f) => settingsFor(f).projectId > 0).length;
      statusBarItem.text = boundCount > 0
        ? `$(project) api2apifox: ${boundCount}/${scoped.length} 个文件夹已绑定${checked > 0 ? ` · $(check) ${checked}` : ""}`
        : `$(warning) api2apifox: ${scoped.length} 个文件夹未绑定`;
      statusBarItem.tooltip = `多根工作区项目绑定:\n${parts.join("\n")}\n点击打开 api2apifox 快捷操作盘`;
    } else if (s.projectId > 0) {
      statusBarItem.text = `$(project) api2apifox: ${s.projectName || s.projectId}${checked > 0 ? ` · $(check) ${checked}` : ""}`;
      statusBarItem.tooltip = `当前绑定项目: ${s.projectName || `ID: ${s.projectId}`}\n所属团队: ${s.teamName || "未记录"}\n点击打开 api2apifox 快捷操作盘`;
    } else {
      statusBarItem.text = `$(warning) api2apifox: 未绑定`;
      statusBarItem.tooltip = "尚未绑定 Apifox 项目，点击进行设置";
    }
    statusBarItem.command = "apifoxHelper.showStatusBarMenu";
    statusBarItem.show();
  };
  updateStatusBar();

  context.subscriptions.push(
    statusBarItem,
    vscode.commands.registerCommand("apifoxHelper.clearToken", async () => {
      const confirm = await vscode.window.showWarningMessage(
        "确定要清除当前保存的 Apifox 访问令牌吗？",
        "确定清除",
        "取消"
      );
      if (confirm === "确定清除") {
        await setToken(secrets, undefined);
        vscode.window.showInformationMessage("已清除访问令牌");
        updateStatusBar();
        treeProvider.fireChanged();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("apifoxHelper")) {
        treeProvider.setProjectScope(getSettings().projectId);
        updateStatusBar();
        // syncBaseline 开关与 projectId 变化都影响基线徽标;重算是纯内存操作,不必触发重解析
        treeProvider.refreshBaseline();
        treeProvider.fireChanged();
        if (treeAnalysisConfigKeys.some((key) => e.affectsConfiguration(key))) {
          scheduleConfigRefresh();
        }
        // 关闭自动同步时丢弃尚未执行的待同步,避免改完配置又被旧保存触发一次
        if (e.affectsConfiguration("apifoxHelper.autoSync") && getSettings().autoSync === "off") {
          autoSync.cancelPending();
        }
      }
    }),
    // 工作区文件夹增删改变分组模式与作用域集合:清缓存、重载勾选作用域并刷新
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      scopedFoldersCache = undefined;
      invalidatePomFilesCache();
      treeProvider.setProjectScope();
      updateStatusBar();
      treeProvider.refresh().catch(() => undefined);
    }),
    secrets.onDidChange((e) => {
      if (e.key === "apifoxHelper.token") {
        updateStatusBar();
        treeProvider.fireChanged();
      }
    }),
    new vscode.Disposable(() => {
      clearTimeout(configRefreshTimer);
      clearTimeout(saveRefreshTimer);
      clearTimeout(autoSyncStatusTimer);
      autoSync.dispose();
    })
  );

  const treeView = vscode.window.createTreeView("apifoxHelper.apiTree", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
    canSelectMany: false,
  });
  const updateTreeStatus = () => {
    const isFiltered = treeProvider.isFiltered();
    void vscode.commands.executeCommand("setContext", "apifoxHelper.isFiltered", isFiltered);
    const selection = treeProvider.getSelectionStats();
    const checked = selection.total;
    const total = treeProvider.allEndpoints().length;
    if (isFiltered) {
      const stats = treeProvider.getFilterStats();
      treeView.description = checked > 0
        ? `"${treeProvider.getFilterKeyword()}" (${stats.count}/${stats.total}) · 可见已选 ${selection.visible}${selection.hidden > 0 ? ` · 隐藏 ${selection.hidden}` : ""}`
        : `"${treeProvider.getFilterKeyword()}" (${stats.count}/${stats.total})`;
    } else if (total > 0) {
      treeView.description = checked > 0 ? `${total} 个接口 · 已勾选 ${checked}` : `${total} 个接口`;
    } else {
      treeView.description = undefined;
    }
  };

  // 目录展开/收起状态记录(刷新后保持用户折叠习惯)
  const recordFolderExpand = (kind: "expand" | "collapse") => (e: vscode.TreeViewExpansionEvent<ApiTreeNode>) => {
    const el = e.element;
    if (el && el.kind === "folder") {
      // 多根下目录 key 带组前缀,与 rebuild 时组内目录键一致
      treeProvider.setFolderUserExpanded(el.rootKey ? `${el.rootKey}\u0000${el.key}` : el.key, kind === "expand");
    } else if (el && el.kind === "projectGroup") {
      treeProvider.setFolderUserExpanded(`group:${el.rootKey}`, kind === "expand");
    }
  };

  let treeRefreshDirty = false;
  /** 立即刷新并清除脏标记 */
  const refreshApiTree = () => {
    treeRefreshDirty = false;
    treeProvider.refresh().catch(() => undefined);
  };
  /** 保存 Java 文件后延迟刷新:树不可见时只标记脏,避免大仓无谓解析 */
  const refreshApiTreeIfVisible = () => {
    if (treeView.visible) {
      refreshApiTree();
    } else {
      treeRefreshDirty = true;
    }
  };

  /** 自动同步结果的状态栏弱提示:几秒后自动恢复成项目名,不打断编码 */
  const showAutoSyncStatus = (outcome: AutoSyncOutcome) => {
    clearTimeout(autoSyncStatusTimer);
    const icon = outcome.status === "failed" || outcome.level === "warning" ? "$(warning)" : "$(cloud-upload)";
    statusBarItem.text = `${icon} api2apifox: ${outcome.message}`;
    statusBarItem.tooltip = outcome.detail
      ? `${outcome.message}\n\n${outcome.detail}\n\n点击打开 api2apifox 快捷操作盘`
      : `${outcome.message}\n\n点击打开 api2apifox 快捷操作盘`;
    statusBarItem.command = "apifoxHelper.showStatusBarMenu";
    statusBarItem.show();
    autoSyncStatusTimer = setTimeout(() => {
      autoSyncStatusTimer = undefined;
      updateStatusBar();
    }, 6000);
  };

  let lastAutoSyncFailureNotice = 0;
  /** 自动同步失败/无内容时写进输出面板并给一个不打断的「查看日志」入口 */
  const reportAutoSyncOutcome = (outcome: AutoSyncOutcome) => {
    if (outcome.detail) {
      const channel = getHelperOutputChannel();
      channel.appendLine(`[${new Date().toLocaleTimeString()}] 保存自动同步(${outcome.scope})${outcome.status === "failed" ? "失败" : ""}:`);
      for (const line of outcome.detail.split("\n").map((s) => s.trim()).filter(Boolean)) {
        channel.appendLine(`  ${line}`);
      }
    }
    showAutoSyncStatus(outcome);
    // 失败可能每次保存都复现(内容指纹未记为已同步),通知节流到每分钟一次,避免刷屏
    const now = Date.now();
    if (outcome.status === "failed" && now - lastAutoSyncFailureNotice >= 60_000) {
      lastAutoSyncFailureNotice = now;
      void vscode.window
        .showWarningMessage(`api2apifox: 保存自动同步失败(${outcome.message}),已跳过本次,不影响编码`, "查看日志")
        .then((action) => {
          if (action === "查看日志") {
            getHelperOutputChannel().show(true);
          }
        });
    }
  };

  const autoSync = createAutoSyncController({
    getMode: () => getSettings().autoSync,
    // 任何同步(含 syncWorkspace/勾选/单文件)进行中都抑制自动同步,避免并发写同一项目
    isBusy: () => syncFlight.isRunning(),
    isInScope: (fsPath) => isInScanScope(fsPath),
    runFile: (fsPath) => {
      const target = vscode.Uri.file(fsPath);
      return quietSync({
        scopeLabel: `当前文件 ${path.basename(fsPath)}`,
        baselineScopeKey: `ext-file:${target.fsPath}`,
        prepare: async (token) => {
          const allFiles = await collectFiles(undefined, token, target);
          if (!allFiles) {
            return undefined;
          }
          return cache.analyzeSubset(
            allFiles,
            await analyzeOptions(),
            (ep) => ep.fsPath === target.fsPath || ep.ownerFsPath === target.fsPath,
            `file:${target.fsPath}`
          );
        },
      });
    },
    runChecked: () => {
      const checked = treeProvider.getCheckedEndpoints();
      if (!checked.length) {
        return Promise.resolve({ ok: false, message: "接口列表中没有已勾选的接口,已跳过自动同步" });
      }
      const wanted = new Set(checked.map((e) => endpointMatchKey(e)));
      return quietSync({
        scopeLabel: `已勾选的 ${checked.length} 个接口`,
        baselineScopeKey: "ext-checked",
        prepare: async (token) => {
          const allFiles = await collectFiles(undefined, token);
          if (!allFiles) {
            return undefined;
          }
          return cache.analyzeSubset(
            allFiles,
            await analyzeOptions(),
            (ep) => wanted.has(endpointMatchKey(ep)),
            `checked:${[...wanted].sort().join("")}`
          );
        },
      });
    },
    onOutcome: reportAutoSyncOutcome,
  });

  context.subscriptions.push(
    treeView,
    treeView.onDidExpandElement(recordFolderExpand("expand")),
    treeView.onDidCollapseElement(recordFolderExpand("collapse")),
    treeView.onDidChangeVisibility((e) => {
      if (e.visible && treeRefreshDirty) {
        refreshApiTree();
      }
    }),
    treeProvider.onDidChangeTreeData(() => {
      updateTreeStatus();
      updateStatusBar();
    }),
    treeView.onDidChangeCheckboxState((e) => {
      let changed = false;
      for (const [node, state] of e.items) {
        const isChecked = state === vscode.TreeItemCheckboxState.Checked;
        if (node.kind === "endpoint") {
          treeProvider.setChecked(node.endpoint, isChecked);
          changed = true;
        } else if (node.kind === "folder") {
          treeProvider.setFolderChecked(node, isChecked);
          changed = true;
        }
      }
      if (changed) {
        treeProvider.fireChanged();
      }
    }),
    // 保存 Java 文件后自动刷新(防抖 800ms;树不可见时延迟到下次可见再刷),
    // 并按 apifoxHelper.autoSync 配置在同一防抖窗口后自动同步(Issue #21)
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.languageId === "java") {
        clearTimeout(saveRefreshTimer);
        saveRefreshTimer = setTimeout(() => {
          refreshApiTreeIfVisible();
        }, 800);
        // 自动同步自带同一防抖窗口,且与树刷新分开计时:改 .apifox-helper.properties
        // 会重置 saveRefreshTimer,不能让那次重置把自动同步一起吞掉
        autoSync.notifySave({ fsPath: doc.uri.fsPath, languageId: doc.languageId, content: doc.getText() });
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.refreshApiTree", async () => {
      await vscode.window.withProgress({ location: { viewId: "apifoxHelper.apiTree" } }, () => treeProvider.refresh());
    }),
    vscode.commands.registerCommand("apifoxHelper.filterApi", async () => {
      const current = treeProvider.getFilterKeyword();
      const val = await vscode.window.showInputBox({
        prompt: "输入关键字过滤接口列表 (支持路径、描述、方法、控制器，留空清空)",
        placeHolder: "例如: patient, /list, GET, 导出",
        value: current,
        valueSelection: current ? [0, current.length] : undefined,
      });
      if (val === undefined) {
        return;
      }
      const trimmed = val.trim();
      treeProvider.setFilter(trimmed);
      if (!trimmed && current) {
        vscode.window.showInformationMessage("已清除接口过滤");
      }
      // 命中数已实时显示在树标题 description,不再弹窗打扰
    }),
    vscode.commands.registerCommand("apifoxHelper.clearFilter", () => {
      if (treeProvider.isFiltered()) {
        treeProvider.clearFilter();
        vscode.window.showInformationMessage("已清除接口过滤");
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.gotoEndpoint", async (ep: EndpointInfo) => {
      try {
        const doc = await vscode.workspace.openTextDocument(ep.fsPath);
        const editor = await vscode.window.showTextDocument(doc, { preview: true });
        if (ep.methodRange) {
          const pos = doc.positionAt(ep.methodRange.startOffset);
          editor.selection = new vscode.Selection(pos, pos);
          editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        }
      } catch {
        vscode.window.showWarningMessage(`无法打开 ${ep.fsPath}`);
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.searchApi", async () => {
      const all = treeProvider.allEndpoints();
      if (!all.length) {
        vscode.window.showInformationMessage("接口列表为空,先执行「刷新接口列表」");
        return;
      }

      type SearchQuickPickItem = vscode.QuickPickItem & { ep?: EndpointInfo; isFilterAction?: boolean };

      const quickPick = vscode.window.createQuickPick<SearchQuickPickItem>();
      quickPick.placeholder = "搜索接口(路径 / 方法 / 描述 / 控制器)，回车跳转或过滤";
      quickPick.matchOnDescription = true;
      quickPick.matchOnDetail = true;

      const baseItems: SearchQuickPickItem[] = all.map((ep) => ({
        label: `${ep.method}  ${ep.path}`,
        description: ep.summary ?? "",
        detail: `${ep.controller}.${ep.operationId}`,
        ep,
      }));

      const updateItems = (filterText: string) => {
        const trimmed = filterText.trim();
        if (trimmed) {
          const filterActionItem: SearchQuickPickItem = {
            label: `$(filter) 在接口列表中过滤: "${trimmed}"`,
            description: "仅在侧边栏接口列表中保留匹配项",
            alwaysShow: true,
            isFilterAction: true,
          };
          quickPick.items = [filterActionItem, ...baseItems];
        } else {
          quickPick.items = baseItems;
        }
      };

      updateItems("");
      quickPick.onDidChangeValue((value) => {
        updateItems(value);
      });

      quickPick.onDidAccept(() => {
        const selection = quickPick.selectedItems[0];
        if (selection) {
          if (selection.isFilterAction) {
            treeProvider.setFilter(quickPick.value.trim());
            // 命中数已实时显示在树标题 description,不再弹窗打扰
          } else if (selection.ep) {
            vscode.commands.executeCommand("apifoxHelper.gotoEndpoint", selection.ep);
          }
        }
        quickPick.hide();
      });

      quickPick.onDidHide(() => {
        quickPick.dispose();
      });

      quickPick.show();
    }),
    vscode.commands.registerCommand("apifoxHelper.checkAllApis", () => {
      const count = treeProvider.checkAll();
      if (treeProvider.isFiltered()) {
        vscode.window.showInformationMessage(`已勾选当前过滤出的全部 ${count} 个接口`);
      } else {
        vscode.window.showInformationMessage(`已勾选全部 ${count} 个接口`);
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.uncheckAllApis", () => {
      const count = treeProvider.uncheckAll();
      if (treeProvider.isFiltered()) {
        vscode.window.showInformationMessage(`已取消勾选当前过滤出的 ${count} 个接口`);
      } else {
        vscode.window.showInformationMessage("已清空所有勾选的接口");
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.checkFolderApis", (node?: ApiTreeNode) => {
      if (node && node.kind === "folder") {
        treeProvider.setFolderChecked(node, true);
        treeProvider.fireChanged();
        vscode.window.showInformationMessage(`已勾选目录「${node.key}」下的全部接口`);
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.uncheckFolderApis", (node?: ApiTreeNode) => {
      if (node && node.kind === "folder") {
        treeProvider.setFolderChecked(node, false);
        treeProvider.fireChanged();
        vscode.window.showInformationMessage(`已取消勾选目录「${node.key}」下的接口`);
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.syncProjectGroupApis", async (node?: ApiTreeNode) => {
      if (!node || node.kind !== "projectGroup") {
        return;
      }
      const rootKey = node.rootKey ?? "";
      const endpoints = treeProvider.allEndpoints().filter((ep) =>
        (folderKeyOfEndpoint(ep, scopedFolders()) ?? "") === rootKey
      );
      if (!endpoints.length) {
        vscode.window.showWarningMessage("该项目文件夹下没有可同步的接口");
        return;
      }
      const wanted = new Set(endpoints.map((e) => endpointMatchKey(e)));
      await doSync(`项目文件夹「${node.name}」下未发现可同步的接口`, async (token) => {
        const allFiles = await collectFiles(undefined, token);
        if (!allFiles) {
          return undefined;
        }
        return cache.analyzeSubset(
          allFiles,
          await analyzeOptions(),
          (ep) => wanted.has(endpointMatchKey(ep)),
          `project-group:${rootKey || "unmanaged"}`
        );
      }, {
        scopeLabel: `项目文件夹「${node.name}」`,
        confirm: true,
        baselineScopeKey: `ext-project-group:${rootKey || "unmanaged"}`,
      });
    }),
    vscode.commands.registerCommand("apifoxHelper.syncFolderApis", async (node?: ApiTreeNode) => {
      if (!node || node.kind !== "folder") {
        return;
      }
      // 过滤状态下 folder 节点只包含可见接口；命令语义是“整个目录”，因此回到全量树取数。
      // 目录语义含子目录:`测评工作站` 应连带其下 `测评量表-*`
      const rootKey = node.rootKey ?? "";
      const endpoints = treeProvider.allEndpoints().filter((ep) => {
        // 多根:同名目录可能出现在不同项目分组,按节点所属组限定
        if (isMultiRootScoped() && (folderKeyOfEndpoint(ep, scopedFolders()) ?? "") !== rootKey) {
          return false;
        }
        const key = folderKeyForTree(ep);
        return key === node.key || key.startsWith(`${node.key}/`);
      });
      if (!endpoints.length) {
        vscode.window.showWarningMessage("该目录下没有可同步的接口");
        return;
      }
      const wanted = new Set(endpoints.map((e) => endpointMatchKey(e)));
      await doSync(`目录「${node.key}」下未发现可同步的接口`, async (token) => {
        const allFiles = await collectFiles(undefined, token);
        if (!allFiles) {
          return undefined;
        }
        return cache.analyzeSubset(allFiles, await analyzeOptions(), (ep) => wanted.has(endpointMatchKey(ep)), `folder:${node.key}`);
      }, { scopeLabel: `目录「${node.key}」`, confirm: true, baselineScopeKey: `ext-folder:${node.key}` });
    }),
    vscode.commands.registerCommand("apifoxHelper.syncCheckedApis", async () => {
      const stats = treeProvider.getSelectionStats();
      let checked = treeProvider.getCheckedEndpoints();
      let scopeLabel = "全部已选接口";
      let selection = { visible: stats.visible, hidden: stats.hidden };

      if (treeProvider.isFiltered() && stats.hidden > 0) {
        type CheckedScopeItem = vscode.QuickPickItem & { scope: "visible" | "all" };
        const items: CheckedScopeItem[] = [];
        if (stats.visible > 0) {
          items.push({
            label: `$(filter) 仅同步当前过滤中已选的 ${stats.visible} 个接口`,
            description: `不包含另外 ${stats.hidden} 个隐藏已选项（推荐）`,
            scope: "visible",
          });
        }
        items.push({
          label: `$(check-all) 同步全部已选的 ${stats.total} 个接口`,
          description: `包含当前过滤隐藏的 ${stats.hidden} 个接口`,
          scope: "all",
        });
        const picked = await vscode.window.showQuickPick(items, {
          title: "选择本次同步范围",
          placeHolder: "过滤不会自动取消此前的勾选，请确认本次同步范围",
        });
        if (!picked) {
          return;
        }
        if (picked.scope === "visible") {
          checked = treeProvider.getCheckedEndpoints("visible");
          scopeLabel = "当前过滤中已选接口";
          selection = { visible: checked.length, hidden: 0 };
        }
      }
      if (!checked.length) {
        vscode.window.showInformationMessage("先在接口列表中勾选要同步的接口(接口行前或目录前的复选框)");
        return;
      }
      // 全量上下文解析,只输出勾选接口(与单接口同步同机制)
      const wanted = new Set(checked.map((e) => endpointMatchKey(e)));
      await doSync("勾选的接口未在当前解析结果中", async (token) => {
        const allFiles = await collectFiles(undefined, token);
        if (!allFiles) {
          return undefined;
        }
        return cache.analyzeSubset(
          allFiles,
          await analyzeOptions(),
          (ep) => wanted.has(endpointMatchKey(ep)),
          `checked:${[...wanted].sort().join("")}`
        );
      }, {
        scopeLabel,
        confirm: true,
        selection,
        // 勾选集合随选择变化,用固定键存最近一次勾选同步的基线,不与 workspace 基线混用
        baselineScopeKey: "ext-checked",
      });
    }),
    vscode.commands.registerCommand("apifoxHelper.syncEndpoint", async (node?: ApiTreeNode) => {
      if (!node || node.kind !== "endpoint") {
        return;
      }
      const ep = node.endpoint;
      await doSync(`接口 [${ep.method} ${ep.path}] 未在当前解析结果中`, async (token) => {
        const allFiles = await collectFiles(undefined, token);
        if (!allFiles) {
          return undefined;
        }
        return cache.analyzeSubset(
          allFiles,
          await analyzeOptions(),
          (e) => e.fsPath === ep.fsPath && e.method === ep.method && e.path === ep.path,
          `ep:${ep.fsPath}:${ep.method} ${ep.path}`
        );
      }, { scopeLabel: `${ep.method} ${ep.path}`, baselineScopeKey: `ext-endpoint:${ep.method} ${ep.path}` });
    }),
    vscode.commands.registerCommand("apifoxHelper.copyEndpointPath", async (node?: ApiTreeNode) => {
      if (!node || node.kind !== "endpoint") {
        return;
      }
      await vscode.env.clipboard.writeText(node.endpoint.path);
      vscode.window.showInformationMessage(`已复制接口路径: ${node.endpoint.path}`);
    }),
    vscode.commands.registerCommand("apifoxHelper.copyEndpointFull", async (node?: ApiTreeNode) => {
      if (!node || node.kind !== "endpoint") {
        return;
      }
      const text = `${node.endpoint.method} ${node.endpoint.path}`;
      await vscode.env.clipboard.writeText(text);
      vscode.window.showInformationMessage(`已复制: ${text}`);
    }),
    vscode.commands.registerCommand("apifoxHelper.copyEndpointCurl", async (node?: ApiTreeNode) => {
      if (!node || node.kind !== "endpoint") {
        return;
      }
      const ep = node.endpoint;
      // 通过分析子集拿到该接口在 OpenAPI spec 中的 operation,
      // body 骨架复用同步口径的 schema(hidden/JsonIgnore/规则过滤已生效)。
      // 解析失败/取消时退化为不带 body 骨架的 cURL,保证命令始终可用。
      let operation: OperationLike | undefined;
      try {
        const allFiles = await collectFiles(undefined, undefined);
        if (allFiles) {
          const analyzed = cache.analyzeSubset(
            allFiles,
            await analyzeOptions(),
            (e) => e.fsPath === ep.fsPath && e.method === ep.method && e.path === ep.path,
            `ep:${ep.fsPath}:${ep.method} ${ep.path}`
          );
          const verb = ep.method.toLowerCase();
          const op = analyzed.spec.paths[ep.path]?.[verb];
          if (op && typeof op === "object") {
            operation = op as OperationLike;
          }
        }
      } catch {
        // 解析失败不阻断复制:退化为无 body 骨架版本
      }
      const settings = getSettings();
      const baseUrl = settings.baseUrl?.trim() || "http://localhost:8080";
      const { command, truncated } = buildCurlCommand(ep, operation, baseUrl);
      await vscode.env.clipboard.writeText(command);
      if (truncated) {
        vscode.window.showWarningMessage(
          `已复制 cURL(body 超过 ${CURL_BODY_TRUNCATE_BYTES / 1024}KB 已截断;完整报文请用「导出 OpenAPI 预览」)`
        );
      } else {
        vscode.window.showInformationMessage(`已复制 cURL: ${ep.method} ${ep.path}`);
      }
    }),
    vscode.commands.registerCommand("apifoxHelper.showStatusBarMenu", async () => {
      const settings = getSettings();
      const syncing = syncFlight.isRunning();
      const items: (vscode.QuickPickItem & { action: () => void; sync?: boolean })[] = [
        {
          label: "$(cloud-upload) 同步当前文件接口",
          description: "同步当前打开的 Java Controller 接口",
          action: () => vscode.commands.executeCommand("apifoxHelper.syncFile"),
          sync: true,
        },
        {
          label: "$(repo-sync) 同步工作区全部接口",
          description: "全量扫描并同步到 Apifox",
          action: () => vscode.commands.executeCommand("apifoxHelper.syncWorkspace"),
          sync: true,
        },
        {
          label: "$(diff) 仅同步变更的接口",
          description: "相对上次成功同步,只上传新增/已变更接口(本地基线)",
          action: () => vscode.commands.executeCommand("apifoxHelper.syncIncrementalWorkspace"),
          sync: true,
        },
        {
          label: "$(check-all) 同步勾选的接口",
          description: "同步侧边栏已勾选的接口",
          action: () => vscode.commands.executeCommand("apifoxHelper.syncCheckedApis"),
          sync: true,
        },
        {
          label: "$(search) 搜索接口",
          description: "全局搜索接口并快速跳转或过滤",
          action: () => vscode.commands.executeCommand("apifoxHelper.searchApi"),
        },
        {
          label: "$(project) 切换 Apifox 项目",
          description: isMultiRootScoped()
            ? `多根工作区 · ${scopedFolders().map((f) => `${f.name}→${settingsFor(f).projectName || settingsFor(f).projectId || "未绑定"}`).join(" · ")}`
            : `当前: ${settings.projectName || settings.projectId || "未绑定"}`,
          action: () => {
            if (!isMultiRootScoped()) {
              vscode.commands.executeCommand("apifoxHelper.selectProject");
              return;
            }
            // 多根:先选要绑定的文件夹再走项目向导
            void vscode.window.showQuickPick(
              scopedFolders().map((folder) => {
                const scoped = settingsFor(folder);
                return {
                  label: `$(folder) ${folder.name}`,
                  description: `当前: ${scoped.projectName || scoped.projectId || "未绑定"}`,
                  folder,
                };
              }),
              { placeHolder: "选择要绑定 Apifox 项目的工作区文件夹" }
            ).then((picked) => {
              if (picked) {
                void vscode.commands.executeCommand("apifoxHelper.selectProject", {
                  kind: "projectGroup",
                  rootKey: picked.folder.uri.fsPath.replace(/\\/g, "/").replace(/\/+$/, ""),
                  name: picked.folder.name,
                  projectId: 0,
                  projectName: "",
                  teamName: "",
                  endpoints: [],
                  children: [],
                } satisfies ApiTreeNode);
              }
            });
          },
        },
        {
          label: "$(table) 查看上次同步结果",
          description: "同步计数与接口清单",
          action: () => vscode.commands.executeCommand("apifoxHelper.showLastSyncResult"),
        },
        {
          label: "$(file-code) 导出 OpenAPI 预览",
          description: "生成 openapi.gen.json 规范文件",
          action: () => vscode.commands.executeCommand("apifoxHelper.exportOpenapi"),
        },
        {
          label: "$(export) 导出 CLI 配置",
          description: "扩展设置映射为 .api2apifox.json,并检测漂移",
          action: () => vscode.commands.executeCommand("apifoxHelper.exportCliConfig"),
        },
        {
          label: "$(gear) 打开设置中心",
          description: "配置访问令牌、团队、目录规则等",
          action: () => vscode.commands.executeCommand("apifoxHelper.openSettingsPanel"),
        },
      ];

      // 同步期间隐藏同步选项(命令 enablement 管不到自定义 QuickPick),非同步操作保持可用
      const visibleItems = syncing ? items.filter((item) => !item.sync) : items;
      const picked = await vscode.window.showQuickPick(visibleItems, {
        placeHolder: syncing
          ? "api2apifox: 正在同步中,同步选项暂不可用"
          : isMultiRootScoped()
            ? `api2apifox: 多根工作区 · ${scopedFolders().map((f) => `${f.name}→${settingsFor(f).projectName || settingsFor(f).projectId || "未绑定"}`).join(" · ")}`
            : `api2apifox: 当前项目 [${settings.projectName || settings.projectId || "未绑定"}]`,
      });
      if (picked) {
        picked.action();
      }
    })
  );
  // 初始加载(树视图首次可见时即有数据)
  treeProvider.refresh().catch(() => undefined);

  const openSettings = (node?: ApiTreeNode) => {
    // 多根下从项目组节点打开时,设置写入该文件夹级配置
    const targetFolder = node?.kind === "projectGroup" ? scopeFolderOf(node.rootKey || undefined) : undefined;
    SettingsPanel.createOrShow(secrets, () => {
      treeProvider.setProjectScope(getSettings().projectId);
      updateStatusBar();
      treeProvider.fireChanged();
    }, targetFolder);
  };

  // 命令:打开 Webview 设置中心表单面板
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.openSettingsPanel", (node?: ApiTreeNode) => openSettings(node))
  );

  // 命令:查看上次同步结果(面板关掉后可重新打开)
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.showLastSyncResult", () => SyncResultPanel.showLast())
  );

  // 命令:设置令牌
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.setToken", async () => {
      const current = await secrets.get("apifoxHelper.token");
      const token = await vscode.window.showInputBox({
        prompt: current ? "重新粘贴 Apifox API 访问令牌(留空取消)" : "粘贴 Apifox API 访问令牌(Apifox 客户端 → 头像 → 账号设置 → API 访问令牌)",
        password: true,
        ignoreFocusOut: true,
      });
      if (token === undefined) {
        return;
      }
      await setToken(secrets, token || undefined);
      treeProvider.fireChanged();
      vscode.window.showInformationMessage(token ? "访问令牌已保存(加密存储)" : "访问令牌已清除");
    })
  );

  // 命令:选择项目
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.selectProject", async (node?: ApiTreeNode) => {
      // 多根下从项目组节点触发时,绑定写到该文件夹级配置;否则保持工作区级绑定
      const targetFolder = node?.kind === "projectGroup" ? scopeFolderOf(node.rootKey || undefined) : undefined;
      const settings = settingsFor(targetFolder);
      const token = await ensureToken(secrets);
      if (!token) {
        return;
      }
      const ok = await selectProject(new ApifoxClient(settings.apiBaseUrl, token), targetFolder);
      if (ok) {
        treeProvider.setProjectScope(getSettings().projectId);
        updateStatusBar();
      }
    })
  );

  // 命令:同步整个项目
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.syncWorkspace", async () => {
      await doSync(
        "没有扫描到任何 Java 源文件",
        (token) => analyzeWorkspace(undefined, token),
        { scopeLabel: "整个工作区", confirm: true, workspaceScope: true }
      );
    })
  );

  // 命令:仅同步变更(Issue #9):相对「整个工作区」基线的新增/已变更接口才进入导入包
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.syncIncrementalWorkspace", async () => {
      const settings = getSettings();
      if (!settings.syncBaseline) {
        vscode.window.showWarningMessage("增量同步需要本地基线:请在设置中开启 apifoxHelper.syncBaseline");
        return;
      }
      await doSync(
        "没有扫描到任何 Java 源文件",
        (token) => analyzeWorkspace(undefined, token),
        {
          scopeLabel: "整个工作区(仅变更)",
          confirm: true,
          workspaceScope: true,
          incrementalOnly: true,
          baselineScopeKey: "workspace",
        }
      );
    })
  );

  // 命令:同步单个文件(命令面板取当前编辑器;右键菜单取所选文件)
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.syncFile", async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        vscode.window.showWarningMessage("请先打开一个 Java 文件");
        return;
      }
      // 用全量源码做类型解析,只输出该文件的接口(单文件解析会丢失跨文件 DTO)
      await doSync("该文件中未发现 REST 接口(@RestController/@Controller/@FeignClient/@Path)", async (token) => {
        const allFiles = await collectFiles(undefined, token, target);
        if (!allFiles) {
          return undefined;
        }
        return cache.analyzeSubset(
          allFiles,
          await analyzeOptions(),
          (ep) => ep.fsPath === target.fsPath || ep.ownerFsPath === target.fsPath,
          `file:${target.fsPath}`
        );
      }, { scopeLabel: `当前文件 ${path.basename(target.fsPath)}`, baselineScopeKey: `ext-file:${target.fsPath}` });
    })
  );

  // 命令:同步单个接口(CodeLens / 编辑器菜单)
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.syncMethod", async (uri?: vscode.Uri, offset?: number) => {
      const editor = vscode.window.activeTextEditor;
      const target = uri ?? editor?.document.uri;
      if (!target) {
        vscode.window.showWarningMessage("请先打开一个 Java 文件");
        return;
      }
      let pos = offset;
      if (pos === undefined && editor && editor.document.uri.toString() === target.toString()) {
        pos = editor.document.offsetAt(editor.selection.active);
      }
      if (pos === undefined) {
        vscode.window.showWarningMessage("无法定位接口位置");
        return;
      }
      const files = await collectFiles(target);
      if (!files?.length) {
        return;
      }
      const allEndpoints = cache.endpointsOfFile(files[0].fsPath, files[0].content);
      const endpoint = endpointAt(allEndpoints, files[0].fsPath, pos);
      if (!endpoint) {
        vscode.window.showWarningMessage("光标附近未发现 REST 接口方法");
        return;
      }
      // CodeLens 的单文件解析不经过 analyzeOptions,路径无前缀;按本次同步的前缀映射成真实路径再匹配
      const options = await analyzeOptions();
      const endpointPath = withPathPrefix(endpoint.path, options.pathPrefixOf?.(endpoint.fsPath) ?? "");
      // 用全量上下文解析类型,只输出该接口
      await doSync("未发现可同步的接口", async (token) => {
        const allFiles = await collectFiles(undefined, token, target);
        const source = allFiles ?? files;
        return cache.analyzeSubset(
          source,
          options,
          (ep) => ep.fsPath === endpoint.fsPath && ep.method === endpoint.method && ep.path === endpointPath,
          `ep:${endpoint.fsPath}:${endpoint.method} ${endpointPath}`
        );
      }, { scopeLabel: `${endpoint.method} ${endpointPath}`, baselineScopeKey: `ext-endpoint:${endpoint.method} ${endpointPath}` });
    })
  );

  // 命令:导出 OpenAPI 预览
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.exportOpenapi", async () => {
      const files = await collectFiles();
      if (!files) {
        return;
      }
      const analyzed = cache.analyze(files, await analyzeOptions());
      if (!vscode.workspace.workspaceFolders?.length) {
        return;
      }
      const groups = isMultiRootScoped()
        ? groupEndpointsByFolder(analyzed.endpoints, scopedFolders())
        : new Map([[vscode.workspace.workspaceFolders[0].uri.fsPath.replace(/\\/g, "/").replace(/\/+$/, ""), analyzed.endpoints]]);
      const written: { count: number; outPath: string }[] = [];
      for (const [rootKey, endpoints] of groups) {
        if (!endpoints.length) {
          continue;
        }
        const scopeFolder = isMultiRootScoped()
          ? scopeFolderOf(rootKey || undefined)
          : vscode.workspace.workspaceFolders[0];
        // 接口文件不在任何项目文件夹(rootKey="")时导出到第一个工作区根
        const outDir = scopeFolder?.uri.fsPath ?? vscode.workspace.workspaceFolders[0].uri.fsPath;
        const settings = settingsFor(scopeFolder);
        if (path.isAbsolute(settings.exportPath)) {
          // 绝对导出路径无法按文件夹分文件;多根下合并导出一份,保持单根/单文件路径语义
          if (!written.some((w) => w.outPath === settings.exportPath)) {
            await fs.promises.writeFile(settings.exportPath, JSON.stringify(analyzed.spec, null, 2), "utf8");
            written.push({ count: analyzed.endpoints.length, outPath: settings.exportPath });
          }
          break;
        }
        const outPath = path.join(outDir, settings.exportPath);
        const spec = isMultiRootScoped() ? specForEndpoints(analyzed.spec, endpoints) : analyzed.spec;
        await fs.promises.writeFile(outPath, JSON.stringify(spec, null, 2), "utf8");
        written.push({ count: endpoints.length, outPath });
      }
      if (!written.length) {
        return;
      }
      const summary = written.length === 1
        ? `已导出 ${written[0].count} 个接口到 ${path.basename(written[0].outPath)}(解析告警 ${analyzed.warnings.length} 条)`
        : `已按文件夹导出 ${written.length} 份 OpenAPI:${written.map((w) => `\n  ${w.count} 个接口 → ${w.outPath}`).join("")}`;
      const action = await vscode.window.showInformationMessage(summary, "打开文件");
      if (action === "打开文件") {
        const doc = await vscode.workspace.openTextDocument(written[0].outPath);
        await vscode.window.showTextDocument(doc);
      }
    })
  );

  // 命令:导出 CLI 配置 / 复制等效命令(单向生成,不写入 token)
  context.subscriptions.push(
    vscode.commands.registerCommand("apifoxHelper.exportCliConfig", async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        vscode.window.showWarningMessage("请先打开一个工作区文件夹");
        return;
      }
      const configPath = path.join(folder.uri.fsPath, CLI_CONFIG_FILENAME);
      const settings = getSettings();
      const expected = buildCliConfig(settings, vscode.workspace.name);
      const status = readCliConfigFile(configPath);

      // 已存在且字段不一致:先展示漂移,由用户显式确认是否一键更新
      if (status.kind === "ok") {
        const drift = detectCliConfigDrift(expected, status.config);
        if (!drift.length) {
          const action = await vscode.window.showInformationMessage(
            `${CLI_CONFIG_FILENAME} 已与扩展设置一致,无需更新`,
            "复制等效命令",
            "打开文件"
          );
          if (action === "复制等效命令") {
            await vscode.env.clipboard.writeText(equivalentCliCommand());
            vscode.window.showInformationMessage(`已复制: ${equivalentCliCommand()}`);
          } else if (action === "打开文件") {
            const doc = await vscode.workspace.openTextDocument(configPath);
            await vscode.window.showTextDocument(doc);
          }
          return;
        }
        const preview = drift
          .slice(0, 8)
          .map((item) => `${item.key}: ${JSON.stringify(item.file)} → ${JSON.stringify(item.extension)}`)
          .join("\n");
        const picked = await vscode.window.showWarningMessage(
          `${CLI_CONFIG_FILENAME} 与扩展设置存在 ${drift.length} 处漂移`,
          {
            modal: true,
            detail: `${preview}${drift.length > 8 ? `\n…等 ${drift.length} 处` : ""}\n\n更新将整体覆盖该文件(不写入 token),或仅复制等效 CLI 命令。`,
          },
          "更新为扩展设置",
          "复制等效命令"
        );
        if (picked === "复制等效命令") {
          await vscode.env.clipboard.writeText(equivalentCliCommand());
          vscode.window.showInformationMessage(`已复制: ${equivalentCliCommand()}`);
          return;
        }
        if (picked !== "更新为扩展设置") {
          return;
        }
      } else if (status.kind === "invalid") {
        const picked = await vscode.window.showWarningMessage(
          `${CLI_CONFIG_FILENAME} 不是合法 JSON(${status.message}),是否覆盖为扩展设置?`,
          { modal: true },
          "覆盖写入",
          "复制等效命令"
        );
        if (picked === "复制等效命令") {
          await vscode.env.clipboard.writeText(equivalentCliCommand());
          vscode.window.showInformationMessage(`已复制: ${equivalentCliCommand()}`);
          return;
        }
        if (picked !== "覆盖写入") {
          return;
        }
      }

      await writeCliConfig(configPath, expected);
      const action = await vscode.window.showInformationMessage(
        `已导出扩展设置到 ${CLI_CONFIG_FILENAME}(未写入 token;CLI 令牌请用 API2APIFOX_TOKEN 环境变量)`,
        "打开文件",
        "复制等效命令"
      );
      if (action === "打开文件") {
        const doc = await vscode.workspace.openTextDocument(configPath);
        await vscode.window.showTextDocument(doc);
      } else if (action === "复制等效命令") {
        await vscode.env.clipboard.writeText(equivalentCliCommand());
      }
    })
  );

  // CodeLens:接口方法上方「同步此接口」
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ language: "java" }, {
      provideCodeLenses(document) {
        const settings = getSettings();
        if (!settings.enableCodeLens) {
          return [];
        }
        // include/exclude 粗过滤,避免在无关文件上解析(与保存自动同步共用同一判定)
        if (!isInScanScope(document.uri.fsPath)) {
          return [];
        }
        let endpoints;
        try {
          endpoints = cache.endpointsOfFile(document.uri.fsPath, document.getText());
        } catch {
          return [];
        }
        return endpoints
          .filter((e) => e.methodRange)
          .map((e) => {
            const line = Math.max(0, e.methodRange!.startLine - 1);
            return new vscode.CodeLens(
              new vscode.Range(line, 0, line, 0),
              {
                title: "$(cloud-upload) 同步此接口到 Apifox",
                command: "apifoxHelper.syncMethod",
                arguments: [document.uri, e.methodRange!.startOffset],
              }
            );
          });
      },
    })
  );
}

/**
 * 文件是否在扫描范围内:工作区根下隐藏目录、include/exclude 之外的 Java 文件都不算。
 * CodeLens 与保存自动同步共用同一口径,避免「CodeLens 出现但自动同步跳过」的不一致。
 */
function isInScanScope(fsPath: string): boolean {
  const settings = getSettings();
  const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath))?.uri.fsPath;
  if (root && isInHiddenDirectory(path.dirname(fsPath), root)) {
    return false;
  }
  // include/exclude 是工作区相对 glob:用绝对路径会让工作区自身所在的隐藏目录
  // (如 `.vscode-test/...`)命中 `**/.*/**`,把整个工作区都判成超范围
  const rel = (root ? path.relative(root, fsPath) : fsPath).replace(/\\/g, "/");
  return settings.include.some((g) => matchGlobLoose(g, rel)) && !settings.exclude.some((g) => matchGlobLoose(g, rel));
}

/** 简化版 glob 判断(仅用于 CodeLens/自动同步粗过滤,精度不够时宁可多解析) */
function matchGlobLoose(glob: string, relPath: string): boolean {
  return expandBraces(glob).some((g) => {
    const toRegExp = (pattern: string) =>
      new RegExp(
        "^" +
          pattern
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*\*/g, "\u0000")
            .replace(/\*/g, "[^/]*")
            .replace(/\u0000/g, ".*")
            .replace(/\?/g, ".") +
          "$"
      );
    // `**/src/...` 也应匹配工作区相对路径 `src/...`(glob 语义里 `**/` 可匹配零级目录),
    // 否则相对路径永远差一个前导目录,include 判定会全部落空
    return toRegExp(g).test(relPath) || (g.startsWith("**/") && toRegExp(g.slice(3)).test(relPath));
  });
}

/** 展开 {a,b} 花括号(vscode 的 include/exclude glob 支持该语法,递归处理嵌套) */
function expandBraces(pattern: string): string[] {
  const m = /\{([^{}]+)\}/.exec(pattern);
  if (!m) {
    return [pattern];
  }
  const [full, body] = m;
  return body
    .split(",")
    .flatMap((alt) => expandBraces(pattern.slice(0, m.index) + alt + pattern.slice(m.index + full.length)));
}

let helperOutputChannel: vscode.OutputChannel | undefined;

/** 同步完成通知里的「打开 Apifox 项目」入口文案 */
const OPEN_PROJECT_ACTION = "打开 Apifox 项目";

function getHelperOutputChannel(): vscode.OutputChannel {
  if (!helperOutputChannel) {
    helperOutputChannel = vscode.window.createOutputChannel("api2apifox");
  }
  return helperOutputChannel;
}

function showResult(message: string, onOpenReport: (() => void) | undefined, apiBaseUrl: string, projectId: number): void {
  const projectUrl = projectWebUrl(apiBaseUrl, projectId);
  const lines = message.split("\n").map((s) => s.trim()).filter(Boolean);
  const summary = lines[0] || "同步完成";
  const hasDetails = lines.length > 1;
  const hasWarningsOrErrors = lines.slice(1).some((l) => l.startsWith("⚠") || l.includes("失败") || l.includes("错误"));

  if (hasDetails) {
    const channel = getHelperOutputChannel();
    channel.clear();
    channel.appendLine(`[${new Date().toLocaleTimeString()}] Apifox 同步结果:`);
    for (const l of lines) {
      channel.appendLine(l);
    }
  }

  const buttons: string[] = [];
  if (onOpenReport) {
    buttons.push("查看结果表");
  }
  // 私有化部署推导不出 app.apifox.com 地址时不放该按钮，避免点了打不开
  if (projectUrl) {
    buttons.push(OPEN_PROJECT_ACTION);
  }
  if (hasDetails) {
    buttons.push("查看日志");
  }

  const picked = hasWarningsOrErrors
    ? vscode.window.showWarningMessage(summary, ...buttons)
    : vscode.window.showInformationMessage(summary, ...buttons);

  void picked.then((action) => {
    if (action === "查看日志") {
      getHelperOutputChannel().show(true);
    } else if (action === "查看结果表") {
      onOpenReport?.();
    } else if (action === OPEN_PROJECT_ACTION && projectUrl) {
      void vscode.env.openExternal(vscode.Uri.parse(projectUrl));
    }
  });
}

export function deactivate(): void {}
