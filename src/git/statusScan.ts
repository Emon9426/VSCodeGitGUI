/**
 * 仓库状态扫描调度与短期缓存（T5/T6）。
 *
 * 树侧角标扫描与面板 buildState 共享一份短期 status 结果：
 * - 面板在 statusFullOf 成功后 recordStatus；树扫描先读缓存，命中即省一次 git spawn。
 * - 调度器负责 in-flight 去重、每仓 TTL 与受限并发，避免多仓同时打满磁盘/CPU。
 */
export interface StatusSummary {
  branch?: string;
  detached: boolean;
  dirtyCount: number;
}

/** C2：粗扫（-unormal）结果含折叠的未跟踪目录条目（尾斜杠）时，需精确 -uall 扫描补齐逐文件口径。 */
export function hasCollapsedUntrackedDir(entries: readonly { untracked?: boolean; path: string }[]): boolean {
  return entries.some(e => e.untracked === true && e.path.endsWith('/'));
}

/** C2：单仓扫描超时预算（避免超大仓库无限占用调度槽位）。 */
export function withTimeout<T>(p: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`status scan timeout after ${timeoutMs}ms: ${label}`)), timeoutMs);
    p.then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

/** 缓存键：统一分隔符、去尾斜杠；Windows 盘符路径大小写不敏感。 */
function keyOf(root: string): string {
  const norm = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm;
}

const statusCache = new Map<string, { info: StatusSummary; at: number }>();

export function recordStatus(root: string, info: StatusSummary, now = Date.now()): void {
  statusCache.set(keyOf(root), { info, at: now });
}

export function readStatus(root: string, ttlMs: number, now = Date.now()): StatusSummary | undefined {
  const key = keyOf(root);
  const entry = statusCache.get(key);
  if (!entry) return undefined;
  if (now - entry.at > ttlMs) {
    statusCache.delete(key);
    return undefined;
  }
  return entry.info;
}

export function invalidateStatus(root?: string): void {
  if (root === undefined) statusCache.clear();
  else statusCache.delete(keyOf(root));
}

/**
 * 同仓 `git status` 原始输出单飞（T6）：面板 buildState 与树侧角标扫描若同时要状态，
 * 共用同一 git 进程，避免大仓库启动期重复跑最重的 status。失败不缓存。
 */
const rawInflight = new Map<string, Promise<string>>();

export function sharedStatusRun(root: string, run: () => Promise<string>): Promise<string> {
  const key = keyOf(root);
  const existing = rawInflight.get(key);
  if (existing) return existing;
  const p = run().finally(() => { rawInflight.delete(key); });
  rawInflight.set(key, p);
  return p;
}

export class StatusScanScheduler {
  private readonly inflight = new Map<string, Promise<StatusSummary>>();

  constructor(
    private readonly scan: (root: string) => Promise<StatusSummary>,
    private readonly opts: { concurrency?: number; ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private ttlMs(): number {
    return this.opts.ttlMs ?? 3000;
  }

  private timeoutMs(): number {
    return this.opts.timeoutMs ?? 0;
  }

  /** 单仓扫描：TTL 内直接命中共享缓存；同仓并发合并为一次；超过预算超时拒绝并释放 in-flight。 */
  scanRepo(root: string, force = false): Promise<StatusSummary> {
    if (!force) {
      const hit = readStatus(root, this.ttlMs(), this.now());
      if (hit) return Promise.resolve(hit);
    }
    const key = keyOf(root);
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const limited = withTimeout(this.scan(root), this.timeoutMs(), root);
    const p = limited.then(
      info => {
        recordStatus(root, info, this.now());
        this.inflight.delete(key);
        return info;
      },
      err => {
        this.inflight.delete(key);
        throw err;
      },
    );
    this.inflight.set(key, p);
    return p;
  }

  /**
   * 批量扫描（受限并发）：每仓完成即回调；重复根去重；单仓失败静默跳过，
   * 不影响其他仓库，也不以缓存伪造结果。
   */
  async scanMany(
    roots: string[],
    onResult: (root: string, info: StatusSummary) => void,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const root of roots) {
      const key = keyOf(root);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(root);
    }
    const limit = Math.max(1, Math.min(this.opts.concurrency ?? 3, unique.length || 1));
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor++;
        if (index >= unique.length) return;
        const root = unique[index];
        try {
          const info = await this.scanRepo(root, opts.force ?? false);
          onResult(root, info);
        } catch { /* 单仓失败：保持该仓原有显示，下次事件再刷新 */ }
      }
    };
    await Promise.all(Array.from({ length: limit }, worker));
  }
}
