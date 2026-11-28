/**
 * GitBoard 扩展入口。
 * 活动栏图标行为：视图可见（用户点击图标）时直接打开主界面并收起侧栏。
 */
import * as vscode from 'vscode';
import { GraphPanel } from './webview/panel';
import { ReposTreeProvider } from './webview/reposTree';

export function activate(context: vscode.ExtensionContext): void {
  // Issue #56 首开预热：activate（图标点击）即并行启动 git 探测与仓库发现，
  // 与 webview 创建同时进行——面板 bootstrap 时仓库列表已就绪
  GraphPanel.warmup();
  const tree = new ReposTreeProvider();
  const treeView = vscode.window.createTreeView('gitboard.repos', { treeDataProvider: tree });
  tree.bindView(treeView);   // 角标数据源：load 后设置活动栏图标未提交改动数
  // 启动即加载（不等侧栏可见）：活动栏角标随窗口启动直接出现
  tree.refresh();

  // 工作区文件变化（保存/增删/改名，暂存等操作写 .git/index 同样触发）→
  // 去抖刷新角标：主面板未打开时 onDidState 不会来，否则角标会一直陈旧
  let badgeTimer: NodeJS.Timeout | undefined;
  const badgeRefresh = (): void => {
    if (badgeTimer) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => { badgeTimer = undefined; tree.refresh(); }, 500);
  };
  const fw = vscode.workspace.createFileSystemWatcher('**');
  fw.onDidChange(badgeRefresh);
  fw.onDidCreate(badgeRefresh);
  fw.onDidDelete(badgeRefresh);

  context.subscriptions.push(
    treeView,
    fw,
    { dispose(): void { if (badgeTimer) clearTimeout(badgeTimer); } },
    treeView.onDidChangeVisibility(e => {
      if (!e.visible) return;
      GraphPanel.show(context);
      // 收起侧栏，让用户直接看到主界面（closeSidebar 不存在时退化为 toggle）
      void vscode.commands
        .executeCommand('workbench.action.closeSidebar')
        .then(undefined, () => vscode.commands.executeCommand('workbench.action.toggleSidebarVisibility'));
    }),
    vscode.commands.registerCommand('gitboard.open', () => GraphPanel.show(context)),
    vscode.commands.registerCommand('gitboard.openRepo', (repoId: string) => GraphPanel.show(context, repoId)),
    vscode.commands.registerCommand('gitboard.refreshTree', () => tree.refresh()),
    vscode.commands.registerCommand('gitboard.fetch', () => GraphPanel.show(context).quickOp('fetch')),
    // 拉取（Issue #112）：命令面板与工具栏 Pull 同入口——webview 弹 From 选择器（跨分支拉取）
    vscode.commands.registerCommand('gitboard.pull', () => {
      GraphPanel.show(context).openPullPicker();
    }),
    vscode.commands.registerCommand('gitboard.push', () => GraphPanel.show(context).quickOp('push')),
    vscode.commands.registerCommand('gitboard.commit', () => {
      const p = GraphPanel.show(context);
      p.openWorkView();
    }),
    vscode.commands.registerCommand('gitboard.setLanguage', () => {
      void GraphPanel.show(context).pickLanguage();
    }),
    // 检出分支选择器（Issue #24）：命令面板直达，webview 弹模糊搜索列表
    vscode.commands.registerCommand('gitboard.checkoutBranch', () => {
      GraphPanel.show(context).openCheckoutPicker();
    }),
    // Pull 摘要历史回看（Issue #51）：命令面板弹最近 5 次拉取摘要窗
    vscode.commands.registerCommand('gitboard.pullHistory', () => {
      GraphPanel.show(context).showPullHistory();
    }),
    // 文件历史页（v0.14）：资源管理器右键直达（定位该文件并显示历史）
    vscode.commands.registerCommand('gitboard.showFileHistory', (uri?: vscode.Uri) => {
      if (!uri || !uri.fsPath) return;
      GraphPanel.show(context).revealInFiles(uri.fsPath);
    }),
    GraphPanel.onDidState(() => tree.refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { GraphPanel.invalidateWarmRepos(); tree.refresh(); }),
  );
}

export function deactivate(): void { /* 资源由 subscriptions 管理 */ }
