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

/* ------------------------------------------------------------------ *
 * Q-11:纯 Gradle 项目且机器上没有 Maven 仓库(~/.m2)时,
 * Gradle 通道不能因为 repos.length === 0 被整体跳过。
 * 用临时 HOME 隔离本地 Maven 仓库,配置文件只给 build.gradle + 假 Gradle 缓存。
 * ------------------------------------------------------------------ */

/** 构造最小 class:含一个 String 字段 */
function buildClassWithField(qualifiedName: string, fieldName: string): Buffer {
  const entries: { tag: number; bytes: number[] }[] = [];
  const utf8 = (s: string) => {
    const b = Buffer.from(s, "utf8");
    entries.push({ tag: 1, bytes: [(b.length >> 8) & 0xff, b.length & 0xff, ...b] });
    return entries.length;
  };
  const cls = (idx: number) => {
    entries.push({ tag: 7, bytes: [(idx >> 8) & 0xff, idx & 0xff] });
    return entries.length;
  };
  const iThis = utf8(qualifiedName.replace(/\./g, "/"));
  const iThisClass = cls(iThis);
  const iObj = utf8("java/lang/Object");
  const iObjClass = cls(iObj);
  const iField = utf8(fieldName);
  const iFieldDesc = utf8("Ljava/lang/String;");
  const be2 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
  const be4 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const out: number[] = [];
  out.push(...be4(0xcafebabe), ...be2(0), ...be2(52));
  out.push(...be2(entries.length + 1));
  for (const e of entries) out.push(e.tag, ...e.bytes);
  out.push(...be2(0x0021), ...be2(iThisClass), ...be2(iObjClass), ...be2(0));
  out.push(...be2(1), ...be2(0x0002), ...be2(iField), ...be2(iFieldDesc), ...be2(0));
  out.push(...be2(0), ...be2(0));
  return Buffer.from(out);
}

/** 手拼 STORED zip(独立维护,与 jar 测试同构) */
function buildStoredZip(files: { name: string; data: Buffer }[]): Buffer {
  const u2 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const u4 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
  const parts: Buffer[] = [];
  const central: number[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const lfh = Buffer.from([
      ...u4(0x04034b50), ...u2(20), ...u2(0), ...u2(0), ...u2(0), ...u2(0), ...u4(0),
      ...u4(f.data.length), ...u4(f.data.length), ...u2(nameBuf.length), ...u2(0), ...nameBuf,
    ]);
    parts.push(lfh, f.data);
    central.push(
      ...u4(0x02014b50), ...u2(20), ...u2(20), ...u2(0), ...u2(0), ...u2(0), ...u2(0), ...u4(0),
      ...u4(f.data.length), ...u4(f.data.length), ...u2(nameBuf.length), ...u2(0), ...u2(0), ...u2(0), ...u2(0),
      ...u4(0), ...u4(offset), ...nameBuf
    );
    offset += lfh.length + f.data.length;
  }
  const cdBuf = Buffer.from(central);
  const eocd = Buffer.from([
    ...u4(0x06054b50), ...u2(0), ...u2(0), ...u2(files.length), ...u2(files.length),
    ...u4(cdBuf.length), ...u4(offset), ...u2(0),
  ]);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

test("#41/Q-11:没有 Maven 仓库时,Gradle 缓存依赖仍能解析出类型", async () => {
  const { resolveConfig } = await import("../core/config");
  const { analyzeProject } = await import("../core/projectAnalyzer");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-gradle-only-"));
  const fakeHome = path.join(root, "home");
  const gradleHome = path.join(root, "gradle-home");
  const previousHome = process.env.HOME;
  const previousGradleHome = process.env.GRADLE_USER_HOME;
  try {
    fs.mkdirSync(fakeHome, { recursive: true });
    // Controller 引用只存在于 Gradle 缓存 jar 里的 DTO
    const src = path.join(root, "src/main/java/com/a");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(
      path.join(src, "AController.java"),
      `package com.a;
import org.springframework.web.bind.annotation.*;
import com.g.LibDto;
@RestController
public class AController {
  @GetMapping("/lib") public LibDto get() { return null; }
}
`
    );
    fs.writeFileSync(
      path.join(root, "build.gradle"),
      `dependencies {\n  implementation "com.example:gradle-lib:1.0.0"\n}\n`
    );
    const cacheDir = path.join(gradleHome, "caches/modules-2/files-2.1/com/example/gradle-lib/1.0.0/hash");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, "gradle-lib-1.0.0.jar"),
      buildStoredZip([{ name: "com/g/LibDto.class", data: buildClassWithField("com.g.LibDto", "libField") }])
    );

    // 临时 HOME:让 discoverMavenRepos 找不到 ~/.m2 与 IDE 仓库
    process.env.HOME = fakeHome;
    process.env.GRADLE_USER_HOME = gradleHome;

    const config = resolveConfig(root, {
      include: ["**/src/main/java/**/*.java"],
      exclude: ["**/build/**", "**/.*/**"],
      dependencyRepos: [],
    }).config;
    const result = await analyzeProject({ config });
    const schema = result.spec.components?.schemas?.LibDto;
    assert.ok(
      schema,
      `没有 Maven 仓库时也必须走 Gradle 通道:${JSON.stringify(Object.keys(result.spec.components?.schemas ?? {}))}`
    );
    assert.ok(schema.properties?.libField, "应带出 Gradle 缓存 jar 里的字段 libField");
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousGradleHome === undefined) {
      delete process.env.GRADLE_USER_HOME;
    } else {
      process.env.GRADLE_USER_HOME = previousGradleHome;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
