/**
 * Webview 入口：装配各组件、处理扩展宿主事件与请求（设计方案 8 节协议）。
 */
import './styles/main.css';
import { computeLanes } from '../graph/lanes';
import { createT, type Lang } from '../common/i18n';
import type { ExtEvent } from '../common/protocol';
import { handleResponse, postRaw, rpc } from './rpc';
import { S, pushTarget, pushedOtherBranch, type App } from './state';
import { el } from './util';
import { createCommitList } from './app/commitList';
import { createDetailPanel } from './app/detailPanel';
import { createSidebar } from './app/sidebar';
import { createToolbar } from './app/toolbar';
import { createWorkView } from './app/workView';
import { createCommitBar } from './app/commitBar';
import { createMergeView } from './app/mergeView';
import { createOpStatus } from './app/opStatus';
import { createNetModal } from './app/netModal';
import { createFilesView } from './app/filesView';
import { createFilePanel } from './app/filePanel';
import { showPullSummary } from './app/pullSummary';
import { openBranchPicker } from './app/branchPicker';
import { confirmDialog, promptDialog, pickDialog, resetDialog, toast, notify, openModal, bindNotifyWidthSave } from './app/overlays';
import { buildDiagPayload, diagActive, diagCancelStreaming, diagNoteFailure, diagOnChunk, diagOnDone, diagOnError, startDiagnosis } from './app/diagnose';
import { gitErrorHint, pushNeedsPull } from './app/pushTriage';
import { fileIconSvg, iconSvg } from './icons';

// ---------- App 实现 ----------

const app: App = {
  // （#88 批量检出队列状态放在对象外——startBatchCheckout/opResult 驱动共用；见下方声明）
  selectRepo(repoId) {
    if (S.repoId !== repoId) {
      S.repoId = repoId;
      S.state = undefined;
      S.resetList();
      // Issue #115（评审）：侧栏切仓库时 S.repoId 已先行更新，之后到达的 repoState 不会被判为
      // repoChanged，那里的链条清理走不到——A 库的续推 / 冲突挂起 / 检出续接意图必须在切走时就作废，
      // 否则 B 库的 workState 到达时会触发自动推送
      pendingPushAfterPull = false;
      pendingPullVerdict = false;
      pendingPushAfterResolve = false;
      abortCheckoutChain();
      commitBar.dismissPushq();   // 推送询问 / 冲突解决后的确认条属于原仓库的推送意图（#7）
      sidebar.update();
      toolbar.update();
      detail.update();
    }
    void rpc('selectRepo', { repoId }).catch(showErr);
  },
  setFilter(ref) {
    if (S.state) S.state.filterRef = ref;
    // 范围档随请求透传（Issue #24）：宿主侧 ref 非空时忽略 scopeMode/includeRemote
    void rpc('setFilter', { ref, scopeMode: S.state?.scopeMode ?? S.config.graphBranchScope, includeRemote: S.state?.includeRemote ?? S.config.graphShowRemote, ...S.logFilter }).catch(showErr);
  },
  setScope(mode) {
    if (S.state) {
      S.state.scopeMode = mode;
      S.state.filterRef = null;   // 切范围即退出单 ref 精选（范围与具体 ref 互斥）
    }
    void rpc('setFilter', { ref: null, scopeMode: mode, includeRemote: S.state?.includeRemote ?? S.config.graphShowRemote, ...S.logFilter }).catch(showErr);
  },
  setRemoteVisible(v) {
    if (S.state) S.state.includeRemote = v;   // ref 精选优先于范围：此处不清 ref，退出精选后即生效
    void rpc('setFilter', { ref: S.state?.filterRef ?? null, scopeMode: S.state?.scopeMode ?? S.config.graphBranchScope, includeRemote: v, ...S.logFilter }).catch(showErr);
  },
  setScopeRemote(mode, remote) {
    if (S.state) {
      S.state.scopeMode = mode;
      S.state.includeRemote = remote;
      S.state.filterRef = null;
    }
    void rpc('setFilter', { ref: null, scopeMode: mode, includeRemote: remote, ...S.logFilter }).catch(showErr);
  },
  setLogFilter(f) {
    const DATE = /^\d{4}-\d{2}-\d{2}$/;
    S.logFilter = {
      authors: [...new Set(f.authors.filter(Boolean))].slice(0, 50),
      since: DATE.test(f.since) ? f.since : '',
      until: DATE.test(f.until) ? f.until : '',
      noMerges: f.noMerges ?? S.logFilter.noMerges,
    };
    void rpc('setFilter', { ref: S.state?.filterRef ?? null, scopeMode: S.state?.scopeMode ?? S.config.graphBranchScope, includeRemote: S.state?.includeRemote ?? S.config.graphShowRemote, ...S.logFilter }).catch(showErr);
  },
  selectCommit(sha) {
    S.selectedSha = sha;
    S.detailLoading = sha;
    list.selectionChanged();
    detail.update();
    void rpc('commitDetail', { sha })
      .then(d => {
        if (S.selectedSha !== sha) return;   // 已切换到其他提交，丢弃过期响应
        S.detailLoading = undefined;
        S.detail = d;
        S.selectedFile = undefined;
        S.diff = undefined;
        detail.update();
      })
      .catch(e => {
        if (S.selectedSha === sha) {
          S.detailLoading = undefined;
          detail.update();
        }
        showErr(e);
      });
  },
  loadMore() {
    // 记录发起时的列表尾锚点：commitsAppend 到达时校验列表未被 repoState 重排（防新旧快照混拼出缺口）
    pendingLoad = { repoId: S.repoId, offset: S.commits.length, anchor: S.commits[S.commits.length - 1]?.sha };
    void rpc('loadMore', { offset: pendingLoad.offset })
      .then(r => { if (!r) list.refresh(); })   // 页被宿主丢弃（refs 漂移）：复位加载状态，等 repoState 重建
      .catch(e => { showErr(e); list.refresh(); });
  },
  resumeScan() {
    // Issue #11：熔断续扫——复位空页计数与熔断标志、恢复 hasMore，重拾自动加载两轮熔断的节奏
    emptyAppendStreak = 0;
    S.listCapped = false;
    if (S.state) S.state.hasMore = true;
    app.loadMore();
  },
  runFetch(remote) {
    if (netBusy()) { toast('warn', S.t('netOpBusy')); return; }
    void rpc('op:fetch', remote ? { all: false, remote } : { all: true, prune: S.config.fetchPrune }).catch(showErr);
  },
  runPull() {
    // #45 幽灵推送链防护：runPull 未真正发起（前置拦截）时，「拉取并推送」链条意图作废——
    // 否则标志挂起后任意 workState 事件（含后台 watcher）都会延迟触发自动推送
    const abortChain = () => { pendingPushAfterPull = false; };
    if (netBusy()) { abortChain(); toast('warn', S.t('netOpBusy')); return; }
    // #33 B3：分离 HEAD（不在任何分支上）与「无上游」是不同情形，分开提示便于定位
    if (S.state?.head.detached) {
      abortChain();
      toast('warn', S.t('pullDetached'));
      return;
    }
    const head = S.state?.branches.find(b => b.isHead);
    if (!head?.upstream) {
      abortChain();
      toast('warn', S.t('pullNoUpstream'));
      return;
    }
    // F1（Issue #6）：不传 remote/branch——宿主按分支级配置 branch.<name>.merge 拉取，
    // 本地名≠上游名时不再拉错同名远端旧分支
    lastPullRefspec = null;
    // 请求本身被拒（不会有 opResult 可等）时链条也要作废，不能留下悬挂的续推标志
    void rpc('op:pull', { strategy: S.config.defaultPullStrategy })
      .catch(e => { pendingPushAfterPull = false; showErr(e); });
  },
  /** Issue #112/#116 跨分支拉取：From 选择弹窗（只列远端分支、可搜索）。
   *  preselect：undefined=缺省（当前分支上游，置顶第一行默认选中）；null=明确无预选
   *  （无高亮、Enter 不执行）；string=指定远端行全名（origin/dev） */
  openPullPicker(preselect?: string | null) {
    if (netBusy()) { toast('warn', S.t('netOpBusy')); return; }
    if (S.state?.head.detached) { toast('warn', S.t('pullDetached')); return; }
    // 拉取=merge/rebase：未完成合并时 git 会拒绝，与检出选择器同款预拦截
    if (S.work.state?.mergeActive) { toast('warn', S.t('blockedByMerge')); return; }
    const pre = preselect !== undefined
      ? preselect
      : (S.state?.branches.find(b => b.isHead)?.upstream ?? null);
    openBranchPicker(app, 'pullFrom', pre ?? undefined);
  },
  /** Issue #112 跨分支拉取执行：remote="."=合并本地源分支；否则取远端源分支最新。
   *  refspec 记入 lastPullRefspec——#29 autostash 重拉须同源续拉，不能退回当前上游 */
  pullFrom(remote: string, branch: string) {
    if (netBusy()) { toast('warn', S.t('netOpBusy')); return; }
    lastPullRefspec = { remote, branch };
    void rpc('op:pull', { remote, branch, strategy: S.config.defaultPullStrategy }).catch(showErr);
  },
  runPush(opts) {
    if (netBusy()) { toast('warn', S.t('netOpBusy')); return; }
    // Issue #115：缺省推当前分支（工具栏 / 命令面板 / 续推链）；显式传 branch 时推该分支——
    // 侧栏「推送此分支」右键哪行推哪行，不再推成当前分支
    const explicit = opts?.branch;
    const info = explicit ?? S.state?.branches.find(b => b.isHead);
    const target = pushTarget(explicit);
    // 无上游建分支时的源端：当前分支传分支名（#14 原形态；分离 HEAD 没有分支名 → HEAD）；非当前分支写完整 ref
    const srcRef = explicit ? `refs/heads/${explicit.name}` : (S.state?.head.branch ?? 'HEAD');
    // 非当前分支的确认文案带分支名（「推送此分支」作用于哪一支一目了然）
    const text = (headKey: string, namedKey: string): string =>
      explicit ? S.t(namedKey, { name: explicit.name }) : S.t(headKey);
    if (!target) {
      const remotes = S.state?.remotes ?? [];
      // #14：无上游——单远程保持原确认流；多远程（fork 工作流）remotes[0] 可能不是预期
      // 目标，改为列表让用户显式选择（选择即确认），推 -u 建立上游（本地名=远端新分支名）
      if (remotes.length > 1) {
        void pickDialog(S.t('pushPickRemoteTitle'), text('pushPickRemoteText', 'pushPickRemoteTextNamed'), remotes.map(r => r.name), S.t('push')).then(remote => {
          if (!remote) return;
          void rpc('op:push', { remote, branch: srcRef, setUpstream: true }).catch(showErr);
        });
        return;
      }
      void confirmDialog(S.t('push'), text('pushNoUpstream', 'pushNoUpstreamNamed'), S.t('push')).then(ok => {
        if (!ok) return;
        void rpc('op:push', { remote: remotes[0]?.name ?? 'origin', branch: srcRef, setUpstream: true }).catch(showErr);
      });
      return;
    }
    const remote = target.remote;
    const behind = info?.behind ?? 0;
    // R3 事前拦截：本地落后远端 → 引导先拉取（拉取并推送 = pull 后无冲突自动续推）。
    // #108 跟进：续推链自动续推时跳过——pull 刚完成而 repoState 未刷新的陈旧 behind 会再次
    // 触发拦截→重复拉取循环（链靠刷新时序收敛、竞态断链）；推送意图已在链首确认，
    // 服务端 non-fast-forward 拒绝兜底仍在（被拒分诊可再走链）
    if (!opts?.skipBehindGuard && behind > 0) {
      if (explicit) {
        // Issue #115：非当前分支落后其上游——pull 只作用于检出的分支，无法原地拉取合并；也不替用户
        // 静默切换工作分支（检出会改动工作区）。确认后「检出该分支 → 拉取并推送」
        void confirmDialog(
          S.t('pushBehindTitle'),
          S.t('pushBehindOtherText', { name: explicit.name, n: String(behind) }),
          S.t('pushCheckoutPullPush'),
        ).then(ok => { if (ok) checkoutThenPullPush(explicit.name); });
        return;
      }
      // #106：已选「以后自动」（gitboard.push.autoPullOnReject）→ 不再询问直接走链。事前拦截
      // （behind>0 预检）与事后被拒（non-fast-forward）是同一意图的两个检测时机，同语义生效；
      // 自动化仍以本次显式点击推送为前提，冲突中止挂起/失败作废与手动点按钮完全一致
      if (S.config.autoPullOnReject) {
        pendingPushAfterPull = true;
        app.runPull();
        return;
      }
      // #49：拉取并推送非不可逆操作，确认框用常规级（原 danger 降级）
      void confirmDialog(
        S.t('pushBehindTitle'),
        S.t('pushBehindText', { n: String(behind) }),
        S.t('pushPullAndPush'),
      ).then(ok => {
        if (!ok) return;
        pendingPushAfterPull = true;
        app.runPull();
      });
      return;
    }
    // #14：显式 refspec 推上游分支，本地名≠上游名不再静默推错——当前分支 HEAD:<上游分支名>，
    // 非当前分支 refs/heads/<名>:<上游分支名>（#115）
    void rpc('op:push', { remote, branch: target.branch }).catch(showErr);
  },
  pushBranch(name) {
    // Issue #115：行渲染后状态可能已刷新（外部切了分支）——按名字从当前状态重新解析；
    // 恰为当前分支时与工具栏 Push 同路
    const b = S.state?.branches.find(x => x.name === name);
    if (!b) { toast('warn', S.t('pushBranchGone', { name })); return; }
    if (b.isHead) app.runPush();
    else app.runPush({ branch: b });
  },
  repeatPush(target) {
    // Issue #115：「重试」重放的是「同一分支的推送意图」而不是原始参数——目标取自该次失败的 opResult
    // （宿主回显，命令面板 / 提交后询问条等入口也都带）。非当前分支按名字从当前状态重新解析后仍走
    // runPush（落后预检、无上游确认照常生效）；当前分支沿用原行为 runPush()（不在用户没看见时重放）
    const name = target ? pushedOtherBranch(target.branch) : undefined;
    const b = name ? S.state?.branches.find(x => x.name === name) : undefined;
    if (name && !b) { toast('warn', S.t('pushBranchGone', { name })); return; }
    if (b) app.runPush({ branch: b });
    else app.runPush();
  },
  runRefresh() {
    // 成功反馈收敛（Issue #18 决议 2）：进度行绿闪 + 按钮闪绿足够，不再弹庆祝 toast
    void rpc('refresh').catch(showErr);
  },
  cancelOp(opId) {
    void rpc('op:cancel', { opId }).catch(showErr);
  },
  openSettings() {
    void rpc('ui:openSettings').catch(showErr);
  },
  openPullHistory() {
    // Issue #59：工具栏入口拉取宿主历史快照（最新在前）；空则轻提示
    void rpc('pullHistory').then(history => {
      if (!history?.length) { notify('info', { title: S.t('pullHistoryEmpty') }); return; }
      showPullSummary(history[0].entries, history[0].truncated, history[0].stat, app, history);
    }).catch(showErr);
  },
  createPr() {
    void rpc('pr.open').catch(showErr);
  },
  copy(text) {
    void rpc('ui:copy', { text }).catch(showErr);
  },
  openDiffEditor(sha, path, worktree) {
    void rpc('ui:openDiffEditor', { sha, path, worktree: !!worktree }).catch(showErr);
  },
  openFile(path) {
    void rpc('ui:openFile', { path }).catch(showErr);
  },
  openFiles(paths) {
    void rpc('ui:openFiles', { paths })
      .then(r => {
        if (r?.missing?.length) toast('warn', S.t('openFilesMissing', { n: r.missing.length }));
      })
      .catch(showErr);
  },
  openFileAt(sha, path) {
    void rpc('ui:openFileAt', { sha, path }).catch(showErr);
  },
  // Issue #124：先开工作区文件本体（普通可编辑标签，语言功能完整）；宿主报不存在（历史提交中新增、
  // 后来被删/改名的文件）则回退——文本文件回退该提交版本的只读快照（内容即本次新增的内容，与文件页
  // 双击回退 #60 同一思路），二进制文件没有可读的文本快照，回退差异编辑器。请求超时不是「文件不存在」，
  // 不回退（否则文件本体迟到打开时会与回退目标双开）
  openFileOrAt(sha, path, fallback = 'snapshot') {
    void rpc('ui:openFile', { path })
      .catch(e => {
        if (/request timeout/i.test(String((e as Error)?.message))) throw e;
        return fallback === 'diff'
          ? rpc('ui:openDiffEditor', { sha, path, worktree: false })
          : rpc('ui:openFileAt', { sha, path });
      })
      .catch(showErr);
  },
  revealInFM(path) {
    void rpc('ui:revealInFM', { path }).catch(showErr);
  },
  checkoutRef(ref) {
    void rpc('op:checkout', { ref }).catch(showErr);
  },
  checkoutRemoteAs(remoteBranch, suggest) {
    void promptDialog(S.t('checkoutAs'), S.t('branchNameLabel'), suggest).then(name => {
      if (name) void rpc('op:checkout', { trackFrom: { name, remoteBranch } }).catch(showErr);
    });
  },
  checkoutTrack(name, remoteBranch) {
    void rpc('op:checkout', { trackFrom: { name, remoteBranch } }).catch(showErr);
  },
  checkoutCreate(name, base) {
    void rpc('op:checkout', { newBranch: name, ref: base }).catch(showErr);
  },
  // #88 批量检出：串行驱动在 opResult case 'checkout'（每个的进度/结果仍走事件流）
  checkoutMany(items) {
    if (!items.length) return;
    batchCheckout = { items, idx: 0 };
    startBatchCheckout();
  },
  checkoutDetached(sha) {
    void confirmDialog(S.t('checkoutDetached'), sha.slice(0, 12), S.t('checkout')).then(ok => {
      if (ok) void rpc('op:checkout', { sha, detached: true }).catch(showErr);
    });
  },
  resetTo(sha) {
    void resetDialog(sha, S.state?.status.dirtyCount ?? 0, S.t).then(mode => {
      if (mode) void rpc('op:reset', { sha, mode }).catch(showErr);
    });
  },
  requestDiff(sha, path) {
    void rpc('diff', { mode: 'commit', sha, path })
      .then(p => {
        if (S.selectedFile === path && S.detail?.sha === sha) {
          S.diff = p;
          detail.update();
        }
      })
      .catch(showErr);
  },
  // ---------- 工作副本（Commit 功能） ----------
  setView(view) {
    if (S.view === view) return;
    S.view = view;
    void rpc('ui:setView', { view }).catch(() => undefined);
    applyView();
    // 纯提交视图 ⇄ 提交图：切换 noMerges（数据侧 --no-merges + 日期序，repoState 重推列表）
    if (view === 'pure' || (view === 'graph' && S.logFilter.noMerges)) {
      app.setLogFilter({ ...S.logFilter, noMerges: view === 'pure' });
    }
    if (view === 'work') {
      void rpc('work.state').catch(showErr);
      loadDraftOnce();
      refreshAiModels();   // Copilot 登录状态可能变化，进出视图时刷新
    }
  },
  /** 作者多选下拉候选：首次打开时按需拉取（全历史姓名去重），仓库切换后失效 */
  listAuthors(): Promise<string[]> {
    if (S.authorsLoadedFor === S.repoId) return Promise.resolve(S.authors);
    return rpc('listAuthors')
      .then(list => {
        if (S.repoId !== undefined) {
          S.authors = Array.isArray(list) ? list : [];
          S.authorsLoadedFor = S.repoId;
        }
        return S.authors;
      });
  },
  // 刷新按钮：立即跑 git status（响应直达 UI；若状态有变，workState 事件亦会到达，二者幂等）
  requestWorkState() {
    void rpc('work.state')
      .then(st => {
        if (!st || st.repoId !== S.repoId) return;
        S.work.state = st;
        workview.update();
        toolbar.update();
        commitBar.update();
        commitBar.autoHidePushq();
        mergeview.update();
      })
      .catch(showErr);
  },
  workStage(paths, stage) {
    void rpc(stage ? 'work.stage' : 'work.unstage', { paths }).catch(showErr);
  },
  workStageAll() {
    void rpc('work.stageAll').catch(showErr);
  },
  workUnstageAll() {
    void rpc('work.unstageAll').catch(showErr);
  },
  workDiscard(paths) {
    void rpc('work.discard', { paths }).catch(showErr);
  },
  deleteFile(paths) {
    void rpc('work.deleteFile', { paths })
      .then(r => { if (r?.deleted > 0) toast('success', S.t('deleteFileDone', { n: r.deleted })); })
      .catch(showErr);
  },
  requestWorkDiff(path) {
    S.work.diffLoading = path;
    workview.updateDiff();
    void rpc('work.diff', { path })
      .then(p => {
        if (S.work.selectedPath !== path) return;   // 已切换文件，丢弃过期响应
        S.work.diffLoading = undefined;
        S.work.diff = p;
        workview.updateDiff();
      })
      .catch(e => {
        if (S.work.selectedPath === path) {
          S.work.diffLoading = undefined;
          workview.updateDiff();
        }
        showErr(e);
      });
  },
  workCommit(opts) {
    return rpc('work.commit', { message: opts.message, push: opts.push, amend: opts.amend, all: opts.all });
  },
  workAmendLoad() {
    return rpc('work.amendLoad');
  },
  workRecentMessages() {
    return rpc('work.recentMessages');
  },
  aiGenerate(modelId) {
    // 长流式请求：结果经 aiChunk/aiDone/aiError 事件驱动 UI；RPC 超时（>120s）不算错误
    void rpc('work.aiGenerate', modelId ? { modelId } : {})
      .catch(e => { if (!/timeout/i.test(String((e as Error)?.message))) showErr(e); });
  },
  aiCancel() {
    void rpc('work.aiCancel').catch(() => undefined);
  },
  saveDraft(draft) {
    void rpc('work.saveDraft', { draft }).catch(() => undefined);
  },
  pickLanguage() {
    void rpc('ui:pickLanguage').catch(showErr);
  },
  openWorkDiffEditor(path) {
    // 已删除文件（工作区已不存在）无法作为右侧打开
    const entry = [...(S.work.state?.staged ?? []), ...(S.work.state?.unstaged ?? [])].find(e => e.path === path);
    if (entry && !entry.untracked && !entry.staged && entry.unstaged === 'D') {
      toast('warn', S.t('workDeletedFile'));
      return;
    }
    void rpc('ui:openDiffEditor', { sha: 'HEAD', base: 'HEAD', path, worktree: true }).catch(showErr);
  },
  // 冲突二选一（ours=我的/本地，merge 语义）
  resolveConflict(paths, ours) {
    void rpc('work.resolveConflict', { paths, ours }).catch(showErr);
  },
  // 合并解决器（v0.10）：语义侧 mine/theirs，扩展侧按 mergeKind 映射 ours/theirs
  openMerge(path) {
    const p = path ?? S.work.state?.conflicts[0]?.path;
    if (!p) { toast('warn', S.t('mergeNoConflictFile')); return; }
    mergeview.open(p);
  },
  mergeResolve(path, sideTheirs) {
    // Issue #7 乐观态：点击即入集合（行内 ⏳ 禁点），opResult/workState 清理
    S.work.resolving.add(path);
    armResolveHint(path);
    workview.update();
    void rpc('merge.resolve', { path, side: sideTheirs ? 'theirs' : 'mine' })
      .catch(e => { S.work.resolving.delete(path); workview.update(); showErr(e); });
  },
  mergeAbort() {
    void confirmDialog(S.t('mergeAbortTitle'), S.t('mergeAbortText'), S.t('mergeAbortConfirmBtn'), true).then(ok => {
      if (ok) void rpc('merge.abort').catch(showErr);
    });
  },
  mergeFinishAsk() {
    const isRebase = S.work.state?.mergeKind === 'rebase';
    const title = isRebase ? S.t('mergeRebaseFinishTitle') : S.t('mergeFinishTitle');
    const text = isRebase ? S.t('mergeRebaseFinishText') : S.t('mergeFinishText');
    void confirmDialog(title, text, isRebase ? S.t('mergeRebaseFinishBtn') : S.t('mergeFinishBtn2'), true).then(ok => {
      if (ok) void rpc('merge.finish').catch(showErr);
    });
  },
  // 标签：创建成功后 toast 询问是否推送
  tagCreate(name, sha, message) {
    void rpc('tag.create', { name, sha, message })
      .then(() => {
        toast('success', S.t('tagCreated', { name }), {
          label: S.t('pushTagTo', { remote: 'origin' }),
          run: () => app.tagPush(name),
        });
      })
      .catch(showErr);
  },
  tagDelete(name, remote) {
    void rpc('tag.delete', { name, remote }).catch(showErr);
  },
  tagPush(name, remote) {
    void rpc('tag.push', { name, remote }).catch(showErr);
  },
  // 删除本地分支（#39）：安全优先——-d 被拒（未完全合并）时二次确认后 -D 强删；
  // 成功的分支名反馈由宿主 opResult message 承载，这里只收尾图表筛选与失败分诊
  branchDelete(name, force) {
    void rpc('branch.delete', { name, force: !!force })
      .then((r: { ok?: boolean; unmerged?: boolean; cancelled?: boolean; error?: string } | null) => {
        if (!r || r.ok) {
          if (r?.ok && S.state?.filterRef) {
            // 被删分支正是提交图筛选 ref（本地 fullName=refs/heads/<name>）→ 退出筛选
            const cur = S.state.filterRef;
            if (cur === name || cur === `refs/heads/${name}`) app.setFilter(null);
          }
          return;
        }
        if (r.cancelled) return;
        if (r.unmerged && !force) {
          void confirmDialog(
            S.t('branchDeleteForceTitle'),
            S.t('branchDeleteForceText', { name }),
            S.t('branchDeleteForceBtn'),
            true,
          ).then(ok => { if (ok) app.branchDelete(name, true); });
          return;
        }
        notify('error', { title: S.t('opFailedTitle', { op: S.t('branchDelete') }), detail: r.error });
      })
      .catch(showErr);
  },
  // 工程切换（v0.11）
  projectAdd(path, name) {
    void rpc('projects.add', { path, name }).catch(showErr);
  },
  projectRename(id, name) {
    void rpc('projects.rename', { id, name }).catch(showErr);
  },
  projectRemove(id) {
    void rpc('projects.remove', { id }).catch(showErr);
  },
  projectPickFolder() {
    return rpc('projects.pickFolder')
      .then(r => (r && typeof r.path === 'string' ? r.path : null))
      .catch(() => null);
  },
  projectOpen(id, newWindow) {
    void rpc('projects.open', { id, newWindow }).catch(showErr);
  },
  projectReorder(ids) {
    void rpc('projects.reorder', { ids }).catch(showErr);
  },
  // ---------- 文件历史页（v0.14） ----------
  filesNavigate(dir, opts) {
    S.files.cwd = dir;
    S.files.lsLoading = true;
    const seq = ++S.files.navSeq;   // #64：导航代数——HEAD 变化等场景同 cwd 重发时作废在途旧响应
    filesview.update();
    void rpc('files.ls', { dir })
      .then(r => {
        if (S.files.cwd !== dir || S.files.navSeq !== seq) return;   // 已导航他处/已被重发：丢弃过期响应
        S.files.lsLoading = false;
        if (r?.kind === 'dir') {
          S.files.visited = true;
          S.files.items = Array.isArray(r.items) ? r.items : [];
          S.files.sel = [];
          if (opts?.select && S.files.items.some(x => x.path === opts.select)) {
            S.files.sel = [opts.select];
            S.files.anchor = opts.select;
            app.filesSelect(opts.select, !!S.files.items.find(x => x.path === opts.select)?.isDir);
          }
          filesview.update();
        } else if (r?.kind === 'file') {
          // 防御：目录参数实为文件（地址栏场景已在组件内预处理）
          const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
          if (parent !== dir) app.filesNavigate(parent, { select: dir });
        } else if (opts?.fallback && dir) {
          // #64：目录在新分支已不存在（切分支后自动刷新）→ 逐级回退父目录，不打扰用户
          app.filesNavigate(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '', { fallback: true });
        } else {
          toast('warn', S.t('filesAddrNone', { p: dir }));
        }
      })
      .catch(e => { S.files.lsLoading = false; showErr(e); });
  },
  filesSelect(path, isDir) {
    S.files.histFor = path;
    S.files.histIsDir = isDir;
    S.files.histLoading = true;
    S.files.detailSha = undefined;
    S.files.detailDiff = undefined;
    S.files.picked = [];
    S.files.diff = undefined;
    S.files.diffPair = undefined;
    filepanel.update();
    const followWanted = S.files.follow;
    const hseq = ++S.files.histSeq;   // #64：历史代数——HEAD 变化同 path 重拉时作废在途旧响应
    const cmd = isDir ? 'files.dirLog' : 'files.log';
    const payload = isDir ? { dir: path, follow: followWanted } : { path };
    void rpc(cmd, payload)
      .then(r => {
        if (S.files.histFor !== path || S.files.follow !== followWanted || S.files.histSeq !== hseq) return;   // 过期响应
        S.files.histLoading = false;
        S.files.history = r ?? undefined;
        filepanel.update();
      })
      .catch(e => {
        if (S.files.histFor === path && S.files.follow === followWanted && S.files.histSeq === hseq) {
          S.files.histLoading = false;
          filepanel.update();
        }
        showErr(e);
      });
  },
  filesCommitDiff(sha, path) {
    void rpc('files.commitDiff', { sha, path })
      .then(p => {
        if (S.files.detailSha === sha) { S.files.detailDiff = p; filepanel.update(); }
      })
      .catch(showErr);
  },
  filesVersionDiff() {
    const [a, b] = S.files.picked;
    if (!a || !b) return;
    void rpc('files.versionDiff', { a: { sha: a.sha, path: a.path }, b: { sha: b.sha, path: b.path } })
      .then(p => { S.files.diff = p; S.files.diffPair = { a, b }; filepanel.update(); })
      .catch(showErr);
  },
  folderMove(srcs) {
    void moveDialog(srcs).then(dst => {
      if (dst === null) return;   // 用户取消
      void rpc('folder.move', { srcs, dst })
        .then(r => {
          if (!r) return;
          if (!r.ok) {
            if (r.reason !== 'cancelled') toast('error', S.t('moveFailed') + (r.error ? `：${String(r.error).slice(0, 200)}` : ''));
            return;
          }
          const from = srcs[0]?.includes('/') ? srcs[0].slice(0, srcs[0].lastIndexOf('/')) : '';
          S.files.moveBanner = { srcs, dst: String(r.dst ?? ''), from };
          S.files.sel = [];
          app.filesNavigate(S.files.cwd);
          filepanel.update();
          toast('success', S.t('moveDone', { n: String(srcs.length) }));
        })
        .catch(showErr);
    });
  },
  folderRename(path) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    void promptDialog(S.t('filesRename'), S.t('filesRenameLabel'), name).then(nn => {
      if (!nn || nn === name || !nn.trim()) return;
      void rpc('folder.rename', { path, newName: nn.trim() })
        .then(() => {
          toast('success', S.t('renameDone', { from: name, to: nn.trim() }));
          const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
          app.filesNavigate(parent, { select: parent ? parent + '/' + nn.trim() : nn.trim() });
        })
        .catch(showErr);
    });
  },
  folderDelete(paths) {
    void confirmDialog(S.t('filesDelete'), S.t('filesDeleteConfirm', { n: String(paths.length) }), S.t('filesDelete'), true).then(ok => {
      if (!ok) return;
      void rpc('folder.delete', { paths })
        .then(() => {
          S.files.sel = [];
          app.filesNavigate(S.files.cwd);
          toast('success', S.t('deleteDone', { n: String(paths.length) }));
        })
        .catch(showErr);
    });
  },
  saveFilesLayout(paneW, cols) {
    void rpc('ui:saveFilesLayout', { paneW, cols }).catch(() => undefined);
  },
  toggleSide() {
    S.sideCollapsed = !S.sideCollapsed;
    void rpc('ui:saveSideCollapsed', { collapsed: S.sideCollapsed }).catch(() => undefined);
    applyLayout();
    toolbar.update();
  },
  toggleBranchGroup(key) {
    const set = S.branchGroupsCollapsed;
    if (set.has(key)) set.delete(key); else set.add(key);
    // #46 流畅度：只翻转状态并持久化；DOM 由 sidebar 在点击处就地重绘该组，
    // 不再 sidebar.update() 全量重建（折叠是高频轻交互，重建数百行不可接受）
    void rpc('ui:saveBranchGroups', { collapsed: [...set] }).catch(() => undefined);
  },
  saveNotifyWidth(width) {
    S.notifyWidthSaved = width;
    void rpc('ui:saveNotifyWidth', { width }).catch(() => undefined);
  },
  saveSideWidth(width) {
    S.sideWidth = Math.max(170, Math.min(460, width));
    void rpc('ui:saveSideWidth', { width: S.sideWidth }).catch(() => undefined);
  },
};

function showErr(e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e);
  notify('error', { title: msg });
}

/** 可重试的网络类操作（Issue #18 S2：错误通知附「重试」） */
const RETRYABLE_KINDS = new Set(['fetch', 'pull', 'push', 'refresh']);
/** Issue #115：push 的重试带该次失败的 opResult 回显的目标；repoId = 通知创建时所在的仓库（侧栏切走后不在
 *  当前仓库执行——error 通知常驻，旧通知的动作不能落到别的仓库） */
function retryOp(kind: string, push?: { remote: string; branch: string }, repoId: string | undefined = S.repoId): void {
  if (S.repoId !== repoId) { toast('warn', S.t('notifyOtherRepo')); return; }
  if (kind === 'fetch') app.runFetch();
  else if (kind === 'pull') app.runPull();
  else if (kind === 'push') app.repeatPush(push);
  else if (kind === 'refresh') app.runRefresh();
}

/** 网络操作集合（与宿主 runner NET_KINDS 同源；#31 全互斥） */
const NET_OP_KINDS = new Set(['fetch', 'pull', 'push', 'tagPush', 'tagDeleteRemote']);
/** 当前仓库有任一网络操作在途/排队（#31）：工具栏按钮已 disable，此处为
 *  工作副本空态按钮等非实时刷新入口提供点击时的统一拦截反馈 */
function netBusy(): boolean {
  for (const op of S.activeOps.values()) if (NET_OP_KINDS.has(op.kind)) return true;
  return false;
}

/** pull 因本地未提交修改被 merge 拒绝（#29 路径 B）：--autostash 贮藏后重拉一步完成
 *  （冲突未解时 git 会把贮藏留在栈里，由冲突解决流程接管）。
 *  Issue #112：重拉沿用 lastPullRefspec 同源续拉（跨分支被拒不能退回拉当前上游） */
const LOCAL_CHANGES_RE = /local changes.*would be overwritten/i;
function retryPullWithStash(): void {
  void rpc('op:pull', { ...lastPullRefspec ?? {}, strategy: S.config.defaultPullStrategy, autostash: true }).catch(showErr);
}

/** 移动目标选择对话框（webview 内实现——原生 showOpenDialog 在部分环境静默取消，已弃用）：
 *  仓库内目录浏览（files.ls 懒加载子目录）+「移动到此处」确认；返回目标相对路径或 null（取消）。 */
function moveDialog(srcs: string[]): Promise<string | null> {
  return new Promise(resolve => {
    const { box, body, close } = openModal(S.t('moveDlgTitle', { n: String(srcs.length) }), { onCancel: () => finish(null) });
    box.classList.add('gg-move-dlg');
    // 初始目录=首个源文件所在目录（资源管理器"移动到"惯例；多选取第一项父目录）
    const first = srcs[0] ?? '';
    let cwd = first.includes('/') ? first.slice(0, first.lastIndexOf('/')) : '';
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      close();
      resolve(v);
    };
    box.addEventListener('keydown', e => { if (e.key === 'Escape') finish(null); });

    const crumbs = el('div', 'gg-move-crumbs');
    const list = el('div', 'gg-move-list');
    const hint = el('div', 'gg-move-hint');
    const foot = el('div', 'gg-move-foot');
    const cancelBtn = el('button', 'gg-btn', S.t('cancel'));
    const okBtn = el('button', 'gg-btn primary', S.t('moveDlgHere'));
    cancelBtn.addEventListener('click', () => finish(null));
    okBtn.addEventListener('click', () => finish(cwd));
    foot.append(cancelBtn, okBtn);
    okBtn.focus();   // #49：初始焦点（Esc/Enter 可用）
    body.append(crumbs, list, hint, foot);

    function renderCrumbs(): void {
      crumbs.textContent = '';
      const mk = (label: string, p: string, cur?: boolean) => {
        const c = el('span', 'gg-move-crumb' + (cur ? ' cur' : ''), label);
        c.addEventListener('click', () => { cwd = p; load(); });
        return c;
      };
      const home = mk('', '', cwd === '');
      home.title = S.t('filesRootCrumb');
      home.appendChild(iconSvg('home'));
      crumbs.append(home, el('span', undefined, S.t('filesRootCrumb')));
      let acc = '';
      for (const seg of cwd ? cwd.split('/') : []) {
        acc = acc ? acc + '/' + seg : seg;
        crumbs.append(el('span', 'gg-move-sep', '›'), mk(seg, acc, acc === cwd));
      }
    }

    function load(): void {
      renderCrumbs();
      list.textContent = '';
      list.append(el('div', 'gg-move-loading', S.t('loading')));
      // 嵌套目标（目标在任一源路径内）禁止确认
      const nested = srcs.some(s => cwd === s || cwd.startsWith(s + '/'));
      okBtn.classList.toggle('dis', nested);
      hint.textContent = nested ? S.t('moveDlgNested') : '';
      void rpc('files.ls', { dir: cwd })
        .then(r => {
          if (done) return;
          list.textContent = '';
          const dirs = (r?.items ?? []).filter((x: any) => x.isDir) as { name: string; path: string }[];
          if (!dirs.length) list.append(el('div', 'gg-move-loading', S.t('filesEmptyDir')));
          for (const d of dirs) {
            const row = el('div', 'gg-move-row');
            const ic = fileIconSvg(d.name, true);
            row.append(ic, el('span', 'gg-move-row-nm', d.name));
            row.addEventListener('click', () => { cwd = d.path; load(); });
            list.append(row);
          }
        })
        .catch(e => { list.textContent = ''; list.append(el('div', 'gg-move-loading', String((e as Error)?.message ?? e))); });
    }
    load();
  });
}

// ---------- 布局 ----------

const toolbar = createToolbar(app);
const opstatus = createOpStatus(app);
// 网络操作阻塞弹窗（#41）：fetch/pull/push 进度以模态窗呈现并挡住主页面
const netmodal = createNetModal(app);

/** #88 批量检出队列：当前批次与游标（opResult case 'checkout' 逐个推进） */
let batchCheckout: { items: { name: string; remote: string }[]; idx: number } | null = null;

/** #88 发起批次中第 idx 个跟踪检出：阻塞模态标题带「k/N · 分支名」；RPC 层失败（未进 op 流）即中止 */
function startBatchCheckout(): void {
  if (!batchCheckout) return;
  const { items, idx } = batchCheckout;
  const it = items[idx];
  netmodal.setBatch(S.t('checkoutBatchTitle', { k: String(idx + 1), n: String(items.length), name: it.name }));
  void rpc('op:checkout', { trackFrom: { name: it.name, remoteBranch: it.remote } }).catch(err => {
    batchCheckout = null;
    netmodal.setBatch(undefined);
    showErr(err);
  });
}
const sidebar = createSidebar(app);
const list = createCommitList(app);
const detail = createDetailPanel(app);
const workview = createWorkView(app);
const commitBar = createCommitBar(app);
const mergeview = createMergeView(app);
const filesview = createFilesView(app, { onSelection: () => filepanel.update() });
const filepanel = createFilePanel(app);
// 通知区拖拽宽度保存（#22 B1）
bindNotifyWidthSave(app.saveNotifyWidth);

const mainEl = el('div', 'gg-main');
const workWrap = el('div', 'gg-work-wrap hidden');
workWrap.append(workview.el, commitBar.el);
const filesWrap = el('div', 'gg-files-wrap hidden');
filesWrap.append(filesview.el, filesview.splitter, filepanel.el);
mainEl.append(list.el, detail.el, workWrap, filesWrap);
const bodyEl = el('div', 'gg-body');
// 侧栏折叠后的左缘展开把手（side-off 时显示，点击恢复侧栏）
const sideEdge = el('button', 'gg-side-edge hidden');
sideEdge.title = '';
sideEdge.addEventListener('click', () => app.toggleSide());
// 侧栏右缘拖拽调宽（用户反馈：宽度固定 220px 不可调）——宽 170–460 钳制，globalState 跨会话记忆
const clampSideW = (w: number): number => Math.max(170, Math.min(460, w));
function applySideWidth(w: number): void {
  S.sideWidth = clampSideW(w);
  bodyEl.style.setProperty('--gg-side-w', `${S.sideWidth}px`);
}
const sideResizer = el('div', 'gg-side-resizer');
sideResizer.title = '';
sideResizer.addEventListener('mousedown', e => {
  e.preventDefault();
  const startX = e.clientX;
  const startW = sidebar.el.getBoundingClientRect().width;
  bodyEl.classList.add('side-resizing');
  const move = (ev: MouseEvent) => applySideWidth(Math.round(startW + ev.clientX - startX));
  const up = (ev: MouseEvent) => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    bodyEl.classList.remove('side-resizing');
    app.saveSideWidth(clampSideW(Math.round(startW + ev.clientX - startX)));
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
});
bodyEl.append(sidebar.el, sideResizer, sideEdge, mainEl);
const host = document.getElementById('app');
if (host) {
  host.append(toolbar.el, opstatus.el, bodyEl, mergeview.el);
} else {
  document.body.append(toolbar.el, opstatus.el, bodyEl, mergeview.el);
}

function applyLayout(): void {
  mainEl.classList.toggle('detail-right', S.config.detailPanelPosition === 'right');
  bodyEl.classList.toggle('side-off', S.sideCollapsed);
  sideEdge.classList.toggle('hidden', !S.sideCollapsed);
  sideEdge.title = S.t('sideShow');
  sideResizer.title = S.t('sideResizeTip');
}

/** 视图切换：display 切换不销毁 DOM（草稿/滚动/选中全部保留）；pure 复用提交列表（隐藏图形列） */
function applyView(): void {
  const work = S.view === 'work';
  const files = S.view === 'files';
  bodyEl.classList.toggle('work-mode', work);
  list.el.classList.toggle('hidden', work || files);
  detail.el.classList.toggle('hidden', work || files);
  workWrap.classList.toggle('hidden', !work);
  filesWrap.classList.toggle('hidden', !files);
  filesview.splitter.classList.toggle('hidden', !files);
  if (files && !S.files.items.length && !S.files.lsLoading) app.filesNavigate('');
  list.viewChanged();
  toolbar.update();
}

/** 每仓库只恢复一次草稿；此后由输入侧防抖保存 */
let draftLoadedFor: string | undefined;
function loadDraftOnce(): void {
  if (draftLoadedFor === S.repoId) return;
  draftLoadedFor = S.repoId;
  void rpc('work.loadDraft')
    .then(d => {
      if (d && S.repoId) commitBar.applyDraft(d);
      else commitBar.update();
    })
    .catch(() => undefined);
}

/** AI 模型列表（Copilot 可用时填充下拉） */
function refreshAiModels(): void {
  if (!S.config.aiEnabled) { S.work.aiModels = []; commitBar.update(); return; }
  void rpc('work.aiModels')
    .then(models => { S.work.aiModels = models ?? []; commitBar.update(); })
    .catch(() => undefined);
}

// Esc 停止 AI 生成 / 取消流式诊断（Issue #8）
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (S.work.aiBusy) app.aiCancel();
  diagCancelStreaming();
});
applyLayout();

/** 原生日期选择器等控件跟随 VS Code 明暗主题 */
function applyThemeKind(): void {
  const kind = getComputedStyle(document.body).getPropertyValue('--vscode-theme-kind');
  document.body.style.colorScheme = kind.includes('dark') ? 'dark' : 'light';
}

let restoreSha: string | undefined;   // Webview 重建后恢复选中的提交
/** 在途分页请求锚点：repoId + offset + 发起时的列表尾 sha，三者与当前列表一致才允许拼接 */
let pendingLoad: { repoId: string | undefined; offset: number; anchor: string | undefined } | undefined;
/** 连续空页计数（Issue #5）：带日期窗口时补扫达 SCAN_CAP 会返回空页+hasMore=true（如实续扫），
 *  自动加载在 syncRows 内触发、空列表下条件恒真——连续 ≥2 次空页即熔断，防无限打满扫描块 */
let emptyAppendStreak = 0;
/** 「拉取并推送」链条：pull 完成且无冲突时自动续推（R3/决议 #3 的事前引导侧） */
let pendingPushAfterPull = false;
/** Issue #112：最近一次 pull 的显式 refspec（跨分支源；null=当前分支上游的无参拉取）——
 *  #29 autostash 重拉同源续拉用，避免跨分支被拒重试时退回拉当前上游 */
let lastPullRefspec: { remote: string; branch: string } | null = null;
/** #108：pull 失败（含冲突）后的待裁决窗口——冲突与否在 outputTail 不可靠（CONFLICT 行走
 *  stdout，失败 outputTail 只含 stderr），改由紧随其后的首个 workState 合并态裁决：
 *  merging=true → 挂起链（转 pendingPushAfterResolve + mergePushPaused）；否则作废（绝不自动推） */
let pendingPullVerdict = false;
/** 冲突路径的统一推送确认（Issue #7 方案 E）：冲突出现时置位，完成合并后弹确认条，中止作废 */
let pendingPushAfterResolve = false;
/** #109：落定帧看门狗——pull 落定后宿主必补一帧 settled workState（opResult 之后才算、内容没变也必推）。
 *  万一没等到（请求丢失等），到点作废裁决 / 续推标志，不让它们悬挂到下一次 pull 的落定帧上被误消费；
 *  并明确告诉用户自动续推已取消——「拉取并推送」的意图不能无声无息地丢掉（评审建议） */
let settledWatch: number | undefined;
const SETTLED_WATCHDOG_MS = 60_000;
function armSettledWatchdog(): void {
  if (settledWatch !== undefined) window.clearTimeout(settledWatch);
  settledWatch = window.setTimeout(() => {
    settledWatch = undefined;
    if (pendingPushAfterPull || pendingPullVerdict) toast('warn', S.t('settledFrameLost'));
    pendingPullVerdict = false;
    pendingPushAfterPull = false;
  }, SETTLED_WATCHDOG_MS);
}
function clearSettledWatchdog(): void {
  if (settledWatch === undefined) return;
  window.clearTimeout(settledWatch);
  settledWatch = undefined;
}
/** Issue #115：「检出并拉取推送」的目标分支（非当前分支落后上游时的引导）：检出成功、落定帧确认
 *  HEAD 已是该分支后自动续接既有「拉取并推送」链；检出失败 / 换仓库 / 落定帧的 HEAD 不是它 / 超时 → 作废 */
let pendingChainCheckout: string | undefined;
/** 链条那次检出的 opId（它的 opProgress 到达时记下）与是否已成功——只认它自己的结果、以及它之后的落定帧，
 *  期间别的检出（如队列里更早的一个）的结果不会误作废 / 误续接 */
let chainCheckoutOp: number | undefined;
let chainCheckoutDone = false;
let chainWatch: number | undefined;
const CHAIN_WATCHDOG_MS = 120_000;

/** 作废「检出并拉取推送」（幂等）：检出失败、落定帧的 HEAD 不是目标、换仓库、超时都走这里 */
function abortCheckoutChain(): void {
  pendingChainCheckout = undefined;
  chainCheckoutOp = undefined;
  chainCheckoutDone = false;
  if (chainWatch !== undefined) { window.clearTimeout(chainWatch); chainWatch = undefined; }
}

/**
 * Issue #115：非当前分支的「检出并拉取推送」——先检出该分支，成功后自动走「拉取并推送」
 * （干净 pull 自动续推 / 冲突中止挂起 / 失败作废，全部复用既有链）。续接时机见 repoState 处理器：
 * 只认「检出成功后宿主强制补推的落定帧」（settledOp=checkout）
 */
function checkoutThenPullPush(name: string): void {
  if (netBusy()) { toast('warn', S.t('netOpBusy')); return; }
  if (S.work.state?.mergeActive) { toast('warn', S.t('blockedByMerge')); return; }
  // 批量检出进行中不发起：链条的检出会被计入批次（opResult 按 checkout 种类计数），批次会少检出一项
  if (batchCheckout) { toast('warn', S.t('checkoutBatchBusy')); return; }
  pendingChainCheckout = name;
  chainCheckoutOp = undefined;
  chainCheckoutDone = false;
  if (chainWatch !== undefined) window.clearTimeout(chainWatch);
  // 兜底：请求被拒 / 结果丢失时不让标志一直挂着（留着的话，之后用户自己检出同一分支会被当成链条续接）
  chainWatch = window.setTimeout(abortCheckoutChain, CHAIN_WATCHDOG_MS);
  void rpc('op:checkout', { ref: name }).catch(e => { abortCheckoutChain(); showErr(e); });
}

/**
 * Issue #115：失败通知里的动作只对「通知创建时所在的仓库」生效——error 通知常驻，侧栏切到别的仓库后
 * 点旧通知的「重试 / 拉取并推送 / 检出并拉取推送」不能在当前仓库执行
 */
function guardRepo(repoId: string | undefined, run: () => void): () => void {
  return () => {
    if (S.repoId !== repoId) { toast('warn', S.t('notifyOtherRepo')); return; }
    run();
  };
}

/** 冲突解决乐观态清理（Issue #7）：已不在 conflicts 组的路径解除 ⏳；返回是否有变化 */
function pruneResolving(): boolean {
  const st = S.work.state;
  if (!st || !S.work.resolving.size) return false;
  const paths = new Set(st.conflicts.map(c => c.path));
  let changed = false;
  for (const p of [...S.work.resolving]) {
    if (!paths.has(p)) { S.work.resolving.delete(p); changed = true; }
  }
  return changed;
}

/** 冲突解决慢提示（Issue #7）：点击后 >5s 仍在解决中（排队/执行）给一次琥珀提示（全局 5s 节流） */
let lastResolveHintAt = 0;
function armResolveHint(path: string): void {
  window.setTimeout(() => {
    if (!S.work.resolving.has(path)) return;
    const now = Date.now();
    if (now - lastResolveHintAt < 5000) return;
    lastResolveHintAt = now;
    toast('warn', S.t('resolveSlowHint'));
  }, 5000);
}

/** 当前分支主干段集合（Issue #24 B3）：HEAD 提交沿第一父回溯——图形层对这些分段加粗。
 *  #46 流畅度：按 repo+HEAD sha 缓存——commitsAppend 追加的是更旧提交，主干段不变时跳过 O(n) 重算 */
let trunkCacheKey = '';
/** 日志过滤是否激活（Issue #52）：激活时 computeLanes 走孤儿根语义——过滤剔除中间提交后，
 *  泄漏的期待 lane 会让 laneCount 随匹配数膨胀、图形列宽爆炸挤出其余列 */
function filterActive(): boolean {
  return S.logFilter.authors.length > 0 || !!S.logFilter.since || !!S.logFilter.until || S.logFilter.noMerges;
}

function computeTrunkSegs(): void {
  const head = S.commits.find(c => c.refs.some(r => r.isHead));
  const key = `${S.repoId ?? ''}:${head?.sha ?? ''}`;
  if (key === trunkCacheKey) return;
  trunkCacheKey = key;
  const set = new Set<number>();
  if (head) {
    const bySha = new Map(S.commits.map(c => [c.sha, c]));
    let cur: typeof head | undefined = head;
    const guard = new Set<string>();
    while (cur && !guard.has(cur.sha)) {
      guard.add(cur.sha);
      if (cur.seg !== undefined) set.add(cur.seg);
      cur = cur.parents[0] ? bySha.get(cur.parents[0]) : undefined;
    }
  }
  S.trunkSegs = set;
}

function applyColWidths(w: { graph?: number; msg?: number; author?: number; sha?: number }): void {
  for (const key of ['graph', 'msg', 'author', 'sha'] as const) {
    const v = w[key];
    if (typeof v === 'number' && v >= 40) S.colWidths[key] = Math.round(v);
  }
}

// ---------- 事件处理 ----------

window.addEventListener('message', e => {
  const m = e.data as ExtEvent;
  if (!m || typeof m !== 'object') return;
  if ((m as any).t === 'res') { handleResponse(m as any); return; }
  switch (m.t) {
    case 'ready':
      S.config = m.config;
      S.lang = (m.language === 'en' ? 'en' : 'zh-CN') as Lang;
      S.t = createT(S.lang);
      S.repos = m.repos;
      // v0.14.7：ready 可能先于 git 探测到达（reposPending=true）——外壳先行渲染，
      // 仓库列表由随后的 reposChanged 补发；旧版扩展不带该字段时视为已就绪
      S.reposPending = !!m.reposPending && m.repos.length === 0;
      S.version = m.version ?? '';
      S.detailPct = typeof m.detailPct === 'number' ? m.detailPct : undefined;
      S.projects = m.projects ?? [];
      S.activeProjectIds = m.activeProjectIds ?? [];
      S.workspaceFolders = m.workspaceFolders ?? [];
      if (m.colWidths) applyColWidths(m.colWidths);
      if (m.filesLayout) {
        S.files.paneW = Math.max(280, Math.min(640, Math.round(m.filesLayout.paneW) || 388));
        S.files.cols = Array.isArray(m.filesLayout.cols) ? m.filesLayout.cols.map(n => Math.max(40, Math.round(n))) : undefined;
        filesview.el.style.width = S.files.paneW + 'px';
      }
      if (typeof m.sideCollapsed === 'boolean') S.sideCollapsed = m.sideCollapsed;
      if (Array.isArray(m.branchGroupsCollapsed)) S.branchGroupsCollapsed = new Set(m.branchGroupsCollapsed);
      if (typeof m.notifyWidthSaved === 'number') S.notifyWidthSaved = m.notifyWidthSaved;
      if (typeof m.sideWidth === 'number') applySideWidth(m.sideWidth);   // applySideWidth 定义于装配段之后，事件到达时已存在
      if (typeof m.workFilesW === 'number') workview.applyFilesWidth(m.workFilesW);   // 工作副本列宽跨会话恢复
      restoreSha = m.selectedSha;
      applyThemeKind();
      detail.applyHeightPct();   // 先恢复高度再渲染，避免 220px 默认值闪跳
      list.configChanged();
      toolbar.update();
      sidebar.update();
      detail.update();
      applyLayout();
      applyView();
      refreshAiModels();
      break;
    case 'reposChanged':
      // 仓库扫描完成（v0.14.7）：更新仓库列表并解除扫描态；空列表 → 主区显示无仓库引导
      S.repos = m.repos;
      S.reposPending = false;
      toolbar.update();
      sidebar.update();
      list.refresh();
      break;
    case 'repoState': {
      const st = m.state;
      S.reposPending = false;   // 首个仓库状态到达 ⇒ 启动加载态结束（兜底，正常已由 reposChanged 解除）
      const repoChanged = st.repoId !== S.repoId;
      // #64：同仓库 HEAD 变化（切分支/提交/重置/pull 等）→ 文件页需跟随当前分支（宿主已失效目录缓存并重推）
      const headChanged = !repoChanged && !!S.state && S.state.head.sha !== st.head.sha;
      if (repoChanged) {
        S.repoId = st.repoId;
        S.selectedSha = undefined;
        S.detail = undefined;
        S.diff = undefined;
        S.selectedFile = undefined;
        // 换仓库：拉取/推送链条标志一并作废（审查 P1-2：否则 A 库的挂起推送意图会在 B 库误弹确认条/误推）
        pendingPushAfterPull = false;
        pendingPullVerdict = false;
        pendingPushAfterResolve = false;
        abortCheckoutChain();
        commitBar.dismissPushq();   // 推送询问 / 冲突解决后的确认条属于原仓库的推送意图（#7）
        // 工作副本：换仓库 → 选中/diff 失效，草稿待重载
        S.work.state = undefined;
        S.work.selectedPath = undefined;
        S.work.diff = undefined;
        S.work.resolving.clear();
        draftLoadedFor = undefined;
        // 文件页：换仓库 → 目录/选中/历史全部复位
        filesview.reset();
        filepanel.reset();
      } else if (S.selectedSha && !st.commits.some(c => c.sha === S.selectedSha)) {
        S.selectedSha = undefined;
        S.detail = undefined;
        S.diff = undefined;
        S.selectedFile = undefined;
      }
      S.state = st;
      commitBar.syncHead(st.head.sha);   // #7：冲突解决后的确认条还挂着而 HEAD 已变（切分支 / 重置）→ 收起
      // Issue #115：「检出并拉取推送」的续接只认「检出成功后宿主强制补推的落定帧」（settledOp=checkout，
      // 快照在检出完成后才开始算）。检出期间 watcher 触发的刷新可能读到旧 HEAD、又在 opResult 之后才到——
      // 按到达顺序或 activeOps 判断都会被这种旧快照误导（提前作废 / 误续接）。落定帧的 HEAD 是目标分支才续接；
      // 是别的分支（期间另有检出）则作废。检出失败在 opResult 处作废，另有超时兜底
      if (pendingChainCheckout !== undefined && chainCheckoutDone && m.settledOp === 'checkout' && !repoChanged) {
        const want = pendingChainCheckout;
        abortCheckoutChain();
        if (!st.head.detached && st.head.branch === want) {
          pendingPushAfterPull = true;
          app.runPull();
        }
      }
      S.commits = st.commits;
      // 先同步 logFilter 再算 lanes：本次快照就是按 st.logFilter 产出的（Issue #52 孤儿根
      // 语义依赖过滤态判定，若读旧值首个过滤事件仍走全量语义 → lane 泄漏列宽爆炸）
      if (st.logFilter) S.logFilter = st.logFilter;
      S.graph = computeLanes(st.commits, filterActive());
      computeTrunkSegs();
      if (!repoChanged) commitBar.checkAmendBase();   // B5：amend 期间 HEAD 前进 → 自动退出修订
      emptyAppendStreak = 0;   // 列表整体重建：空页熔断计数随新快照复位
      S.listCapped = false;    // #11：新快照重置熔断态（真扫尽与否由宿主 hasMore 表达）
      // 列表已整体重建：作废在途分页请求（其页属旧快照，拼接必错位）
      pendingLoad = undefined;
      if (repoChanged) list.reset(); else list.refresh();
      // #64：文件页跟随 HEAD——列表按当前分支重载（浏览目录缺失时逐级回退），选中项历史重拉
      if (headChanged) {
        if (S.files.visited) app.filesNavigate(S.files.cwd, { fallback: true });
        if (S.files.histFor) app.filesSelect(S.files.histFor, S.files.histIsDir);
      }
      sidebar.update();
      toolbar.update();
      commitBar.autoHidePushq();   // 已无待推送（如从其他入口推送完成）→ 推送询问条让位
      toolbar.syncFilterInputs(S.logFilter);
      // 详情面板远端状态随刷新同步（v0.40，Issue #123）：按详情自己的提交在列表里找最新 pushed 标志——
      // 否则推送/拉取后列表已更新，已打开的详情仍停在旧的「未推送」（v0.39 遗留）。用详情的 sha 而非
      // S.selectedSha 比对：详情请求在途或失败时两者指向不同提交，按选中项会把别的提交的状态写进来
      const openDetail = S.detail;
      if (openDetail) {
        const cur = st.commits.find(c => c.sha === openDetail.sha);
        if (cur && cur.pushed !== undefined && cur.pushed !== openDetail.pushed) openDetail.pushed = cur.pushed;
      }
      detail.update();
      // 刷新后选中仍在但详情缺失（如请求曾被刷新打断）：自动补拉
      if (S.selectedSha && !S.detailLoading && S.detail?.sha !== S.selectedSha) {
        app.selectCommit(S.selectedSha);
      } else if (restoreSha && S.commits.some(c => c.sha === restoreSha)) {
        // Webview 重建后的选中恢复
        const sha = restoreSha;
        restoreSha = undefined;
        app.selectCommit(sha);
      } else if (restoreSha) {
        restoreSha = undefined;
      }
      break;
    }
    case 'commitsAppend': {
      if (m.repoId !== S.repoId) { list.refresh(); break; }
      // 锚点校验：offset/计数/尾 sha 均未变 ⇒ 列表自请求发起以来未被 repoState 重置，
      // 本页与列表同属一个 refs 快照，可安全拼接；失配则丢弃（错位拼接会产生缺口/重复），
      // 复位加载状态后滚动到底会以新 offset 自动重发
      const anchored = !!pendingLoad
        && pendingLoad.repoId === m.repoId
        && pendingLoad.offset === m.offset
        && pendingLoad.offset === S.commits.length
        && pendingLoad.anchor === S.commits[S.commits.length - 1]?.sha;
      pendingLoad = undefined;
      if (anchored) {
        if (m.commits.length) {
          emptyAppendStreak = 0;
          S.commits.push(...m.commits);
          S.graph = computeLanes(S.commits, filterActive());
          computeTrunkSegs();
        } else {
          emptyAppendStreak++;
        }
        if (S.state) {
          // 空页语义（Issue #5）：真扫尽时宿主 hasMore 本为 false（与 v0.7.2「空页即末页」等价）；
          // 补扫达 SCAN_CAP 的空页 hasMore=true——首次保留续扫通道，连续第二次空页熔断自动加载
          S.state.hasMore = m.commits.length ? m.hasMore : (emptyAppendStreak >= 2 ? false : m.hasMore);
          S.state.commitsLoaded = S.commits.length;
          // Issue #11：熔断（宿主仍有更多但连续空页）→ 记标志供 footer 显示「继续扫描」入口
          S.listCapped = !m.commits.length && !!m.hasMore && emptyAppendStreak >= 2;
        }
        list.appended();
      } else {
        list.refresh();   // 失配（期间发生过刷新），复位加载状态
      }
      break;
    }
    case 'opProgress':
      S.activeOps.set(m.opId, { kind: m.kind, text: m.text, pct: m.pct, queued: m.queued, position: m.position });
      // Issue #115：「检出并拉取推送」的检出——发起后到达的第一个 checkout opProgress 就是它，记下 opId
      if (pendingChainCheckout !== undefined && chainCheckoutOp === undefined && m.kind === 'checkout') chainCheckoutOp = m.opId;
      opstatus.update();
      toolbar.updateProgress();
      netmodal.onProgress(m);
      break;
    case 'opResult':
      S.activeOps.delete(m.opId);
      opstatus.update();          // 先按剩余队列收起/切换
      netmodal.onResult(m);       // 阻塞弹窗收口（成功闪绿/warn 琥珀/失败即关）
      // #88 批量检出串行推进：单个成功且还有剩余 → 发下一个（模态宽限窗无缝续接）；
      // 失败/取消即停（错误通知流接管，已检出的不回滚）；全部完成清覆盖标题、交 done 闪绿收口
      if (batchCheckout && m.kind === 'checkout') {
        if (!m.ok || ++batchCheckout.idx >= batchCheckout.items.length) {
          batchCheckout = null;
          netmodal.setBatch(undefined);
        } else {
          startBatchCheckout();
        }
      }
      if (m.ok) {
        opstatus.finish(m.kind, m.verify === 'warn', m.message);  // 成功：绿色闪现；校验警示=琥珀（Issue #6 后续）；细化消息优先（#45）
        toolbar.flash(m.kind);    // 按钮短暂闪绿，明确"点击已生效"
      }
      toolbar.updateProgress();
      // Issue #115：「检出并拉取推送」的检出自此只认带标记的落定帧；失败即作废，成功则等落定帧
      if (pendingChainCheckout !== undefined && chainCheckoutOp !== undefined && m.opId === chainCheckoutOp) {
        if (m.ok) chainCheckoutDone = true;
        else abortCheckoutChain();
      }
      if (!m.ok) {
        // Issue #115：失败通知常驻——通知里的动作只对「通知创建时所在的仓库」生效（侧栏切走后不在别的仓库执行）
        const repoId = S.repoId;
        // #45 幽灵推送链防护 + #108 冲突挂起链修复：「拉取并推送」的 pull 落败不清标志，
        // 改挂 pendingPullVerdict 等首个 workState 合并态裁决（冲突→挂起链 / 其余→作废）——
        // 文本判定不可靠：CONFLICT 行走 stdout 而失败 outputTail 只含 stderr。取消是用户显式
        // 放弃（panel 取消分支不发 workState），立即作废
        if (m.kind === 'pull') {
          if (m.cancelled) pendingPushAfterPull = false;
          else pendingPullVerdict = true;
        }
        // 删除本地分支（#39）：失败分诊由 branch.delete 返回值驱动（未合并→二次确认强删），
        // 不走通用错误通知与 AI 自动诊断（删除被拒不是需要 AI 诊断的故障）
        if (m.kind === 'branchDelete') break;
        // #45：取消是用户显式动作——轻量 info 提示即可，不进失败分诊（不诱导重试/不常驻报错）
        if (m.cancelled) {
          notify('info', { title: m.message || S.t('opCancelled') });
        } else if (m.kind === 'push' && m.outputTail && pushNeedsPull(m.outputTail)) {
          // Issue #115：被拒的是非当前分支——下面的「拉取并推送」「以后自动」都作用于当前分支（pull 只拉
          // 检出的分支），不能用；改引导「检出并拉取推送」。切换工作分支会改动工作区，必须显式点击确认，
          // 即使开了 autoPullOnReject 也不自动执行
          // 目标取自该次失败的 opResult（宿主回显）：命令面板、提交后询问条、提交并推送等入口不经过
          // runPush，按 webview 侧「最近一次推送」分诊会把当前分支的被拒误判成别的分支
          const other = pushedOtherBranch(m.push?.branch);
          if (other) {
            notify('error', {
              title: S.t('pushRejectedTitle'),
              body: S.t('pushRejectedOtherText', { name: other }),
              detail: m.outputTail,
              actions: [{ label: S.t('pushCheckoutPullPush'), primary: true, run: guardRepo(repoId, () => checkoutThenPullPush(other)) }],
            });
          } else if (S.config.autoPullOnReject) {
            // #106：已选「以后自动」→ 不弹询问，直接挂续推链自动 pull→push（与手动点按钮的链路语义
            // 完全一致：干净 pull 自动续推 / 冲突中止挂起待解决 / 失败作废）
            pendingPushAfterPull = true;
            app.runPull();
          } else {
            // #104：被拒提示改常驻错误通知 + 直达按钮——原一次性阻塞模态错过（Esc/关闭/切走）
            // 后按钮即失，用户转而手动 Pull，「先拉后推」链条断开需二次手动；error 级通知
            // 常驻不超时且堆叠不被挤，「拉取并推送」按钮随时可点（点后走 #7/#45 既有续推链）
            notify('error', {
              title: S.t('pushRejectedTitle'),
              body: S.t('pushRejectedText'),
              detail: m.outputTail,
              actions: [
                {
                  label: S.t('pushPullAndPush'), primary: true,
                  run: guardRepo(repoId, () => { pendingPushAfterPull = true; app.runPull(); }),
                },
                {
                  // #106：记住选择——写入 gitboard.push.autoPullOnReject（用户级，configChanged 即时
                  // 生效），本次即开始走链；toast 明示已记住与可关闭入口
                  label: S.t('pushAutoAlways'),
                  run: guardRepo(repoId, () => {
                    void rpc('ui:setAutoPullOnReject', { value: true }).catch(showErr);
                    toast('success', S.t('pushAutoRemembered'));
                    pendingPushAfterPull = true;
                    app.runPull();
                  }),
                },
              ],
            });
          }
        } else {
          // Issue #18 S2：操作失败改为常驻错误通知（标题+人话原因+折叠的 git 输出+重试），
          // 不再弹阻塞式确认框平铺 stderr；可重试操作必带「重试」。
          // Issue #8：Copilot 可用且非取消/停滞时附「AI 分析」，一步直达诊断模态
          const actions: { label: string; run(): void; primary?: boolean }[] = [];
          // Issue #29 路径 B：pull 被「本地未提交修改」拒绝 → 贮藏并重试一步完成（--autostash）
          const pullStashable = m.kind === 'pull' && !!m.outputTail && LOCAL_CHANGES_RE.test(m.outputTail);
          if (RETRYABLE_KINDS.has(m.kind)) {
            // Issue #115：重试带该次失败的推送目标（宿主回显），且只在通知所属的仓库执行
            actions.push({ label: S.t('retry'), primary: !pullStashable, run: () => retryOp(m.kind, m.push, repoId) });
          }
          if (pullStashable) {
            actions.push({ label: S.t('retryWithStash'), primary: true, run: retryPullWithStash });
          }
          if (m.outputTail && !m.stalled && S.work.aiModels.length > 0) {
            actions.push({
              label: S.t('diagAction'),
              run: () => startDiagnosis(buildDiagPayload(m), {
                retry: RETRYABLE_KINDS.has(m.kind) ? () => retryOp(m.kind, m.push, repoId) : undefined,
              }),
            });
          }
          notify('error', {
            title: S.t('opFailedTitle', { op: S.t(m.kind) }),
            // 正文优先透出 git 真实错误行（服务端拒绝如大文件 GH001 逐文件一行），泛化文案兜底；
            // 完整输出仍在折叠详情（detail），AI 诊断上下文亦带全量 outputTail
            body: gitErrorHint(m.outputTail ?? '') ?? m.message,
            detail: m.outputTail || undefined,
            actions: actions.length ? actions : undefined,
          });
          // #37 autoFix（默认开）：错误后自动发起诊断（Copilot 可用且非取消/停滞），
          // 省去手动点「AI 分析」；修复执行仍全人审（点一键/确认）。不重入：
          // 已有诊断会话（自动闭环中）时交由 noteFailure 更新上下文
          if (S.config.aiAutoFix && m.outputTail && !m.stalled && S.work.aiModels.length > 0 && !diagActive()) {
            startDiagnosis(buildDiagPayload(m), {
              retry: RETRYABLE_KINDS.has(m.kind) ? () => retryOp(m.kind, m.push, repoId) : undefined,
            });
          }
        }
        // Issue #8：诊断会话存活期间登记最新失败（修复步骤失败后「重新诊断」的上下文）
        if (diagActive()) diagNoteFailure(m);
      } else if (m.message) {
        // 操作后校验警示（Issue #6 后续）：warn 通知；常规成功消息（如"已是最新的"）按纯告知 info 4s
        notify(m.verify === 'warn' ? 'warn' : 'info', { title: m.message });
      }
      // #109：pull 落定——续推 / 裁决标志等宿主必补的 settled 帧；到点没等到就作废，不让标志悬挂
      if (m.kind === 'pull' && (pendingPushAfterPull || pendingPullVerdict)) armSettledWatchdog();
      // Issue #7 乐观态收口：冲突解决 op 落定即解除行内 ⏳——成功走 prune（文件已离开冲突组），
      // 失败按 opResult.paths 精确解除（文件仍在冲突组，prune 删不掉；审查 P1-1：否则行永久禁点）
      if (m.kind === 'resolveConflict' || m.kind === 'resolveDelete') {
        mergeview.resolveSettled();
        let changed = false;
        if (!m.ok) {
          const paths = m.paths?.length ? m.paths : [...S.work.resolving];   // 旧宿主无 paths：整体解除（幂等无害）
          for (const p of paths) changed = S.work.resolving.delete(p) || changed;
        }
        if (pruneResolving() || changed) workview.update();
      }
      // 中止合并：统一推送确认作废（方案 E）
      if (m.kind === 'mergeAbort') pendingPushAfterResolve = false;
      break;
    case 'notify':
      notify(m.level, { title: m.message });
      break;
    case 'projectsChanged':
      S.projects = m.projects;
      S.activeProjectIds = m.activeProjectIds;
      sidebar.update();
      break;
    case 'configChanged':
      S.config = m.config;
      // 语言即时切换：更新翻译函数并重建静态文案（列头/分区标题等，v0.7.1）
      S.lang = (m.language === 'en' ? 'en' : 'zh-CN') as Lang;
      S.t = createT(S.lang);
      applyLayout();
      applyView();
      list.configChanged();
      toolbar.update();
      sidebar.update();
      detail.configChanged();
      workview.update();
      commitBar.update();
      filesview.update();
      filepanel.update();
      refreshAiModels();
      break;
    case 'themeChanged':
      applyThemeKind();
      list.selectionChanged();   // 触发 Canvas 用新主题色重绘
      break;
    // 文件历史页（v0.14）：explorer 右键「查看文件历史」→ 切文件视图并定位选中
    case 'filesReveal': {
      S.view = 'files';
      applyView();
      const p = String(m.path || '');
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      app.filesNavigate(dir, { select: p });
      break;
    }

    // ---------- 工作副本（Commit 功能） ----------
    case 'workState': {
      const prevRepo = S.work.state?.repoId;
      if (m.state.repoId !== S.repoId && m.state.repoId !== prevRepo) break;   // 过期的其他仓库推送
      S.work.state = m.state;
      pruneResolving();   // 已解决/外部解决的路径解除 ⏳（opResult 之外的双保险）
      workview.update();
      toolbar.update();
      commitBar.update();
      commitBar.autoHidePushq();   // 工作区已干净 → 推送询问条让位（干净空态自带推送按钮）
      mergeview.update();
      // R3 引导：出现冲突时自动切到工作副本视图（横幅即在该视图顶部）
      if (m.state.merging && S.view !== 'work') app.setView('work');
      // 「拉取并推送」链条（Issue #7 方案 E）：干净 pull 自动续推（点击时已表达推送意图，决议 #3 不变）；
      // 冲突路径挂起——全部解决 + 完成合并（mergeActive 清零，合并提交已创建）后弹统一推送确认条，
      // 中止合并则作废。推送永远显式确认，对齐 IDEA。
      // #108：pull 失败后的裁决——冲突（merging）保住意图转挂起链，其余落败作废
      // （比 #45 更严：pull 失败后的链条永不直接自动推，自动续推只属于 pull 成功路径）
      // #109：裁决与消费只认「pull 落定帧」（settled：宿主在 pull 的 opResult 之后专门补算、内容没变
      // 也必推的一帧）。其余 workState 不参与裁决：
      //  · pull 仍在途时到达的帧（watcher / 文件保存 / 视图切换触发）——此时消费会撞上网络互斥
      //    （runPush 被 netBusy 挡回，而标志已经清了），真正落定后的那一帧若内容相同又被宿主的
      //    JSON 去重吞掉，链条就断在自动推送前（#106 实机 C 轮的偶发断链）
      //  · 落定前就开始算的旧快照——会把「合并前是干净的」当成「合并后干净」
      if (m.settled) {
        clearSettledWatchdog();
        if (pendingPullVerdict) {
          pendingPullVerdict = false;
          if (!m.state.merging) pendingPushAfterPull = false;
        }
        if (pendingPushAfterPull) {
          if (m.state.merging) {
            pendingPushAfterPull = false;
            pendingPushAfterResolve = true;
            toast('warn', S.t('mergePushPaused'));
          } else if (!m.state.mergeActive) {
            pendingPushAfterPull = false;
            app.runPush({ skipBehindGuard: true });   // #108 跟进：链内续推跳过事前拦截（防陈旧 behind 重复拉取循环）
          } else {
            pendingPushAfterPull = false;   // 没有冲突却仍有合并在进行：不该出现的形态，保守作废
          }
        }
      }
      if (!pendingPushAfterPull && pendingPushAfterResolve && !m.state.merging && !m.state.mergeActive) {
        pendingPushAfterResolve = false;
        commitBar.showPushAfterResolve();
      }
      break;
    }
    case 'showWork':
      app.setView('work');
      commitBar.focusInput();
      break;
    // 检出分支选择器（Issue #24）：命令面板 / 工具栏入口 → 模糊搜索检出
    case 'showCheckout':
      openBranchPicker(app, 'checkout');
      break;
    // 拉取 From 选择器（Issue #112）：命令面板与工具栏 Pull 同入口
    case 'showPullPicker':
      app.openPullPicker();
      break;
    case 'pullSummary':
      showPullSummary(m.entries, m.truncated, m.stat, app, m.history);
      break;
    // Pull 历史回看（Issue #51）：命令面板入口 → 弹窗展示最近数次摘要（默认最新）
    case 'pullSummaryShow':
      if (m.history.length) showPullSummary(m.history[0].entries, m.history[0].truncated, m.history[0].stat, app, m.history);
      break;
    case 'aiChunk':
      commitBar.onAiChunk(m.text);
      break;
    case 'aiDone':
      commitBar.onAiDone(m.model, m.instructions, m.fallback);
      break;
    case 'aiError':
      commitBar.onAiError(m.code, m.message);
      break;
    // AI 错误诊断（Issue #8）：独立事件流，不与提交生成的 aiBusy 状态互串
    case 'diagChunk':
      diagOnChunk(m.text);
      break;
    case 'diagDone':
      diagOnDone(m.model, m.steps);
      break;
    case 'diagError':
      diagOnError(m.code, m.message);
      break;
  }
});

postRaw({ t: 'bootstrap' });
