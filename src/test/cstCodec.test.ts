import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { slimCst, isSlimCstShape } from "../java/cstCodec";
import { parseJava, ParsedFile } from "../java/typeIndex";
import { analyze, AnalyzeOutput } from "../pipeline";
import type { ParseCacheStore } from "../core/diskCache";
import { SourceFile } from "../java/model";

const SAMPLE_ROOT = path.resolve(__dirname, "..", "..", "sample", "src", "main", "java");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.name.endsWith(".java")) {
      out.push(full);
    }
  }
  return out;
}

function sampleFiles(): SourceFile[] {
  return walk(SAMPLE_ROOT).map((fsPath) => ({ fsPath, content: fs.readFileSync(fsPath, "utf8") }));
}

/**
 * 用「slim 序列化后再还原」的 CST 建一个内存缓存,喂给 analyze;
 * 与无缓存的直接解析产物必须逐字节一致——这是磁盘缓存正确性的核心断言:
 * 只要序列化有损,这里立即暴露。
 */
function roundTripCache(files: SourceFile[]): ParseCacheStore {
  const store = new Map<string, { cst: unknown; parseError?: string }>();
  for (const f of files) {
    const parsed = parseJava(f.fsPath, f.content);
    const cst = parsed.parseError ? null : JSON.parse(JSON.stringify(slimCst(parsed.cst)));
    store.set(f.content, { cst, parseError: parsed.parseError });
  }
  return {
    get(fsPath, content) {
      const hit = store.get(content);
      if (!hit) {
        return undefined;
      }
      if (hit.cst === null) {
        return { fsPath, source: content, cst: { name: "compilationUnit", children: {} }, parseError: hit.parseError };
      }
      return { fsPath, source: content, cst: hit.cst as ParsedFile["cst"] };
    },
    set() {
      // 只读缓存,测试用
    },
  };
}

const ANALYZE_OPTIONS = {
  title: "fidelity",
  includeHttpExchange: true,
  conditionDocMode: "query" as const,
  enumFieldDoc: true,
  securityDocMode: "extension" as const,
  cacheKey: "k",
};

function comparable(out: AnalyzeOutput): string {
  return JSON.stringify({ spec: out.spec, endpoints: out.endpoints, warnings: out.warnings });
}

test("cstCodec:slim 序列化往返后 analyze 输出逐字节一致(21 个样例文件)", () => {
  const files = sampleFiles();
  assert.ok(files.length >= 20, "样例集应覆盖 dto/controller/client/resource 各类");
  const direct = analyze(files, ANALYZE_OPTIONS);
  const cached = analyze(files, { ...ANALYZE_OPTIONS, parseCache: roundTripCache(files) });
  assert.equal(comparable(cached), comparable(direct));
});

test("cstCodec:slim 产物是纯 JSON(无循环引用、可序列化)", () => {
  const files = sampleFiles();
  for (const f of files) {
    const parsed = parseJava(f.fsPath, f.content);
    if (parsed.parseError) {
      continue;
    }
    const slim = slimCst(parsed.cst);
    const text = JSON.stringify(slim);
    const roundTripped = JSON.parse(text);
    assert.ok(isSlimCstShape(roundTripped), `${f.fsPath} 的 slim 形状`);
    assert.equal(roundTripped.name, "compilationUnit");
  }
});

test("cstCodec:形状校验拒绝手工破坏的对象", () => {
  assert.equal(isSlimCstShape(null), false);
  assert.equal(isSlimCstShape({}), false);
  assert.equal(isSlimCstShape({ name: 42 }), false);
  assert.equal(isSlimCstShape({ name: "compilationUnit", children: "not-an-object" }), false);
  assert.equal(isSlimCstShape({ name: "compilationUnit", children: {} }), true);
});

test("cstCodec:解析失败文件经缓存还原后告警一致(负缓存语义)", () => {
  const good = path.join(SAMPLE_ROOT, "com/example/controller/UserController.java");
  const files: SourceFile[] = [
    { fsPath: good, content: fs.readFileSync(good, "utf8") },
    { fsPath: "/tmp/fictitious/Broken.java", content: "public class Broken { void broken( { }" },
  ];
  const direct = analyze(files, ANALYZE_OPTIONS);
  const cached = analyze(files, { ...ANALYZE_OPTIONS, parseCache: roundTripCache(files) });
  assert.equal(comparable(cached), comparable(direct));
  assert.ok(direct.warnings.some((w) => w.includes("语法解析失败")));
});
