/**
 * Issue #9：CLI 的本地同步基线与增量同步（真实子进程 + mock Apifox server）。
 *
 * 每个用例在 tmpdir 里复制 sample,保证基线文件读写互不影响;
 * 绝不访问 api.apifox.com:所有 baseUrl 都是 127.0.0.1:<随机端口>。
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const SAMPLE = path.join(__dirname, "..", "..", "..", "sample");
const BASELINE_FILENAME = ".api2apifox-sync-baseline.json";

async function startMock() {
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      captured.push({ method: req.method, url: req.url.split("?")[0], body: raw ? JSON.parse(raw) : undefined });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.includes("/export-openapi")) {
        res.end(JSON.stringify({ code: 0, data: { openapi: "3.0.1", paths: {}, components: {} } }));
        return;
      }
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

/** 复制 sample 到独立 tmpdir;基线文件读写不污染共享 fixture 也不受它影响 */
function copyProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cli-baseline-"));
  // 其他套件直接对共享 sample 做真实同步,会并行地在 sample 根落下基线文件;
  // cpSync 不过滤的话,那份「别的项目的基线」会被复制进本用例,workspace 分区凭空出现
  fs.cpSync(SAMPLE, dir, {
    recursive: true,
    filter: (src) => path.basename(src) !== BASELINE_FILENAME,
  });
  return dir;
}

function syncArgs(root, extra = []) {
  return ["sync", "--project", root, "--project-id", "4242", "--yes", "--no-report", "--format", "json", ...extra];
}

function jsonOf(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`stdout 不是合法 JSON(退出码 ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
}

function baselineOf(root) {
  const file = path.join(root, BASELINE_FILENAME);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

test("首次同步成功后写基线文件,按 projectId + scope 分区", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const result = await run(syncArgs(root), { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl });
    assert.equal(result.status, 0, result.stderr);
    const baseline = baselineOf(root);
    assert.ok(baseline, "真实同步成功后必须在项目根落基线文件");
    assert.equal(baseline.version, 1);
    const scope = baseline.projects?.["4242"]?.["workspace"];
    assert.ok(scope, "workspace scope 的基线分区必须存在");
    assert.ok(Object.keys(scope.operations).length > 20, "sample 的接口都应有基线记录");
    assert.ok(scope.syncedAt, "基线要记录同步时间");
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dry-run 输出四类差异清单:首次全为新增,二次同步后全为未变化", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const env = { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl };
    const first = await run(syncArgs(root, ["--dry-run"]), env);
    assert.equal(first.status, 0, first.stderr);
    const firstPayload = jsonOf(first);
    assert.equal(firstPayload.result.baseline.hasBaseline, false);
    assert.equal(firstPayload.result.baseline.added.length, firstPayload.result.scope.endpointCount);
    assert.equal(firstPayload.result.baseline.removed.length, 0);
    // 文本输出同样给出四类计数
    const firstText = await run(syncArgs(root, ["--dry-run"]).filter((a) => a !== "--format" && a !== "json"), env);
    assert.match(firstText.stdout, /基线差异/);
    assert.match(firstText.stdout, /新增: \d+ 个/);
    assert.match(firstText.stdout, /源码已删除/);

    // 真实同步一次落基线,再 dry-run:全部未变化
    const synced = await run(syncArgs(root), env);
    assert.equal(synced.status, 0, synced.stderr);
    const second = await run(syncArgs(root, ["--dry-run"]), env);
    const secondPayload = jsonOf(second);
    assert.equal(secondPayload.result.baseline.hasBaseline, true);
    assert.equal(secondPayload.result.baseline.unchanged.length, secondPayload.result.scope.endpointCount);
    assert.equal(secondPayload.result.baseline.added.length, 0);
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("源码删除接口后 dry-run 报「源码已删除」,默认不清理远端", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const env = { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl };
    const synced = await run(syncArgs(root), env);
    assert.equal(synced.status, 0, synced.stderr);
    // 删掉一个 Controller 文件,相当于这些接口在源码里消失
    const victim = path.join(root, "src/main/java/com/example/controller/UserDetailController.java");
    assert.ok(fs.existsSync(victim));
    fs.rmSync(victim);
    const dryRun = await run(syncArgs(root, ["--dry-run"]), env);
    const payload = jsonOf(dryRun);
    assert.ok(payload.result.baseline.removed.length > 0, "源码已删除的接口必须出现在 removed 清单");
    assert.match(payload.result.baseline.removed[0].path, /^\//);
    // 默认不删除:第二次真实同步的 options 仍是 deleteUnmatchedResources=false
    const imports = mock.captured.filter((c) => c.url.endsWith("/import-openapi"));
    assert.ok(imports.every((c) => c.body.options?.deleteUnmatchedResources === false));
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--incremental:导入包只含新增接口,未变化的不上传;零变化时不发请求", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const env = { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl };
    const synced = await run(syncArgs(root), env);
    assert.equal(synced.status, 0, synced.stderr);
    // 修改 UserController:加一个全新端点
    const controller = path.join(root, "src/main/java/com/example/controller/UserController.java");
    const source = fs.readFileSync(controller, "utf8");
    fs.writeFileSync(
      controller,
      source.replace(
        "public class UserController {",
        'public class UserController {\n    @GetMapping("/incremental-probe")\n    public ApiResult<String> probe() { return ApiResult.ok(null); }\n'
      ),
      "utf8"
    );
    mock.captured.length = 0;
    const inc = await run(syncArgs(root, ["--incremental"]), env);
    assert.equal(inc.status, 0, inc.stderr);
    const imports = mock.captured.filter((c) => c.url.endsWith("/import-openapi"));
    assert.equal(imports.length, 1, "有变更时应发一次导入");
    const input = JSON.parse(imports[0].body.input);
    assert.deepEqual(
      Object.keys(input.paths),
      ["/api/v1/users/incremental-probe"],
      `增量导入包只能含新增端点:${JSON.stringify(Object.keys(input.paths))}`
    );

    // 再一次 --incremental:相对基线零变化,不发请求
    const synced2 = await run(syncArgs(root), env);
    assert.equal(synced2.status, 0, synced2.stderr);
    mock.captured.length = 0;
    const inc2 = await run(syncArgs(root, ["--incremental"]), env);
    assert.equal(inc2.status, 0, inc2.stderr);
    assert.equal(
      mock.captured.filter((c) => c.url.endsWith("/import-openapi")).length,
      0,
      "零变化的增量同步不应发出导入请求"
    );
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--incremental 首次无基线时按全量处理;--no-incremental 与 --incremental 互斥", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const env = { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl };
    const inc = await run(syncArgs(root, ["--incremental"]), env);
    assert.equal(inc.status, 0, inc.stderr);
    const imports = mock.captured.filter((c) => c.url.endsWith("/import-openapi"));
    const input = JSON.parse(imports[0].body.input);
    assert.ok(Object.keys(input.paths).length >= 15, "无基线时 --incremental 必须退回全量导入包");

    // 参数错误在 json 模式下走 JSON 信封,文本断言改用不带 --format 的调用
    const textArgs = (extra) => ["sync", "--project", root, "--project-id", "4242", "--yes", "--no-report", ...extra];
    const conflict = await run(textArgs(["--incremental", "--no-incremental"]), env);
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /不能同时使用/);

    const wrongCommand = await run(
      ["scan", "--project", root, "--incremental"],
      env
    );
    assert.equal(wrongCommand.status, 2);
    assert.match(wrongCommand.stderr, /仅用于 sync/);
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("--incremental 与删除传播互斥:deleteUnmatchedResources 被忽略且导入 options 为 false", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const env = { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl };
    const synced = await run(syncArgs(root), env);
    assert.equal(synced.status, 0, synced.stderr);
    // 加一个新端点,确保增量非空
    const controller = path.join(root, "src/main/java/com/example/controller/UserController.java");
    const source = fs.readFileSync(controller, "utf8");
    fs.writeFileSync(
      controller,
      source.replace(
        "public class UserController {",
        'public class UserController {\n    @GetMapping("/incremental-probe")\n    public ApiResult<String> probe() { return ApiResult.ok(null); }\n'
      ),
      "utf8"
    );
    mock.captured.length = 0;
    const inc = await run(syncArgs(root, ["--incremental", "--delete-unmatched-resources"]), env);
    assert.equal(inc.status, 0, inc.stderr);
    const imports = mock.captured.filter((c) => c.url.endsWith("/import-openapi"));
    assert.equal(imports.length, 1);
    assert.equal(
      imports[0].body.options?.deleteUnmatchedResources,
      false,
      "增量导入包是子集,开删除会把未上传接口误删,必须强制关闭"
    );
    assert.equal(
      mock.captured.some((c) => c.url.includes("/export-openapi")),
      false,
      "删除被忽略后不应再白拉一次远端删除预览"
    );
    assert.match(inc.stderr, /删除传播/);
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scope 隔离:--file 同步不影响 workspace 基线;syncBaseline=false 不写基线", async () => {
  const root = copyProject();
  const mock = await startMock();
  try {
    const env = { API2APIFOX_TOKEN: "t", API2APIFOX_API_BASE_URL: mock.baseUrl };
    // 先做一次单文件同步
    const fileSync = await run(
      syncArgs(root, ["--file", "src/main/java/com/example/controller/UserController.java"]),
      env
    );
    assert.equal(fileSync.status, 0, fileSync.stderr);
    const baseline = baselineOf(root);
    assert.ok(baseline, "单文件同步也应落基线(自己的 scope 分区)");
    const scopes = Object.keys(baseline.projects?.["4242"] ?? {});
    assert.ok(scopes.some((k) => k.startsWith("file:")), `单文件同步应有独立 scope 分区:${scopes}`);
    assert.ok(!scopes.includes("workspace"), "单文件同步不得写 workspace 基线分区");
    // workspace dry-run 仍是首次同步(全部新增)
    const dryRun = await run(syncArgs(root, ["--dry-run"]), env);
    assert.equal(jsonOf(dryRun).result.baseline.hasBaseline, false);

    // syncBaseline=false:同步不落基线
    fs.writeFileSync(
      path.join(root, ".api2apifox.json"),
      JSON.stringify({ projectId: 4242, syncBaseline: false }),
      "utf8"
    );
    fs.rmSync(path.join(root, BASELINE_FILENAME), { force: true });
    const noBaseline = await run(syncArgs(root), env);
    assert.equal(noBaseline.status, 0, noBaseline.stderr);
    assert.equal(fs.existsSync(path.join(root, BASELINE_FILENAME)), false, "syncBaseline=false 时不得写基线文件");
    const dryRun2 = await run(syncArgs(root, ["--dry-run"]), env);
    assert.equal(jsonOf(dryRun2).result.baseline, undefined, "syncBaseline=false 时结果不含 baseline 字段");
  } finally {
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
