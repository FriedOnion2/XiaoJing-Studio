import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile } from './config.mjs';
import { createXiaojingDesk } from './xiaojing-desk.mjs';
import { resolveCharacterStaticFile, detectStageMedia, MAX_STAGE_ASSET_BYTES } from './stage-assets.mjs';

export const accents = Object.freeze(['bioluminescent-cyan', 'aurora-violet', 'warm-amber', 'coral-rose', 'moonlit-indigo']);

function field(value, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()))
    throw Error('文本无效或超过 ' + max + ' 字');
  return value.trim();
}

function post(input) {
  return {
    id: input?.id === undefined ? randomUUID() : field(input.id, 80, true),
    title: field(input?.title, 120, true), body: field(input?.body, 12000, true),
    mood: field(input?.mood ?? '', 40),
    createdAt: new Date(input?.createdAt ?? Date.now()).toISOString(),
  };
}

export function createPersonalSpace({
  dataDir = path.resolve('data'), desk, uiDir = fileURLToPath(new URL('../ui/', import.meta.url)),
} = {}) {
  const file = path.join(dataDir, 'personal-space.json');
  function validAsset(name) {
    if (typeof name !== 'string' || !/^[a-z0-9_-]+\.[a-z0-9]+$/i.test(name)) return false;
    const asset = resolveCharacterStaticFile('/character/' + name, { dataDir, uiDir });
    if (!asset || fs.lstatSync(path.dirname(asset.filePath)).isSymbolicLink()) return false;
    const stat = fs.lstatSync(asset.filePath);
    if (!stat.isFile() || stat.size > MAX_STAGE_ASSET_BYTES) return false;
    const fd = fs.openSync(asset.filePath, 'r');
    try {
      const header = Buffer.alloc(32);
      const bytes = fs.readSync(fd, header);
      return detectStageMedia(header.subarray(0, bytes))?.mime === asset.mimeType;
    } finally { fs.closeSync(fd); }
  }

  function read() {
    const space = { bio: '', statusLine: '', themeAccent: accents[0], pinnedArtifacts: [], blogPosts: [], preferredMoodAsset: null };
    if (fs.existsSync(file)) Object.assign(space, JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!validAsset(space.preferredMoodAsset)) space.preferredMoodAsset = null;
    return space;
  }

  function update(patch) {
    const next = read();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.keys(patch).some(k => !Object.hasOwn(next, k) && k !== 'blogPost')) throw Error('无效的空间字段');
    if ('bio' in patch) next.bio = field(patch.bio, 1000);
    if ('statusLine' in patch) next.statusLine = field(patch.statusLine, 160);
    if ('themeAccent' in patch) {
      if (!accents.includes(patch.themeAccent)) throw Error('未知主题色');
      next.themeAccent = patch.themeAccent;
    }
    if ('preferredMoodAsset' in patch) {
      const name = patch.preferredMoodAsset;
      if (name !== null && !validAsset(name)) throw Error('请选择已有的合法立绘文件名，或用 null 清除');
      next.preferredMoodAsset = name;
    }
    if ('pinnedArtifacts' in patch) {
      if (!Array.isArray(patch.pinnedArtifacts) || patch.pinnedArtifacts.length > 24) throw Error('最多置顶 24 件作品');
      desk ??= createXiaojingDesk({ dataDir });
      next.pinnedArtifacts = [...new Set(patch.pinnedArtifacts.map(item => {
        const rel = field(typeof item === 'string' ? item : item?.path, 512, true).replaceAll('\\', '/');
        if (/\.(png|svg)$/i.test(rel)) desk.readBinaryFile(rel);
        else if (/\.(html|md)$/i.test(rel)) desk.readFile(rel);
        else throw Error('仅支持 PNG、SVG、HTML 和 MD');
        return rel;
      }))];
    }
    if ('blogPosts' in patch) {
      if (!Array.isArray(patch.blogPosts) || 'blogPost' in patch) throw Error('请单独提供随笔列表');
      next.blogPosts = patch.blogPosts.map(post);
    }
    if ('blogPost' in patch) next.blogPosts.unshift(post(patch.blogPost));
    if (new Set(next.blogPosts.map(p => p.id)).size !== next.blogPosts.length) throw Error('随笔 ID 重复');
    atomicWriteFile(file, JSON.stringify(next, null, 2) + '\n');
    return next;
  }
  return { read, update };
}
