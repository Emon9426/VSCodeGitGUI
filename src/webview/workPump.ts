/**
 * 串行计算泵：合并去抖 + 必达语义（纯函数，可单测；panel 的 workStateNow 用它排队）。
 *
 * - 进行中的计算被复用：期间到达的请求不另起计算，合并为「结束后再跑一轮」；
 * - `request(true)` 是必达请求：保证在它之后至少有一轮以 force=true 执行——即使它恰好落在
 *   在途计算期间。调用方在 force 轮里绕过「内容没变就不推送」的去重。
 * - 必达请求不因计算出错而丢：该必达的那一轮失败了，或在途那一轮失败时它已经到达，
 *   就留给下一次请求（无论是否必达）先补一轮必达。
 *
 * 背景（Issue #109）：workState 平时「JSON 没变就不推送」，但 pull 落定后 webview 要靠一帧 workState
 * 来裁决续推链（干净 → 自动续推 / 冲突 → 挂起 / 失败 → 作废）。watcher 在 pull 期间抢跑的计算可能
 * 已经把同样的内容推过了，落定后的这一次就会被去重吞掉——裁决点等不到事件，链条断在自动推送前。
 * 所以「pull 落定」这一帧必须必达：调用方用 `request(true)`，并在 force 轮里必推。
 *
 * 排队规则：首轮是否 force 取决于本次请求；在途期间到达的必达请求留给紧随其后的一轮
 * （在途那一轮可能是很久之前就开始算的，不能替它背书）。
 */
export type Pump<T> = (force?: boolean) => Promise<T>;

export function createPump<T>(run: (force: boolean) => Promise<T>): Pump<T> {
  let inFlight: Promise<T> | undefined;
  let again = false;          // 在途期间又有请求到达：结束后再跑一轮
  let forceNext = false;      // 在途期间到达过必达请求：下一轮 force
  let forceCarry = false;     // 上一轮失败时仍未兑现的必达请求：下一次请求先补一轮必达
  return (force = false): Promise<T> => {
    if (inFlight) {
      again = true;
      if (force) forceNext = true;
      return inFlight;
    }
    again = false;
    forceNext = false;
    let forcedRunning = false;   // 正在跑的这一轮是必达轮（跑成功才算兑现）
    const p = (async () => {
      let must = force || forceCarry;
      forceCarry = false;
      for (;;) {
        again = false;
        const forced = must || forceNext;
        forceNext = false;
        must = false;
        forcedRunning = forced;
        const value = await run(forced);
        forcedRunning = false;
        if (!again) return value;
      }
    })();
    const tracked = p.catch(err => {
      // 这一轮失败了：它自己该必达，或者在途期间已有必达请求到达——都不能丢，留给下一次请求补偿
      if (forcedRunning || forceNext) forceCarry = true;
      forcedRunning = false;
      forceNext = false;
      throw err;
    });
    inFlight = tracked.finally(() => { inFlight = undefined; }) as Promise<T>;
    return inFlight;
  };
}
