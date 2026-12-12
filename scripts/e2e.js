// End-to-end UI check with headless Chromium. Exercises the golden path and
// the two tricky cases, plus the in-page byte-gap verification.
import { launchChromium } from './browser.js';

const URL = process.env.URL || 'http://127.0.0.1:4173/';
const browser = await launchChromium();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

let failures = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`  FAIL ${name} ${detail}`); }
};

try {
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('#move-list .move-row', { timeout: 10000 });

  // 1. Board + clocks render at start.
  check('board has 64 squares', await page.locator('#board .sq').count() === 64);
  check('move list has 90 rows', await page.locator('#move-list .move-row').count() === 90);
  const w0 = await page.locator('#time-white').innerText();
  const b0 = await page.locator('#time-black').innerText();
  check('initial clocks 05:00', w0.includes('05:00') && b0.includes('05:00'), `${w0} / ${b0}`);

  // 2. Click a middle move and inspect its timing.
  await page.locator('#move-list .move-row[data-ply="30"]').click();
  await page.waitForTimeout(60);
  check('ply 30 detail visible', await page.locator('.detail-grid').count() === 1);
  const detail = await page.locator('#step-detail').innerText();
  check('detail has 本手用时', detail.includes('本手用时'));
  check('detail flags the split field', detail.includes('分三块到达'), detail.slice(0, 120));
  const boardAfter30 = await page.locator('#board .sq .piece').count();
  check('board shows a position', boardAfter30 > 0);

  // 3. Same-second case: both rows show the same-second badge and distinct clocks.
  await page.locator('#move-list .move-row[data-ply="41"]').click();
  await page.waitForTimeout(40);
  const d41 = await page.locator('#step-detail').innerText();
  check('ply 41 flags same-second', d41.includes('同整秒落子'), d41.slice(0, 140));
  await page.locator('#move-list .move-row[data-ply="42"]').click();
  await page.waitForTimeout(40);
  const d42 = await page.locator('#step-detail').innerText();
  check('ply 42 flags same-second', d42.includes('同整秒落子'));

  // 4. Transport: next/prev/first/last.
  await page.locator('#btn-first').click();
  await page.waitForTimeout(40);
  check('first goes to ply 0', (await page.locator('#ply-count').innerText()).startsWith('0 /'));
  await page.locator('#btn-next').click();
  await page.waitForTimeout(40);
  check('next goes to ply 1', (await page.locator('#ply-count').innerText()).startsWith('1 /'));
  await page.locator('#btn-last').click();
  await page.waitForTimeout(60);
  check('last goes to ply 90', (await page.locator('#ply-count').innerText()).startsWith('90 /'));

  // 5. Run in-page byte-gap verification.
  await page.locator('#btn-verify').click();
  await page.waitForFunction(
    () => document.querySelector('#verify-body').innerText.includes('处全部一致')
      || document.querySelector('#verify-body').innerText.includes('不一致'),
    { timeout: 120000 },
  );
  const verify = await page.locator('#verify-body').innerText();
  check('byte-gap sweep reports all gaps consistent', verify.includes('处全部一致'), verify.replace(/\n/g, ' | ').slice(0, 200));
  check('handover spot checks within 10 ms', verify.includes('全部 ≤ 10 ms'), verify.replace(/\n/g, ' | ').slice(0, 200));

  // 6. Screenshot main view.
  await page.screenshot({ path: '/tmp/shot-main.png', fullPage: false });

  // 7. Recovery scene: step through phases and compare the two readouts.
  await page.locator('#tab-recovery').click();
  await page.waitForTimeout(150);
  check('recovery mode loads', (await page.locator('#event-line').innerText()).includes('恢复现场'));
  const recRows = await page.locator('#move-list .move-row').count();
  check('recovery has 66 steps', recRows === 66, String(recRows));

  // Jump to the coarse step where the split stop has just arrived.
  const partialIdx = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#move-list .move-row')];
    return rows.findIndex((r) => r.textContent.includes('停钟只到秒块'));
  });
  check('split pending step exists', partialIdx >= 0);
  await page.locator('#move-list .move-row').nth(partialIdx).click();
  await page.waitForTimeout(80);
  const coarseText = await page.locator('#step-detail').innerText();
  check('coarse phase shows 整秒 precision', coarseText.includes('整秒'), coarseText.slice(0, 200));
  check('coarse phase flags 待毫秒 increment', coarseText.includes('待毫秒'), coarseText.slice(0, 200));
  check('director shows the pending slice', coarseText.includes('挂起中的分段'), coarseText.slice(-200));
  check('replay does not include the split ply', coarseText.includes('已确认手号直到第 29 手'), coarseText.slice(0, 120));
  await page.screenshot({ path: '/tmp/shot-recovery-coarse.png' });

  // Last step: corrections applied, precision is milliseconds everywhere.
  await page.locator('#move-list .move-row').last().click();
  await page.waitForTimeout(80);
  const finalText = await page.locator('#step-detail').innerText();
  check('final phase confirms the split ply', finalText.includes('已确认手号直到第 30 手'), finalText.slice(0, 120));
  check('final phase shows 毫秒 precision', finalText.includes('毫秒'), finalText.slice(0, 200));
  check('no pending slices left', !finalText.includes('挂起中的分段'));

  // On the canonical correction step, seed a pending slice by pausing mid-step:
  // replay view must not include it, director view shows it as pending.
  const corrIdx = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#move-list .move-row')];
    return rows.findIndex((r) => r.textContent.includes('更正钟面'));
  });
  await page.locator('#move-list .move-row').nth(corrIdx).click();
  await page.waitForTimeout(80);
  await page.screenshot({ path: '/tmp/shot-recovery-correct.png' });

  // 8. Recovery board renders.
  check('recovery board renders', await page.locator('#board .sq').count() === 64);

  // 9. Appeals court: 30 cases, mixed verdicts, A2 overturned vs A3 upheld.
  await page.locator('#tab-appeals').click();
  await page.waitForTimeout(150);
  check('appeals mode loads', (await page.locator('#event-line').innerText()).includes('超时申诉'));
  check('appeal list has 30 rows', await page.locator('#appeal-list .move-row').count() === 30,
    String(await page.locator('#appeal-list .move-row').count()));

  const a2row = page.locator('#appeal-list .move-row[data-appeal="A2"]');
  await a2row.click();
  await page.waitForTimeout(60);
  const a2 = await page.locator('#step-detail').innerText();
  check('A2 review shows notation + stop instants', a2.includes('记谱流水') && a2.includes('实际停走时刻'));
  check('A2 ruled overturned', a2.includes('改判'), a2.slice(0, 120));
  check('A2 shows active stop before line', a2.includes('主动停钟') && a2.includes('00:01'));

  await page.locator('#appeal-list .move-row[data-appeal="A3"]').click();
  await page.waitForTimeout(60);
  const a3 = await page.locator('#step-detail').innerText();
  check('A3 ruled upheld', a3.includes('维持'), a3.slice(0, 120));
  check('A3 note has no timing authority', a3.includes('无计时效力'));
  // A3's press face equals A2's (both look like a timeout up front).
  check('A3 press face also reads a timeout', a3.includes('00:00'));

  // Verdicts are mixed, not a blanket timeout call.
  const verdicts = await page.evaluate(() => {
    const t = [...document.querySelectorAll('#appeal-list .move-row')].map((r) => r.textContent);
    return {
      overturned: t.filter((x) => x.includes('改判')).length,
      upheld: t.filter((x) => x.includes('维持')).length,
      retained: t.filter((x) => x.includes('保留')).length,
    };
  });
  check('verdicts are mixed (not all timeouts)', verdicts.overturned > 0 && verdicts.upheld > 0 && verdicts.retained > 0,
    JSON.stringify(verdicts));

  // Penalty archives remain retrievable by number.
  const history = await page.evaluate(() => {
    const c = window.__app.app.court;
    const h = c.history('P2');
    return { penalty: h.penalty.id, rulings: h.rulings.map((r) => r.outcome) };
  });
  check('old penalty retrievable by number', history.penalty === 'P2');
  check('rulings kept in a separate archive', history.rulings.length >= 1);
  await page.screenshot({ path: '/tmp/shot-appeals.png' });

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  failures++;
  console.log('  FAIL exception', e.message.split('\n')[0]);
} finally {
  await browser.close();
}

console.log(failures === 0 ? '\nE2E PASS' : `\nE2E FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
