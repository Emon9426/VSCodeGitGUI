/**
 * v0.38.0 工程区拖拽排序实机验证（gb38pd fixture）。
 * 前置:VS Code 以 gitboard-0.38.0.vsix(独立 profile/extensions-dir) + --remote-debugging-port 打开
 *       %TEMP%/gb38pd/gb38pd.code-workspace（多根：projA、projB 两个本地 git 仓库）。
 * 用法:node cdp-verify-project-drag.js <port>
 *
 *  P1 打开 GitBoard + webview 帧连接
 *  P2 经真实 UI 添加两工程：＋→「保存当前工作区 — projA」→ 输入 ZZ_A；同 projB/ZZ_B
 *  P3 工程区初始顺序 = 添加序 ZZ_A, ZZ_B；行 draggable + cursor:grab
 *  P4 合成 dragstart(ZZ_A) → 源行 .dragging（透明度降低）
 *  P5 合成 dragover(ZZ_B 下半) → 目标行 .drop-below；上半 → 切换 .drop-above
 *  P6 合成 drop(ZZ_B 下半) → DOM 顺序 = ZZ_B, ZZ_A，.dragging 已清
 *  P7 宿主真持久化回推（projectsChanged）→ 顺序稳定 ZZ_B, ZZ_A
 *  P8 拖回原位 no-op：dragstart+drop 同一行 → 顺序不变
 *  P9 Reload Window → 重连后顺序仍 ZZ_B, ZZ_A（globalState 持久化闭环）
 *  P10 清理：右键→移除→确认，两工程移除后空态文案
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');

const PORT = (() => {
  const raw = process.argv[2] || '9261';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return raw;
})();
const TEMP = process.env.TEMP || 'C:\\Users\\Emon\\AppData\\Local\\Temp';

let seq = 0;
const evalRaw = (ws, expr) => new Promise((res) => {
  const id = ++seq;
  ws.once('message', raw => { const m = JSON.parse(raw); if (m.id === id) res(m.result?.result?.value); });
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, cond, detail) => { results.push({ name, pass: !!cond }); console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' | ' + detail : '')); };
const waitEval = async (E, js, timeout, step = 400) => {
  for (let t = 0; t < timeout; t += step) {
    if (await E(js).catch(() => false)) return true;
    await sleep(step);
  }
  return false;
};

// webview 帧内 evaluate 包装（#active-frame.contentDocument 二层）
const wrap = (js) => `(() => { const d = globalThis.document.querySelector('#active-frame')?.contentDocument; if (!d) return null; const document = d; return (${js}); })()`;

async function connectWebview(port) {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront().catch(() => undefined);
  return { b, page };
}

async function openGitBoard(page) {
  for (let i = 0; i < 15; i++) {
    const ok = await page.evaluate(() => {
      const ab = document.getElementById('workbench.parts.activitybar');
      const li = ab && [...ab.querySelectorAll('li.action-item')].find(el => {
        const a = el.querySelector('a');
        return /GitBoard/i.test(a?.getAttribute('aria-label') || a?.title || '');
      });
      if (li) { li.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); li.click(); return true; }
      return false;
    }).catch(() => false);
    if (ok) return true;
    await sleep(1000);
  }
  return false;
}

/** 连接 webview 帧：地址只用文件头白名单校验过的模块级 PORT（纯数字），不接收外部传入的端口参数 */
async function attachWebview() {
  for (let i = 0; i < 40; i++) {
    const ts = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    for (const t of ts.filter(t => t.type === 'iframe' && t.webSocketDebuggerUrl)) {
      const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise(r => { ws.once('open', r); ws.once('error', r); });
      if (ws.readyState !== 1) continue;
      if (await evalRaw(ws, wrap(`!!document.querySelector('.gg-side')`)).catch(() => false)) {
        return { ws, E: (js) => evalRaw(ws, wrap(js)) };
      }
      ws.close();
    }
    await sleep(500);
  }
  return null;
}

// 工程行名序列（侧栏工程区 .gg-side-item.project 的 .gg-side-name，剥 ▤ 前缀）
const PROJ_ORDER = `JSON.stringify([...document.querySelectorAll('.gg-side-item.project .gg-side-name')]
  .map(n => (n.textContent || '').replace(/^▤\\s*/, '').trim()))`;

// 合成拖拽事件：行 + 类型 + y 偏移比例（0.25=上半、0.75=下半）
const FIRE_DRAG = (sel, type, yratio) => `(() => {
  const rows = [...document.querySelectorAll('.gg-side-item.project')];
  const row = ${sel};
  if (!row) return 'ROW-MISS';
  const r = row.getBoundingClientRect();
  const dt = new DataTransfer();
  const ev = new DragEvent('${type}', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + r.height * ${yratio}, dataTransfer: dt });
  row.dispatchEvent(ev);
  return 'OK';
})()`;

const rowByName = (name) => `rows.find(x => (x.textContent || '').includes('${name}'))`;

(async () => {
  const { b, page } = await connectWebview(PORT);
  check('P1 打开 GitBoard 面板', await openGitBoard(page));
  let gb = await attachWebview();
  if (!gb) { console.log('FAIL | P1 webview 帧未找到'); process.exit(1); }
  const E = gb.E;

  // ---------------- P2：经真实 UI 添加两工程（＋ → 保存当前工作区 → prompt 命名） ----------------
  const addProject = async (folderTail, projName) => {
    // 工程区 ＋ 按钮（title = 添加工程…）
    if (!await E(`(() => { const btn = [...document.querySelectorAll('.gg-side-add')].find(x => /添加工程|Add project/i.test(x.title || '')); if (!btn) return false; btn.click(); return true; })()`)) return false;
    await sleep(300);
    // 菜单点「保存当前工作区 — <folder>」
    if (!await E(`(() => { const it = [...document.querySelectorAll('.gg-menu-item')].find(x => /保存当前工作区|Save current workspace/i.test(x.textContent || '') && (x.textContent || '').includes('${folderTail}')); if (!it) return false; it.click(); return true; })()`)) return false;
    await sleep(300);
    // promptDialog：输入工程名 → 点确定（.gg-modal-btns 内 primary）
    if (!await E(`(() => { const inp = document.querySelector('.gg-modal .gg-input'); if (!inp) return false; inp.value = '${projName}'; document.querySelector('.gg-modal-btns .gg-btn.primary').click(); return true; })()`)) return false;
    return await waitEval(E, `[...document.querySelectorAll('.gg-side-item.project')].some(x => x.textContent.includes('${projName}'))`, 8000);
  };
  check('P2 添加工程 ZZ_A（projA）', await addProject('projA', 'ZZ_A'));
  check('P2 添加工程 ZZ_B（projB）', await addProject('projB', 'ZZ_B'));

  // ---------------- P3：初始顺序 + draggable/cursor ----------------
  const initOrder = await E(PROJ_ORDER).catch(() => '[]');
  check('P3 初始顺序 = 添加序 ZZ_A, ZZ_B',
    JSON.stringify(JSON.parse(initOrder || '[]').filter(n => n.startsWith('ZZ_'))) === JSON.stringify(['ZZ_A', 'ZZ_B']), initOrder);
  const meta = await E(`(() => {
    const rows = [...document.querySelectorAll('.gg-side-item.project')].filter(x => x.textContent.includes('ZZ_'));
    return JSON.stringify(rows.map(r => ({ drag: r.draggable, cur: getComputedStyle(r).cursor })));
  })()`).catch(() => '[]');
  const metas = JSON.parse(meta || '[]');
  check('P3 行 draggable=true 且 cursor=grab', metas.length === 2 && metas.every(m => m.drag === true && m.cur === 'grab'), meta);

  // ---------------- P4/P5/P6：合成 DnD 全链路（dragstart→指示线→drop） ----------------
  check('P4 dragstart(ZZ_A) → 源行 .dragging',
    await E(`(() => { ${FIRE_DRAG(rowByName('ZZ_A'), 'dragstart', 0.5)}; const row = [...document.querySelectorAll('.gg-side-item.project')].find(x => x.textContent.includes('ZZ_A')); const op = getComputedStyle(row).opacity; return row.classList.contains('dragging') && parseFloat(op) < 1; })()`));
  check('P5 dragover(ZZ_B 下半) → .drop-below（唯一标记）',
    await E(`(() => { ${FIRE_DRAG(rowByName('ZZ_B'), 'dragover', 0.75)}; const marked = [...document.querySelectorAll('.gg-side-item.project.drop-below, .gg-side-item.project.drop-above')]; return marked.length === 1 && marked[0].textContent.includes('ZZ_B') && marked[0].classList.contains('drop-below'); })()`));
  check('P5 dragover(ZZ_B 上半) → 指示线切换 .drop-above',
    await E(`(() => { ${FIRE_DRAG(rowByName('ZZ_B'), 'dragover', 0.25)}; const m = document.querySelector('.gg-side-item.project.drop-above'); const below = document.querySelector('.gg-side-item.project.drop-below'); return !!m && m.textContent.includes('ZZ_B') && !below; })()`));
  check('P6 drop(ZZ_B 下半) → 顺序 = ZZ_B, ZZ_A',
    await E(`(() => { ${FIRE_DRAG(rowByName('ZZ_B'), 'drop', 0.75)}; const names = [...document.querySelectorAll('.gg-side-item.project')].map(x => (x.textContent || '')); return names.findIndex(x => x.includes('ZZ_B')) === 0 && names.findIndex(x => x.includes('ZZ_A')) === 1 && !document.querySelector('.gg-side-item.project.dragging'); })()`));
  // 宿主真持久化（saveProjects → projectsChanged 回推）后顺序保持：终态轮询 3s 稳定
  let stable = true;
  for (let i = 0; i < 6; i++) {
    await sleep(500);
    const ord = await E(PROJ_ORDER).catch(() => '[]');
    const zz = JSON.parse(ord || '[]').filter(n => n.startsWith('ZZ_'));
    if (JSON.stringify(zz) !== JSON.stringify(['ZZ_B', 'ZZ_A'])) { stable = false; break; }
  }
  check('P7 宿主回推后顺序稳定 ZZ_B, ZZ_A（真持久化）', stable, await E(PROJ_ORDER).catch(() => ''));

  // ---------------- P8：拖回原位 no-op（同源同目标） ----------------
  check('P8 dragstart(ZZ_A)+drop(ZZ_A 自身) → 顺序不变',
    await E(`(() => { ${FIRE_DRAG(rowByName('ZZ_A'), 'dragstart', 0.5)}; ${FIRE_DRAG(rowByName('ZZ_A'), 'drop', 0.5)}; const ord = [...document.querySelectorAll('.gg-side-item.project')].map(x => x.textContent); return ord.findIndex(x => x.includes('ZZ_B')) === 0; })()`));
  await sleep(1500);
  const afterNoop = await E(PROJ_ORDER).catch(() => '[]');
  check('P8 no-op 后仍 ZZ_B, ZZ_A（宿主无变化不推送）',
    JSON.stringify(JSON.parse(afterNoop || '[]').filter(n => n.startsWith('ZZ_'))) === JSON.stringify(['ZZ_B', 'ZZ_A']), afterNoop);

  // ---------------- P9：Reload Window → globalState 持久化闭环 ----------------
  await gb.ws.close();
  await page.keyboard.press('Control+Shift+P');
  await sleep(800);
  await page.keyboard.type('Developer: Reload Window', { delay: 30 });
  await sleep(800);
  await page.keyboard.press('Enter');
  await sleep(8000);   // 等 renderer 重启 + 面板恢复
  const re = await connectWebview(PORT);
  check('P9 重连 renderer', true);
  await openGitBoard(re.page);
  const gb2 = await attachWebview();
  if (!gb2) { console.log('FAIL | P9 重载后 webview 帧未找到'); process.exit(1); }
  const E2 = gb2.E;
  check('P9 重载后顺序仍 ZZ_B, ZZ_A（globalState 持久化）',
    await waitEval(E2, `(() => { const names = [...document.querySelectorAll('.gg-side-item.project')].map(x => x.textContent); return names.findIndex(x => x.includes('ZZ_B')) === 0 && names.findIndex(x => x.includes('ZZ_A')) === 1; })()`, 30000), await E2(PROJ_ORDER).catch(() => ''));

  // ---------------- P10：清理（右键 → 移除 → 确认） ----------------
  const removeProject = async (projName) => {
    if (!await E2(`(() => { const row = [...document.querySelectorAll('.gg-side-item.project')].find(x => x.textContent.includes('${projName}')); if (!row) return false; row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 })); return true; })()`)) return false;
    await sleep(300);
    if (!await E2(`(() => { const it = [...document.querySelectorAll('.gg-menu-item')].find(x => /移除|Remove/.test((x.textContent || '').trim()) && !/远程|remote/i.test(x.textContent || '')); if (!it) return false; it.click(); return true; })()`)) return false;
    await sleep(300);
    if (!await E2(`(() => { const ok = document.querySelector('.gg-modal-btns .gg-btn.danger'); if (!ok) return false; ok.click(); return true; })()`)) return false;
    return waitEval(E2, `![...document.querySelectorAll('.gg-side-item.project')].some(x => x.textContent.includes('${projName}'))`, 8000);
  };
  check('P10 移除 ZZ_A', await removeProject('ZZ_A'));
  check('P10 移除 ZZ_B', await removeProject('ZZ_B'));
  check('P10 工程区空态文案', await waitEval(E2, `/暂无工程|No projects yet/.test(document.querySelector('.gg-side-empty')?.textContent || '')`, 5000));

  fs.mkdirSync(path.join(TEMP, 'gb38pd', 'shots'), { recursive: true });
  await re.page.screenshot({ path: path.join(TEMP, 'gb38pd', 'shots', 'final.png') }).catch(() => {});
  const fail = results.filter(r => !r.pass).length;
  console.log(`\nv0.38.0 工程拖拽排序实机验证:${results.length - fail}/${results.length} PASS`);
  process.exit(fail ? 1 : 0);   // 只 exit，不 b.close()（会杀宿主）
})();
