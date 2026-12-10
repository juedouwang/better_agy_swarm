import path from 'node:path';
import { homedir } from 'node:os';
import { readJsonSafe, writeJsonAtomic, withDirLock } from '../l0-foundation/fs-atomic.mjs';
import { DEPARTMENTS } from '../l0-foundation/board-routing.mjs';
import { providerSummary, resolveEngineAndVariant } from './registry.mjs';

const VALID_DEPARTMENTS = new Set(DEPARTMENTS);
const BUSINESS_DEPARTMENTS = ['idea', 'builder', 'inspector'];
const CAPABILITY_RANK = Object.freeze({ readonly: 0, workspace: 1, full: 2 });
const VALID_WORKSPACES = new Set(['inherit', 'share', 'branch']);

export const SLOT_PRESETS = Object.freeze({
  idea: [
    { id: 'architecture', label: '架构', keywords: ['architecture', 'design', '架构'] },
    { id: 'product', label: '产品', keywords: ['product', 'requirements', '产品', '需求'] },
    { id: 'ui-design', label: '界面设计', keywords: ['ui', 'ux', 'interface', '界面', '设计'] },
  ],
  builder: [
    { id: 'backend', label: '后端', keywords: ['backend', 'api', 'server', 'sql', '后端', '服务端'] },
    { id: 'frontend', label: '前端', keywords: ['frontend', 'ui', 'css', 'browser', '前端', '界面'] },
    { id: 'testing', label: '测试', keywords: ['testing', 'test', '测试', '验证'] },
  ],
  inspector: [
    { id: 'security', label: '安全', keywords: ['security', 'vulnerability', '安全', '漏洞'] },
    { id: 'logic', label: '逻辑', keywords: ['logic', 'correctness', '逻辑', '正确性'] },
    { id: 'visual', label: '视觉', keywords: ['visual', 'ui', '视觉', '界面'] },
  ],
});

function normalizeDivision(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const legacy = !Array.isArray(spec.slots);
  const seen = new Set();
  const slots = [];
  for (const slot of (legacy ? [spec] : spec.slots)) {
    const assignment = normalizeAssignmentSpec(slot);
    if (!assignment) continue;
    const id = legacy ? 'default' : (typeof slot.id === 'string' && slot.id.trim() ? slot.id.trim() : 'default');
    if (seen.has(id)) continue;
    seen.add(id);
    slots.push({
      ...assignment,
      id,
      label: legacy ? '默认蜂位' : String((typeof slot.label === 'string' && slot.label.trim()) || id || '默认蜂位'),
      keywords: Array.isArray(slot.keywords) ? slot.keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim()) : [],
      isDefault: legacy || slot.isDefault === true,
    });
  }
  if (!slots.length) return null;
  let foundDefault = false;
  for (const slot of slots) {
    if (slot.isDefault && !foundDefault) foundDefault = true;
    else slot.isDefault = false;
  }
  if (!foundDefault) slots[0].isDefault = true;
  return { slots };
}

export const BUILTIN_TRANSLATOR = Object.freeze({
  engine: 'antigravity',
  model: 'flash',
  reasoningEffort: 'low',
});

function normalizeAssignmentSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  if (typeof spec.engine !== 'string' || !spec.engine.trim()) return null;
  const out = {
    engine: spec.engine.trim(),
    variant: typeof spec.variant === 'string' && spec.variant.trim() ? spec.variant.trim() : null,
  };
  for (const field of ['model', 'profile', 'reasoningEffort', 'label']) {
    if (typeof spec[field] === 'string' && spec[field].trim()) out[field] = spec[field].trim();
  }
  return out;
}

export const DIVISION_CATALOG = Object.freeze([
  Object.freeze({
    id: 'idea',
    name: '点子蜂',
    dept: '策划与架构部',
    short: '点子',
    icon: '💡',
    defaultMode: 'queen',
    recommendedCapability: 'readonly',
    recommendedWorkspace: 'inherit',
    accent: '#a98df0',
    summary: '构思产品与 UI 方案、梳理技术路线、探测代码架构边界（少动手改代码，专注出主意与定方案）。',
    fitHint: '适合：agy · pro / claude · opus / codex · 6.2-astra',
  }),
  Object.freeze({
    id: 'builder',
    name: '力工蜂',
    dept: '施工与搬砖部',
    short: '力工',
    icon: '🔨',
    defaultMode: 'queen',
    recommendedCapability: 'workspace',
    recommendedWorkspace: 'share',
    accent: '#6ba3f7',
    summary: '主力写代码、做重构、补齐单测与构建验证，默认分配独立 Worktree 隔离施工。',
    fitHint: '适合：codex · 6.2-sol / claude · sonnet / opencode 主力模型',
  }),
  Object.freeze({
    id: 'inspector',
    name: '督察蜂',
    dept: '审查与风控部',
    short: '督察',
    icon: '⚖️',
    defaultMode: 'queen',
    recommendedCapability: 'readonly',
    recommendedWorkspace: 'inherit',
    accent: '#e2a84b',
    summary: '只读权限严谨审视代码安全漏洞、边界条件、架构规范与视觉一致性，不随手改动源码。',
    fitHint: '适合：codex · 6.2-astra / claude · opus 等冷静严谨模型',
  }),
]);

export function readTranslatorConfig({ env = process.env } = {}) {
  const raw = readJsonSafe(divisionConfigPath({ env }), null);
  const enabled = Boolean(raw?.translator?.enabled === true);
  return { enabled, ...BUILTIN_TRANSLATOR };
}

export async function saveTranslatorConfig(enabled, { env = process.env } = {}) {
  const filePath = divisionConfigPath({ env });
  const flag = Boolean(enabled);
  return withDirLock(`${filePath}.lock`, () => {
    const prevRaw = readJsonSafe(filePath, null);
    const assignments = readUserAssignments({ env });
    const next = {
      ...(prevRaw && typeof prevRaw === 'object' && !Array.isArray(prevRaw) ? prevRaw : {}),
      assignments,
      translator: { enabled: flag },
    };
    writeJsonAtomic(filePath, next, { mode: 0o600 });
    return { enabled: flag, ...BUILTIN_TRANSLATOR };
  });
}

export function divisionMeta(id) {
  return DIVISION_CATALOG.find(item => item.id === id) || null;
}

export function divisionConfigPath({ env = process.env } = {}) {
  return path.join(env.HOME || env.USERPROFILE || homedir(), '.gemini/config/better-agy-swarm/divisions.json');
}

function readUserAssignments(options) {
  const raw = readJsonSafe(divisionConfigPath(options), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw.assignments && typeof raw.assignments === 'object' && !Array.isArray(raw.assignments) ? raw.assignments : {};
  const out = {};
  for (const [dept, spec] of Object.entries(src)) {
    if (!VALID_DEPARTMENTS.has(dept)) continue;
    const normalized = normalizeDivision(spec);
    if (normalized) out[dept] = normalized;
    else if (spec && typeof spec === 'object' && !Array.isArray(spec) && Array.isArray(spec.slots) && spec.slots.length === 0) {
      out[dept] = { slots: [] };
    }
  }
  return out;
}

function readLowerLayerAssignments({ repoRoot, env = process.env } = {}) {
  const userPath = path.resolve(divisionConfigPath({ env }));
  const files = [
    repoRoot && path.join(repoRoot, '.agents/bswarm-divisions.json'),
    env.PLUGIN_DATA && path.join(env.PLUGIN_DATA, 'divisions.json'),
  ].filter(file => file && path.resolve(file) !== userPath);
  const assignments = {};
  for (const file of files) {
    const raw = readJsonSafe(file, null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const src = raw.assignments && typeof raw.assignments === 'object' && !Array.isArray(raw.assignments) ? raw.assignments : {};
    for (const [dept, spec] of Object.entries(src)) {
      if (!VALID_DEPARTMENTS.has(dept)) continue;
      const normalized = normalizeDivision(spec);
      if (normalized) assignments[dept] = normalized;
      else if (spec && typeof spec === 'object' && Array.isArray(spec.slots)) delete assignments[dept];
    }
  }
  return assignments;
}

export function readDivisionConfig({ repoRoot, env = process.env } = {}) {
  const files = [
    repoRoot && path.join(repoRoot, '.agents/bswarm-divisions.json'),
    env.PLUGIN_DATA && path.join(env.PLUGIN_DATA, 'divisions.json'),
    divisionConfigPath({ env }),
  ].filter(Boolean);
  const assignments = {};
  for (const file of files) {
    const raw = readJsonSafe(file, null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const src = raw.assignments && typeof raw.assignments === 'object' && !Array.isArray(raw.assignments) ? raw.assignments : {};
    for (const [dept, spec] of Object.entries(src)) {
      if (!VALID_DEPARTMENTS.has(dept)) continue;
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        delete assignments[dept];
        continue;
      }
      const normalized = normalizeDivision(spec);
      if (normalized) assignments[dept] = normalized;
      else if (Array.isArray(spec.slots)) delete assignments[dept];
    }
  }
  return { assignments };
}

export function divisionSummary({ repoRoot, env = process.env, providers: suppliedProviders } = {}) {
  const providers = suppliedProviders || providerSummary({ repoRoot, env, includeUnavailable: true });
  const config = readDivisionConfig({ repoRoot, env });
  const byEngine = new Map(providers.map(p => [p.id, p]));

  return DIVISION_CATALOG.map(meta => {
    const assignedSlots = config.assignments[meta.id]?.slots || [];
    const slots = assignedSlots.map(assigned => {
      const prov = byEngine.get(assigned.engine) || null;
      const variantObj = prov
        ? (assigned.variant
            ? (prov.variants?.find(v => v.id === assigned.variant) || null)
            : (assigned.model ? null : (prov.variants?.find(v => v.enabled !== false) || prov.variants?.[0] || null)))
        : null;
      const provEnabled = Boolean(prov && prov.enabled !== false);
      const provAvailable = Boolean(prov && (prov.native || prov.available));
      const variantExists = !assigned.variant || Boolean(variantObj);
      const varEnabled = assigned.variant
        ? Boolean(variantObj && variantObj.enabled !== false)
        : Boolean(prov?.variants?.some(v => v.enabled !== false));
      const ready = provEnabled && provAvailable && varEnabled && variantExists;
      const resolvedModel = assigned.model || variantObj?.model || null;
      const resolvedVariant = assigned.variant || (assigned.model ? null : (variantObj?.id || null));
      const resolvedLabel = resolvedVariant ? (variantObj?.label || variantObj?.id || resolvedVariant) : (resolvedModel || prov?.id || assigned.engine);

      const details = {
      ...meta,
      assignment: {
        engine: assigned.engine,
        variant: resolvedVariant,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(assigned.profile ? { profile: assigned.profile } : {}),
        ...(assigned.reasoningEffort ? { reasoningEffort: assigned.reasoningEffort } : {}),
        ...(assigned.label ? { label: assigned.label } : {}),
      },
      resolved: prov ? {
        engine: prov.id,
        engineLabel: prov.id,
        variant: resolvedVariant,
        variantLabel: resolvedLabel,
        model: resolvedModel,
        profile: assigned.profile || variantObj?.profile || null,
        reasoningEffort: assigned.reasoningEffort || variantObj?.reasoningEffort || null,
        capability: variantObj?.capability || meta.recommendedCapability,
        accent: variantObj?.accent || meta.accent,
        visual: prov.visual || null,
        available: provAvailable,
        enabled: provEnabled && varEnabled && variantExists,
        locked: ready,
      } : {
        engine: assigned.engine,
        engineLabel: assigned.engine,
        variant: resolvedVariant,
        variantLabel: resolvedLabel,
        model: resolvedModel,
        profile: assigned.profile || null,
        reasoningEffort: assigned.reasoningEffort || null,
        capability: meta.recommendedCapability,
        accent: meta.accent,
        visual: null,
        available: false,
        enabled: false,
        locked: false,
      },
      };
      return {
        id: assigned.id, label: assigned.label, keywords: assigned.keywords,
        isDefault: assigned.isDefault, ...details.resolved,
        modelLabel: resolvedLabel, ready, assignment: details.assignment,
      };
    });
    const chosen = slots.find(slot => slot.ready && slot.isDefault)
      || slots.find(slot => slot.ready) || slots[0];
    const resolved = chosen ? { ...chosen, locked: chosen.ready } : null;
    if (resolved) {
      delete resolved.assignment;
      delete resolved.id;
      delete resolved.label;
      delete resolved.keywords;
      delete resolved.isDefault;
      delete resolved.ready;
    }
    return {
      ...meta,
      presets: SLOT_PRESETS[meta.id] || [],
      slots: slots.map(({ assignment, ...slot }) => slot),
      assignment: chosen?.assignment || null,
      resolved,
      effectiveMode: slots.some(slot => slot.ready) ? 'assigned' : slots.length ? 'unavailable' : 'queen',
    };
  });
}

export async function saveDivisionAssignment(department, assignment, { repoRoot, env = process.env } = {}) {
  if (typeof department !== 'string' || !VALID_DEPARTMENTS.has(department)) {
    throw new Error(`Invalid department: ${department}`);
  }
  const filePath = divisionConfigPath({ env });
  return withDirLock(`${filePath}.lock`, () => {
    const assignments = readUserAssignments({ env });
    const lowerLayers = readLowerLayerAssignments({ repoRoot, env });
    const clearDepartment = () => {
      if (Object.hasOwn(lowerLayers, department)) assignments[department] = { slots: [] };
      else delete assignments[department];
    };
    const isEmptyPlain = assignment && typeof assignment === 'object' && !Array.isArray(assignment) && Object.keys(assignment).length === 0;
    if (assignment === null || assignment === undefined || isEmptyPlain) {
      clearDepartment();
    } else {
      if (typeof assignment !== 'object' || Array.isArray(assignment)) throw new Error('Invalid division assignment');
      const hasAnyModelInput = Boolean(assignment.engine || assignment.variant || assignment.model);
      const rawSlotId = typeof assignment.slotId === 'string' ? assignment.slotId.trim() : '';
      if (assignment.removeSlot) {
        if (!rawSlotId || /[\0\r\n]/.test(rawSlotId)) throw new Error('Invalid division slot');
      } else if (!hasAnyModelInput && !rawSlotId) {
        throw new Error('Invalid division slot');
      }
      const slotId = rawSlotId || 'default';
      if (!slotId || /[\0\r\n]/.test(slotId)) throw new Error('Invalid division slot');
      const slots = [...(assignments[department]?.slots || [])];
      const index = slots.findIndex(slot => slot.id === slotId);
      if (assignment.removeSlot) {
        if (index < 0) throw new Error(`Unknown division slot: ${slotId}`);
        slots.splice(index, 1);
        if (slots.length && !slots.some(slot => slot.isDefault)) slots[0].isDefault = true;
      } else {
        const hasModel = hasAnyModelInput || assignment.profile !== undefined || assignment.reasoningEffort !== undefined;
        if (!hasAnyModelInput && index < 0) throw new Error(`Unknown division slot: ${slotId}`);
        const previous = slots[index] || {};
        const preset = SLOT_PRESETS[department]?.find(item => item.id === slotId);
        const label = String(assignment.slotLabel ?? assignment.label ?? previous.label ?? preset?.label ?? (slotId === 'default' ? '默认蜂位' : slotId)).trim();
        if (!label || label.length > 120 || /[\0\r\n]/.test(label)) throw new Error('Invalid division label');
        const keywords = assignment.keywords === undefined ? (previous.keywords || preset?.keywords || []) : assignment.keywords;
        if (!Array.isArray(keywords) || keywords.some(k => typeof k !== 'string')) throw new Error('Invalid division keywords');
        let modelSpec = previous;
        if (hasModel) {
          const sameEngine = !assignment.engine || assignment.engine === previous.engine;
          const effEngine = assignment.engine || (assignment.variant ? undefined : previous.engine) || undefined;
          const effVariant = assignment.variant !== undefined
            ? (assignment.variant || undefined)
            : (sameEngine && !assignment.model ? (previous.variant || undefined) : undefined);
          const effModel = assignment.model !== undefined
            ? (assignment.model || undefined)
            : (sameEngine && !assignment.variant ? (previous.model || undefined) : undefined);
          const effProfile = assignment.profile !== undefined ? (assignment.profile || undefined) : (sameEngine ? (previous.profile || undefined) : undefined);
          const effEffort = assignment.reasoningEffort !== undefined ? (assignment.reasoningEffort || undefined) : (sameEngine ? (previous.reasoningEffort || undefined) : undefined);
          const explicitVariant = Boolean(effVariant);
          const sel = resolveEngineAndVariant({
            engine: effEngine,
            variant: effVariant,
            model: effModel,
            profile: effProfile,
            reasoningEffort: effEffort,
          }, { repoRoot, env });
          modelSpec = { engine: sel.engine, variant: explicitVariant ? sel.variant : null,
            ...(!explicitVariant || effModel ? (sel.model ? { model: sel.model } : {}) : {}),
            ...(!explicitVariant || effProfile ? (sel.profile ? { profile: sel.profile } : {}) : {}),
            ...(!explicitVariant || effEffort ? (sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}) : {}) };
        }
        const isDefault = assignment.isDefault === undefined ? (previous.isDefault ?? slots.length === 0) : Boolean(assignment.isDefault);
        if (isDefault) slots.forEach(slot => { slot.isDefault = false; });
        const next = { ...modelSpec, id: slotId, label, keywords: [...keywords], isDefault };
        if (index < 0) slots.push(next); else slots[index] = next;
        if (slots.length && !slots.some(slot => slot.isDefault)) slots[0].isDefault = true;
      }
      if (slots.length) assignments[department] = { slots };
      else clearDepartment();
    }
    const prevRaw = readJsonSafe(filePath, null);
    const translator = prevRaw?.translator && typeof prevRaw.translator === 'object' && !Array.isArray(prevRaw.translator)
      ? { translator: { ...prevRaw.translator } }
      : {};
    writeJsonAtomic(filePath, { assignments, ...translator }, { mode: 0o600 });
    return divisionSummary({ repoRoot, env });
  });
}

export function removeDivisionSlot(department, slotId, opts = {}) {
  return saveDivisionAssignment(department, { slotId, removeSlot: true }, opts);
}

export async function resetDivisionAssignments({ repoRoot, env = process.env } = {}) {
  const filePath = divisionConfigPath({ env });
  return withDirLock(`${filePath}.lock`, () => {
    const prevRaw = readJsonSafe(filePath, null);
    const translator = prevRaw?.translator && typeof prevRaw.translator === 'object' && !Array.isArray(prevRaw.translator)
      ? { translator: { ...prevRaw.translator } }
      : {};
    const lowerLayers = readLowerLayerAssignments({ repoRoot, env });
    const assignments = Object.fromEntries(Object.keys(lowerLayers).map(dept => [dept, { slots: [] }]));
    writeJsonAtomic(filePath, { assignments, ...translator }, { mode: 0o600 });
    return divisionSummary({ repoRoot, env });
  });
}

function normOpt(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function selectDivisionSlot(item, request = {}) {
  const slots = item.slots || [];
  const ready = slots.filter(slot => slot.ready);
  const roleSlot = normOpt(request.roleSlot || request.role_slot);
  const reqEng = normOpt(request.engine);
  const reqVar = normOpt(request.variant);
  const reqModel = normOpt(request.model);
  const reqProf = normOpt(request.profile);
  const reqEffort = normOpt(request.reasoningEffort);
  const matches = slot => (!reqEng || reqEng === slot.engine)
    && (!reqVar || reqVar === slot.variant)
    && (!reqModel || reqModel === slot.model)
    && (!reqProf || reqProf === (slot.profile || null))
    && (!reqEffort || reqEffort === (slot.reasoningEffort || null));
  if (roleSlot) {
    const slot = slots.find(s => s.id === roleSlot || s.label === roleSlot);
    if (!slot) throw new Error(`Division lock: unknown slot "${roleSlot}" in ${item.id}. Available slots: ${slots.map(s => s.id).join(', ')}`);
    if (!slot.ready) throw new Error(`Division lock: slot "${roleSlot}" in ${item.id} is unavailable`);
    if (!matches(slot)) throw new Error(`Division lock: requested model conflicts with slot "${roleSlot}" in ${item.id}`);
    return slot;
  }
  const explicit = Boolean(reqEng || reqVar || reqModel || reqProf || reqEffort);
  const candidates = explicit ? ready.filter(matches) : ready;
  if (explicit && !candidates.length) throw new Error(`Division lock: requested model conflicts with all slots in ${item.id}`);
  if (candidates.length === 1) return candidates[0];
  const text = [request.specialty, request.name, request.brief].filter(Boolean).join(' ').toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const slot of candidates) {
    const words = new Set([slot.id, slot.label, ...(slot.keywords || [])]
      .filter(word => typeof word === 'string' && word.trim())
      .map(word => word.trim().toLowerCase()));
    const score = [...words].filter(word => {
      if (!/^[a-z0-9_-]+$/i.test(word)) return text.includes(word);
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(text);
    }).length;
    if (score > bestScore || (score === bestScore && score > 0 && slot.isDefault && !best?.isDefault)) {
      best = slot;
      bestScore = score;
    }
  }
  return best || candidates.find(slot => slot.isDefault) || candidates[0] || null;
}

export function enforceDivisionPolicy(request = {}, { repoRoot, env = process.env, providers: suppliedProviders, allowUnassignedBypass = false } = {}) {
  const providers = suppliedProviders || providerSummary({ repoRoot, env, includeUnavailable: true });
  const summary = divisionSummary({ repoRoot, env, providers });
  const lockedBusiness = summary.filter(d => BUSINESS_DEPARTMENTS.includes(d.id) && d.effectiveMode !== 'queen');
  const department = normOpt(request.department);
  if (!department) {
    if (!allowUnassignedBypass && lockedBusiness.length) {
      const desc = lockedBusiness.map(d => `${d.id}(${d.name}: ${d.slots.map(s => s.id).join(', ')})`).join(', ');
      throw new Error(`Division lock active (${desc}). You must specify department (idea | builder | inspector) when spawning workers.`);
    }
    return { locked: false, department: null, slotId: null, slotLabel: null, enforced: null, defaults: {} };
  }
  if (!VALID_DEPARTMENTS.has(department)) throw new Error(`Invalid department: ${department}`);
  const item = summary.find(d => d.id === department);
  const reqCap = normOpt(request.capability);
  const reqWs = normOpt(request.workspace);
  if (reqCap && !Object.hasOwn(CAPABILITY_RANK, reqCap)) throw new Error(`Invalid capability: ${reqCap}`);
  if (reqWs && !VALID_WORKSPACES.has(reqWs)) throw new Error(`Invalid workspace: ${reqWs}`);
  const defaults = { capability: reqCap || item.recommendedCapability, workspace: reqWs || item.recommendedWorkspace };
  if (item.effectiveMode === 'unavailable') throw new Error(`Division lock: department "${item.id}" (${item.name}) is currently unavailable. Ask the user to update or reset it in the 分工 tab.`);
  if (item.effectiveMode === 'assigned') {
    if (reqCap && CAPABILITY_RANK[reqCap] > CAPABILITY_RANK[item.recommendedCapability]) {
      throw new Error(`Division lock: capability "${reqCap}" exceeds department "${item.id}" guardrail (${item.recommendedCapability})`);
    }
    if (item.recommendedCapability === 'readonly' && reqWs && reqWs !== item.recommendedWorkspace) {
      throw new Error(`Division lock: workspace "${reqWs}" conflicts with read-only department "${item.id}" guardrail (${item.recommendedWorkspace})`);
    }
    const slot = selectDivisionSlot(item, request);
    const enforced = { engine: slot.engine, ...(slot.variant ? { variant: slot.variant } : {}),
      ...(slot.model ? { model: slot.model } : {}), ...(slot.profile ? { profile: slot.profile } : {}),
      ...(slot.reasoningEffort ? { reasoningEffort: slot.reasoningEffort } : {}) };
    return { locked: true, department: item.id, slotId: slot.id, slotLabel: slot.label, enforced, defaults: { ...defaults, ...enforced } };
  }
  return { locked: false, department: item.id, slotId: null, slotLabel: null, enforced: null, defaults };
}

export function resolveDepartmentDefaults(department, explicitArgs = {}, { repoRoot, env = process.env } = {}) {
  if (!department) return {};
  if (!VALID_DEPARTMENTS.has(department)) throw new Error(`Invalid department: ${department}`);
  const summary = divisionSummary({ repoRoot, env });
  const item = summary.find(d => d.id === department);
  if (!item) return {};
  const hasExplicitModelSpec = Boolean(
    explicitArgs.engine || explicitArgs.variant || explicitArgs.model || explicitArgs.profile || explicitArgs.reasoningEffort,
  );
  const out = {
    capability: explicitArgs.capability || item.recommendedCapability,
    workspace: explicitArgs.workspace || item.recommendedWorkspace,
  };
  if (!hasExplicitModelSpec && item.effectiveMode === 'assigned' && item.resolved?.engine) {
    out.engine = item.resolved.engine;
    if (item.resolved.variant) out.variant = item.resolved.variant;
    if (item.resolved.model) out.model = item.resolved.model;
    if (item.resolved.profile) out.profile = item.resolved.profile;
    if (item.resolved.reasoningEffort) out.reasoningEffort = item.resolved.reasoningEffort;
  }
  return out;
}
