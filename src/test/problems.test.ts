import assert from "node:assert/strict";
import { test } from "node:test";
import { EndpointInfo } from "../java/model";
import { importErrorEntries, problemEntriesOf } from "../ui/problems";

function endpoint(overrides: Partial<EndpointInfo> = {}): EndpointInfo {
  return {
    method: "GET",
    path: "/api/users",
    tag: "用户管理",
    operationId: "UserController_list",
    methodName: "list",
    parameters: [],
    fsPath: "/ws/src/UserController.java",
    controller: "UserController",
    flavor: "spring-mvc",
    methodRange: { startOffset: 0, endOffset: 10, startLine: 12 },
    ...overrides,
  };
}

test("problemEntriesOf:Controller.method 告警定位到接口声明行", () => {
  const entries = problemEntriesOf(["UserController.list: 参数缺少 @RequestParam 已忽略"], [endpoint()]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fsPath, "/ws/src/UserController.java");
  assert.equal(entries[0].line, 12);
  assert.equal(entries[0].severity, "warning");
  assert.equal(entries[0].message, "UserController.list: 参数缺少 @RequestParam 已忽略");
});

test("problemEntriesOf:解析失败告警按文件路径定位到首行", () => {
  const entries = problemEntriesOf(["/ws/src/Broken.java: Java 语法解析失败,已跳过该文件的接口提取(boom)"], [endpoint()]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fsPath, "/ws/src/Broken.java");
  assert.equal(entries[0].line, 1);
});

test("problemEntriesOf:无文件/行信息的全局告警不生成空路径诊断", () => {
  assert.deepEqual(problemEntriesOf(["依赖 jar 不可读:/repo/a.jar"], [endpoint()]), []);
  assert.deepEqual(problemEntriesOf(["FILE_READ_FAILED: Java 文件读取失败:/ws/src/X.java"], []), []);
});

test("problemEntriesOf:同文件同文案去重,不同方法各自保留", () => {
  const endpoints = [
    endpoint(),
    endpoint({ operationId: "UserController_get", methodName: "get", path: "/api/users/{id}" }),
  ];
  const entries = problemEntriesOf(
    ["UserController.list: 重复告警", "UserController.list: 重复告警", "UserController.get: 另一条告警"],
    endpoints
  );
  assert.deepEqual(
    entries.map((item) => item.message),
    ["UserController.list: 重复告警", "UserController.get: 另一条告警"]
  );
});

test("problemEntriesOf:severity=error 透传", () => {
  const entries = problemEntriesOf(["UserController.list: 失败"], [endpoint()], "error");
  assert.equal(entries[0].severity, "error");
});

test("problemEntriesOf:methodName 缺失的接口不参与文本归属", () => {
  assert.deepEqual(problemEntriesOf(["UserController.list: x"], [endpoint({ methodName: undefined })]), []);
});

test("importErrorEntries:结构化 method/path 优先归属到接口声明行", () => {
  const entries = importErrorEntries(
    [{ method: "get", path: "/api/users", message: "导入失败:字段类型冲突" }],
    [endpoint()]
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fsPath, "/ws/src/UserController.java");
  assert.equal(entries[0].line, 12);
  assert.equal(entries[0].severity, "error");
});

test("importErrorEntries:从 [POST] /path 文案抽取路由", () => {
  const entries = importErrorEntries(
    [{ message: "Apifox 导入失败 [POST] /api/orders/1" }],
    [endpoint({
      method: "POST",
      path: "/api/orders/1",
      operationId: "OrderController_create",
      controller: "OrderController",
      methodName: "create",
      fsPath: "/ws/src/OrderController.java",
    })]
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fsPath, "/ws/src/OrderController.java");
});

test("importErrorEntries:归属不到接口的错误跳过,不臆造位置", () => {
  assert.deepEqual(importErrorEntries([{ message: "网络错误" }], [endpoint()]), []);
  assert.deepEqual(importErrorEntries([{ message: "[GET] /api/missing 失败" }], [endpoint()]), []);
  assert.deepEqual(importErrorEntries([{ method: "GET", path: "/api/users" }], [endpoint()]), []);
});

test("importErrorEntries:同接口同文案去重", () => {
  const entries = importErrorEntries(
    [{ method: "GET", path: "/api/users", message: "boom" }, { method: "GET", path: "/api/users", message: "boom" }],
    [endpoint()]
  );
  assert.equal(entries.length, 1);
});
