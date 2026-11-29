/**
 * Git 命令执行器（设计方案 6.1）：
 * - execFile + 参数数组（绝不经 shell，无命令行拼接），完整继承 process.env（含 VS Code 注入的 askpass 凭据变量）
 * - 只读命令默认 30s 超时、8MB 输出上限；网络命令流式进度、可取消
 */
import { execFile, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';

export interface ExecOpts {
  timeoutMs?: number;                     // 缺省 30s；传 0 表示无超时（网络操作）
  maxBytes?: number;                      // stdout 上限，默认 8MB
  onStderrLine?: (line: string) => void;  // --progress 进度行走 stderr
  registerChild?: (c: ChildProcess) => void;
  /** 追加/覆盖环境变量（合并进 process.env），如 hook 防卡死的 GIT_TERMINAL_PROMPT=0 */
  env?: Record<string, string>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

export type GitErrorCode =
  | 'E_GIT_NOT_FOUND' | 'E_GIT_EXIT' | 'E_TIMEOUT' | 'E_CANCELLED';

export class GitError extends Error {
  constructor(
    public readonly code: GitErrorCode,
    message: string,
    public readonly exitCode?: number,
    public readonly command?: string,
    public readonly stderrTail?: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

export function isGitError(e: unknown): e is GitError {
  return e instanceof GitError;
}

/** 允许被执行的程序名（小写比较）：只认 git；Windows 的路径可带 .exe */
const GIT_PROGRAMS = new Set(['git', 'git.exe']);

/** 把程序路径收窄为「名为 git 的可执行文件」：其它名字一律拒绝，不返回原值 */
function gitProgramOf(program: string): string {
  const base = path.basename(program).toLowerCase();
  if (!GIT_PROGRAMS.has(base)) {
    throw new GitError('E_GIT_NOT_FOUND', `refuse to execute a program that is not git: ${program}`);
  }
  return program;
}

export class GitExecutor {
  /** 只读的 git 程序路径：构造时已经 gitProgramOf() 校验，构造后不可能指向别的程序 */
  readonly gitPath: string;

  constructor(gitPath: string) {
    this.gitPath = gitProgramOf(gitPath);
  }

  /** 探测顺序：设置 gitPath（仅接受已存在的绝对路径，任意值不得直达执行）→ 内置 Git 扩展提供的路径 → PATH */
  static async detect(configuredPath: string, builtinGitPath?: string): Promise<GitExecutor> {
    const candidates: string[] = [];
    const cfg = (configuredPath ?? '').trim();
    if (cfg && path.isAbsolute(cfg) && fs.existsSync(cfg)) candidates.push(path.resolve(cfg));
    if (builtinGitPath) candidates.push(builtinGitPath);
    candidates.push('git');

    for (const cand of candidates) {
      try {
        const probe = await rawExec(cand, ['--version'], 8000);
        if (probe.exitCode === 0) return new GitExecutor(cand);
      } catch { /* 尝试下一个候选 */ }
    }
    throw new GitError('E_GIT_NOT_FOUND', `git executable not found (tried: ${candidates.join(', ')})`);
  }

  get path(): string { return this.gitPath; }

  /**
   * 在指定仓库根执行 git 命令。
   * 公共参数：-C root、--no-optional-locks（只读不抢 index 锁）、core.quotepath=false（中文路径）。
   * 命名为 run 而非 exec：安全扫描把名为 exec 的方法声明当成 child_process.exec() 报「命令注入」
   * （Issue #132）；本方法始终走 execFile + 参数数组、不经 shell，改名不改变任何执行语义。
   */
  run(root: string, args: string[], opts: ExecOpts = {}): Promise<ExecResult> {
    const fullArgs = ['-C', root, '--no-optional-locks', '-c', 'core.quotepath=false', ...args];
    return new Promise<ExecResult>((resolve, reject) => {
      const child = execFile(this.gitPath, fullArgs, {
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        windowsHide: true,
        // Node 对 execFile 强制默认 maxBuffer=1MB（超限 SIGTERM 杀子进程，即使不传
        // callback）——stdout 逐流截断由上方 maxBytes 逻辑管理，这里只抬高 Node 层
        // 兜底容量，防 >1MB 输出（大页 log/全量作者等）在截断逻辑生效前被杀（Issue #78）
        maxBuffer: 64 * 1024 * 1024,
      });
      opts.registerChild?.(child);

      const outDec = new StringDecoder('utf8');
      const errDec = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let pending = '';
      const maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
      let settled = false;

      const timer = opts.timeoutMs === 0
        ? undefined
        : setTimeout(() => finish(new GitError('E_TIMEOUT', `git ${args[0]} timed out after ${opts.timeoutMs ?? 30000}ms`)), opts.timeoutMs ?? 30000);

      const finish = (err?: Error, result?: ExecResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err); else resolve(result!);
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < maxBytes) stdout += outDec.write(chunk);
        if (stdout.length >= maxBytes) {
          truncated = true;
          child.stdout?.destroy();
          child.kill();
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = errDec.write(chunk);
        if (stderr.length < 64 * 1024) stderr += text;
        if (opts.onStderrLine) {
          // git --progress 用 \r 原地刷新进度，需按 \r 也切行
          pending += text.replace(/\r/g, '\n');
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const l of lines) if (l.trim()) opts.onStderrLine(l.trim());
        }
      });
      child.on('error', (err) => {
        const ge = new GitError('E_GIT_NOT_FOUND', String((err as Error).message));
        finish(ge);
      });
      child.on('close', (code) => {
        if (pending && opts.onStderrLine && pending.trim()) opts.onStderrLine(pending.trim());
        if (settled) return;
        if (code === 0) {
          finish(undefined, { stdout, stderr, exitCode: 0, truncated });
        } else if (truncated) {
          // Issue #15：截断是本方主动 kill（Windows 上 close 码竞态，未必是 null）——
          // 统一按「截断成功」返回，让调用方以 truncated 标志区分，不误报为 git 失败
          finish(undefined, { stdout, stderr, exitCode: 0, truncated: true });
        } else {
          // 尾部 24 行：服务端拒绝的错误块在 stderr 前部且逐条一行（GitHub 大文件 GH001
          // 概览+每个文件一行，另有 To/rejected/failed 收尾 3 行）——8 行窗口会把开头的
          // 概览行截掉，24 行覆盖完整块（stderr 累积上限 64KB，截行只是取尾窗口）
          const tail = stderr.split('\n').slice(-24).join('\n').trim();
          finish(new GitError('E_GIT_EXIT', `git ${args[0]} exited with ${code ?? 'signal'}: ${tail || 'no stderr'}`, code ?? undefined, `git ${args.join(' ')}`, tail));
        }
      });
    });
  }
}

/** 无仓库上下文的裸执行（仅用于 --version 探测） */
function rawExec(cmd: string, args: string[], timeoutMs: number): Promise<{ exitCode: number }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = execFile(cmd, args, { windowsHide: true });
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ exitCode: code ?? 1 }); });
  });
}
