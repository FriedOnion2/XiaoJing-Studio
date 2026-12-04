import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createConfigStore } from '../../src/config.mjs';

export function assertIsolated(root, paths) {
  for (const value of Object.values(paths)) {
    const rel = path.relative(root, value);
    assert.ok(rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel), value);
  }
}

const tempDirs = new Set();

export function makeTempDir(prefix = 'xj-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

export function cleanupTempDirs() {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
}

export function testConfig(dir, overrides = {}) {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.realpathSync(dir);
  assert.notEqual(root, temp);
  assertIsolated(temp, { root });
  const store = createConfigStore({ dataDir: dir });
  const db = path.join(dir, 'continuity.sqlite');
  const paths = {
    homeDir: dir, coreDir: dir, autonomousDir: dir, continuityDb: db, localContinuityDb: db,
    vaultDb: path.join(dir, 'vault.db'), dshSourceContinuityDb: path.join(dir, 'source.sqlite'),
    identityFile: path.join(dir, 'IDENTITY.md'), qunFile: path.join(dir, 'QUN.md'),
    loopFile: path.join(dir, 'LOOP.md'), knowledgeFile: path.join(dir, 'KNOWLEDGE.md'),
  };
  assertIsolated(dir, { ...paths, dataDir: store.dataDir });
  store.save({ paths, qq: { enabled: false }, autonomous: { enabled: false }, ...overrides });
  return store;
}

export function createMockAgySpawn() {
  const calls = [];
  const spawnImpl = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let written = '';
    child.stdin = {
      write: (chunk) => { written += String(chunk); },
      end: () => {},
    };
    child.kill = () => {};
    calls.push({ bin, args, getStdin: () => written });

    setImmediate(() => {
      if (args[0] === 'models') {
        child.stdout.emit('data', Buffer.from('gemini-4-hydrogen-low\ngemini-4-neon-low\ngemini-4-neon-high\n'));
        child.emit('close', 0);
      } else {
        child.stdout.emit('data', Buffer.from('老爹，'));
        child.stdout.emit('data', Buffer.from('我现在走 Hydrogen Low 思考啦！'));
        child.emit('close', 0);
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}
