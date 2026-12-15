/**
 * 启动任务分级调度（C1）：角标扫描路径激活后立即异步启动（≤50ms，不阻塞同步激活栈），
 * 面板预热保持延后（可被命令/视图可见/窗口焦点提前触发），两项各自只执行一次。
 */
export const BADGE_START_DELAY_MS = 1;
export const WARMUP_DEFER_MS = 500;

export interface StartupTasksOptions {
  badgeDelayMs?: number;
  warmupDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  startBadge: () => void;
  startWarmup: () => void;
}

type TimerHandle = ReturnType<typeof setTimeout>;

export class StartupTasks {
  private readonly badgeDelayMs: number;
  private readonly warmupDelayMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly startBadge: () => void;
  private readonly startWarmup: () => void;
  private badgeStarted = false;
  private warmupStarted = false;
  private badgeTimer: unknown;
  private warmupTimer: unknown;

  constructor(opts: StartupTasksOptions) {
    this.badgeDelayMs = opts.badgeDelayMs ?? BADGE_START_DELAY_MS;
    this.warmupDelayMs = opts.warmupDelayMs ?? WARMUP_DEFER_MS;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? (h => clearTimeout(h as TimerHandle));
    this.startBadge = opts.startBadge;
    this.startWarmup = opts.startWarmup;
  }

  schedule(): void {
    if (!this.badgeStarted && this.badgeTimer === undefined) {
      this.badgeTimer = this.setTimer(() => this.triggerBadge(), this.badgeDelayMs);
    }
    if (!this.warmupStarted && this.warmupTimer === undefined) {
      this.warmupTimer = this.setTimer(() => this.triggerWarmup(), this.warmupDelayMs);
    }
  }

  triggerBadge(): void {
    if (this.badgeStarted) return;
    this.badgeStarted = true;
    this.cancelBadgeTimer();
    this.startBadge();
  }

  triggerWarmup(): void {
    if (this.warmupStarted) return;
    this.warmupStarted = true;
    this.cancelWarmupTimer();
    this.startWarmup();
  }

  triggerAll(): void {
    this.triggerBadge();
    this.triggerWarmup();
  }

  dispose(): void {
    this.cancelBadgeTimer();
    this.cancelWarmupTimer();
  }

  private cancelBadgeTimer(): void {
    if (this.badgeTimer !== undefined) {
      this.clearTimer(this.badgeTimer);
      this.badgeTimer = undefined;
    }
  }

  private cancelWarmupTimer(): void {
    if (this.warmupTimer !== undefined) {
      this.clearTimer(this.warmupTimer);
      this.warmupTimer = undefined;
    }
  }
}
