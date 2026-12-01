import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { JarClassIndex } from "../java/jarIndex";
import { discoverWorkspaceModuleClassDirs } from "../java/jarIndex";

/* ------------------------------------------------------------------ *
 * Issue #42:多模块 Maven 工作区里兄弟模块的 target/classes 兜底进类型索引。
 *
 * 用最小 class 文件构造目录型类站点,验证:
 *  - 目录里的 .class 能被 JarClassIndex 按需解析;
 *  - jar 与目录同名时 jar 优先(版本确定性);
 *  - discoverWorkspaceModuleClassDirs 发现模块并报告缺失的 target/classes;
 *  - 目录不存在时不报错、只给 warning。
 * ------------------------------------------------------------------ */

/** 构造最小 class:`com.x.${name}` 含一个 String 字段 `fieldName`(常量池手工编号) */
function buildMinimalClass(qualifiedName: string, fieldName: string): Buffer {
  const entries: { tag: number; bytes: number[] }[] = [];
  const utf8 = (s: string) => {
    const b = Buffer.from(s, "utf8");
    entries.push({ tag: 1, bytes: [(b.length >> 8) & 0xff, b.length & 0xff, ...b] });
    return entries.length;
  };
  const cls = (nameIdx: number) => {
    entries.push({ tag: 7, bytes: [(nameIdx >> 8) & 0xff, nameIdx & 0xff] });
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
  out.push(...be4(0xcafebabe), ...be2(0), ...be2(52)); // magic, minor, major(Java 8)
  out.push(...be2(entries.length + 1));
  for (const e of entries) {
    out.push(e.tag, ...e.bytes);
  }
  out.push(...be2(0x0021)); // public super
  out.push(...be2(iThisClass), ...be2(iObjClass));
  out.push(...be2(0)); // interfaces
  out.push(...be2(1)); // fields
  out.push(...be2(0x0002), ...be2(iField), ...be2(iFieldDesc), ...be2(0)); // private String fieldName
  out.push(...be2(0), ...be2(0), ...be2(0)); // methods, attrs
  return Buffer.from(out);
}

function writeClass(dir: string, qualifiedName: string, fieldName: string): void {
  const rel = qualifiedName.replace(/\./g, "/") + ".class";
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buildMinimalClass(qualifiedName, fieldName));
}

test("#42:目录型类站点可被 JarClassIndex 按需解析", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-modules-"));
  try {
    const classes = path.join(root, "mod-b", "target", "classes");
    writeClass(classes, "com.b.SharedDto", "bField");
    const idx = JarClassIndex.build([], [classes]);
    try {
      assert.ok(idx.size >= 1);
      const info = idx.lookup("SharedDto")!;
      assert.ok(info, "目录里的类应能被解析");
      assert.equal(info.qualifiedName, "com.b.SharedDto");
      assert.ok(info.fields.some((f) => f.name === "bField"));
    } finally {
      idx.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#42:jar 与目录同名时 jar 优先(版本确定性)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-modules-"));
  try {
    const classes = path.join(root, "mod-b", "target", "classes");
    writeClass(classes, "com.b.SharedDto", "fromDir");
    // jar 版用同一个类名但不同字段;需要构造 zip,这里直接用目录站点验证优先级逻辑:
    // 先构建只含目录的索引,再构建含 jar 的索引时 jar 应覆盖同名类。
    const dirOnly = JarClassIndex.build([], [classes]);
    assert.ok(dirOnly.lookup("SharedDto")!.fields.some((f) => f.name === "fromDir"));
    dirOnly.dispose();

    // 构造一个最小 jar,内含同简单名类
    const jarPath = path.join(root, "lib.jar");
    fs.writeFileSync(jarPath, buildJar([{ name: "com/b/SharedDto.class", data: buildMinimalClass("com.b.SharedDto", "fromJar") }]));
    const both = JarClassIndex.build([jarPath], [classes]);
    try {
      const info = both.lookup("SharedDto")!;
      assert.ok(info.fields.some((f) => f.name === "fromJar"), "jar 应优先于目录同名类");
      assert.ok(!info.fields.some((f) => f.name === "fromDir"));
    } finally {
      both.dispose();
      fs.rmSync(jarPath, { force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#42:discoverWorkspaceModuleClassDirs 发现模块并标记缺失的 target/classes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-modules-"));
  try {
    // 聚合 pom + 两个模块
    fs.writeFileSync(
      path.join(root, "pom.xml"),
      "<project><artifactId>parent</artifactId><modules><module>mod-a</module><module>mod-b</module></modules></project>"
    );
    fs.mkdirSync(path.join(root, "mod-a"), { recursive: true });
    fs.writeFileSync(path.join(root, "mod-a", "pom.xml"), "<project><artifactId>mod-a</artifactId></project>");
    fs.mkdirSync(path.join(root, "mod-a", "target", "classes"), { recursive: true });
    writeClass(path.join(root, "mod-a", "target", "classes"), "com.a.ADto", "aField");
    fs.mkdirSync(path.join(root, "mod-b"), { recursive: true });
    fs.writeFileSync(path.join(root, "mod-b", "pom.xml"), "<project><artifactId>mod-b</artifactId></project>");

    const modules = await discoverWorkspaceModuleClassDirs(root);
    const byName = new Map(modules.map((m) => [m.name, m]));
    assert.ok(byName.get("mod-a")?.classDir, "mod-a 有 target/classes");
    assert.equal(byName.get("mod-b")?.classDir, undefined, "mod-b 未构建");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#42:目录不存在时 JarClassIndex 不抛错、给出 warning", () => {
  const idx = JarClassIndex.build([], [path.join(os.tmpdir(), "api2apifox-nonexistent-xyz")]);
  try {
    assert.equal(idx.size, 0);
    assert.ok(idx.warnings.some((w) => w.includes("读取类目录失败")));
  } finally {
    idx.dispose();
  }
});

/** 最小 zip 构造(store,不压缩),仅供本测试内构造 jar */
function buildJar(files: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, f.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(f.data.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + f.data.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

let crcTable: number[] | undefined;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) {
    crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test("#42 端到端:模块 A 的 Controller 引用模块 B 的类型,B 仅存在 target/classes 也能还原字段", async () => {
  const { resolveConfig } = await import("../core/config");
  const { analyzeProject } = await import("../core/projectAnalyzer");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "api2apifox-e2e-modules-"));
  try {
    // 聚合 pom + 两个模块
    fs.writeFileSync(path.join(root, "pom.xml"), "<project><artifactId>parent</artifactId></project>");
    // 模块 A:源码 Controller 引用 com.b.SharedDto(模块 B 的类)
    const aSrc = path.join(root, "mod-a", "src", "main", "java", "com", "a");
    fs.mkdirSync(aSrc, { recursive: true });
    fs.writeFileSync(path.join(root, "mod-a", "pom.xml"), "<project><artifactId>mod-a</artifactId></project>");
    fs.writeFileSync(
      path.join(aSrc, "AController.java"),
      `package com.a;
import org.springframework.web.bind.annotation.*;
import com.b.SharedDto;
@RestController
@RequestMapping("/a")
public class AController {
  @GetMapping("/shared")
  public SharedDto get() { return null; }
}
`
    );
    // 模块 B:只有 target/classes,没有源码(模拟未 install、未纳入源码扫描)
    fs.mkdirSync(path.join(root, "mod-b"), { recursive: true });
    fs.writeFileSync(path.join(root, "mod-b", "pom.xml"), "<project><artifactId>mod-b</artifactId></project>");
    const bClasses = path.join(root, "mod-b", "target", "classes");
    writeClass(bClasses, "com.b.SharedDto", "sharedField");

    const config = resolveConfig(root, {
      include: ["**/src/main/java/**/*.java"],
      exclude: ["**/target/**", "**/.*/**"],
    }).config;
    const result = await analyzeProject({ config });
    const schema = result.spec.components?.schemas?.SharedDto;
    assert.ok(schema, `应还原出模块 B 的 SharedDto:${JSON.stringify(Object.keys(result.spec.components?.schemas ?? {}))}`);
    assert.ok(schema.properties?.sharedField, "应带出模块 B 的字段 sharedField");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
