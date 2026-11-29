import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  AUTO_SYNC_DEBOUNCE_MS,
  AutoSyncOutcome,
  AutoSyncRunResult,
  createAutoSyncController,
  normalizeAutoSyncMode,
  SavedDocumentInfo,
} from "../core/autoSync";

/** 手动可控的定时器:避免测试真的等 800ms */
function manualTimers() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer: ReturnType<typeof setTimeout>) => {
      timers.delete(timer as unknown as number);
    },
    /** 触发所有到期定时器(不 await:同步本身由 flush 决定) */
    fire() {
      const pending = [...timers.values()];
      timers.clear();
      for (const t of pending) {
        t.fn();
      }
      return pending.length;
    },
    get count() {
      return timers.size;
    },
  };
}

function javaDoc(fsPath: string, content: string): SavedDocumentInfo {
  return { fsPath, languageId: "java", content };
}

function harness(overrides: {
  mode?: "off" | "file" | "checked";
  busy?: boolean;
  inScope?: boolean;
  fileResult?: AutoSyncRunResult;
  checkedResult?: AutoSyncRunResult;
  fileThrows?: Error;
} = {}) {
  const timers = manualTimers();
  const outcomes: AutoSyncOutcome[] = [];
  const fileCalls: string[] = [];
  let checkedCalls = 0;
  const state = {
    mode: overrides.mode ?? ("file" as "off" | "file" | "checked"),
    busy: overrides.busy ?? false,
    inScope: overrides.inScope ?? true,
  };
  const controller = createAutoSyncController({
    getMode: () => state.mode,
    isBusy: () => state.busy,
    isInScope: () => state.inScope,
    runFile: async (fsPath) => {
      fileCalls.push(fsPath);
      if (overrides.fileThrows) {
        throw overrides.fileThrows;
      }
      return overrides.fileResult ?? { ok: true, message: "同步完成" };
    },
    runChecked: async () => {
      checkedCalls += 1;
      return overrides.checkedResult ?? { ok: true, message: "同步完成" };
    },
    onOutcome: (outcome) => outcomes.push(outcome),
    debounceMs: AUTO_SYNC_DEBOUNCE_MS,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { controller, timers, outcomes, fileCalls, state, checkedCalls: () => checkedCalls };
}

/* ---------------- 配置取值 ---------------- */

test("autoSync:配置值归一,off/file/checked 之外的取值一律按 off", () => {
  assert.equal(normalizeAutoSyncMode("off"), "off");
  assert.equal(normalizeAutoSyncMode("file"), "file");
  assert.equal(normalizeAutoSyncMode("checked"), "checked");
  assert.equal(normalizeAutoSyncMode(" file "), "file");
  assert.equal(normalizeAutoSyncMode("CHECKED"), "off");
  assert.equal(normalizeAutoSyncMode("auto"), "off");
  assert.equal(normalizeAutoSyncMode(""), "off");
  assert.equal(normalizeAutoSyncMode(undefined), "off");
  assert.equal(normalizeAutoSyncMode(true), "off");
  assert.equal(normalizeAutoSyncMode(1), "off");
});

test("autoSync:package.json 暴露 apifoxHelper.autoSync(默认 off,候选 file/checked)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "..", "package.json"), "utf8"));
  const prop = pkg.contributes.configuration.properties["apifoxHelper.autoSync"];
  assert.ok(prop, "必须声明 apifoxHelper.autoSync 配置项");
  assert.equal(prop.type, "string");
  assert.equal(prop.default, "off");
  assert.deepEqual(prop.enum, ["off", "file", "checked"]);
  assert.equal(prop.enumDescriptions.length, 3, "每个候选值都要有说明");
});

test("autoSync:防抖窗口与接口树刷新一致(800ms)", () => {
  assert.equal(AUTO_SYNC_DEBOUNCE_MS, 800);
});

/* ---------------- 保存入口过滤 ---------------- */

test("autoSync:off 模式保存不排队、不触发同步", async () => {
  const h = harness({ mode: "off" });
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  assert.equal(h.controller.isPending(), false);
  assert.equal(h.timers.count, 0, "off 模式不应挂定时器");
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, []);
  assert.deepEqual(h.outcomes, []);
});

test("autoSync:非 Java 文件(含无语言 id)不触发", async () => {
  const h = harness();
  h.controller.notifySave({ fsPath: "/w/a.ts", languageId: "typescript", content: "x" });
  h.controller.notifySave({ fsPath: "/w/plain.txt", languageId: "plaintext", content: "x" });
  assert.equal(h.controller.isPending(), false);
  assert.equal(h.timers.count, 0);
});

test("autoSync:include/exclude 之外的文件(如 src/test 下)不触发", async () => {
  const h = harness({ inScope: false });
  h.controller.notifySave(javaDoc("/w/src/test/java/ATest.java", "class ATest {}"));
  assert.equal(h.controller.isPending(), false);
  assert.equal(h.timers.count, 0);
});

test("autoSync:同一文件内容未变时不重复同步,内容变化才再同步", async () => {
  const h = harness();
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  h.timers.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.fileCalls, ["/w/A.java"]);

  // 同一内容再保存(格式化后未改动/外部触发的保存):跳过
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  assert.equal(h.controller.isPending(), false, "内容指纹相同不应排队");
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, ["/w/A.java"]);

  h.controller.notifySave(javaDoc("/w/A.java", "class A { void x() {} }"));
  assert.equal(h.controller.isPending(), true);
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, ["/w/A.java", "/w/A.java"]);
});

test("autoSync:连续保存合并为最后一次,只同步最后保存的文件", async () => {
  const h = harness();
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  h.controller.notifySave(javaDoc("/w/B.java", "class B {}"));
  assert.equal(h.controller.pendingFile(), "/w/B.java");
  assert.equal(h.timers.count, 1, "多次保存只保留一个防抖定时器");
  h.timers.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.fileCalls, ["/w/B.java"]);
});

/* ---------------- 模式与范围 ---------------- */

test("autoSync:file 模式同步保存的文件,checked 模式同步勾选集合", async () => {
  const fileMode = harness({ mode: "file" });
  fileMode.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await fileMode.controller.flush();
  assert.deepEqual(fileMode.fileCalls, ["/w/A.java"]);
  assert.equal(fileMode.checkedCalls(), 0);

  const checkedMode = harness({ mode: "checked" });
  checkedMode.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await checkedMode.controller.flush();
  assert.deepEqual(checkedMode.fileCalls, []);
  assert.equal(checkedMode.checkedCalls(), 1);
  assert.equal(checkedMode.outcomes[0].scope, "checked");
});

/* ---------------- 忙时抑制 ---------------- */

test("autoSync:其他同步进行中时抑制本次,但保留待同步以便之后补上", async () => {
  const h = harness({ busy: true });
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, [], "忙时不应启动自动同步");
  assert.equal(h.controller.isPending(), true, "待同步必须保留");
  assert.equal(h.timers.count, 1, "忙时应重新挂定时器等待下一次机会");

  h.state.busy = false;
  h.timers.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.fileCalls, ["/w/A.java"], "忙结束后应补同步");
  assert.equal(h.controller.isPending(), false);
});

test("autoSync:cancelPending 丢弃待同步(配置切回 off 后不再补发)", async () => {
  const h = harness();
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  assert.equal(h.controller.isPending(), true);
  h.controller.cancelPending();
  assert.equal(h.controller.isPending(), false);
  assert.equal(h.timers.count, 0);
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, []);
});

test("autoSync:run 返回 retry(同步让位未真正执行)时保留待同步且不打扰用户", async () => {
  const h = harness({ fileResult: { ok: false, retry: true, message: "已有同步在进行,本次自动同步已跳过" } });
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, ["/w/A.java"]);
  assert.equal(h.controller.isPending(), true, "未真正执行必须放回队列");
  assert.deepEqual(h.outcomes, [], "让位不应产生状态栏/通知打扰");
});

/* ---------------- 结果归因 ---------------- */

test("autoSync:成功结果标记已同步并回报 done", async () => {
  const h = harness();
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].status, "done");
  assert.equal(h.outcomes[0].level, "info");
  assert.equal(h.outcomes[0].fsPath, "/w/A.java");
});

test("autoSync:部分导入失败(ok=true + warning)照常标记已同步但升级为 warning", async () => {
  const h = harness({
    fileResult: { ok: true, level: "warning", message: "当前文件自动同步有失败项:接口(失败 1)", detail: "⚠ 失败 1" },
  });
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.equal(h.outcomes[0].status, "done");
  assert.equal(h.outcomes[0].level, "warning");
  assert.equal(h.outcomes[0].detail, "⚠ 失败 1");

  // 已同步的内容再保存不重试(避免失败项在每次保存时反复重放)
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.equal(h.outcomes.length, 1);
});

test("autoSync:没有可同步内容(ok=false)不标记已同步,下次保存仍会尝试", async () => {
  const h = harness({ fileResult: { ok: false, message: "当前文件 A.java:未发现可同步的接口" } });
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.equal(h.outcomes[0].status, "empty");
  assert.equal(h.outcomes[0].message.includes("未发现可同步的接口"), true);

  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  assert.equal(h.controller.isPending(), true, "empty 结果不应被记为已同步");
});

test("autoSync:同步抛错记为 failed,不标记已同步,且不向外抛", async () => {
  const h = harness({ fileThrows: new Error("HTTP 500 导入失败") });
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  await h.controller.flush();
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0].status, "failed");
  assert.equal(h.outcomes[0].level, "warning");
  assert.match(h.outcomes[0].message, /HTTP 500/);

  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  assert.equal(h.controller.isPending(), true, "失败不应被记为已同步");
});

test("autoSync:执行期间又有新保存时补一次,最后一次保存不被吞掉", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timers = manualTimers();
  const calls: string[] = [];
  const outcomes: AutoSyncOutcome[] = [];
  const controller = createAutoSyncController({
    getMode: () => "file",
    isBusy: () => false,
    isInScope: () => true,
    runFile: async (fsPath) => {
      calls.push(fsPath);
      await gate;
      return { ok: true, message: "同步完成" };
    },
    runChecked: async () => ({ ok: true, message: "同步完成" }),
    onOutcome: (outcome) => outcomes.push(outcome),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  const first = controller.flush();
  controller.notifySave(javaDoc("/w/B.java", "class B {}"));
  assert.equal(controller.isPending(), true, "执行中的新保存必须排队");
  release();
  await first;
  assert.deepEqual(calls, ["/w/A.java"]);
  assert.equal(timers.count, 1, "执行完后应重新挂定时器补同步");
  timers.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["/w/A.java", "/w/B.java"]);
});

test("autoSync:dispose 后不再排队也不再执行", async () => {
  const h = harness();
  h.controller.notifySave(javaDoc("/w/A.java", "class A {}"));
  h.controller.dispose();
  assert.equal(h.controller.isPending(), false);
  assert.equal(h.timers.count, 0);
  await h.controller.flush();
  assert.deepEqual(h.fileCalls, []);
  h.controller.notifySave(javaDoc("/w/C.java", "class C {}"));
  assert.equal(h.controller.isPending(), false);
});
