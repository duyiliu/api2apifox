# Changelog

## Unreleased

### Added
### Added
- 多根工作区按文件夹绑定 Apifox 项目（#10）：识别含 `pom.xml`/`build.gradle(.kts)` 的工作区文件夹，`projectId`/`projectName`/`teamName` 改为 resource 作用域，可按文件夹覆盖并写入 WorkspaceFolder 配置；未覆盖的文件夹回落工作区级绑定，单根工作区行为与既有配置完全兼容。接口树先按文件夹分组，勾选键加入文件夹根隔离同 method+path；整包、目录、勾选、单文件/单接口与保存自动同步按文件夹解析目标项目，同 projectId 的多个文件夹合并为一个项目级导入目标（避免 deleteUnmatchedResources 把另一文件夹接口误判为未匹配删除），基线 scope 在子集同步时附加文件夹分区。导出 OpenAPI 按文件夹分文件输出（绝对导出路径合并一份）。项目组节点右键/菜单支持「切换 Apifox 项目」「打开设置中心」与「同步此项目文件夹全部接口」，设置中心按文件夹作用域保存绑定。
- 增量同步与本地基线差异预览（#9）：真实同步成功后按「Apifox 项目 + 同步范围」把每个接口的 operation 摘要（SHA-256）持久化到本地基线——CLI 写项目根 `.api2apifox-sync-baseline.json`（已加入 `.gitignore` 模板），扩展存 workspaceState，两者同构互不相通。`sync --dry-run` 附带四类差异清单（新增/已变更/未变化/源码已删除，JSON `result.baseline` 与文本输出同口径）；源码已删除的接口只按「Apifox 侧疑似过期」告警，远端清理仍只由 `deleteUnmatchedResources` 显式开启，两者独立共存。新增 `sync --incremental`（`--no-incremental` 互斥关闭）与扩展命令「仅同步变更」（命令面板/状态栏菜单/接口树标题栏）：只有相对基线新增/已变更的接口进入导入包（`components` 模型整体随包上传；零变化不发请求；无基线按全量；纯模型变更退回全量）。「仅同步变更」与删除传播互斥——增量导入包是子集，开删除会误删未上传接口，`deleteUnmatchedResources` 在增量同步中一律忽略并提示。基线按 projectId 与 scope 两级隔离：切换项目相当于重置、互不污染；全量同步与 `--file`/`--endpoint`/`--tag`/`--path-prefix` 筛选同步各有独立分区，小范围同步不冲刷整项目基线；只有导入完全成功（无失败项）才回写基线。扩展接口树按基线给接口行标记「🆕新增/✏️已变更/✔未变化」并挂差异概览行，结果面板新增「基线」列与「本地基线差异」小节（含疑似过期清单）。新配置键 `syncBaseline`（默认 true）可整体关闭基线，core config / CLI schema / 扩展设置 / 「导出 CLI 配置」四处同步
- 跨运行解析缓存（#47）：CLI/Skill 的源码 CST 与依赖 jar 类信息缓存到磁盘，冷启动的 `scan`/`export`/`sync` 重复调用跳过未变文件的 java-parser 解析与已解析过的 .class 字节码解析。源码条目按内容哈希寻址（内容不变必然命中、修改必失效，绝无陈旧命中）；jar 条目按「jar 路径 + mtime + size」指纹寻址（同路径替换内容整包弃置重建）；解析失败的文件同样缓存失败记录，避免每轮重复失败解析。默认目录在 `os.tmpdir()/api2apifox-cache/` 下按项目根隔离；`--cache-dir`（配置键 `cacheDir`）可固定目录跨 CI 流水线复用（放项目内请加入 `.gitignore`），`--no-cache`（`cacheEnabled: false`）完全关闭。缓存文件损坏/格式版本不符时静默删除重建，绝不报错、绝不使用脏数据；缓存命中产物与全量解析逐字节一致（21 个样例文件的 spec/endpoints/warnings 全量比对测试固定）。实测 300 个源文件的项目：重复冷启动扫描从 ~1.1s 降到 ~0.67s；扩展端走进程内 `AnalyzeCache`，本缓存只接 CLI/Skill 冷启动链路

### Fixed
- 增量同步编排收敛为单一实现（Q-17）：CLI `syncProject` 与扩展 `syncToApifox` 此前各写一份相同的「baselineEnabled 判定 → diffBaseline → dirty 裁剪 → 零变化早退 → importClean 守卫 → updateBaseline 回写」编排，必须手工保持同步；现收敛为 `syncBaseline.ts` 的 `planBaselineSync`/`writeBackBaseline`/`importIsClean` 共享实现，两个入口只传各自的项目目标/范围参数，行为逐点不变；并有结构性断言防止任何一端回退回自实现
- jar 磁盘缓存写入合并与淘汰（Q-14）：此前每解析出一条 `.class` 条目即把该 jar 的全部缓存记录 gzip 重写一遍，K 个条目的冷跑累计 I/O 为 O(K²)；改为条目结果先合并进内存写缓冲、在 `dispose()`/`flush()` 按 jar 批量落盘一次（300 条目 jar 实测 300 次/~461KB 降到 1 次/~2.9KB），负缓存语义不变。jar 缓存目录此前无淘汰，jar 换内容（SNAPSHOT、版本升级）后旧指纹文件永久累积，现与 parse 缓存同口径——文件数超 2000 按 mtime 淘汰到 1500，首次写时触发一次
- 缓存文件与目录权限收紧（Q-15）：此前缓存文件沿用默认 umask（实测 `-rw-rw-r--`），而 slim CST 可重建几乎全部源码 token，多用户机器上暴露项目源码级信息；现缓存目录 `0700`、文件 `0600`（POSIX），parse 与 jar 两类缓存同口径

## 0.6.0 (2026-12-01)

### Added
- Spring 6 声明式 HTTP 客户端解析（#23）：`@HttpExchange` + `@GetExchange/@PostExchange/@PutExchange/@DeleteExchange/@PatchExchange`（`url`/`value` 作路径，`accept`/`contentType` 映射 produces/consumes；`@RequestParam/@PathVariable/@RequestBody/@RequestHeader` 参数语义与 Spring MVC 一致）。默认关闭——它是出站调用契约而非服务端接口，由设置 `apifoxHelper.includeHttpExchange` / 配置键 `includeHttpExchange`（环境变量 `API2APIFOX_INCLUDE_HTTP_EXCHANGE`）显式开启；开启后接口目录带 `client:` 前缀，与服务端 API 分目录避免混传
- Spring 条件路由文档化（#54）：同 method+path 的 `@RequestMapping`/`@GetMapping` 的 `params`/`headers` 条件被去重丢弃时，按 `conditionDocMode` 处理——`off` 仅告警、`description` 把被丢弃接口的条件写进保留接口的描述、`query` 再把可解析条件提升为必填 query/header 参数（单值 `name=value` 条件保守标注 `enum`）；条件表达式一律原文透传，不做求值
- JAXB 注解兜底（#57）：老 Jersey/JAX-RS 项目的 DTO 字段支持 `@XmlElement(name)`（JSON 属性名，优先级低于 `@JsonProperty`/`@SerializedName`/`@JSONField`）与 `@XmlTransient`（字段不进 schema）；其余 swagger 2 注解（`@ApiOperation(value/notes)`、`@ApiParam`、`@ApiResponses/@ApiResponse`、`@ApiModelProperty(value/example/required)`）在现有实现中已生效，本次补回归测试固定行为
- `api2apifox watch` 监听模式（#51）：递归监听项目内 `*.java` 变更（口径与扫描 `include`/`exclude` 一致，`target`/`build`/隐藏目录除外），防抖（默认 800ms）合并批量保存，变更后自动重新执行 `export` 或 `sync`（`--command export|sync`，默认 export）。单轮解析/同步报错只打印诊断并继续监听，不退出；运行中再次变更合并到下一轮，不并发；`Ctrl+C` 优雅退出并打印成功/失败轮次与变更文件数，`--watch-max-runs <n>` 供 CI/测试在 N 轮后正常退出。每轮走既有全量分析（增量解析留给 #9/#47），变更文件数仅用于状态展示。`sync` 模式每轮自动写 Apifox，必须显式 `-y/--yes`（或先 `--dry-run`），且不做删除同步（`deleteUnmatchedResources` 被忽略并提示），删除仍需单独跑一次 `sync`
- Gradle 项目依赖解析（#41）：解析 `build.gradle(.kts)` 的 `implementation`/`api`/`compileOnly`/`runtimeOnly` 依赖（字符串 `"g:a:v"` 与 `group/name/version` map 两种写法），从 `~/.gradle/caches/modules-2/files-2.1`（或 `GRADLE_USER_HOME`）定位 jar 并纳入类型索引；排除 `-sources`/`-javadoc`，显式版本优先、缺失时回退缓存最新版本；动态版本（`+`/`latest.integration`）与变量拼接版本给出 warning，不静默丢类型。与 Maven 通道并列，同名坐标 Maven 优先；Maven 项目产物零变化
- 多模块 Maven 工作区兄弟模块 `target/classes` 兜底类型解析（#42）：`discoverWorkspaceModuleClassDirs` 遍历工作区 `pom.xml`，把各模块已构建的 `target/classes`（或 `<build><outputDirectory>` 字面量）作为目录型类站点加入类型索引；同名类以本地仓库 jar 优先（版本确定性），目录仅在 jar 未命中时兜底。未构建模块给出 warning 不阻断；新增配置键 `workspaceModules`（扩展 `apifoxHelper.workspaceModules`，默认开启）。多模块项目无需 `mvn install` 即可还原跨模块 DTO 字段；单模块/未构建项目产物零差异
- 继承接口/抽象基类的泛型形参按具体类型实例化（#14）：`abstract class BaseController<T>` 的方法签名中引用 `T` 时，具体 Controller 写 `extends BaseController<User>` 即输出 `User` 与对应的 `$ref`，支持参数、请求体、返回类型与 `@ApiResponse` 额外响应体；多级继承逐级传递实参（`Mid<U> extends Base<U>` + `XController extends Mid<User>`）、可跨抽象基类与接口、嵌套泛型（`Base<List<User>>` 展开为数组）与多形参（`Map<K, List<V>>`）。继承时未给实参的形参无法推断，按原样保留并在 `warnings` 明示「泛型形参 T 未绑定」；非泛型继承的产物零差异
- `.apifox-helper.properties` 规则按模块目录隔离（#17）：规则文件所在目录即作用域，只有该目录下的源码才应用其规则（项目根规则对所有源码生效），同 key 命中时模块规则覆盖根规则；`properties.additional` 链式规则继承主文件目录；依赖 jar 等源码之外的类型只应用项目根规则。修复多模块仓库中 A 模块的目录/忽略/字段规则串到 B 模块造成的静默文档污染；单模块项目产物零差异
- Jackson `@JsonUnwrapped` 展平（#45）：注解字段不再生成嵌套 `$ref`，目标类型的字段（含 Bean Validation 约束、description、required）直接提升进父模型；支持 `prefix`/`suffix` 展平改名与递归展平，`enabled=false` 回退普通嵌套字段；展平字段与已有字段撞名时保留首个并告警，循环展平（A 展平 B、B 展平 A）有界截断并告警；被展平类型不再产出独立数据模型，未使用该注解的项目产物零差异
- `api2apifox doctor` 只读体检（#48）：逐项检查配置可读性、令牌鉴权（`GET /v1/teams`）、`projectId` 归属（不在时列出可见项目）、本地 Maven 仓库与依赖告警、干跑扫描计数，输出 `OK`/`WARN`/`FAIL` 与修复建议；只发 GET，绝不调用 `import-openapi`，不回显 token 明文。全部通过或仅有 WARN 退出码 0；存在 FAIL 退出码 1、失败信封 `error.code = DOCTOR_CHECKS_FAILED`，逐项结果在 `error.details.checks[]`
- 按业务模块/Tag 收敛 sync 范围（#61）：CLI 新增 `--tag <名称>` 与 `--path-prefix <前缀>`（`scan`/`export`/`sync` 通用，可重复，与 `--file`/`--endpoint` 组合时取交集）。`--tag` 命中接口归属 Tag（`@Api(tags)`/`@Tag(name)`）或 `x-apifox-folder` 目录名（配置 `rootFolderName` 时完整目录名与末段名都命中）；`--path-prefix` 按 `/` 段边界匹配 OpenAPI path。`result.scope` 返回实际范围（`type` 新增 `tag`/`path`，多筛选组合为 `selection`，`filters[]` 记录生效筛选），`scan` 与 `sync --dry-run` 的 `scope.endpointCount` 口径一致；定向 `sync` 只发送该范围的接口及其引用模型，不再出现全量未变化计数。同步报告（CLI HTML 与扩展结果面板）把 `ignored` 呈现为「未变化」，本次无变化时主标题显示「本次无变更」；数据载荷与汇总行仍保留原始 `ignored` 计数（汇总行新增同值别名 `unchanged`），兼容已有解析方
- 扩展命令「导出 CLI 配置 / 复制等效命令」（#11）：把工作区级 + 用户级合并后的有效设置单向映射为工作区根 `.api2apifox.json`（不写入 token；`projectName`/`teamName`/`schemaFolderName`/`baseUrl`/`enableCodeLens` 等扩展特有键不导出）；目标文件已存在时逐字段比较并列出漂移清单（含嵌套 `helperProperties.*` 与数组），确认后一键覆盖更新，非法 JSON 与缺字段同样先提示；也可只复制等效 CLI 命令。两端配置仍相互独立，导出不会引入反向读取
- 解析告警/同步错误接入 Problems 面板（#22）：全量分析后把可归属的解析告警写入 `apifox-helper` 诊断集合——`Controller.method: ...` 定位到接口声明行、`/abs/Foo.java: ...` 定位到文件首行，无文件/行信息的全局告警不生成空路径诊断；同步完成后把能按 `[METHOD] /path`（或结构化 method/path）归属到接口的导入错误以 Error 级挂到声明行。保存 Java 文件触发的防抖全量刷新会同步刷新解析诊断；单文件/单接口子集同步不覆盖其它文件的告警
- Java 文件保存自动同步（#21）：新增扩展设置 `apifoxHelper.autoSync`（默认 `off`，候选 `file` / `checked`）——保存 Java 文件后按与接口树刷新相同的防抖窗口（800ms）自动同步当前文件或接口列表已勾选的接口。同一文件内容指纹未变不重复上传（连续保存只同步最后一次）；任一同步（含「同步整个项目」）进行中时抑制自动同步并保留待同步，结束后补上，避免并发写同一项目；`include`/`exclude` 之外的文件（如 `src/test`）与工作区隐藏目录不触发。自动同步走不弹令牌/项目选择的静默客户端，不弹批量确认框、不打开结果面板、进度只进状态栏；结果走状态栏弱提示（6s 后恢复项目名），失败另给一条不阻断的通知（每分钟最多一次）带「查看日志」，明细写进「api2apifox」输出面板，不打断编码
- 异步返回类型解包（#55）：`CompletableFuture<T>`/`CompletionStage<T>`/`Callable<T>`/`DeferredResult<T>` 与 `ResponseEntity<T>`/`HttpEntity<T>`/`Mono<T>` 同等对待，逐层解壳渲染泛型实参（支持 `ResponseEntity<CompletableFuture<X>>` 这类嵌套）；`Mono<Void>`/`DeferredResult<Void>` 等按无响应体处理；裸包装类型（无泛型实参）降级为空 body 并告警、不抛错；`SseEmitter`/`ResponseBodyEmitter` 标注 `text/event-stream` 且不产出 body schema。解壳清单收敛到 `src/java/responseWrapper.ts` 一处常量，由 builder 与 schemaResolver 共用（修正此前 builder 漏解 `Flux`/`Optional`、resolver 漏解异步类型的两处漂移），`Flux`/`Optional`/`Page` 既有口径不变
- Apifox 开放 API 客户端自动重试与退避（#46）：`429`/`502`/`503`/`504`、导入接口的 `403`「他人正在导入」互斥冲突、以及连接建立前失败的瞬时网络错误（`EAI_AGAIN`/`ENETUNREACH` 等）默认再试 2 次，指数退避 1s、3s，响应头 `Retry-After` 优先于退避；重试次数可配（CLI `--retry-count`、配置键 `retryCount`、扩展设置 `apifoxHelper.retryCount`，默认 2，`0` 完全关闭）。重放边界：只有「请求体尚未发出」的失败与幂等请求（`GET`/`HEAD`）才重放，`import-openapi` 的连接中途断开、读体失败与超时一律不重放；取消信号触发时不重试并立即返回。每次重试都记入 JSON 信封 `warnings`（失败信封同样带上）与扩展同步结果，`--timeout-ms` 仍只约束单次尝试
- 接口树右键与命令面板新增「复制为 cURL」（#50）：一键生成可执行 cURL——path 参数填占位值、query 参数按类型给示例值（如 `?page=1&size=10`）、必填 `@RequestHeader` 生成 `-H` 占位；POST/PUT/PATCH 携带 `-X` 与 `Content-Type`（复用 `consumes` 口径），JSON body 骨架复用同步链路的 schema（hidden/JsonIgnore/规则过滤同步生效）取前 3 个代表字段；multipart/form-data 走 `-F` 占位。请求主机由新设置 `apifoxHelper.baseUrl` 配置（默认 `http://localhost:8080`）；body 超过 4KB 自动截断并提示改用 OpenAPI 导出
- 字段级 `@Deprecated` 透传 OpenAPI schema property（#59）：DTO 字段/record 组件上的 `@Deprecated` 映射为该 property 的 `deprecated: true`，javadoc `@deprecated` 文本原文拼接进字段 description，引用类型经 `allOf` 包装承载；源码解析与依赖 jar 字节码（`Deprecated` 属性 / `RuntimeVisibleAnnotations`）两条路径均支持
- OpenAPI `info.version` 可配置化（#53）：新增 CLI 配置文件键 `openapiInfoVersion`、CLI 覆盖项 `--openapi-version` 与扩展设置 `apifoxHelper.openapiInfoVersion`；未显式配置时自动读取项目根 `pom.xml` 的 `<version>`（剔除 `-SNAPSHOT` 后缀），缺失/畸形时静默回退历史默认 `1.0.0`
- 解析接口鉴权注解并写进接口文档（#49）：支持 `@PreAuthorize`/`@PostAuthorize`/`@Secured`/`@SaCheckPermission`/`@SaCheckRole`/`@RequiresPermissions`/`@RequiresRoles`，类级（含继承链父类）与方法级同时列出、表达式/权限串原文透传不解析语义；默认在 operation `description` 尾部追加「鉴权要求」小节，配置 `securityDocMode: "extension"` 可切换为 OpenAPI 扩展字段 `x-permission`/`x-roles`；不生成 `security`/`securitySchemes` 全局声明，无鉴权注解的接口产物零差异
- 解析 `@RestControllerAdvice`/`@ControllerAdvice` 的 `@ExceptionHandler` 为 OpenAPI 错误响应（#38）：`@ResponseStatus` / `ResponseEntity` 状态码映射、返回类型经 schemaResolver 还原错误体、`basePackages`/`basePackageClasses`/`assignableTypes` 作用域收窄、与方法级 `@ApiResponse`/`@ResponseStatus` 合并去重（方法级优先，advice 的 200 不覆盖内置成功响应，冲突告警）
- 发版流程支持 Open VSX：配置 `OVSX_PAT` secret 后，`v*` tag 会同时发布到 Open VSX（Cursor / Windsurf / VSCodium 市场）；未配置时自动跳过
- `CHANGELOG.md`；Marketplace 侧栏补全 `homepage` / `bugs` 链接

### Changed
- CI 的 CLI 与 Skill 运行时任务在 Node.js 20 / 22 矩阵上验证
- CI 与发版工作流升级到 `actions/checkout@v5` / `actions/setup-node@v5`
- `engines.node` 与文档统一为 `>=20`；README 修正 Cursor 安装说明（扩展未上架 Open VSX 时用 vsix），补充 Skill 升级/卸载/离线安装与 Windows 示例

### Fixed
- 扩展端兄弟模块 `target/classes` 索引随重新编译失效（Q-12）：缓存的目录指纹改为递归收集 `.class` 的数量与最大 mtime，原地重写 class 文件（父目录 mtime 不变）也会触发索引与 `AnalyzeCache` 重建，避免同一 VS Code 会话里继续输出并同步旧 DTO schema
- `@ApiParam(example)` 现在会写进 OpenAPI parameter 的 `example`（#57）：此前只读取了 `description`，swagger 2 参数示例被静默丢弃；优先级 `@Parameter(example)` > `@ApiParam(example)` > `@Schema/@ApiModelProperty(example)`
- `watch` 的 include/exclude 判定改用与扫描链路相同的 micromatch（fast-glob 内部引擎，Q-10）：花括号（`{src,test}`）、extglob（`@(main|test)`）、字符类与反斜杠路径写法现在与 `scan` 语义一致；此前手写正则只支持 `*`/`**`/`?`，这些写法会静默漏掉本应监听的变更
- 纯 Gradle 项目不再因缺少 Maven 仓库而跳过依赖解析（Q-11）：Gradle 坐标收集与缓存 jar 定位从 `repos.length` 门禁中移出，机器上没有 `~/.m2` / IDE 本地仓库时也能从 `~/.gradle` 缓存解析依赖类型
- 扩展端接上 `workspaceModules` 与 Gradle 依赖解析（#42 / #41，Q-8 / Q-9）：扩展自己的 `buildJarClassIndex` 现在把工作区兄弟模块已构建的 `target/classes` 作为目录型类站点、并把 `build.gradle(.kts)` 坐标按 `~/.gradle` 缓存定位到的 jar 交给 `JarClassIndex`，与 CLI 走同一套解析实现。此前两条链路只接在 CLI，VS Code 里 `apifoxHelper.workspaceModules` 是空转设置、Gradle 项目也解析不到依赖类型。`apifoxHelper.workspaceModules` 同时纳入设置监听（改动触发接口树刷新），索引指纹包含目录型类站点与开关状态，切换后不复用旧索引
- `.gitattributes` 只将 `runtime/*.cjs` 标记为二进制，`release.json` 恢复文本以便 diff 可读
- 条目数超 65535 的 fat jar 不再静默截断依赖类型索引（#52）：central directory 改为解析到目录区耗尽为止，不再受 EOCD 的 16 位条目数限制；同时识别 zip64 EOCD locator/record（`PK\x06\x07`/`PK\x06\x06`）读取真实条目数与 8 位 cd 尺寸/偏移。条目数与声明不一致、或 central directory 中途签名不符/记录被截断时，`warnings` 给出可定位的告警（含 jar 路径、实际/声明条数、中断原因与「zip64 或文件损坏?」提示）；条目数小于 65535 的既有 jar 索引结果与告警均不变

## 0.4.0 (2026-11-04)

### Added
- Agent Skill `api2apifox`：自带完整 CLI 运行时，`npx skills add duyiliu/api2apifox --skill api2apifox -g` 安装即用，不需要 npm 全局安装
- `scripts/build-skill.mjs` / `scripts/check-skill.mjs`：Skill 运行时构建与版本/哈希校验，CI 与发版流程强制执行
- `scripts/release.mjs`：统一版本发版准备（同步两个 `package.json`、重建 runtime、更新文档版本示例）
- CI 新增 Skill 运行时任务；CLI 集成测试纳入 CI 与发版流程

### Changed
- 扩展与 Skill 统一版本号：同一个 `vX.Y.Z` tag 同时发布 VSIX 与 Skill zip
- 项目名称统一为 api2apifox（仓库与 Marketplace ID `duyiliu.api2apifox`；`apifoxHelper.*` 配置/命令前缀与 `.apifox-helper.properties` 文件名保持兼容）
- 发版工作流同时发布 VS Code Marketplace 与 GitHub Release（附 `api2apifox-<版本>.vsix` 与 `api2apifox-skill-<版本>.zip`）

### Removed
- 停止单独发布 npm 包 `@duyiliu/api2apifox`（registry 上既有版本已标记 deprecated）；`packages/cli` 转为 Skill 的内部构建源

## 0.3.0 及更早

见 [GitHub Releases](https://github.com/duyiliu/api2apifox/releases)。
