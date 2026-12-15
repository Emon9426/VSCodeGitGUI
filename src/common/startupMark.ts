/**
 * 启动关键路径阶段时间戳（C3）：仅观测不改功能语义。
 * 统一格式 `[startup] +<相对毫秒>ms <标签> k=v ...`，由宿主侧 sink 输出到 OutputChannel。
 */
export type StartupSink = (line: string) => void;

let sink: StartupSink | undefined;
let epochMs = Date.now();

export function setStartupSink(fn: StartupSink | undefined): void {
  sink = fn;
}

export function resetStartupClock(now = Date.now()): void {
  epochMs = now;
}

/**
 * 激活入口（C3/CR-07）：先绑定输出 sink，再重置时钟并记录 activation 首行。
 * 顺序由本函数保证，避免先打点后注册 sink 导致首行被静默丢弃。
 */
export function beginStartup(attachSink: StartupSink, now = Date.now()): void {
  setStartupSink(attachSink);
  resetStartupClock(now);
  startupMark('activation', undefined, now);
}

export function formatStartupMark(label: string, extra?: Record<string, unknown>, elapsedMs = 0): string {
  const parts = [`[startup] +${Math.max(0, Math.round(elapsedMs))}ms`, label];
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) continue;
      parts.push(`${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }
  return parts.join(' ');
}

export function startupMark(label: string, extra?: Record<string, unknown>, now = Date.now()): void {
  if (!sink) return;
  try {
    sink(formatStartupMark(label, extra, now - epochMs));
  } catch { /* 观测失败不影响业务 */ }
}
