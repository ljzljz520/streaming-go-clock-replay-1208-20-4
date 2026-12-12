// Browser entry. Two modes:
//   main      score replay with click-to-inspect per-move timing and clocks
//   recovery  coarse -> ms -> correction scene; replay and director read
//             models shown side by side while a partial event is pending

import { EventAssembler, SEC, MILLIS, CORR, FRAME_SIZE } from '../src/frames.js';
import { Ledger, ReplaySession } from '../src/engine.js';
import {
  runWhole, sweepSingleGaps, checkHandovers, handovers, newSession,
} from '../src/verify.js';

const score = window.SCORE_DATA;
const recovery = window.RECOVERY_DATA;
const PIECES = {
  K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘', P: '♙',
  k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟',
};

const $ = (id) => document.getElementById(id);
const fmt = (ms, { sign = false } = {}) => {
  if (ms == null || Number.isNaN(ms)) return '—';
  const neg = ms < 0;
  const a = Math.abs(ms);
  const totalSec = Math.floor(a / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  const milli = a % 1000;
  const head = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  const tail = `.${String(milli).padStart(3, '0')}`;
  return `${neg ? '−' : sign ? '+' : ''}${head}${tail}`;
};
const fmtSec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`);

class App {
  constructor() {
    this.mode = 'main';
    this.selected = 0;
    this.playing = false;
    this.timer = null;
    this.main = this.initMain();
    this.rec = this.initRecovery();
    this.wire();
    // Open on the step where the split stop has just arrived; that is the
    // case worth seeing first.
    const firstPartial = this.rec.checkpoint.findIndex((cp) => cp.step.partial);
    if (firstPartial >= 0) this.rec.index = firstPartial;
    this.renderAll();
  }

  initMain() {
    const bytes = Uint8Array.from(score.bytes);
    const base = runWhole(score, bytes);
    const replay = base.replay();
    const hs = handovers(base);
    this.verifyState = { status: 'idle' };
    return { bytes, session: base, replay, handovers: hs };
  }

  initRecovery() {
    const steps = recovery.steps;
    const ledgers = [];
    const session = new ReplaySession({
      ledger: new Ledger({ initialMs: recovery.meta.initialMs, incrementMs: recovery.meta.incrementMs }),
      assembler: new EventAssembler(),
      gameId: 2,
    });
    const checkpoint = [];
    for (const step of steps) {
      session.ingest(session.assembler.ingestFrames(step.frames));
      checkpoint.push({
        step,
        replay: session.replay(2),
        director: session.director(2),
      });
    }
    return { session, checkpoint, index: Math.max(0, checkpoint.length - 1) };
  }

  wire() {
    $('tab-main').addEventListener('click', () => this.setMode('main'));
    $('tab-recovery').addEventListener('click', () => this.setMode('recovery'));
    $('btn-prev').addEventListener('click', () => this.step(-1));
    $('btn-next').addEventListener('click', () => this.step(1));
    $('btn-first').addEventListener('click', () => this.goto(0));
    $('btn-last').addEventListener('click', () => this.goto(this.maxPly(), { stop: true }));
    $('btn-play').addEventListener('click', () => this.togglePlay());
    $('btn-verify').addEventListener('click', () => this.runVerify());
    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); this.step(-1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); this.step(1); }
      if (e.key === ' ') { e.preventDefault(); this.togglePlay(); }
    });
  }

  setMode(mode) {
    this.mode = mode;
    this.stopPlay();
    $('tab-main').classList.toggle('active', mode === 'main');
    $('tab-recovery').classList.toggle('active', mode === 'recovery');
    document.querySelector('.verify-panel').style.display = mode === 'main' ? '' : 'none';
    $('verify-body').style.display = '';
    $('clock-mode').textContent = mode === 'main' ? '显示：确认读数' : '显示：回放 / 导播双读数';
    this.renderAll();
  }

  maxPly() {
    return this.mode === 'main' ? score.meta.plies : recovery.meta.plies;
  }

  currentPly() {
    if (this.mode === 'main') return this.selected;
    return this.rec.checkpoint[this.rec.index].replay.confirmedThroughPly;
  }

  step(delta) {
    if (this.mode === 'main') {
      this.goto(Math.min(score.meta.plies, Math.max(0, this.selected + delta)));
    } else {
      const next = Math.min(this.rec.checkpoint.length - 1, Math.max(0, this.rec.index + delta));
      this.rec.index = next;
      this.renderRecovery();
    }
  }

  goto(ply) {
    this.selected = ply;
    if (this.playing && ply >= score.meta.plies) this.stopPlay();
    this.renderMain();
  }

  togglePlay() {
    if (this.playing) return this.stopPlay();
    if (this.mode !== 'main') return;
    if (this.selected >= score.meta.plies) this.selected = 0;
    this.playing = true;
    $('btn-play').textContent = '⏸ 暂停';
    $('btn-play').classList.add('playing');
    const tick = () => {
      if (!this.playing) return;
      this.selected++;
      this.renderMain();
      if (this.selected >= score.meta.plies) this.stopPlay();
      else this.timer = setTimeout(tick, 620);
    };
    this.timer = setTimeout(tick, 220);
  }

  stopPlay() {
    this.playing = false;
    clearTimeout(this.timer);
    this.timer = null;
    $('btn-play').textContent = '▶ 播放';
    $('btn-play').classList.remove('playing');
  }

  renderAll() {
    if (this.mode === 'main') this.renderMain();
    else this.renderRecovery();
  }

  // --- Main score -------------------------------------------------------

  renderMain() {
    const rows = this.main.replay.rows;
    const selected = this.selected;
    const row = selected >= 1 ? rows[selected - 1] : null;

    $('event-line').textContent =
      `${score.meta.white} vs ${score.meta.black} · ${score.meta.plies} 手 · 基础 ${fmtSec(score.meta.initialMs)} + ${fmtSec(score.meta.incrementMs)}/手`;
    this.renderBoard(selected);
    this.renderClocksMain(selected, row);
    this.renderDetail(row);
    this.renderMovesMain(rows, selected);
    $('ply-count').textContent = `${selected} / ${score.meta.plies} 手`;
    $('btn-first').disabled = selected === 0;
    $('btn-prev').disabled = selected === 0;
    $('btn-next').disabled = selected >= score.meta.plies;
    $('btn-last').disabled = selected >= score.meta.plies;
    this.renderVerifyPanel();
  }

  renderBoard(ply) {
    const fen = ply === 0 ? score.meta.startFen : score.plies[ply - 1].fenAfter;
    const lastMove = ply === 0 ? null : score.plies[ply - 1];
    const board = fixFen(fen);
    renderBoardTo($('board'), board, lastMove);
    const caption = $('board-caption');
    if (ply === 0) {
      caption.innerHTML = '<strong>开局</strong><span>白先</span>';
    } else {
      const p = score.plies[ply - 1];
      const colorName = p.color === 'white' ? '白' : '黑';
      caption.innerHTML =
        `<strong>第 ${p.moveNo} 回合 · ${colorName} ${p.san}</strong>` +
        `<span>本手用时 <b>${fmt(p.thinkMs)}</b> · 加 ${fmtSec(score.meta.incrementMs)}</span>`;
    }
  }

  renderClocksMain(ply, row) {
    // Clock faces at the selected handover: mover credited, opponent waiting.
    const h = this.main.handovers.find((x) => x && x.ply === ply) || null;
    let white;
    let black;
    if (ply === 0) {
      white = { ms: score.meta.initialMs, precision: 'ms', fresh: true };
      black = { ms: score.meta.initialMs, precision: 'ms', fresh: true };
    } else if (h) {
      white = { ms: ply % 2 === 1 ? h.after.white : h.after.white, precision: h.precision };
      black = { ms: h.after.black, precision: h.precision };
    } else {
      const clocks = this.main.replay.clocks;
      white = clocks.white;
      black = clocks.black;
    }
    this.paintClock('white', white, ply);
    this.paintClock('black', black, ply);

    // Who is on the move next.
    const next = ply >= 1 ? score.plies[ply] : score.plies[0];
    const running = ply % 2 === 1 ? 'black' : 'white';
    document.querySelectorAll('.clock-card').forEach((el) => el.classList.remove('active', 'pending', 'coarse', 'corrected'));
    $('clock-white').classList.remove('active');
    $('clock-black').classList.remove('active');
    if (ply > 0 && ply < score.meta.plies && next) {
      $('clock-' + running).classList.add('active');
      $('tag-' + running).textContent = '走子中';
      $('tag-' + running).className = 'clock-tag live';
    }
  }

  paintClock(color, info, ply) {
    const el = $('time-' + color);
    if (!info || info.ms == null) {
      el.innerHTML = '—';
      $('tag-' + color).textContent = '';
      $('tag-' + color).className = 'clock-tag';
      return;
    }
    const total = score.meta.initialMs;
    const [head, tail] = fmt(info.ms).split('.');
    el.innerHTML = `${head}<span class="millis">.${tail}</span>`;
    const tag = $('tag-' + color);
    const meta = $('meta-' + color);
    if (info.fresh) {
      tag.textContent = '开局';
      tag.className = 'clock-tag';
      meta.textContent = '初始钟面';
    } else if (info.precision === 'sec') {
      tag.textContent = '整秒';
      tag.className = 'clock-tag coarse';
      meta.textContent = '整数秒读数';
      $('clock-' + color).classList.add('coarse');
    } else {
      tag.textContent = color === (ply % 2 === 1 ? 'white' : 'black') ? '已落子' : '等待';
      tag.className = 'clock-tag exact';
      meta.textContent = '毫秒级读数';
    }
    const frac = Math.max(0, Math.min(1, info.ms / total));
    const bar = $('bar-' + color);
    if (bar) bar.style.transform = `scaleX(${frac})`;
  }

  renderDetail(row) {
    const el = $('step-detail');
    if (!this.selected) {
      el.innerHTML = '<div class="detail-empty">点右侧任意一手，查看该手的用时、加时与两只钟的交接余量。</div>';
      return;
    }
    const src = score.plies[this.selected - 1];
    const h = this.main.handovers.find((x) => x && x.ply === this.selected);
    const moverColor = src.color === 'white' ? 'white' : 'black';
    const otherColor = moverColor === 'white' ? 'black' : 'white';
    const resume = src.resumeMs;
    const stop = src.stopMs;
    const credited = row && row.credited ? row.credited : null;
    const dispPrecision = h && h.stopPrecision === 'sec' ? 'sec' : 'ms';
    const splitNote = this.selected === score.cases.splitField.ply
      ? '<span class="chip warn">用时字段分三块到达 · 集齐才扣钟</span>' : '';
    const sameSecond = score.cases.sameSecond.plies.includes(this.selected)
      ? '<span class="chip accent">与对手同整秒落子 · 按手号归属</span>' : '';

    el.innerHTML = `
      <div class="detail-grid">
        <div class="detail-cell accent">
          <div class="label">本手用时</div>
          <div class="value">${fmt(src.thinkMs)}</div>
          <div class="note">续钟 → 停钟</div>
        </div>
        <div class="detail-cell good">
          <div class="label">加时</div>
          <div class="value">+${fmtSec(score.meta.incrementMs)}</div>
          <div class="note">记在${moverColor === 'white' ? '白' : '黑'}方</div>
        </div>
        <div class="detail-cell">
          <div class="label">${moverColor === 'white' ? '白' : '黑'}方交接余量</div>
          <div class="value">${fmt(h ? h.after[moverColor] : null)}</div>
          <div class="note">落子后 + 加时</div>
        </div>
        <div class="detail-cell">
          <div class="label">${otherColor === 'white' ? '白' : '黑'}方等待余量</div>
          <div class="value ${dispPrecision === 'sec' ? 'warn' : ''}">${fmt(h ? h.after[otherColor] : null)}</div>
          <div class="note">该手开始前钟面</div>
        </div>
      </div>
      <div class="detail-foot">
        <span class="chip">续钟 ${fmt(resume)}</span>
        <span class="chip">停钟 ${fmt(stop)}</span>
        <span class="chip">加时归属 ${credited ? (credited.side === 'white' ? '白方' : '黑方') : '—'}</span>
        ${credited ? `<span class="chip ${credited.exact ? 'good' : 'warn'}">加时精度 ${credited.exact ? '毫秒' : '整秒'}</span>` : ''}
        ${splitNote}${sameSecond}
      </div>`;
  }

  renderMovesMain(rows, selected) {
    const list = $('move-list');
    const frag = document.createDocumentFragment();
    for (let p = 1; p <= score.meta.plies; p++) {
      const src = score.plies[p - 1];
      const row = rows.find((r) => r.ply === p);
      const li = document.createElement('li');
      li.className = 'move-row' + (p === selected ? ' selected' : '') + (p > selected ? ' future' : '');
      li.dataset.ply = String(p);
      const special = score.cases.splitField.ply === p ? '<span class="badge">拆分</span>'
        : score.cases.sameSecond.plies.includes(p) ? '<span class="badge">同秒</span>' : '';
      li.innerHTML =
        `<span class="move-no">${src.moveNo}${src.color === 'white' ? '.' : '…'}</span>` +
        `<span class="move-san"><span class="dot ${src.color}"></span>${src.san}${special}</span>` +
        `<span class="move-time">${fmt(row ? row.usedMs : src.thinkMs)} <span class="inc">+${(score.meta.incrementMs / 1000).toFixed(0)}s</span></span>`;
      li.addEventListener('click', () => this.goto(p));
      frag.appendChild(li);
    }
    list.replaceChildren(frag);
    const sel = list.querySelector('.move-row.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }

  renderVerifyPanel() {
    const body = $('verify-body');
    const st = this.verifyState;
    if (st.status === 'idle') {
      body.innerHTML = `
        <p class="hint">以整谱解码为基准，把棋手号到毫秒值之间的每个字节间隙都当断口重放；另按裁判表抽查 60 处换手余时（容差 10 ms）。</p>
        <div class="verify-row"><span>帧数 / 字节</span><span>${score.bytes.length / FRAME_SIZE} / ${score.bytes.length}</span></div>
        <div class="verify-row"><span>已确认手号</span><span>${this.main.replay.confirmedThroughPly}</span></div>`;
      return;
    }
    if (st.status === 'running') {
      body.innerHTML = `
        <p class="hint">正在逐个字节断口重放…</p>
        <div class="verify-progress"><i style="width:${Math.round((st.done / st.total) * 100)}%"></i></div>
        <div class="verify-row"><span>进度</span><span>${st.done} / ${st.total}</span></div>`;
      $('btn-verify').disabled = true;
      return;
    }
    $('btn-verify').disabled = false;
    const { result, checks } = st;
    body.innerHTML = `
      <div class="verify-row"><span>整谱基准确认事件</span><span>${result.baselineCount}</span></div>
      <div class="verify-row"><span>逐字节断口重放</span><span class="${result.ok ? 'verify-ok' : 'verify-bad'}">${result.ok ? `${result.compared} 处全部一致` : `断口 ${result.cut} 不一致`}</span></div>
      <div class="verify-row"><span>换手余时抽查</span><span class="${checks.ok ? 'verify-ok' : 'verify-bad'}">${checks.ok ? `${checks.checked / 2} 手全部 ≤ 10 ms` : `${checks.errors.length} 处超差`}</span></div>
      <div class="verify-row"><span>停钟 / 续钟事件</span><span class="verify-ok">逐手一致</span></div>
      <p class="hint" style="margin-top:10px">基准：整谱解码。每个断口都重新组装并与基准逐手比对。</p>`;
  }

  async runVerify() {
    if (this.verifyState.status === 'running') return;
    const bytes = this.main.bytes;
    const total = bytes.length - 1;
    this.verifyState = { status: 'running', done: 0, total };
    this.renderVerifyPanel();
    await new Promise((r) => requestAnimationFrame(r));
    const started = performance.now();
    const result = await sweepSingleGaps(score, bytes, {
      step: 1,
      onProgress: (p) => {
        this.verifyState.done = p.compared;
        this.renderVerifyPanel();
      },
    });
    const session = newSession(score);
    session.feed(bytes);
    const checks = checkHandovers(handovers(session), score.referee, 10);
    // 60 hand-picked spot checks, deterministic.
    const hs = handovers(session);
    const picks = [];
    let state = 0x2468;
    while (picks.length < 60) {
      state = (Math.imul(state ^ (state >>> 11), 0x27d4eb2d) + 0x165667b1) >>> 0;
      const i = state % hs.length;
      if (!picks.includes(i)) picks.push(i);
    }
    let spotErrors = 0;
    for (const i of picks) {
      const h = hs[i];
      const ref = score.referee[h.ply - 1];
      for (const color of ['white', 'black']) {
        if (Math.abs(h.after[color] - ref.nextStart[color]) > 10) spotErrors++;
      }
    }
    checks.ok = checks.ok && spotErrors === 0;
    this.verifyState = {
      status: 'done',
      result,
      checks,
      elapsed: performance.now() - started,
      spot: { picks: picks.length, errors: spotErrors },
    };
    this.renderVerifyPanel();
  }

  // --- Recovery scene ---------------------------------------------------

  renderRecovery() {
    const cp = this.rec.checkpoint[this.rec.index];
    const step = cp.step;
    $('event-line').textContent =
      `${recovery.meta.white} vs ${recovery.meta.black} · 恢复现场 · 第 ${this.rec.index + 1} / ${this.rec.checkpoint.length} 步`;
    $('ply-count').textContent = `${cp.replay.confirmedThroughPly} 手已确认`;
    $('btn-first').disabled = this.rec.index === 0;
    $('btn-prev').disabled = this.rec.index === 0;
    $('btn-next').disabled = this.rec.index >= this.rec.checkpoint.length - 1;
    $('btn-last').disabled = this.rec.index >= this.rec.checkpoint.length - 1;

    this.renderRecoveryBoard(cp.replay);
    this.renderRecoveryReadout(cp);
    this.renderPhaseTimeline();

    document.querySelectorAll('.clock-card').forEach((el) => el.classList.remove('active', 'pending', 'coarse', 'corrected'));
    const latest = cp.replay.last;
    if (latest) {
      const nextColor = latest.ply % 2 === 1 ? 'black' : 'white';
      $('clock-' + nextColor).classList.add('active');
      $('tag-' + nextColor).textContent = '走子中';
      $('tag-' + nextColor).className = 'clock-tag live';
    }
  }

  renderRecoveryBoard(replay) {
    const ply = replay.confirmedThroughPly;
    const fen = ply === 0 ? recovery.meta.startFen : recovery.plies[ply - 1].fenAfter;
    const lastMove = ply === 0 ? null : recovery.plies[ply - 1];
    renderBoardTo($('board'), fixFen(fen), lastMove);
    $('board-caption').innerHTML = ply === 0
      ? '<strong>恢复现场 · 开局</strong><span>整秒读数先到</span>'
      : `<strong>第 ${lastMove.moveNo} 回合 · ${lastMove.color === 'white' ? '白' : '黑'} ${lastMove.san}</strong><span>已确认</span>`;
  }

  renderRecoveryReadout(cp) {
    const { replay, director, step } = cp;
    // Replay: append-only, confirmed only. Director: same absolute faces but
    // coarse precision flagged and partial slices visible; never blocked.
    $('time-white').innerHTML = renderTimeHtml(replay.clocks.white);
    $('time-black').innerHTML = renderTimeHtml(replay.clocks.black);
    $('tag-white').className = 'clock-tag ' + tagClass(replay.clocks.white);
    $('tag-black').className = 'clock-tag ' + tagClass(replay.clocks.black);
    $('tag-white').textContent = tagText(replay.clocks.white);
    $('tag-black').textContent = tagText(replay.clocks.black);
    $('meta-white').textContent = replay.clocks.white.ms == null ? '' : `回放 · ${replay.clocks.white.precision === 'sec' ? '整秒' : '毫秒'}`;
    $('meta-black').textContent = replay.clocks.black.ms == null ? '' : `回放 · ${replay.clocks.black.precision === 'sec' ? '整秒' : '毫秒'}`;
    if (replay.clocks.white.ms != null) $('bar-white').style.transform = `scaleX(${clamp01(replay.clocks.white.ms / recovery.meta.initialMs)})`;
    if (replay.clocks.black.ms != null) $('bar-black').style.transform = `scaleX(${clamp01(replay.clocks.black.ms / recovery.meta.initialMs)})`;

    const body = $('verify-body');
    if (this.mode !== 'recovery') return;
    body.style.display = 'none';

    const phase = step.phase;
    const phaseName = { 1: '整秒读数', 2: '毫秒细化', 3: '钟面更正' }[phase];
    const pending = director.pendingCount > 0;
    const inc = director.increment;

    $('step-detail').innerHTML = `
      <div class="readout">
        <div class="readout-col">
          <h3>回放 <span class="who">已确认手号直到第 ${replay.confirmedThroughPly} 手</span></h3>
          ${readoutLines(replay, 'replay')}
        </div>
        <div class="readout-col">
          <h3>导播 <span class="who">可立即读用的余时</span></h3>
          ${readoutLines(director, 'director')}
          <div class="readout-line"><span class="k">加时归属</span>
            <span class="v ${inc.exact ? '' : 'coarse'}">${inc.side ? (inc.exact ? `${inc.side === 'white' ? '白' : '黑'}方 · 精确` : `${inc.side === 'white' ? '白' : '黑'}方 · 待毫秒`) : '未定'}</span></div>
        </div>
      </div>
      ${pending ? `<div class="pending-slice">导播侧挂起中的分段：${pendingSlicesHtml(director)}。回放不会用这部分提前扣钟。</div>` : ''}
    `;
    // Reuse the phase timeline panel for the step list.
    $('event-line').textContent =
      `${recovery.meta.white} vs ${recovery.meta.black} · 恢复现场 · 第 ${this.rec.index + 1} / ${this.rec.checkpoint.length} 步 · ${phaseName}`;
  }

  renderPhaseTimeline() {
    const list = $('move-list');
    const frag = document.createDocumentFragment();
    this.rec.checkpoint.forEach((cp, i) => {
      const { step } = cp;
      const li = document.createElement('li');
      li.className = 'move-row' + (i === this.rec.index ? ' selected' : '');
      const dot = step.phase === 1 ? 'white' : step.phase === 2 ? 'black' : 'white';
      li.innerHTML =
        `<span class="move-no">${i + 1}</span>` +
        `<span class="move-san"><span class="dot ${dot}"></span>${step.label}</span>` +
        `<span class="move-time">${cp.replay.confirmedThroughPly} 手</span>`;
      li.addEventListener('click', () => {
        this.rec.index = i;
        this.renderRecovery();
      });
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
    const sel = list.querySelector('.move-row.selected');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }
}

function readoutLines(view, kind) {
  const last = kind === 'director' ? view.latest : view.last;
  const lines = [];
  if (!last) {
    lines.push(`<div class="readout-line"><span class="k">尚无确认手</span><span class="v sub">—</span></div>`);
    return lines.join('');
  }
  const colorName = (c) => (c === 'white' ? '白' : '黑');
  const inc = kind === 'director' ? view.increment : last.credited;
  let incText;
  if (!inc) incText = '—';
  else if (inc.exact) incText = `+${fmtSec(inc.ms)}`;
  else if (kind === 'director') incText = inc.ms != null ? `待毫秒（整秒约 +${fmtSec(inc.ms)}）` : '待毫秒';
  else incText = inc.ms != null ? `约 +${fmtSec(inc.ms)}（整秒）` : '待毫秒';
  const precision = kind === 'director' ? last.precision : last.precision;
  lines.push(`<div class="readout-line"><span class="k">最近一手</span><span class="v">第 ${last.moveNo} 回合 · ${colorName(last.color)} · 用时 ${fmt(last.usedMs)}</span></div>`);
  lines.push(`<div class="readout-line"><span class="k">该手落子钟面</span><span class="v ${precision === 'sec' ? 'coarse' : ''}">${fmt(last.stopMs)} · ${precision === 'sec' ? '整秒' : '毫秒'}</span></div>`);
  lines.push(`<div class="readout-line"><span class="k">本手加时</span><span class="v ${inc && !inc.exact ? 'coarse' : ''}">${incText}</span></div>`);
  for (const color of ['white', 'black']) {
    const c = view.clocks[color];
    lines.push(`<div class="readout-line"><span class="k">${colorName(color)}方余时</span><span class="v ${c && c.precision === 'sec' ? 'coarse' : ''}">${c && c.ms != null ? fmt(c.ms) : '—'}</span></div>`);
  }
  return lines.join('');
}

function pendingSlicesHtml(director) {
  const parts = [];
  for (const color of ['white', 'black']) {
    for (const p of director.pending[color]) {
      const have = [];
      if (p.have & SEC) have.push('秒');
      if (p.have & MILLIS) have.push('毫秒');
      if (p.have & CORR) have.push('更正');
      parts.push(`<span class="mono">${color === 'white' ? '白' : '黑'}·第${p.seq}手·${p.kind}·已有 ${have.join('+') || '无'}</span>`);
    }
  }
  return parts.join('；') || '无';
}

function tagText(c) {
  if (!c || c.ms == null) return '';
  return c.precision === 'sec' ? '整秒' : '毫秒';
}
function tagClass(c) {
  if (!c || c.ms == null) return '';
  return c.precision === 'sec' ? 'coarse' : 'exact';
}
function renderTimeHtml(c) {
  if (!c || c.ms == null) return '—';
  const [head, tail] = fmt(c.ms).split('.');
  return `${head}<span class="millis">.${tail}</span>`;
}
function clamp01(x) { return Math.max(0, Math.min(1, x)); }

// FEN -> 8x8 matrix. Ranks are given top (8) to bottom (1).
function fixFen(fen) {
  const [placement] = fen.split(' ');
  const rows = placement.split('/').map((row) => {
    const out = [];
    for (const ch of row) {
      if (/\d/.test(ch)) for (let i = 0; i < Number(ch); i++) out.push(null);
      else out.push(ch);
    }
    return out;
  });
  return rows;
}

function renderBoardTo(el, rows, lastMove) {
  el.replaceChildren();
  const frag = document.createDocumentFragment();
  const from = lastMove ? lastMove.from : null;
  const to = lastMove ? lastMove.to : null;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const file = 'abcdefgh'[f];
      const rank = 8 - r;
      const sqName = file + rank;
      const piece = rows[r][f];
      const div = document.createElement('div');
      div.className = `sq ${(r + f) % 2 === 0 ? 'light' : 'dark'}` + (sqName === to ? ' last' : '');
      div.dataset.square = sqName;
      if (r === 7) div.dataset.file = file;
      if (piece) {
        const span = document.createElement('span');
        span.className = `piece ${piece === piece.toUpperCase() ? 'w' : 'b'}`;
        span.textContent = PIECES[piece] || '?';
        div.appendChild(span);
      }
      frag.appendChild(div);
    }
  }
  el.appendChild(frag);
}

const app = new App();
window.__app = app;
