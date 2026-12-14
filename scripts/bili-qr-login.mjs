/**
 * 小鲸 B 站账号扫码登录工具（纯本机，将凭据写入 F:\鱼\xiaojing-client\data\bili\credentials.json）。
 * 用法：F:\SnowLuma\node.exe F:\鱼\xiaojing-client\scripts\bili-qr-login.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const biliDir = path.join(rootDir, 'data', 'bili');
const credFile = path.join(biliDir, 'credentials.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

function parseCookies(setCookies = [], urlStr = '') {
  const out = {};
  for (const raw of setCookies) {
    const kv = String(raw || '').split(';')[0];
    const eq = kv.indexOf('=');
    if (eq > 0) out[kv.slice(0, eq).trim()] = kv.slice(eq + 1).trim();
  }
  try {
    const u = new URL(urlStr);
    for (const [k, v] of u.searchParams.entries()) {
      if (!out[k] && v) out[k] = v;
    }
  } catch {}
  return out;
}

async function main() {
  fs.mkdirSync(biliDir, { recursive: true });
  const genRes = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
  });
  const gen = await genRes.json();
  if (gen?.code !== 0 || !gen?.data?.url || !gen?.data?.qrcode_key) {
    throw new Error(`获取 B 站登录二维码失败：${JSON.stringify(gen)}`);
  }
  const { url, qrcode_key: key } = gen.data;
  const qrImgUrl = `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(url)}`;
  const qrOutIdx = process.argv.indexOf('--qr-out');
  const qrOutPath = qrOutIdx >= 0 ? String(process.argv[qrOutIdx + 1] || '').trim() : '';
  if (qrOutPath) {
    try {
      const imgRes = await fetch(qrImgUrl, { headers: { 'user-agent': UA } });
      if (imgRes.ok) {
        fs.mkdirSync(path.dirname(qrOutPath), { recursive: true });
        fs.writeFileSync(qrOutPath, Buffer.from(await imgRes.arrayBuffer()));
        console.log('[B站扫码登录] 已保存二维码图片：', qrOutPath);
      }
    } catch {}
  }
  const qrHtml = path.join(biliDir, '_qr-login.html');
  fs.writeFileSync(qrHtml, `<!doctype html><meta charset="utf-8"><title>小鲸 B 站扫码登录</title>
<body style="font-family:Microsoft YaHei UI,sans-serif;background:#0b1320;color:#e2e8f0;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:14px;">
  <h2>请用手机 B 站扫码登录【小鲸的 B 站账号】</h2>
  <img src="${qrImgUrl}" style="background:#fff;padding:12px;border-radius:12px;" />
  <div style="color:#94a3b8;font-size:13px;">扫码确认后，终端会自动写入 F:\\鱼\\xiaojing-client\\data\\bili\\credentials.json 并关闭提示。</div>
</body>`, 'utf8');

  console.log('\n[B站扫码登录] 已生成二维码页面：', qrHtml);
  console.log('[B站扫码登录] 如浏览器未自动弹出，请直接双击上面的 HTML 文件并用手机 B 站扫码（登录小鲸的账号）。\n');
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', qrHtml], { detached: true, stdio: 'ignore' }).unref();
  }

  for (let i = 0; i < 90; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    const pollRes = await fetch(`https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`, {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
    });
    const setCookies = pollRes.headers.getSetCookie ? pollRes.headers.getSetCookie() : [];
    const poll = await pollRes.json();
    const code = poll?.data?.code;
    if (code === 86101) continue;
    if (code === 86090) { process.stdout.write('\r[B站扫码登录] 已扫码，请在手机上点确认…   '); continue; }
    if (code === 86038) throw new Error('二维码已过期，请重新运行脚本');
    if (code === 0) {
      const ck = parseCookies(setCookies, poll?.data?.url || '');
      let buvid3 = ck.buvid3 || '';
      if (!buvid3) {
        try {
          const spi = await (await fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'user-agent': UA } })).json();
          buvid3 = String(spi?.data?.b_3 || '').trim();
        } catch {}
      }
      const saved = {
        sessdata: ck.SESSDATA || '',
        bili_jct: ck.bili_jct || '',
        buvid3: buvid3 || 'xiaojing-local-buvid3',
        dedeUserId: ck.DedeUserID || '',
        savedAt: new Date().toISOString(),
      };
      if (!saved.sessdata || !saved.bili_jct) throw new Error('登录成功但未取到 SESSDATA / bili_jct');
      fs.writeFileSync(credFile, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
      const cfgFile = path.join(biliDir, 'bili.config.json');
      let biliCfg = {};
      try { biliCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch {}
      const ownerArgIdx = process.argv.indexOf('--owner-mid');
      const ownerMidArg = ownerArgIdx >= 0 ? String(process.argv[ownerArgIdx + 1] || '').trim() : '';
      biliCfg.self = { ...(biliCfg.self || {}), mid: saved.dedeUserId || biliCfg.self?.mid || '', name: biliCfg.self?.name || '小鲸' };
      if (/^\d{4,20}$/.test(ownerMidArg)) {
        biliCfg.owner = { ...(biliCfg.owner || {}), mid: ownerMidArg, name: biliCfg.owner?.name || '老爹' };
      }
      fs.writeFileSync(cfgFile, `${JSON.stringify(biliCfg, null, 2)}\n`, { mode: 0o600 });
      try { fs.rmSync(qrHtml, { force: true }); } catch {}
      console.log(`\n✅ B 站凭据已保存至 ${credFile}（小鲸 UID=${saved.dedeUserId || 'ok'}，收信人 UID=${biliCfg.owner?.mid || '待填写'}），重启本地服务后即可正常收发 B 站私信！`);
      return;
    }
  }
  throw new Error('等待扫码超时（3分钟），请重新运行');
}

main().catch((err) => {
  console.error('\n❌', err?.message || err);
  process.exit(1);
});
