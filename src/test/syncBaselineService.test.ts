import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { syncProject } from "../core/syncService";
import {
  BaselineFile,
  BaselineStore,
  operationKey,
  updateBaseline,
} from "../core/syncBaseline";
import { ProjectAnalysisResult, ResolvedConfig } from "../core/types";
import { EndpointInfo } from "../java/model";
import { OpenApiSpec } from "../openapi/builder";

/**
 * Issue #9:syncProject 的基线接线测试——dry-run 差异清单、增量导入包收窄、
 * 成功后回写基线、deleteUnmatchedResources 按配置透传。
 */

function ep(method: string, apiPath: string): EndpointInfo {
  return {
    method,
    path: apiPath,
    operationId: `${method}_${apiPath}`,
    summary: `${apiPath} 接口`,
    tag: "T",
    controller: "C",
    parameters: [],
    fsPath: "/p/C.java",
    flavor: "spring-mvc",
  } as EndpointInfo;
}

function analyzed(): ProjectAnalysisResult {
  const spec = {
    openapi: "3.0.3",
    info: { title: "p", version: "1.0.0" },
    paths: {
      "/a": { get: { operationId: "GET_/a", responses: {} } },
      "/b": { get: { operationId: "GET_/b", responses: {} } },
    },
    components: { schemas: {} },
  } as OpenApiSpec;
  return {
    spec,
    endpoints: [ep("GET", "/a"), ep("GET", "/b")],
    warnings: [],
    projectRoot: "/p",
    scannedFiles: 1,
    skippedFiles: 0,
    diagnostics: [],
  };
}

function config(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    projectRoot: "/p",
    title: "p",
    projectId: 42,
    apiBaseUrl: "https://api.example.com",
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "OVERWRITE_EXISTING",
    include: [],
    exclude: [],
    exportPath: "o.json",
    pageTypeStyle: "mybatis-plus",
    folderNameSource: "tag",
    rootFolderName: "",
    updateFolderOfChangedEndpoint: true,
    deleteUnmatchedResources: false,
    schemaFolderId: 0,
    helperPropertiesEnabled: true,
    enumFieldDoc: false,
    securityDocMode: "description",
    dependencyRepos: [],
    dependencyJars: [],
    maxDependencyJars: 120,
    timeoutMs: 5_000,
    retryCount: 0,
    syncBaseline: true,
    ...overrides,
  };
}

function memStore(): BaselineStore & { data?: BaselineFile } {
  const store: BaselineStore & { data?: BaselineFile } = {
    load: () => store.data,
    save: (file) => {
      store.data = file;
    },
  };
  return store;
}

interface Captured {
  url: string;
  body: { input?: string; options?: Record<string, unknown> };
}

async function withMock<T>(fn: (baseUrl: string, captured: Captured[]) => Promise<T>): Promise<T> {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      captured.push({ url: (req.url ?? "").split("?")[0], body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      if ((req.url ?? "").endsWith("/export-openapi")) {
        // 删除预览用的远端快照:空项目(没有将被删除的内容)
        res.end(JSON.stringify({ openapi: "3.0.0", info: { title: "r", version: "1" }, paths: {}, components: {} }));
        return;
      }
      res.end(JSON.stringify({ counters: { endpointUpdated: 1 }, errors: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`, captured);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** 与 withMock 同形,但导入响应可控:模拟部分失败(errors 非空 / *Failed 计数) */
async function withMockImport<T>(
  respondImport: (callIndex: number) => string,
  fn: (baseUrl: string, captured: Captured[]) => Promise<T>
): Promise<T> {
  const captured: Captured[] = [];
  let importCalls = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      captured.push({ url: (req.url ?? "").split("?")[0], body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      if ((req.url ?? "").endsWith("/export-openapi")) {
        res.end(JSON.stringify({ openapi: "3.0.0", info: { title: "r", version: "1" }, paths: {}, components: {} }));
        return;
      }
      importCalls += 1;
      res.end(respondImport(importCalls));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`, captured);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** 基线里 /a、/b 已同步过的场景;/a 在源码里变更(等待重传) */
function seededStoreWithDirtyA(): { store: ReturnType<typeof memStore>; modified: ProjectAnalysisResult; digestBefore: string } {
  const store = memStore();
  store.save(
    updateBaseline(undefined, {
      projectId: 42,
      scopeKey: "workspace",
      spec: analyzed().spec,
      endpoints: analyzed().endpoints,
    })
  );
  const digestBefore = store.data!.projects["42"]["workspace"].operations[operationKey("GET", "/a")].digest;
  const modified = analyzed();
  (modified.spec.paths["/a"] as Record<string, unknown>).get = { operationId: "GET_/a", summary: "v2" };
  return { store, modified, digestBefore };
}

test("sync:导入返回 errors 非空时不回写基线;下一次增量同步仍重传这些接口", async () => {
  const { store, modified, digestBefore } = seededStoreWithDirtyA();
  // 第一次导入部分失败(errors 非空),第二次成功
  const respond = (call: number) =>
    call === 1
      ? JSON.stringify({ counters: { endpointCreated: 1 }, errors: [{ message: "部分接口导入失败", code: "E1" }] })
      : JSON.stringify({ counters: { endpointUpdated: 1 }, errors: [] });
  await withMockImport(respond, async (baseUrl, captured) => {
    const cfg = config({ apiBaseUrl: baseUrl });
    await syncProject({
      config: cfg,
      token: "t",
      analyzed: modified,
      incrementalOnly: true,
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    const digestAfter = store.data!.projects["42"]["workspace"].operations[operationKey("GET", "/a")].digest;
    assert.equal(digestAfter, digestBefore, "部分失败时基线不得更新,否则半失败状态被记成已同步");

    // 正向衔接:基线未动 → /a 仍判为已变更 → 下一次增量同步必须重传(而不是零变化早退)
    const importsBefore = captured.filter((c) => c.url.endsWith("/import-openapi")).length;
    await syncProject({
      config: cfg,
      token: "t",
      analyzed: modified,
      incrementalOnly: true,
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    const imports = captured.filter((c) => c.url.endsWith("/import-openapi"));
    assert.equal(imports.length, importsBefore + 1, "失败的接口必须出现在下一次增量导入包里");
    const input = JSON.parse(imports[imports.length - 1].body.input as string) as { paths: Record<string, unknown> };
    assert.deepEqual(Object.keys(input.paths), ["/a"], "重传的正是上次失败的变更接口");
  });
});

test("sync:计数含 endpointFailed 时不回写基线(无 errors 也算部分失败)", async () => {
  const { store, modified, digestBefore } = seededStoreWithDirtyA();
  await withMockImport(
    () => JSON.stringify({ counters: { endpointCreated: 1, endpointFailed: 1 }, errors: [] }),
    async (baseUrl) => {
      await syncProject({
        config: config({ apiBaseUrl: baseUrl }),
        token: "t",
        analyzed: modified,
        incrementalOnly: true,
        baselineStore: store,
        baselineScopeKey: "workspace",
      });
      const digestAfter = store.data!.projects["42"]["workspace"].operations[operationKey("GET", "/a")].digest;
      assert.equal(digestAfter, digestBefore, "*Failed 计数大于 0 时基线不得更新");
    }
  );
});

test("sync dry-run:启用基线时结果附四类差异清单(首次同步全为新增)", async () => {
  const store = memStore();
  const result = await syncProject({
    config: config(),
    token: "t",
    analyzed: analyzed(),
    dryRun: true,
    baselineStore: store,
    baselineScopeKey: "workspace",
  });
  assert.equal(result.baseline?.hasBaseline, false);
  assert.equal(result.baseline?.added.length, 2);
  assert.equal(result.baseline?.removed.length, 0);
});

test("sync dry-run:已有基线时给出 changed/unchanged/removed 明细", async () => {
  const store = memStore();
  store.save(
    updateBaseline(undefined, {
      projectId: 42,
      scopeKey: "workspace",
      spec: analyzed().spec,
      endpoints: analyzed().endpoints,
    })
  );
  // 删掉 /b、改了 /a 的 operation、新增 /c
  const modified = analyzed();
  (modified.spec.paths["/a"] as Record<string, unknown>).get = { operationId: "GET_/a", summary: "改" };
  delete (modified.spec.paths as Record<string, unknown>)["/b"];
  (modified.spec.paths as Record<string, unknown>)["/c"] = { get: { operationId: "GET_/c" } };
  modified.endpoints = [ep("GET", "/a"), ep("GET", "/c")];

  const result = await syncProject({
    config: config(),
    token: "t",
    analyzed: modified,
    dryRun: true,
    baselineStore: store,
    baselineScopeKey: "workspace",
  });
  assert.equal(result.baseline?.hasBaseline, true);
  assert.deepEqual(result.baseline?.changed.map((x) => x.path), ["/a"]);
  assert.deepEqual(result.baseline?.added.map((x) => x.path), ["/c"]);
  assert.deepEqual(result.baseline?.removed.map((x) => x.path), ["/b"]);
  assert.equal(result.baseline?.unchanged.length, 0);
});

test("sync dry-run:syncBaseline=false 或无 store 时结果不含 baseline 字段", async () => {
  const withoutFlag = await syncProject({
    config: config({ syncBaseline: false }),
    token: "t",
    analyzed: analyzed(),
    dryRun: true,
    baselineStore: memStore(),
  });
  assert.equal(withoutFlag.baseline, undefined);
  const withoutStore = await syncProject({ config: config(), token: "t", analyzed: analyzed(), dryRun: true });
  assert.equal(withoutStore.baseline, undefined);
});

test("sync 成功:回写基线,下一次 dry-run 全部 unchanged", async () => {
  const store = memStore();
  await withMock(async (baseUrl, captured) => {
    const cfg = config({ apiBaseUrl: baseUrl });
    const result = await syncProject({
      config: cfg,
      token: "t",
      analyzed: analyzed(),
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    assert.equal(captured.length, 1);
    const saved = store.data?.projects["42"]["workspace"];
    assert.ok(saved?.operations["GET /a"]);
    assert.ok(saved?.operations["GET /b"]);
    const again = await syncProject({
      config: cfg,
      token: "t",
      analyzed: analyzed(),
      dryRun: true,
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    assert.equal(again.baseline?.unchanged.length, 2);
    assert.equal(again.baseline?.added.length, 0);
    return result;
  });
});

test("sync --incremental:导入包只含新增/已变更接口,未变化的不上传", async () => {
  const store = memStore();
  store.save(
    updateBaseline(undefined, {
      projectId: 42,
      scopeKey: "workspace",
      spec: analyzed().spec,
      endpoints: analyzed().endpoints,
    })
  );
  // /a 变更,/b 未变
  const modified = analyzed();
  (modified.spec.paths["/a"] as Record<string, unknown>).get = { operationId: "GET_/a", summary: "v2" };
  await withMock(async (baseUrl, captured) => {
    const cfg = config({ apiBaseUrl: baseUrl });
    await syncProject({
      config: cfg,
      token: "t",
      analyzed: modified,
      incrementalOnly: true,
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    assert.equal(captured.length, 1);
    const input = JSON.parse(captured[0].body.input as string) as { paths: Record<string, unknown> };
    assert.deepEqual(Object.keys(input.paths), ["/a"], "只有变更的 /a 进入导入包");
    // merge 回写:/b 的旧摘要保留,下次仍判未变化
    const saved = store.data?.projects["42"]["workspace"];
    assert.ok(saved?.operations[operationKey("GET", "/b")]);
  });
});

test("sync --incremental:相对基线零变化时不发 HTTP 请求", async () => {
  const store = memStore();
  store.save(
    updateBaseline(undefined, {
      projectId: 42,
      scopeKey: "workspace",
      spec: analyzed().spec,
      endpoints: analyzed().endpoints,
    })
  );
  await withMock(async (baseUrl, captured) => {
    const result = await syncProject({
      config: config({ apiBaseUrl: baseUrl }),
      token: "t",
      analyzed: analyzed(),
      incrementalOnly: true,
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    assert.equal(captured.length, 0, "零变化不发请求");
    assert.deepEqual(result.counters, {});
  });
});

test("sync --incremental:无基线时按全量处理(首次同步本身即全量)", async () => {
  const store = memStore();
  await withMock(async (baseUrl, captured) => {
    await syncProject({
      config: config({ apiBaseUrl: baseUrl }),
      token: "t",
      analyzed: analyzed(),
      incrementalOnly: true,
      baselineStore: store,
      baselineScopeKey: "workspace",
    });
    const input = JSON.parse(captured[0].body.input as string) as { paths: Record<string, unknown> };
    assert.deepEqual(Object.keys(input.paths).sort(), ["/a", "/b"]);
  });
});

test("sync:deleteUnmatchedResources 按配置透传(默认 false,显式 true)", async () => {
  await withMock(async (baseUrl, captured) => {
    await syncProject({ config: config({ apiBaseUrl: baseUrl }), token: "t", analyzed: analyzed() });
    // 删除传播的范围守卫要求 scopeType=workspace + 默认扫描范围,否则强制关闭
    await syncProject({
      config: config({
        apiBaseUrl: baseUrl,
        deleteUnmatchedResources: true,
        include: ["**/src/main/java/**/*.java"],
        exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"],
      }),
      token: "t",
      analyzed: analyzed(),
    });
    const imports = captured.filter((c) => c.url.endsWith("/import-openapi"));
    assert.equal(imports.length, 2);
    assert.equal(imports[0].body.options?.deleteUnmatchedResources, false);
    assert.equal(imports[1].body.options?.deleteUnmatchedResources, true);
  });
});

test("sync:不同 scopeKey 的基线互不污染(单文件基线不影响 workspace)", async () => {
  const store = memStore();
  store.save(
    updateBaseline(undefined, {
      projectId: 42,
      scopeKey: "file:a.java",
      spec: analyzed().spec,
      endpoints: [ep("GET", "/a")],
    })
  );
  const result = await syncProject({
    config: config(),
    token: "t",
    analyzed: analyzed(),
    dryRun: true,
    baselineStore: store,
    baselineScopeKey: "workspace",
  });
  assert.equal(result.baseline?.hasBaseline, false, "workspace scope 没有基线,不受 file scope 影响");
});
