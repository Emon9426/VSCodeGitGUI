/**
 * Issue #7 实机回归：冲突解决全链路（对应 Issue「待实测清单」五项）。
 * 由 test/e2e/gb-e2e-env.js 场景 7 拉起实例后调用（夹具、实例、收尾都归环境脚本）：
 *     node test/e2e/gb-e2e-env.js 7
 *
 * 夹具（gb-e2e-env.js buildV7）：bare origin.git + work + remote-side。
 *   work 停在 merge origin/main 的冲突态：text.md（文本）、logo.png（二进制）、big.js（12000 行）三个文件
 *   两边各改了同一处；chain.txt 两边此时一致。profile 预置 gitboard.push.autoPullOnReject=true。
 *
 *  L1 冲突界面：横幅 + 三个冲突行，每行「合并… / 我的 / 对方的」三个按钮
 *  L2 清单①文本：冲突行点「我的」→ 点击后立即进入乐观态 → 5 秒内解决 → 暂存区是我的版本
 *  L3 清单④二进制：合并器显示「二进制冲突」两张卡片 → 点「我的」→ 暂存区字节 = 我的版本
 *  L4 清单①万行：合并器自动切到 big.js，三栏 + 冲突块工具条渲染 → 行内「我的」解决
 *  L5 完成合并：合并提交创建（MERGE_HEAD 清除、两个父提交）
 *  L6 清单③「拉取并推送」遇冲突：自动暂停并提示、不自动推 → 解决 + 完成合并 → 统一推送确认条 →
 *     点「推送」后远端 = 本地
 *  L7 清单②（Issue 原始根因）：再造一次冲突后，让 Fetch 挂在一个只接受连接不应答的远端上——
 *     网络道挂起期间，冲突行「我的」仍然即时反馈并完成（本地道不被网络道堵塞）；取消这个 Fetch 立即生效（#146）
 *
 * 子进程安全形态与 gb-e2e-env.js 相同：git 调用逐项字面量路径与参数（无 shell、无外部输入）；
 * 页面侧 ws 地址取自本机 DevTools 端点，使用前校验固定前缀；视图按钮按 data-view 锚点定位（#125）。
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { execFileSync } = require('child_process');
const net = require('net');

const PORT = (() => {
  const raw = process.argv[2] || '9254';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return p;   // 数字：命令行原始字符串不进入任何请求地址
})();

let seq = 0;
/** 页面求值：15 秒没有回应按「取不到」处理（帧被重建 / 目标关闭时不能让整轮验证无限等下去） */
const evalRaw = (ws, expr) => new Promise((res) => {
  const id = ++seq;
  const onMsg = raw => { const m = JSON.parse(raw); if (m.id === id) { clearTimeout(timer); ws.off('message', onMsg); res(m.result?.result?.value); } };
  const timer = setTimeout(() => { ws.off('message', onMsg); res(undefined); }, 15000);
  ws.on('message', onMsg);
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, cond, detail) => { results.push({ name, pass: !!cond }); console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' | ' + detail : '')); };
const waitEval = async (E, js, timeout, step = 300) => {
  for (let t = 0; t < timeout; t += step) {
    if (await E(js).catch(() => false)) return true;
    await sleep(step);
  }
  return false;
};
/** 轮询到 git 层条件成立（链路结果的硬校验） */
const waitGit = async (cond, timeout, step = 300) => {
  for (let t = 0; t < timeout; t += step) {
    let ok = false;
    try { ok = !!cond(); } catch { /* 引用还不存在：继续等 */ }
    if (ok) return true;
    await sleep(step);
  }
  return false;
};

// ---------- 夹具 git 探针：execFileSync + 字面量参数数组（仓库路径逐处内联） ----------
const OUT = { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 };
const RUN = { stdio: 'ignore' };
/** 探针不抛：引用 / 合并状态还不存在或命令失败时返回空串 */
const safe = fn => { try { return fn(); } catch { return ''; } };
const workHead = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', 'HEAD'], OUT).trim();
const workMain = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', 'refs/heads/main'], OUT).trim();
const bareMain = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'rev-parse', 'refs/heads/main'], OUT).trim();
const unmerged = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'diff', '--name-only', '--diff-filter=U'], OUT).trim());
const mergeHead = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], OUT).trim());
const headParentCount = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'log', '-1', '--format=%P'], OUT).trim()).split(/\s+/).filter(Boolean).length;
const idxText = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', ':text.md'], OUT).trim());
const oursText = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', ':2:text.md'], OUT).trim());
const idxTextContent = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'show', ':text.md'], OUT));
const idxLogo = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', ':logo.png'], OUT).trim());
const oursLogo = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', ':2:logo.png'], OUT).trim());
const idxBig = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', ':big.js'], OUT).trim());
const oursBig = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', ':2:big.js'], OUT).trim());
const idxChainContent = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'show', ':chain.txt'], OUT));

// ---------- 外部提交（模拟「别人推了、我也提交了」）：全部字面量 ----------
/** 远端 main 被另一个克隆推进一代（改 chain.txt）——第二代：remote-side 就停在远端顶端 */
function remoteAdvance2() {
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'fetch', '-q', 'origin'], RUN);
  require('fs').writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/chain.txt', 'chain REMOTE 2');
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'add', '-A'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'commit', '-q', '-m', 'remote chain 2'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'push', '-q', 'origin', 'main'], RUN);
}
/** 第三代：remote-side 先快进到远端顶端（上一步链路推上去的合并提交） */
function remoteAdvance3() {
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'fetch', '-q', 'origin'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'pull', '-q'], RUN);
  require('fs').writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/chain.txt', 'chain REMOTE 3');
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'add', '-A'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'commit', '-q', '-m', 'remote chain 3'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'push', '-q', 'origin', 'main'], RUN);
}
function localChain2() {
  require('fs').writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/chain.txt', 'chain LOCAL 2');
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', 'chain.txt'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'local chain 2'], RUN);
}
function localChain3() {
  require('fs').writeFileSync('C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work/chain.txt', 'chain LOCAL 3');
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'add', 'chain.txt'], RUN);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'commit', '-q', '-m', 'local chain 3'], RUN);
}

// ---------- 页面侧：面板打开 + webview 帧定位（环境脚本不代开面板：活动栏按钮点两次=收起） ----------
const WRAP = js => `(() => { const d = globalThis.document.querySelector('#active-frame')?.contentDocument; if (!d) return null; const document = d; return (${js}); })()`;

async function connectFrame() {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront();
  let opened = false;
  for (let i = 0; i < 30 && !opened; i++) {
    opened = await page.evaluate(() => {
      const ab = document.getElementById('workbench.parts.activitybar');
      const li = ab && [...ab.querySelectorAll('li.action-item')].find(el => {
        const a = el.querySelector('a');
        return /GitBoard/i.test(a?.getAttribute('aria-label') || a?.title || '');
      });
      if (li) { li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); li.click(); return true; }
      return false;
    }).catch(() => false);
    if (!opened) await sleep(1000);
  }
  if (!opened) throw new Error('GitBoard 面板未能打开');
  const pagePrefix = 'ws://127.0.0.1:' + PORT + '/devtools/page/';   // PORT 已校验为数字
  for (let i = 0; i < 40; i++) {
    const ts = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    for (const t of ts.filter(t => t.type === 'iframe' && t.webSocketDebuggerUrl)) {
      const wsUrl = String(t.webSocketDebuggerUrl || '');
      if (!wsUrl.startsWith(pagePrefix)) continue;   // 只连本机调试端点下的页面帧
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      await new Promise(r => { ws.once('open', r); ws.once('error', r); });
      if (ws.readyState !== 1) continue;
      if (await evalRaw(ws, WRAP(`!!document.querySelector('.gg-side')`)).catch(() => false)) return (js) => evalRaw(ws, WRAP(js));
      ws.close();
    }
    await sleep(500);
  }
  throw new Error('webview 帧未找到');
}

const conflictRow = file => `[...document.querySelectorAll('.gg-work-row.conflict')].find(r => (r.querySelector('.gg-work-fpath')?.title || '') === ${JSON.stringify(file)})`;
const conflictFiles = (E) => E(`[...document.querySelectorAll('.gg-work-row.conflict')].map(r => r.querySelector('.gg-work-fpath')?.title || '')`);
const branchRow = name => `[...document.querySelectorAll('.gg-side-item.branch')].find(r => (r.querySelector('.gg-side-name')?.textContent || '') === ${JSON.stringify(name)})`;
/** 点冲突行上的按钮（labelRe 是正则字面量文本）；返回 'ok' 或原因 */
const clickRowBtn = (E, file, labelRe) => E(`(() => {
  const row = ${conflictRow(file)};
  if (!row) return 'NO_ROW';
  const b = [...row.querySelectorAll('.gg-work-cbtns button')].find(x => ${labelRe}.test((x.textContent || '').trim()));
  if (!b) return 'NO_BTN:' + [...row.querySelectorAll('.gg-work-cbtns button')].map(x => (x.textContent || '').trim()).join('/');
  if (b.disabled) return 'DISABLED';
  b.click();
  return 'ok';
})()`);
/** 冲突行点「我的」并计时：乐观态是点击处理器里同步重渲染的，点完第一次查询就应看到 */
const resolveMine = async (E, file) => {
  const t0 = Date.now();
  const click = await clickRowBtn(E, file, '/^(我的|Mine)$/');
  let optimisticMs = -1;
  if (click === 'ok') {
    const seen = await E(`(() => { const r = ${conflictRow(file)}; return !!r && r.classList.contains('resolving'); })()`);
    if (seen === true) optimisticMs = Date.now() - t0;
  }
  const resolved = await waitEval(E, `!${conflictRow(file)}`, 10000);
  return { click, optimisticMs, resolvedMs: resolved ? Date.now() - t0 : -1, resolved };
};
/** 合并器二进制卡片：按卡片标题选边并点它的主按钮 */
const pickBinarySide = (E, titleRe) => E(`(() => {
  const card = [...document.querySelectorAll('.gg-merge:not(.hidden) .gg-merge-card')].find(c => ${titleRe}.test(c.querySelector('.gg-merge-card-t')?.textContent || ''));
  const btn = card?.querySelector('.gg-btn.primary');
  if (!btn) return 'NO_CARD';
  if (btn.disabled) return 'DISABLED';
  btn.click();
  return 'ok:' + (card.querySelector('.gg-merge-card-t')?.textContent || '');
})()`);
/** 工作区横幅的「完成合并」→ 确认框（确认按钮是 danger 级：gg-btn danger，不是 primary）→ 确认 */
const FINISH_BTN = `[...document.querySelectorAll('.gg-modal-overlay .gg-modal-btns button')].find(x => /完成合并|Finish merge/i.test((x.textContent || '').trim()))`;
const finishMerge = async (E) => {
  if (!(await waitEval(E, `!!document.querySelector('.gg-banner.success:not(.hidden) .gg-btn.tiny.primary')`, 10000))) return 'NO_FINISH_BTN';
  await E(`document.querySelector('.gg-banner.success:not(.hidden) .gg-btn.tiny.primary')?.click()`);
  if (!(await waitEval(E, `!!(${FINISH_BTN})`, 5000))) return 'NO_CONFIRM';
  await E(`(() => { const b = ${FINISH_BTN}; if (b && !b.disabled) b.click(); return !!b; })()`);
  if (!(await waitEval(E, `!document.querySelector('.gg-modal-overlay')`, 8000))) return 'DIALOG_STUCK';
  return 'ok';
};
const PAUSED = `[...document.querySelectorAll('.gg-notif.warn .gg-notif-title')].some(x => /拉取产生冲突|Pull produced conflicts/i.test(x.textContent || ''))`;
const BAR = `(() => [...document.querySelectorAll('.gg-cbar .gg-banner.success:not(.hidden)')].some(x => /冲突已解决并完成合并|Conflicts resolved/i.test(x.textContent || '')))()`;
const clearNotifs = (E) => E(`document.querySelectorAll('.gg-notif').forEach(n => n.remove())`);
const clickBarPush = (E) => E(`(() => { const b = [...document.querySelectorAll('.gg-cbar .gg-banner.success:not(.hidden) .gg-btn.small')].find(x => !x.classList.contains('ghost')); if (!b) return false; b.click(); return true; })()`);

(async () => {
  // ---------------- P0：夹具拓扑 + 当前构建 ----------------
  check('P0 work 处于合并冲突态（MERGE_HEAD 存在）', mergeHead() !== '');
  const un0 = unmerged().split('\n').filter(Boolean).sort().join(',');
  check('P0 三个文件冲突：big.js / logo.png / text.md', un0 === 'big.js,logo.png,text.md', un0);
  const ours = { text: oursText(), logo: oursLogo(), big: oursBig() };
  check('P0 三方暂存区有「我的」版本（:2:）', !!(ours.text && ours.logo && ours.big));

  const E = await connectFrame();
  const liveLen = await E(`document.querySelector('script[nonce]')?.textContent?.length ?? -1`);
  const diskLen = require('fs').readFileSync('D:/01_WorkSpace/01_Project/09_GitGraph/out/webview.js', 'utf8').length;
  check('P0 实例运行的是当前构建', liveLen === diskLen, liveLen + ' vs ' + diskLen);

  // ---------------- L1：冲突界面 ----------------
  check('L1a 冲突态自动切到工作视图', await waitEval(E, `!!document.querySelector('.gg-body.work-mode')`, 15000));
  const banner = await waitEval(E, `/待解决|to resolve/i.test(document.querySelector('.gg-banner.danger:not(.hidden)')?.textContent || '')`, 10000);
  check('L1b 横幅提示 N 个文件待解决', banner, await E(`document.querySelector('.gg-banner.danger:not(.hidden) .gg-banner-t')?.textContent || ''`));
  await waitEval(E, `document.querySelectorAll('.gg-work-row.conflict').length === 3`, 10000);
  const files = await conflictFiles(E);
  check('L1c 三个冲突行渲染', Array.isArray(files) && files.slice().sort().join(',') === 'big.js,logo.png,text.md', JSON.stringify(files));
  check('L1d 每个冲突行有「合并… / 我的 / 对方的」三个按钮', await E(`[...document.querySelectorAll('.gg-work-row.conflict')].every(r => r.querySelectorAll('.gg-work-cbtns button').length === 3)`) === true);

  // ---------------- L2（清单①文本）：冲突行点「我的」----------------
  const r2 = await resolveMine(E, 'text.md');
  check('L2a 冲突行「我的」可点', r2.click === 'ok', String(r2.click));
  check('L2b 点击后立即进入乐观态（行内转 ⏳）', r2.optimisticMs >= 0 && r2.optimisticMs < 1000, r2.optimisticMs + 'ms');
  check('L2c 文本冲突 5 秒内解决', r2.resolved && r2.resolvedMs < 5000, r2.resolvedMs + 'ms');
  check('L2d 暂存区 = 我的版本（内容是本地那一行）', idxText() === ours.text && /LOCAL line2/.test(asText(idxTextContent())), idxText().slice(0, 7) + ' vs ' + ours.text.slice(0, 7));

  // ---------------- L3（清单④二进制）：合并器两张卡片 ----------------
  check('L3a 打开 logo.png 的合并器', await clickRowBtn(E, 'logo.png', '/合并|Merge/') === 'ok');
  const bin = await waitEval(E, `(() => { const t = document.querySelector('.gg-merge:not(.hidden) .gg-merge-special-title')?.textContent || ''; return /二进制冲突|Binary conflict/i.test(t) && document.querySelectorAll('.gg-merge:not(.hidden) .gg-merge-card').length === 2; })()`, 8000);
  /** 失败时的现场：合并器实际渲染了什么、有没有错误弹窗 / 通知 */
  const diag = await E(`(() => { const m = document.querySelector('.gg-merge:not(.hidden)'); return JSON.stringify({ cls: m?.className ?? null, special: !!m?.querySelector('.gg-merge-special'), title: m?.querySelector('.gg-merge-special-title')?.textContent ?? null, cards: m?.querySelectorAll('.gg-merge-card').length ?? 0, cols: m?.querySelectorAll('.gg-merge-col').length ?? 0, text: (m?.textContent || '').replace(/\\s+/g, ' ').slice(0, 200), dialogs: [...document.querySelectorAll('.gg-modal-overlay')].map(d => (d.textContent || '').replace(/\\s+/g, ' ').slice(0, 100)).join('|'), notifs: [...document.querySelectorAll('.gg-notif')].map(d => (d.textContent || '').slice(0, 80)).join('|') }); })()`);
  check('L3b 合并器显示「二进制冲突」+ 两张卡片（我的 / 对方的）', bin, bin ? String(await E(`document.querySelector('.gg-merge:not(.hidden) .gg-merge-special-title')?.textContent || ''`)) : String(diag));
  const pick = bin ? await pickBinarySide(E, '/(Mine|我的)/i') : 'SKIPPED(L3b 失败)';
  check('L3c 点「我的」卡片', String(pick).startsWith('ok'), String(pick));
  check('L3d 二进制冲突解决，暂存区 blob = 我的版本（字节级）', await waitGit(() => idxLogo() === ours.logo && !unmerged().includes('logo.png'), 8000), idxLogo().slice(0, 7) + ' vs ' + ours.logo.slice(0, 7));
  if (unmerged().includes('logo.png')) {   // L3 失败时兜底：用行内「我的」解决，让后续阶段照常进行
    await E(`document.querySelector('.gg-merge:not(.hidden) .gg-merge-close')?.click()`);
    await resolveMine(E, 'logo.png');
    await waitGit(() => !unmerged().includes('logo.png'), 8000);
  }

  // ---------------- L4（清单①万行）：合并器切到 big.js ----------------
  const bigOpen = await waitEval(E, `/big\\.js/.test(document.querySelector('.gg-merge:not(.hidden) .gg-merge-fname')?.textContent || '')`, 10000);
  check('L4a 合并器自动切到下一个冲突 big.js（不停留在已解决的文件）', bigOpen, String(await E(`document.querySelector('.gg-merge:not(.hidden) .gg-merge-fname')?.textContent || ''`)));
  check('L4b 万行文件三栏 + 冲突块工具条渲染', await waitEval(E, `document.querySelectorAll('.gg-merge:not(.hidden) .gg-merge-col').length === 3 && document.querySelectorAll('.gg-merge:not(.hidden) .gg-mchunk-bar').length >= 1`, 12000));
  await E(`document.querySelector('.gg-merge:not(.hidden) .gg-merge-close')?.click()`);   // 关掉合并器，走行内整文件解决
  await sleep(500);
  const r4 = await resolveMine(E, 'big.js');
  check('L4c 万行文件冲突行「我的」8 秒内解决', r4.click === 'ok' && r4.resolved && r4.resolvedMs < 8000, JSON.stringify(r4));
  check('L4d 暂存区 blob = 我的版本', await waitGit(() => idxBig() === ours.big, 8000), idxBig().slice(0, 7) + ' vs ' + ours.big.slice(0, 7));

  // ---------------- L5：完成合并 ----------------
  const f5 = await finishMerge(E);
  check('L5a 「完成合并」→ 确认', f5 === 'ok', String(f5));
  check('L5b 合并提交创建（MERGE_HEAD 清除、两个父提交）', await waitGit(() => mergeHead() === '' && headParentCount() === 2, 15000), headParentCount() + ' parents');
  await clearNotifs(E);

  // ---------------- L6（清单③）：拉取并推送遇冲突 → 暂停 → 解决 → 确认条 → 推送 ----------------
  // 保险：合并未提交时 git commit 会直接把它提交掉（提交信息还会被顶替），后续阶段全乱——宁可停
  if (mergeHead() !== '') throw new Error('前置失败：L5 的合并仍未提交（上一阶段没走通），停止后续阶段');
  remoteAdvance2();
  localChain2();
  check('L6a 前置：本地有未推送提交，远端已推进（work 不知情）', workMain() !== bareMain() && unmerged() === '', workMain().slice(0, 7) + ' vs ' + bareMain().slice(0, 7));
  check('L6b 界面跟上外部提交（main 行 ↑）', await waitEval(E, `/↑/.test(${branchRow('main')}?.querySelector('.gg-ab')?.textContent || '')`, 20000), String(await E(`${branchRow('main')}?.querySelector('.gg-ab')?.textContent || 'none'`)));
  await E(`document.querySelector('[data-kind=push]')?.click()`);
  check('L6c 推送被拒 → 自动拉取 → 遇冲突自动暂停并提示', await waitEval(E, PAUSED, 25000));
  check('L6d 暂停期间不自动推送（远端仍是对方那一版）', bareMain() !== workHead());
  const r6 = await resolveMine(E, 'chain.txt');
  check('L6e 冲突文件解决', r6.click === 'ok' && r6.resolved, JSON.stringify(r6));
  const f6 = await finishMerge(E);
  check('L6f 完成合并 → 弹出统一推送确认条', f6 === 'ok' && await waitEval(E, BAR, 12000), String(f6));
  check('L6g 确认条出现时不自动推送（需显式确认）', bareMain() !== workHead());
  await clickBarPush(E);
  check('L6h 点「推送」后远端 = 本地 HEAD', await waitGit(() => bareMain() === workHead(), 20000), bareMain().slice(0, 7) + ' vs ' + workHead().slice(0, 7));
  await clearNotifs(E);

  // ---------------- L7（清单②，Issue 原始根因）：网络道挂起不堵本地道 ----------------
  if (mergeHead() !== '') throw new Error('前置失败：L6 的合并仍未提交（上一阶段没走通），停止后续阶段');
  remoteAdvance3();
  localChain3();
  check('L7a 前置：再造一次「双方都改了 chain.txt」', workMain() !== bareMain() && unmerged() === '');
  await waitEval(E, `/↑/.test(${branchRow('main')}?.querySelector('.gg-ab')?.textContent || '')`, 20000);
  await E(`document.querySelector('[data-kind=push]')?.click()`);
  check('L7b 再次进入冲突暂停态', await waitEval(E, PAUSED, 25000));
  await clearNotifs(E);
  // 只接受连接、永不应答的本地远端：让 Fetch（--all）挂在网络道上。
  // 记下所有连接——server.close() 要等全部连接断开才回调，被取消的 Fetch 留下的连接不会自己断，
  // 关闭前必须先逐个销毁（否则脚本会在这里无限等）
  const sockets = new Set();
  const blackhole = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise(resolve => blackhole.listen(9261, '127.0.0.1', resolve));
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'remote', 'add', 'blackhole', 'http://127.0.0.1:9261/x.git'], RUN);
  try {
    await E(`document.querySelector('[data-kind=fetch]')?.click()`);
    check('L7c Fetch 已发出并挂起（网络模态在、Fetch 按钮忙）', await waitEval(E, `!!document.querySelector('.gg-net-overlay') && document.querySelector('[data-kind=fetch]')?.classList.contains('busy') === true`, 20000));
    const r7 = await resolveMine(E, 'chain.txt');
    check('L7d 网络挂起期间冲突行「我的」仍可点并即时反馈', r7.click === 'ok' && r7.optimisticMs >= 0 && r7.optimisticMs < 1000, JSON.stringify(r7));
    check('L7e 网络挂起期间 3 秒内解决完成（本地道不被网络道堵塞）', r7.resolved && r7.resolvedMs < 3000, r7.resolvedMs + 'ms');
    check('L7f 期间 Fetch 确实还挂着（模态仍在）', await E(`!!document.querySelector('.gg-net-overlay')`) === true);
    // 取消挂起的 Fetch（#146：此前 cancel 只结束 git.exe，握着管道的辅助子进程让操作迟迟不落定，模态最长挂 60 秒）
    const tCancel = Date.now();
    await E(`(() => { const b = [...document.querySelectorAll('.gg-net-overlay button')].find(x => /取消|Cancel/i.test(x.textContent || '')); if (b) b.click(); return !!b; })()`);
    const cancelled = await waitEval(E, `!document.querySelector('.gg-net-overlay') && document.querySelector('[data-kind=fetch]')?.classList.contains('busy') !== true`, 5000);
    check('L7g 取消 Fetch 后网络模态立即收起、Fetch 按钮恢复（#146）', cancelled && Date.now() - tCancel < 3000, (Date.now() - tCancel) + 'ms');
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise(resolve => blackhole.close(() => resolve()));
    execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'remote', 'remove', 'blackhole'], RUN);
  }
  const f7 = await finishMerge(E);
  check('L7h 完成合并 → 确认条 → 推送 → 远端 = 本地 HEAD', f7 === 'ok' && await waitEval(E, BAR, 12000) && (await clickBarPush(E)) === true
    && await waitGit(() => bareMain() === workHead(), 20000), String(f7) + ' | ' + bareMain().slice(0, 7) + ' vs ' + workHead().slice(0, 7));

  const fail = results.filter(r => !r.pass).length;
  console.log(`\n#7 实机回归:${results.length - fail}/${results.length} PASS`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e && e.message ? e.message : e); process.exit(1); });

/** git show 的内容统一成字符串（execFileSync 带 encoding 时本来就是字符串，这里只是兜底） */
function asText(v) { return Buffer.isBuffer(v) ? v.toString('utf8') : String(v); }
