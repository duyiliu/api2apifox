import assert from "node:assert/strict";
import Module from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  baselineScopeKey,
  BaselineFile,
  diffBaseline,
  fileBaselineStore,
  fingerprintOperations,
  loadBaselineFile,
  operationKey,
  specForEndpoints,
  SYNC_BASELINE_VERSION,
  updateBaseline,
} from "../core/syncBaseline";
import { EndpointInfo } from "../java/model";
import { OpenApiSpec } from "../openapi/builder";
import type { endpointBaselineStatus as endpointBaselineStatusFn } from "../providers/ApiTreeProvider";

// ApiTreeProvider 顶层引用 vscode;静态 import 会被提升,必须先装桩再 require
const loader = Module as unknown as { _load: (...args: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
  return request === "vscode" ? {} : (originalLoad as (...args: unknown[]) => unknown).call(Module, request, ...rest);
} as typeof loader._load;
const { endpointBaselineStatus } = require("../providers/ApiTreeProvider") as {
  endpointBaselineStatus: typeof endpointBaselineStatusFn;
};
loader._load = originalLoad;
function ep(method: string, apiPath: string, operationId = `${method}_${apiPath}`): EndpointInfo {
  return {
    method,
    path: apiPath,
    operationId,
    tag: "T",
    controller: "C",
    parameters: [],
    fsPath: "/p/C.java",
    flavor: "spring-mvc",
  } as EndpointInfo;
}

function specWith(paths: Record<string, Record<string, unknown>>, components: unknown = {}): OpenApiSpec {
  return {
    openapi: "3.0.3",
    info: { title: "t", version: "1.0.0" },
    paths,
    components,
  } as OpenApiSpec;
}

const SPEC_V1 = specWith({
  "/a": { get: { operationId: "GET_/a", summary: "接口A", responses: { "200": {} } } },
  "/b": { get: { operationId: "GET_/b", responses: { "200": {} } } },
});

/* ---------------- fingerprint / scopeKey ---------------- */

test("fingerprint:同一 operation 字段重排后摘要不变,内容变化则变", () => {
  const epA = [ep("GET", "/a")];
  const specA = specWith({ "/a": { get: { operationId: "x", summary: "s", responses: {} } } });
  const specB = specWith({ "/a": { get: { responses: {}, operationId: "x", summary: "s" } } });
  const specC = specWith({ "/a": { get: { operationId: "x", summary: "改了", responses: {} } } });
  const dA = fingerprintOperations(specA, epA)[operationKey("GET", "/a")].digest;
  const dB = fingerprintOperations(specB, epA)[operationKey("GET", "/a")].digest;
  const dC = fingerprintOperations(specC, epA)[operationKey("GET", "/a")].digest;
  assert.equal(dA, dB);
  assert.notEqual(dA, dC);
});

test("operationKey:方法大写、路径去尾斜杠", () => {
  assert.equal(operationKey("get", "/a/"), "GET /a");
  assert.equal(operationKey("POST", "/"), "POST /");
});

test("baselineScopeKey:workspace 固定,选择器排序后定稿(与顺序无关)", () => {
  assert.equal(baselineScopeKey("workspace"), "workspace");
  assert.equal(baselineScopeKey("file", { files: ["b.java", "a.java"] }), "file:a.java|b.java");
  // selection 键按 file/endpoint/tag/path 四段定稿,不同筛选组合互不覆盖
  assert.equal(
    baselineScopeKey("selection", { files: ["z"], endpoints: ["GET /x", "GET /y"] }),
    "selection:z::GET /x|GET /y::::"
  );
  assert.equal(baselineScopeKey("tag", { tags: ["订单"] }), "tag:订单");
  assert.equal(baselineScopeKey("path", { pathPrefixes: ["/api/v1"] }), "path:/api/v1");
});

/* ---------------- diffBaseline ---------------- */

test("diffBaseline:无基线时全部按新增,hasBaseline=false", () => {
  const diff = diffBaseline(undefined, SPEC_V1, [ep("GET", "/a"), ep("GET", "/b")]);
  assert.equal(diff.hasBaseline, false);
  assert.equal(diff.added.length, 2);
  assert.equal(diff.removed.length, 0);
});

test("diffBaseline:四类清单正确划分 + removed 检出", () => {
  const base = updateBaseline(undefined, {
    projectId: 1,
    scopeKey: "workspace",
    spec: SPEC_V1,
    endpoints: [ep("GET", "/a"), ep("GET", "/b")],
  });
  const scope = base.projects["1"]["workspace"];
  // /a 改了 summary → changed;/b 原样 → unchanged;/c 新增 → added;源码删掉 /b 之外补个 /d 基线残留
  const spec2 = specWith({
    "/a": { get: { operationId: "GET_/a", summary: "接口A-改", responses: { "200": {} } } },
    "/b": { get: { operationId: "GET_/b", responses: { "200": {} } } },
    "/c": { get: { operationId: "GET_/c", responses: { "200": {} } } },
  });
  // 手工往基线塞一个已不存在的 /d,模拟源码删除
  scope.operations["GET /d"] = { method: "GET", path: "/d", name: "d", digest: "x" };
  const diff = diffBaseline(scope, spec2, [ep("GET", "/a"), ep("GET", "/b"), ep("GET", "/c")]);
  assert.equal(diff.hasBaseline, true);
  assert.deepEqual(diff.changed.map((x) => x.path), ["/a"]);
  assert.deepEqual(diff.unchanged.map((x) => x.path), ["/b"]);
  assert.deepEqual(diff.added.map((x) => x.path), ["/c"]);
  assert.deepEqual(diff.removed.map((x) => x.path), ["/d"]);
});

test("diffBaseline:components 变化标 schemasChanged,即使 operation 未变", () => {
  const specA = specWith({ "/a": { get: { operationId: "x" } } }, { schemas: { S: { type: "object" } } });
  const specB = specWith({ "/a": { get: { operationId: "x" } } }, { schemas: { S: { type: "object", title: "改" } } });
  const eps = [ep("GET", "/a")];
  const base = updateBaseline(undefined, { projectId: 1, scopeKey: "workspace", spec: specA, endpoints: eps });
  const diff = diffBaseline(base.projects["1"]["workspace"], specB, eps);
  assert.equal(diff.schemasChanged, true);
});

/* ---------------- specForEndpoints ---------------- */

test("specForEndpoints:只保留选中 operation,path-item 级字段随 operation 保留", () => {
  const spec = specWith({
    "/a": { parameters: [{ name: "h" }], get: { operationId: "ga" }, post: { operationId: "pa" } },
    "/b": { get: { operationId: "gb" } },
  });
  const sub = specForEndpoints(spec, [ep("GET", "/a")]);
  assert.deepEqual(Object.keys(sub.paths), ["/a"]);
  assert.ok(sub.paths["/a"].get, "保留 get");
  assert.equal(sub.paths["/a"].post, undefined, "post 被裁掉");
  assert.ok(sub.paths["/a"].parameters, "path-item 级 parameters 保留");
  assert.deepEqual(sub.components, spec.components);
});

/* ---------------- updateBaseline ---------------- */

test("updateBaseline:非 merge 模式整 scope 替换;removed 未清理时保留告警", () => {
  let file = updateBaseline(undefined, {
    projectId: 1,
    scopeKey: "workspace",
    spec: SPEC_V1,
    endpoints: [ep("GET", "/a"), ep("GET", "/b")],
  });
  // 源码删掉 /b 后全量同步(未开清理):/b 仍在基线里标记为疑似过期
  const spec2 = specWith({ "/a": { get: { operationId: "GET_/a" } } });
  file = updateBaseline(file, { projectId: 1, scopeKey: "workspace", spec: spec2, endpoints: [ep("GET", "/a")] });
  const ops = file.projects["1"]["workspace"].operations;
  assert.ok(ops["GET /a"]);
  assert.ok(ops["GET /b"], "未开清理时 removed 条目保留");
});

test("updateBaseline:merge 保留未上传接口;removedKeys 显式点名才清掉", () => {
  let file = updateBaseline(undefined, {
    projectId: 1,
    scopeKey: "workspace",
    spec: SPEC_V1,
    endpoints: [ep("GET", "/a"), ep("GET", "/b")],
  });
  // 增量同步只传了 /a 的新版本:merge 后 /b 的旧摘要仍在
  const spec2 = specWith({
    "/a": { get: { operationId: "GET_/a", summary: "v2" } },
    "/b": { get: { operationId: "GET_/b" } },
  });
  file = updateBaseline(file, {
    projectId: 1,
    scopeKey: "workspace",
    spec: spec2,
    endpoints: [ep("GET", "/a"), ep("GET", "/b")],
    merge: true,
  });
  const ops = file.projects["1"]["workspace"].operations;
  assert.ok(ops["GET /a"]);
  assert.ok(ops["GET /b"]);
  // 开清理后 /b(源码已删模拟)按 removedKeys 清出
  file = updateBaseline(file, {
    projectId: 1,
    scopeKey: "workspace",
    spec: specWith({ "/a": { get: { operationId: "GET_/a" } } }),
    endpoints: [ep("GET", "/a")],
    merge: true,
    clearedRemoved: true,
    removedKeys: ["GET /b"],
  });
  assert.equal(file.projects["1"]["workspace"].operations["GET /b"], undefined);
});

test("updateBaseline:projectId 与 scopeKey 两级隔离,互不覆盖", () => {
  let file = updateBaseline(undefined, { projectId: 1, scopeKey: "workspace", spec: SPEC_V1, endpoints: [ep("GET", "/a")] });
  file = updateBaseline(file, { projectId: 2, scopeKey: "workspace", spec: SPEC_V1, endpoints: [ep("GET", "/x")] });
  file = updateBaseline(file, { projectId: 1, scopeKey: "file:a.java", spec: SPEC_V1, endpoints: [ep("GET", "/y")] });
  assert.ok(file.projects["1"]["workspace"].operations["GET /a"]);
  assert.ok(file.projects["2"]["workspace"].operations["GET /x"]);
  assert.ok(file.projects["1"]["file:a.java"].operations["GET /y"]);
});

/* ---------------- fileBaselineStore ---------------- */

test("fileBaselineStore:读写一致;损坏 JSON 按无基线处理不抛错", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-"));
  const store = fileBaselineStore(dir);
  const file = updateBaseline(undefined, {
    projectId: 1,
    scopeKey: "workspace",
    spec: SPEC_V1,
    endpoints: [ep("GET", "/a")],
  });
  store.save(file);
  const loaded = loadBaselineFile(store);
  assert.equal(loaded?.version, SYNC_BASELINE_VERSION);
  assert.ok(loaded?.projects["1"]["workspace"].operations["GET /a"]);
  fs.writeFileSync(store.filePath, "not-json{{{", "utf8");
  assert.equal(loadBaselineFile(store), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("fileBaselineStore:版本不符的基线文件按无基线处理", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-"));
  const store = fileBaselineStore(dir);
  store.save({ version: 999, projects: {} } as BaselineFile);
  assert.equal(loadBaselineFile(store), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- endpointBaselineStatus(接口树徽标) ---------------- */

test("endpointBaselineStatus:新增/已变更/未变化/无基线分类正确", () => {
  const diff = diffBaseline(undefined, SPEC_V1, [ep("GET", "/a")]);
  assert.equal(endpointBaselineStatus(ep("GET", "/a"), diff), "untracked");
  const file = updateBaseline(undefined, { projectId: 1, scopeKey: "workspace", spec: SPEC_V1, endpoints: [ep("GET", "/a")] });
  const scope = file.projects["1"]["workspace"];
  const unchanged = diffBaseline(scope, SPEC_V1, [ep("GET", "/a"), ep("GET", "/c")]);
  assert.equal(endpointBaselineStatus(ep("GET", "/a"), unchanged), "unchanged");
  assert.equal(endpointBaselineStatus(ep("GET", "/c"), unchanged), "added");
});

/* ---------------- Q-17:两个入口共享同一编排(结构性断言) ---------------- */

test("编排收敛:CLI syncService 与扩展 uploader 都调用共享的 planBaselineSync/writeBackBaseline", () => {
  // 增量编排只在 syncBaseline.ts 实现一份;两个入口任何一处回退回自实现(复制 diffBaseline
  // 裁剪循环或 importClean 守卫)都会在这里变红——这是防止两份编排悄悄分叉的结构性保险。
  const compiled = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  for (const entry of ["core/syncService.js", "apifox/uploader.js"]) {
    const source = compiled(entry);
    assert.ok(
      source.includes("planBaselineSync") && source.includes("writeBackBaseline"),
      `${entry} 必须走共享编排(syncBaseline.ts),不得自行实现增量裁剪/回写`
    );
    assert.equal(
      source.includes("/Failed$/i"),
      false,
      `${entry} 不得保留自己的 importClean 守卫副本(口径统一在 syncBaseline.importIsClean)`
    );
    for (const copy of ["specForEndpoints", "diffBaseline", "updateBaseline"]) {
      assert.equal(
        new RegExp(`\\b${copy}\\s*\\(`).test(source),
        false,
        `${entry} 不得保留自己的 ${copy} 编排副本(裁剪/差异/回写统一在 syncBaseline.ts 内部完成)`
      );
    }
  }
});
