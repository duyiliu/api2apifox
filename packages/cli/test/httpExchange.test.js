const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

/**
 * Issue #23：Spring 6 声明式 HTTP 客户端（@HttpExchange）的 CLI 端到端接线。
 *
 * core/config.ts 早就解析了配置文件键与环境变量，但 projectAnalyzer 的 analyze options
 * 没把它传下去，pipeline 永远拿到 undefined —— 整条功能在 CLI 上不可达，
 * 而直连 analyze() 的单测（src/test/httpExchange.test.ts）全绿。
 * 这里跑真实子进程 + 真实项目目录，只断言用户能看到的 export 产物。
 */

const CLI = path.join(__dirname, "..", "dist", "cli.js");

const CLIENT_SOURCE = `
package com.example.client;

import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;
import org.springframework.web.bind.annotation.PathVariable;

/** 订单服务下游契约 */
@HttpExchange("/order")
public interface OrderClient {

    /** 查询订单 */
    @GetExchange("/{id}")
    Object get(@PathVariable("id") Long id);
}
`;

const CONTROLLER_SOURCE = `
package com.example.web;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PingController {
    @GetMapping("/ping")
    public String ping() { return "ok"; }
}
`;

function run(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: "",
  });
}

/** 临时项目：默认扫描范围（src/main/java）下同时有服务端接口与声明式客户端 */
function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-http-exchange-"));
  const pkg = path.join(dir, "src/main/java/com/example");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "OrderClient.java"), CLIENT_SOURCE);
  fs.writeFileSync(path.join(pkg, "PingController.java"), CONTROLLER_SOURCE);
  return dir;
}

function exportSpec(dir, env = {}) {
  const result = run(["export", "--project", dir, "--stdout"], env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

test("CLI 默认关闭：@HttpExchange 接口不产出（与服务端 API 隔离）", () => {
  const dir = makeProject();
  try {
    const spec = exportSpec(dir);
    assert.deepEqual(Object.keys(spec.paths ?? {}), ["/ping"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI 配置文件 includeHttpExchange=true 一路到 analyze：出现 client: 前缀的目录", () => {
  const dir = makeProject();
  try {
    fs.writeFileSync(path.join(dir, ".api2apifox.json"), JSON.stringify({ includeHttpExchange: true }));
    const spec = exportSpec(dir);
    const operation = spec.paths?.["/order/{id}"]?.get;
    assert.ok(operation, `配置开启后必须解析出声明式客户端接口:${JSON.stringify(Object.keys(spec.paths ?? {}))}`);
    assert.deepEqual(operation.tags, ["client:OrderClient"]);
    assert.equal(operation["x-apifox-folder"], "client:OrderClient");
    // 服务端接口照旧在，且不带前缀
    assert.deepEqual(spec.paths["/ping"].get.tags, ["PingController"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI 环境变量 API2APIFOX_INCLUDE_HTTP_EXCHANGE 同样生效", () => {
  const dir = makeProject();
  try {
    const spec = exportSpec(dir, { API2APIFOX_INCLUDE_HTTP_EXCHANGE: "true" });
    assert.ok(spec.paths?.["/order/{id}"]?.get, `环境变量开启后必须解析出声明式客户端接口:${JSON.stringify(Object.keys(spec.paths ?? {}))}`);
    assert.deepEqual(spec.paths["/order/{id}"].get.tags, ["client:OrderClient"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
