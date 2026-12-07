/** Webview 侧全局 UI 状态（唯一事实来源在扩展宿主，这里只是呈现缓存）。 */
import { createT, type Lang, type Translate } from '../common/i18n';
import { parsePushRef, pushedLocalBranch } from '../common/pushRef';
import type { AiModelInfo, BranchInfo, Commit, CommitDetail, DiffPayload, FileHistoryItem, FileItem, GraphScope, PathChain, ProjectInfo, RecentMessage, RepoMeta, RepoState, WorkState } from '../common/models';
import type { ConfigDto } from '../common/protocol';
import type { GraphData } from '../graph/lanes';

/** main.ts 实现、各组件调用的应用接口 */
export interface App {
  selectRepo(repoId: string): void;
  setFilter(ref: string | null): void;
  /** 切换图形分支范围（SourceTree 样式）：同时退出单 ref 精选（ref 置空） */
  setScope(mode: GraphScope): void;
  /** 切换远程分支可见性（与范围正交）：保持当前 ref 精选不变（ref 优先于范围） */
  setRemoteVisible(v: boolean): void;
  /** 范围+远程一次设齐（branchPicker 范围行）：退出单 ref 精选 */
  setScopeRemote(mode: GraphScope, remote: boolean): void;
  /** 更新作者（多选）/时间段/纯提交筛选（与当前 ref 筛选合并后发送） */
  setLogFilter(f: { authors: string[]; since: string; until: string; noMerges?: boolean }): void;
  selectCommit(sha: string): void;
  loadMore(): void;
  /** Issue #11：连续空页熔断后的手动续扫——复位熔断态并恢复自动加载节奏 */
  resumeScan(): void;
  runFetch(remote?: string): void;
  runPull(): void;
  /** Issue #112/#116 跨分支拉取：打开 From 选择弹窗（只列远端分支、可搜索、当前上游置顶
   *  默认选中）；preselect=undefined 缺省当前上游 / null 明确无预选 / 远端行全名指定 */
  openPullPicker(preselect?: string | null): void;
  /** Issue #112 跨分支拉取执行：remote="."=合并本地源分支；否则 git pull <remote> <短名> 取远端最新 */
  pullFrom(remote: string, branch: string): void;
  /** #108 跟进：续推链的自动推送跳过事前拦截（behind 预检）——意图已确认、pull 刚完成，
   *  repoState 未刷新的陈旧 behind 不应再次触发拦截/重复拉取 */
  runPush(opts?: { skipBehindGuard?: boolean; branch?: BranchInfo }): void;
  /** Issue #115：侧栏「推送此分支」——按分支名从当前状态解析，右键哪行推哪行；恰为当前分支时
   *  与工具栏 Push 同路，非当前分支走 runPush 的 branch 显式路径 */
  pushBranch(name: string): void;
  /** Issue #115：推送失败后的「重试」——target 是该次失败的 opResult 回显的推送目标；非当前分支
   *  的推送不能被重试成当前分支（当前分支 / 无目标时沿用原行为 runPush） */
  repeatPush(target?: { remote: string; branch: string }): void;
  runRefresh(): void;
  cancelOp(opId: number): void;
  openSettings(): void;
  /** Issue #59：工具栏独立入口——弹最近拉取摘要（无记录轻提示） */
  openPullHistory(): void;
  /** Issue #61：创建 Pull Request——打开创建页（from=当前分支）；不可用时错误通知 */
  createPr(): void;
  copy(text: string): void;
  openDiffEditor(sha: string, path: string, worktree?: boolean): void;
  openFile(path: string): void;
  openFileAt(sha: string, path: string): void;
  /** Issue #124：打开工作区文件本体；工作区已无此文件（历史提交中新增、后来被删/改名）时回退：
   *  snapshot=该提交版本的只读快照（文本文件，缺省）；diff=差异编辑器（二进制文件没有文本快照） */
  openFileOrAt(sha: string, path: string, fallback?: 'snapshot' | 'diff'): void;
  /** 批量在 VS Code 中打开工作区文件（详情面板多选；不存在文件由宿主跳过并回报） */
  openFiles(paths: string[]): void;
  revealInFM(path: string): void;
  checkoutRef(ref: string): void;
  checkoutRemoteAs(remoteBranch: string, suggest: string): void;
  /** 远程分支检出（检出选择器内联输入，Issue #24）：本地名 + 远程分支全名 */
  checkoutTrack(name: string, remoteBranch: string): void;
  /** 新建分支并检出（检出选择器「新建分支」，Issue #24）：checkout -b，base 缺省当前 HEAD */
  checkoutCreate(name: string, base?: string): void;
  /** 批量检出（Issue #88，检出选择器多选）：逐个跟踪检出（name=本地名，remote=远程分支全名），
   *  串行执行、阻塞模态显示 k/N 进度，失败即停不回滚 */
  checkoutMany(items: { name: string; remote: string }[]): void;
  checkoutDetached(sha: string): void;
  resetTo(sha: string): void;
  requestDiff(sha: string, path: string): void;
  /** 拉取当前仓库作者候选（缓存于 S.authors，仓库切换失效） */
  listAuthors(): Promise<string[]>;
  // 工作副本（Commit 功能）
  setView(view: 'graph' | 'pure' | 'work' | 'files'): void;
  /** 立即拉取最新文件修改状态（刷新按钮；编辑器改动不触发 .git 事件，需手动取） */
  requestWorkState(): void;
  workStage(paths: string[], stage: boolean): void;
  workStageAll(): void;
  workUnstageAll(): void;
  workDiscard(paths: string[]): void;
  deleteFile(paths: string[]): void;
  requestWorkDiff(path: string): void;
  workCommit(opts: { message: string; push?: boolean; amend?: boolean; all?: boolean }): Promise<{ ok: boolean; shortSha?: string; dirty?: number }>;
  workAmendLoad(): Promise<{ shortSha: string; message: string } | null>;
  workRecentMessages(): Promise<RecentMessage[]>;
  aiGenerate(modelId?: string): void;
  aiCancel(): void;
  saveDraft(draft: { message: string; pushAfter: boolean; amend: boolean }): void;
  openWorkDiffEditor(path: string): void;
  pickLanguage(): void;
  // 冲突解决（ours/theirs 二选一）
  resolveConflict(paths: string[], ours: boolean): void;
  // 合并解决器（v0.10）：语义侧操作（mine/theirs），扩展侧按 mergeKind 映射
  openMerge(path?: string): void;
  mergeResolve(path: string, sideTheirs: boolean): void;
  mergeAbort(): void;
  /** 横幅「完成合并」：确认后 commit --no-edit / rebase --continue */
  mergeFinishAsk(): void;
  // 标签
  tagCreate(name: string, sha?: string, message?: string): void;
  tagDelete(name: string, remote?: string): void;
  tagPush(name: string, remote?: string): void;
  /** 删除本地分支（#39）：仅删本地；force=true 走 -D（-d 被拒经二次确认后调用） */
  branchDelete(name: string, force?: boolean): void;
  // 工程切换（v0.11）
  projectAdd(path: string, name: string): void;
  projectRename(id: string, name: string): void;
  projectRemove(id: string): void;
  projectPickFolder(): Promise<string | null>;
  /** 双击/菜单打开工程：newWindow=false 当前窗口替换，true 新窗口 */
  projectOpen(id: string, newWindow: boolean): void;
  /** 拖拽排序：按新顺序的 id 列表持久化（webview 侧已乐观重排，宿主落 globalState 后推 projectsChanged） */
  projectReorder(ids: string[]): void;
  // 文件历史页（v0.14）
  /** 地址栏/面包屑导航到目录（拉取该目录直接子项）；opts.select=导航后选中定位（explorer 直达） */
  filesNavigate(dir: string, opts?: { select?: string; fallback?: boolean }): void;
  /** 选中文件/目录 → 拉取历史（files.log / files.dirLog）联动右区 */
  filesSelect(path: string, isDir: boolean): void;
  /** 详情就地展开：该文件在此提交的变化 */
  filesCommitDiff(sha: string, path: string): void;
  /** 两版比对（blob 级，取 S.files.picked 两项） */
  filesVersionDiff(): void;
  /** 移动（多选批量；目标目录由宿主 showOpenDialog 选择） */
  folderMove(srcs: string[]): void;
  /** 重命名（promptDialog 输入新名 → 同目录 git mv） */
  folderRename(path: string): void;
  /** 删除（确认后：已跟踪 git rm / 未跟踪磁盘删除） */
  folderDelete(paths: string[]): void;
  /** 面板宽度与列宽持久化（拖拽松开时防抖调用） */
  saveFilesLayout(paneW: number, cols: number[] | undefined): void;
  /** 折叠/展开左侧栏（工程/仓库/分支/远程），状态跨会话保持 */
  toggleSide(): void;
  /** 折叠/展开分支前缀分组（Issue #24）：key=local:<前缀> / remote:<remote>:<前缀>，跨会话保持 */
  toggleBranchGroup(key: string): void;
  /** 保存通知区拖拽宽度（#22 B1）：宿主 globalState 跨会话记忆 */
  saveNotifyWidth(width: number): void;
  /** 保存侧栏拖拽宽度：宿主 globalState 跨会话记忆（170–460） */
  saveSideWidth(width: number): void;
}

export const S = {
  config: {
    language: 'auto', dateFormat: 'datetime', rowHeightPx: 24, graphStyle: 'github',
    graphColumnWidth: 180, graphBranchScope: 'all', graphShowRemote: false, branchGroupByPrefix: true,
    maxTagChips: 2, showRemoteChips: true, detailPanelPosition: 'bottom',
    commitPageSize: 500, maxAutoLoad: 20000, fetchPrune: true,
    netStallTimeout: 180,
    opVerify: 'quick',
    defaultPullStrategy: 'merge', logOrder: 'topo', pullFetchSummary: true, notifyWidth: 420,
    autoPullOnReject: false,   // #106：ready/configChanged 到达前的兜底默认（关）
  } as ConfigDto,
  lang: 'zh-CN' as Lang,
  t: createT('zh-CN') as Translate,
  repos: [] as RepoMeta[],
  /** 仓库扫描进行中（v0.14.7）：ready 先行渲染，reposChanged 到达后置 false */
  reposPending: false,
  version: '',   // 扩展版本（工具栏显示，便于确认当前构建）
  repoId: undefined as string | undefined,
  state: undefined as RepoState | undefined,
  commits: [] as Commit[],
  graph: undefined as GraphData | undefined,
  /** 当前分支主干段集合（Issue #24 B3：HEAD 沿第一父回溯，图形层加粗） */
  trunkSegs: new Set<number>() as Set<number>,
  selectedSha: undefined as string | undefined,
  detail: undefined as CommitDetail | undefined,
  selectedFile: undefined as string | undefined,
  diff: undefined as DiffPayload | undefined,
  /** 列宽（图形/说明/作者/SHA，时间列自适应剩余空间）；ready 时由扩展侧持久化值覆盖 */
  colWidths: { graph: 150, msg: 460, author: 120, sha: 90 } as Record<'graph' | 'msg' | 'author' | 'sha', number>,
  /** 作者（多选）/时间段/纯提交筛选（随 repoState 同步） */
  logFilter: { authors: [] as string[], since: '', until: '', noMerges: false } as { authors: string[]; since: string; until: string; noMerges: boolean },
  /** 作者多选下拉候选（listAuthors 按需拉取；repoId 变化即失效重取） */
  authors: [] as string[],
  authorsLoadedFor: undefined as string | undefined,
  /** 详情请求在途的提交 sha（面板置灰提示） */
  detailLoading: undefined as string | undefined,
  /** 详情面板高度百分比（vh；ready 时由扩展侧持久化值覆盖，跨屏按相对高度恢复） */
  detailPct: undefined as number | undefined,
  /** 侧栏折叠（工程/仓库/分支/远程向左收起；ready 时由扩展侧持久化值覆盖） */
  sideCollapsed: false,
  /** 分支前缀分组已折叠的组 key 集合（Issue #24；ready 时由扩展侧持久化值覆盖） */
  branchGroupsCollapsed: new Set<string>() as Set<string>,
  /** 通知区拖拽记忆宽度（#22 B1；ready 时由扩展侧 globalState 覆盖，优先于 config.notifyWidth） */
  notifyWidthSaved: undefined as number | undefined,
  /** 侧栏宽度（拖拽调宽；ready 时由扩展侧持久化值覆盖） */
  sideWidth: 220,
  /** 进行中的操作（opId → 最近进度；queued=排队中位次，Issue #7） */
  activeOps: new Map<number, { kind: string; text: string; pct?: number; queued?: boolean; position?: number }>(),

  // ---------- 工程切换（v0.11） ----------
  projects: [] as ProjectInfo[],
  /** 当前工作区命中的工程（侧栏高亮） */
  activeProjectIds: [] as string[],
  /** 工作区根路径（「保存当前工作区」入口用） */
  workspaceFolders: [] as string[],

  // ---------- 文件历史页（v0.14） ----------
  files: {
    cwd: '',
    items: [] as FileItem[],
    lsLoading: false,
    /** #64：列表导航代数——同 cwd 重发（HEAD 变化自动刷新）时作废在途旧响应，防旧数据后到覆盖 */
    navSeq: 0,
    /** #64：曾成功加载过列表（空目录也是合法浏览态，不能以 items.length 判断） */
    visited: false,
    /** #64：历史拉取代数——同 path 重拉（HEAD 变化）时作废在途旧响应 */
    histSeq: 0,
    view: 'det' as 'det' | 'tile',          // 详细信息（默认）| 文件夹（平铺）
    filter: '',
    sel: [] as string[],                     // 多选 path 列表（顺序即选择序）
    anchor: undefined as string | undefined, // Shift 范围锚点（无视觉标识，五审定稿）
    follow: true,                            // 跟随移动/重命名
    history: undefined as { items: FileHistoryItem[]; chain: PathChain } | undefined,
    histLoading: false,
    histFor: undefined as string | undefined, // 历史对应的 path+follow（防过期响应）
    histIsDir: false,                          // 选中对象是否目录（决定 log/dirLog 与图标）
    picked: [] as FileHistoryItem[],          // 比对勾选（≤ 2，第 3 个挤掉最早）
    detailSha: undefined as string | undefined, // 就地展开详情的提交
    detailDiff: undefined as DiffPayload | undefined,
    diff: undefined as DiffPayload | undefined, // 比对结果
    diffPair: undefined as { a: FileHistoryItem; b: FileHistoryItem } | undefined,
    paneW: 388,
    cols: undefined as number[] | undefined,   // 详细信息视图列宽（记忆）
    moveBanner: undefined as { srcs: string[]; dst: string; from: string } | undefined, // 移动完成引导横幅
  },

  // ---------- 工作副本（Commit 功能） ----------
  /** 当前主视图：graph 提交图 | pure 纯提交列表 | work 工作副本 | files 文件历史（display 切换，DOM 不销毁） */
  view: 'graph' as 'graph' | 'pure' | 'work' | 'files',
  /** Issue #11：日期筛选补扫连续 ≥2 空页熔断（前端置 hasMore=false 止住自动加载）——
   *  true 时 footer 显示「继续扫描」入口；repoState/筛选变化复位（区别于宿主的真扫尽） */
  listCapped: false,
  work: {
    state: undefined as WorkState | undefined,
    /** 选中行：path + 所在分组（决定 optimistic 勾选语义） */
    selectedPath: undefined as string | undefined,
    selectedStaged: false,
    /** #9 多选：批量操作（暂存/取消暂存/放弃更改/删除）的文件集合（顺序即选择序）；
     *  Ctrl 单个切换 / Shift 范围，冲突文件不参与（冲突须走解决流程） */
    sel: [] as string[],
    anchor: undefined as string | undefined,
    diff: undefined as DiffPayload | undefined,
    diffLoading: undefined as string | undefined,
    filter: '',
    /** AI 状态机 */
    aiBusy: false,
    aiText: '',
    aiModels: [] as AiModelInfo[],
    aiModelId: undefined as string | undefined,
    aiMeta: undefined as string | undefined,
    /** 信息草稿（防抖持久化到宿主 globalState） */
    message: '',
    pushAfter: false,
    amend: false,
    amendSha: '',
    /** 冲突解决乐观态（Issue #7）：点「我的/对方的」即入集合，行内转 ⏳ 禁点；
     *  opResult/workState 双保险清理——网络再差点击也有即时反馈 */
    resolving: new Set<string>(),
  },

  resetList(): void {
    this.commits = [];
    this.graph = undefined;
    this.selectedSha = undefined;
    this.detail = undefined;
    this.selectedFile = undefined;
    this.diff = undefined;
  },
};

export type UiState = typeof S;

/** #14：推送目标——上游存在时显式推 HEAD:<上游分支名>（本地名≠上游名时，HEAD/本地名
 *  简写会静默推到远端同名分支，协作者按上游名拉取看不到提交）；无上游返回 undefined。
 *  上游形态恒为 <remote>/<branch>（git 远端名不含斜杠），分支名可含斜杠（嵌套名如 feat/x）。
 *  main.runPush 与 commitBar 推送询问条共用。
 *  Issue #115：传入 branch 可求任一本地分支的推送目标——非当前分支的源端写完整 ref
 *  refs/heads/<名>（推送不依赖检出状态，HEAD 只能代表当前分支）；缺省 = 当前分支 */
export function pushTarget(branch?: BranchInfo): { remote: string; branch: string } | undefined {
  const b = branch ?? S.state?.branches.find(x => x.isHead);
  const upstream = b?.upstream;
  if (!b || !upstream?.includes('/')) return undefined;
  const remote = upstream.slice(0, upstream.indexOf('/'));
  const upBranch = upstream.slice(remote.length + 1);
  if (!remote || !upBranch) return undefined;
  // 当前分支沿用 HEAD:<上游名>（#14 原形态，本地名≠上游名不推错）；非当前分支用完整源 ref
  return { remote, branch: b.isHead ? `HEAD:${upBranch}` : `refs/heads/${b.name}:${upBranch}` };
}

/** Issue #115：最近一次推送目标若为非当前分支（refs/heads/<名>:<上游名>），返回该分支名——
 *  被拒分诊据此改走「检出并拉取推送」；当前分支的推送（HEAD:… / 纯分支名）返回 undefined */
export function pushedOtherBranch(target: string | undefined): string | undefined {
  const ref = target ? parsePushRef(target) : undefined;
  return ref ? pushedLocalBranch(ref) : undefined;
}
