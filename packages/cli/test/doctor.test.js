/**
 * Issue #48：api2apifox doctor 只读体检的集成测试。
 *
 * 跑真实子进程 + 真实项目目录 + mock Apifox 服务，断言用户可见的 JSON 信封与退出码：
 *  - 无 token：auth/project FAIL，退出码 1，失败信封 ok=false；
 *  - 全部通过：退出码 0，成功信封 ok=true；
 *  - projectId 不在可见项目：project FAIL 并列出可见项目；
 *  - 401：auth FAIL 且给重新生成令牌的建议；
 *  - 绝不调用 import-openapi（doctor 只读）。
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const CLI = path.join(__dirname, "..", "dist", "cli.js");

const CONTROLLER = `
package com.example.web;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PingController {
    @GetMapping("/ping")
    public String ping() { return "ok"; }
}
`;

/** 临时项目：默认扫描范围下有 1 个接口；可选写入配置文件 */
function makeProject(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-doctor-"));
  const pkg = path.join(dir, "src/main/java/com/example/web");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "PingController.java"), CONTROLLER);
  if (config) {
    fs.writeFileSync(path.join(dir, ".api2apifox.json"), JSON.stringify(config));
  }
  return dir;
}

/** mock Apifox：记录所有请求，只允许 GET；import-openapi 若被调用则记录并可断言 */
function startMock({ teams = [{ id: 1, name: "团队A" }], projectsByTeam = { 1: [{ id: 4242, name: "演示项目" }] }, authFail } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (authFail) {
      res.writeHead(authFail, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, message: "unauthorized" }));
      return;
    }
    const send = (body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // 客户端 extractList 接受数组或 { items: [] } 两种形状
    if (req.url === "/v1/teams") {
      return send({ items: teams });
    }
    const match = /^\/v1\/teams\/(\d+)\/projects/.exec(req.url ?? "");
    if (match) {
      return send({ items: projectsByTeam[match[1]] ?? [] });
    }
    send({ success: false, message: `unexpected ${req.method} ${req.url}` });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function runAsync(args, env = {}) {
  return new Promise((resolve) => {
    // 先清掉外部环境里的令牌/项目，再由用例显式注入（避免宿主环境影响断言）
    const base = { ...process.env };
    delete base.API2APIFOX_TOKEN;
    delete base.API2APIFOX_PROJECT_ID;
    delete base.API2APIFOX_CONFIG;
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...base, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function parse(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`stdout 不是合法 JSON（退出码 ${result.status}）:\n${result.stdout}\n${result.stderr}`);
  }
}

test("doctor：无 token → auth/project FAIL，退出码 1，失败信封 ok=false", async () => {
  const dir = makeProject();
  try {
    const result = await runAsync(["doctor", "--project", dir, "--format", "json"]);
    assert.equal(result.status, 1, result.stderr);
    const envelope = parse(result);
    assert.equal(envelope.ok, false, "有 FAIL 时信封必须是失败形态");
    assert.equal(envelope.error.code, "DOCTOR_CHECKS_FAILED");
    const checks = Object.fromEntries(envelope.error.details.checks.map((c) => [c.name, c]));
    assert.equal(checks.auth.status, "fail");
    assert.equal(checks.project.status, "fail");
    assert.equal(checks.scan.status, "ok");
    assert.ok(checks.auth.hint.includes("API2APIFOX_TOKEN"));
    // 不回显 token 明文（这里没有 token，断言字段不存在）
    assert.ok(!JSON.stringify(envelope).includes("token\":\""));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor：令牌有效且项目可达 → 全绿，退出码 0", async () => {
  const mock = await startMock();
  const dir = makeProject({ projectId: 4242, apiBaseUrl: mock.url });
  try {
    const result = await runAsync(["doctor", "--project", dir, "--format", "json"], { API2APIFOX_TOKEN: "test-token" });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const envelope = parse(result);
    assert.equal(envelope.ok, true);
    const checks = Object.fromEntries(envelope.result.checks.map((c) => [c.name, c]));
    assert.equal(checks.auth.status, "ok");
    assert.equal(checks.project.status, "ok");
    assert.equal(checks.scan.status, "ok");
    assert.ok(checks.scan.details.endpointCount >= 1);
    // 只读：没有 import-openapi
    assert.ok(!mock.requests.some((r) => /import-openapi/.test(r.url)), "doctor 不得写入 Apifox");
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor：projectId 不在可见项目 → project FAIL 并列出可见项目", async () => {
  const mock = await startMock();
  const dir = makeProject({ projectId: 9999, apiBaseUrl: mock.url });
  try {
    const result = await runAsync(["doctor", "--project", dir, "--format", "json"], { API2APIFOX_TOKEN: "test-token" });
    assert.equal(result.status, 1, result.stderr);
    const envelope = parse(result);
    const checks = Object.fromEntries(envelope.error.details.checks.map((c) => [c.name, c]));
    assert.equal(checks.project.status, "fail");
    assert.deepEqual(checks.project.details.visible, [{ id: 4242, name: "演示项目", teamName: "团队A" }]);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor：令牌被拒（401）→ auth FAIL 且建议重新生成令牌", async () => {
  const mock = await startMock({ authFail: 401 });
  const dir = makeProject({ projectId: 4242, apiBaseUrl: mock.url });
  try {
    const result = await runAsync(["doctor", "--project", dir, "--format", "json"], { API2APIFOX_TOKEN: "expired" });
    assert.equal(result.status, 1, result.stderr);
    const envelope = parse(result);
    const checks = Object.fromEntries(envelope.error.details.checks.map((c) => [c.name, c]));
    assert.equal(checks.auth.status, "fail");
    assert.ok(/重新生成|过期|401/.test(checks.auth.hint + checks.auth.message));
    assert.equal(checks.project.status, "fail");
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor：文本模式失败时逐项打印体检结论", async () => {
  const dir = makeProject();
  try {
    const result = await runAsync(["doctor", "--project", dir]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /\[FAIL\] auth/);
    assert.match(result.stdout, /\[OK\] scan/);
    assert.match(result.stdout, /建议: /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
