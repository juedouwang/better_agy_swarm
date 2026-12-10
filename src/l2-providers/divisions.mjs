import path from 'node:path';
import { homedir } from 'node:os';
import { readJsonSafe, writeJsonAtomic, withDirLock } from '../l0-foundation/fs-atomic.mjs';
import { DEPARTMENTS } from '../l0-foundation/board-routing.mjs';
import { providerSummary, resolveEngineAndVariant } from './registry.mjs';

const VALID_DEPARTMENTS = new Set(DEPARTMENTS);
const BUSINESS_DEPARTMENTS = ['idea', 'builder', 'inspector'];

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
    const normalized = normalizeAssignmentSpec(spec);
    if (normalized) out[dept] = normalized;
  }
  return out;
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
      const normalized = normalizeAssignmentSpec(spec);
      if (normalized) assignments[dept] = normalized;
    }
  }
  return { assignments };
}

export function divisionSummary({ repoRoot, env = process.env, providers: suppliedProviders } = {}) {
  const providers = suppliedProviders || providerSummary({ repoRoot, env, includeUnavailable: true });
  const config = readDivisionConfig({ repoRoot, env });
  const byEngine = new Map(providers.map(p => [p.id, p]));

  return DIVISION_CATALOG.map(meta => {
    const assigned = Object.hasOwn(config.assignments, meta.id) ? config.assignments[meta.id] : null;
    if (!assigned) {
      return {
        ...meta,
        assignment: null,
        resolved: null,
        effectiveMode: meta.defaultMode,
      };
    }
    const prov = byEngine.get(assigned.engine) || null;
    const variantObj = prov
      ? (assigned.variant
        ? (prov.variants?.find(v => v.id === assigned.variant) || null)
        : (assigned.model ? null : (prov.variants?.find(v => v.enabled !== false) || prov.variants?.[0] || null)))
      : null;
    const provEnabled = Boolean(prov && prov.enabled !== false);
    const provAvailable = Boolean(prov && (prov.native || prov.available));
    const variantExists = !assigned.variant || Boolean(variantObj);
    const varEnabled = assigned.variant ? Boolean(variantObj && variantObj.enabled !== false) : true;
    const ready = provEnabled && provAvailable && varEnabled && variantExists;
    const resolvedModel = assigned.model || variantObj?.model || null;
    const resolvedVariant = assigned.variant || (assigned.model ? null : (variantObj?.id || null));
    const resolvedLabel = assigned.label || (resolvedVariant ? (variantObj?.label || variantObj?.id || resolvedVariant) : (resolvedModel || prov?.id || assigned.engine));

    return {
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
      effectiveMode: ready ? 'assigned' : 'unavailable',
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
    if (!assignment || (!assignment.engine && !assignment.variant && !assignment.model)) {
      delete assignments[department];
    } else {
      if (typeof assignment !== 'object' || Array.isArray(assignment)) throw new Error('Invalid division assignment');
      const hasExplicitVariant = typeof assignment.variant === 'string' && Boolean(assignment.variant.trim());
      const cleanLabel = assignment.label == null ? '' : String(assignment.label).trim();
      if (cleanLabel && (cleanLabel.length > 120 || /[\0\r\n]/.test(cleanLabel))) throw new Error('Invalid division label');
      const sel = resolveEngineAndVariant(
        {
          engine: assignment.engine || undefined,
          variant: hasExplicitVariant ? assignment.variant.trim() : undefined,
          model: assignment.model || undefined,
          profile: assignment.profile || undefined,
          reasoningEffort: assignment.reasoningEffort || undefined,
        },
        { repoRoot, env },
      );
      const hasDirectOverrides = Boolean(assignment.model || assignment.profile || assignment.reasoningEffort || cleanLabel);
      if (hasExplicitVariant && !hasDirectOverrides) {
        assignments[department] = { engine: sel.engine, variant: sel.variant };
      } else {
        assignments[department] = {
          engine: sel.engine,
          variant: hasExplicitVariant ? sel.variant : null,
          ...(sel.model ? { model: sel.model } : {}),
          ...(sel.profile ? { profile: sel.profile } : {}),
          ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
          ...(cleanLabel ? { label: cleanLabel } : {}),
        };
      }
    }
    const prevRaw = readJsonSafe(filePath, null);
    const translator = prevRaw?.translator && typeof prevRaw.translator === 'object' && !Array.isArray(prevRaw.translator)
      ? { translator: { enabled: Boolean(prevRaw.translator.enabled === true) } }
      : {};
    writeJsonAtomic(filePath, { assignments, ...translator }, { mode: 0o600 });
    return divisionSummary({ repoRoot, env });
  });
}

export async function resetDivisionAssignments({ repoRoot, env = process.env } = {}) {
  const filePath = divisionConfigPath({ env });
  return withDirLock(`${filePath}.lock`, () => {
    const prevRaw = readJsonSafe(filePath, null);
    const translator = prevRaw?.translator && typeof prevRaw.translator === 'object' && !Array.isArray(prevRaw.translator)
      ? { translator: { enabled: Boolean(prevRaw.translator.enabled === true) } }
      : {};
    writeJsonAtomic(filePath, { assignments: {}, ...translator }, { mode: 0o600 });
    return divisionSummary({ repoRoot, env });
  });
}

function normOpt(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function enforceDivisionPolicy(request = {}, { repoRoot, env = process.env, providers: suppliedProviders, allowUnassignedBypass = false } = {}) {
  const providers = suppliedProviders || providerSummary({ repoRoot, env, includeUnavailable: true });
  const summary = divisionSummary({ repoRoot, env, providers });
  const lockedBusiness = summary.filter(d => BUSINESS_DEPARTMENTS.includes(d.id) && d.effectiveMode !== 'queen');
  const department = normOpt(request.department);

  if (!department) {
    if (!allowUnassignedBypass && lockedBusiness.length > 0) {
      const desc = lockedBusiness.map(d => `${d.id}(${d.name})`).join(', ');
      throw new Error(`Division lock active (${desc}). You must specify department (idea | builder | inspector) when spawning workers.`);
    }
    return { locked: false, department: null, enforced: null, defaults: {} };
  }
  if (!VALID_DEPARTMENTS.has(department)) throw new Error(`Invalid department: ${department}`);

  const item = summary.find(d => d.id === department);
  const defaults = {
    capability: request.capability || item.recommendedCapability,
    workspace: request.workspace || item.recommendedWorkspace,
  };

  if (item.effectiveMode === 'unavailable') {
    const spec = `${item.assignment?.engine || 'unknown'}${item.assignment?.variant ? '/' + item.assignment.variant : ''}${item.assignment?.model ? ' (' + item.assignment.model + ')' : ''}`;
    throw new Error(`Division lock: department "${item.id}" (${item.name}) is assigned to ${spec}, which is currently unavailable. Ask the user to update or reset it in the 分工 tab.`);
  }

  if (item.effectiveMode === 'assigned' && item.resolved) {
    const r = item.resolved;
    const reqEngine = normOpt(request.engine);
    const reqVariant = normOpt(request.variant);
    const reqModel = normOpt(request.model);
    const reqProfile = normOpt(request.profile);
    const reqEffort = normOpt(request.reasoningEffort);
    const inferredEngine = reqEngine || (reqVariant
      ? providers.find(p => p.variants?.some(v => v.id === reqVariant))?.id || null
      : null);

    const mismatch = (inferredEngine && inferredEngine !== r.engine)
      || (reqVariant && (!r.variant || reqVariant !== r.variant))
      || (request.model !== undefined && (reqModel || null) !== (r.model || null))
      || (request.profile !== undefined && (reqProfile || null) !== (r.profile || null))
      || (request.reasoningEffort !== undefined && (reqEffort || null) !== (r.reasoningEffort || null));

    if (mismatch) {
      const lockedSpec = [r.engine, r.variantLabel || r.variant || r.model, r.reasoningEffort].filter(Boolean).join(' / ');
      throw new Error(`Division lock: department "${item.id}" (${item.name}) is locked to ${lockedSpec}. Omit engine/variant/model or match the locked division assignment.`);
    }

    const enforced = {
      engine: r.engine,
      ...(r.variant ? { variant: r.variant } : {}),
      ...(r.model ? { model: r.model } : {}),
      ...(r.profile ? { profile: r.profile } : {}),
      ...(r.reasoningEffort ? { reasoningEffort: r.reasoningEffort } : {}),
    };
    return {
      locked: true,
      department: item.id,
      enforced,
      defaults: { ...defaults, ...enforced },
    };
  }

  return { locked: false, department: item.id, enforced: null, defaults };
}

export function resolveDepartmentDefaults(department, explicitArgs = {}, { repoRoot, env = process.env } = {}) {
  if (!department) return {};
  if (!VALID_DEPARTMENTS.has(department)) throw new Error(`Invalid department: ${department}`);
  const summary = divisionSummary({ repoRoot, env });
  const item = summary.find(d => d.id === department);
  if (!item) return {};
  const hasExplicitModelSpec = Boolean(
    explicitArgs.engine || explicitArgs.variant || explicitArgs.model || explicitArgs.profile,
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
