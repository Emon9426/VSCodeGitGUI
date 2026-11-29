/**
 * v0.37.0 四项功能实机验证（gb37t fixture）。
 * 前置:VS Code 以 gitboard-0.37.0.vsix(独立 profile/extensions-dir) + --remote-debugging-port 打开
 *       %TEMP%/gb37t/work（本地仓库，dirty=3：mod.txt M / del.txt D / new.txt 未跟踪）。
 * 用法:node cdp-verify-37-4feat.js <port>
 *
 *  A1 启动角标（面板未打开）= 3          A2 新增文件 → 4        A3 删除文件 → 3
 *  C1 视图按钮「文件状态」（无「工作副本」残留）
 *  C2 文件状态视图 3 行（M/D/未跟踪）
 *  C3 mod.txt diff：1×A + 2 对 M(4行) + 1×D，标记字母 A/M/D，行号双侧正确
 *  C4 修改行字符级高亮：line2 a→z、line4 beta→gamma and more（.gg-ch）
 *  C5 配色：A 绿 / D 红 / M 黄 / .gg-ch 更深（alpha 更大）
 *  C6 del.txt 全 D、new.txt 全 A
 *  D1 AI 模型下拉首项 Auto 且默认选中（无 Copilot 则 SKIP）
 *  D2 面板打开角标仍 3   D3 全部提交 → 角标清空 + 干净态文案「无未提交修改」
 */
const { chromium } = require('playwright-core');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const PORT = (() => {
  const raw = process.argv[2] || '9257';
  if (!/^\d+$/.test(raw)) throw new Error('port must be digits only');
  const p = parseInt(raw, 10);
  if (p < 2000 || p > 65535) throw new Error('port out of range');
  return raw;
})();
/** 本机固定夹具路径（纯字面量常量，不经 env 或函数返回值派生——子进程参数数组零外部输入） */
const WORK = 'C:/Users/Emon/AppData/Local/Temp/gb37t/work';

let seq = 0;
const evalRaw = (ws, expr) => new Promise((res) => {
  const id = ++seq;
  ws.once('message', raw => { const m = JSON.parse(raw); if (m.id === id) res(m.result?.result?.value); });
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const skip = [];
const check = (name, cond, detail) => { results.push({ name, pass: !!cond }); console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (detail ? ' | ' + detail : '')); };
const waitEval = async (E, js, timeout, step = 400) => {
  for (let t = 0; t < timeout; t += step) {
    if (await E(js).catch(() => false)) return true;
    await sleep(step);
  }
  return false;
};

// 活动栏 GitBoard 图标角标文本（无角标返回 ''，图标缺失返回 null）
const BADGE = `(() => {
  const ab = document.getElementById('workbench.parts.activitybar');
  const li = ab && [...ab.querySelectorAll('li.action-item')].find(el => {
    const a = el.querySelector('a');
    return /GitBoard/i.test(a?.getAttribute('aria-label') || a?.title || '');
  });
  if (!li) return null;
  const b = li.querySelector('.badge');
  return b ? (b.textContent || '').trim() : '';
})()`;

(async () => {
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = b.contexts()[0].pages().find(p => !p.url().includes('devtools')) || b.contexts()[0].pages()[0];
  await page.bringToFront().catch(() => undefined);

  // ---------------- A：启动角标（核心回归：面板从未打开也要出现） ----------------
  check('A1 GitBoard 活动栏图标存在', await waitEval(pj => page.evaluate(BADGE).then(v => v !== null).catch(() => false), null, 30000) === true
    || await page.evaluate(BADGE).then(v => v !== null).catch(() => false));
  const badgeOf = () => page.evaluate(BADGE).catch(() => undefined);
  check('A1 启动即出现角标=3（面板未打开）', (await waitEval(async () => (await badgeOf()) === '3', null, 30000)) === true
    || (await badgeOf()) === '3', `badge=${await badgeOf()}`);

  fs.writeFileSync(path.join(WORK, 'extra1.txt'), 'live badge test\n');
  check('A2 工作区新增文件 → 角标实时 4', await waitEval(async () => (await badgeOf()) === '4', null, 20000) === true
    || (await badgeOf()) === '4', `badge=${await badgeOf()}`);
  fs.rmSync(path.join(WORK, 'extra1.txt'));
  check('A3 删除文件 → 角标回落 3', await waitEval(async () => (await badgeOf()) === '3', null, 20000) === true
    || (await badgeOf()) === '3', `badge=${await badgeOf()}`);

  // ---------------- 打开 GitBoard ----------------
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
  check('B1 打开 GitBoard 面板', opened);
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
  if (!gb) { console.log('FAIL | B2 webview 帧未找到'); process.exit(1); }
  check('B2 webview 帧连接', true);
  const E = (js) => evalRaw(gb.ws, gb.W(js));

  // ---------------- C1：视图更名「文件状态」 ----------------
  const c1 = await E(`(() => {
    const seg = [...document.querySelectorAll('.gg-viewseg-btn')];
    const labels = seg.map(x => (x.textContent || '').trim());
    const work = seg.find(x => /文件状态|File Status/i.test(x.textContent || ''));
    return { n: seg.length, labels: labels.join('|'), hasWork: !!work, title: work?.title || '',
             legacy: seg.some(x => /工作副本|Working Copy/i.test(x.textContent + ' ' + (x.title || ''))) };
  })()`).catch(() => ({}));
  check('C1 视图切换钮=「文件状态」（无「工作副本」残留）',
    c1.n === 3 && c1.hasWork && !c1.legacy && /文件状态|File Status/i.test(c1.title),
    JSON.stringify(c1));
  check('C1 切到文件状态视图', await E(`(() => { const w = [...document.querySelectorAll('.gg-viewseg-btn')].find(x => /文件状态|File Status/i.test(x.textContent || '')); if (!w) return false; w.click(); return true; })()`));
  check('C1 文件状态视图激活', await waitEval(E, `!!document.querySelector('.gg-work')`, 8000));

  // ---------------- C2：dirty 三行 ----------------
  const ROWS_TXT = `JSON.stringify([...document.querySelectorAll('.gg-work-row')].map(r => ({
    name: (r.querySelector('.gg-work-fpath b')?.textContent || '').trim(),
    st: (r.querySelector('.gg-st')?.textContent || '').trim() || (r.querySelector('.gg-st')?.className || ''),
  })))`;
  const c2raw = await waitEval(E, `document.querySelectorAll('.gg-work-row').length >= 3`, 15000)
    ? await E(ROWS_TXT).catch(() => '[]') : '[]';
  let c2 = [];
  try { c2 = JSON.parse(c2raw || '[]'); } catch { c2 = []; }
  const names = c2.map(x => x.name).sort();
  check('C2 三个未提交文件（mod/del/new）',
    names.join(',') === 'del.txt,mod.txt,new.txt', c2raw);

  // ---------------- C3/C4：mod.txt diff 行级 A/M/D + 字符级高亮 ----------------
  const clickRow = async (name) => E(`(() => {
    const r = [...document.querySelectorAll('.gg-work-row')].find(x => (x.querySelector('.gg-work-fpath b')?.textContent || '') === '${name}');
    if (!r) return false; r.click(); return true;
  })()`);
  const DIFF_ROWS = `(() => {
    const rows = [...document.querySelectorAll('.gg-work-dbox .gg-dl')].filter(r => !r.classList.contains('hunk') && !r.classList.contains('gap'));
    return JSON.stringify(rows.map(r => ({
      cls: r.className.replace('gg-dl', '').trim(),
      mark: (r.querySelector('.gg-mark')?.textContent || '').trim(),
      text: (r.querySelector('.gg-text')?.textContent || ''),
      oldNo: (r.querySelectorAll('.gg-ln')[0]?.textContent || '').trim() !== '',
      newNo: (r.querySelectorAll('.gg-ln')[1]?.textContent || '').trim() !== '',
      chs: [...r.querySelectorAll('.gg-ch')].map(c => c.textContent),
    })));
  })()`;
  check('C3 点击 mod.txt', await clickRow('mod.txt'));
  check('C3 diff 渲染完成', await waitEval(E, `document.querySelectorAll('.gg-work-dbox .gg-dl.mod, .gg-work-dbox .gg-dl.add, .gg-work-dbox .gg-dl.del').length >= 6`, 10000));
  const drows = JSON.parse((await E(DIFF_ROWS).catch(() => '[]')) || '[]');
  const adds = drows.filter(r => /(^| )add( |$)/.test(r.cls));
  const dels = drows.filter(r => /(^| )del( |$)/.test(r.cls));
  const mods = drows.filter(r => /(^| )mod( |$)/.test(r.cls));
  check('C3 行数构成 1A+4M+1D', adds.length === 1 && mods.length === 4 && dels.length === 1,
    `A=${adds.length} M=${mods.length} D=${dels.length} ${JSON.stringify(drows.map(r => r.cls + '/' + r.mark))}`);
  check('C3 标记字母 A/M/D（行号后标记列）',
    adds.every(r => r.mark === 'A') && dels.every(r => r.mark === 'D') && mods.every(r => r.mark === 'M'));
  check('C3 纯新增行=line0 added', adds.length === 1 && adds[0].text === 'line0 added', adds[0]?.text);
  check('C3 纯删除行=line5 tail keep', dels.length === 1 && dels[0].text === 'line5 tail keep', dels[0]?.text);
  const modOld = mods.filter(r => /mod-old/.test(r.cls));
  const modNew = mods.filter(r => /mod-new/.test(r.cls));
  check('C3 M 行双侧（2 旧 + 2 新）', modOld.length === 2 && modNew.length === 2);
  check('C3 旧行仅旧行号、新行仅新行号',
    modOld.every(r => r.oldNo && !r.newNo) && modNew.every(r => !r.oldNo && r.newNo));
  const chOf = t => mods.find(r => r.text === t)?.chs || [];
  check('C4 字符级高亮 line2：旧 a / 新 z',
    chOf('line2 alpha').join(',') === 'a' && chOf('line2 zlpha').join(',') === 'z',
    `old=[${chOf('line2 alpha')}] new=[${chOf('line2 zlpha')}]`);
  check('C4 字符级高亮 line4：旧 beta / 新 gamma and more',
    chOf('line4 beta').join(',') === 'beta' && chOf('line4 gamma and more').join(',') === 'gamma and more',
    `old=[${chOf('line4 beta')}] new=[${chOf('line4 gamma and more')}]`);

  // ---------------- C5：配色（color-mix 解析为 color(srgb r g b / a)） ----------------
  const COLORS = `(() => {
    const g = cls => { const el = document.querySelector('.gg-work-dbox ' + cls); return el ? getComputedStyle(el).backgroundColor : ''; };
    return JSON.stringify({ add: g('.gg-dl.add'), del: g('.gg-dl.del'), mod: g('.gg-dl.mod'), ch: g('.gg-dl.mod .gg-ch') });
  })()`;
  const parseColor = (s) => {
    const nums = (s || '').match(/-?[\d.]+/g);
    if (!nums || nums.length < 3) return null;
    return { r: +nums[0], g: +nums[1], b: +nums[2], a: nums.length >= 4 ? +nums[3] : 1 };
  };
  const cols = JSON.parse((await E(COLORS).catch(() => '{}')) || '{}');
  const cAdd = parseColor(cols.add), cDel = parseColor(cols.del), cMod = parseColor(cols.mod), cCh = parseColor(cols.ch);
  check('C5 新增=绿色系（g 主导）', !!cAdd && cAdd.g > cAdd.r + 0.05 && cAdd.g > cAdd.b + 0.1, cols.add);
  check('C5 删除=红色系（r 主导）', !!cDel && cDel.r > cDel.g + 0.05 && cDel.r > cDel.b + 0.1, cols.del);
  check('C5 修改=黄色系（r>g>b，黄-琥珀相）', !!cMod && cMod.r > cMod.g && cMod.g > cMod.b && cMod.r - cMod.g < 0.25, cols.mod);
  check('C5 字符段更深（同黄相、alpha 更大）',
    !!cCh && !!cMod && Math.abs(cCh.r - cMod.r) < 0.1 && cCh.a > cMod.a + 0.2, `${cols.ch} vs ${cols.mod}`);

  // ---------------- C6：del.txt 全 D / new.txt 全 A ----------------
  check('C6 点击 del.txt', await clickRow('del.txt'));
  check('C6 删除文件 diff 全 D 行', await waitEval(E, `(() => {
    const rs = [...document.querySelectorAll('.gg-work-dbox .gg-dl')].filter(r => !r.classList.contains('hunk') && !r.classList.contains('gap'));
    return rs.length > 0 && rs.every(r => r.classList.contains('del') && (r.querySelector('.gg-mark')?.textContent || '').trim() === 'D');
  })()`, 10000));
  check('C6 点击 new.txt', await clickRow('new.txt'));
  check('C6 未跟踪文件 diff 全 A 行', await waitEval(E, `(() => {
    const rs = [...document.querySelectorAll('.gg-work-dbox .gg-dl')].filter(r => !r.classList.contains('hunk') && !r.classList.contains('gap'));
    return rs.length > 0 && rs.every(r => r.classList.contains('add') && (r.querySelector('.gg-mark')?.textContent || '').trim() === 'A');
  })()`, 10000));

  // ---------------- D1：AI 模型默认 Auto ----------------
  const ai = await E(`(() => {
    const s = document.querySelector('.gg-cbar-select');
    if (!s || s.classList.contains('hidden') || !s.offsetParent) return { visible: false };
    return { visible: true, n: s.options.length, first: (s.options[0]?.textContent || '').trim(), firstVal: s.options[0]?.value ?? '(none)', selIdx: s.selectedIndex };
  })()`).catch(() => ({}));
  if (ai && ai.visible) {
    check('D1 AI 模型下拉首项 Auto 且默认选中', ai.firstVal === '' && /^Auto$/i.test(ai.first) && ai.selIdx === 0,
      JSON.stringify(ai));
  } else {
    skip.push('D1（独立 profile 无 Copilot 登录，模型列表为空下拉隐藏——已由代码级+bundle 校验覆盖）');
    console.log('SKIP | D1 AI 模型下拉（无 Copilot 可用）');
  }

  // ---------------- D2/D3：角标收尾 ----------------
  check('D2 面板打开角标仍 3', (await badgeOf()) === '3', `badge=${await badgeOf()}`);
  // 安全形态：spawnSync + 全字面量参数数组（无 shell、无 rest 展开转发、无变量进参数）
  const gadd = spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb37t/work', 'add', '-A'], { encoding: 'utf8' });
  const gcom = spawnSync('git', ['-C', 'C:/Users/Emon/AppData/Local/Temp/gb37t/work', 'commit', '-m', 'clean all for badge test'], { encoding: 'utf8' });
  check('D3 夹具全部提交（git add -A + commit）', gadd.status === 0 && gcom.status === 0,
    (gadd.stderr || '') + (gcom.stderr || ''));
  check('D3 提交后角标清空', await waitEval(async () => (await badgeOf()) === '', null, 20000) === true
    || (await badgeOf()) === '', `badge=${await badgeOf()}`);
  check('D3 文件状态干净态文案「无未提交修改」', await waitEval(E,
    `/无未提交修改|No uncommitted changes/i.test(document.querySelector('.gg-work')?.textContent || '')`, 15000));

  fs.mkdirSync('.playwright-mcp', { recursive: true });
  await page.screenshot({ path: '.playwright-mcp/e2e-37-4feat-final.png' }).catch(() => {});
  const fail = results.filter(r => !r.pass).length;
  console.log(`\nv0.37.0 四功能实机验证:${results.length - fail}/${results.length} PASS` + (skip.length ? `（SKIP ${skip.length}: ${skip.join('；')}）` : ''));
  process.exit(fail ? 1 : 0);   // 只 exit，不 b.close()（会杀宿主）
})();
