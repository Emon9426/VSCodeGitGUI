/**
 * 活动栏侧栏视图：工作区仓库列表，点击仓库打开提交图。
 *
 * T5 两阶段渲染：仓库列表发现后立即出现，分支/脏数在受限并发下异步补齐，
 * 角标随每个仓库完成增量更新（最终值正确）。
 * T2 角标刷新来源：按仓库 `.git` 监听（复用 RepoWatcher）+ 工作区文件事件 +
 * 窗口焦点兜底，替代原全工作区 `'**'` 递归监听。
 * 返工（C1~C5）：启动期先粗扫（-unormal）给出角标下界，存在折叠未跟踪目录时延后精确
 * `-uall` 扫描（最终值仍逐文件口径）；发现缓存短 TTL + 强制失效/强制重扫；[startup] 时间戳。
 */
import * as vscode from 'vscode';
import { createT, resolveLang } from '../common/i18n';
import { repoRootForPath } from '../common/repoMatch';
import { RepoEntriesModel, type RepoEntryView } from '../common/repoEntries';
import { startupMark } from '../common/startupMark';
import type { RepoMeta } from '../common/models';
import type { GitExecutor } from '../git/executor';
import { DISCOVER_TTL_MS, invalidateSharedDiscover, sharedDetect, sharedDiscoverRepos } from '../git/discovery';
import { parseStatusZ } from '../git/parse';
import { StatusScanScheduler, hasCollapsedUntrackedDir, recordStatus, sharedStatusRun, type StatusSummary } from '../git/statusScan';
import { acquireRepoWatch } from '../git/watcher';
import { GraphPanel, builtinGitPath } from '../webview/panel';

type RepoEntry = RepoEntryView;

/** 面板状态事件（T4）：仓库级粒度，树侧只更新对应条目，不再触发全仓 status。 */
export interface RepoStateEvent {
  repoId: string;
  dirtyCount: number;
  branch?: string;
  detached?: boolean;
}

/** 工作区文件事件去抖；焦点兜底的最长陈旧窗口。 */
const FILE_EVENT_DEBOUNCE_MS = 800;
const FOCUS_RESCAN_TTL_MS = 5000;
/** C2：大仓精确 `-uall` 扫描延后到窗口首屏/空闲之后（自激活起计）。 */
const PRECISE_SCAN_DEFER_MS = 1200;
/** C2：单仓 status 扫描超时预算（避免超大仓库无限占用）。 */
const STATUS_SCAN_TIMEOUT_MS = 12_000;

export class ReposTreeProvider implements vscode.TreeDataProvider<RepoEntry>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly model = new RepoEntriesModel();
  private executor?: GitExecutor;
  private loading = false;
  private pendingRefresh = false;
  private pendingForce = false;
  private view?: vscode.TreeView<RepoEntry>;
  private epoch = 0;
  private lastFullScanAt = 0;
  private lastDiscoverAt = 0;
  private readonly activatedAt = Date.now();
  private readonly scheduler: StatusScanScheduler;
  private readonly watchers = new Map<string, { dispose(): void }>();   // root → 共享 .git 监视
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly pendingFileRoots = new Set<string>();
  private fileTimer?: NodeJS.Timeout;
  private readonly scanStart = new Map<string, number>();   // root → 最近一次扫描发起时间（CR-04）
  private readonly rootStamp = new Map<string, number>();  // root → 最近一次生效更新/事件时间（CR-04）
  private readonly preciseTimers = new Map<string, NodeJS.Timeout>();
  private readonly preciseQueued = new Set<string>();
  private readonly preciseQueue: string[] = [];
  private preciseRunning = false;

  constructor() {
    this.scheduler = new StatusScanScheduler(root => this.scanRoot(root), {
      concurrency: 3,
      ttlMs: 3000,
      timeoutMs: STATUS_SCAN_TIMEOUT_MS,
    });
    this.subscriptions.push(
      // T2：编辑器保存 / 资源管理器增删改名——不落 .git 的文件变化按路径映射到仓库
      vscode.workspace.onDidSaveTextDocument(doc => this.scheduleFileRescan([doc.uri.fsPath])),
      vscode.workspace.onDidCreateFiles(e => this.scheduleFileRescan(e.files.map(f => f.fsPath))),
      vscode.workspace.onDidDeleteFiles(e => this.scheduleFileRescan(e.files.map(f => f.fsPath))),
      vscode.workspace.onDidRenameFiles(e => this.scheduleFileRescan(e.files.flatMap(f => [f.oldUri.fsPath, f.newUri.fsPath]))),
      // 焦点兜底：外部工具改动未被事件覆盖时，超过 TTL 的窗口重新获得焦点补刷；
      // C4：发现缓存超过 TTL 时同时失效共享发现与面板预热缓存，确保会话内新建仓库可被发现
      vscode.window.onDidChangeWindowState(e => {
        if (!e.focused) return;
        if (this.loading) {
          // CR-09：加载中焦点兜底排队补刷（加载结束后按合并逻辑补一次），不直接丢弃
          this.refresh();
          return;
        }
        if (Date.now() - this.lastFullScanAt <= FOCUS_RESCAN_TTL_MS) return;
        if (Date.now() - this.lastDiscoverAt > DISCOVER_TTL_MS) GraphPanel.invalidateWarmRepos();
        this.refresh();
      }),
      // D-R4：gitPath 变化时共享发现缓存失效并重新发现
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('gitboard.gitPath')) return;
        invalidateSharedDiscover();
        this.executor = undefined;
        this.refresh();
      }),
    );
  }

  /** 注册 TreeView（设置活动栏角标用；extension.ts 在 createTreeView 后回填） */
  bindView(view: vscode.TreeView<RepoEntry>): void {
    this.view = view;
  }

  /**
   * C4：发现缓存超过 TTL 时强制失效（含面板 `reposWarm` 与共享发现缓存）。
   * 供视图首次可见等入口调用；返回是否发生了失效。
   */
  invalidateDiscoveryIfStale(now = Date.now()): boolean {
    if (now - this.lastDiscoverAt <= DISCOVER_TTL_MS) return false;
    GraphPanel.invalidateWarmRepos();
    return true;
  }

  refresh(opts: { force?: boolean } = {}): void {
    const force = !!opts.force;
    if (this.loading) {
      this.pendingRefresh = true;
      if (force) this.pendingForce = true;
      return;
    }
    void this.load(force);
  }

  /** C1：启动角标扫描入口——已有在途加载时直接复用，不重复排队。 */
  refreshForStartup(): void {
    if (this.loading) return;
    this.refresh();
  }

  /** T4：面板推送仓库级状态时只更新该条目。字段缺省表示该维度未知，保留原值。 */
  updateRepo(evt: RepoStateEvent): void {
    const root = this.model.entries.find(e => e.meta.id === evt.repoId)?.meta.root;
    if (!this.model.updateRepo(evt)) return;
    if (root) this.rootStamp.set(root, Date.now());   // CR-04：事件比在途扫描更新
    this.applyBadge();
    this.emitter.fire();
  }

  private async load(force: boolean): Promise<void> {
    this.loading = true;
    const epoch = ++this.epoch;
    const t0 = Date.now();
    startupMark('badge scan start', { force });
    let metas: RepoMeta[] = [];
    try {
      const executor = await this.ensureExecutor();
      const configured = vscode.workspace.getConfiguration('gitboard').get<string>('gitPath', '') || '';
      // C4：显式刷新先强制失效共享发现与面板预热缓存，确保会话内新建/删除仓库被发现
      if (force) GraphPanel.invalidateWarmRepos();
      metas = await sharedDiscoverRepos(executor, vscode.workspace.workspaceFolders ?? [], configured);
    } catch {
      metas = [];
    }
    this.lastDiscoverAt = Date.now();
    startupMark('discovery done', { repos: metas.length, ms: Date.now() - t0 });
    if (epoch !== this.epoch) return;
    // 阶段 1：列表先出（同根保留旧角标值，避免清零闪烁）
    this.model.reset(metas);
    this.syncWatchers(metas);
    this.applyBadge();
    this.emitter.fire();
    startupMark('repos list', { repos: metas.length, ms: Date.now() - t0 });
    // 阶段 2：受限并发逐仓补状态，每完成一个仓库即更新条目与角标
    await this.scheduler.scanMany(metas.map(m => m.root), (root, info) => {
      if (epoch !== this.epoch) return;
      this.applyStatus(root, info, this.scanStart.get(root));
    }, { force });
    this.lastFullScanAt = Date.now();
    if (epoch !== this.epoch) return;
    this.loading = false;
    if (this.pendingRefresh) {
      const nextForce = this.pendingForce;
      this.pendingRefresh = false;
      this.pendingForce = false;
      this.refresh({ force: nextForce });
    }
  }

  private async ensureExecutor(): Promise<GitExecutor> {
    if (!this.executor) {
      const cfg = vscode.workspace.getConfiguration('gitboard');
      // 共享探测（v0.14.7）：与主面板启动共用一次 detect，避免重复串行探测
      this.executor = await sharedDetect(cfg.get<string>('gitPath', '') || '', builtinGitPath());
    }
    return this.executor;
  }

  /**
   * 单仓 status 扫描入口（调度器调用）：
   * - 启动窗口内（C2）：先跑按目录折叠的粗扫（-unormal）给出角标下界；无折叠未跟踪目录时
   *   条目即逐文件口径直接返回；存在折叠目录时延后精确 -uall 扫描补齐（最终值逐文件口径）。
   * - 启动窗口后：直接精确 -uall（与面板单飞共享）。
   */
  private async scanRoot(root: string): Promise<StatusSummary> {
    const startedAt = Date.now();
    this.scanStart.set(root, startedAt);
    if (startedAt >= this.activatedAt + PRECISE_SCAN_DEFER_MS) return this.runPreciseScan(root);
    const { summary, collapsed } = await this.runCoarseScan(root);
    if (collapsed) this.schedulePreciseScan(root);
    return summary;
  }

  private async runCoarseScan(root: string): Promise<{ summary: StatusSummary; collapsed: boolean }> {
    const t0 = Date.now();
    startupMark('status start', { root, mode: 'coarse' });
    try {
      const executor = await this.ensureExecutor();
      const r = await executor.run(root, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=normal'], { timeoutMs: STATUS_SCAN_TIMEOUT_MS });
      const parsed = parseStatusZ(r.stdout);
      const collapsed = hasCollapsedUntrackedDir(parsed.entries);
      const summary: StatusSummary = {
        branch: parsed.info.detached ? undefined : parsed.info.branch,
        detached: parsed.info.detached,
        dirtyCount: parsed.info.dirtyCount,
      };
      startupMark('status done', { root, mode: 'coarse', ms: Date.now() - t0, dirty: summary.dirtyCount, collapsed });
      return { summary, collapsed };
    } catch (err) {
      startupMark('status failed', { root, mode: 'coarse', ms: Date.now() - t0 });
      throw err;
    }
  }

  private async runPreciseScan(root: string): Promise<StatusSummary> {
    const t0 = Date.now();
    startupMark('status start', { root, mode: 'precise' });
    try {
      const executor = await this.ensureExecutor();
      // T6：与主面板 buildState 共用同一 status 进程（同仓并发单飞）；逐文件（-uall）口径
      const stdout = await sharedStatusRun(root, async () =>
        (await executor.run(root, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all'], { timeoutMs: STATUS_SCAN_TIMEOUT_MS })).stdout);
      const { info } = parseStatusZ(stdout);
      const summary: StatusSummary = { branch: info.detached ? undefined : info.branch, detached: info.detached, dirtyCount: info.dirtyCount };
      startupMark('status done', { root, mode: 'precise', ms: Date.now() - t0, dirty: summary.dirtyCount });
      return summary;
    } catch (err) {
      startupMark('status failed', { root, mode: 'precise', ms: Date.now() - t0 });
      throw err;
    }
  }

  /** C2：延后精确扫描（自激活起 PRECISE_SCAN_DEFER_MS 后触发，期间不阻塞首屏/列表）。 */
  private schedulePreciseScan(root: string): void {
    if (this.preciseQueued.has(root) || this.preciseTimers.has(root)) return;
    this.preciseQueued.add(root);
    const delay = Math.max(0, this.activatedAt + PRECISE_SCAN_DEFER_MS - Date.now());
    const timer = setTimeout(() => {
      this.preciseTimers.delete(root);
      this.preciseQueue.push(root);
      void this.drainPreciseQueue();
    }, delay);
    this.preciseTimers.set(root, timer);
  }

  /** C2：精确扫描串行执行（上限 1），避免多个大仓同时争用磁盘/CPU。 */
  private async drainPreciseQueue(): Promise<void> {
    if (this.preciseRunning) return;
    this.preciseRunning = true;
    try {
      while (this.preciseQueue.length) {
        const root = this.preciseQueue.shift()!;
        try {
          const startedAt = Date.now();
          this.scanStart.set(root, startedAt);
          const info = await this.runPreciseScan(root);
          recordStatus(root, info, Date.now());
          this.applyStatus(root, info, startedAt);
        } catch { /* 单仓失败：保持已有粗值，后续事件/刷新补齐 */ }
        this.preciseQueued.delete(root);
      }
    } finally {
      this.preciseRunning = false;
    }
  }

  private applyStatus(root: string, info: StatusSummary, startedAt?: number): void {
    const at = startedAt ?? Date.now();
    // CR-04：本仓已有更新的状态事件/结果，丢弃过期扫描结果
    if ((this.rootStamp.get(root) ?? 0) > at) return;
    if (!this.model.applyStatus(root, info)) return;
    this.rootStamp.set(root, at);
    this.applyBadge();
    this.emitter.fire();
  }

  private rescanRoot(root: string, force: boolean): void {
    const startedAt = Date.now();
    void this.scheduler.scanRepo(root, force).then(
      info => this.applyStatus(root, info, this.scanStart.get(root) ?? startedAt),
    ).catch(() => undefined);
  }

  /** 仓库集合变化：为新增仓库建 .git 监视，移除已消失仓库的监视。 */
  private syncWatchers(metas: RepoMeta[]): void {
    const roots = new Set(metas.map(m => m.root));
    for (const [root, watcher] of this.watchers) {
      if (roots.has(root)) continue;
      watcher.dispose();
      this.watchers.delete(root);
    }
    for (const meta of metas) {
      if (this.watchers.has(meta.root)) continue;
      // 与主面板共享同一仓库的 .git 监视（引用计数），避免重复句柄
      this.watchers.set(meta.root, acquireRepoWatch(meta.root, () => this.rescanRoot(meta.root, true)));
    }
  }

  private scheduleFileRescan(paths: string[]): void {
    if (!this.model.entries.length) return;
    const roots = this.model.entries.map(e => e.meta.root);
    let matched = false;
    for (const p of paths) {
      const root = repoRootForPath(p, roots);
      if (!root) continue;
      this.pendingFileRoots.add(root);
      matched = true;
    }
    if (!matched) return;
    if (this.fileTimer) clearTimeout(this.fileTimer);
    this.fileTimer = setTimeout(() => {
      this.fileTimer = undefined;
      const pending = [...this.pendingFileRoots];
      this.pendingFileRoots.clear();
      for (const root of pending) this.rescanRoot(root, true);
    }, FILE_EVENT_DEBOUNCE_MS);
  }

  /** 活动栏图标角标：工作区全部仓库未提交改动文件总数（VS Code SCM 同语义） */
  private applyBadge(): void {
    if (!this.view) return;
    const dirty = this.model.totalDirty();
    startupMark('badge set', { value: dirty, repos: this.model.entries.length });
    if (dirty > 0) {
      const cfg = vscode.workspace.getConfiguration('gitboard');
      const t = createT(resolveLang(cfg.get('language', 'auto'), vscode.env.language));
      this.view.badge = { value: dirty, tooltip: t('dirtyCount', { n: dirty }) };
    } else {
      this.view.badge = undefined;
    }
  }

  getTreeItem(entry: RepoEntry): vscode.TreeItem {
    const cfg = vscode.workspace.getConfiguration('gitboard');
    const t = createT(resolveLang(cfg.get('language', 'auto'), vscode.env.language));
    const item = new vscode.TreeItem(entry.meta.name, vscode.TreeItemCollapsibleState.None);
    item.description = entry.detached ? t('detachedHead') : entry.branch;
    item.tooltip = entry.meta.root;
    item.iconPath = new vscode.ThemeIcon('repo');
    item.command = { command: 'gitboard.openRepo', title: t('cmdOpenGraph'), arguments: [entry.meta.id] };
    return item;
  }

  getChildren(): RepoEntry[] {
    if (!this.model.entries.length && !this.loading) this.refresh();
    return this.model.entries;
  }

  dispose(): void {
    this.epoch++;
    if (this.fileTimer) clearTimeout(this.fileTimer);
    this.fileTimer = undefined;
    for (const timer of this.preciseTimers.values()) clearTimeout(timer);
    this.preciseTimers.clear();
    this.preciseQueue.length = 0;
    this.preciseQueued.clear();
    this.pendingFileRoots.clear();
    for (const watcher of this.watchers.values()) watcher.dispose();
    this.watchers.clear();
    for (const sub of this.subscriptions) sub.dispose();
    this.subscriptions.length = 0;
    this.emitter.dispose();
  }
}
