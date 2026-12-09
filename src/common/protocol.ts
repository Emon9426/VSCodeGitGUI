/**
 * Webview 通信协议 —— 两侧共享（设计方案第 8 节）。
 * 请求-响应：Webview 生成自增 id，扩展侧回 res 携带同 id。
 * 事件：扩展侧主动推送。
 */
import type { GraphScope, ProjectInfo, PullSummaryEntry, PullSummaryHistoryItem, PullFileStatMap, RepoMeta, RepoState, Commit, CommitDetail, DiffPayload, WorkState, MoveDetect } from './models';

export interface ConfigDto {
  language: 'auto' | 'zh-CN' | 'en';
  dateFormat: 'datetime' | 'relative' | 'iso';
  rowHeightPx: number;            // 20 / 24 / 28
  graphStyle: 'curved' | 'angular' | 'github';
  graphColumnWidth: number;       // 120–260
  /** 图形默认分支范围（Issue #24；SourceTree 样式收窄为两档）：all=所有分支 / current=当前分支；远程可见性另由 graphShowRemote 控制 */
  graphBranchScope: GraphScope;
  /** 图形默认是否包含远程引用（SourceTree「显示远程分支」勾选；旧配置值 local 归一化为 all+false） */
  graphShowRemote: boolean;
  /** 侧栏分支按 `/` 前缀分组（Issue #24 / #23） */
  branchGroupByPrefix: boolean;
  maxTagChips: number;
  showRemoteChips: boolean;
  detailPanelPosition: 'bottom' | 'right';
  commitPageSize: number;
  maxAutoLoad: number;
  fetchPrune: boolean;
  /** 网络操作无输出空闲超时（秒；0=关闭）——F2/Issue #6 看门狗，防连接停滞无限挂起 */
  netStallTimeout: number;
  /** 操作后快速校验：quick=本地探针（默认）/ deep=pull+push 附 ls-remote 远端确认 / off=关闭 */
  opVerify: 'quick' | 'deep' | 'off';
  defaultPullStrategy: 'merge' | 'rebase' | 'ff-only';
  logOrder: 'topo' | 'date';      // topo=走线规整（默认）；date=大仓库 log 更快
  // Commit 功能（v0.7）
  aiEnabled: boolean;
  aiLanguage: 'auto' | 'en' | 'zh-cn';
  aiLearnFromHistory: boolean;
  aiUseWorkspaceInstructions: boolean;
  /** #37：错误后自动发起 AI 诊断（gitboard.ai.autoFix，默认开；执行仍全人审） */
  aiAutoFix: boolean;
  commitClearMessage: boolean;
  commitPushAfter: boolean;
  startView: 'graph' | 'work' | 'last';
  /** Pull/Fetch 后弹窗显示拉到的纯净提交摘要（v0.13） */
  pullFetchSummary: boolean;
  /** #106：推送需要先拉取时（本地落后/被拒）不再询问，自动走「拉取并推送」链（仅显式推送后触发） */
  autoPullOnReject: boolean;
  /** 通知区默认宽度 px（#22 B1，320–560）：拖拽记忆（globalState）优先于此配置 */
  notifyWidth: number;
  // 创建 Pull Request（Issue #61）
  /** 自定义创建 PR 链接模板（占位 {from}=当前分支 /{to}=目标分支；空=按 remote 自动检测） */
  prUrlTemplate: string;
  /** 创建 PR 默认目标分支（空=自动探测远端默认分支） */
  prTargetBranch: string;
}

export type OpKind = 'fetch' | 'pull' | 'push' | 'reset' | 'checkout'
  | 'stage' | 'unstage' | 'discard' | 'discardClean' | 'commit'
  | 'resolveConflict' | 'commitNoEdit'
  | 'mergeAbort' | 'mergeContinue' | 'resolveDelete'
  | 'tagCreate' | 'tagDelete' | 'tagDeleteRemote' | 'tagPush'
  | 'branchDelete'
  // 文件页操作（v0.14）：移动/重命名同为 git mv（重命名=同目录）；删除=git rm（未跟踪走 fs）
  | 'moveFolder' | 'renamePath' | 'deletePaths'
  | 'refresh';   // v0.9.2：refresh 纳入统一进度模型（无取消、秒级）

export interface OpProgress {
  t: 'opProgress';
  opId: number;
  kind: OpKind;
  text: string;       // 最近一行进度（已本地化前缀）
  pct?: number;       // 0–100
  /** 排队中（Issue #7 双队列）：入队未执行的可见性——本地 op 入队即有反馈，不再"点了没反应" */
  queued?: boolean;
  /** 同道同仓库前方排队的 op 数（queued=true 时有效） */
  position?: number;
}

export interface OpResult {
  t: 'opResult';
  opId: number;
  kind: OpKind;
  ok: boolean;
  message?: string;
  outputTail?: string;   // 失败时的 stderr/stdout 尾部
  /** 操作后校验（Issue #6 后续）：warn=退出码 0 但状态与意图不符（黄色警示）；pass/unknown 不打扰 */
  verify?: 'pass' | 'warn' | 'unknown';
  /** 涉及的文件路径（Issue #7）：冲突解决类失败时前端精确解除行内乐观态 */
  paths?: string[];
  /** 失败时最后执行的 git 命令行（Issue #8：AI 诊断上下文；取消/停滞无值） */
  command?: string;
  /** 失败时的 git 退出码（Issue #8：AI 诊断上下文） */
  exitCode?: number;
  /** 网络停滞看门狗触发（Issue #8：前端据此不提供 AI 诊断入口，文案已专属） */
  stalled?: boolean;
  /** 用户主动取消（#45）：前端走轻量 info 提示，不进「失败」分诊（不诱导重试/不报错误） */
  cancelled?: boolean;
  /** Issue #115：push 的实际目标（宿主回显）——被拒分诊与「重试」据此区分当前 / 非当前分支。
   *  不用 webview 侧「最近一次推送」这种会过期的记录：命令面板、提交后询问条、提交并推送
   *  等入口不经过 runPush，按「最近一次」分诊会把当前分支的被拒误判成别的分支 */
  push?: { remote: string; branch: string };
}

/** AI 修复方案步骤（Issue #8 P2）：level 由本地校验器独立判定，不读模型自报 risk */
export interface FixStepDto {
  index: number;                       // 1 起，aiFixStep 的引用键
  title: string;
  cmd: string;
  /** #37 三要素（AI 生成、仅展示不参与分级）：该命令做什么 */
  action?: string;
  /** #37：执行后的影响/可逆性说明（confirm 级确认框醒目展示） */
  consequence?: string;
  level: 'run' | 'confirm' | 'copy';   // 可直接执行 / 需 S6 确认 / 仅复制（永不执行）
}

/** 用户自定义列宽（持久化于 globalState，时间为自适应剩余列不持久化） */
export interface ColWidths {
  graph: number;
  msg: number;
  author: number;
  sha: number;
}

export type ExtEvent =
  | { t: 'ready'; config: ConfigDto; repos: RepoMeta[]; language: string; colWidths?: ColWidths; selectedSha?: string; version?: string;
      /** 仓库扫描进行中（v0.14.7）：ready 不再等待 git 探测，外壳先行渲染；repos 由随后的 reposChanged 补发 */
      reposPending?: boolean;
      /** 详情面板高度百分比（vh）：不同尺寸屏幕按相对高度恢复 */
      detailPct?: number;
      /** 文件页布局（v0.14）：左区面板宽度 px + 详细信息视图列宽 px 数组 */
      filesLayout?: { paneW: number; cols: number[] };
      /** 侧栏折叠状态（v0.14.1）：跨会话保持 */
      sideCollapsed?: boolean;
      /** 分支分组折叠的组名集合（Issue #24）：跨会话保持 */
      branchGroupsCollapsed?: string[];
      /** 通知区拖拽记忆宽度 px（#22 B1）：无拖拽历史时缺省（用配置值） */
      notifyWidthSaved?: number;
      /** 侧栏拖拽宽度 px（170–460）：无记忆时缺省（220 固定值） */
      sideWidth?: number;
      /** 工作副本文件列表宽度 px：跨会话恢复 */
      workFilesW?: number;
      /** 已保存的工程列表 / 当前工作区命中的工程 / 工作区根路径（v0.11） */
      projects?: ProjectInfo[]; activeProjectIds?: string[]; workspaceFolders?: string[] }
  | {
    t: 'repoState'; state: RepoState;
    /** #115：这一帧是「该类型的操作成功后宿主强制补推的落定帧」（快照在操作完成后才开始算）。
     *  watcher 触发的刷新可能读到操作完成前的状态、又在 opResult 之后才到达——需要「操作之后的状态」
     *  来做决定的前端逻辑（检出并拉取推送的续接）只认带标记的帧 */
    settledOp?: OpKind;
  }
  // 仓库扫描完成（v0.14.7）：ready(reposPending) 之后异步补发发现的仓库列表（空=无 git 仓库/未找到 git）
  | { t: 'reposChanged'; repos: RepoMeta[] }
  | { t: 'commitsAppend'; repoId: string; offset: number; commits: Commit[]; hasMore: boolean }
  | OpProgress
  | OpResult
  | { t: 'notify'; level: 'info' | 'warn' | 'error'; message: string }
  | { t: 'configChanged'; config: ConfigDto; language: string }
  | { t: 'themeChanged' }
  | { t: 'projectsChanged'; projects: ProjectInfo[]; activeProjectIds: string[] }
  // 工作副本（Commit 功能）
  | {
    t: 'workState'; state: WorkState;
    /** #109：pull 落定帧——宿主在 pull 的 opResult 之后专门补算的一帧，内容与上一帧相同也会推。
     *  webview 的续推链 / 冲突挂起链只认带标记的帧做裁决：pull 仍在途时到达的帧、落定前就开始算的
     *  旧快照都不带标记，提前消费会把链条弄丢或误判 */
    settled?: boolean;
  }
  | { t: 'showWork' }
  // Pull 摘要（v0.13；#31 起仅 Pull 合并完成触发——fetch 静默更新徽标/提交图不弹摘要）；
  // stat 为文件工作区现状（键=文件路径，重命名取新路径；Issue #29 三态：
  // 值=存在、null=已探测不存在（已被后续提交删除）、键缺失=未采集超上限）；
  // history（Issue #51）：最近数次 pull 摘要快照（最新在前，含本次），供弹窗内回看
  | { t: 'pullSummary'; repoId: string; kind: 'pull'; entries: PullSummaryEntry[]; truncated: boolean; stat: PullFileStatMap; history?: PullSummaryHistoryItem[] }
  | { t: 'aiChunk'; text: string }
  | { t: 'aiDone'; model: string; instructions: number; fallback?: boolean }
  | { t: 'aiError'; code: 'noModel' | 'auth' | 'quota' | 'canceled' | 'error'; message?: string }
  // AI 错误诊断（Issue #8）：流式分析 + 完成附带已校验的修复步骤（P2）
  | { t: 'diagChunk'; text: string }
  | { t: 'diagDone'; model: string; steps?: FixStepDto[] }
  | { t: 'diagError'; code: 'noModel' | 'auth' | 'quota' | 'canceled' | 'error'; message?: string }
  // 文件历史页（v0.14）：explorer 右键「查看文件历史」→ 打开面板切文件视图并定位路径
  | { t: 'filesReveal'; path: string }
  // 检出分支（Issue #24）：命令面板 gitboard.checkoutBranch → webview 弹检出选择器
  | { t: 'showCheckout' }
  // 跨分支拉取（Issue #112）：命令面板 gitboard.pull → webview 弹 From 选择器（与工具栏 Pull 同入口）
  | { t: 'showPullPicker' }
  // Pull 历史回看（Issue #51）：命令面板 gitboard.pullHistory → webview 弹摘要窗（历史下拉可选）
  | { t: 'pullSummaryShow'; history: PullSummaryHistoryItem[] };

export interface WVRequest {
  id: number;
  cmd: string;
  args?: any;   // 各命令 payload 较小，用宽松类型换取两侧共享一个定义
}

export interface ExtResponse {
  t: 'res';
  id: number;
  ok: boolean;
  data?: any;
  error?: string;
}

export type Bootstrap = { t: 'bootstrap' };

/** Webview → 扩展 的全部命令名（含参数示意，路由见 panel.ts） */
export type WVCommand =
  | 'selectRepo'            // { repoId }
  | 'refresh'
  | 'loadMore'              // { offset }
  | 'commitDetail'          // { sha } -> CommitDetail
  | 'diff'                  // { mode:'commit'|'worktree'|'range', sha, base?, path } -> DiffPayload
  | 'setFilter'             // { ref: string | null, scopeMode?: 'all'|'current', includeRemote?: boolean, authors?, since?, until?, noMerges? }
  | 'op:fetch'              // { remote?: string, all?: boolean }
  | 'op:pull'               // { strategy?, autostash? }——不传 remote/branch，按分支级配置解析（Issue #6 F1）
  | 'op:push'               // { remote, branch, setUpstream? }
  | 'op:reset'              // { sha, mode:'soft'|'mixed'|'hard' }
  | 'op:checkout'           // { ref?, sha?, detached?, trackFrom?: {name, remoteBranch} }
  | 'op:cancel'             // { opId }
  | 'ui:openFile'           // { path }
  | 'ui:openFileAt'         // { sha, path }
  | 'ui:openFiles'          // { paths: string[] } -> { opened, missing }（详情面板多选批量打开）
  | 'ui:openDiffEditor'     // { sha, path, base?, worktree? }
  | 'ui:revealInFM'         // { path }
  | 'ui:copy'               // { text }
  | 'ui:saveColWidths'      // { widths: ColWidths }
  | 'ui:saveDetailPct'      // { pct }（详情面板高度百分比，跨屏按相对高度恢复）
  | 'ui:openSettings'
  | 'ui:setAutoPullOnReject'  // { value }（#106：写入 gitboard.push.autoPullOnReject 用户级配置）
  // 工作副本（Commit 功能）
  | 'work.state'            // {} -> WorkState
  | 'work.stage'            // { paths: string[] }
  | 'work.unstage'          // { paths: string[] }
  | 'work.resolveConflict'  // { paths: string[], ours: boolean }（git 级 ours/theirs；语义侧请用 merge.resolve）
  // 合并解决器（v0.10）
  | 'merge.session'         // { path } -> MergeSessionAny（文本/二进制/超限三态）
  | 'merge.resolve'         // { path, side: 'mine'|'theirs' }（语义侧二选一，扩展侧按 mergeKind 映射 --ours/--theirs）
  | 'merge.save'            // { path, content, stage }（原子写回；stage=true 完成合并时 add，false 只写回保持冲突态）
  | 'merge.deleteAccept'    // { path, side: 'mine'|'theirs' }（一方删除场景：保留现存侧 / 采纳删除）
  | 'merge.finish'          // {}（完成合并：merge→commit --no-edit；rebase→rebase --continue）
  | 'merge.abort'           // {}（merge --abort / rebase --abort 按 mergeKind）
  | 'merge.previewBinary'   // { path, side }（写临时文件后用系统程序打开预览）
  | 'tag.create'            // { name, sha?, message? }（message 非空=附注标签）
  | 'tag.delete'            // { name, remote? }（remote 存在=同时删远端）
  | 'tag.push'              // { name, remote? }
  | 'branch.delete'         // { name, force? } -> { ok, unmerged? }（仅删本地；unmerged=-d 被拒待确认强删）
  | 'work.stageAll'         // {}
  | 'work.unstageAll'       // {}
  | 'work.discard'          // { paths: string[] }
  | 'work.deleteFile'       // { paths: string[] }（从磁盘删除；已跟踪文件删除后转未暂存 D，需暂存生效）
  | 'work.diff'             // { path } -> DiffPayload（HEAD↔工作副本；未跟踪=全新增）
  | 'work.commit'           // { message, push?, amend?, all? }
  | 'work.recentMessages'   // {} -> RecentMessage[]
  | 'work.amendLoad'        // {} -> { shortSha, message }
  | 'work.aiModels'         // {} -> AiModelInfo[]
  | 'work.aiGenerate'       // { modelId? }
  | 'work.aiCancel'         // {}
  // AI 错误诊断（Issue #8）：{ kind, command?, exitCode?, message?, outputTail?, branch?, upstream?, ahead?, behind? }
  | 'err.aiDiagnose'        // -> null（结果经 diagChunk/diagDone/diagError 事件流式回传）
  | 'err.aiDiagnoseCancel'  // {}
  | 'err.aiFixStep'         // { index } -> { ok }（宿主重校验后走现有 op 队列执行）
  | 'work.saveDraft'        // { draft: CommitDraft }
  | 'work.loadDraft'        // {} -> CommitDraft | null
  | 'work.saveLayout'        // { filesW, barH }
  | 'ui:setView'             // { view: 'graph' | 'work' } —— 记忆上次视图（startView=last）
  | 'ui:pickLanguage'        // {} → 宿主弹 QuickPick 三选一并写回 gitboard.language
  // 工程切换（v0.11）
  | 'projects.add'           // { path, name }（同路径重复添加 = 重命名）→ 推 projectsChanged
  | 'projects.rename'        // { id, name }
  | 'projects.remove'        // { id }
  | 'projects.pickFolder'    // {} -> { path } | null（系统文件夹选择对话框）
  | 'projects.open'          // { id, newWindow }（vscode.openFolder：当前窗口替换 / 新窗口）
  | 'projects.reorder'       // { ids: string[] }（侧栏拖拽排序：按新顺序的工程 id 列表）→ 推 projectsChanged
  // 文件历史页（v0.14）；只读版本标签页复用 ui:openFileAt
  | 'files.ls'              // { dir } -> FileItem[]（目录直接子项：HEAD 快照 + 工作区 stat）
  | 'files.log'             // { path, follow } -> { items: FileHistoryItem[], chain: PathChain }（--follow 单命令）
  | 'files.dirLog'          // { dir, follow } -> { items, chain }（目录级：链反查 + 多 pathspec）
  | 'files.commitDiff'      // { sha, path } -> DiffPayload（详情展开：该文件此提交的变化）
  | 'files.versionDiff'     // { a:{sha,path}, b:{sha,path} } -> DiffPayload（blob 级两版比对，跨移动有效）
  | 'folder.move'           // { srcs: string[], dst }（多选批量 git mv；成功后引导纯移动提交）
  | 'folder.rename'         // { path, newName }（同目录 git mv）
  | 'folder.delete'         // { paths: string[] }（已跟踪 git rm / 未跟踪磁盘删除）
  | 'ui:saveFilesLayout'    // { paneW, cols }（面板宽度与列宽持久化）
  | 'ui:saveSideCollapsed'  // { collapsed }（侧栏折叠状态持久化，v0.14.1）
  | 'ui:saveBranchGroups'  // { collapsed: string[] }（分支分组折叠组名集合持久化，Issue #24）
  | 'ui:saveNotifyWidth'  // { width }（通知区拖拽宽度持久化，#22 B1）
  | 'ui:saveSideWidth';   // { width }（侧栏拖拽宽度持久化，170–460）

export interface Pending {
  resolve: (v: any) => void;
  reject: (e: any) => void;
}

export const isExtEvent = (m: any): m is ExtEvent =>
  !!m && typeof m === 'object' && typeof m.t === 'string';

export const isWVRequest = (m: any): m is WVRequest =>
  !!m && typeof m === 'object'
  && (m.t === 'bootstrap' || (typeof m.id === 'number' && typeof m.cmd === 'string'));

/** 命令响应中可能携带的结构（守卫只做最小校验，供扩展侧防御用） */
export const isCommitDetail = (d: any): d is CommitDetail =>
  !!d && typeof d.sha === 'string' && Array.isArray(d.files);

export const isDiffPayload = (d: any): d is DiffPayload =>
  !!d && typeof d.kind === 'string';

export const isRepoState = (s: any): s is RepoState =>
  !!s && typeof s.repoId === 'string' && Array.isArray(s.commits);
