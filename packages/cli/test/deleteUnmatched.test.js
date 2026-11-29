const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");

/**
 * Issue #20：CLI 的删除传播（deleteUnmatchedResources）。
 *
 * 断言真实子进程发出的 HTTP 请求与退出码，全部打到 127.0.0.1，
 * 绝不访问 api.apifox.com。
 */

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const SAMPLE = path.join(__dirname, "..", "..", "..", "sample");

/** 远端项目里多出来的接口/模型，就是会被删掉的 */
const REMOTE_SPEC = {
  openapi: "3.0.1",
  paths: {
    "/api/v1/legacy": { get: { summary: "历史接口", responses: {} } },
  },
  components: { schemas: { LegacyDto: { type: "object" } } },
};

async function startMock() {
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const entry = { method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined };
      captured.push(entry);
      if (entry.url.includes("/export-openapi")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: REMOTE_SPEC }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { counters: { endpointCreated: 1 }, errors: [] } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    captured,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

/** 整个工作区同步（不加 --file/--endpoint，避免触发范围守卫） */
function syncArgs(baseUrl, extra = []) {
  return ["sync", "--project", SAMPLE, "--project-id", "4242", "--yes", "--no-report", "--format", "json", ...extra];
}

test("CLI sync 默认不带删除：只发一次导入，options.deleteUnmatchedResources=false", async () => {
  const mock = await startMock();
  try {
    const result = await run(syncArgs(mock.baseUrl), {
      API2APIFOX_TOKEN: "t",
      API2APIFOX_API_BASE_URL: mock.baseUrl,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 1);
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    assert.equal(JSON.parse(result.stdout).result.deletions, undefined);
  } finally {
    await mock.close();
  }
});

test("CLI --delete-unmatched-resources：先 export-openapi 预览，再带 true 导入，并把清单写进结果", async () => {
  const mock = await startMock();
  try {
    const result = await run(syncArgs(mock.baseUrl, ["--delete-unmatched-resources"]), {
      API2APIFOX_TOKEN: "t",
      API2APIFOX_API_BASE_URL: mock.baseUrl,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 2, "必须先预览再导入");
    assert.equal(mock.captured[0].url, "/v1/projects/4242/export-openapi");
    assert.equal(mock.captured[1].url, "/v1/projects/4242/import-openapi");
    assert.equal(mock.captured[1].body.options.deleteUnmatchedResources, true);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(
      payload.result.deletions.endpoints.map((item) => `${item.method} ${item.path}`),
      ["GET /api/v1/legacy"]
    );
    assert.deepEqual(payload.result.deletions.schemas.map((item) => item.name), ["LegacyDto"]);
    // 删除清单必须落到 stderr，即使带了 --yes 也能在日志里追溯
    assert.match(result.stderr, /删除传播已开启/);
    assert.match(result.stderr, /GET \/api\/v1\/legacy/);
  } finally {
    await mock.close();
  }
});

test("CLI 配置文件开启删除时同样生效（无需命令行开关）", async () => {
  const mock = await startMock();
  const os = require("node:os");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-delete-"));
  fs.cpSync(SAMPLE, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".api2apifox.json"), JSON.stringify({ deleteUnmatchedResources: true }));
  try {
    const result = await run(
      ["sync", "--project", dir, "--project-id", "4242", "--yes", "--no-report", "--format", "json"],
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured[1].body.options.deleteUnmatchedResources, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test("CLI --keep-unmatched-resources 覆盖配置文件里开启的删除", async () => {
  const mock = await startMock();
  const os = require("node:os");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-keep-"));
  fs.cpSync(SAMPLE, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".api2apifox.json"), JSON.stringify({ deleteUnmatchedResources: true }));
  try {
    const result = await run(
      ["sync", "--project", dir, "--project-id", "4242", "--yes", "--no-report", "--format", "json", "--keep-unmatched-resources"],
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 1);
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test("CLI 两个开关互斥时 exit 2，且不发任何请求", async () => {
  const mock = await startMock();
  try {
    const result = await run(
      syncArgs(mock.baseUrl, ["--delete-unmatched-resources", "--keep-unmatched-resources"]),
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 2);
    assert.equal(mock.captured.length, 0);
    assert.match(JSON.parse(result.stdout).error.message, /不能与 --keep-unmatched-resources 同时使用/);
  } finally {
    await mock.close();
  }
});

test("CLI 范围守卫：--endpoint 局部同步即使带 --delete-unmatched-resources 也不删除", async () => {
  const mock = await startMock();
  try {
    const result = await run(
      syncArgs(mock.baseUrl, ["--endpoint", "GET /api/v1/users", "--delete-unmatched-resources"]),
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 1, "局部同步不应拉取远端快照");
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result.deletions, undefined);
    assert.match(payload.warnings.join("\n"), /整个工作区/);
  } finally {
    await mock.close();
  }
});

test("CLI 范围守卫：--include 收窄扫描即使带 --delete-unmatched-resources 也不删除", async () => {
  const mock = await startMock();
  try {
    const result = await run(
      syncArgs(mock.baseUrl, [
        "--include", "**/OrderController.java",
        "--delete-unmatched-resources",
      ]),
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    // 只覆盖一个 Controller 时，Apifox 会认为其余 18 个接口「未匹配」并删掉：
    // 守卫必须拦住，既不预览远端也不在导入时打开删除。
    assert.equal(mock.captured.length, 1, "扫描范围收窄时不应拉取远端快照");
    assert.equal(mock.captured[0].url, "/v1/projects/4242/import-openapi");
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result.scope.type, "workspace");
    assert.ok(payload.result.scope.endpointCount > 0 && payload.result.scope.endpointCount < 25);
    assert.equal(payload.result.deletions, undefined);
    assert.match(payload.warnings.join("\n"), /include\/exclude/);
    assert.match(result.stderr, /include\/exclude/);
  } finally {
    await mock.close();
  }
});

test("CLI 范围守卫：--exclude 收窄扫描即使带 --delete-unmatched-resources 也不删除", async () => {
  const mock = await startMock();
  try {
    const result = await run(
      syncArgs(mock.baseUrl, [
        "--exclude", "**/target/**",
        "--exclude", "**/build/**",
        "--exclude", "**/src/test/**",
        "--exclude", "**/sample/**",
        "--exclude", "**/.*/**",
        "--exclude", "**/UserController.java",
        "--delete-unmatched-resources",
      ]),
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 1, "扫描范围收窄时不应拉取远端快照");
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result.deletions, undefined);
    assert.match(payload.warnings.join("\n"), /include\/exclude/);
  } finally {
    await mock.close();
  }
});

test("CLI 范围守卫：配置文件里的 include 收窄同样关闭删除", async () => {
  const mock = await startMock();
  const os = require("node:os");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-scope-"));
  fs.cpSync(SAMPLE, dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".api2apifox.json"),
    JSON.stringify({
      deleteUnmatchedResources: true,
      include: ["**/UserController.java"],
      exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"],
    })
  );
  try {
    const result = await run(
      ["sync", "--project", dir, "--project-id", "4242", "--yes", "--no-report", "--format", "json"],
      { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 1, "配置收窄扫描时也不应拉取远端快照");
    assert.equal(mock.captured[0].body.options.deleteUnmatchedResources, false);
    assert.equal(JSON.parse(result.stdout).result.deletions, undefined);
    assert.match(result.stderr, /include\/exclude/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await mock.close();
  }
});

test("CLI 非交互环境开启删除但没有 --yes：exit 2，绝不导入", async () => {
  const mock = await startMock();
  try {
    const args = syncArgs(mock.baseUrl, ["--delete-unmatched-resources"]).filter((arg) => arg !== "--yes");
    const result = await run(args, { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 2);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.error.code, "CONFIRMATION_REQUIRED");
    assert.match(payload.error.message, /删除传播/);
    assert.equal(mock.captured.some((req) => req.url.includes("/import-openapi")), false);
    // 预览是只读的，可以已经发生；但删除清单要能被人看到
    assert.match(result.stderr, /删除传播已开启/);
  } finally {
    await mock.close();
  }
});

test("CLI 远端预览失败时 exit 5，且绝不导入", async () => {
  const server = http.createServer((req, res) => {
    if (req.url.includes("/export-openapi")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "boom" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: { counters: {}, errors: [] } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const captured = [];
  server.on("request", (req) => captured.push(req.url));
  try {
    const result = await run(syncArgs(baseUrl, ["--delete-unmatched-resources"]), {
      API2APIFOX_TOKEN: "t",
      API2APIFOX_API_BASE_URL: baseUrl,
    });
    assert.equal(result.status, 5, result.stderr + result.stdout);
    assert.equal(captured.some((url) => url.includes("/import-openapi")), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test("CLI --dry-run 开启删除也不联网（不预览、不导入）", async () => {
  const mock = await startMock();
  try {
    const result = await run(syncArgs(mock.baseUrl, ["--dry-run", "--delete-unmatched-resources"]), {
      API2APIFOX_TOKEN: "t",
      API2APIFOX_API_BASE_URL: mock.baseUrl,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(mock.captured.length, 0);
    assert.equal(JSON.parse(result.stdout).result.deletions, undefined);
  } finally {
    await mock.close();
  }
});
