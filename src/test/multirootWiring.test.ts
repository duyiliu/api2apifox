/**
 * 多根工作区按文件夹绑定 Apifox 项目的扩展接线测试(Issue #10)。
 *
 * projectScope/tree 的纯逻辑有单测,但它们不经过真实的 activate() 命令入口:
 * 只有跑 syncWorkspace 并断言假 Apifox 服务按「文件夹 → projectId」收到的请求,
 * 才能证明多根分组同步真的接了线(而不是各自为战的内部函数碰巧正确)。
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

const CONTROLLER_A = `import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/svc-a")
public class AController {
  @GetMapping("/list")
  public String listA() { return "a"; }
}
`;

const CONTROLLER_B = `import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/svc-b")
public class BController {
  @GetMapping("/list")
  public String listB() { return "b"; }
}
`;

const disposable = { dispose() {} };

interface MultiHarness {
  rootA: string;
  rootB: string;
  requests: RecordedRequest[];
  errors: string[];
  commands: Map<string, (...args: any[]) => any>;
  /** 工作区级配置对象(闭包按引用读取,测试可直接改) */
  workspaceConfig: Record<string, unknown>;
  /** 文件夹级覆盖配置(键为文件夹根) */
  folderConfig: Record<string, Record<string, unknown>>;
  dispose: () => void;
}

function createMultiRootHarness(): MultiHarness {
  // extension 与其依赖在模块顶层 const vscode = require("vscode") 绑定激活时的替身:
  // 第一次激活后模块被缓存,第二次激活仍指向旧 harness 的 vscode(命令注册进旧 map)。
  // 每个 harness 前清掉非 node_modules 的模块缓存,保证每次激活拿到自己的替身。
  for (const key of Object.keys(require.cache)) {
    if (!key.includes("node_modules")) {
      delete require.cache[key];
    }
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-multiroot-"));
  const rootA = path.join(base, "svc-a");
  const rootB = path.join(base, "svc-b");
  fs.mkdirSync(path.join(rootA, "src/main/java/demo"), { recursive: true });
  fs.mkdirSync(path.join(rootB, "src/main/java/demo"), { recursive: true });
  // 构建标记文件:projectFoldersOf 靠真实文件系统识别可绑定文件夹
  fs.writeFileSync(path.join(rootA, "pom.xml"), "<project/>\n", "utf8");
  fs.writeFileSync(path.join(rootB, "pom.xml"), "<project/>\n", "utf8");
  const fileA = path.join(rootA, "src/main/java/demo/AController.java");
  const fileB = path.join(rootB, "src/main/java/demo/BController.java");
  fs.writeFileSync(fileA, CONTROLLER_A, "utf8");
  fs.writeFileSync(fileB, CONTROLLER_B, "utf8");

  const requests: RecordedRequest[] = [];
  const errors: string[] = [];
  const commands = new Map<string, (...args: any[]) => any>();

  // 工作区级公共配置;projectId 故意留 0,只有文件夹级覆盖生效
  const workspaceConfig: Record<string, unknown> = {
    projectId: 0,
    apiBaseUrl: "",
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
  const folderConfig: Record<string, Record<string, unknown>> = {
    [rootA]: { projectId: 101, projectName: "服务A", teamName: "平台" },
    [rootB]: { projectId: 202, projectName: "服务B", teamName: "平台" },
  };

  const folderA = { uri: { fsPath: rootA, scheme: "file" }, name: "svc-a", index: 0 };
  const folderB = { uri: { fsPath: rootB, scheme: "file" }, name: "svc-b", index: 1 };
  const folders = [folderA, folderB];
  const javaUris = [fileA, fileB].map((fsPath) => ({
    fsPath,
    scheme: "file",
    toString: () => `file://${fsPath}`,
  }));

  const treeView: any = {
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

  // getConfiguration("apifoxHelper", uri):文件夹覆盖 > 工作区级
  const getConfiguration = (_section: string, scope?: { fsPath?: string } | null) => ({
    get: (key: string, fallback: unknown) => {
      if (scope?.fsPath) {
        const hit = Object.entries(folderConfig).find(([root]) => scope.fsPath!.replace(/\\/g, "/").startsWith(root.replace(/\\/g, "/")));
        if (hit && key in hit[1]) {
          return hit[1][key];
        }
      }
      return key in workspaceConfig ? workspaceConfig[key] : fallback;
    },
    update: async () => undefined,
    has: (key: string) => key in workspaceConfig,
    inspect: () => undefined,
  });

  const vscode: any = {
    commands: {
      registerCommand(name: string, handler: (...args: any[]) => any) {
        commands.set(name, handler);
        return disposable;
      },
      executeCommand: async () => undefined,
    },
    window: {
      showWarningMessage: async (...args: any[]) => {
        const [, second, ...rest] = args;
        const options = typeof second === "object" && second !== null ? second : undefined;
        const buttons = (options ? rest : [second, ...rest]).filter((item): item is string => typeof item === "string");
        return buttons[0];
      },
      showErrorMessage: async (message: string) => {
        errors.push(String(message));
        return undefined;
      },
      showInformationMessage: async () => undefined,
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
      name: "multiroot",
      workspaceFolders: folders,
      getWorkspaceFolder: (uri: { fsPath: string }) =>
        folders.find((folder) => uri.fsPath.replace(/\\/g, "/").startsWith(folder.uri.fsPath.replace(/\\/g, "/"))),
      findFiles: async (include: string) => (include.includes(".java") ? javaUris : []),
      getConfiguration,
      createFileSystemWatcher: () => ({
        onDidCreate: () => disposable,
        onDidChange: () => disposable,
        onDidDelete: () => disposable,
        dispose() {},
      }),
      onDidSaveTextDocument: () => disposable,
      onDidChangeConfiguration: () => disposable,
      onDidChangeWorkspaceFolders: () => disposable,
      openTextDocument: async () => ({ positionAt: () => ({ line: 0, character: 0 }), getText: () => "" }),
    },
    languages: {
      registerCodeLensProvider: () => disposable,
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

  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  loader._load = function (request: string, ...rest: any[]) {
    return request === "vscode" ? vscode : original.call(this, request, ...rest);
  };
  try {
    const extension = require("../extension");
    const store = new Map<string, string>([["apifoxHelper.token", "test-token"]]);
    const memento = new Map<string, unknown>();
    extension.activate({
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
    });
    loader._load = original;
    return {
      rootA,
      rootB,
      requests,
      errors,
      commands,
      workspaceConfig,
      folderConfig,
      dispose: () => fs.rmSync(base, { recursive: true, force: true }),
    };
  } catch (err) {
    loader._load = original;
    throw err;
  }
}

/** 假 Apifox 服务:导入一律成功 */
function startApifox(harness: MultiHarness): Promise<{ baseUrl: string; close: () => Promise<void> }> {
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

/** 最近一次导入请求里按项目分组的接口 path */
function importsByProject(harness: MultiHarness): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const req of harness.requests.filter((r) => r.url.includes("/import-openapi"))) {
    const projectId = Number(/projects\/(\d+)\//.exec(req.url)?.[1]);
    const spec = JSON.parse((req.body as { input: string }).input);
    const paths = Object.keys(spec.paths ?? {}).sort();
    const list = out.get(projectId) ?? [];
    list.push(...paths);
    out.set(projectId, list);
  }
  return out;
}

test("多根工作区:整包同步按文件夹落到各自的 Apifox 项目", async () => {
  const harness = createMultiRootHarness();
  const apifox = await startApifox(harness);
  harness.workspaceConfig.apiBaseUrl = apifox.baseUrl;
  try {
    await harness.commands.get("apifoxHelper.syncWorkspace")!();
    assert.deepEqual(harness.errors, [], `同步不应失败:${harness.errors.join(";")}`);
    const byProject = importsByProject(harness);
    assert.equal(byProject.size, 2, `两个文件夹应分别导入各自项目:${JSON.stringify([...byProject])}`);
    assert.deepEqual(byProject.get(101), ["/svc-a/list"], "svc-a 的接口必须进项目 101");
    assert.deepEqual(byProject.get(202), ["/svc-b/list"], "svc-b 的接口必须进项目 202");
    // 关键防污染断言:每个项目的导入包不能夹带另一个文件夹的接口
    for (const paths of byProject.values()) {
      assert.ok(
        !(paths.includes("/svc-a/list") && paths.includes("/svc-b/list")),
        "导入包不得混入另一项目的接口"
      );
    }
  } finally {
    await apifox.close();
    harness.dispose();
  }
});

test("多根工作区:文件夹覆盖缺省时回落工作区级 projectId(迁移路径)", async () => {
  const harness = createMultiRootHarness();
  const apifox = await startApifox(harness);
  // 删掉文件夹级绑定,只留工作区级:升级前单 projectId 的行为必须原样成立
  for (const key of Object.keys(harness.folderConfig)) {
    delete harness.folderConfig[key];
  }
  harness.workspaceConfig.projectId = 99;
  harness.workspaceConfig.apiBaseUrl = apifox.baseUrl;
  try {
    await harness.commands.get("apifoxHelper.syncWorkspace")!();
    assert.deepEqual(harness.errors, [], `同步不应失败:${harness.errors.join(";")}`);
    const byProject = importsByProject(harness);
    assert.deepEqual(
      [...byProject.keys()],
      [99],
      `未按文件夹覆盖时应全部回落工作区级项目:${JSON.stringify([...byProject])}`
    );
    // 同 projectId 的文件夹合并为一个项目级导入目标:两个文件夹的接口应出现在同一次导入里
    assert.deepEqual([...byProject.get(99)!].sort(), ["/svc-a/list", "/svc-b/list"]);
  } finally {
    await apifox.close();
    harness.dispose();
  }
});
