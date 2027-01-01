import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Windows indexing and virus scans can hold a freshly written tree briefly.
// Keep the installation lock while retrying both the swap and its rollback.
async function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.promises.rename(from, to); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 6) throw error;
      await delay(50 * 2 ** attempt);
    }
  }
}

// Only these npm-owned paths are exchanged. In particular, never move DSH_HOME
// or copy a user's sessions, attachments and credentials into the installer.
const packages = ['node_modules', 'package.json', 'package-lock.json'];
const settings = ['connection.json', 'desktop.ready', 'ollamaforge.patch.yml', 'web-guard.patch.yml',
  'headless-guard.patch.yml', 'home/profiles/web/cordis.patch.yml'];

function matches(directory, dependencies) {
  try {
    return fs.existsSync(path.join(directory, 'node_modules/@deepseek-ai/dsh/lib/bin.js')) &&
      dependencies.every(([name, version]) =>
        JSON.parse(fs.readFileSync(path.join(directory, 'node_modules', name, 'package.json'))).version === version);
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

export async function installHarness(runtime, dependencies, { install, stop, configure }) {
  fs.mkdirSync(runtime, { recursive: true });
  const work = path.join(runtime, '.installing');
  const stage = path.join(work, 'next');
  const previous = path.join(work, 'previous');
  // Serialize shortcut and CLI upgrades, including the interval between renames.
  try { fs.mkdirSync(work); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Harness installation in progress or interrupted. Check ${work} before retrying.`);
  }
  let keepBackup = false;
  try {
    if (matches(runtime, dependencies)) return await configure(false);
    fs.mkdirSync(stage);
    fs.mkdirSync(previous);
    await install(stage, dependencies);
    if (!matches(stage, dependencies) || !packages.every(name => fs.existsSync(path.join(stage, name)))) {
      throw new Error('Incomplete Harness installation. Existing packages were preserved.');
    }
    // A chat can start during the download. Reserve a restart only now.
    if (fs.existsSync(path.join(runtime, 'connection.json'))) await stop();
    const undo = [];
    const move = async (from, to) => {
      await rename(from, to);
      undo.push(() => rename(to, from));
    };
    try {
      for (const name of settings) {
        const file = path.join(runtime, name);
        if (fs.existsSync(file)) {
          const backup = path.join(previous, name);
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.copyFileSync(file, backup);
          undo.push(() => fs.copyFileSync(backup, file));
        } else {
          undo.push(() => fs.rmSync(file, { force: true }));
        }
      }
      for (const name of packages) {
        const file = path.join(runtime, name);
        if (fs.existsSync(file)) await move(file, path.join(previous, name));
        await move(path.join(stage, name), file);
      }
      // Keep the original release until both Web and headless profiles compose.
      return await configure(true);
    } catch (error) {
      const failures = [];
      for (const restore of undo.reverse()) {
        try { await restore(); } catch (failure) { failures.push(failure); }
      }
      if (failures.length) {
        keepBackup = true;
        throw new AggregateError([error, ...failures], `Harness rollback incomplete. Recovery files retained in ${work}`);
      }
      throw error;
    }
  } finally {
    if (!keepBackup) {
      // Removing the old dependency tree can take minutes on Windows. An
      // interrupted cleanup must not lock the next launch out of a good install.
      if (!fs.existsSync(stage)) fs.rmdirSync(work);
      else {
        const retired = path.join(runtime, '.retired-' + randomUUID());
        await rename(work, retired);
        try { fs.rmSync(retired, { recursive: true, force: true, maxRetries: 4 }); }
        catch (error) { console.warn(`Could not remove retired Harness files at ${retired}: ${error.message}`); }
      }
    }
  }
}
