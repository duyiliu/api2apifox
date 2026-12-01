# api2apifox CLI 完整参考

本 Skill 自带 CLI 运行时，入口固定为：

```bash
node "<本 Skill 目录>/scripts/api2apifox.mjs" <command> [options]
```

下文用 `api2apifox` 代指该入口。要求 Node.js ≥ 20。

## 命令总览

| 命令 | 作用 | 联网 |
|---|---|---|
| `scan` | 扫描 Java 项目并输出接口摘要（接口数、接口、目录、源文件） | 否 |
| `export` | 生成 OpenAPI 3.0 JSON 文件；`--stdout` 直接输出到标准输出 | 否 |
| `sync` | `--dry-run` 预检；否则真正同步到 Apifox | dry-run 否 |
| `config` | 输出最终配置及每个字段的来源 | 否 |
| `doctor` | 只读体检：配置、令牌、项目归属、依赖发现、干跑扫描 | 是（仅 GET） |
| `watch` | 监听 Java 源码变更，防抖后自动重新 `export` / `sync` | 取决于 `--command` |

`api2apifox <command> --help` 查看该命令的完整参数。

## 公共参数

| 参数 | 说明 |
|---|---|
| `--project <dir>` | 项目根目录，默认当前目录 |
| `--config <file>` | 配置文件，默认 `<project>/.api2apifox.json` |
| `--format text\|json` | 输出格式，默认 `text`；`json` 时 stdout 只输出一个 JSON 信封 |
| `--quiet` | text 模式隐藏非致命警告；JSON 信封内容不变 |
| `--file <path>` | 只保留该源文件（相对项目根或绝对路径）里的接口，可重复；解析后过滤 |
| `--endpoint <METHOD PATH>` | 只保留该接口，如 `"GET /api/users"`，可重复；解析后过滤 |
| `--tag <名称>` | 只保留该业务模块/Tag（`@Api(tags)`/`@Tag(name)` 归属名或 `x-apifox-folder` 目录名）的接口，可重复；解析后过滤 |
| `--path-prefix <前缀>` | 只保留 OpenAPI path 以该前缀开头的接口（按 `/` 段边界匹配），可重复；解析后过滤 |
| `--include <glob>` | 扫描包含的 glob，可重复；传入即整体替换默认值 `**/src/main/java/**/*.java` |
| `--exclude <glob>` | 扫描排除的 glob，可重复；传入即整体替换默认 5 项 |
| `--dependency-repo <dir>` | 额外的本地 Maven 仓库目录，可重复（传入即替换配置值） |
| `--dependency-jar <path>` | 显式依赖 jar 的绝对路径，可重复（传入即替换配置值） |
| `--dependency-max-jars <n>` | 依赖 jar 解析总数上限，默认 120；`0` 表示不做依赖解析 |
| `--cache-dir <dir>` | 跨运行解析缓存目录（源码 CST 与 jar 类信息）；缺省在 `os.tmpdir()` 下按项目根隔离，CI 可固定目录跨流水线复用 |
| `--no-cache` | 完全关闭跨运行解析缓存（退化为每次全量解析） |
| `--timeout-ms <ms>` | Apifox 请求等待上限，默认 300000 |
| `--retry-count <n>` | 失败重试次数，默认 2；`0` 表示完全关闭 |
| `--openapi-version <ver>` | OpenAPI `info.version` 显式值；缺省自动读取项目根 `pom.xml` 的 `<version>`（剔除 `-SNAPSHOT`），取不到则为 `1.0.0` |
| `-h, --help` | 显示帮助 |
| `-v, --version` | 显示版本 |

`scan` / `export` / `sync` 都支持 `--file` / `--endpoint` / `--tag` / `--path-prefix` 过滤；`config` 只读配置。

## 各命令专有参数

### scan

无专有参数。输出接口摘要，适合先摸清范围。

```bash
api2apifox scan --project . --format json
api2apifox scan --project . --endpoint "GET /api/users" --format json
```

### export

| 参数 | 说明 |
|---|---|
| `-o, --output <file>` | 输出文件路径，默认 `openapi.gen.json` |
| `--stdout` | 直接输出 OpenAPI JSON 本体（无信封，不能与 `--format json` 同用） |
| `--force` | 目标文件已存在时覆盖 |
| `--check` | 基线比对模式：不写文件，检测破坏性 API 变更 |
| `--baseline <file>` | 基线 OpenAPI 文件（相对项目根或绝对路径），必须与 `--check` 同用 |

```bash
api2apifox export --project . --output openapi.gen.json --force --format json
api2apifox export --project . --stdout > openapi.json
api2apifox export --project . --baseline openapi.old.json --check --format json
```

`--check` 与基线按「操作 + schema」比对（`$ref`/`allOf` 先展开）：

- 破坏性：删路径/操作、删必有响应字段、新增必填参数或请求字段、响应必填字段变可选、类型收窄、删响应体
- 兼容：新增路径/操作、新增可选字段/参数、删可选请求字段、删请求体、描述变化、类型放宽
- 有破坏性变更时退出码 `6`、`error.code = BREAKING_CHANGES_DETECTED`，清单在 `error.details`；否则退出码 `0`，清单在 `result`
- 基线缺失/非法时退出码 `2`（`BASELINE_NOT_FOUND` / `BASELINE_INVALID`），不会静默通过
- 与 `--stdout` / `--output` 互斥；`--file` / `--endpoint` 只比对所选范围
- `--endpoint` 选中已被删除的接口时退出码为 `6`（`BREAKING_CHANGES_DETECTED`），不是 `3` `NO_ENDPOINT_MATCHED`

### sync

| 参数 | 说明 |
|---|---|
| `--project-id <id>` | 目标 Apifox 项目 ID（也可用 `API2APIFOX_PROJECT_ID`） |
| `--token <token>` | 一次性令牌；优先用环境变量 `API2APIFOX_TOKEN`，避免进 shell 历史 |
| `--dry-run` | 只预检，不联网写入；启用本地基线（默认）时附带新增/已变更/未变化/源码已删除差异清单（`result.baseline`） |
| `--incremental` | 仅同步变更：相对本地基线的新增/已变更接口才进入导入包；无基线按全量，零变化不发请求，与删除传播互斥 |
| `--no-incremental` | 关闭「仅同步变更」（与 `--incremental` 互斥） |
| `-y, --yes` | 非交互环境必须显式确认 |
| `--no-report` | 不生成/打开同步结果报告页 |
| `--endpoint-conflict <策略>` | 接口冲突策略：`OVERWRITE_EXISTING` / `AUTO_MERGE` / `KEEP_EXISTING` / `CREATE_NEW` |
| `--schema-conflict <策略>` | 数据模型冲突策略，取值同上 |
| `--update-folder` | 覆盖已存在接口时同步更新其目录（默认开启） |
| `--no-update-folder` | 保持已存在接口的原目录，不随 tag/rootFolderName 迁移 |
| `--delete-unmatched-resources` | 镜像同步：删除 Apifox 中「本次导入包里没有」的接口与数据模型（仅整个工作区 + 默认扫描范围时生效，执行前预览并要求确认） |
| `--keep-unmatched-resources` | 只增改不删除（默认；覆盖配置文件里开启的开关） |
| `--retry-count <n>` | 失败重试次数，默认 2；`0` 关闭 |

```bash
api2apifox sync --project . --project-id 123456 --dry-run --format json
API2APIFOX_TOKEN=APS_xxx api2apifox sync --project . --project-id 123456 --yes --format json
```

真实写入后默认生成一份自包含 HTML 报告并用系统默认浏览器打开，路径在 `result.reportPath`；`--no-report` 可关闭。报告写入系统临时目录 `api2apifox-sync-report-<projectId>.html`，重复同步原地覆盖。

### config

无专有参数。输出每个配置字段的最终值与来源（`default` / `file:...` / `env:...` / `cli`）。

```bash
api2apifox config --project . --format json
```

### doctor

只读体检，逐项给出 `OK` / `WARN` / `FAIL` 与修复建议，绝不调用 `import-openapi`：

| 检查项 | 内容 |
|---|---|
| `config` | `.api2apifox.json` 是否可读、include/exclude 是否可用 |
| `auth` | 调 `GET /v1/teams` 验证令牌；401/403/网络错误分别给指引（不回显 token） |
| `project` | 配置的 `projectId` 是否在当前令牌可见项目里；不在时列出可见项目 |
| `dependencies` | 发现的本地 Maven 仓库与依赖解析告警数 |
| `scan` | 干跑扫描计数（Java 文件 / 接口 / 模型 / 告警） |

```bash
api2apifox doctor --project . --format json
```

JSON 信封：全部 OK 或仅有 WARN 时为成功信封（`result.checks[]`）；存在 FAIL 时为失败信封，`error.code = DOCTOR_CHECKS_FAILED`，逐项结果在 `error.details.checks[]`，退出码 1。

### watch

监听项目内 `*.java` 变更，防抖后自动重新执行 `export` 或 `sync`（`--command export|sync`，默认 export；`--watch-command` 是同一参数的别名）。

| 参数 | 说明 |
|---|---|
| `--command <export\|sync>` | 每轮执行的动作，默认 `export` |
| `--watch-debounce <ms>` | 变更合并窗口，默认 800 |
| `--watch-max-runs <n>` | 最多执行轮次，`0` = 一直监听（默认 0） |
| `-y, --yes` | `--command sync` 每轮自动写入 Apifox，必须显式传入（`--dry-run` 可先预检） |
| `--project-id` / `--token` | `--command sync` 的目标项目与令牌 |

```bash
api2apifox watch --project . --command export --output openapi.gen.json --force
API2APIFOX_TOKEN=APS_xxx api2apifox watch --project . --command sync --project-id 123456 --yes
```

- 监听口径与 `export`/`sync` 的 `include`/`exclude` 一致，`target`/`build`/隐藏目录不触发。
- 单轮解析/同步报错只打印诊断并继续监听；`Ctrl+C` 优雅退出并打印成功/失败轮次与变更文件数。
- 每轮为全量分析（增量解析见 #9/#47），变更文件数只用于状态展示。
- watch 不执行删除同步：配置了 `deleteUnmatchedResources` 也会被忽略并提示，删除请单独跑一次 `sync`。

## 配置文件 `.api2apifox.json`

```json
{
  "projectId": 123456,
  "apiBaseUrl": "https://api.apifox.com",
  "include": ["**/src/main/java/**/*.java"],
  "exclude": ["**/target/**", "**/build/**", "**/src/test/**", "**/.*/**"],
  "endpointConflictBehavior": "OVERWRITE_EXISTING",
  "schemaConflictBehavior": "OVERWRITE_EXISTING",
  "pageTypeStyle": "mybatis-plus",
  "folderNameSource": "tag",
  "securityDocMode": "description",
  "includeHttpExchange": false,
  "rootFolderName": "",
  "updateFolderOfChangedEndpoint": true,
  "deleteUnmatchedResources": false,
  "openapiInfoVersion": "2.1.0",
  "helperProperties": {
    "enabled": true,
    "enumFieldDoc": false
  },
  "timeoutMs": 300000,
  "retryCount": 2,
  "cacheEnabled": true,
  "cacheDir": "/tmp/api2apifox-cache"
}
```

- 优先级：**CLI 参数 > `API2APIFOX_*` 环境变量 > `.api2apifox.json` > 默认值**。
- Token **不允许**写入配置文件；出现 `token` 字段直接报错 `CONFIG_TOKEN_FORBIDDEN`。
- 本配置只作用于 CLI/Skill，与 VS Code 扩展的 `apifoxHelper.*` 设置（及扩展 SecretStorage 中的令牌）相互独立。
- `securityDocMode`：`description`（默认）把接口鉴权注解（`@PreAuthorize`/`@SaCheckPermission`/`@Secured` 等）追加到接口描述尾部；`extension` 写入 `x-permission`/`x-roles` 扩展字段。均不生成 `security`/`securitySchemes`。
- `includeHttpExchange`：`false`（默认）不解析 Spring 6 声明式 HTTP 客户端；`true` 时识别 `@HttpExchange` 接口（方法级 `@GetExchange`/`@PostExchange` 等，`url`/`value`/`path` 作路径，`accept`/`contentType` 映射 produces/consumes）。它是出站调用契约而非服务端接口，开启后接口目录带 `client:` 前缀与服务端 API 区分。
- `cacheEnabled` / `cacheDir`（#47）：跨运行解析缓存（默认开）。源码 CST 按内容哈希寻址（内容不变必然命中，修改必失效），jar 类信息按「jar 路径 + mtime + size」指纹寻址（同路径替换内容整包失效）；`cacheDir` 缺省在 `os.tmpdir()` 下按项目根隔离，相对路径按项目根解析，写入 CI 工作区持久目录可跨流水线复用（若放项目内记得加入 `.gitignore`）。缓存文件损坏/格式版本不符时静默删除重建，绝不报错、绝不使用脏数据；缓存命中产物与全量解析逐字节一致（有测试固定）。`cacheEnabled: false`（或 `--no-cache`）完全关闭。

## 环境变量

| 变量 | 含义 |
|---|---|
| `API2APIFOX_TOKEN` | Apifox 访问令牌 |
| `API2APIFOX_PROJECT_ID` | 目标项目 ID |
| `API2APIFOX_API_BASE_URL` | 开放 API 地址（私有化部署时替换） |
| `API2APIFOX_ENDPOINT_CONFLICT` | 接口冲突策略 |
| `API2APIFOX_SCHEMA_CONFLICT` | 数据模型冲突策略 |
| `API2APIFOX_INCLUDE_HTTP_EXCHANGE` | 解析 `@HttpExchange` 客户端接口（`true`/`false`，默认关） |

Windows PowerShell：

```powershell
$env:API2APIFOX_TOKEN = "APS_xxx"
$env:API2APIFOX_PROJECT_ID = "123456"
```

## 范围与筛选

```bash
api2apifox scan --project . --file path/to/UserController.java --format json
api2apifox scan --project . --endpoint "GET /api/users" --format json
api2apifox scan --project . --include "**/src/main/java/**/*.java" --exclude "**/target/**"
```

- `--file` / `--endpoint` / `--tag` / `--path-prefix` 是**解析后过滤**，不会减少扫描量；文件多、想加速请用 `--include` / `--exclude` 收敛扫描范围。四种过滤可同时使用，命中条件为「交集」。
- `--include` / `--exclude` **不是追加，而是整体替换**默认列表。只想额外加一条时要把默认值写全：
  - 默认 include：`**/src/main/java/**/*.java`
  - 默认 exclude：`**/target/**`、`**/build/**`、`**/src/test/**`、`**/sample/**`、`**/.*/**`
- `--endpoint` 的方法大写、路径与 OpenAPI 一致（带 `/` 前缀），可重复；命不中任何接口时退出码 3、`NO_ENDPOINT_MATCHED`。
- `--tag` 命中接口归属 Tag（`@Api(tags)`/`@Tag(name)`）或 `x-apifox-folder` 目录名；配置了 `rootFolderName` 时完整目录名（`根/模块`）与末段名（`模块`）都命中。
- `--path-prefix` 按 `/` 段边界匹配：`/api/v1/users` 命中 `/api/v1/users/{id}`，不命中 `/api/v1/user-details`；缺前导斜杠/尾斜杠会自动归一。
- `scan` / `export` / `sync` 的 JSON 结果在 `result.scope` 返回实际范围：`type` 为 `workspace`/`file`/`endpoint`/`tag`/`path`/`selection`，`filters[]` 记录生效的筛选；`scan` 与 `sync --dry-run` 的 `scope.endpointCount` 口径一致。

## 同步语义与安全

- sync 发送的是**当前筛选范围的 OpenAPI 导入包**，由 Apifox 执行首次全量导入；不是逐接口上传。
- 单接口 / 单文件同步只包含对应范围的接口与类型引用，不触碰同项目其他接口。
- 全量同步按 `endpointConflictBehavior` / `schemaConflictBehavior` 处理同名资源，默认覆盖。
- `deleteUnmatchedResources` 默认 `false`：代码里删掉的接口/模型不会从 Apifox 删除。
- 本地同步基线（`syncBaseline` 配置，默认开）：真实同步成功后按「projectId + 同步范围」把接口摘要写入项目根 `.api2apifox-sync-baseline.json`（建议加入 `.gitignore`）。`--dry-run` 的 `result.baseline` 给出四类差异——`added`/`changed`/`unchanged`/`removed`（源码已删除 = Apifox 侧疑似过期，只告警不删除）；`--incremental` 据此裁剪导入包（`components` 模型整体随包上传，不会被裁掉；接口都没变但模型变了退回全量）。只有导入完全成功才回写基线；切换 Apifox 项目互不污染，筛选同步（`--file`/`--endpoint`/`--tag`/`--path-prefix`）与全量各有独立分区。
- 镜像同步（破坏性）：`--delete-unmatched-resources`（配置键 `deleteUnmatchedResources`）让 Apifox 删除「项目里有、本次导入包里没有」的接口与数据模型。同步前先 `export-openapi` 只读导出远端快照，把将删除的清单打到 stderr 并要求确认；远端拉取失败即中止，不会继续导入。`--keep-unmatched-resources` 可覆盖配置文件里的开关。仅在「整个工作区 + 默认扫描范围」时生效——`--file` / `--endpoint` 局部同步，以及用 `--include` / `--exclude` 收窄扫描范围的同步都会自动关闭删除（结果 `warnings` 与 stderr 里会说明），避免删掉没覆盖到的接口与模型。
- 非交互环境必须显式 `--yes`；没有 `--yes` 会快速失败（`CONFIRMATION_REQUIRED`），不会挂起等待输入。
- Token 只走环境变量或一次性参数，不写入配置文件、不写入日志。
- `REQUEST_TIMEOUT` 只代表本地停止等待，Apifox 服务端可能仍在导入；**不要立即重试**，先查询目标项目确认结果。首次全量导入可能超过 1 分钟，可用 `--timeout-ms` 调大。

## 自动重试与退避

429 限流、502/503/504 网关错误、连接建立阶段的瞬时网络错误默认再试 2 次（指数退避 1s、3s）；响应头 `Retry-After` 优先于退避。导入接口的 `403`（「他人正在导入」互斥冲突）只额外重试一次。

- `--retry-count <n>` / 配置键 `retryCount`：默认 2，`0` 完全关闭；必须是大于等于 0 的整数。
- 只在可安全重放的失败上重试：请求体尚未发出的失败，以及 `GET`/`HEAD` 这类幂等请求的连接中途断开。`import-openapi` 的连接中途断开、读体失败与超时**不重放**（服务端可能已收到导入包）。
- `--timeout-ms` 只约束单次尝试；退避等待不计入，总耗时另计。
- 每次重试写入 JSON 信封 `warnings`（失败信封同样带上），包含等待时长与依据。
- `401`/`404`/参数错误、`500`、业务码非 0 等确定性失败不重试；取消（SIGINT）时不重试，立即以退出码 130 返回。

## JSON 信封

`--format json` 时 stdout 只包含一个 JSON 信封：

```json
{
  "schemaVersion": 1,
  "ok": true,
  "command": "scan",
  "version": "0.6.0",
  "durationMs": 1234,
  "result": { "...": "命令特定的字段" },
  "warnings": []
}
```

失败时：

```json
{
  "ok": false,
  "command": "sync",
  "error": { "code": "TOKEN_REQUIRED", "message": "sync 需要 API2APIFOX_TOKEN 环境变量或 --token", "retryable": false },
  "warnings": []
}
```

判断顺序：退出码 → `ok` → `error.code`。`warnings` 非空表示有降级项（如规则文件不可读），通常不改变命令成败，但应转述给用户。

`export --stdout` 是特例：直接输出 OpenAPI 本体，没有信封，不能与 `--format json` 同用。

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | `doctor` 检出 FAIL |
| 2 | 参数、配置或确认错误 |
| 3 | 没有 Java 文件或目标接口 |
| 4 | Apifox 鉴权或权限错误 |
| 5 | 网络、超时或服务错误 |
| 6 | 导入完成但包含失败项，或 `export --check` 检测到破坏性 API 变更 |
| 7 | 本地 I/O 或内部错误 |
| 130 | 取消（SIGINT）或用户拒绝确认 |

## 依赖 jar 与解析边界

- 自动发现本地 Maven 仓库（JetBrains `MAVEN_REPOSITORY` → IDEA 索引 → `~/.m2/settings.xml` → `~/.m2/repository`），按需解析 `.class` 字节码还原源码之外的类型。
- `--dependency-repo` / `--dependency-jar` 可补充仓库与显式 jar；`--dependency-max-jars` 控制总数上限（默认 120，0 表示不做依赖解析）。
- 多模块工作区：兄弟模块已构建的 `target/classes` 会自动纳入类型索引（配置键 `workspaceModules`，默认 `true`；同名类以本地仓库 jar 优先）。未构建模块会出现在 `warnings`。
- Gradle 项目：解析 `build.gradle(.kts)` 的 `implementation`/`api`/`compileOnly`/`runtimeOnly` 坐标，从 `~/.gradle/caches/modules-2/files-2.1`（或 `GRADLE_USER_HOME`）定位 jar；动态版本与变量拼接版本出 `warnings`。
- 不支持 Kotlin 源码；Gradle 依赖图不解析，请用 `--dependency-jar` 显式指定。
- `.apifox-helper.properties` 规则子集可用；`groovy:` / `js:` 只支持安全的字符串拼接与 `it.ann()` 形态，其余规则告警跳过。

## 故障排查

| 症状 | error.code | 排查 |
|---|---|---|
| 接口数为 0 | `NO_JAVA_FILES` / `NO_ENDPOINTS_FOUND` | 项目根指错，或 include glob 没覆盖源码 |
| 筛选没命中 | `NO_ENDPOINT_MATCHED` | `--endpoint` 路径要与 OpenAPI 展示一致（带 `/`、方法大写） |
| sync 要求确认 | `CONFIRMATION_REQUIRED` | 非交互环境没有 `--yes` |
| 缺 token/项目 ID | `TOKEN_REQUIRED` / `PROJECT_ID_REQUIRED` | 配环境变量或 `--project-id` |
| 首次接入不知哪环断了 | `DOCTOR_CHECKS_FAILED` | 先跑 `api2apifox doctor --project .`，按逐项建议修复 |
| Apifox 拒绝 | `APIFOX_AUTH_FAILED`（401）/ `APIFOX_FORBIDDEN`（403/404） | token 失效或无项目权限 |
| 覆盖已存在文件 | `OUTPUT_EXISTS` | 用 `--force` 显式覆盖 |
| 同步超时 | `REQUEST_TIMEOUT` | 先查询目标项目，确认后再决定是否重试 |
| 运行时校验失败 | — | 重新安装 Skill；不要改用其它工具顶替 |
