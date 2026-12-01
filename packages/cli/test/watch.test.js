/**
 * Issue #51：api2apifox watch —— 监听 Java 源码变更，防抖后自动重新 export / sync。
 *
 * 单测覆盖：
 *  - 作用域判定（include/exclude 口径与 scan 一致）；
 *  - 防抖合并多次保存为一轮；
 *  - 单轮失败不退出、继续监听；
 *  - maxRuns 正常结束 + 统计正确。
 * 集成覆盖（真实子进程）：
 *  - 修改 Controller 后自动 export 出更新后的 OpenAPI；
 *  - 删除接口后对应 path 从导出中消失。
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const CLI = path.join(__dirname, "..", "dist", "cli.js");
const WATCH = require("../dist/cli.js");

test("#51 matchesWatchScope:include/exclude 与 .java 后缀口径", () => {
  const { matchesWatchScope } = WATCH;
  const root = "/proj";
  const include = ["**/src/main/java/**/*.java"];
  const exclude = ["**/target/**", "**/src/test/**"];
  assert.equal(matchesWatchScope(`${root}/mod/src/main/java/com/x/C.java`, include, exclude, root), true);
  assert.equal(matchesWatchScope(`${root}/mod/src/test/java/com/x/C.java`, include, exclude, root), false);
  assert.equal(matchesWatchScope(`${root}/mod/target/classes/C.java`, include, exclude, root), false);
  assert.equal(matchesWatchScope(`${root}/mod/src/main/java/com/x/notes.txt`, include, exclude, root), false);
});

test("#51 matchesWatchScope:与 scan 同一 matcher(花括号/extglob/反斜杠/dot)", () => {
  const { matchesWatchScope } = WATCH;
  const root = "/proj";
  // 花括号:scan 支持 {src,test},watch 的手写正则曾把它当字面量(Q-10)
  assert.equal(matchesWatchScope(`${root}/src/main/java/C.java`, ["{src,test}/**/*.java"], [], root), true);
  assert.equal(matchesWatchScope(`${root}/docs/C.java`, ["{src,test}/**/*.java"], [], root), false);
  // extglob
  assert.equal(matchesWatchScope(`${root}/mod/src/main/java/C.java`, ["**/@(main|test)/**/*.java"], [], root), true);
  // exclude 里的花括号
  assert.equal(matchesWatchScope(`${root}/mod/target/classes/C.java`, [], ["**/{target,build}/**"], root), false);
  // Windows 反斜杠写法:未命中时按正斜杠重试(与 scan 的兜底一致)
  assert.equal(matchesWatchScope(`${root}/src/main/java/C.java`, ["src\\main\\java\\**\\*.java"], [], root), true);
  // dot:true 与 scan 一致:隐藏目录里的 .java 同样属于 include 口径
  assert.equal(matchesWatchScope(`${root}/.hidden/C.java`, ["**/*.java"], [], root), true);
});

test("#51 runWatch:防抖合并多次变更为一轮", async () => {
  const { runWatch } = WATCH;
  let onChange;
  const runs = [];
  // 注意:不能先 await runWatch —— 它会阻塞到 maxRuns/信号才返回,先 await 会死锁。
  const p = runWatch(
    {
      projectRoot: "/proj",
      debounceMs: 50,
      maxRuns: 1,
      include: ["**/*.java"],
      exclude: [],
      run: async (changed) => {
        runs.push(changed.length);
        return { ok: true, summary: "ok" };
      },
      log: () => undefined,
    },
    {
      watch: (cb) => {
        onChange = cb;
        return { close: () => undefined };
      },
    }
  );
  // 三连击应合并为一次 run
  onChange(["/proj/A.java"]);
  onChange(["/proj/B.java"]);
  onChange(["/proj/A.java"]);
  assert.deepEqual(await p, {
    runs: 1,
    okRuns: 1,
    failedRuns: 0,
    changedFiles: 2,
    stopped: "max-runs",
  });
  assert.deepEqual(runs, [2], "防抖后应只跑一轮、变更文件去重为 2");
});

test("#51 runWatch:单轮失败不退出,继续监听", async () => {
  const { runWatch } = WATCH;
  let onChange;
  let calls = 0;
  const logs = [];
  const p = runWatch(
    {
      projectRoot: "/proj",
      debounceMs: 20,
      maxRuns: 2,
      include: ["**/*.java"],
      exclude: [],
      run: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("解析炸了");
        }
        return { ok: true, summary: "ok" };
      },
      log: (l) => logs.push(l),
    },
    { watch: (cb) => ((onChange = cb), { close: () => undefined }) }
  );
  onChange(["/proj/A.java"]);
  await waitFor(() => calls >= 1, 2000);
  onChange(["/proj/B.java"]);
  const result = await p;
  assert.equal(result.runs, 2);
  assert.equal(result.failedRuns, 1, "首轮失败应计入 failedRuns");
  assert.equal(result.okRuns, 1);
  assert.ok(logs.some((l) => l.includes("继续监听")), logs.join("|"));
});

test("#51 watch 集成:修改 Controller 后自动 export;删除接口后 path 消失", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-watch-"));
  const pkg = path.join(dir, "src/main/java/com/x");
  fs.mkdirSync(pkg, { recursive: true });
  const ctl = path.join(pkg, "C.java");
  const writeCtl = (extra) => {
    fs.writeFileSync(
      ctl,
      `package com.x;
import org.springframework.web.bind.annotation.*;
@RestController
public class C {
  @GetMapping("/a") public String a() { return ""; }
  ${extra}
}
`
    );
  };
  const out = path.join(dir, "out.json");
  writeCtl("");
  try {
    const child = spawn(
      process.execPath,
      [CLI, "watch", "--project", dir, "--watch-max-runs", "2", "--watch-debounce", "100", "--output", out, "--force"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const exited = new Promise((resolve) => child.on("close", resolve));

    // 等监听真正起来(启动日志)再改文件,避免事件早于 fs.watch 注册被丢掉
    await withStderr(waitFor(() => stderr.includes("监听") && stderr, 5000), () => stderr);
    // 第 1 轮:新增 /b
    writeCtl('@GetMapping("/b") public String b() { return ""; }');
    await withStderr(waitFor(() => stderr.includes("第 1 轮完成") && stderr, 15000), () => stderr);
    const afterAdd = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.ok(afterAdd.paths["/a"], "原有接口仍在");
    assert.ok(afterAdd.paths["/b"], "新增接口应出现在导出中");
    // 第 2 轮:删掉 /b,导出应只剩 /a
    writeCtl("");
    const code = await Promise.race([exited, sleep(15000).then(() => "timeout")]);
    if (code === "timeout") {
      child.kill("SIGKILL");
      throw new Error(`watch 超时未退出。stderr:\n${stderr}`);
    }
    assert.equal(code, 0, stderr);
    const spec = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.ok(spec.paths["/a"], "原有接口仍在");
    assert.equal(spec.paths["/b"], undefined, "删除的接口应从导出中消失");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#51 watch --command sync 未带 --yes 拒绝启动(每轮自动写入必须显式确认)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-watch-gate-"));
  try {
    const child = spawn(
      process.execPath,
      [CLI, "watch", "--project", dir, "--command", "sync", "--project-id", "1", "--token", "x"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 2, stderr);
    assert.match(stderr, /--yes/, `应提示显式 --yes：${stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#51 watch --command 只接受 export/sync", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-watch-gate-"));
  try {
    const child = spawn(process.execPath, [CLI, "watch", "--project", dir, "--command", "scan"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 2, stderr);
    assert.match(stderr, /export 或 sync/, `应提示只支持 export/sync：${stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 等待超时后把子进程 stderr 带进错误信息,否则 CI 上只剩一句「waitFor 超时」 */
async function withStderr(promise, getStderr) {
  try {
    return await promise;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n子进程 stderr:\n${getStderr()}`);
  }
}

async function waitFor(predicate, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await sleep(10);
  }
  throw new Error("waitFor 超时");
}
