/**
 * 跨运行磁盘缓存(Issue #47):源码 CST 解析与依赖 jar 的 ClassInfo。
 *
 * 目标场景是 CLI / agent 的高频冷启动重复调用(scan → export → sync 三连)。
 * 设计约束:
 *  - 永不改变结果:缓存只存可重算的派生物,任何读取异常(损坏/版本不符/形状错误)
 *    一律当作未命中重算,绝不出错、绝不出脏数据;
 *  - 所有 I/O 错误静默吞掉:缓存是优化不是依赖,写不进去就不写;
 *  - 文件为 gzip(JSON) + 原子 rename 写入,读者不会看到半个文件;
 *    手工破坏后 gunzip/JSON/形状校验失败 → 静默删除并按未命中处理。
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { isSlimCstShape, slimCst, slimToCst, SlimCstNode } from "../java/cstCodec";
import { ParsedFile } from "../java/typeIndex";

/** CST 序列化格式版本:java-parser 或下游消费口径变化时 +1,旧版本整体失效 */
export const CST_SCHEMA_VERSION = "1";
/** ClassInfo 序列化格式版本:classFile 解析口径变化时 +1,旧版本整体失效 */
export const CLASS_SCHEMA_VERSION = "1";

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * jar 指纹:路径 + mtime + size。jar 是构建产物(不可变为主),同路径替换内容必然改 mtime/size;
 * mtime 粒度粗的网络盘上同尺寸覆盖属遗留风险,关闭缓存(--no-cache)即回退全量解析。
 */
export function jarFingerprint(jarPath: string): string {
  try {
    const stat = fs.statSync(jarPath);
    return `jar|${jarPath}|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return `jar|${jarPath}|missing`;
  }
}

function writeGzAtomic(file: string, payload: unknown): void {
  try {
    // 权限收紧(Q-15):slim CST 可重建几乎全部源码 token,缓存不得 world-readable。
    // recursive 创建的每一级目录都吃 mode;rename 保留 tmp 的权限,故权限设在写 tmp 时
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // gzip level 1:CST JSON 高度重复,level 1 已到 ~5% 体积且压缩耗时可忽略(相对解析)
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 1 });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      fs.writeFileSync(tmp, gz, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // 清理失败忽略
      }
    }
  } catch {
    // 写不进缓存不影响分析,静默
  }
}

function readGz(file: string): unknown {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(file);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(zlib.gunzipSync(raw).toString("utf8"));
  } catch {
    // 手工破坏/半文件/版本不符:静默删除,按未命中重算
    try {
      fs.unlinkSync(file);
    } catch {
      // 删除失败忽略,下次仍会未命中
    }
    return undefined;
  }
}

/** 按项目根隔离的缓存根:os.tmpdir()/api2apifox-cache/<sha16(项目根绝对路径)>(Issue #47) */
export function defaultCacheRoot(projectRoot: string): string {
  const key = sha256Hex(path.resolve(projectRoot)).slice(0, 16);
  return path.join(os.tmpdir(), "api2apifox-cache", key);
}

export function resolveCacheDir(projectRoot: string, configured?: string): string {
  if (configured?.trim()) {
    return path.isAbsolute(configured.trim()) ? configured.trim() : path.resolve(projectRoot, configured.trim());
  }
  return defaultCacheRoot(projectRoot);
}

interface ParseEnvelope {
  v: string;
  /** null 表示该内容已知解析失败(错误的 Java 语法),避免每次重跑重复的失败解析 */
  cst: unknown;
  parseError?: string;
}

/** pipeline 注入的解析缓存接口(结构化,避免 core ↔ pipeline 运行时循环依赖) */
export interface ParseCacheStore {
  get(fsPath: string, content: string): ParsedFile | undefined;
  set(fsPath: string, content: string, parsed: ParsedFile): void;
}

/**
 * 源码解析缓存:按内容 sha256 寻址。
 * 内容即键 → 修改文件必然换键,不存在「陈旧缓存」;同一文件内容在多模块/多分支重复出现也自然复用。
 */
export class DiskParseCache implements ParseCacheStore {
  private readonly dir: string;
  private swept = false;

  constructor(cacheDir: string) {
    this.dir = path.join(cacheDir, `parse-v${CST_SCHEMA_VERSION}`);
  }

  private fileOf(contentSha: string): string {
    return path.join(this.dir, `${contentSha}.json.gz`);
  }

  get(fsPath: string, content: string): ParsedFile | undefined {
    try {
      const payload = readGz(this.fileOf(sha256Hex(content))) as ParseEnvelope | undefined;
      if (!payload || typeof payload !== "object" || payload.v !== CST_SCHEMA_VERSION) {
        return undefined;
      }
      if (payload.cst === null) {
        if (typeof payload.parseError !== "string") {
          return undefined;
        }
        // 失败记录:空壳 CST 与 parseJava 的失败产物同形
        return { fsPath, source: content, cst: { name: "compilationUnit", children: {} }, parseError: payload.parseError };
      }
      if (!isSlimCstShape(payload.cst)) {
        return undefined;
      }
      return { fsPath, source: content, cst: slimToCst(payload.cst as SlimCstNode) };
    } catch {
      return undefined;
    }
  }

  set(_fsPath: string, content: string, parsed: ParsedFile): void {
    try {
      const envelope: ParseEnvelope = parsed.parseError
        ? { v: CST_SCHEMA_VERSION, cst: null, parseError: parsed.parseError }
        : { v: CST_SCHEMA_VERSION, cst: slimCst(parsed.cst) };
      writeGzAtomic(this.fileOf(sha256Hex(content)), envelope);
      if (!this.swept) {
        this.swept = true;
        this.sweep();
      }
    } catch {
      // 序列化/写盘失败不影响分析
    }
  }

  /** 无界增长防护:条目超 2000 时按 mtime 淘汰到 1500(失败静默,纯优化) */
  private sweep(): void {
    try {
      const files = fs
        .readdirSync(this.dir)
        .filter((f) => f.endsWith(".json.gz"))
        .map((f) => {
          try {
            return { name: f, mtime: fs.statSync(path.join(this.dir, f)).mtimeMs };
          } catch {
            return { name: f, mtime: 0 };
          }
        });
      if (files.length <= 2000) {
        return;
      }
      files.sort((a, b) => a.mtime - b.mtime);
      for (const victim of files.slice(0, files.length - 1500)) {
        try {
          fs.unlinkSync(path.join(this.dir, victim.name));
        } catch {
          // 删除失败忽略
        }
      }
    } catch {
      // 目录不可读时放弃清理
    }
  }
}

interface JarEnvelope {
  v: string;
  fingerprint: string;
  /** entryName -> ClassInfo(false 表示该条目已确认解析不出类型,负缓存) */
  classes: Record<string, unknown>;
}

/**
 * jar 类信息缓存:每个 jar 一个文件(指纹不符整包弃置),
 * entry 级 ClassInfo 即时写入(正/负缓存),下次运行命中即跳过 .class 解析。
 */
export class DiskJarCache {
  private readonly dir: string;
  private swept = false;

  constructor(cacheDir: string) {
    this.dir = path.join(cacheDir, `jar-v${CLASS_SCHEMA_VERSION}`);
  }

  private fileOf(fingerprint: string): string {
    return path.join(this.dir, `${sha256Hex(fingerprint)}.json.gz`);
  }

  readClasses(fingerprint: string): Record<string, unknown> | undefined {
    try {
      const payload = readGz(this.fileOf(fingerprint)) as JarEnvelope | undefined;
      if (!payload || typeof payload !== "object" || payload.v !== CLASS_SCHEMA_VERSION || payload.fingerprint !== fingerprint) {
        return undefined;
      }
      return payload.classes && typeof payload.classes === "object" ? { ...payload.classes } : undefined;
    } catch {
      return undefined;
    }
  }

  writeClasses(fingerprint: string, classes: Record<string, unknown>): void {
    try {
      writeGzAtomic(this.fileOf(fingerprint), { v: CLASS_SCHEMA_VERSION, fingerprint, classes });
      if (!this.swept) {
        this.swept = true;
        this.sweep();
      }
    } catch {
      // 写不进不影响分析
    }
  }

  /**
   * 无界增长防护(Q-14):jar 每次换内容(SNAPSHOT、版本升级)指纹变更,旧指纹文件
   * 不会自然消失;与 parse 缓存同口径——条目超 2000 时按 mtime 淘汰到 1500。
   * 首次写时触发一次(失败静默,纯优化)。
   */
  private sweep(): void {
    try {
      const files = fs
        .readdirSync(this.dir)
        .filter((f) => f.endsWith(".json.gz"))
        .map((f) => {
          try {
            return { name: f, mtime: fs.statSync(path.join(this.dir, f)).mtimeMs };
          } catch {
            return { name: f, mtime: 0 };
          }
        });
      if (files.length <= 2000) {
        return;
      }
      files.sort((a, b) => a.mtime - b.mtime);
      for (const victim of files.slice(0, files.length - 1500)) {
        try {
          fs.unlinkSync(path.join(this.dir, victim.name));
        } catch {
          // 删除失败忽略
        }
      }
    } catch {
      // 目录不可读时放弃清理
    }
  }
}

export interface CacheConfig {
  /** undefined 表示未显式配置,按项目根 hash 隔离到 os.tmpdir() 下 */
  cacheDir?: string;
  /** false 完全关闭(--no-cache) */
  cacheEnabled?: boolean;
}

/** 按配置构建源码解析缓存;关闭时返回 undefined(调用方退化为无缓存) */
export function createParseCache(projectRoot: string, config: CacheConfig): ParseCacheStore | undefined {
  if (config.cacheEnabled === false) {
    return undefined;
  }
  try {
    return new DiskParseCache(resolveCacheDir(projectRoot, config.cacheDir));
  } catch {
    return undefined;
  }
}

export function createJarCache(projectRoot: string, config: CacheConfig): DiskJarCache | undefined {
  if (config.cacheEnabled === false) {
    return undefined;
  }
  try {
    return new DiskJarCache(resolveCacheDir(projectRoot, config.cacheDir));
  } catch {
    return undefined;
  }
}
