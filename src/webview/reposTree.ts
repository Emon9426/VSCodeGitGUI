/**
 * 活动栏侧栏视图：工作区仓库列表，点击仓库打开提交图。
 *
 * T5 两阶段渲染：仓库列表发现后立即出现，分支/脏数在受限并发下异步补齐，
 * 角标随每个仓库完成增量更新（最终值正确）。
 * T2 角标刷新来源：按仓库 `.git` 监听（复用 RepoWatcher）+ 工作区文件事件 +
 * 窗口焦点兜底，替代原全工作区 `'**'` 递归监听。
 */
import * as vscode from 'vscode';
import { createT, resolveLang } from '../common/i18n';
import { repoRootForPath, sumDirty } from '../common/repoMatch';
import type { RepoMeta } from '../common/models';
import type { GitExecutor } from '../git/executor';
import { invalidateSharedDiscover, sharedDetect, sharedDiscoverRepos } from '../git/discovery';
import { parseStatusZ } from '../git/parse';
import { StatusScanScheduler, sharedStatusRun, type StatusSummary } from '../git/statusScan';
import { acquireRepoWatch } from '../git/watcher';
import { builtinGitPath } from '../webview/panel';

interface RepoEntry {
  meta: RepoMeta;
  branch?: string;
  detached?: boolean;
  dirty?: number;   // 未提交改动文件数（含未跟踪/冲突），活动栏角标数据源
}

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

export class ReposTreeProvider implements vscode.TreeDataProvider<RepoEntry>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private entries: RepoEntry[] = [];
  private executor?: GitExecutor;
  private loading = false;
  private pendingRefresh = false;
  private view?: vscode.TreeView<RepoEntry>;
  private epoch = 0;
  private lastFullScanAt = 0;
  private readonly scheduler: StatusScanScheduler;
  private readonly watchers = new Map<string, { dispose(): void }>();   // root → 共享 .git 监视
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly pendingFileRoots = new Set<string>();
  private fileTimer?: NodeJS.Timeout;

  constructor() {
    this.scheduler = new StatusScanScheduler(root => this.scanRoot(root), { concurrency: 3, ttlMs: 3000 });
    this.subscriptions.push(
      // T2：编辑器保存 / 资源管理器增删改名——不落 .git 的文件变化按路径映射到仓库
      vscode.workspace.onDidSaveTextDocument(doc => this.scheduleFileRescan([doc.uri.fsPath])),
      vscode.workspace.onDidCreateFiles(e => this.scheduleFileRescan(e.files.map(f => f.fsPath))),
      vscode.workspace.onDidDeleteFiles(e => this.scheduleFileRescan(e.files.map(f => f.fsPath))),
      vscode.workspace.onDidRenameFiles(e => this.scheduleFileRescan(e.files.flatMap(f => [f.oldUri.fsPath, f.newUri.fsPath]))),
      // 焦点兜底：外部工具改动未被事件覆盖时，超过 TTL 的窗口重新获得焦点补刷
      vscode.window.onDidChangeWindowState(e => {
        if (e.focused && Date.now() - this.lastFullScanAt > FOCUS_RESCAN_TTL_MS) this.refresh();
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

  refresh(): void {
    if (this.loading) {
      this.pendingRefresh = true;
      return;
    }
    void this.load();
  }

  /** T4：面板推送仓库级状态时只更新该条目。字段缺省表示该维度未知，保留原值。 */
  updateRepo(evt: RepoStateEvent): void {
    const entry = this.entries.find(e => e.meta.id === evt.repoId);
    if (!entry) return;
    if (evt.detached !== undefined) {
      entry.detached = evt.detached;
      entry.branch = evt.detached ? undefined : evt.branch;
    }
    if (evt.branch !== undefined) entry.branch = evt.branch;
    entry.dirty = evt.dirtyCount;
    this.applyBadge();
    this.emitter.fire();
  }

  private async load(): Promise<void> {
    this.loading = true;
    const epoch = ++this.epoch;
    let metas: RepoMeta[] = [];
    try {
      const executor = await this.ensureExecutor();
      const configured = vscode.workspace.getConfiguration('gitboard').get<string>('gitPath', '') || '';
      metas = await sharedDiscoverRepos(executor, vscode.workspace.workspaceFolders ?? [], configured);
    } catch {
      metas = [];
    }
    if (epoch !== this.epoch) return;
    // 阶段 1：列表先出（分支/脏数暂缺），大仓库下侧栏不再等全仓 status
    this.entries = metas.map(meta => ({ meta }));
    this.syncWatchers(metas);
    this.applyBadge();
    this.emitter.fire();
    // 阶段 2：受限并发逐仓补状态，每完成一个仓库即更新条目与角标
    await this.scheduler.scanMany(metas.map(m => m.root), (root, info) => {
      if (epoch !== this.epoch) return;
      this.applyStatus(root, info);
    });
    this.lastFullScanAt = Date.now();
    if (epoch !== this.epoch) return;
    this.loading = false;
    if (this.pendingRefresh) {
      this.pendingRefresh = false;
      this.refresh();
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

  private async scanRoot(root: string): Promise<StatusSummary> {
    const executor = await this.ensureExecutor();
    // T6：与主面板 buildState 共用同一 status 进程（同仓并发单飞）
    const stdout = await sharedStatusRun(root, async () =>
      (await executor.run(root, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all'])).stdout);
    const { info } = parseStatusZ(stdout);
    return { branch: info.detached ? undefined : info.branch, detached: info.detached, dirtyCount: info.dirtyCount };
  }

  private applyStatus(root: string, info: StatusSummary): void {
    const entry = this.entries.find(e => e.meta.root === root);
    if (!entry) return;
    entry.branch = info.branch;
    entry.detached = info.detached;
    entry.dirty = info.dirtyCount;
    this.applyBadge();
    this.emitter.fire();
  }

  private rescanRoot(root: string, force: boolean): void {
    void this.scheduler.scanRepo(root, force).then(info => this.applyStatus(root, info)).catch(() => undefined);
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
    if (!this.entries.length) return;
    const roots = this.entries.map(e => e.meta.root);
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
    const dirty = sumDirty(this.entries);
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
    if (!this.entries.length && !this.loading) this.refresh();
    return this.entries;
  }

  dispose(): void {
    this.epoch++;
    if (this.fileTimer) clearTimeout(this.fileTimer);
    this.fileTimer = undefined;
    this.pendingFileRoots.clear();
    for (const watcher of this.watchers.values()) watcher.dispose();
    this.watchers.clear();
    for (const sub of this.subscriptions) sub.dispose();
    this.subscriptions.length = 0;
    this.emitter.dispose();
  }
}
