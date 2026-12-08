import { execFileSync } from 'node:child_process';
import {
  constants, copyFileSync, cpSync, lstatSync, mkdtempSync, readFileSync, readlinkSync,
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
const wakeKey = `${pluginName}/wake`;
const home = path.resolve(process.env.HOME || homedir());
const configPath = path.join(home, '.gemini/config/config.json');
const boardPath = 'dist/board.html';
const runtimeFiles = [
  'plugin.json', 'mcp_config.json', 'LICENSE', 'README.md', 'assets', 'bin',
  'dist', 'rules', 'sidecars', 'skills', 'src', 'package.json',
];
const excluded = new Set(['.git', '.bswarm-tmp', 'test']);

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

function updateWake(enabled) {
  return withDirLock(`${configPath}.bswarm.lock`, () => {
    const { config, exists } = readConfig();
    if (enabled) {
      if (config.sidecars?.[wakeKey]?.enabled === true) return;
      config.sidecars ??= {};
      config.sidecars[wakeKey] = { enabled: true };
    } else {
      if (!config.sidecars || !Object.hasOwn(config.sidecars, wakeKey)) return;
      delete config.sidecars[wakeKey];
    }
    if (exists) {
      try { copyFileSync(configPath, `${configPath}.bak`, constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    writeJsonAtomic(configPath, config);
  });
}

function boardBytes(root) {
  const file = ifPresent(() => statSync(path.join(root, boardPath)));
  return file?.isFile() ? file.size : 0;
}

function ensureBoard() {
  if (!boardBytes(source)) {
    execFileSync(process.execPath, [path.join(source, 'scripts/build-ui.mjs')], { stdio: 'inherit' });
  }
  if (!boardBytes(source)) throw new Error(`Missing board bundle at ${path.join(source, boardPath)}`);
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
  const installed = !!mode && hasManifest(pluginPath);
  const boardHtmlBytes = installed ? boardBytes(pluginPath) : 0;
  return {
    installed, mode, pluginPath, targetPath,
    boardHtmlReady: boardHtmlBytes > 0,
    boardHtmlBytes,
    wakeSidecarEnabled: readConfig().config.sidecars?.[wakeKey]?.enabled === true,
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
    if (entry) renameSync(pluginPath, previous);
    try { renameSync(staged, pluginPath); }
    catch (error) {
      if (entry) renameSync(previous, pluginPath);
      throw error;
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
  else if (entry) rmSync(pluginPath, { recursive: true });
}

async function main() {
  const { values: flags } = parseArgs({
    options: {
      workspace: { type: 'string' }, copy: { type: 'boolean' },
      'enable-wake': { type: 'boolean' }, status: { type: 'boolean' },
      json: { type: 'boolean' }, uninstall: { type: 'boolean' },
    },
  });
  if (flags.workspace === '') throw new Error('--workspace requires a directory');
  if (flags.status && (flags.copy || flags.uninstall || flags['enable-wake'])
    || flags.uninstall && (flags.copy || flags['enable-wake'])
    || flags.json && !flags.status) {
    throw new Error('Use --status [--json], --uninstall, or install with [--copy] [--enable-wake]');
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
        `Board HTML: ${report.boardHtmlReady ? `${report.boardHtmlBytes} bytes` : 'missing'}`,
        `Wake Sidecar: ${report.wakeSidecarEnabled ? 'enabled' : 'disabled'}`,
        `Data directory: ${report.dataDir}`,
        `Providers: ${providers.join(', ')}`,
      ];
      writeSync(1, `${lines.join('\n')}\n`);
    }
    return;
  }
  await withDirLock(`${pluginPath}.install.lock`, async () => {
    if (flags.uninstall) {
      uninstall(pluginPath);
      if (ifPresent(() => lstatSync(configPath))) await updateWake(false);
    } else {
      install(pluginPath, flags.copy);
      if (flags['enable-wake']) await updateWake(true);
    }
  });
  writeSync(1, `Better Swarm ${flags.uninstall ? 'removed from' : 'installed at'} ${pluginPath}\n`);
}

try { await main(); }
catch (error) {
  writeSync(2, `Better Swarm: ${error.message}\n`);
  process.exitCode = 1;
}
