const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

/**
 * Issue #61:--tag / --path-prefix 按业务模块/Tag 收敛范围。
 *
 * 关键口径:
 *  - --tag 命中 EndpointInfo.tag(@Api(tags)/@Tag(name))或 x-apifox-folder 目录名(含根目录前缀时末段也算)
 *  - --path-prefix 按 OpenAPI path 段边界匹配(/users 命中 /users 与 /users/x,不命中 /usersx)
 *  - 两种过滤可重复、可与 --file/--endpoint 组合,多条件取交集;scope.type 如实反映
 *  - scan / sync --dry-run 的 result.scope 一致;无匹配为 NO_ENDPOINT_MATCHED(3)
 * 运行在构建产物 dist/cli.js 上。
 */

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const SAMPLE = path.join(__dirname, "..", "..", "..", "sample");

function run(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: "",
  });
}

test("--tag 按 @Api(tags) 收敛范围,scope.type=tag 且 filters 记录实际值", () => {
  const result = run(["scan", "--project", SAMPLE, "--tag", "订单管理", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.endpointCount, 7);
  for (const ep of payload.result.endpoints) {
    assert.ok(ep.path === "/api/v1/orders" || ep.path.startsWith("/api/v1/orders/"), `意外命中 ${ep.path}`);
  }
  assert.equal(payload.result.scope.type, "tag");
  assert.equal(payload.result.scope.endpointCount, 7);
  assert.deepEqual(payload.result.scope.filters, [{ kind: "tag", value: "订单管理" }]);
});

test("--tag 命中 x-apifox-folder 目录名(带根目录前缀时全名与末段都命中)", () => {
  const configFile = path.join(os.tmpdir(), `api2apifox-tag-${process.pid}.json`);
  fs.writeFileSync(configFile, JSON.stringify({ rootFolderName: "根" }));
  try {
    const full = run(["scan", "--project", SAMPLE, "--config", configFile, "--tag", "根/订单管理", "--format", "json"]);
    assert.equal(full.status, 0, full.stderr);
    assert.equal(JSON.parse(full.stdout).result.endpointCount, 7);
    const leaf = run(["scan", "--project", SAMPLE, "--config", configFile, "--tag", "订单管理", "--format", "json"]);
    assert.equal(leaf.status, 0, leaf.stderr);
    assert.equal(JSON.parse(leaf.stdout).result.endpointCount, 7);
  } finally {
    fs.rmSync(configFile, { force: true });
  }
});

test("--tag 可重复:多个 tag 取并集", () => {
  const result = run(["scan", "--project", SAMPLE, "--tag", "订单管理", "--tag", "订单资源(JAX-RS)", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.endpointCount, 10);
});

test("--path-prefix 按段边界匹配,不命中共享前缀串", () => {
  const result = run(["scan", "--project", SAMPLE, "--path-prefix", "/api/v1/users", "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // 命中 /api/v1/users 及其子路径,但不命中 /api/v1/user-details
  assert.equal(payload.result.endpointCount, 9);
  for (const ep of payload.result.endpoints) {
    assert.ok(ep.path === "/api/v1/users" || ep.path.startsWith("/api/v1/users/"), `意外命中 ${ep.path}`);
  }
});

test("--path-prefix 归一:缺前导斜杠/带尾斜杠等价", () => {
  const a = run(["scan", "--project", SAMPLE, "--path-prefix", "/api/v1/users", "--format", "json"]);
  const b = run(["scan", "--project", SAMPLE, "--path-prefix", "api/v1/users/", "--format", "json"]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(JSON.parse(b.stdout).result.endpointCount, JSON.parse(a.stdout).result.endpointCount);
});

test("--tag 与 --path-prefix 组合取交集,scope.type=selection", () => {
  const result = run([
    "scan", "--project", SAMPLE,
    "--tag", "订单管理", "--path-prefix", "/api/v1/orders/v2",
    "--format", "json",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.endpointCount, 1);
  assert.equal(payload.result.endpoints[0].path, "/api/v1/orders/v2");
  assert.equal(payload.result.scope.type, "selection");
  assert.deepEqual(payload.result.scope.filters, [
    { kind: "tag", value: "订单管理" },
    { kind: "path", value: "/api/v1/orders/v2" },
  ]);
});

test("scan --tag 与 sync --tag --dry-run 的 scope.endpointCount 一致(验收口径)", () => {
  const scan = run(["scan", "--project", SAMPLE, "--tag", "订单管理", "--format", "json"]);
  const sync = run(["sync", "--project", SAMPLE, "--project-id", "42", "--tag", "订单管理", "--dry-run", "--format", "json"]);
  assert.equal(scan.status, 0, scan.stderr);
  assert.equal(sync.status, 0, sync.stderr);
  const scanResult = JSON.parse(scan.stdout).result;
  const syncResult = JSON.parse(sync.stdout).result;
  assert.equal(syncResult.dryRun, true);
  assert.equal(syncResult.scope.endpointCount, scanResult.endpointCount);
  assert.equal(syncResult.scope.type, "tag");
});

test("export --tag 的 result.scope 与 scan 一致,且只保留引用模型(验收口径)", () => {
  const out = path.join(os.tmpdir(), `api2apifox-export-${process.pid}.json`);
  try {
    const scan = run(["scan", "--project", SAMPLE, "--tag", "订单管理", "--format", "json"]);
    const exported = run(["export", "--project", SAMPLE, "--tag", "订单管理", "--output", out, "--force", "--format", "json"]);
    const full = run(["scan", "--project", SAMPLE, "--format", "json"]);
    assert.equal(scan.status, 0, scan.stderr);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(full.status, 0, full.stderr);
    const scanResult = JSON.parse(scan.stdout).result;
    const exportResult = JSON.parse(exported.stdout).result;
    assert.equal(exportResult.scope.endpointCount, scanResult.endpointCount);
    assert.equal(exportResult.scope.type, "tag");
    assert.deepEqual(exportResult.scope.filters, [{ kind: "tag", value: "订单管理" }]);
    // 子集导出只包含该范围引用到的模型,不是全量模型
    assert.ok(exportResult.schemaCount < JSON.parse(full.stdout).result.schemaCount, "定向导出应少于全量模型");
  } finally {
    fs.rmSync(out, { force: true });
  }
});

test("--tag 无命中 → exit 3 NO_ENDPOINT_MATCHED(与 NO_ENDPOINTS_FOUND 区分)", () => {
  const result = run(["scan", "--project", SAMPLE, "--tag", "不存在的模块", "--format", "json"]);
  assert.equal(result.status, 3);
  assert.equal(JSON.parse(result.stdout).error.code, "NO_ENDPOINT_MATCHED");
});

test("--path-prefix 无命中 → exit 3 NO_ENDPOINT_MATCHED", () => {
  const result = run(["scan", "--project", SAMPLE, "--path-prefix", "/api/v1/nope", "--format", "json"]);
  assert.equal(result.status, 3);
  assert.equal(JSON.parse(result.stdout).error.code, "NO_ENDPOINT_MATCHED");
});

test("--tag 空值 → exit 2 参数错误(不会当成筛不到)", () => {
  const result = run(["scan", "--project", SAMPLE, "--tag", "  ", "--format", "json"]);
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).error.code, "INVALID_ARGUMENT");
});

test("不带筛选的现有调用行为保持不变(scope.type=workspace)", () => {
  const result = run(["scan", "--project", SAMPLE, "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.endpointCount, 25);
  assert.equal(payload.result.scope.type, "workspace");
  assert.equal(payload.result.scope.filters, undefined);
});
