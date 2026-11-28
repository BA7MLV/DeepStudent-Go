# 服务器模式：浏览器存储归属与迁移基线

服务器 SQLite 和文件是正式业务事实的唯一权威。以下登记按写入者与**可清理边界**划分；「目标」不等同于「已退役」。未列入清理白名单的旧数据一律保留，不因缺少回执推断可以重送或删除。

| 入口、字段或键 | 归属与来源 | 当前用途 / 保留与清理边界 |
| --- | --- | --- |
| `wangke:rail-collapsed`、`bot-panel-open`、`wangke-study-assistant-{position,size}` | 设备 UI；布尔值或坐标/尺寸 | 浏览器本地，不上传；退出和缓存清理不动 |
| `wangke-settings` / 历史 `wangke-cloud-settings-<owner>` | 混放：账号偏好、模型映射、旧凭据及旧同步设置 | 旧数据不是在线业务基线。不可整键当缓存删，不纳入普通原稿导出；仅在明确迁移入口按字段读取。新登录会话不再写全量账号设置到 localStorage |
| `preferences` / `libraryPreferenceKeys` | 服务端账号值：`contextWindow`、`asrConcurrency`、`thinkingEnabled`、`thinkingEffort`、`captionScale`、`agentRounds`、`agentInstructions`、`danmakuEnabled`、`customRates`、`shortcuts`、`theme`、`uiLanguage`、`accentColor`、`fontScale`、`dynamicColor`、`studyTrackingEnabled`、`studyIdleMinutes`、`htmlRemoteAssets`、`favorites`、`savedModels`、`userName` | 已确认值和新编辑状态都驻当前账号会话内存；旧命令不进入叠层。主题/语言归账号，鉴权前取系统默认 |
| 不在偏好协议的 `providers`、`{asr,llm,vision,decision}Model`、`jev`、`bilibiliCookie`、`syncEnabled`、`syncEndpoint`、`syncToken` | 服务端模型/连接配置或需要保全的旧版值，不是设备 UI | 模型配置由服务器下发脱敏视图；旧凭据不进入偏好命令、通用缓存清理或原稿导出 |
| `wangke-model-meta`、历史 `wangke-model-list`；当前模型目录/发现结果 | 可重建：公开 `models.dev` 目录与会话内私有发现 | 只有公开目录沿用 `wangke-model-meta` 缓存键；私有发现不写 `wangke-model-list`。明确清理删除这两个缓存键与当前会话发现结果，不影响服务端模型配置 |
| 历史 `deepstudent-chat-notifications` 的 owner/unreadIds、`wangke-library-navigation` 的 entries/index | 私有视图历史 | 不再读写这两键，新状态驻账号内存；只清这两个确知的旧键，不清整个 storage |
| 历史 `plugin-draft:*`、`wangke-chat-draft-owner`；当前插件、题卡草稿与练习/复习选择 | 草稿是用户原稿，选择和标签标识只是视图状态 | 新稿和选择只驻当前账号页面内存，可同页重挂；退出可导出新稿，选择不进入恢复包。历史 sessionStorage 项不读、不写、不删，不当作新账号的原稿导出 |
| Workbox 预缓存、`app-demand-assets`、`handout-preview-fonts`、`pdfjs-cmaps-fonts`、`pdfjs-worker`、`app-shell-html-public-v2`、`wasm-runtime-public-v2` | 公开构建文件与无查询参数的根外壳；不存 API、账号数据或 config.js | 由构建图/显式同源路径选择；缓存有按类期限、条目或字节上限。旧 `app-shell-html` / `wasm-runtime` 不再匹配。明确清理可删除指定公开运行时桶和这两个退役桶；不遍历删除其他应用空间或在线 SW 的预缓存 |
| `/api/*`、私有文件、视频 Range | 经授权的服务器返回 | `no-store`；课程、Bot 文件和项目图片的按需 Blob 读取共用账号内存缓存（128 项 / 32 MiB / 4 并发），304 也要鉴权。已观察到的拒绝关闭同 URL 的预览，账号失效回收对象 URL。大文件不为缓存额外保留一份 |
| 普通 Bot 会话的私有文本草稿 (`bot_text_drafts`) | 服务器 SQLite 的独立草稿，不属于消息、模型上下文或任务 | 打开所属会话时读原版本；用户明确保存/恢复/删除。刷新不回填，恢复只填空输入框；不用发送来保全。每会话一份 ≤32,000 个 UTF-16 代码单元的草稿；其他会话类型、附件和交互目标不在此协议中 |
| 课程聊天及讲义手动块编辑 (`editor_drafts`) | 服务器私有草稿；课程聊天只存无项目/附件/交互/临时技能的文本；讲义保存文件引用、正文指纹、块位置及精确输入 | 草稿另存不发布正稿；退出逐项选择，仅保存符合条件且不覆盖现有服务器草稿的项；刷新不自动恢复。讲义只允许把匹配原件及正文版本的草稿填入未改动编辑器。设置页可导出这两类草稿，包括原目标不再可打开的草稿 |
| 设置 → 数据 → [断点续传](file-upload-sessions.md) | SQLite 记录已确认偏移和回执，上传会话保存分块；未上传字节仍在用户选择的源文件里 | 刷新、重连和退出不会续传或发布；恢复必须重新选择并验证原件，发布是另一项显式操作。不会取代已有文件，也不处理旧浏览器字节 |
| 当前页 Bot / 助手 / 课程问答 / 制品编辑、未确认的 Bot 草稿保存和发送 | 会话内存为主，退出审查按生命周期读取；恢复包只在用户请求导出时生成 | 可以留在页面或导出。符合条件的 Bot 文本可另存服务器；附件不被「保存文本草稿」覆盖。下载保留原始字节；Bot 发出后原稿保留到确认收到匹配的消息回执，退出不重送或取消已受理的工作 |
| 课程聊天待发 / 未确认发送、直接任务准入、讲义待提交 / 未确认保存 | 原文、附件原件、冻结请求及状态只驻当前 `AccountLifetime`；课程队列同页可显式重试原请求 | 退出分别列出尚未发送与未确认项，可留页、导出或明确放弃；审查及撤销期间不派发后续提交，也不取消已经受理的任务。不跨刷新重建 FIFO；缺回执不能激活旧操作 |
| 学习时长和学习命令（含批注、会话、技能、卡片） | 未提交的计时增量、原 `expected`、操作 ID、附件和未确认回执只驻当前 `AccountLifetime` | 按待提交、待确认、冲突、回执待核对列入退出导出。后台只查已尝试命令的只读回执，不补交；同页显式重试仍用原命令。旧账号的计时回调不会接触磁盘或新账号 |

## IndexedDB 与 OPFS

`wangke-cloud-projection-v2-<owner>` 内仍混有如下不同性质的数据。`wangke`、`wangke-cloud-<owner>`、`wangke-cloud-executor-<owner>` 是旧源，不可按表同名推断其内容可重建。旧 OPFS 仅在显式导入路径中读取；导入、导出都不得后台运行。

| 表 / 键 | 当前写入者与数据 | 删除或保全规则 |
| --- | --- | --- |
| `videos`, `folders`, `courseFiles`, `segments`, `subtitleTracks`, `frames`, `covers`, `materialBlocks`, `materialInk`, `handouts`, `cards`, `skills`, `skillRefs`, `studyDays`, `comments`, `danmakus`, `chats`, `chatSessions`, `preferences` | 旧 `cloud/sync` 投影；当前登录、显式读取和回执核对走按需账号内存，不回填旧表 | 缓存清理仅清当前投影库中白名单；同名旧库不按投影处理，`files`、历史命令、旧附件及不明元数据独立保全 |
| `files` | 历史混放服务器引用与本机原始字节；当前服务器文件元数据按精确键读取 | 不在清理白名单内；换代、重置及服务端同键更新/墓碑均不修改旧表，不从旧表回填私有视图 |
| `_projectionStage`、`_cloudMeta` 的 `cursor` / `revision:*` / `records-epoch` | 同步暂存、接收游标、服务器行版本与读取代次 | 与投影一同失效，不单独清理或给旧命令补代次 |
| `_fileCache` / `_fileCacheMeta` | 历史已下载副本、etag / size / usedAt | 新代码不读写；只清当前投影库中的这两张表，不影响 `_cloudBlobs` |
| `_learningCommands` | 历史 `sequence` / `operationId` / `state`、原 `request`（含 expected/epoch）、原稿/附件/未知结果 | 不再写入；只供查看、导出、按原 ID 查回执。缓存清理不删除 |
| `learning-completed:*` / `learning-discarded:*` | 已结算收据及用户放弃提交时留存的原始 request | 恢复证据，非缓存，不自动清理 |
| `resource-command:*` / `resource-completed:*` / `resource-archived:*` / 历史 `resource-server-scope` | 旧 operation / scope、Blob、重试状态、完成摘要、归档及观察到的 scope；新命令住当前 `AccountLifetime` | 历史原稿与完成摘要不自动读入活动日志或清理；查看回执用独立只读入口，不触发文件协调，也不提供合并提交。scope 不能给遗留命令补身份 |
| `preferences-command:*` / `preferences-migration:*` / `preferences-resolved:*` / `preferences-sync-error` | 原 preference CAS/已转换历史/人工处理证据/错误诊断 | 不能以重新读取的账号偏好自动替换旧 expected；旧混合事务保全；诊断不会授权写入 |
| `task-command:*` / `session-queue:*` / `session-draft:*` | 历史冻结请求、待确认准入与本地输入 | 不再写入或恢复到会话队列；旧原稿（包括有服务器引用的本机附件）保全、不重放；服务器回执只读 |
| `task-generation:*` | 历史映射；任务精确核验现只认当前账号生命周期内存中的准入证据 | 旧键不读、不删；新页面没有证明时按命名范围只读服务器 |
| `handout-edit-draft:*` / `library-import` | 讲义原基线与草稿 / 用户显式导入快照、文件映射、上传工作状态及历史设备设置 | 原稿留存。含旧设置的导入工作状态不纳入普通导出，不由缓存清理删除 |
| `_widgetStates` | 历史结构化互动输入和展示状态 | 服务器模式新交互只驻当前页账号内存；旧行不载入、不修改，只显式导出，不能按消息投影清理 |
| `_cloudOutbox`, `_cloudBlobs`, `_historyRecovery`, `_historyTransactions`、未识别的 `_cloudMeta` 键 | 旧事务/原始 Blob/索引、历史事务/回执和不确定来源 | 保留、不自动重放、不静默迁库；需独立核对和保全 |

## 实测基线与待验收

- 初始生产构建：入口 1 JS / 约 310 KB gzip，首屏 45 JS / 约 594 KB gzip；Slow 4G（150 ms、1.6 Mbps）+ 4× CPU 实测启动请求 7 JS / 371111 gzip bytes。附件/退出改造后一次重测为入口约 311 KB、首屏约 594 KB、372206 gzip bytes（+1095 B），对照保留构建图与弱网测量而不只看暖启动中位值。
- `test:loading` 的真实 API/SQLite 夹具（1000 消息、8 文件）：0/150 ms 人工延时均为登录阶段 0 条全账号 records page、0 次附件 GET；读取只按显式页面/精确键。附件并发按需合并，首次 200、同会话验证可 304，换生命周期必须全量 GET；下载后 `_fileCache`/`_fileCacheMeta` 新记录为 0。
- 阶段构建（文件围栏、历史只读回执）：入口 1 JS / 307 KB gzip，首屏 44 JS / 592 KB gzip。相同弱网/CPU 设置，三次中位 FCP/LCP/hydration 为 40/848/345 ms，启动 JS 7 个 / 360 KB gzip。
- 阶段构建（Bot 私有文本草稿与退出审查）：入口 1 JS / 308 KB gzip，首屏 46 JS / 595 KB gzip。相同设置三次中位 FCP/LCP/hydration 为 40/832/341 ms，启动 JS 7 个 / 361 KB gzip；启动预算通过，非全阶段验收。
- 阶段构建（退出派发暂停、认证代次与插件/题卡草稿）：入口 1 JS / 308 KB gzip，首屏 46 JS / 596 KB gzip；同设置三次中位 FCP/LCP/hydration 为 40/864/346 ms，启动 JS 7 个 / 362 KB gzip，预算通过。相对此轮之前的 307/595 KB、76/848/349 ms 基线，gzip 入口/首屏各约 +1 KB，FCP/LCP/hydration 分别为 −36/+16/−3 ms（实验室快照，非线上趋势）。
- 阶段构建（学习命令和计时内存化）：入口 1 JS / 308 KB gzip，首屏 45 JS / 595 KB gzip，预算通过；同设置三次中位 FCP/LCP/hydration 为 40/880/338 ms，启动 JS 7 个 / 362 KB gzip。相比上一阶段，入口大小不变，首屏少 1 JS / 约 1 KB gzip，FCP/LCP/hydration 分别变化 0/+16/−8 ms（实验室快照，非线上趋势）。
- 写入：偏好逐字段 CAS，学习、资源和聊天仅当前生命周期可以提交或进入待确认视图；历史入口只查原 ID。真实恢复覆盖旧标签拒写、原稿保全、新标签可写。通用文件上传、删除、显式迁移均拒绝缺代次/旧代次；流式上传已验证在写入前换代不会发布文件。上述结果不表示所有入口已审计完成，或所有过渡日志已退役。
- 整合阶段构建（账号内存投影、资源日志、编辑草稿和分块续传）：入口 1 JS / 309 KB gzip，首屏 45 JS / 598 KB gzip；Slow 4G + 4× CPU 三次中位 FCP/LCP/hydration 为 92/900/377 ms，启动 7 JS / 365 KB gzip。预算通过；相对前一阶段为 +1/+3 KB、+52/+20/+39 ms，属同设置实验室测量，非线上趋势。
- 本轮生产构建：入口 1 JS / 310 KB gzip，首屏 46 JS / 599 KB gzip，启动预算 3/3；相对 307/595 KB 对照分别约 +3/+4 KB。Slow 4G + 4× CPU 下启动 7 JS / 373,492 gzip bytes，三次 FCP/LCP/hydration 为 356/8,312/7,731、72/880/339、40/864/333 ms；中位 72/880/339 ms，相对 76/848/349 ms 对照为 −4/+32/−10 ms。保留慢样本，不把中位值当线上趋势或尾延迟验收。
- `test:data-delivery:sync` 在 Chromium / WebKit 禁用浏览器持久化，启动和范围读取零写入尝试；`test:loading` 验证代次变化与延迟响应不回落到磁盘。验收范围不包含旧库全量导入、所有页面的离线可用性或所有领域的端到端故障组合。发布拓扑不变。

## 阶段故障矩阵

| 场景 | 应有结果 | 验证入口与限制 |
| --- | --- | --- |
| 旧标签跨代写入；同原 ID 的回执还在 | 写入围栏先于幂等检查；读回执不改变草稿、命令或任务 | `test:api`（线程、参与者、消息、反应、审批、运行控制、Bot 文本草稿与只读原回执）；`test:release-recovery` 24/24，实际关闭 API、恢复旧 SQLite 和文件并重启：旧 Cookie 仍可读，Remote 学习、偏好、资源、委托与 REST 文件写被拒绝，历史回执只读，缺失回执不重建，新登录可提交和下载。普通重启不换代；不是生产 Linux/反代验收 |
| 项目/资源 REST、Remote 命令或直接模型请求缺代/旧代；处理途中换代 | 拒绝写入；旧代不可发布文件、凭据、回执或用量；查询历史回执不推进文件意图 | `test-project-write-generation.mjs`（14 个 REST 写入口与上传发布）；`test-remote-write-generation.mjs`（账号、代次、迟到发布与按 ID/CAS 显式恢复）；`test-model-gateway-http.mjs`（供应商调用与记账）；这些注入测试不等同于实际备份恢复 |
| 认证响应缺少写入代次 | 仍可按需读取；登录或会话认证未给出代次时，`recordHead`、投影刷新和重连都不能授予写入资格 | `test:account-lifecycle:e2e` 双浏览器：真实 SQLite 中命令数不变；读取课程后，偏好、Bot、学习、资源、任务五类尝试未发写请求 |
| 缺默认档案、记忆任务或认证代次 | GET 不补写默认项；认证探测不生成写入代次 | `test-read-only-bot-defaults.mjs`：另一 SQLite 连接持有写锁时，档案、记忆管理与认证探测仍可读，SQLite 和文件不变 |
| 旧插件 HTTP 与 Board 目录读取；首次保存；发布前换代或撤销 | 读取不初始化布局或状态；写请求复核原凭据及代次，首次保存仍比较原内容与修订；退役布局入口拒写 | `test-plugin-platform.mjs`、`test-board-bootstrap.mjs`、`test:board`：SQLite 写锁下可读、缺代/旧代拒写、同代 CAS、旧布局 POST 404。暂停实际意图提交后的插件 REST/Board 发布，撤销原 Cookie 后均返回 401，不切换用同账号有效 Bearer；插件发布前换代返回 409。正式文件不变，已受理意图仍 pending，只读请求不推进 |
| 浏览器带未提交原稿断网，在服务器换代后重连 | 只读识别新数据代次；旧页写代次不变，不派发或重写原稿 | `test:account-lifecycle:e2e` Chromium/WebKit：偏好、学习、资源和任务原稿不变（资源原件逐字节比对），零写请求且 SQLite 相关表计数不变。此项通过注入换代验证浏览器行为；实际备份恢复测试另在 API 层验证，不合并计作同一次端到端故障 |
| 普通 Bot 文本保存已提交、响应丢失；另页先保存 | 原操作身份、文本和 `expected` 不变；冲突不写新版本且不覆盖本页文字 | `test:bot-composer:e2e`；`test:api` 校验精确收据与删除后版本，确认无消息或任务发布 |
| 退出前检查；撤销回执不可验证 | 可导出、留在页面或明确放弃；附件逐字节保留；无退出通知或自动提交 | `test:bot-composer:e2e`（页面原稿、Blob、在途原文、错误 nonce 回执与显式同 nonce 重试）、`test:account-lifecycle:e2e`（真实 Cookie/撤销与跨标签） |
| 项目 Bot 选中文件后，哈希计算跨过退出审查 | 导出原始字节；即使留页，审查前发起的尚未派发请求也不再获准上传 | `PROJECT_ATTACHMENT_ONLY=1` 的 Bot composer E2E 经 Chromium/WebKit 验证，零上传准入、零文件发布 |
| 普通历史返回 vs 原生 BFCache | 重新鉴权才显示私有视图；实际挂起且恢复时不得显示旧 DOM | Chromium 用 `REQUIRE_NATIVE_BFCACHE=1` 验证真实停驻、恢复、旧生命周期失效和重新鉴权；WebKit headless 只命中普通历史返回。两端另测合成 `persisted` 事件，不把它算成原生证据 |
| 清缓存；临时断网或鉴权失效 | 只清明确可重建项，在线按范围重读，历史原稿保留 | `test:account-lifecycle:e2e` 双浏览器实测清缓存后重读课程和文件，同键墓碑无本机回填，换代和重置清理逐字节保全旧 `files`；尚非全域清缓存与换账号验收 |
| 同页完成任务；另开标签恢复终态 | 同页按回执精确键核对；另页只读命名范围，不依赖旧磁盘证明 | `test:chat:server-ui` 双浏览器核对实际请求及旧证据无修改 |
| 课程聊天响应丢失、退出审查、刷新及另一标签争用 | 同页保留原文和附件，有回执不重送、同页显式重试用原请求；刷新及另一标签无提交资格 | `scripts/e2e-session-queue.mjs` 双浏览器：退出时前一任务终态不触发下一条；留页后可显式发送。两条待保存偏好仅点选的 ID 写入；审查前停在回执查询的请求在留页后仍零写入。历史队列原 ID 查询只用 GET，旧记录和附件字节不变 |
| 上一笔讲义保存已受理，退出审查期间完成 | 未派发的下一笔保留原稿，无操作 ID；不取消或重送已受理的保存 | `test:handout:demand` 双浏览器、真实 Node 执行器和 SQLite：第一笔完成，第二笔零提交，退出导出逐字保留空白 |
| 课程聊天或讲义另存私有草稿；确认响应丢失 | 退出只保存选中项，不生成消息或任务；新页显式还原，不覆盖输入；检查回执只发 GET | `test:editor-drafts:e2e` 与 `test:handout:demand` 双浏览器、真实 SQLite；缺代/错代和 CAS 冲突无新命令，同 ID 重试单一回执 |
| 上传分块已确认但其响应丢失；浏览器刷新、服务进程中止或换代 | 用 SQLite 确认偏移，只在用户选中完整原件并主动恢复时上传续段；旧代不可提交分块或发布 | `test:file-upload-sessions` 与 `test:file-upload-sessions:e2e`；双浏览器实测重启后从 2,097,152 字节开始只补传 17 字节，下载和 Range 比对原字节。目标反代和设备实测未覆盖 |
| SQLite 已确认一笔学习命令，响应丢失；第二笔在退出审查前等待 | 第一笔只读查询同代原回执并核对精确键；第二笔可导出，留页后仅显式重试可发出。刷新或换账号不恢复活动命令 | `test:study-time:demand`、`test:study-time:tracker` 双浏览器；`test:data-delivery:sync` 验证核对失败保留原稿、不写投影，`test:loading` 核对墓碑、修订及 A → B → A，历史行不变 |
| 插件视图重挂、A → B → A 或刷新；题卡收到不同的确认答案 | 仅同页同一账号生命周期可恢复；退出可导出；题卡仅在确认值匹配时释放原稿，历史键不动 | `scripts/e2e-plugin-frame-lifecycle.mjs` 双浏览器验证真实沙箱宿主重挂、旧账号迟写拒绝和刷新；`test:account-lifecycle:e2e` 双浏览器用实际 `QuizCard` 验证输入、两种确认快照及旧键字节不变 |
| 生产构建的 PWA 缓存与整站历史返回 | 私有响应不进入 SW 缓存，撤销后不可恢复旧私有视图；清缓存后按需重读 | `e2e-production-browser-storage.mjs` 双浏览器（Chromium 原生 BFCache、WebKit 普通历史返回）；`e2e-pwa-demand.mjs` 双浏览器；PWA 更新提示在 Chromium 的模拟接管测试中保留输入直到用户主动刷新 |
| 生产构建同页 A → B → A | 旧文档在重载前隐藏；新文档必须等真实认证结果才显示对应账号的私有资料，切换不写业务 | `REQUIRE_NATIVE_BFCACHE=1 tsx scripts/e2e-production-browser-storage.mjs`：同一份产物在 Chromium/WebKit 中均完成两次切换，暂缓新文档认证时无私有视图，认证后不呈现另一账号资料，零写请求、零页面异常。B 使用隔离 SQLite 测试会话，不表示产品提供多管理员登录 |

发布验收尚有缺口：Typert 两份 JS 有归属待确认的工作区改动，`check:remote` 未通过，未再生成覆盖；真实 Swift/API 集成已过，但当前 Command Line Tools 环境不能运行 XCTest。物理设备、真实 Linux/反代（包括大文件续传与私有响应缓存）未验证，本机 Docker daemon 不可用。实际备份恢复后携带所有页面原稿的组合验证仍未完成。
