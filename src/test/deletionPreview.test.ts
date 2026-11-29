import assert from "node:assert/strict";
import { test } from "node:test";
import { computeDeletionPreview } from "../openapi/deletionPreview";

/**
 * Issue #20 删除传播预览：远端快照 vs 本地 spec 的纯比对。
 * 这里断言的是「到底会删掉什么」——删除是不可撤销的，漏报比多报危险得多。
 */

function remoteDoc(): unknown {
  return {
    openapi: "3.0.1",
    paths: {
      "/api/users": {
        get: { summary: "查询用户列表", responses: {} },
        post: { summary: "创建用户", responses: {} },
      },
      "/api/legacy": {
        get: { summary: "历史接口", responses: {} },
        delete: { responses: {} },
      },
    },
    components: {
      schemas: {
        User: { type: "object" },
        LegacyDto: { type: "object" },
        AnotherOld: { type: "object" },
      },
    },
  };
}

function localDoc(): unknown {
  return {
    openapi: "3.0.3",
    paths: {
      "/api/users": {
        get: { summary: "查询用户列表", responses: {} },
      },
      "/api/brand-new": {
        put: { responses: {} },
      },
    },
    components: {
      schemas: {
        User: { type: "object" },
        BrandNewDto: { type: "object" },
      },
    },
  };
}

test("删除预览：报出远端有、本地没有的接口（按 path 再按 method 排序）", () => {
  const preview = computeDeletionPreview(remoteDoc(), localDoc());
  assert.deepEqual(
    preview.endpoints.map((item) => `${item.method} ${item.path}`),
    ["DELETE /api/legacy", "GET /api/legacy", "POST /api/users"]
  );
});

test("删除预览：同一 path 下本地保留的 method 不算删除", () => {
  const preview = computeDeletionPreview(remoteDoc(), localDoc());
  assert.equal(
    preview.endpoints.some((item) => item.method === "GET" && item.path === "/api/users"),
    false,
    "本地 spec 里仍有 GET /api/users，不能报成删除"
  );
});

test("删除预览：报出远端有、本地没有的数据模型（按名字排序）", () => {
  const preview = computeDeletionPreview(remoteDoc(), localDoc());
  assert.deepEqual(
    preview.schemas.map((item) => item.name),
    ["AnotherOld", "LegacyDto"]
  );
});

test("删除预览：summary 随接口一起带出，便于用户认领；远端没有 summary 时不编造", () => {
  const preview = computeDeletionPreview(remoteDoc(), localDoc());
  const legacyGet = preview.endpoints.find((item) => item.method === "GET" && item.path === "/api/legacy");
  assert.equal(legacyGet?.summary, "历史接口");
  const legacyDelete = preview.endpoints.find((item) => item.method === "DELETE" && item.path === "/api/legacy");
  assert.equal(legacyDelete?.summary, undefined);
  assert.equal(Object.hasOwn(legacyDelete ?? {}, "summary"), false);
});

test("删除预览：hasDeletions 只在真的会删东西时为 true", () => {
  assert.equal(computeDeletionPreview(remoteDoc(), localDoc()).hasDeletions, true);
  assert.equal(computeDeletionPreview(localDoc(), localDoc()).hasDeletions, false);
  assert.equal(computeDeletionPreview({}, {}).hasDeletions, false);
});

test("删除预览：空远端（新项目）不报任何删除", () => {
  const preview = computeDeletionPreview({ paths: {}, components: {} }, localDoc());
  assert.deepEqual(preview.endpoints, []);
  assert.deepEqual(preview.schemas, []);
  assert.equal(preview.hasDeletions, false);
});

test("删除预览：远端非法（非对象）必须抛错，不能静默当作「没有删除」", () => {
  for (const bad of [undefined, null, "oops", 42, [1, 2, 3]]) {
    assert.throws(() => computeDeletionPreview(bad, localDoc()), /远端导出的 OpenAPI 文档不是对象/);
  }
});

test("删除预览：本地非法（非对象）同样抛错", () => {
  assert.throws(() => computeDeletionPreview(remoteDoc(), null), /本地 OpenAPI 文档不是对象/);
});

test("删除预览：结构残缺（paths/components 缺失或不是对象）按空处理，不崩", () => {
  const preview = computeDeletionPreview(
    { paths: "nope", components: [] },
    { paths: null, components: { schemas: "nope" } }
  );
  assert.deepEqual(preview.endpoints, []);
  assert.deepEqual(preview.schemas, []);
  assert.equal(preview.hasDeletions, false);
});

test("删除预览：非 HTTP method 的路径项键（parameters/summary）不会被当成接口", () => {
  const remote = {
    paths: {
      "/api/x": {
        summary: "路径级摘要",
        parameters: [],
        get: { responses: {} },
      },
    },
  };
  const preview = computeDeletionPreview(remote, { paths: {} });
  assert.deepEqual(preview.endpoints.map((item) => `${item.method} ${item.path}`), ["GET /api/x"]);
});

test("删除预览：schema 名精确匹配，大小写不同视为不同模型", () => {
  const preview = computeDeletionPreview(
    { components: { schemas: { User: {} } } },
    { components: { schemas: { user: {} } } }
  );
  assert.deepEqual(preview.schemas.map((item) => item.name), ["User"]);
});
