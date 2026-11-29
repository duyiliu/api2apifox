import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SCAN_EXCLUDE,
  DEFAULT_SCAN_INCLUDE,
  isAtLeastDefaultScanScope,
  resolveDeletionScope,
} from "../core/deletionScope";

/**
 * Issue #20 范围守卫：删除传播只在「整个工作区 + 默认扫描范围」时生效。
 *
 * 这一层是纯函数，覆盖 CLI 与扩展共用的判定：--include/--exclude（或
 * apifoxHelper.include/exclude）收窄扫描时，服务端按「项目里没有匹配」删除，
 * 会把范围外仍存在的接口一起清掉。
 */

test("默认扫描范围 + 整个工作区 + 请求删除 → 允许删除，且不给说明", () => {
  const result = resolveDeletionScope({
    requested: true,
    scopeType: "workspace",
    include: DEFAULT_SCAN_INCLUDE,
    exclude: DEFAULT_SCAN_EXCLUDE,
  });
  assert.equal(result.enabled, true);
  assert.equal(result.notice, undefined);
});

test("未显式传 include/exclude 视同默认范围，仍允许删除", () => {
  const result = resolveDeletionScope({ requested: true, scopeType: "workspace" });
  assert.equal(result.enabled, true);
  assert.equal(result.notice, undefined);
});

test("未请求删除时一律关闭，也不打扰用户", () => {
  for (const scopeType of ["workspace", "file", "endpoint", "selection"] as const) {
    const result = resolveDeletionScope({ requested: false, scopeType });
    assert.equal(result.enabled, false, scopeType);
    assert.equal(result.notice, undefined, scopeType);
  }
});

test("子集同步即使扫描范围是默认值也不允许删除，并说明范围", () => {
  for (const scopeType of ["file", "endpoint", "selection"] as const) {
    const result = resolveDeletionScope({
      requested: true,
      scopeType,
      include: DEFAULT_SCAN_INCLUDE,
      exclude: DEFAULT_SCAN_EXCLUDE,
    });
    assert.equal(result.enabled, false, scopeType);
    assert.match(result.notice!, /整个工作区/);
    assert.match(result.notice!, new RegExp(scopeType));
  }
});

test("扫描范围被 include 收窄时不允许删除：整个工作区命令也只覆盖了部分源码", () => {
  const result = resolveDeletionScope({
    requested: true,
    scopeType: "workspace",
    include: ["**/OrderController.java"],
    exclude: DEFAULT_SCAN_EXCLUDE,
  });
  assert.equal(result.enabled, false);
  assert.match(result.notice!, /include\/exclude/);
  assert.match(result.notice!, /已自动关闭删除/);
});

test("扫描范围被 exclude 收窄时不允许删除", () => {
  const result = resolveDeletionScope({
    requested: true,
    scopeType: "workspace",
    include: DEFAULT_SCAN_INCLUDE,
    exclude: [...DEFAULT_SCAN_EXCLUDE, "**/UserController.java"],
  });
  assert.equal(result.enabled, false);
  assert.match(result.notice!, /include\/exclude/);
});

test("只改书写顺序/分隔符不算收窄（避免误伤等价配置）", () => {
  assert.equal(isAtLeastDefaultScanScope(DEFAULT_SCAN_INCLUDE, [...DEFAULT_SCAN_EXCLUDE].reverse()), true);
  assert.equal(isAtLeastDefaultScanScope(["  **/src/main/java/**/*.java  "], undefined), true);
  assert.equal(isAtLeastDefaultScanScope(undefined, undefined), true);
  assert.equal(isAtLeastDefaultScanScope([...DEFAULT_SCAN_INCLUDE, "**/*.java"], undefined), true);
});

test("放宽排除（少排除一些）不算收窄，因为只会扫到更多文件", () => {
  assert.equal(isAtLeastDefaultScanScope(undefined, ["**/target/**"]), true);
  assert.equal(isAtLeastDefaultScanScope(undefined, []), true);
});

test("空 include（配置校验会拒绝）与无关 include 都视为收窄", () => {
  assert.equal(isAtLeastDefaultScanScope([], undefined), false);
  assert.equal(isAtLeastDefaultScanScope(["**/*.kt"], undefined), false);
});

test("额外排除（默认会扫到、这次不扫）视为收窄", () => {
  assert.equal(isAtLeastDefaultScanScope(undefined, [...DEFAULT_SCAN_EXCLUDE, "**/acme/legacy/**"]), false);
});
