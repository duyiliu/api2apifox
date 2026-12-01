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
  extension.activate(makeContext(harness.vscode));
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
  } finally {
    await apifox.close();
    harness.dispose();
  }
});
