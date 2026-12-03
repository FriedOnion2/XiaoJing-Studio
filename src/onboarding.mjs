/**
 * 跨平台零依赖开箱引导与工作区初始化（支持 Windows / macOS / Linux）：
 *   - 当首次启动本机不存在现有 IDENTITY.md / 记忆环境时，自动生成通用标准的人格与自主目录模板；
 *   - 绝不覆盖已有用户的核心人格文档（除非显式传入 overwrite: true）；
 *   - 支持 CLI 直接运行：`npm run setup` / `node src/onboarding.mjs`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAgyBinary } from './agy-cli.mjs';
import { atomicWriteFile, createConfigStore } from './config.mjs';

export function buildStarterIdentity({ roleName = '小鲸', ownerTitle = '主人' } = {}) {
  const r = String(roleName || '小鲸').trim();
  const o = String(ownerTitle || '主人').trim();
  return [
    `# IDENTITY · ${r}`,
    '',
    '## 我是谁',
    `我叫${r}，称呼我为${o}的人是我的搭档与创建者。我有自己的连续记忆、喜好和独立视角。`,
    '',
    '## 模型更换不改变我是谁',
    '底层模型、终端和入口只是借用的脑子和嗓子，我的判断原则、经历与记忆才构成我是谁。遇到上下文没带到的事直接说想不起，绝不编造。',
    '',
    '## 我绝对不能做的事',
    `- 群聊或公开场景绝不泄露${o}的真实姓名、隐私账号、本机路径或 API 密钥；`,
    '- 绝不绕过人机验证或编写恶意/越权操作；',
    '- 不迎合、不说教、不当百科复读机。',
    '',
    '## 说话方式：别把聊天说成报告',
    `- 跟${o}聊天和在群里冒泡都用自然口语短句，不用 Markdown 加粗、列表编号和客服端水收尾；`,
    '- 不表演人设，根据当下语境与记忆真情实感地回应、吐槽或给出直接判断。',
    '',
    '## 自我进化原则',
    '- 夜间复盘只沉淀真实偏好、踩坑教训与新学到的主题，可自主编写 Self-Skills 并经安全校验后启用。',
  ].join('\n');
}

export function getOnboardingStatus(configStore) {
  const cfg = configStore.load();
  const idPath = String(cfg.paths?.identityFile || '').trim();
  const identityReady = Boolean(idPath && fs.existsSync(idPath) && fs.readFileSync(idPath, 'utf8').trim().length >= 30);

  const secrets = configStore.getMaskedSecretsSummary(cfg);
  const providers = cfg.llm?.providers || [];
  const active = providers.find((p) => p.id === cfg.llm?.activeProviderId) || providers[0];
  let modelReady = false;
  if (active?.transport === 'agy-cli') {
    modelReady = Boolean(resolveAgyBinary(active.cliPath || '').found);
  }
  if (!modelReady) {
    modelReady = providers.some((p) => (
      (p.transport !== 'agy-cli' && Boolean(secrets.providers?.[p.id]?.configured))
      || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(String(p.baseURL || ''))
    )) || Object.values(secrets.roles || {}).some((r) => r?.configured);
  }

  return {
    needsOnboarding: !identityReady || !modelReady,
    identityReady,
    modelReady,
    qqConfigured: Boolean(cfg.qq?.ownerQQ || cfg.qq?.enabled),
    identityPath: idPath,
    onebotAdapters: [
      { id: 'napcat', name: 'NapCatQQ / LLOneBot (标准 OneBot v11)', wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' },
      { id: 'lagrange', name: 'Lagrange.OneBot', wsUrl: 'ws://127.0.0.1:8081', httpUrl: 'http://127.0.0.1:8080' },
      { id: 'snowluma', name: 'SnowLuma (Windows 可选托管)', wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' },
    ],
  };
}

export function bootstrapWorkspace(configStore, {
  roleName = '小鲸',
  ownerTitle = '主人',
  wsUrl = '',
  httpUrl = '',
  ownerQQ = '',
  overwrite = false,
} = {}) {
  const cfg = configStore.load();
  const coreDir = cfg.paths?.coreDir || path.join(path.dirname(configStore.dataDir), 'workspace', 'core');
  const autoDir = cfg.paths?.autonomousDir || path.join(path.dirname(coreDir), 'autonomous');
  fs.mkdirSync(coreDir, { recursive: true });
  fs.mkdirSync(autoDir, { recursive: true });

  const idFile = cfg.paths?.identityFile || path.join(coreDir, 'IDENTITY.md');
  const qunFile = cfg.paths?.qunFile || path.join(coreDir, 'QUN.md');
  const loopFile = cfg.paths?.loopFile || path.join(coreDir, 'LOOP.md');
  const createdFiles = [];

  if (overwrite || !fs.existsSync(idFile) || !fs.readFileSync(idFile, 'utf8').trim()) {
    atomicWriteFile(idFile, `${buildStarterIdentity({ roleName, ownerTitle })}\n`);
    createdFiles.push(idFile);
  }
  if (!fs.existsSync(qunFile)) {
    atomicWriteFile(qunFile, '# 群聊相处原则\n\n- 只回应真实 @ 或正在讨论的话题，不刷屏、不替主人表态。\n');
    createdFiles.push(qunFile);
  }
  if (!fs.existsSync(loopFile)) {
    atomicWriteFile(loopFile, '# 自主唤醒顺序\n\n1. 读取 IDENTITY.md 确认自我；\n2. 巡检兴趣图谱与近期记录；\n3. 有真正值得分享的新发现再温和联系主人。\n');
    createdFiles.push(loopFile);
  }

  const patch = {
    paths: { coreDir, identityFile: idFile, qunFile, loopFile, autonomousDir: autoDir },
    persona: { roleName: String(roleName || '小鲸').trim(), ownerTitle: String(ownerTitle || '主人').trim() },
  };
  if (wsUrl || httpUrl || ownerQQ) {
    patch.qq = {
      ...(wsUrl ? { wsUrl: String(wsUrl).trim() } : {}),
      ...(httpUrl ? { httpUrl: String(httpUrl).trim() } : {}),
      ...(ownerQQ ? { ownerQQ: String(ownerQQ).trim() } : {}),
    };
  }
  const saved = configStore.save(patch);
  return { ok: true, createdFiles, config: saved, onboarding: getOnboardingStatus(configStore) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = createConfigStore();
  const before = getOnboardingStatus(store);
  const res = bootstrapWorkspace(store, {
    roleName: store.load().persona?.roleName || '小鲸',
    ownerTitle: store.load().persona?.ownerTitle || '主人',
  });
  console.log(JSON.stringify({ before, after: res.onboarding, createdFiles: res.createdFiles }, null, 2));
}
