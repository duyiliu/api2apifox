import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSyncPreflightDetail, conflictBehaviorLabel } from "../ui/syncPreflight";
import {
  DELETION_PREVIEW_MAX_ITEMS,
  deletionPreviewLines,
  deletionPreviewSummary,
} from "../ui/syncPreflight";
import { DeletionPreview } from "../openapi/deletionPreview";

test("冲突策略转换为用户可理解的中文", () => {
  assert.equal(conflictBehaviorLabel("OVERWRITE_EXISTING"), "覆盖已有内容");
  assert.equal(conflictBehaviorLabel("KEEP_EXISTING"), "保留已有内容（跳过冲突）");
});

test("批量同步预检同时展示目标、范围、隐藏选择与策略", () => {
  const detail = buildSyncPreflightDetail({
    teamName: "研发团队",
    projectName: "用户中心",
    projectId: 42,
    scopeLabel: "全部已选接口",
    endpointCount: 8,
    visibleChecked: 3,
    hiddenChecked: 5,
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "AUTO_MERGE",
  });

  assert.match(detail, /研发团队 \/ 用户中心（ID: 42）/);
  assert.match(detail, /全部已选接口，共 8 个接口/);
  assert.match(detail, /当前可见 3 个，过滤隐藏 5 个/);
  assert.match(detail, /接口冲突：覆盖已有内容/);
  assert.match(detail, /模型冲突：自动合并/);
});

function preview(partial: Partial<DeletionPreview> = {}): DeletionPreview {
  const endpoints = partial.endpoints ?? [];
  const schemas = partial.schemas ?? [];
  return { endpoints, schemas, hasDeletions: partial.hasDeletions ?? (endpoints.length > 0 || schemas.length > 0) };
}

test("删除清单：接口与数据模型分两段列出，带 method/path 与摘要", () => {
  const lines = deletionPreviewLines(
    preview({
      endpoints: [{ method: "GET", path: "/api/legacy", summary: "历史接口" }],
      schemas: [{ name: "LegacyDto" }],
    })
  );
  const text = lines.join("\n");
  assert.match(text, /将删除 Apifox 中 1 个接口、1 个数据模型/);
  assert.match(text, /- GET \/api\/legacy（历史接口）/);
  assert.match(text, /- LegacyDto/);
});

test("删除清单：没有删除时不返回任何行（确认框不显示空段落）", () => {
  assert.deepEqual(deletionPreviewLines(preview({ hasDeletions: false })), []);
});

test("删除清单：超出上限时截断并补「另有 N 个」，不能把确认框撑到看不见按钮", () => {
  const endpoints = Array.from({ length: DELETION_PREVIEW_MAX_ITEMS + 5 }, (_, i) => ({
    method: "GET",
    path: `/api/gone-${String(i).padStart(2, "0")}`,
  }));
  const text = deletionPreviewLines(preview({ endpoints })).join("\n");
  assert.match(text, new RegExp(`另有 ${5} 个接口`));
  assert.equal(text.split("\n").filter((line) => line.startsWith("  - ")).length, DELETION_PREVIEW_MAX_ITEMS);
});

test("删除清单：只有模型要删时不出现空的「将删除的接口」段", () => {
  const text = deletionPreviewLines(preview({ schemas: [{ name: "OldDto" }] })).join("\n");
  assert.equal(text.includes("将删除的接口"), false);
  assert.match(text, /将删除的数据模型/);
});

test("删除摘要是一句话，供通知栏与 CLI 首行复用", () => {
  assert.equal(
    deletionPreviewSummary(preview({ endpoints: [{ method: "GET", path: "/a" }], schemas: [{ name: "B" }, { name: "C" }] })),
    "将删除 1 个接口、2 个数据模型"
  );
});

test("批量同步预检带删除清单时，删除段落追加在冲突策略之后", () => {
  const detail = buildSyncPreflightDetail({
    teamName: "T",
    projectName: "P",
    projectId: 1,
    scopeLabel: "整个工作区",
    endpointCount: 2,
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "OVERWRITE_EXISTING",
    deletions: preview({ endpoints: [{ method: "GET", path: "/api/legacy" }] }),
  });
  const lines = detail.split("\n");
  const conflictIndex = lines.findIndex((line) => line.startsWith("模型冲突："));
  const deleteIndex = lines.findIndex((line) => line.includes("删除传播已开启"));
  assert.ok(deleteIndex > conflictIndex, "删除清单必须在冲突策略之后，读起来先策略后后果");
  assert.match(detail, /- GET \/api\/legacy/);
});

test("批量同步预检没有删除时不追加删除段落", () => {
  const detail = buildSyncPreflightDetail({
    teamName: "T",
    projectName: "P",
    projectId: 1,
    scopeLabel: "整个工作区",
    endpointCount: 2,
    endpointConflictBehavior: "OVERWRITE_EXISTING",
    schemaConflictBehavior: "OVERWRITE_EXISTING",
    deletions: preview({ hasDeletions: false }),
  });
  assert.equal(detail.includes("删除传播"), false);
});
