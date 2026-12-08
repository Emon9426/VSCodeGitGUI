/**
 * 操作执行器（设计方案 6.4 / 6.5）：
 * 每仓库写操作串行队列、进度流式转发、可取消。
 */
import type { ChildProcess } from 'child_process';
import { GitError, type ExecOpts, type ExecResult, type GitExecutor } from '../git/executor';

export type ResetMode = 'soft' | 'mixed' | 'hard';
export type PullStrategy = 'merge' | 'rebase' | 'ff-only';

export interface OpSpec {
  kind: 'fetch' | 'pull' | 'push' | 'reset' | 'checkout'
  | 'stage' | 'unstage' | 'discard' | 'discardClean' | 'commit'
  | 'resolveConflict' | 'commitNoEdit'
  | 'mergeAbort' | 'mergeContinue' | 'resolveDelete'
  | 'tagCreate' | 'tagDelete' | 'tagDeleteRemote' | 'tagPush'
  | 'branchDelete'
  | 'moveFolder' | 'renamePath' | 'deletePaths';   // 文件页操作（v0.14）
  /** 依 kind 不同 */
  all?: boolean;               // fetch
  /** fetch / push；pull 仅跨分支拉取显式 refspec 时使用（Issue #112：远端名，本地源为 "."）。
   *  缺省 pull 不传 refspec——按分支级配置 branch.<name>.remote/merge 解析（Issue #6 F1） */
  remote?: string;
  branch?: string;             // push；pull 跨分支拉取的源分支短名（Issue #112）
  prune?: boolean;             // fetch
  strategy?: PullStrategy;     // pull
  autostash?: boolean;         // pull
  setUpstream?: boolean;       // push
  forceWithLease?: boolean;    // push：--force-with-lease（Issue #8 修复方案 confirm 级）
  sha?: string;                // reset / checkout(detached) / tagCreate
  mode?: ResetMode;            // reset
  ref?: string;                // checkout / checkout newBranch 的起点（缺省 HEAD）
  detached?: boolean;          // checkout
  trackFrom?: { name: string; remoteBranch: string };  // checkout 远程分支为本地
  /** checkout -b：基于 ref（缺省 HEAD）新建分支并检出（Issue #24 检出选择器新建分支） */
  newBranch?: string;
  paths?: string[];            // stage / unstage / discard / discardClean / resolveConflict
  messageFile?: string;        // commit：-F 临时文件（调用方负责创建与清理）
  amend?: boolean;             // commit：修订上次提交
  ours?: boolean;              // resolveConflict：true=保留本地版本
  rebase?: boolean;            // mergeAbort/mergeContinue：rebase 变体（否则按 merge）
  name?: string;               // tag*：标签名 / renamePath：新文件名 / branchDelete：分支名
  force?: boolean;             // branchDelete：true=-D 强删（-d 被拒后经二次确认）
  message?: string;            // tagCreate：附注信息（非空=附注标签）
  srcs?: string[];             // moveFolder：多选源路径（批量 git mv）
  dst?: string;                // moveFolder：目标目录
  path?: string;               // renamePath：原路径
}

export interface OpOutcome {
  ok: boolean;
  message?: string;
  outputTail?: string;
  /** 成功时的 stdout 尾部行（pull 的 "Already up to date." 等结果判定用） */
  stdoutTail?: string;
  /** 网络操作长时间无输出被看门狗中断（F2：panel 据此映射"网络停滞"文案） */
  stalled?: boolean;
  /** 失败时最后执行的 git 命令行（Issue #8：AI 诊断上下文；取消/停滞路径无值） */
  command?: string;
  /** 失败时的 git 退出码（Issue #8：AI 诊断上下文） */
  exitCode?: number;
  /** 成功但 stdout 超上限被截断（Issue #15）：仓库状态无损，但 stdoutTail 可能缺失结果判定依据 */
  outputTruncated?: boolean;
}

const PCT_RE = /(\d+)%/;

/** 网络操作集合（Issue #7 双队列）：fetch/pull/push 及远端标签操作走网络道，其余走本地道 */
const NET_KINDS = new Set<OpSpec['kind']>(['fetch', 'pull', 'push', 'tagPush', 'tagDeleteRemote']);

export class OpRunner {
  /** 本地道：stage/unstage/discard/resolveConflict/commit 等秒级操作，串行保证 git 写安全 */
  private readonly localQueues = new Map<string, Promise<void>>();
  /** 网络道：fetch/pull/push 等长耗时操作，挂起时不再堵住本地道（Issue #7 根因） */
  private readonly netQueues = new Map<string, Promise<void>>();
  /** 各道排队深度（root\0lane → 未完成 op 数）：onQueued 位次与 laneBusy 的数据源 */
  private readonly laneDepth = new Map<string, number>();
  private readonly children = new Map<number, ChildProcess>();
  private readonly cancelled = new Set<number>();

  constructor(
    private readonly exec: GitExecutor,
    /** 队列空隙时的回调（用于 UI 释放"进行中"状态） */
    private readonly onIdle?: () => void,
    /** 网络操作无输出空闲超时（秒，0=关闭；F2 看门狗——每次执行实时读取以热更新配置） */
    private readonly netStallSeconds?: () => number,
  ) {}

  cancel(opId: number): void {
    this.cancelled.add(opId);
    this.terminate(opId);
  }

  /**
   * 结束 op 的子进程（#146）：git 的网络辅助进程（git-remote-https 等）继承了父进程的 stdio 句柄。
   * 只 kill 父进程时它们还握着管道，Node 的 'close' 要等它们退出才触发——卡在连接里时最长等到自身
   * 超时（HTTP 60 秒低速中断），期间操作不落定、网络模态挂着、网络道队列被占，「取消」看起来没反应。
   * 杀掉父进程后立即断开本端三个管道，'close' 随即触发，操作按取消 / 停滞落定。
   * 孤儿辅助进程随后自行超时退出：它不持仓库锁，父进程已死也走不到更新引用那一步
   * （独立实验：仅 kill 时 close 事件 12 秒内不触发；kill 并断开管道后 5 毫秒触发）
   */
  private terminate(opId: number): void {
    const child = this.children.get(opId);
    if (!child) return;
    child.kill();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }

  /** 该道是否有执行中/排队中的 op（对外查询队列状态；#41 起网络操作仅用户显式触发） */
  laneBusy(root: string, lane: 'net' | 'local'): boolean {
    const q = lane === 'net' ? this.netQueues : this.localQueues;
    return q.has(root);
  }

  /** 串行入队并执行；onProgress 收到本地化文本与可选百分比；
   *  onQueued(position) 入队即回调（同道同仓库前方排队数，0=立即执行）；
   *  onStart 轮到执行时回调（UI 从「排队中」切回执行态）。 */
  async run(
    root: string,
    spec: OpSpec,
    opId: number,
    onProgress: (text: string, pct?: number) => void,
    buildDone: (ok: boolean) => string,
    onQueued?: (position: number) => void,
    onStart?: () => void,
  ): Promise<OpOutcome> {
    const lane: 'net' | 'local' = NET_KINDS.has(spec.kind) ? 'net' : 'local';
    const queue = lane === 'net' ? this.netQueues : this.localQueues;
    const dkey = root + '\u0000' + lane;
    const ahead = this.laneDepth.get(dkey) ?? 0;
    onQueued?.(ahead);
    const prev = queue.get(root) ?? Promise.resolve();
    this.laneDepth.set(dkey, ahead + 1);
    const task = prev.catch(() => undefined).then(() => onStart?.()).then(() => this.execute(root, spec, opId, onProgress, buildDone));
    let release: () => void;
    const gate = new Promise<void>(r => { release = r; });
    queue.set(root, gate as Promise<void>);
    const result = await task;
    release!();
    const rest = (this.laneDepth.get(dkey) ?? 1) - 1;
    if (rest > 0) this.laneDepth.set(dkey, rest); else this.laneDepth.delete(dkey);
    if (queue.get(root) === gate) queue.delete(root);
    if (this.children.get(opId)) this.children.delete(opId);
    this.onIdle?.();
    return result;
  }

  private async execute(
    root: string,
    spec: OpSpec,
    opId: number,
    onProgress: (text: string, pct?: number) => void,
    buildDone: (ok: boolean) => string,
  ): Promise<OpOutcome> {
    // F4（Issue #6）：排队期间被取消的 op 轮到时不再执行（旧版只打标记，git 命令照样跑完）
    if (this.cancelled.delete(opId)) return { ok: false, message: 'cancelled' };
    const cmds = buildArgs(spec);
    let lastLine = '';
    // 网络/提交（hooks 可能耗时）不设超时；stage/discard 类秒级操作用默认 30s
    const noTimeout = spec.kind === 'fetch' || spec.kind === 'pull' || spec.kind === 'push'
      || spec.kind === 'commit' || spec.kind === 'commitNoEdit' || spec.kind === 'mergeContinue'
      || spec.kind === 'tagPush' || spec.kind === 'tagDeleteRemote';
    // commit/continue 类可能触发 hooks 与编辑器：禁止交互式提示防挂死（提示失败改走终端）
    const env = spec.kind === 'commit' || spec.kind === 'commitNoEdit' || spec.kind === 'mergeContinue'
      ? { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' } : undefined;
    // F2（Issue #6）：网络操作无输出空闲看门狗——--progress 进度行走 stderr，连接停滞（TCP 连上
    // 但数据不动）时进度行停更，超阈值即 kill 快速失败；HTTP(S) 另有 buildArgs 的 http.lowSpeed*
    // 兜底，此处额外覆盖 SSH 等协议与连接建立阶段。pull 的本地 merge/checkout 阶段也无 stderr，
    // 故阈值须宽松（默认 180s，gitboard.netStallTimeout 可调，0=关闭）
    const netKind = spec.kind === 'fetch' || spec.kind === 'pull' || spec.kind === 'push'
      || spec.kind === 'tagPush' || spec.kind === 'tagDeleteRemote';
    const stallMs = netKind && this.netStallSeconds ? Math.max(0, this.netStallSeconds()) * 1000 : 0;
    let lastTick = Date.now();
    let stalled = false;
    let watchdog: NodeJS.Timeout | undefined;
    try {
      if (stallMs > 0) {
        watchdog = setInterval(() => {
          if (Date.now() - lastTick >= stallMs) {
            stalled = true;
            this.terminate(opId);   // #146：同样要断开管道，否则「快速失败」要等辅助子进程自己超时
          }
        }, Math.min(1000, stallMs));
      }
      let r;
      for (const args of cmds) {
        r = await this.execWithLockRetry(root, args, {
          timeoutMs: noTimeout ? 0 : undefined,
          // Issue #15：网络道放宽 16MB——巨大 merge 的 diffstat 可超 4MB，截断会丢 stdout 尾部
          // （pull 的 "Already up to date." 等结果判定依据恰在末尾）；本地道维持 4MB
          maxBytes: netKind ? 16 * 1024 * 1024 : 4 * 1024 * 1024,
          env,
          registerChild: (c) => {
            this.children.set(opId, c);
            // Issue #29 路径 B：看门狗喂狗源补 stdout——pull 的本地 merge/checkout 阶段
            // （"Updating xxx..yyy" 与文件清单）只写 stdout，stderr 静默；不喂狗时超大
            // 变更集检出超阈值会被误杀成「fetch 已完成、merge 未执行」的半完成态
            if (stallMs > 0) c.stdout?.on('data', () => { lastTick = Date.now(); });
          },
          onStderrLine: (line) => {
            lastTick = Date.now();   // F2：进度行到达即视为活跃（含与上行重复被下方去重的场景）
            const cleaned = line.replace(/[\r ]+$/, '');
            if (!cleaned || cleaned === lastLine) return;
            lastLine = cleaned;
            const m = PCT_RE.exec(cleaned);
            onProgress(cleaned, m ? Number(m[1]) : undefined);
          },
        });
      }
      const warn = r!.stderr
        .split('\n').map(s => s.trim()).filter(Boolean)
        .filter(l => !l.startsWith('remote:')).slice(0, 3).join(' ');
      const stdoutTail = r!.stdout.split('\n').map(s => s.trim()).filter(Boolean).slice(-6).join('\n');
      // Issue #15：截断成功可区分——仓库状态无损但输出不完整，调用方（panel）可附提示
      return { ok: true, message: buildDone(true) + (warn ? ` — ${warn}` : ''), stdoutTail, outputTruncated: r!.truncated || undefined };
    } catch (e) {
      if (this.cancelled.delete(opId) || (e instanceof GitError && e.code === 'E_TIMEOUT')) {
        return { ok: false, message: 'cancelled' };
      }
      if (stalled) {
        return { ok: false, stalled: true, message: buildDone(false), outputTail: 'network stalled: no-output watchdog fired' };
      }
      const tail = e instanceof GitError ? e.stderrTail : String(e);
      return {
        ok: false, message: buildDone(false), outputTail: tail,
        command: e instanceof GitError ? e.command : undefined,
        exitCode: e instanceof GitError ? e.exitCode : undefined,
      };
    } finally {
      if (watchdog) clearInterval(watchdog);
    }
  }

  /** 单命令执行 + index.lock 撞锁重试（Issue #7 双队列；#33 C1 窗口加大）：
   *  本地道与网络道 pull 的本地阶段并行时 git 的 index 锁可能瞬时冲突——大变更集
   *  merge/checkout 持锁可达数秒，退避 1600ms 覆盖常规持锁（命令序列粒度：前序命令不重跑），仍失败原样抛出 */
  private async execWithLockRetry(root: string, args: string[], opts: ExecOpts): Promise<ExecResult> {
    try {
      return await this.exec.run(root, args, opts);
    } catch (e) {
      if (e instanceof GitError && e.code === 'E_GIT_EXIT' && (e.stderrTail ?? '').includes('index.lock')) {
        await new Promise(r => setTimeout(r, 1600));
        return await this.exec.run(root, args, opts);
      }
      throw e;
    }
  }
}
/** 网络命令的 git 层低速中断（F2/Issue #6）：持续低于 1KB/s 即中断——用户显式操作 60s
 *  （HTTP(S) 生效，SSH 等协议由 runner 无输出看门狗兜底）；#41 起网络操作仅用户显式触发 */
const LOW_SPEED_USER = ['-c', 'http.lowSpeedLimit=1024', '-c', 'http.lowSpeedTime=60'];

export function buildArgs(spec: OpSpec): string[][] {
  switch (spec.kind) {
    case 'fetch': {
      // 用户显式获取（#41 起无后台 autoFetch）：git 层低速中断（持续 60s <1KB/s 视为挂起）
      const args = ['fetch', '--progress'];
      args.unshift(...LOW_SPEED_USER);
      if (spec.all) args.push('--all');
      if (spec.prune) args.push('--prune');
      if (!spec.all && spec.remote) args.push(spec.remote);
      return [args];
    }
    case 'pull': {
      // F1（Issue #6）：默认不传 remote/branch——按分支级配置 branch.<name>.remote/merge 解析（原生
      // git 语义）。此前把"本地分支名"当远端分支参数显式传入，本地名≠上游名时（默认分支改名后
      // branch -u origin/main master 等）会去拉同名的远端旧分支，git 输出 "Already up to date."
      // 假成功（退出码 0）而对方新提交永远拉不进来
      // Issue #112 跨分支拉取：UI 显式传入 remote+branch 时附加 refspec——远端行
      // `git pull <remote> <branch>`（fetch+merge）；本地行 remote="."（等价 merge 本地 ref，
      // 与 pull 同机制，策略/autostash/冲突链全复用），仍不触碰 #6 默认语义
      const args = [...LOW_SPEED_USER, 'pull', '--progress'];
      if (spec.strategy === 'rebase') args.push('--rebase');
      else if (spec.strategy === 'ff-only') args.push('--ff-only');
      if (spec.autostash) args.push('--autostash');
      if (spec.remote && spec.branch) args.push(spec.remote, spec.branch);
      return [args];
    }
    case 'push': {
      const args = [...LOW_SPEED_USER, 'push', '--progress'];
      if (spec.setUpstream) args.push('-u');
      if (spec.forceWithLease) args.push('--force-with-lease');
      args.push(spec.remote ?? 'origin', spec.branch ?? 'HEAD');
      return [args];
    }
    case 'reset':
      return [['reset', `--${spec.mode ?? 'mixed'}`, spec.sha ?? 'HEAD']];
    case 'checkout': {
      if (spec.trackFrom) {
        return [['checkout', '-b', spec.trackFrom.name, '--track', spec.trackFrom.remoteBranch]];
      }
      if (spec.newBranch) {
        return [['checkout', '-b', spec.newBranch, ...(spec.ref ? [spec.ref] : [])]];
      }
      const args = ['checkout'];
      if (spec.detached) args.push('--detach');
      args.push(spec.ref ?? spec.sha ?? 'HEAD');
      return [args];
    }
    // ---------- 工作副本（Commit 功能） ----------
    case 'stage':
      return [spec.all ? ['add', '-A'] : ['add', '--', ...(spec.paths ?? [])]];
    case 'unstage':
      return [['restore', '--staged', '--', ...(spec.paths ?? [])]];
    case 'discard':
      return [['restore', '--source=HEAD', '--staged', '--worktree', '--', ...(spec.paths ?? [])]];
    case 'discardClean':
      return [['clean', '-fd', '--', ...(spec.paths ?? [])]];
    case 'commit': {
      const args = ['commit', '--cleanup=strip'];
      if (spec.amend) args.push('--amend');
      if (spec.messageFile) args.push('-F', spec.messageFile);
      return [args];
    }
    // ---------- 冲突解决 / 合并完成 ----------
    case 'resolveConflict': {
      const side = spec.ours ? '--ours' : '--theirs';
      const paths = spec.paths ?? [];
      // 取选定侧版本并暂存；命令序列由 execute 串行执行
      return [
        ['checkout', side, '--', ...paths],
        ['add', '--', ...paths],
      ];
    }
    case 'commitNoEdit':
      // 冲突全部解决后完成合并（沿用 MERGE_MSG 默认信息）
      return [['commit', '--no-edit']];
    // ---------- 合并解决器（v0.10） ----------
    case 'mergeAbort':
      // 中止并还原到合并/变基前（按会话类型分派）
      return [spec.rebase ? ['rebase', '--abort'] : ['merge', '--abort']];
    case 'mergeContinue':
      // rebase/cherry-pick：继续重放（GIT_EDITOR=true 防编辑器挂起，见 execute 的 env）
      return [spec.rebase ? ['rebase', '--continue'] : ['cherry-pick', '--continue']];
    case 'resolveDelete':
      // 一方删除场景的"采纳删除"：从 index 与工作副本移除
      return [['rm', '--', ...(spec.paths ?? [])]];
    // ---------- 标签 ----------
    case 'tagCreate': {
      const name = spec.name ?? '';
      const target = spec.sha ?? 'HEAD';
      return [spec.message
        ? ['tag', '-a', name, '-m', spec.message, target]
        : ['tag', name, target]];
    }
    case 'tagDelete':
      return [['tag', '-d', spec.name ?? '']];
    case 'branchDelete':
      // 仅删本地分支（#39）：-d 安全删除；force=-D 强删（未合并提交将随分支丢弃）。
      // 永不带远端 refspec——远端分支不受任何影响
      return [['branch', spec.force ? '-D' : '-d', spec.name ?? '']];
    case 'tagDeleteRemote':
      return [[...LOW_SPEED_USER, 'push', '--progress', spec.remote ?? 'origin', `:refs/tags/${spec.name ?? ''}`]];
    case 'tagPush':
      return [[...LOW_SPEED_USER, 'push', '--progress', spec.remote ?? 'origin', `refs/tags/${spec.name ?? ''}`]];
    // ---------- 文件页操作（v0.14） ----------
    case 'moveFolder': {
      // 多选批量移动：逐对 git mv（命令序列由 execute 串行执行）
      const dst = spec.dst ?? '.';
      return (spec.srcs ?? []).map(src => ['mv', '--', src, dst]);
    }
    case 'renamePath': {
      // 同目录重命名 = git mv（R100 识别确定性，历史自动跟随）
      const p = spec.path ?? '';
      const i = p.lastIndexOf('/');
      const next = i < 0 ? (spec.name ?? p) : p.slice(0, i + 1) + (spec.name ?? p.slice(i + 1));
      return [['mv', '--', p, next]];
    }
    case 'deletePaths':
      // 已跟踪文件/目录：git rm（进入待提交状态）；未跟踪项由 panel 先行磁盘删除
      return [['rm', '-r', '--', ...(spec.paths ?? [])]];
  }
}
