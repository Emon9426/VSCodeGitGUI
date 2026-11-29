/**
 * SourceTree 样式范围控件实机验证（v0.36.0，gb36st fixture，数据级）。
 * 前置:VS Code 以 gitboard-0.36.0.vsix(独立 profile/extensions-dir) + --remote-debugging-port 打开
 *       %TEMP%/gb36st/work(本地 main(HEAD,落后 origin/main 1)+dev 未推送 C3;
 *       远端独有 origin/feature/rmt(C4)+origin/main 领先 C0r;tag v1.0.0)。
 * 用法:node cdp-verify-scope-st.js <port>
 *
 *  S1 初始默认（旧配置 local 归一化）=下拉 all + Checkbox off + 3 行(C1,C2,C3)
 *  S2 勾远程 → all+远程 = 5 行 + 远端独有分支 chip 可见
 *  S3 切「当前分支」（仍含远程）→ 3 行(C0r,C1,C2 = 当前+上游)
 *  S4 取消远程 → 当前分支仅本地 = 2 行
 *  S5 纯提交开关（数据级：pure on 行数不变，off 恢复）
 *  S6 分支选择器范围区 4 组合行 + 点「所有分支·含远程」→ 5 行
 *  S7 侧栏点 dev = ref 精选 → 3 行 + 范围组 inactive 淡化
 *  S8 ref 精选下勾/取消 Checkbox → 精选保持（inactive 不变、行数不变）
 *  S9 下拉切回所有分支 → 退出精选（inactive 消失，all+仅本地 = 3 行）
 *  S10 复勾远程 → 5 行（终态收口）
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const PORT = (() => {
  const raw = process.argv[2] || '9251';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return raw;
})();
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

(async () => {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront();

  let opened = false;
  for (let i = 0; i < 15 && !opened; i++) {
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
  check('S0 打开 GitBoard 面板', opened);
  if (!opened) process.exit(1);

  let gb = null;
  for (let i = 0; i < 40 && !gb; i++) {
    const ts = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    for (const t of ts.filter(t => t.type === 'iframe' && t.webSocketDebuggerUrl)) {
      const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise(r => { ws.once('open', r); ws.once('error', r); });
      if (ws.readyState !== 1) continue;
      const W = (js) => `(() => { const d = globalThis.document.querySelector('#active-frame')?.contentDocument; if (!d) return null; const document = d; return (${js}); })()`;
      if (await evalRaw(ws, W(`!!document.querySelector('.gg-side')`)).catch(() => false)) { gb = { ws, W }; break; }
      ws.close();
    }
    if (!gb) await sleep(500);
  }
  if (!gb) { console.log('FAIL | webview 帧未找到'); process.exit(1); }
  const E = (js) => evalRaw(gb.ws, gb.W(js));

  // 可见行数（过滤 display:none 池化行与空行）；失败时用 subjects 输出调试
  const ROWS = `[...document.querySelectorAll('.gg-row')].filter(r => { const s = r.querySelector('.gg-subject'); return !!s && !!(s.textContent || '').trim() && r.offsetParent !== null; }).length`;
  const SUBJECTS = `JSON.stringify([...document.querySelectorAll('.gg-row')].filter(r => r.offsetParent !== null).map(r => (r.querySelector('.gg-subject')?.textContent || '').trim()).filter(Boolean))`;
  const SEL_VAL = `document.querySelector('.gg-scope-box select.gg-scope-sel')?.value || ''`;
  const CB_CHECKED = `!!document.querySelector('.gg-scope-box label.gg-remote-check input')?.checked`;
  const INACTIVE = `!!document.querySelector('.gg-scope-box')?.classList.contains('inactive')`;
  const setSel = v => E(`(() => { const s = document.querySelector('.gg-scope-box select.gg-scope-sel'); if (!s) return false; s.value = '${v}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const clickCb = () => E(`(() => { const c = document.querySelector('.gg-scope-box label.gg-remote-check input'); if (!c) return false; c.click(); return true; })()`);
  const rowsEq = async (n, timeout) => {
    const okw = await waitEval(E, `(${ROWS}) === ${n}`, timeout);
    if (!okw) check(`[debug] 行数期望 ${n} 实际`, false, await E(SUBJECTS).catch(() => ''));
    return okw;
  };

  check('S0 分支扫描完成(main+dev)', await waitEval(E, `document.querySelectorAll('.gg-side-item.branch').length >= 2`, 20000));

  // ---------------- S1：初始默认（旧配置 local 归一化 = 所有分支 + 不勾远程） ----------------
  const s1 = await E(`(() => {
    const sel = document.querySelector('.gg-scope-box select.gg-scope-sel');
    const opts = sel ? [...sel.options] : [];
    const cb = document.querySelector('.gg-scope-box label.gg-remote-check input');
    return {
      hasSel: !!sel,
      optN: opts.length,
      optAll: opts.some(o => o.value === 'all' && /所有分支|All branches/i.test(o.textContent || '')),
      optCur: opts.some(o => o.value === 'current' && /当前分支|Current branch/i.test(o.textContent || '')),
      selVal: sel?.value || '',
      cbLabel: /远程分支|Remote branches/i.test(document.querySelector('.gg-scope-box label.gg-remote-check')?.textContent || ''),
      cbChecked: !!cb?.checked,
      pureBtn: /纯提交|Pure/i.test(document.querySelector('.gg-scope-btn.pure')?.textContent || ''),
    };
  })()`).catch(() => ({}));
  check('S1 下拉两项(所有分支/当前分支)', s1.hasSel && s1.optN === 2 && s1.optAll && s1.optCur, `n=${s1.optN}`);
  check('S1 初始下拉=all（旧 local 归一化）', s1.selVal === 'all', s1.selVal);
  check('S1 初始 Checkbox=未勾（远程隐藏）', s1.cbLabel && s1.cbChecked === false);
  check('S1 纯提交独立按钮存在', s1.pureBtn);
  check('S1 初始行数=3（C1,C2,C3，无 C0r/C4）', await rowsEq(3, 20000));

  // ---------------- S2：勾远程 → all+远程 = 5 行 ----------------
  check('S2 勾选远程分支', await clickCb());
  check('S2 行数=5（+C0r 上游 +C4 远端独有）', await rowsEq(5, 15000));
  check('S2 远端独有分支 chip 可见(origin/feature/rmt)', await E(`[...document.querySelectorAll('.gg-chip')].some(c => /feature\\/rmt/.test(c.textContent || ''))`));

  // ---------------- S3：切当前分支（含远程）→ 3 行 ----------------
  check('S3 切下拉=当前分支', await setSel('current'));
  check('S3 下拉回显=current（repoState 回推）', await waitEval(E, `(${SEL_VAL}) === 'current'`, 10000));
  check('S3 行数=3（C0r,C1,C2=当前分支+上游）', await rowsEq(3, 15000));

  // ---------------- S4：取消远程 → 当前分支仅本地 = 2 行 ----------------
  check('S4 取消勾选远程', await clickCb());
  check('S4 行数=2（仅 C1,C2，上游 C0r 消失）', await rowsEq(2, 15000));

  // ---------------- S5：纯提交开关（数据级正交） ----------------
  await E(`document.querySelector('.gg-scope-btn.pure')?.click()`);
  check('S5 纯提交 on + 行数不变=2', await waitEval(E, `document.querySelector('.gg-scope-btn.pure')?.classList.contains('on') && (${ROWS}) === 2`, 8000));
  await E(`document.querySelector('.gg-scope-btn.pure')?.click()`);
  check('S5 纯提交 off 恢复', await waitEval(E, `!document.querySelector('.gg-scope-btn.pure')?.classList.contains('on') && (${ROWS}) === 2`, 8000));

  // ---------------- S6：分支选择器范围区 4 组合行 ----------------
  await E(`document.querySelector('.gg-filter-btn')?.click()`);
  const s6rows = await waitEval(E, `!!document.querySelector('.gg-bp')`, 5000)
    ? await E(`JSON.stringify([...document.querySelectorAll('.gg-bp-row.scope')].map(r => (r.textContent || '').trim()))`).catch(() => '[]')
    : '[]';
  let s6labels = [];
  try { s6labels = JSON.parse(s6rows || '[]'); } catch { s6labels = []; }
  check('S6 范围区 4 组合行', s6labels.length === 4, `n=${s6labels.length} ${JSON.stringify(s6labels)}`);
  check('S6 标签齐(含远程/仅本地×2/含上游)',
    s6labels.some(t => /所有分支.*含远程|All branches.*with remotes/i.test(t))
    && s6labels.filter(t => /仅本地|local only/i.test(t)).length === 2
    && s6labels.some(t => /含上游|with upstream/i.test(t)),
    JSON.stringify(s6labels));
  await E(`(() => { const r = [...document.querySelectorAll('.gg-bp-row.scope')].find(x => /所有分支.*含远程|All branches.*with remotes/i.test(x.textContent || '')); r?.click(); return !!r; })()`);
  check('S6 点「所有分支·含远程」→ all+勾远程+5 行',
    await waitEval(E, `(${SEL_VAL}) === 'all' && (${CB_CHECKED}) && (${ROWS}) === 5`, 15000),
    `sel=${await E(SEL_VAL)} cb=${await E(CB_CHECKED)}`);

  // ---------------- S7：侧栏点 dev = ref 精选 → 淡化 ----------------
  await E(`(() => { const r = [...document.querySelectorAll('.gg-side-item.branch')].find(x => (x.querySelector('.gg-side-name')?.textContent || '') === 'dev'); r?.click(); return !!r; })()`);
  check('S7 精选 dev → 行数=3（C3,C2,C1）+ 范围组淡化', await waitEval(E, `(${ROWS}) === 3 && (${INACTIVE})`, 15000));

  // ---------------- S8：ref 精选下切 Checkbox → 精选保持 ----------------
  check('S8 精选下取消远程 Checkbox', await clickCb());
  await sleep(1200);
  check('S8 精选保持（inactive 仍在、行数不变=3、cb=false）',
    await E(`(${INACTIVE}) && (${ROWS}) === 3 && !(${CB_CHECKED})`).catch(() => false),
    `inactive=${await E(INACTIVE)} rows=${await E(ROWS)} cb=${await E(CB_CHECKED)}`);

  // ---------------- S9：下拉切所有分支 → 退出精选 ----------------
  check('S9 下拉切 all（退出精选）', await setSel('all'));
  check('S9 淡化消失 + all+仅本地=3 行（Checkbox 状态沿用）',
    await waitEval(E, `!(${INACTIVE}) && (${SEL_VAL}) === 'all' && !(${CB_CHECKED}) && (${ROWS}) === 3`, 15000),
    `inactive=${await E(INACTIVE)} rows=${await E(ROWS)}`);

  // ---------------- S10：终态收口 ----------------
  check('S10 复勾远程 → 5 行', await clickCb() && await rowsEq(5, 15000));

  await page.screenshot({ path: '.playwright-mcp/e2e-scope-st-final.png' }).catch(() => {});
  const fail = results.filter(r => !r.pass).length;
  console.log(`\nSourceTree 范围控件实机验证:${results.length - fail}/${results.length} PASS`);
  process.exit(fail ? 1 : 0);
})();
