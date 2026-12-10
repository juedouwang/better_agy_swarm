import {
  constants, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { withDirLock, writeJsonAtomic } from '../src/l0-foundation/fs-atomic.mjs';
import { getDataRoot, isPathInside } from '../src/l0-foundation/paths.mjs';
import { detectProviders } from '../src/l2-providers/registry.mjs';

const source = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const pluginName = 'better-agy-swarm';
const legacyWakeKey = `${pluginName}/wake`;
const sidecarKey = `${pluginName}/board`;
const home = path.resolve(process.env.HOME || homedir());
const configPath = path.join(home, '.gemini/config/config.json');
const boardAssets = [
  'index.html', 'styles.css', 'bswarm-ext.css',
  'creatures.js', 'hive-view.js', 'agents.js', 'inspector.js', 'app.js',
];
const runtimeFiles = [
  'plugin.json', 'mcp_config.json', 'LICENSE', 'README.md', 'assets', 'bin',
  'rules', 'sidecars', 'skills', 'src', 'package.json',
];
const excluded = new Set(['.git', '.bswarm-tmp', 'test']);
const windowsLockCodes = new Set(['EBUSY', 'EPERM', 'EACCES']);

export function syncDirectoryInPlace(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  const sourceEntries = readdirSync(sourceDir, { withFileTypes: true });
  const keep = new Set(sourceEntries.map(entry => entry.name));
  for (const entry of sourceEntries) {
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(targetDir, entry.name);
    const existing = ifPresent(() => lstatSync(dstPath));
    if (entry.isDirectory()) {
      if (existing && !existing.isDirectory()) rmSync(dstPath, { recursive: true, force: true });
      syncDirectoryInPlace(srcPath, dstPath);
    } else {
      if (existing?.isDirectory() || existing?.isSymbolicLink()) rmSync(dstPath, { recursive: true, force: true });
      cpSync(srcPath, dstPath, { recursive: true, force: true });
    }
  }
  for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
    if (keep.has(entry.name)) continue;
    const stalePath = path.join(targetDir, entry.name);
    try { rmSync(stalePath, { recursive: true, force: true }); }
    catch (error) {
      if (!windowsLockCodes.has(error.code)) throw error;
    }
  }
}

function ifPresent(read) {
  try { return read(); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readConfig() {
  const original = ifPresent(() => readFileSync(configPath, 'utf8'));
  const config = original === undefined ? {} : JSON.parse(original);
  if (!object(config) || (Object.hasOwn(config, 'sidecars') && !object(config.sidecars))) {
    throw new Error(`Expected JSON objects for config and sidecars in ${configPath}`);
  }
  return { config, exists: original !== undefined };
}

function isSidecarEntryEnabled(cfg, key) {
  const entry = cfg.sidecars?.[key];
  if (!object(entry)) return false;
  if (entry.enabled === true) return true;
  if (entry.enabled === false) return false;
  return typeof entry.projectId === 'string' && entry.projectId.length > 0 && cfg.plugins?.[pluginName]?.enabled !== false;
}

function updateWake(enabled) {
  return withDirLock(`${configPath}.bswarm.lock`, () => {
    const { config, exists } = readConfig();
    if (enabled) {
      if (config.sidecars?.[sidecarKey]?.enabled === true && !config.sidecars?.[legacyWakeKey]) return;
      config.sidecars ??= {};
      delete config.sidecars[legacyWakeKey];
      const existing = object(config.sidecars[sidecarKey]) ? config.sidecars[sidecarKey] : {};
      config.sidecars[sidecarKey] = { ...existing, enabled: true };
    } else {
      const hadKey = config.sidecars && (Object.hasOwn(config.sidecars, sidecarKey) || Object.hasOwn(config.sidecars, legacyWakeKey));
      if (!hadKey) return;
      delete config.sidecars[sidecarKey];
      delete config.sidecars[legacyWakeKey];
    }
    if (exists) {
      try { copyFileSync(configPath, `${configPath}.bak`, constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    writeJsonAtomic(configPath, config);
  });
}

function boardBytes(root) {
  const sizes = boardAssets.map(file => ifPresent(() => statSync(path.join(root, 'sidecars/board/ui', file)))?.size || 0);
  return sizes.every(size => size > 0) ? sizes.reduce((total, size) => total + size, 0) : 0;
}

function ensureBoard() {
  if (!boardBytes(source)) throw new Error('Missing Sidecar UI assets in sidecars/board/ui');
}

function installation(pluginPath) {
  const entry = ifPresent(() => lstatSync(pluginPath));
  if (entry?.isSymbolicLink()) {
    const targetPath = path.resolve(path.dirname(pluginPath), readlinkSync(pluginPath));
    const target = ifPresent(() => realpathSync(pluginPath));
    return { mode: 'symlink', targetPath: target ?? targetPath };
  }
  if (entry?.isDirectory()) return { mode: 'copy', targetPath: realpathSync(pluginPath) };
  return { mode: null, targetPath: null };
}

function hasManifest(root) {
  const manifest = ifPresent(() => readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  try { return manifest !== undefined && JSON.parse(manifest)?.name === pluginName; }
  catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function status(pluginPath, repoRoot) {
  const { mode, targetPath } = installation(pluginPath);
  const installed = Boolean(mode) && hasManifest(pluginPath);
  const boardUiBytes = installed ? boardBytes(pluginPath) : 0;
  const cfg = readConfig().config;
  const sidecarEnabled = isSidecarEntryEnabled(cfg, sidecarKey);
  return {
    installed, mode, pluginPath, targetPath,
    boardUiReady: boardUiBytes > 0,
    boardUiBytes,
    sidecarEnabled,
    wakeSidecarEnabled: sidecarEnabled || isSidecarEntryEnabled(cfg, legacyWakeKey),
    dataDir: getDataRoot(),
    detectedProviders: detectProviders({ repoRoot, env: { ...process.env, HOME: home } }),
  };
}

function checkReplaceable(pluginPath, entry) {
  if (!entry || entry.isSymbolicLink()) return;
  if (!entry.isDirectory()) throw new Error(`Refusing to replace an existing file at ${pluginPath}`);
  const target = realpathSync(pluginPath);
  if (path.relative(source, target) === '' || isPathInside(target, source)
    || ifPresent(() => lstatSync(path.join(target, '.git')))) {
    throw new Error(`Refusing to remove a source checkout at ${pluginPath}`);
  }
  for (const dataDir of [getDataRoot(), getDataRoot({}), process.env.PLUGIN_DATA].filter(Boolean)) {
    if (path.relative(target, dataDir) === '' || isPathInside(target, dataDir)
      || ifPresent(() => path.relative(target, realpathSync(dataDir))) === '') {
      throw new Error(`Refusing to remove the plugin directory containing swarm data at ${dataDir}`);
    }
  }
  if (!hasManifest(target)) throw new Error(`Refusing to replace an unrelated directory at ${pluginPath}`);
}

function createLink(destination) {
  try { symlinkSync(source, destination, 'dir'); }
  catch (error) {
    if (process.platform !== 'win32' || !['EACCES', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
    symlinkSync(source, destination, 'junction');
  }
}

function install(pluginPath, copy) {
  const entry = ifPresent(() => lstatSync(pluginPath));
  checkReplaceable(pluginPath, entry);
  ensureBoard();
  if (!copy && entry?.isSymbolicLink() && installation(pluginPath).targetPath === source) return;

  const parent = path.dirname(pluginPath);
  mkdirSync(parent, { recursive: true });
  if (copy && runtimeFiles.some(file => isPathInside(path.join(source, file), parent))) {
    throw new Error('Choose a copy destination outside the runtime directories');
  }
  const staging = mkdtempSync(path.join(parent, '.bswarm-install-'));
  const staged = path.join(staging, 'plugin');
  const previous = path.join(staging, 'previous');
  try {
    if (copy) {
      for (const file of runtimeFiles) {
        cpSync(path.join(source, file), path.join(staged, file), {
          recursive: true,
          filter: candidate => !excluded.has(path.basename(candidate)),
        });
      }
    } else {
      createLink(staged);
    }
    let syncedInPlace = false;
    if (entry) {
      try { renameSync(pluginPath, previous); }
      catch (error) {
        if (!(copy && process.platform === 'win32' && entry.isDirectory() && windowsLockCodes.has(error.code))) throw error;
        syncDirectoryInPlace(staged, pluginPath);
        syncedInPlace = true;
      }
    }
    if (!syncedInPlace) {
      try { renameSync(staged, pluginPath); }
      catch (error) {
        if (entry) renameSync(previous, pluginPath);
        throw error;
      }
    }
  } finally {
    // Keep the old install available if restoring it also failed.
    if (!ifPresent(() => lstatSync(previous)) || ifPresent(() => lstatSync(pluginPath))) {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}

function uninstall(pluginPath) {
  const entry = ifPresent(() => lstatSync(pluginPath));
  checkReplaceable(pluginPath, entry);
  if (entry?.isSymbolicLink()) unlinkSync(pluginPath);
  else if (entry) rmSync(pluginPath, { recursive: true, force: true });
}

async function main() {
  const { values: flags } = parseArgs({
    options: {
      workspace: { type: 'string' }, copy: { type: 'boolean' }, link: { type: 'boolean' },
      'enable-wake': { type: 'boolean' }, status: { type: 'boolean' },
      json: { type: 'boolean' }, uninstall: { type: 'boolean' },
    },
  });
  if (flags.workspace === '') throw new Error('--workspace requires a directory');
  if ((flags.copy && flags.link)
    || (flags.status && (flags.copy || flags.link || flags.uninstall || flags['enable-wake']))
    || (flags.uninstall && (flags.copy || flags.link || flags['enable-wake']))
    || (flags.json && !flags.status)) {
    throw new Error('Use --status [--json], --uninstall, or install with [--copy | --link] [--enable-wake]');
  }
  const workspace = flags.workspace && path.resolve(flags.workspace);
  const pluginPath = path.join(workspace || home, workspace ? '.agents/plugins' : '.gemini/config/plugins', pluginName);
  if (flags.status) {
    const report = status(pluginPath, workspace || process.cwd());
    if (flags.json) writeSync(1, `${JSON.stringify(report, null, 2)}\n`);
    else {
      const providers = report.detectedProviders.map(provider => provider.available ? provider.id : `${provider.id} (unavailable)`);
      const lines = [
        `Better Swarm: ${report.installed ? report.mode : 'not installed'} at ${report.pluginPath}`,
        ...(report.targetPath ? [`Target: ${report.targetPath}`] : []),
        `Sidecar UI: ${report.boardUiReady ? `${report.boardUiBytes} bytes` : 'missing'}`,
        `Board & Wake Sidecar: ${report.sidecarEnabled ? 'enabled' : 'disabled'}`,
        `Data directory: ${report.dataDir}`,
        `Providers: ${providers.join(', ')}`,
      ];
      writeSync(1, `${lines.join('\n')}\n`);
    }
    return;
  }
  // Antigravity on Windows skips directory junctions during plugin discovery, so default to --copy on win32.
  const copy = flags.copy ? true : flags.link ? false : process.platform === 'win32';
  await withDirLock(`${pluginPath}.install.lock`, async () => {
    if (flags.uninstall) {
      uninstall(pluginPath);
      if (!workspace && ifPresent(() => lstatSync(configPath))) await updateWake(false);
    } else {
      install(pluginPath, copy);
      if (flags['enable-wake']) await updateWake(true);
    }
  });
  writeSync(1, `Better Swarm ${flags.uninstall ? 'removed from' : `installed (${copy ? 'copy' : 'symlink'}) at`} ${pluginPath}\n`);
}

const isMain = Boolean(process.argv[1])
  && ifPresent(() => realpathSync(path.resolve(process.argv[1]))) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  try { await main(); }
  catch (error) {
    writeSync(2, `Better Swarm: ${error.message}\n`);
    process.exitCode = 1;
  }
}
