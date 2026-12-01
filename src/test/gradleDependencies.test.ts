import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  defaultGradleCacheRoot,
  findJarsForGradleCoordinates,
  parseGradleDependencies,
} from "../java/jarIndex";

/* ------------------------------------------------------------------ *
 * Issue #41:Gradle 依赖解析。
 *  - build.gradle(.kts) 坐标提取(字符串 / map 形态;动态版本告警)
 *  - ~/.gradle/caches/modules-2/files-2.1 缓存定位(排除 -sources/-javadoc)
 * ------------------------------------------------------------------ */

test("#41:字符串坐标 implementation \"g:a:v\" 与 (\"g:a:v\") 都能提取", () => {
  const text = `
dependencies {
  implementation "com.example:core:1.2.3"
  api("com.example:api-lib:2.0.0")
  compileOnly 'org.projectlombok:lombok:1.18.30'
  runtimeOnly "com.example:runtime:0.9"
}
`;
  const { coords } = parseGradleDependencies(text);
  const byKey = new Map(coords.map((c) => [`${c.groupId}:${c.artifactId}`, c.version]));
  assert.equal(byKey.get("com.example:core"), "1.2.3");
  assert.equal(byKey.get("com.example:api-lib"), "2.0.0");
  assert.equal(byKey.get("org.projectlombok:lombok"), "1.18.30");
  assert.equal(byKey.get("com.example:runtime"), "0.9");
});

test("#41:map 形态 group/name/version 能提取", () => {
  const text = `
dependencies {
  implementation group: "com.example", name: "map-lib", version: "3.1.4"
  implementation group: 'com.example', name: 'map-nover'
}
`;
  const { coords } = parseGradleDependencies(text);
  const byKey = new Map(coords.map((c) => [`${c.groupId}:${c.artifactId}`, c.version]));
  assert.equal(byKey.get("com.example:map-lib"), "3.1.4");
  assert.equal(byKey.get("com.example:map-nover"), undefined, "无版本时 version 为 undefined");
});

test("#41:动态版本与变量拼接版本产生 warning,不静默丢", () => {
  const text = `
dependencies {
  implementation "com.example:dynamic:1.+"
  implementation "com.example:latest:latest.integration"
  implementation "com.example:var:\${libVersion}"
}
`;
  const { coords, warnings } = parseGradleDependencies(text);
  assert.equal(coords.length, 3);
  for (const c of coords) {
    assert.equal(c.version, undefined, `${c.artifactId} 的动态版本不应固化为显式版本`);
  }
  assert.ok(warnings.some((w) => w.includes("dynamic")), "动态版本应有告警: " + warnings.join("|"));
  assert.ok(warnings.some((w) => w.includes("latest")), "latest.integration 应有告警");
});

test("#41:非 g:a 形态声明告警", () => {
  const { warnings } = parseGradleDependencies(`dependencies { implementation "not-a-coordinate" }`);
  assert.ok(warnings.some((w) => w.includes("无法解析")), warnings.join("|"));
});

test("#41:Gradle 缓存定位 jar,排除 -sources/-javadoc,按显式版本命中", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-gradle-"));
  try {
    const cacheRoot = path.join(root, "caches", "modules-2", "files-2.1");
    const versionDir = path.join(cacheRoot, "com", "example", "core", "1.2.3", "abcdef123");
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, "core-1.2.3.jar"), "jar");
    fs.writeFileSync(path.join(versionDir, "core-1.2.3-sources.jar"), "src");
    fs.writeFileSync(path.join(versionDir, "core-1.2.3-javadoc.jar"), "doc");

    const { jars, warnings } = await findJarsForGradleCoordinates(cacheRoot, [
      { groupId: "com.example", artifactId: "core", version: "1.2.3" },
    ]);
    assert.equal(warnings.length, 0);
    assert.equal(jars.length, 1);
    assert.ok(jars[0].endsWith("core-1.2.3.jar"));
    assert.ok(!jars[0].includes("-sources") && !jars[0].includes("-javadoc"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#41:声明版本不存在时回退缓存最新版本并告警", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-gradle-"));
  try {
    const cacheRoot = path.join(root, "caches", "modules-2", "files-2.1");
    for (const [version, hash] of [["1.0.0", "h1"], ["1.2.0", "h2"]] as const) {
      const dir = path.join(cacheRoot, "com", "example", "lib", version, hash);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `lib-${version}.jar`), "jar");
    }
    const { jars, warnings } = await findJarsForGradleCoordinates(cacheRoot, [
      { groupId: "com.example", artifactId: "lib", version: "9.9.9" },
    ]);
    assert.equal(jars.length, 1);
    assert.ok(jars[0].endsWith("lib-1.2.0.jar"), "应回退到缓存中最新版本");
    assert.ok(warnings.some((w) => w.includes("9.9.9")), "应告警声明版本缺失: " + warnings.join("|"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#41:缓存根不存在时返回空,不抛错", async () => {
  const { jars, warnings } = await findJarsForGradleCoordinates(path.join(os.tmpdir(), "api2apifox-nope-gradle"), [
    { groupId: "com.example", artifactId: "x", version: "1.0" },
  ]);
  assert.deepEqual(jars, []);
  assert.deepEqual(warnings, []);
});

test("#41:defaultGradleCacheRoot 尊重 GRADLE_USER_HOME", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-gradle-home-"));
  try {
    const cacheRoot = path.join(root, "caches", "modules-2", "files-2.1");
    fs.mkdirSync(cacheRoot, { recursive: true });
    assert.equal(defaultGradleCacheRoot({ GRADLE_USER_HOME: root }), cacheRoot);
    // 目录不存在时返回 undefined
    assert.equal(defaultGradleCacheRoot({ GRADLE_USER_HOME: path.join(root, "absent") }), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
