import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  buildCliConfig,
  CLI_CONFIG_SCHEMA_URL,
  detectCliConfigDrift,
  readCliConfigFile,
  writeCliConfig,
} from "../config/cliConfig";
import { ApifoxSettings } from "../config/settings";

function settings(overrides: Partial<ApifoxSettings> = {}): ApifoxSettings {
  return {
    projectId: 0,
    projectName: "demo",
    teamName: "team",
    apiBaseUrl: "https://api.apifox.com",
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "OVERWRITE_EXISTING",
    include: ["**/src/main/java/**/*.java"],
    exclude: ["**/target/**", "**/build/**", "**/src/test/**", "**/sample/**", "**/.*/**"],
    exportPath: "openapi.gen.json",
    pageTypeStyle: "mybatis-plus",
    folderNameSource: "tag",
    rootFolderName: "",
    updateFolderOfChangedEndpoint: true,
    schemaFolderId: 0,
    schemaFolderName: "",
    helperProperties: true,
    enumFieldDoc: false,
    securityDocMode: "description",
    conditionDocMode: "off",
    deleteUnmatchedResources: false,
    includeHttpExchange: false,
    autoSync: "off",
    dependencyRepos: [],
    dependencyJars: [],
    maxDependencyJars: 120,
    retryCount: 2,
    syncBaseline: true,
    enableCodeLens: true,
    baseUrl: "http://localhost:8080",
    openapiInfoVersion: "",
    ...overrides,
  };
}

test("buildCliConfig: 映射 CLI 已知字段,不导出 token 与扩展特有键", () => {
  const config = buildCliConfig(
    settings({
      projectId: 123,
      schemaFolderId: 456,
      rootFolderName: "  API  ",
      openapiInfoVersion: " 2.1.0 ",
      enumFieldDoc: true,
      securityDocMode: "extension",
      conditionDocMode: "query",
      includeHttpExchange: true,
      deleteUnmatchedResources: true,
      dependencyRepos: ["D:/repository"],
      dependencyJars: ["D:/lib/a.jar"],
      maxDependencyJars: 60,
      retryCount: 0,
      syncBaseline: true,
    }),
    "My Project"
  );
  assert.equal(config.$schema, CLI_CONFIG_SCHEMA_URL);
  assert.equal(config.title, "My Project");
  assert.equal(config.projectId, 123);
  assert.equal(config.schemaFolderId, 456);
  assert.equal(config.rootFolderName, "API");
  assert.equal(config.openapiInfoVersion, "2.1.0");
  assert.deepEqual(config.helperProperties, { enabled: true, enumFieldDoc: true });
  assert.equal(config.securityDocMode, "extension");
  assert.equal(config.conditionDocMode, "query");
  assert.equal(config.includeHttpExchange, true);
  assert.equal(config.deleteUnmatchedResources, true);
  assert.deepEqual(config.dependencyRepos, ["D:/repository"]);
  assert.deepEqual(config.dependencyJars, ["D:/lib/a.jar"]);
  assert.equal(config.maxDependencyJars, 60);
  assert.equal(config.retryCount, 0);
  assert.ok(!("token" in config), "不允许写入 token");
  for (const key of ["projectName", "teamName", "schemaFolderName", "baseUrl", "enableCodeLens"]) {
    assert.ok(!(key in config), `扩展特有键 ${key} 不应导出`);
  }
});

test("buildCliConfig: 未绑定项目与空值回退到「未显式配置」语义", () => {
  const config = buildCliConfig(settings(), "");
  assert.ok(!("projectId" in config), "projectId=0 不写入(CLI 端 0 表示未绑定)");
  assert.ok(!("schemaFolderId" in config));
  assert.ok(!("rootFolderName" in config));
  assert.ok(!("openapiInfoVersion" in config), "空串等同 CLI 未显式配置,不写非法空值");
  assert.ok(!("title" in config));
  assert.equal(config.apiBaseUrl, "https://api.apifox.com");
  assert.deepEqual(config.helperProperties, { enabled: true, enumFieldDoc: false });
});

test("buildCliConfig: 数组字段拷贝,改返回值不污染 settings", () => {
  const source = settings({ include: ["**/*.java"] });
  const config = buildCliConfig(source);
  (config.include as string[]).push("mutated");
  assert.deepEqual(source.include, ["**/*.java"]);
});

test("detectCliConfigDrift: 文件缺失字段与值不一致都计为漂移", () => {
  const expected = buildCliConfig(
    settings({ projectId: 1, include: ["**/*.java"], helperProperties: false })
  );
  const drift = detectCliConfigDrift(expected, {
    apiBaseUrl: "https://self-hosted.example",
    include: ["**/*.java"],
    helperProperties: { enabled: true, enumFieldDoc: false },
    token: "forbidden",
  });
  const keys = drift.map((item) => item.key);
  assert.ok(keys.includes("apiBaseUrl"));
  assert.ok(keys.includes("helperProperties.enabled"));
  assert.ok(keys.includes("projectId"), "文件缺失该字段也算漂移");
  assert.ok(!keys.includes("include"), "值一致不报漂移");
  const apiBase = drift.find((item) => item.key === "apiBaseUrl");
  assert.equal(apiBase?.file, "https://self-hosted.example");
  assert.equal(apiBase?.extension, "https://api.apifox.com");
  // 文件里的额外字段(如 token)不在期望配置内,不纳入漂移清单
  assert.ok(!drift.some((item) => item.key === "token"));
});

test("detectCliConfigDrift: 完全一致返回空数组;数组顺序不同算漂移", () => {
  const expected = buildCliConfig(settings({ exclude: ["a/**", "b/**"] }));
  assert.deepEqual(detectCliConfigDrift(expected, JSON.parse(JSON.stringify(expected))), []);
  const reordered = JSON.parse(JSON.stringify(expected)) as Record<string, unknown>;
  reordered.exclude = ["b/**", "a/**"];
  const drift = detectCliConfigDrift(expected, reordered);
  assert.equal(drift.length, 1);
  assert.equal(drift[0].key, "exclude");
});

test("readCliConfigFile: 缺失/非法 JSON/非对象/正常四种状态", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-config-"));
  try {
    const target = path.join(root, ".api2apifox.json");
    assert.equal(readCliConfigFile(target).kind, "missing");

    fs.writeFileSync(target, "{ not json");
    assert.equal(readCliConfigFile(target).kind, "invalid");

    fs.writeFileSync(target, "[1,2]");
    const nonObject = readCliConfigFile(target);
    assert.equal(nonObject.kind, "invalid");

    fs.writeFileSync(target, JSON.stringify({ projectId: 7 }));
    const ok = readCliConfigFile(target);
    assert.equal(ok.kind, "ok");
    assert.equal((ok as { config: Record<string, unknown> }).config.projectId, 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeCliConfig: 写入后与期望配置零漂移,且不包含 token", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-config-"));
  try {
    const target = path.join(root, ".api2apifox.json");
    const expected = buildCliConfig(settings({ projectId: 9 }), "T");
    await writeCliConfig(target, expected);
    const raw = fs.readFileSync(target, "utf8");
    assert.ok(raw.endsWith("\n"));
    const status = readCliConfigFile(target);
    assert.equal(status.kind, "ok");
    const file = (status as { config: Record<string, unknown> }).config;
    assert.deepEqual(detectCliConfigDrift(expected, file), []);
    assert.ok(!("token" in file));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeCliConfig: 覆盖已存在文件(显式覆盖语义)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-config-"));
  try {
    const target = path.join(root, ".api2apifox.json");
    fs.writeFileSync(target, JSON.stringify({ projectId: 1, include: ["old/**"] }));
    const expected = buildCliConfig(settings({ projectId: 2, include: ["new/**"] }));
    await writeCliConfig(target, expected);
    const file = (readCliConfigFile(target) as { config: Record<string, unknown> }).config;
    assert.equal(file.projectId, 2);
    assert.deepEqual(file.include, ["new/**"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("导出的每个配置键都在随包 schema 中声明(additionalProperties:false 下漏键会让编辑器标红)", () => {
  const schemaPath = path.resolve(__dirname, "../../packages/cli/schema/config.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
    additionalProperties?: boolean;
    properties?: Record<string, unknown>;
  };
  assert.equal(schema.additionalProperties, false, "schema 应保持 additionalProperties:false");
  const declared = new Set(Object.keys(schema.properties ?? {}));
  const emitted = Object.keys(buildCliConfig(settings({ projectId: 1, schemaFolderId: 2, rootFolderName: "r", openapiInfoVersion: "1.0.0" }), "T"));
  for (const key of emitted) {
    assert.ok(declared.has(key), `导出键 ${key} 未在 config.schema.json 中声明`);
  }
});
