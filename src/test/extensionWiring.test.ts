/**
 * 扩展接线回归测试(#20 删除传播 / #54 conditionDocMode)。
 *
 * 上传层与解析层都有单测,但它们在 e19025c(#21 保存自动同步)覆盖掉 extension.ts 的接线后
 * 依然全绿:那些测试直接调用 syncToApifox(..., {workspaceScope:true}) 或
 * analyze(..., {conditionDocMode}),从不经过扩展真正的命令入口。于是两个回退被 845 项绿灯掩盖:
 *  - syncWorkspace 不再透传 workspaceScope → uploader 的删除守卫按 selection 处理,
 *    deleteUnmatchedResources 恒为 false,设置开着却静默不删;
 *  - analyzeOptions 不再传 conditionDocMode → 设置 description/query 实际按 off 生效。
 *
 * 这里用最小 vscode 替身跑真实的 activate() 与真实命令,断言的是假 Apifox 服务收到的
 * 请求体(最终 options 与 spec),而不是某个内部变量,因此只有真正接线才可能通过。
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import Module from "node:module";
import { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

interface RecordedRequest {
  method: string;
  url: string;
  body: any;
}

interface RecordedWarning {
  message: string;
  detail?: string;
  buttons: string[];
}

interface Harness {
  vscode: any;
  root: string;
  /** activate 时传入的 workspaceState 存储(基线断言用) */
  lastMemento?: Map<string, unknown>;
  config: Record<string, unknown>;
  requests: RecordedRequest[];
  warnings: RecordedWarning[];
  errors: string[];
  infos: string[];
  findFilesCalls: string[];
  commands: Map<string, (...args: any[]) => any>;
  /** 触发一次「配置项变化」,等价于用户在设置中心改了某个 key */
  fireConfigChange: (key: string) => void;
  dispose: () => void;
}

const JAVA_FIXTURE = `import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api")
public class ListController {
  @GetMapping(value = "/list", params = "v=1")
  public String listV1() { return "v1"; }

  @GetMapping(value = "/list", params = "v=2")
  public String listV2() { return "v2"; }
}
`;

/** Spring 6 声明式 HTTP 客户端:只有 apifoxHelper.includeHttpExchange 打开时才会产接口 */
const HTTP_EXCHANGE_FIXTURE = `import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;
import org.springframework.web.bind.annotation.PathVariable;

@HttpExchange("/order")
public interface OrderClient {
  @GetExchange("/{id}")
  Object get(@PathVariable("id") Long id);
}
`;

/** 远端现状:有一个本地 spec 里不存在的接口与数据模型,删除传播才会真的删东西 */
const REMOTE_DOC = {
  openapi: "3.0.0",
  info: { title: "远端现状", version: "1.0.0" },
  paths: { "/legacy/gone": { get: { summary: "远端遗留接口" } } },
  components: { schemas: { LegacyDto: { type: "object" } } },
};

const disposable = { dispose() {} };

function createHarness(): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-wiring-"));
  fs.mkdirSync(path.join(root, "src/main/java/demo"), { recursive: true });
  const javaFile = path.join(root, "src/main/java/demo/ListController.java");
  fs.writeFileSync(javaFile, JAVA_FIXTURE, "utf8");
  const httpExchangeFile = path.join(root, "src/main/java/demo/OrderClient.java");
  fs.writeFileSync(httpExchangeFile, HTTP_EXCHANGE_FIXTURE, "utf8");

  const requests: RecordedRequest[] = [];
  const warnings: RecordedWarning[] = [];
  const errors: string[] = [];
  const infos: string[] = [];
  const findFilesCalls: string[] = [];
  const commands = new Map<string, (...args: any[]) => any>();
  let configChangeHandler: ((e: { affectsConfiguration: (key: string) => boolean }) => void) | undefined;

  const config: Record<string, unknown> = {
    projectId: 10,
    projectName: "Host Project",
    teamName: "Host Team",
    apiBaseUrl: "",
    deleteUnmatchedResources: true,
    conditionDocMode: "off",
    includeHttpExchange: false,
    // 关闭依赖解析与 application 前缀读取:测试只关心接线,不需要磁盘上的 Maven 仓库
    dependencyRepos: [],
    dependencyJars: [],
    applySpringPathPrefix: false,
    "helperProperties.enabled": false,
    retryCount: 0,
    syncBaseline: true,
    autoSync: "off",
    enableCodeLens: false,
    include: ["**/src/main/java/**/*.java"],
    exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"],
  };

  const workspaceFolder = { uri: { fsPath: root, scheme: "file" }, name: "wiring", index: 0 };
  const javaUris = [javaFile, httpExchangeFile].map((fsPath) => ({
    fsPath,
    scheme: "file",
    toString: () => `file://${fsPath}`,
  }));

  const treeView: any = {
    description: undefined,
    visible: false,
    onDidExpandElement: () => disposable,
    onDidCollapseElement: () => disposable,
    onDidChangeVisibility: () => disposable,
    onDidChangeCheckboxState: () => disposable,
    dispose() {},
  };
  const panel: any = {
    viewColumn: 2,
    webview: {
      html: "",
      onDidReceiveMessage: () => disposable,
      asWebviewUri: (uri: unknown) => uri,
      cspSource: "vscode-resource:",
      postMessage: async () => true,
    },
    onDidDispose: () => disposable,
    onDidChangeViewState: () => disposable,
    reveal() {},
    dispose() {},
  };
  const outputChannel = { appendLine() {}, append() {}, clear() {}, show() {}, dispose() {} };

  const vscode: any = {
    commands: {
      registerCommand(name: string, handler: (...args: any[]) => any) {
        commands.set(name, handler);
        return disposable;
      },
      executeCommand: async () => undefined,
    },
    window: {
      // 确认框统一点第一个按钮(「删除并同步」/「开始同步」),即用户确认执行
      showWarningMessage: async (...args: any[]) => {
        const [message, second, ...rest] = args;
        const options = typeof second === "object" && second !== null ? second : undefined;
        const buttons = (options ? rest : [second, ...rest]).filter((item): item is string => typeof item === "string");
        warnings.push({ message: String(message), detail: options?.detail, buttons });
        return buttons[0];
      },
      showErrorMessage: async (message: string) => {
        errors.push(String(message));
        return undefined;
      },
      showInformationMessage: async (message: string) => {
        infos.push(String(message));
        return undefined;
      },
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      createQuickPick: () => ({
        items: [],
        selectedItems: [],
        buttons: [],
        onDidTriggerButton() {},
        onDidAccept() {},
        onDidHide() {},
        onDidChangeValue() {},
        dispose() {},
        show() {},
        hide() {},
      }),
      withProgress: async (_options: unknown, task: (progress: any, token: any) => unknown) =>
        task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => disposable }),
      createTreeView: () => treeView,
      createStatusBarItem: () => ({ text: "", tooltip: "", command: "", show() {}, hide() {}, dispose() {} }),
      createOutputChannel: () => outputChannel,
      createWebviewPanel: () => panel,
      showTextDocument: async () => ({ selection: undefined, revealRange() {} }),
      activeTextEditor: undefined,
    },
    workspace: {
      name: "wiring",
      workspaceFolders: [workspaceFolder],
      getWorkspaceFolder: () => workspaceFolder,
      findFiles: async (include: string) => {
        findFilesCalls.push(include);
        return include.includes(".java") ? javaUris : [];
      },
      getConfiguration: () => ({
        get: (key: string, fallback: unknown) => (key in config ? config[key] : fallback),
        update: async () => undefined,
        has: (key: string) => key in config,
        inspect: () => undefined,
      }),
      createFileSystemWatcher: () => ({
        onDidCreate: () => disposable,
        onDidChange: () => disposable,
        onDidDelete: () => disposable,
        dispose() {},
      }),
      onDidSaveTextDocument: () => disposable,
      onDidChangeWorkspaceFolders: () => disposable,
      onDidChangeConfiguration: (handler: typeof configChangeHandler) => {
        configChangeHandler = handler;
        return disposable;
      },
      openTextDocument: async () => ({ positionAt: () => ({ line: 0, character: 0 }), getText: () => "" }),
    },
    languages: {
      registerCodeLensProvider: () => disposable,
      // Problems 面板接线(#22):activate 时创建诊断集合,分析后写入
      createDiagnosticCollection: () => ({ set() {}, clear() {}, dispose() {} }),
    },
    env: { clipboard: { writeText: async () => undefined }, openExternal: async () => true },
    extensions: { getExtension: () => ({ packageJSON: { version: "test" } }) },
    Uri: {
      file: (fsPath: string) => ({ fsPath, scheme: "file", path: fsPath, toString: () => `file://${fsPath}` }),
      parse: (value: string) => ({ fsPath: value, scheme: "https", toString: () => value }),
    },
    EventEmitter: class {
      event = () => disposable;
      fire() {}
      dispose() {}
    },
    Disposable: class {
      constructor(private readonly fn?: () => void) {}
      dispose() {
        this.fn?.();
      }
    },
    TreeItem: class {
      constructor(public label: string, public collapsibleState: number) {}
    },
    CodeLens: class {
      constructor(public range: unknown, public command?: unknown) {}
    },
    Range: class {},
    Diagnostic: class {
      source?: string;
      code?: string;
      constructor(public range: unknown, public message: string, public severity?: number) {}
    },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    Selection: class {},
    ThemeIcon: class {},
    ThemeColor: class {},
    MarkdownString: class {},
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    ViewColumn: { Active: -1, Beside: -2, One: 1 },
    TextEditorRevealType: { InCenter: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    QuickInputButtons: { Back: {} },
  };

  return {
    vscode,
    root,
    config,
    requests,
    warnings,
    errors,
    infos,
    findFilesCalls,
    commands,
    fireConfigChange: (key: string) => {
      // 与真实 VS Code 一致:改子键时父级 "apifoxHelper" 也算受影响
      configChangeHandler?.({
        affectsConfiguration: (candidate: string) => key === candidate || key.startsWith(`${candidate}.`),
      });
    },
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** 假 Apifox 服务:记录每个请求体,export-openapi 返回远端现状,其余按导入成功应答 */
function startApifox(harness: Harness): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0];
      let body: unknown = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      harness.requests.push({ method: req.method ?? "", url, body });
      res.writeHead(200, { "content-type": "application/json" });
      if (url.endsWith("/export-openapi")) {
        res.end(JSON.stringify(REMOTE_DOC));
        return;
      }
      res.end(JSON.stringify({ counters: { endpointCreated: 1 }, errors: [] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/** 在 vscode 替身生效的前提下加载 extension.js,拿到 activate */
function loadExtension(vscode: any): { activate: (context: any) => void } {
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  loader._load = function (request: string, ...rest: any[]) {
    return request === "vscode" ? vscode : original.call(this, request, ...rest);
  };
  try {
    return require("../extension");
  } finally {
    loader._load = original;
  }
}

function makeContext(vscode: any): any {
  const store = new Map<string, string>([["apifoxHelper.token", "test-token"]]);
  const memento = new Map<string, unknown>();
  return {
    memento,
    subscriptions: [],
    secrets: {
      get: async (key: string) => store.get(key),
      store: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
      onDidChange: () => disposable,
    },
    workspaceState: {
      get: (key: string, fallback?: unknown) => (memento.has(key) ? memento.get(key) : fallback),
      update: async (key: string, value: unknown) => {
        memento.set(key, value);
      },
    },
    globalState: {
      get: (_key: string, fallback?: unknown) => fallback,
      update: async () => undefined,
    },
    extensionUri: vscode.Uri.file("/tmp/api2apifox-extension"),
    extensionPath: "/tmp/api2apifox-extension",
  };
}

/** 最近一次导入请求里的 spec */
function lastImportedSpec(harness: Harness): any {
  const imported = [...harness.requests].reverse().find((r) => r.url.endsWith("/import-openapi"));
  assert.ok(imported, `没有找到导入请求:${JSON.stringify(harness.requests.map((r) => r.url))}`);
  return JSON.parse((imported!.body as { input: string }).input);
}

test("extension 接线:上传层/解析层绿了不代表入口接了线(#20 / #54 / #23 / Q-4)", async (t) => {
  const harness = createHarness();
  const apifox = await startApifox(harness);
  harness.config.apiBaseUrl = apifox.baseUrl;

  const extension = loadExtension(harness.vscode);
  const ctx = makeContext(harness.vscode);
  harness.lastMemento = ctx.memento;
  extension.activate(ctx);
  // activate 末尾会异步刷新接口树;等它落地,避免与下面的命令互相干扰
  await new Promise((resolve) => setTimeout(resolve, 300));

  try {
    await t.test("syncWorkspace 先拉远端快照预览删除,再带 workspaceScope 导入", async () => {
      harness.requests.length = 0;
      harness.warnings.length = 0;
      harness.errors.length = 0;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();

      const preview = harness.requests.findIndex((r) => r.url.endsWith("/export-openapi"));
      const imported = harness.requests.findIndex((r) => r.url.endsWith("/import-openapi"));
      assert.ok(preview >= 0, `同步前必须先拉远端快照算删除清单:${JSON.stringify(harness.requests.map((r) => r.url))}`);
      assert.ok(imported > preview, "删除预览必须发生在导入之前(导入后远端已删完,预览就没意义了)");
      assert.deepEqual(harness.errors, [], "同步不应失败");

      // 接线核心:整个工作区命令必须把 workspaceScope 透传给 uploader,
      // 否则 uploader 的范围守卫按 selection 处理,deleteUnmatchedResources 恒为 false
      const body = harness.requests[imported].body as { options: { deleteUnmatchedResources?: boolean } };
      assert.equal(body.options.deleteUnmatchedResources, true, "设置开着时整个工作区同步必须真的删除未匹配资源");

      // 删除清单必须在确认框里列出来(package.json 承诺「同步前列出删除清单并确认」)
      const confirm = harness.warnings.find((w) => w.buttons.includes("删除并同步"));
      assert.ok(confirm, `确认框应以「删除并同步」为动作:${JSON.stringify(harness.warnings)}`);
      assert.ok(confirm!.detail?.includes("删除传播已开启"), `确认框要列出删除清单:${confirm!.detail}`);
      assert.ok(confirm!.detail?.includes("/legacy/gone"), `确认框要列出将被删除的接口:${confirm!.detail}`);
    });

    await t.test("子集同步(单文件)不透传 workspaceScope,也不白拉删除预览", async () => {
      harness.requests.length = 0;
      harness.errors.length = 0;
      const target = harness.vscode.Uri.file(path.join(harness.root, "src/main/java/demo/ListController.java"));
      await harness.commands.get("apifoxHelper.syncFile")!(target);

      const imported = harness.requests.findIndex((r) => r.url.endsWith("/import-openapi"));
      assert.ok(imported >= 0, `单文件同步应发起导入:${JSON.stringify(harness.requests.map((r) => r.url))}`);
      assert.equal(
        harness.requests.some((r) => r.url.endsWith("/export-openapi")),
        false,
        "子集同步不删除,也就不该白拉一次远端快照"
      );
      const body = harness.requests[imported].body as { options: { deleteUnmatchedResources?: boolean } };
      assert.equal(body.options.deleteUnmatchedResources, false, "子集同步打开删除会删掉没选中的接口,必须强制关闭");
      assert.deepEqual(harness.errors, [], "单文件同步不应失败");
    });

    await t.test("conditionDocMode 进 analyzeOptions 且改设置不复用旧缓存", async () => {
      // 上一段已经用 off 跑过全量分析,结果缓存里是 off 的产物
      harness.requests.length = 0;
      harness.config.conditionDocMode = "off";
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const before = lastImportedSpec(harness);
      assert.ok(!JSON.stringify(before).includes("条件路由"), "off 模式不应把条件写进文档");

      harness.requests.length = 0;
      harness.config.conditionDocMode = "description";
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const after = lastImportedSpec(harness);
      const description = (after.paths?.["/api/list"]?.get as { description?: string } | undefined)?.description ?? "";
      assert.ok(
        description.includes("条件路由") && description.includes("v=2"),
        `description 模式必须真的生效(analyzeOptions 传 conditionDocMode + 进结果缓存键):${JSON.stringify(after.paths)}`
      );
    });

    await t.test("includeHttpExchange 进 analyzeOptions:开启后 spec 出现 client: 目录", async () => {
      harness.requests.length = 0;
      harness.config.includeHttpExchange = false;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const before = lastImportedSpec(harness);
      assert.equal(
        Object.keys(before.paths ?? {}).some((p) => p.startsWith("/order")),
        false,
        `默认关闭时 @HttpExchange 接口不应进 spec:${JSON.stringify(Object.keys(before.paths ?? {}))}`
      );

      harness.requests.length = 0;
      harness.config.includeHttpExchange = true;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const after = lastImportedSpec(harness);
      const operation = after.paths?.["/order/{id}"]?.get as
        | { tags?: string[]; [key: string]: unknown }
        | undefined;
      assert.ok(
        operation,
        `开启 includeHttpExchange 后必须解析出 @HttpExchange 接口(analyzeOptions 要传该设置):${JSON.stringify(Object.keys(after.paths ?? {}))}`
      );
      assert.deepEqual(operation!.tags, ["client:OrderClient"], "出站调用契约的目录要带 client: 前缀");
      assert.equal(operation!["x-apifox-folder"], "client:OrderClient", "Apifox 建目录用的 x-apifox-folder 同样带前缀");
    });

    await t.test("syncWorkspace 成功后把基线写进 workspaceState(Issue #9)", async () => {
      // extension.activate 只跑一次,context 在同一作用域;这里从最近一次的 memento 读
      harness.requests.length = 0;
      harness.errors.length = 0;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      assert.deepEqual(harness.errors, [], "同步不应失败");
      const baseline = harness.lastMemento?.get("syncBaseline") as
        | { projects?: Record<string, Record<string, { operations?: Record<string, unknown> }>> }
        | undefined;
      const ops = baseline?.projects?.["10"]?.["workspace"]?.operations ?? {};
      assert.ok(
        Object.keys(ops).some((k) => k.includes("/api/list")),
        `成功后 workspaceState 必须落基线,否则「仅同步变更」与差异徽标全都空转:${JSON.stringify(Object.keys(baseline?.projects ?? {}))}`
      );
    });

    await t.test("syncIncrementalWorkspace:导入包只含相对基线新增/已变更的接口", async () => {
      // 上一次 syncWorkspace 已把 /api/list 写进基线;新增一个端点 /list2 后做增量同步
      const javaFile = path.join(harness.root, "src/main/java/demo/ListController.java");
      fs.writeFileSync(
        javaFile,
        JAVA_FIXTURE.replace(
          'public String listV2() { return "v2"; }',
          'public String listV2() { return "v2"; }\n\n  @GetMapping("/list2")\n  public String list2() { return "2"; }'
        ),
        "utf8"
      );
      harness.requests.length = 0;
      harness.errors.length = 0;
      await harness.commands.get("apifoxHelper.syncIncrementalWorkspace")!();
      assert.deepEqual(harness.errors, [], `增量同步不应失败:${harness.errors.join(";")}`);
      const spec = lastImportedSpec(harness);
      const keys = Object.keys(spec.paths ?? {});
      assert.deepEqual(
        keys,
        ["/api/list2"],
        `增量同步只应上传新增的 /api/list2;若上传全部说明 baselineStore/incrementalOnly 没接进 syncToApifox:${JSON.stringify(keys)}`
      );
      // 基线 merge 回写:未上传的 /api/list 记录仍保留
      const baseline = harness.lastMemento?.get("syncBaseline") as
        | { projects?: Record<string, Record<string, { operations?: Record<string, unknown> }>> }
        | undefined;
      const ops = baseline?.projects?.["10"]?.["workspace"]?.operations ?? {};
      assert.ok(
        Object.keys(ops).some((k) => k.includes("/api/list")) && Object.keys(ops).some((k) => k.includes("/api/list2")),
        "增量 merge 后未上传接口的基线记录必须保留"
      );
      // 还原 fixture,避免影响后续用例
      fs.writeFileSync(javaFile, JAVA_FIXTURE, "utf8");
    });

    // 每一个都是「设置已声明、但不在监听列表里就会静默不刷新」的接线点
    for (const key of ["apifoxHelper.conditionDocMode", "apifoxHelper.includeHttpExchange", "apifoxHelper.maxDependencyJars"]) {
      await t.test(`改 ${key} 触发接口树刷新`, async () => {
        const before = harness.findFilesCalls.length;
        harness.fireConfigChange(key);
        // 树刷新有 500ms 合并防抖
        await new Promise((resolve) => setTimeout(resolve, 800));
        assert.ok(
          harness.findFilesCalls.length > before,
          `改 ${key} 必须触发树刷新(重新扫描),否则界面仍显示旧解析结果`
        );
      });
    }
    await jarIndexWiringSubtests(harness, t);
  } finally {
    await apifox.close();
    harness.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 扩展端依赖索引接线(#42 workspaceModules / #41 Gradle)。
 *
 * CLI 侧已有 workspaceModules / Gradle 的单测,但扩展有自己的 buildJarClassIndex;
 * 只改 projectAnalyzer 会让扩展设置在 VS Code 里空转。这里跑真实 activate(),让
 * Controller 引用「只有 target/classes 或 Gradle 缓存 jar 里才有」的 DTO,断言最终
 * 导入的 spec 里出现该 DTO 的字段——只有扩展真的把目录/jar 交给 JarClassIndex 才可能通过。
 * ------------------------------------------------------------------ */

/** 构造最小 class:含一个 String 字段,用于目录型类站点与 Gradle 缓存 jar */
function buildClassWithField(qualifiedName: string, fieldName: string): Buffer {
  const entries: { tag: number; bytes: number[] }[] = [];
  const utf8 = (s: string) => {
    const b = Buffer.from(s, "utf8");
    entries.push({ tag: 1, bytes: [(b.length >> 8) & 0xff, b.length & 0xff, ...b] });
    return entries.length;
  };
  const cls = (idx: number) => {
    entries.push({ tag: 7, bytes: [(idx >> 8) & 0xff, idx & 0xff] });
    return entries.length;
  };
  const iThis = utf8(qualifiedName.replace(/\./g, "/"));
  const iThisClass = cls(iThis);
  const iObj = utf8("java/lang/Object");
  const iObjClass = cls(iObj);
  const iField = utf8(fieldName);
  const iFieldDesc = utf8("Ljava/lang/String;");
  const be2 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
  const be4 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const out: number[] = [];
  out.push(...be4(0xcafebabe), ...be2(0), ...be2(52)); // Java 8
  out.push(...be2(entries.length + 1));
  for (const e of entries) out.push(e.tag, ...e.bytes);
  out.push(...be2(0x0021)); // public super
  out.push(...be2(iThisClass), ...be2(iObjClass), ...be2(0));
  out.push(...be2(1), ...be2(0x0002), ...be2(iField), ...be2(iFieldDesc), ...be2(0)); // private String field
  out.push(...be2(0), ...be2(0));
  return Buffer.from(out);
}

function writeClassFile(dir: string, qualifiedName: string, fieldName: string): void {
  const full = path.join(dir, `${qualifiedName.replace(/\./g, "/")}.class`);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buildClassWithField(qualifiedName, fieldName));
}

/** 手拼 STORED zip(与 jar 测试同构,仅本文件需要) */
function buildStoredZip(files: { name: string; data: Buffer }[]): Buffer {
  const u2 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const u4 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
  const parts: Buffer[] = [];
  const central: number[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const lfh = Buffer.from([
      ...u4(0x04034b50), ...u2(20), ...u2(0), ...u2(0), ...u2(0), ...u2(0), ...u4(0),
      ...u4(f.data.length), ...u4(f.data.length), ...u2(nameBuf.length), ...u2(0), ...nameBuf,
    ]);
    parts.push(lfh, f.data);
    central.push(
      ...u4(0x02014b50), ...u2(20), ...u2(20), ...u2(0), ...u2(0), ...u2(0), ...u2(0), ...u4(0),
      ...u4(f.data.length), ...u4(f.data.length), ...u2(nameBuf.length), ...u2(0), ...u2(0), ...u2(0), ...u2(0),
      ...u4(0), ...u4(offset), ...nameBuf
    );
    offset += lfh.length + f.data.length;
  }
  const cdBuf = Buffer.from(central);
  const eocd = Buffer.from([
    ...u4(0x06054b50), ...u2(0), ...u2(0), ...u2(files.length), ...u2(files.length),
    ...u4(cdBuf.length), ...u4(offset), ...u2(0),
  ]);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

async function jarIndexWiringSubtests(harness: Harness, t: any): Promise<void> {
  harness.config.workspaceModules = true;

  // 兄弟模块:只有 target/classes(未安装到本地仓库),用来验证 workspaceModules
  fs.mkdirSync(path.join(harness.root, "mod-b"), { recursive: true });
  fs.writeFileSync(path.join(harness.root, "mod-b/pom.xml"), `<project><artifactId>mod-b</artifactId></project>`, "utf8");
  writeClassFile(path.join(harness.root, "mod-b/target/classes"), "com.b.SharedDto", "bField");

  // Gradle:build.gradle 坐标 + 假缓存 jar,用来验证扩展侧的 Gradle 通道
  fs.writeFileSync(
    path.join(harness.root, "build.gradle"),
    `dependencies {\n  implementation "com.example:gradle-lib:1.0.0"\n}\n`,
    "utf8"
  );
  const gradleHome = path.join(harness.root, "gradle-home");
  const cacheDir = path.join(gradleHome, "caches/modules-2/files-2.1/com/example/gradle-lib/1.0.0/hash");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, "gradle-lib-1.0.0.jar"),
    buildStoredZip([{ name: "com/g/LibDto.class", data: buildClassWithField("com.g.LibDto", "libField") }])
  );

  const sharedFile = path.join(harness.root, "src/main/java/demo/SharedController.java");
  fs.writeFileSync(
    sharedFile,
    `package demo;
import com.b.SharedDto;
import org.springframework.web.bind.annotation.*;
@RestController
public class SharedController {
  @GetMapping("/shared") public SharedDto get() { return null; }
}
`,
    "utf8"
  );
  const libFile = path.join(harness.root, "src/main/java/demo/LibController.java");
  fs.writeFileSync(
    libFile,
    `package demo;
import com.g.LibDto;
import org.springframework.web.bind.annotation.*;
@RestController
public class LibController {
  @GetMapping("/lib") public LibDto get() { return null; }
}
`,
    "utf8"
  );

  // 工作区替身的 findFiles 只返回两个内置 Controller,把新增的 fixture 一并返回
  const uriOf = (fsPath: string) => ({ fsPath, scheme: "file", toString: () => `file://${fsPath}` });
  const originalFindFiles = harness.vscode.workspace.findFiles;
  harness.vscode.workspace.findFiles = async (include: string, exclude?: string, maxResults?: number) => {
    const uris = await originalFindFiles(include, exclude, maxResults);
    return include.includes(".java") ? [...uris, uriOf(sharedFile), uriOf(libFile)] : uris;
  };

  // activate() 只能跑一次（模块级状态与首个 vscode 替身绑定），因此这里复用同一个
  // harness：fixture 与分析环境都在命令触发时读取，activate 之后再改同样生效。
  const previousGradleHome = process.env.GRADLE_USER_HOME;
  process.env.GRADLE_USER_HOME = gradleHome;

  try {
    await t.test("workspaceModules=true:兄弟模块 target/classes 的 DTO 字段进入 spec", async () => {
      harness.requests.length = 0;
      harness.errors.length = 0;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const spec = lastImportedSpec(harness);
      const props = spec.components?.schemas?.SharedDto?.properties;
      assert.ok(
        props?.bField,
        `扩展必须把兄弟模块 target/classes 交给 JarClassIndex,否则 DTO 字段解析不出来:${JSON.stringify(spec.components?.schemas)}`
      );
      assert.deepEqual(harness.errors, [], "同步不应失败");
    });

    await t.test("重新编译兄弟模块后索引与 schema 失效(Q-12)", async () => {
      harness.requests.length = 0;
      // 原地重写 .class（新增字段）：父目录 mtime 不变，只有文件 mtime 变化。
      const classDir = path.join(harness.root, "mod-b/target/classes");
      writeClassFile(classDir, "com.b.SharedDto", "bField2");
      const classFile = path.join(classDir, "com/b/SharedDto.class");
      const later = new Date(Date.now() + 2000);
      fs.utimesSync(classFile, later, later);

      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const spec = lastImportedSpec(harness);
      const props = spec.components?.schemas?.SharedDto?.properties;
      assert.ok(
        props?.bField2,
        `重新编译后必须用新索引（目录 mtime 不变也要失效）:${JSON.stringify(props)}`
      );
      assert.equal(props?.bField, undefined, "旧索引的字段不应残留");
    });

    await t.test("workspaceModules=false:不再读取 target/classes", async () => {
      harness.requests.length = 0;
      harness.config.workspaceModules = false;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const spec = lastImportedSpec(harness);
      const props = spec.components?.schemas?.SharedDto?.properties;
      assert.equal(props?.bField, undefined, `关闭 workspaceModules 后不应再解析兄弟模块类:${JSON.stringify(spec.components?.schemas)}`);
    });

    await t.test("Gradle 依赖:build.gradle 坐标经缓存 jar 解析出 DTO 字段", async () => {
      harness.requests.length = 0;
      await harness.commands.get("apifoxHelper.syncWorkspace")!();
      const spec = lastImportedSpec(harness);
      const props = spec.components?.schemas?.LibDto?.properties;
      assert.ok(
        props?.libField,
        `扩展必须复用 Gradle 坐标解析并把缓存 jar 交给 JarClassIndex:${JSON.stringify(spec.components?.schemas)}`
      );
    });

    await t.test("改 workspaceModules 触发接口树刷新", async () => {
      const before = harness.findFilesCalls.length;
      harness.config.workspaceModules = true;
      harness.fireConfigChange("apifoxHelper.workspaceModules");
      await new Promise((resolve) => setTimeout(resolve, 800));
      assert.ok(
        harness.findFilesCalls.length > before,
        "改 workspaceModules 必须触发树刷新,否则设置切换后界面仍是旧解析结果"
      );
    });
  } finally {
    if (previousGradleHome === undefined) {
      delete process.env.GRADLE_USER_HOME;
    } else {
      process.env.GRADLE_USER_HOME = previousGradleHome;
    }
  }
}
