import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkedKeyOf,
  folderKeyOfEndpoint,
  folderOfFile,
  groupEndpointsByFolder,
  projectFoldersOf,
  WorkspaceFolderLike,
} from "../core/projectScope";
import { filterSpecToEndpoints } from "../openapi/specSubset";

const folder = (fsPath: string, name?: string): WorkspaceFolderLike => ({
  uri: { fsPath },
  name: name ?? fsPath.split("/").pop(),
});

const ep = (method: string, path: string, fsPath = "/a/x/C.java", ownerFsPath?: string) => ({
  method, path, fsPath, ownerFsPath, controller: "C", operationId: "op", parameters: [], tag: "C", flavor: "spring-mvc",
}) as never;

// 工程标记判定:含 pom.xml / build.gradle 的文件夹才可独立绑定
test("projectFoldersOf 只保留含构建标记的多根文件夹", () => {
  const exists = (p: string) => {
    const n = p.replace(/\\/g, "/");
    return n === "/srv/a/pom.xml" || n === "/srv/b/build.gradle";
  };
  const folders = [folder("/srv/a"), folder("/srv/b"), folder("/srv/docs")];
  const scoped = projectFoldersOf(folders, exists);
  assert.deepEqual(scoped.map((f) => f.uri.fsPath), ["/srv/a", "/srv/b"]);
});

// 单根工作区不做文件夹分组(保持旧行为)
test("projectFoldersOf 单根返回空(不启用按文件夹绑定)", () => {
  assert.deepEqual(projectFoldersOf([folder("/srv/a")], () => true), []);
  assert.deepEqual(projectFoldersOf(undefined, () => true), []);
});

// 多根下任何文件夹都无构建标记时不启用分组(退回工作区级绑定)
test("projectFoldersOf 多根但无标记返回空", () => {
  assert.deepEqual(projectFoldersOf([folder("/x"), folder("/y")], () => false), []);
});

// 文件归属按最长前缀匹配,工作区外返回 undefined
test("folderOfFile 最长前缀匹配文件夹", () => {
  const folders = [folder("/repo"), folder("/repo/nested")];
  assert.equal(folderOfFile("/repo/nested/src/A.java", folders)?.uri.fsPath, "/repo/nested");
  assert.equal(folderOfFile("/repo/src/A.java", folders)?.uri.fsPath, "/repo");
  assert.equal(folderOfFile("/outside/A.java", folders), undefined);
});

// 接口归属:ownerFsPath(继承接口的 Controller 源文件)优先
test("folderKeyOfEndpoint 继承接口按 ownerFsPath 归属", () => {
  const folders = [folder("/a"), folder("/b")];
  const e = ep("GET", "/x", "/a/sub/Base.java", "/b/impl/C.java");
  assert.equal(folderKeyOfEndpoint(e, folders), "/b");
  assert.equal(folderKeyOfEndpoint(ep("GET", "/x", "/a/C.java"), folders), "/a");
  assert.equal(folderKeyOfEndpoint(ep("GET", "/x", "/none/C.java"), folders), undefined);
});

// 勾选键:多根含文件夹前缀,单根退化为 `method path`(存量勾选兼容)
test("checkedKeyOf 多根加文件夹前缀,无文件夹保持历史键", () => {
  const e = ep("GET", "/x");
  assert.equal(checkedKeyOf(e, "/srv/a"), "/srv/a" + String.fromCharCode(0) + "GET /x");
  assert.equal(checkedKeyOf(e, undefined), "GET /x");
  assert.equal(checkedKeyOf(e, ""), "GET /x");
});

// 分组:同 method+path 在不同文件夹下分成两组(避免跨项目误同步)
test("groupEndpointsByFolder 按文件夹分组且保留未归属组", () => {
  const folders = [folder("/a"), folder("/b")];
  const endpoints = [
    ep("GET", "/x", "/a/C.java"),
    ep("GET", "/x", "/b/C.java"),
    ep("POST", "/y", "/b/D.java"),
    ep("GET", "/z", "/outside/E.java"),
  ];
  const groups = groupEndpointsByFolder(endpoints, folders);
  assert.equal(groups.get("/a")?.length, 1);
  assert.equal(groups.get("/b")?.length, 2);
  assert.equal(groups.get("")?.length, 1);
});

// spec 裁剪:paths 只保留组内接口,components 原样保留(跨组类型引用不受影响)
test("filterSpecToEndpoints 只保留指定接口的 path 项", () => {
  const spec = {
    openapi: "3.0.1",
    info: { title: "t", version: "1.0.0" },
    paths: {
      "/x": { get: { operationId: "a" }, post: { operationId: "b" } },
      "/y": { get: { operationId: "c" } },
    },
    components: { schemas: { Foo: { type: "object" } } },
  };
  const out = filterSpecToEndpoints(spec as never, [
    ep("GET", "/x"),
    ep("GET", "/y"),
  ] as never);
  assert.deepEqual(Object.keys(out.paths), ["/x", "/y"]);
  assert.deepEqual(Object.keys(out.paths["/x"]), ["get"]); // post 被裁掉
  assert.deepEqual(out.components?.schemas, { Foo: { type: "object" } });
});
