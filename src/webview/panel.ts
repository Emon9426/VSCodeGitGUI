/**
 * GraphPanel —— WebviewPanel 生命周期、消息路由、操作编排（设计方案 3/6/8 节）。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { createT, resolveLang, type Lang, type Translate } from '../common/i18n';
import type { Commit, FileEntry, LogFilter, MergeSessionAny, ProjectInfo, PullFileStatMap, PullSummaryHistoryItem, RepoMeta, RepoState, WorkState } from '../common/models';
import { applyProjectOrder } from '../common/projects';
import { parsePushRef, safeRefPart } from '../common/pushRef';
import { createPump } from './workPump';
import { applyMergeSave } from './mergeSave';
import { RENAME_SEP } from '../common/models';
import type { ColWidths, ConfigDto, ExtEvent, ExtResponse, FixStepDto, OpKind, WVRequest } from '../common/protocol';
import { GitError, GitExecutor, isGitError } from '../git/executor';
import { invalidateSharedDiscover, repoIdOf, sharedDetect, sharedDiscoverRepos } from '../git/discovery';
import { GitService, EMPTY_TREE, SCAN_CAP, authorDateWindow, cleanAuthorName, fillScan } from '../git/service';
import { FilesService, safeRelPath } from '../git/files';
import { PullSummaryService } from '../git/summary';
import { buildCreatePrUrl } from '../git/prurl';
import { acquireRepoWatch } from '../git/watcher';
import { classifyMergeSession, detectMove, scopeStartRefs, semanticToOurs } from '../git/parse';
import { OpRunner, type OpOutcome, type OpSpec, type PullStrategy } from '../ops/runner';
import { OpVerifier, type VerifyResult } from '../ops/verify';
import { DiffContentProvider, GITBOARD_SCHEME, EMPTY_REF, gitboardUri } from './diffProvider';
import { GIT_FREE_CMDS } from './rpcGate';
import { fsExistsRobust, revealableAncestor, revealSpawnForm, type RevealSelectStyle } from './revealPath';
import { lmApi, userMessage, classifyLmError } from '../ai/lm';
import { buildSystemPrompt, buildUserPrompt, type CommitPromptCtx } from '../ai/prompt';
import { buildFileTree, diffContentUsable, formatEntryList } from '../ai/tree';
import { buildDiagnosePrompt, maskSecrets } from '../ai/diagnose';
import { parseFixBlock, validateStep, type FixStepRaw } from '../ai/fixplan';
import { startupMark } from '../common/startupMark';
import { startupChannel } from '../startup';

/** Pull 摘要历史保留条数（Issue #51） */
const PULL_HISTORY_MAX = 5;

/**
 * 仓库发现预热（Issue #56）：活动栏图标点击（扩展 activate）即启动 git 探测 + 工作区
 * 仓库发现，与 webview 创建（~2s，VS Code 架构成本）并行——面板 bootstrap 时仓库列表
 * 已就绪，点击后的串行探测等待（~数百 ms）被完全掩盖。共享 promise 去重，失败不缓存。
 */
let reposWarm: Promise<RepoMeta[]> | undefined;
function warmRepos(): Promise<RepoMeta[]> {
  if (!reposWarm) {
    const configured = vscode.workspace.getConfiguration('gitboard').get<string>('gitPath', '') || '';
    reposWarm = (async () => {
      const executor = await sharedDetect(configured, builtinGitPath());
      // T3：与侧栏树共用同一次仓库发现（in-flight 去重 + 成功缓存）
      const metas = await sharedDiscoverRepos(executor, vscode.workspace.workspaceFolders ?? [], configured);
      startupMark('warmup repos ready', { repos: metas.length });
      return metas;
    })().catch(e => { reposWarm = undefined; throw e; });
  }
  return reposWarm;
}
/** 工作区根变化：预热与共享发现结果失效（下次 ensureRepos/预热重新发现） */
function invalidateWarmRepos(): void {
  reposWarm = undefined;
  invalidateSharedDiscover();
}

function readConfig(): ConfigDto {
  const cfg = vscode.workspace.getConfiguration('gitboard');
  const rowHeight = cfg.get<'compact' | 'default' | 'loose'>('rowHeight', 'default');
  return {
    language: cfg.get('language', 'auto'),
    dateFormat: cfg.get('dateFormat', 'datetime'),
    rowHeightPx: rowHeight === 'compact' ? 20 : rowHeight === 'loose' ? 28 : 24,
    graphStyle: cfg.get('graphStyle', 'github'),
    graphColumnWidth: cfg.get('graphColumnWidth', 180),
    // SourceTree 样式（范围 × 远程正交）：旧值 local 归一化为 all+不显示远程（升级零跳变）
    graphBranchScope: cfg.get<string>('graphBranchScope', 'local') === 'current' ? 'current' : 'all',
    graphShowRemote: cfg.get<string>('graphBranchScope', 'local') === 'local'
      ? false
      : cfg.get('graphShowRemote', true),
    branchGroupByPrefix: cfg.get('branchGroupByPrefix', true),
    maxTagChips: cfg.get('maxTagChips', 2),
    showRemoteChips: cfg.get('showRemoteChips', true),
    detailPanelPosition: cfg.get('detailPanelPosition', 'bottom'),
    commitPageSize: cfg.get('commitPageSize', 500),
    maxAutoLoad: cfg.get('maxAutoLoad', 20000),
    fetchPrune: cfg.get('fetchPrune', true),
    netStallTimeout: cfg.get('netStallTimeout', 180),
    opVerify: cfg.get('opVerify', 'quick'),
    defaultPullStrategy: cfg.get('defaultPullStrategy', 'merge'),
    logOrder: cfg.get('logOrder', 'topo'),
    prUrlTemplate: cfg.get('pr.urlTemplate', ''),
    prTargetBranch: cfg.get('pr.targetBranch', ''),
    aiEnabled: cfg.get('ai.enabled', true),
    aiLanguage: cfg.get('ai.language', 'auto'),
    aiLearnFromHistory: cfg.get('ai.learnFromHistory', true),
    aiUseWorkspaceInstructions: cfg.get('ai.useWorkspaceInstructions', true),
    aiAutoFix: cfg.get('ai.autoFix', true),   // #37：默认开（设置可关）；自动诊断，执行仍全人审
    commitClearMessage: cfg.get('commit.clearMessage', true),
    commitPushAfter: cfg.get('commit.pushAfter', false),
    startView: cfg.get('startView', 'graph'),
    pullFetchSummary: cfg.get('pullFetchSummary', true),
    autoPullOnReject: cfg.get('push.autoPullOnReject', false),   // #106
    notifyWidth: Math.max(320, Math.min(560, Math.round(cfg.get('notifyWidth', 420)) || 420)),
  };
}

export function builtinGitPath(): string | undefined {
  try {
    const ext = vscode.extensions.getExtension('vscode.git');
    if (!ext) return undefined;
    const exports = (ext.isActive ? ext.exports : undefined) as any;
    const p = exports?.getAPI?.(1)?.git?.path;
    return typeof p === 'string' ? p : undefined;
  } catch {
    return undefined;
  }
}

/** 空筛选默认值（sanitize 兜底；per-repo 初始值走 defaultFilter() 取配置范围档） */
const DEFAULT_FILTER: LogFilter = { ref: null, scopeMode: 'all', includeRemote: true, authors: [], since: '', until: '', noMerges: false };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** git 分支名非法形态（check-ref-format 的常用子集：空白/控制符/元字符/../斜杠边界/@{） */
const BAD_BRANCH_RE = /[\s\x00-\x1f~^:?*[\]\\]|\.\.|@\{|^-|\/$|\/\.\/|\/\/|^\//;

function sanitizeLogFilter(src: any): LogFilter {
  const ref = typeof src?.ref === 'string' && src.ref ? src.ref : null;
  // 旧值 'local' 已废弃（SourceTree 改造）：降级为 all+includeRemote:false，语义最接近旧本地档
  const legacyLocal = src?.scopeMode === 'local';
  const scopeMode = src?.scopeMode === 'current' || src?.scopeMode === 'all' ? src.scopeMode : undefined;
  const includeRemote = legacyLocal ? false : typeof src?.includeRemote === 'boolean' ? src.includeRemote : undefined;
  const raw: unknown[] = Array.isArray(src?.authors) ? src.authors : [];
  const authors = [...new Set(
    raw
      .map(a => cleanAuthorName(String(a)))
      .filter((a): a is string => !!a),
  )].slice(0, 50);
  const since = typeof src?.since === 'string' && DATE_RE.test(src.since) ? src.since : '';
  const until = typeof src?.until === 'string' && DATE_RE.test(src.until) ? src.until : '';
  const noMerges = !!src?.noMerges;
  return { ref, scopeMode, includeRemote, authors, since, until, noMerges };
}

/** 面板状态事件（T4）：仓库级粒度，侧栏树按条目增量更新。字段缺省表示该维度未知。 */
export interface RepoStateEvent {
  repoId: string;
  dirtyCount: number;
  branch?: string;
  detached?: boolean;
}

export class GraphPanel {
  private static current: GraphPanel | undefined;

  /** 每次仓库状态刷新后通知（侧栏树监听以同步分支名与角标） */
  static readonly onDidStateChange = new vscode.EventEmitter<RepoStateEvent | undefined>();
  static readonly onDidState = GraphPanel.onDidStateChange.event;

  /**
   * 启动预热（Issue #56）：activate（活动栏图标点击）即启动 git 探测 + 仓库发现，
   * 与 webview 创建并行——面板 bootstrap 时仓库已知，点击后的串行探测等待被掩盖。
   * 面板已存在（仓库已解析）时无操作；失败静默（resolveRepos 会重试）。
   */
  static warmup(): void {
    if (GraphPanel.current) return;
    startupMark('warmup trigger');
    void warmRepos().catch(() => undefined);
  }

  /** 工作区根变化：预热结果失效（extension.ts 的 onDidChangeWorkspaceFolders 调用） */
  static invalidateWarmRepos(): void {
    invalidateWarmRepos();
  }

  readonly roots = new Map<string, string>();          // repoId → root（diffProvider 共享）
  private panel!: vscode.WebviewPanel;
  private executor?: GitExecutor;
  private service?: GitService;
  private runner?: OpRunner;
  private pullSummary?: PullSummaryService;
  /** 操作后快速校验（Issue #6 后续）：退出码 0 后按意图核对仓库状态 */
  private verifier?: OpVerifier;
  private files?: FilesService;
  /** explorer 右键「查看文件历史」待定位路径（webview 未就绪时排队） */
  private pendingFilesReveal: string[] = [];
  private repos: RepoMeta[] = [];
  private currentRepoId?: string;
  private filters = new Map<string, LogFilter>();
  private lastSelectedSha?: string;
  private stateVersions = new Map<string, number>();
  private watchers = new Map<string, { dispose(): void }>();
  private commitCache = new Map<string, Map<string, Commit>>();
  /** 各仓库已加载提交深度（同 filter 才复用）：refresh 时补页到此深度，列表不因刷新截断回首页 */
  private loadedCounts = new Map<string, { count: number; filterKey: string }>();
  /** 各仓库扫描游标（同 filter 才复用）：带日期窗口时 git --skip 偏移 ≠ 过滤产出计数（Issue #5） */
  private scanCursors = new Map<string, { filterKey: string; scanned: number }>();
  private lastState?: RepoState;
  private opSeq = 0;
  private config: ConfigDto = readConfig();
  private lang: Lang = resolveLang(this.config.language, vscode.env.language);
  private t: Translate = createT(this.lang);
  private statusBarItem?: vscode.StatusBarItem;
  private disposed = false;
  private readonly channel = startupChannel();
  // 工作副本（Commit 功能）
  private lastWorkJson = '';
  private lastWorkEntries?: { staged: FileEntry[]; unstaged: FileEntry[]; conflicts: FileEntry[] };
  private aiCts?: vscode.CancellationTokenSource;
  /** AI 错误诊断（Issue #8）：独立于 aiCts，避免与提交生成互串取消 */
  private diagCts?: vscode.CancellationTokenSource;
  /** 最近一次诊断的修复步骤缓存（index → 原始命令与本地分级；spec 执行时重校验重建） */
  private fixSteps = new Map<number, { cmd: string; level: 'run' | 'confirm' | 'copy' }>();
  private pendingWorkView = false;
  /** Pull 摘要历史（Issue #51）：最新在前，上限 5 条（内存级——面板关闭即清，回看当前会话足够） */
  private pullHistory: PullSummaryHistoryItem[] = [];

  static show(context: vscode.ExtensionContext, repoId?: string): GraphPanel {
    if (GraphPanel.current) {
      GraphPanel.current.panel.reveal();
      if (repoId) GraphPanel.current.openRepo(repoId);
      return GraphPanel.current;
    }
    const p = new GraphPanel(context);
    GraphPanel.current = p;
    if (repoId) p.pendingRepoId = repoId;
    return p;
  }

  private pendingRepoId?: string;
  private ready = false;
  /** 命令面板「检出分支…」在 webview 就绪前到达：挂起待 ready 后弹检出选择器（Issue #24） */
  private pendingCheckout = false;
  /** 命令面板「拉取」在 webview 就绪前到达：挂起待 ready 后弹 From 选择器（Issue #112） */
  private pendingPullPicker = false;
  /** handleBootstrap 已开始（webview 在线，可随时推送事件；pendingWorkView 等排队仅在此之前有效） */
  private bootstrapped = false;
  /** 仓库扫描已完成至少一次（webview 重建走热路径，ready 直接带全量 repos） */
  private reposResolved = false;
  /** 进行中的仓库扫描（in-flight 去重；完成后清空，失败不缓存以便重试） */
  private reposResolve?: Promise<void>;

  /** 面板已就绪时切换仓库；未就绪时挂起待 bootstrap 完成 */
  private openRepo(repoId: string): void {
    if (!this.ready) {
      this.pendingRepoId = repoId;
      return;
    }
    if (repoId !== this.currentRepoId && this.repos.some(r => r.id === repoId)) {
      void this.selectRepo(repoId);
    }
  }

  private constructor(private readonly context: vscode.ExtensionContext) {
    this.panel = vscode.window.createWebviewPanel(
      'gitboard.view',
      this.t('app'),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // 面板隐藏（切换到文件页签等）时保留 Webview 状态，切回后详情不丢
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out')],
      },
    );
    this.panel.iconPath = undefined;
    this.panel.webview.html = this.buildHtml();

    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(
        GITBOARD_SCHEME,
        new DiffContentProvider(() => this.service, this.roots),
      ),
      vscode.window.onDidChangeActiveColorTheme(() => this.post({ t: 'themeChanged' })),
      // Issue #9 实时刷新：编辑器保存 / 资源管理器增删改名文件不落 .git（refs/index watcher
      // 侦听不到）——工作副本矩阵陈旧是「显示混乱/不实时」的主因。订阅工作区事件去抖补刷
      // （workStateNow 自带 JSON 比对去重，无变化不推送）
      vscode.workspace.onDidSaveTextDocument(doc => this.scheduleWorkRefresh(doc.uri.fsPath)),
      vscode.workspace.onDidCreateFiles(e => this.scheduleWorkRefresh(e.files[0]?.fsPath)),
      vscode.workspace.onDidDeleteFiles(e => this.scheduleWorkRefresh(e.files[0]?.fsPath)),
      vscode.workspace.onDidRenameFiles(e => this.scheduleWorkRefresh(e.files[0]?.newUri.fsPath)),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('gitboard')) return;
        // D-R4：gitPath 变化 → 预热与共享发现缓存失效（下次发现用新 git）
        if (e.affectsConfiguration('gitboard.gitPath')) invalidateWarmRepos();
        this.config = readConfig();
        this.lang = resolveLang(this.config.language, vscode.env.language);
        this.t = createT(this.lang);
        this.panel.title = this.t('app');
        this.post({ t: 'configChanged', config: this.config, language: this.lang });
        this.updateStatusBar();
      }),
    );

    this.panel.onDidDispose(() => this.dispose(), null, context.subscriptions);
    this.panel.webview.onDidReceiveMessage(m => this.onMessage(m));
  }

  /** Issue #9：工作区文件事件（保存/增删改名）→ 300ms 去抖补刷工作副本；
   *  仅当前仓库内路径触发（他仓库/仓库外文件不误刷），面板存活且就绪时有效 */
  private workRefreshTimer: NodeJS.Timeout | undefined;
  private scheduleWorkRefresh(fsPath: string | undefined): void {
    if (this.disposed || !this.bootstrapped || !this.currentRepoId) return;
    const root = this.roots.get(this.currentRepoId);
    if (!root || !fsPath) return;
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
    if (norm(fsPath) !== norm(root) && !norm(fsPath).startsWith(norm(root) + '/')) return;
    if (this.workRefreshTimer) clearTimeout(this.workRefreshTimer);
    this.workRefreshTimer = setTimeout(() => {
      this.workRefreshTimer = undefined;
      this.workEpoch++;   // #109：编辑器保存 / 增删改名动过仓库，此前开始的刷新快照不再可信
      void this.workStateNow().catch(() => undefined);
    }, 300);
  }

  private dispose(): void {
    this.disposed = true;
    if (this.workRefreshTimer) { clearTimeout(this.workRefreshTimer); this.workRefreshTimer = undefined; }
    this.aiCts?.cancel();
    this.aiCts?.dispose();
    this.diagCts?.cancel();
    this.diagCts?.dispose();
    for (const w of this.watchers.values()) w.dispose();
    this.watchers.clear();
    this.statusBarItem?.dispose();
    GraphPanel.current = undefined;
  }

  private post(msg: ExtEvent | ExtResponse): void {
    if (!this.disposed) void this.panel.webview.postMessage(msg);
  }

  // ---------- HTML ----------

  private buildHtml(): string {
    // CSP nonce 用加密随机（而非 Math.random）
    const nonce = crypto.randomBytes(16).toString('hex');
    const outDir = path.join(this.context.extensionUri.fsPath, 'out');
    let js = '';
    let css = '';
    try { js = fs.readFileSync(path.join(outDir, 'webview.js'), 'utf8'); } catch { /* dev 尚未构建 */ }
    try { css = fs.readFileSync(path.join(outDir, 'webview.css'), 'utf8'); } catch { /* 无样式 */ }
    js = js.replace(/<\/script/gi, '<\\/script');
    const csp = this.panel.webview.cspSource;
    return `<!DOCTYPE html>
<html lang="${this.lang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} data:; font-src ${csp}; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${css}</style>
</head>
<body>
<div id="app" class="root"></div>
<script nonce="${nonce}">${js}</script>
</body>
</html>`;
  }

  // ---------- 消息路由 ----------

  private async onMessage(m: unknown): Promise<void> {
    if (m && (m as any).t === 'bootstrap') {
      await this.handleBootstrap();
      return;
    }
    const req = m as WVRequest;
    if (typeof req?.id !== 'number' || typeof req?.cmd !== 'string') return;   // E_PROTOCOL：静默丢弃
    // 仓库扫描未完成的早期请求（外壳先行渲染期间用户已可点击）：等扫描结束再路由，
    // 避免 service/runner 尚未就绪时报错；ensureRepos 幂等且不抛（失败路径同样置 resolved）。
    // git 无关命令（Issue #75，见 rpcGate.ts）不经闸门——工程目录/界面持久化等
    // 不被 git 探测→仓库发现→首仓库解析的长链阻塞，解析进行中即可交互
    if (!this.reposResolved && !GIT_FREE_CMDS.has(req.cmd)) await this.ensureRepos();
    this.channel.appendLine(`[req] ${req.cmd} #${req.id}`);
    try {
      const data = await this.route(req.cmd, req.args ?? {});
      this.post({ t: 'res', id: req.id, ok: true, data });
    } catch (e) {
      const msg = e instanceof GitError ? `${e.code}: ${e.message}` : String((e as Error)?.message ?? e);
      this.channel.appendLine(`[err] ${req.cmd}: ${msg}`);
      this.post({ t: 'res', id: req.id, ok: false, error: msg });
    }
  }

  private async route(cmd: string, args: any): Promise<any> {
    switch (cmd) {
      case 'selectRepo':
        await this.selectRepo(String(args.repoId));
        return null;
      case 'refresh': {
        // 纳入统一进度模型：进度行可见（refresh 秒级完成，不支持取消）
        const opId = ++this.opSeq;
        this.post({ t: 'opProgress', opId, kind: 'refresh', text: '' });
        try {
          await this.refresh(true);   // 用户显式刷新：必推送（绕过指纹去重）
          this.post({ t: 'opResult', opId, kind: 'refresh', ok: true });
        } catch (e) {
          this.post({ t: 'opResult', opId, kind: 'refresh', ok: false, message: String((e as Error)?.message ?? e) });
        }
        return null;
      }
      case 'loadMore':
        return this.loadMore(Number(args.offset));
      case 'commitDetail':
        return this.commitDetail(String(args.sha));
      case 'diff':
        return this.service!.diffOf(this.currentRoot(), args.mode, String(args.sha), String(args.path), args.base ? String(args.base) : undefined);
      case 'setFilter': {
        const cur = this.filters.get(this.currentRepoId!) ?? this.defaultFilter();
        // authors 显式传空数组表示清空（不能用 ?? 回退 cur）；noMerges 同理由纯视图切换驱动
        this.filters.set(this.currentRepoId!, sanitizeLogFilter({
          ...cur,
          ref: args.ref === undefined ? cur.ref : args.ref,
          scopeMode: args.scopeMode === undefined ? cur.scopeMode : args.scopeMode,
          includeRemote: args.includeRemote === undefined ? cur.includeRemote : !!args.includeRemote,
          authors: args.authors === undefined ? cur.authors : args.authors,
          since: args.since ?? cur.since,
          until: args.until ?? cur.until,
          noMerges: args.noMerges === undefined ? cur.noMerges : !!args.noMerges,
        }));
        await this.refresh(true);   // 用户显式切换筛选：必推送
        return null;
      }
      case 'listAuthors':
        return this.service!.authorsOf(this.currentRoot());
      case 'pullHistory':
        // Issue #59：工具栏入口——返回本会话 pull 摘要历史快照（最新在前）
        return [...this.pullHistory];
      case 'pr.open':
        return this.openCreatePr();
      case 'op:fetch':
        this.startOp({ kind: 'fetch', all: args.all !== false, remote: args.remote, prune: args.prune ?? this.config.fetchPrune });
        return null;
      case 'op:pull': {
        // F1（Issue #6）：默认不传 remote/branch——git 按分支级配置 branch.<name>.remote/merge 拉取。
        // Issue #112 跨分支拉取：From 选择弹窗显式传 refspec（远端行 <remote> <branch>；本地行 "." <branch>），
        // 沿用 BAD_BRANCH_RE 白名单校验（execFile 参数数组无 shell 面，此处为纵深防御）
        const fromRemote = typeof args.remote === 'string' ? args.remote.trim().slice(0, 200) : undefined;
        const fromBranch = typeof args.branch === 'string' ? args.branch.trim().slice(0, 200) : undefined;
        if ((fromRemote !== undefined) !== (fromBranch !== undefined)) {
          throw new Error(this.t('invalidPullFrom'));
        }
        if (fromBranch !== undefined && (!fromBranch || BAD_BRANCH_RE.test(fromBranch))) {
          throw new Error(this.t('invalidPullFrom'));
        }
        if (fromRemote !== undefined && !fromRemote) {
          throw new Error(this.t('invalidPullFrom'));
        }
        this.startOp({
          kind: 'pull', remote: fromRemote, branch: fromBranch,
          strategy: (args.strategy ?? this.config.defaultPullStrategy) as PullStrategy, autostash: !!args.autostash,
        });
        return null;
      }
      case 'op:push': {
        // Issue #115：branch 有三种形态——本地分支名（无上游：远端建同名分支）/ HEAD:<上游名>（当前分支，#14）/
        // refs/heads/<名>:<上游名>（非当前分支，侧栏「推送此分支」）。入口做白名单校验（纵深防御，与 op:pull
        // 同款；execFile 参数数组无 shell 面）：两段都不得以 - 开头（名为 --all 的分支会被 git 当选项解析）、
        // 无空白/控制字符、目标段非空（`a:` 在 git 里是删除远端分支）
        const ref = parsePushRef(args.branch);
        const remote = typeof args.remote === 'string' ? args.remote.trim() : '';
        if (!ref || !safeRefPart(remote)) throw new Error(this.t('invalidPushTarget'));
        this.startOp({ kind: 'push', remote, branch: args.branch, setUpstream: !!args.setUpstream });
        return null;
      }
      case 'op:reset':
        this.startOp({ kind: 'reset', sha: args.sha, mode: args.mode ?? 'mixed' });
        return null;
      case 'op:checkout': {
        // 新建分支（Issue #24 检出选择器）：名称做 git ref 规则校验（空白/控制符/元字符/.. 等），
        // 非法名直接报错不打 git；名称本身经 execFile 参数数组传递，无 shell 注入面
        const newBranch = typeof args.newBranch === 'string' ? args.newBranch.trim().slice(0, 200) : undefined;
        if (newBranch !== undefined && newBranch && BAD_BRANCH_RE.test(newBranch)) {
          throw new Error(this.t('invalidBranchName'));
        }
        this.startOp({
          kind: 'checkout', ref: args.ref, sha: args.sha, detached: !!args.detached,
          trackFrom: args.trackFrom, newBranch: newBranch || undefined,
        });
        return null;
      }
      case 'op:cancel':
        this.runner?.cancel(Number(args.opId));
        return null;

      case 'ui:openFile': {
        const rel = String(args.path);
        const file = this.safeJoin(this.currentRoot(), rel);
        if (!fs.existsSync(file)) {
          throw new Error(this.t('fileNotFound', { path: rel }));
        }
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), { preview: false });
        return null;
      }
      case 'ui:openFiles': {
        // 详情面板多选批量打开：不存在的（历史提交中已删除/移动）跳过并回报
        const rels = Array.isArray(args.paths) ? args.paths.map(String).slice(0, 50) : [];
        const missing: string[] = [];
        let opened = 0;
        for (const rel of rels) {
          const file = this.safeJoin(this.currentRoot(), rel);
          if (!fs.existsSync(file)) { missing.push(rel); continue; }
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file), { preview: false });
          opened++;
        }
        return { opened, missing };
      }
      case 'ui:openFileAt': {
        const u = gitboardUri(this.currentRepoId!, path.basename(String(args.path)), String(args.sha), String(args.path));
        const doc = await vscode.workspace.openTextDocument(u);
        await vscode.window.showTextDocument(doc, { preview: true });
        return null;
      }
      case 'ui:openDiffEditor':
        return this.openDiffEditor(args);
      case 'ui:revealInFM': {
        const rel = String(args.path);
        const root = this.currentRoot();
        const target = this.safeJoin(root, rel);
        // 存在性探测用 robust 形态：严格 MAX_PATH 系统上 >259 的真实文件普通 stat 会误报不存在
        this.channel.appendLine(`[reveal] target=${target} exists=${fsExistsRobust(target)}`);
        if (fsExistsRobust(target)) {
          await this.revealInFileManager(target);
          this.channel.appendLine('[reveal] explorer spawned, notifying');
          // 用 VS Code 原生通知，绝无遗漏
          void vscode.window.showInformationMessage(`${this.t('revealed')}: ${rel}`);
          return null;
        }
        // 文件已不在工作区（如浏览历史提交时已被删除）：回退到最近仍存在的父目录
        let dir = path.dirname(target);
        while (dir !== root && !fsExistsRobust(dir)) dir = path.dirname(dir);
        if (fsExistsRobust(dir)) {
          await this.revealInFileManager(dir);
          this.channel.appendLine(`[reveal] fallback dir=${dir}`);
          void vscode.window.showWarningMessage(this.t('revealParent'));
          return null;
        }
        this.channel.appendLine('[reveal] not found anywhere');
        void vscode.window.showWarningMessage(this.t('fileNotFound', { path: rel }));
        return null;
      }
      case 'ui:copy':
        await vscode.env.clipboard.writeText(String(args.text));
        return null;
      case 'ui:saveColWidths':
        await this.context.globalState.update('gitboard.colWidths', this.sanitizeColWidths(args.widths));
        return null;
      case 'ui:saveDetailPct': {
        // 高度百分比持久化：不同尺寸屏幕按相对高度恢复
        if (typeof args.pct === 'number' && Number.isFinite(args.pct)) {
          await this.context.globalState.update('gitboard.detailPct', Math.max(8, Math.min(85, Math.round(args.pct * 10) / 10)));
        }
        return null;
      }
      // ---------- 文件历史页（v0.14） ----------
      case 'files.ls': {
        if (!this.files) return { items: [], kind: 'dir' as const };
        return this.files.lsOf(this.currentRoot(), String(args.dir ?? ''));
      }
      case 'files.log': {
        if (!this.files) throw new Error('not ready');
        return this.files.fileLogOf(this.currentRoot(), String(args.path ?? ''));
      }
      case 'files.dirLog': {
        if (!this.files) throw new Error('not ready');
        return this.files.dirLogOf(this.currentRoot(), String(args.dir ?? ''), args.follow !== false);
      }
      case 'files.commitDiff': {
        // 详情展开：该文件此提交的变化（path = 当时路径；diffOf 复用 commit 模式）
        if (!this.service) throw new Error('not ready');
        const sha = String(args.sha ?? '');
        if (!/^[0-9a-f]{4,40}$/.test(sha)) throw new Error('bad sha');
        return this.service.diffOf(this.currentRoot(), 'commit', sha, String(args.path ?? ''));
      }
      case 'files.versionDiff': {
        if (!this.files) throw new Error('not ready');
        return this.files.blobDiffOf(this.currentRoot(), args.a, args.b);
      }
      case 'folder.move': {
        // 目标目录由 webview 内置目录选择对话框给出（原生 showOpenDialog 在部分环境下静默取消，已弃用）
        const rawSrcs = Array.isArray(args.srcs) ? args.srcs : [];
        const srcs = rawSrcs.map((x: any) => String(x)).filter((s: string) => !!s && safeRelPath(s) === s.trim().replace(/\\/g, '/'));
        if (rawSrcs.length && !srcs.length) {
          this.channel.appendLine('[folder.move] rejected paths: ' + rawSrcs.join(', '));
          return { ok: false, reason: 'invalid', error: 'unsupported path' };
        }
        if (!srcs.length) return { ok: false, reason: 'invalid', error: 'no selection' };
        if (typeof args.dst !== 'string') return { ok: false, reason: 'invalid', error: 'missing dst' };   // 目标必须显式给出（防旧客户端缺省误移到根）
        const dstRaw = args.dst.trim().replace(/\\/g, '/').replace(/\/+$/, '');
        if (dstRaw !== '' && !safeRelPath(dstRaw)) return { ok: false, reason: 'invalid', error: 'unsupported target' };
        const root = this.currentRoot();
        const dstAbs = dstRaw ? path.resolve(root, dstRaw) : root;
        if (!(dstAbs === root || dstAbs.startsWith(root + path.sep))) return { ok: false, reason: 'invalid', error: 'destination out of repo' };
        const st = await fs.promises.stat(dstAbs).catch(() => null);
        if (!st || !st.isDirectory()) return { ok: false, reason: 'invalid', error: 'target not a directory' };
        for (const s of srcs) {
          if (dstRaw === s || dstRaw.startsWith(s + '/')) return { ok: false, reason: 'invalid', error: 'nested move' };
        }
        const outcome = await this.runFileOp({ kind: 'moveFolder', srcs, dst: dstRaw || '.' });
        return { ok: outcome.ok, dst: outcome.ok ? dstRaw : undefined, reason: outcome.ok ? undefined : 'failed', error: outcome.ok ? undefined : outcome.outputTail };
      }
      case 'folder.rename': {
        const p = safeRelPath(String(args.path ?? ''));
        const name = safeRelPath(String(args.newName ?? ''));
        if (!p || !name || name.includes('/')) throw new Error('bad args');
        const outcome = await this.runFileOp({ kind: 'renamePath', path: p, name });
        return { ok: outcome.ok, error: outcome.ok ? undefined : outcome.outputTail };
      }
      case 'folder.delete': {
        const paths = (Array.isArray(args.paths) ? args.paths : []).map((x: any) => String(x)).filter((s: string) => !!s && safeRelPath(s) === s.trim().replace(/\\/g, '/'));
        if (!paths.length) return { ok: false };
        const root = this.currentRoot();
        const tracked: string[] = [];
        for (const p of paths) {
          const isTracked = await this.isTracked(p);
          if (isTracked) tracked.push(p);
          else {
            const abs = path.resolve(root, p);
            if (abs === root || abs.startsWith(root + path.sep)) {
              await fs.promises.rm(abs, { recursive: true, force: true }).catch(() => undefined);
            }
          }
        }
        let ok = true;
        let error: string | undefined;
        if (tracked.length) {
          const outcome = await this.runFileOp({ kind: 'deletePaths', paths: tracked });
          ok = outcome.ok;
          error = outcome.outputTail;
        }
        if (ok) this.files?.invalidateTree(root);
        return { ok, error };
      }
      case 'ui:saveFilesLayout': {
        const w = Math.max(280, Math.min(640, Math.round(Number(args.paneW)) || 388));
        const cols = Array.isArray(args.cols)
          ? args.cols.map((n: any) => Math.max(40, Math.min(600, Math.round(Number(n)) || 80))).slice(0, 4)
          : undefined;
        await this.context.globalState.update('gitboard.filesLayout', { paneW: w, cols });
        return null;
      }
      case 'ui:saveSideCollapsed': {
        await this.context.globalState.update('gitboard.sideCollapsed', !!args.collapsed);
        return null;
      }
      case 'ui:saveBranchGroups': {
        // 分支分组折叠组名集合（Issue #24）：字符串数组清洗后整体覆写
        const raw = Array.isArray(args.collapsed) ? args.collapsed : [];
        const collapsed = [...new Set(raw.map((s: any) => String(s).slice(0, 100)).filter(Boolean))].slice(0, 500);
        await this.context.globalState.update('gitboard.branchGroupsCollapsed', collapsed);
        return null;
      }
      case 'ui:saveNotifyWidth': {
        // 通知区拖拽宽度（#22 B1）：钳制后持久化
        const w = Math.round(Number(args.width));
        await this.context.globalState.update('gitboard.notifyWidth', Number.isFinite(w) && w >= 320 && w <= 560 ? w : undefined);
        return null;
      }
      case 'ui:saveSideWidth': {
        // 侧栏拖拽宽度：钳制 170–460 后持久化
        const w = Math.round(Number(args.width));
        await this.context.globalState.update('gitboard.sideWidth', Number.isFinite(w) && w >= 170 && w <= 460 ? w : undefined);
        return null;
      }
      case 'ui:openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'gitboard');
        return null;
      case 'ui:setAutoPullOnReject':
        // #106：被拒通知「以后自动」——写入用户级配置，onDidChangeConfiguration → configChanged
        // 全量下发，webview 侧 S.config 即时生效（本次链路由调用方自行发起）
        await vscode.workspace.getConfiguration('gitboard')
          .update('push.autoPullOnReject', !!args.value, vscode.ConfigurationTarget.Global);
        return null;

      // ---------- 工程切换（v0.11） ----------
      case 'projects.add': {
        const raw = String(args.path ?? '').trim();
        if (!raw) throw new Error('empty project path');
        const dir = path.resolve(raw);
        if (!fs.existsSync(dir)) throw new Error(this.t('projectNotFound', { path: dir }));
        const name = String(args.name ?? '').trim().slice(0, 80) || path.basename(dir) || dir;
        const list = this.readProjects();
        const exist = list.find(p => this.samePath(p.path, dir));
        if (exist) exist.name = name;   // 同路径重复添加 = 重命名
        else list.push({ id: repoIdOf(dir), name, path: dir });
        await this.saveProjects(list);
        return null;
      }
      case 'projects.rename': {
        const list = this.readProjects();
        const p = list.find(x => x.id === String(args.id ?? ''));
        const name = String(args.name ?? '').trim().slice(0, 80);
        if (p && name) {
          p.name = name;
          await this.saveProjects(list);
        }
        return null;
      }
      case 'projects.remove':
        await this.saveProjects(this.readProjects().filter(p => p.id !== String(args.id ?? '')));
        return null;
      case 'projects.pickFolder': {
        const picks = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false });
        return picks && picks[0] ? { path: picks[0].fsPath } : null;
      }
      case 'projects.open': {
        const p = this.readProjects().find(x => x.id === String(args.id ?? ''));
        if (!p) throw new Error(this.t('projectNotFound', { path: String(args.id ?? '') }));
        if (!fs.existsSync(p.path)) throw new Error(this.t('projectNotFound', { path: p.path }));
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p.path), { forceNewWindow: !!args.newWindow });
        return null;
      }
      case 'projects.reorder': {
        // 拖拽排序（v0.38）：未知 id 忽略、缺漏项原序垫底（applyProjectOrder 防御并发不一致）；
        // 顺序无变化（拖回原位）不落盘不推送
        const list = this.readProjects();
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        const next = applyProjectOrder(list, ids);
        if (next.some((p, i) => p !== list[i])) await this.saveProjects(next);
        return null;
      }

      // ---------- 工作副本（Commit 功能） ----------
      case 'work.state':
        return this.workStateNow();
      case 'work.stage':
        this.workStagePaths(Array.isArray(args.paths) ? args.paths.map(String) : [], true);
        return null;
      case 'work.unstage':
        this.workStagePaths(Array.isArray(args.paths) ? args.paths.map(String) : [], false);
        return null;
      case 'work.resolveConflict':
        this.workResolveConflict(Array.isArray(args.paths) ? args.paths.map(String) : [], args.ours !== false);
        return null;
      // ---------- 合并解决器（v0.10，设计方案 v1.3） ----------
      case 'merge.session':
        return this.mergeSessionOf(String(args.path ?? ''));
      case 'merge.resolve':
        this.mergeResolveSide(String(args.path ?? ''), args.side === 'theirs');
        return null;
      case 'merge.save':
        return this.mergeSaveFile(String(args.path ?? ''), String(args.content ?? ''), args.stage === true);
      case 'merge.deleteAccept':
        this.mergeDeleteAccept(String(args.path ?? ''), args.side === 'theirs');
        return null;
      case 'merge.finish':
        return this.mergeFinish();
      case 'merge.abort':
        return this.mergeAbort();
      case 'merge.previewBinary':
        return this.mergePreviewBinary(String(args.path ?? ''), args.side === 'theirs');
      // ---------- 标签 ----------
      case 'tag.create':
        this.startOp({ kind: 'tagCreate', name: String(args.name ?? ''), sha: args.sha ? String(args.sha) : undefined, message: args.message ? String(args.message) : undefined });
        return null;
      case 'tag.delete':
        this.startOp({ kind: args.remote ? 'tagDeleteRemote' : 'tagDelete', name: String(args.name ?? ''), remote: args.remote ? String(args.remote) : undefined });
        return null;
      case 'tag.push':
        this.startOp({ kind: 'tagPush', name: String(args.name ?? ''), remote: args.remote ? String(args.remote) : undefined });
        return null;
      case 'branch.delete': {
        // 删除本地分支（#39）：名称来自仓库分支列表而非自由输入，只做非空校验；
        // 仅删 refs/heads/<name>，永不带远端 refspec。-d 因「未完全合并」被拒时把
        // unmerged 报回前端，由前端二次确认后再带 force=true 走 -D
        const name = String(args.name ?? '').trim();
        if (!name) throw new Error('branch name required');
        const outcome = await this.startOp({ kind: 'branchDelete', name, force: !!args.force });
        return {
          ok: !!outcome?.ok,
          unmerged: !outcome?.ok && /not fully merged|git branch -D/i.test(outcome?.outputTail ?? ''),
          cancelled: outcome?.message === 'cancelled',
          error: outcome?.outputTail,
        };
      }
      case 'work.stageAll':
        this.startWorkOp({ kind: 'stage', all: true });
        return null;
      case 'work.unstageAll':
        this.startWorkOp({ kind: 'unstage', paths: ['.'] });
        return null;
      case 'work.discard':
        this.workDiscard(Array.isArray(args.paths) ? args.paths.map(String) : []);
        return null;
      case 'work.deleteFile':
        return this.deleteFiles(Array.isArray(args.paths) ? args.paths.map(String) : []);
      case 'work.diff': {
        const rel = String(args.path);
        const untracked = (this.lastWorkEntries?.unstaged ?? []).some(e => e.path === rel && e.untracked);
        if (untracked) return this.service!.untrackedDiffOf(this.safeJoin(this.currentRoot(), rel));
        return this.service!.diffOf(this.currentRoot(), 'worktree', 'HEAD', rel);
      }
      case 'work.commit':
        return this.workCommit(args);
      case 'work.recentMessages': {
        const list = await this.service!.recentMessages(this.currentRoot(), 12);
        const seen = new Set<string>();
        const out: { subject: string; body: string }[] = [];
        for (const m of list) {
          if (seen.has(m.subject)) continue;
          seen.add(m.subject);
          out.push(m);
          if (out.length >= 8) break;
        }
        return out;
      }
      case 'work.amendLoad': {
        const head = await this.service!.headCommitOf(this.currentRoot());
        if (!head) throw new Error(this.t('noCommits'));
        return { shortSha: head.shortSha, message: head.subject + (head.body ? `\n\n${head.body}` : '') };
      }
      case 'work.aiModels':
        return this.aiModels();
      case 'work.aiGenerate':
        return this.aiGenerate(args.modelId ? String(args.modelId) : undefined);
      case 'work.aiCancel':
        this.aiCts?.cancel();
        return null;
      // AI 错误诊断（Issue #8）
      case 'err.aiDiagnose':
        return this.aiDiagnose(args);
      case 'err.aiDiagnoseCancel':
        this.diagCts?.cancel();
        return null;
      case 'err.aiFixStep':
        return this.aiFixStep(args);
      case 'work.saveDraft':
        await this.context.globalState.update(`gitboard.commitDraft:${this.currentRepoId}`, {
          message: String(args.draft?.message ?? '').slice(0, 60000),
          pushAfter: !!args.draft?.pushAfter,
          amend: !!args.draft?.amend,
        });
        return null;
      case 'work.loadDraft':
        return this.context.globalState.get(`gitboard.commitDraft:${this.currentRepoId}`) ?? null;
      case 'work.saveLayout': {
        const clamp = (v: unknown, def: number, min: number, max: number) =>
          typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : def;
        await this.context.globalState.update('gitboard.workLayout', {
          filesW: clamp(args.filesW, 272, 200, 900),
          barH: clamp(args.barH, 150, 104, 320),
        });
        return null;
      }
      case 'ui:setView':
        await this.context.globalState.update('gitboard.lastView', args.view === 'work' ? 'work' : 'graph');
        return null;
      case 'ui:pickLanguage':
        await this.pickLanguage();
        return null;
      default:
        throw new Error(`unknown command: ${cmd}`);
    }
  }

  // ---------- 初始化与仓库 ----------

  /**
   * 启动时序（v0.14.7）：ready 不再等待 git 探测——外壳（配置/工程列表/布局记忆/语言）
   * 先行渲染，仓库发现后台异步进行，完成后推 reposChanged 补发；无仓库/大仓库慢加载
   * 不再阻塞整个界面。webview 回收重建（repos 已在内存）走热路径，ready 携带全量。
   */
  private async handleBootstrap(): Promise<void> {
    this.bootstrapped = true;
    startupMark('panel ready', { pending: !this.reposResolved });
    const version = String((this.context.extension.packageJSON as any).version ?? '');
    this.postStartView();
    if (this.reposResolved) {
      this.post({ t: 'ready', config: this.config, repos: this.repos, language: this.lang, colWidths: this.readColWidths(), selectedSha: this.lastSelectedSha, version, ...this.readyExtras() });
      await this.afterReposReady();
      this.flushFilesReveal();   // explorer 右键在 bootstrap 期间排队的定位
      this.flushCheckout();
      this.flushPullPicker();
      return;
    }
    this.post({ t: 'ready', config: this.config, repos: [], reposPending: true, language: this.lang, colWidths: this.readColWidths(), selectedSha: this.lastSelectedSha, version, ...this.readyExtras() });
    void this.ensureRepos();   // 后台：detect → discoverRepos → reposChanged → 自动选仓
    this.flushCheckout();
    this.flushPullPicker();
  }

  /** 检出选择器（Issue #24）：面板就绪后通知 webview；未就绪先挂起 */
  openCheckoutPicker(): void {
    if (!this.ready) {
      this.pendingCheckout = true;
      return;
    }
    this.post({ t: 'showCheckout' });
  }

  private flushCheckout(): void {
    if (!this.pendingCheckout) return;
    this.pendingCheckout = false;
    this.post({ t: 'showCheckout' });
  }

  /** 拉取 From 选择器（Issue #112）：与工具栏 Pull 按钮同入口；未就绪先挂起 */
  openPullPicker(): void {
    if (!this.ready) {
      this.pendingPullPicker = true;
      return;
    }
    this.post({ t: 'showPullPicker' });
  }

  private flushPullPicker(): void {
    if (!this.pendingPullPicker) return;
    this.pendingPullPicker = false;
    this.post({ t: 'showPullPicker' });
  }

  /** 初始视图：命令直达 / startView 配置（work | last）——不依赖 git，随首个 ready 先行 */
  private postStartView(): void {
    let showWork = this.pendingWorkView;
    this.pendingWorkView = false;
    if (this.config.startView === 'work') showWork = true;
    else if (this.config.startView === 'last' && this.context.globalState.get<string>('gitboard.lastView') === 'work') showWork = true;
    if (showWork) this.post({ t: 'showWork' });
  }

  /** 仓库就绪（或确认无仓库）后接续：挂起的仓库直达 / 重建重发 / 自动选首个仓库 */
  private async afterReposReady(): Promise<void> {
    if (this.pendingRepoId && this.repos.some(r => r.id === this.pendingRepoId)) {
      const id = this.pendingRepoId;
      this.pendingRepoId = undefined;
      await this.selectRepo(id);
    } else if (this.currentRepoId) {
      // webview 被回收后重建：重发当前仓库状态（强制——新 webview 无本地状态，指纹相同也必须推）
      await this.refresh(true);
    } else if (this.repos.length) {
      await this.selectRepo(this.repos[0].id);
    }
  }

  /** 确保仓库扫描完成（幂等：进行中复用同一 promise；失败不缓存，可重试） */
  private ensureRepos(): Promise<void> {
    if (this.reposResolved) return Promise.resolve();
    if (this.reposResolve) return this.reposResolve;
    this.reposResolve = this.resolveRepos().finally(() => { this.reposResolve = undefined; });
    return this.reposResolve;
  }

  private async resolveRepos(): Promise<void> {
    if (!this.executor) {
      const configured = vscode.workspace.getConfiguration('gitboard').get<string>('gitPath', '') || '';
      try {
        this.executor = await sharedDetect(configured, builtinGitPath());
      } catch {
        // git 不可用：仍结束扫描（界面显示无仓库引导 + 错误提示），不阻塞外壳
        this.post({ t: 'reposChanged', repos: [] });
        this.reposResolved = true;
        this.ready = true;
        this.post({ t: 'notify', level: 'error', message: `${this.t('gitNotFound')} — ${this.t('gitNotFoundHint')}` });
        return;
      }
      this.service = new GitService(this.executor);
      this.runner = new OpRunner(this.executor, undefined, () => this.config.netStallTimeout);
      this.verifier = new OpVerifier(this.executor);
      this.pullSummary = new PullSummaryService(this.executor);
      this.files = new FilesService(this.executor);
    }
    this.repos = await warmRepos();   // Issue #56 预热：activate 期已并行启动，此处通常即刻返回
    for (const r of this.repos) this.roots.set(r.id, r.root);
    this.post({ t: 'reposChanged', repos: this.repos });
    startupMark('reposChanged', { repos: this.repos.length });
    this.reposResolved = true;
    this.ready = true;
    // 首仓库解析后台接续（Issue #75）：不纳入 reposResolve——闸门等待者（含 RPC）只等
    // 「仓库发现」，自动选仓 + 首页 buildState 与用户操作并发，大仓库首解析不再拖住在途
    // 请求；并发竞态由既有 refresh 去抖合并与 stateVersions 快照令牌兜底。
    // afterReposReady 同步前缀即完成选仓（currentRepoId 置位），等待者恢复时服务已可寻址
    void this.afterReposReady()
      .then(() => this.flushFilesReveal())   // explorer 右键排队的定位：仓库就绪后才可寻址
      .catch(() => undefined);
  }

  private currentRoot(): string {
    const root = this.currentRepoId ? this.roots.get(this.currentRepoId) : undefined;
    if (!root) throw new Error('no repository selected');
    return root;
  }

  private async selectRepo(repoId: string): Promise<void> {
    if (!this.repos.some(r => r.id === repoId)) return;
    this.currentRepoId = repoId;
    this.lastPostedFingerprint = undefined;   // 换仓库：指纹失效，必推送
    this.watchers.get(repoId)?.dispose();
    this.watchers.delete(repoId);
    const root = this.roots.get(repoId)!;
    // T2/D-R3：与侧栏树共享同一仓库的 .git 监视（引用计数），避免两套句柄
    const watcher = acquireRepoWatch(
      root,
      files => { this.onWatch(files); },
      message => { this.channel.appendLine(message); },
    );
    this.watchers.set(repoId, watcher);

    await this.refresh();
  }

  /**
   * watcher 事件分类（v0.7.2 性能优化）：
   * 仅 index 变化（暂存/取消暂存类操作）→ 只推工作副本状态，跳过整图重建；
   * 其余（HEAD/refs 等）→ 全量刷新。轻量路径仍校验 HEAD 未变，防 fs.watch 偶发丢事件。
   */
  private onWatch(files: string[]): void {
    this.workEpoch++;   // #109：仓库文件动了，此前开始的刷新所带的 status 快照不再可信
    if (!this.service || !this.currentRepoId) return;
    const indexOnly = files.length > 0 && files.every(f => f === 'index');
    this.channel.appendLine(`[watch] repo=${this.currentRepoId} files=${JSON.stringify(files)} → ${indexOnly ? '轻量' : '全量'}`);
    if (!indexOnly) {
      void this.refresh();
      return;
    }
    void (async () => {
      try {
        const root = this.roots.get(this.currentRepoId!)!;
        const head = await this.service!.headShaOf(root);
        if ((head ?? '') !== (this.lastState?.head.sha ?? '')) {
          await this.refresh();   // HEAD 实际变了（漏事件兜底）
          return;
        }
        await this.workStateNow();
      } catch { /* 下次触发兜底 */ }
    })();
  }

  /**
   * 重建当前仓库 RepoState 并推送（保留过滤）。
   * 合并去抖（v0.7.2）：进行中的调用被复用，期间的新请求合并为结束后再跑一轮；
   * 指纹去重：refs/HEAD/dirty/筛选均未变化时跳过推送，webview 免于全量重渲染。
   */
  private refreshInFlight?: Promise<void>;
  private refreshAgain = false;
  private lastPostedFingerprint?: string;
  /** C3：[startup] 首个 repoState 时间戳只记一次 */
  private firstRepoStateMarked = false;
  /** #115：下一轮要带的「落定操作」类型——startOp 在操作成功后强制补推的那一轮 repoState 才带 settledOp；
   *  落在在途轮期间时留到尾随轮（在途轮可能是操作完成前就开始算的旧快照，不能标） */
  private settledOp: OpKind | undefined;

  /**
   * force：跳过指纹去重，本轮必推送 repoState。
   * 用于用户显式操作（刷新按钮 / pull / fetch / push / checkout / reset / commit 成功）——
   * webview 本地可能处于脏状态（分页错位残留等），只有重推 repoState 才能重建；
   * watcher 自动刷新不传 force，保留去重以抑制刷新风暴。
   *
   * afterOp（#115）：操作成功后调用时传操作类型——该轮 repoState 带 settledOp。前端的「检出并拉取
   * 推送」只认带标记且 HEAD 已切换的这一帧：检出期间 watcher 触发的刷新可能读到旧 HEAD、又在
   * opResult 之后才到，按「到达顺序」判断会被这种旧快照误导
   */
  private refresh(force = false, afterOp?: OpKind): Promise<void> {
    if (force) this.lastPostedFingerprint = undefined;
    if (afterOp) this.settledOp = afterOp;
    if (this.refreshInFlight) {
      this.refreshAgain = true;   // 已有进行中/排队的刷新：合并进来（指纹已清，本轮或尾随轮必推）
      return this.refreshInFlight;
    }
    const p = (async () => {
      for (;;) {
        this.refreshAgain = false;
        const settled = this.settledOp;
        this.settledOp = undefined;
        await this.doRefresh(settled);
        if (!this.refreshAgain) return;
      }
    })();
    this.refreshInFlight = p.finally(() => { this.refreshInFlight = undefined; });
    return this.refreshInFlight;
  }

  private async doRefresh(settledOp?: OpKind): Promise<void> {
    if (!this.service || !this.currentRepoId) return;
    const repoId = this.currentRepoId;
    const root = this.roots.get(repoId)!;
    this.files?.invalidateTree(root);   // HEAD 可能已变：文件页快照失效重建
    const t0 = Date.now();
    const version = (this.stateVersions.get(repoId) ?? 0) + 1;
    this.stateVersions.set(repoId, version);
    const epoch0 = this.workEpoch;   // #109：记住刷新开始时的工作区世代，结束时据此判断快照是否还新鲜
    try {
      // Issue #56：status 由 buildState 并行跑（与 refs/HEAD 并发）并随结果带回——
      // 工作副本矩阵复用同一次 status，打开链路不再有先行串行段
      const filter = this.filters.get(repoId) ?? this.defaultFilter();
      const { state, scanned: scanned0, status } = await this.service.buildState(root, repoId, filter, this.config.commitPageSize, version, {
        order: this.config.logOrder,
      });
      const fk = JSON.stringify(filter);
      // 扫描游标（Issue #5）：带日期窗口时补页/续扫须从扫描深度（≠产出计数）继续
      this.scanCursors.set(repoId, { filterKey: fk, scanned: scanned0 });
      // 已加载深度补齐：用户加载过多页时，按当前 refs 快照补页到原深度再推送——
      // 避免列表被刷新截断回首页（滚动位置 clamp + 新旧快照混拼都会造成"提交缺失"）
      const loaded = this.loadedCounts.get(repoId);
      const target = loaded && loaded.filterKey === fk ? loaded.count : 0;
      const needMore = target > state.commits.length && state.hasMore;
      if (needMore) {
        const ctx = {
          localBranches: new Set(state.branches.map(b => b.name)),
          remoteBranches: new Set(state.remotes.flatMap(g => g.branches.map(b => b.name))),
        };
        const scopeRefs = this.scopeRefsOf(state.branches, state.remotes, state.head.branch, filter);
        let fp0 = '';
        try { fp0 = this.refsFingerprintOf(await this.service.refsOf(root)); } catch { /* 校验尽力而为 */ }
        const extra: Commit[] = [];
        let more = state.hasMore;
        let scanned = scanned0;
        while (state.commits.length + extra.length < target && more) {
          const page = await this.commitsFill(root, filter, scanned, this.config.commitPageSize, ctx, this.config.logOrder, scopeRefs);
          scanned = page.scanned;
          this.scanCursors.set(repoId, { filterKey: fk, scanned });
          if (!page.commits.length) { more = page.hasMore; break; }   // 空产出：如实保留扫描状态（cap 截断时 true，区别于扫尽）
          extra.push(...page.commits);
          more = page.hasMore;
        }
        try {
          // 补页期间 refs 未漂移才合并（各页同快照，拼接无缺口）；漂移则按首页推送，下轮刷新重推完整深度
          if (!fp0 || this.refsFingerprintOf(await this.service.refsOf(root)) === fp0) {
            state.commits.push(...extra);
            state.hasMore = more;
            state.commitsLoaded = state.commits.length;
          } else {
            // 漂移丢弃 extra：游标回拨到首页扫描深度，防深游标+浅列表造成后续续扫缺口
            this.scanCursors.set(repoId, { filterKey: fk, scanned: scanned0 });
          }
        } catch { /* 校验尽力而为 */ }
      }
      this.loadedCounts.set(repoId, { count: state.commits.length, filterKey: fk });
      this.lastState = state;
      const cache = new Map<string, Commit>();
      for (const c of state.commits) cache.set(c.sha, c);
      this.commitCache.set(repoId, cache);
      // 记忆的选中提交已不在当前列表（过滤/切换分支等）则清除
      if (this.lastSelectedSha && !cache.has(this.lastSelectedSha)) {
        this.lastSelectedSha = undefined;
      }
      // 指纹去重：refs/HEAD/dirty/筛选（含范围档）/分页状态未变则不重复推送
      const fp = JSON.stringify([
        state.head.sha, state.head.branch, state.head.detached,
        state.status.dirtyCount, state.filterRef, state.scopeMode, state.logFilter, state.hasMore,
        state.branches.map(b => b.fullName + b.sha).join(';'),
        state.remotes.flatMap(g => g.branches.map(b => b.name + b.sha)).join(';'),
        state.tags.map(t => t.name + t.sha).join(';'),
      ]);
      const changed = fp !== this.lastPostedFingerprint;
      if (changed) {
        this.lastPostedFingerprint = fp;
        this.post({ t: 'repoState', state, settledOp });
        if (!this.firstRepoStateMarked) {
          this.firstRepoStateMarked = true;
          startupMark('first repoState', { repo: repoId });
        }
        this.updateStatusBar();
        GraphPanel.onDidStateChange.fire({
          repoId,
          dirtyCount: state.status.dirtyCount,
          branch: state.head.branch,
          detached: state.head.detached,
        });
      }
      this.channel.appendLine(`[refresh] repo=${repoId} head=${state.head.sha.slice(0, 7)} commits=${state.commits.length} pushed=${changed ? 'yes' : 'no(dedup)'} ${Math.round(Date.now() - t0)}ms`);
      // #109：刷新期间仓库又动过（操作 / watcher / 编辑器保存）→ buildState 顺带算出的 status 快照可能
      // 过期，不能直接推给 webview（过期快照会把「合并前是干净的」当成现状）；改算新鲜的
      if (this.workEpoch === epoch0) {
        void this.doWorkState(false, { entries: status.entries, merging: status.merging }).catch(() => undefined);
      } else {
        void this.workStateNow().catch(() => undefined);
      }
    } catch (e) {
      this.channel.appendLine(`[refresh] repo=${repoId} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      this.post({ t: 'notify', level: 'error', message: String((e as Error)?.message ?? e) });
    }
  }

  private async loadMore(offset: number): Promise<{ commits: unknown[]; hasMore: boolean } | null> {
    if (!this.service || !this.currentRepoId) return null;
    const repoId = this.currentRepoId;
    const root = this.roots.get(repoId)!;
    const ctx = {
      localBranches: new Set(this.lastState?.branches.map(b => b.name) ?? []),
      remoteBranches: new Set(this.lastState?.remotes.flatMap(g => g.branches.map(b => b.name)) ?? []),
    };
    const filter = this.filters.get(repoId) ?? this.defaultFilter();
    const scopeRefs = this.scopeRefsOf(this.lastState?.branches ?? [], this.lastState?.remotes ?? [], this.lastState?.head.branch, filter);
    const fk = JSON.stringify(filter);
    // 扫描游标（Issue #5）：带日期窗口时续扫偏移 ≠ 产出计数；无游标（同 filter 首查）回退产出计数——
    // 无窗口时两者恒等，语义不变
    const cursor = this.scanCursors.get(repoId);
    const scanOffset = cursor && cursor.filterKey === fk ? cursor.scanned : offset;
    // 状态快照令牌（Issue #5）：fill 在途期间发生过 doRefresh（stateVersions 自增，如筛选变更/刷新）
    // 则本页与游标属旧快照——不可覆写 scanCursors/loadedCounts（旧 filterKey 覆写新值会造成续扫
    // 重复/缺口），丢弃本页并强制重推，由刷新机制重建
    const ver0 = this.stateVersions.get(repoId) ?? 0;
    let fp0 = '';
    try { fp0 = this.refsFingerprintOf(await this.service.refsOf(root)); } catch { /* 校验尽力而为 */ }
    const { commits, hasMore, scanned } = await this.commitsFill(root, filter, scanOffset, this.config.commitPageSize, ctx, this.config.logOrder, scopeRefs);
    if ((this.stateVersions.get(repoId) ?? 0) !== ver0) {
      void this.refresh(true);
      return null;
    }
    this.scanCursors.set(repoId, { filterKey: fk, scanned });
    // 在途期间 refs 已变：此页与首页不同快照，拼接会错位（缺提交/重复）——不推送，
    // 主动驱动一轮强制刷新（watcher 可能丢事件，repoState 到达可复位前端加载状态并重建列表）
    try {
      if (fp0 && this.refsFingerprintOf(await this.service.refsOf(root)) !== fp0) {
        void this.refresh(true);
        return null;
      }
    } catch { /* 校验尽力而为 */ }
    this.loadedCounts.set(repoId, { count: offset + commits.length, filterKey: fk });
    const cache = this.commitCache.get(repoId);
    for (const c of commits) cache?.set(c.sha, c);
    this.post({ t: 'commitsAppend', repoId, offset, commits, hasMore });
    return { commits: commits.map(c => c.sha), hasMore };
  }

  /**
   * 凑页补扫（Issue #5；#12 起循环体为 service.fillScan 纯函数）：时间段过滤在宿主侧按
   * 作者日期过滤后，单次 commitsPage 的产出可能不足 limit，循环续扫直到凑满 / 扫尽 /
   * 达 SCAN_CAP（上限截断时如实返回 hasMore，前端下次 loadMore 从 scanCursors 续扫，
   * 连续空页由前端熔断并经「继续扫描」入口恢复——Issue #11）。
   * 无日期窗口时单发即精确（git 侧过滤与 -n/--skip 同管道），直接走 commitsPage。
   */
  private async commitsFill(root: string, filter: LogFilter, scanOffset: number, limit: number, ctx: { localBranches: Set<string>; remoteBranches: Set<string> }, order: 'topo' | 'date', scopeRefs?: readonly string[] | null): Promise<{ commits: Commit[]; hasMore: boolean; scanned: number }> {
    if (!authorDateWindow(filter.since, filter.until)) {
      return this.service!.commitsPage(root, filter, scanOffset, limit, ctx, order, scopeRefs);
    }
    return fillScan(
      scan => this.service!.commitsPage(root, filter, scan, limit, ctx, order, scopeRefs),
      scanOffset, limit, SCAN_CAP,
    );
  }

  /** per-repo 初始筛选：范围/远程可见性取自配置（SourceTree 样式：readConfig 已归一化旧值 local） */
  private defaultFilter(): LogFilter {
    return { ref: null, scopeMode: this.config.graphBranchScope, includeRemote: this.config.graphShowRemote, authors: [], since: '', until: '', noMerges: false };
  }

  /** 由最近一次 repoState 的 refs 快照组装范围起点（loadMore/补页；快照漂移由指纹校验兜底） */
  private scopeRefsOf(branches: { name: string; fullName: string; upstream?: string }[], remotes: { branches: { fullName: string }[] }[], headBranch: string | undefined, filter: LogFilter): string[] | null {
    const remoteFullNames = new Set<string>();
    for (const g of remotes) for (const b of g.branches) remoteFullNames.add(b.fullName);
    return scopeStartRefs(branches, remoteFullNames, headBranch, filter);
  }

  /** refs 快照指纹：全部 ref 的 sha 串联（loadMore 在途漂移检测用，实时读取而非 lastState 缓存） */
  private refsFingerprintOf(refs: { sha: string }[]): string {
    return refs.map(r => r.sha).join('|');
  }

  private async commitDetail(sha: string): Promise<unknown> {
    if (!this.service) throw new Error('not ready');
    const repoId = this.currentRepoId!;
    this.lastSelectedSha = sha;   // 面板重建（Webview 被回收）后恢复选中
    let commit = this.commitCache.get(repoId)?.get(sha);
    if (!commit) {
      // 兜底：不在已加载页内（极少发生）——以 sha 作为 ref 单条查询
      const { commits } = await this.service.commitsPage(this.currentRoot(), { ...DEFAULT_FILTER, ref: sha }, 0, 1);
      commit = commits[0];
      if (!commit) throw new Error(`commit not found: ${sha}`);
      this.commitCache.get(repoId)?.set(sha, commit);
    }
    return this.service.detailOf(this.currentRoot(), commit);
  }

  private async openDiffEditor(args: any): Promise<null> {
    const sha = String(args.sha);
    const filePath = String(args.path);
    const base = args.base ? String(args.base) : undefined;
    const worktree = !!args.worktree;
    const commit = this.commitCache.get(this.currentRepoId!)?.get(sha);
    const leftRef = base ?? commit?.parents[0] ?? EMPTY_REF;
    const fileName = path.basename(filePath);
    const left = gitboardUri(this.currentRepoId!, fileName, leftRef, filePath);
    const right = worktree
      ? vscode.Uri.file(this.safeJoin(this.currentRoot(), filePath))
      : gitboardUri(this.currentRepoId!, fileName, sha, filePath);
    const leftShort = leftRef === EMPTY_REF || leftRef === EMPTY_TREE ? 'new' : leftRef.slice(0, 7);
    const rightShort = worktree ? 'worktree' : sha.slice(0, 7);
    await vscode.commands.executeCommand(
      'vscode.diff', left, right, `${fileName} (${leftShort} ↔ ${rightShort})`, { preview: true },
    );
    return null;
  }

  // ---------- 操作 ----------

  /** lastState 引用快照（fullName → sha），fetch 前后对比用 */
  private snapshotRefs(): Map<string, string> {
    const m = new Map<string, string>();
    const st = this.lastState;
    if (!st) return m;
    for (const b of st.branches) m.set(b.fullName, b.sha);
    for (const g of st.remotes) for (const b of g.branches) m.set(b.fullName, b.sha);
    for (const tg of st.tags) m.set(tg.name, tg.sha);
    return m;
  }

  /**
   * Pull 摘要（v0.13；#31 收窄为仅 pull 触发）：新 HEAD 为起点，可达于新 HEAD、
   * 不可达于旧本地引用即为"本次合并的提交"。fetch 不再弹摘要——远端新提交由
   * 分支 ↓n 徽标与提交图（refs 变化自动刷新）承载，摘要只在合并完成后呈现。
   * 尽力而为：失败不影响操作结果。
   */
  private async collectPullSummary(
    root: string,
    before: Map<string, string>,
    headBefore?: string,
  ): Promise<void> {
    if (!this.service || !this.pullSummary || !this.config.pullFetchSummary || !this.currentRepoId) return;
    const include: string[] = [];
    const head = await this.service.headShaOf(root);
    if (head && head !== headBefore) include.push(head);
    if (!include.length) return;
    // 排除集只取本地侧（本地分支 + 旧 HEAD）：远端跟踪引用天然包含"新到本地"的上游提交
    // （fetch/后台自动获取先行更新 refs 时尤甚），全量排除会使摘要漏弹（v0.13 修复）
    const exclude = [...new Set([
      ...[...before.entries()].filter(([k]) => k.startsWith('refs/heads/')).map(([, v]) => v),
      ...(headBefore ? [headBefore] : []),
    ])];
    const { entries, truncated } = await this.pullSummary.of(root, include, exclude);
    if (entries.length) {
      const stat = await this.statPullFiles(root, entries);
      // Issue #51：记录历史快照（最新在前，封顶 5 条）随事件下发，弹窗内可回看
      this.pullHistory.unshift({ at: new Date().toISOString(), entries, truncated, stat });
      if (this.pullHistory.length > PULL_HISTORY_MAX) this.pullHistory.length = PULL_HISTORY_MAX;
      this.post({ t: 'pullSummary', repoId: this.currentRepoId, kind: 'pull', entries, truncated, stat, history: [...this.pullHistory] });
    }
    this.channel.appendLine(`[summary] pull new=${entries.length} include=${include.length} exclude=${exclude.length}`);
  }

  /**
   * 摘要文件的工作区现状（大小/修改时间）：rename 取新路径，唯一去重后并发 stat。
   * 只读尽力而为——Issue #29 三态：存在=值；**null=已探测不存在**（已被同批后续
   * 提交删除/移动，UI 据此禁用行操作）；超 MAX_STAT 上限未采集=键缺失（不禁用）。
   */
  private async statPullFiles(root: string, entries: { files: string[] }[]): Promise<PullFileStatMap> {
    const paths = new Set<string>();
    const MAX_STAT = 1000;   // 防御上限：500 提交 × 500 文件的理论极值不逐个 stat
    for (const e of entries) {
      for (const f of e.files) {
        if (paths.size >= MAX_STAT) break;
        paths.add(f.includes(RENAME_SEP) ? f.split(RENAME_SEP)[1] : f);
      }
      if (paths.size >= MAX_STAT) break;
    }
    const out: PullFileStatMap = {};
    await Promise.all([...paths].map(async p => {
      try {
        const st = await fs.promises.stat(this.safeJoin(root, p));
        if (st.isFile()) out[p] = { size: st.size, mtime: st.mtime.toISOString() };
        else out[p] = null;   // 非常规条目（目录等）：按不存在处理防误点
      } catch {
        out[p] = null;        // 不在工作区（未合并/已删除）：显式记录供 UI 禁用
      }
    }));
    return out;
  }

  /** 文件页操作（v0.14）：移动/重命名/删除——同 startOp 的进度与结果转发，但等待完成并返回 outcome */
  private async runFileOp(spec: OpSpec): Promise<{ ok: boolean; outputTail?: string }> {
    if (!this.runner || !this.currentRepoId) return { ok: false };
    const root = this.roots.get(this.currentRepoId)!;
    const kind = spec.kind;
    const { opId, onProgress } = this.beginOp(kind);
    const outcome = await this.runner.run(root, spec, opId, onProgress, this.doneMsg(kind));
    this.post({ t: 'opResult', opId, kind, ok: outcome.ok, message: outcome.message, outputTail: outcome.outputTail });
    if (outcome.ok) {
      this.files?.invalidateTree(root);
      void this.refresh(true);
      void this.workStateNow().catch(() => undefined);
    }
    return outcome;
  }

  /** ls-files 判定跟踪状态（未跟踪项删除走磁盘而非 git rm） */
  private async isTracked(relPath: string): Promise<boolean> {
    if (!this.files) return true;
    return this.files.trackedOf(this.currentRoot(), relPath);
  }

  /** explorer 右键「查看文件历史」：定位到所属仓库并通知 webview 选中该路径 */
  revealInFiles(absPath: string): void {
    for (const r of this.repos) {
      const root = this.roots.get(r.id);
      if (!root || !(absPath === root || absPath.startsWith(root + path.sep))) continue;
      const rel = path.relative(root, absPath).replace(/\\/g, '/');
      this.pendingFilesReveal.push(rel);
      if (!this.ready) return;   // bootstrap 完成后统一 flush
      if (r.id === this.currentRepoId) this.flushFilesReveal();
      else void this.selectRepo(r.id).then(() => this.flushFilesReveal());
      return;
    }
  }

  private flushFilesReveal(): void {
    while (this.pendingFilesReveal.length) {
      this.post({ t: 'filesReveal', path: this.pendingFilesReveal.shift()! });
    }
  }

  /** 同仓库网络操作在途登记（F4/Issue #6 起；#31 收紧为全互斥） */
  private netInFlight = new Map<string, Set<string>>();

  /** 网络操作统一登记入口（Issue #7 方案 C 修复 #16；#31 语义收紧）：
   *  fetch/pull/push/tagPush/tagDeleteRemote 全互斥——该仓库**任一**网络操作
   *  在途/排队中时拒绝新网络 op（pull ⊇ fetch 语义叠加与排队重复由此杜绝；
   *  按钮层 disable 之外，命令面板等旁路入口的兜底） */
  private enqueueNet(root: string, spec: OpSpec): boolean {
    if (spec.kind !== 'fetch' && spec.kind !== 'pull' && spec.kind !== 'push'
      && spec.kind !== 'tagPush' && spec.kind !== 'tagDeleteRemote') return true;
    const inflight = this.netInFlight.get(root);
    if (inflight?.size) return false;
    this.netInFlight.set(root, new Set([spec.kind]));
    return true;
  }

  private releaseNetKind(root: string, spec: OpSpec): void {
    const s = this.netInFlight.get(root);
    if (!s) return;
    s.delete(spec.kind);
    if (!s.size) this.netInFlight.delete(root);
  }

  /** 操作后校验警告文案（Issue #6 后续）：按 reason 选 i18n 键与参数 */
  private verifyWarnText(kind: string, v: VerifyResult): string {
    switch (v.reason) {
      case 'behind': return this.t('verifyWarnPull', { ref: v.ref ?? '', n: String(v.n ?? 0) });
      case 'ahead': return this.t('verifyWarnPush', { ref: v.ref ?? '', n: String(v.n ?? 0) });
      case 'headUnchanged': return this.t('verifyWarnHeadUnchanged');
      case 'headMismatch': return this.t('verifyWarnHeadMismatch');
      case 'tagMissing': return this.t('verifyWarnTagMissing', { name: v.name ?? '' });
      case 'tagExists': return this.t('verifyWarnTagExists', { name: v.name ?? '' });
      case 'remoteDrift': return this.t('verifyWarnRemoteDrift', { ref: v.ref ?? '' });
      case 'notMerged': return this.t('verifyWarnPullFrom', { ref: v.ref ?? '' });
      default: return this.t(`${kind}Done`);
    }
  }

  // ---------- op 包装公共件（#46 收敛 5 处逐字重复的样板） ----------

  /** 进度转发 lambda：超长行截断（117+…）后转发 opProgress */
  private forwardProgress(opId: number, kind: OpKind): (text: string, pct?: number) => void {
    return (text, pct) => this.post({ t: 'opProgress', opId, kind, text: text.length > 120 ? text.slice(0, 117) + '…' : text, pct });
  }

  /** 分配 opId 并立即播报「进行中」（不等首条 --progress 输出）：runFileOp / startOp / workCommit 共用 */
  private beginOp(kind: OpKind): { opId: number; onProgress: (text: string, pct?: number) => void } {
    const opId = ++this.opSeq;
    this.workEpoch++;   // #109：操作一开始就可能改动仓库
    this.post({ t: 'opProgress', opId, kind, text: '' });
    return { opId, onProgress: this.forwardProgress(opId, kind) };
  }

  /** buildDone 标准形态：成功 `${kind}Done`（可覆盖键）/ 失败 `opFailed` */
  private doneMsg(kind: string, doneKey?: string): (ok: boolean) => string {
    return ok => ok ? this.t(doneKey ?? `${kind}Done`) : this.t('opFailed', { op: this.t(kind) });
  }

  /** 操作后快速校验（Issue #6 后续；#46 收敛 startOp/workCommit 两处同构块）：fail-open，warn 转琥珀文案 */
  private async verifyOutcome(
    root: string, spec: OpSpec, kind: string, message: string,
    ctx: { headBefore?: string } = {},
  ): Promise<{ message: string; verify?: 'pass' | 'warn' | 'unknown' }> {
    if (!this.verifier || this.config.opVerify === 'off') return { message };
    const v = await this.verifier.verify(root, spec, ctx, this.config.opVerify === 'deep' ? 'deep' : 'quick');
    if (v.verdict === 'warn') return { message: this.verifyWarnText(kind, v), verify: 'warn' };
    if (v.verdict !== 'skip') return { message, verify: v.verdict };
    return { message };
  }

  /** 统一操作入口（Issue #8：返回 Promise 供修复步骤逐步 await；普通调用方照旧忽略返回值） */
  private startOp(spec: OpSpec): Promise<OpOutcome | undefined> {
    if (!this.runner || !this.currentRepoId) return Promise.resolve(undefined);
    const root = this.roots.get(this.currentRepoId)!;
    // #31：网络操作全互斥——在途时拒绝入队并提示（按钮层已 disable，此处兜底
    // 命令面板/续推链等旁路入口；替代 #6 F4 的同 kind 静默去重语义）
    if (!this.enqueueNet(root, spec)) {
      this.post({ t: 'notify', level: 'warn', message: this.t('netOpBusy') });
      return Promise.resolve(undefined);
    }
    const releaseKind = (): void => this.releaseNetKind(root, spec);
    const kind = spec.kind;
    const label = this.t(kind);
    // 立即播报"进行中"（不等首条 --progress 输出），按钮随即进入繁忙态（#46 经 beginOp）
    const { opId, onProgress } = this.beginOp(kind);
    const refsBefore = kind === 'fetch' || kind === 'pull' ? this.snapshotRefs() : undefined;
    const headBefore = kind === 'pull' ? this.lastState?.head.sha : undefined;   // 摘要范围：pull 前后 HEAD 差
    // F3（Issue #6）：pull 的"已是最新"反馈带上游分支名——拉错分支/远端时一眼可见
    const upstreamBefore = kind === 'pull' ? this.lastState?.branches.find(b => b.isHead)?.upstream : undefined;
    return this.runner.run(
      root, spec, opId, onProgress,
      ok => ok ? this.t(`${kind}Done`) : this.t('opFailed', { op: label }),
    ).then(async outcome => {
      // #109（评审）：操作落定本身也算一次变动——落定之前开始的刷新，它顺带算出的 status 快照可能是
      // 操作中途的状态（期间若恰好没有 watcher 事件，世代不会变，快照就会被当成现状直接推出去）
      this.workEpoch++;
      try {
        if (outcome.message === 'cancelled') {
          this.post({ t: 'opResult', opId, kind, ok: false, cancelled: true, message: this.t('opCancelled') });
          return outcome;
        }
        // 结果细化：让"点了但没变化"也有明确反馈（v0.7.1）
        let message = outcome.message;
        let verify: 'pass' | 'warn' | 'unknown' | undefined;
        if (outcome.ok) {
          if (kind === 'fetch' && refsBefore) {
            try {
              const after = await this.service!.refsOf(root);
              let n = 0;
              for (const r of after) {
                if (refsBefore.get(r.fullName) !== r.sha) n++;
              }
              message = n > 0 ? this.t('fetchUpdated', { n }) : this.t('fetchUpToDate');
            } catch { /* 保留默认消息 */ }
          } else if (kind === 'pull' && /already up to date/i.test(outcome.stdoutTail ?? '')) {
            // F3（Issue #6）："已是最新"带来源名便于诊断拉错分支/远端；
            // Issue #112 跨分支拉取带显式 refspec 时来源=所选拉取源（本地源显示纯分支名），
            // 不能误标为与当前上游一致；矛盾校验（上游领先却未合并）已由下方 OpVerifier 统一承载
            const fromRef = spec.remote && spec.branch
              ? (spec.remote === '.' ? spec.branch : `${spec.remote}/${spec.branch}`)
              : upstreamBefore;
            message = fromRef ? this.t('pullUpToDateWith', { ref: fromRef }) : this.t('pullUpToDate');
          } else if (kind === 'push') {
            // #14：branch 可为 HEAD:<上游分支名> refspec——显示目标段（本地名≠上游名时可读）
            const specBranch = spec.branch?.includes(':') ? spec.branch.split(':').pop()! : spec.branch;
            message = `${this.t('pushDone')}：${specBranch ?? 'HEAD'} → ${spec.remote ?? 'origin'}`;
          } else if (kind === 'branchDelete') {
            message = this.t('branchDeleteDone', { name: spec.name ?? '' });
          }
          // Issue #15：输出超上限被截断的成功——仓库状态无损，但结果细化依据（stdoutTail）
          // 可能缺失，附注说明（warn 拼接同形态；verify warn 分支会覆盖，校验警示优先）
          if (outcome.outputTruncated) message = `${message ?? ''} — ${this.t('outputTruncatedNote')}`;
          // 操作后快速校验（Issue #6 后续；#46 经 verifyOutcome）：退出码 0 后按意图核对仓库状态，
          // 假成功（拉错分支/推错分支/未合并/HEAD 未按预期变化）显式警示；探针 fail-open
          if (kind !== 'fetch') {
            ({ message, verify } = await this.verifyOutcome(root, spec, kind, message ?? ''));
          }
        } else if (outcome.stalled) {
          // F2（Issue #6）：无输出看门狗触发——连接停滞快速失败并明示原因，重试即新连接
          message = this.t('netStalled');
        } else if (kind === 'pull' && refsBefore) {
          // Issue #21 半完成态：pull=fetch→merge 两阶段，fetch 成功即写盘 refs（图/领先徽标
          // 先行更新）而 merge 失败时，用户感知「只拉到一部分提交」——此处明示合并未完成，
          // 消除困惑（处理本地修改/冲突后重拉或完成合并即完整到手）
          try {
            const after = await this.service!.refsOf(root);
            if (after.some(r => refsBefore.get(r.fullName) !== r.sha)) message = this.t('pullPartialMerge');
          } catch { /* fail-open：保留默认消息 */ }
        }
        this.post({
          t: 'opResult', opId, kind, ok: outcome.ok,
          message, outputTail: outcome.outputTail, verify,
          command: outcome.command, exitCode: outcome.exitCode, stalled: outcome.stalled,   // Issue #8：AI 诊断上下文
          // Issue #115：回显 push 的实际目标（缺省值与 runner 一致）——前端分诊/重试不依赖本地「最近一次」记录
          push: kind === 'push' ? { remote: spec.remote ?? 'origin', branch: spec.branch ?? 'HEAD' } : undefined,
        });
        if (outcome.ok) {
          this.files?.invalidateTree(root);   // commit/checkout/reset 等改变 index/HEAD → 文件页目录缓存失效
          void this.refresh(true, kind);   // 操作成功：强制重推（fetch/pull/push/checkout/reset 后表格必刷新）；settledOp=本次操作
          void this.workStateNow(kind === 'pull').catch(() => undefined);   // pull 落定帧必达（#109）
          if (kind === 'pull' && refsBefore) {
            // #31：摘要仅在 Pull 合并完成后触发；fetch 的远端更新由 ↓n 徽标与提交图承载
            void this.collectPullSummary(root, refsBefore, headBefore).catch(() => undefined);
          }
        } else if (kind === 'pull') {
          // pull 失败（含冲突：git 以非零退出）也刷工作副本——前端据此弹冲突横幅引导（R3）
          // Issue #21：失败 ≠ index 未动——--autostash 的 merge 可已完成而仅 stash pop 冲突
          // （或冲突阶段已写入 stage 条目），文件页 HEAD 快照缓存须失效否则列表停留旧内容
          this.files?.invalidateTree(root);
          void this.workStateNow(true).catch(() => undefined);   // pull 失败的落定帧同样必达：冲突挂起链靠它裁决（#108 / #109）
        }
        return outcome;
      } finally {
        releaseKind();
      }
    });
  }

  /** 命令面板「查看拉取摘要历史」（Issue #51）：有历史 → webview 弹摘要窗（下拉可回看） */
  showPullHistory(): void {
    if (!this.pullHistory.length) {
      void vscode.window.showInformationMessage(this.t('pullHistoryEmpty'));
      return;
    }
    if (this.bootstrapped) this.post({ t: 'pullSummaryShow', history: [...this.pullHistory] });
  }

  /**
   * 创建 Pull Request（Issue #61）：解析当前分支 remote 的 Web 地址 → 生成创建页链接
   * （from=当前分支；to=配置目标分支或远端默认分支，未知时平台侧自行回退）→ 系统浏览器打开。
   * 生成失败/无 remote/分离 HEAD 给出明确错误（前端错误通知流）。
   */
  private async openCreatePr(): Promise<null> {
    const st = this.lastState;
    if (!st || !this.currentRepoId || !this.service) throw new Error(this.t('prNoRepo'));
    if (st.head.detached || !st.head.branch) throw new Error(this.t('prDetached'));
    const root = this.currentRoot();
    const from = st.head.branch;
    // remote：当前分支上游所属 remote，回退首个 remote
    const upstream = st.branches.find(b => b.isHead)?.upstream;
    const remoteName = upstream ? upstream.split('/')[0] : (await this.service.remotesOf(root))[0];
    if (!remoteName) throw new Error(this.t('prNoRemote'));
    const remoteUrl = await this.service.remoteUrlOf(root, remoteName);
    if (!remoteUrl) throw new Error(this.t('prNoRemote'));
    // 目标分支：设置优先 → 远端默认分支（refs/remotes/<r>/HEAD；未 set-head 为 null → 平台回退）
    const to = this.config.prTargetBranch || await this.service.remoteDefaultBranchOf(root, remoteName);
    const url = buildCreatePrUrl({ remoteUrl, from, to, template: this.config.prUrlTemplate || undefined });
    if (!url) throw new Error(this.t('prNoUrl'));
    // 仅允许 http/https（remote URL 解析产物防御）
    const u = vscode.Uri.parse(url);
    if (u.scheme !== 'https' && u.scheme !== 'http') throw new Error(this.t('prNoUrl'));
    await vscode.env.openExternal(u);
    return null;
  }

  /** 命令面板快捷操作（作用于当前分支） */
  quickOp(kind: 'fetch' | 'push'): void {
    if (!this.currentRepoId) return;
    const st = this.lastState;
    const head = st?.head;
    const branchInfo = st?.branches.find(b => b.isHead);
    const upstream = branchInfo?.upstream;
    const remote = upstream?.split('/')[0] ?? 'origin';
    if (kind === 'fetch') this.startOp({ kind: 'fetch', all: true, prune: this.config.fetchPrune });
    // pull 已并入 From 选择器（Issue #112）：gitboard.pull → openPullPicker → webview 弹窗
    if (kind === 'push') {
      const branch = head?.branch ?? 'HEAD';
      // Issue #115：与 op:push 入口同一套白名单——名为 --all / --mirror 的当前分支会被 git 当选项解析
      if (!parsePushRef(branch) || !safeRefPart(remote)) {
        void vscode.window.showErrorMessage(this.t('invalidPushTarget'));
        return;
      }
      this.startOp({ kind: 'push', remote, branch, setUpstream: !upstream });
    }
  }

  // ---------- 工作副本（Commit 功能，设计方案 v1.3） ----------

  /** 命令面板「提交更改」：打开主界面并切到工作副本视图 */
  openWorkView(): void {
    // bootstrap 已开始 ⇒ webview 在线，直接推送（不依赖 git）；否则排队随首个 ready 发出
    if (this.bootstrapped) this.post({ t: 'showWork' });
    else this.pendingWorkView = true;
  }

  /** 界面语言三选一（跟随 VS Code / 简体中文 / English）；写回配置触发全 UI 即时切换 */
  async pickLanguage(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('gitboard');
    const cur = cfg.get<'auto' | 'zh-CN' | 'en'>('language', 'auto');
    const mk = (label: string, value: 'auto' | 'zh-CN' | 'en') => ({
      label, value, description: value === cur ? '✓' : undefined,
    });
    const pick = await vscode.window.showQuickPick(
      [mk(this.t('langAuto'), 'auto'), mk(this.t('langZh'), 'zh-CN'), mk(this.t('langEn'), 'en')],
      { placeHolder: this.t('langSwitchTitle') },
    );
    if (pick && pick.value !== cur) {
      await cfg.update('language', pick.value, vscode.ConfigurationTarget.Global);
      // 配置变化 → onDidChangeConfiguration → configChanged → Webview 全量换语言（无需重载）
    }
  }

  /**
   * 计算当前 WorkState；变化才推送（轻量 statusTick，不重建提交图）。
   * 合并去抖（v0.7.2）：进行中的调用被复用，期间的新请求合并为结束后再跑一轮
   * ——操作回调与 watcher 的重复计算归一（排队逻辑在 createPump，可单测）。
   *
   * force（#109）：必达——保证随后有一帧 workState 推给 webview，即使内容与上一帧完全相同。
   * pull 落定后必须用它：webview 靠这一帧裁决续推链 / 冲突挂起链，而 watcher 在 pull 期间抢跑的
   * 计算可能已经推过同样的内容，普通调用会被 JSON 去重吞掉。必达帧带 settled 标记
   */
  private workPump = createPump<WorkState>(force => this.doWorkState(force));
  /** #109：工作区「世代」——任何可能改动仓库的事件（操作开始 / watcher / 编辑器保存）都 +1。
   *  doRefresh 结束时若世代已变，说明这次刷新期间仓库又动过：buildState 顺带算出的 status 快照
   *  可能过期，不能直接推给 webview，改算新鲜的 */
  private workEpoch = 0;

  private workStateNow(force = false): Promise<WorkState> {
    return this.workPump(force);
  }

  private async doWorkState(force: boolean, pre?: { entries: FileEntry[]; merging: boolean }): Promise<WorkState> {
    if (!this.service || !this.currentRepoId) throw new Error('not ready');
    const repoId = this.currentRepoId;
    const root = this.roots.get(repoId)!;
    const [wc, head] = await Promise.all([
      this.service.workingCopyOf(root, pre),
      this.service.headCommitOf(root),
    ]);
    const state: WorkState = {
      repoId,
      staged: wc.staged,
      unstaged: wc.unstaged,
      conflicts: wc.conflicts,
      dirtyCount: wc.dirtyCount,
      merging: wc.merging,
      mergeKind: wc.mergeKind,
      mergeActive: wc.mergeActive,
      headShortSha: head?.shortSha ?? '',
      headSubject: head?.subject ?? '',
      headDate: head?.date ?? '',
      moveDetect: detectMove(wc.unstaged),
    };
    this.lastWorkEntries = wc;
    const json = JSON.stringify(state);
    const changed = json !== this.lastWorkJson;
    if (changed) this.lastWorkJson = json;
    // 必达轮（pull 落定后的那一帧）即使内容没变也推：webview 的续推链 / 冲突挂起链靠这一帧裁决（#109）
    if (force || changed) {
      this.post({ t: 'workState', state, settled: force });
      // 联动侧栏树：脏计数变化 → 活动栏图标角标随 tree.updateRepo() 增量更新
      if (changed) {
        const last = this.lastState;
        const same = !!last && last.repoId === state.repoId;
        GraphPanel.onDidStateChange.fire({
          repoId: state.repoId,
          dirtyCount: state.dirtyCount,
          branch: same ? last!.head.branch : undefined,
          detached: same ? last!.head.detached : undefined,
        });
      }
    }
    return state;
  }

  /** stage / unstage / discard 类：成功只推 workState（不整图刷新，watcher 兜底）；成功不弹 toast */
  private startWorkOp(spec: OpSpec): void {
    if (!this.runner || !this.currentRepoId) return;
    const root = this.roots.get(this.currentRepoId)!;
    const opId = ++this.opSeq;
    this.workEpoch++;   // #109：本地操作同样可能改动仓库
    const kind = spec.kind;
    const quiet = spec.kind === 'stage' || spec.kind === 'unstage';
    // Issue #7 方案 B：本地 op 入队即有进度（quiet 仅收窄为「成功不弹 toast」）；
    // 排队位次 >0 时显示「排队中」，轮到执行时切回执行态
    void this.runner.run(root, spec, opId,
      this.forwardProgress(opId, kind),
      this.doneMsg(kind),
      position => { if (position > 0) this.post({ t: 'opProgress', opId, kind, text: '', queued: true, position }); },
      () => this.post({ t: 'opProgress', opId, kind, text: '' }),
    ).then(outcome => {
      if (quiet && outcome.ok) {
        this.post({ t: 'opResult', opId, kind, ok: true });   // 无 message：前端进度条收起且不弹 toast
      } else if (outcome.message === 'cancelled') {
        this.post({ t: 'opResult', opId, kind, ok: false, message: this.t('opCancelled') });
      } else {
        // paths 供前端失败时精确解除行内乐观态（resolveDelete 走此路径，Issue #7 审查修复）
        this.post({ t: 'opResult', opId, kind, ok: outcome.ok, message: outcome.message, outputTail: outcome.outputTail, paths: spec.paths });
      }
      if (outcome.ok) {
        this.files?.invalidateTree(root);   // stage/unstage/discard 等改变 index → 文件页目录缓存失效
        void this.workStateNow();
      }
    });
  }

  private workStagePaths(paths: string[], stage: boolean): void {
    if (!paths.length) return;
    this.startWorkOp({ kind: stage ? 'stage' : 'unstage', paths });
  }

  /**
   * 冲突二选一（git 级 ours/theirs）：checkout 侧 + add。
   * v0.10（决议 #2）：全部解决后不再自动完成合并提交——前端弹「完成合并」确认，经 merge.finish 走 commitNoEdit / rebase --continue。
   */
  private workResolveConflict(paths: string[], ours: boolean): void {
    if (!paths.length || !this.runner || !this.currentRepoId) return;
    const root = this.roots.get(this.currentRepoId)!;
    const opId = ++this.opSeq;
    this.workEpoch++;   // #109
    const kind = 'resolveConflict';
    void this.runner.run(root, { kind, paths, ours }, opId,
      this.forwardProgress(opId, kind),
      ok => ok ? this.t('resolveConflictDone') : this.t('opFailed', { op: this.t('resolveConflict') }),
      // Issue #7 方案 B：入队即反馈——排队位次可见，轮到执行时切回执行态
      position => { if (position > 0) this.post({ t: 'opProgress', opId, kind, text: '', queued: true, position }); },
      () => this.post({ t: 'opProgress', opId, kind, text: '' }),
    ).then(async outcome => {
      // 成功静默（列表即时刷新即反馈），失败弹 toast；paths 供前端失败时精确解除行内乐观态（Issue #7 审查修复）
      this.post({ t: 'opResult', opId, kind, ok: outcome.ok, message: outcome.ok ? undefined : outcome.message, outputTail: outcome.ok ? undefined : outcome.outputTail, paths });
      await this.workStateNow().catch(() => undefined);
    });
  }

  // ---------- 合并解决器（v0.10） ----------

  /** 语义侧 → git ours 映射：merge 我=:2/--ours；rebase 我=:3/--theirs（语义反转，设计方案 §4.6） */
  private sideToOurs(sideTheirs: boolean, root: string): boolean {
    const kind = this.service?.mergeKindOf(root) ?? 'merge';
    return semanticToOurs(kind, sideTheirs);
  }

  /** 合并会话：三栏数据 / 二进制 / 超限三态（XY 码判删除侧，contentAt 取 stage 内容） */
  private async mergeSessionOf(relPath: string): Promise<MergeSessionAny> {
    if (!this.service || !this.currentRepoId) throw new Error('not ready');
    const root = this.currentRoot();
    const kind = this.service.mergeKindOf(root);
    const labels = this.service.mergeLabelsOf(root, kind);
    const code = (this.lastWorkEntries?.conflicts ?? []).find(c => c.path === relPath)?.conflictCode ?? 'UU';
    // XY 码的 us/them 语义与 --ours 一致：rebase 时随 stage 一并反转
    const usDeleted = code === 'DU' || code === 'DD';
    const themDeleted = code === 'UD' || code === 'DD';
    const rebase = kind === 'rebase';
    const mineStage = rebase ? 3 : 2;
    const theirsStage = rebase ? 2 : 3;
    const mineGone = code === 'DD' ? true : (rebase ? themDeleted : usDeleted);
    const theirsGone = code === 'DD' ? true : (rebase ? usDeleted : themDeleted);
    const [mineRaw, theirsRaw, baseRaw] = await Promise.all([
      mineGone ? Promise.resolve(null) : this.service.contentAt(root, ':' + mineStage, relPath),
      theirsGone ? Promise.resolve(null) : this.service.contentAt(root, ':' + theirsStage, relPath),
      this.service.contentAt(root, ':1', relPath),
    ]);
    const mine = mineRaw ?? '';
    const theirs = theirsRaw ?? '';
    const mineBytes = Buffer.byteLength(mine, 'utf8');
    const theirsBytes = Buffer.byteLength(theirs, 'utf8');
    // 会话分类（Issue #7 抽取为纯函数 classifyMergeSession，可单测文本/二进制/超限/删除侧）
    const cls = classifyMergeSession(kind, code, mine, theirs);
    // 超限（决议 #5）：显式警告由前端渲染，此处带数据
    if (cls.tooLarge) {
      return { path: relPath, binary: false, tooLarge: true, lines: cls.lines, bytes: cls.bytes };
    }
    // 二进制：现存侧内容含 NUL → 只二选一 + 系统预览
    if (cls.binary) {
      return {
        path: relPath, kind, labels, binary: true,
        deletedSide: cls.deletedSideBinary,
        mineSize: cls.mineGone ? undefined : mineBytes,
        theirsSize: cls.theirsGone ? undefined : theirsBytes,
      };
    }
    let result = '';
    try { result = fs.readFileSync(this.safeJoin(root, relPath), 'utf8'); } catch { /* DD：工作副本可能已被删 */ }
    return {
      path: relPath, kind, labels, binary: false,
      base: baseRaw || undefined,
      mine, theirs, result,
      deletedSide: cls.deletedSideText,
      mergeMsg: kind === 'merge' ? this.service.mergeMsgOf(root) : undefined,
    };
  }

  /** 语义侧二选一（我的/他人）：映射 --ours/--theirs 后走既有 resolveConflict 队列；
   *  所选侧在该冲突中已被删除（DU/UD/DD 按 mergeKind 反转判定）时改走采纳删除——
   *  "以该侧为准"=保持删除（审查 P1-1：行级按钮已隐藏失效侧，此处兜底批量「全部以我为准」类入口） */
  private mergeResolveSide(relPath: string, sideTheirs: boolean): void {
    const root = this.currentRoot();
    const code = (this.lastWorkEntries?.conflicts ?? []).find(c => c.path === relPath)?.conflictCode ?? 'UU';
    const kind = this.service?.mergeKindOf(root) ?? 'merge';
    const usDeleted = code === 'DU' || code === 'DD';
    const themDeleted = code === 'UD' || code === 'DD';
    const sideGone = code === 'DD' || (sideTheirs
      ? (kind === 'rebase' ? usDeleted : themDeleted)
      : (kind === 'rebase' ? themDeleted : usDeleted));
    if (sideGone) { this.mergeDeleteAccept(relPath, sideTheirs); return; }
    this.workResolveConflict([relPath], this.sideToOurs(sideTheirs, root));
  }

  /** 以合并后的代码为准：原子写回工作副本；stage=true（完成合并）才 add，部分落盘保持 UU 冲突态 */
  private async mergeSaveFile(relPath: string, content: string, stage: boolean): Promise<{ ok: true }> {
    const abs = this.safeJoin(this.currentRoot(), relPath);
    const tmp = abs + '.gitboard-merge';
    applyMergeSave(content, stage, {
      writeAtomic: (c) => { fs.writeFileSync(tmp, c, 'utf8'); fs.renameSync(tmp, abs); },
      stage: () => this.startWorkOp({ kind: 'stage', paths: [relPath] }),
    });
    return { ok: true };
  }

  /** 一方删除场景：选中的语义侧若被删 = 采纳删除（git rm）；仍存在 = 取该侧内容（checkout+add）。DD 双删只剩采纳删除 */
  private mergeDeleteAccept(relPath: string, sideTheirs: boolean): void {
    const root = this.currentRoot();
    const code = (this.lastWorkEntries?.conflicts ?? []).find(c => c.path === relPath)?.conflictCode ?? 'UU';
    const rebase = (this.service?.mergeKindOf(root) ?? 'merge') === 'rebase';
    const usDeleted = code === 'DU' || code === 'DD';
    const themDeleted = code === 'UD' || code === 'DD';
    const mineGone = code === 'DD' ? true : (rebase ? themDeleted : usDeleted);
    const theirsGone = code === 'DD' ? true : (rebase ? usDeleted : themDeleted);
    const sideGone = sideTheirs ? theirsGone : mineGone;
    if (sideGone) this.startWorkOp({ kind: 'resolveDelete', paths: [relPath] });
    else this.workResolveConflict([relPath], this.sideToOurs(sideTheirs, root));
  }

  /** 完成合并（决议 #2 确认后）：merge→commit --no-edit；rebase→rebase --continue */
  private async mergeFinish(): Promise<{ ok: true }> {
    const root = this.currentRoot();
    const kind = this.service?.mergeKindOf(root) ?? 'other';
    // Issue #7（§8.5）：cherry-pick 等其他场景不抛错——toast 引导手动完成（IDEA 式不打断）
    if (kind === 'other') {
      this.post({ t: 'notify', level: 'warn', message: this.t('mergeFinishOtherHint') });
      return { ok: true };
    }
    this.startOp({ kind: kind === 'rebase' ? 'mergeContinue' : 'commitNoEdit', rebase: kind === 'rebase' });
    return { ok: true };
  }

  /** 中止合并/变基：还原到操作前（带前端二次确认） */
  private async mergeAbort(): Promise<{ ok: true }> {
    const root = this.currentRoot();
    const kind = this.service?.mergeKindOf(root) ?? 'other';
    if (kind === 'other') {
      this.post({ t: 'notify', level: 'warn', message: this.t('mergeFinishOtherHint') });
      return { ok: true };
    }
    this.startOp({ kind: 'mergeAbort', rebase: kind === 'rebase' });
    return { ok: true };
  }

  /** 二进制预览：stage 内容写临时文件后用系统默认程序打开（文件名不带用户输入，扩展名白名单化） */
  private async mergePreviewBinary(relPath: string, sideTheirs: boolean): Promise<null> {
    if (!this.service || !this.currentRepoId) return null;
    const root = this.currentRoot();
    const kind = this.service.mergeKindOf(root);
    const stage = semanticToOurs(kind, sideTheirs) ? 2 : 3;   // 语义侧→stage2/3（merge 我=:2；rebase 我=:3）
    const content = await this.service.contentAt(root, ':' + stage, relPath);
    if (content == null) { void vscode.window.showWarningMessage(this.t('mergePreviewMissing')); return null; }
    const rawExt = path.extname(relPath).slice(1);
    const safeExt = /^[a-zA-Z0-9]{1,8}$/.test(rawExt) ? '.' + rawExt.toLowerCase() : '';
    const tmp = path.join(os.tmpdir(), `gitboard-preview-${Date.now()}${safeExt}`);
    fs.writeFileSync(tmp, content, 'utf8');
    const plat = process.platform;
    try {
      // 直接以 explorer 打开（系统默认程序）：不经 cmd/start —— cmd 中转是企业 EDR 的常见告警模式
      if (plat === 'win32') spawn('explorer', [tmp], { detached: true, stdio: 'ignore' }).unref();
      else if (plat === 'darwin') spawn('open', [tmp], { detached: true, stdio: 'ignore' }).unref();
      else spawn('xdg-open', [tmp], { detached: true, stdio: 'ignore' }).unref();
    } catch (e) {
      this.channel.appendLine(`[merge-preview] failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
    return null;
  }

  /** 丢弃：已跟踪 restore 回 HEAD（含已暂存），未跟踪 clean -fd */
  private workDiscard(paths: string[]): void {
    if (!paths.length) return;
    const untracked = new Set((this.lastWorkEntries?.unstaged ?? []).filter(e => e.untracked).map(e => e.path));
    const tracked = paths.filter(p => !untracked.has(p));
    const clean = paths.filter(p => untracked.has(p));
    if (tracked.length) this.startWorkOp({ kind: 'discard', paths: tracked });
    if (clean.length) this.startWorkOp({ kind: 'discardClean', paths: clean });
  }

  /**
   * 删除文件：从磁盘移除（非 git rm——不动暂存区）。
   * 未跟踪文件删除后直接消失；已跟踪文件转「未暂存」D 状态，暂存后才计入提交。
   * 顺带关闭这些文件的编辑器标签，避免悬空脏编辑器。
   */
  private async deleteFiles(paths: string[]): Promise<{ ok: true; deleted: number }> {
    const root = this.currentRoot();
    let deleted = 0;
    const failures: string[] = [];
    for (const rel of paths.slice(0, 500)) {
      try {
        const abs = this.safeJoin(root, rel);
        if (abs === path.resolve(root)) continue;   // 防御：不接受仓库根本身
        fs.rmSync(abs, { recursive: true, force: true });
        for (const tg of vscode.window.tabGroups.all) {
          for (const tab of tg.tabs) {
            const uri = (tab.input as { uri?: vscode.Uri } | undefined)?.uri;
            if (uri && path.resolve(uri.fsPath) === abs) void vscode.window.tabGroups.close(tab);
          }
        }
        deleted++;
      } catch (e) {
        failures.push(rel);
        this.channel.appendLine(`[delete] ${rel}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
    if (failures.length) throw new Error(this.t('deleteFileFailed', { n: failures.length }) + failures.slice(0, 5).join('、'));
    if (deleted) {
      void this.workStateNow();
      void this.refresh(true);   // 脏计数变化影响侧栏徽标与提交图
    }
    return { ok: true, deleted };
  }

  /** 提交（可 all=/amend=/push= 链式推送）；成功后清草稿并整图刷新；dirty=提交后脏文件数（前端决定是否显示推送询问条） */
  private async workCommit(args: any): Promise<{ ok: true; shortSha?: string; dirty?: number }> {
    const message = String(args.message ?? '');
    if (!message.split('\n')[0].trim()) throw new Error(this.t('needMessage'));
    const amend = !!args.amend;
    const all = !!args.all;
    const push = !!args.push;
    if (this.lastWorkEntries?.conflicts.length) {
      throw new Error(this.t('conflictBlock'));   // 未解决冲突阻塞提交：引导先选保留版本
    }
    if (!amend && !all && !(this.lastWorkEntries?.staged.length)) throw new Error(this.t('needStage'));

    if (all) this.startWorkOp({ kind: 'stage', all: true });
    // 临时文件经 os.tmpdir（Windows 下 /tmp 对 Node 不可见）；提交完即删
    const file = path.join(os.tmpdir(), `gitboard-commit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
    fs.writeFileSync(file, message, 'utf8');

    const root = this.currentRoot();
    const { opId, onProgress } = this.beginOp('commit');
    // 校验基准（Issue #6 后续）：提交前 HEAD——commit 判定"HEAD 必须前进"
    const headBefore = (await this.service!.headShaOf(root).catch(() => null)) ?? undefined;
    let outcome;
    try {
      outcome = await this.runner!.run(root, { kind: 'commit', messageFile: file, amend }, opId,
        onProgress,
        this.doneMsg('commit', amend ? 'amendDone' : 'commitDone'),
      );
    } finally {
      try { fs.unlinkSync(file); } catch { /* best effort */ }
    }
    // 操作后校验（Issue #6 后续；#46 经 verifyOutcome）：HEAD 未前进 = 假成功警示（fail-open）
    let verify: 'pass' | 'warn' | 'unknown' | undefined;
    let commitMessage = outcome.message;
    if (outcome.ok) {
      ({ message: commitMessage, verify } = await this.verifyOutcome(root, { kind: 'commit' }, 'commit', outcome.message ?? '', { headBefore }));
    }
    this.post({ t: 'opResult', opId, kind: 'commit', ok: outcome.ok, message: commitMessage, outputTail: outcome.outputTail, verify });
    if (!outcome.ok) throw new Error(outcome.message ?? 'commit failed');

    await this.context.globalState.update(`gitboard.commitDraft:${this.currentRepoId}`, undefined);
    this.files?.invalidateTree(root);   // 提交改变 HEAD/index → 文件页目录缓存失效
    void this.refresh(true);   // 提交成功：强制重推
    // 提交后的即时状态：dirty 随响应返回，前端据此决定是否显示推送询问条
    // （工作区已干净时干净空态自带「推送」按钮，绿色询问条不再叠加）
    const wst = await this.workStateNow().catch(() => undefined);
    if (push) this.quickOp('push');
    const head = await this.service!.headCommitOf(root);
    return { ok: true, shortSha: head?.shortSha, dirty: wst?.dirtyCount };
  }

  /** 路径级变更清单（AI 降级上下文）：与 buildCommitContext 同口径——暂存非空取暂存，否则全部更改；untracked 归一为 A */
  private changedEntriesFromWork(): { status: string; path: string }[] {
    const w = this.lastWorkEntries;
    if (!w) return [];
    const src = w.staged.length ? w.staged : [...w.staged, ...w.unstaged];
    return src.map(e => ({ status: e.untracked ? 'A' : (e.staged ?? e.unstaged ?? 'M'), path: e.path }));
  }

  /** 可用 Copilot 模型列表（未安装/未登录返回空数组 → 前端隐藏 AI 入口） */
  private async aiModels(): Promise<{ id: string; name: string; family: string; isDefault: boolean }[]> {
    const lm = lmApi(vscode);
    if (!lm || !this.config.aiEnabled) return [];
    try {
      const models = await lm.selectChatModels({ vendor: 'copilot' });
      return models.map(m => ({ id: m.id, name: m.name, family: m.family, isDefault: !!m.isDefault }));
    } catch {
      return [];
    }
  }

  /** AI 生成提交信息：上下文（暂存 diff + 指示文件 + 风格）→ sendRequest 流式转发 aiChunk */
  private async aiGenerate(modelId?: string): Promise<null> {
    const fail = (code: 'noModel' | 'auth' | 'quota' | 'canceled' | 'error', message?: string): null => {
      this.post({ t: 'aiError', code, message });
      return null;
    };
    if (!this.config.aiEnabled) return fail('error', this.t('aiDisabled'));
    const lm = lmApi(vscode);
    if (!lm) return fail('noModel');

    // 首次使用隐私确认（暂存差异与工程指示文件将发送至 GitHub Copilot 服务）
    if (this.context.globalState.get<boolean>('gitboard.aiConsent') !== true) {
      const allow = await vscode.window.showInformationMessage(
        this.t('aiPrivacyText'), { modal: true }, this.t('aiPrivacyAllow'),
      );
      if (allow !== this.t('aiPrivacyAllow')) return fail('error', this.t('aiDeclined'));
      await this.context.globalState.update('gitboard.aiConsent', true);
    }

    let models;
    try {
      models = await lm.selectChatModels({ vendor: 'copilot' });
    } catch (e) {
      return fail(classifyLmError(e), String((e as Error)?.message ?? e).slice(0, 200));
    }
    if (!models.length) return fail('noModel');
    const model = this.pickCopilotModel(models, modelId);

    this.aiCts?.cancel();
    const cts = new vscode.CancellationTokenSource();
    this.aiCts = cts;
    // 看门狗：60s 无输出（含首字节）自动取消——LM 请求无内建超时，
    // 大 prompt 挂起时若无兜底，前端 aiBusy 永久卡死
    let watchdog: NodeJS.Timeout | undefined;
    let timedOut = false;
    const armWatchdog = (): void => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => { timedOut = true; cts.cancel(); }, 60_000);
    };
    try {
      const root = this.currentRoot();
      const useInstructions = this.config.aiUseWorkspaceInstructions;
      // 路径级变更清单（与 buildCommitContext 同口径：暂存非空取暂存，否则全部更改）——零 git 调用
      const entries = this.changedEntriesFromWork();
      let pathFallback = false;
      let ctx: Awaited<ReturnType<GitService['buildCommitContext']>>;
      try {
        ctx = await this.service!.buildCommitContext(root, { learnFromHistory: this.config.aiLearnFromHistory, useInstructions });
        if (!diffContentUsable(ctx.stagedDiff, entries.length)) pathFallback = true;   // 内容全是省略标记（二进制/锁文件/超长行）
      } catch (e) {
        // 差异过大/超时（暂存大文件为主因）：降级为"文件名 + 目录结构"推断
        if (!entries.length) throw e;   // 连清单都没有（面板未刷新过）：维持原失败提示
        this.channel.appendLine(`[ai] context build failed → path fallback (${entries.length} files): ${String((e as Error)?.message ?? e).slice(0, 120)}`);
        const recent = this.config.aiLearnFromHistory ? await this.service!.recentMessages(root, 10) : [];
        const instructions = useInstructions ? await this.service!.collectInstructions(root) : [];
        ctx = {
          stagedSummary: formatEntryList(entries),
          stagedDiff: '',
          recentSubjects: recent.map(m => m.subject),
          instructions,
          diffTruncated: false,
        };
        pathFallback = true;
      }
      const pctx: CommitPromptCtx & { useInstructions?: boolean } = {
        ...ctx,
        fileTree: buildFileTree(entries) || undefined,
        diffUsable: !pathFallback,
        instructions: useInstructions ? ctx.instructions : [],
        language: this.config.aiLanguage,
      };
      const prompt = `${buildSystemPrompt(pctx)}\n\n${buildUserPrompt(pctx)}`;
      this.channel.appendLine(`[ai] model=${model.name} instructions=${pctx.instructions.length} diffChars=${ctx.stagedDiff.length} summaryChars=${ctx.stagedSummary.length} usable=${!pathFallback} files=${entries.length}`);
      armWatchdog();
      const res = await model.sendRequest([userMessage(vscode, prompt)], {}, cts.token);
      for await (const chunk of res.text) {
        armWatchdog();
        this.post({ t: 'aiChunk', text: chunk });
      }
      this.post({ t: 'aiDone', model: model.name, instructions: pctx.instructions.length, fallback: pathFallback });
    } catch (e) {
      // 上下文构建（git diff 超时等）与 LM 调用统一兜底：必须发 aiError，否则前端永久 busy
      if (timedOut) {
        fail('error', this.t('aiTimeout'));
      } else if (isGitError(e)) {
        this.channel.appendLine(`[ai] context build failed: ${e.message}`);
        fail('error', this.t('aiContextFailed'));
      } else {
        const code = classifyLmError(e);
        fail(code, code === 'error' ? String((e as Error)?.message ?? e).slice(0, 200) : undefined);
      }
    } finally {
      if (watchdog) clearTimeout(watchdog);
      cts.dispose();
      if (this.aiCts === cts) this.aiCts = undefined;
    }
    return null;
  }

  // ---------- AI 错误诊断与一键修复（Issue #8） ----------

  /** Copilot 模型选择（提交生成与诊断同策略）：指定 id → 配置 family → 默认 → 第一个 */
  private pickCopilotModel<T extends { id: string; family: string; isDefault?: boolean }>(models: T[], modelId?: string): T {
    const family = vscode.workspace.getConfiguration('gitboard').get<string>('ai.modelFamily', '');
    return (modelId ? models.find(m => m.id === modelId) : undefined)
      ?? (family ? models.find(m => m.family === family) : undefined)
      ?? models.find(m => m.isDefault) ?? models[0];
  }

  /**
   * AI 错误诊断：脱敏上下文 → Copilot 流式分析（diagChunk）→ 完成时解析
   * gitboard-fix 修复块并本地分级，steps 随 diagDone 下发（前端零解析逻辑）。
   * 独立 aiDiagConsent 确认（发送内容与提交生成不同类）与 diagCts 取消令牌。
   */
  private async aiDiagnose(args: any): Promise<null> {
    const fail = (code: 'noModel' | 'auth' | 'quota' | 'canceled' | 'error', message?: string): null => {
      this.post({ t: 'diagError', code, message });
      return null;
    };
    if (!this.config.aiEnabled) return fail('error', this.t('aiDisabled'));
    const lm = lmApi(vscode);
    if (!lm) return fail('noModel');

    // 入参收敛（webview 组装，仍按长度截断防滥用）；凭证脱敏后再进入任何下游
    const kind = String(args?.kind ?? '').slice(0, 32);
    const command = args?.command ? maskSecrets(String(args.command)).slice(0, 300) : undefined;
    const exitCode = typeof args?.exitCode === 'number' ? args.exitCode : undefined;
    const message = args?.message ? String(args.message).slice(0, 300) : undefined;
    const outputTail = args?.outputTail ? maskSecrets(String(args.outputTail)).slice(0, 4000) : undefined;
    const branch = args?.branch ? String(args.branch).slice(0, 120) : undefined;
    const upstream = args?.upstream ? String(args.upstream).slice(0, 160) : undefined;
    const ahead = typeof args?.ahead === 'number' ? args.ahead : undefined;
    const behind = typeof args?.behind === 'number' ? args.behind : undefined;
    if (!outputTail) return fail('error', this.t('diagNoOutput'));

    // 首次诊断隐私确认（独立于提交生成的 aiConsent）
    if (this.context.globalState.get<boolean>('gitboard.aiDiagConsent') !== true) {
      const allow = await vscode.window.showInformationMessage(
        this.t('diagPrivacyText'), { modal: true }, this.t('diagPrivacyAllow'),
      );
      if (allow !== this.t('diagPrivacyAllow')) return fail('error', this.t('aiDeclined'));
      await this.context.globalState.update('gitboard.aiDiagConsent', true);
    }

    let models;
    try {
      models = await lm.selectChatModels({ vendor: 'copilot' });
    } catch (e) {
      return fail(classifyLmError(e), String((e as Error)?.message ?? e).slice(0, 200));
    }
    if (!models.length) return fail('noModel');
    const model = this.pickCopilotModel(models);

    this.diagCts?.cancel();
    const cts = new vscode.CancellationTokenSource();
    this.diagCts = cts;
    let watchdog: NodeJS.Timeout | undefined;
    let timedOut = false;
    const armWatchdog = (): void => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => { timedOut = true; cts.cancel(); }, 60_000);
    };
    try {
      const repoBits: string[] = [];
      if (branch) repoBits.push(branch + (upstream ? ` → ${upstream}` : ''));
      const ab: string[] = [];
      if (typeof ahead === 'number') ab.push(`ahead ${ahead}`);
      if (typeof behind === 'number') ab.push(`behind ${behind}`);
      if (ab.length) repoBits.push(`(${ab.join(', ')})`);
      const lang = this.config.aiLanguage;
      const langName = lang === 'en' ? 'English'
        : lang === 'zh-cn' ? 'Simplified Chinese'
          : (this.lang === 'en' ? 'English' : 'Simplified Chinese');
      const prompt = buildDiagnosePrompt({
        op: kind ? this.t(kind) : kind,   // OpKind 键命中即本地化操作名，未命中原样
        command, exitCode, message, outputTail,
        repo: repoBits.join(' ') || undefined,
        language: lang, langName,
      });
      this.channel.appendLine(`[ai-diag] kind=${kind} exit=${exitCode ?? '?'} cmd=${command ? 'yes' : 'no'} tail=${outputTail.length}ch model=${model.name}`);
      armWatchdog();
      const res = await model.sendRequest([userMessage(vscode, prompt)], {}, cts.token);
      let full = '';
      for await (const chunk of res.text) {
        armWatchdog();
        full += chunk;
        this.post({ t: 'diagChunk', text: chunk });
      }
      // P2：解析修复块并本地分级（模型自报 risk 仅展示，不参与判定）
      const raw = parseFixBlock(full);
      const steps: FixStepDto[] = [];
      this.fixSteps.clear();
      if (raw) {
        raw.forEach((s, i) => {
          const v = validateStep(s.cmd);
          this.fixSteps.set(i + 1, { cmd: s.cmd, level: v.level });
          // #37：三要素（action/consequence）仅透传展示，不参与分级判定
          steps.push({ index: i + 1, title: s.title, cmd: s.cmd, level: v.level, action: s.action, consequence: s.consequence });
        });
      }
      this.channel.appendLine(`[ai-diag] done chars=${full.length} fixSteps=${steps.length} run=${steps.filter(s => s.level === 'run').length} confirm=${steps.filter(s => s.level === 'confirm').length}`);
      this.post({ t: 'diagDone', model: model.name, steps: steps.length ? steps : undefined });
    } catch (e) {
      if (timedOut) {
        fail('error', this.t('aiTimeout'));
      } else {
        const code = classifyLmError(e);
        fail(code, code === 'error' ? String((e as Error)?.message ?? e).slice(0, 200) : undefined);
      }
    } finally {
      if (watchdog) clearTimeout(watchdog);
      cts.dispose();
      if (this.diagCts === cts) this.diagCts = undefined;
    }
    return null;
  }

  /** 执行修复步骤：宿主重校验重建 spec（不信任缓存外输入）→ 走现有 op 队列（进度/取消/校验/刷新全复用） */
  private async aiFixStep(args: any): Promise<{ ok: boolean }> {
    const idx = Number(args?.index);
    const step = Number.isInteger(idx) && idx > 0 ? this.fixSteps.get(idx) : undefined;
    if (!step) throw new Error(this.t('fixStalePlan'));
    const v = validateStep(step.cmd);
    if (!v.spec) throw new Error(this.t('fixExecDenied'));
    const outcome = await this.startOp(v.spec);
    return { ok: !!outcome && outcome.ok && outcome.message !== 'cancelled' };
  }

  // ---------- 杂项 ----------

  // ---------- 工程切换（v0.11：globalState 持久化的跨工作区切换目标） ----------

  private readProjects(): ProjectInfo[] {
    const raw = this.context.globalState.get<any[]>('gitboard.projects') ?? [];
    const out: ProjectInfo[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
      if (!r || typeof r.path !== 'string' || !r.path.trim()) continue;
      const dir = path.resolve(r.path);
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: typeof r.id === 'string' && r.id ? r.id : repoIdOf(dir),
        name: String(r.name ?? '').trim().slice(0, 80) || path.basename(dir) || dir,
        path: dir,
      });
    }
    return out.slice(0, 50);
  }

  private samePath(a: string, b: string): boolean {
    const na = path.resolve(a);
    const nb = path.resolve(b);
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
  }

  /** ready 事件的附加字段：面板高度百分比 + 工程列表/命中标记 + 工作区根路径 */
  private readyExtras(): { detailPct?: number; projects: ProjectInfo[]; activeProjectIds: string[]; workspaceFolders: string[]; filesLayout?: { paneW: number; cols: number[] }; sideCollapsed?: boolean; workFilesW?: number; branchGroupsCollapsed?: string[]; notifyWidthSaved?: number; sideWidth?: number } {
    const projects = this.readProjects();
    const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
    const activeProjectIds = projects.filter(p => folders.some(f => this.samePath(f, p.path))).map(p => p.id);
    const detailPct = this.context.globalState.get<number>('gitboard.detailPct');
    const filesLayout = this.context.globalState.get<{ paneW: number; cols: number[] }>('gitboard.filesLayout');
    const sideCollapsed = this.context.globalState.get<boolean>('gitboard.sideCollapsed');
    const workLayout = this.context.globalState.get<{ filesW?: number }>('gitboard.workLayout');
    const groupsCollapsed = this.context.globalState.get<string[]>('gitboard.branchGroupsCollapsed');
    const notifyW = this.context.globalState.get<number>('gitboard.notifyWidth');
    const sideW = this.context.globalState.get<number>('gitboard.sideWidth');
    return {
      detailPct: typeof detailPct === 'number' && Number.isFinite(detailPct) ? detailPct : undefined,
      projects,
      activeProjectIds,
      workspaceFolders: folders,
      filesLayout: filesLayout && typeof filesLayout.paneW === 'number' ? filesLayout : undefined,
      sideCollapsed: sideCollapsed === true ? true : undefined,
      workFilesW: typeof workLayout?.filesW === 'number' && Number.isFinite(workLayout.filesW) ? workLayout.filesW : undefined,
      branchGroupsCollapsed: Array.isArray(groupsCollapsed) ? groupsCollapsed : undefined,
      notifyWidthSaved: typeof notifyW === 'number' && Number.isFinite(notifyW) && notifyW >= 320 && notifyW <= 560 ? notifyW : undefined,
      sideWidth: typeof sideW === 'number' && Number.isFinite(sideW) && sideW >= 170 && sideW <= 460 ? sideW : undefined,
    };
  }

  private async saveProjects(list: ProjectInfo[]): Promise<void> {
    await this.context.globalState.update('gitboard.projects', list.slice(0, 50));
    const { projects, activeProjectIds } = this.readyExtras();
    this.post({ t: 'projectsChanged', projects, activeProjectIds });
  }

  private safeJoin(root: string, rel: string): string {
    // 两侧都过 path.resolve 规范化（git 根可能带正斜杠，resolve 后为系统分隔符）
    const normRoot = path.resolve(root);
    const resolved = path.resolve(root, rel);
    if (resolved !== normRoot && !resolved.startsWith(normRoot + path.sep)) {
      throw new Error(`path escapes repository root: ${rel}`);   // E_PATH_OUTSIDE
    }
    return resolved;
  }

  /**
   * 在系统文件管理器中定位文件（选中该文件）。
   * 不经 cmd.exe——cmd 中转是企业 EDR 的常见告警模式，直接 explorer 与各应用"在资源管理器
   * 中显示"同形态。explorer 正常情况退出码为 1，仅 error 事件（ENOENT 等）才回退 revealFileInOS。
   * 传参形态 explorer 随 Windows 版本漂移（三轮实测见 revealPath.ts 头注释）：默认 classic =
   * 单参数 + windowsVerbatimArguments（命令行原样 `explorer /select,C:\path with spaces`，
   * 自 XP 起通用）；可用 gitboard.revealSelectStyle 切换 separate/quoted 兜底异构构建。
   * 长路径（>259）任何形态皆挂，仍走祖先降级。
   */
  private async revealInFileManager(target: string): Promise<void> {
    const fallback = (): void => {
      void vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target))
        .then(() => undefined, () => undefined);
    };
    try {
      if (process.platform === 'win32') {
        // 无 shell 参与，天然无元字符解释问题；仅剥离文件名中的引号防 explorer 参数解析错乱。
        const p = revealableAncestor(target.replace(/"/g, ''));
        if (!p) { fallback(); return; }
        const style = vscode.workspace.getConfiguration('gitboard').get<RevealSelectStyle>('revealSelectStyle') ?? 'classic';
        const form = revealSpawnForm(p, style);
        const child = spawn('explorer', form.args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: form.verbatim });
        child.once('error', () => fallback());
        child.unref();
      } else if (process.platform === 'darwin') {
        const child = spawn('open', ['-R', target], { detached: true, stdio: 'ignore' });
        child.once('error', () => fallback());
        child.unref();
      } else {
        const child = spawn('xdg-open', [path.dirname(target)], { detached: true, stdio: 'ignore' });
        child.once('error', () => fallback());
        child.unref();
      }
    } catch {
      fallback();
    }
  }

  private readColWidths(): ColWidths | undefined {
    const w = this.context.globalState.get<Partial<ColWidths>>('gitboard.colWidths');
    return w ? this.sanitizeColWidths(w) : undefined;
  }

  private sanitizeColWidths(w: any): ColWidths {
    const clamp = (v: unknown, def: number, min: number, max: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : def;
    return {
      graph: clamp(w?.graph, 150, 60, 400),
      msg: clamp(w?.msg, 460, 220, 2000),
      author: clamp(w?.author, 120, 70, 400),
      sha: clamp(w?.sha, 90, 60, 200),
    };
  }

  private updateStatusBar(): void {
    const enabled = vscode.workspace.getConfiguration('gitboard').get<boolean>('showStatusBarItem', true);
    if (!this.statusBarItem) {
      this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
      this.statusBarItem.name = 'GitBoard';
      this.statusBarItem.command = 'gitboard.open';
    }
    const st = this.lastState;
    if (!st || st.head.branch === undefined && !st.head.detached) {
      this.statusBarItem.hide();
      return;
    }
    this.statusBarItem.text = `⑂ ${st.head.detached ? this.t('detachedHead') : st.head.branch}`;
    if (enabled) this.statusBarItem.show(); else this.statusBarItem.hide();
  }
}
