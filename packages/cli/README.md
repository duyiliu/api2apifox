# api2apifox CLI（内部构建源）

本目录是 `api2apifox` Agent Skill 的 CLI 运行时构建源，**不单独发布到 npm**。不依赖 VS Code，直接扫描 Java 项目、生成 OpenAPI 3.0，并同步到 Apifox。适合 AI Agent、CI 和本地脚本。

要求 Node.js `>=20`。

## 安装

用户侧通过 Skill 安装（Skill 自带 CLI 运行时）：

```bash
npx skills add duyiliu/api2apifox --skill api2apifox -g
```

之后用 `node "<skill-dir>/scripts/api2apifox.mjs" <command>` 调用。本 README 保留为 CLI 参数与行为参考；开发、测试与发版见仓库根 README。

## 常用命令

下文的 `api2apifox` 指 Skill 入口：

```bash
api2apifox scan --project . --format json
api2apifox export --project . --output openapi.gen.json --force
api2apifox export --project . --baseline openapi.old.json --check --format json
api2apifox sync --project . --project-id 123456 --dry-run --format json
API2APIFOX_TOKEN=APS_xxx api2apifox sync --project . --project-id 123456 --yes --format json
api2apifox config --project . --format json
api2apifox doctor --project . --format json
api2apifox watch --project . --command export --output openapi.gen.json --force
```

首次接入先跑 `doctor`：只读体检配置、令牌鉴权、项目归属、依赖发现与干跑扫描，逐项给 `OK`/`WARN`/`FAIL` 与修复建议（仅发 GET，不写 Apifox）。全部通过或仅有 WARN 退出码 0；存在 FAIL 退出码 1、`error.code = DOCTOR_CHECKS_FAILED`。

`sync` 真正写入 Apifox 时必须在交互终端确认，或显式传入 `--yes`。非交互环境不会等待输入。

首次导入需要创建目录、接口和数据模型，可能持续较长时间；请求等待上限默认 300000 毫秒，可用 `--timeout-ms` 覆盖：

```bash
api2apifox sync --project . --project-id 123456 --yes --timeout-ms 600000 --format json
```

如果同步返回 `REQUEST_TIMEOUT`，说明本地已停止等待，但 Apifox 服务端可能仍在继续导入。请先查询目标项目确认结果，不要立即重复同步。

### 自动重试与退避

429 限流、502/503/504 网关错误、以及连接建立阶段的瞬时网络错误默认再试 2 次（指数退避 1s、3s）；Apifox 返回 `Retry-After` 时按它等待，不再用退避。导入接口的 `403`（「他人正在导入」的互斥冲突）只额外重试一次。

```bash
api2apifox sync --project . --project-id 123456 --yes --retry-count 5 --format json
```

- `--retry-count <n>`：重试次数，默认 2；`0` 完全关闭。也可用配置键 `retryCount`。
- 只在可安全重放的失败上重试：请求体尚未发出的失败、以及 `GET`/`HEAD` 这类幂等请求的连接中途断开。`import-openapi` 的连接中途断开、读体失败与超时**不重放**——服务端可能已收到导入包，沿用 `REQUEST_TIMEOUT` 的保守语义。
- `--timeout-ms` 只约束**单次**尝试；重试的退避等待不计入该上限，总耗时另计。
- 每次重试都会写进 JSON 信封的 `warnings`（失败信封同样带上），并带上等待时长与依据，避免重试把耗时拉长却看起来毫无原因。
- `401`/`404`/参数错误、`500`、业务码非 0 等确定性失败不重试；`Ctrl+C`（SIGINT）取消时不重试，立即以退出码 130 返回。

### 删除传播（镜像同步）

默认**只增改、不删除**：代码里删掉、但 Apifox 里还存在的接口/模型会一直留着。开启删除传播后，同步变为镜像——Apifox 会删除「项目里有、本次导入包里没有」的接口与数据模型。

```bash
API2APIFOX_TOKEN=APS_xxx api2apifox sync --project . --project-id 123456 --yes \
  --delete-unmatched-resources --format json
```

- 开关：`--delete-unmatched-resources` / `--keep-unmatched-resources`（互斥），或配置键 `deleteUnmatchedResources`（默认 `false`）。
- 执行前会先 `export-openapi` 只读导出远端快照，把将被删除的接口与模型清单打印到 **stderr**，并要求交互确认（非交互环境必须 `--yes`）。远端拉取失败时直接以退出码 5 失败，不会带着未知删除范围去导入。
- 预览结果同时出现在 JSON 信封的 `result.deletions`（`endpoints[]` / `schemas[]` / `hasDeletions`）。
- **只在「整个工作区 + 默认扫描范围」时生效**：`--file` / `--endpoint` 等局部同步，以及用 `--include` / `--exclude` 收窄了扫描范围的同步，都会自动关闭删除（`warnings` 与 stderr 里会说明），否则会删掉这次没覆盖到的接口与模型。
- `--dry-run` 仍然完全不联网：不预览、不导入。

### 本地同步基线与增量同步（#9）

同步成功后会按「Apifox 项目 + 同步范围」把每个接口的摘要记录到项目根 `.api2apifox-sync-baseline.json`（按机器/项目生成，建议加进 `.gitignore`；本仓库已默认忽略）。由此得到两个能力：

- `sync --dry-run` 附带**与本地基线的差异清单**（JSON 信封 `result.baseline`，文本模式直接列出）：`added` 新增 / `changed` 已变更 / `unchanged` 未变化 / `removed` 源码已删除（在 Apifox 侧疑似过期，默认只告警不删除；远端清理仍只由 `deleteUnmatchedResources` 显式开启）。
- `sync --incremental` **仅同步变更**：只有相对基线新增/已变更的接口进入导入包（`components` 数据模型始终整体随包上传，模型变更不会被裁剪掉）。相对基线零变化时不发任何请求；没有基线（首次同步）自动按全量处理；接口都没变但模型变了时退回全量，保证模型变更能传上去。

```bash
api2apifox sync --project . --project-id 123456 --dry-run              # 看差异清单
API2APIFOX_TOKEN=APS_xxx api2apifox sync --project . --project-id 123456 --yes --incremental
```

- 基线按 projectId 与同步范围两级隔离：切换 Apifox 项目互不污染（换项目相当于重置）；全量同步与 `--file`/`--endpoint`/`--tag`/`path-prefix` 等筛选同步各有独立分区，小范围同步不会冲刷整项目基线。接口改名（method+path 变化）表现为旧键 removed + 新键 added。
- 只有导入完全成功（无失败项）才回写基线；半失败的同步不会把失败接口记成已同步。
- `--incremental` 与删除传播互斥：增量的导入包是接口子集，开删除会把未上传接口误删，因此 `deleteUnmatchedResources` 在增量同步中一律忽略并提示（需要删除请跑一次普通全量同步）。`--no-incremental` 可显式关闭（与 `--incremental` 互斥）。
- 配置键 `syncBaseline`（默认 `true`）可整体关闭基线：关闭后不写基线文件、dry-run 不带差异清单。

## 监听模式（watch）

改完 Controller 不想手动重跑时，用 `watch` 监听源码变更并自动重新 export / sync：

```bash
# 终端 dev loop：改文件 → 自动重写 OpenAPI
api2apifox watch --project . --command export --output openapi.gen.json --force

# agent 循环：改文件 → 自动同步到 Apifox（必须显式 --yes）
API2APIFOX_TOKEN=APS_xxx api2apifox watch --project . --command sync \
  --project-id 123456 --yes
```

- 递归监听项目内 `*.java`，扫描口径与 `export`/`sync` 的 `include`/`exclude` 一致；`target`/`build`/隐藏目录不触发。
- 防抖默认 800ms（`--watch-debounce`），一个窗口内的多次保存合并成一轮；运行中再次变更排到下一轮，不并发。
- 单轮解析/同步报错只打印诊断并继续监听，改好文件后自动恢复；`Ctrl+C` 优雅退出并打印成功/失败轮次与变更文件数。
- 每轮都是**全量分析**（增量解析见 #47 的跨运行缓存），变更文件数只用于状态展示。
- `--command sync` 每轮自动写 Apifox，必须显式 `-y/--yes`；`--dry-run` 可先预检。watch **不做删除同步**：即使配置了 `deleteUnmatchedResources` 也会被忽略并提示，需要删除请单独跑一次 `sync`。
- `--watch-max-runs <n>` 在 N 轮后正常退出，供 CI/测试使用（默认 0 = 一直监听）。

## 同步结果报告页

`sync` 真正写入 Apifox 后（含部分失败），会自动生成一份自包含 HTML 报告并用系统默认浏览器打开，与 VS Code 扩展的同步结果面板同源：汇总计数（新增/更新/未变化/失败，原始 `ignored` 计数在数据载荷中原样保留）、错误与警告、可排序可过滤的接口清单，支持一键复制 TSV / Markdown；本次无变化时主标题显示「本次无变更」。

- 报告文件写入系统临时目录 `api2apifox-sync-report-<projectId>.html`，重复同步原地覆盖；路径也会出现在 text 输出与 JSON 信封的 `result.reportPath`（部分失败时在 `error.details.reportPath`）
- `--no-report` 可关闭弹出；无头/受限环境自动打开失败时仅在 stderr 提示路径，不影响退出码
- `--dry-run` 预检不生成报告

## 范围与筛选

```bash
api2apifox scan --file cah-childhealth/cah-childhealth-server/src/main/java/com/yzkj/cah/childhealth/server/modules/system/controller/SystemPingController.java
api2apifox scan --endpoint "GET /api/users" --format json
api2apifox scan --include "**/cli-smoke/**/*.java" --exclude "**/target/**"
```

- `--file <path>`：只保留该源文件里的接口，相对项目根或绝对路径均可，可重复
- `--endpoint "METHOD PATH"`：只保留该接口（方法大写，路径与 OpenAPI 一致），可重复
- `--tag <名称>`：只保留该业务模块/Tag 的接口（命中 `@Api(tags)`/`@Tag(name)` 归属名或 `x-apifox-folder` 目录名；配置 `rootFolderName` 时完整目录名与末段都命中），可重复
- `--path-prefix <前缀>`：只保留 OpenAPI path 以该前缀开头的接口（按 `/` 段边界匹配，`/api/v1/users` 命中 `/api/v1/users/{id}`，不命中 `/api/v1/user-details`），可重复
- `--include <glob>` / `--exclude <glob>`：扫描阶段的包含/排除 glob，可重复
- `--dependency-repo <dir>` / `--dependency-jar <path>`：补充本地 Maven 仓库目录或显式依赖 jar，可重复

两点容易踩坑：

1. `--include` / `--exclude` **不是追加，而是整体替换**默认列表。只想额外加一条时要把默认值写全：默认 include 为 `**/src/main/java/**/*.java`，默认 exclude 为 `**/target/**`、`**/build/**`、`**/src/test/**`、`**/sample/**`、`**/.*/**`。
2. `--file` / `--endpoint` / `--tag` / `--path-prefix` 是**解析后过滤**，不会减少扫描量；文件多、想加快速度请用 `--include` / `--exclude` 收敛扫描范围。四种过滤可同时使用，命中条件为「交集」。

`--tag` / `--path-prefix` 的典型用途是**按业务模块收敛 sync 范围**：多模块项目只改了一个模块时，全量 `sync` 会把其它模块的接口与数据模型全部计为「未变化」，报告主结果容易被误读。定向同步只发送该范围的接口及其引用模型：

```bash
api2apifox scan   --tag "订单管理" --format json          # 预检范围
api2apifox sync   --tag "订单管理" --dry-run --format json # result.scope 与 scan 一致
api2apifox sync   --tag "订单管理" --yes                   # 只同步该 Tag 的接口与引用模型
```

`scan` / `export` / `sync` 的 JSON 结果都在 `result.scope` 中返回实际范围（`type` 为 `tag` / `path` / `selection`，`filters[]` 记录生效的筛选）；`scan` 的 `scope.endpointCount` 与 `sync --dry-run` 一致。同步报告里 Apifox 返回的 `ignored` 计数原样保留（数据载荷不篡改），展示层呈现为「未变化」；本次无变化时主标题显示「本次无变更」而不是未变化总数。

## 基线比对（CI 破坏性变更检测）

`export --check --baseline <file>` 把当前生成的 OpenAPI 与基线文件按「操作 + schema」比对，
不写任何输出文件。适合在 PR 阶段拦截意外破坏接口契约的改动：

```bash
# 1. 在主干导出基线（或直接使用上一次 export 的产物）
api2apifox export --project . --output openapi.old.json --force

# 2. 在 CI 中比对当前分支
api2apifox export --project . --baseline openapi.old.json --check --format json
```

- 破坏性：删除路径/操作、删除必有响应字段、新增必填请求参数或请求字段、必填字段变为可选（响应侧）、类型收窄、删除响应体
- 兼容：新增路径/操作、新增可选字段或可选参数、删除可选请求字段、删除请求体、描述变化、类型放宽
- `$ref` 与 `allOf` 会先展开后比较；自递归 schema 有深度与访问集保护
- 退出码：有破坏性变更时 `6`（`BREAKING_CHANGES_DETECTED`），变更清单在 JSON 信封 `error.details`；无破坏性变更时 `0`，清单在 `result`
- 基线缺失/非法 JSON/不是 OpenAPI 文档时快速失败（`BASELINE_NOT_FOUND` / `BASELINE_INVALID`，退出码 2），不会静默通过
- 基线路径相对项目根；`--file` / `--endpoint` 只比对所选范围，但 `--file` 无法检测「文件里最后一个接口被删」
- `--endpoint` 选中的接口已被删除时，退出码为 `6`（`BREAKING_CHANGES_DETECTED`），而不是 `3` `NO_ENDPOINT_MATCHED`
- 与 `--stdout` / `--output` 互斥，`--check` 不产生文件

## 配置文件

项目根目录可创建 `.api2apifox.json`：

```json
{
  "$schema": "https://raw.githubusercontent.com/duyiliu/api2apifox/main/packages/cli/schema/config.schema.json",
  "projectId": 123456,
  "apiBaseUrl": "https://api.apifox.com",
  "include": ["**/src/main/java/**/*.java"],
  "exclude": ["**/target/**", "**/build/**", "**/src/test/**", "**/.*/**"],
  "endpointConflictBehavior": "OVERWRITE_EXISTING",
  "schemaConflictBehavior": "OVERWRITE_EXISTING",
  "pageTypeStyle": "mybatis-plus",
  "folderNameSource": "tag",
  "securityDocMode": "description",
  "conditionDocMode": "off",
  "rootFolderName": "",
  "updateFolderOfChangedEndpoint": true,
  "deleteUnmatchedResources": false,
  "openapiInfoVersion": "2.1.0",
  "helperProperties": {
    "enabled": true,
    "enumFieldDoc": false
  }
}
```

> `rootFolderName` 与 tag 值都可以含 `/`，导入后按多级目录创建（如 `专案工作站/营养性疾病专案`）。
> `updateFolderOfChangedEndpoint` 默认 `true`：覆盖已存在接口时同步更新其目录；设为 `false` 则只更新接口内容、不迁移目录。
> `deleteUnmatchedResources` 默认 `false`：只增改不删除。设为 `true` 后同步变为镜像，会删除 Apifox 中「本次导入包里没有」的接口与数据模型；仅在整个工作区全量同步时生效，执行前会先列出将删除的条目。
>
> `securityDocMode` 默认 `description`：接口鉴权注解（`@PreAuthorize`/`@SaCheckPermission`/`@Secured` 等，类级与方法级都列出、原文透传）追加到接口描述尾部；设为 `extension` 则改写为 OpenAPI 扩展字段 `x-permission`/`x-roles`。两种模式都不生成 `security`/`securitySchemes` 全局声明。
>
> `conditionDocMode` 默认 `off`：同 `method+path` 的 Spring 条件路由（`@GetMapping(params=.../headers=...)`）在 OpenAPI 里无法区分，会被去重只保留先声明的一条并产生告警；设为 `description` 会把被丢弃接口的条件写进保留接口的描述，`query` 再把可解析条件提升为必填 query/header 参数（单值 `name=value` 保守标注 `enum`）。也可用 `--condition-doc-mode` 或环境变量 `API2APIFOX_CONDITION_DOC_MODE` 覆盖。条件表达式一律原文透传，不做求值。

> `$schema` 只用于编辑器补全与校验，可删掉这一行，不影响 CLI 运行。

> `openapiInfoVersion` 可选：显式指定 OpenAPI `info.version`（也可用 `--openapi-version` 覆盖）。不显式配置时自动读取项目根 `pom.xml` 的 `<version>`（剔除 `-SNAPSHOT` 后缀），取不到则为 `1.0.0`。

Token 不允许写入配置文件。推荐使用环境变量：

```bash
export API2APIFOX_TOKEN=APS_xxx
export API2APIFOX_PROJECT_ID=123456
```

Windows PowerShell：

```powershell
$env:API2APIFOX_TOKEN = "APS_xxx"
$env:API2APIFOX_PROJECT_ID = "123456"
```

如需把雪花 ID 字段按 `string` 文档化（对齐"大整型序列化为字符串"的框架契约，避免前端按 `integer` 处理丢精度），在 `.apifox-helper.properties` 写显式 `field.type` 规则，例如：

```properties
field.type=groovy: ((it.name() == "id" || it.name().endsWith("Id")) && (it.type()?.name()?.endsWith("Long") || it.type()?.name() == "long" || it.type()?.name()?.endsWith("BigInteger"))) ? "string" : null
```

配置优先级：CLI 参数 > 环境变量 > `.api2apifox.json` > 默认值。

本配置只作用于 CLI：它与 VS Code 扩展「api2apifox」的 `apifoxHelper.*` 设置（以及扩展 SecretStorage 中的令牌）**相互独立**，两边需分别配置，改一边不会影响另一边。反过来，扩展也不会读取本文件。

`timeoutMs` 与 `retryCount` 可在配置文件中设置，用于慢速网络或大型项目：

```json
{
  "projectId": 123456,
  "timeoutMs": 600000,
  "retryCount": 2
}
```

`retryCount` 必须是大于等于 0 的整数（默认 2，`0` 关闭重试），负数或小数会在配置解析阶段被拒绝。

## AI 调用约定

使用 `--format json` 时，stdout 只包含一个 JSON 信封；根据 `ok`、`error.code` 和进程退出码进行分支。`export --stdout` 会直接输出 OpenAPI 本体，因此不能与 `--format json` 一起使用。

`--quiet` 在 text 模式下隐藏非致命警告，但保留主要结果；JSON 模式仍在信封的 `warnings` 中返回完整警告。

稳定退出码：

- `0`：成功
- `2`：参数、配置或确认错误
- `3`：没有 Java 文件或目标接口
- `4`：Apifox 鉴权或权限错误
- `5`：网络、超时或服务错误
- `6`：导入完成但包含失败项，或 `export --check` 检测到破坏性 API 变更
- `7`：本地 I/O 或内部错误
- `130`：取消
