/**
 * v0.39 提交视图推送状态实机验证（gb39 fixture，attach 模式）。
 * 前置:VS Code 以 --extensionDevelopmentPath=<项目根>（已 build）+ --remote-debugging-port=<port>
 *      + 独立 user-data-dir 打开（fixture 由脚本自建）。
 * 用法:项目根 node test/e2e/cdp-verify-push-state.js <port> | <port> --fixture
 *
 *  安全形态：所有子进程调用均为逐项字面量参数数组（execFile 形态、无 shell、无 env/argv
 *  动态值进参数——夹具路径为本机固定常量，与既有 cdp-verify 脚本硬编码 Code.exe 同惯例）。
 *
 *  fixture（%TEMP%/gb39-e2e/gb39a，脚本自建）：
 *    origin.git（bare）+ work 克隆；main 上 c1..c3 已推送；
 *    R1 仅在远端分支 remote-only（无本地分支承载）；U1/U2 本地未推送。
 *
 *  P0 fixture 自建（--fixture 模式）+ rev-list 硬校验（未推送集合恰 = {U1,U2}，R1/c1..c3 均不在）
 *  P1 打开 GitBoard + webview 帧连接 + 列表渲染（默认 local 范围=5 行：U2,U1,c3,c2,c1；
 *     R1 仅存在于远端分支、默认范围不显示——其「已推送」分类由 P2 排除 + applyPushFlags 单测覆盖）
 *  P3 列表徽标：U1/U2 行有橙色 .gg-chip.push；c1..c3 行无（行缺失显式报 ROW-MISS，不假通过）
 *  P4 点 U2 行 → 详情「远端状态」= 未推送（push-pending）
 *  P5 点 c1 行 → 详情「远端状态」= 已推送（push-ok）
 *  P6 真实 push 后点工具栏刷新（.gg-tb-btn）→ 徽标全部消失（bare main=U2 硬校验）
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { spawnSync } = require('child_process');
const fs = require('fs');

const PORT = (() => {
  const raw = process.argv[2] || '9263';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return raw;
})();

/** 本机固定夹具路径（勿由 env/argv 注入——保持子进程参数数组零外部输入） */
const GB = 'C:/Users/Emon/AppData/Local/Temp/gb39-e2e/gb39a';
const WORK = GB + '/work';
const BARE = GB + '/origin.git';

let seq = 0;
const evalRaw = (ws, expr) => new Promise((res) => {
  const id = ++seq;
  ws.once('message', raw => { const m = JSON.parse(raw); if (m.id === id) res(m.result?.result?.value); });
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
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

/**
 * fixture 幂等重建：已推送 c1..c3 / 仅远端 R1 / 本地未推送 U1、U2。
 */
function buildFixture() {
  fs.rmSync(GB, { recursive: true, force: true });
  spawnSync('git', ['init', '--bare', '-b', 'main', '-q', BARE], { stdio: 'ignore' });
  spawnSync('git', ['clone', '-q', BARE, WORK], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'config', 'user.name', 'Emon'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'config', 'user.email', 'emon@example.com'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'config', 'commit.gpgsign', 'false'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'c1 base pushed'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'c2 mid pushed'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'c3 tip pushed'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'push', '-q', '-u', 'origin', 'main'], { stdio: 'ignore' });
  // R1：仅远端（推到远端分支 remote-only 后删本地承载分支）
  spawnSync('git', ['-C', WORK, 'checkout', '-q', '-b', 'tmp'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'R1 remote only'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'push', '-q', 'origin', 'tmp:remote-only'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'checkout', '-q', 'main'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'branch', '-q', '-D', 'tmp'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'U1 local only'], { stdio: 'ignore' });
  spawnSync('git', ['-C', WORK, 'commit', '-q', '--allow-empty', '-m', 'U2 head local only'], { stdio: 'ignore' });
}

(async () => {
  // --fixture：只建 fixture 即退（bash 先跑此模式再启动 VS Code，最后跑验证模式）
  if (process.argv.includes('--fixture')) {
    buildFixture();
    console.log('fixture ready: ' + WORK);
    process.exit(0);
  }
  if (!fs.existsSync(WORK)) { console.error('FATAL fixture 缺失:' + WORK + '（先跑 --fixture）'); process.exit(1); }

  // ---------------- P1：连接 + 开面板 + webview 帧 ----------------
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
  check('P1 打开 GitBoard 面板', opened);
  if (!opened) process.exit(1);

  let E = null;
  for (let i = 0; i < 60 && !E; i++) {
    const ts = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    for (const t of ts.filter(t => t.type === 'iframe' && t.webSocketDebuggerUrl)) {
      const ws = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false });
      await new Promise(r => { ws.once('open', r); ws.once('error', r); });
      if (ws.readyState !== 1) continue;
      const W = (js) => `(() => { const d = globalThis.document.querySelector('#active-frame')?.contentDocument; if (!d) return null; const document = d; return (${js}); })()`;
      if (await evalRaw(ws, W(`!!document.querySelector('.gg-side')`)).catch(() => false)) { E = (js) => evalRaw(ws, W(js)); break; }
      ws.close();
    }
    if (!E) await sleep(500);
  }
  check('P1 webview 帧连接', !!E);
  if (!E) process.exit(1);

  // 可见行池（虚拟滚动：display:none 的池化行剔除）；行缺失返回 'ROW-MISS' 防假通过
  const VISIBLE_ROWS = `[...document.querySelectorAll('.gg-row')].filter(r => r.style.display !== 'none')`;
  const rowBySubject = (frag) => `${VISIBLE_ROWS}.find(r => (r.querySelector('.gg-subject')?.textContent || '').includes('${frag}'))`;
  const pushChipOf = (frag) => `(() => { const r = ${rowBySubject(frag)}; if (!r) return 'ROW-MISS'; return (r.querySelector('.gg-chip.push .gg-chip-text')?.textContent) || null; })()`;
  const detailState = `(() => {
    const rows = [...document.querySelectorAll('.gg-detail .gg-sum-row')];
    const r = rows.find(x => /远端状态|Remote state/i.test(x.querySelector('.gg-sum-label')?.textContent || ''));
    if (!r) return null;
    const v = r.querySelector('.gg-sum-value');
    return { text: v?.textContent || '', cls: v?.className || '' };
  })()`;
  const clickRow = (frag) => `(() => { const r = ${rowBySubject(frag)}; if (!r) return false; r.click(); return true; })()`;
  /** 点行并等详情远端状态匹配 re（行缺失/点击未注册各重试） */
  const clickAndWait = async (frag, re) => {
    for (let i = 0; i < 3; i++) {
      if (!(await E(clickRow(frag)))) { await sleep(800); continue; }   // 行未就绪
      if (await waitEval(E, `(${detailState}) && ${re}.test(${detailState}.text)`, 8000)) {
        return await E(detailState);
      }
      await sleep(500);   // 点击偶发未注册：重试
    }
    return null;
  };

  check('P1 列表渲染(≥5 行,默认 local 范围)', await waitEval(E, `${VISIBLE_ROWS}.length >= 5`, 45000));

  // ---------------- P2：git 侧硬校验 ----------------
  const u1 = (spawnSync('git', ['-C', WORK, 'log', '--format=%H', '--grep=^U1'], { encoding: 'utf8' }).stdout || '').trim();
  const u2 = (spawnSync('git', ['-C', WORK, 'log', '--format=%H', '-1'], { encoding: 'utf8' }).stdout || '').trim();
  const unpushedOut = spawnSync('git', ['-C', WORK, 'rev-list', 'HEAD', '--branches', '--not', '--remotes'], { encoding: 'utf8' });
  const unpushed = (unpushedOut.stdout || '').split('\n').map(s => s.trim()).filter(Boolean).sort();
  check('P2 rev-list 未推送集合 = {U1,U2}（R1/c1..c3 不在）', unpushed.length === 2 && unpushed.join() === [u1, u2].sort().join(),
    unpushed.map(s => s.slice(0, 7)).join(','));

  // ---------------- P3：列表徽标 ----------------
  await sleep(1500);   // 等 pushed 标志随 repoState 到达并重填行
  const u1Chip = await E(pushChipOf('U1'));
  const u2Chip = await E(pushChipOf('U2'));
  check('P3 U2 行有未推送徽标', /未推送|Unpushed/i.test(String(u2Chip)), String(u2Chip));
  check('P3 U1 行有未推送徽标', /未推送|Unpushed/i.test(String(u1Chip)), String(u1Chip));
  for (const frag of ['c1 base', 'c2 mid', 'c3 tip']) {
    const v = await E(pushChipOf(frag));
    check(`P3 ${frag} 行无徽标`, v === null, String(v));
  }

  // ---------------- P4：U2 详情=未推送 ----------------
  const stU2 = await clickAndWait('U2 head local', `/未推送|Not pushed/i`);
  check('P4 U2 详情=未推送(push-pending)', !!stU2 && /push-pending/.test(stU2.cls), JSON.stringify(stU2));

  // ---------------- P5：c1 详情=已推送 ----------------
  const stC1 = await clickAndWait('c1 base', `/已推送|Pushed/i`);
  check('P5 c1 详情=已推送(push-ok)', !!stC1 && /push-ok/.test(stC1.cls), JSON.stringify(stC1));

  // ---------------- P6：真实 push → 刷新（工具栏 .gg-tb-btn）→ 徽标全消 ----------------
  const pushRes = spawnSync('git', ['-C', WORK, 'push', '-q', 'origin', 'main'], { encoding: 'utf8' });
  check('P6 git push origin main', pushRes.status === 0, (pushRes.stderr || '').trim());
  const clicked = await E(`(() => { const btn = [...document.querySelectorAll('.gg-tb-btn')].find(b => /刷新|refresh/i.test(b.title || '')); if (btn) { btn.click(); return true; } return false; })()`);
  check('P6 找到并点击刷新按钮', clicked === true);
  const gone = await waitEval(E, `!${VISIBLE_ROWS}.some(r => r.querySelector('.gg-chip.push'))`, 25000);
  check('P6 push 后刷新徽标全消', gone);
  const bareMain = (spawnSync('git', ['-C', BARE, 'rev-parse', '--short', 'main'], { encoding: 'utf8' }).stdout || '').trim();
  check('P6 bare main=U2(推送落地)', bareMain === u2.slice(0, 7), bareMain + ' vs ' + u2.slice(0, 7));

  const fail = results.filter(r => !r.pass).length;
  console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAIL'} | ${results.length - fail}/${results.length}`);
  process.exit(fail === 0 ? 0 : 1);   // 只 exit，不 b.close()（会杀宿主）
})().catch(e => { console.error('FATAL', e); process.exit(1); });
