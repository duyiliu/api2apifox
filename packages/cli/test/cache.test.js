const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const SAMPLE = path.join(__dirname, "..", "..", "..", "sample");

function run(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: "",
  });
}

/** 复制样例工程到临时目录,避免在仓库样例上落缓存痕迹 */
function copySample(target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(SAMPLE, { withFileTypes: true })) {
    const src = path.join(SAMPLE, entry.name);
    const dst = path.join(target, entry.name);
    if (entry.isDirectory()) {
      fs.cpSync(src, dst, { recursive: true });
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

function listCacheFiles(dir) {
  const out = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

test("缓存:二次调用命中,scan 结果 JSON 完全一致(Issue #47 验收 1)", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-proj-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-store-"));
  copySample(project);
  const args = ["scan", "--project", project, "--cache-dir", cacheDir, "--format", "json"];
  const first = run(args);
  assert.equal(first.status, 0, first.stderr);
  const second = run(args);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout).result, JSON.parse(first.stdout).result, "缓存命中后结果必须逐字节一致");
  const files = listCacheFiles(cacheDir);
  assert.ok(files.length >= 21, `缓存应落盘至少 21 个文件,实际 ${files.length}`);
  assert.ok(files.every((f) => f.endsWith(".json.gz")), "缓存文件为 .json.gz");
});

test("缓存:修改一个源文件后结果跟随新内容(Issue #47 验收 2)", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-proj-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-store-"));
  copySample(project);
  const args = ["scan", "--project", project, "--cache-dir", cacheDir, "--format", "json"];
  const before = run(args);
  assert.equal(before.status, 0, before.stderr);
  // 修改一个 DTO:加一个字段;扫描结果里的 schema 必须更新
  const dto = path.join(project, "src/main/java/com/example/dto/UserVO.java");
  const original = fs.readFileSync(dto, "utf8");
  const marker = "private String cacheProbeField;";
  assert.ok(!original.includes(marker));
  fs.writeFileSync(dto, original.replace(/}\s*$/, `${marker}\n}\n`));
  const after = run(args);
  assert.equal(after.status, 0, after.stderr);
  const payload = JSON.parse(after.stdout);
  const spec = payload.result;
  assert.ok(spec.endpointCount >= 1);
  // 导出一份 spec 确认字段真的进去了(结果跟随修改,不是陈旧缓存)
  const out = path.join(project, "out.json");
  const exported = run(["export", "--project", project, "--cache-dir", cacheDir, "--output", out, "--force", "--format", "json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const specJson = JSON.parse(fs.readFileSync(out, "utf8"));
  const userVo = specJson.components?.schemas?.UserVO;
  assert.ok(userVo, "UserVO schema 存在");
  assert.ok(JSON.stringify(userVo).includes("cacheProbeField"), "修改的字段必须进入 schema(缓存没有返回陈旧结果)");
});

test("缓存:手工破坏缓存文件后运行正常且结果正确(Issue #47 验收 4)", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-proj-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-store-"));
  copySample(project);
  const args = ["scan", "--project", project, "--cache-dir", cacheDir, "--format", "json"];
  const first = run(args);
  assert.equal(first.status, 0, first.stderr);
  // 把全部缓存文件写成垃圾字节(手工破坏)
  for (const file of listCacheFiles(cacheDir)) {
    fs.writeFileSync(file, Buffer.from("corrupted-by-hand"));
  }
  const second = run(args);
  assert.equal(second.status, 0, `破坏缓存后必须照常工作:${second.stderr}`);
  assert.deepEqual(JSON.parse(second.stdout).result, JSON.parse(first.stdout).result, "破坏后结果必须与缓存正常时一致");
});

test("缓存:--no-cache 完全关闭(不落盘,结果一致)", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-proj-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-store-"));
  copySample(project);
  const withCache = run(["scan", "--project", project, "--cache-dir", cacheDir, "--format", "json"]);
  assert.equal(withCache.status, 0, withCache.stderr);
  // 清空后禁用缓存重跑:不应有任何缓存文件
  for (const file of listCacheFiles(cacheDir)) fs.unlinkSync(file);
  const noCache = run(["scan", "--project", project, "--cache-dir", cacheDir, "--no-cache", "--format", "json"]);
  assert.equal(noCache.status, 0, noCache.stderr);
  assert.deepEqual(JSON.parse(noCache.stdout).result, JSON.parse(withCache.stdout).result, "--no-cache 结果必须一致");
  assert.equal(listCacheFiles(cacheDir).length, 0, "--no-cache 不落任何缓存文件");
});

test("缓存:配置文件 cacheDir/cacheEnabled 生效(键在全链路可达)", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-proj-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-cache-store-"));
  copySample(project);
  fs.writeFileSync(
    path.join(project, ".api2apifox.json"),
    JSON.stringify({ cacheDir })
  );
  const result = run(["scan", "--project", project, "--format", "json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(listCacheFiles(cacheDir).length >= 21, "配置文件 cacheDir 必须生效");
  // cacheEnabled:false 时关闭
  for (const file of listCacheFiles(cacheDir)) fs.unlinkSync(file);
  fs.writeFileSync(
    path.join(project, ".api2apifox.json"),
    JSON.stringify({ cacheDir, cacheEnabled: false })
  );
  const disabled = run(["scan", "--project", project, "--format", "json"]);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(listCacheFiles(cacheDir).length, 0, "cacheEnabled:false 不落缓存");
});
