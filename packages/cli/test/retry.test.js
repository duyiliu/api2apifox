/**
 * Issue #46:CLI 侧自动重试与退避。
 *
 * 覆盖:--retry-count 参数(默认 2 / 0 关闭 / 非法值)、重试记入 warnings、
 * 429→成功不再整轮失败、Retry-After 优先、确定性失败不重试。
 * 全部打本机 mock server,绝不访问 api.apifox.com。
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const SAMPLE = path.join(__dirname, "..", "..", "..", "sample");

/** mock server:handler 拿到第几次调用,决定响应 */
async function startMock(handler) {
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured.push({ method: req.method, url: req.url, headers: req.headers });
      handler(captured.length, res);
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

function ok(res) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 0, data: { counters: { endpointCreated: 3 }, errors: [] } }));
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function syncArgs(extra = []) {
  return [
    "sync",
    "--project",
    SAMPLE,
    "--project-id",
    "4242",
    "--yes",
    "--no-report",
    "--format",
    "json",
    "--endpoint",
    "GET /api/v1/users",
    ...extra,
  ];
}

function jsonOf(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`stdout 不是合法 JSON(退出码 ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
}

/** sample 项目本身会产出 context-path 等诊断告警,这里只看重试相关的那几条 */
function retryWarnings(payload) {
  return (payload.warnings || []).filter((w) => w.includes("重试第"));
}

/* ---------------- 默认重试 ---------------- */

test("retry:429 后重试成功 → exit 0,重试记入 warnings", async () => {
  const mock = await startMock((call, res) => {
    if (call === 1) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "too many requests" }));
      return;
    }
    ok(res);
  });
  try {
    const result = await run(syncArgs(), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const payload = jsonOf(result);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.counters.endpointCreated, 3);
    assert.equal(mock.captured.length, 2, "429 后应自动重试一次");
    const retried = retryWarnings(payload);
    assert.equal(retried.length, 1, JSON.stringify(payload.warnings));
    assert.match(retried[0], /重试第 1 次/);
    assert.match(retried[0], /429/);
    assert.match(retried[0], /1000ms/);
  } finally {
    await mock.close();
  }
});

test("retry:503 两次后成功 → exit 0,两条重试告警(1s、3s)", async () => {
  const mock = await startMock((call, res) => {
    if (call <= 2) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "service unavailable" }));
      return;
    }
    ok(res);
  });
  try {
    const started = Date.now();
    const result = await run(syncArgs(), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    const elapsed = Date.now() - started;
    assert.equal(result.status, 0, result.stdout);
    const payload = jsonOf(result);
    assert.equal(mock.captured.length, 3);
    const retried = retryWarnings(payload);
    assert.equal(retried.length, 2);
    assert.match(retried[0], /1000ms/);
    assert.match(retried[1], /3000ms/);
    // 真实退避:至少 4 秒(1s+3s),这是"重试会拖长耗时"的可观测证据
    assert.ok(elapsed >= 3_900, `退避总耗时过短:${elapsed}ms`);
  } finally {
    await mock.close();
  }
});

test("retry:超过次数后仍失败 → exit 5 且保留状态码", async () => {
  const mock = await startMock((_call, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "still down" }));
  });
  try {
    const result = await run(syncArgs(), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 5, result.stdout);
    const payload = jsonOf(result);
    assert.equal(payload.error.status, 503);
    assert.equal(payload.error.retryable, true);
    assert.equal(mock.captured.length, 3, "1 次原始 + 2 次重试");
    // 失败信封同样带重试记录,否则 4 秒的等待没有任何解释
    assert.equal(retryWarnings(payload).length, 2, JSON.stringify(payload.warnings));
  } finally {
    await mock.close();
  }
});

/* ---------------- Retry-After ---------------- */

test("retry:Retry-After 优先于指数退避", async () => {
  const mock = await startMock((call, res) => {
    if (call === 1) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ message: "slow down" }));
      return;
    }
    ok(res);
  });
  try {
    const result = await run(syncArgs(), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 0, result.stdout);
    const payload = jsonOf(result);
    const retried = retryWarnings(payload);
    assert.match(retried[0], /按 Retry-After/);
    assert.match(retried[0], /1000ms/);
  } finally {
    await mock.close();
  }
});

/* ---------------- 关闭与确定性失败 ---------------- */

test("retry:--retry-count 0 完全关闭 → 429 只发一次请求", async () => {
  const mock = await startMock((_call, res) => {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "too many requests" }));
  });
  try {
    const result = await run(syncArgs(["--retry-count", "0"]), {
      API2APIFOX_TOKEN: "t",
      API2APIFOX_API_BASE_URL: mock.baseUrl,
    });
    assert.equal(result.status, 5, result.stdout);
    assert.equal(mock.captured.length, 1);
    assert.deepEqual(retryWarnings(jsonOf(result)), [], "关闭重试就不该有重试告警");
  } finally {
    await mock.close();
  }
});

test("retry:401 确定性失败不重试", async () => {
  const mock = await startMock((_call, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "unauthorized" }));
  });
  try {
    const result = await run(syncArgs(), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 4, result.stdout);
    assert.equal(mock.captured.length, 1);
    assert.deepEqual(retryWarnings(jsonOf(result)), []);
  } finally {
    await mock.close();
  }
});

test("retry:导入 403(他人正在导入)只额外重试一次", async () => {
  const mock = await startMock((_call, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "他人正在导入" }));
  });
  try {
    const result = await run(syncArgs(), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 4, result.stdout);
    assert.equal(mock.captured.length, 2, "403 只重试一次,不能拖成 3 次慢失败");
    assert.equal(retryWarnings(jsonOf(result)).length, 1);
  } finally {
    await mock.close();
  }
});

/* ---------------- 参数校验 ---------------- */

test("retry:--retry-count 非法值(-1 / 1.5 / abc)被拒绝为 exit 2", async () => {
  for (const bad of ["-1", "1.5", "abc"]) {
    const result = await run(["sync", "--project", SAMPLE, "--retry-count", bad, "--format", "json"], {
      API2APIFOX_TOKEN: "t",
    });
    assert.equal(result.status, 2, `--retry-count ${bad}: ${result.stdout}`);
    const payload = jsonOf(result);
    assert.equal(payload.error.code, "INVALID_ARGUMENT");
    assert.match(payload.error.message, /--retry-count/);
  }
});

test("retry:sync --help 说明 --retry-count 与超时语义", async () => {
  const result = await run(["sync", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--retry-count/);
  assert.match(result.stdout, /只约束单次尝试/);
});

/* ---------------- 配置通道 ---------------- */

test("retry:config 输出 retryCount 默认值与来源", async () => {
  const result = await run(["config", "--project", SAMPLE, "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const fields = jsonOf(result).result.fields;
  assert.equal(fields.retryCount.value, 2);
  assert.equal(fields.retryCount.source, "default");

  const overridden = await run(["config", "--project", SAMPLE, "--format", "json", "--retry-count", "4"]);
  assert.equal(jsonOf(overridden).result.fields.retryCount.value, 4);
  assert.equal(jsonOf(overridden).result.fields.retryCount.source, "cli");
});
