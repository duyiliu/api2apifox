import * as vscode from "vscode";
import { ProblemEntry } from "./ui/problems";

/**
 * Problems 面板诊断集合名。
 * 与 `.apifox-helper.properties` 同前缀,便于用户按名字过滤本扩展的诊断。
 */
export const DIAGNOSTIC_COLLECTION_NAME = "apifox-helper";

/**
 * 把解析告警 / 可归属的同步错误写入 Problems 面板。
 *
 * 两类来源分开保存:
 * - 解析告警每次重新分析后整体替换(源码变了,旧告警就该消失);
 * - 同步错误只在一次同步结束后更新(指向刚才那次导入),下次分析不清除,
 *   直到下一次同步或显式清空——避免用户刚在面板看到错误就被后台刷新抹掉。
 */
export class ProblemsPanel implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private analysisEntries: ProblemEntry[] = [];
  private syncEntries: ProblemEntry[] = [];

  constructor(name: string = DIAGNOSTIC_COLLECTION_NAME) {
    this.collection = vscode.languages.createDiagnosticCollection(name);
  }

  /** 用最近一次解析结果替换解析类诊断 */
  setAnalysis(entries: ProblemEntry[]): void {
    this.analysisEntries = entries;
    this.render();
  }

  /** 用最近一次同步结果替换同步类诊断 */
  setSyncErrors(entries: ProblemEntry[]): void {
    this.syncEntries = entries;
    this.render();
  }

  clear(): void {
    this.analysisEntries = [];
    this.syncEntries = [];
    this.collection.clear();
  }

  /** 当前是否有任何诊断(用于「面板里已经有告警」时才在后台刷新,避免无谓的全量解析) */
  hasDiagnostics(): boolean {
    return this.analysisEntries.length > 0 || this.syncEntries.length > 0;
  }

  dispose(): void {
    this.collection.dispose();
  }

  private render(): void {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const entry of [...this.analysisEntries, ...this.syncEntries]) {
      const diagnostics = byFile.get(entry.fsPath) ?? [];
      diagnostics.push(toDiagnostic(entry));
      byFile.set(entry.fsPath, diagnostics);
    }
    this.collection.clear();
    for (const [fsPath, diagnostics] of byFile) {
      this.collection.set(vscode.Uri.file(fsPath), diagnostics);
    }
  }
}

/** 诊断范围取整行:列 0 到行尾(VS Code 会把超大列号收敛到行末) */
function toDiagnostic(entry: ProblemEntry): vscode.Diagnostic {
  const line = Math.max(0, entry.line - 1);
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER),
    entry.message,
    entry.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
  );
  diagnostic.source = "api2apifox";
  diagnostic.code = entry.severity === "error" ? "sync" : "parse";
  return diagnostic;
}
