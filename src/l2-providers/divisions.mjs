import path from 'node:path';
import { homedir } from 'node:os';
import { readJsonSafe, writeJsonAtomic, withDirLock } from '../l0-foundation/fs-atomic.mjs';
import { DEPARTMENTS } from '../l0-foundation/board-routing.mjs';
import { providerSummary, resolveEngineAndVariant } from './registry.mjs';

const VALID_DEPARTMENTS = new Set(DEPARTMENTS);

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
  Object.freeze({
    id: 'listener',
    name: '监听蜂',
    dept: '同声传译监工部',
    short: '监听',
    icon: '🎧',
    defaultMode: 'off',
    recommendedCapability: 'readonly',
    recommendedWorkspace: 'inherit',
    accent: '#5fb88a',
    summary: '静默旁听消息板，用最便宜模型实时翻译蜜蜂间的硬核技术黑话，生成人类好懂的群聊监工实况。',
    fitHint: '适合：flash_lite / flash / haiku / mini 等极省 Token 品系（未指派则关闭，0 消耗）',
  }),
]);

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
    if (!VALID_DEPARTMENTS.has(dept) || !spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    if (typeof spec.engine !== 'string' || !spec.engine.trim()) continue;
    out[dept] = {
      engine: spec.engine.trim(),
      variant: typeof spec.variant === 'string' && spec.variant.trim() ? spec.variant.trim() : null,
    };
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
      if (typeof spec.engine !== 'string' || !spec.engine.trim()) continue;
      assignments[dept] = {
        engine: spec.engine.trim(),
        variant: typeof spec.variant === 'string' && spec.variant.trim() ? spec.variant.trim() : null,
      };
    }
  }
  return { assignments };
}

export function divisionSummary({ repoRoot, env = process.env } = {}) {
  const providers = providerSummary({ repoRoot, env, includeUnavailable: true });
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
      ? ((assigned.variant ? prov.variants?.find(v => v.id === assigned.variant) : null) || prov.variants?.find(v => v.enabled !== false) || prov.variants?.[0] || null)
      : null;
    const provEnabled = Boolean(prov && prov.enabled !== false);
    const provAvailable = Boolean(prov && (prov.native || prov.available));
    const varEnabled = Boolean(variantObj && variantObj.enabled !== false);
    const variantExists = !assigned.variant || Boolean(prov?.variants?.some(v => v.id === assigned.variant));
    const ready = provEnabled && provAvailable && varEnabled && variantExists;

    return {
      ...meta,
      assignment: { engine: assigned.engine, variant: variantObj?.id || assigned.variant || null },
      resolved: prov ? {
        engine: prov.id,
        engineLabel: prov.id,
        variant: variantObj?.id || assigned.variant || null,
        variantLabel: variantObj?.label || variantObj?.id || assigned.variant || prov.id,
        model: variantObj?.model || null,
        profile: variantObj?.profile || null,
        reasoningEffort: variantObj?.reasoningEffort || null,
        capability: variantObj?.capability || meta.recommendedCapability,
        accent: variantObj?.accent || meta.accent,
        visual: prov.visual || null,
        available: provAvailable,
        enabled: provEnabled && varEnabled && variantExists,
      } : {
        engine: assigned.engine,
        engineLabel: assigned.engine,
        variant: assigned.variant || null,
        variantLabel: assigned.variant || assigned.engine,
        model: null,
        profile: null,
        reasoningEffort: null,
        capability: meta.recommendedCapability,
        accent: meta.accent,
        visual: null,
        available: false,
        enabled: false,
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
    if (!assignment || (!assignment.engine && !assignment.variant)) {
      delete assignments[department];
    } else {
      if (typeof assignment !== 'object' || Array.isArray(assignment)) throw new Error('Invalid division assignment');
      const sel = resolveEngineAndVariant(
        { engine: assignment.engine, variant: assignment.variant || undefined },
        { repoRoot, env },
      );
      assignments[department] = { engine: sel.engine, variant: sel.variant };
    }
    writeJsonAtomic(filePath, { assignments }, { mode: 0o600 });
    return divisionSummary({ repoRoot, env });
  });
}

export async function resetDivisionAssignments({ repoRoot, env = process.env } = {}) {
  const filePath = divisionConfigPath({ env });
  return withDirLock(`${filePath}.lock`, () => {
    writeJsonAtomic(filePath, { assignments: {} }, { mode: 0o600 });
    return divisionSummary({ repoRoot, env });
  });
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
  }
  return out;
}
