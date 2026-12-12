/**
 * GitBoard 扩展入口。
 * 活动栏图标行为：视图可见（用户点击图标）时直接打开主界面并收起侧栏。
 *
 * T1 启动任务延后与瘦身：activate 同步段只注册 UI 与命令，不发起任何 git 子进程；
 * 预热/扫描在 STARTUP_DEFER_MS 后（或视图首次可见 / 命令 / 窗口焦点时提前）执行一次。
 * T2 移除全工作区 `'**'` 递归监听：角标刷新改由侧栏树的按仓库 `.git` 监听 + 工作区文件
 * 事件 + 焦点兜底负责（见 reposTree.ts）。
 */
import * as vscode from 'vscode';
import { GraphPanel } from './webview/panel';
import { ReposTreeProvider } from './webview/reposTree';

const STARTUP_DEFER_MS = 500;

export function activate(context: vscode.ExtensionContext): void {
  const tree = new ReposTreeProvider();
  const treeView = vscode.window.createTreeView('gitboard.repos', { treeDataProvider: tree });
  tree.bindView(treeView);   // 角标数据源：扫描后设置活动栏图标未提交改动数

  // T1：首次发现/角标扫描延后到窗口首帧之后，避免同步栈里 spawn git 拖慢打开
  let started = false;
  let startupTimer: NodeJS.Timeout | undefined;
  const runStartupWork = (): void => {
    if (started) return;
    started = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    GraphPanel.warmup();
    tree.refresh();
  };
  startupTimer = setTimeout(runStartupWork, STARTUP_DEFER_MS);

  const show = (repoId?: string): GraphPanel => {
    runStartupWork();
    return GraphPanel.show(context, repoId);
  };

  context.subscriptions.push(
    treeView,
    tree,
    { dispose(): void { if (startupTimer) clearTimeout(startupTimer); } },
    // 提前触发：用户点开活动栏视图（接着打开主界面并收起侧栏）
    treeView.onDidChangeVisibility(e => {
      if (!e.visible) return;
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
    vscode.commands.registerCommand('gitboard.refreshTree', () => { runStartupWork(); tree.refresh(); }),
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
