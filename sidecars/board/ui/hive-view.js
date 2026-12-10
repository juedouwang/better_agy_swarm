/* SPDX-License-Identifier: MIT — Original Better Swarm Overview, Unified Tactical Hive, Focus Chronicle & Scrubber View. */
(() => {
  'use strict';

  const rootGlobal = typeof window !== 'undefined' ? window : globalThis;
  const WIDE_W = 880, NARROW_W = 440;
  const GR_W = 880, GR_H = 440;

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
    codex: '#ede8da',
    claude: '#d58363',
    dsh: '#4b9cdd',
    opencode: '#7c8ba6',
    pi: '#b2cf86',
  };
  const PIN_PRIORITY = { error: 5, done: 4, review: 3, peer: 2, dispatch: 1 };
  const PIN_LABEL = { error: '异常', done: '完成', review: '待审查/阻塞', peer: '点对点协作', dispatch: '调度/派发' };
  const DEPT_META = {
    idea:      { label: '点子蜂', short: '点子', cls: 'idea' },
    builder:   { label: '力工蜂', short: '力工', cls: 'builder' },
    inspector: { label: '督察蜂', short: '督察', cls: 'inspector' },
    listener:  { label: '监听蜂', short: '监听', cls: 'listener' },
  };
  const isListenerMember = m => Boolean(m && (m.role === 'listener' || m.department === 'listener'));

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
  const safeHex = (v, fb = '#7aa2f7') => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim() : fb);
  const clip = (s, n = 96) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1))}…`;
  };
  const collapseMdLinks = raw => String(raw || '').replace(/\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?\s*\)/g, '$1');
  const isWorkerMember = m => Boolean(m && m.name && m.name !== 'coordinator' && m.role !== 'coordinator' && !m.narrator && !m.roleWorker && (!m.role || m.role === 'worker'));
  const fmtClock = raw => {
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  };

  function getMembersList(snap) {
    if (!snap) return [];
    if (Array.isArray(snap.members)) return snap.members;
    if (snap.swarm?.members && typeof snap.swarm.members === 'object') return Object.values(snap.swarm.members);
    return [];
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
        badge: false,
      });
    }
    const hive = rootGlobal.SwarmHive;
    const src = hive?.beeSrc ? hive.beeSrc(m.name, cState) : (hive?.beeSrcForEngine ? hive.beeSrcForEngine(m.engine, m.visual?.color, cState) : '');
    const px = size === 'lg' ? 44 : size === 'sm' ? 24 : size === 'xs' ? 18 : 34;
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

  function explicitTargetsOf(msg, sender) {
    if (!msg || typeof msg !== 'object') return [];
    const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
    const recipients = Array.isArray(msg.recipients) ? msg.recipients : [];
    const list = msg.all ? mentions : (recipients.length ? recipients : mentions);
    const out = [];
    const seen = new Set();
    for (const r of list) {
      if (!r || r === sender || seen.has(r)) continue;
      seen.add(r);
      out.push(r);
    }
    return out;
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
      bumpBorn(ev.member, Number(ev.seq) || 0);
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

    const REOPENABLE = new Set(['review', 'done', 'blocked', 'failed']);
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
              if (tRec && REOPENABLE.has(tRec.taskState)) {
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

  function cleanSnippet(raw, max = 120) {
    const s = collapseMdLinks(raw)
      .replace(/^@\S+\s+/g, '')
      .replace(/^\[(done|review|checkpoint|blocked|failed)\]\s*/i, '')
      .replace(/[`*#]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return clip(s, max);
  }

  // Normalized stream + deterministic Mini Turn Strip + Peer Pair & Coord Pair aggregation up to cutoffSeq
  function buildEvidence(snap, members, cutoffSeq) {
    const workerSet = new Set(members.filter(isWorkerMember).map(m => m.name));
    const messages = Array.isArray(snap?.messages) ? snap.messages : [];
    const taskEvents = Array.isArray(snap?.taskEvents) ? snap.taskEvents : [];

    const msgBySeq = new Map();
    const evBySeq = new Map();
    const seqSet = new Set();

    for (const m of messages) {
      if (!m || (m.control && typeof m.control === 'object')) continue;
      const s = Number(m.seq) || 0;
      if (s > cutoffSeq) continue;
      seqSet.add(s);
      if (!msgBySeq.has(s)) msgBySeq.set(s, []);
      msgBySeq.get(s).push(m);
    }
    for (const ev of taskEvents) {
      if (!ev || !ev.member) continue;
      const s = Number(ev.seq) || 0;
      if (s > cutoffSeq) continue;
      seqSet.add(s);
      if (!evBySeq.has(s)) evBySeq.set(s, []);
      evBySeq.get(s).push(ev);
    }

    const sortedSeqs = [...seqSet].sort((a, b) => a - b);
    const timeline = [];
    const peerMap = new Map();
    const coordMap = new Map();
    const stripMap = new Map();
    const prevState = new Map();
    for (const w of workerSet) {
      stripMap.set(w, []);
      prevState.set(w, 'queued');
    }

    const pushStrip = (w, kind, seq, title) => {
      const arr = stripMap.get(w);
      if (!arr) return;
      const last = arr[arr.length - 1];
      if (last && last.seq === seq && last.kind === kind) return;
      arr.push({ kind, seq, title });
    };

    for (const s of sortedSeqs) {
      const sMsgs = msgBySeq.get(s) || [];
      for (const msg of sMsgs) {
        const sender = String(msg.agent ?? msg.sender ?? '');
        const explicitTargets = explicitTargetsOf(msg, sender);
        const updates = msg.taskUpdates && typeof msg.taskUpdates === 'object' ? msg.taskUpdates : null;
        const msgSignal = msg.taskState || (msg.done === true ? 'review' : null);

        timeline.push({ kind: 'msg', seq: s, msg, sender, explicitTargets, updates, msgSignal });

        if (sender === 'coordinator') {
          const targeted = new Set([...explicitTargets, ...(updates ? Object.keys(updates) : [])]);
          for (const t of targeted) {
            if (!workerSet.has(t)) continue;
            const prev = prevState.get(t) || 'queued';
            const upd = updates?.[t];
            const nextSt = typeof upd === 'string' ? upd : (upd && typeof upd === 'object' ? upd.state : null);
            if (prev === 'failed' || prev === 'blocked' || (nextSt === 'active' && prev !== 'queued')) {
              pushStrip(t, 'retry', s, `#${s} 重新调度`);
            } else {
              pushStrip(t, 'dispatch', s, `#${s} 协调派发`);
            }
            if (nextSt) prevState.set(t, nextSt);
            if (explicitTargets.includes(t)) {
              let cp = coordMap.get(t);
              if (!cp) { cp = { worker: t, count: 0, coordToW: 0, wToCoord: 0, seqs: new Set(), lastSeq: 0 }; coordMap.set(t, cp); }
              cp.count++; cp.coordToW++; cp.seqs.add(s); cp.lastSeq = s;
            }
          }
        } else if (workerSet.has(sender)) {
          const prev = prevState.get(sender) || 'queued';
          const targetsPeer = explicitTargets.some(t => workerSet.has(t));
          if (msgSignal === 'failed') {
            pushStrip(sender, 'failed', s, `#${s} 异常报告`);
            prevState.set(sender, 'failed');
          } else if (msgSignal === 'blocked') {
            pushStrip(sender, 'blocked', s, `#${s} 阻塞等待`);
            prevState.set(sender, 'blocked');
          } else if (msgSignal === 'review') {
            pushStrip(sender, 'review', s, `#${s} 提交待审查`);
            prevState.set(sender, 'review');
          } else if (msgSignal === 'done') {
            pushStrip(sender, 'done', s, `#${s} 完成`);
            prevState.set(sender, 'done');
          } else if (prev === 'failed' || prev === 'blocked') {
            pushStrip(sender, 'retry', s, `#${s} 恢复执行`);
            prevState.set(sender, 'active');
          } else if (targetsPeer) {
            pushStrip(sender, 'peer', s, `#${s} 协作沟通`);
            prevState.set(sender, 'active');
          } else {
            pushStrip(sender, 'active', s, `#${s} 进展汇报`);
            prevState.set(sender, 'active');
          }

          if (explicitTargets.includes('coordinator')) {
            let cp = coordMap.get(sender);
            if (!cp) { cp = { worker: sender, count: 0, coordToW: 0, wToCoord: 0, seqs: new Set(), lastSeq: 0 }; coordMap.set(sender, cp); }
            cp.count++; cp.wToCoord++; cp.seqs.add(s); cp.lastSeq = s;
          }

          const seenPairInMsg = new Set();
          for (const t of explicitTargets) {
            if (!workerSet.has(t) || t === sender) continue;
            pushStrip(t, 'peer', s, `#${s} 来自 @${sender} 的协作消息`);
            const [a, b] = sender < t ? [sender, t] : [t, sender];
            const pk = `${a}\0${b}`;
            let p = peerMap.get(pk);
            if (!p) {
              p = { key: pk, a, b, count: 0, aToB: 0, bToA: 0, seqs: new Set(), lastSeq: 0, lastSender: sender, lastText: '' };
              peerMap.set(pk, p);
            }
            if (!seenPairInMsg.has(pk)) {
              seenPairInMsg.add(pk);
              p.count++;
              if (sender === a) p.aToB++; else p.bToA++;
              p.seqs.add(s);
              p.lastSeq = s;
              p.lastSender = sender;
              p.lastText = msg.text || '';
            }
          }
        }
      }

      const sEvs = evBySeq.get(s) || [];
      for (const ev of sEvs) {
        timeline.push({ kind: 'event', seq: s, ev });
        const w = ev.member;
        if (!workerSet.has(w)) continue;
        const to = ev.to || '';
        const from = ev.from || prevState.get(w) || '';
        if (to === 'done') pushStrip(w, 'done', s, `#${s} 已验收完成`);
        else if (to === 'review') pushStrip(w, 'review', s, `#${s} 待审查`);
        else if (to === 'blocked') pushStrip(w, 'blocked', s, `#${s} 已阻塞`);
        else if (to === 'failed') pushStrip(w, 'failed', s, `#${s} 运行异常`);
        else if (to === 'cancelled') pushStrip(w, 'cancelled', s, `#${s} 已取消`);
        else if (to === 'active' && (from === 'failed' || from === 'blocked')) pushStrip(w, 'retry', s, `#${s} 恢复重试`);
        else if (ev.reason === 'add_member' || (!from && to === 'queued')) pushStrip(w, 'dispatch', s, `#${s} 加入蜂群`);
        if (to) prevState.set(w, to);
      }
    }

    const peerPairs = [...peerMap.values()].sort((x, y) =>
      (y.lastSeq - x.lastSeq) || (y.count - x.count) || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));

    return { timeline, peerPairs, coordMap, stripMap };
  }

  function landmarks(snap, opts = {}) {
    const members = getMembersList(snap);
    const workerSet = new Set(members.filter(isWorkerMember).map(m => m.name));
    const head = Math.max(0, Number(snap?.head) || 0);
    const messages = Array.isArray(snap?.messages) ? snap.messages : [];
    const taskEvents = Array.isArray(snap?.taskEvents) ? snap.taskEvents : [];
    const messagesOffset = Math.max(0, Number(opts.messagesOffset ?? snap?.messagesOffset) || 0);
    const totalMessages = Math.max(messages.length + messagesOffset, Number(snap?.totalMessages) || 0);
    const trackWidth = Math.max(40, Number(opts.trackWidth) || 260);
    const cap = Math.min(64, Math.max(1, Math.floor(trackWidth / 10)));

    const firstLoadedSeq = messages.length ? (Number(messages[0].seq) || 0) : 0;
    const unpagedPct = head > 0 && messagesOffset > 0 && firstLoadedSeq > 0
      ? Math.max(0, Math.min(100, (firstLoadedSeq / head) * 100))
      : 0;

    if (head <= 0) {
      return { pins: [], head: 0, cap, unpagedPct: 0, messagesOffset, totalMessages };
    }

    const raw = [];
    for (const m of messages) {
      if (!m || (m.control && typeof m.control === 'object')) continue;
      const seq = Number(m.seq) || 0;
      if (seq <= 0) continue;
      const sender = String(m.agent ?? m.sender ?? '');
      const targets = explicitTargetsOf(m, sender);
      const sig = m.taskState || (m.done ? 'review' : '');
      let kind = '';
      if (sig === 'failed') kind = 'error';
      else if (sig === 'done') kind = 'done';
      else if (sig === 'review' || sig === 'blocked') kind = 'review';
      else if (workerSet.has(sender) && targets.some(t => workerSet.has(t))) kind = 'peer';
      else if (sender === 'coordinator' || sig === 'active') kind = 'dispatch';
      if (kind) raw.push({ seq, kind, sender, text: cleanSnippet(m.text, 64) });
    }
    for (const ev of taskEvents) {
      if (!ev || !ev.member) continue;
      const seq = Number(ev.seq) || 0;
      if (seq <= 0) continue;
      let kind = '';
      if (ev.to === 'failed') kind = 'error';
      else if (ev.to === 'done') kind = 'done';
      else if (ev.to === 'review' || ev.to === 'blocked') kind = 'review';
      else if (ev.to === 'active' && (ev.from === 'failed' || ev.from === 'blocked')) kind = 'dispatch';
      if (kind) raw.push({ seq, kind, sender: ev.member, text: `@${ev.member} → ${STATE_META[ev.to]?.label || ev.to}` });
    }

    if (!raw.length) {
      return { pins: [], head, cap, unpagedPct, messagesOffset, totalMessages };
    }

    raw.sort((a, b) => (a.seq - b.seq) || ((PIN_PRIORITY[b.kind] || 0) - (PIN_PRIORITY[a.kind] || 0)));

    // Cluster into <= cap slots horizontally while retaining real clickable seq
    const buckets = new Map();
    for (const item of raw) {
      const pct = Math.max(0, Math.min(100, (item.seq / head) * 100));
      const slot = Math.min(cap - 1, Math.floor((pct / 100) * cap));
      let b = buckets.get(slot);
      if (!b) {
        b = { slot, seq: item.seq, kind: item.kind, prio: PIN_PRIORITY[item.kind] || 0, minSeq: item.seq, maxSeq: item.seq, count: 1, sample: item.text };
        buckets.set(slot, b);
      } else {
        b.count++;
        b.minSeq = Math.min(b.minSeq, item.seq);
        b.maxSeq = Math.max(b.maxSeq, item.seq);
        const p = PIN_PRIORITY[item.kind] || 0;
        if (p > b.prio) {
          b.prio = p;
          b.kind = item.kind;
          b.seq = item.seq;
          b.sample = item.text;
        }
      }
    }

    const pins = [...buckets.values()]
      .sort((a, b) => a.seq - b.seq)
      .map(b => {
        const pct = Math.max(0, Math.min(100, (b.seq / head) * 100));
        const kindLbl = PIN_LABEL[b.kind] || b.kind;
        const title = b.count > 1
          ? `#${b.minSeq}..#${b.maxSeq} · ${b.count} 个事件（含${kindLbl}）· 点击定位 #${b.seq}`
          : `#${b.seq} · ${kindLbl}${b.sample ? `：${b.sample}` : ''}`;
        return { seq: b.seq, kind: b.kind, pct, count: b.count, minSeq: b.minSeq, maxSeq: b.maxSeq, title };
      });

    return { pins, head, cap, unpagedPct, messagesOffset, totalMessages };
  }

  function statusSvgIcon(state) {
    if (state === 'done') {
      return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.4" stroke="var(--sw-success)" stroke-opacity=".42"/><path d="M5.2 8.2L7.1 10.1L10.9 6.1" stroke="var(--sw-success)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    if (state === 'active') {
      return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.4" stroke="var(--sw-primary)" stroke-opacity=".24"/><path d="M8 1.6A6.4 6.4 0 0 1 14.4 8" stroke="var(--sw-primary)" stroke-width="1.6" stroke-linecap="round"/></svg>';
    }
    if (state === 'review') {
      return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.4" stroke="var(--sw-honey)" stroke-opacity=".55"/><circle cx="8" cy="8" r="2.2" fill="var(--sw-honey)"/></svg>';
    }
    if (state === 'blocked') {
      return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.4" stroke="var(--sw-honey)" stroke-opacity=".5"/><path d="M8 4.9V8.3L10.3 9.6" stroke="var(--sw-honey)" stroke-width="1.4" stroke-linecap="round"/></svg>';
    }
    if (state === 'failed') {
      return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.4" stroke="var(--sw-error)" stroke-opacity=".55"/><path d="M8 4.9V8.6M8 11.1H8.01" stroke="var(--sw-error)" stroke-width="1.5" stroke-linecap="round"/></svg>';
    }
    return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.2" stroke="var(--sw-fg-faint)" stroke-dasharray="2.4 2.4"/></svg>';
  }

  function buildMemberChips(names, byName) {
    const hive = rootGlobal.SwarmHive;
    return (names || []).map(name => {
      const m = byName.get(name);
      const eng = m?.engine || '';
      const engLabel = ENGINE_LABEL[eng] || eng;
      const src = hive?.beeSrc
        ? hive.beeSrc(name, m?.status === 'working' ? 'working' : 'landed')
        : (hive?.beeSrcForEngine ? hive.beeSrcForEngine(eng, m?.visual?.color, 'landed') : '');
      const iconHtml = src
        ? `<img src="${esc(src)}" width="16" height="13" alt="">`
        : `<i class="ov-dot info" aria-hidden="true"></i>`;
      return `<button type="button" class="ov-owner-chip" data-select-member="${esc(name)}" title="查看 @${esc(name)}">${iconHtml}<span>${esc(name)}</span>${engLabel ? `<em class="ov-owner-eng">${esc(engLabel)}</em>` : ''}</button>`;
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
      const memBtn = t.closest('[data-select-member], [data-open-member]');
      if (memBtn) {
        const target = memBtn.dataset.selectMember || memBtn.dataset.openMember;
        if (target && target !== 'coordinator') opts.onSelectMember?.(target);
      }
    });
  }

  function update(snap, hostEl, opts = {}) {
    if (!hostEl) return;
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
      wrap.innerHTML = '<div class="ov-bar-strip"><p class="bs-muted">暂无活跃蜂群，请在协调者对话中使用 /bswarm 创建。</p></div>';
      return;
    }

    rootGlobal.SwarmHive?.setMemberMeta?.(members);
    const byName = new Map(members.map(m => [m.name, m]));
    const stInfo = statesFor(snap, opts);
    const counts = stInfo.counts;
    const done = counts.done;
    const total = counts.total;
    const pct = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
    const ringCirc = (2 * Math.PI * 6.5).toFixed(2);
    const ringDash = (2 * Math.PI * 6.5 * pct).toFixed(2);

    const swarmTitle = snap.title || snap.swarm?.title || '';
    const goalTitle = snap.plan?.goal?.title || '';
    const rawLine = snap.plan?.goal?.line || (goalTitle && goalTitle !== swarmTitle ? goalTitle : '');
    const line = rawLine && rawLine !== swarmTitle ? rawLine : '';

    const badgeOrder = ['active', 'review', 'blocked', 'failed', 'cancelled', 'done', 'queued'];
    const dotsHtml = badgeOrder
      .filter(k => counts[k] > 0 || k === 'done')
      .map(k => {
        const meta = STATE_META[k];
        return `<span class="ov-dot-item"><i class="ov-dot ${meta.cls}" aria-hidden="true"></i>${meta.label} ${counts[k]}</span>`;
      }).join('');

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
      : [{ id: 't-all', title: '工作流任务', goal: '', tasks: workstreams.map(w => w.id) }];

    const usedWs = new Set();
    const renderWsRow = ws => {
      const state = ws.rawState || ws.state || 'queued';
      const meta = STATE_META[state] || STATE_META.queued;
      const owners = Array.isArray(ws.owners) && ws.owners.length ? ws.owners : [ws.id];
      const primary = owners[0];
      const canAccept = state === 'review' && !snap.closed;
      const blockedLine = state === 'blocked' && ws.blocked_on ? `等待 @${ws.blocked_on}` : '';
      const cleanNote = blockedLine || cleanSnippet(ws.note, 110);
      const showStateTag = state !== 'done';
      return `<article class="ov-ws" data-open-member="${esc(primary)}">
        <span class="ov-ws-ic">${statusSvgIcon(state)}</span>
        <div class="ov-ws-body">
          <div class="ov-ws-title" title="${esc(ws.title)}">${esc(cleanSnippet(ws.title, 120))}</div>
          ${cleanNote ? `<p class="ov-ws-note${blockedLine ? ' is-warn' : ''}">${esc(cleanNote)}</p>` : ''}
        </div>
        <div class="ov-ws-meta">
          ${showStateTag ? `<span class="bs-tag ${meta.cls}">${meta.label}</span>` : ''}
          ${canAccept ? `<button type="button" class="ov-accept-btn" data-accept-member="${esc(primary)}">验收</button>` : ''}
          ${buildMemberChips(owners, byName)}
          ${ws.seq > 0 ? `<button type="button" class="ov-seq-link" data-jump-seq="${ws.seq}" title="跳转消息 #${ws.seq}">#${ws.seq}</button>` : ''}
        </div>
      </article>`;
    };

    const renderThreadCard = (titleTxt, goalTxt, items) => {
      const thDone = items.filter(it => (it.rawState || it.state) === 'done').length;
      const segs = items.map(it => {
        const st = it.rawState || it.state || 'queued';
        const cls = (STATE_META[st] || STATE_META.queued).cls;
        return `<i class="ov-seg ${cls}"></i>`;
      }).join('');
      return `<div class="ov-thread">
        <div class="ov-thread-head">
          <div class="ov-th-left">
            <strong>${esc(titleTxt)}</strong>
            ${goalTxt ? `<span class="ov-th-goal">${esc(goalTxt)}</span>` : ''}
          </div>
          <div class="ov-th-right">
            <span class="ov-segs" aria-hidden="true">${segs}</span>
            <span class="ov-sec-cnt">${thDone}/${items.length}</span>
          </div>
        </div>
        <div class="ov-ws-rows">${items.map(renderWsRow).join('')}</div>
      </div>`;
    };

    const threadBlocks = threads.map(th => {
      const items = (th.tasks || []).map(tid => {
        const ws = wsById.get(tid);
        if (ws) usedWs.add(ws.id);
        return ws;
      }).filter(Boolean);
      if (!items.length) return '';
      return renderThreadCard(th.title || '任务线', th.goal || '', items);
    }).filter(Boolean);

    const remainingWs = workstreams.filter(w => !usedWs.has(w.id));
    if (remainingWs.length) {
      threadBlocks.push(renderThreadCard('其他任务', '', remainingWs));
    }

    const coordMember = members.find(m => m.name === 'coordinator' || m.role === 'coordinator');
    const listenerMember = members.find(isListenerMember);
    const workerMembers = members.filter(m => m !== coordMember && m !== listenerMember);
    const msgs = (snap.messages || []).filter(m => !m.control);
    const latestMsg = msgs.length ? msgs[msgs.length - 1] : null;
    const queenSummary = latestMsg
      ? `#${latestMsg.seq} @${latestMsg.agent || latestMsg.sender}: ${cleanSnippet(latestMsg.text, 92)}`
      : (snap.closed ? '本次协作已归档闭合。' : '协调者待命中，随时调度新任务。');

    const queenTileBg = rootGlobal.SwarmHive?.tileBgForEngine
      ? rootGlobal.SwarmHive.tileBgForEngine(coordMember?.engine || 'antigravity', '#f5bd38')
      : '';
    const listenerTileBg = listenerMember && rootGlobal.SwarmHive?.tileBgForEngine
      ? rootGlobal.SwarmHive.tileBgForEngine(listenerMember.engine, listenerMember.variantAccent || listenerMember.visual?.color || '#5fb88a')
      : '';
    const listenerTopCard = listenerMember ? `<button type="button" class="ov-queen-card ov-listener-banner" data-select-member="${esc(listenerMember.name)}" title="点击打开监工群聊">
      <span class="bs-bee-tile sz-md"${listenerTileBg ? ` style="${esc(listenerTileBg)}"` : ''}>${spriteHtml(listenerMember, listenerMember.status === 'working' ? 'working' : 'landed', 'md')}</span>
      <div class="ov-queen-info">
        <div class="ov-queen-top"><strong>🎧 监听蜂</strong><span class="bs-tag ok">同声传译 · ${listenerMember.listenerChatCount || 0} 条</span></div>
        <div class="ov-queen-sub">点击打开人话群聊监工窗口（${esc(ENGINE_LABEL[listenerMember.engine] || listenerMember.engine)}${listenerMember.model ? ` · ${esc(listenerMember.model)}` : ''}）</div>
      </div>
      <span class="ov-listener-cta" aria-hidden="true">打开群聊 ↗</span>
    </button>` : '';
    const queenHtml = coordMember ? `<div class="ov-top-pair${listenerTopCard ? ' has-listener' : ''}">
      <div class="ov-queen-card">
        <svg class="ov-queen-hex" viewBox="0 0 96 80" fill="none" aria-hidden="true">
          <path d="M24 6L42 16V36L24 46L6 36V16L24 6ZM60 6L78 16V36L60 46L42 36V16L60 6ZM42 36L60 46V66L42 76L24 66V46L42 36Z" stroke="currentColor" stroke-width="1.2"/>
        </svg>
        <span class="bs-bee-tile sz-md"${queenTileBg ? ` style="${esc(queenTileBg)}"` : ''}>${spriteHtml(coordMember, stInfo.members.coordinator?.visualState || 'idle', 'md')}</span>
        <div class="ov-queen-info">
          <div class="ov-queen-top"><strong>Coordinator</strong><span class="bs-tag">协调者</span></div>
          <div class="ov-queen-sub">${esc(queenSummary)}</div>
        </div>
      </div>
      ${listenerTopCard}
    </div>` : '';

    const workersHtml = workerMembers.map(m => {
      const rec = stInfo.members[m.name] || {};
      const vs = rec.visualState || 'idle';
      const engName = ENGINE_LABEL[m.engine] || m.engine || '';
      const deptInfo = m.department && DEPT_META[m.department] ? DEPT_META[m.department] : null;
      const stMeta = STATE_META[rec.taskState] || STATE_META.queued;
      const tileBg = rootGlobal.SwarmHive?.tileBgForEngine
        ? rootGlobal.SwarmHive.tileBgForEngine(m.engine, m.variantAccent || m.visual?.color)
        : '';
      return `<button type="button" class="ov-member o2-m${opts.selected === m.name ? ' on' : ''}" data-select-member="${esc(m.name)}" title="@${esc(m.name)} · ${esc(stMeta.label)} · ${esc(m.variant || engName)}">
        <span class="o2-tile"${tileBg ? ` style="${esc(tileBg)}"` : ''}>
          ${spriteHtml(m, vs, 'md')}
          <i class="ov-m-dot ${stMeta.cls}" aria-hidden="true"></i>
        </span>
        <span class="bs-crew-name">@${esc(m.name)}</span>
        <em class="bs-crew-eng">${deptInfo ? `${esc(deptInfo.short)} · ` : ''}${esc(engName)}</em>
      </button>`;
    }).join('');

    wrap.innerHTML = `<section class="ov-bar-strip" aria-label="进度摘要">
      <div class="ov-bar-left">
        <svg class="ov-ring" width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <circle cx="9" cy="9" r="6.5" stroke="var(--sw-fill)" stroke-width="2.2"/>
          <circle cx="9" cy="9" r="6.5" stroke="${done === total && total > 0 ? 'var(--sw-success)' : 'var(--sw-primary)'}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${ringDash} ${ringCirc}" transform="rotate(-90 9 9)"/>
        </svg>
        <span class="ov-ratio-txt"><strong>${done} / ${total}</strong> 项任务已完成</span>
        ${line ? `<span class="ov-goal-line">${esc(line)}</span>` : ''}
      </div>
      <div class="ov-dots">${dotsHtml}</div>
    </section>
    ${alertsHtml}
    <section aria-label="任务线">
      <div class="ov-sec-head"><h3>任务线</h3><span class="ov-sec-cnt">${workstreams.length}</span></div>
      <div class="ov-threads">${threadBlocks.join('') || '<p class="bs-muted">暂无工作流任务，请添加成员开始协作。</p>'}</div>
    </section>
    <section aria-label="团队成员">
      <div class="ov-sec-head"><h3>团队成员</h3><span class="ov-sec-cnt">${members.length}</span></div>
      <div class="ov-team-wrap">
        ${queenHtml}
        ${workersHtml ? `<div class="ov-team o2-crew">${workersHtml}</div>` : ''}
      </div>
    </section>`;
  }

  function orthoDispatchPath(x1, y1, yBus, x2, y2, workerToCoord = false) {
    const startX = workerToCoord ? x2 : x1;
    const startY = workerToCoord ? y2 : y1;
    const endX = workerToCoord ? x1 : x2;
    const endY = workerToCoord ? y1 : y2;
    if (Math.abs(endX - startX) < 6) {
      return `M${startX},${startY} L${endX},${endY}`;
    }
    const maxR1 = Math.max(1, Math.abs(yBus - startY) * 0.45);
    const maxR2 = Math.max(1, Math.abs(endY - yBus) * 0.45);
    const r = Math.max(2, Math.min(9, Math.abs(endX - startX) / 2, maxR1, maxR2));
    const sy1 = yBus >= startY ? 1 : -1;
    const sy2 = endY >= yBus ? 1 : -1;
    const sx = endX > startX ? 1 : -1;
    return `M${startX},${startY} V${(yBus - sy1 * r).toFixed(1)} Q${startX},${yBus.toFixed(1)} ${(startX + sx * r).toFixed(1)},${yBus.toFixed(1)} H${(endX - sx * r).toFixed(1)} Q${endX},${yBus.toFixed(1)} ${endX},${(yBus + sy2 * r).toFixed(1)} V${endY}`;
  }

  function computeTacticalLayout(members, narrow) {
    const coord = members.find(m => m.name === 'coordinator' || m.role === 'coordinator');
    const listeners = members.filter(m => m !== coord && isListenerMember(m));
    const workers = members.filter(m => m !== coord && !listeners.includes(m));
    const workerCount = workers.length;
    const tier = workerCount <= 8 ? 1 : workerCount <= 24 ? 2 : 3;

    const w = narrow ? NARROW_W : WIDE_W;
    const cx = w / 2;
    const coordY = narrow ? (listeners.length ? 54 : (tier === 1 ? 46 : 42)) : (tier === 1 ? 54 : tier === 2 ? 48 : 44);
    const maxCols = narrow ? 2 : (tier === 1 ? 4 : tier === 2 ? 5 : 6);
    const rowStart = narrow ? (listeners.length ? 150 : (tier === 1 ? 142 : tier === 2 ? 128 : 116)) : (tier === 1 ? 182 : tier === 2 ? 160 : 144);
    const rowStep = narrow ? (tier === 1 ? 86 : tier === 2 ? 74 : 56) : (tier === 1 ? 108 : tier === 2 ? 86 : 64);
    const cardHalfH = narrow ? (tier === 1 ? 25 : tier === 2 ? 23 : 19) : (tier === 1 ? 29 : tier === 2 ? 24 : 20);
    const totalRows = workerCount ? Math.ceil(workerCount / maxCols) : 0;
    const bottomPad = narrow ? (tier === 3 ? 40 : 58) : (tier === 3 ? 44 : 78);
    const h = totalRows ? (rowStart + (totalRows - 1) * rowStep + bottomPad) : (narrow ? 138 : 160);

    const pos = new Map();
    const rowOf = new Map();
    const colOf = new Map();
    const rowSlices = [];
    if (coord) {
      pos.set(coord.name, {
        x: narrow && listeners.length ? Math.round(cx - 102) : cx,
        y: coordY,
      });
      rowOf.set(coord.name, -1);
      colOf.set(coord.name, 0);
    }
    if (listeners.length) {
      const l = listeners[0];
      pos.set(l.name, {
        x: narrow ? Math.round(cx + 102) : (w - 134),
        y: narrow ? coordY : (coordY + 8),
      });
      rowOf.set(l.name, -1);
      colOf.set(l.name, 1);
    }

    for (let r = 0; r < totalRows; r++) {
      const slice = workers.slice(r * maxCols, (r + 1) * maxCols);
      const pitch = narrow
        ? 204
        : (tier === 1 ? (slice.length <= 3 ? 232 : 210) : tier === 2 ? 166 : 138);
      const startX = cx - ((slice.length - 1) * pitch) / 2;
      const y = rowStart + r * rowStep;
      rowSlices.push({ row: r, y, items: slice });
      slice.forEach((m, idx) => {
        pos.set(m.name, { x: Math.round(startX + idx * pitch), y });
        rowOf.set(m.name, r);
        colOf.set(m.name, idx);
      });
    }

    const budgets = tier === 1
      ? { peerCap: 6, labelCap: narrow ? 2 : 6, stripCap: 8, depCap: 6, selectedOnly: false }
      : tier === 2
        ? { peerCap: 4, labelCap: narrow ? 2 : 4, stripCap: 6, depCap: 4, selectedOnly: false }
        : { peerCap: 3, labelCap: narrow ? 2 : 3, stripCap: 4, depCap: 3, selectedOnly: true };

    return { w, h, cx, coordY, cardHalfH, tier, narrow, totalRows, rowSlices, pos, rowOf, colOf, budgets, listeners };
  }

  function edgeCounts(snap, opts = {}) {
    if (!snap) return { peerCount: 0, issueCount: 0 };
    const members = getMembersList(snap);
    const stInfo = statesFor(snap, opts);
    const cutoffSeq = stInfo.live ? Infinity : stInfo.seq;
    const evidence = buildEvidence(snap, members, cutoffSeq);
    let issueCount = 0;
    for (const m of members) {
      if (!isWorkerMember(m)) continue;
      const vs = stInfo.members[m.name]?.visualState;
      if (vs === 'wait' || vs === 'issue') issueCount++;
    }
    return { peerCount: evidence.peerPairs.length, issueCount };
  }

  function normalizeFocus(focus, members) {
    if (!focus || typeof focus !== 'object') return { mode: 'swarm' };
    const names = new Set(members.map(m => m.name));
    if (focus.mode === 'member' && focus.name && names.has(focus.name)) {
      return { mode: 'member', name: focus.name };
    }
    if (focus.mode === 'pair' && focus.a && focus.b && focus.a !== focus.b && names.has(focus.a) && names.has(focus.b)) {
      const [a, b] = focus.a < focus.b ? [focus.a, focus.b] : [focus.b, focus.a];
      return { mode: 'pair', a, b };
    }
    return { mode: 'swarm' };
  }

  function isPairSelected(focus, x, y) {
    if (!focus || focus.mode !== 'pair') return false;
    return (focus.a === x && focus.b === y) || (focus.a === y && focus.b === x);
  }

  const hvStateMap = new WeakMap();
  function map(snap, hostEl, opts = {}) {
    if (!hostEl) return;

    let state = hvStateMap.get(hostEl);
    if (!state) {
      state = {
        zoom: 1,
        focus: { mode: 'swarm' },
        narrow: false,
        lastSnap: null,
        lastOpts: {},
        ro: null,
        chronicleEl: null,
        adj: new Map(),
      };
      hvStateMap.set(hostEl, state);
    }
    state.lastSnap = snap;
    state.lastOpts = opts || {};

    const members = getMembersList(snap);
    if (opts.focus !== undefined) state.focus = normalizeFocus(opts.focus, members);
    else if (opts.selected !== undefined) {
      state.focus = opts.selected ? normalizeFocus({ mode: 'member', name: opts.selected }, members) : { mode: 'swarm' };
    } else {
      state.focus = normalizeFocus(state.focus, members);
    }

    const emitFocus = next => {
      const norm = normalizeFocus(next, getMembersList(state.lastSnap));
      state.focus = norm;
      if (typeof state.lastOpts?.onFocusChange === 'function') {
        state.lastOpts.onFocusChange(norm);
      } else {
        map(state.lastSnap, hostEl, { ...state.lastOpts, focus: norm });
      }
    };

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

      const chronicleEl = document.createElement('section');
      chronicleEl.className = 'hv-chronicle';
      chronicleEl.setAttribute('aria-label', '协作聚焦时间线');
      root.appendChild(chronicleEl);
      state.chronicleEl = chronicleEl;

      chronicleEl.addEventListener?.('click', ev => {
        const curOpts = state.lastOpts || {};
        const resetBtn = ev.target?.closest?.('[data-focus-reset]');
        if (resetBtn) {
          emitFocus({ mode: 'swarm' });
          return;
        }
        const openBtn = ev.target?.closest?.('[data-chronicle-open]');
        if (openBtn) {
          const targetName = openBtn.dataset.chronicleOpen;
          (curOpts.onOpenWorker || curOpts.onSelectMember)?.(targetName);
          return;
        }
        const acceptBtn = ev.target?.closest?.('[data-chronicle-accept]');
        if (acceptBtn) {
          curOpts.onAccept?.(acceptBtn.dataset.chronicleAccept);
          return;
        }
        const pairBtn = ev.target?.closest?.('[data-focus-pair-a]');
        if (pairBtn) {
          emitFocus({ mode: 'pair', a: pairBtn.dataset.focusPairA, b: pairBtn.dataset.focusPairB });
          return;
        }
        const memBtn = ev.target?.closest?.('[data-focus-member]');
        if (memBtn) {
          emitFocus({ mode: 'member', name: memBtn.dataset.focusMember });
          return;
        }
        const jumpEl = ev.target?.closest?.('[data-ms-seq]');
        if (jumpEl) {
          const s = Number(jumpEl.dataset.msSeq);
          if (s > 0) curOpts.onJumpSeq?.(s);
        }
      });

      const zoomEl = root.querySelector('.hv-zoom');
      const zoomBtns = zoomEl?.querySelectorAll ? zoomEl.querySelectorAll('button') : [];
      const applyZoom = next => {
        state.zoom = Math.max(0.7, Math.min(1.5, Math.round(next * 100) / 100));
        const stEl = root.querySelector('.hv-stage');
        if (stEl) stEl.style.transform = `scale(${state.zoom})`;
        if (zoomBtns[1]) zoomBtns[1].textContent = `${Math.round(state.zoom * 100)}%`;
      };
      if (zoomBtns[0]) zoomBtns[0].addEventListener('click', () => applyZoom(state.zoom - 0.15));
      if (zoomBtns[1]) zoomBtns[1].addEventListener('click', () => applyZoom(1));
      if (zoomBtns[2]) zoomBtns[2].addEventListener('click', () => applyZoom(state.zoom + 0.15));

      const beesContainer = root.querySelector('.hv-bees');
      const applySpotlight = (nodeName, pair = null) => {
        const stEl = root.querySelector('.hv-stage');
        const activeNodes = new Set();
        if (nodeName) {
          activeNodes.add(nodeName);
          const nbrs = state.adj.get(nodeName);
          if (nbrs) for (const n of nbrs) activeNodes.add(n);
        } else if (pair) {
          activeNodes.add(pair.a);
          activeNodes.add(pair.b);
        }
        const on = activeNodes.size > 0;
        stEl?.classList?.toggle('has-spotlight', on);
        if (beesContainer?.children) {
          for (const bEl of beesContainer.children) {
            const bn = bEl?.dataset?.n;
            bEl?.classList?.toggle('is-spotlit', on && activeNodes.has(bn));
          }
        }
        const edgeEls = root.querySelector('.hv-svg')?.querySelectorAll?.('[data-edge-a]') || [];
        for (const eEl of edgeEls) {
          const ea = eEl.dataset.edgeA;
          const eb = eEl.dataset.edgeB;
          const hit = nodeName
            ? (ea === nodeName || eb === nodeName)
            : pair
              ? ((ea === pair.a && eb === pair.b) || (ea === pair.b && eb === pair.a))
              : false;
          eEl.classList.toggle('is-spotlit', on && hit);
        }
      };

      beesContainer?.addEventListener?.('click', ev => {
        const btn = ev.target?.closest?.('.hv-bee');
        const name = btn?.dataset?.n;
        if (!name) return;
        if (btn.classList?.contains?.('is-listener') && state.lastOpts?.onOpenWorker) {
          state.lastOpts.onOpenWorker(name);
          return;
        }
        const already = state.focus.mode === 'member' && state.focus.name === name;
        emitFocus(already ? { mode: 'swarm' } : { mode: 'member', name });
      });
      beesContainer?.addEventListener?.('mouseover', ev => {
        const btn = ev.target?.closest?.('.hv-bee');
        if (btn?.dataset?.n) applySpotlight(btn.dataset.n, null);
      });
      beesContainer?.addEventListener?.('mouseleave', () => applySpotlight('', null));

      const svgContainer = root.querySelector('.hv-svg');
      svgContainer?.addEventListener?.('click', ev => {
        const edgeEl = ev.target?.closest?.('[data-edge-a]');
        if (!edgeEl) return;
        ev.stopPropagation();
        const a = edgeEl.dataset.edgeA;
        const b = edgeEl.dataset.edgeB;
        if (!a || !b) return;
        const already = isPairSelected(state.focus, a, b);
        if (!already) {
          const seq = Number(edgeEl.dataset.edgeSeq) || undefined;
          state.lastOpts?.onPair?.(a, b, seq);
          state.lastOpts?.onSelectEdge?.({ from: a, to: b, seq });
        }
        emitFocus(already ? { mode: 'swarm' } : { mode: 'pair', a, b });
      });
      svgContainer?.addEventListener?.('mouseover', ev => {
        const edgeEl = ev.target?.closest?.('[data-edge-a]');
        if (edgeEl?.dataset?.edgeA && edgeEl?.dataset?.edgeB) {
          applySpotlight('', { a: edgeEl.dataset.edgeA, b: edgeEl.dataset.edgeB });
        }
      });
      svgContainer?.addEventListener?.('mouseleave', () => applySpotlight('', null));

      const viewForResize = root.querySelector('.hv-view');
      if (typeof rootGlobal.ResizeObserver === 'function' && viewForResize && !state.ro) {
        const defer = typeof rootGlobal.requestAnimationFrame === 'function'
          ? rootGlobal.requestAnimationFrame.bind(rootGlobal)
          : fn => setTimeout(fn, 0);
        state.ro = new rootGlobal.ResizeObserver(() => {
          defer(() => {
            const wNow = Number(hostEl.clientWidth) || Number(viewForResize.clientWidth) || 0;
            const nextNarrow = wNow > 0 && wNow < 620;
            if (wNow > 0 && nextNarrow !== state.narrow && state.lastSnap) {
              map(state.lastSnap, hostEl, state.lastOpts);
            }
          });
        });
        state.ro.observe(viewForResize);
      }
    }

    const sumEl = root.querySelector('.hv-sum');
    const viewEl = root.querySelector('.hv-view');
    const stageEl = root.querySelector('.hv-stage');
    const svgEl = root.querySelector('.hv-svg');
    const beesEl = root.querySelector('.hv-bees');
    const cardEl = root.querySelector('.hv-card');
    if (cardEl) { cardEl.hidden = true; cardEl.innerHTML = ''; }

    const measuredW = Number(hostEl.clientWidth) || Number(viewEl?.clientWidth) || Number(rootGlobal.innerWidth) || WIDE_W;
    const narrow = measuredW > 0 && measuredW < 620;
    state.narrow = narrow;

    rootGlobal.SwarmHive?.setMemberMeta?.(members);
    const stInfo = statesFor(snap, opts);
    const counts = stInfo.counts;
    const done = counts.done;
    const total = counts.total;
    const dims = computeTacticalLayout(members, narrow);
    const { pos, rowOf, colOf, budgets } = dims;
    const cutoffSeq = stInfo.live ? Infinity : stInfo.seq;
    const evidence = buildEvidence(snap, members, cutoffSeq);
    const linkMode = opts.linkMode === 'peer' ? 'peer' : opts.linkMode === 'issues' ? 'issues' : 'all';
    const isPeerMode = linkMode === 'peer';
    const isIssuesMode = linkMode === 'issues';
    const adj = new Map();
    const linkAdj = (x, y) => {
      if (!x || !y || x === y) return;
      if (!adj.has(x)) adj.set(x, new Set());
      if (!adj.has(y)) adj.set(y, new Set());
      adj.get(x).add(y);
      adj.get(y).add(x);
    };
    state.adj = adj;

    const issueCore = new Set();
    const issueSet = new Set();
    for (const m of members) {
      if (!isWorkerMember(m)) continue;
      const rec = stInfo.members[m.name];
      if (rec?.visualState === 'wait' || rec?.visualState === 'issue') {
        issueCore.add(m.name);
        issueSet.add(m.name);
        if (rec.blockedOn) issueSet.add(rec.blockedOn);
      }
    }

    if (viewEl) {
      viewEl.classList?.toggle?.('is-scrollable', dims.tier >= 2);
    }
    if (stageEl) {
      stageEl.classList?.toggle?.('is-narrow', narrow);
      stageEl.classList?.toggle?.('is-tier-2', dims.tier === 2);
      stageEl.classList?.toggle?.('is-tier-3', dims.tier === 3);
      stageEl.classList?.remove?.('has-spotlight');
      stageEl.style.aspectRatio = `${dims.w} / ${dims.h}`;
      stageEl.style.minHeight = `${Math.round(dims.h * (narrow ? 0.94 : 0.88))}px`;
    }

    const msgs = (snap?.messages || []).filter(m => !m.control && (stInfo.live || (Number(m.seq) || 0) <= stInfo.seq));
    const latestComm = [...msgs].reverse().find(m => explicitTargetsOf(m, String(m.agent ?? m.sender ?? '')).length);
    const focus = state.focus;
    const focusTouches = name => (focus.mode === 'member' && focus.name === name)
      || (focus.mode === 'pair' && (focus.a === name || focus.b === name));

    if (sumEl) {
      const modeTag = stInfo.live
        ? '<span class="bs-tag ok">实时 LIVE</span>'
        : `<span class="bs-tag info mono">回放 #${stInfo.seq}</span>`;
      const tierNote = dims.tier === 3
        ? `<span class="bs-tag muted">${total} 成员高密度视图</span>`
        : '';
      const legendHtml = `<span class="hv-legend" aria-hidden="true"><span><i class="lg-bus"></i>调度轨</span><span><i class="lg-peer"></i>工蜂互审</span><span><i class="lg-dep"></i>阻塞等待</span></span>`;
      const latestTarget = latestComm ? explicitTargetsOf(latestComm, String(latestComm.agent ?? latestComm.sender ?? ''))[0] : '';
      const crumb = latestComm && latestTarget
        ? `<span class="hv-crumb">${esc(latestComm.agent || latestComm.sender)} → ${esc(latestTarget)} #${latestComm.seq}</span>`
        : '';
      sumEl.innerHTML = `<div class="ov-dots">
          ${modeTag}
          ${tierNote}
          ${counts.active ? `<span class="ov-dot-item"><i class="ov-dot info"></i>工作中 ${counts.active}</span>` : ''}
          ${counts.review ? `<span class="ov-dot-item"><i class="ov-dot warn"></i>待审查 ${counts.review}</span>` : ''}
          ${counts.blocked ? `<span class="ov-dot-item"><i class="ov-dot warn"></i>已阻塞 ${counts.blocked}</span>` : ''}
          ${counts.failed ? `<span class="ov-dot-item"><i class="ov-dot bad"></i>异常 ${counts.failed}</span>` : ''}
        </div><div class="hv-sum-right">${legendHtml}${crumb}</div>`;
    }

    const peerActiveSet = new Set();
    for (const p of evidence.peerPairs) {
      peerActiveSet.add(p.a);
      peerActiveSet.add(p.b);
    }

    // Build SVG layer: Orthogonal Coord circuit traces + Peer arcs + Dep arrows + Directional Flow Pulse + Observer Perch
    if (svgEl) {
      const { w, h, cx, coordY, cardHalfH, rowSlices, listeners } = dims;
      svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);
      const pCoord = pos.get('coordinator') || { x: cx, y: coordY };
      const listenerM = listeners?.[0] || null;
      const pListener = listenerM ? pos.get(listenerM.name) : null;
      const tethers = [];
      const pulsePaths = [];

      // Observer Perch acoustic radar ring & silent side-tether
      if (listenerM && pListener) {
        const lWorking = listenerM.status === 'working';
        tethers.push(`<g class="hv-perch-svg">
          <circle class="hv-radar-ring${lWorking ? ' is-live' : ''}" cx="${pListener.x}" cy="${pListener.y}" r="${narrow ? 34 : 42}" fill="none" stroke="rgba(95,184,138,0.28)" stroke-width="1" stroke-dasharray="3 4"/>
          <line x1="${pCoord.x + (narrow ? 88 : 92)}" y1="${pCoord.y}" x2="${pListener.x - (narrow ? 88 : 92)}" y2="${pListener.y}" stroke="rgba(95,184,138,0.34)" stroke-width="1" stroke-dasharray="2 4"/>
        </g>`);
      }

      const latestSender = latestComm ? String(latestComm.agent ?? latestComm.sender ?? '') : '';
      const latestTargets = latestComm ? explicitTargetsOf(latestComm, latestSender) : [];

      if (!isPeerMode && rowSlices.length) {
        const busPoints = rowSlices.map(rs => rs.y - cardHalfH - 15);
        for (let rIdx = 0; rIdx < rowSlices.length; rIdx++) {
          const rs = rowSlices[rIdx];
          const yBus = busPoints[rIdx];
          for (const item of rs.items) {
            const pw = pos.get(item.name);
            if (!pw) continue;
            if (isIssuesMode && !issueCore.has(item.name)) continue;
            linkAdj('coordinator', item.name);
            const cp = evidence.coordMap.get(item.name);
            const rec = stInfo.members[item.name];
            const isWorking = rec?.visualState === 'working';
            const isSel = isPairSelected(focus, 'coordinator', item.name) || focusTouches(item.name);
            const y1 = pCoord.y + cardHalfH;
            const y2 = pw.y - cardHalfH;
            const pathD = dims.tier === 1
              ? orthoDispatchPath(pCoord.x, y1, yBus, pw.x, y2, false)
              : (rIdx === 0
                  ? orthoDispatchPath(pCoord.x, y1, yBus, pw.x, y2, false)
                  : `M${pw.x},${yBus} L${pw.x},${y2}`);
            const stroke = isIssuesMode
              ? 'var(--sw-honey)'
              : isSel
                ? 'var(--sw-primary)'
                : (cp ? 'rgba(148,163,184,0.36)' : 'rgba(148,163,184,0.13)');
            const strokeOp = isIssuesMode ? ' stroke-opacity="0.72"' : '';
            const sw = isSel ? 1.85 : (cp ? 1.2 : 0.95);
            tethers.push(`<g class="hv-edge${isSel ? ' is-selected' : ''}" data-edge-a="coordinator" data-edge-b="${esc(item.name)}" data-edge-seq="${cp?.lastSeq || ''}">
              <path d="${pathD}" fill="none" stroke="transparent" stroke-width="14"/>
              <path class="hv-edge-vis" d="${pathD}" fill="none" stroke="${stroke}"${strokeOp} stroke-width="${sw}" stroke-linecap="round"/>
              <circle cx="${pw.x}" cy="${y2}" r="2.4" fill="${isSel ? 'var(--sw-primary)' : (cp ? 'rgba(148,163,184,0.62)' : 'rgba(148,163,184,0.28)')}"/>
            </g>`);

            const isLatestUp = latestSender === item.name && latestTargets.includes('coordinator');
            const isLatestDown = latestSender === 'coordinator' && latestTargets.includes(item.name);
            if (!isIssuesMode && (isLatestUp || isLatestDown || (stInfo.live && !snap?.closed && isWorking))) {
              const flowD = dims.tier === 1
                ? orthoDispatchPath(pCoord.x, y1, yBus, pw.x, y2, isLatestUp)
                : `M${pw.x},${isLatestUp ? y2 : yBus} L${pw.x},${isLatestUp ? yBus : y2}`;
              pulsePaths.push(`<path class="hv-flow-pulse" d="${flowD}" fill="none"/>`);
            }
          }
          if (dims.tier > 1 && !isIssuesMode) {
            const xs = rs.items.map(item => pos.get(item.name)?.x).filter(Number.isFinite);
            if (xs.length) {
              const minX = Math.min(pCoord.x, ...xs);
              const maxX = Math.max(pCoord.x, ...xs);
              tethers.unshift(`<line x1="${minX}" y1="${yBus}" x2="${maxX}" y2="${yBus}" stroke="rgba(148,163,184,0.22)" stroke-width="1"/>`);
            }
          }
        }
        if (dims.tier > 1 && !isIssuesMode) {
          tethers.unshift(`<line x1="${pCoord.x}" y1="${pCoord.y + cardHalfH}" x2="${pCoord.x}" y2="${busPoints[busPoints.length - 1]}" stroke="rgba(148,163,184,0.22)" stroke-width="1.15"/>`);
        }
      }

      // Select bounded Worker <-> Worker peer negotiation arcs
      const focusMember = focus.mode === 'member' ? focus.name : '';
      const sourcePeers = isIssuesMode
        ? evidence.peerPairs.filter(p => issueSet.has(p.a) || issueSet.has(p.b))
        : evidence.peerPairs;
      let chosenPeers;
      if (budgets.selectedOnly) {
        chosenPeers = focus.mode === 'pair'
          ? sourcePeers.filter(p => isPairSelected(focus, p.a, p.b)).slice(0, budgets.peerCap)
          : focusMember && focusMember !== 'coordinator'
            ? sourcePeers.filter(p => p.a === focusMember || p.b === focusMember).slice(0, budgets.peerCap)
            : [];
      } else {
        const prioritized = [];
        const rest = [];
        for (const p of sourcePeers) {
          if (isPairSelected(focus, p.a, p.b) || (focusMember && (p.a === focusMember || p.b === focusMember))) {
            prioritized.push(p);
          } else {
            rest.push(p);
          }
        }
        chosenPeers = [...prioritized, ...rest].slice(0, budgets.peerCap);
      }

      const peerArcs = [];
      let labelUsed = 0;
      for (let idx = 0; idx < chosenPeers.length; idx++) {
        const pair = chosenPeers[idx];
        const p1 = pos.get(pair.a);
        const p2 = pos.get(pair.b);
        if (!p1 || !p2) continue;
        linkAdj(pair.a, pair.b);

        const r1 = rowOf.get(pair.a) ?? 0;
        const r2 = rowOf.get(pair.b) ?? 0;
        const c1 = colOf.get(pair.a) ?? 0;
        const c2 = colOf.get(pair.b) ?? 0;
        const isSel = isPairSelected(focus, pair.a, pair.b) || (focusMember && (pair.a === focusMember || pair.b === focusMember));
        const lane = idx % 3;

        let pathD, dirPathD, lx, ly;
        const aIsStart = r1 === r2 ? (p1.x <= p2.x) : (r1 < r2);
        const lastIsA = pair.lastSender === pair.a;
        const orientDir = (sx, sy, cx1, cy1, cx2, cy2, ex, ey, quad = false) => {
          const forward = lastIsA === aIsStart;
          if (quad) return forward ? `M${sx},${sy} Q${cx1},${cy1} ${ex},${ey}` : `M${ex},${ey} Q${cx1},${cy1} ${sx},${sy}`;
          return forward ? `M${sx},${sy} C${cx1},${cy1} ${cx2},${cy2} ${ex},${ey}` : `M${ex},${ey} C${cx2},${cy2} ${cx1},${cy1} ${sx},${sy}`;
        };

        if (r1 === r2) {
          const sx = p1.x <= p2.x ? p1.x : p2.x;
          const ex = p1.x <= p2.x ? p2.x : p1.x;
          const midX = (sx + ex) / 2;
          const bowBelow = Math.abs(c1 - c2) > 1 || (r1 === 0 && !narrow);
          if (bowBelow) {
            const yBot = p1.y + cardHalfH;
            const ctrlY = yBot + (narrow ? 34 : 50) + lane * 14;
            pathD = `M${sx},${yBot} Q${midX.toFixed(1)},${ctrlY.toFixed(1)} ${ex},${yBot}`;
            dirPathD = orientDir(sx, yBot, midX.toFixed(1), ctrlY.toFixed(1), 0, 0, ex, yBot, true);
            lx = midX;
            ly = 0.5 * yBot + 0.5 * ctrlY;
          } else {
            const yTop = p1.y - cardHalfH;
            const ctrlY = yTop - (narrow ? 28 : 36) - lane * 12;
            pathD = `M${sx},${yTop} Q${midX.toFixed(1)},${ctrlY.toFixed(1)} ${ex},${yTop}`;
            dirPathD = orientDir(sx, yTop, midX.toFixed(1), ctrlY.toFixed(1), 0, 0, ex, yTop, true);
            lx = midX;
            ly = 0.5 * yTop + 0.5 * ctrlY;
          }
        } else if (Math.abs(r1 - r2) === 1) {
          const upper = r1 < r2 ? p1 : p2;
          const lower = r1 < r2 ? p2 : p1;
          if (narrow && Math.abs(upper.x - lower.x) >= 40) {
            const goLeft = upper.x < cx || (upper.x === cx && lower.x < cx);
            const cardHalfW = 89;
            const xStart = goLeft ? (upper.x - 24) : (upper.x + 24);
            const yStart = upper.y + cardHalfH;
            const xSide = goLeft ? (lower.x - cardHalfW) : (lower.x + cardHalfW);
            const ySide = lower.y;
            const ctrlX = goLeft ? Math.max(18, Math.min(xStart, xSide) - 24) : Math.min(w - 18, Math.max(xStart, xSide) + 24);
            const ctrlY = (yStart + ySide) / 2 + lane * 6;
            pathD = `M${xStart},${yStart} Q${ctrlX.toFixed(1)},${ctrlY.toFixed(1)} ${xSide},${ySide}`;
            dirPathD = orientDir(xStart, yStart, ctrlX.toFixed(1), ctrlY.toFixed(1), 0, 0, xSide, ySide, true);
            lx = 0.25 * xStart + 0.5 * ctrlX + 0.25 * xSide;
            ly = 0.25 * yStart + 0.5 * ctrlY + 0.25 * ySide;
          } else {
            const y1 = upper.y + cardHalfH;
            const y2 = lower.y - cardHalfH;
            const midY = (y1 + y2) / 2 + (lane - 1) * 6;
            pathD = `M${upper.x},${y1} C${upper.x},${midY.toFixed(1)} ${lower.x},${midY.toFixed(1)} ${lower.x},${y2}`;
            dirPathD = orientDir(upper.x, y1, upper.x, midY.toFixed(1), lower.x, midY.toFixed(1), lower.x, y2, false);
            lx = (upper.x + lower.x) / 2;
            ly = midY;
          }
        } else {
          const leftSide = ((p1.x + p2.x) / 2) < cx;
          const gx = leftSide ? (14 + lane * 8) : (w - 14 - lane * 8);
          const x1 = leftSide ? (p1.x - (narrow ? 68 : 78)) : (p1.x + (narrow ? 68 : 78));
          const x2 = leftSide ? (p2.x - (narrow ? 68 : 78)) : (p2.x + (narrow ? 68 : 78));
          pathD = `M${x1},${p1.y} C${gx},${p1.y} ${gx},${p2.y} ${x2},${p2.y}`;
          dirPathD = orientDir(x1, p1.y, gx, p1.y, gx, p2.y, x2, p2.y, false);
          lx = 0.125 * x1 + 0.75 * gx + 0.125 * x2;
          ly = (p1.y + p2.y) / 2;
        }

        const hot = isSel || idx === 0;
        const stroke = isSel || hot ? 'var(--sw-peer)' : 'var(--sw-primary)';
        const strokeOp = isSel ? 1 : (hot ? 0.82 : 0.52);
        const sw = isSel ? 2.15 : (hot ? 1.7 : 1.3);
        const showLabel = isSel || labelUsed < budgets.labelCap;
        if (showLabel) labelUsed++;

        const badgeTxt = `↔ ${pair.count}`;
        const pillW = Math.max(30, badgeTxt.length * 6.8 + 12);
        const pillHtml = showLabel
          ? `<g class="hv-edge-pill">
              <rect x="${(lx - pillW / 2).toFixed(1)}" y="${(ly - 8.5).toFixed(1)}" width="${pillW.toFixed(1)}" height="17" rx="8.5" fill="var(--sw-card)" stroke="var(--sw-peer)" stroke-opacity="${isSel ? 1 : 0.54}" stroke-width="${isSel ? 1.4 : 1}"/>
              <text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(1)}" text-anchor="middle" fill="${isSel ? 'var(--sw-peer)' : 'var(--sw-fg-2)'}" font-size="9.5" font-family="var(--sw-mono)" font-weight="600">${esc(badgeTxt)}</text>
            </g>`
          : '';

        peerArcs.push(`<g class="hv-edge${isSel ? ' is-selected' : ''}" data-edge-a="${esc(pair.a)}" data-edge-b="${esc(pair.b)}" data-edge-seq="${pair.lastSeq}">
          <title>@${esc(pair.a)} ↔ @${esc(pair.b)} · ${pair.count} 次协作 (最新 #${pair.lastSeq})</title>
          <path d="${pathD}" fill="none" stroke="transparent" stroke-width="14"/>
          <path class="hv-edge-vis" d="${pathD}" fill="none" stroke="${stroke}" stroke-opacity="${strokeOp}" stroke-width="${sw}" marker-start="url(#hv-dot-peer)" marker-end="url(#hv-dot-peer)"/>
          ${pillHtml}
        </g>`);

        const peerIsLatest = latestComm && ((latestSender === pair.a && latestTargets.includes(pair.b)) || (latestSender === pair.b && latestTargets.includes(pair.a)));
        if (peerIsLatest || isPeerMode) {
          pulsePaths.push(`<path class="hv-flow-pulse is-peer" d="${dirPathD}" fill="none"/>`);
        }
      }

      // Dependency arrows ("等待 @who"), bounded by tier budget
      const depList = [];
      for (const m of members) {
        const rec = stInfo.members[m.name];
        if (!rec || rec.visualState !== 'wait' || !rec.blockedOn) continue;
        const pFrom = pos.get(m.name);
        const pTo = pos.get(rec.blockedOn) || pos.get('coordinator');
        if (!pFrom || !pTo) continue;
        linkAdj(m.name, rec.blockedOn);
        depList.push({ from: m.name, to: rec.blockedOn, pFrom, pTo, prio: focusTouches(m.name) || focusTouches(rec.blockedOn) ? 1 : 0 });
      }
      depList.sort((a, b) => b.prio - a.prio || a.from.localeCompare(b.from));
      const depArrows = isPeerMode ? [] : depList.slice(0, budgets.depCap).map(dep => {
        const mx = (dep.pFrom.x + dep.pTo.x) / 2;
        const my = Math.min(dep.pFrom.y, dep.pTo.y) - 32;
        return `<g class="hv-dep">
          <path d="M${dep.pFrom.x},${dep.pFrom.y - cardHalfH} Q${mx.toFixed(1)},${my.toFixed(1)} ${dep.pTo.x},${dep.pTo.y}" fill="none" stroke="var(--sw-honey)" stroke-width="1.65" stroke-dasharray="5 3" marker-end="url(#hv-arrow-wait)"/>
          <text x="${mx.toFixed(1)}" y="${(my - 4).toFixed(1)}" text-anchor="middle" fill="var(--sw-honey)" font-size="9.5" font-weight="600">等待 @${esc(dep.to)}</text>
        </g>`;
      });

      const calloutW = narrow ? 284 : 356;
      const calloutX = narrow ? 12 : (cx - calloutW / 2);
      const calloutCx = calloutX + calloutW / 2;
      const emptyModeCallout = (isPeerMode && !chosenPeers.length)
        ? `<g class="hv-empty-pill"><rect x="${calloutX.toFixed(1)}" y="${(h - 36).toFixed(1)}" width="${calloutW}" height="24" rx="12" fill="var(--sw-card)" stroke="var(--sw-line)"/><text x="${calloutCx.toFixed(1)}" y="${(h - 20).toFixed(1)}" text-anchor="middle" fill="var(--sw-fg-muted)" font-size="${narrow ? 10 : 11}">${narrow ? '蜂王单线调度 · 暂无工蜂 @ 互审连线' : '当前蜂群为蜂王单线调度 · 暂无工蜂间 @ 点对点互审连线'}</text></g>`
        : (isIssuesMode && !issueSet.size)
          ? `<g class="hv-empty-pill"><rect x="${(narrow ? 12 : cx - 144).toFixed(1)}" y="${(h - 36).toFixed(1)}" width="288" height="24" rx="12" fill="var(--sw-card)" stroke="rgba(95,184,138,0.4)"/><text x="${(narrow ? 156 : cx).toFixed(1)}" y="${(h - 20).toFixed(1)}" text-anchor="middle" fill="var(--sw-success)" font-size="${narrow ? 10 : 11}">✓ 当前协作流健康，暂无阻塞或运行异常成员</text></g>`
          : '';

      svgEl.innerHTML = `<defs>
        <marker id="hv-dot-peer" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="4.5" markerHeight="4.5"><circle cx="4" cy="4" r="2.8" fill="var(--sw-peer)"/></marker>
        <marker id="hv-arrow-wait" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--sw-honey)"/></marker>
      </defs>
      ${tethers.join('')}
      ${peerArcs.join('')}
      ${pulsePaths.join('')}
      ${depArrows.join('')}
      ${emptyModeCallout}
      <text x="${w - 14}" y="15" text-anchor="end" fill="currentColor" opacity="0.52" font-size="10.5" font-family="var(--sw-mono)" font-weight="500">${done}/${total} 已完成</text>`;
    }

    // Latest brief/message whisper lookup per worker (Tier 1 wide only)
    const lastTextByWorker = new Map();
    if (dims.tier === 1 && !narrow) {
      for (const msg of msgs) {
        const sdr = String(msg.agent ?? msg.sender ?? '');
        if (sdr && sdr !== 'coordinator' && msg.text) lastTextByWorker.set(sdr, cleanSnippet(msg.text, 22));
      }
    }

    if (beesEl) {
      const { w, h, cx, coordY } = dims;
      beesEl.innerHTML = '';
      for (const m of members) {
        const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
        const isLis = isListenerMember(m);
        const rec = stInfo.members[m.name] || { visualState: 'idle', taskState: 'queued', blockedOn: null };
        const st = isLis ? (m.status === 'working' ? 'working' : 'done') : (rec.visualState || 'idle');
        const p = pos.get(m.name) || { x: cx, y: coordY };
        const btn = document.createElement('button');
        btn.type = 'button';
        const isSel = (focus.mode === 'member' && focus.name === m.name)
          || (focus.mode === 'pair' && (focus.a === m.name || focus.b === m.name));
        const isDimmed = !isCoord && !isLis && (
          (isPeerMode && !peerActiveSet.has(m.name))
          || (isIssuesMode && !issueSet.has(m.name))
        );
        const tierCls = dims.tier > 1 && !isLis ? ` is-tier-${dims.tier}` : '';
        btn.className = `hv-bee ${st} sz-m${tierCls}${isSel ? ' is-selected' : ''}${isCoord ? ' is-queen' : ''}${isLis ? ' is-listener' : ''}${isDimmed ? ' is-dimmed' : ''}`;
        btn.dataset.n = m.name;
        btn.setAttribute('data-n', m.name);

        const stText = isLis
          ? (m.status === 'working' ? '正在翻译群聊…' : `已译 ${m.listenerChatCount || 0} 条 · 点击监工`)
          : st === 'wait' && rec.blockedOn
            ? `等待 @${rec.blockedOn}`
            : (isCoord ? (st === 'working' ? '调度中' : '协调中枢') : (BEE_LABEL[st] || st));
        const subText = isCoord
          ? (ENGINE_LABEL[m.engine] || 'Antigravity')
          : isLis
            ? (m.variant || m.model || ENGINE_LABEL[m.engine] || '监听蜂')
            : (m.variant || ENGINE_LABEL[m.engine] || m.engine || 'worker');
        const deptInfo = !isCoord && !isLis && m.department && DEPT_META[m.department] ? DEPT_META[m.department] : null;
        const deptTagHtml = deptInfo ? `<span class="hv-dept-tag is-${deptInfo.cls}">${deptInfo.short}</span>` : '';
        const titleParts = [`@${m.name}`, deptInfo ? deptInfo.label : (isLis ? '🎧 监听蜂' : ''), stText, subText].filter(Boolean);
        if (rec.note) titleParts.push(cleanSnippet(rec.note, 80));
        btn.title = titleParts.join(' · ');

        const tileBg = rootGlobal.SwarmHive?.tileBgForEngine
          ? rootGlobal.SwarmHive.tileBgForEngine(m.engine, isCoord ? '#f5bd38' : (m.variantAccent || m.visual?.color))
          : '';
        const whisperTxt = !isCoord && !isLis && !narrow && dims.tier === 1 ? (lastTextByWorker.get(m.name) || cleanSnippet(m.brief, 22)) : '';
        const whisperHtml = whisperTxt ? `<span class="hv-whisper">${esc(whisperTxt)}</span>` : '';

        // Mini Turn Strip (strictly <span> markers inside <button>, never nested <button>)
        let stripHtml = '';
        if (!isCoord && !isLis) {
          const events = evidence.stripMap.get(m.name) || [];
          if (events.length) {
            const overflow = Math.max(0, events.length - budgets.stripCap);
            const shown = events.slice(-budgets.stripCap);
            stripHtml = `<span class="hv-turn-strip" aria-hidden="true">${
              shown.map(ev => `<span class="hv-tdot is-${ev.kind}" title="${esc(ev.title)}"></span>`).join('')
            }${overflow ? `<span class="hv-tmore">+${overflow}</span>` : ''}</span>`;
          }
        }

        const spriteSz = dims.tier === 3 && !isLis ? 'xs' : 'sm';
        const displayName = isCoord ? 'Coordinator' : isLis ? '🎧 监听蜂' : m.name;
        btn.style.left = `${((p.x / w) * 100).toFixed(2)}%`;
        btn.style.top = `${((p.y / h) * 100).toFixed(2)}%`;
        btn.innerHTML = `${whisperHtml}<span class="hv-bee-tile"${tileBg ? ` style="${esc(tileBg)}"` : ''}>${spriteHtml(m, isLis && m.status !== 'working' ? 'done' : st, spriteSz)}</span><span class="hv-bee-meta"><span class="hv-bee-name-row"><span class="hv-bee-name">${esc(displayName)}</span>${deptTagHtml}</span>${dims.tier < 3 || isLis ? `<span class="hv-bee-sub">${esc(subText)}</span>` : ''}<span class="hv-bee-st"><i class="hv-st-dot" aria-hidden="true"></i>${esc(stText)}</span>${stripHtml}</span>`;
        beesEl.appendChild(btn);
      }
    }

    if (stageEl) stageEl.style.transform = `scale(${state.zoom})`;

    // Render In-Place Focus Chronicle Panel below stage (OUTSIDE .hv-view)
    if (state.chronicleEl) {
      renderChronicle(state.chronicleEl, {
        snap,
        members,
        stInfo,
        evidence,
        focus,
        narrow,
        messagesOffset: Math.max(0, Number(opts.messagesOffset ?? snap?.messagesOffset) || 0),
        totalMessages: Math.max(msgs.length, Number(snap?.totalMessages) || 0),
      });
    }
  }

  function renderChronicle(el, ctx) {
    const { snap, members, stInfo, evidence, focus, messagesOffset, totalMessages } = ctx;
    const byName = new Map(members.map(m => [m.name, m]));
    const covNote = messagesOffset > 0
      ? `<span class="bs-tag muted" title="当前仅载入最近 ${totalMessages - messagesOffset} 条消息，前 ${messagesOffset} 条可在回放或消息板加载">仅近期 ${Math.max(0, totalMessages - messagesOffset)}/${totalMessages}</span>`
      : '';
    const replayBadge = !stInfo.live ? `<span class="bs-tag info mono">截止 #${stInfo.seq}</span>` : '';

    if (focus.mode === 'pair') {
      const mA = byName.get(focus.a) || { name: focus.a };
      const mB = byName.get(focus.b) || { name: focus.b };
      const stA = stInfo.members[focus.a]?.visualState || 'idle';
      const stB = stInfo.members[focus.b]?.visualState || 'idle';
      const pairMsgs = evidence.timeline.filter(item => {
        if (item.kind !== 'msg') return false;
        const { sender, explicitTargets } = item;
        return (sender === focus.a && explicitTargets.includes(focus.b))
          || (sender === focus.b && explicitTargets.includes(focus.a));
      });

      const rowsHtml = pairMsgs.length ? pairMsgs.map(item => {
        const m = item.msg;
        const sdr = item.sender;
        const mSdr = byName.get(sdr) || { name: sdr };
        const tStr = fmtClock(m.time || m.timestamp);
        const sig = m.taskState || (m.done ? 'review' : '');
        const sigTag = sig && STATE_META[sig] ? `<span class="bs-tag ${STATE_META[sig].cls}">${STATE_META[sig].label}</span>` : '';
        return `<div class="hv-ch-item">
          <span class="hv-ch-av">${spriteHtml(mSdr, stInfo.members[sdr]?.visualState || 'idle', 'xs')}</span>
          <div class="hv-ch-main">
            <div class="hv-ch-top">
              <button type="button" class="member-link" data-focus-member="${esc(sdr)}">@${esc(sdr)}</button>
              <span class="hv-ch-arrow">→ @${esc(sdr === focus.a ? focus.b : focus.a)}</span>
              ${sigTag}
              <button type="button" class="seq-pill" data-ms-seq="${item.seq}" title="在消息板查看 #${item.seq}">#${item.seq}</button>
              ${tStr ? `<time>${esc(tStr)}</time>` : ''}
            </div>
            <div class="hv-ch-txt">${esc(cleanSnippet(m.text, 280) || '(无正文)')}</div>
          </div>
        </div>`;
      }).join('') : `<p class="bs-muted hv-ch-empty">@${esc(focus.a)} 与 @${esc(focus.b)} 在当前窗口内暂无点对点直接对话。</p>`;

      el.innerHTML = `<header class="hv-chronicle-head">
        <div class="hv-ch-title">
          ${spriteHtml(mA, stA, 'xs')}
          <strong>@${esc(focus.a)}</strong>
          <span class="hv-ch-pair-sep">↔</span>
          ${spriteHtml(mB, stB, 'xs')}
          <strong>@${esc(focus.b)}</strong>
          <span class="bs-tag info">${pairMsgs.length} 条点对点对话</span>
          ${replayBadge}${covNote}
        </div>
        <div class="bs-btn-row">
          <button type="button" class="ghost-btn sm" data-focus-member="${esc(focus.a)}">聚焦 @${esc(focus.a)}</button>
          <button type="button" class="ghost-btn sm" data-focus-member="${esc(focus.b)}">聚焦 @${esc(focus.b)}</button>
          <button type="button" class="ghost-btn sm" data-focus-reset="1">返回全局</button>
        </div>
      </header>
      <div class="hv-chronicle-body">${rowsHtml}</div>`;
      return;
    }

    if (focus.mode === 'member') {
      const name = focus.name;
      const m = byName.get(name) || { name };
      const isCoord = name === 'coordinator' || m.role === 'coordinator';
      const rec = stInfo.members[name] || {};
      const st = rec.visualState || 'idle';
      const stLbl = st === 'wait' && rec.blockedOn ? `等待 @${rec.blockedOn}` : (isCoord ? '协调中枢' : (BEE_LABEL[st] || st));
      const canAccept = !isCoord && !snap?.closed && ['review', 'blocked'].includes(rec.taskState);
      const stripEvents = evidence.stripMap.get(name) || [];

      const memberEntries = evidence.timeline.filter(item => {
        if (item.kind === 'event') return item.ev.member === name;
        return item.sender === name
          || item.explicitTargets.includes(name)
          || Boolean(item.updates && Object.hasOwn(item.updates, name));
      });

      const summaryParts = [];
      if (!isCoord) {
        const sub = m.variant || ENGINE_LABEL[m.engine] || m.engine || '';
        if (sub) summaryParts.push(`<span class="bs-tag">${esc(sub)}</span>`);
        if (m.branch) summaryParts.push(`<span class="bs-tag mono">${esc(m.branch)}</span>`);
        if (m.changedFileCount > 0) summaryParts.push(`<span class="bs-tag ok">${m.changedFileCount} 文件变更</span>`);
        if (m.turnCount > 0) summaryParts.push(`<span class="bs-tag muted">${m.turnCount} 轮</span>`);
        const liveNote = m.errorSummary || m.taskNote || '';
        if (liveNote) summaryParts.push(`<span class="hv-ch-summary-note">${!stInfo.live ? '[实时摘要] ' : ''}${esc(cleanSnippet(liveNote, 120))}</span>`);
      } else if (snap?.plan?.goal?.line) {
        summaryParts.push(`<span class="hv-ch-summary-note">${esc(cleanSnippet(snap.plan.goal.line, 120))}</span>`);
      }

      const rowsHtml = memberEntries.length ? memberEntries.map(item => {
        if (item.kind === 'event') {
          const ev = item.ev;
          const toMeta = STATE_META[ev.to] || { label: ev.to || '变更', cls: 'muted' };
          const fromLbl = ev.from ? `${STATE_META[ev.from]?.label || ev.from} → ` : '';
          return `<div class="hv-ch-item is-ev">
            <span class="hv-ch-ev-dot ${toMeta.cls}" aria-hidden="true"></span>
            <div class="hv-ch-main">
              <div class="hv-ch-top">
                <span class="bs-tag ${toMeta.cls}">状态迁移</span>
                <span class="hv-ch-ev-desc">${esc(fromLbl + toMeta.label)}${ev.blockedOn ? ` (等待 @${esc(ev.blockedOn)})` : ''}</span>
                <span class="seq">#${item.seq}</span>
              </div>
              ${ev.note ? `<div class="hv-ch-txt">${esc(cleanSnippet(ev.note, 200))}</div>` : ''}
            </div>
          </div>`;
        }
        const msg = item.msg;
        const mSdr = byName.get(item.sender) || { name: item.sender };
        const tStr = fmtClock(msg.time || msg.timestamp);
        const dirLbl = item.sender === name
          ? (item.explicitTargets.length ? `→ ${item.explicitTargets.map(t => `@${t}`).join(', ')}` : '公开发布')
          : `发给 @${name}`;
        const turnTag = msg.turnId ? `<span class="bs-tag mono" title="Turn ${esc(msg.turnId)}">Turn ${esc(String(msg.turnId).slice(0, 6))}</span>` : '';
        return `<div class="hv-ch-item">
          <span class="hv-ch-av">${spriteHtml(mSdr, stInfo.members[item.sender]?.visualState || 'idle', 'xs')}</span>
          <div class="hv-ch-main">
            <div class="hv-ch-top">
              <strong>@${esc(item.sender)}</strong>
              <span class="hv-ch-arrow">${esc(dirLbl)}</span>
              ${turnTag}
              <button type="button" class="seq-pill" data-ms-seq="${item.seq}" title="在消息板查看 #${item.seq}">#${item.seq}</button>
              ${tStr ? `<time>${esc(tStr)}</time>` : ''}
            </div>
            <div class="hv-ch-txt">${esc(cleanSnippet(msg.text, 240) || '(系统更新)')}</div>
          </div>
        </div>`;
      }).join('') : `<p class="bs-muted hv-ch-empty">@${esc(name)} 尚无消息或状态流转记录。</p>`;

      el.innerHTML = `<header class="hv-chronicle-head">
        <div class="hv-ch-title">
          ${spriteHtml(m, st, 'sm')}
          <strong>@${esc(name)}</strong>
          <span class="bs-tag ${STATE_META[rec.taskState]?.cls || 'info'}">${esc(stLbl)}</span>
          ${stripEvents.length ? `<span class="hv-turn-strip hv-ch-strip" aria-hidden="true">${stripEvents.slice(-12).map(ev => `<span class="hv-tdot is-${ev.kind}" title="${esc(ev.title)}"></span>`).join('')}</span>` : ''}
          ${replayBadge}${covNote}
        </div>
        <div class="bs-btn-row">
          ${canAccept ? `<button type="button" class="ov-accept-btn" data-chronicle-accept="${esc(name)}">验收</button>` : ''}
          ${!isCoord ? `<button type="button" class="bs-primary-btn sm" data-chronicle-open="${esc(name)}">打开运行日志抽屉 ↗</button>` : ''}
          <button type="button" class="ghost-btn sm" data-focus-reset="1">返回全局</button>
        </div>
      </header>
      ${summaryParts.length ? `<div class="hv-chronicle-summary">${summaryParts.join('')}</div>` : ''}
      <div class="hv-chronicle-body">${rowsHtml}</div>`;
      return;
    }

    // Default ('swarm'): Swarm-wide milestones + quick peer negotiation chips
    const milestones = [...evidence.timeline].reverse().filter(item => {
      if (item.kind === 'event') return ['done', 'review', 'failed', 'blocked', 'cancelled'].includes(item.ev.to);
      return item.msg.done || ['review', 'done', 'failed', 'blocked'].includes(item.msgSignal) || (item.sender && item.sender !== 'coordinator');
    }).slice(0, 12);

    const pairChipsHtml = evidence.peerPairs.slice(0, 4).map(p =>
      `<button type="button" class="hv-pair-chip" data-focus-pair-a="${esc(p.a)}" data-focus-pair-b="${esc(p.b)}" title="查看 @${esc(p.a)} 与 @${esc(p.b)} 点对点对话">@${esc(p.a)} ↔ @${esc(p.b)} <span>${p.count}</span></button>`
    ).join('');

    const itemsHtml = milestones.length ? milestones.map(item => {
      if (item.kind === 'event') {
        const ev = item.ev;
        const meta = STATE_META[ev.to] || { label: ev.to, cls: 'muted' };
        return `<div class="hv-ch-item is-ev">
          <span class="hv-ch-ev-dot ${meta.cls}" aria-hidden="true"></span>
          <div class="hv-ch-main">
            <div class="hv-ch-top">
              <span class="bs-tag ${meta.cls}">${esc(meta.label)}</span>
              <button type="button" class="member-link" data-focus-member="${esc(ev.member)}">@${esc(ev.member)}</button>
              <span class="seq">#${item.seq}</span>
            </div>
            ${ev.note ? `<div class="hv-ch-txt">${esc(cleanSnippet(ev.note, 180))}</div>` : ''}
          </div>
        </div>`;
      }
      const m = item.msg;
      const sdr = item.sender || 'worker';
      const mSdr = byName.get(sdr) || { name: sdr };
      const stMem = stInfo.members[sdr]?.taskState;
      const tagMeta = item.msgSignal === 'failed'
        ? ['异常', 'bad']
        : (item.msgSignal === 'done' || stMem === 'done')
          ? ['已完成', 'ok']
          : (m.done || item.msgSignal === 'review')
            ? ['待审查', 'warn']
            : item.msgSignal === 'blocked'
              ? ['已阻塞', 'warn']
              : ['进展', 'info'];
      const tStr = fmtClock(m.time || m.timestamp);
      return `<div class="hv-ch-item">
        <span class="hv-ch-av">${spriteHtml(mSdr, stInfo.members[sdr]?.visualState || 'idle', 'xs')}</span>
        <div class="hv-ch-main">
          <div class="hv-ch-top">
            <span class="bs-tag ${tagMeta[1]}">${tagMeta[0]}</span>
            <button type="button" class="member-link" data-focus-member="${esc(sdr)}">@${esc(sdr)}</button>
            <button type="button" class="seq-pill" data-ms-seq="${item.seq}" title="在消息板查看 #${item.seq}">#${item.seq}</button>
            ${tStr ? `<time>${esc(tStr)}</time>` : ''}
          </div>
          <div class="hv-ch-txt">${esc(cleanSnippet(m.text, 200))}</div>
        </div>
      </div>`;
    }).join('') : '<p class="bs-muted hv-ch-empty">暂无关键进展。点击画布上的成员卡片或协作弧线，可在此就地聚焦时间线或对话。</p>';

    el.innerHTML = `<header class="hv-chronicle-head">
      <div class="hv-ch-title">
        <strong>Swarm 协作里程碑</strong>
        <span class="bs-tag muted">${milestones.length} 条记录</span>
        ${replayBadge}${covNote}
      </div>
      ${pairChipsHtml ? `<div class="hv-pair-chips">${pairChipsHtml}</div>` : '<span class="bs-muted">点击节点或连线就地聚焦</span>'}
    </header>
    <div class="hv-chronicle-body">${itemsHtml}</div>`;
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
          curOpts.onFocusChange?.({ mode: 'pair', a: from, b: to });
          return;
        }
        const nodeEl = ev.target?.closest?.('[data-n]');
        if (nodeEl) {
          const n = nodeEl.dataset.n;
          state.selected = state.selected === n ? '' : n;
          graph(state.lastSnap, hostEl, curOpts);
          curOpts.onFocusChange?.(state.selected ? { mode: 'member', name: state.selected } : { mode: 'swarm' });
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

    const cx = GR_W / 2, cy = GR_H / 2;
    const rx = Math.min(318, GR_W * 0.36), ry = Math.min(156, GR_H * 0.35);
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
      const curveOffset = bidir ? 42 : 22;
      const mx = (p1.x + p2.x) / 2 - (dy / dist) * curveOffset;
      const my = (p1.y + p2.y) / 2 + (dx / dist) * curveOffset;
      const endPt = clipToNodeBox({ x: mx, y: my }, p2, 78, 25);
      const hot = state.selected && (state.selected === e.from || state.selected === e.to);
      const sw = Math.min(4.8, 1.4 + Math.log2(1 + (e.count || 1)) * 1.05).toFixed(2);
      const lastSeq = Array.isArray(e.seqs) && e.seqs.length ? e.seqs[e.seqs.length - 1] : '';
      const t = bidir ? 0.36 : 0.44;
      const omt = 1 - t;
      const tx = omt * omt * p1.x + 2 * omt * t * mx + t * t * endPt.x;
      const ty = omt * omt * p1.y + 2 * omt * t * my + t * t * endPt.y;
      return `<g class="hv-gedge" data-edge-from="${esc(e.from)}" data-edge-to="${esc(e.to)}" data-edge-seq="${lastSeq}" style="cursor:pointer">
        <path d="M${p1.x},${p1.y} Q${mx.toFixed(1)},${my.toFixed(1)} ${endPt.x.toFixed(1)},${endPt.y.toFixed(1)}" fill="none" stroke="${hot ? 'var(--sw-primary)' : 'rgba(148,163,184,0.44)'}" stroke-width="${sw}" ${e.direct === 0 ? 'stroke-dasharray="4 4"' : ''} marker-end="url(#gr-arrow-${hot ? 'hot' : 'dim'})"/>
        <circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="10.5" fill="var(--sw-card)" stroke="${hot ? 'var(--sw-primary)' : 'rgba(148,163,184,0.38)'}"/>
        <text x="${tx.toFixed(1)}" y="${(ty + 3.5).toFixed(1)}" text-anchor="middle" fill="${hot ? 'var(--sw-primary)' : 'var(--sw-fg-2)'}" font-size="9.5" font-weight="600">${e.count}</text>
      </g>`;
    }).join('');

    const nodesHtml = visibleMembers.map(m => {
      const p = pos.get(m.name);
      const rec = stInfo.members[m.name] || {};
      const st = rec.visualState || 'idle';
      const isSel = state.selected === m.name;
      const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
      const accent = isCoord ? 'var(--sw-honey)' : safeHex(m.variantAccent || m.visual?.accent || m.visual?.color || ENGINE_COLOR[m.engine], '#a78bfa');
      const lbl = isCoord ? '协调者' : (BEE_LABEL[st] || st);
      const src = rootGlobal.SwarmHive?.beeSrc ? rootGlobal.SwarmHive.beeSrc(m.name, st === 'working' ? 'working' : 'landed') : '';
      return `<g class="hv-gnode" data-n="${esc(m.name)}" transform="translate(${p.x},${p.y})" style="cursor:pointer;${st === 'retired' || st === 'unborn' ? 'opacity:0.48' : ''}">
        <rect x="-76" y="-23" width="152" height="46" rx="10" fill="var(--sw-card)" stroke="${isSel ? 'var(--sw-primary)' : accent}" stroke-width="${isSel ? 2.1 : 1.25}"/>
        ${src ? `<image href="${esc(src)}" x="-67" y="-12" width="26" height="21" style="image-rendering:pixelated"/>` : `<circle cx="-54" cy="0" r="8" fill="${accent}"/>`}
        <text x="-35" y="-3" fill="var(--sw-fg)" font-size="11.5" font-weight="600">${esc(clip(m.name, 14))}</text>
        <text x="-35" y="12" fill="var(--sw-fg-muted)" font-size="10">${esc(lbl)}</text>
      </g>`;
    }).join('');

    wrap.innerHTML = `<svg class="hv-graph-svg" viewBox="0 0 ${GR_W} ${GR_H}" role="img" aria-label="协作提及关系图">
      <defs>
        <marker id="gr-arrow-dim" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="rgba(148,163,184,0.72)"/></marker>
        <marker id="gr-arrow-hot" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--sw-primary)"/></marker>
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
    landmarks,
    edgeCounts,
    DEPT_META,
  });
})();
