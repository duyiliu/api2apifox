import assert from "node:assert/strict";
import { test } from "node:test";
import Module from "node:module";
const back = {};
let actions: string[] = [];
let messages: string[] = [];
const updates: Record<string, unknown> = {};
const windowMock: any = {
 showWarningMessage: (s: string) => { messages.push(s); },
 showErrorMessage: (s: string) => { messages.push(s); },
 showInformationMessage: (s: string) => { messages.push(s); },
 withProgress: async (_: unknown, cb: any) => cb({report() {}}),
 createQuickPick: () => {
   const action = actions.shift();
   const qp: any = { items: [], selectedItems: [], activeItems: [], buttons: [],
     onDidTriggerButton(cb: any) { this.button = cb; }, onDidAccept(cb: any) { this.accept = cb; },
     onDidHide(cb: any) { this.hide = cb; }, dispose() {},
     show() { setTimeout(() => {
       if (action === "cancel") this.hide();
       if (action === "accept") { this.selectedItems = [this.items[0]]; this.accept(); }
       if (action === "back") this.button(back);
       if (action === "refresh") this.button(this.buttons[this.buttons.length - 1]);
     }, 10); }
   }; return qp;
 }
};
const vscodeMock: any = {window: windowMock, ThemeIcon: class {}, QuickInputButtons: {Back: back}, ProgressLocation: {Notification: 1}, extensions: {getExtension: () => ({packageJSON: {version: "test"}})}, workspace: {workspaceFolders: [{}], getConfiguration: () => ({get: (k: string, fallback: unknown) => updates[k] ?? fallback, update: async (k: string, v: unknown) => {updates[k] = v;}})}, ConfigurationTarget: {Workspace: 2, Global: 1}};
const loader = Module as unknown as {_load: (...args: any[]) => any}; const old = loader._load;
loader._load = function(request: string, ...rest: any[]) { return request === "vscode" ? vscodeMock : old.call(this, request, ...rest); };
vscodeMock.EventEmitter = class { event() {} fire() {} };
vscodeMock.TreeItem = class { constructor(public label: string, public collapsibleState: number) {} };
vscodeMock.TreeItemCollapsibleState = {None: 0, Collapsed: 1, Expanded: 2};
vscodeMock.ThemeColor = class {};
vscodeMock.TreeItemCheckboxState = {Unchecked: 0, Checked: 1};
const {selectProject, syncToApifox} = require("../apifox/uploader");
const {ApiTreeProvider} = require("../providers/ApiTreeProvider");
const {getToken, setToken} = require("../config/secret");
loader._load = old;
const team = {id: 1, name: "Team"}; const project = {id: 10, name: "Project"};
test("selectProject handles empty teams and cancellation", async () => {
 actions = []; messages = []; assert.equal(await selectProject({listTeams: async () => []}), false); assert.ok(messages.some(s => s.includes("团队")));
 actions = ["cancel"]; assert.equal(await selectProject({listTeams: async () => [team]}), false);
});
test("empty projects can return to team selection and save", async () => {
 let calls = 0; actions = ["accept", "accept", "accept", "accept"];
 const result = await selectProject({listTeams: async () => [team], listTeamProjects: async () => ++calls === 1 ? [] : [project]});
 assert.equal(result, true); assert.equal(calls, 2); assert.equal(updates.projectId, 10);
});
test("back button and project cancel are handled", async () => {
 actions = ["accept", "back", "accept", "cancel"];
 assert.equal(await selectProject({listTeams: async () => [team], listTeamProjects: async () => [project]}), false);
});
test("refresh failure ends team selection with an error", async () => {
 let calls = 0; messages = []; actions = ["refresh"];
 assert.equal(await selectProject({listTeams: async () => { if (++calls > 1) throw new Error("refresh failed"); return [team]; }}), false);
 assert.ok(messages.some(s => s.includes("refresh failed")));
});
test("extension forwards invalid conflict values and keeps deleteUnmatchedResources off by default", async () => {
 let options: any; const client = {retryEvents: [], importOpenapi: async (_id: unknown, _spec: unknown, opts: unknown) => {options = opts; return {counters: {}, errors: []};}};
 const settings = {projectId: 10, schemaFolderId: 0, schemaFolderName: "", endpointConflictBehavior: "INVALID", schemaConflictBehavior: "INVALID", updateFolderOfChangedEndpoint: true};
 await syncToApifox(client, settings, {spec: {}, endpoints: [{}], warnings: []});
 assert.equal(options.endpointOverwriteBehavior, "INVALID"); assert.equal(options.schemaOverwriteBehavior, "INVALID");
  // 未配置 deleteUnmatchedResources 时按关闭处理：不再依赖 Apifox 服务端默认值
  assert.equal(options.deleteUnmatchedResources, false);
});

test("extension sends deleteUnmatchedResources=true only for workspace-scoped sync", async () => {
  let options: any;
  const client = {retryEvents: [], importOpenapi: async (_id: unknown, _spec: unknown, opts: unknown) => {options = opts; return {counters: {}, errors: []};}};
  const settings = {projectId: 10, schemaFolderId: 0, schemaFolderName: "", endpointConflictBehavior: "OVERWRITE_EXISTING", schemaConflictBehavior: "OVERWRITE_EXISTING", updateFolderOfChangedEndpoint: true, deleteUnmatchedResources: true};
  const analyzed = {spec: {}, endpoints: [{}], warnings: []};

  const workspace = await syncToApifox(client, settings, analyzed, {workspaceScope: true});
  assert.equal(options.deleteUnmatchedResources, true);
  assert.equal(workspace.deleteUnmatchedResources, true);

  // 单文件/单接口/勾选等子集同步：打开删除会删掉没选中的接口，必须强制关闭
  for (const scoped of [{workspaceScope: false}, {}]) {
    const outcome = await syncToApifox(client, settings, analyzed, scoped);
    assert.equal(options.deleteUnmatchedResources, false);
    assert.equal(outcome.deleteUnmatchedResources, undefined);
  }
});

test("extension: deleteUnmatchedResources 配置关闭时即使 workspaceScope 也不删除", async () => {
  let options: any;
  const client = {retryEvents: [], importOpenapi: async (_id: unknown, _spec: unknown, opts: unknown) => {options = opts; return {counters: {}, errors: []};}};
  const settings = {projectId: 10, schemaFolderId: 0, schemaFolderName: "", endpointConflictBehavior: "OVERWRITE_EXISTING", schemaConflictBehavior: "OVERWRITE_EXISTING", updateFolderOfChangedEndpoint: true, deleteUnmatchedResources: false};
  await syncToApifox(client, settings, {spec: {}, endpoints: [{}], warnings: []}, {workspaceScope: true});
  assert.equal(options.deleteUnmatchedResources, false);
});

test("extension: 扫描范围被 include 收窄时 workspaceScope 也不删除", async () => {
  let options: any;
  const client = {retryEvents: [], importOpenapi: async (_id: unknown, _spec: unknown, opts: unknown) => {options = opts; return {counters: {}, errors: []};}};
  const settings = {projectId: 10, schemaFolderId: 0, schemaFolderName: "", endpointConflictBehavior: "OVERWRITE_EXISTING", schemaConflictBehavior: "OVERWRITE_EXISTING", updateFolderOfChangedEndpoint: true, deleteUnmatchedResources: true, include: ["**/OrderController.java"], exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"]};
  const outcome = await syncToApifox(client, settings, {spec: {}, endpoints: [{}], warnings: []}, {workspaceScope: true});
  assert.equal(options.deleteUnmatchedResources, false, "收窄后的包同步不能删掉范围外的远端接口");
  assert.equal(outcome.deleteUnmatchedResources, undefined);
});

test("extension: 额外 exclude 收窄同样关闭删除，默认 include/exclude 仍可删除", async () => {
  let options: any;
  const client = {retryEvents: [], importOpenapi: async (_id: unknown, _spec: unknown, opts: unknown) => {options = opts; return {counters: {}, errors: []};}};
  const base = {projectId: 10, schemaFolderId: 0, schemaFolderName: "", endpointConflictBehavior: "OVERWRITE_EXISTING", schemaConflictBehavior: "OVERWRITE_EXISTING", updateFolderOfChangedEndpoint: true, deleteUnmatchedResources: true, include: ["**/src/main/java/**/*.java"]};
  const analyzed = {spec: {}, endpoints: [{}], warnings: []};

  await syncToApifox(client, {...base, exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"]}, analyzed, {workspaceScope: true});
  assert.equal(options.deleteUnmatchedResources, true);

  await syncToApifox(client, {...base, exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**", "**/UserController.java"]}, analyzed, {workspaceScope: true});
  assert.equal(options.deleteUnmatchedResources, false);
});

test("clearing a token deletes it and getToken returns undefined", async () => {
 const store = new Map<string,string>(); const secrets = {get: async (k: string) => store.get(k), store: async (k: string, v: string) => {store.set(k,v);}, delete: async (k: string) => {store.delete(k);}};
 await setToken(secrets, " token "); assert.equal(await getToken(secrets), "token"); await setToken(secrets, undefined); assert.equal(await getToken(secrets), undefined);
});
test("tree refresh retains user expansion state", async () => {
 const ep = {method: "GET", path: "/x", controller: "C", operationId: "x"}; let count = 0;
 const state = {get: (_k: string, fallback: unknown) => fallback, update: async () => {}};
 const tree = new ApiTreeProvider(async () => {count++; return {endpoints: [ep]};}, () => "group", state);
 await tree.refresh(); let folder = tree.getChildren().find((n: any) => n.kind === "folder");
 assert.equal(tree.getTreeItem(folder).collapsibleState, 1); tree.setFolderUserExpanded("group", true);
 await tree.refresh(); folder = tree.getChildren().find((n: any) => n.kind === "folder");
 assert.equal(tree.getTreeItem(folder).collapsibleState, 2); assert.equal(count, 2);
});

test("multi-root tree groups endpoints by folder with per-folder binding", async () => {
 const endpoints = [
   {method: "GET", path: "/x", fsPath: "/srv/a/C.java", controller: "C", operationId: "x", tag: "C"},
   {method: "POST", path: "/y", fsPath: "/srv/b/D.java", controller: "D", operationId: "y", tag: "D"},
 ];
 const state = {get: (_k: string, fallback: unknown) => fallback, update: async () => {}};
 const settingsByRoot: Record<string, any> = {
   "/srv/a": {projectId: 11, projectName: "A项目", teamName: "T1"},
   "/srv/b": {projectId: 0, projectName: "", teamName: ""},
 };
 const tree = new ApiTreeProvider(
   async () => ({endpoints: endpoints as any}),
   () => "group",
   state,
   (e: any) => e.fsPath.startsWith("/srv/a") ? "/srv/a" : e.fsPath.startsWith("/srv/b") ? "/srv/b" : "",
   (root: string) => settingsByRoot[root]
 );
 await tree.refresh();
 const groups = tree.getChildren().filter((n: any) => n.kind === "projectGroup");
 assert.equal(groups.length, 2);
 assert.equal(groups[0].rootKey, "/srv/a"); assert.equal(groups[0].projectName, "A项目");
 assert.equal(groups[1].projectId, 0); // 未绑定文件夹走警告态展示
 // 勾选键含文件夹根:不同文件夹下同 path 接口互不影响
 tree.setChecked(endpoints[0] as any, true);
 const checked = tree.getCheckedEndpoints();
 assert.equal(checked.length, 1); assert.equal(checked[0].fsPath, "/srv/a/C.java");
 // 组 children 是目录节点,目录再展开为接口
 const folderNodes = tree.getChildren(groups[0] as any);
 assert.equal(folderNodes[0].kind, "folder"); assert.equal(folderNodes[0].rootKey, "/srv/a");
 assert.equal(tree.getChildren(folderNodes[0] as any)[0].kind, "endpoint");
});

test("multi-root same method+path in different folders check independently", async () => {
 const endpoints = [
   {method: "GET", path: "/x", fsPath: "/srv/a/C.java", controller: "C", operationId: "x", tag: "C"},
   {method: "GET", path: "/x", fsPath: "/srv/b/D.java", controller: "D", operationId: "x", tag: "D"},
 ];
 const state = {get: (_k: string, fallback: unknown) => fallback, update: async () => {}};
 const tree = new ApiTreeProvider(
   async () => ({endpoints: endpoints as any}),
   () => "group",
   state,
   (e: any) => e.fsPath.startsWith("/srv/a") ? "/srv/a" : "/srv/b"
 );
 await tree.refresh();
 tree.setChecked(endpoints[0] as any, true);
 const checked = tree.getCheckedEndpoints();
 assert.equal(checked.length, 1, "同 method+path 分属不同文件夹时勾选互不串扰");
 assert.equal(checked[0].fsPath, "/srv/a/C.java");
});

test("project refresh failure returns to teams and allows cancellation", async () => {
 let calls = 0; messages = []; actions = ["accept", "refresh", "cancel"];
 const result = await selectProject({listTeams: async () => [team], listTeamProjects: async () => { if (++calls === 2) throw new Error("project refresh failed"); return [project]; }});
 assert.equal(result, false); assert.equal(calls, 2); assert.ok(messages.some(s => s.includes("project refresh failed")));
});

/* ---------------- Issue #9:增量同步与本地基线(uploader 侧) ---------------- */

const {updateBaseline} = require("../core/syncBaseline");

function baselineEp(method: string, apiPath: string) {
 return {method, path: apiPath, operationId: `${method}_${apiPath}`, summary: `${apiPath} 接口`, tag: "T", controller: "C", parameters: [], fsPath: "/p/C.java", flavor: "spring-mvc"};
}
function baselineAnalyzed() {
 return {
   spec: {
     openapi: "3.0.3",
     info: {title: "p", version: "1.0.0"},
     paths: {
       "/a": {get: {operationId: "GET_/a", responses: {}}},
       "/b": {get: {operationId: "GET_/b", responses: {}}},
     },
     components: {schemas: {}},
   },
   endpoints: [baselineEp("GET", "/a"), baselineEp("GET", "/b")],
   warnings: [],
 };
}
function baselineSettings(extra: Record<string, unknown> = {}) {
 return {
   projectId: 10, schemaFolderId: 0, schemaFolderName: "",
   endpointConflictBehavior: "OVERWRITE_EXISTING", schemaConflictBehavior: "OVERWRITE_EXISTING",
   updateFolderOfChangedEndpoint: true, deleteUnmatchedResources: false,
   include: ["**/src/main/java/**/*.java"],
   exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"],
   syncBaseline: true,
   ...extra,
 } as never;
}
function memBaselineStore() {
 const store: {data?: unknown; load: () => unknown; save: (f: unknown) => void} = {
   load: () => store.data,
   save: (f) => { store.data = f; },
 };
 return store;
}

test("uploader 增量同步:导入包只含新增/已变更接口,未变化的不上传", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 store.save(updateBaseline(undefined, {projectId: 10, scopeKey: "workspace", spec: analyzed.spec, endpoints: analyzed.endpoints}));
 // /a 变更,/b 未变
 const modified = baselineAnalyzed();
 (modified.spec.paths as any)["/a"].get = {operationId: "GET_/a", summary: "v2"};
 let specSent = "";
 const client = {retryEvents: [], importOpenapi: async (_id: unknown, spec: unknown) => { specSent = spec as string; return {counters: {}, errors: []}; }};
 const outcome = await syncToApifox(client, baselineSettings(), modified, {
   baselineStore: store as never, baselineScopeKey: "workspace", incrementalOnly: true,
 });
 assert.equal(outcome.incremental, true);
 assert.equal(outcome.uploadedCount, 1);
 assert.deepEqual(Object.keys(JSON.parse(specSent).paths), ["/a"], "只有变更的 /a 进入导入包");
 // merge 回写:/b 旧摘要保留
 const saved = (store.data as any).projects["10"]["workspace"];
 assert.ok(saved.operations["GET /b"], "增量 merge 后未上传接口的基线记录必须保留");
});

test("uploader 增量同步:相对基线零变化时不发请求", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 store.save(updateBaseline(undefined, {projectId: 10, scopeKey: "workspace", spec: analyzed.spec, endpoints: analyzed.endpoints}));
 let calls = 0;
 const client = {retryEvents: [], importOpenapi: async () => { calls++; return {counters: {}, errors: []}; }};
 const outcome = await syncToApifox(client, baselineSettings(), analyzed, {
   baselineStore: store as never, baselineScopeKey: "workspace", incrementalOnly: true,
 });
 assert.equal(calls, 0, "零变化不发请求");
 assert.equal(outcome.uploadedCount, 0);
 assert.match(outcome.message, /没有变化/);
});

test("uploader 增量同步:deleteUnmatchedResources 在增量模式下被忽略并提示", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 store.save(updateBaseline(undefined, {projectId: 10, scopeKey: "workspace", spec: analyzed.spec, endpoints: analyzed.endpoints}));
 const modified = baselineAnalyzed();
 (modified.spec.paths as any)["/a"].get = {operationId: "GET_/a", summary: "v2"};
 let options: any;
 const client = {retryEvents: [], importOpenapi: async (_id: unknown, _spec: unknown, opts: unknown) => { options = opts; return {counters: {}, errors: []}; }};
 const outcome = await syncToApifox(client, baselineSettings({deleteUnmatchedResources: true}), modified, {
   baselineStore: store as never, baselineScopeKey: "workspace", incrementalOnly: true, workspaceScope: true,
 });
 assert.equal(options.deleteUnmatchedResources, false, "增量导入包是子集,开删除会误删未上传接口");
 assert.match(outcome.message, /删除传播/);
});

test("uploader:同步成功后回写基线,下一次 diff 全部 unchanged", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 const client = {retryEvents: [], importOpenapi: async () => ({counters: {endpointUpdated: 2}, errors: []})};
 const outcome = await syncToApifox(client, baselineSettings(), analyzed, {
   baselineStore: store as never, baselineScopeKey: "workspace",
 });
 assert.ok((store.data as any)?.projects["10"]["workspace"].operations["GET /a"], "成功同步后基线必须落盘");
 assert.equal(outcome.baseline?.added.length, 2, "首次同步全部按新增");
 const second = await syncToApifox(client, baselineSettings(), analyzed, {
   baselineStore: store as never, baselineScopeKey: "workspace",
 });
 assert.equal(second.baseline?.unchanged.length, 2);
 assert.equal(second.baseline?.added.length, 0);
});

test("uploader:导入有失败项时不回写基线", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 const client = {retryEvents: [], importOpenapi: async () => ({counters: {endpointFailed: 1}, errors: []})};
 await syncToApifox(client, baselineSettings(), analyzed, {
   baselineStore: store as never, baselineScopeKey: "workspace",
 });
 assert.equal(store.data, undefined, "失败项存在时不能把半失败状态记成已同步");
});

test("uploader:导入返回 errors 非空时不回写基线;下一次增量同步仍重传这些接口", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 store.save(updateBaseline(undefined, {projectId: 10, scopeKey: "workspace", spec: analyzed.spec, endpoints: analyzed.endpoints}));
 // /a 变更 → 增量导入包只含 /a
 const modified = baselineAnalyzed();
 (modified.spec.paths as any)["/a"].get = {operationId: "GET_/a", summary: "v2"};
 const digestBefore = (store.data as any).projects["10"]["workspace"].operations["GET /a"].digest;

 // 第一次导入部分失败(errors 非空),第二次成功
 let calls = 0;
 const specsSent: string[] = [];
 const client = {retryEvents: [], importOpenapi: async (_id: unknown, spec: unknown) => {
   specsSent.push(spec as string);
   return ++calls === 1
     ? {counters: {endpointCreated: 1}, errors: [{message: "部分接口导入失败", code: "E1"}]}
     : {counters: {endpointUpdated: 1}, errors: []};
 }};
 const options = {baselineStore: store as never, baselineScopeKey: "workspace", incrementalOnly: true};
 await syncToApifox(client, baselineSettings(), modified, options as never);
 const digestAfter = (store.data as any).projects["10"]["workspace"].operations["GET /a"].digest;
 assert.equal(digestAfter, digestBefore, "errors 非空时基线不得更新,否则半失败状态被记成已同步");

 // 正向衔接:基线未动 → /a 仍判为已变更 → 下一次增量同步必须重传(而不是零变化早退)
 const second = await syncToApifox(client, baselineSettings(), modified, options as never);
 assert.equal(specsSent.length, 2, "失败的接口必须出现在下一次增量导入包里");
 assert.deepEqual(Object.keys(JSON.parse(specsSent[1]).paths), ["/a"], "重传的正是上次失败的变更接口");
 assert.equal(second.uploadedCount, 1);
});

test("uploader:计数含 *Failed 时不回写基线(无 errors 也算部分失败)", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 store.save(updateBaseline(undefined, {projectId: 10, scopeKey: "workspace", spec: analyzed.spec, endpoints: analyzed.endpoints}));
 const modified = baselineAnalyzed();
 (modified.spec.paths as any)["/a"].get = {operationId: "GET_/a", summary: "v2"};
 const digestBefore = (store.data as any).projects["10"]["workspace"].operations["GET /a"].digest;
 const client = {retryEvents: [], importOpenapi: async () => ({counters: {endpointCreated: 1, endpointFailed: 1}, errors: []})};
 await syncToApifox(client, baselineSettings(), modified, {
   baselineStore: store as never, baselineScopeKey: "workspace", incrementalOnly: true,
 });
 const digestAfter = (store.data as any).projects["10"]["workspace"].operations["GET /a"].digest;
 assert.equal(digestAfter, digestBefore, "*Failed 计数大于 0 时基线不得更新");
});

test("uploader:不同 projectId 的基线互不污染(切项目相当于重置)", async () => {
 const store = memBaselineStore();
 const analyzed = baselineAnalyzed();
 store.save(updateBaseline(undefined, {projectId: 10, scopeKey: "workspace", spec: analyzed.spec, endpoints: analyzed.endpoints}));
 const client = {retryEvents: [], importOpenapi: async () => ({counters: {}, errors: []})};
 const outcome = await syncToApifox(client, baselineSettings({projectId: 99}), analyzed, {
   baselineStore: store as never, baselineScopeKey: "workspace",
 });
 assert.equal(outcome.baseline?.hasBaseline, false, "换项目后无该项目基线,全部按首次同步处理");
});
