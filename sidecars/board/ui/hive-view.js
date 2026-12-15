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
  };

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
    const swarmTitle = snap.title || snap.swarm?.title || '';
    const goalTitle = snap.plan?.goal?.title || '';
    const missionTitle = swarmTitle || goalTitle || '协作进度';
    const rawLine = snap.plan?.goal?.line || goalTitle;
    const line = rawLine !== missionTitle ? rawLine : '';

    const badgeOrder = ['active', 'review', 'blocked', 'failed', 'cancelled', 'done', 'queued'];
    const dotsHtml = badgeOrder
      .filter(k => counts[k] > 0 || k === 'done')
      .map(k => {
        const meta = STATE_META[k];
        return `<span class="ov-dot-item"><i class="ov-dot ${meta.cls}" aria-hidden="true"></i>${meta.label} ${counts[k]}</span>`;
      }).join('');

    const progressHtml = ['done', 'active', 'review', 'blocked', 'failed', 'cancelled', 'queued']
      .filter(k => counts[k] > 0)
      .map(k => `<span class="${STATE_META[k].cls}" style="flex-grow:${counts[k]}" title="${STATE_META[k].label} ${counts[k]}"></span>`).join('');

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
      const ownerMem = byName.get(primary);
      const foreignOwner = Boolean(snap?.conversationId && ownerMem?.sessionOwner && ownerMem.sessionOwner !== snap.conversationId);
      const canAccept = state === 'review' && !snap.closed && !foreignOwner && !ownerMem?.upstreamStale;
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
    const workerMembers = members.filter(m => m !== coordMember);
    const msgs = (snap.messages || []).filter(m => !m.control);
    const latestMsg = msgs.length ? msgs[msgs.length - 1] : null;
    const queenSummary = latestMsg
      ? `#${latestMsg.seq} @${latestMsg.agent || latestMsg.sender}: ${cleanSnippet(latestMsg.text, 92)}`
      : (snap.closed ? '本次协作已归档闭合。' : '协调者待命中，随时调度新任务。');

    const queenTileBg = rootGlobal.SwarmHive?.tileBgForEngine
      ? rootGlobal.SwarmHive.tileBgForEngine(coordMember?.engine || 'antigravity', '#f5bd38')
      : '';
    const queenHtml = coordMember ? `<div class="ov-queen-card">
      <span class="bs-bee-tile sz-md"${queenTileBg ? ` style="${esc(queenTileBg)}"` : ''}>${spriteHtml(coordMember, stInfo.members[coordMember.name]?.visualState || 'idle', 'md')}</span>
      <div class="ov-queen-info">
        <div class="ov-queen-top"><strong>Coordinator</strong><span class="bs-tag">协调者</span></div>
        <div class="ov-queen-sub" title="${esc(queenSummary)}">${esc(queenSummary)}</div>
      </div>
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
        ${(deptInfo || m.slotLabel) ? `<span class="bs-slot-badge" title="${esc([deptInfo?.short, m.slotLabel].filter(Boolean).join(' · '))}">${esc([deptInfo?.short, m.slotLabel].filter(Boolean).join(' · '))}</span>` : ''}
        <em class="bs-crew-eng">${esc(engName)}</em>
      </button>`;
    }).join('');

    const jobsList = Array.isArray(snap.jobs) ? snap.jobs : [];
    const jobsHtml = jobsList.length ? `<section class="ov-jobs" aria-label="批量任务">
      <div class="ov-sec-head"><h3>批量任务</h3><span class="ov-sec-cnt">${jobsList.length}</span></div>
      <div class="ov-job-list">${jobsList.map(job => {
        const jTotal = Math.max(0, Number(job.total) || 0);
        const jDone = Math.max(0, Number(job.done) || 0);
        const jFail = Math.max(0, Number(job.failed) || 0);
        const jPct = jTotal ? Math.min(100, Math.round(((jDone + jFail) / jTotal) * 100)) : 0;
        const jDonePct = jTotal ? Math.min(100, Math.round((jDone / jTotal) * 100)) : 0;
        const jFailPct = jTotal ? Math.min(100 - jDonePct, Math.round((jFail / jTotal) * 100)) : 0;
        const jRate = Number(job.items_per_sec) > 0 ? `${Number(job.items_per_sec).toFixed(1)}/s` : '';
        const jDoneState = job.status === 'done' || job.status === 'completed';
        const jCls = jDoneState ? 'ok' : job.status === 'failed' ? 'bad' : job.status === 'running' ? 'info' : 'muted';
        const jLabel = jDoneState ? '已完成' : job.status === 'failed' ? '已失败' : job.status === 'running' ? '运行中' : job.status === 'cancelled' ? '已取消' : '排队中';
        const meta = [
          `${jDone}/${jTotal}`,
          jFail ? `${jFail} 失败` : '',
          job.mode || '',
          job.engine || '',
          jRate,
        ].filter(Boolean).join(' · ');
        return `<article class="ov-job-card">
          <div class="ov-job-head">
            <strong class="ov-job-title">${esc(job.title || job.job_id)}</strong>
            <span class="bs-tag ${jCls}">${jLabel}</span>
          </div>
          <div class="ov-job-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${jPct}">
            <span class="is-ok" style="width:${jDonePct}%"></span>
            <span class="is-bad" style="width:${jFailPct}%"></span>
          </div>
          <div class="ov-job-meta">${esc(meta)}</div>
        </article>`;
      }).join('')}</div>
    </section>` : '';

    const decisionsList = Array.isArray(snap.decisions) ? snap.decisions : [];
    const recentDecisions = decisionsList.slice(-3).reverse();
    const decisionsHtml = recentDecisions.length ? `<section class="ov-decisions" aria-label="已沉淀结论">
      <div class="ov-sec-head"><h3>已沉淀结论</h3><span class="ov-sec-cnt">${decisionsList.length}</span></div>
      <div class="ov-decision-list">${recentDecisions.map(d => {
        const huddleTag = d.huddle ? `<span class="bs-tag hv-ch-sess" style="--sp-rgb:var(--sw-session-teal-rgb)">#${esc(d.huddle)}</span>` : '';
        const topicTxt = d.topic || d.huddle || '小群决议';
        const parts = Array.isArray(d.participants) && d.participants.length
          ? d.participants.map(n => byName.get(n)?.callsign || n).join(' · ')
          : '';
        const tStr = fmtClock(d.concludedAt);
        return `<article class="ov-decision-card">
          <div class="ov-decision-head">
            ${huddleTag}
            <strong class="ov-decision-topic" title="${esc(topicTxt)}">${esc(topicTxt)}</strong>
          </div>
          <p class="ov-decision-summary">${esc(cleanSnippet(d.summary || '', 220))}</p>
          ${(parts || tStr) ? `<div class="ov-decision-foot"><span>${esc(parts)}</span>${tStr ? `<time>${esc(tStr)}</time>` : ''}</div>` : ''}
        </article>`;
      }).join('')}</div>
    </section>` : '';

    wrap.innerHTML = `<section class="ov-mission" aria-label="任务总览">
      <div class="ov-mission-title">
        <h2>${esc(missionTitle)}</h2>
        ${line ? `<p>${esc(line)}</p>` : ''}
      </div>
      ${queenHtml}
      <div class="ov-telemetry">
        <div class="ov-bar-left"><span class="ov-ratio-txt"><strong>${done} / ${total}</strong> 项任务已完成</span></div>
        <div class="ov-mission-progress" role="progressbar" aria-label="已完成任务" aria-valuemin="0" aria-valuemax="${Math.max(1, total)}" aria-valuenow="${Math.min(done, Math.max(1, total))}" aria-valuetext="${done} / ${total} 项任务已完成">${progressHtml}</div>
        <div class="ov-dots">${dotsHtml}</div>
      </div>
    </section>
    ${alertsHtml}
    ${decisionsHtml}
    ${jobsHtml}
    <section aria-label="任务线">
      <div class="ov-sec-head"><h3>任务线</h3><span class="ov-sec-cnt">${workstreams.length}</span></div>
      <div class="ov-threads">${threadBlocks.join('') || '<p class="bs-muted">暂无工作流任务，请添加成员开始协作。</p>'}</div>
    </section>
    <section aria-label="团队成员">
      <div class="ov-sec-head"><h3>团队成员</h3><span class="ov-sec-cnt">${workerMembers.length}</span></div>
      <div class="ov-team-wrap">
        ${workersHtml ? `<div class="ov-team o2-crew">${workersHtml}</div>` : ''}
      </div>
    </section>`;
  }

  function regularHexPath(cx, cy, r, cornerR = 6) {
    const pts = [];
    for (let i = 0; i < 6; i++) {
      const rad = ((-90 + i * 60) * Math.PI) / 180;
      pts.push([cx + r * Math.cos(rad), cy + r * Math.sin(rad)]);
    }
    let d = '';
    for (let i = 0; i < 6; i++) {
      const prev = pts[(i + 5) % 6];
      const curr = pts[i];
      const next = pts[(i + 1) % 6];
      const v1x = prev[0] - curr[0], v1y = prev[1] - curr[1];
      const v2x = next[0] - curr[0], v2y = next[1] - curr[1];
      const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
      const p1x = curr[0] + (v1x / l1) * cornerR;
      const p1y = curr[1] + (v1y / l1) * cornerR;
      const p2x = curr[0] + (v2x / l2) * cornerR;
      const p2y = curr[1] + (v2y / l2) * cornerR;
      d += (i === 0 ? `M${p1x.toFixed(1)},${p1y.toFixed(1)}` : ` L${p1x.toFixed(1)},${p1y.toFixed(1)}`);
      d += ` Q${curr[0].toFixed(1)},${curr[1].toFixed(1)} ${p2x.toFixed(1)},${p2y.toFixed(1)}`;
    }
    return `${d} Z`;
  }

  const NODE_HEX_OUTER = regularHexPath(56, 64, 61.5, 7);
  const NODE_HEX_INNER = regularHexPath(56, 64, 55.5, 5.5);

  function compactHexModel(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    return s
      .replace(/^(?:codex-gpt-|codex-|claude-|antigravity-|opencode-|dsh-|pi-)/i, '')
      .replace(/^Antigravity$/i, 'AGY');
  }

  const HEX_NEIGHBORS = [[-1, 0], [1, 0], [0, -1], [1, -1], [-1, 1], [0, 1]];
  const HEX_RING1_CLUSTER = [[-1, 0], [0, -1], [1, -1], [1, 0], [0, 1], [-1, 1]];
  const HEX_SPIRAL_DIRS = [[1, -1], [1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1]];
  const SESSION_PALETTE = [
    { key: 'main', rgb: 'var(--sw-session-amber-rgb)', hex: 'var(--sw-session-amber)' },
    { key: 'h1',   rgb: 'var(--sw-session-teal-rgb)',  hex: 'var(--sw-session-teal)' },
    { key: 'h2',   rgb: 'var(--sw-session-violet-rgb)', hex: 'var(--sw-session-violet)' },
    { key: 'h3',   rgb: 'var(--sw-session-coral-rgb)', hex: 'var(--sw-session-coral)' },
  ];
  const CAP_LABEL = { readonly: '只读', workspace: '工作区读写', full: '完全放行' };

  function resolveMemberSession(m, stRec) {
    if (!m) return 'main';
    if (m.name === 'coordinator' || m.role === 'coordinator') return 'main';
    if (m.sessionGroup) return m.sessionGroup;
    if (m.activeChannel && m.activeChannel !== 'main') return m.activeChannel;
    if (m.activeChannel === null) return 'idle';
    if (stRec?.visualState === 'done' || m.taskState === 'standby') return 'idle';
    if (m.status === 'waiting' && m.taskState === 'done') return 'idle';
    return 'main';
  }

  function axialRingSlots(count) {
    const out = [];
    for (const cell of HEX_RING1_CLUSTER) {
      if (out.length >= count) return out;
      out.push(cell);
    }
    for (let ring = 2; out.length < count && ring <= 5; ring++) {
      let q = -ring, r = 0;
      for (const [dq, dr] of HEX_SPIRAL_DIRS) {
        for (let step = 0; step < ring && out.length < count; step++) {
          out.push([q, r]);
          q += dq;
          r += dr;
        }
      }
    }
    return out;
  }

  function computeTacticalLayout(members, narrow) {
    const coord = members.find(m => m.name === 'coordinator' || m.role === 'coordinator');
    const workers = members.filter(m => m !== coord);
    const workerCount = workers.length;
    const tier = workerCount <= 6 ? 1 : workerCount <= 18 ? 2 : 3;

    const w = narrow ? NARROW_W : WIDE_W;
    const hexR = narrow
      ? (tier === 1 ? 46 : tier === 2 ? 36 : 28)
      : (tier === 1 ? 64 : tier === 2 ? 50 : 38);
    const gap = narrow
      ? (tier === 1 ? 8 : tier === 2 ? 6 : 5)
      : (tier === 1 ? 12 : tier === 2 ? 10 : 8);
    const hexW = Math.sqrt(3) * hexR;
    const hexH = 2 * hexR;
    const dx = hexW + gap;
    const dy = 1.5 * hexR + gap * (Math.sqrt(3) / 2);

    const occupied = new Map();
    const axialOf = new Map();
    if (coord) {
      occupied.set('0,0', coord.name);
      axialOf.set(coord.name, [0, 0]);
    }
    const sessionOrder = new Map([['main', 0]]);
    let nextSessionRank = 1;
    for (const m of workers) {
      const sg = resolveMemberSession(m);
      if (sg !== 'idle' && !sessionOrder.has(sg)) sessionOrder.set(sg, nextSessionRank++);
    }
    const clusteredWorkers = [...workers].sort((a, b) => {
      const ga = resolveMemberSession(a);
      const gb = resolveMemberSession(b);
      const ra = ga === 'idle' ? 999 : (sessionOrder.get(ga) ?? 500);
      const rb = gb === 'idle' ? 999 : (sessionOrder.get(gb) ?? 500);
      if (ra !== rb) return ra - rb;
      return String(a.callsign || a.name).localeCompare(String(b.callsign || b.name));
    });
    const slots = axialRingSlots(workerCount);
    clusteredWorkers.forEach((m, idx) => {
      const [q, r] = slots[idx] || [0, 0];
      occupied.set(`${q},${r}`, m.name);
      axialOf.set(m.name, [q, r]);
    });

    // Compute vertical bounds (include symmetric bottom ghost row for 1..4 workers so Queen stays centered)
    let minR = 0, maxR = 0;
    for (const [, r] of axialOf.values()) {
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
    }
    if (tier === 1 && workerCount > 0 && maxR < 1) maxR = 1;
    if (tier === 1 && workerCount > 0 && minR > -1) minR = -1;

    const padY = narrow ? 20 : 24;
    const cx = w / 2;
    const coordY = padY + (-minR) * dy + hexR;
    const h = Math.round(padY * 2 + (maxR - minR) * dy + hexH);

    const pos = new Map();
    const rowOf = new Map();
    const colOf = new Map();
    const toPixel = (q, r) => ({
      x: Math.round((cx + dx * (q + r / 2)) * 10) / 10,
      y: Math.round((coordY + dy * r) * 10) / 10,
    });
    for (const [name, [q, r]] of axialOf.entries()) {
      pos.set(name, toPixel(q, r));
      rowOf.set(name, r);
      colOf.set(name, q);
    }

    // Perimeter empty ghost hex cells (organic honeycomb silhouette)
    const ghostMap = new Map();
    const ghostCap = tier === 1 ? (narrow ? 6 : 10) : tier === 2 ? 6 : 0;
    if (ghostCap > 0) {
      for (const [q, r] of axialOf.values()) {
        for (const [dq, dr] of HEX_NEIGHBORS) {
          const nq = q + dq, nr = r + dr;
          const k = `${nq},${nr}`;
          if (occupied.has(k) || ghostMap.has(k)) continue;
          const pt = toPixel(nq, nr);
          if (pt.x < hexW / 2 + 8 || pt.x > w - hexW / 2 - 8 || pt.y < hexR + 6 || pt.y > h - hexR - 6) continue;
          const ringDist = Math.max(Math.abs(nq), Math.abs(nr), Math.abs(nq + nr));
          ghostMap.set(k, { q: nq, r: nr, x: pt.x, y: pt.y, prio: ringDist === 1 ? 0 : 1 });
        }
      }
    }
    const ghostCells = [...ghostMap.values()]
      .sort((a, b) => a.prio - b.prio || Math.abs(a.x - cx) - Math.abs(b.x - cx) || a.y - b.y)
      .slice(0, ghostCap);

    const rowSlices = workerCount ? [{ row: 0, y: coordY, items: clusteredWorkers }] : [];
    const budgets = tier === 1
      ? { peerCap: 6, labelCap: narrow ? 2 : 6, stripCap: 8, depCap: 6, selectedOnly: false }
      : tier === 2
        ? { peerCap: 4, labelCap: narrow ? 2 : 4, stripCap: 6, depCap: 4, selectedOnly: false }
        : { peerCap: 3, labelCap: narrow ? 2 : 3, stripCap: 4, depCap: 3, selectedOnly: true };

    return {
      w, h, cx, coordY, hexR, hexW, hexH,
      cardHalfH: hexR, cardHalfW: hexW / 2,
      tier, narrow, totalRows: maxR - minR + 1, rowSlices, ghostCells,
      pos, rowOf, colOf, axialOf, clusteredOrder: clusteredWorkers.map(m => m.name), budgets,
    };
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
        sessionFilter: 'all',
        lastSwarmId: '',
        narrow: false,
        lastSnap: null,
        lastOpts: {},
        ro: null,
        chronicleEl: null,
        adj: new Map(),
      };
      hvStateMap.set(hostEl, state);
    }
    const curSwarmId = String(snap?.activeSwarmId || snap?.id || snap?.swarm || '');
    if (curSwarmId && state.lastSwarmId && curSwarmId !== state.lastSwarmId) {
      state.sessionFilter = 'all';
    }
    if (curSwarmId) state.lastSwarmId = curSwarmId;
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

      const sumInitEl = root.querySelector('.hv-sum');
      sumInitEl?.addEventListener?.('click', ev => {
        const pill = ev.target?.closest?.('[data-session-filter]');
        if (!pill) return;
        state.sessionFilter = pill.dataset.sessionFilter || 'all';
        if (state.lastSnap) {
          map(state.lastSnap, hostEl, { ...state.lastOpts, sessionFilter: state.sessionFilter });
        }
      });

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
        const vEl = root.querySelector('.hv-view');
        if (stEl) {
          stEl.style.transformOrigin = state.zoom > 1 ? 'top left' : 'top center';
          stEl.style.transform = state.zoom === 1 ? '' : `scale(${state.zoom})`;
        }
        if (vEl) vEl.classList?.toggle?.('is-zoomed', state.zoom > 1);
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
      viewEl.classList?.toggle?.('is-zoomed', state.zoom > 1);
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

    const cleanSessionLabel = (raw, fallback) => {
      const s = typeof raw === 'string' ? raw.trim() : '';
      return (!s || /^\?+$/.test(s)) ? fallback : s;
    };
    const sessionsMeta = new Map();
    const rawSessions = Array.isArray(snap?.sessions) ? snap.sessions : [];
    rawSessions.forEach((s, i) => {
      if (!s || !s.id) return;
      const pal = SESSION_PALETTE[Math.min(i, SESSION_PALETTE.length - 1)];
      const fb = s.id === 'main' ? '主群' : `#${s.id}`;
      sessionsMeta.set(s.id, {
        ...s,
        label: cleanSessionLabel(s.label, fb),
        short: cleanSessionLabel(s.short, fb),
        rgb: s.rgb || pal.rgb,
        hex: s.hex || pal.hex,
      });
    });
    if (!sessionsMeta.has('main')) {
      sessionsMeta.set('main', { id: 'main', label: '主群', short: '主群', rgb: 'var(--sw-session-amber-rgb)', hex: 'var(--sw-session-amber)' });
    }
    const memberSessionOf = m => resolveMemberSession(m, stInfo.members[m?.name]);
    for (const m of members) {
      const sg = memberSessionOf(m);
      if (sg !== 'idle' && !sessionsMeta.has(sg)) {
        const pal = SESSION_PALETTE[Math.min(sessionsMeta.size, SESSION_PALETTE.length - 1)];
        sessionsMeta.set(sg, { id: sg, label: m.sessionLabel || `#${sg}`, short: `#${sg}`, rgb: m.sessionRgb || pal.rgb, hex: pal.hex });
      }
    }
    if (opts.sessionFilter !== undefined) state.sessionFilter = opts.sessionFilter || 'all';
    if (state.sessionFilter !== 'all' && state.sessionFilter !== 'idle' && !sessionsMeta.has(state.sessionFilter)) {
      state.sessionFilter = 'all';
    }
    const activeSessionFilter = state.sessionFilter || 'all';

    if (sumEl) {
      const modeTag = stInfo.live
        ? `<span class="bs-tag ok">${snap?.persistent ? '常驻 LIVE' : '实时 LIVE'}</span>`
        : `<span class="bs-tag info mono">回放 #${stInfo.seq}</span>`;
      const tierNote = dims.tier === 3
        ? `<span class="bs-tag muted">${total} 成员高密度视图</span>`
        : '';
      const sCounts = new Map();
      for (const m of members) {
        const sg = memberSessionOf(m);
        sCounts.set(sg, (sCounts.get(sg) || 0) + 1);
      }
      const idleTotal = sCounts.get('idle') || 0;
      const pills = [
        { id: 'all', label: '全部', rgb: 'var(--sw-session-amber-rgb)', count: members.length, noDot: true },
        ...[...sessionsMeta.values()].filter(s => s.id === 'main' || (sCounts.get(s.id) || 0) > 0).map(s => ({
          id: s.id,
          label: s.label || s.short || s.id,
          rgb: s.rgb,
          count: sCounts.get(s.id) || 0,
          title: s.topic ? `${s.topic}${s.maxRounds ? ` (${s.roundCount || 0}/${s.maxRounds})` : ''}` : '',
        })),
        ...(snap?.persistent || idleTotal > 0 ? [{ id: 'idle', label: '空闲待命', rgb: 'var(--sw-session-idle-rgb)', count: idleTotal }] : []),
      ];
      const pillsHtml = `<div class="hv-session-pills" role="group" aria-label="会话筛选">${pills.map(p => `<button type="button" class="hv-s-pill${activeSessionFilter === p.id ? ' is-active' : ''}" data-session-filter="${esc(p.id)}" style="--sp-rgb:${p.rgb}"${p.title ? ` title="${esc(p.title)}"` : ''}>${p.noDot ? '' : '<i class="hv-s-dot" aria-hidden="true"></i>'}<span>${esc(p.label)}</span><span class="hv-s-cnt">${p.count}</span></button>`).join('')}</div>`;
      const latestTarget = latestComm ? explicitTargetsOf(latestComm, String(latestComm.agent ?? latestComm.sender ?? ''))[0] : '';
      const crumb = latestComm && latestTarget
        ? `<span class="hv-crumb">${esc(latestComm.agent || latestComm.sender)} → ${esc(latestTarget)} #${latestComm.seq}</span>`
        : '';
      sumEl.innerHTML = `<div class="ov-dots">${modeTag}${tierNote}${pillsHtml}</div>${crumb ? `<div class="hv-sum-right">${crumb}</div>` : ''}`;
    }

    const peerActiveSet = new Set();
    for (const p of evidence.peerPairs) {
      peerActiveSet.add(p.a);
      peerActiveSet.add(p.b);
    }

    // Build SVG layer: Ghost Honeycomb Perimeter + Coord Radial Links + Outward Peer Arcs + Dep Arrows
    if (svgEl) {
      const { w, h, cx, coordY, hexR, cardHalfH, rowSlices, ghostCells = [] } = dims;
      svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);
      const pCoord = pos.get('coordinator') || { x: cx, y: coordY };
      const tethers = [];
      const pulsePaths = [];

      const ghostHtml = ghostCells.map(g =>
        `<path class="hv-ghost-hex" d="${regularHexPath(g.x, g.y, hexR, Math.max(4, hexR * 0.11))}" fill="none"/>`
      ).join('');

      const latestSender = latestComm ? String(latestComm.agent ?? latestComm.sender ?? '') : '';
      const latestTargets = latestComm ? explicitTargetsOf(latestComm, latestSender) : [];

      if (!isPeerMode && rowSlices.length) {
        for (const item of rowSlices[0].items) {
          const pw = pos.get(item.name);
          if (!pw) continue;
          if (isIssuesMode && !issueCore.has(item.name)) continue;
          linkAdj('coordinator', item.name);
          const cp = evidence.coordMap.get(item.name);
          const rec = stInfo.members[item.name];
          const isWorking = rec?.visualState === 'working';
          const isItemStandby = memberSessionOf(item) === 'idle';
          const isSel = isPairSelected(focus, 'coordinator', item.name) || focusTouches(item.name);
          const pathD = `M${pCoord.x},${pCoord.y} L${pw.x},${pw.y}`;
          const stroke = isIssuesMode
            ? 'var(--sw-honey)'
            : isSel
              ? 'var(--sw-primary)'
              : isItemStandby
                ? 'rgba(148,163,184,0.18)'
                : (cp ? 'rgba(148,163,184,0.42)' : 'rgba(148,163,184,0.16)');
          const strokeOp = isIssuesMode ? ' stroke-opacity="0.72"' : '';
          const sw = isSel ? 2.1 : (isItemStandby ? 1.0 : (cp ? 1.45 : 1.05));
          tethers.push(`<g class="hv-edge${isSel ? ' is-selected' : ''}" data-edge-a="coordinator" data-edge-b="${esc(item.name)}" data-edge-seq="${cp?.lastSeq || ''}">
            <path d="${pathD}" fill="none" stroke="transparent" stroke-width="14"/>
            <path class="hv-edge-vis" d="${pathD}" fill="none" stroke="${stroke}"${strokeOp} stroke-width="${sw}" stroke-linecap="round"/>
          </g>`);

          const isLatestUp = latestSender === item.name && latestTargets.includes('coordinator');
          const isLatestDown = latestSender === 'coordinator' && latestTargets.includes(item.name);
          const shouldFlow = stInfo.live
            ? (!snap?.closed && isWorking && !isItemStandby)
            : (isLatestUp || isLatestDown);
          if (!isIssuesMode && shouldFlow) {
            const flowD = isLatestUp ? `M${pw.x},${pw.y} L${pCoord.x},${pCoord.y}` : pathD;
            pulsePaths.push(`<path class="hv-flow-pulse" d="${flowD}" fill="none"/>`);
          }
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

      const memberByName = new Map(members.map(m => [m.name, m]));
      const peerArcs = [];
      let labelUsed = 0;
      for (let idx = 0; idx < chosenPeers.length; idx++) {
        const pair = chosenPeers[idx];
        const p1 = pos.get(pair.a);
        const p2 = pos.get(pair.b);
        if (!p1 || !p2) continue;
        linkAdj(pair.a, pair.b);

        const mA = memberByName.get(pair.a);
        const mB = memberByName.get(pair.b);
        const aStandby = memberSessionOf(mA) === 'idle';
        const bStandby = memberSessionOf(mB) === 'idle';
        const bothStandby = aStandby && bStandby;
        const pairActive = !snap?.closed && (
          (!aStandby && stInfo.members[pair.a]?.visualState === 'working')
          || (!bStandby && stInfo.members[pair.b]?.visualState === 'working')
        );

        const isSel = isPairSelected(focus, pair.a, pair.b) || (focusMember && (pair.a === focusMember || pair.b === focusMember));
        const lane = idx % 3;

        // Outward honeycomb arc bowing cleanly away from Queen center (or downward if spanning across Queen)
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const vx = midX - pCoord.x;
        const vy = midY - pCoord.y;
        const distCenter = Math.hypot(vx, vy);
        const acrossQueen = distCenter < hexR * 0.9;
        const ux = acrossQueen ? 0 : (vx / distCenter);
        const uy = acrossQueen ? 1 : (vy / distCenter);
        const bow = acrossQueen ? (hexR * 2.55 + lane * 22) : (hexR * 1.15 + lane * 18);
        const ctrlX = Math.max(32, Math.min(w - 32, midX + ux * bow));
        const ctrlY = Math.max(24, Math.min(h - 24, midY + uy * bow));
        const lastIsA = pair.lastSender === pair.a;
        const pathD = `M${p1.x},${p1.y} Q${ctrlX.toFixed(1)},${ctrlY.toFixed(1)} ${p2.x},${p2.y}`;
        const dirPathD = lastIsA ? pathD : `M${p2.x},${p2.y} Q${ctrlX.toFixed(1)},${ctrlY.toFixed(1)} ${p1.x},${p1.y}`;
        const lx = 0.25 * p1.x + 0.5 * ctrlX + 0.25 * p2.x;
        const ly = 0.25 * p1.y + 0.5 * ctrlY + 0.25 * p2.y;

        const hot = isSel || (!bothStandby && idx === 0);
        const stroke = isSel || hot ? 'var(--sw-peer)' : 'var(--sw-primary)';
        const strokeOp = isSel ? 1 : (bothStandby ? 0.26 : (hot ? 0.82 : 0.52));
        const sw = isSel ? 2.15 : (bothStandby ? 1.15 : (hot ? 1.7 : 1.3));
        const showLabel = isSel || labelUsed < budgets.labelCap;
        if (showLabel) labelUsed++;

        const badgeTxt = `↔ ${pair.count}`;
        const pillW = Math.max(30, badgeTxt.length * 6.8 + 12);
        const pillHtml = showLabel
          ? `<g class="hv-edge-pill">
              <rect x="${(lx - pillW / 2).toFixed(1)}" y="${(ly - 8.5).toFixed(1)}" width="${pillW.toFixed(1)}" height="17" rx="8.5" fill="var(--sw-card)" stroke="var(--sw-peer)" stroke-opacity="${isSel ? 1 : (bothStandby ? 0.28 : 0.54)}" stroke-width="${isSel ? 1.4 : 1}"/>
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
        const shouldPeerFlow = stInfo.live
          ? (pairActive && (peerIsLatest || isPeerMode))
          : (peerIsLatest || isPeerMode);
        if (shouldPeerFlow) {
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
        const my = Math.max(20, Math.min(dep.pFrom.y, dep.pTo.y) - 32);
        const endPt = clipToNodeBox({ x: mx, y: my }, dep.pTo, dims.cardHalfW || 58, cardHalfH);
        const labelY = Math.max(14, my - 4);
        return `<g class="hv-dep">
          <path d="M${dep.pFrom.x},${dep.pFrom.y - cardHalfH} Q${mx.toFixed(1)},${my.toFixed(1)} ${endPt.x.toFixed(1)},${endPt.y.toFixed(1)}" fill="none" stroke="var(--sw-honey)" stroke-width="1.65" stroke-dasharray="5 3" marker-end="url(#hv-arrow-wait)"/>
          <text x="${mx.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" fill="var(--sw-honey)" font-size="9.5" font-weight="600">等待 @${esc(dep.to)}</text>
        </g>`;
      });

      const rawDagEdges = Array.isArray(snap?.dagEdges) ? snap.dagEdges : [];
      const dagArrows = isPeerMode ? [] : rawDagEdges.map((edge, idx) => {
        if (!edge || !edge.from || !edge.to || edge.from === edge.to) return '';
        const pFrom = pos.get(edge.from);
        const pTo = pos.get(edge.to);
        if (!pFrom || !pTo) return '';
        const stale = Boolean(edge.upstreamStale);
        if (isIssuesMode && !stale && !issueSet.has(edge.from) && !issueSet.has(edge.to)) return '';
        linkAdj(edge.from, edge.to);
        const isSel = isPairSelected(focus, edge.from, edge.to) || focusTouches(edge.from) || focusTouches(edge.to);
        const dx = pTo.x - pFrom.x;
        const dy = pTo.y - pFrom.y;
        const dist = Math.hypot(dx, dy) || 1;
        const bend = (idx % 2 === 0 ? 1 : -1) * Math.min(34, Math.max(18, hexR * 0.42));
        const mx = (pFrom.x + pTo.x) / 2 - (dy / dist) * bend;
        const my = (pFrom.y + pTo.y) / 2 + (dx / dist) * bend;
        const startPt = clipToNodeBox({ x: mx, y: my }, pFrom, dims.cardHalfW || 58, cardHalfH);
        const endPt = clipToNodeBox({ x: mx, y: my }, pTo, dims.cardHalfW || 58, cardHalfH);
        const stroke = stale ? 'var(--sw-warning)' : 'var(--sw-primary)';
        const sw = isSel ? 2.15 : 1.55;
        const op = isSel ? 0.96 : (stale ? 0.88 : 0.68);
        const marker = stale ? 'url(#hv-arrow-dag-stale)' : 'url(#hv-arrow-dag)';
        const pathD = `M${startPt.x.toFixed(1)},${startPt.y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${endPt.x.toFixed(1)},${endPt.y.toFixed(1)}`;
        const titleTxt = `@${edge.from} → @${edge.to}${edge.after ? ` (after:${edge.after})` : ''}${stale ? ' · 上游已返工' : ''}`;
        return `<g class="hv-edge hv-dag-edge${stale ? ' is-stale' : ''}${isSel ? ' is-selected' : ''}" data-edge-a="${esc(edge.from)}" data-edge-b="${esc(edge.to)}" data-dag-edge="1">
          <title>${esc(titleTxt)}</title>
          <path d="${pathD}" fill="none" stroke="transparent" stroke-width="12"/>
          <path class="hv-edge-vis" d="${pathD}" fill="none" stroke="${stroke}" stroke-opacity="${op}" stroke-width="${sw}" stroke-dasharray="5 3.5" marker-end="${marker}"/>
        </g>`;
      }).filter(Boolean);

      const calloutW = narrow ? 284 : 356;
      const calloutX = narrow ? 12 : (cx - calloutW / 2);
      const calloutCx = calloutX + calloutW / 2;
      const emptyModeCallout = (isPeerMode && !chosenPeers.length)
        ? `<g class="hv-empty-pill"><rect x="${calloutX.toFixed(1)}" y="${(h - 36).toFixed(1)}" width="${calloutW}" height="24" rx="12" fill="var(--sw-card)" stroke="var(--sw-line)"/><text x="${calloutCx.toFixed(1)}" y="${(h - 20).toFixed(1)}" text-anchor="middle" fill="var(--sw-fg-muted)" font-size="${narrow ? 10 : 11}">${narrow ? '蜂王单线调度 · 暂无工蜂 @ 互审连线' : '当前蜂群为蜂王单线调度 · 暂无工蜂间 @ 点对点互审连线'}</text></g>`
        : (isIssuesMode && !issueSet.size)
          ? `<g class="hv-empty-pill"><rect x="${(narrow ? 12 : cx - 144).toFixed(1)}" y="${(h - 36).toFixed(1)}" width="288" height="24" rx="12" fill="var(--sw-card)" stroke="rgba(95,184,138,0.4)"/><text x="${(narrow ? 156 : cx).toFixed(1)}" y="${(h - 20).toFixed(1)}" text-anchor="middle" fill="var(--sw-success)" font-size="${narrow ? 10 : 11}">✓ 当前协作流健康，暂无阻塞或运行异常成员</text></g>`
          : '';

      const auraDefs = [];
      const auraShapes = [];
      const sessionArcs = [];
      for (const sMeta of sessionsMeta.values()) {
        const sMembers = members.filter(m => memberSessionOf(m) === sMeta.id);
        if (!sMembers.length) continue;
        const pts = sMembers.map(m => pos.get(m.name)).filter(Boolean);
        if (!pts.length) continue;
        const acx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
        const acy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
        const isDim = activeSessionFilter !== 'all' && activeSessionFilter !== sMeta.id;
        const gid = `hv-aura-${sMeta.id.replace(/[^a-z0-9]/gi, '_')}`;
        auraDefs.push(`<radialGradient id="${gid}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="rgb(${sMeta.rgb})" stop-opacity="0.20"/><stop offset="68%" stop-color="rgb(${sMeta.rgb})" stop-opacity="0.05"/><stop offset="100%" stop-color="rgb(${sMeta.rgb})" stop-opacity="0"/></radialGradient>`);
        auraShapes.push(`<circle cx="${acx.toFixed(1)}" cy="${acy.toFixed(1)}" r="${(hexR * 1.8 + pts.length * 18).toFixed(1)}" fill="url(#${gid})" opacity="${isDim ? 0.12 : 1}" pointer-events="none"/>`);
        if (sMeta.id !== 'main' && pts.length >= 2) {
          const huddleActive = !snap?.closed && !sMeta.pausedByRoundCap
            && sMembers.some(m => stInfo.members[m.name]?.visualState === 'working');
          for (let i = 0; i < pts.length; i++) {
            for (let j = i + 1; j < pts.length; j++) {
              const p1 = pts[i], p2 = pts[j];
              const mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2 - 10;
              sessionArcs.push(`<path class="hv-huddle-arc${huddleActive ? '' : ' is-settled'}" d="M${p1.x},${p1.y} Q${mx.toFixed(1)},${my.toFixed(1)} ${p2.x},${p2.y}" fill="none" stroke="rgba(${sMeta.rgb}, ${isDim ? 0.14 : (huddleActive ? 0.72 : 0.36)})" stroke-width="2.1" stroke-dasharray="5 6"/>`);
            }
          }
        }
      }
      const busyCnt = members.filter(m => isWorkerMember(m) && memberSessionOf(m) !== 'idle').length;
      const idleCnt = members.filter(m => isWorkerMember(m) && memberSessionOf(m) === 'idle').length;
      const svgStatusText = (snap?.persistent && stInfo.live)
        ? `活跃 ${busyCnt} · 空闲 ${idleCnt}`
        : `${done}/${total} 已完成`;

      svgEl.innerHTML = `<defs>
        <pattern id="hv-hex-grid" width="48" height="27.71" patternUnits="userSpaceOnUse">
          <path d="M0,13.86 L8,0 H24 L32,13.86 H48 M32,13.86 L24,27.71 M0,13.86 L8,27.71" fill="none" stroke="currentColor" stroke-opacity="0.045" stroke-width="0.8"/>
        </pattern>
        ${auraDefs.join('')}
        <marker id="hv-dot-peer" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="4.5" markerHeight="4.5"><circle cx="4" cy="4" r="2.8" fill="var(--sw-peer)"/></marker>
        <marker id="hv-arrow-wait" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--sw-honey)"/></marker>
        <marker id="hv-arrow-dag" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--sw-primary)"/></marker>
        <marker id="hv-arrow-dag-stale" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M0,1 L10,5 L0,9 z" fill="var(--sw-warning)"/></marker>
      </defs>
      <rect width="${w}" height="${h}" fill="url(#hv-hex-grid)" pointer-events="none"/>
      ${auraShapes.join('')}
      ${ghostHtml}
      ${tethers.join('')}
      ${sessionArcs.join('')}
      ${peerArcs.join('')}
      ${pulsePaths.join('')}
      ${dagArrows.join('')}
      ${depArrows.join('')}
      ${emptyModeCallout}
      <text x="${w - 14}" y="15" text-anchor="end" fill="currentColor" opacity="0.52" font-size="10.5" font-family="var(--sw-mono)" font-weight="500">${svgStatusText}</text>`;
    }

    if (beesEl) {
      const { w, h, cx, coordY, hexW, hexH } = dims;
      const wPct = `${((hexW / w) * 100).toFixed(3)}%`;
      const hPct = `${((hexH / h) * 100).toFixed(3)}%`;
      beesEl.innerHTML = '';
      for (const m of members) {
        const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
        const rec = stInfo.members[m.name] || { visualState: 'idle', taskState: 'queued', blockedOn: null };
        const st = rec.visualState || 'idle';
        const p = pos.get(m.name) || { x: cx, y: coordY };
        const btn = document.createElement('button');
        btn.type = 'button';
        const isSel = (focus.mode === 'member' && focus.name === m.name)
          || (focus.mode === 'pair' && (focus.a === m.name || focus.b === m.name));
        const sg = memberSessionOf(m);
        const sMeta = sessionsMeta.get(sg);
        const isIdlePool = sg === 'idle';
        const isDimmed = (
          (activeSessionFilter !== 'all' && sg !== activeSessionFilter)
          || (!isCoord && isPeerMode && !peerActiveSet.has(m.name))
          || (!isCoord && isIssuesMode && !issueSet.has(m.name))
        );
        const tierCls = dims.tier > 1 ? ` is-tier-${dims.tier}` : '';
        const sessionCls = isIdlePool ? ' is-standby' : ' is-in-session';
        const isLead = !isCoord && Boolean(m.leadChannel);
        const isStale = !isCoord && Boolean(m.upstreamStale);
        btn.className = `hv-bee ${st} sz-m${tierCls}${sessionCls}${isSel ? ' is-selected' : ''}${isCoord ? ' is-queen' : ''}${isLead ? ' is-lead' : ''}${isStale ? ' is-stale' : ''}${isDimmed ? ' is-dimmed' : ''}`;
        btn.dataset.n = m.name;
        btn.setAttribute('data-n', m.name);
        btn.dataset.session = sg;
        btn.setAttribute('data-session', sg);
        const sRgb = sMeta ? sMeta.rgb : 'var(--sw-session-idle-rgb)';
        if (typeof btn.style?.setProperty === 'function') btn.style.setProperty('--hv-s-rgb', sRgb);
        else if (btn.style) btn.style['--hv-s-rgb'] = sRgb;

        const stText = st === 'wait' && rec.blockedOn
          ? `等待 @${rec.blockedOn}`
          : (isCoord ? (st === 'working' ? '执掌中' : '协调中枢') : (isIdlePool ? '空闲待命' : (BEE_LABEL[st] || st)));
        const subText = isCoord
          ? (ENGINE_LABEL[m.engine] || 'Antigravity')
          : (m.variant || ENGINE_LABEL[m.engine] || m.engine || 'worker');
        const deptInfo = !isCoord && m.department && DEPT_META[m.department] ? DEPT_META[m.department] : null;
        const specialty = !isCoord ? m.slotLabel : '';
        const callsign = isCoord ? 'Queen' : (m.callsign || m.name);
        const titleParts = [
          callsign, `@${m.name}`, isLead ? `工头 #${m.leadChannel}` : '', isStale ? '上游已返工' : '',
          sMeta?.label || '空闲待命', deptInfo?.label, specialty, stText, subText,
        ].filter(Boolean);
        if (m.boundaryNote || rec.note) titleParts.push(cleanSnippet(m.boundaryNote || rec.note, 80));
        btn.title = titleParts.join(' · ');

        const spriteSz = dims.tier === 1 ? 'sm' : 'xs';
        const hexSvg = `<svg class="hv-hex-bg" viewBox="0 0 112 128" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><path class="hv-hex-glow" d="${NODE_HEX_OUTER}" fill="none"/><path class="hv-hex-poly" d="${NODE_HEX_OUTER}"/>${isCoord ? `<path class="hv-hex-inner" d="${NODE_HEX_INNER}" fill="none"/>` : (isLead ? `<path class="hv-hex-lead" d="${NODE_HEX_INNER}" fill="none"/>` : '')}</svg>`;
        const deptAttr = deptInfo ? ` data-dept="${esc(deptInfo.short)}"` : '';
        const leadBadgeHtml = isLead ? '<span class="hv-lead-badge">工头</span>' : '';
        const dotsHtml = isStale
          ? '<span class="hv-bee-dots"><i class="hv-st-dot" aria-hidden="true"></i><i class="hv-stale-dot" title="上游已返工" aria-hidden="true"></i></span>'
          : '<i class="hv-st-dot" aria-hidden="true"></i>';
        btn.style.left = `${((p.x / w) * 100).toFixed(2)}%`;
        btn.style.top = `${((p.y / h) * 100).toFixed(2)}%`;
        btn.style.width = wPct;
        btn.style.height = hPct;
        btn.innerHTML = `${hexSvg}<span class="hv-bee-inner is-minimal"${deptAttr}>${leadBadgeHtml}<span class="hv-bee-av">${spriteHtml(m, isIdlePool ? 'done' : st, spriteSz)}</span><span class="hv-bee-name">${esc(callsign)}</span>${dotsHtml}</span>`;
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
        sessionsMeta,
        memberSessionOf,
        messagesOffset: Math.max(0, Number(opts.messagesOffset ?? snap?.messagesOffset) || 0),
        totalMessages: Math.max(msgs.length, Number(snap?.totalMessages) || 0),
      });
    }
  }

  function renderChronicle(el, ctx) {
    const { snap, members, stInfo, evidence, focus, sessionsMeta, memberSessionOf, messagesOffset, totalMessages } = ctx;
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
      const foreignOwner = Boolean(snap?.conversationId && m.sessionOwner && m.sessionOwner !== snap.conversationId);
      const canAccept = !isCoord && stInfo.live && !m.killed && !snap?.closed && !foreignOwner && !m.upstreamStale && ['review', 'blocked'].includes(rec.taskState);
      const stripEvents = evidence.stripMap.get(name) || [];

      const memberEntries = evidence.timeline.filter(item => {
        if (item.kind === 'event') return item.ev.member === name;
        return item.sender === name
          || item.explicitTargets.includes(name)
          || Boolean(item.updates && Object.hasOwn(item.updates, name));
      });

      const summaryParts = [];
      const deptInfo = !isCoord && m.department && DEPT_META[m.department] ? DEPT_META[m.department] : null;
      const sg = typeof memberSessionOf === 'function' ? memberSessionOf(m) : resolveMemberSession(m, rec);
      const sMeta = sessionsMeta?.get?.(sg);
      const rawSessLbl = typeof m.sessionLabel === 'string' && !/^\?+$/.test(m.sessionLabel.trim()) ? m.sessionLabel.trim() : '';
      const sessLabel = rawSessLbl || (sg === 'idle' ? '空闲待命' : (sMeta?.label || ''));
      const sessRgb = m.sessionRgb || (sg === 'idle' ? 'var(--sw-session-idle-rgb)' : (sMeta?.rgb || 'var(--sw-session-amber-rgb)'));
      if (!isCoord) {
        if (m.leadChannel) summaryParts.push(`<span class="mb-role-pill is-lead">工头 #${esc(m.leadChannel)}</span>`);
        if (m.upstreamStale) summaryParts.push('<span class="bs-tag warn">上游已返工</span>');
        if (deptInfo) summaryParts.push(`<span class="hv-dept-tag is-${deptInfo.cls}">${esc(deptInfo.short)}</span>`);
        if (m.slotLabel) summaryParts.push(`<span class="bs-slot-badge">${esc(m.slotLabel)}</span>`);
        const sub = m.variant || ENGINE_LABEL[m.engine] || m.engine || '';
        if (sub) summaryParts.push(`<span class="bs-tag">${esc(sub)}</span>`);
        if (m.capability && CAP_LABEL[m.capability]) summaryParts.push(`<span class="bs-tag">${esc(CAP_LABEL[m.capability])}</span>`);
        if (m.branch) summaryParts.push(`<span class="bs-tag mono">${esc(m.branch)}</span>`);
        if (m.changedFileCount > 0) summaryParts.push(`<span class="bs-tag ok">${m.changedFileCount} 文件变更</span>`);
        if (m.turnCount > 0) summaryParts.push(`<span class="bs-tag muted">${m.turnCount} 轮</span>`);
        const liveNote = m.boundaryNote || m.errorSummary || m.taskNote || '';
        if (liveNote) summaryParts.push(`<span class="hv-ch-summary-note">${!stInfo.live ? '[实时摘要] ' : ''}${esc(cleanSnippet(liveNote, 140))}</span>`);
      } else if (m.boundaryNote || snap?.plan?.goal?.line) {
        summaryParts.push(`<span class="hv-ch-summary-note">${esc(cleanSnippet(m.boundaryNote || snap.plan.goal.line, 140))}</span>`);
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
          <strong>${esc(isCoord ? 'Queen' : (m.callsign || name))}</strong>
          <span class="bs-tag mono muted">@${esc(name)}</span>
          ${sessLabel ? `<span class="bs-tag hv-ch-sess" style="--sp-rgb:${esc(sessRgb)}">${esc(sessLabel)}</span>` : ''}
          <span class="bs-tag ${STATE_META[rec.taskState]?.cls || 'info'}">${esc(stLbl)}</span>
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
        : (item.msgSignal === 'done' || ((m.done || item.msgSignal === 'review') && stMem === 'done'))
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
    computeTacticalLayout,
    DEPT_META,
  });
})();
