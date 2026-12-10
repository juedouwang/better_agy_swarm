/* SPDX-License-Identifier: MIT — Original Better Swarm Overview, Living Hive, Mention Graph & Replay View. */
(() => {
  'use strict';

  const rootGlobal = typeof window !== 'undefined' ? window : globalThis;
  const STYLE_ID = 'bswarm-hive-view-css';
  const HV_W = 880, HV_H = 500;
  const GR_W = 880, GR_H = 420;

  const STATE_META = {
    queued:    { label: '排队中', bee: 'idle',    cls: 'muted' },
    active:    { label: '进行中', bee: 'working', cls: 'info' },
    review:    { label: '待审查', bee: 'review',  cls: 'warn' },
    blocked:   { label: '已阻塞', bee: 'wait',    cls: 'warn' },
    failed:    { label: '已失败', bee: 'issue',   cls: 'bad' },
    cancelled: { label: '已取消', bee: 'retired', cls: 'muted' },
    done:      { label: '已完成', bee: 'done',    cls: 'ok' },
  };
  const BEE_LABEL = {
    working: '工作中',
    review:  '待审查',
    wait:    '已阻塞',
    issue:   '运行异常',
    done:    '已完成',
    idle:    '待命',
    retired: '已取消',
    unborn:  '未加入',
  };
  const ENGINE_LABEL = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude: 'Claude',
    dsh: 'DSH',
    opencode: 'OpenCode',
    pi: 'Pi',
  };
  const ENGINE_COLOR = {
    antigravity: '#a78bfa',
    codex: '#f4f1e8',
    claude: '#d58363',
    dsh: '#4b9cdd',
    opencode: '#7c8ba6',
    pi: '#b2cf86',
  };

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const safeHex = (v, fb = '#7aa2f7') => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim() : fb);
  const clip = (s, n = 96) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1))}…`;
  };
  const isWorkerMember = m => Boolean(m && m.name && m.name !== 'coordinator' && m.role !== 'coordinator' && !m.narrator && !m.roleWorker && (!m.role || m.role === 'worker'));

  function getMembersList(snap) {
    if (!snap) return [];
    if (Array.isArray(snap.members)) return snap.members;
    if (snap.swarm?.members && typeof snap.swarm.members === 'object') return Object.values(snap.swarm.members);
    return [];
  }

  let styleInjected = false;
  function ensureStyles() {
    if (styleInjected || typeof document === 'undefined' || !document.head) return;
    styleInjected = true;
    if (typeof document.getElementById === 'function' && document.getElementById(STYLE_ID)) return;
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = [
      ':where(.ov-wrap){display:flex;flex-direction:column;gap:14px}',
      ':where(.ov-hero){padding:14px 16px;border:1px solid var(--sw-line,rgba(128,128,128,.2));border-radius:var(--r-lg,10px);background:var(--sw-card,#1b1e23);display:flex;flex-direction:column;gap:10px}',
      ':where(.ov-hero-top){display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      ':where(.ov-hero-title){display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      ':where(.ov-hero-title h2){margin:0;font-size:15px;font-weight:600}',
      ':where(.ov-eyebrow){font-size:11px;font-weight:600;color:var(--sw-fg-muted,#929aa6);letter-spacing:.04em}',
      ':where(.ov-ratio){font:700 18px/1.1 var(--sw-mono,monospace);color:var(--sw-fg,#eceef2)}',
      ':where(.ov-bar){height:7px;border-radius:999px;background:var(--sw-fill,rgba(128,128,128,.16));overflow:hidden}',
      ':where(.ov-bar-fill){height:100%;border-radius:999px;background:linear-gradient(90deg,var(--sw-primary,#4da3ff),var(--sw-success,#6fc274));transition:width .25s ease}',
      ':where(.ov-badges){display:flex;flex-wrap:wrap;gap:6px}',
      ':where(.ov-alerts){display:flex;flex-direction:column;gap:6px}',
      ':where(.ov-alert){display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 11px;border-radius:var(--r-md,8px);border:1px solid var(--sw-line,rgba(128,128,128,.2));background:var(--sw-card,#1b1e23);font-size:12px}',
      ':where(.ov-sec-head){display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}',
      ':where(.ov-sec-head h3){margin:0;font-size:13px;font-weight:600}',
      ':where(.ov-threads){display:flex;flex-direction:column;gap:10px}',
      ':where(.ov-thread){border:1px solid var(--sw-line,rgba(128,128,128,.2));border-radius:var(--r-lg,10px);background:var(--sw-card,#1b1e23);padding:12px;display:flex;flex-direction:column;gap:8px}',
      ':where(.ov-thread-head){display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      ':where(.ov-ws-list){display:grid;grid-template-columns:repeat(auto-fill,minmax(min(280px,100%),1fr));gap:8px}',
      ':where(.ov-ws){border:1px solid var(--sw-line,rgba(128,128,128,.18));border-radius:var(--r-md,8px);background:var(--sw-field,rgba(128,128,128,.06));padding:10px;display:flex;flex-direction:column;gap:7px}',
      ':where(.ov-ws-head){display:flex;align-items:center;justify-content:space-between;gap:6px}',
      ':where(.ov-ws-title){font-size:12.5px;font-weight:600;color:var(--sw-fg,#eceef2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      ':where(.ov-ws-note){margin:0;font-size:11.5px;color:var(--sw-fg-muted,#929aa6);line-height:1.4;overflow-wrap:anywhere}',
      ':where(.ov-ws-foot){display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-top:auto;padding-top:4px}',
      '.ov-accept-btn{min-height:24px;padding:2px 9px;border:0;border-radius:6px;background:var(--sw-success,#3e8e41);color:#fff;font-size:11.5px;font-weight:600;cursor:pointer}',
      '.ov-accept-btn:hover{filter:brightness(1.08)}',
      ':where(.ov-team){display:flex;flex-wrap:wrap;gap:8px}',
      '.ov-member{display:inline-flex;flex-direction:column;align-items:center;gap:3px;width:82px;padding:7px 5px;border:1px solid var(--sw-line,rgba(128,128,128,.2));border-radius:var(--r-md,8px);background:var(--sw-card,#1b1e23);cursor:pointer;text-align:center}',
      '.ov-member:hover{border-color:var(--sw-primary,#4da3ff);background:var(--sw-hover,rgba(128,128,128,.08))}',
      ':where(.hv){display:flex;flex-direction:column;gap:8px;position:relative}',
      ':where(.hv-sum){display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:var(--r-md,8px);border:1px solid var(--sw-line,rgba(128,128,128,.2));background:var(--sw-card,#1b1e23);font-size:12px}',
      ':where(.hv-view){position:relative;border:1px solid var(--sw-line,rgba(128,128,128,.2));border-radius:var(--r-lg,10px);background:radial-gradient(circle at 50% 45%,rgba(125,155,255,.07),transparent 65%),var(--sw-field,rgba(128,128,128,.06));overflow:hidden;min-height:360px}',
      '.hv-stage{position:relative;width:100%;aspect-ratio:880 / 500;min-height:340px;transform-origin:center center;transition:transform .16s ease}',
      '.hv-svg{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none}',
      '.hv-bees{position:absolute;inset:0;pointer-events:none}',
      '.hv-bee{position:absolute;transform:translate(-50%,-50%);pointer-events:auto;display:inline-flex;flex-direction:column;align-items:center;gap:3px;padding:5px 7px;border-radius:10px;border:1px solid var(--sw-card-border,rgba(128,128,128,.25));background:var(--sw-card,#1b1e23);color:var(--sw-fg,#eceef2);cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.16);transition:transform .12s ease,border-color .12s ease}',
      '.hv-bee:hover,.hv-bee.is-selected{border-color:var(--sw-primary,#4da3ff);transform:translate(-50%,-52%) scale(1.04);z-index:4}',
      '.hv-bee.working{border-color:rgba(77,163,255,.65)}',
      '.hv-bee.review{border-color:rgba(226,185,76,.7)}',
      '.hv-bee.wait{border-color:rgba(245,158,11,.75)}',
      '.hv-bee.issue{border-color:rgba(239,107,107,.8)}',
      '.hv-bee.done{border-color:rgba(111,194,116,.7)}',
      '.hv-bee.retired,.hv-bee.unborn{opacity:.46}',
      '.hv-bee-name{font-size:11px;font-weight:600;max-width:86px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.hv-bee-st{font-size:9.5px;color:var(--sw-fg-muted,#929aa6);white-space:nowrap}',
      '.hv-zoom{position:absolute;right:10px;bottom:10px;z-index:6;display:inline-flex;gap:3px;padding:3px;border-radius:8px;border:1px solid var(--sw-line,rgba(128,128,128,.25));background:var(--sw-card,#1b1e23)}',
      '.hv-zoom button{min-width:26px;height:24px;min-height:24px;padding:0 7px;border:0;border-radius:5px;background:transparent;color:var(--sw-fg-2,#c7ccd4);font-size:11.5px;cursor:pointer}',
      '.hv-zoom button:hover{background:var(--sw-hover,rgba(128,128,128,.12))}',
      '.hv-card{position:absolute;left:12px;bottom:12px;z-index:6;width:min(300px,calc(100% - 120px));padding:10px 12px;border-radius:10px;border:1px solid var(--sw-card-border,rgba(128,128,128,.28));background:var(--sw-card,#1b1e23);box-shadow:0 8px 24px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:6px;font-size:12px}',
      ':where(.hv-graph-wrap){border:1px solid var(--sw-line,rgba(128,128,128,.2));border-radius:var(--r-lg,10px);background:var(--sw-field,rgba(128,128,128,.06));padding:8px;overflow:hidden}',
      ':where(.hv-graph-svg){display:block;width:100%;height:auto}',
    ].join('');
    if (typeof document.head.prepend === 'function') document.head.prepend(el);
    else if (typeof document.head.appendChild === 'function') document.head.appendChild(el);
  }

  function spriteHtml(m, visualState, size = 'md') {
    const creatures = rootGlobal.BetterSwarmCreatures;
    const isQueen = m.name === 'coordinator' || m.role === 'coordinator';
    const cState = visualState === 'working' ? 'working'
      : visualState === 'issue' ? 'error'
      : visualState === 'wait' ? 'waiting_on'
      : visualState === 'idle' || visualState === 'unborn' ? 'parked'
      : visualState === 'retired' ? 'killed'
      : 'landed';
    if (creatures?.render) {
      return creatures.render({
        visual: m.visual,
        status: cState,
        queen: isQueen,
        size,
        engine: m.engine,
        name: m.name,
        taskState: m.taskState,
      });
    }
    const hive = rootGlobal.SwarmHive;
    const src = hive?.beeSrc ? hive.beeSrc(m.name, cState) : (hive?.beeSrcForEngine ? hive.beeSrcForEngine(m.engine, m.visual?.color, cState) : '');
    const px = size === 'lg' ? 44 : size === 'sm' ? 24 : 34;
    const py = Math.round((px * 18) / 22);
    if (src) return `<img class="hv-sprite" src="${esc(src)}" width="${px}" height="${py}" alt="" style="image-rendering:pixelated">`;
    const col = isQueen ? '#f5bd38' : safeHex(m.visual?.color || ENGINE_COLOR[m.engine], '#a78bfa');
    return `<svg class="hv-sprite-dot" width="${px}" height="${py}" viewBox="0 0 22 18" aria-hidden="true"><rect x="4" y="4" width="14" height="10" rx="5" fill="${col}"/></svg>`;
  }

  function beeVisualFromState(taskState, rawStatus, procStatus, { replay = false, born = true } = {}) {
    if (!born) return 'unborn';
    if (taskState === 'cancelled' || rawStatus === 'killed' || procStatus === 'killed') return 'retired';
    if (taskState === 'done') return 'done';
    if (taskState === 'review') return 'review';
    if (taskState === 'failed' || rawStatus === 'error' || procStatus === 'error') return 'issue';
    if (taskState === 'blocked') return 'wait';
    if (procStatus === 'working' || rawStatus === 'working') return 'working';
    if (replay && taskState === 'active') return 'working';
    return 'idle';
  }

  function summarizeCounts(workerRecords, snapTaskSummary, isReplay) {
    if (!isReplay && snapTaskSummary && typeof snapTaskSummary === 'object' && Number.isFinite(snapTaskSummary.total)) {
      return {
        queued: Number(snapTaskSummary.queued) || 0,
        active: Number(snapTaskSummary.active) || 0,
        review: Number(snapTaskSummary.review) || 0,
        done: Number(snapTaskSummary.done) || 0,
        blocked: Number(snapTaskSummary.blocked) || 0,
        failed: Number(snapTaskSummary.failed) || 0,
        cancelled: Number(snapTaskSummary.cancelled) || 0,
        total: Number(snapTaskSummary.total) || 0,
      };
    }
    const counts = { queued: 0, active: 0, review: 0, done: 0, blocked: 0, failed: 0, cancelled: 0, total: workerRecords.length };
    for (const rec of workerRecords) {
      const ts = rec.taskState || 'queued';
      if (Object.hasOwn(counts, ts)) counts[ts]++;
    }
    return counts;
  }

  function statesFor(snap, opts = {}) {
    const membersList = getMembersList(snap);
    const byNameRaw = new Map(membersList.map(m => [m.name, m]));
    const workers = membersList.filter(isWorkerMember);
    const hasSeq = opts && opts.seq !== undefined && opts.seq !== null && Number.isFinite(Number(opts.seq));

    if (!hasSeq) {
      const members = {};
      const workerRecords = [];
      for (const m of membersList) {
        const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
        const rawStatus = m.rawStatus || m.status || 'waiting';
        const procStatus = m.status || 'waiting';
        if (isCoord) {
          const vs = snap?.closed ? 'idle' : (rawStatus === 'error' || procStatus === 'error') ? 'issue' : (procStatus === 'working' ? 'working' : 'idle');
          members[m.name] = {
            name: m.name, role: m.role || 'coordinator', taskState: null,
            rawStatus, status: procStatus, blockedOn: null, note: null,
            visualState: vs, born: true,
          };
          continue;
        }
        const taskState = m.taskState || (m.killed || rawStatus === 'killed' ? 'cancelled' : rawStatus === 'error' ? 'failed' : procStatus === 'working' ? 'active' : 'queued');
        const blockedOn = taskState === 'blocked' ? (m.blockedOn || m.waitingOn || 'coordinator') : null;
        const visualState = beeVisualFromState(taskState, rawStatus, procStatus, { replay: false, born: true });
        const rec = {
          name: m.name,
          role: m.role || 'worker',
          taskState,
          rawStatus,
          status: procStatus,
          blockedOn,
          note: m.taskNote || m.errorSummary || m.failure?.text || null,
          visualState,
          born: true,
        };
        members[m.name] = rec;
        if (isWorkerMember(m)) workerRecords.push(rec);
      }
      const counts = summarizeCounts(workerRecords, snap?.taskSummary, false);
      return { live: true, seq: Number(snap?.head) || 0, members, counts };
    }

    const targetSeq = Math.max(0, Number(opts.seq) || 0);
    const messages = Array.isArray(snap?.messages) ? snap.messages : [];
    const taskEvents = Array.isArray(snap?.taskEvents) ? snap.taskEvents : [];

    // Identify earliest lifecycle seq per worker so unborn workers render cleanly.
    const bornSeq = new Map();
    const bumpBorn = (name, s) => {
      if (!name || !byNameRaw.has(name)) return;
      const cur = bornSeq.get(name);
      if (cur === undefined || s < cur) bornSeq.set(name, s);
    };
    for (const ev of taskEvents) {
      if (!ev || !ev.member) continue;
      if (ev.reason === 'add_member' || ev.from === null || ev.from === undefined) {
        bumpBorn(ev.member, Number(ev.seq) || 0);
      } else {
        bumpBorn(ev.member, Number(ev.seq) || 0);
      }
    }
    for (const msg of messages) {
      if (!msg || (msg.control && typeof msg.control === 'object')) continue;
      const s = Number(msg.seq) || 0;
      const sender = String(msg.agent ?? msg.sender ?? '');
      bumpBorn(sender, s);
      for (const r of msg.recipients || []) bumpBorn(r, s);
    }

    const replayWorkers = new Map();
    for (const w of workers) {
      const bSeq = bornSeq.has(w.name) ? bornSeq.get(w.name) : 0;
      replayWorkers.set(w.name, {
        name: w.name,
        role: w.role || 'worker',
        bornSeq: bSeq,
        born: bSeq <= 0,
        taskState: 'queued',
        blockedOn: null,
        note: null,
        lastSeq: 0,
      });
    }

    const msgBySeq = new Map();
    const evBySeq = new Map();
    const seqSet = new Set();

    for (const msg of messages) {
      if (!msg || (msg.control && typeof msg.control === 'object')) continue;
      const s = Number(msg.seq) || 0;
      if (s > targetSeq) continue;
      seqSet.add(s);
      if (!msgBySeq.has(s)) msgBySeq.set(s, []);
      msgBySeq.get(s).push(msg);
    }
    for (const ev of taskEvents) {
      if (!ev || !ev.member) continue;
      const s = Number(ev.seq) || 0;
      if (s > targetSeq) continue;
      seqSet.add(s);
      if (!evBySeq.has(s)) evBySeq.set(s, []);
      evBySeq.get(s).push(ev);
    }

    const REOPENABLE_FALLBACK = new Set(['review', 'done', 'blocked', 'failed']);
    const sortedSeqs = [...seqSet].sort((a, b) => a - b);

    for (const s of sortedSeqs) {
      for (const rec of replayWorkers.values()) {
        if (!rec.born && rec.bornSeq <= s) rec.born = true;
      }

      // 1. Apply board messages at seq s first
      const sMsgs = msgBySeq.get(s) || [];
      for (const msg of sMsgs) {
        const sender = String(msg.agent ?? msg.sender ?? '');
        const senderRec = replayWorkers.get(sender) || null;
        const senderCancelled = Boolean(senderRec && senderRec.taskState === 'cancelled');
        const msgSignal = msg.taskState || (msg.done === true ? 'review' : null);

        if (!senderCancelled) {
          const updates = msg.taskUpdates && typeof msg.taskUpdates === 'object' ? msg.taskUpdates : null;
          if (!msg.done && !['review', 'blocked', 'failed'].includes(msgSignal)) {
            for (const targetName of msg.recipients || []) {
              if (updates && Object.hasOwn(updates, targetName)) continue;
              const tRec = replayWorkers.get(targetName);
              if (tRec && REOPENABLE_FALLBACK.has(tRec.taskState)) {
                tRec.born = true;
                tRec.taskState = 'active';
                tRec.blockedOn = null;
                tRec.note = null;
                tRec.lastSeq = s;
              }
            }
          }
          if (updates) {
            for (const [targetName, spec] of Object.entries(updates)) {
              const tRec = replayWorkers.get(targetName);
              if (!tRec) continue;
              tRec.born = true;
              if (typeof spec === 'string') {
                tRec.taskState = spec;
                tRec.blockedOn = spec === 'blocked' ? (tRec.blockedOn || 'coordinator') : null;
                if (spec === 'active' || spec === 'queued') tRec.note = null;
              } else if (spec && typeof spec === 'object') {
                const nextSt = spec.state || tRec.taskState;
                tRec.taskState = nextSt;
                tRec.blockedOn = nextSt === 'blocked' ? (spec.blockedOn || tRec.blockedOn || 'coordinator') : null;
                if (spec.note !== undefined) tRec.note = spec.note || null;
                else if (nextSt === 'active' || nextSt === 'queued') tRec.note = null;
              }
              tRec.lastSeq = s;
            }
          }
        }

        if (senderRec && !senderCancelled) {
          senderRec.born = true;
          if (msgSignal === 'review') {
            senderRec.taskState = 'review';
            senderRec.blockedOn = null;
            senderRec.note = null;
          } else if (msgSignal === 'blocked') {
            senderRec.taskState = 'blocked';
            senderRec.blockedOn = msg.blockedOn || (Array.isArray(msg.recipients) && msg.recipients[0]) || 'coordinator';
            senderRec.note = msg.text || null;
          } else if (msgSignal === 'failed') {
            senderRec.taskState = 'failed';
            senderRec.blockedOn = null;
            senderRec.note = msg.text || null;
          } else if (msgSignal === 'done') {
            senderRec.taskState = 'done';
            senderRec.blockedOn = null;
            senderRec.note = null;
          } else if (msgSignal === 'active' || ['queued', 'review', 'done', 'blocked', 'failed'].includes(senderRec.taskState)) {
            senderRec.taskState = 'active';
            senderRec.blockedOn = null;
            senderRec.note = null;
          }
          senderRec.lastSeq = s;
        }
      }

      // 2. Apply taskEvents at seq s in append order
      const sEvs = evBySeq.get(s) || [];
      for (const ev of sEvs) {
        const tRec = replayWorkers.get(ev.member);
        if (!tRec) continue;
        tRec.born = true;
        const nextSt = ev.to || tRec.taskState;
        tRec.taskState = nextSt;
        if (nextSt === 'blocked') {
          tRec.blockedOn = ev.blockedOn || tRec.blockedOn || 'coordinator';
        } else {
          tRec.blockedOn = null;
        }
        if (ev.note !== undefined) {
          tRec.note = ev.note || null;
        } else if (nextSt === 'active' || nextSt === 'queued') {
          tRec.note = null;
        }
        tRec.lastSeq = s;
      }
    }

    const members = {};
    const workerRecords = [];
    const coordRaw = byNameRaw.get('coordinator');
    if (coordRaw) {
      const activeAtSeq = (msgBySeq.get(targetSeq) || []).some(m => (m.agent ?? m.sender) === 'coordinator');
      members.coordinator = {
        name: 'coordinator',
        role: 'coordinator',
        taskState: null,
        rawStatus: coordRaw.rawStatus || coordRaw.status || 'waiting',
        status: activeAtSeq ? 'working' : 'waiting',
        blockedOn: null,
        note: null,
        visualState: activeAtSeq ? 'working' : 'idle',
        born: true,
      };
    }
    for (const w of workers) {
      const rec = replayWorkers.get(w.name);
      const visualState = beeVisualFromState(rec.taskState, 'waiting', 'waiting', { replay: true, born: rec.born });
      const out = {
        name: w.name,
        role: w.role || 'worker',
        taskState: rec.born ? rec.taskState : 'queued',
        rawStatus: rec.taskState === 'failed' ? 'error' : rec.taskState === 'cancelled' ? 'killed' : 'waiting',
        status: rec.taskState === 'active' && rec.born ? 'working' : 'waiting',
        blockedOn: rec.taskState === 'blocked' ? (rec.blockedOn || 'coordinator') : null,
        note: rec.note,
        visualState,
        born: rec.born,
      };
      members[w.name] = out;
      workerRecords.push(out);
    }

    const counts = summarizeCounts(workerRecords, null, true);
    return { live: false, seq: targetSeq, members, counts };
  }

  function buildMemberChips(names, byName) {
    return (names || []).map(name => {
      const m = byName.get(name);
      const eng = m?.engine || '';
      const acc = safeHex(m?.variantAccent || m?.visual?.accent || m?.visual?.color || ENGINE_COLOR[eng], '#7aa2f7');
      const engLabel = ENGINE_LABEL[eng] || eng;
      return `<button type="button" class="bs-echip bs-wchip-btn" data-select-member="${esc(name)}" title="查看 @${esc(name)}"><i style="background:${acc}" aria-hidden="true"></i><span>@${esc(name)}</span>${engLabel ? `<em class="bs-wchip-eng">${esc(engLabel)}</em>` : ''}</button>`;
    }).join('');
  }

  const ovOptsMap = new WeakMap();
  function bindOverviewEvents(hostEl) {
    if (!hostEl || typeof hostEl.addEventListener !== 'function' || ovOptsMap.has(hostEl)) return;
    ovOptsMap.set(hostEl, {});
    hostEl.addEventListener('click', ev => {
      const opts = ovOptsMap.get(hostEl) || {};
      const t = ev.target;
      if (!t || typeof t.closest !== 'function') return;
      const acceptBtn = t.closest('[data-accept-member]');
      if (acceptBtn) {
        ev.stopPropagation();
        opts.onAccept?.(acceptBtn.dataset.acceptMember);
        return;
      }
      const seqBtn = t.closest('[data-jump-seq]');
      if (seqBtn) {
        ev.stopPropagation();
        opts.onJumpSeq?.(Number(seqBtn.dataset.jumpSeq));
        return;
      }
      const memBtn = t.closest('[data-select-member]');
      if (memBtn) {
        opts.onSelectMember?.(memBtn.dataset.selectMember);
      }
    });
  }

  function update(snap, hostEl, opts = {}) {
    if (!hostEl) return;
    ensureStyles();
    bindOverviewEvents(hostEl);
    ovOptsMap.set(hostEl, opts || {});

    let wrap = hostEl.children && hostEl.children[0] && hostEl.children[0].className === 'ov-wrap'
      ? hostEl.children[0]
      : null;
    if (!wrap) {
      hostEl.innerHTML = '';
      wrap = document.createElement('div');
      wrap.className = 'ov-wrap';
      hostEl.appendChild(wrap);
    }

    const members = getMembersList(snap);
    if (!snap || (!snap.swarm && !members.length)) {
      wrap.innerHTML = '<div class="ov-hero"><p class="bs-muted">暂无活跃蜂群，请在协调者对话中使用 /bswarm 创建。</p></div>';
      return;
    }

    rootGlobal.SwarmHive?.setMemberMeta?.(members);
    const byName = new Map(members.map(m => [m.name, m]));
    const stInfo = statesFor(snap, opts);
    const counts = stInfo.counts;
    const done = counts.done;
    const total = counts.total;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    const title = snap.plan?.goal?.title || snap.title || snap.swarm?.title || snap.id || 'Swarm 总览';
    const line = snap.plan?.goal?.line || '';

    const badgeOrder = ['active', 'review', 'blocked', 'failed', 'cancelled', 'done', 'queued'];
    const badgesHtml = badgeOrder
      .filter(k => counts[k] > 0 || k === 'done')
      .map(k => {
        const meta = STATE_META[k];
        return `<span class="bs-tag ${meta.cls}">${meta.label} ${counts[k]}</span>`;
      }).join('');

    // System Attention & Engine Health cards
    const alerts = [];
    for (const item of snap.systemAttention || []) {
      const kindCls = item.kind === 'quota' ? 'quota bad' : item.kind === 'permission' ? 'permission warn' : 'bad';
      const kindLbl = item.kind === 'quota' ? '额度耗尽' : item.kind === 'permission' ? '权限受阻' : '运行异常';
      alerts.push(`<div class="ov-alert ov-sys ${kindCls}">
        <span class="bs-tag ${item.kind === 'permission' ? 'warn' : 'bad'} ov-sys-icon">${kindLbl}</span>
        ${buildMemberChips([item.member], byName)}
        <span class="bs-err-msg">${esc(item.text || 'Worker error')}</span>
      </div>`);
    }
    for (const h of Object.values(snap.engineHealth || {})) {
      if (!h || !h.engine) continue;
      const cls = h.status === 'advisory' ? 'warn' : 'bad';
      alerts.push(`<div class="ov-alert ov-sys">
        <span class="bs-tag ${cls}">${esc(ENGINE_LABEL[h.engine] || h.engine)} · ${esc(h.label || h.reason || '异常')}</span>
        ${buildMemberChips(h.members || [], byName)}
        <span class="bs-err-msg">${esc(h.summary || '')}</span>
      </div>`);
    }
    const alertsHtml = alerts.length
      ? `<div class="ov-alerts" role="region" aria-label="系统告警">${alerts.join('')}</div>`
      : '';

    // Workstream threads
    const workstreams = Array.isArray(snap.workstreams) && snap.workstreams.length
      ? snap.workstreams
      : members.filter(isWorkerMember).map(m => ({
          id: m.name,
          title: m.name,
          owners: [m.name],
          state: stInfo.members[m.name]?.taskState || 'queued',
          rawState: stInfo.members[m.name]?.taskState || 'queued',
          blocked_on: stInfo.members[m.name]?.blockedOn || null,
          note: stInfo.members[m.name]?.note || '',
          seq: m.lastPostSeq || m.taskSeq || 0,
        }));
    const wsById = new Map(workstreams.map(w => [w.id, w]));
    const threads = Array.isArray(snap.plan?.threads) && snap.plan.threads.length
      ? snap.plan.threads
      : [{ id: 't-all', title: '任务工作流', goal: '', tasks: workstreams.map(w => w.id) }];

    const usedWs = new Set();
    const renderWsCard = ws => {
      const state = ws.rawState || ws.state || 'queued';
      const meta = STATE_META[state] || STATE_META.queued;
      const owners = Array.isArray(ws.owners) && ws.owners.length ? ws.owners : [ws.id];
      const primary = owners[0];
      const canAccept = state === 'review' && !snap.closed;
      const blockedLine = state === 'blocked' && ws.blocked_on ? `等待 @${ws.blocked_on}` : '';
      return `<article class="ov-ws o2-card" data-open-member="${esc(primary)}">
        <div class="ov-ws-head">
          <strong class="ov-ws-title" title="${esc(ws.title)}">${esc(ws.title)}</strong>
          <span class="bs-tag ${meta.cls}">${meta.label}</span>
        </div>
        ${blockedLine ? `<div class="bs-tag warn">阻塞: ${esc(blockedLine)}</div>` : ''}
        ${ws.note ? `<p class="ov-ws-note">${esc(clip(ws.note, 140))}</p>` : ''}
        <div class="ov-ws-foot">
          <div class="bs-btn-row">${buildMemberChips(owners, byName)}</div>
          <div class="bs-btn-row">
            ${ws.seq > 0 ? `<button type="button" class="ghost-btn sm mono" data-jump-seq="${ws.seq}">#${ws.seq}</button>` : ''}
            ${canAccept ? `<button type="button" class="ov-accept-btn" data-accept-member="${esc(primary)}">验收</button>` : ''}
          </div>
        </div>
      </article>`;
    };

    const threadBlocks = threads.map(th => {
      const items = (th.tasks || []).map(tid => {
        const ws = wsById.get(tid);
        if (ws) usedWs.add(ws.id);
        return ws;
      }).filter(Boolean);
      if (!items.length) return '';
      return `<div class="ov-thread">
        <div class="ov-thread-head">
          <strong>${esc(th.title || '工作线')}</strong>
          ${th.goal ? `<span class="bs-muted">${esc(th.goal)}</span>` : ''}
        </div>
        <div class="ov-ws-list">${items.map(renderWsCard).join('')}</div>
      </div>`;
    }).filter(Boolean);

    const remainingWs = workstreams.filter(w => !usedWs.has(w.id));
    if (remainingWs.length) {
      threadBlocks.push(`<div class="ov-thread">
        <div class="ov-thread-head"><strong>其他任务</strong></div>
        <div class="ov-ws-list">${remainingWs.map(renderWsCard).join('')}</div>
      </div>`);
    }

    // Team dock
    const teamHtml = members.map(m => {
      const rec = stInfo.members[m.name] || {};
      const vs = rec.visualState || 'idle';
      const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
      const engName = ENGINE_LABEL[m.engine] || m.engine || '';
      const subLabel = isCoord ? '协调者' : (STATE_META[rec.taskState]?.label || engName);
      return `<button type="button" class="ov-member o2-m${opts.selected === m.name ? ' on' : ''}" data-select-member="${esc(m.name)}" title="@${esc(m.name)} · ${esc(subLabel)}">
        <span class="o2-tile">${spriteHtml(m, vs, 'md')}</span>
        <span class="bs-crew-name">${esc(m.name)}</span>
        <em class="bs-crew-eng">${esc(subLabel)}</em>
      </button>`;
    }).join('');

    wrap.innerHTML = `<section class="ov-hero">
      <div class="ov-hero-top">
        <div>
          <div class="ov-eyebrow">目标与进度</div>
          <div class="ov-hero-title">
            <h2>${esc(title)}</h2>
            ${snap.closed ? '<span class="bs-tag muted">已归档</span>' : ''}
          </div>
          ${line ? `<p class="bs-muted">${esc(line)}</p>` : ''}
        </div>
        <div class="ov-ratio">${done} / ${total}</div>
      </div>
      <div class="ov-bar" role="progressbar" aria-valuenow="${done}" aria-valuemin="0" aria-valuemax="${total}"><div class="ov-bar-fill" style="width:${pct}%"></div></div>
      <div class="ov-badges">${badgesHtml}</div>
    </section>
    ${alertsHtml}
    <section aria-label="工作流任务线">
      <div class="ov-sec-head"><h3>工作流与任务线</h3><span class="bs-muted mono">${workstreams.length} 项</span></div>
      <div class="ov-threads">${threadBlocks.join('') || '<p class="bs-muted">暂无工作流任务，请添加成员开始协作。</p>'}</div>
    </section>
    <section aria-label="团队成员">
      <div class="ov-sec-head"><h3>团队成员</h3><span class="bs-muted mono">${members.length} 人</span></div>
      <div class="ov-team o2-crew">${teamHtml}</div>
    </section>`;
  }

  function layoutHivePositions(members) {
    const pos = new Map();
    const cx = HV_W / 2, cy = HV_H / 2;
    const coord = members.find(m => m.name === 'coordinator' || m.role === 'coordinator');
    if (coord) pos.set(coord.name, { x: cx, y: cy });
    const workers = members.filter(m => m.name !== 'coordinator' && m.role !== 'coordinator');
    const ringCaps = [6, 12, 18];
    const radii = [[175, 132], [305, 198], [390, 224]];
    let idx = 0;
    for (let r = 0; r < ringCaps.length && idx < workers.length; r++) {
      const cap = Math.min(ringCaps[r], workers.length - idx);
      const [rx, ry] = radii[r];
      const offsetAngle = r === 0 ? -Math.PI / 2 : -Math.PI / 2 + Math.PI / cap;
      for (let k = 0; k < cap; k++) {
        const w = workers[idx++];
        const angle = offsetAngle + (2 * Math.PI * k) / cap;
        pos.set(w.name, {
          x: Math.round(cx + Math.cos(angle) * rx),
          y: Math.round(cy + Math.sin(angle) * ry),
        });
      }
    }
    return pos;
  }

  const hvStateMap = new WeakMap();
  function map(snap, hostEl, opts = {}) {
    if (!hostEl) return;
    ensureStyles();

    let state = hvStateMap.get(hostEl);
    if (!state) {
      state = { zoom: 1, selected: '', lastSnap: null, lastOpts: {}, renderCard: null };
      hvStateMap.set(hostEl, state);
    }
    state.lastSnap = snap;
    state.lastOpts = opts || {};
    if (opts.selected !== undefined) state.selected = opts.selected || '';

    let root = hostEl.firstElementChild;
    if (!root || (root.className && !String(root.className).includes('hv'))) {
      hostEl.innerHTML = '';
      root = document.createElement('div');
      root.className = 'hv';
      hostEl.appendChild(root);
    }
    if (!root.dataset.hvInit) {
      root.dataset.hvInit = '1';
      root.className = 'hv';
      root.innerHTML = '<div class="hv-sum"></div><div class="hv-view"><div class="hv-stage"><svg class="hv-svg" aria-hidden="true"></svg><div class="hv-bees"></div></div><div class="hv-zoom"><button type="button" title="缩小" aria-label="缩小">−</button><button type="button" title="重置缩放" aria-label="重置缩放">100%</button><button type="button" title="放大" aria-label="放大">+</button></div><div class="hv-card" hidden></div></div>';

      const zoomEl = root.querySelector('.hv-zoom');
      const zoomBtns = zoomEl?.querySelectorAll ? zoomEl.querySelectorAll('button') : [];
      const applyZoom = next => {
        state.zoom = Math.max(0.65, Math.min(1.6, Math.round(next * 100) / 100));
        const stEl = root.querySelector('.hv-stage');
        if (stEl) stEl.style.transform = `scale(${state.zoom})`;
        if (zoomBtns[1]) zoomBtns[1].textContent = `${Math.round(state.zoom * 100)}%`;
      };
      if (zoomBtns[0]) zoomBtns[0].addEventListener('click', () => applyZoom(state.zoom - 0.15));
      if (zoomBtns[1]) zoomBtns[1].addEventListener('click', () => applyZoom(1));
      if (zoomBtns[2]) zoomBtns[2].addEventListener('click', () => applyZoom(state.zoom + 0.15));

      const beesContainer = root.querySelector('.hv-bees');
      beesContainer?.addEventListener?.('click', ev => {
        const btn = ev.target?.closest?.('.hv-bee');
        const name = btn?.dataset?.n;
        if (!name) return;
        state.selected = name;
        state.renderCard?.();
        state.lastOpts?.onSelectMember?.(name);
      });

      const cardContainer = root.querySelector('.hv-card');
      cardContainer?.addEventListener?.('click', ev => {
        const closeBtn = ev.target?.closest?.('[data-hv-close]');
        if (closeBtn) {
          state.selected = '';
          state.renderCard?.();
          return;
        }
        const acceptBtn = ev.target?.closest?.('[data-hv-accept]');
        if (acceptBtn) {
          state.lastOpts?.onAccept?.(acceptBtn.dataset.hvAccept);
          return;
        }
        const openBtn = ev.target?.closest?.('[data-hv-open]');
        if (openBtn) {
          const targetName = openBtn.dataset.hvOpen;
          (state.lastOpts?.onOpenWorker || state.lastOpts?.onSelectMember)?.(targetName);
        }
      });
    }

    const sumEl = root.querySelector('.hv-sum');
    const stageEl = root.querySelector('.hv-stage');
    const svgEl = root.querySelector('.hv-svg');
    const beesEl = root.querySelector('.hv-bees');

    const members = getMembersList(snap);
    rootGlobal.SwarmHive?.setMemberMeta?.(members);
    const stInfo = statesFor(snap, opts);
    const counts = stInfo.counts;
    const done = counts.done;
    const total = counts.total;
    const pos = layoutHivePositions(members);

    if (sumEl) {
      const modeTag = stInfo.live
        ? '<span class="bs-tag ok">实时 LIVE</span>'
        : `<span class="bs-tag info mono">回放 #${stInfo.seq}</span>`;
      sumEl.innerHTML = `<div class="bs-btn-row">${modeTag}<strong>${esc(snap?.title || snap?.plan?.goal?.title || 'Living Hive')}</strong></div>
        <div class="bs-btn-row mono">
          <span>${done}/${total} 已完成</span>
          ${counts.active ? `<span class="bs-tag info">进行中 ${counts.active}</span>` : ''}
          ${counts.review ? `<span class="bs-tag warn">待审查 ${counts.review}</span>` : ''}
          ${counts.blocked ? `<span class="bs-tag warn">已阻塞 ${counts.blocked}</span>` : ''}
          ${counts.failed ? `<span class="bs-tag bad">已失败 ${counts.failed}</span>` : ''}
          ${counts.cancelled ? `<span class="bs-tag muted">已取消 ${counts.cancelled}</span>` : ''}
        </div>`;
    }

    // Build SVG backdrop, progress ring, dependency arrows & recent mention beams
    if (svgEl) {
      svgEl.setAttribute('viewBox', `0 0 ${HV_W} ${HV_H}`);
      const cx = HV_W / 2, cy = HV_H / 2;
      const pct = total > 0 ? done / total : 0;
      const ringR = 52;
      const circ = 2 * Math.PI * ringR;
      const dash = (circ * pct).toFixed(1);

      const hexBg = [
        'M440,60 L740,160 L740,340 L440,440 L140,340 L140,160 Z',
        'M440,120 L650,190 L650,310 L440,380 L230,310 L230,190 Z',
      ].map(d => `<path d="${d}" fill="none" stroke="rgba(148,163,184,0.16)" stroke-width="1"/>`).join('');

      const beams = [];
      const msgs = (snap?.messages || []).filter(m => !m.control && (stInfo.live || (Number(m.seq) || 0) <= stInfo.seq));
      const recentMsgs = msgs.slice(-10);
      const seenPairs = new Set();
      for (let i = recentMsgs.length - 1; i >= 0; i--) {
        const msg = recentMsgs[i];
        const from = String(msg.agent ?? msg.sender ?? '');
        const pFrom = pos.get(from);
        if (!pFrom) continue;
        for (const to of msg.recipients || []) {
          const pTo = pos.get(to);
          if (!pTo || to === from) continue;
          const pk = `${from}->${to}`;
          if (seenPairs.has(pk)) continue;
          seenPairs.add(pk);
          const isLatest = i === recentMsgs.length - 1;
          const mx = (pFrom.x + pTo.x) / 2 + (pTo.y - pFrom.y) * 0.14;
          const my = (pFrom.y + pTo.y) / 2 - (pTo.x - pFrom.x) * 0.14;
          beams.push(`<path d="M${pFrom.x},${pFrom.y} Q${mx.toFixed(1)},${my.toFixed(1)} ${pTo.x},${pTo.y}" fill="none" stroke="${isLatest ? '#4da3ff' : 'rgba(148,163,184,0.42)'}" stroke-width="${isLatest ? 2.2 : 1.3}" stroke-dasharray="${isLatest ? '6 4' : '3 4'}" marker-end="url(#hv-arrow-${isLatest ? 'hot' : 'dim'})"/>`);
          if (beams.length >= 8) break;
        }
        if (beams.length >= 8) break;
      }

      // Dependency arrows ("等待 @who")
      const depArrows = [];
      for (const m of members) {
        const rec = stInfo.members[m.name];
        if (!rec || rec.visualState !== 'wait' || !rec.blockedOn) continue;
        const pFrom = pos.get(m.name);
        const pTo = pos.get(rec.blockedOn) || pos.get('coordinator');
        if (!pFrom || !pTo) continue;
        const mx = (pFrom.x + pTo.x) / 2 - (pTo.y - pFrom.y) * 0.16;
        const my = (pFrom.y + pTo.y) / 2 + (pTo.x - pFrom.x) * 0.16;
        depArrows.push(`<g class="hv-dep">
          <path d="M${pFrom.x},${pFrom.y} Q${mx.toFixed(1)},${my.toFixed(1)} ${pTo.x},${pTo.y}" fill="none" stroke="#f59e0b" stroke-width="2" stroke-dasharray="5 3" marker-end="url(#hv-arrow-wait)"/>
          <text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" text-anchor="middle" fill="#f59e0b" font-size="10" font-weight="600">等待 @${esc(rec.blockedOn)}</text>
        </g>`);
      }

      svgEl.innerHTML = `<defs>
        <marker id="hv-arrow-dim" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="rgba(148,163,184,0.6)"/></marker>
        <marker id="hv-arrow-hot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="#4da3ff"/></marker>
        <marker id="hv-arrow-wait" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="#f59e0b"/></marker>
      </defs>
      ${hexBg}
      <circle cx="${cx}" cy="${cy}" r="165" fill="none" stroke="rgba(148,163,184,0.18)" stroke-dasharray="4 6"/>
      <circle cx="${cx}" cy="${cy}" r="${ringR}" fill="none" stroke="rgba(148,163,184,0.22)" stroke-width="4"/>
      <circle cx="${cx}" cy="${cy}" r="${ringR}" fill="none" stroke="#6fc274" stroke-width="4" stroke-dasharray="${dash} ${circ.toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>
      ${beams.join('')}
      ${depArrows.join('')}
      <text x="${cx}" y="${cy + 68}" text-anchor="middle" fill="currentColor" font-size="11.5" font-weight="600">${done}/${total} 已完成</text>`;
    }

    if (beesEl) {
      beesEl.innerHTML = '';
      for (const m of members) {
        const rec = stInfo.members[m.name] || { visualState: 'idle', taskState: 'queued', blockedOn: null };
        const st = rec.visualState || 'idle';
        const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
        const p = pos.get(m.name) || { x: HV_W / 2, y: HV_H / 2 };
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `hv-bee ${st} sz-m${state.selected === m.name ? ' is-selected' : ''}${isCoord ? ' is-queen' : ''}`;
        btn.dataset.n = m.name;
        btn.setAttribute('data-n', m.name);

        const stText = st === 'wait' && rec.blockedOn
          ? `等待 @${rec.blockedOn}`
          : (BEE_LABEL[st] || st);
        const titleParts = [`@${m.name}`, stText];
        if (m.variant || m.engine) titleParts.push(m.variant || m.engine);
        if (rec.note) titleParts.push(clip(rec.note, 80));
        btn.title = titleParts.join(' · ');

        btn.style.left = `${((p.x / HV_W) * 100).toFixed(2)}%`;
        btn.style.top = `${((p.y / HV_H) * 100).toFixed(2)}%`;
        btn.innerHTML = `${spriteHtml(m, st, 'md')}<span class="hv-bee-name">${esc(m.name)}</span><span class="hv-bee-st">${esc(stText)}</span>`;
        beesEl.appendChild(btn);
      }
    }

    if (stageEl) stageEl.style.transform = `scale(${state.zoom})`;

    function renderHvCard() {
      const cardEl = root.querySelector('.hv-card');
      if (!cardEl) return;
      const name = state.selected;
      const m = name ? members.find(x => x.name === name) : null;
      if (!m) {
        cardEl.hidden = true;
        cardEl.innerHTML = '';
        return;
      }
      const rec = stInfo.members[m.name] || {};
      const st = rec.visualState || 'idle';
      const stLbl = st === 'wait' && rec.blockedOn ? `等待 @${rec.blockedOn}` : (BEE_LABEL[st] || st);
      const canAccept = rec.taskState === 'review' && !snap?.closed && m.name !== 'coordinator';
      cardEl.hidden = false;
      cardEl.innerHTML = `<div class="ov-ws-head">
        <div class="bs-btn-row">${spriteHtml(m, st, 'sm')}<strong>@${esc(m.name)}</strong><span class="bs-tag">${esc(stLbl)}</span></div>
        <button type="button" class="icon-btn" data-hv-close="1" aria-label="关闭卡片">✕</button>
      </div>
      <div class="bs-muted mono">${esc(m.variant || ENGINE_LABEL[m.engine] || m.engine || '')}${m.branch ? ` · ${esc(m.branch)}` : ''}</div>
      ${rec.note ? `<p class="ov-ws-note">${esc(clip(rec.note, 140))}</p>` : ''}
      <div class="bs-btn-row">
        ${m.name !== 'coordinator' ? `<button type="button" class="ghost-btn sm" data-hv-open="${esc(m.name)}">查看详情 ↗</button>` : ''}
        ${canAccept ? `<button type="button" class="ov-accept-btn" data-hv-accept="${esc(m.name)}">验收</button>` : ''}
      </div>`;
    }
    state.renderCard = renderHvCard;
    renderHvCard();
  }

  function clipToNodeBox(from, to, halfW = 58, halfH = 24) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (!dx && !dy) return { x: to.x, y: to.y };
    const sx = dx ? Math.abs(halfW / dx) : Infinity;
    const sy = dy ? Math.abs(halfH / dy) : Infinity;
    const t = Math.min(sx, sy, 0.9);
    return { x: to.x - dx * t, y: to.y - dy * t };
  }

  const graphStateMap = new WeakMap();
  function graph(snap, hostEl, opts = {}) {
    if (!hostEl) return;
    ensureStyles();

    let state = graphStateMap.get(hostEl);
    if (!state) {
      state = { selected: opts.selected || '', lastSnap: snap, lastOpts: {} };
      graphStateMap.set(hostEl, state);
      hostEl.addEventListener?.('click', ev => {
        const curOpts = state.lastOpts || {};
        const edgeEl = ev.target?.closest?.('[data-edge-from]');
        if (edgeEl) {
          const from = edgeEl.dataset.edgeFrom;
          const to = edgeEl.dataset.edgeTo;
          const seq = Number(edgeEl.dataset.edgeSeq) || undefined;
          curOpts.onPair?.(from, to, seq);
          curOpts.onSelectEdge?.({ from, to, seq });
          return;
        }
        const nodeEl = ev.target?.closest?.('[data-n]');
        if (nodeEl) {
          const n = nodeEl.dataset.n;
          state.selected = state.selected === n ? '' : n;
          graph(state.lastSnap, hostEl, curOpts);
          curOpts.onSelectMember?.(n);
        }
      });
    }
    state.lastSnap = snap;
    state.lastOpts = opts || {};
    if (opts.selected !== undefined) state.selected = opts.selected || '';

    let wrap = hostEl.children && hostEl.children[0] && hostEl.children[0].className === 'hv-graph-wrap'
      ? hostEl.children[0]
      : null;
    if (!wrap) {
      hostEl.innerHTML = '';
      wrap = document.createElement('div');
      wrap.className = 'hv-graph-wrap';
      hostEl.appendChild(wrap);
    }

    const members = getMembersList(snap);
    rootGlobal.SwarmHive?.setMemberMeta?.(members);
    const stInfo = statesFor(snap, opts);
    const hasSeq = opts.seq !== undefined && opts.seq !== null && Number.isFinite(Number(opts.seq));
    const expandAll = Boolean(opts.expandAll);
    const hideInactive = Boolean(opts.hideInactive);

    // Compute directional edges from snap.edges (or snap.messages during replay)
    let rawEdges = [];
    if (hasSeq && Array.isArray(snap?.messages)) {
      const targetSeq = Number(opts.seq);
      const edgeMap = new Map();
      for (const m of snap.messages) {
        if (!m || m.control) continue;
        const s = Number(m.seq) || 0;
        if (s > targetSeq) continue;
        const from = String(m.agent ?? m.sender ?? '');
        const mentions = Array.isArray(m.mentions) ? m.mentions : [];
        for (const to of m.recipients || []) {
          if (!to || to === from) continue;
          const isViaAll = Boolean(m.all && !mentions.includes(to));
          if (!expandAll && isViaAll) continue;
          const k = `${from}\0${to}`;
          let e = edgeMap.get(k);
          if (!e) { e = { from, to, count: 0, direct: 0, viaAll: 0, seqs: [] }; edgeMap.set(k, e); }
          e.count++;
          if (isViaAll) e.viaAll++; else e.direct++;
          e.seqs.push(s);
        }
      }
      rawEdges = [...edgeMap.values()];
    } else {
      for (const e of snap?.edges || []) {
        if (!e || e.from === e.to) continue;
        const count = expandAll ? (Number(e.count) || 0) : ((Number(e.direct) || 0) || (Number(e.count) || 0));
        if (count > 0) rawEdges.push({ ...e, count });
      }
    }

    const activeNames = new Set();
    for (const e of rawEdges) { activeNames.add(e.from); activeNames.add(e.to); }
    const visibleMembers = hideInactive
      ? members.filter(m => m.name === 'coordinator' || activeNames.has(m.name) || stInfo.members[m.name]?.visualState === 'working')
      : members;

    if (!visibleMembers.length) {
      wrap.innerHTML = '<p class="bs-muted" style="padding:18px;text-align:center">暂无协作关系图数据。</p>';
      return;
    }

    // Arrange nodes cleanly around a circle (coordinator on left-center or top)
    const cx = GR_W / 2, cy = GR_H / 2;
    const rx = Math.min(340, GR_W * 0.38), ry = Math.min(155, GR_H * 0.36);
    const pos = new Map();
    visibleMembers.forEach((m, i) => {
      const ang = -Math.PI / 2 + (2 * Math.PI * i) / visibleMembers.length;
      pos.set(m.name, {
        x: Math.round(cx + Math.cos(ang) * rx),
        y: Math.round(cy + Math.sin(ang) * ry),
      });
    });

    const edgeSet = new Set(rawEdges.map(e => `${e.from}\0${e.to}`));
    const edgesHtml = rawEdges.map(e => {
      const p1 = pos.get(e.from), p2 = pos.get(e.to);
      if (!p1 || !p2) return '';
      const bidir = edgeSet.has(`${e.to}\0${e.from}`);
      const dx = p2.x - p1.x, dy = p2.y - p1.y;
      const dist = Math.hypot(dx, dy) || 1;
      const curveOffset = bidir ? 30 : 14;
      const mx = (p1.x + p2.x) / 2 - (dy / dist) * curveOffset;
      const my = (p1.y + p2.y) / 2 + (dx / dist) * curveOffset;
      const endPt = clipToNodeBox({ x: mx, y: my }, p2, 58, 24);
      const hot = state.selected && (state.selected === e.from || state.selected === e.to);
      const sw = Math.min(5, 1.3 + Math.log2(1 + (e.count || 1)) * 1.1).toFixed(2);
      const lastSeq = Array.isArray(e.seqs) && e.seqs.length ? e.seqs[e.seqs.length - 1] : '';
      const tx = (p1.x + endPt.x + 2 * mx) / 4;
      const ty = (p1.y + endPt.y + 2 * my) / 4;
      return `<g class="hv-gedge" data-edge-from="${esc(e.from)}" data-edge-to="${esc(e.to)}" data-edge-seq="${lastSeq}" style="cursor:pointer">
        <path d="M${p1.x},${p1.y} Q${mx.toFixed(1)},${my.toFixed(1)} ${endPt.x.toFixed(1)},${endPt.y.toFixed(1)}" fill="none" stroke="${hot ? '#4da3ff' : 'rgba(148,163,184,0.52)'}" stroke-width="${sw}" ${e.direct === 0 ? 'stroke-dasharray="4 4"' : ''} marker-end="url(#gr-arrow-${hot ? 'hot' : 'dim'})"/>
        <circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="9.5" fill="var(--sw-card,#1b1e23)" stroke="${hot ? '#4da3ff' : 'rgba(148,163,184,0.45)'}"/>
        <text x="${tx.toFixed(1)}" y="${(ty + 3.5).toFixed(1)}" text-anchor="middle" fill="${hot ? '#4da3ff' : 'var(--sw-fg-2,#c7ccd4)'}" font-size="9.5" font-weight="600">${e.count}</text>
      </g>`;
    }).join('');

    const nodesHtml = visibleMembers.map(m => {
      const p = pos.get(m.name);
      const rec = stInfo.members[m.name] || {};
      const st = rec.visualState || 'idle';
      const isSel = state.selected === m.name;
      const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
      const accent = isCoord ? '#f5bd38' : safeHex(m.variantAccent || m.visual?.accent || m.visual?.color || ENGINE_COLOR[m.engine], '#a78bfa');
      const lbl = isCoord ? '协调者' : (BEE_LABEL[st] || st);
      const src = rootGlobal.SwarmHive?.beeSrc ? rootGlobal.SwarmHive.beeSrc(m.name, st === 'working' ? 'working' : 'landed') : '';
      return `<g class="hv-gnode" data-n="${esc(m.name)}" transform="translate(${p.x},${p.y})" style="cursor:pointer;${st === 'retired' || st === 'unborn' ? 'opacity:0.48' : ''}">
        <rect x="-56" y="-22" width="112" height="44" rx="10" fill="var(--sw-card,#1b1e23)" stroke="${isSel ? '#4da3ff' : accent}" stroke-width="${isSel ? 2.2 : 1.3}"/>
        ${src ? `<image href="${esc(src)}" x="-48" y="-13" width="28" height="23" style="image-rendering:pixelated"/>` : `<circle cx="-36" cy="0" r="8" fill="${accent}"/>`}
        <text x="-14" y="-3" fill="var(--sw-fg,#eceef2)" font-size="11" font-weight="600">${esc(clip(m.name, 12))}</text>
        <text x="-14" y="11" fill="var(--sw-fg-muted,#929aa6)" font-size="9.5">${esc(lbl)}</text>
      </g>`;
    }).join('');

    wrap.innerHTML = `<svg class="hv-graph-svg" viewBox="0 0 ${GR_W} ${GR_H}" role="img" aria-label="协作提及关系图">
      <defs>
        <marker id="gr-arrow-dim" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="rgba(148,163,184,0.75)"/></marker>
        <marker id="gr-arrow-hot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="#4da3ff"/></marker>
      </defs>
      ${edgesHtml}
      ${nodesHtml}
    </svg>`;
  }

  rootGlobal.SwarmHive = Object.assign(rootGlobal.SwarmHive || {}, {
    update,
    map,
    graph,
    statesFor,
  });
})();
