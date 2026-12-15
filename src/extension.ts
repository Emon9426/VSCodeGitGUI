/**
 * GitBoard 扩展入口。
 * 活动栏图标行为：视图可见（用户点击图标）时直接打开主界面并收起侧栏。
 *
 * T1/C1 启动任务分级：activate 同步段只注册 UI 与命令，不发起任何 git 子进程；
 * 角标扫描激活后立即异步启动（不等待面板预热延后）；面板预热在 WARMUP_DEFER_MS 后
 * （或视图首次可见 / 命令 / 窗口焦点时提前）执行一次。
 * T2 移除全工作区 `'**'` 递归监听：角标刷新改由侧栏树的按仓库 `.git` 监听 + 工作区文件
 * 事件 + 焦点兜底负责（见 reposTree.ts）。C4：手动刷新强制失效发现缓存并强制重扫。
 */
import * as vscode from 'vscode';
import { GraphPanel } from './webview/panel';
import { ReposTreeProvider } from './webview/reposTree';
import { StartupTasks, WARMUP_DEFER_MS } from './common/startupTasks';
import { resetStartupClock, startupMark } from './common/startupMark';
import { startupChannel } from './startup';

export function activate(context: vscode.ExtensionContext): void {
  resetStartupClock();
  startupMark('activation');
  const channel = startupChannel();
  const tree = new ReposTreeProvider();
  const treeView = vscode.window.createTreeView('gitboard.repos', { treeDataProvider: tree });
  tree.bindView(treeView);   // 角标数据源：扫描后设置活动栏图标未提交改动数

  // C1：启动任务分级——角标扫描激活后立即异步启动（不阻塞同步栈），面板预热延后 500ms；
  // 命令/视图可见/窗口焦点可提前触发两者（各自只执行一次）
  const tasks = new StartupTasks({
    warmupDelayMs: WARMUP_DEFER_MS,
    startBadge: () => { startupMark('badge scan triggered'); tree.refreshForStartup(); },
    startWarmup: () => GraphPanel.warmup(),
  });
  tasks.schedule();
  const runStartupWork = (): void => tasks.triggerAll();

  const show = (repoId?: string): GraphPanel => {
    runStartupWork();
    return GraphPanel.show(context, repoId);
  };

  context.subscriptions.push(
    channel,
    treeView,
    tree,
    tasks,
    // 提前触发：用户点开活动栏视图（接着打开主界面并收起侧栏）
    treeView.onDidChangeVisibility(e => {
      if (!e.visible) return;
      if (tree.invalidateDiscoveryIfStale()) tree.refresh();
      runStartupWork();
      GraphPanel.show(context);
      // 收起侧栏，让用户直接看到主界面（closeSidebar 不存在时退化为 toggle）
      void vscode.commands
        .executeCommand('workbench.action.closeSidebar')
        .then(undefined, () => vscode.commands.executeCommand('workbench.action.toggleSidebarVisibility'));
    }),
    // 提前触发：窗口获得焦点
    vscode.window.onDidChangeWindowState(e => { if (e.focused) runStartupWork(); }),
    vscode.commands.registerCommand('gitboard.open', () => show()),
    vscode.commands.registerCommand('gitboard.openRepo', (repoId: string) => show(repoId)),
    // C4：手动刷新强制失效发现缓存（含面板 reposWarm）并强制重扫 status
    vscode.commands.registerCommand('gitboard.refreshTree', () => { tree.refresh({ force: true }); }),
    vscode.commands.registerCommand('gitboard.fetch', () => show().quickOp('fetch')),
    // 拉取（Issue #112）：命令面板与工具栏 Pull 同入口——webview 弹 From 选择器（跨分支拉取）
    vscode.commands.registerCommand('gitboard.pull', () => {
      show().openPullPicker();
    }),
    vscode.commands.registerCommand('gitboard.push', () => show().quickOp('push')),
    vscode.commands.registerCommand('gitboard.commit', () => {
      show().openWorkView();
    }),
    vscode.commands.registerCommand('gitboard.setLanguage', () => {
      void show().pickLanguage();
    }),
    // 检出分支选择器（Issue #24）：命令面板直达，webview 弹模糊搜索列表
    vscode.commands.registerCommand('gitboard.checkoutBranch', () => {
      show().openCheckoutPicker();
    }),
    // Pull 摘要历史回看（Issue #51）：命令面板弹最近 5 次拉取摘要窗
    vscode.commands.registerCommand('gitboard.pullHistory', () => {
      show().showPullHistory();
    }),
    // 文件历史页（v0.14）：资源管理器右键直达（定位该文件并显示历史）
    vscode.commands.registerCommand('gitboard.showFileHistory', (uri?: vscode.Uri) => {
      if (!uri || !uri.fsPath) return;
      show().revealInFiles(uri.fsPath);
    }),
    // T4：仓库级事件 → 只更新对应条目；无参事件（兼容路径）走整树兜底
    GraphPanel.onDidState(e => {
      if (e) tree.updateRepo(e);
      else tree.refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      GraphPanel.invalidateWarmRepos();
      tree.refresh();
    }),
  );
}

export function deactivate(): void { /* 资源由 subscriptions 管理 */ }
