import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../core/config";
import { analyzeProject } from "../core/projectAnalyzer";

const SAMPLE_ROOT = path.join(__dirname, "..", "..", "sample");

function sampleConfig() {
  return resolveConfig(SAMPLE_ROOT, { include: ["**/*.java"], exclude: [] }).config;
}

test("共享 ProjectAnalyzer 扫描 sample 并生成 OpenAPI", async () => {
  const result = await analyzeProject({ config: sampleConfig() });
  assert.equal(result.scannedFiles, 21);
  assert.ok(result.endpoints.length > 8);
  assert.equal(result.spec.openapi, "3.0.3");
  assert.ok(result.spec.paths["/api/v1/users"]);
});

test("--file 只筛选接口但保留全项目类型上下文", async () => {
  const result = await analyzeProject({
    config: sampleConfig(),
    files: ["src/main/java/com/example/controller/UserController.java"],
  });
  assert.equal(result.scannedFiles, 21);
  assert.equal(result.endpoints.length, 8);
  assert.ok(result.endpoints.every((endpoint) => endpoint.controller === "UserController"));
  assert.ok(result.spec.components?.schemas.UserVO);
});

test("项目根位于点目录下时,子模块的 .apifox-helper.properties 仍然生效", async () => {
  // 回归:隐藏目录曾按绝对路径分段判断,根路径含 .xxx 段时误杀模块级规则文件
  const root = fs.mkdtempSync(path.join(os.tmpdir(), ".api2apifox-dotted-"));
  try {
    fs.mkdirSync(path.join(root, "mod"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "mod", "Api.java"),
      `import org.springframework.web.bind.annotation.*;
@RestController
public class Api { @GetMapping("/x") public String x() { return ""; } }
`
    );
    fs.writeFileSync(path.join(root, "mod", ".apifox-helper.properties"), "folder.name=子模块目录");
    const config = resolveConfig(root, { include: ["**/*.java"], exclude: [] }).config;
    const result = await analyzeProject({ config });
    assert.equal(result.endpoints.length, 1);
    assert.equal(result.endpoints[0].tag, "子模块目录");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--endpoint 精确匹配 METHOD PATH", async () => {
  const result = await analyzeProject({
    config: sampleConfig(),
    endpoints: ["get api/v1/users"],
  });
  assert.equal(result.endpoints.length, 1);
  assert.equal(result.endpoints[0].method, "GET");
  assert.equal(result.endpoints[0].path, "/api/v1/users");
});

test("--tag 按 @Api(tags)/@Tag(name) 归属收敛,子集仍保留类型上下文", async () => {
  const result = await analyzeProject({ config: sampleConfig(), tags: ["订单管理"] });
  assert.equal(result.endpoints.length, 7);
  for (const endpoint of result.endpoints) {
    assert.equal(endpoint.tag, "订单管理");
  }
  // 定向范围仍解析引用模型(订单相关 DTO 必须出现在 schema 里,不能因为子集而丢类型)
  assert.ok(Object.keys(result.spec.components?.schemas ?? {}).length > 0);
});

test("--tag 命中 x-apifox-folder 目录名:rootFolderName 存在时全名与末段都命中", async () => {
  const config = resolveConfig(SAMPLE_ROOT, { include: ["**/*.java"], exclude: [], rootFolderName: "根" }).config;
  const full = await analyzeProject({ config, tags: ["根/订单管理"] });
  assert.equal(full.endpoints.length, 7);
  const leaf = await analyzeProject({ config, tags: ["订单管理"] });
  assert.equal(leaf.endpoints.length, 7);
});

test("--tag 可重复取并集", async () => {
  const result = await analyzeProject({ config: sampleConfig(), tags: ["订单管理", "订单资源(JAX-RS)"] });
  assert.equal(result.endpoints.length, 10);
});

test("--path-prefix 按 path 段边界匹配,不命中共享前缀串", async () => {
  const result = await analyzeProject({ config: sampleConfig(), pathPrefixes: ["/api/v1/users"] });
  assert.equal(result.endpoints.length, 9);
  for (const endpoint of result.endpoints) {
    assert.ok(endpoint.path === "/api/v1/users" || endpoint.path.startsWith("/api/v1/users/"));
  }
});

test("--path-prefix 归一:缺前导斜杠、尾斜杠、重复斜杠等价", async () => {
  const base = await analyzeProject({ config: sampleConfig(), pathPrefixes: ["/api/v1/users"] });
  const normalized = await analyzeProject({ config: sampleConfig(), pathPrefixes: ["api//v1/users/"] });
  assert.equal(normalized.endpoints.length, base.endpoints.length);
});

test("--path-prefix 根路径 / 匹配全部", async () => {
  const all = await analyzeProject({ config: sampleConfig() });
  const rooted = await analyzeProject({ config: sampleConfig(), pathPrefixes: ["/"] });
  assert.equal(rooted.endpoints.length, all.endpoints.length);
});

test("--tag 与 --path-prefix 组合取交集", async () => {
  const result = await analyzeProject({
    config: sampleConfig(),
    tags: ["订单管理"],
    pathPrefixes: ["/api/v1/orders/v2"],
  });
  assert.equal(result.endpoints.length, 1);
  assert.equal(result.endpoints[0].path, "/api/v1/orders/v2");
});

test("--tag 与 --file 组合取交集", async () => {
  const result = await analyzeProject({
    config: sampleConfig(),
    files: ["src/main/java/com/example/controller/OrderController.java"],
    tags: ["用户管理"],
  });
  assert.equal(result.endpoints.length, 0);
});
