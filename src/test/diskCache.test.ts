import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { test } from "node:test";
import { CST_SCHEMA_VERSION, DiskParseCache, DiskJarCache, defaultCacheRoot, jarFingerprint, resolveCacheDir } from "../core/diskCache";
import { JarClassIndex, JarDiskCache } from "../java/jarIndex";
import { parseJava } from "../java/typeIndex";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/* ---------------- DiskParseCache ---------------- */

test("diskCache:缓存根按项目根隔离且 cacheDir 相对项目根解析(Issue #47)", () => {
  const root = "/tmp/some-project";
  const a = defaultCacheRoot(root);
  const b = defaultCacheRoot("/tmp/other-project");
  assert.notEqual(a, b, "不同项目根必须隔离");
  assert.ok(a.includes("api2apifox-cache"));
  assert.equal(resolveCacheDir(root, "cache-out"), path.resolve(root, "cache-out"));
  assert.equal(resolveCacheDir(root, "/abs/cache"), "/abs/cache");
  assert.equal(resolveCacheDir(root), defaultCacheRoot(root));
});

test("diskCache:源码解析缓存写入后可还原,结果与 parseJava 等价", () => {
  const dir = tempDir("api2apifox-parse-cache-");
  const cache = new DiskParseCache(dir);
  const src = 'package x; public class Demo { String name = "a"; }';
  const parsed = parseJava("/proj/Demo.java", src);
  assert.ok(!parsed.parseError);
  assert.equal(cache.get("/proj/Demo.java", src), undefined, "首次必然未命中");
  cache.set("/proj/Demo.java", src, parsed);
  const restored = cache.get("/proj/Demo.java", src);
  assert.ok(restored, "写入后命中");
  assert.equal(restored!.source, src);
  // 内容即键:改了内容必然换键,不存在陈旧命中
  assert.equal(cache.get("/proj/Demo.java", `${src} `), undefined);
});

test("diskCache:解析失败也缓存(负缓存),还原后 parseError 一致", () => {
  const dir = tempDir("api2apifox-parse-cache-");
  const cache = new DiskParseCache(dir);
  const src = "public class Broken { void broken( { }";
  const parsed = parseJava("/proj/Broken.java", src);
  assert.ok(parsed.parseError);
  cache.set("/proj/Broken.java", src, parsed);
  const restored = cache.get("/proj/Broken.java", src);
  assert.ok(restored?.parseError, "失败记录还原后仍带 parseError");
  assert.equal(restored!.parseError, parsed.parseError);
});

test("diskCache:手工破坏缓存文件后按未命中处理并静默删除文件", () => {
  const dir = tempDir("api2apifox-parse-cache-");
  const cache = new DiskParseCache(dir);
  const src = "class A {}";
  cache.set("/proj/A.java", src, parseJava("/proj/A.java", src));
  const parseDir = path.join(dir, `parse-v${CST_SCHEMA_VERSION}`);
  const files = fs.readdirSync(parseDir).filter((f) => f.endsWith(".json.gz"));
  assert.equal(files.length, 1);
  // 手工破坏:写入随机字节(非 gzip)
  fs.writeFileSync(path.join(parseDir, files[0]), Buffer.from("corrupted-by-hand"));
  assert.equal(cache.get("/proj/A.java", src), undefined, "破坏的缓存必须按未命中处理");
  assert.equal(fs.existsSync(path.join(parseDir, files[0])), false, "损坏文件应被静默删除重建机会");
  // 破坏后重算再写:下一轮又能命中
  cache.set("/proj/A.java", src, parseJava("/proj/A.java", src));
  assert.ok(cache.get("/proj/A.java", src), "重建后命中");
});

test("diskCache:缓存文件是 gzip(JSON)且读取容忍 gzip 层完好但版本不符", () => {
  const dir = tempDir("api2apifox-parse-cache-");
  const cache = new DiskParseCache(dir);
  const src = "class B {}";
  cache.set("/proj/B.java", src, parseJava("/proj/B.java", src));
  const parseDir = path.join(dir, `parse-v${CST_SCHEMA_VERSION}`);
  const file = path.join(parseDir, fs.readdirSync(parseDir)[0]);
  // gzip 完好但 JSON 里版本号改成未来版本 → 未命中,且不得抛错
  const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
  payload.v = "999";
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8")));
  assert.equal(cache.get("/proj/B.java", src), undefined);
});

/* ---------------- jar 缓存(经真实 JarClassIndex 集成) ---------------- */

/** 构造最小常量类 bytes:fqcn 自定义,字段 value:String */
function buildClassBytes(fqcn: string): Buffer {
  const entries: { tag: number; bytes: number[] }[] = [];
  const utf8Idx = (s: string) => {
    const b = Buffer.from(s, "utf8");
    entries.push({ tag: 1, bytes: [(b.length >> 8) & 0xff, b.length & 0xff, ...b] });
    return entries.length;
  };
  const classIdx = (nameUtf8Idx: number) => {
    entries.push({ tag: 7, bytes: [(nameUtf8Idx >> 8) & 0xff, nameUtf8Idx & 0xff] });
    return entries.length;
  };
  const iThis = utf8Idx(fqcn.replace(/\./g, "/"));
  const iThisClass = classIdx(iThis);
  const iObj = utf8Idx("java/lang/Object");
  const iObjClass = classIdx(iObj);
  const iValue = utf8Idx("value");
  const iDesc = utf8Idx("Ljava/lang/String;");
  const be2 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
  const be4 = (v: number) => [(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
  const out: number[] = [];
  out.push(...be4(0xcafebabe), ...be2(0), ...be2(52));
  out.push(...be2(entries.length + 1));
  for (const e of entries) {
    out.push(e.tag, ...e.bytes);
  }
  out.push(...be2(0x0001));
  out.push(...be2(iThisClass), ...be2(iObjClass), ...be2(0));
  out.push(...be2(1)); // 1 field
  out.push(...be2(0x0001), ...be2(iValue), ...be2(iDesc), ...be2(0)); // public,无属性
  out.push(...be2(0)); // 0 methods
  out.push(...be2(0)); // 0 class attrs
  return Buffer.from(out);
}

function buildZip(files: { name: string; data: Buffer; deflate?: boolean }[]): Buffer {
  const parts: Buffer[] = [];
  const central: number[] = [];
  const u2 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const u4 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const data = f.deflate ? zlib.deflateRawSync(f.data) : f.data;
    const method = f.deflate ? 8 : 0;
    const lfh = Buffer.from([
      ...u4(0x04034b50), ...u2(20), ...u2(0), ...u2(method),
      ...u2(0), ...u2(0), ...u4(0),
      ...u4(data.length), ...u4(f.data.length),
      ...u2(nameBuf.length), ...u2(0),
      ...nameBuf,
    ]);
    parts.push(lfh, data);
    central.push(...u4(0x02014b50), ...u2(20), ...u2(20), ...u2(0), ...u2(method),
      ...u2(0), ...u2(0), ...u4(0), ...u4(data.length), ...u4(f.data.length),
      ...u2(nameBuf.length), ...u2(0), ...u2(0), ...u2(0), ...u2(0), ...u4(0), ...u4(offset),
      ...nameBuf);
    offset += lfh.length + data.length;
  }
  const cdBuf = Buffer.from(central);
  const eocd = Buffer.from([
    ...u4(0x06054b50), ...u2(0), ...u2(0), ...u2(files.length), ...u2(files.length),
    ...u4(cdBuf.length), ...u4(offset), ...u2(0),
  ]);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

function writeJar(dir: string, name: string, entries: { entry: string; fqcn: string }[]): string {
  const jar = path.join(dir, name);
  fs.writeFileSync(
    jar,
    buildZip(entries.map((e) => ({ name: e.entry, data: buildClassBytes(e.fqcn), deflate: true })))
  );
  return jar;
}

test("diskCache:jar ClassInfo 跨索引实例命中,字段类型完全一致", () => {
  const dir = tempDir("api2apifox-jar-cache-");
  const cacheDir = tempDir("api2apifox-jar-store-");
  const jar = writeJar(dir, "dep.jar", [{ entry: "com/x/Demo.class", fqcn: "com.x.Demo" }]);
  const disk = new DiskJarCache(cacheDir);
  const first = JarClassIndex.build([jar], [], disk);
  const a = first.lookup("Demo");
  assert.ok(a, "首轮解析出 Demo");
  assert.equal(a!.fields[0].typeText, "java.lang.String");
  first.dispose();
  // 第二轮(冷启动模拟):同一磁盘缓存 → 命中(即使 jar fd 重新打开,内容一致)
  const second = JarClassIndex.build([jar], [], new DiskJarCache(cacheDir));
  const b = second.lookup("Demo");
  assert.deepEqual(b, a, "缓存命中产物与解析产物逐字段一致");
  second.dispose();
});

test("diskCache:同路径替换 jar 内容后指纹失效,缓存结果按新内容重建", () => {
  const dir = tempDir("api2apifox-jar-cache-");
  const cacheDir = tempDir("api2apifox-jar-store-");
  const jar = writeJar(dir, "dep.jar", [{ entry: "com/x/Demo.class", fqcn: "com.x.Demo" }]);
  const first = JarClassIndex.build([jar], [], new DiskJarCache(cacheDir));
  const a = first.lookup("Demo");
  assert.equal(a!.qualifiedName, "com.x.Demo");
  first.dispose();
  // 同路径替换 jar(内容变了:mtime/size 变化 → 指纹不符,整包弃置)
  fs.writeFileSync(
    jar,
    buildZip([{ name: "com/x/Demo.class", data: buildClassBytes("com.x.DemoV2"), deflate: true }])
  );
  // 强制不同的 mtime(文件系统粒度下可能同毫秒)
  const later = Date.now() / 1000 + 10;
  fs.utimesSync(jar, later, later);
  assert.notEqual(jarFingerprint(jar), undefined);
  const second = JarClassIndex.build([jar], [], new DiskJarCache(cacheDir));
  const b = second.lookup("Demo");
  assert.equal(b!.qualifiedName, "com.x.DemoV2", "替换 jar 后必须看到新内容");
  second.dispose();
});

test("diskCache:手工破坏 jar 缓存文件后照常解析(静默重建)", () => {
  const dir = tempDir("api2apifox-jar-cache-");
  const cacheDir = tempDir("api2apifox-jar-store-");
  const jar = writeJar(dir, "dep.jar", [{ entry: "com/x/Demo.class", fqcn: "com.x.Demo" }]);
  const first = JarClassIndex.build([jar], [], new DiskJarCache(cacheDir));
  assert.ok(first.lookup("Demo"));
  first.dispose();
  const jarDir = path.join(cacheDir, "jar-v1");
  const cacheFile = path.join(jarDir, fs.readdirSync(jarDir).filter((f) => f.endsWith(".json.gz"))[0]);
  fs.writeFileSync(cacheFile, Buffer.from("corrupted-by-hand"));
  const second = JarClassIndex.build([jar], [], new DiskJarCache(cacheDir));
  const b = second.lookup("Demo");
  assert.ok(b, "破坏的缓存不能影响解析结果");
  assert.equal(b!.qualifiedName, "com.x.Demo");
  second.dispose();
});

/* ---------------- Q-14:jar 缓存写入合并与淘汰 ---------------- */

/** 统计写次数与写体量的 JarDiskCache 装饰器(last 为单次末次写的体量基准) */
function countingCache(inner: JarDiskCache): JarDiskCache & { writes: number; bytes: number; last: number } {
  const counter = {
    writes: 0,
    bytes: 0,
    last: 0,
    readClasses: (fingerprint: string) => inner.readClasses(fingerprint),
    writeClasses: (fingerprint: string, classes: Record<string, unknown>) => {
      counter.writes += 1;
      counter.last = JSON.stringify(classes).length;
      counter.bytes += counter.last;
      inner.writeClasses(fingerprint, classes);
    },
  };
  return counter;
}

test("diskCache:多条目 jar 冷跑写合并为常数次,dispose 后仍能命中(Q-14)", () => {
  const dir = tempDir("api2apifox-jar-cache-");
  const cacheDir = tempDir("api2apifox-jar-store-");
  const entries = Array.from({ length: 10 }, (_, i) => ({
    entry: `com/x/Demo${i}.class`,
    fqcn: `com.x.Demo${i}`,
  }));
  const jar = writeJar(dir, "multi.jar", entries);
  const counter = countingCache(new DiskJarCache(cacheDir));
  const first = JarClassIndex.build([jar], [], counter);
  // 同一 jar 内连续 miss 的冷跑:旧实现每条目整包重写(10 次、体量随已写入条数线性涨)
  for (let i = 0; i < 10; i++) {
    assert.ok(first.lookup(`Demo${i}`), `Demo${i} 应解析成功`);
  }
  assert.equal(counter.writes, 0, "解析中途不得即时落盘(写入合并后才批量 flush)");
  first.dispose();
  assert.ok(counter.writes <= 2, `整个冷跑落盘次数必须是常数,实际 ${counter.writes}`);
  // 累计写体量应贴近末态体量(≤2 倍);旧 O(K²) 写法约为 10 × 平均半满体量
  assert.ok(
    counter.bytes <= counter.last * 2,
    `累计写体量 ${counter.bytes} 应贴近末态单次体量 ${counter.last}(合并写);逐条重写会数倍放大`
  );
  // dispose 落盘后跨实例命中(冷启动语义不变)
  const second = JarClassIndex.build([jar], [], new DiskJarCache(cacheDir));
  assert.equal(second.lookup("Demo3")!.qualifiedName, "com.x.Demo3");
  second.dispose();
});

test("diskCache:负缓存语义不变——跨实例命中 false 条目且不产生任何落盘(Q-14)", () => {
  const dir = tempDir("api2apifox-jar-cache-");
  const cacheDir = tempDir("api2apifox-jar-store-");
  const jar = writeJar(dir, "neg.jar", [{ entry: "com/x/Demo.class", fqcn: "com.x.Demo" }]);
  // 直接播种负缓存(false = 该条目已确认解析不出类型),验证合并写改造后命中语义不变
  const disk = new DiskJarCache(cacheDir);
  disk.writeClasses(jarFingerprint(jar), { "com/x/Demo.class": false });
  const counter = countingCache(disk);
  const idx = JarClassIndex.build([jar], [], counter);
  assert.equal(idx.lookup("Demo"), undefined, "负缓存命中必须返回 undefined");
  idx.dispose();
  assert.equal(counter.writes, 0, "负缓存命中的一轮不应解析也不应落盘");
  // 对照:无负缓存时同一个类名能正常解析出来(证明上面确实是负缓存在生效而非 jar 本身坏)
  const plain = JarClassIndex.build([jar], [], new DiskJarCache(tempDir("api2apifox-jar-empty-")));
  assert.ok(plain.lookup("Demo"), "干净缓存下同一条目应解析成功");
  plain.dispose();
});

test("diskCache:jar 缓存目录超 2000 条按 mtime 淘汰到 1500(Q-14)", () => {
  const cacheDir = tempDir("api2apifox-jar-store-");
  const jarDir = path.join(cacheDir, "jar-v1");
  fs.mkdirSync(jarDir, { recursive: true });
  // 造 2005 个假指纹文件,mtime 递增(索引越小越旧)
  for (let i = 0; i < 2005; i++) {
    const f = path.join(jarDir, `${String(i).padStart(4, "0")}.json.gz`);
    fs.writeFileSync(f, Buffer.from("stale"));
    fs.utimesSync(f, 1000000 + i, 1000000 + i);
  }
  const cache = new DiskJarCache(cacheDir);
  cache.writeClasses("fresh-fingerprint", { "com/x/Demo.class": false });
  const remaining = fs.readdirSync(jarDir).filter((f) => f.endsWith(".json.gz"));
  assert.ok(remaining.length <= 1501, `淘汰后应收敛到 1500 量级,实际 ${remaining.length}`);
  assert.ok(remaining.length >= 1500, "不应误删到低于淘汰目标");
  assert.ok(!remaining.includes("0000.json.gz"), "最旧的文件应被淘汰");
  assert.ok(remaining.includes("2004.json.gz"), "最新的文件应保留");
});

/* ---------------- Q-15:缓存文件与目录权限收紧 ---------------- */

test("diskCache:缓存文件 0600、目录 0700(Q-15,POSIX)", { skip: process.platform === "win32" }, () => {
  const cacheDir = tempDir("api2apifox-perm-store-");
  const parse = new DiskParseCache(cacheDir);
  const src = "class Perm {}";
  parse.set("/proj/Perm.java", src, parseJava("/proj/Perm.java", src));
  const parseDir = path.join(cacheDir, `parse-v${CST_SCHEMA_VERSION}`);
  assert.equal(fs.statSync(parseDir).mode & 0o777, 0o700, "parse 缓存目录必须 0700");
  const parseFile = path.join(parseDir, fs.readdirSync(parseDir)[0]);
  assert.equal(fs.statSync(parseFile).mode & 0o777, 0o600, "parse 缓存文件必须 0600");

  const jar = new DiskJarCache(cacheDir);
  jar.writeClasses("fp", { "com/x/Demo.class": false });
  const jarDir = path.join(cacheDir, "jar-v1");
  assert.equal(fs.statSync(jarDir).mode & 0o777, 0o700, "jar 缓存目录必须 0700");
  const jarFile = path.join(jarDir, fs.readdirSync(jarDir)[0]);
  assert.equal(fs.statSync(jarFile).mode & 0o777, 0o600, "jar 缓存文件必须 0600");
});
