/**
 * 依赖 jar 的类索引:从本地 Maven 仓库读取 jar(zip),按需解析其中的 .class
 * 字节码并转换为与源码解析一致的 ClassInfo,供 TypeIndex 兜底(源码没有的类型,
 * 如框架的 ResponseDto/分页包装,无需白名单即可展开)。
 *
 * 组成:
 *  - 极简 zip 读取(EOCD / zip64 EOCD → central directory → local header;DEFLATE 用 zlib.inflateRaw)
 *  - Maven 仓库发现(settings.xml localRepository、默认 ~/.m2/repository、用户配置)
 *  - 工作区 pom.xml 依赖坐标 → jar 定位(版本取目录内最新)
 *  - 简单类名 → {jar, entry} 索引(只读 central directory,不解压全部)
 */
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as zlib from "zlib";
import { parseClassFile, ParsedClassFile } from "./classFile";
import { AnnotationArgs, AnnotationInfo, ClassInfo, FieldInfo, TypeKind } from "./model";
import { ArgValue } from "./annotation";
import { findProjectFiles } from "../core/projectScanner";
import { jarFingerprint } from "../core/diskCache";

/* ---------------- zip 读取 ---------------- */

interface ZipEntryMeta {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

// zip 小端读取时的签名值(PK\x05\x06 等按 LE 解释)
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CDE_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
/** 可选数字签名记录,合法地跟在 central directory 之后 */
const DIGITAL_SIGNATURE_SIG = 0x05054b50;

/** EOCD 的 16/32 位字段;条目数超 65535 时会被写成 0xFFFF/0xFFFFFFFF 占位 */
interface ZipEocdFields {
  total: number;
  cdSize: number;
  cdOffset: number;
}

/** central directory 布局:zip64 记录存在时优先采用其真实值 */
interface ZipDirectoryLayout {
  /** 声明的条目总数 */
  declared: number;
  cdSize: number;
  cdOffset: number;
  /** 条目数/尺寸来自 zip64 EOCD 记录 */
  zip64: boolean;
}

/** central directory 扫描结果 */
interface CentralDirectoryScan {
  entries: ZipEntryMeta[];
  /** end=cd 区正好读完;signature=遇到非 CDE 签名;truncated=记录跨越缓冲区末尾 */
  stopped: "end" | "signature" | "truncated";
}

/** 在缓冲区尾部定位 EOCD 记录(zip 注释最长 64KB),返回缓冲区内的偏移 */
function findEocdIndex(tail: Buffer): number {
  const minTail = 22;
  const start = Math.max(0, tail.length - minTail - 0xffff);
  for (let i = tail.length - minTail; i >= start; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      return i;
    }
  }
  return -1;
}

/** 读取 EOCD 的 16/32 位字段 */
function readEocdFields(tail: Buffer, eocd: number): ZipEocdFields {
  return {
    total: tail.readUInt16LE(eocd + 10),
    cdSize: tail.readUInt32LE(eocd + 12),
    cdOffset: tail.readUInt32LE(eocd + 16),
  };
}

/** EOCD 之前紧邻的 zip64 locator(PK\x06\x07)指向的 zip64 EOCD 记录偏移;无则 undefined */
function zip64RecordOffset(tail: Buffer, eocd: number): number | undefined {
  const locator = eocd - 20;
  if (locator < 0 || tail.readUInt32LE(locator) !== ZIP64_LOCATOR_SIG) {
    return undefined;
  }
  const offset = Number(tail.readBigUInt64LE(locator + 8));
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : undefined;
}

/** 未启用 zip64 时按 EOCD 字段建布局 */
function plainLayout(fields: ZipEocdFields): ZipDirectoryLayout {
  return { declared: fields.total, cdSize: fields.cdSize, cdOffset: fields.cdOffset, zip64: false };
}

/** 用 zip64 EOCD 记录(PK\x06\x06)覆盖 16/32 位占位字段;记录无效时退回 EOCD 字段 */
function withZip64Record(fields: ZipEocdFields, record: Buffer): ZipDirectoryLayout {
  if (record.length < 56 || record.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
    return plainLayout(fields);
  }
  return {
    declared: Number(record.readBigUInt64LE(32)),
    cdSize: Number(record.readBigUInt64LE(40)),
    cdOffset: Number(record.readBigUInt64LE(48)),
    zip64: true,
  };
}

/** 有 zip64 记录则用其真实字段,否则按 EOCD 的 16/32 位字段 */
function layoutFromRecord(fields: ZipEocdFields, record: Buffer | undefined): ZipDirectoryLayout {
  return record ? withZip64Record(fields, record) : plainLayout(fields);
}

/** 剩余字节是否全是 0(cd 区尾部的对齐填充,不应视为损坏) */
function isAllZero(buf: Buffer, from: number): boolean {
  for (let i = from; i < buf.length; i++) {
    if (buf[i] !== 0) {
      return false;
    }
  }
  return true;
}

/**
 * 扫描 central directory 缓冲区(cd 起点即目录起点)。
 * 解析到 cd 区耗尽为止,不再被 EOCD 的 16 位条目数截断——条目数超 65535 的
 * fat jar 因此能完整索引;中断原因由 stopped 回报,供调用方写告警。
 */
function parseCentralDirectory(cd: Buffer): CentralDirectoryScan {
  const entries: ZipEntryMeta[] = [];
  let p = 0;
  for (;;) {
    if (p >= cd.length) {
      return { entries, stopped: "end" };
    }
    if (p + 4 > cd.length) {
      return { entries, stopped: "truncated" };
    }
    const sig = cd.readUInt32LE(p);
    // 可选数字签名记录:合法结束;全 0 的尾部对齐填充同样不算损坏
    if (sig === DIGITAL_SIGNATURE_SIG || (sig === 0 && isAllZero(cd, p))) {
      return { entries, stopped: "end" };
    }
    if (sig !== CDE_SIG) {
      return { entries, stopped: "signature" };
    }
    if (p + 46 > cd.length) {
      return { entries, stopped: "truncated" };
    }
    const method = cd.readUInt16LE(p + 10);
    const compressedSize = cd.readUInt32LE(p + 20);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const localOffset = cd.readUInt32LE(p + 42);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cd.length) {
      return { entries, stopped: "truncated" };
    }
    const name = cd.toString("utf8", p + 46, p + 46 + nameLen);
    entries.push({ name, method, compressedSize, localOffset });
    p = next;
  }
}

/** 条目数与 EOCD 声明不一致、或 cd 区提前中断时的告警(正常 jar 恒为空) */
function directoryWarnings(scan: CentralDirectoryScan, layout: ZipDirectoryLayout): string[] {
  const parsed = scan.entries.length;
  if (parsed === layout.declared && scan.stopped === "end") {
    return [];
  }
  const parts: string[] = [];
  const countMismatch = parsed !== layout.declared;
  // 声明数正好停在 16 位上限、实际却更多:说明 zip64 记录缺失,而不是文件损坏
  const cappedWithoutZip64 = countMismatch && !layout.zip64 && layout.declared === 0xffff && parsed > layout.declared;
  if (parsed !== layout.declared) {
    // 65535/70000 这类写法在「声明少于实际」与「声明多于实际」两种方向上同样可读
    parts.push(`条目数不完整 ${Math.min(parsed, layout.declared)}/${Math.max(parsed, layout.declared)}`);
  }
  if (scan.stopped !== "end") {
    const reason = scan.stopped === "truncated" ? "记录被截断" : "签名不符";
    parts.push(`central directory 在第 ${parsed} 条后中断(${reason})`);
  }
  if (cappedWithoutZip64) {
    parts.push("EOCD 条目数停在 16 位上限 65535 且无 zip64 记录");
  } else if (countMismatch) {
    parts.push("zip64 或文件损坏?");
  }
  return [parts.join(",")];
}

/**
 * jar 文件的定位读取器:持有一个 fd,按 offset 读小片段。
 * 单个依赖 jar 常达数十 MB,索引全程不再整读进内存;dispose 释放 fd。
 */
class ZipSource {
  private constructor(private readonly fd: number, readonly size: number) {}

  static open(jarPath: string): ZipSource {
    const fd = fs.openSync(jarPath, "r");
    try {
      return new ZipSource(fd, fs.fstatSync(fd).size);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败忽略
      }
      throw err;
    }
  }

  /** 读取 [offset, offset+length);文件尾部不足时返回实际读到的长度 */
  readonly read = (offset: number, length: number): Buffer => {
    const b = Buffer.allocUnsafe(length);
    const n = fs.readSync(this.fd, b, 0, length, offset);
    return n === length ? b : b.subarray(0, n);
  };

  close(): void {
    try {
      fs.closeSync(this.fd);
    } catch {
      // 重复关闭忽略
    }
  }
}

/** 经定位读取获取 jar 的全部条目(只读 EOCD 尾区 + central directory 区) */
function readDirectory(src: ZipSource): { entries: Map<string, ZipEntryMeta>; warnings: string[] } {
  const tailSize = Math.min(src.size, 22 + 0xffff);
  const tail = src.read(src.size - tailSize, tailSize);
  const eocd = findEocdIndex(tail);
  if (eocd < 0) {
    throw new Error("zip: 未找到 EOCD");
  }
  const z64 = zip64RecordOffset(tail, eocd);
  const layout = layoutFromRecord(readEocdFields(tail, eocd), z64 === undefined ? undefined : src.read(z64, 56));
  // 损坏的 cdSize 可能是 0xFFFFFFFF 占位,按剩余文件长度收敛,避免巨量分配
  const cd = src.read(layout.cdOffset, Math.min(layout.cdSize, Math.max(0, src.size - layout.cdOffset)));
  const scan = parseCentralDirectory(cd);
  return {
    entries: new Map(scan.entries.map((e) => [e.name, e])),
    warnings: directoryWarnings(scan, layout),
  };
}

/** 读取 jar 的全部条目元数据(内存中完整 zip 缓冲区;不解压) */
export function readZipEntries(buf: Buffer): ZipEntryMeta[] {
  const eocd = findEocdIndex(buf);
  if (eocd < 0) {
    throw new Error("zip: 未找到 EOCD");
  }
  const z64 = zip64RecordOffset(buf, eocd);
  const layout = layoutFromRecord(readEocdFields(buf, eocd), z64 === undefined ? undefined : buf.subarray(z64, z64 + 56));
  return parseCentralDirectory(buf.subarray(layout.cdOffset, layout.cdOffset + layout.cdSize)).entries;
}

/** 通过定位读取回调取单个条目数据(read 返回 [offset, offset+length) 的内容) */
export function readZipEntryFrom(read: (offset: number, length: number) => Buffer, entry: ZipEntryMeta): Buffer {
  const head = read(entry.localOffset, 30);
  if (head.length < 30 || head.readUInt32LE(0) !== LFH_SIG) {
    throw new Error(`zip: local header 校验失败(${entry.name})`);
  }
  const nameLen = head.readUInt16LE(26);
  const extraLen = head.readUInt16LE(28);
  const raw = read(entry.localOffset + 30 + nameLen + extraLen, entry.compressedSize);
  if (entry.method === 0) {
    return Buffer.from(raw);
  }
  if (entry.method === 8) {
    return zlib.inflateRawSync(raw);
  }
  throw new Error(`zip: 不支持的压缩方式 ${entry.method}(${entry.name})`);
}

/** 读取 jar 中单个条目的数据(内存中完整 zip 缓冲区) */
export function readZipEntry(buf: Buffer, entry: ZipEntryMeta): Buffer {
  return readZipEntryFrom((offset, length) => buf.subarray(offset, offset + length), entry);
}

/* ---------------- .class → ClassInfo ---------------- */

function toAnnotationInfo(a: ParsedClassFile["annotations"][number]): AnnotationInfo {
  const args: AnnotationArgs = {};
  for (const [k, v] of Object.entries(a.args)) {
    args[k] = toArgValue(v);
  }
  return { name: a.name, raw: `@${a.fqcn}`, args };
}

function toArgValue(v: unknown): ArgValue | ArgValue[] {
  if (Array.isArray(v)) {
    return v.map((x) => toArgValue(x)) as ArgValue[];
  }
  if (v === null || v === undefined) {
    return "";
  }
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    return v;
  }
  if (typeof v === "object" && "name" in (v as object) && "args" in (v as object)) {
    // 嵌套注解:展平为其 args 的 value 字符串(文档场景够用)
    const nested = (v as { args?: Record<string, unknown> }).args ?? {};
    const first = Object.values(nested)[0];
    return typeof first === "string" || typeof first === "number" || typeof first === "boolean" ? first : "";
  }
  return String(v);
}

function toClassInfo(pc: ParsedClassFile): ClassInfo {
  const fields: FieldInfo[] = pc.fields.map((f) => ({
    name: f.name,
    typeText: f.typeText,
    annotations: f.annotations.map(toAnnotationInfo),
    javadoc: undefined,
    ...(f.deprecated ? { deprecated: true } : {}),
  }));
  const kind: TypeKind = pc.kind === "enum" ? "enum" : pc.kind === "interface" ? "interface" : "class";
  return {
    simpleName: pc.simpleName,
    qualifiedName: pc.fqcn,
    kind,
    typeParams: pc.typeParams,
    fields,
    recordComponents: [],
    enumConstants: pc.enumConstants,
    // jar 枚举没有源码,保持只输出常量名
    enumValues: [...pc.enumConstants],
    enumDocs: pc.enumConstants.map(() => undefined),
    annotations: pc.annotations.map(toAnnotationInfo),
    superClass: pc.superClass,
  };
}

/* ---------------- jar 类索引 ---------------- */

interface EntryRef {
  /** 来源 jar 路径;目录型类站点(如兄弟模块 target/classes)为 undefined */
  jarPath?: string;
  entryName: string;
  /** 目录型类站点的根目录(#42);与 jarPath 互斥 */
  classDir?: string;
}

/**
 * jar 条目的跨运行 ClassInfo 缓存(Issue #47)。
 * 指纹不符(同路径替换内容)整包弃置;命中产物与 parseClassFile 的转换结果同构,
 * 只影响性能不影响正确性。目录型类站点(target/classes)不进磁盘缓存:
 * 原地重编译不可靠(与 Q-12 同源),仍每次实时解析。
 */
export interface JarDiskCache {
  readClasses(fingerprint: string): Record<string, unknown> | undefined;
  writeClasses(fingerprint: string, classes: Record<string, unknown>): void;
}

/**
 * 磁盘缓存往返的逆向复原:JSON 序列化会丢 undefined 键、把数组里的 undefined 变 null,
 * 而 toClassInfo 显式带 superClass/字段 javadoc 的 undefined 键、enumDocs 用 undefined 占位。
 * 复原后缓存命中产物与即时解析产物逐键同构(deepStrictEqual 可证),
 * 下游按 `=== undefined` 判空的路径看不到差异。
 */
function reviveClassInfo(raw: ClassInfo): ClassInfo {
  const info: ClassInfo = {
    ...raw,
    superClass: raw.superClass,
    enumDocs: raw.enumDocs.map((doc) => (doc === null ? undefined : doc)) as (string | undefined)[],
    fields: raw.fields.map((field) => ({ javadoc: undefined, ...field })),
  };
  return info;
}

/** 读回的 ClassInfo 最小形状校验;防手工破坏/格式演进后的脏数据(shape 不合格按未命中重算) */
function isClassInfoShape(value: unknown): value is ClassInfo {
  if (!value || typeof value !== "object") {
    return false;
  }
  const info = value as Partial<ClassInfo>;
  return (
    typeof info.simpleName === "string" &&
    typeof info.qualifiedName === "string" &&
    typeof info.kind === "string" &&
    Array.isArray(info.typeParams) &&
    Array.isArray(info.fields) &&
    Array.isArray(info.recordComponents) &&
    Array.isArray(info.enumConstants) &&
    Array.isArray(info.enumValues) &&
    Array.isArray(info.enumDocs) &&
    Array.isArray(info.annotations)
  );
}

/**
 * 简单类名 → jar 条目的索引。lookup 按需解析 .class 并缓存 ClassInfo。
 * 索引只遍历各 jar 的 central directory(不解压),构造开销低。
 */
export class JarClassIndex {
  private readonly bySimple = new Map<string, EntryRef>();
  private readonly cache = new Map<string, ClassInfo | null>();
  private readonly jarCache = new Map<string, { src: ZipSource; entries: Map<string, ZipEntryMeta> } | null>();
  private readonly jarFingerprints = new Map<string, string>();
  private readonly diskClasses = new Map<string, Record<string, unknown>>();
  /** 待落盘的 jar 指纹(Q-14):条目写合并进内存后在 flush/dispose 批量落盘,避免每条目整包重写 */
  private readonly dirtyFingerprints = new Set<string>();

  constructor(private readonly diskCache?: JarDiskCache) {}

  /** 解析失败的条目(jar 缺失/损坏),用于诊断 */
  readonly warnings: string[] = [];

  /**
   * 构建索引:jarPaths 为依赖 jar;classDirs 为目录型类站点(兄弟模块 target/classes,#42)。
   * 同名类 jar 优先(版本确定性),目录站点仅在 jar 未命中时兜底。
   * diskCache 为跨运行 ClassInfo 缓存(Issue #47):命中即跳过 .class 解析,未命中/损坏静默重算。
   */
  static build(jarPaths: string[], classDirs: string[] = [], diskCache?: JarDiskCache): JarClassIndex {
    const idx = new JarClassIndex(diskCache);
    for (const jp of jarPaths) {
      // jarOf 只读 central directory 区(fd 定位读),不整读 jar;失败已计入 warnings
      const jar = idx.jarOf(jp);
      if (!jar) {
        continue;
      }
      for (const e of jar.entries.values()) {
        if (!e.name.endsWith(".class")) {
          continue;
        }
        if (e.name.endsWith("module-info.class") || e.name.endsWith("package-info.class")) {
          continue;
        }
        const base = e.name.slice(0, -".class".length);
        const simple = base.slice(base.lastIndexOf("/") + 1).split("$").pop() ?? base;
        if (!simple || !/^[A-Za-z_]\w*$/.test(simple)) {
          continue;
        }
        // 源码优先:同名条目保留首个(先注册的 jar 优先);通常各 jar 类名不冲突
        if (!idx.bySimple.has(simple)) {
          idx.bySimple.set(simple, { jarPath: jp, entryName: e.name });
        }
      }
    }
    for (const dir of classDirs) {
      idx.indexClassDir(dir);
    }
    return idx;
  }

  /** 递归登记目录型类站点下的 .class(兄弟模块 target/classes);同名类 jar 优先,目录仅兜底 */
  private indexClassDir(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      this.warnings.push(`读取类目录失败 ${dir}:${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.indexClassDir(full);
        continue;
      }
      if (!entry.name.endsWith(".class")) {
        continue;
      }
      if (entry.name === "module-info.class" || entry.name === "package-info.class") {
        continue;
      }
      const simple = entry.name.slice(0, -".class".length).split("$").pop() ?? "";
      if (!simple || !/^[A-Za-z_]\w*$/.test(simple)) {
        continue;
      }
      if (!this.bySimple.has(simple)) {
        this.bySimple.set(simple, { classDir: dir, entryName: path.relative(dir, full).replace(/\\/g, "/") });
      }
    }
  }

  get size(): number {
    return this.bySimple.size;
  }

  private jarOf(jarPath: string): { src: ZipSource; entries: Map<string, ZipEntryMeta> } | null {
    if (this.jarCache.has(jarPath)) {
      return this.jarCache.get(jarPath) ?? null;
    }
    try {
      const src = ZipSource.open(jarPath);
      try {
        const dir = readDirectory(src);
        const val = { src, entries: dir.entries };
        this.jarCache.set(jarPath, val);
        for (const w of dir.warnings) {
          this.warnings.push(`jar ${jarPath}: ${w}`);
        }
        return val;
      } catch (err) {
        src.close();
        throw err;
      }
    } catch (err) {
      this.warnings.push(`读取 jar 失败 ${jarPath}:${err instanceof Error ? err.message : String(err)}`);
      this.jarCache.set(jarPath, null);
      return null;
    }
  }

  /** 按简单类名取 ClassInfo;无/失败返回 undefined */
  lookup(simpleName: string): ClassInfo | undefined {
    if (this.cache.has(simpleName)) {
      const hit = this.cache.get(simpleName);
      return hit ?? undefined;
    }
    const ref = this.bySimple.get(simpleName);
    if (!ref) {
      this.cache.set(simpleName, null);
      return undefined;
    }
    try {
      // 跨运行磁盘缓存(Issue #47):只缓存 jar 型条目(指纹随 jar 替换失效);
      // 目录型类站点 target/classes 原地重编译不可靠,不缓存
      if (ref.jarPath && this.diskCache) {
        const fingerprint = this.fingerprintOf(ref.jarPath);
        if (fingerprint) {
          const classes = this.diskClassesOf(fingerprint);
          const cached = classes?.[ref.entryName];
          if (cached !== undefined) {
            if (cached === false) {
              this.cache.set(simpleName, null);
              return undefined;
            }
            if (isClassInfoShape(cached)) {
              const revived = reviveClassInfo(cached);
              this.cache.set(simpleName, revived);
              return revived;
            }
            // 形状不合格视为未命中:重算并覆写,绝不用脏数据
          }
        }
      }
      const classBytes = this.readEntryBytes(ref);
      if (!classBytes) {
        this.cache.set(simpleName, null);
        this.recordDiskEntry(ref, false);
        return undefined;
      }
      const info = toClassInfo(parseClassFile(classBytes));
      this.cache.set(simpleName, info);
      this.recordDiskEntry(ref, info);
      return info;
    } catch (err) {
      const source = ref.classDir ? `${ref.classDir}/${ref.entryName}` : `${ref.jarPath}!${ref.entryName}`;
      this.warnings.push(`解析 ${source} 失败:${err instanceof Error ? err.message : String(err)}`);
      this.cache.set(simpleName, null);
      return undefined;
    }
  }

  /** jar 的磁盘缓存指纹:路径+mtime+size,同路径替换内容必然失效(Issue #47) */
  private fingerprintOf(jarPath: string): string | undefined {
    if (this.jarFingerprints.has(jarPath)) {
      return this.jarFingerprints.get(jarPath);
    }
    const fingerprint = jarFingerprint(jarPath);
    this.jarFingerprints.set(jarPath, fingerprint);
    return fingerprint;
  }

  /** 该 jar 的磁盘缓存 classes 记录(整包读一次缓存进内存;undefined 表示未命中/损坏/无缓存) */
  private diskClassesOf(fingerprint: string): Record<string, unknown> | undefined {
    if (this.diskClasses.has(fingerprint)) {
      return this.diskClasses.get(fingerprint);
    }
    const classes = this.diskCache?.readClasses(fingerprint);
    const value = classes ?? {};
    if (this.diskCache) {
      this.diskClasses.set(fingerprint, value);
    }
    return classes ? value : undefined;
  }

  /**
   * 条目结果合并进内存写缓冲并标记 jar 待落盘(Q-14);负缓存写 false。
   * 不再每条目即时整包重写——K 个条目的冷跑若即时重写,累计 I/O 是 O(K²);
   * 批量落盘在 flush()/dispose() 进行(全部失败静默,缓存是优化不是依赖)。
   */
  private recordDiskEntry(ref: EntryRef, info: ClassInfo | false): void {
    if (!ref.jarPath || !this.diskCache) {
      return;
    }
    try {
      const fingerprint = this.fingerprintOf(ref.jarPath);
      if (!fingerprint) {
        return;
      }
      const classes = this.diskClasses.get(fingerprint) ?? this.diskCache.readClasses(fingerprint) ?? {};
      classes[ref.entryName] = info;
      this.diskClasses.set(fingerprint, classes);
      this.dirtyFingerprints.add(fingerprint);
    } catch {
      // 缓存失败不影响解析
    }
  }

  /**
   * 把待落盘的 jar 缓存批量写盘(Q-14):每个脏 jar 整包写一次,冷跑全程每 jar 至多一次写。
   * 进程崩溃未 flush 只是丢缓存(下次重算),不影响正确性;dispose 自动调用。
   */
  flush(): void {
    if (!this.diskCache || !this.dirtyFingerprints.size) {
      return;
    }
    for (const fingerprint of this.dirtyFingerprints) {
      const classes = this.diskClasses.get(fingerprint);
      if (!classes) {
        continue;
      }
      try {
        this.diskCache.writeClasses(fingerprint, classes);
      } catch {
        // 写缓存失败不影响解析
      }
    }
    this.dirtyFingerprints.clear();
  }

  /** 读取条目字节:目录型类站点直接读文件,jar 型走 zip 定位读 */
  private readEntryBytes(ref: EntryRef): Buffer | undefined {
    if (ref.classDir) {
      try {
        return fs.readFileSync(path.join(ref.classDir, ref.entryName));
      } catch {
        return undefined;
      }
    }
    const jar = ref.jarPath ? this.jarOf(ref.jarPath) : null;
    const entry = jar?.entries.get(ref.entryName);
    if (!jar || !entry) {
      return undefined;
    }
    return readZipEntryFrom(jar.src.read, entry);
  }

  /** 释放所有持有的 jar fd 并落盘待写缓存;索引被替换/丢弃前调用,避免长会话 fd 泄漏 */
  dispose(): void {
    this.flush();
    for (const jar of this.jarCache.values()) {
      jar?.src.close();
    }
    this.jarCache.clear();
    this.cache.clear();
  }
}

/* ---------------- 工作区兄弟模块(#42) ---------------- */

export interface WorkspaceModuleClassDir {
  /** 模块目录(相对项目根或绝对路径) */
  moduleDir: string;
  /** 该模块已构建的类目录(如 target/classes);不存在时为空 */
  classDir?: string;
  /** 模块名(取自 pom <artifactId>,取不到时用目录名) */
  name: string;
}

/**
 * 发现工作区内的兄弟模块类目录(Issue #42):
 * 遍历项目根下所有 pom.xml,对每个模块目录检查 `target/classes` 是否存在;
 * 若模块声明了 `<build><outputDirectory>` 则优先使用(简化:只取字面量路径)。
 * 只返回存在的目录,缺失的模块以 classDir=undefined 返回供调用方告警。
 */
export async function discoverWorkspaceModuleClassDirs(
  projectRoot: string,
  signal?: AbortSignal
): Promise<WorkspaceModuleClassDir[]> {
  let poms: string[];
  try {
    poms = await findProjectFiles(projectRoot, "**/pom.xml", ["**/target/**", "**/.*/**", "**/node_modules/**"], 200, signal);
  } catch {
    return [];
  }
  const modules: WorkspaceModuleClassDir[] = [];
  const seen = new Set<string>();
  for (const pom of poms) {
    const moduleDir = path.dirname(pom);
    if (seen.has(moduleDir)) {
      continue;
    }
    seen.add(moduleDir);
    let name = path.basename(moduleDir);
    let outputDir: string | undefined;
    try {
      const xml = await fs.promises.readFile(pom, "utf8");
      name = /<artifactId>\s*([^<]+?)\s*<\/artifactId>/.exec(xml)?.[1]?.trim() || name;
      // 简化:只取 <build><outputDirectory> 字面量(不含 ${} 表达式,默认 target/classes)
      const raw = /<outputDirectory>\s*([^<]+?)\s*<\/outputDirectory>/.exec(xml)?.[1]?.trim();
      if (raw && !raw.includes("${")) {
        outputDir = path.isAbsolute(raw) ? raw : path.resolve(moduleDir, raw);
      }
    } catch {
      // pom 不可读时按目录名 + 默认 target/classes
    }
    const candidate = outputDir ?? path.join(moduleDir, "target", "classes");
    let classDir: string | undefined;
    try {
      if ((await fs.promises.stat(candidate)).isDirectory()) {
        classDir = candidate;
      }
    } catch {
      // 未构建
    }
    modules.push({ moduleDir, classDir, name });
  }
  return modules;
}

/* ---------------- Maven 仓库与坐标 ---------------- */

export interface PomCoordinate {
  groupId: string;
  artifactId: string;
}

/**
 * 自动发现本地 Maven 仓库(用户显式配置的优先),发现链:
 *  1. settings 显式 dependencyRepos
 *  2. JetBrains IDEA 路径变量 MAVEN_REPOSITORY(APPDATA 下 JetBrains 各产品的 path.macros.xml)
 *  3. IDEA Maven 索引登记的本地仓库(mavenIndicesState.xml 的 entry key,过滤远程 URL)
 *  4. ~/.m2/settings.xml 的 localRepository
 *  5. 默认 ~/.m2/repository
 */
export async function discoverMavenRepos(configured: string[]): Promise<string[]> {
  const repos: string[] = [];
  const push = async (p: string) => {
    if (!p) {
      return;
    }
    try {
      if ((await fs.promises.stat(p)).isDirectory() && !repos.includes(p)) {
        repos.push(p);
      }
    } catch {
      // 忽略不可访问路径
    }
  };
  // 1. 用户配置
  for (const r of configured) {
    await push(r);
  }
  // 2/3. JetBrains(IDEA 等)配置目录
  for (const dir of jetbrainsOptionDirs()) {
    let products: string[] = [];
    try {
      products = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    for (const prod of products) {
      const optBase = path.join(dir, prod, "options");
      // MAVEN_REPOSITORY 路径宏(IDEA 里覆盖本地仓库时写入)
      const macros = await readTextSafe(path.join(optBase, "path.macros.xml"));
      if (macros) {
        const m = /<macro\s+name="MAVEN_REPOSITORY"\s+value="([^"]+)"/.exec(macros);
        if (m) {
          await push(m[1]);
        }
      }
      // Maven 索引登记的本地仓库
      const indices = await readTextSafe(path.join(optBase, "mavenIndicesState.xml"));
      if (indices) {
        for (const em of indices.matchAll(/<entry key="([^"]+)">/g)) {
          const v = em[1];
          if (v && !/^https?:/i.test(v)) {
            await push(v);
          }
        }
      }
    }
  }
  // 4. ~/.m2/settings.xml 的 localRepository
  const settings = path.join(os.homedir(), ".m2", "settings.xml");
  const settingsText = await readTextSafe(settings);
  if (settingsText) {
    const m = /<localRepository>([^<]+)<\/localRepository>/.exec(settingsText);
    if (m) {
      await push(m[1].trim());
    }
  }
  // 5. 默认 ~/.m2/repository
  await push(path.join(os.homedir(), ".m2", "repository"));
  return repos;
}

/** JetBrains 系产品(IDEA 等)的 options 目录候选(Windows/macOS/Linux) */
function jetbrainsOptionDirs(): string[] {
  const out: string[] = [];
  const appData = process.env.APPDATA;
  if (appData) {
    out.push(path.join(appData, "JetBrains"));
  }
  const home = os.homedir();
  out.push(path.join(home, ".config", "JetBrains"));
  out.push(path.join(home, "Library", "Application Support", "JetBrains"));
  return out;
}

async function readTextSafe(p: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(p, "utf8");
  } catch {
    return undefined;
  }
}

/** 解析 pom.xml 文本中的直接依赖坐标(忽略含 ${} 的、test/provided 的) */
export function parsePomDependencies(content: string): PomCoordinate[] {
  const out: PomCoordinate[] = [];
  const seen = new Set<string>();
  for (const m of content.matchAll(/<dependency>[\s\S]*?<\/dependency>/g)) {
    const d = m[0];
    if (/<scope>\s*(test|provided)\s*<\/scope>/.test(d)) {
      continue;
    }
    const g = /<groupId>\s*([^<]+?)\s*<\/groupId>/.exec(d)?.[1];
    const a = /<artifactId>\s*([^<]+?)\s*<\/artifactId>/.exec(d)?.[1];
    if (!g || !a || g.includes("${") || a.includes("${")) {
      continue;
    }
    const key = `${g}:${a}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ groupId: g, artifactId: a });
    }
  }
  return out;
}

/* ---------------- Gradle 依赖坐标(#41) ---------------- */

/** Gradle 依赖声明里解析出的坐标(含可选版本) */
export interface GradleCoordinate extends PomCoordinate {
  /** 显式版本;动态版本(+ / latest.*)或变量拼接时为 undefined */
  version?: string;
}

/** Gradle 依赖配置里会进入 classpath 的那几个(compileOnly 只编译期,也纳入) */
const GRADLE_CONFIGS = ["implementation", "api", "compileOnly", "runtimeOnly", "compile", "runtimeOnly", "testImplementation"];

/**
 * 从 build.gradle / build.gradle.kts 文本提取依赖坐标(Issue #41)。
 * 覆盖两种常见写法:
 *  - 字符串坐标 `implementation "g:a:v"` / `implementation("g:a:v")`
 *  - map 形态 `implementation group: "g", name: "a", version: "v"`
 * 动态版本(`+`、`latest.integration`)与变量拼接(`$var`、`${var}`)版本记为 undefined 并告警。
 * 返回坐标 + 不可解析声明的告警(不静默丢)。
 */
export function parseGradleDependencies(text: string): { coords: GradleCoordinate[]; warnings: string[] } {
  const coords: GradleCoordinate[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const add = (groupId: string, artifactId: string, version: string | undefined, raw: string) => {
    if (!groupId || !artifactId) {
      return;
    }
    const dynamic = version !== undefined && (/\+$/.test(version) || /^latest\./.test(version) || /\$\{?[A-Za-z_]/.test(version));
    const key = `${groupId}:${artifactId}`;
    if (!seen.has(key)) {
      seen.add(key);
      coords.push({ groupId, artifactId, ...(version && !dynamic ? { version } : {}) });
    }
    if (dynamic) {
      warnings.push(`Gradle 依赖版本为动态或变量,无法定位 jar(以缓存实际版本为准):${raw.trim()}`);
    }
  };

  // 1) 字符串坐标
  const strRe = new RegExp(`(?:${GRADLE_CONFIGS.join("|")})\\s*\\(?\\s*["']([^"']+)["']`, "g");
  for (const m of text.matchAll(strRe)) {
    const parts = m[1].split(":");
    if (parts.length >= 2) {
      add(parts[0].trim(), parts[1].trim(), parts[2]?.trim(), m[0]);
    } else {
      warnings.push(`Gradle 依赖声明无法解析为 g:a:v:${m[1]}`);
    }
  }

  // 2) map 形态 group: "g", name: "a", version: "v"
  const mapRe = new RegExp(`(?:${GRADLE_CONFIGS.join("|")})\\s*\\(?\\s*group\\s*[:=]\\s*["']([^"']+)["']\\s*,\\s*name\\s*[:=]\\s*["']([^"']+)["'](?:\\s*,\\s*version\\s*[:=]\\s*["']([^"']+)["'])?`, "g");
  for (const m of text.matchAll(mapRe)) {
    add(m[1].trim(), m[2].trim(), m[3]?.trim(), m[0]);
  }
  return { coords, warnings };
}

/**
 * 从 Gradle 缓存定位坐标对应的 jar(Issue #41):
 * `<gradleHome>/caches/modules-2/files-2.1/<group>/<artifact>/<version>/<hash>/<artifact>-<version>.jar`。
 * 版本优先取声明里的显式版本;否则取缓存目录中最新版本(动态版本的 best-effort)。
 * 排除 -sources / -javadoc。
 */
export async function findJarsForGradleCoordinates(
  gradleCacheRoot: string,
  coords: GradleCoordinate[]
): Promise<{ jars: string[]; warnings: string[] }> {
  const jars: string[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const c of coords) {
    const artifactDir = path.join(gradleCacheRoot, ...c.groupId.split("."), c.artifactId);
    let versions: string[];
    try {
      versions = (await fs.promises.readdir(artifactDir)).filter((v) => !v.startsWith("."));
    } catch {
      continue;
    }
    if (!versions.length) {
      continue;
    }
    // 显式版本优先;动态版本取自然排序最新
    const chosen = c.version && versions.includes(c.version)
      ? c.version
      : [...versions].sort(versionCompare).pop();
    if (!chosen) {
      continue;
    }
    if (c.version && c.version !== chosen) {
      warnings.push(`Gradle 依赖 ${c.groupId}:${c.artifactId}:${c.version} 在缓存中不存在,改用 ${chosen}`);
    }
    const versionDir = path.join(artifactDir, chosen);
    let hashDirs: string[];
    try {
      hashDirs = (await fs.promises.readdir(versionDir)).filter((h) => !h.startsWith("."));
    } catch {
      continue;
    }
    const targetName = `${c.artifactId}-${chosen}.jar`;
    for (const hash of hashDirs) {
      const candidate = path.join(versionDir, hash, targetName);
      if (!seen.has(candidate) && fs.existsSync(candidate)) {
        seen.add(candidate);
        jars.push(candidate);
        break;
      }
    }
  }
  return { jars, warnings };
}

/** 默认 Gradle 用户缓存根:`$GRADLE_USER_HOME/caches/modules-2/files-2.1` 或 `~/.gradle/caches/modules-2/files-2.1` */
export function defaultGradleCacheRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.GRADLE_USER_HOME?.trim() || (os.homedir() ? path.join(os.homedir(), ".gradle") : "");
  if (!home) {
    return undefined;
  }
  const root = path.join(home, "caches", "modules-2", "files-2.1");
  try {
    return fs.existsSync(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

/** 版本自然排序比较:"2.10.0" > "2.9.0" > "1.0.0-RELEASE" */
function versionCompare(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const xa = pa[i] ?? "";
    const xb = pb[i] ?? "";
    const na = /^\d+$/.test(xa) ? parseInt(xa, 10) : NaN;
    const nb = /^\d+$/.test(xb) ? parseInt(xb, 10) : NaN;
    if (!isNaN(na) && !isNaN(nb)) {
      if (na !== nb) {
        return na - nb;
      }
      continue;
    }
    const c = xa.localeCompare(xb);
    if (c !== 0) {
      return c;
    }
  }
  return 0;
}

/** 异步定位读取 jar 内 META-INF/maven 内嵌 pom.xml(只读目录区与目标条目) */
async function readEmbeddedPomXml(jarPath: string): Promise<string | undefined> {
  const fh = await fs.promises.open(jarPath, "r");
  try {
    const readAt = async (offset: number, length: number): Promise<Buffer> => {
      const b = Buffer.allocUnsafe(length);
      const { bytesRead } = await fh.read(b, 0, length, offset);
      return bytesRead === length ? b : b.subarray(0, bytesRead);
    };
    const size = (await fh.stat()).size;
    const tailSize = Math.min(size, 22 + 0xffff);
    const tail = await readAt(size - tailSize, tailSize);
    const eocd = findEocdIndex(tail);
    if (eocd < 0) {
      return undefined;
    }
    const z64 = zip64RecordOffset(tail, eocd);
    const layout = layoutFromRecord(readEocdFields(tail, eocd), z64 === undefined ? undefined : await readAt(z64, 56));
    const cd = await readAt(layout.cdOffset, Math.min(layout.cdSize, Math.max(0, size - layout.cdOffset)));
    const pom = parseCentralDirectory(cd).entries.find((e) =>
      /^META-INF\/maven\/[^/]+\/[^/]+\/pom\.xml$/.test(e.name)
    );
    if (!pom) {
      return undefined;
    }
    const head = await readAt(pom.localOffset, 30);
    if (head.length < 30 || head.readUInt32LE(0) !== LFH_SIG) {
      throw new Error(`zip: local header 校验失败(${pom.name})`);
    }
    const raw = await readAt(pom.localOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), pom.compressedSize);
    const data = pom.method === 0 ? Buffer.from(raw) : pom.method === 8 ? zlib.inflateRawSync(raw) : undefined;
    if (!data) {
      throw new Error(`zip: 不支持的压缩方式 ${pom.method}(${pom.name})`);
    }
    return data.toString("utf8");
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * 解析依赖 jar 集合:直接依赖(工作区 pom 坐标)+ 传递依赖(jar 内嵌
 * META-INF/maven 下的 pom.xml 声明的依赖,迭代 2 轮,总量封顶)。
 */
export async function resolveDependencyJars(
  repos: string[],
  pomCoords: PomCoordinate[],
  opts: {
    maxRounds?: number;
    maxJars?: number;
    /** Gradle 缓存根(caches/modules-2/files-2.1);提供时把 Gradle 坐标一并定位(#41) */
    gradleCacheRoot?: string;
    gradleCoords?: GradleCoordinate[];
  } = {}
): Promise<{ jars: string[]; warnings: string[] }> {
  const maxRounds = opts.maxRounds ?? 2;
  const maxJars = opts.maxJars ?? 120;
  const collected: string[] = [];
  const collectedSet = new Set<string>();
  const knownCoords = new Set(pomCoords.map((c) => `${c.groupId}:${c.artifactId}`));
  const warnings: string[] = [];

  // Gradle 通道(#41):先按缓存定位,与 Maven 结果并列;同名坐标 Maven 优先(版本确定性)
  if (opts.gradleCacheRoot && opts.gradleCoords?.length) {
    const gradle = await findJarsForGradleCoordinates(opts.gradleCacheRoot, opts.gradleCoords);
    warnings.push(...gradle.warnings);
    const mavenArtifacts = new Set(pomCoords.map((c) => c.artifactId));
    for (const j of gradle.jars) {
      const base = path.basename(j);
      // 若 Maven 已解析到同名 artifact,跳过 Gradle 版本(避免同一坐标两份 jar)
      const artifact = base.replace(/-\d[^-]*\.jar$/, "");
      if (mavenArtifacts.has(artifact) || collectedSet.has(j)) {
        continue;
      }
      if (collected.length >= maxJars) {
        break;
      }
      collected.push(j);
      collectedSet.add(j);
    }
  }

  let roundCoords = pomCoords;
  let dropped = 0;
  const droppedNames: string[] = [];
  for (let round = 0; round <= maxRounds && collected.length < maxJars; round++) {
    const jars = await findJarsForCoordinates(repos, roundCoords);
    const fresh = jars.filter((j) => !collectedSet.has(j));
    for (const j of fresh) {
      if (collected.length >= maxJars) {
        dropped++;
        if (droppedNames.length < 10) {
          droppedNames.push(path.basename(j));
        }
        continue;
      }
      collected.push(j);
      collectedSet.add(j);
    }
    if (round === maxRounds || !fresh.length) {
      break;
    }
    // 读取新 jar 内嵌 pom 的依赖坐标(传递依赖)
    const next: PomCoordinate[] = [];
    for (const j of jars) {
      try {
        const pomXml = await readEmbeddedPomXml(j);
        if (pomXml) {
          for (const c of parsePomDependencies(pomXml)) {
            const key = `${c.groupId}:${c.artifactId}`;
            if (!knownCoords.has(key)) {
              knownCoords.add(key);
              next.push(c);
            }
          }
        }
      } catch (err) {
        warnings.push(`读取 ${j} 内嵌 pom 失败:${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!next.length) {
      break;
    }
    roundCoords = next;
  }
  if (dropped) {
    warnings.push(
      `依赖 jar 数量达到上限 ${maxJars},忽略 ${dropped} 个已定位依赖 jar:${droppedNames.join(", ")}` +
        `${dropped > droppedNames.length ? " 等" : ""}(更深层未展开的传递依赖不在其中;可用 maxDependencyJars 调高上限或 dependencyJars 显式补充)`
    );
  }
  return { jars: collected, warnings };
}

/** 在仓库中定位坐标对应的 jar(每个 artifact 取最新版本) */
export async function findJarsForCoordinates(repos: string[], coords: PomCoordinate[]): Promise<string[]> {
  const jars: string[] = [];
  const seen = new Set<string>();
  for (const c of coords) {
    // 每个仓库分别尝试(repos 按优先级排序),第一个命中该坐标的仓库生效
    let versions: string[] = [];
    let artifactDirHit = "";
    for (const repo of repos) {
      const artifactDir = path.join(repo, ...c.groupId.split("."), c.artifactId);
      let list: string[];
      try {
        list = await fs.promises.readdir(artifactDir);
      } catch {
        continue;
      }
      const vers: string[] = [];
      for (const v of list) {
        if (/^\./.test(v)) {
          continue;
        }
        try {
          if ((await fs.promises.stat(path.join(artifactDir, v))).isDirectory()) {
            vers.push(v);
          }
        } catch {
          // 条目不可访问,跳过
        }
      }
      if (vers.length) {
        artifactDirHit = artifactDir;
        versions = vers;
        break;
      }
    }
    if (!versions.length) {
      continue;
    }
    versions.sort(versionCompare);
    // 从最新往回找第一个实体 jar
    for (let i = versions.length - 1; i >= 0; i--) {
      const vDir = path.join(artifactDirHit, versions[i]);
      try {
        const jar = (await fs.promises.readdir(vDir)).find(
          (f) => f === `${c.artifactId}-${versions[i]}.jar` && !f.includes("sources") && !f.includes("javadoc")
        );
        if (jar) {
          const full = path.join(vDir, jar);
          if (!seen.has(full)) {
            seen.add(full);
            jars.push(full);
          }
          break;
        }
      } catch {
        // 版本目录不可读,继续回退
      }
    }
  }
  return jars;
}
