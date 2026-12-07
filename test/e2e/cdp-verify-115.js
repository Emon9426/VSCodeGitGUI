/**
 * Issue #115 实机验证：侧栏「推送此分支」右键哪行推哪行（非当前分支不再被推成当前分支）。
 * 由 test/e2e/gb-e2e-env.js 场景 115 拉起实例后调用（夹具、实例、收尾都归环境脚本）：
 *     node test/e2e/gb-e2e-env.js 115
 *
 * 夹具（gb-e2e-env.js buildV115）：bare origin.git + work（HEAD=main，main 本地领先 1 未推送）
 *   dev：有上游 origin/dev、本地领先 1     topic：无上游、从未推送
 *   stale：有上游 origin/stale、领先 1 且落后 1（分叉）  profile：gitboard.push.autoPullOnReject=true
 *
 *  A 右键 dev →「推送此分支」：bare 的 dev 前进到本地 dev 顶端；bare 的 main 不动（当前分支的未推送
 *    提交没被带出去）；检出的分支仍是 main；dev 行领先徽标消失
 *  B 右键 topic → 确认框文案带分支名 → 确认：bare 建出 topic，本地 topic 的上游 = origin/topic
 *  C 右键 stale（落后 1）→ 确认框按钮「检出并拉取推送」→ 自动检出 → 拉取（合并）→ 续推：
 *    bare 的 stale = work HEAD（合并提交），HEAD 变为 stale
 *  D 远端 dev 再被推进（work 不知情）→ 右键 dev 推送被拒：通知只有「检出并拉取推送」，即使
 *    autoPullOnReject 开启也不去拉当前分支；点击 → 检出 dev → 拉取 → 续推完成
 *  E 对照：远端 dev 再推进 → 工具栏推当前分支 dev 被拒 → 自动拉取并推送（#106 行为不回归）
 *
 * 子进程安全形态与 gb-e2e-env.js 相同：git 调用逐项字面量路径与参数（无 shell、无外部输入）；
 * 页面侧 ws 地址取自本机 DevTools 端点，使用前校验固定前缀；视图按钮按 data-view 锚点定位（#125）。
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const { execFileSync } = require('child_process');

const PORT = (() => {
  const raw = process.argv[2] || '9254';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return p;   // 数字：命令行原始字符串不进入任何请求地址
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
/** 轮询到 git 层条件成立（链路结果的硬校验：本地 bare 仓库毫秒级完成，模态闪现抓不到） */
const waitGit = async (cond, timeout, step = 400) => {
  for (let t = 0; t < timeout; t += step) {
    let ok = false;
    try { ok = !!cond(); } catch { /* 引用还不存在：继续等 */ }
    if (ok) return true;
    await sleep(step);
  }
  return false;
};

// ---------- 夹具 git 调用：execFileSync + 字面量参数数组（仓库路径逐处内联，与 gb-e2e-env.js 自检同源） ----------
const OUT = { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' };
const RS_GIT = { stdio: 'ignore' };
/** 探针不抛：引用还不存在 / 命令失败时返回空串，由调用方的断言去判定 */
const safe = fn => { try { return fn(); } catch { return ''; } };
const workHead = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', 'HEAD'], OUT).trim();
const workBranch = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', '--abbrev-ref', 'HEAD'], OUT).trim();
const workDev = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', 'refs/heads/dev'], OUT).trim();
const workTopic = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', 'refs/heads/topic'], OUT).trim();
const bareMain = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'rev-parse', 'refs/heads/main'], OUT).trim();
const bareDev = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'rev-parse', '--verify', '--quiet', 'refs/heads/dev'], OUT).trim());
const bareTopic = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'rev-parse', '--verify', '--quiet', 'refs/heads/topic'], OUT).trim());
const bareStale = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'rev-parse', '--verify', '--quiet', 'refs/heads/stale'], OUT).trim());
const bareDevSubject = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'log', '--oneline', '-1', 'refs/heads/dev'], OUT).trim();
const bareStaleSubject = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/origin.git', 'log', '--oneline', '-1', 'refs/heads/stale'], OUT).trim();
const topicUpstream = () => safe(() => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', '--abbrev-ref', 'topic@{u}'], OUT).trim());

/** 远端 dev 被另一个克隆推进一次（work 不 fetch → 界面 behind=0，推送会被服务端拒绝） */
function remoteAdvanceDev(step) {
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'fetch', '-q', 'origin'], RS_GIT);
  if (step === 1) {
    execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'checkout', '-q', 'dev'], RS_GIT);
  } else {
    execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'pull', '-q'], RS_GIT);
  }
  const FILE = 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side/remote-dev-' + step + '.txt';
  require('fs').writeFileSync(FILE, 'remote dev change ' + step);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'add', '-A'], RS_GIT);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'commit', '-q', '-m', 'remote dev change ' + step], RS_GIT);
  execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/remote-side', 'push', '-q', 'origin', 'dev'], RS_GIT);
}

const workStale = () => execFileSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb-e2e-run/work', 'rev-parse', 'refs/heads/stale'], OUT).trim();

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

const rowOf = name => `[...document.querySelectorAll('.gg-side-item.branch')].find(r => (r.querySelector('.gg-side-name')?.textContent || '') === ${JSON.stringify(name)})`;
/** 侧栏分支行右键 → 点「推送此分支」；返回两步是否都命中 */
const ctxPush = async (E, name) => {
  const hit = await E(`(() => { const r = ${rowOf(name)}; if (!r) return false; r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })); return true; })()`);
  await sleep(250);
  const clicked = await E(`(() => { const it = [...document.querySelectorAll('.gg-menu .gg-menu-item')].find(i => /推送此分支|Push this branch/i.test(i.textContent || '')); if (!it) return false; it.click(); return true; })()`);
  return hit === true && clicked === true;
};
const abBadge = (E, name) => E(`${rowOf(name)}?.querySelector('.gg-ab')?.textContent || 'none'`);
const chainDone = (E, name) => waitEval(E, `(() => { const r = ${rowOf(name)}; return !!r && r.classList.contains('head') && !r.querySelector('.gg-ab'); })()`, 30000);
const lastModalBtn = (E) => E(`([...document.querySelectorAll('.gg-modal-overlay')].pop()?.querySelector('.gg-modal-btns .gg-btn.primary')?.textContent || '').trim()`);
const clickLastModal = (E) => E(`[...document.querySelectorAll('.gg-modal-overlay')].pop()?.querySelector('.gg-modal-btns .gg-btn.primary')?.click()`);

(async () => {
  // ---------------- P0：夹具拓扑 + 当前构建 ----------------
  check('P0 work 检出 main', workBranch() === 'main', workBranch());
  check('P0 main 本地领先（未推送）', workHead() !== bareMain());
  check('P0 dev 本地领先 1（bare dev 停在 d1）', bareDev() !== '' && workDev() !== bareDev());
  check('P0 bare 无 topic', bareTopic() === '');
  check('P0 stale 远端领先本地', bareStale() !== '' && workStale() !== bareStale());

  const E = await connectFrame();
  const liveLen = await E(`document.querySelector('script[nonce]')?.textContent?.length ?? -1`);
  const diskLen = require('fs').readFileSync('D:/01_WorkSpace/01_Project/09_GitGraph/out/webview.js', 'utf8').length;
  check('P0 实例运行的是当前构建', liveLen === diskLen, liveLen + ' vs ' + diskLen);
  check('P0 起点就绪：main 为当前分支、推送按钮可点', await waitEval(E,
    `(() => { const b = document.querySelector('[data-kind=push]'); return ${rowOf('main')}?.classList.contains('head') === true && !!b && !b.disabled; })()`, 25000));
  check('P0 stale 行显示落后徽标', await waitEval(E, `/↓/.test(${rowOf('stale')}?.querySelector('.gg-ab')?.textContent || '')`, 15000), await abBadge(E, 'stale'));

  // ---------------- A：非当前分支直接推该分支 ----------------
  const devTip = workDev();
  const mainBare0 = bareMain();
  check('A1 右键 dev → 菜单「推送此分支」可点', await ctxPush(E, 'dev'));
  check('A2 bare dev 前进到本地 dev 顶端', await waitGit(() => bareDev() === devTip, 15000), bareDev().slice(0, 7) + ' vs ' + devTip.slice(0, 7));
  check('A3 bare main 未动（当前分支的未推送提交没被带出去）', bareMain() === mainBare0);
  check('A4 检出分支仍是 main', workBranch() === 'main', workBranch());
  check('A5 dev 行领先徽标消失', await waitEval(E, `!${rowOf('dev')}?.querySelector('.gg-ab')`, 10000), await abBadge(E, 'dev'));
  check('A6 main 行仍显示未推送 ↑', await waitEval(E, `/↑/.test(${rowOf('main')}?.querySelector('.gg-ab')?.textContent || '')`, 8000), await abBadge(E, 'main'));

  // ---------------- B：无上游分支 → 带分支名的确认框 ----------------
  const topicTip = workTopic();
  check('B1 右键 topic → 推送此分支', await ctxPush(E, 'topic'));
  const mB = await waitEval(E, `(() => { const m = [...document.querySelectorAll('.gg-modal-overlay')].pop(); return !!m && /topic/.test(m.textContent || '') && /没有上游|no upstream/i.test(m.textContent || ''); })()`, 6000);
  check('B2 无上游确认框出现且文案带分支名', mB, String(await lastModalBtn(E)));
  check('B3 确认前 bare 仍无 topic', bareTopic() === '');
  await clickLastModal(E);
  check('B4 确认后 bare 建出 topic = 本地 topic', await waitGit(() => bareTopic() === topicTip, 15000));
  check('B5 本地 topic 上游 = origin/topic', await waitGit(() => topicUpstream() === 'origin/topic', 8000), topicUpstream());
  check('B6 检出分支仍是 main', workBranch() === 'main', workBranch());
  check('B7 topic 行「未推送」标记消失', await waitEval(E, `!${rowOf('topic')}?.querySelector('.gg-side-flag')`, 10000));

  // ---------------- C：落后上游的非当前分支 → 检出并拉取推送 ----------------
  check('C1 右键 stale → 推送此分支', await ctxPush(E, 'stale'));
  const mC = await waitEval(E, `(() => { const m = [...document.querySelectorAll('.gg-modal-overlay')].pop(); return !!m && /远端有新提交|Remote has new commits/i.test(m.querySelector('.gg-modal-title')?.textContent || ''); })()`, 6000);
  const cBtn = await lastModalBtn(E);
  const cText = await E(`[...document.querySelectorAll('.gg-modal-overlay')].pop()?.querySelector('.gg-modal-text')?.textContent || ''`);
  check('C2 落后引导确认框（按钮=检出并拉取推送，正文含分支名）', mC && /检出并拉取推送|Check out, pull and push/i.test(cBtn) && String(cText).includes('stale'), cBtn + ' | ' + String(cText).slice(0, 48));
  check('C3 确认前未发起推送（无网络模态）', !(await E(`!!document.querySelector('.gg-net-overlay')`)));
  await clickLastModal(E);
  const cDone = await waitGit(() => workBranch() === 'stale' && bareStale() === workHead(), 30000);
  check('C4 检出 stale → 拉取合并 → 自动续推（bare stale = work HEAD）', cDone, workBranch() + ' | ' + bareStaleSubject());
  check('C5 bare stale 顶端是合并提交', /^.{7,} (Merge|自动合并)/i.test(bareStaleSubject()), bareStaleSubject());
  check('C6 链完成：stale 为当前分支且徽标清零', await chainDone(E, 'stale'), await abBadge(E, 'stale'));

  // ---------------- D：非当前分支被拒——autoPullOnReject 开启也不自动化 ----------------
  remoteAdvanceDev(1);
  check('D0 前置：远端 dev 被推进，work 不知情', bareDev() !== workDev());
  check('D1 右键 dev（非当前分支）→ 推送此分支', await ctxPush(E, 'dev'));
  const dNotif = await waitEval(E, `!!document.querySelector('.gg-notif.error')`, 15000);
  const dBtns = await E(`[...document.querySelectorAll('.gg-notif.error .gg-notif-acts button')].map(b => (b.textContent || '').trim())`);
  const dBody = await E(`[...document.querySelectorAll('.gg-notif.error .gg-notif-body')].pop()?.textContent || ''`);
  check('D2 被拒：错误通知出现', dNotif, String(dBody).slice(0, 56));
  check('D3 通知只有「检出并拉取推送」一个按钮（无 拉取并推送 / 以后自动）', Array.isArray(dBtns) && dBtns.length === 1 && /检出并拉取推送|Check out, pull and push/i.test(dBtns[0]), JSON.stringify(dBtns));
  check('D4 通知正文含分支名 dev', String(dBody).includes('dev'));
  check('D5 未自动拉取：无网络模态、bare dev 未变、HEAD 仍是 stale',
    !(await E(`!!document.querySelector('.gg-net-overlay')`)) && bareDev() !== workDev() && workBranch() === 'stale', workBranch());
  await E(`document.querySelector('.gg-notif.error .gg-notif-acts button')?.click()`);
  const dDone = await waitGit(() => workBranch() === 'dev' && bareDev() === workHead(), 30000);
  check('D6 点击后：检出 dev → 拉取合并 → 自动续推（bare dev = work HEAD）', dDone, workBranch() + ' | ' + bareDevSubject());
  check('D7 链完成：dev 为当前分支且徽标清零', await chainDone(E, 'dev'), await abBadge(E, 'dev'));

  // ---------------- E 对照：当前分支被拒 + autoPullOnReject 开启 → 自动走链 ----------------
  remoteAdvanceDev(2);
  await E(`document.querySelectorAll('.gg-notif.error').forEach(n => n.remove())`);   // 清掉 D 的常驻通知
  await E(`document.querySelector('[data-kind=push]')?.click()`);
  const eNotif = await waitEval(E, `!!document.querySelector('.gg-notif.error')`, 4000);
  check('E1 当前分支被拒 + autoPullOnReject 开启：不弹被拒通知', !eNotif);
  const eDone = await waitGit(() => bareDev() === workHead(), 30000);
  check('E2 自动拉取并推送完成（bare dev = work HEAD）', eDone, bareDevSubject());
  check('E3 链完成：徽标清零', await chainDone(E, 'dev'), await abBadge(E, 'dev'));

  const fail = results.filter(r => !r.pass).length;
  console.log(`\n#115 实机验证:${results.length - fail}/${results.length} PASS`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e && e.message ? e.message : e); process.exit(1); });
