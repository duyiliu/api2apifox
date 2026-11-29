import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ConfigError, resolveConfig } from "../core/config";

/**
 * Issue #20 配置键 deleteUnmatchedResources。
 * 默认必须是 false：它是破坏性开关，任何「配置缺失就删除」的路径都是事故。
 */

function temporaryProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-delete-"));
}

function writeConfig(root: string, value: unknown): void {
  fs.writeFileSync(path.join(root, ".api2apifox.json"), JSON.stringify({ deleteUnmatchedResources: value }));
}

test("deleteUnmatchedResources 默认 false（只增改不删除）", () => {
  const root = temporaryProject();
  const resolved = resolveConfig(root, {}, {});
  assert.equal(resolved.config.deleteUnmatchedResources, false);
  assert.equal(resolved.sources.deleteUnmatchedResources, "default");
});

test("配置文件 deleteUnmatchedResources=true 生效并标记来源", () => {
  const root = temporaryProject();
  writeConfig(root, true);
  const resolved = resolveConfig(root, {}, {});
  assert.equal(resolved.config.deleteUnmatchedResources, true);
  assert.match(resolved.sources.deleteUnmatchedResources, /^file:/);
});

test("配置文件 deleteUnmatchedResources=false 可以显式关掉（即使将来默认值变化）", () => {
  const root = temporaryProject();
  writeConfig(root, false);
  const resolved = resolveConfig(root, {}, {});
  assert.equal(resolved.config.deleteUnmatchedResources, false);
  assert.match(resolved.sources.deleteUnmatchedResources, /^file:/);
});

test("非布尔值的 deleteUnmatchedResources 被拒绝（不能靠真值转换静默开启删除）", () => {
  for (const bad of ["true", 1, null, [], {}]) {
    const root = temporaryProject();
    writeConfig(root, bad);
    assert.throws(
      () => resolveConfig(root, {}, {}),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, `${JSON.stringify(bad)} 应当抛 ConfigError`);
        assert.match(error.message, /deleteUnmatchedResources 必须是布尔值/);
        return true;
      }
    );
  }
});

test("CLI overrides 覆盖配置文件，来源标记为 cli", () => {
  const root = temporaryProject();
  writeConfig(root, true);
  const resolved = resolveConfig(root, { deleteUnmatchedResources: false }, {});
  assert.equal(resolved.config.deleteUnmatchedResources, false);
  assert.equal(resolved.sources.deleteUnmatchedResources, "cli");
});

test("deleteUnmatchedResources 在已知键白名单内（不会报「未知配置字段」）", () => {
  const root = temporaryProject();
  writeConfig(root, true);
  const resolved = resolveConfig(root, {}, {});
  assert.equal(
    resolved.diagnostics.some((item) => item.code === "CONFIG_INVALID" && /未知配置字段/.test(item.message)),
    false
  );
});
