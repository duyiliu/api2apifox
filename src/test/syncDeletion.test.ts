import assert from "node:assert/strict";
import { test } from "node:test";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { previewDeletions, syncProject } from "../core/syncService";
import { ResolvedConfig } from "../core/types";

/**
 * Issue #20：删除传播在核心同步路径上的行为。
 *
 * 全部请求打到 127.0.0.1 的 mock server，绝不访问 api.apifox.com。
 * 断言的是「真实发出的 HTTP 请求」与「返回给调用方的删除清单」，
 * 而不是内部函数调用顺序。
 */

interface Captured {
  method: string;
  url: string;
  body: any;
}

interface MockServer {
  baseUrl: string;
  captured: Captured[];
  close(): Promise<void>;
}

/** 远端快照：两个接口 + 一个模型，其中 legacy 相关的不在本地 spec 里 */
const REMOTE_SPEC = {
  openapi: "3.0.1",
  paths: {
    "/api/ping": { get: { summary: "ping", responses: {} } },
    "/api/legacy": { get: { summary: "历史接口", responses: {} } },
  },
  components: { schemas: { LegacyDto: { type: "object" } } },
};

async function startMock(
  handler?: (req: Captured, res: http.ServerResponse) => void
): Promise<MockServer> {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const entry: Captured = { method: req.method ?? "", url: req.url ?? "", body: raw ? JSON.parse(raw) : undefined };
      captured.push(entry);
      if (handler) {
        handler(entry, res);
        return;
      }
      // 默认：export-openapi 回远端快照，import-openapi 回计数
      if (entry.url.includes("/export-openapi")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: REMOTE_SPEC }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { counters: { endpointCreated: 1 }, errors: [] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    captured,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function config(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    projectRoot: "/proj",
    title: "demo",
    projectId: 42,
    apiBaseUrl: "https://api.apifox.com",
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "OVERWRITE_EXISTING",
    include: ["**/src/main/java/**/*.java"],
    exclude: [],
    exportPath: "openapi.gen.json",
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

/** 本地 spec 只有 /api/ping，远端多出来的就是会被删掉的 */
function analyzed() {
  return {
    spec: {
      openapi: "3.0.3",
      info: { title: "demo", version: "1.0.0" },
      paths: {
        "/api/ping": {
          get: { tags: ["demo"], summary: "ping", operationId: "DemoController_ping", responses: { "200": { description: "OK" } } },
        },
      },
    },
    endpoints: [{ method: "GET", path: "/api/ping", operationId: "DemoController_ping" }] as any[],
    warnings: [] as string[],
    projectRoot: "/proj",
    scannedFiles: 1,
    skippedFiles: 0,
    diagnostics: [],
  };
}

/* ---------------- 默认行为：不删除 ---------------- */

test("默认 deleteUnmatchedResources=false：不导出远端、只发一次导入", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({ config: config({ apiBaseUrl: mock.baseUrl }), token: "t", analyzed: analyzed() });
    assert.equal(mock.captured.length, 1, "未开启删除时不应额外拉取远端快照");
    assert.equal(mock.captured[0].url, "/v1/projects/42/import-openapi");
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    assert.equal(result.deletions, undefined);
  } finally {
    await mock.close();
  }
});

/* ---------------- 开启删除：先预览，再导入 ---------------- */

test("开启删除传播：先 export-openapi 取远端快照，再带 deleteUnmatchedResources=true 导入", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
      token: "t",
      analyzed: analyzed(),
    });
    assert.equal(mock.captured.length, 2, "应当先导出快照、再导入");
    assert.equal(mock.captured[0].url, "/v1/projects/42/export-openapi");
    assert.equal(mock.captured[1].url, "/v1/projects/42/import-openapi");
    assert.equal(mock.captured[1].body.options.deleteUnmatchedResources, true);
    // 预览必须描述「导入前」的远端状态
    assert.deepEqual(
      result.deletions?.endpoints.map((item) => `${item.method} ${item.path}`),
      ["GET /api/legacy"]
    );
    assert.deepEqual(result.deletions?.schemas.map((item) => item.name), ["LegacyDto"]);
    assert.equal(result.deletions?.hasDeletions, true);
  } finally {
    await mock.close();
  }
});

test("export-openapi 请求体走只读导出口径（ALL 范围、JSON、不带 Apifox 扩展字段）", async () => {
  const mock = await startMock();
  try {
    await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
      token: "t",
      analyzed: analyzed(),
    });
    const body = mock.captured[0].body;
    assert.deepEqual(body.scope, { type: "ALL" });
    assert.equal(body.exportFormat, "JSON");
    assert.equal(body.options.includeApifoxExtensionProperties, false);
  } finally {
    await mock.close();
  }
});

test("request.deleteUnmatchedResources 覆盖配置（CLI 开关），无需改配置文件", async () => {
  const mock = await startMock();
  try {
    await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: false }),
      token: "t",
      analyzed: analyzed(),
      deleteUnmatchedResources: true,
    });
    assert.equal(mock.captured[1].body.options.deleteUnmatchedResources, true);
  } finally {
    await mock.close();
  }
});

test("request.deleteUnmatchedResources=false 可以关掉配置文件里开启的删除", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
      token: "t",
      analyzed: analyzed(),
      deleteUnmatchedResources: false,
    });
    assert.equal(mock.captured.length, 1);
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    assert.equal(result.deletions, undefined);
  } finally {
    await mock.close();
  }
});

/* ---------------- 范围守卫 ---------------- */

for (const scopeType of ["file", "endpoint", "selection"] as const) {
  test(`范围守卫：${scopeType} 同步即使开启删除也不删除，并给出说明`, async () => {
    const mock = await startMock();
    try {
      const result = await syncProject({
        config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
        token: "t",
        analyzed: analyzed(),
        scopeType,
      });
      assert.equal(mock.captured.length, 1, "局部同步不应拉取远端快照");
      assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false, "局部同步绝不能删远端接口");
      assert.equal(result.deletions, undefined);
      assert.equal(result.notices?.length, 1);
      assert.match(result.notices![0], /整个工作区/);
      assert.match(result.notices![0], new RegExp(scopeType));
    } finally {
      await mock.close();
    }
  });
}

test("范围守卫：显式 scopeType=workspace 时才真正删除", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
      token: "t",
      analyzed: analyzed(),
      scopeType: "workspace",
    });
    assert.equal(mock.captured[1].body.options.deleteUnmatchedResources, true);
    assert.equal(result.notices, undefined);
  } finally {
    await mock.close();
  }
});

test("范围守卫：workspace 但 include 被收窄（只扫一个 Controller）也不删除", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({
        apiBaseUrl: mock.baseUrl,
        deleteUnmatchedResources: true,
        include: ["**/OrderController.java"],
      }),
      token: "t",
      analyzed: analyzed(),
      scopeType: "workspace",
    });
    assert.equal(mock.captured.length, 1, "扫描范围收窄时不应拉取远端快照");
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false, "未选中范围内的远端接口不能被删");
    assert.equal(result.deletions, undefined);
    assert.equal(result.scope.type, "workspace");
    assert.match(result.notices![0], /include\/exclude/);
  } finally {
    await mock.close();
  }
});

test("范围守卫：workspace 但 exclude 额外排除文件也不删除", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({
        apiBaseUrl: mock.baseUrl,
        deleteUnmatchedResources: true,
        exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**", "**/UserController.java"],
      }),
      token: "t",
      analyzed: analyzed(),
      scopeType: "workspace",
    });
    assert.equal(mock.captured.length, 1);
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    assert.equal(result.deletions, undefined);
    assert.match(result.notices![0], /include\/exclude/);
  } finally {
    await mock.close();
  }
});

test("范围守卫：默认 include/exclude + workspace 仍然删除（收窄判定不能误伤全量）", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
      token: "t",
      analyzed: analyzed(),
      scopeType: "workspace",
    });
    assert.equal(mock.captured[0].url, "/v1/projects/42/export-openapi");
    assert.equal(mock.captured[1].body.options.deleteUnmatchedResources, true);
    assert.equal(result.notices, undefined);
  } finally {
    await mock.close();
  }
});

/* ---------------- 失败面 ---------------- */

test("远端导出失败时同步直接失败：不带着「未知删除范围」去执行导入", async () => {
  const mock = await startMock((req, res) => {
    if (req.url.includes("/export-openapi")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "boom" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: { counters: {}, errors: [] } }));
  });
  try {
    await assert.rejects(
      syncProject({
        config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
        token: "t",
        analyzed: analyzed(),
      }),
      (err: any) => {
        assert.equal(err.status, 500);
        return true;
      }
    );
    assert.equal(
      mock.captured.some((req) => req.url.includes("/import-openapi")),
      false,
      "预览失败后绝不能继续导入"
    );
  } finally {
    await mock.close();
  }
});

test("远端返回非法文档时同步失败（不把结构异常当成「没有删除」）", async () => {
  const mock = await startMock((req, res) => {
    if (req.url.includes("/export-openapi")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: "not-a-document" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: { counters: {}, errors: [] } }));
  });
  try {
    await assert.rejects(
      syncProject({
        config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
        token: "t",
        analyzed: analyzed(),
      }),
      /远端导出的 OpenAPI 文档不是对象/
    );
    assert.equal(mock.captured.some((req) => req.url.includes("/import-openapi")), false);
  } finally {
    await mock.close();
  }
});

/* ---------------- 独立的只读预览入口 ---------------- */

test("previewDeletions 只读：只发 export-openapi，不写任何东西", async () => {
  const mock = await startMock();
  try {
    const preview = await previewDeletions({
      config: config({ apiBaseUrl: mock.baseUrl }),
      token: "t",
      analyzed: analyzed(),
    });
    assert.equal(mock.captured.length, 1);
    assert.equal(mock.captured[0].method, "POST");
    assert.equal(mock.captured[0].url, "/v1/projects/42/export-openapi");
    assert.equal(mock.captured[0].body.input, undefined, "只读预览不发送导入数据");
    assert.deepEqual(preview.endpoints.map((item) => `${item.method} ${item.path}`), ["GET /api/legacy"]);
  } finally {
    await mock.close();
  }
});

test("dryRun 仍然完全不联网：即使开启删除也不发请求、不给删除清单", async () => {
  const mock = await startMock();
  try {
    const result = await syncProject({
      config: config({ apiBaseUrl: mock.baseUrl, deleteUnmatchedResources: true }),
      token: "",
      analyzed: analyzed(),
      dryRun: true,
    });
    assert.equal(mock.captured.length, 0, "dry-run 不应发任何请求");
    assert.equal(result.deletions, undefined);
    assert.equal(result.notices, undefined);
  } finally {
    await mock.close();
  }
});
