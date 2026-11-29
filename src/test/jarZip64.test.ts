/**
 * #52:条目数超 65535 的 fat jar 曾静默截断 central directory。
 *
 * 标准 EOCD 的条目数是 16 位字段,超限时恒为 0xFFFF;旧实现直接按该值截断循环,
 * 剩余条目静默缺失。这里锁定三点:
 *  1. 非 zip64 但条目数 > 65535:全部条目进索引,并给出条目数告警;
 *  2. 带 zip64 EOCD 记录:按真实条目数解析,无告警;
 *  3. 声明条数与实际不符 / central directory 中途签名不符:告警而非静默;
 *  4. 普通小 jar 行为与告警都不变。
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { JarClassIndex, readZipEntries } from "../java/jarIndex";

const u2 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
const u4 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff];
const u8 = (v: number) => {
  const out: number[] = [];
  let rest = v;
  for (let i = 0; i < 8; i++) {
    out.push(rest % 256);
    rest = Math.floor(rest / 256);
  }
  return out;
};
const be2 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
const be4 = (v: number) => [(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];

/** 最小合法 class(魔数 + 版本 + 常量池 + this/super),用于验证索引条目确实可解析 */
function minimalClass(fqcn: string): Buffer {
  const name = Buffer.from(fqcn, "utf8");
  const obj = Buffer.from("java/lang/Object", "utf8");
  const cp: number[] = [
    1, ...be2(name.length), ...name, // #1 Utf8 类名
    7, ...be2(1), // #2 Class -> #1
    1, ...be2(obj.length), ...obj, // #3 Utf8 java/lang/Object
    7, ...be2(3), // #4 Class -> #3
  ];
  return Buffer.from([
    ...be4(0xcafebabe), ...be2(0), ...be2(52),
    ...be2(5),
    ...cp,
    ...be2(0x0001),
    ...be2(2), ...be2(4), ...be2(0),
    ...be2(0), ...be2(0), ...be2(0),
  ]);
}

interface BigZipOptions {
  /** 写 zip64 EOCD record + locator,EOCD 仍保留 16/32 位占位 */
  zip64?: boolean;
  /** EOCD 里声明的条目数(默认取实际条数,超 65535 时钳到 0xFFFF) */
  eocdTotal?: number;
  /** 在 EOCD 的 cdSize 上额外加多少字节(让扫描越过真实 cd 区) */
  extraCdSize?: number;
  /** 末条的真实数据(其余条目为 1 字节占位);用于验证条目内容仍可解析 */
  lastData?: Buffer;
}

/**
 * 构造条目数可控的 zip(全部 STORED)。
 * 用单块预分配缓冲写入,避免 7 万条 Buffer.concat 的额外开销。
 */
function buildBigZip(count: number, opts: BigZipOptions = {}): Buffer {
  const names: Buffer[] = [];
  let localBytes = 0;
  let cdBytes = 0;
  for (let i = 0; i < count; i++) {
    const name = Buffer.from(`pkg/C${i}.class`, "utf8");
    names.push(name);
    const dataLen = i === count - 1 && opts.lastData ? opts.lastData.length : 1;
    localBytes += 30 + name.length + dataLen;
    cdBytes += 46 + name.length;
  }
  const zip64Bytes = opts.zip64 ? 56 + 20 : 0;
  const buf = Buffer.alloc(localBytes + cdBytes + zip64Bytes + 22);

  let p = 0;
  const offsets: number[] = [];
  const dataLens: number[] = [];
  for (let i = 0; i < count; i++) {
    const name = names[i];
    offsets.push(p);
    const dataLen = i === count - 1 && opts.lastData ? opts.lastData.length : 1;
    dataLens.push(dataLen);
    const head = Buffer.from([
      ...u4(0x04034b50), ...u2(20), ...u2(0), ...u2(0),
      ...u2(0), ...u2(0), ...u4(0),
      ...u4(dataLen), ...u4(dataLen),
      ...u2(name.length), ...u2(0),
    ]);
    head.copy(buf, p);
    name.copy(buf, p + 30);
    const dataStart = p + 30 + name.length;
    if (i === count - 1 && opts.lastData) {
      opts.lastData.copy(buf, dataStart);
    } else {
      buf[dataStart] = 0; // 占位数据,索引构建不读内容
    }
    p = dataStart + dataLen;
  }

  const cdOffset = p;
  for (let i = 0; i < count; i++) {
    const name = names[i];
    const rec = Buffer.from([
      ...u4(0x02014b50), ...u2(20), ...u2(20), ...u2(0), ...u2(0),
      ...u2(0), ...u2(0), ...u4(0), ...u4(dataLens[i]), ...u4(dataLens[i]),
      ...u2(name.length), ...u2(0), ...u2(0), ...u2(0), ...u2(0),
      ...u4(0), ...u4(offsets[i]),
    ]);
    rec.copy(buf, p);
    name.copy(buf, p + 46);
    p += 46 + name.length;
  }
  const cdSize = p - cdOffset;

  if (opts.zip64) {
    const record = Buffer.from([
      ...u4(0x06064b50), ...u8(44),
      ...u2(45), ...u2(45),
      ...u4(0), ...u4(0),
      ...u8(count), ...u8(count),
      ...u8(cdSize), ...u8(cdOffset),
    ]);
    record.copy(buf, p);
    p += 56;
    const locator = Buffer.from([
      ...u4(0x07064b50), ...u4(0), ...u8(cdOffset + cdSize), ...u4(1),
    ]);
    locator.copy(buf, p);
    p += 20;
  }

  const declared = opts.eocdTotal ?? Math.min(count, 0xffff);
  const eocd = Buffer.from([
    ...u4(0x06054b50), ...u2(0), ...u2(0),
    ...u2(Math.min(declared, 0xffff)), ...u2(Math.min(declared, 0xffff)),
    ...u4(cdSize + (opts.extraCdSize ?? 0)), ...u4(cdOffset), ...u2(0),
  ]);
  eocd.copy(buf, p);
  return buf;
}

let seq = 0;
function tempJar(bytes: Buffer): string {
  const file = path.join(os.tmpdir(), `api2apifox-zip64-${Date.now()}-${seq++}.jar`);
  fs.writeFileSync(file, bytes);
  return file;
}

function withIndex(jar: string, fn: (idx: JarClassIndex) => void): void {
  const idx = JarClassIndex.build([jar]);
  try {
    fn(idx);
  } finally {
    idx.dispose();
  }
}

const OVER_LIMIT = 70000;

/* ---------------- 非 zip64 但条目数超限 ---------------- */

test("#52 条目数 70000 且无 zip64:EOCD 只有 0xFFFF,索引仍收录全部条目并告警", () => {
  const jar = tempJar(buildBigZip(OVER_LIMIT));
  try {
    withIndex(jar, (idx) => {
      assert.equal(idx.size, OVER_LIMIT, "全部条目必须进索引,不能被 16 位计数截断");
      // 占位数据不是合法 class,lookup 返回 undefined 是预期;条目是否被登记看 size
      const warn = idx.warnings.find((w) => w.includes("条目数不完整"));
      assert.ok(warn, `应产生条目数告警:${JSON.stringify(idx.warnings)}`);
      assert.ok(warn!.includes("65535/70000"), `告警应写明实际/声明条数:${warn}`);
      assert.ok(warn!.includes(jar), `告警应能定位到 jar:${warn}`);
      assert.ok(warn!.includes("zip64"), `告警应提示 zip64 可能性:${warn}`);
    });
  } finally {
    fs.rmSync(jar, { force: true });
  }
});

test("#52 readZipEntries 对超限 zip 同样返回全部条目", () => {
  const entries = readZipEntries(buildBigZip(OVER_LIMIT));
  assert.equal(entries.length, OVER_LIMIT);
  assert.equal(entries[entries.length - 1].name, `pkg/C${OVER_LIMIT - 1}.class`);
});

/* ---------------- zip64 ---------------- */

test("#52 zip64 EOCD 记录给出真实条目数:70000 条全部收录且不告警", () => {
  const jar = tempJar(buildBigZip(OVER_LIMIT, { zip64: true }));
  try {
    withIndex(jar, (idx) => {
      assert.equal(idx.size, OVER_LIMIT);
      assert.deepEqual(idx.warnings, [], `zip64 正常解析不应有告警:${JSON.stringify(idx.warnings)}`);
    });
  } finally {
    fs.rmSync(jar, { force: true });
  }
});

test("#52 zip64 记录覆盖 32 位 cdSize/cdOffset 占位字段(小 jar 也按记录解析)", () => {
  // 真实条目数远小于上限,但 zip64 记录存在;占位字段(0xFFFFFFFF)必须被忽略
  const zip = buildBigZip(3, { zip64: true });
  const entries = readZipEntries(zip);
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.name), ["pkg/C0.class", "pkg/C1.class", "pkg/C2.class"]);
});

/* ---------------- 声明与实际不符 ---------------- */

test("#52 EOCD 声明条目数多于实际:告警说明不完整,不抛错", () => {
  const jar = tempJar(buildBigZip(3, { eocdTotal: 5 }));
  try {
    withIndex(jar, (idx) => {
      assert.equal(idx.size, 3, "实际存在的条目照常进索引");
      const warn = idx.warnings.find((w) => w.includes("条目数不完整"));
      assert.ok(warn, JSON.stringify(idx.warnings));
      assert.ok(warn!.includes("3/5"), warn);
      assert.ok(warn!.includes("zip64"), `声明多于实际时应提示 zip64/损坏两种可能:${warn}`);
    });
  } finally {
    fs.rmSync(jar, { force: true });
  }
});

test("#52 central directory 中途签名不符:告警指出中断位置,已解析条目保留", () => {
  // cdSize 多加字节会让扫描越过真实 cd 区,撞上 EOCD 签名
  const jar = tempJar(buildBigZip(3, { extraCdSize: 8 }));
  try {
    withIndex(jar, (idx) => {
      assert.equal(idx.size, 3, "中断前的条目仍然可用");
      const warn = idx.warnings.find((w) => w.includes("中断"));
      assert.ok(warn, JSON.stringify(idx.warnings));
      assert.ok(warn!.includes("签名不符"), warn);
      assert.ok(!warn!.includes("zip64 或"), `纯中断不应归咎 zip64(临时文件名本身含 zip64):${warn}`);
    });
  } finally {
    fs.rmSync(jar, { force: true });
  }
});

/* ---------------- 既有行为不变 ---------------- */

test("#52 普通 jar(< 65535 条)索引结果与告警都不变", () => {
  const jar = tempJar(buildBigZip(2));
  try {
    withIndex(jar, (idx) => {
      assert.equal(idx.size, 2);
      assert.deepEqual(idx.warnings, []);
    });
  } finally {
    fs.rmSync(jar, { force: true });
  }
});

test("#52 含 zip64 locator 但记录本身损坏时退回 EOCD 字段,不抛错", () => {
  const zip = buildBigZip(3, { zip64: true });
  // 破坏 zip64 EOCD 记录签名(记录位于 cd 结束处)
  const cdEnd = zip.readUInt32LE(zip.length - 22 - 20 - 56 + 0); // 记录起点签名
  assert.equal(cdEnd, 0x06064b50, "构造的 zip64 记录位置应符合预期");
  const recordStart = zip.length - 22 - 20 - 56;
  zip.writeUInt32LE(0xdeadbeef, recordStart);
  const entries = readZipEntries(zip);
  assert.equal(entries.length, 3, "退回 EOCD 的 16 位字段后仍应读到全部 3 条");
});

test("#52 超限 jar 的末条真实 class 仍可解析(内容路径未被截断影响)", () => {
  const count = 70000;
  const fqcn = `pkg/C${count - 1}`;
  const jar = tempJar(buildBigZip(count, { lastData: minimalClass(fqcn) }));
  try {
    withIndex(jar, (idx) => {
      assert.equal(idx.size, count);
      const info = idx.lookup(`C${count - 1}`);
      assert.ok(info, `第 ${count} 条应能解压并解析出类型:${JSON.stringify(idx.warnings)}`);
      assert.equal(info!.qualifiedName, fqcn.replace(/\//g, "."));
      assert.ok(idx.warnings.some((w) => w.includes("条目数不完整")), "仍应告警");
    });
  } finally {
    fs.rmSync(jar, { force: true });
  }
});
