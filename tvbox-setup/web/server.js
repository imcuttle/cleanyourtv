#!/usr/bin/env node
// TVBox web: zero npm dependencies. One worker per CPU core (node:cluster); stateful work — downloads,
// config/safety writes, ffmpeg, 豆瓣 rate limiting — lives in one "leader" worker, the others reach it over IPC.
//   - serves the Netflix-style UI in ./public
//   - /api/*    sources (editable), 苹果CMS proxy, 豆瓣, safety level, downloads
//   - /hls?u=   relays m3u8/ts for CDNs that send no CORS headers
//   - /dl/<id>/ downloaded episodes, playable by every device on the LAN
//   - /media/   本地媒体: scanned local folders as a built-in source (also /api/local/vod for TVBox)
'use strict';
// 入口保护 (guard.js): this file, run directly, only starts a watcher that runs itself as a child and restarts it after a crash
// or a hang. The child (TVBOX_SUPERVISED=1) then forks the cluster workers. TVBOX_NO_SUPERVISOR=1 turns the outer watcher off.
if (require('cluster').isPrimary && !process.env.TVBOX_SUPERVISED && process.env.TVBOX_NO_SUPERVISOR !== '1' && require.main === module) {
  require('./auth').ensureToken();                       // the admin token is made once, before any child needs it
  require('./guard').supervise(__filename);
  return;
}
const GUARD = require('./guard');
const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { AsyncLocalStorage } = require('async_hooks');
// 每个请求带一个 AbortSignal: 浏览器断开 (切换页面 / 关页面) 就触发，请求里发起的上游 fetch 跟着中断，不再白占资源。
const reqCtx = new AsyncLocalStorage();
const { spawn: spawnRaw, execFileSync } = require('child_process');
// 记下所有在跑的 ffmpeg 子进程和它们的参数: 文件要进回收站时, 先把还在读它的 ffmpeg 停掉 (Windows 上 ffmpeg 打开文件不带「允许删除」, 不停掉就删不了)
const ffLive = new Set();
function spawn(cmd, args, opts) {
  const p = spawnRaw(cmd, args, opts);
  if (Array.isArray(args) && /ffmpeg/i.test(path.basename(String(cmd)))) { const e = { p, args }; ffLive.add(e); p.once('close', () => ffLive.delete(e)); p.once('error', () => ffLive.delete(e)); }
  return p;
}
async function releaseFiles(files) {
  const set = new Set(files), hit = [...ffLive].filter(e => e.args.some(a => set.has(a)));
  for (const e of hit) { try { e.p.kill('SIGKILL'); } catch {} }
  await Promise.all(hit.map(e => new Promise(ok => { if (e.p.exitCode !== null || e.p.killed && e.p.signalCode) return ok(); e.p.once('close', ok); setTimeout(ok, 3000); })));
  return hit.length;
}
const cluster = require('cluster');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 9988;
const HOST = process.env.HOST || '0.0.0.0';
const LOCAL_KEY = /^local\d*$/;   // 本地媒体源的 key: local (第一个) / local2 / local3 …，点播源不能占用
const HTTPS_PORT = process.env.TVBOX_HTTPS === '0' ? 0 : Number(process.env.HTTPS_PORT) || PORT;   // 0 = 不开 https; 默认和 http 共用 PORT (按第一个字节区分, 见下面 front); 设成别的端口则单独监听 (见 tls.js)
const ROOT = __dirname;
const CONFIG = path.join(ROOT, '..', 'config');
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.TVBOX_DATA || path.join(ROOT, 'data');
const DL = path.join(DATA, 'downloads');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
fs.mkdirSync(DL, { recursive: true });

const CPUS = (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 1;
const WORKERS = Math.max(1, Math.min(Number(process.env.WORKERS) || CPUS, 16));
const MEDIA_OP = /^(local|hls)/; // rpc ops handled by the media process
// 没有「访问令牌」：打开网页不需要口令，访客就是「标准」级别，账号 (注册 / 登录) 和管理员账号决定其余的一切。
// 管理员令牌 (web/.env 的 TVBOX_ADMIN_TOKEN，第一次启动自动生成) 只用来把某个账号升为管理员 / 重启更新服务。必须在 fork 之前定下来：子进程继承 process.env，用的是同一个。
const AUTH = require('./auth');
const ADMIN_TOKEN = AUTH.ensureToken().adminToken;   // 管理员令牌 (TVBOX_ADMIN_TOKEN)：设置页「管理员」用，能重启 / 更新服务
// HTTPS 证书: 主进程先生成 (写到 data/tls)，工作进程之后直接读文件。没有证书 / 没有 openssl 时只提示，http 照常。
const TLS = HTTPS_PORT ? require('./tls').load() : null;
if (TLS && TLS.error && !cluster.isWorker) console.log('  [https] ' + TLS.error);
if (cluster.isPrimary && WORKERS > 1) return primary();
const IS_LEADER = !cluster.isWorker || process.env.TVBOX_LEADER === '1';
// 本地媒体 (folder scans, poster frames, ffmpeg → HLS) runs in its own process that never serves HTTP,
// so scanning / transcoding can't take event-loop time from the request workers. Single-process mode does it all.
const IS_MEDIA = !cluster.isWorker || process.env.TVBOX_MEDIA === '1';
const MEDIA_ONLY = cluster.isWorker && process.env.TVBOX_MEDIA === '1';

// ---- primary: fork, restart, relay RPC between workers and the leader / media process ----
function primary() {
  cluster.schedulingPolicy = cluster.SCHED_RR; // even spread, also on Windows
  cluster.setupPrimary({ windowsHide: true });   // Windows: 后台运行 (没有控制台) 时，不隐藏的话每个工作进程都会弹出一个 node.exe 黑窗口
  let leader = null, media = null, announced = false, stopping = false;
  const pending = new Map(); // rpc id -> requesting worker
  const dog = new GUARD.Watchdog(w => { try { w.process.kill('SIGKILL'); } catch {} });
  const recycling = new Set();
  // Graceful replacement: tell the worker to stop taking new connections and finish what it has; start the new one first
  // (web workers) so there is no gap; the old one is killed after a grace period if it still has not exited.
  const recycle = (w, why) => {
    if (stopping || recycling.has(w.id)) return;
    recycling.add(w.id);
    if (w.role === 'web') fork('web');
    try { w.send({ t: 'drain', why }); } catch {}
    setTimeout(() => { try { w.process.kill('SIGKILL'); } catch {} }, 20e3).unref();
  };
  const fork = role => {
    const w = cluster.fork({ TVBOX_LEADER: role === 'leader' ? '1' : '0', TVBOX_MEDIA: role === 'media' ? '1' : '0' });
    w.role = role;
    dog.beat(w);
    if (role === 'leader') leader = w;
    if (role === 'media') media = w;
    w.on('message', m => {
      if (!m || typeof m !== 'object') return;
      if (m.t === 'hb') { dog.beat(w); w.stats = m.stats; return; }
      if (m.t === 'recycle') return recycle(w, m.why);
      if (m.t === 'restart') { console.log(`  [管理] 重启请求：${m.why || ''}`); try { process.send({ t: 'restart', why: m.why }); } catch {} return; }   // → 最外层看守进程 (guard.js) 整体重拉
      if (m.t === 'rpc') {
        const to = MEDIA_OP.test(m.op) ? media : leader;
        if (!to || !to.isConnected()) return w.send({ t: 'rpc-res', id: m.id, error: '服务重启中，稍后再试' });
        pending.set(m.id, w);
        to.send(m);
      } else if (m.t === 'rpc-abort') {
        // 请求方已经走了 (切页面 / 换了视频): 转给真正在做这件事的进程, 让它停掉还没开始的活
        const to = MEDIA_OP.test(m.op) ? media : leader;
        if (to && to.isConnected()) to.send(m);
      } else if (m.t === 'rpc-res') {
        const to = pending.get(m.id);
        pending.delete(m.id);
        if (to && to.isConnected()) to.send(m);
      } else if (m.t === 'reload') {
        for (const x of Object.values(cluster.workers)) if (x !== w && x.isConnected()) x.send(m);
      } else if (m.t === 'ready' && !announced) {
        announced = true;
        banner(WORKERS, m.ffmpeg, m.dl);
      }
    });
  };
  fork('leader');
  for (let i = 1; i < WORKERS; i++) fork('web');
  fork('media');
  // A worker that keeps dying right after it starts is restarted with a growing delay (1s … 30s), not in a tight loop.
  const fails = {};
  cluster.on('exit', (w, code, sig) => {
    dog.forget(w);
    if (stopping) return;
    if (w.role === 'leader' && leader === w) leader = null;
    if (w.role === 'media' && media === w) media = null;
    const wasRecycled = recycling.delete(w.id);
    if (wasRecycled && w.role === 'web') return console.log(`  进程 ${w.process.pid}（web）已平滑退出，新进程已接手`);
    const f = fails[w.role] = fails[w.role] || { n: 0, at: 0 };
    f.n = Date.now() - f.at > 60e3 ? 1 : f.n + 1; f.at = Date.now();
    const wait = wasRecycled ? 300 : Math.min(30e3, 1000 * 2 ** Math.min(f.n - 1, 5));
    console.log(`  进程 ${w.process.pid}（${w.role}）${wasRecycled ? '已平滑退出' : '退出（' + (sig || code) + '）'}，${wait >= 1000 ? Math.round(wait / 1000) + ' 秒' : '马上'}后重启${f.n > 5 ? '（连续异常，请检查日志）' : ''}`);
    setTimeout(() => fork(w.role), wait);
  });
  dog.start(() => Object.values(cluster.workers).filter(w => w.isConnected()));
  // tell the outer watcher the primary itself is alive; ask it for a full restart if every worker is gone for good
  setInterval(() => { try { process.send?.({ t: 'hb' }); } catch {} }, 5000).unref();
  process.on('uncaughtException', e => console.error('  [保护] 主进程异常（已拦截，继续运行）：', e && e.stack || e));
  process.on('unhandledRejection', e => console.error('  [保护] 主进程未处理的 Promise 错误（已拦截）：', e && e.stack || e));
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stopping = true; for (const w of Object.values(cluster.workers)) w.kill(); process.exit(0); });
}

function banner(n, ffmpeg, dl) {
  const { toTerminal } = require('./qr');
  const lan = lanIps();
  console.log('\n  TVBox 已启动，浏览器打开：\n');
  console.log(`    本机      http://localhost:${PORT}`);
  for (const ip of lan) console.log(`    局域网    http://${ip}:${PORT}`);
  if (TLS?.cert) {
    console.log(`\n  HTTPS（手机「分享」要唤起系统分享面板 / 微信，必须用 https 打开）：`);
    console.log(`    本机      https://localhost:${HTTPS_PORT}`);
    for (const ip of lan) console.log(`    局域网    https://${ip}:${HTTPS_PORT}`);
    if (TLS.source === 'self-signed') console.log('    自签名证书：浏览器第一次会提示不安全，点「继续访问 / 高级」即可 (证书 ' + require('./tls').DIR + '；有域名证书用 TVBOX_TLS_CERT / TVBOX_TLS_KEY)');
  }
  console.log(`\n  管理员令牌  ${ADMIN_TOKEN}`);
  console.log(`  （注册账号后，在设置页「账号管理」里输入它，就能把这个账号升为管理员；也能在「管理后台」登录。存在 ${AUTH.ENV_FILE} 的 ${AUTH.ADMIN_KEY}，换令牌就删掉那一行再重启）`);
  console.log(`\n  进程：${n} 个（CPU ${CPUS} 核，环境变量 WORKERS 可调）`);
  console.log(`  下载目录：${dl}`);
  console.log(`  直播封面：${ffmpeg ? 'ffmpeg 已找到' : '没有 ffmpeg，悬停时用浏览器截图'}`);
  console.log('  关闭这个窗口即停止服务。');
  // 二维码: 手机 / 电视扫一下就能打开。局域网的马上显示，公网的等查到 IP 再显示。
  const qr = (title, url) => { try { console.log(`\n  ${title}  ${url}\n${toTerminal(url)}`); } catch {} };
  if (lan[0]) qr('局域网二维码（手机和这台电脑连同一个 Wi-Fi）', `http://${lan[0]}:${PORT}`);
  if (lan[0] && TLS?.cert) qr('局域网 HTTPS 二维码（可唤起系统分享）', `https://${lan[0]}:${HTTPS_PORT}`);
  publicIp().then(ip => {
    if (!ip) return console.log('\n  公网：没查到公网 IP（离线或被墙），只能在局域网里访问。');
    const url = `http://${ip}:${PORT}`;
    console.log(`\n  公网      ${url}  （正在从外网探测是否可达…）`);
    reachableFromOutside(ip, PORT).then(ok => {
      if (ok === true) {
        console.log(`  公网可达  ✓ ${url}  外网节点已连通，端口映射生效。⚠ 现在没有访问口令，公网上谁都能以访客（标准级别）打开；只想自己用的话别映射端口，或在前面加一层反向代理认证。`);
        qr('公网二维码', url);
      } else if (ok === false) {
        console.log(`  公网可达  ✗ 外网连不上 ${ip}:${PORT}。需要在路由器 / 光猫里把端口 ${PORT} 转发到这台电脑（二级路由要两层都转；运营商没给公网 IPv4 时不通）。`);
      } else {
        console.log('  公网可达  ? 探测服务没有响应，没法确认；请用手机流量自己试一下上面的地址。');
      }
    });
  });
}
// Ask check-host.net's nodes (outside our network) to TCP-connect to ip:port. true = reachable, false = refused / timed out,
// null = the probe service itself failed. Note: only tests the internal PORT; an external port that differs from it can't be detected.
async function reachableFromOutside(ip, port) {
  try {
    const hdr = { accept: 'application/json', 'user-agent': 'curl/8' };
    const r = await fetch(`https://check-host.net/check-tcp?host=${ip}:${port}&max_nodes=3`, { headers: hdr, signal: AbortSignal.timeout(8000) });
    const id = (await r.json()).request_id;
    if (!id) return null;
    for (let i = 0; i < 6; i++) {
      await new Promise(s => setTimeout(s, 3000));
      const res = await (await fetch(`https://check-host.net/check-result/${id}`, { headers: hdr, signal: AbortSignal.timeout(8000) })).json();
      const rows = Object.values(res).filter(Boolean).map(v => v[0]);
      if (rows.some(x => x && x.address)) return true;
      if (rows.length && rows.every(x => x && x.error)) return false;
    }
    return false;
  } catch { return null; }
}
// Public IPv4, asked from a few lookup services at once; first answer wins. null when offline.
async function publicIp() {
  const ask = async u => {
    const r = await fetch(u, { signal: AbortSignal.timeout(4000), headers: { 'user-agent': 'curl/8' } });
    const t = (await r.text()).trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) throw new Error('not an ip');
    return t;
  };
  try { return await Promise.any(['https://api.ipify.org', 'https://4.ipw.cn', 'https://ifconfig.me/ip', 'https://icanhazip.com'].map(ask)); } catch { return null; }
}

// ---- RPC: run `op` in the process that owns it (leader, or media for local*/hls*) — directly when that is us ----
const rpcHandlers = {};
const rpcWait = new Map(), rpcLive = new Map();
let rpcSeq = 0;
const ownsOp = op => !cluster.isWorker || (MEDIA_OP.test(op) ? IS_MEDIA : IS_LEADER);
const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
// signal: 谁在等这个结果。默认取当前请求的 (浏览器断开 → 这里也跟着断), 用 rpc-abort 告诉所有者「这个结果没人要了」,
// 所有者据此把还没开始的活 (做海报的 ffmpeg / 刚起的转码) 停掉, 别让它们把后面真正要看的请求堵住。
function rpc(op, args, ms = 60000, signal) {
  if (signal === undefined) signal = reqCtx.getStore()?.signal;
  if (ownsOp(op)) return Promise.resolve().then(() => rpcHandlers[op](args, { signal }));
  return new Promise((ok, bad) => {
    const id = `${process.pid}:${++rpcSeq}`;
    const off = () => { rpcWait.delete(id); clearTimeout(t); if (signal) signal.removeEventListener('abort', onAbort); };
    const t = setTimeout(() => { off(); bad(new Error('内部请求超时')); }, ms);
    const onAbort = () => { off(); try { process.send({ t: 'rpc-abort', id, op }); } catch {} bad(abortErr()); };
    rpcWait.set(id, { ok, bad, t, off });
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); }
    process.send({ t: 'rpc', id, op, args, lvl: reqCtx.getStore()?.level || '' });
  });
}
// 排队的 / 正在飞的活: 请求方走了就别再往下做 (能停的停, 不能停的至少不再起新的)。
const raceAbort = (p, signal) => !signal ? p : new Promise((ok, bad) => {
  if (signal.aborted) return bad(abortErr());
  const onAbort = () => bad(abortErr());
  signal.addEventListener('abort', onAbort, { once: true });
  p.then(ok, bad).finally(() => signal.removeEventListener('abort', onAbort));
});
if (cluster.isWorker) {
  process.on('message', async m => {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'rpc' && ownsOp(m.op)) {
      const ctl = new AbortController();
      rpcLive.set(m.id, ctl);
      const done = () => { if (rpcLive.get(m.id) === ctl) rpcLive.delete(m.id); };
      try { process.send({ t: 'rpc-res', id: m.id, result: await reqCtx.run({ level: m.lvl || 'standard', signal: ctl.signal }, () => rpcHandlers[m.op](m.args, { signal: ctl.signal })) }); }
      catch (e) { process.send({ t: 'rpc-res', id: m.id, error: e.message || String(e) }); }
      finally { done(); }
    } else if (m.t === 'rpc-abort') {
      const ctl = rpcLive.get(m.id);
      if (ctl) { rpcLive.delete(m.id); ctl.abort(); }
    } else if (m.t === 'rpc-res') {
      const w = rpcWait.get(m.id);
      if (!w) return;
      rpcWait.delete(m.id); clearTimeout(w.t); w.off();
      m.error !== undefined ? w.bad(new Error(m.error)) : w.ok(m.result);
    } else if (m.t === 'reload') reloadState();
  });
}
// After the leader changes config/safety on disk, every worker re-reads it.
function broadcastReload() {
  reloadState();
  if (cluster.isWorker) process.send({ t: 'reload' });
}
function reloadState() {
  const c = readJson(STORE, null);
  if (c) config = normalize(c);
  localCfg = readLocalCfg();
  subCfg = readSubCfg();   // 字幕源配置: 跟 localCfg 一样多进程 (cluster) 共享, 哪个进程改了都要广播, 不然其它进程还在用旧的 token 直到重启
  cache.clear();
  sessCache.clear();
}

const MIME = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json',
  '.ttf': 'font/ttf', '.map': 'application/json', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.mp4': 'video/mp4', '.m4s': 'video/iso.segment',
  '.webp': 'image/webp', '.jpeg': 'image/jpeg', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg' };

const str = v => (v === undefined || v === null ? '' : String(v));
const clean = h => str(h).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&[a-z]+;/g, '').trim();
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const writeJson = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1)); fs.renameSync(f + '.tmp', f); };

// ======================= sources (editable, shared on the LAN) =======================
const STORE = path.join(DATA, 'sources.json');

function defaults() {
  return normalize(JSON.parse(fs.readFileSync(path.join(CONFIG, 'vod-apps.json'), 'utf8')));
}

const LOCAL_VOD = /^local:[\w.-]+\.txt$/; // a 点播源 edited as text on this server (data/vods)
// Keep what a browser can use: 苹果CMS JSON sites (type 1). Extra fields understood here:
//   kids: 1        shown in 儿童 mode
//   adult: 1       hidden unless 安全级别 = 全部
//   categories: [] TVBox-style whitelist of category names
function normalize(cfg) {
  const sigKey = new Map(), keys = new Set(['local']), remap = new Map(); // remap: key as written → final key
  const out = [];
  for (const s of cfg.sites || []) {
    if (!s) continue;
    if (Array.isArray(s.members)) { out.push({ group: s }); continue; }
    if (!(/^https?:\/\//.test(str(s.api).trim()) || LOCAL_VOD.test(str(s.api).trim())) || (s.type !== undefined && Number(s.type) !== 1)) continue;
    const api = str(s.api).trim();
    const categories = Array.isArray(s.categories) ? s.categories.map(String).filter(Boolean) : [];
    // Same link (ignoring ac/pg/t/wd params, fragment, trailing slash) is the same source: keep the first.
    const sig = normApi(api) + '|' + categories.join(',');
    const written = str(s.key || s.name || api).trim();
    if (sigKey.has(sig)) { if (!remap.has(written)) remap.set(written, sigKey.get(sig)); continue; }
    const name = str(s.name || s.key || api).trim();
    let key = written, n = 2;
    while (keys.has(key) || LOCAL_KEY.test(key)) key = `${written}${n++}`;
    keys.add(key);
    sigKey.set(sig, key);
    if (!remap.has(written)) remap.set(written, key);
    const site = { key, name, type: 1, api };
    if (Number(s.kids)) site.kids = 1;
    if (Number(s.adult)) site.adult = 1;
    if (Number(s.hidden)) site.hidden = 1;
    // 转成本地片单前的样子, 供「撤销转换」: { api: 原接口 } 或 { group: 原聚合源 }
    const rs = s.restore;
    if (rs && typeof rs === 'object' && LOCAL_VOD.test(api)) {
      if (/^https?:\/\//.test(str(rs.api).trim())) site.restore = { api: str(rs.api).trim() };
      else if (rs.group && Array.isArray(rs.group.members) && rs.group.members.length) {
        const g = rs.group;
        site.restore = { group: { key: str(g.key).trim(), name: str(g.name).trim(), members: g.members.map(x => str(x).trim()).filter(Boolean),
          ...(Array.isArray(g.unhide) && g.unhide.length ? { unhide: g.unhide.map(x => str(x).trim()).filter(Boolean) } : {}),
          ...(Number(g.kids) ? { kids: 1 } : {}), ...(Number(g.adult) ? { adult: 1 } : {}), ...(Number(g.hidden) ? { hidden: 1 } : {}) } };
      }
    }
    if (categories.length) site.categories = categories;
    out.push(site);
  }
  // 聚合源: {key, name, members: [site keys]} searches / lists / plays through all of its members at once.
  const sites = [];
  for (const o of out) {
    if (!o.group) { sites.push(o); continue; }
    const g = o.group, name = str(g.name || g.key).trim();
    const members = [...new Set(g.members.map(k => remap.get(str(k).trim())).filter(Boolean))];
    if (!name || !members.length) continue;
    const written = str(g.key || name).trim();
    let key = written, n = 2;
    while (keys.has(key)) key = `${written}${n++}`;
    keys.add(key);
    sites.push({ key, name, type: 1, members, ...(Number(g.kids) ? { kids: 1 } : {}), ...(Number(g.adult) ? { adult: 1 } : {}), ...(Number(g.hidden) ? { hidden: 1 } : {}) });
  }
  const liveSeen = new Set();
  const lives = (cfg.lives || []).filter(l => l && typeof l.url === 'string' && l.url.trim())
    .map(l => ({ name: str(l.name || l.url).trim(), url: l.url.trim(), ...(l.from ? { from: str(l.from) } : {}), ...(Number(l.kids) ? { kids: 1 } : {}), ...(Number(l.adult) ? { adult: 1 } : {}), ...(Number(l.hidden) ? { hidden: 1 } : {}) }))
    .filter(l => { const k = /^https?:\/\//.test(l.url) ? normUrl(l.url) : l.url; return !liveSeen.has(k) && liveSeen.add(k); });
  return { sites, lives };
}

let config = (() => { const c = readJson(STORE, null); return c ? normalize(c) : defaults(); })();
const saveConfig = () => writeJson(STORE, config);
if (IS_LEADER && !fs.existsSync(STORE)) saveConfig();

// ======================= safety level =======================
// kids: only kids sites; standard: hide adult sites + adult categories; all: everything.
// 安全级别属于账号 (users.js)：访客固定「标准」，账号各有各的，只有管理员账号能是「全部」。没有全局设置、也没有 PIN。
// 每个请求开头按会话查出级别放进 reqCtx (AsyncLocalStorage)，下面所有 safety.level 都读它；转给 leader 的 rpc 会带上同一个级别。
// 没有请求上下文的后台任务读到的是「标准」(最保守，不会因为它多放出成人内容)。
const safety = { get level() { return reqCtx.getStore()?.level || 'standard'; } };
const sessCache = new Map();   // 会话令牌 -> { u, at }，worker 内存里短暂缓存 (账号改动时 reloadState 清掉)
const SESS_TTL = 20e3;
const acctLevel = who => (who ? who.level : 'standard');
const ADULT = /伦理|理论|三级|福利|写真|里番|两性|擦边|成人|情色|激情|无码|有码|性感|午夜|黄色|av|porn/i;
const KIDS_CATS = /动漫|动画|儿童|少儿|卡通|亲子|早教|绘本/;
// 直播: a source can be flagged 少儿 / 成人 like a 点播源; on top of that every group / channel is classified by its name.
//   全部: everything · 标准: no 成人 source, no 成人 group / channel · 儿童: no 成人 either, and from a source that is not flagged
//   少儿 only the groups / channels that look like kids content.
const LIVE_ADULT = /伦理|三级|福利|写真|里番|成人|情色|激情|无码|有码|午夜|黄色|性感|限制级|18\+|porn|xxx|\badult\b/i;
const LIVE_KIDS = /少儿|儿童|卡通|动画|动漫|亲子|早教|幼儿|宝宝|童话|kids|cartoon|disney/i;
const liveSrcOk = l => safety.level === 'all' || !l.adult;
function liveFilter(groups, src) {
  if (safety.level === 'all') return groups;
  const kids = safety.level === 'kids' && !src.kids;
  return groups.map(g => ({ ...g, channels: g.channels.filter(c => { const t = g.name + ' ' + c.name; return !LIVE_ADULT.test(t) && (!kids || LIVE_KIDS.test(t)); }) }))
    .filter(g => g.channels.length);
}

// /api/sites 的内容：点播源 / 直播源列表 + 安全级别。入口页也把它直接写进 HTML（见 serveStatic），首屏不用再等一次请求。
function sitesBody(SITES, pv) {
  const inGroup = new Map();
  for (const g of SITES) for (const m of g.memberSites || []) if (!inGroup.has(m.key)) inGroup.set(m.key, g.key);
  return { level: safety.level, u: reqCtx.getStore()?.who?.id || 0, sites: SITES.map(({ key, name, kids, adult, hidden, memberSites, api, local }) => ({ key, name, kids: !!kids, ...(hidden ? { hidden: true } : {}), ...(inGroup.has(key) ? { inGroup: inGroup.get(key) } : {}), ...(api && !memberSites ? { api } : {}), ...(local ? { local: true } : {}), adult: !!(adult || memberSites?.some(m => m.adult)), ...(memberSites ? { group: memberSites.length, members: memberSites.map(m => m.key) } : {}) })), live: pv ? pv.liveList : config.lives.map((l, i) => ({ key: String(i), name: l.name, kids: !!l.kids, adult: !!l.adult, ...(l.hidden ? { hidden: true } : {}) })).filter(l => safety.level === 'all' || !l.adult) };
}

function visibleSites() {
  const ok = s => safety.level === 'kids' ? s.kids : safety.level === 'standard' ? !s.adult : true;
  const all = new Map(config.sites.filter(s => !s.members).map(s => [s.key, s]));
  const sites = [];
  for (const s of config.sites) {
    if (!s.members) { if (ok(s)) sites.push(s); continue; }
    // 聚合源 has its own 少儿 / 成人 flags. 成人 hides the whole group in 标准; 少儿 lets all its members through in 儿童
    // (without the flag, only members that are 少儿 themselves do).
    if (safety.level === 'standard' && s.adult) continue;
    const memberSites = s.members.map(k => all.get(k)).filter(m => m && (s.kids && safety.level === 'kids' ? true : ok(m)));
    if (memberSites.length) sites.push({ ...s, memberSites });
  }
  return [...localSites(), ...sites];
}
function catAllowed(site, name) {
  if (site.local) return true; // 本地媒体 filters by its source's / folders' 少儿/成人 flags itself
  if (site.categories && !site.categories.includes(name)) return false;
  if (safety.level === 'all') return true;
  if (ADULT.test(name)) return false;
  if (safety.level === 'kids' && !site.categories && !KIDS_CATS.test(name)) return false;
  return true;
}
// 源数据 (点播源 / 直播源 / 导入 / 本地媒体目录) 只有管理员 (令牌) 能改，不看账号级别：管理员读到的配置永远是完整的 (含成人源)，保存不会冲掉它们。
const srcWriteOk = req => adminAuthed(req);

// ======================= live: text, check, covers =======================
const LIVES = path.join(DATA, 'lives');
const THUMBS = path.join(DATA, 'thumbs');
const VODS = path.join(DATA, 'vods');
fs.mkdirSync(VODS, { recursive: true });
fs.mkdirSync(LIVES, { recursive: true });
fs.mkdirSync(THUMBS, { recursive: true });

// Live source url forms: http(s) URL · built-in file name in ../config · local:<file> edited on this server.
async function liveText(url, fresh = false) {
  if (/^https?:\/\//.test(url)) return fresh ? fetchText(url) : cachedText(url);
  if (url.startsWith('local:')) return fsp.readFile(path.join(LIVES, path.basename(url.slice(6))), 'utf8');
  return fsp.readFile(path.join(CONFIG, path.basename(url)), 'utf8');
}

async function checkLive(url, name) {
  const t0 = Date.now();
  let text;
  try { text = await liveText(url, true); } catch (e) { return { ok: false, error: '列表打不开：' + e.message }; }
  const ms = Date.now() - t0;
  const channels = parseLive(text, { url, name }).groups.flatMap(g => g.channels);
  if (!channels.length) return { ok: false, ms, channels: 0, error: '没解析出频道' };
  const sample = channels.sort(() => Math.random() - 0.5).slice(0, 8);
  const alive = (await Promise.all(sample.map(c => fetch(c.url, { headers: { 'User-Agent': UA, Range: 'bytes=0-2047' }, signal: AbortSignal.timeout(6000) })
    .then(r => { r.body?.cancel().catch(() => {}); return r.status < 400; }, () => false)))).filter(Boolean).length;
  return { ok: alive > 0, ms, channels: channels.length, alive, sampled: sample.length };
}

// Covers (one frame) and hover previews (3s gif), made with ffmpeg when it is installed. Cached 15 min.
const FFMPEG = (() => {
  for (const c of [process.env.FFMPEG, path.join(ROOT, '.tools', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), 'ffmpeg'].filter(Boolean)) {
    try { execFileSync(c, ['-version'], { stdio: 'ignore', windowsHide: true }); return c; } catch {}
  }
  return '';
})();
const MEDIA_TTL = 15 * 60e3;
const mediaJobs = new Map(), mediaQueue = [];
let mediaRunning = 0;
function limited(fn) {
  return new Promise((ok, bad) => { mediaQueue.push({ fn, ok, bad }); drainMedia(); });
}
function drainMedia() {
  while (mediaRunning < Math.max(2, Math.min(CPUS, 6)) && mediaQueue.length) {
    const { fn, ok, bad } = mediaQueue.shift();
    mediaRunning++;
    fn().then(ok, bad).finally(() => { mediaRunning--; drainMedia(); });
  }
}
function ffmpeg(args, ms, nice, signal) {
  return new Promise((ok, bad) => {
    if (signal?.aborted) return bad(abortErr());
    const p = spawn(FFMPEG, args, { stdio: 'ignore', windowsHide: true });
    signal?.addEventListener('abort', () => p.kill('SIGKILL'), { once: true });
    if (nice) try { os.setPriority(p.pid, nice); } catch {} // background work yields to request handling
    const t = setTimeout(() => p.kill('SIGKILL'), ms);
    p.on('exit', code => { clearTimeout(t); if (signal?.aborted) return bad(abortErr()); code === 0 ? ok() : bad(new Error('ffmpeg exit ' + code)); });
    p.on('error', e => { clearTimeout(t); bad(e); });
  });
}
const mediaFile = (kind, url) => path.join(THUMBS, crypto.createHash('md5').update(url).digest('hex') + (kind === 'thumb' ? '.jpg' : '.gif'));
// 引用计数 (按文件): 请求的页面切走了就发 hold:'leave'，没人要的截图 / 预览: 还在排队的跳过，已经在跑的 ffmpeg 直接杀掉。
const mediaCtl = new Map();   // file -> { refs, ctl }
rpcHandlers.media = ({ kind, url, hold }) => { if (hold === 'leave') { mediaLeave(mediaFile(kind, url)); return null; } return liveMedia(kind, url, hold === 'ref'); };
function mediaLeave(file) { const e = mediaCtl.get(file); if (e && --e.refs <= 0) { e.ctl.abort(); mediaCtl.delete(file); } }
async function liveMedia(kind, url, counted) {
  const file = mediaFile(kind, url);
  const st = await fsp.stat(file).catch(() => null);
  if (st && Date.now() - st.mtimeMs < MEDIA_TTL) return file;
  if (!FFMPEG) return st ? file : null;
  const key = file;
  if (counted) {
    let e = mediaCtl.get(file); if (!e) mediaCtl.set(file, e = { refs: 0, ctl: new AbortController() });
    e.refs++;
  }
  if (!mediaJobs.has(key)) {
    const sig = mediaCtl.get(file)?.ctl.signal;
    const tmp = file.replace(/(\.\w+)$/, '.tmp$1');
    const input = ['-hide_banner', '-loglevel', 'error', '-y', '-user_agent', UA, '-rw_timeout', '8000000', '-live_start_index', '-1'];
    const args = kind === 'thumb'
      // Preview-sized on purpose: ~8 KB covers, ~130 KB gifs (240px, 6 fps, 2.5 s, 48 colours).
      ? [...input, '-skip_frame', 'nokey', '-i', url, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '9', tmp]
      : [...input, '-t', '2.5', '-i', url, '-an', '-vf', `fps=6,${GIF_FIT},split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`, '-loop', '0', tmp];
    mediaJobs.set(key, limited(() => sig?.aborted ? Promise.reject(new Error('aborted')) : ffmpeg(args, kind === 'thumb' ? 25000 : 40000, undefined, sig))
      .then(() => fsp.rename(tmp, file)).then(() => file, () => { fsp.rm(tmp, { force: true }).catch(() => {}); return st ? file : null; })
      .finally(() => { mediaJobs.delete(key); mediaCtl.delete(file); }));
  }
  return mediaJobs.get(key);
}

// ======================= 苹果CMS =======================
const cache = new Map();
const TTL = 5 * 60 * 1000;

async function fetchText(url, ms = 15000, headers = {}, signal) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, redirect: 'follow', signal: signal ? AbortSignal.any([AbortSignal.timeout(ms), signal]) : AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}
// Identical upstream requests that overlap share one fetch.
const inflight = new Map();
// 引用计数: 共享这一个请求的所有请求都断开了 (没人要结果了) 才真正中断上游; 还有人在等就继续。fn 收到这个共享的 signal。
function once(key, fn) {
  const sig = reqCtx.getStore()?.signal;
  let e = inflight.get(key);
  if (!e) {
    const ctl = new AbortController();
    e = { refs: 0, ctl };
    e.p = reqCtx.exit(() => fn(ctl.signal)).finally(() => { if (inflight.get(key) === e) inflight.delete(key); });
    inflight.set(key, e);
  }
  if (!sig) { e.refs++; return e.p; }   // 没有请求上下文 (后台任务): 一直占着一个引用，不会被别人的断开中断
  e.refs++;
  return new Promise((ok, bad) => {
    const leave = () => { if (--e.refs <= 0) e.ctl.abort(); };
    if (sig.aborted) { leave(); return bad(new Error('aborted')); }
    const onAbort = () => { leave(); bad(new Error('aborted')); };
    sig.addEventListener('abort', onAbort, { once: true });
    e.p.then(ok, bad).finally(() => sig.removeEventListener('abort', onAbort));
  });
}
async function cachedText(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.body;
  return once('t|' + url, async signal => {
    const body = await fetchText(url, 15000, {}, signal);
    cache.set(url, { at: Date.now(), body });
    return body;
  });
}
// ---- 本地片单: a 点播源 that is a text file on this server, served in 苹果CMS shape ----
//   分类名,#genre#                       starts a category (titles before any category go to 「未分类」)
//   片名,https://…/a.m3u8                one title; the same title again adds another episode
//   片名,第1集$https://…#第2集$https://…   episodes written out; // starts a comment
//   片名,线路甲@@第1集$…#第2集$… || 线路乙@@第1集$…   several lines (sources) of one title, separated by ' || '
//   片名,… ## pic=封面地址 ## year=2020 ## remarks=更新至8集   optional details after ' ## ' (pic remarks year area actor director lang desc)
const VOD_META = ['pic', 'remarks', 'year', 'area', 'actor', 'director', 'lang', 'desc'];
function parseVodText(text) {
  const cats = new Map(), titles = new Map(), bad = [];
  let cat = '未分类';
  const parseEps = s => s.split('#').map(p => {
    const j = p.indexOf('$'), url = (j < 0 ? p : p.slice(j + 1)).trim();
    return { name: j < 0 ? '' : p.slice(0, j).trim().replace(/[$#]/g, ' '), url };
  }).filter(e => /^https?:\/\//.test(e.url));
  str(text).replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, n) => {
    const line = raw.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) return;
    const i = line.indexOf(',');
    const name = i > 0 ? line.slice(0, i).trim() : '';
    const [rest = '', ...metaParts] = (i > 0 ? line.slice(i + 1).trim() : '').split(/\s##\s/).map(x => x.trim());
    const meta = {};
    for (const p of metaParts) { const j = p.indexOf('='), k = p.slice(0, j).trim(); if (j > 0 && VOD_META.includes(k) && p.slice(j + 1).trim()) meta[k] = p.slice(j + 1).trim(); }
    if (rest === '#genre#') { cat = name || '未分类'; return; }
    const lines = rest.split(/\s\|\|\s/).map((seg, k) => {
      const at = seg.indexOf('@@'), hasName = at > 0 && !/^https?:/i.test(seg.slice(0, at));
      return { name: hasName ? seg.slice(0, at).trim().replace(/[$#]/g, ' ') : '', eps: parseEps(hasName ? seg.slice(at + 2) : seg) };
    }).filter(l => l.eps.length);
    if (!name || !lines.length) return bad.push(n + 1);
    const key = cat + '|' + name;
    if (!cats.has(cat)) cats.set(cat, 'c' + crypto.createHash('sha1').update(cat).digest('hex').slice(0, 6));
    if (!titles.has(key)) titles.set(key, { id: 'v' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 10), name: name.replace(/[$#]/g, ' '), cat, lines: [], meta: {} });
    const t = titles.get(key);
    for (const k in meta) if (!t.meta[k]) t.meta[k] = meta[k];
    for (const l of lines) {
      // Same-named line again, or a plain line with no name: more episodes of the first line; a new name is a new line.
      const ex = l.name ? t.lines.find(x => x.name === l.name) : t.lines[0];
      if (ex) ex.eps.push(...l.eps); else t.lines.push(l);
    }
  });
  const items = [...titles.values()];
  for (const t of items) {
    t.lines.forEach((l, k) => { if (!l.name) l.name = t.lines.length > 1 ? `线路${k + 1}` : '本地片单'; l.eps.forEach((e, j) => { if (!e.name) e.name = l.eps.length > 1 ? `第${j + 1}集` : '播放'; }); });
    t.eps = t.lines[0].eps;
  }
  return { cats: [...cats].map(([name, id]) => ({ id, name })), items, bad };
}
const vodFileCache = new Map();
const VOD_PAGE = 30;
function fileCms(api, params) {
  const file = path.join(VODS, path.basename(str(api).slice(6)));
  let st; try { st = fs.statSync(file); } catch { throw new Error('本地片单文件不存在'); }
  let hit = vodFileCache.get(file);
  if (!hit || hit.mtime !== st.mtimeMs) { hit = { mtime: st.mtimeMs, ...parseVodText(fs.readFileSync(file, 'utf8')) }; vodFileCache.set(file, hit); }
  const ids = str(params.ids).split(',').map(x => x.trim()).filter(Boolean);
  const t = str(params.t), wd = str(params.wd).trim().toLowerCase();
  const catId = new Map(hit.cats.map(c => [c.name, c.id]));
  if (!hit.byId) hit.byId = new Map(hit.items.map(it => [it.id, it]));
  const list = ids.length ? ids.map(i => hit.byId.get(i)).filter(Boolean)
    : hit.items.filter(it => (!t || catId.get(it.cat) === t) && (!wd || it.name.toLowerCase().includes(wd)));
  const pg = Math.max(1, Number(params.pg) || 1);
  const page = ids.length ? list : list.slice((pg - 1) * VOD_PAGE, pg * VOD_PAGE);
  return { code: 1, msg: '数据列表', page: pg, pagecount: Math.max(1, Math.ceil(list.length / VOD_PAGE)), limit: String(VOD_PAGE), total: list.length,
    class: hit.cats.map(c => ({ type_id: c.id, type_pid: 0, type_name: c.name })),
    list: page.map(it => ({ vod_id: it.id, vod_name: it.name, vod_pic: it.meta.pic || '', type_id: catId.get(it.cat), type_name: it.cat,
      vod_remarks: it.meta.remarks || (it.eps.length > 1 ? `${it.eps.length}集` : ''), vod_year: it.meta.year || '', vod_area: it.meta.area || '',
      vod_actor: it.meta.actor || '', vod_director: it.meta.director || '', vod_lang: it.meta.lang || '', vod_content: it.meta.desc || '', vod_play_from: it.lines.map(l => l.name).join('$$$'),
      vod_play_url: it.lines.map(l => l.eps.map(e => `${e.name}$${e.url}`).join('#')).join('$$$') })) };
}
// Text for the editor: the local file itself, or (for a web source) a full copy of it — every page, with cover / year / area / cast / remarks.
// Only titles with a directly playable line are kept. `prog` ({done,total,titles,cancel}) is updated while it runs.
const vodRow = (name, ls, meta) => `${name},${ls.length === 1 && ls[0].name === '' ? ls[0].eps : ls.map(l => `${l.name}@@${l.eps}`).join(' || ')}${Object.entries(meta || {}).filter(([, v]) => v).map(([k, v]) => ` ## ${k}=${v}`).join('')}`;
const lineTexts = d => lines(d).map(l => ({ name: str(l.name).replace(/[@|,\n$#]/g, ' ').trim(), eps: l.episodes.map(e => `${str(e.name).replace(/[$#\n]/g, ' ').trim() || '播放'}$${e.url}`).join('#') }));
const metaClean = v => str(v).replace(/\s+/g, ' ').replace(/\s##\s/g, ' # ').trim();
const metaOf = d => ({ pic: metaClean(d.vod_pic), remarks: metaClean(d.vod_remarks), year: metaClean(d.vod_year), area: metaClean(d.vod_area),
  actor: metaClean(d.vod_actor), director: metaClean(d.vod_director), lang: metaClean(d.vod_lang), desc: metaClean(clean(d.vod_content)).slice(0, 600) });
// ---- 分级拉取: 页越靠前越值钱 (最新更新 / 最热在前面)，所以按「页面等级」分配资源 ----
//   一档 前 20 页       并发最高、最先拉完        (几十秒内就有一份能用的片单)
//   二档 21 – 200 页    并发居中
//   三档 200 页之后     并发最低 (几千页的源这部分最慢，随时可以「先用已拉到的」收工)
// 页按顺序领取，所以任何时候已拉到的基本都是连续的前 N 页。
const PAGE_TIERS = [{ upto: 20, conc: 48 }, { upto: 200, conc: 32 }, { upto: Infinity, conc: 24 }];
// 源站吃不消 (请求失败 / 超时) 时自动降速: 并发乘一个 0.25–1 的系数，失败就打折，连续成功再慢慢恢复。
const tierOf = pg => PAGE_TIERS.findIndex(t => pg <= t.upto);
// prog: { done, total, titles, tier: [{done,total}×3], cancel, stop }. cancel → 抛 '已取消'; stop → 正常返回已拉到的。
// share: 一个任务里有几个源 (聚合源的成员) 一起拉时, 每个源按比例分并发, 总量不变。
async function allPages(site, onPage, prog, share = 1) {
  const first = await cmsGet(site, { ac: 'detail', pg: '1' }, true, 15000);
  const total = Math.max(1, Number(first.pagecount || 1));
  if (prog) {
    prog.total += total; prog.done++;
    prog.tier ||= PAGE_TIERS.map(() => ({ done: 0, total: 0 }));
    for (let pg = 1, t = 0; t < PAGE_TIERS.length; t++) { const hi = Math.min(total, PAGE_TIERS[t].upto); if (hi >= pg) prog.tier[t].total += hi - pg + 1; pg = hi + 1; }
    prog.tier[0].done++;
  }
  onPage(1, first);
  let next = 2, failed = 0, inflight = 0, factor = 1, okRun = 0;
  const limit = pg => Math.max(1, Math.floor(PAGE_TIERS[tierOf(pg)].conc * factor / share));
  const stopped = () => prog?.cancel || prog?.stop;
  await Promise.all(Array.from({ length: Math.max(0, Math.min(PAGE_TIERS[0].conc, total - 1)) }, async () => {
    while (next <= total && !stopped()) {
      if (inflight >= limit(next)) { await new Promise(r => setTimeout(r, 40)); continue; }   // 这一档的名额满了, 等一等
      const pg = next++; inflight++;
      try {
        let b = null;
        for (let k = 0; k < 2 && !b && !stopped(); k++) b = await cmsGet(site, { ac: 'detail', pg: String(pg) }, true, tierOf(pg) === 0 ? 15000 : 10000).catch(() => null);
        if (b) { onPage(pg, b); if (++okRun >= 20) { okRun = 0; factor = Math.min(1, factor + 0.1); } }
        else if (!stopped()) { failed++; okRun = 0; factor = Math.max(0.25, factor * 0.7); }
      } finally { inflight--; }
      if (prog) { prog.done++; prog.tier[tierOf(pg)].done++; }
    }
  }));
  return { total, failed };
}
const catsText = byCat => [...byCat].map(([c, rows]) => `${c},#genre#\n${rows.join('\n')}`).join('\n\n') + '\n';
// A web source as list text. Returns a collector so the text can be taken at any moment (「先用已拉到的」).
// 片多的源 (几十万部) 不能全放内存 / 全塞进编辑器: 单源直接边拉边追加写进磁盘上的临时文件；少于 BIG_TITLES 部才把文本交给编辑器。
const BIG_TITLES = 30000;
const spoolPath = id => path.join(VODS, '.snap-' + String(id).replace(/[^\w]/g, '') + '.tmp');
function vodCollector(api, prog, spool) {
  const byCat = new Map(), seen = new Set(), cats = new Set();
  let n = 0, total = 0, failed = 0, fd = null;
  if (spool) fd = fs.openSync(spool, 'w');
  const run = async () => {
    try {
      ({ total, failed } = await allPages({ name: '', api }, (pg, b) => {
        const page = new Map();
        for (const d of b.list || []) {
          const ls = lineTexts(d); if (!ls.length) continue;
          const cat = str(d.type_name).replace(/[,\n]/g, ' ') || '未分类', name = str(d.vod_name).replace(/[,\n]/g, ' ').trim();
          const sk = cat + '|' + str(d.vod_id);
          if (!name || seen.has(sk)) continue;
          seen.add(sk); cats.add(cat);
          const row = vodRow(name, ls, metaOf(d));
          const into = fd !== null ? page : byCat;
          if (!into.has(cat)) into.set(cat, []);
          into.get(cat).push(row); n++;
        }
        if (fd !== null && page.size) fs.writeSync(fd, catsText(page) + '\n');   // 同一个分类头可以出现多次，读取时自动归到一起
        if (prog) prog.titles = n;
      }, prog));
    } finally { if (fd !== null) { fs.closeSync(fd); fd = null; } }
    if (prog?.cancel) throw new Error('已取消');
    if (!n) throw new Error('这个源里没有可直接播放的片');
  };
  const result = () => {
    const base = { titles: n, cats: cats.size, pages: prog?.done || total, totalPages: total, failedPages: failed, partial: !!prog?.stop && (prog.done < prog.total) };
    if (!spool) return { text: catsText(byCat), ...base };
    if (n > BIG_TITLES) return { big: true, ...base };
    const text = fs.readFileSync(spool, 'utf8'); fs.rmSync(spool, { force: true });
    return { text, ...base };
  };
  return { run, result, file: spool || '' };
}
async function vodText(api, prog) {
  if (LOCAL_VOD.test(api)) return fsp.readFile(path.join(VODS, path.basename(api.slice(6))), 'utf8');
  if (!/^https?:\/\//.test(api)) throw new Error('不是点播源地址');
  const c = vodCollector(api, prog); await c.run(); return c.result();
}
// 聚合源 → one local list: every page of every member, same title (name + year) merged into one row whose lines are all the
// members' lines (each line named after its member); cover / details come from the first member that has them.
function groupCollector(g, prog, spool) {
  const merged = new Map(), report = [];
  const run = async () => {
    await Promise.all(g.memberSites.map(async m => {
      const r = { name: m.name, ok: false, n: 0, err: '' };
      report.push(r);
      try {
        const { failed } = await allPages(m, (pg, b) => {
          for (const d of b.list || []) {
            const it = item(m, d), ls = lineTexts(d).map(l => ({ ...l, name: `${m.name}${l.name && l.name !== m.name ? '·' + l.name : ''}`.replace(/[@|,\n$#]/g, ' ') }));
            if (!ls.length || !it.name) continue;
            const k = dedupKey(it), cat = str(d.type_name).replace(/[,\n]/g, ' ') || '未分类', meta = metaOf(d);
            if (!merged.has(k)) merged.set(k, { name: it.name.replace(/[,\n]/g, ' ').trim(), cat, lines: [], meta: {} });
            const t = merged.get(k);
            t.lines.push(...ls); r.n++;
            for (const f in meta) if (!t.meta[f] && meta[f]) t.meta[f] = meta[f];
          }
          if (prog) prog.titles = merged.size;
        }, prog, g.memberSites.length);
        r.ok = true; if (failed) r.err = `${failed} 页没取到`;
      } catch (e) { r.err = (e.message || '').replace(new RegExp('^' + m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '：'), '').slice(0, 60); }
    }));
    if (prog?.cancel) throw new Error('已取消');
    if (!merged.size) throw new Error('成员里没有取到可直接播放的片' + (report.length ? '（' + report.map(r => `${r.name}：${r.err || '没有内容'}`).join('；') + '）' : ''));
  };
  const result = () => {
    const byCat = new Map();
    for (const t of merged.values()) { if (!byCat.has(t.cat)) byCat.set(t.cat, []); byCat.get(t.cat).push(vodRow(t.name, t.lines, t.meta)); }
    const base = { titles: merged.size, cats: byCat.size, merged: [...merged.values()].filter(t => t.lines.length > 1).length,
      members: report.map(r => ({ name: r.name, ok: r.ok, n: r.n, err: r.err })), partial: !!prog?.stop && prog.done < prog.total };
    if (!spool || merged.size <= BIG_TITLES) return { text: catsText(byCat), ...base };
    const fd = fs.openSync(spool, 'w');
    try { for (const [c, rows] of byCat) for (let i = 0; i < rows.length; i += 2000) fs.writeSync(fd, (i ? '' : `${c},#genre#\n`) + rows.slice(i, i + 2000).join('\n') + '\n\n'); } finally { fs.closeSync(fd); }
    return { big: true, ...base };
  };
  return { run, result, file: spool || '' };
}
async function groupText(g, prog) { const c = groupCollector(g, prog); await c.run(); return c.result(); }
// ---- 拉取任务: 在 leader 进程里跑，页面轮询进度 / 随时「先用已拉到的」/ 关掉页面 (超过 60 秒没人问) 自动取消 ----
const snapJobs = new Map();
function snapMembers(keys) {
  return keys.map(k => config.sites.find(x => x.key === k && x.api && !x.members)).filter(Boolean).filter(m => safety.level === 'all' || !m.adult);
}
rpcHandlers.vodSnap = async ({ op, id, api, keys, withText }) => {
  const j = snapJobs.get(id);
  if (op === 'start') {
    if (snapJobs.size >= 4) return { error: '同时拉取的任务太多了，等一个结束再试' };
    let col;
    const prog = { done: 0, total: 0, titles: 0, tier: PAGE_TIERS.map(() => ({ done: 0, total: 0 })), cancel: false, stop: false };
    if (Array.isArray(keys)) {
      const members = snapMembers(keys);
      if (!members.length) return { error: '这个聚合源的成员都不在已保存的源里（先点「保存」再试），或当前安全级别下不可用' };
      col = groupCollector({ memberSites: members }, prog, spoolPath(id));
    } else {
      if (!/^https?:\/\//.test(str(api))) return { error: '不是点播源地址' };
      col = vodCollector(str(api), prog, spoolPath(id));
    }
    const job = { id, prog, col, state: 'running', error: '', polled: Date.now(), at: Date.now() };
    snapJobs.set(id, job);
    job.timer = setInterval(() => { if (job.state === 'running' && Date.now() - job.polled > 60e3) prog.cancel = true; }, 5000);
    reqCtx.exit(() => col.run()).then(() => { job.state = 'done'; }, e => { job.state = 'error'; job.error = e.message; }).finally(() => {
      clearInterval(job.timer);
      setTimeout(() => { snapJobs.delete(id); if (!job.committed) fs.rm(spoolPath(id), { force: true }, () => {}); }, job.state === 'done' ? 30 * 60e3 : 10e3).unref?.();
    });
    return { id };
  }
  if (!j) return { error: '这个拉取任务已经结束或不存在' };
  j.polled = Date.now();
  if (op === 'stop') { j.prog.stop = true; return { ok: true }; }
  if (op === 'cancel') { j.prog.cancel = true; if (j.state !== 'running' && !j.committed) fs.rm(spoolPath(id), { force: true }, () => {}); return { ok: true }; }
  if (op === 'commit') {
    // 片太多 (BIG_TITLES) 的结果不进编辑器: 临时文件直接变成服务端的本地片单文件
    if (j.state !== 'done') return { error: '还没拉完' };
    const r = (j.result ||= j.col.result());
    if (!r.big) return { error: '这个结果要在编辑器里保存' };
    if (j.committed) return { error: '已经保存过了' };
    const file = crypto.randomBytes(5).toString('hex') + '.txt';
    await fsp.rename(spoolPath(id), path.join(VODS, file));
    j.committed = true;
    vodFileCache.clear();
    broadcastReload();
    return { api: 'local:' + file, titles: r.titles, cats: r.cats };
  }
  const p = j.prog;
  return { state: j.state, error: j.error, done: p.done, total: p.total, titles: p.titles, tier: p.tier, stopping: p.stop && j.state === 'running',
    ...(withText && j.state === 'done' ? (j.result ||= j.col.result()) : {}) };
};
// ---- 上游响应缓存：进程内存 (L1) + 磁盘 (L2，所有 worker 共用) ----
// 服务按 CPU 核数起多个 worker，请求落在哪个是随机的。只有进程内存缓存时，同一个分类在每个 worker 上各要现拉一次上游（1~4 秒），
// 表现就是同一个请求忽快忽慢。落盘后，一个 worker 拉过，其它 worker 直接读文件。过了 TTL 就作废，不给旧数据（新片更新要及时）。
const CMS_DIR = path.join(DATA, 'cms-cache');
fs.mkdirSync(CMS_DIR, { recursive: true });
const cmsFile = key => path.join(CMS_DIR, crypto.createHash('sha1').update(key).digest('hex') + '.json');
async function cmsDiskRead(key) {
  try { const j = JSON.parse(await fsp.readFile(cmsFile(key), 'utf8')); return j && j.body && j.at ? { at: j.at, body: j.body } : null; } catch { return null; }
}
async function cmsDiskWrite(key, e) {
  const f = cmsFile(key), tmp = f + '.' + process.pid + '.tmp';
  try { await fsp.writeFile(tmp, JSON.stringify(e)); await fsp.rename(tmp, f); } catch { fsp.unlink(tmp).catch(() => {}); }
}
if (IS_LEADER) setInterval(async () => {
  try {
    for (const n of await fsp.readdir(CMS_DIR)) {
      const f = path.join(CMS_DIR, n), st = await fsp.stat(f).catch(() => null);
      if (st && Date.now() - st.mtimeMs > TTL + 600e3) await fsp.unlink(f).catch(() => {});
    }
  } catch {}
}, 600e3).unref();
async function cmsGet(site, params, fresh = false, ms = 15000) {
  if (site.local) return localCms(params, '', site.key);
  if (LOCAL_VOD.test(str(site.api))) return fileCms(site.api, params);
  const u = new URL(site.api);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  const key = u.toString();
  if (!fresh) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) return hit.body;
    const d = await cmsDiskRead(key);                  // 别的 worker 刚拉过
    if (d && Date.now() - d.at < TTL) { cache.set(key, d); return d.body; }
  }
  return once('j|' + key, async signal => {
    let body;
    try { body = JSON.parse(await fetchText(key, ms, {}, signal)); } catch (e) { throw new Error(site.name + '：' + (/JSON/.test(e.message) ? '返回的不是 JSON' : e.message)); }
    const e = { at: Date.now(), body };
    cache.set(key, e);
    if (cache.size > 800) cache.delete(cache.keys().next().value);
    if (!fresh) cmsDiskWrite(key, e);                  // 扫库用的 fresh 请求体积大且只用一次，不落盘
    return body;
  });
}

// ---- 清晰度 ----
// Read off text that is already in hand (remarks / 版本 / title / episode names / url) — no extra requests.
// Exact resolution of what is about to play comes later from /api/probe, after the page is already shown.
const Q_RANK = { '抢先': 0, '标清': 1, '720P': 2, 'HD': 2, '超清': 3, '1080P': 4, '蓝光': 4, '4K': 5 };
const Q_RES = /(?<![0-9a-z])(2160|1080|720|576|480|360)[pi]?(?![0-9a-z])/i;
function qualityOf(...texts) {
  const t = texts.map(str).join(' ');
  if (!t.trim()) return '';
  if (/枪版|抢先|抢鲜|(?<![a-z])(hd)?(tc|cam|hdcam|hc)(?![a-z])/i.test(t)) return '抢先';
  if (/(?<![0-9a-z])4k(?![0-9a-z])|uhd|超高清|(?<![0-9a-z])2160/i.test(t)) return '4K';
  const m = Q_RES.exec(t);
  if (m) return { 2160: '4K', 1080: '1080P', 720: '720P' }[m[1]] || '标清';
  if (/蓝光|(?<![a-z])(bd|blu-?ray)(?![a-z])|全高清|fhd/i.test(t)) return '蓝光';
  if (/超清/.test(t)) return '超清';
  if (/(?<![a-z])hd(?![a-z])|高清/i.test(t)) return 'HD';
  if (/标清|(?<![a-z])sd(?![a-z])/i.test(t)) return '标清';
  return '';
}
const bestQuality = list => list.filter(Boolean).sort((a, b) => (Q_RANK[b] ?? -1) - (Q_RANK[a] ?? -1))[0] || '';
// Letterboxed films are wide but short, so judge by width as well as height.
const sizeQuality = (w, h) => (w >= 3000 || h >= 1900) ? '4K' : (w >= 1800 || h >= 1000) ? '1080P' : (w >= 1200 || h >= 700) ? '720P' : (w > 0 || h > 0) ? '标清' : '';

// ---- /api/probe?u=: real resolution of the stream about to play (called after the detail page is up) ----
// HLS master playlists list RESOLUTION per variant; media playlists don't say, so those stay unknown.
// Local files go to the media process (ffmpeg -i). Results are cached for a day; identical probes share one request.
const skipMarks = require('./skipmarks')({ ffmpeg: FFMPEG, ua: UA, file: path.join(DATA, 'skipmarks.json') });
const probeCache = new Map(), probeBusy = new Map();
rpcHandlers.skipmarks = ({ u, n, peek }) => skipMarks(u, n, peek);
rpcHandlers.skipRelease = ({ files }) => skipMarks.release(files || []);   // leader: 停掉在分析这些文件的 ffmpeg   // 只在主进程算 + 写缓存, 多个 worker 不会互相覆盖
let probeRunning = 0; const probeWait = [];
async function probeStream(u) {
  const hit = probeCache.get(u);
  if (hit && Date.now() - hit.at < 86400e3) return hit.v;
  if (probeBusy.has(u)) return probeBusy.get(u);
  const run = (async () => {
    if (probeRunning >= 6) await new Promise(ok => probeWait.push(ok));
    probeRunning++;
    try {
      let v = {};
      if (u.startsWith('/media/')) {
        const id = (/^\/media\/[fh]\/([0-9a-f]+)/.exec(u) || [])[1] || '';
        const f = localIndex().byFile.get(id);
        if (f && localCfg.enabled && localCatOk(localIndex().catById.get(f.item.cat))) v = await rpc('localProbe', { id }, 30000);
      } else if (/^https?:\/\//.test(u) && /\.m3u8(\?|$)/i.test(u)) {
        const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(4000) });
        const text = r.ok ? (await r.text()).slice(0, 262144) : '';
        let w = 0, h = 0;
        for (const m of text.matchAll(/#EXT-X-STREAM-INF:[^\n]*RESOLUTION=(\d+)x(\d+)/gi)) if (+m[2] > h) { w = +m[1]; h = +m[2]; }
        if (h) v = { width: w, height: h };
      }
      const out = { ...v, quality: sizeQuality(v.width || 0, v.height || 0) };
      probeCache.set(u, { at: Date.now(), v: out });
      if (probeCache.size > 800) probeCache.delete(probeCache.keys().next().value);
      return out;
    } catch { return { quality: '' }; } // not cached: try again next time
    finally { probeRunning--; probeWait.shift()?.(); probeBusy.delete(u); }
  })();
  probeBusy.set(u, run);
  return run;
}

// ---- /api/adsegs?u=: 片源自己插进 m3u8 的广告 ----
// 有的源把贴片广告直接拼进播放列表：广告分片和正片分片之间隔着 #EXT-X-DISCONTINUITY。两种形态:
//   A. 广告放在另一个目录 / 域名下 (魔都、樱花、量子等)  B. 广告和正片同目录，但是夹在两大段正片之间的一小块 (非凡、电影天堂等)
// 按 DISCONTINUITY 切块，返回广告块在整段里的 [开始, 结束] 秒。
// 只读播放列表文本，不下载任何媒体。结果缓存 3 小时。
const adCache = new Map(), adBusy = new Map();
// 同一条地址同时来多个请求只读一次播放列表
const adSegments = u => adBusy.get(u) || (p => (adBusy.set(u, p), p.finally(() => adBusy.delete(u))))(adSegmentsRaw(u));
async function adSegmentsRaw(u) {
  if (!/^https?:\/\//i.test(u)) return { ads: [] };
  const hit = adCache.get(u);
  if (hit && Date.now() - hit.at < 3 * 3600e3) return hit.v;
  const sig = AbortSignal.timeout(12000);
  const text = async url => { const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: sig }); if (r.status >= 400) throw new Error('HTTP ' + r.status); return { body: (await r.text()).slice(0, 2e6), url: r.url }; };
  let v = { ads: [] };
  try {
    let { body, url } = await text(u);
    for (let hop = 0; hop < 2 && /#EXT-X-STREAM-INF/.test(body); hop++) {
      const lines = body.split(/\r?\n/).map(l => l.trim()), i = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
      const next = lines.slice(i + 1).find(l => l && !l.startsWith('#'));
      if (!next) break;
      ({ body, url } = await text(new URL(next, url).toString()));
    }
    const blocks = [{ segs: [] }]; let dur = 0, pending = 0;
    const lines = body.split(/\r?\n/).map(l => l.trim());
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l === '#EXT-X-DISCONTINUITY') { if (blocks.at(-1).segs.length) blocks.push({ segs: [] }); continue; }
      const m = /^#EXTINF:([\d.]+)/.exec(l);
      if (m) pending = +m[1];
      else if (pending && l && !l.startsWith('#')) {
        const seg = new URL(l, url); seg.search = ''; seg.hash = '';
        blocks.at(-1).segs.push({ d: pending, dir: seg.origin + seg.pathname.replace(/[^/]*$/, '') }); pending = 0;
      }
    }
    if (blocks.length > 1) {
      const per = new Map(); let total = 0;
      for (const b of blocks) { b.dur = b.segs.reduce((a, s) => a + s.d, 0); total += b.dur; b.dirs = new Set(b.segs.map(s => s.dir)); for (const s of b.segs) per.set(s.dir, (per.get(s.dir) || 0) + s.d); }
      const [main, mainDur] = [...per.entries()].sort((a, b) => b[1] - a[1])[0] || ['', 0];
      if (mainDur >= total * .7) {
        let t = 0; const ads = [];
        // 同目录的广告 (非凡 / 电影天堂 / 量子等): 夹在两大段正片中间的一小块 (≤45 秒, 两边的块都至少 120 秒且是它的 4 倍以上);
        // 每 20 秒一个断点的源块块都短, 邻居不够长, 不会被误判
        const sameDir = i => { const b = blocks[i], nb = [blocks[i - 1], blocks[i + 1]].filter(Boolean); return b.dur <= 45 && nb.length && nb.every(x => x.dur >= Math.max(120, 4 * b.dur)); };
        for (const [i, b] of blocks.entries()) {
          if (b.segs.length && ((b.dur <= 120 && !b.dirs.has(main)) || sameDir(i))) {
            const last = ads.at(-1);
            if (last && Math.abs(last[1] - t) < .5) last[1] = t + b.dur; else ads.push([t, t + b.dur]);
          }
          t += b.dur;
        }
        if (ads.reduce((a, x) => a + x[1] - x[0], 0) <= total * .25) v = { ads: ads.map(x => [Math.round(x[0] * 10) / 10, Math.round(x[1] * 10) / 10]) };
      }
    }
  } catch { return { ads: [], err: 1 }; }   // 取不到: 不缓存，带 err 让客户端过几秒再试
  adCache.set(u, { at: Date.now(), v });
  if (adCache.size > 300) adCache.delete(adCache.keys().next().value);
  return v;
}

// ---- /api/speed?u=: 这条片源的网络通不通、快不快 (播放页「切换源」里每个源一条) ----
// 取播放列表 (m3u8 → 主列表就挑第一条码流) → 下第一个分片的前 256KB，量「首包时间」和「下载速度」；mp4 直链直接读开头 256KB。
// 6 秒内没结果算不通。结果缓存 45 秒，同一地址同时来多个请求只测一次。
const speedCache = new Map(), speedBusy = new Map();
async function speedTest(u) {
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: '地址不对' };
  const t0 = Date.now(), sig = AbortSignal.timeout(6000);
  const get = url => fetch(url, { headers: { 'User-Agent': UA, ...(/\.m3u8(\?|$)/i.test(url) ? {} : { Range: 'bytes=0-262143' }) }, redirect: 'follow', signal: sig });   // 列表整份取 (被 Range 截断会丢行)，媒体只取开头
  try {
    let r = await get(u);
    const first = Date.now() - t0;                                   // 播放列表 / 文件的响应时间
    if (r.status >= 400) { r.body?.cancel().catch(() => {}); return { ok: false, ms: first, error: 'HTTP ' + r.status }; }
    let type = r.headers.get('content-type') || '', isList = /mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(r.url);
    let base = r.url, hops = 0;
    while (isList && hops++ < 3) {
      const text = (await r.text()).slice(0, 524288);
      const lines = text.split(/\r?\n/).map(l => l.trim());
      let next = '';
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) { next = lines.slice(i + 1).find(l => l && !l.startsWith('#')) || ''; break; }
      }
      if (!next) next = lines.find(l => l && !l.startsWith('#')) || '';
      if (!next) return { ok: false, ms: first, error: '列表是空的' };
      const url = new URL(next, base).toString();
      r = await get(url);
      if (r.status >= 400) { r.body?.cancel().catch(() => {}); return { ok: false, ms: first, error: 'HTTP ' + r.status }; }
      base = r.url; type = r.headers.get('content-type') || '';
      isList = /mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(r.url);
    }
    // 读媒体数据：最多 256KB / 最多读到超时
    const t1 = Date.now(); let got = 0, firstByte = 0;
    const rd = r.body?.getReader();
    if (rd) {
      try { while (got < 262144) { const { done, value } = await rd.read(); if (done) break; if (!firstByte) firstByte = Date.now() - t0; got += value.length; } }
      finally { rd.cancel().catch(() => {}); }
    }
    const took = Math.max(1, Date.now() - t1);
    if (!got) return { ok: false, ms: first, error: '没有数据' };
    return { ok: true, ms: firstByte || first, first, kbps: Math.round(got * 8 / took), bytes: got };   // kbps = 千比特/秒
  } catch (e) { return { ok: false, error: e.name === 'TimeoutError' || e.name === 'AbortError' ? '超时' : '连不上' }; }
}
function speedOf(u, fresh) {
  const hit = fresh ? null : speedCache.get(u);
  if (hit && Date.now() - hit.at < 45e3) return Promise.resolve(hit.v);
  if (speedBusy.has(u)) return speedBusy.get(u);
  const p = speedTest(u).then(v => { speedCache.set(u, { at: Date.now(), v }); if (speedCache.size > 300) speedCache.delete(speedCache.keys().next().value); return v; }).finally(() => speedBusy.delete(u));
  speedBusy.set(u, p);
  return p;
}

// 成人判定：本地源看文件夹标记；整站标成人的源全算；混合源按分类名（伦理/写真/无码…）识别。
function adultOf(site, d) {
  if (site.local) return catAdult(localIndex().catById.get(str(d.type_id))) ? 1 : 0;
  if (site.adult) return 1;
  return ADULT.test(str(d.type_name)) ? 1 : 0;
}
// 第一条能直接播放的地址 (第一条线路的第一集): 列表 / 搜索的每张卡片都带着, 点「影片播放」/「新窗口播放」时不用等详情, 直接起播, 详情在后台补全选集。
// 判定条件和 lines() 一致, 所以它一定是详情里 lines[0].episodes[0]。
function firstPlay(site, d) {
  if (site.local) return undefined;
  const froms = str(d.vod_play_from).split('$$$');
  const lns = str(d.vod_play_url).split('$$$');
  for (let i = 0; i < lns.length; i++) {
    if (!lns[i]) continue;
    for (const p of lns[i].split('#')) {
      const [a, b] = p.split('$');
      const url = (b === undefined ? a : b || '').trim();
      if (/^https?:\/\//.test(url) && /\.(m3u8|mp4)(\?|$)/i.test(url)) return { l: froms[i] || `线路${i + 1}`, n: b === undefined ? '播放' : a, u: url };
    }
  }
  return undefined;
}
function item(site, d) {
  const adult = adultOf(site, d);
  const p1 = firstPlay(site, d);
  return { site: site.key, siteName: site.name, id: str(d.vod_id), name: str(d.vod_name), pic: str(d.vod_pic),
    remarks: str(d.vod_remarks), type: str(d.type_name), typeId: str(d.type_id), year: str(d.vod_year), area: str(d.vod_area), time: str(d.vod_time),
    ...(Number(d.vod_size) > 0 ? { bytes: Number(d.vod_size) } : {}),   // 本地媒体才有: 按文件大小排序用
    quality: qualityOf(d.vod_remarks, d.vod_version, d.vod_name), blurb: clean(d.vod_content).slice(0, 300),
    ...(adult ? { adult } : {}), ...(p1 ? { p1 } : {}) };
}
// 成人 titles (flagged source / category / local folder) never leave the server outside 安全级别「全部」.
const itemOk = (site, it) => (safety.level === 'all' || !it.adult) && (!it.type || catAllowed(site, it.type));

function lines(d) {
  const froms = str(d.vod_play_from).split('$$$');
  return str(d.vod_play_url).split('$$$').map((u, i) => ({
    name: froms[i] || `线路${i + 1}`,
    // Only direct streams: "share" pages need a 解析 service and won't play.
    episodes: u.split('#').map(p => {
      const [a, b] = p.split('$');
      const url = (b === undefined ? a : b || '').trim();
      return { name: b === undefined ? '播放' : a, url };
    }).filter(e => (/^https?:\/\//.test(e.url) && /\.(m3u8|mp4)(\?|$)/i.test(e.url)) || e.url.startsWith('/media/')),
  })).filter(l => l.episodes.length).map(l => {
    // Line label ("hd" / "1080" / "蓝光" lines) and the file names are the best hints a source gives.
    const q = bestQuality([qualityOf(l.name), ...l.episodes.slice(0, 3).map(e => qualityOf(e.name, e.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*/, '')))]);
    return q ? { ...l, quality: q } : l;
  });
}

// ---- 聚合源: one entry that fans out to several 点播源 and merges the answers ----
// A member that fails is skipped for a minute, so one dead source never slows the rest down.
const deadUntil = new Map();
const dedupKey = it => it.name.replace(/\s+/g, '') + '|' + (it.year || '');
const catKey = n => str(n).replace(/片$/, '');
const packParts = parts => 'g.' + Buffer.from(JSON.stringify(parts)).toString('base64url');
const unpackParts = id => { try { return JSON.parse(Buffer.from(str(id).slice(2), 'base64url').toString('utf8')); } catch { return []; } };
async function eachMember(group, fn) {
  let ms = group.memberSites.filter(m => (deadUntil.get(m.key) || 0) < Date.now());
  if (!ms.length) ms = group.memberSites;
  const res = await Promise.all(ms.map(m => fn(m).then(v => ({ m, v }), () => { deadUntil.set(m.key, Date.now() + 60e3); return null; })));
  return res.filter(Boolean);
}
async function groupCategories(g) {
  const seen = new Map();
  for (const { v } of await eachMember(g, m => categories(m))) for (const c of v) if (!seen.has(catKey(c.name))) seen.set(catKey(c.name), { id: catKey(c.name), pid: '', name: c.name });
  return [...seen.values()];
}
async function memberList(site, t, pg) {
  // Whitelisted (e.g. 少儿) sites: "latest" comes from their first allowed category.
  if (!t && (site.categories || safety.level === 'kids')) t = (await categories(site))[0]?.id || '';
  const b = await cmsGet(site, { ac: 'detail', t, pg }, false, 8000);
  return { list: (b.list || []).map(d => item(site, d)).filter(it => itemOk(site, it)), page: Number(b.page) || 1, pagecount: Number(b.pagecount) || 1 };
}
async function groupList(g, t, pg) {
  const res = (await eachMember(g, async m => {
    let id = '';
    if (t) { const c = (await categories(m)).find(c => catKey(c.name) === t); if (!c) return null; id = c.id; }
    return memberList(m, id, pg);
  })).filter(r => r.v);
  const merged = new Map();
  const rounds = Math.max(0, ...res.map(r => r.v.list.length));
  for (let i = 0; i < rounds; i++) for (const { m, v } of res) {
    const it = v.list[i]; if (!it) continue;
    const k = dedupKey(it), e = merged.get(k);
    if (e) { e.parts.push([m.key, it.id]); if (!e.pic) e.pic = it.pic; }
    else merged.set(k, { ...it, parts: [[m.key, it.id]] });
  }
  return { list: [...merged.values()].map(({ parts, ...it }) => ({ ...it, ...(g.adult ? { adult: 1 } : {}), typeId: catKey(it.type), site: g.key, siteName: g.name, id: packParts(parts), sources: parts.length })),
    page: Number(pg) || 1, pagecount: Math.max(1, ...res.map(r => r.v.pagecount)) };
}
async function groupDetail(g, id) {
  const parts = unpackParts(id), found = new Map();
  const fetchOne = async (m, vid) => (await cmsGet(m, { ac: 'detail', ids: vid }, false, 8000).catch(() => ({}))).list?.[0];
  await Promise.all(parts.map(async ([k, vid]) => {
    const m = g.memberSites.find(x => x.key === k); if (!m) return;
    const d = await fetchOne(m, vid); if (d) found.set(m.key, { m, d });
  }));
  const first = [...found.values()][0];
  if (!first) return null;
  // Members that were not on the page this title came from: look the title up by name.
  const base = item(first.m, first.d), want = dedupKey(base);
  await Promise.all(g.memberSites.filter(m => !found.has(m.key) && (deadUntil.get(m.key) || 0) < Date.now()).map(async m => {
    const b = await cmsGet(m, { ac: 'detail', wd: base.name }, false, 8000).catch(() => null);
    const d = (b?.list || []).find(d => dedupKey(item(m, d)) === want);
    if (d) found.set(m.key, { m, d });
  }));
  return { first, all: [...found.values()] };
}

async function categoryTree(site) {
  const b = await cmsGet(site, { ac: 'list' });
  return (b.class || []).map(c => ({ id: str(c.type_id), pid: str(c.type_pid), name: str(c.type_name) }));
}
async function categories(site) {
  const all = await categoryTree(site);
  const parents = new Set(all.map(c => c.pid));
  // Top-level categories return empty lists on these sites; only leaves are useful.
  return all.filter(c => !parents.has(c.id) && catAllowed(site, c.name));
}
// 二级分类树 (搜索页按分类筛选): 一级 → 它下面的叶子。叶子没有一级的 (扁平的源) 单独成一组。只含当前安全级别看得到的分类。
async function categoryGroups(site) {
  const all = await categoryTree(site);
  const byId = new Map(all.map(c => [c.id, c])), parents = new Set(all.map(c => c.pid));
  const groups = new Map();
  for (const c of all) {
    if (parents.has(c.id) || !catAllowed(site, c.name)) continue;
    const p = byId.get(c.pid);
    const k = p ? p.id : '';
    if (!groups.has(k)) groups.set(k, { id: p ? p.id : '', name: p ? p.name : '', children: [] });
    groups.get(k).children.push({ id: c.id, name: c.name });
  }
  const out = [...groups.values()];
  const flat = out.filter(g => !g.id).flatMap(g => g.children);
  return [...out.filter(g => g.id), ...(flat.length ? [{ id: '', name: '', children: flat }] : [])];
}

// TVBox configs: single or multi-warehouse `{urls:[…]}`. Keep what a browser can use.
const parseJsonLoose = text => JSON.parse(str(text).replace(/^\uFEFF/, '').replace(/^\s*\/\/.*$/gm, ''));
// Live entries are sometimes wrapped as proxy://do=live&…&ext=<base64 url>.
function unwrapLive(u) {
  u = str(u).trim();
  const ext = /^proxy:\/\/.*[?&]ext=([^&]+)/.exec(u);
  if (ext) { try { const d = Buffer.from(decodeURIComponent(ext[1]), 'base64').toString('utf8'); if (/^https?:\/\//.test(d)) return d; } catch {} }
  return u;
}
async function configFrom(obj, base, depth = 0) {
  const lives = (obj.lives || []).map(l => ({ ...l, url: unwrapLive(l.url) })).filter(l => /^https?:\/\//.test(l.url));
  let found = normalize({ sites: obj.sites, lives });
  if (Array.isArray(obj.urls) && depth === 0) {
    for (const sub of obj.urls.slice(0, 12)) {
      try {
        const f = await importFrom(base ? new URL(sub.url, base).toString() : new URL(sub.url).toString(), 1);
        found = normalize({ sites: [...found.sites, ...f.sites], lives: [...found.lives, ...f.lives] });
      } catch {}
    }
  }
  return found;
}
async function importFrom(url, depth = 0) {
  const text = await fetchText(url);
  let obj;
  try { obj = parseJsonLoose(text); } catch { throw new Error('不是 JSON（可能是加密/图片伪装的配置，浏览器端用不了）'); }
  return configFrom(obj, url, depth);
}

// 0 部内容的点播源（能连上，但一部片都没有）没有导入价值。连不上的不动：可能只是暂时的。
// Returns the sites without the empty ones, and how many were dropped. Category-whitelist and 聚合 entries are kept.
async function dropEmptySites(sites) {
  const todo = sites.filter(s => s.api && !s.members && !s.categories);
  const empty = new Set();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, todo.length) }, async () => {
    while (next < todo.length) {
      const s = todo[next++];
      try {
        const b = await cmsGet({ name: '', api: s.api }, { ac: 'list' }, true, 10000);
        if (!(Number(b.total) > 0) && !(b.list || []).length) empty.add(s);
      } catch {}
    }
  }));
  return { sites: sites.filter(s => !empty.has(s)), dropped: empty.size };
}

// ======================= 自动分类: 成人 / 少儿 / 标准 =======================
// A 点播源 is judged by its category names: when 80 % or more of its (leaf) categories are 色情 words it is 成人, when 80 % or
// more are kids words it is 少儿, otherwise it stays 标准 (no flag). 成人 is checked first.
const CLS_ADULT = /伦理|三级|福利|写真|里番|两性|擦边|成人|情色|色情|激情|无码|有码|性感|午夜|黄色|偷拍|自拍|制服|丝袜|人妻|熟女|乱伦|萝莉|巨乳|口交|中出|强奸|调教|露出|诱惑|情欲|一本道|步兵|骑兵|porn|(^|[^a-z])av([^a-z]|$)/i;
const CLS_KIDS = /少儿|儿童|卡通|动画|动漫|亲子|早教|幼儿|宝宝|绘本|童话|儿歌|益智|启蒙/;
const CLS_RATIO = 0.8;
function classifyNames(names) {
  names = names.map(str).filter(Boolean);
  if (!names.length) return null;
  const adult = names.filter(n => CLS_ADULT.test(n)).length, kids = names.filter(n => CLS_KIDS.test(n)).length, n = names.length;
  return { total: n, adult, kids, kind: adult / n >= CLS_RATIO ? 'adult' : kids / n >= CLS_RATIO ? 'kids' : 'none' };
}
async function classifyApi(api) {
  const b = await cmsGet({ name: '', api }, { ac: 'list' }, true, 10000);
  const all = b.class || [], parents = new Set(all.map(c => str(c.type_pid)));
  const leaves = all.filter(c => !parents.has(str(c.type_id)));
  return classifyNames((leaves.length ? leaves : all).map(c => c.type_name));
}
// Classify many links, 8 at a time. Returns one result (or null: unreachable / no categories) per link.
async function classifyApis(apis) {
  const out = new Array(apis.length).fill(null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, apis.length) }, async () => {
    while (next < apis.length) { const i = next++; try { out[i] = await classifyApi(apis[i]); } catch {} }
  }));
  return out;
}
// New sources arrive without flags: give them one (a source that already carries 少儿 / 成人 is left alone).
async function classifyNew(sites) {
  const todo = sites.filter(s => s.api && !s.members && !s.kids && !s.adult && !s.categories);
  const res = await classifyApis(todo.map(s => s.api));
  const n = { adult: 0, kids: 0 };
  todo.forEach((s, i) => { const k = res[i]?.kind; if (k === 'adult' || k === 'kids') { s[k] = 1; n[k]++; } });
  return n;
}

// One request per source (8 at a time): is it empty / unreachable, and which kind is it. Used before saving so that
// saving itself does no network work. Mutates the entries: ok/info for the row, adult/kids flags, empty/probed markers.
async function probeSites(sites, onProgress = () => {}) {
  const todo = sites.filter(s => s.api && !s.members && s.ok !== false);
  let next = 0, fin = 0;
  await Promise.all(Array.from({ length: Math.min(8, todo.length) }, async () => {
    while (next < todo.length) {
      const s = todo[next++];
      try {
        let b, err;
        for (let k = 0; k < 2 && !b; k++) { try { b = await cmsGet({ name: '', api: s.api }, { ac: 'list' }, true, k ? 14000 : 9000); } catch (e) { err = e; } }   // one retry: a busy scan must not condemn a working source
        if (!b) throw err;
        if (!(Number(b.total) > 0) && !(b.list || []).length) { s.ok = false; s.empty = true; s.info = '0 部内容，不导入'; continue; }
        const all = b.class || [], parents = new Set(all.map(c => str(c.type_pid)));
        const leaves = all.filter(c => !parents.has(str(c.type_id)));
        const k = classifyNames((leaves.length ? leaves : all).map(c => c.type_name))?.kind;
        if (!s.kids && !s.adult && (k === 'adult' || k === 'kids')) s[k] = 1;
        s.ok = true; s.info = (Number(b.total) > 0 ? b.total + '部' : (s.info || '能连上')) + (s.note ? ' · ' + s.note : '');
      } catch (e) { s.ok = false; s.info = '连不上：' + (e.message || '').replace(/^[^：]{0,30}：/, '').slice(0, 40); }
      s.probed = true; onProgress(++fin, todo.length);
    }
  }));
}

// Live sources that came out of a pasted TVBox config were never opened: open them now (8 at a time) so the list says
// reachable / how many channels / empty before anything is saved.
async function probeLives(lives, onProgress = () => {}) {
  const todo = lives.filter(l => l.url && /^https?:\/\//.test(l.url) && l.ok === undefined);
  let next = 0, fin = 0;
  await Promise.all(Array.from({ length: Math.min(8, todo.length) }, async () => {
    while (next < todo.length) {
      const l = todo[next++];
      try {
        const p = await peek(l.url);
        const c = p.stream ? { kind: 'stream' } : classifyText(p.text);
        if (c?.kind === 'list' && c.channels > 0) { l.ok = true; l.info = `${c.channels} 个频道`; }
        else if (c?.kind === 'stream') { l.ok = true; l.info = '直播流'; }
        else { l.ok = false; l.empty = true; l.info = '打开了但没有频道，不导入'; }
      } catch (e) { l.ok = false; l.info = '连不上：' + (e.message || '').replace(/^[^：]{0,30}：/, '').slice(0, 40); }
      l.probed = true; onProgress(++fin, todo.length);
    }
  }));
}

// ======================= clipboard recognition =======================
// Pasted text → 点播 sites / 直播 sources. Each link is fetched and classified by what it actually
// returns (苹果CMS JSON, TVBox config, m3u/txt list, single stream); names come from the text on the
// same line. Results are marked `exists` against the current config so the client can add only new ones.
const VOD_HINT = /provide\/vod|\/api\.php|\/inc\/api|\/at\/(json|xml)|\/(xml|json)\.php/i;
const LIVE_HINT = /\.(m3u8?|txt)(\?|$)/i;
const STREAMISH = /\.(m3u8|flv|ts|mp4|mpd)(\?|$)|^(rtmp|rtsp):/i;

function normApi(u) {
  try {
    const x = new URL(str(u).trim());
    for (const k of ['ac', 'pg', 't', 'wd', 'ids', 'h']) x.searchParams.delete(k);
    x.hash = '';
    return x.toString().replace(/\/+(?=\?|$)/, '');
  } catch { return str(u).trim(); }
}
function normUrl(u) { try { const x = new URL(str(u).trim()); x.hash = ''; return x.toString(); } catch { return str(u).trim(); } }
const hostOf = u => { try { return new URL(u).hostname.replace(/^(www|api|cj|caiji|collect|m3u8)\./, ''); } catch { return str(u).slice(0, 30); } };
const cleanName = t => str(t).replace(/^[\s\d.、)）\-*•#>\[【(（]+/, '').replace(/[\s:：,，\-—|=>【】\[\]()（）]+$/, '').trim().slice(0, 24);
const textKey = t => crypto.createHash('md5').update(str(t).replace(/\r/g, '').trim()).digest('hex');

async function peek(url, max = 2e6) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
  if (!r.ok) { r.body?.cancel().catch(() => {}); throw new Error(`HTTP ${r.status}`); }
  const type = r.headers.get('content-type') || '';
  if (/^(video|audio)\//i.test(type) || (/octet-stream/i.test(type) && STREAMISH.test(url))) { r.body?.cancel().catch(() => {}); return { stream: true, final: r.url }; }
  if (/^image\//i.test(type)) { r.body?.cancel().catch(() => {}); return { text: '', final: r.url }; }
  const chunks = []; let n = 0;
  const reader = r.body.getReader();
  while (n < max) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); n += value.length; }
  reader.cancel().catch(() => {});
  return { text: Buffer.concat(chunks).toString('utf8'), final: r.url };
}

// 苹果CMS also serves the same data as XML (…/xml.php, …/at/xml): the browser client reads JSON, so an XML link is swapped for
// its JSON twin (json.php, at/json, or the plain provide/vod link) — whichever of them really answers with a title list.
const isCmsXml = t => /^\s*(<\?xml[^>]*>\s*)?<rss[\s>]/i.test(t) && /<list[\s>]/i.test(t);
function jsonTwins(url) {
  const out = [];
  try {
    const u = new URL(url);
    const swap = p => { const x = new URL(u); x.pathname = p; return x.toString(); };
    if (/\/xml\.php$/i.test(u.pathname)) out.push(swap(u.pathname.replace(/xml\.php$/i, 'json.php')));
    if (/\/at\/xml\/?$/i.test(u.pathname)) out.push(swap(u.pathname.replace(/\/at\/xml\/?$/i, '/at/json/')), swap(u.pathname.replace(/\/at\/xml\/?$/i, '/')));
    if (/\/provide\/vod\/?$/i.test(u.pathname)) out.push(u.toString());
    if (!out.length) { out.push(swap(u.pathname.replace(/xml(\.\w+)?$/i, 'json$1'))); }
  } catch {}
  return [...new Set(out)].filter(x => x !== url);
}
async function xmlToJson(url, xmlText) {
  const m = /recordcount="(\d+)"/i.exec(xmlText), count = m ? Number(m[1]) : 0;
  for (const cand of jsonTwins(url)) {
    try {
      const p = await peek(cand);
      const c = p.stream ? null : classifyText(p.text);
      if (c?.kind === 'vod') return { api: cand, c };
    } catch {}
  }
  return { api: '', count };
}

function classifyText(text) {
  const t = str(text).trim();
  if (!t) return null;
  if (isCmsXml(t)) return { kind: 'cms-xml' };
  if (/^[{[]/.test(t)) {
    try {
      const o = parseJsonLoose(t);
      if (o && (o.sites || o.urls || o.lives)) return { kind: 'config', obj: o };
      if (o && (Array.isArray(o.class) || Array.isArray(o.list))) return { kind: 'vod', total: Number(o.total) || 0, count: (o.list || []).length };
    } catch {}
  }
  if (/#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE)/.test(t)) return { kind: 'stream' };
  if (/#EXTINF|#genre#/.test(t)) return { kind: 'list', channels: parseLive(t).groups.reduce((n, g) => n + g.channels.length, 0) };
  const rows = t.split(/\r?\n/).filter(l => /^[^,#\s][^,]{0,40},\s*(https?|rtmp|rtsp):\/\//.test(l.trim()));
  if (rows.length >= 2) return { kind: 'list', channels: parseLive(t).groups.reduce((n, g) => n + g.channels.length, 0) || rows.length };
  return null;
}

async function recognize(input, emit = () => {}) {
  const text = str(input).slice(0, 2e6);
  let sites = [], lives = [];
  const unknown = [], repoNotes = [];
  const direct = classifyText(text);
  if (direct?.kind === 'config') {
    // Exported source sets embed edited / local channel lists as {name, text}; keep those as pasted lists.
    const embedded = (Array.isArray(direct.obj.lives) ? direct.obj.lives : []).filter(l => l && typeof l.text === 'string' && l.text.trim());
    const embeddedVod = (Array.isArray(direct.obj.sites) ? direct.obj.sites : []).filter(s => s && typeof s.text === 'string' && s.text.trim());
    const f = await configFrom({ ...direct.obj, sites: (direct.obj.sites || []).filter(s => !(s && typeof s.text === 'string')), lives: (direct.obj.lives || []).filter(l => !(l && l.text)) }, null);
    sites = [...f.sites.map(s => ({ ...s, info: '来自粘贴的配置' })),
      ...embeddedVod.map(s => { const n = parseVodText(s.text).items.length;
        return { name: str(s.name) || '分享的片单', text: s.text.trim() + '\n', ok: n > 0, ...(n ? {} : { empty: true }), info: n ? `${n} 部（含片单文本）` : '片单里没有可播放的片，不导入', ...(Number(s.kids) ? { kids: 1 } : {}), ...(Number(s.adult) ? { adult: 1 } : {}) }; })];
    lives = [...f.lives.map(l => ({ ...l, info: '来自粘贴的配置' })),
      ...embedded.map(l => { const n = parseLive(l.text).groups.reduce((a, g) => a + g.channels.length, 0);
        return { name: str(l.name) || '分享的频道', text: l.text.trim() + '\n', ok: n > 0, ...(n > 0 ? {} : { empty: true }), info: n > 0 ? `${n} 个频道（含频道列表）` : '0 个频道，不导入' }; })];
  } else if (direct?.kind === 'list') {
    lives.push({ name: `剪贴板频道 ${direct.channels}台`, text: text.trim() + '\n', ok: direct.channels > 0, ...(direct.channels > 0 ? {} : { empty: true }), info: direct.channels > 0 ? `${direct.channels} 个频道` : '0 个频道，不导入' });
  } else {
    const found = new Map();
    for (const line of text.split(/\r?\n/)) {
      const re = /(?:https?|rtmp|rtsp):\/\/[^\s"'<>，。；、）)】\]]+/g;
      let m, last = 0;
      while ((m = re.exec(line))) {
        const url = m[0].replace(/[.,;:!?'"]+$/, '');
        const name = cleanName(line.slice(last, m.index));
        last = m.index + m[0].length;
        if (!found.has(normUrl(url))) found.set(normUrl(url), { url, name });
      }
    }
    const entries = [...found.values()].slice(0, 30);
    // Repository links (GitHub / Gitee / GitLab / Codeberg): walk the repo instead of fetching the page.
    const repoJobs = [];
    for (const e of entries) { const rp = parseRepoUrl(e.url); if (rp) { e.repo = rp; repoJobs.push(e); } }
    const repoIsFile = e => e.repo?.mode === 'file';
    for (const e of repoJobs.filter(e => !repoIsFile(e))) {
      try { const r = await recognizeRepo(e.repo, e.url, emit); sites.push(...r.sites); lives.push(...r.lives); r.unknown.forEach(u => unknown.push(u)); repoNotes.push(...r.notes); }
      catch (err) { repoNotes.push(`${hostOf(e.url)}：${err.message}`); lives.push({ name: e.repo.repo, url: e.url, ok: false, info: err.message }); }
    }
    const results = await Promise.all(entries.filter(e => !e.repo || repoIsFile(e)).map(async e => {
      const host = hostOf(e.url);
      let p = null, c = null;
      if (/^https?:/i.test(e.url)) {
        try { p = await peek(e.url); c = p.stream ? { kind: 'stream' } : classifyText(p.text); } catch (err) { p = { error: err.message }; }
      } else c = { kind: 'stream' };
      const why = p?.error ? '不通：' + p.error : '';
      if (c?.kind === 'cms-xml') {
        const x = await xmlToJson(e.url, p.text);
        if (!x.api) return { sites: [{ name: e.name || host, api: normApi(e.url), ok: false, info: `这是 XML 接口（${x.count} 条），没找到对应的 JSON 接口，浏览器版用不了` }] };
        c = x.c; e.url = x.api; p = { ...p, note: '已换成 JSON 接口' };
      }
      if (c?.kind === 'vod') return c.total > 0 || c.count > 0 ? { sites: [{ name: e.name || host, api: normApi(e.url), ok: true, info: `${c.total || c.count}部`, ...(p?.note ? { note: p.note } : {}) }] } : { sites: [{ name: e.name || host, api: normApi(e.url), ok: false, empty: true, info: '0 部内容，不导入' }] };
      if (c?.kind === 'config') {
        const f = await configFrom(c.obj, p.final || e.url);
        const info = `来自配置 ${e.name || host}`;
        return { sites: f.sites.map(s => ({ ...s, info })), lives: f.lives.map(l => ({ ...l, info })) };
      }
      if (c?.kind === 'list') return { lives: [c.channels > 0 ? { name: e.name || host, url: e.url, ok: true, info: `${c.channels} 个频道` } : { name: e.name || host, url: e.url, ok: false, empty: true, info: '0 个频道，不导入' }] };
      if (c?.kind === 'stream') return { single: { ...e, ok: true } };
      if (VOD_HINT.test(e.url)) return { sites: [{ name: e.name || host, api: normApi(e.url), ok: false, info: why || '返回的不是苹果CMS JSON' }] };
      if (STREAMISH.test(e.url) && !/\.txt|\.m3u(\?|$)/i.test(e.url)) return { single: { ...e, ok: false, info: why } };
      if (LIVE_HINT.test(e.url)) return { lives: [{ name: e.name || host, url: e.url, ok: false, ...(why ? {} : { empty: true }), info: why || '0 个频道，不导入' }] };   // opened fine but nothing in it: not importable
      return { unknown: e.url };
    }));
    const singles = [];
    for (const r of results) {
      if (r.sites) sites.push(...r.sites);
      if (r.lives) lives.push(...r.lives);
      if (r.single) singles.push(r.single);
      if (r.unknown) unknown.push(r.unknown);
    }
    if (singles.length) {
      const body = singles.map(s => `#EXTINF:-1 group-title="剪贴板",${s.name || hostOf(s.url)}\n${s.url}`).join('\n');
      const alive = singles.filter(s => s.ok).length;
      lives.push({ name: singles.length === 1 ? (singles[0].name || '剪贴板直播') : `剪贴板频道 ${singles.length}台`,
        text: '#EXTM3U\n' + body + '\n', ok: alive > 0, info: `${singles.length} 条直播流，${alive} 条能连上` });
    }
  }

  // De-duplicate inside the paste, then against what is configured.
  const haveApi = new Set(config.sites.filter(s => !s.categories).map(s => normApi(s.api)));
  const haveUrl = new Set(config.lives.flatMap(l => [normUrl(l.url), l.from ? normUrl(l.from) : '']).filter(Boolean));
  const haveText = new Set();
  for (const f of await fsp.readdir(LIVES).catch(() => [])) {
    if (config.lives.some(l => l.url === 'local:' + f)) haveText.add(textKey(await fsp.readFile(path.join(LIVES, f), 'utf8').catch(() => '')));
  }
  const haveVodText = new Set();
  for (const s of config.sites) if (LOCAL_VOD.test(str(s.api))) haveVodText.add(textKey(await fsp.readFile(path.join(VODS, path.basename(s.api.slice(6))), 'utf8').catch(() => '')));
  const seenS = new Set(), seenL = new Set();
  // Same link under different names or category whitelists (every repo file has its own copy of the popular ones) is one source:
  // keep the first, and prefer the plain entry over a whitelisted one.
  const plainApi = new Set(sites.filter(s => s.api && !s.categories && !s.members).map(s => normApi(s.api)));
  sites = sites.filter(s => {
    if (s.categories && !s.members && plainApi.has(normApi(s.api))) return false;   // the plain copy already covers it
    const k = s.text ? 't|' + textKey(s.text) : s.members ? 'g|' + s.name + '|' + s.members.join(',') : normApi(s.api);
    return !seenS.has(k) && seenS.add(k);
  })
    .map(s => s.text ? { ...s, exists: haveVodText.has(textKey(s.text)) } : s.members ? { ...s, exists: config.sites.some(g => g.members && g.name === s.name) } : { ...s, api: normApi(s.api), exists: !s.categories && haveApi.has(normApi(s.api)) });
  lives = lives.filter(l => { const k = l.text ? textKey(l.text) : normUrl(l.url); return !seenL.has(k) && seenL.add(k); })
    .map(l => ({ ...l, exists: l.text ? haveText.has(textKey(l.text)) : haveUrl.has(normUrl(l.url)) }));
  const nS = sites.filter(s => !s.exists).length, nL = lives.filter(l => !l.exists).length;
  if (nS + nL > 6) emit({ t: 'progress', msg: `去重完成：新点播源 ${nS}、新直播源 ${nL}（已存在的自动跳过），正在检测是否连得通、有没有内容…`, phase: 'probe' });
  await Promise.all([probeSites(sites.filter(s => !s.exists), (d, n) => emit({ t: 'progress', msg: `检测点播源 ${d}/${n}`, phase: 'probe', done: d, total: n })), probeLives(lives.filter(l => !l.exists), (d, n) => emit({ t: 'progress', msg: `检测直播源 ${d}/${n}`, phase: 'probe', done: d, total: n }))]);
  return { sites, lives, unknown, notes: repoNotes };
}

// ======================= code hosting repos =======================
// A pasted link to a repository (GitHub / Gitee / GitLab / Codeberg…, a branch, tag or commit, a sub-folder or a single file) is
// walked: every text-like file that could be a source set is fetched, classified by what it really contains (never by folder
// layout), de-duplicated and probed like any other pasted link. Progress is streamed to the client (NDJSON).
const GH_TOKEN = () => process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const GITEE_TOKEN = () => process.env.GITEE_TOKEN || '';
const GITLAB_TOKEN = () => process.env.GITLAB_TOKEN || '';
const REPO_HOSTS = {
  'github.com': 'github', 'www.github.com': 'github',
  'gitee.com': 'gitee', 'www.gitee.com': 'gitee',
  'gitlab.com': 'gitlab', 'www.gitlab.com': 'gitlab',
  'codeberg.org': 'forgejo', 'www.codeberg.org': 'forgejo',
};
const SKIP_DIR = /(^|\/)(\.git|\.github|node_modules|jar|jars|js|css|img|image|images|icons?|pic|pics|logo|logos|fonts?|assets|apk|so|dex|lib|libs|__MACOSX)(\/|$)/i;
const SKIP_EXT = /\.(jar|apk|zip|rar|7z|gz|tgz|bz2|xz|png|jpe?g|gif|webp|bmp|ico|svg|woff2?|ttf|otf|eot|mp4|mkv|avi|mov|flv|ts|mp3|aac|flac|wav|exe|dll|so|dex|bin|dat|db|pdf|docx?|xlsx?|pptx?|js|css|html?|md|py|java|kt|sh|bat|lock|map|yml|yaml|toml|ini|cfg|gitignore|gitattributes|license|sql|csv)$/i;
const TEXT_EXT = /\.(json|txt|m3u8?|xml|list|conf|text|php)$/i;
const MAX_REPO_FILE = 3e6;     // bigger than this is not a source list
const MAX_REPO_FILES = 400;    // files actually fetched per repository
const rawHeaders = host => { const h = { 'User-Agent': UA }; return h; };

// Which repo + ref + path does this URL point at? Branch names may contain "/", so the ref is resolved against the repo.
function parseRepoUrl(u) {
  let x; try { x = new URL(u); } catch { return null; }
  const host = x.hostname.toLowerCase(), segs = x.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (host === 'raw.githubusercontent.com' && segs.length >= 4)
    return { kind: 'github', host: 'github.com', owner: segs[0], repo: segs[1], rest: segs.slice(2), mode: 'file' };
  const kind = REPO_HOSTS[host]; if (!kind || segs.length < 2) return null;
  const owner = segs[0], repo = segs[1].replace(/\.git$/, '');
  if (/^(topics|orgs|settings|marketplace|explore|search|about|features|pricing|enterprise|login|sponsors|collections|trending|events|notifications|new)$/i.test(owner)) return null;
  const base = { kind, host: host.replace(/^www\./, ''), owner, repo };
  const tail = segs.slice(2);
  if (kind === 'gitlab') {                       // gitlab: …/-/tree|blob|raw/<ref>/<path>, projects may sit in sub-groups
    const dash = segs.indexOf('-');
    if (dash >= 2) { const project = segs.slice(0, dash); return { ...base, owner: project.slice(0, -1).join('/'), repo: project[project.length - 1], ...refPart(segs.slice(dash + 1)) }; }
    return { ...base, rest: [], mode: 'repo' };
  }
  return { ...base, ...refPart(tail) };
}
function refPart(t) {
  const m = /^(tree|blob|raw|src|-|commits?)$/.exec(t[0] || '');
  if (!t.length) return { rest: [], mode: 'repo' };
  if (t[0] === 'tree' || (t[0] === 'src' && ['branch', 'tag', 'commit'].includes(t[1]))) {
    const skip = t[0] === 'src' ? 2 : 1; return { rest: t.slice(skip), mode: 'tree' };
  }
  if (t[0] === 'blob' || t[0] === 'raw') return { rest: t.slice(1), mode: 'file' };
  if (t[0] === 'releases' || t[0] === 'issues' || t[0] === 'pulls' || t[0] === 'wiki') return { rest: [], mode: 'repo' };
  return { rest: [], mode: 'repo' };
}

async function jget(url, headers = {}, ms = 15000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(ms) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, json: j, text, headers: r.headers };
}
function apiBase(repo) {
  const e = encodeURIComponent;
  if (repo.kind === 'github') return { tree: ref => `https://api.github.com/repos/${e(repo.owner)}/${e(repo.repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    info: `https://api.github.com/repos/${e(repo.owner)}/${e(repo.repo)}`, commit: ref => `https://api.github.com/repos/${e(repo.owner)}/${e(repo.repo)}/commits/${encodeURIComponent(ref)}`,
    headers: GH_TOKEN() ? { Authorization: 'Bearer ' + GH_TOKEN(), 'X-GitHub-Api-Version': '2022-11-28' } : {} };
  if (repo.kind === 'gitee') return { tree: ref => `https://gitee.com/api/v5/repos/${e(repo.owner)}/${e(repo.repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1${GITEE_TOKEN() ? '&access_token=' + GITEE_TOKEN() : ''}`,
    info: `https://gitee.com/api/v5/repos/${e(repo.owner)}/${e(repo.repo)}${GITEE_TOKEN() ? '?access_token=' + GITEE_TOKEN() : ''}`, headers: {} };
  if (repo.kind === 'forgejo') return { tree: ref => `https://${repo.host}/api/v1/repos/${e(repo.owner)}/${e(repo.repo)}/git/trees/${encodeURIComponent(ref)}?recursive=true&per_page=10000`,
    info: `https://${repo.host}/api/v1/repos/${e(repo.owner)}/${e(repo.repo)}`, headers: {} };
  const pid = encodeURIComponent(repo.owner + '/' + repo.repo);
  return { info: `https://gitlab.com/api/v4/projects/${pid}`, treeGl: (ref, page) => `https://gitlab.com/api/v4/projects/${pid}/repository/tree?ref=${encodeURIComponent(ref)}&recursive=true&per_page=100&page=${page}`,
    headers: GITLAB_TOKEN() ? { 'PRIVATE-TOKEN': GITLAB_TOKEN() } : {} };
}
function rawUrl(repo, ref, p) {
  const path_ = p.split('/').map(encodeURIComponent).join('/'), o = encodeURIComponent(repo.owner), r = encodeURIComponent(repo.repo);
  if (repo.kind === 'github') return `https://raw.githubusercontent.com/${o}/${r}/${encodeURIComponent(ref)}/${path_}`;
  if (repo.kind === 'gitee') return `https://gitee.com/${o}/${r}/raw/${encodeURIComponent(ref)}/${path_}`;
  if (repo.kind === 'forgejo') return `https://${repo.host}/${o}/${r}/raw/branch/${encodeURIComponent(ref)}/${path_}`;
  return `https://gitlab.com/${repo.owner.split('/').map(encodeURIComponent).join('/')}/${r}/-/raw/${encodeURIComponent(ref)}/${path_}`;
}

// Walk the tree through the host's API. Returns { files: [{path,size}], ref, note }.
async function listRepoApi(repo, ref, say) {
  const A = apiBase(repo);
  if (repo.kind === 'gitlab') {
    const files = [];
    for (let page = 1; page <= 40; page++) {
      const r = await jget(A.treeGl(ref, page), A.headers);
      if (r.status === 404) throw Object.assign(new Error('NOREF'), { code: 404 });
      if (r.status >= 400 || !Array.isArray(r.json)) throw new Error(`GitLab 接口 HTTP ${r.status}`);
      for (const x of r.json) if (x.type === 'blob') files.push({ path: x.path, size: 0 });
      say(`正在读取目录… 已发现 ${files.length} 个文件`);
      if (r.json.length < 100) break;
    }
    return { files, ref };
  }
  const r = await jget(A.tree(ref), A.headers);
  if (r.status === 404 || r.status === 422) throw Object.assign(new Error('NOREF'), { code: 404 });
  if (r.status === 403 || r.status === 429) throw Object.assign(new Error('RATE'), { code: 403, reset: r.headers.get('x-ratelimit-reset') });
  if (r.status >= 400 || !r.json) throw new Error(`HTTP ${r.status}`);
  const tree = Array.isArray(r.json.tree) ? r.json.tree : [];
  return { files: tree.filter(x => x.type === 'blob').map(x => ({ path: x.path, size: Number(x.size) || 0 })), ref, truncated: !!r.json.truncated };
}
// GitHub without (or beyond) API quota: the folder pages carry their listing as embedded JSON; read them folder by folder.
async function listGithubHtml(repo, ref, startDir, say) {
  const files = [], queue = [startDir], seen = new Set();
  let dirs = 0;
  while (queue.length && dirs < 200) {
    const dir = queue.shift(); if (seen.has(dir)) continue; seen.add(dir); dirs++;
    const url = `https://github.com/${repo.owner}/${repo.repo}/tree/${ref.split('/').map(encodeURIComponent).join('/')}${dir ? '/' + dir.split('/').map(encodeURIComponent).join('/') : ''}`;
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) { if (dirs === 1) throw Object.assign(new Error('NOREF'), { code: 404 }); continue; }
    const html = await r.text();
    const m = /<script type="application\/json" data-target="react-app\.embeddedData">([\s\S]*?)<\/script>/.exec(html);
    let items = null;
    if (m) { try { const walk = o => { if (o && typeof o === 'object') { if (o.tree && Array.isArray(o.tree.items)) return o.tree.items; for (const v of Object.values(o)) { const f = walk(v); if (f) return f; } } return null; }; items = walk(JSON.parse(m[1])); } catch {} }
    if (!items) { if (dirs === 1) throw new Error('网页结构变了，读不到目录'); continue; }
    for (const it of items) { if (it.contentType === 'directory') { if (!SKIP_DIR.test(it.path + '/')) queue.push(it.path); } else files.push({ path: it.path, size: 0 }); }
    say(`正在读取目录（网页方式）… 已读 ${dirs} 个文件夹，发现 ${files.length} 个文件`);
  }
  return { files, ref, note: '没有 API 额度，改用网页方式读目录（较慢，也读不到文件大小）' };
}

// Split "ref/and/path" into a real ref + path: try the longest ref candidate that exists.
async function resolveRef(repo, say) {
  const A = apiBase(repo), segs = repo.rest || [];
  let def = '';
  const info = await jget(A.info, A.headers).catch(() => null);
  if (info?.status === 404 && repo.mode !== 'repo') throw new Error('仓库不存在或是私有仓库');
  if (info?.json) def = info.json.default_branch || info.json.defaultBranch || '';
  if (repo.mode === 'repo' || !segs.length) return { ref: def || 'HEAD', path: '', def, info: info?.json || null };
  // Candidates from longest to shortest ref; the first that the host recognises wins.
  for (let n = Math.min(segs.length, 6); n >= 1; n--) {
    const ref = segs.slice(0, n).join('/'), p = segs.slice(n).join('/');
    if (repo.kind === 'github' && info?.json) {
      const c = await jget(A.commit(ref), A.headers).catch(() => null);
      if (c?.status === 200) return { ref, path: p, def, info: info.json };
      if (c?.status === 403 || c?.status === 429) break;   // no quota: fall back to the first guess below
    } else if (repo.kind === 'gitlab') {
      const c = await jget(`https://gitlab.com/api/v4/projects/${encodeURIComponent(repo.owner + '/' + repo.repo)}/repository/commits/${encodeURIComponent(ref)}`, A.headers).catch(() => null);
      if (c?.status === 200) return { ref, path: p, def, info: info?.json || null };
    } else if (repo.kind === 'gitee') {
      const c = await jget(`https://gitee.com/api/v5/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/commits/${encodeURIComponent(ref)}${GITEE_TOKEN() ? '?access_token=' + GITEE_TOKEN() : ''}`).catch(() => null);
      if (c?.status === 200) return { ref, path: p, def, info: info?.json || null };
    } else {
      const c = await jget(`https://${repo.host}/api/v1/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/git/commits/${encodeURIComponent(ref)}`).catch(() => null);
      if (c?.status === 200) return { ref, path: p, def, info: info?.json || null };
    }
  }
  // Could not verify (rate limited, offline API): assume the common shape ref = first segment (folder or file after it).
  return { ref: segs[0], path: segs.slice(1).join('/'), def, info: info?.json || null, guessed: true };
}

// Is this file worth fetching? Folder layout is not a criterion; names and sizes only rule out the obviously useless.
function repoCandidate(f, under) {
  const p = f.path;
  if (under && !(p === under || p.startsWith(under + '/'))) return false;
  if (SKIP_DIR.test(p + '/') && !/\.(json|txt|m3u8?)$/i.test(p)) return false;
  if (/(^|\/)(package(-lock)?\.json|tsconfig.*\.json|composer\.json|\.eslintrc.*|manifest\.json|config\.json\.example)$/i.test(p)) return false;
  if (f.size && f.size > MAX_REPO_FILE) return false;
  const base = p.split('/').pop();
  if (TEXT_EXT.test(base)) return true;
  if (SKIP_EXT.test(base)) return false;
  return !/\./.test(base);          // extension-less files (TVBox people often name them "tv", "live", "bk") are worth a look
}
const repoPri = p => /(^|\/)(tv|live|vod|box|tvbox|config|source|sources|api|json|m3u8?|iptv|zb|bk|dianbo|zhibo)[^/]*$/i.test(p) ? 0 : /\.(json|m3u8?|txt)$/i.test(p) ? 1 : 2;

// ---- classify one fetched file's content ----
async function classifyRepoFile(rel, url, text) {
  const t = str(text).trim();
  if (!t || t.length < 12) return { skip: '空文件' };
  if (/^<!doctype html|^<html/i.test(t)) return { skip: '网页' };
  const c = classifyText(t);
  const name = rel.split('/').pop().replace(/\.[^.]+$/, '');
  if (!c) return { skip: '不是源列表' };
  if (c.kind === 'cms-xml') return { skip: 'XML 接口，不是文件' };
  return { c, name, url, text: t };
}

async function recognizeRepo(repo, url, emit) {
  const say = (msg, extra = {}) => emit({ t: 'progress', msg, ...extra });
  const out = { sites: [], lives: [], unknown: [], notes: [] };
  const where = `${repo.host}/${repo.owner}/${repo.repo}`;
  say(`识别为 ${repo.kind === 'github' ? 'GitHub' : repo.kind === 'gitee' ? 'Gitee' : repo.kind === 'gitlab' ? 'GitLab' : 'Codeberg'} 仓库：${where}`, { phase: 'repo' });
  const R = await resolveRef(repo, say);
  let ref = R.ref, under = R.path;
  if (repo.mode === 'file' && under) { /* single file inside a repo */ }
  say(`分支/版本：${ref}${under ? '，范围：' + under : ''}${R.guessed ? '（无法核对，按常见写法猜测）' : ''}`, { phase: 'ref' });

  let files = [], note = '';
  if (repo.mode === 'file') files = [{ path: under, size: 0 }];
  else {
    try { ({ files, note } = await listRepoApi(repo, ref, say)); }
    catch (e) {
      if (e.code === 404 && R.def && ref !== R.def && R.guessed) { ref = R.def; say(`找不到 ${R.ref}，改用默认分支 ${ref}`); ({ files, note } = await listRepoApi(repo, ref, say).catch(() => ({ files: [] }))); }
      else if ((e.code === 403 || e.message === 'RATE') && repo.kind === 'github') {
        out.notes.push('GitHub API 额度用完' + (GH_TOKEN() ? '（已带 token）' : '：设置环境变量 GITHUB_TOKEN 可提升到每小时 5000 次') + '，改用网页方式读目录');
        say('GitHub API 被限流，改用网页方式读目录（较慢）…');
        ({ files, note } = await listGithubHtml(repo, ref, under, say).catch(err => { throw new Error('读不到目录：' + err.message); }));
      } else throw new Error(e.code === 404 ? `找不到 ${ref}（分支、标签或提交不存在，或者是私有仓库）` : '读取目录失败：' + e.message);
    }
    if (note) out.notes.push(note);
  }
  const totalFiles = files.length;
  let cand = files.filter(f => repoCandidate(f, repo.mode === 'file' ? '' : under)).sort((a, b) => repoPri(a.path) - repoPri(b.path) || a.path.localeCompare(b.path));
  let capped = 0;
  if (cand.length > MAX_REPO_FILES) { capped = cand.length - MAX_REPO_FILES; cand = cand.slice(0, MAX_REPO_FILES); }
  say(`目录共 ${totalFiles} 个文件，其中 ${cand.length} 个可能是源列表${capped ? `（再多 ${capped} 个已略过）` : ''}，开始逐个读取检查…`, { phase: 'files', total: cand.length });
  if (!cand.length) { out.notes.push('这个仓库（或所选目录）里没有 json / txt / m3u 之类的文件'); return out; }

  // fetch + classify, 6 at a time
  const parts = [];
  let next = 0, done = 0, bad = 0, lastSay = 0;
  const skipped = { 网页: 0, 空文件: 0, 不是源列表: 0, 读取失败: 0 };
  await Promise.all(Array.from({ length: Math.min(6, cand.length) }, async () => {
    while (next < cand.length) {
      const f = cand[next++], u = rawUrl(repo, ref, f.path);
      try {
        const r = await fetch(u, { headers: rawHeaders(), redirect: 'follow', signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const len = Number(r.headers.get('content-length')) || 0;
        if (len > MAX_REPO_FILE) { r.body?.cancel().catch(() => {}); skipped.不是源列表++; }
        else {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length <= MAX_REPO_FILE && !buf.subarray(0, 2048).includes(0)) {
            const k = await classifyRepoFile(f.path, u, buf.toString('utf8'));
            if (k.skip) skipped[k.skip] = (skipped[k.skip] || 0) + 1; else parts.push({ ...k, path: f.path });
          } else skipped.不是源列表++;
        }
      } catch { skipped.读取失败++; bad++; }
      done++;
      if (Date.now() - lastSay > 400 || done === cand.length) { lastSay = Date.now(); say(`读取检查 ${done}/${cand.length} · 已识别 ${parts.length} 个源文件${bad ? ` · 失败 ${bad}` : ''}`, { phase: 'scan', done, total: cand.length, found: parts.length }); }
    }
  }));
  const sk = Object.entries(skipped).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join('、');
  say(`读取完成：${parts.length} 个文件含源${sk ? `（略过：${sk}）` : ''}，正在整理…`, { phase: 'parse' });

  // turn each recognised file into sites / lives, exactly like a pasted link
  let expand = 0;
  for (const part of parts) {
    const { c, name, url: u, text, path: rel } = part;
    const label = rel.replace(/\.[^.]+$/, '');
    if (c.kind === 'config') {
      const embedded = (Array.isArray(c.obj.lives) ? c.obj.lives : []).filter(l => l && typeof l.text === 'string' && l.text.trim());
      let f; try { f = await configFrom({ ...c.obj, sites: (c.obj.sites || []).filter(s => !(s && typeof s.text === 'string')), lives: (c.obj.lives || []).filter(l => !(l && l.text)) }, u); } catch { f = { sites: [], lives: [] }; }
      const info = `来自 ${rel}`;
      out.sites.push(...f.sites.map(s => ({ ...s, info })));
      out.lives.push(...f.lives.map(l => ({ ...l, info })));
      for (const l of embedded) { const n = parseLive(l.text).groups.reduce((a, g) => a + g.channels.length, 0); out.lives.push({ name: str(l.name) || label, text: l.text.trim() + '\n', ok: n > 0, ...(n ? {} : { empty: true }), info: n ? `${n} 个频道（${rel}）` : '0 个频道，不导入' }); }
      expand++;
    } else if (c.kind === 'list') {
      // A channel list file: keep it as a link to the file itself, so it stays in step with the repo.
      out.lives.push(c.channels > 0 ? { name: label, url: u, ok: true, info: `${c.channels} 个频道 · ${rel}` } : { name: label, url: u, ok: false, empty: true, info: `0 个频道，不导入 · ${rel}` });
    } else if (c.kind === 'vod') {
      // a CMS API response saved as a file is not a live API: ignore, but a file that just holds a link is handled by the generic path
      out.unknown.push(u);
    }
  }
  out.notes.push(`扫描了 ${cand.length} 个文件，${parts.length} 个含源`);
  say(`整理完成：点播源 ${out.sites.length}、直播源 ${out.lives.length}（还要去重和检测可用性）…`, { phase: 'merge' });
  return out;
}

// ======================= people =======================
// 苹果CMS has no actor filter, but some sites' `wd` also matches vod_actor / vod_director. Search every
// visible site (two pages), keep titles whose credits really contain the name, one per title+year.
const NO_PERSON = /^(暂无|未知|内详|无|不详|佚名|其他|n\/?a|none|unknown|-+)$/i;
const splitPeople = v => str(v).split(/[,，、/|;；]+|\s{2,}/).map(x => x.trim()).filter(x => x && !NO_PERSON.test(x));
async function person(name, role, sites, want = new Set()) {
  const field = role === 'director' ? 'vod_director' : 'vod_actor';
  // want: 只要这些分类 (分类 id, 单个源时才有)。选得不多就让源按分类查 (命中更全), 查回来再按分类 id 过滤一遍。
  const ts = want.size && want.size <= 3 ? [...want] : [''];
  const pages = await Promise.all(sites.flatMap(s => ts.flatMap(t => [1, 2].map(pg => cmsGet(s, { ac: 'detail', wd: name, pg: String(pg), ...(t ? { t } : {}) }, false, 8000)
    .then(b => (b.list || []).map(d => ({ s, d })), () => [])))));
  const seen = new Set(), out = [];
  for (const { s, d } of pages.flat()) {
    if (!splitPeople(d[field]).some(p => p === name)) continue;
    if (/解说|预告/.test(str(d.vod_name)) || /解说|预告/.test(str(d.type_name))) continue;
    const it = item(s, d);
    if (!itemOk(s, it) || (want.size && !want.has(it.typeId))) continue;
    const k = s.key + '|' + it.name.replace(/\s+/g, '') + '|' + it.year;   // one per source: the client merges same-title ones (or not)
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
}

// ======================= images =======================
// 豆瓣's image CDN answers 418 without a douban Referer, which browsers won't send cross-site. Relay those
// (and only those), cached on disk for a week.
const IMGS = path.join(DATA, 'img');
fs.mkdirSync(IMGS, { recursive: true });
async function imageProxy(target, res) {
  let u;
  try { u = new URL(target); } catch { return send(res, 400, 'bad url', 'text/plain'); }
  const isDouban = /(^|\.)doubanio\.com$/.test(u.hostname);
  const isJav = /(^|\.)(jdbstatic|javdb)\.com$/.test(u.hostname);
  if (!isDouban && !isJav) return send(res, 403, 'host not allowed', 'text/plain');
  const file = path.join(IMGS, crypto.createHash('md5').update(u.toString()).digest('hex'));
  const st = await fsp.stat(file).catch(() => null);
  const head = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800, immutable' };
  if (st && Date.now() - st.mtimeMs < 7 * 86400e3) { res.writeHead(200, { ...head, 'Content-Length': st.size }); return fs.createReadStream(file).pipe(res); }
  const buf = await once('img|' + file, async signal => {
    const r = await fetch(u, { headers: { 'User-Agent': DB_UA_IMG, Referer: isDouban ? 'https://movie.douban.com/' : JAVDB_URL + '/' }, signal: AbortSignal.any([AbortSignal.timeout(15000), signal]) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const b = Buffer.from(await r.arrayBuffer());
    await fsp.writeFile(file + '.' + process.pid, b);
    await fsp.rename(file + '.' + process.pid, file);
    return b;
  });
  res.writeHead(200, { ...head, 'Content-Length': buf.length });
  res.end(buf);
}
const DB_UA_IMG = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

// ======================= 豆瓣 =======================
const DB_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const DB_FILE = path.join(DATA, 'douban.json');
const dbRatings = readJson(DB_FILE, {}); // "name|year" -> {id, rate, at}
let dbDirty = false;
if (IS_LEADER) setInterval(() => { if (dbDirty) { dbDirty = false; writeJson(DB_FILE, dbRatings); } }, 10000).unref();
rpcHandlers.dbRating = ({ name, year }) => doubanRating(name, year);
rpcHandlers.dbHot = ({ type }) => doubanHot(type);
const dbMem = new Map();
let dbChain = Promise.resolve();
// Serialize requests to 豆瓣 with a small gap so we don't get rate-limited.
function dbJson(url, ttl, headers) {
  const hit = dbMem.get(url);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.body);
  const run = dbChain.then(async () => {
    const r = await fetch(url, { headers: headers || { 'User-Agent': DB_UA, Referer: 'https://movie.douban.com/' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`豆瓣 HTTP ${r.status}`);
    const body = await r.json();
    dbMem.set(url, { at: Date.now(), body });
    if (dbMem.size > 2000) dbMem.delete(dbMem.keys().next().value);
    await new Promise(ok => setTimeout(ok, 150));
    return body;
  });
  dbChain = run.catch(() => {});
  return run;
}
const normTitle = t => str(t).replace(/\s+|[·:：\-—!！,，.。]/g, '').replace(/第[一二三四五六七八九十\d]+季$/, '').toLowerCase();

// Title → 豆瓣 subject (id, score, year, poster). m.douban.com's subject search answers where the old
// movie.douban.com/j/subject_suggest now returns an empty list. `pic` is the poster at 豆瓣's small size;
// clients ask the /img relay for the sharp ones (see dbSize in app.js).
const DB_M = { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', Referer: 'https://m.douban.com/movie/' };
async function doubanRating(name, year) {
  name = name.trim();
  if (!name) return { found: false };
  const key = name + '|' + year;
  const c = dbRatings[key];
  // Entries from before posters were kept are looked up again once.
  if (c && c.v === 2 && Date.now() - c.at < (c.rate ? 7 : 1) * 86400e3) return c.id ? { found: true, ...c } : { found: false };
  try {
    const j = await dbJson('https://m.douban.com/rexxar/api/v2/search/subjects?count=8&q=' + encodeURIComponent(name), 86400e3, DB_M);
    const subs = (j?.subjects?.items || []).map(x => x.target).filter(t => t && t.id && t.title);
    const exact = subs.filter(t => t.title === name || normTitle(t.title) === normTitle(name));
    const pick = exact.find(t => year && str(t.year) === String(year)) || exact[0];
    let out = { id: '', rate: '', v: 2, at: Date.now() };
    if (pick) {
      const pid = (/\/(p\d+)\./.exec(str(pick.cover_url)) || [])[1];
      out = { id: str(pick.id), rate: fmtRate(pick.rating?.value), year: str(pick.year), v: 2, at: Date.now(),
        pic: pid ? `https://img3.doubanio.com/view/photo/s_ratio_poster/public/${pid}.jpg` : '' };
    }
    dbRatings[key] = out; dbDirty = true;
    return out.id ? { found: true, ...out } : { found: false };
  } catch (e) { return { found: false, error: e.message }; }
}
// 综艺 / 日本动画 are tags of the tv type on 豆瓣's search_subjects.
async function doubanHot(type) {
  const url = `https://movie.douban.com/j/search_subjects?type=${type === 'movie' ? 'movie' : 'tv'}&tag=${encodeURIComponent({ show: '综艺', anime: '日本动画' }[type] || '热门')}&page_limit=30&page_start=0`;
  try {
    const j = await dbJson(url, 3600e3);
    return { list: (j.subjects || []).map(x => ({ id: x.id, name: x.title, pic: x.cover, rate: x.rate, remarks: x.episodes_info || '' })) };
  } catch (e) { return { list: [], error: e.message }; }
}

// ======================= javdb（成人元数据） =======================
// javdb.com is the de-facto database for Japanese adult video. It has no public JSON API, so the search page
// is scraped for the title/cover/date/score and, best-effort, the video page for the cast. Requests are
// serialized with a polite gap (Cloudflare rate-limits) and cached in data/javdb.json + a memory LRU.
// When the official host is unreachable, set JAVDB_URL to a mirror/proxy of the same site.
// JAVDB_URL may list several hosts separated by commas (mirrors); they are tried in order and the one that answered last is tried first.
const JAVDB_HOSTS = (process.env.JAVDB_URL || 'https://javdb.com').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
let JAVDB_URL = JAVDB_HOSTS[0];
const JAVDB_FILE = path.join(DATA, 'javdb.json');
const javdbCache = readJson(JAVDB_FILE, {}); // 番号 -> {found, title, cover, date, score, actors, id, at}
let javDirty = false;
if (IS_LEADER) setInterval(() => { if (javDirty) { javDirty = false; writeJson(JAVDB_FILE, javdbCache); } }, 10000).unref();
const javMem = new Map();
let javChain = Promise.resolve();
function javText(url) {
  const hit = javMem.get(url);
  if (hit && Date.now() - hit.at < 24 * 3600e3) return Promise.resolve(hit.body);
  const run = javChain.then(async () => {
    // `url` is written against JAVDB_URL; on failure the same path is tried on the other hosts.
    const path_ = url.slice(JAVDB_URL.length);
    const order = [JAVDB_URL, ...JAVDB_HOSTS.filter(h => h !== JAVDB_URL)];
    let body = '', lastErr = null;
    for (const host of order) {
      try {
        const r = await fetch(host + path_, { headers: { 'User-Agent': DB_UA, Referer: host + '/', Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9', Cookie: 'over18=1; locale=zh' }, signal: AbortSignal.timeout(order.length > 1 ? 9000 : 15000) });   // over18: 不带的话 javdb 会先给年龄确认页, 搜不到任何东西
        if (!r.ok) throw new Error(`javdb HTTP ${r.status}`);
        const t = await r.text();
        if (/<title>\s*(Redirecting|Just a moment)/i.test(t)) throw new Error('javdb 需要人机验证，换一个镜像（环境变量 JAVDB_URL）');
        body = t; JAVDB_URL = host; lastErr = null; break;
      } catch (e) { lastErr = e; }
    }
    if (lastErr) throw lastErr;
    javMem.set(url, { at: Date.now(), body });
    if (javMem.size > 500) javMem.delete(javMem.keys().next().value);
    await new Promise(ok => setTimeout(ok, 400));
    return body;
  });
  javChain = run.catch(() => {});
  return run;
}
// 番号 shapes: ABC-123, ABCDEF-123, FC2-PPV-1234567, 123456_123 (Caribbean)… — normalized to UPPER with dashes.
// Dash-required LETTERS-DIGITS comes before the no-dash fallback, so messy source names like
// "第一会所…@SIS001@SONE-123" or "169bbs.com@SONE-645 [4k]" resolve to the real 番号, not the site id.
// 番号解析前的统一清洗: 转义残留像 "\\bSNIS-989" 里的 "\\b"，站点域名前缀 (hhd800.com@…)，然后全大写。
// 域名必须先去掉: "hhd800.com@300ABS-123" 里的 "HHD800" 会被当成 HHD-800, 真番号反被挡住。
const JAV_DOMAIN = /(?:[A-Z0-9][A-Z0-9-]*\.)+(?:COM|NET|ORG|CC|TV|XYZ|ME|INFO|VIP|CLUB|TOP|LA|IO|CO)(?![A-Z0-9])/gi;
const javUp = s => str(s).replace(/\\[A-Za-z]/g, ' ').replace(JAV_DOMAIN, ' ').toUpperCase();
const javCode = s => {
  // Literal escape debris from mangled names ("SNIS-989\\b中文", "\\bSNIS-989", "\\w@…") must not glue onto the code
  // as a letter ("\\bSNIS" would read as BSNIS): a backslash + letter is just a separator.
  const up = javUp(s);
  // Release-name words that look like LETTERS+DIGITS but are not a 番号.
  const STOP = /^(?:AAC|AC|DTS|DDP|HEVC|AVC|HDR|UHD|FHD|WEB|BD|DVD|MP|EP|HD|HQ|CD|VOL|NO|PART|CAM|TS|SE)$/;
  // IPX00988 → IPX-988, ABP-0123 → ABP-123 (zero-padded to 5 on some sites); real 4-digit codes (DV-1656) stay.
  const num = n => n.length > 3 ? n.replace(/^0+/, '').padStart(3, '0') : n;
  // What may follow the digits: end, any non-alphanumeric (CJK titles, @ . - [ space …), or a tag glued on directly
  // (SNIS-989UC, MIDA-829restored, ABP-123C). The tag must end there so "ABC-123DEF" is not read as ABC-123.
  const MULTI = 'UNCENSORED|DECENSORED|RESTORED|RESTORE|MOSAIC|LEAKED|LEAK|SUBBED|SUB|ENG|CHS|CHT|CH|CN|JP|UC|UHD|FHD|HD|4K|8K|1080P|720P|60FPS|HEVC|H265|X265|REMUX|UNCUT';
  const tail = `(?=$|[^A-Z0-9]|(?:(?:${MULTI})+|[CURABDE])(?![A-Z0-9]))`; // several tags may be glued: SNIS-989UCrestored
  // 数字直接粘在字母前面 (hhd800.com@300ABS-123 的 "300" / "300ABS-123") 也算边界: 那是体积 / 序号前缀, 不是番号的一部分
  const pre = '(?:^|[^A-Z0-9]|\\d(?=[A-Z]))';
  const pats = [
    [new RegExp(`${pre}(FC2)[\\s\\-_]?(PPV)[\\s\\-_]?(\\d{5,8})${tail}`, 'g'), m => `${m[1]}-${m[2]}-${m[3]}`],
    [new RegExp(`${pre}([A-Z]{2,6})[\\-_](?:(?:${MULTI})[\\-_. ]?)*(\\d{2,5})${tail}`, 'g'), m => `${m[1]}-${num(m[2])}`], // tags may even sit inside: SNIS-UC-989
    [new RegExp(`(?:^|[^A-Z0-9])(\\d{6})[\\-_](\\d{3})${tail}`, 'g'), m => `${m[1]}-${m[2]}`],
    [new RegExp(`${pre}([A-Z]{2,6})(\\d{2,5})${tail}`, 'g'), m => STOP.test(m[1]) ? '' : `${m[1]}-${num(m[2])}`],
  ];
  for (const [re, fmt] of pats) for (const m of up.matchAll(re)) { const c = fmt(m); if (c) return c; }
  return '';
};
// "4.47分, 由2123人評價" lives inside <div class="score"> (search cards) / <span class="value"> (video page).
const javScore = html => {
  const i = str(html).search(/class="[^"]*\b(?:score|value)\b[^"]*"/i);
  const t = stripHtml(i < 0 ? '' : str(html).slice(i, i + 400)); // nested spans (stars icon): look at a window, not a tag pair
  const m = /(\d+(?:\.\d+)?)\s*分/.exec(t);
  return m ? { score: m[1], votes: (/由\s*(\d+)\s*人/.exec(t) || [])[1] || '' } : { score: '', votes: '' };
};
const stripHtml = s => str(s).replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
async function javMeta(code) {
  code = javCode(code);
  if (!code) return { found: false };
  const c = javdbCache[code];
  // 「没有这个番号」只有 v:3 的才算数 (旧版没带年龄确认的 cookie，拿到确认页就记成了「没有」)
  if (c && c.at && (c.found === false ? c.v === 3 : c.v === 2) && Date.now() - c.at < (c.found === false ? 7 : 30) * 86400e3)
    return c.found === false ? { found: false } : { found: true, code, ...c };
  try {
    const html = await javText(`${JAVDB_URL}/search?q=${encodeURIComponent(code)}&f=all`);
    let best = null;
    for (const m of html.matchAll(/<a\b[^>]*href="\/v\/([A-Za-z0-9]+)"[^>]*>(.*?)<\/a>/gs)) {
      const inner = m[2];
      const uid = (/class="uid"[^>]*>([^<]+)</i.exec(inner) || [])[1] || '';
      const title = (/<strong>([\s\S]*?)<\/strong>/i.exec(inner) || [])[1]
        || (/title="([^"]{2,})"/.exec(inner) || [])[1] || '';
      if (!title) continue;
      // 搜索结果是模糊匹配的: 必须是同一个番号才算 (番号写在 class="uid" 里, 新版页面写在标题开头的 <strong> 里)
      const cc = javCode(uid || stripHtml(title));
      if (cc ? cc !== code : !stripHtml(inner).toUpperCase().includes(code)) continue;
      best = { id: m[1], title: stripHtml(title), uid: stripHtml(uid) || code,
        cover: (/(?:src|data-src)="([^"]*(?:jdbstatic|covers)[^"]*)"/i.exec(inner) || [])[1] || '',
        date: (/\b(19|20)\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/.exec(inner) || [''])[0] || '',
        ...javScore(inner) };
      break; // first exact-code hit
    }
    if (!best) {
      // 只有确实是「搜索结果页」才记成没有; 年龄确认 / 人机验证 / 改版的页面不记, 下次再试
      if (!/movie-list|empty-message|class="[^"]*\bsearch/i.test(html)) { javWarn(`${code}: 返回的不是搜索结果页 (${html.length} 字节)`); return { found: false, error: 'javdb 返回的不是搜索结果页' }; }
      javdbCache[code] = { found: false, v: 3, at: Date.now() }; javDirty = true; return { found: false };
    }
    let actors = [];
    try {
      const vh = await javText(`${JAVDB_URL}/v/${best.id}`);
      actors = [...vh.matchAll(/href="\/(?:actors|star)\/[^"]*"[^>]*>([^<]{1,40})<\/a>/gi)].map(m => stripHtml(m[1])).filter(Boolean);
      actors = [...new Set(actors)].slice(0, 20);
      if (!best.score) Object.assign(best, javScore(vh));
    } catch {}
    const out = { found: true, title: best.title, cover: best.cover, date: best.date, score: best.score, votes: best.votes, v: 2, actors, id: best.id, url: JAVDB_URL + '/v/' + best.id, at: Date.now() };
    javdbCache[code] = out; javDirty = true;
    return { found: true, code, ...out };
  } catch (e) { javWarn(`${code}: ${e.message}`); return { found: false, error: e.message }; }
}
let javWarnAt = 0;
const javWarn = m => { if (Date.now() - javWarnAt > 30e3) { javWarnAt = Date.now(); console.error('[javdb] ' + m + ' （连不上可以设环境变量 JAVDB_URL 为镜像地址）'); } };
rpcHandlers.javdb = ({ code }) => javMeta(code);

// ======================= 豆瓣榜单 =======================
// Three kinds, modelled on 豆瓣's own pages:
//   精选榜单  m.douban.com subject_collection (Top250, 一周口碑榜, 实时热门…), ranked by 豆瓣
//   类型排行  movie.douban.com/typerank: one genre, "好于 X% 的同类影片"
//   年度榜    movie.douban.com/explore (选影视): 电影/电视剧/综艺 × 年份 × 类型 × 地区 × 排序
// Only the ids / values listed here are forwarded, so this isn't an open proxy to 豆瓣.
const CHARTS = {
  collections: [
    { id: 'movie_top250', name: '豆瓣电影 Top250', kind: 'movie', desc: '按看过人数与评分综合排名，每周更新' },
    { id: 'movie_weekly_best', name: '一周口碑电影榜', kind: 'movie', desc: '每周五更新' },
    { id: 'movie_real_time_hotest', name: '实时热门电影', kind: 'movie', desc: '按最近的关注度排名' },
    { id: 'tv_chinese_best_weekly', name: '华语口碑剧集榜', kind: 'tv', desc: '每周三更新' },
    { id: 'tv_global_best_weekly', name: '全球口碑剧集榜', kind: 'tv', desc: '每周三更新' },
    { id: 'tv_real_time_hotest', name: '实时热门剧集', kind: 'tv', desc: '按最近的关注度排名' },
    { id: 'show_chinese_best_weekly', name: '国内口碑综艺榜', kind: 'show', desc: '每周三更新' },
    { id: 'show_global_best_weekly', name: '国外口碑综艺榜', kind: 'show', desc: '每周三更新' },
  ],
  // movie.douban.com/j/chart/top_list?type=<id>
  genres: [[11, '剧情'], [24, '喜剧'], [5, '动作'], [13, '爱情'], [17, '科幻'], [25, '动画'], [10, '悬疑'], [19, '惊悚'],
    [20, '恐怖'], [3, '犯罪'], [16, '奇幻'], [15, '冒险'], [22, '战争'], [4, '历史'], [2, '传记'], [28, '家庭'], [8, '儿童'],
    [14, '音乐'], [7, '歌舞'], [29, '武侠'], [30, '古装'], [12, '灾难'], [27, '西部'], [18, '运动'], [31, '黑色电影'],
    [1, '纪录片'], [23, '短片'], [26, '同性'], [6, '情色']].map(([id, name]) => ({ id: String(id), name, ...(id === 6 ? { adult: 1 } : {}) })),
  intervals: [['100:90', '前 10%'], ['90:80', '10–20%'], ['80:70', '20–30%'], ['70:60', '30–40%'], ['60:50', '40–50%']].map(([id, name]) => ({ id, name })),
  kinds: [{ id: 'movie', name: '电影' }, { id: 'tv', name: '电视剧' }, { id: 'show', name: '综艺' }],
  explore: {
    movie: ['喜剧', '爱情', '动作', '科幻', '动画', '悬疑', '犯罪', '惊悚', '冒险', '奇幻', '恐怖', '战争', '历史', '传记', '音乐', '歌舞', '武侠', '灾难', '西部', '纪录片', '短片'],
    tv: ['剧情', '喜剧', '爱情', '悬疑', '犯罪', '古装', '武侠', '家庭', '科幻', '奇幻', '动作', '历史', '战争', '惊悚', '恐怖', '动画', '传记'],
    show: ['真人秀', '脱口秀', '音乐', '歌舞'],
  },
  regions: ['华语', '欧美', '韩国', '日本', '中国大陆', '中国香港', '中国台湾', '美国', '英国', '法国', '德国', '意大利', '西班牙', '印度', '泰国', '俄罗斯'],
  decades: ['2010年代', '2000年代', '90年代', '80年代', '70年代', '60年代', '更早'],
  sorts: [{ id: 'S', name: '高分优先' }, { id: 'T', name: '综合' }, { id: 'U', name: '近期热度' }, { id: 'R', name: '最新上映' }],
};
const chartYears = () => { const y = new Date().getFullYear(); return [...Array.from({ length: 8 }, (_, i) => String(y - i)), ...CHARTS.decades]; };
// 高分优先 on 豆瓣 puts concert films with a few hundred votes first; a vote floor makes it a real ranking.
const MIN_VOTES = { movie: 5000, tv: 2000, show: 500 };
rpcHandlers.dbChart = q => doubanChart(q);

// Chart pages live on disk (data/charts.json) for 6 h; the leader refreshes the main lists in the background
// every 3 h, and a stale copy is served when 豆瓣 doesn't answer.
const CHART_FILE = path.join(DATA, 'charts.json');
const CHART_TTL = 6 * 3600e3;
const chartStore = IS_LEADER ? readJson(CHART_FILE, {}) : {};
let chartDirty = false;
async function chartJson(url) {
  const hit = chartStore[url];
  if (hit && Date.now() - hit.at < CHART_TTL) return hit;
  try {
    chartStore[url] = { at: Date.now(), body: await dbJson(url, 0) };
    chartDirty = true;
    return chartStore[url];
  } catch (e) { if (hit) return hit; throw e; }
}
async function refreshCharts() {
  const y = String(new Date().getFullYear());
  const jobs = [
    ...CHARTS.collections.flatMap(c => Array.from({ length: c.id === 'movie_top250' ? 5 : 1 }, (_, i) => ({ kind: 'collection', id: c.id, start: i * 50 }))),
    ...CHARTS.genres.filter(g => !g.adult).map(g => ({ kind: 'genre', type: g.id, interval: '100:90' })),
    ...CHARTS.kinds.flatMap(k => [y, String(y - 1)].map(year => ({ kind: 'explore', type: k.id, year, sort: 'S' }))),
  ];
  for (const q of jobs) await doubanChart(q).catch(() => {});
}
if (IS_LEADER) {
  setTimeout(refreshCharts, 20e3).unref();
  setInterval(refreshCharts, CHART_TTL / 2).unref();
  setInterval(() => {
    if (!chartDirty) return;
    chartDirty = false;
    for (const [k, v] of Object.entries(chartStore)) if (Date.now() - v.at > 3 * 86400e3) delete chartStore[k];
    writeJson(CHART_FILE, chartStore);
  }, 10000).unref();
}

const fmtRate = v => (Number(v) > 0 ? Number(v).toFixed(1) : '');
// rexxar (collections, explore) item → the card shape the clients use.
function dbSubject(x) {
  const r = x.rating || {};
  return { id: str(x.id), name: str(x.title), pic: str(x.pic?.normal || x.cover_url || x.cover?.url), rate: fmtRate(r.value),
    votes: Number(r.count) || 0, rank: Number(x.rank) || 0, sub: str(x.card_subtitle), year: (/^\d{4}/.exec(str(x.card_subtitle)) || [''])[0],
    desc: str(x.description || x.comment?.comment || '').slice(0, 120), remarks: str(x.episodes_info) };
}

async function doubanChart(q) {
  const start = Math.max(0, Math.min(Number(q.start) || 0, 1000));
  if (q.kind === 'collection') {
    const c = CHARTS.collections.find(x => x.id === q.id);
    if (!c) return { list: [], end: true, error: '没有这个榜单' };
    // Always fetch 50-aligned pages so every client page size shares the same cached request.
    const count = Math.min(Number(q.count) || 25, 50), page = Math.floor(start / 50) * 50;
    const { at, body: j } = await chartJson(`https://m.douban.com/rexxar/api/v2/subject_collection/${c.id}/items?start=${page}&count=50`);
    const list = (j.subject_collection_items || []).slice(start - page, start - page + count).filter(x => x.type === 'movie' || x.type === 'tv').map(dbSubject);
    const total = Number(j.total) || 0;
    return { list, total, next: start + count, end: start + count >= total, updated: at };
  }
  if (q.kind === 'genre') {
    const g = CHARTS.genres.find(x => x.id === q.type);
    const iv = CHARTS.intervals.find(x => x.id === q.interval) || CHARTS.intervals[0];
    if (!g || (g.adult && safety.level !== 'all')) return { list: [], end: true, error: '没有这个类型' };
    const limit = 20;
    const { at, body: j } = await chartJson(`https://movie.douban.com/j/chart/top_list?type=${g.id}&interval_id=${iv.id}&action=&start=${start}&limit=${limit}`);
    const list = (Array.isArray(j) ? j : []).map(x => ({ id: str(x.id), name: str(x.title), pic: str(x.cover_url), rate: fmtRate(x.score),
      votes: Number(x.vote_count) || 0, rank: Number(x.rank) || 0, year: '',
      sub: [(x.regions || []).join(' '), (x.types || []).join(' '), (x.actors || []).slice(0, 3).join(' ')].filter(Boolean).join(' / '), desc: '', remarks: '' }));
    return { list, next: start + limit, end: list.length < limit, updated: at };
  }
  if (q.kind === 'explore') {
    const kind = CHARTS.kinds.some(k => k.id === q.type) ? q.type : 'movie';
    const genre = CHARTS.explore[kind].includes(q.genre) ? q.genre : '';
    const region = CHARTS.regions.includes(q.region) ? q.region : '';
    const year = chartYears().includes(q.year) ? q.year : '';
    const sort = CHARTS.sorts.some(s => s.id === q.sort) ? q.sort : 'S';
    const form = { tv: '电视剧', show: '综艺' }[kind];
    const sel = { ...(form ? { 形式: form } : {}), ...(genre ? { 类型: genre } : {}), ...(region ? { 地区: region } : {}) };
    const tags = [form, genre, region, year].filter(Boolean).join(',');
    const count = 30;
    const u = `https://m.douban.com/rexxar/api/v2/${kind === 'movie' ? 'movie' : 'tv'}/recommend?refresh=0&start=${start}&count=${count}`
      + `&selected_categories=${encodeURIComponent(JSON.stringify(sel))}&uncollect=false&tags=${encodeURIComponent(tags)}&sort=${sort}`;
    const { at, body: j } = await chartJson(u);
    const raw = j.items || [];
    const floor = sort === 'S' ? MIN_VOTES[kind] : 0;
    const list = raw.filter(x => (x.type === 'movie' || x.type === 'tv') && (!floor || (x.rating?.count || 0) >= floor)).map(dbSubject);
    const total = Number(j.total) || 0;
    return { list, total, next: start + count, end: !raw.length || start + count >= total, updated: at, ...(floor ? { floor } : {}) };
  }
  return { list: [], end: true, error: 'unknown chart' };
}

// ======================= downloads =======================
// Each episode → data/downloads/<id>/{index.m3u8, 00001.ts…}. Segments are decrypted on the way in,
// so the folder plays anywhere and concatenates into a single file.
const DL_INDEX = path.join(DL, 'index.json');
let jobs = [];
if (IS_LEADER) {
  jobs = readJson(DL_INDEX, []);
  for (const j of jobs) if (j.status === 'downloading') j.status = 'queued';
}
// Other workers serve finished files; they read the leader's index (re-read when it changes).
let jobSnap = { mtime: -1, list: [] };
function jobsSnapshot() {
  if (IS_LEADER) return jobs;
  try {
    const st = fs.statSync(DL_INDEX);
    if (st.mtimeMs !== jobSnap.mtime) jobSnap = { mtime: st.mtimeMs, list: readJson(DL_INDEX, []) };
  } catch {}
  return jobSnap.list;
}
let saveTimer;
const saveJobs = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => writeJson(DL_INDEX, jobs), 500); };
// Concurrency scales with the machine: 2–4 episodes at once, 6–12 segments per episode.
const MAX_JOBS = Number(process.env.DL_JOBS) || Math.max(2, Math.min(4, Math.round(CPUS / 4)));
const SEG_CONCURRENCY = Math.max(6, Math.min(12, CPUS));

function pump() {
  // Slots are counted by status, so pausing frees one at once (the old run winds down on its own).
  while (jobs.filter(x => x.status === 'downloading').length < MAX_JOBS) {
    // First in, first out; 优先 moves a job to the front.
    const j = jobs.filter(x => x.status === 'queued').sort((a, b) => (a.qat ?? a.at) - (b.qat ?? b.at))[0];
    if (!j) return;
    // Each run gets a token: a pause → resume while the old run is still finishing its in-flight segments
    // must not leave two runs writing the same folder.
    const token = j.run = (j.run || 0) + 1;
    const mine = () => j.status === 'downloading' && j.run === token;
    j.status = 'downloading'; j.error = ''; saveJobs();
    runJob(j, mine).then(() => { if (mine()) j.status = 'done'; },
      e => { if (mine()) { j.status = 'error'; j.error = e.message || String(e); } })
      .finally(() => {
        saveJobs(); pump();
        // Deleted mid-run: its in-flight segments may have landed after the first rm.
        if (j.status === 'deleted' && j.run === token) fsp.rm(path.join(DL, j.id), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      });
  }
}

async function fetchBuf(url, ms = 30000) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(ms) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return { buf: Buffer.from(await r.arrayBuffer()), url: r.url };
    } catch (e) { if (i === 2) throw e; await new Promise(ok => setTimeout(ok, 800 * (i + 1))); }
  }
}

async function resolveMedia(url) {
  let { buf, url: final } = await fetchBuf(url);
  let text = buf.toString('utf8');
  for (let hop = 0; hop < 3 && /#EXT-X-STREAM-INF/.test(text); hop++) {
    const rows = text.split(/\r?\n/);
    let best = null, bw = -1;
    rows.forEach((l, i) => {
      if (!l.startsWith('#EXT-X-STREAM-INF')) return;
      const b = Number((l.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
      const next = rows.slice(i + 1).find(x => x.trim() && !x.startsWith('#'));
      if (next && b >= bw) { bw = b; best = next.trim(); }
    });
    if (!best) break;
    ({ buf, url: final } = await fetchBuf(new URL(best, final).toString()));
    text = buf.toString('utf8');
  }
  return { text, url: final };
}

async function runJob(j, mine) {
  const dir = path.join(DL, j.id);
  await fsp.mkdir(dir, { recursive: true });
  if (/\.mp4(\?|$)/i.test(j.url)) return downloadMp4(j, dir, mine);
  const { text, url: base } = await resolveMedia(j.url);
  const rows = text.split(/\r?\n/);
  const segs = [];
  const out = [];
  let key = null, seq = Number((text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || 0), map = null;
  const keys = new Map();
  for (const l of rows) {
    if (l.startsWith('#EXT-X-KEY')) {
      const method = (l.match(/METHOD=([^,]+)/) || [])[1];
      if (method === 'NONE') { key = null; continue; }
      if (method !== 'AES-128') throw new Error('不支持的加密：' + method);
      const uri = new URL((l.match(/URI="([^"]+)"/) || [])[1], base).toString();
      const iv = (l.match(/IV=0x([0-9a-f]+)/i) || [])[1];
      key = { uri, iv };
      continue;
    }
    if (l.startsWith('#EXT-X-MAP')) {
      map = new URL((l.match(/URI="([^"]+)"/) || [])[1], base).toString();
      out.push('#EXT-X-MAP:URI="init.mp4"');
      continue;
    }
    if (/^#EXT-X-(ENDLIST|MEDIA-SEQUENCE|PLAYLIST-TYPE)/.test(l)) continue;
    if (l.startsWith('#') || !l.trim()) { if (l.trim()) out.push(l); continue; }
    const ext = map ? '.m4s' : '.ts';
    const file = String(segs.length + 1).padStart(5, '0') + ext;
    segs.push({ url: new URL(l.trim(), base).toString(), file, key, seq });
    out.push(file);
    seq++;
  }
  if (!segs.length) throw new Error('播放列表里没有分片');
  j.total = segs.length; j.done = 0; j.bytes = 0; j.ext = map ? 'mp4' : 'ts'; saveJobs();
  if (map && !fs.existsSync(path.join(dir, 'init.mp4'))) await fsp.writeFile(path.join(dir, 'init.mp4'), (await fetchBuf(map)).buf);

  const getKey = async uri => { if (!keys.has(uri)) keys.set(uri, (await fetchBuf(uri)).buf.subarray(0, 16)); return keys.get(uri); };
  let next = 0;
  const worker = async () => {
    while (next < segs.length && mine()) {
      const s = segs[next++];
      const fp = path.join(dir, s.file);
      const have = await fsp.stat(fp).catch(() => null);
      if (!have || !have.size) {
        let { buf } = await fetchBuf(s.url);
        if (s.key) {
          const k = await getKey(s.key.uri);
          const iv = s.key.iv ? Buffer.from(s.key.iv.padStart(32, '0'), 'hex') : (() => { const b = Buffer.alloc(16); b.writeUInt32BE(s.seq, 12); return b; })();
          const d = crypto.createDecipheriv('aes-128-cbc', k, iv);
          buf = Buffer.concat([d.update(buf), d.final()]);
        }
        await fsp.writeFile(fp + '.part', buf);
        await fsp.rename(fp + '.part', fp);
        j.bytes += buf.length;
      } else j.bytes += have.size;
      j.done++;
      if (j.done % 10 === 0) saveJobs();
    }
  };
  await Promise.all(Array.from({ length: SEG_CONCURRENCY }, worker));
  if (!mine()) return;
  const head = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MEDIA-SEQUENCE:0'];
  const body = out.filter(l => !l.startsWith('#EXTM3U') && !l.startsWith('#EXT-X-VERSION'));
  await fsp.writeFile(path.join(dir, 'index.m3u8'), [...head, ...body, '#EXT-X-ENDLIST', ''].join('\n'));
}

async function downloadMp4(j, dir, mine) {
  const r = await fetch(j.url, { headers: { 'User-Agent': UA }, redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  j.total = Number(r.headers.get('content-length')) || 0; j.done = 0; j.bytes = 0; j.ext = 'mp4';
  const ws = fs.createWriteStream(path.join(dir, 'video.mp4'));
  for await (const chunk of Readable.fromWeb(r.body)) {
    if (!mine()) { ws.destroy(); return; }
    ws.write(chunk); j.bytes += chunk.length; j.done = j.bytes;
  }
  await new Promise(ok => ws.end(ok));
  j.done = j.total = j.bytes;
}

// Speed: sampled once a second in the leader, smoothed; not persisted.
const rates = new Map(); // job id -> { bytes, at, speed }
if (IS_LEADER) setInterval(() => {
  const now = Date.now();
  for (const j of jobs) {
    if (j.status !== 'downloading') { rates.delete(j.id); continue; }
    const r = rates.get(j.id);
    if (!r) { rates.set(j.id, { bytes: j.bytes, at: now, speed: 0 }); continue; }
    const inst = Math.max(0, (j.bytes - r.bytes) * 1000 / Math.max(1, now - r.at));
    r.speed = r.speed ? r.speed * 0.6 + inst * 0.4 : inst;
    r.bytes = j.bytes; r.at = now;
  }
}, 1000).unref();
function jobView(j) {
  const speed = j.status === 'downloading' ? Math.round(rates.get(j.id)?.speed || 0) : 0;
  const pct = j.status === 'done' ? 100 : j.total ? Math.min(99, Math.floor(j.done / j.total * 100)) : 0;
  // ETA: mp4 counts bytes; HLS counts segments, so estimate the rest from the average segment so far.
  const left = j.ext === 'mp4' ? j.total - j.done : j.done ? (j.total - j.done) * (j.bytes / j.done) : 0;
  const eta = speed > 0 && left > 0 ? Math.round(left / speed) : 0;
  return { ...j, pct, speed, eta,
    play: j.status !== 'done' ? '' : fs.existsSync(path.join(DL, j.id, 'index.m3u8')) ? `/dl/${j.id}/index.m3u8` : `/dl/${j.id}/video.mp4` };
}

async function serveDownload(rest, req, res) {
  const [id, file] = rest.split('/');
  const j = jobsSnapshot().find(x => x.id === id);
  if (!j || !/^[\w.-]+$/.test(file || '')) return send(res, 404, 'not found', 'text/plain');
  const dir = path.join(DL, id);
  if (file === 'save') {
    // Whole episode as one file: init + segments (decrypted already) concatenate cleanly.
    const files = (await fsp.readdir(dir)).filter(f => /^\d+\.(ts|m4s)$/.test(f)).sort();
    const parts = [...(fs.existsSync(path.join(dir, 'init.mp4')) ? ['init.mp4'] : []), ...files];
    if (!parts.length && fs.existsSync(path.join(dir, 'video.mp4'))) parts.push('video.mp4');
    const ext = j.ext === 'mp4' ? 'mp4' : 'ts';
    const name = `${j.name}${j.epName && j.epName !== '播放' ? ' ' + j.epName : ''}.${ext}`.replace(/[\\/:*?"<>|]/g, '_');
    res.writeHead(200, { 'Content-Type': ext === 'mp4' ? 'video/mp4' : 'video/mp2t',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
    for (const p of parts) await new Promise((ok, bad) => fs.createReadStream(path.join(dir, p)).on('end', ok).on('error', bad).pipe(res, { end: false }));
    return res.end();
  }
  return sendFile(req, res, path.join(dir, file), MIME[path.extname(file)] || 'application/octet-stream');
}

// A file with Range support (seeking), incl. suffix ranges ("bytes=-N").
async function sendFile(req, res, fp, type, extra = {}) {
  const st = await fsp.stat(fp).catch(() => null);
  if (!st || !st.isFile()) return send(res, 404, 'not found', 'text/plain');
  const { etag: useEtag, ...extraHeaders } = extra;
  const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...extraHeaders };
  if (useEtag) { // validators for cacheable images: a revalidating client gets 304 without a body
    head.ETag = `W/"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    if (req.headers['if-none-match'] === head.ETag) { delete head['Accept-Ranges']; res.writeHead(304, { ETag: head.ETag, 'Cache-Control': head['Cache-Control'] }); return res.end(); }
  }
  const pipe = rs => { rs.on('error', () => res.destroy()); res.on('close', () => rs.destroy()); rs.pipe(res); };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return req.method === 'HEAD' ? res.end() : pipe(fs.createReadStream(fp, { start, end }));
  }
  res.writeHead(200, { ...head, 'Content-Length': st.size });
  return req.method === 'HEAD' ? res.end() : pipe(fs.createReadStream(fp));
}

// ======================= 本地媒体（内置点播源） =======================
// Folders on this machine or a mounted NAS → one built-in 苹果CMS source (key "local"). Each configured
// folder is a category (with `sub`, each of its first-level subfolders is one). Inside, a folder of
// numbered videos becomes a series; any other video is a title of its own (`flat`: always one per file).
// Posters: poster/folder/cover or a same-name image, else an ffmpeg frame; an .nfo gives title/plot/cast.
// Files are reachable only by opaque ids from the scan index, so nothing else on disk can be requested.
// The media process (IS_MEDIA) scans and writes data/local-index.json; the web workers re-read it when it changes.
// Also served as a real CMS API at /api/local/vod (absolute urls, original files) for TVBox/FongMi on the TV.
const LOCAL_CFG = path.join(DATA, 'local.json');
const LOCAL_INDEX = path.join(DATA, 'local-index.json');
const TRANS = path.join(DATA, 'transcode');
fs.mkdirSync(TRANS, { recursive: true });
const MEDIA_EXT = new Set(['mp4', 'm4v', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'f4v', 'ts', 'm2ts', 'mts', 'webm', 'rmvb', 'rm',
  'mpg', 'mpeg', 'vob', '3gp', 'ogv', 'divx', 'asf', 'mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'ape', 'wma']);
// What a browser <video> plays as is; the rest is remuxed (or transcoded) to HLS by ffmpeg on demand.
const BROWSER_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus']);

// ---- 本地字幕: 视频旁边同名 (或「同名.语言」) 的 .srt / .ass / .ssa / .vtt 文件, 转成浏览器 <track> 认的 WebVTT ----
const SUB_EXT = new Set(['srt', 'vtt', 'ass', 'ssa']);
// 猜编码: 常见的 BOM (UTF-16 LE/BE, UTF-8) 先认; 没有就按 UTF-8 严格解, 不是有效 UTF-8 (国内老字幕很多是 GBK) 就退到 GBK。
function readTextSmart(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return new TextDecoder('utf-8').decode(buf.subarray(3));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { try { return new TextDecoder('gbk').decode(buf); } catch { return buf.toString('utf8'); } }
}
// 同目录下跟视频同名 (movie.srt) 或同名加语言 (movie.chs.srt / movie.en.ass) 的字幕文件。
function localSubs(filePath) {
  const dir = path.dirname(filePath), base = path.basename(filePath, path.extname(filePath));
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const ext = path.extname(n).slice(1).toLowerCase();
    if (!SUB_EXT.has(ext)) continue;
    const stem = n.slice(0, n.length - ext.length - 1);
    if (stem === base) out.push({ file: n, ext, lang: '' });
    else if (stem.startsWith(base + '.') && stem.length > base.length + 1) out.push({ file: n, ext, lang: stem.slice(base.length + 1) });
  }
  return out;
}
// SubRip (.srt) → WebVTT: 时间轴的逗号换成点, 序号行留着当 cue id (WebVTT 允许, 浏览器会忽略)。
function srtToVtt(text) {
  const body = text.replace(/\r\n?/g, '\n').replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, (_, a, b) => a + '.' + b.padEnd(3, '0')).trim();
  return 'WEBVTT\n\n' + body + '\n';
}
// ASS/SSA → WebVTT: 只取 [Events] 里的 Dialogue 行, 按 Format: 声明的列顺序找 Start/End/Text, 样式覆盖标签 {...} 直接去掉,
// \\N / \\n 换行保留, 其余排版 (位置、颜色、特效) 都丢——只求字幕文字和时间轴对, 不是完整还原 ASS 渲染。
function assToVtt(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let inEvents = false, fmt = [];
  const cues = [];
  const ts = s => {
    const m = /^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(String(s).trim());
    if (!m) return null;
    return `${String(+m[1]).padStart(2, '0')}:${m[2]}:${m[3]}.${m[4].padEnd(3, '0').slice(0, 3)}`;
  };
  for (const raw of lines) {
    const l = raw.trim();
    if (/^\[Events\]/i.test(l)) { inEvents = true; continue; }
    if (/^\[/.test(l)) { inEvents = false; continue; }
    if (!inEvents) continue;
    if (/^Format:/i.test(l)) { fmt = l.slice(l.indexOf(':') + 1).split(',').map(s => s.trim().toLowerCase()); continue; }
    if (!/^Dialogue:/i.test(l)) continue;
    const startI = fmt.indexOf('start'), endI = fmt.indexOf('end'), textI = fmt.indexOf('text');
    if (startI < 0 || endI < 0 || textI < 0) continue;
    const parts = l.slice(l.indexOf(':') + 1).split(',');
    if (parts.length <= textI) continue;
    const start = ts(parts[startI]), end = ts(parts[endI]);
    if (!start || !end) continue;
    const clean = parts.slice(textI).join(',').replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\n/gi, '\n').replace(/\\h/g, ' ').trim();
    if (clean) cues.push({ start, end, text: clean });
  }
  return 'WEBVTT\n\n' + cues.map((c, i) => `${i + 1}\n${c.start} --> ${c.end}\n${c.text}\n`).join('\n');
}
function subToVtt(ext, buf) {
  const text = readTextSmart(buf);
  if (ext === 'srt') return srtToVtt(text);
  if (ext === 'ass' || ext === 'ssa') return assToVtt(text);
  return /^WEBVTT/.test(text.trim()) ? text : 'WEBVTT\n\n' + text;
}
// ---- 远程字幕: 按名字/番号搜索, 选中后下载转 WebVTT 并缓存到磁盘 ----
// 内置源:
//  · 迅雷 (api-shoulei-ssl.xunlei.com): 迅雷影音「智能字幕匹配」用的接口, 不需要注册/Key, 社区已公开使用多年 (PotPlayer 插件、开源脚本都在用),
//    但不是迅雷官方公开文档化的 API, 随时可能被调整/下线——默认开, 管理员可以关掉。字幕库是网友上传的, 番号 (如 IPX-343) 也能搜到。
//  · 射手网(伪) assrt.net 官方 API: 需要在 assrt.net 免费注册拿 Token, 填了才会启用。
//  · OpenSubtitles 官方 REST API: 需要在 opensubtitles.com 免费注册拿 Api-Key, 填了才会启用。
const SUBCFG_FILE = path.join(DATA, 'subtitle.json');
const SUB_CACHE_DIR = path.join(DATA, 'sub-cache');
fs.mkdirSync(SUB_CACHE_DIR, { recursive: true });
// Token / Api-Key 没在 data/subtitle.json 里配过时, 退回环境变量 (ASSRT_TOKEN / OPENSUBTITLES_API_KEY) 当默认值——
// 和 GITHUB_TOKEN 等其它外部服务凭证一个路数, 填了环境变量就默认开。管理后台里改过一次之后, 文件里存的值优先。
function readSubCfg() {
  const c = readJson(SUBCFG_FILE, null) || {};
  const assrtEnv = str(process.env.ASSRT_TOKEN).trim(), osEnv = str(process.env.OPENSUBTITLES_API_KEY).trim();
  return {
    xunlei: c.xunlei !== false,
    assrt: { enabled: c.assrt ? !!c.assrt.enabled : !!assrtEnv, token: str(c.assrt && c.assrt.token).trim() || assrtEnv },
    opensubtitles: { enabled: c.opensubtitles ? !!c.opensubtitles.enabled : !!osEnv, apiKey: str(c.opensubtitles && c.opensubtitles.apiKey).trim() || osEnv },
  };
}
let subCfg = readSubCfg();
const saveSubCfg = () => writeJson(SUBCFG_FILE, subCfg);
const subCacheFile = url => path.join(SUB_CACHE_DIR, crypto.createHash('sha1').update(url).digest('hex') + '.vtt');
const XUNLEI_SUB_HOST = /(^|\.)geilijiasu\.com$/i;   // 只认迅雷字幕 CDN 自己的域名, 避免这个「下载并转码」接口被当成任意地址的代理
async function searchXunlei(q) {
  const r = await fetch('https://api-shoulei-ssl.xunlei.com/oracle/subtitle?name=' + encodeURIComponent(q), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) return [];
  const j = await r.json().catch(() => null);
  if (!j || j.code !== 0 || !Array.isArray(j.data)) return [];
  const seen = new Set();
  return j.data.filter(d => {
    if (!d.url || !d.ext || !XUNLEI_SUB_HOST.test(new URL(d.url).hostname)) return false;
    if (seen.has(d.url)) return false; seen.add(d.url); return true;
  }).slice(0, 20).map(d => ({ source: 'xunlei', name: str(d.simple_name || d.name).slice(0, 80), lang: (d.languages || [])[0] || '', ext: str(d.ext).toLowerCase(), url: d.url }));
}
// assrt(射手网(伪)) 搜索结果的字段实测很不稳定: 按片名查和按具体文件名查返回的字段名、字幕格式字段的写法都不一样——
// 字幕 id 有的叫 fileid 有的叫 id; 格式有的在 subtype 写成人能读的 "Subrip(srt)", 有的 subtype 是裸数字代码、可读的那份在 m_subtype;
// lang 有的是 {desc:"..."}, 有的直接是带 &nbsp; 的字符串。都试一遍, 不要假设哪个字段一定在。
function assrtExtHint(s) {
  const m = /\b(srt|ass|ssa|vtt|sup|idx)\b/i.exec(str(s.m_subtype || s.subtype || ''));
  return m ? m[1].toLowerCase() : '';
}
async function searchAssrt(q, token) {
  if (!token) return [];
  const r = await fetch('https://api.assrt.net/v1/sub/search?' + new URLSearchParams({ token, q }), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) return [];
  const j = await r.json().catch(() => null);
  const subs = j && j.sub && Array.isArray(j.sub.subs) ? j.sub.subs : [];
  return subs.slice(0, 20).map(s => ({
    source: 'assrt', id: str(s.fileid ?? s.id),
    name: str(s.sub_name || s.m_video_chinese_name || s.m_title || s.native_name || s.videoname || s.fileid || s.id).slice(0, 80),
    lang: str((s.lang && s.lang.desc) || s.m_lang || '').replace(/&nbsp;/g, ' '),
    ext: assrtExtHint(s),
  })).filter(s => s.id);
}
// ZIP (只处理不压缩 / deflate 两种存储方式, 没有加密): assrt 的多文件包基本都有 filelist 的单文件直链可以绕开这一步,
// 只有极少数老字幕只给一个整体 zip 下载链接时才用得上。手写而不是等 Node 内置 zip 支持: 这个项目零 npm 依赖。
function unzipFirstSub(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65557; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const cdOffset = buf.readUInt32LE(eocd + 16), numEntries = buf.readUInt16LE(eocd + 10);
  let p = cdOffset;
  for (let i = 0; i < numEntries && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const flag = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const nameBuf = buf.slice(p + 46, p + 46 + nameLen);
    const name = (flag & 0x800) ? nameBuf.toString('utf8') : readTextSmart(nameBuf);   // 没打 UTF-8 标记的大多是 GBK 文件名
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (SUB_EXT.has(ext) && (method === 0 || method === 8) && p + 46 + nameLen + extraLen + commentLen <= buf.length) {
      const lNameLen = buf.readUInt16LE(localOffset + 26), lExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const raw = buf.slice(dataStart, dataStart + compSize);
      try { return { ext, data: method === 0 ? raw : zlib.inflateRawSync(raw) }; } catch { return null; }
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}
// 这个 id 真正能下到「字幕文本」的地址: 多文件包优先用 filelist 里的单文件直链 (不用再处理 zip); 只有一个文件时看它的扩展名
// 本来是不是文本字幕; 是 zip 才在这一步下载下来解一次; 解不出文本字幕 (rar / 整包都是图形字幕 sup、idx) 就放弃。
async function assrtResolve(id, token) {
  const r = await fetch('https://api.assrt.net/v1/sub/detail?' + new URLSearchParams({ token, id }), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000) });
  const j = await r.json().catch(() => null);
  const f = j && j.sub && Array.isArray(j.sub.subs) ? j.sub.subs[0] : null;
  if (!f) return { error: '没找到这个字幕' };
  const files = Array.isArray(f.filelist) ? f.filelist : [];
  const hit = files.find(x => SUB_EXT.has((str(x.f).split('.').pop() || '').toLowerCase()));
  if (hit) return { url: hit.url, ext: str(hit.f).split('.').pop().toLowerCase() };
  const topExt = (str(f.filename).split('.').pop() || '').toLowerCase();
  if (SUB_EXT.has(topExt)) return { url: f.url, ext: topExt };
  if (topExt === 'zip' && f.url) {
    const zr = await fetch(f.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) }).catch(() => null);
    if (zr && zr.ok) {
      const buf = Buffer.from(await zr.arrayBuffer());
      const got = buf.length < 5e6 ? unzipFirstSub(buf) : null;
      if (got) return { data: got.data, ext: got.ext };
    }
  }
  return { error: '这个字幕是图形字幕，或压缩包里没找到文本字幕，放不了' };
}
async function searchOpensubtitles(q, apiKey) {
  if (!apiKey) return [];
  const r = await fetch('https://api.opensubtitles.com/api/v1/subtitles?' + new URLSearchParams({ query: q, languages: 'zh-cn,zh-tw,en' }),
    { headers: { 'Api-Key': apiKey, 'User-Agent': 'tvbox-setup-web/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) return [];
  const j = await r.json().catch(() => null);
  if (!j || !Array.isArray(j.data)) return [];
  return j.data.slice(0, 20).flatMap(d => (d.attributes && d.attributes.files || []).slice(0, 1).map(f => ({
    source: 'opensubtitles', id: str(f.file_id), name: str((d.attributes && (d.attributes.release || (d.attributes.feature_details && d.attributes.feature_details.title))) || f.file_id).slice(0, 80),
    lang: str(d.attributes && d.attributes.language), ext: 'srt' })));
}
async function opensubtitlesDownloadUrl(fileId, apiKey) {
  const r = await fetch('https://api.opensubtitles.com/api/v1/download', { method: 'POST',
    headers: { 'Api-Key': apiKey, 'User-Agent': 'tvbox-setup-web/1.0', 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ file_id: Number(fileId) }), signal: AbortSignal.timeout(6000) });
  const j = await r.json().catch(() => null);
  return (j && j.link) || '';
}
// 每个源各一个 job, 带上源名 —— 流式接口要靠它标记「这一批是哪个源给的」。
function subtitleJobs(q) {
  q = str(q).trim().slice(0, 100);
  const jobs = [];
  if (!q) return { q, jobs };
  if (subCfg.xunlei) jobs.push({ source: 'xunlei', p: searchXunlei(q).catch(() => []) });
  if (subCfg.assrt.enabled && subCfg.assrt.token) jobs.push({ source: 'assrt', p: searchAssrt(q, subCfg.assrt.token).catch(() => []) });
  if (subCfg.opensubtitles.enabled && subCfg.opensubtitles.apiKey) jobs.push({ source: 'opensubtitles', p: searchOpensubtitles(q, subCfg.opensubtitles.apiKey).catch(() => []) });
  return { q, jobs };
}
async function subtitleSearch(q) {
  const { jobs } = subtitleJobs(q);
  return (await Promise.all(jobs.map(j => j.p))).flat();
}
// 流式版: NDJSON, 哪个源先回来就先写一行 { source, results }, 收尾 { done: true }。
// 前端拿到第一行就能把字幕挂上去, 不用等最慢的那个源 (没填 token 的源本来就不在列表里, 默认只有迅雷, 一个来回)。
// 开头先报一次 { sources: [...] } (这次都问了哪些源), 每个源不管有没有结果都回一行 —— 前端靠这个知道
// 「首选源已经搜过、只是没结果」, 不用空等。
async function subtitleSearchStream(res, q) {
  const { jobs } = subtitleJobs(q);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  const emit = o => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
  const beat = setInterval(() => emit({ ping: 1 }), 8000);
  emit({ q, sources: jobs.map(j => j.source) });
  try {
    await Promise.all(jobs.map(async j => { let results = []; try { results = await j.p; } catch {} emit({ source: j.source, results: results || [] }); }));
  } catch (e) { emit({ error: e.message || String(e) }); }
  clearInterval(beat);
  emit({ done: true });
  res.end();
}
// source + (url+ext 直给, 比如迅雷) 或 id (还要再查一次详情才有下载地址, 比如 assrt / opensubtitles)。下载好转成 vtt 缓存到磁盘 (按下载地址算, 同一个字幕不会重复转)。
async function subtitleFetch({ source, url, ext, id }) {
  ext = str(ext || 'srt').toLowerCase();
  let buf;   // 有些来源 (比如 assrt 的 zip 包) 在「找地址」这一步就已经顺手把内容解出来了, 不用再走一次下载
  if (source === 'xunlei') { if (!url || !XUNLEI_SUB_HOST.test(new URL(url).hostname)) return { error: '地址不对' }; }
  else if (source === 'assrt') {
    if (!subCfg.assrt.enabled || !subCfg.assrt.token) return { error: '没配置射手网(伪) Token' };
    const r = await assrtResolve(id, subCfg.assrt.token);
    if (r.error) return r;
    ext = r.ext; if (r.data) buf = r.data; else url = r.url;
  } else if (source === 'opensubtitles') { if (!subCfg.opensubtitles.enabled || !subCfg.opensubtitles.apiKey) return { error: '没配置 OpenSubtitles Api-Key' }; url = await opensubtitlesDownloadUrl(id, subCfg.opensubtitles.apiKey); }
  else return { error: '不认识的字幕源' };
  let cache = '';
  if (!buf) {
    if (!/^https?:\/\//.test(url || '')) return { error: '没找到下载地址' };
    cache = subCacheFile(url);
    const hit = await fsp.readFile(cache, 'utf8').catch(() => null);
    if (hit != null) return { vtt: hit };
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) return { error: '下载失败 (' + r.status + ')' };
      buf = Buffer.from(await r.arrayBuffer());
    } catch (e) { return { error: '下载失败：' + (e.message || e) }; }
  }
  if (buf.length > 2e6) return { error: '字幕文件太大' };
  const vtt = subToVtt(ext, buf);
  if (cache) fsp.writeFile(cache, vtt).catch(() => {});
  return { vtt };
}
// ---- 成人资源: 默认字幕按番号精确匹配, 再在简体里挑字数最多的那条 ----
// 迅雷的字幕库是网友上传的: 同一个番号常有好几条 (简 / 繁 / 机翻 / 干脆是邻居番号的), 光看「源 + 语言标签」挑会挂错片 ——
// languages 经常是空的或者只写「中文」, 名字里带不带番号也说明不了内容对不对。
// 所以这里把候选的正文真的下下来数一遍: 名字能对上番号 + 中文够多 + 简体字占多数, 再按字数最多取一条。
const SUB_PICK_N = 6;              // 最多下几条正文来比 (每条一个请求, 太多就慢了)
const SUB_PICK_BUDGET = 7000;       // 整个挑选的总预算, 超了就拿手上已经数完的
const SUB_PICK_TTL = 10 * 60e3;     // 同一个番号挑出来的结果记 10 分钟 (换集 / 重进播放器不用重新比)
const subEscRe = s => str(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 番号 → 用来在候选名字里找它的正则。分隔符不参与比较 (上传者常写成 SSIS001 / SSIS.001 / SSIS 001, 都是同一个番号),
// 但数字后面不能再跟数字: 不然 SSIS-001 会连 SSIS-0012 / SSIS-0010 这些别的片一起命中。
function subCodeRe(code) {
  const m = /^(.+)-(\d+)$/.exec(str(code).toUpperCase().trim());
  if (!m) return null;
  const head = m[1].split('-').map(subEscRe).join('[\\s._-]*');
  const nums = [...new Set([m[2], m[2].replace(/^0+/, '') || '0'])].sort((a, b) => b.length - a.length).map(subEscRe).join('|');
  return new RegExp(`(?:^|[^A-Z]|\\d(?=[A-Z]))${head}[\\s._-]*(?:${nums})(?![0-9])`, 'i');
}
// 常用繁简对照表 (每两个字符一对: 繁 简)。判断整篇是简体还是繁体就靠两边各自出现多少次 ——
// 比语言标签可靠得多, 而且不用引一份完整的转换表 (这里只做统计, 不做转换)。
const TRAD_SIMP = '這这們们說说時时會会個个國国學学沒没現现過过開开關关愛爱與与為为對对頭头點点麼么樣样紀纪'
  + '實实聽听讓让覺觉邊边問问題题嗎吗媽妈歡欢經经濟济應应該该後后從从兩两畫画電电車车東东風风飛飞馬马鳥鸟魚鱼'
  + '龍龙门门長长陽阳陰阴際际陸陆隊队階阶隨随險险難难靈灵頁页項项順顺須须顏颜願愿類类餘余驗验體体發发鬥斗鬧闹'
  + '麗丽黨党齊齐齒齿龜龟兒儿萬万專专業业絲丝嚴严豐丰臨临舉举義义烏乌樂乐喬乔習习鄉乡書书買买亂乱爭争於于虧亏'
  + '雲云亞亚產产親亲億亿僅仅倉仓儀仪價价眾众優优偉伟傳传傷伤倫伦偽伪俠侠侶侣偵侦側侧僑侨儉俭債债傾倾償偿燈灯'
  + '牆墙場场塊块壞坏壓压壯壮聲声處处備备復复憶忆態态慣惯慮虑慶庆憂忧憐怜戰战戲戏戶户掃扫掛挂採采換换揮挥損损'
  + '搖摇搶抢撫抚攝摄擺摆攜携敵敌數数斷断無无舊旧榮荣標标機机橫横檢检權权欄栏殺杀氣气決决況况淚泪淨净淺浅減减'
  + '測测湯汤溫温滅灭滿满漢汉潔洁濕湿營营燒烧爺爷獨独獎奖環环畢毕異异當当療疗盤盘監监盡尽礙碍確确礎础禮礼禍祸'
  + '離离種种積积稱称穩稳窮穷竊窃競竞筆笔節节範范築筑簡简簽签籃篮籌筹綁绑綜综綠绿緊紧練练組组細细終终絕绝統统'
  + '給给費费貼贴資资賊贼賓宾賞赏賠赔賢贤賣卖質质賴赖贊赞趕赶跡迹蹤踪軍军輕轻載载輸输辦办農农遞递遠远適适選选'
  + '還还郵邮醫医釋释鐘钟鋼钢錯错錄录鏡镜鐵铁閉闭閃闪閱阅陣阵隻只雞鸡靜静頂顶頓顿預预領领頻频顆颗飄飘飯饭飲饮'
  + '飾饰駕驾騙骗驚惊髒脏鬆松魯鲁髮发';
const TRAD_SET = new Set(), SIMP_SET = new Set();
for (let i = 0; i + 1 < TRAD_SIMP.length; i += 2) { TRAD_SET.add(TRAD_SIMP[i]); SIMP_SET.add(TRAD_SIMP[i + 1]); }
const CJK_CH = /[\u3400-\u4dbf\u4e00-\u9fff]/;
// 字幕正文 → 中文字数 + 简繁信号 (只数 cue 里的字, 时间轴 / 序号行 / 标签不算)
function subTextStats(vtt) {
  let cjk = 0, trad = 0, simp = 0;
  for (const raw of str(vtt).split('\n')) {
    const s = raw.trim();
    if (!s || s === 'WEBVTT' || /-->/.test(s) || /^\d+$/.test(s) || /^(NOTE|STYLE|REGION)\b/.test(s)) continue;
    for (const ch of s.replace(/<[^>]*>/g, '')) {
      if (!CJK_CH.test(ch)) continue;
      cjk++;
      if (TRAD_SET.has(ch) && !SIMP_SET.has(ch)) trad++;
      else if (SIMP_SET.has(ch) && !TRAD_SET.has(ch)) simp++;
    }
  }
  return { cjk, trad, simp };
}
const subPickCache = new Map();
async function subtitlePick(code, name) {
  code = str(code).toUpperCase().trim() || javCode(name);
  if (!code) return null;
  const ck = code + '|' + str(name).slice(0, 48);
  const hit = subPickCache.get(ck);
  if (hit && Date.now() - hit.at < SUB_PICK_TTL) return hit.val;
  const re = subCodeRe(code);
  let list = [];
  try { list = await subtitleSearch(code); } catch { list = []; }   // 番号本身当关键词搜一次
  const usable = (list || []).filter(x => x && (x.url || x.id));
  if (!usable.length) { subPickCache.set(ck, { at: Date.now(), val: null }); return null; }
  // 只认名字里对得上番号的候选。迅雷按番号搜经常回一堆别的片 (比如搜 SSIS-001, 回来全是某剧的 SSS01E01),
  // 这种下下来再比字数, 只会挑出一条「别的片的、字数最多的」字幕 —— 挂上去剧情全不对, 比没有字幕还糟。
  // 所以一条都对不上就直接说没有 (前端这时不再退回去硬挑), 让用户自己在面板里选。
  const codeHit = re ? usable.filter(x => re.test(str(x.name))) : usable;
  if (!codeHit.length) {
    const val = { pick: null, code, reason: 'no-code-match', tried: usable.length };
    subPickCache.set(ck, { at: Date.now(), val });
    return val;
  }
  // 再排「值不值得下」: 迅雷 > 语言看着像中文。只下前几条, 剩下的当兜底不用。
  const zhHint = l => /中|简|繁|双|chinese|chi|chs|cht|zh/i.test(str(l)) ? 0
    : /英|日|韩|english|japanese|korean|eng|jpn|kor/i.test(str(l)) ? 2 : 1;
  const rank = x => (x.source === 'xunlei' ? 0 : 2) + zhHint(x.lang);
  const top = codeHit.slice().sort((a, b) => rank(a) - rank(b)).slice(0, SUB_PICK_N);
  const deadline = Date.now() + SUB_PICK_BUDGET;
  const scored = [];
  await Promise.all(top.map(async x => {
    const left = Math.max(600, deadline - Date.now());
    const r = await Promise.race([
      subtitleFetch({ source: x.source, url: x.url || '', ext: x.ext || '', id: x.id || '' }).catch(() => null),
      new Promise(ok => { const t = setTimeout(() => ok(null), left); t.unref?.(); }),
    ]);
    if (!r || !r.vtt) return;
    const s = subTextStats(r.vtt);
    if (s.cjk < 20) return;                       // 没中文字幕 (英 / 日 / 空壳) 当默认等于没开
    scored.push({ x, ...s });
  }));
  if (!scored.length) { subPickCache.set(ck, { at: Date.now(), val: null }); return null; }
  // 简体判定: 繁体字不比简体信号多 (留两个字容错) 就算简体 —— 繁体条目几乎每句都有 這 / 們 / 說 这类字,
  // 简体条目里那些「只 / 后 / 云」的少量误判扳不回来。
  const isSimp = s => s.trad <= s.simp + 2;
  // 一层层退: 迅雷+简体 → 迅雷 → 简体 → 全都要; 同一层里取字数最多的 (字数一样再比简体字多少)
  const pool = [
    scored.filter(s => s.x.source === 'xunlei' && isSimp(s)),
    scored.filter(s => s.x.source === 'xunlei'),
    scored.filter(isSimp),
    scored,
  ].find(b => b.length);
  pool.sort((a, b) => b.cjk - a.cjk || b.simp - a.simp);
  const best = pool[0];
  const val = {
    pick: { source: best.x.source, url: best.x.url || '', ext: best.x.ext || 'srt', id: best.x.id || '', lang: best.x.lang || '', name: best.x.name || '' },
    code, cjk: best.cjk, trad: best.trad, simp: best.simp, tried: scored.length,
  };
  if (subPickCache.size > 200) subPickCache.clear();   // 就一个内存小抄, 别无限长
  subPickCache.set(ck, { at: Date.now(), val });
  return val;
}


const LOCAL_DEFAULT = { enabled: true, name: '本地媒体', exts: ['mp4', 'mkv', 'avi', 'mov', 'm4v', 'webm', 'flv', 'wmv', 'rmvb', 'ts', 'm2ts', 'mts'], rescan: 60, dirs: [] };
// .ts / .mts 同时是 TypeScript 的后缀：扫描时按文件内容判断 (见 isMpegTs)，真的是 MPEG-TS 视频才收，所以这几个后缀始终开着，不会把代码当视频。
const SNIFFED_EXT = ['ts', 'm2ts', 'mts'];
const SKIP_NAME = /^(\.|node_modules$|recycler$|@eaDir$|#recycle$|\$recycle\.bin$|system volume information$|lost\+found$|samples?$|extras?$|featurettes$)/i;
const SKIP_SAMPLE = /(^|[\s._-])sample\.\w+$/i;
const IMG_RE = /\.(jpe?g|png|webp)$/i;
const POSTERS = ['poster', 'folder', 'cover', 'movie', 'show', 'fanart', 'thumb', 'landscape'];

function normDirs(list) {
  const dirs = [];
  for (const d of Array.isArray(list) ? list : []) {
    let p = str(d && d.path).trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim(); // Windows "复制为路径" wraps it in quotes
    if (p === '~' || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
    if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
    if (!p || !path.isAbsolute(p)) continue;
    dirs.push({ path: path.resolve(p), name: str(d.name).trim().slice(0, 30), ...(Number(d.sub) ? { sub: 1 } : {}),
      ...(Number(d.flat) ? { flat: 1 } : {}), ...(Number(d.kids) ? { kids: 1 } : {}), ...(Number(d.adult) ? { adult: 1 } : {}) });
  }
  return dirs;
}
// 本地媒体可以有多个源: sources = [{ id: 'local' | 'local2' …, name, enabled, kids?, adult?, dirs }]。
// 源自己的 少儿 / 成人 标记管它下面所有目录 (整体定级), 目录自己的标记还在 (成人 = 任一为成人; 少儿 = 源标了, 或这个分类的目录都标了)。
// 旧配置是单个源 { name, enabled, dirs }，读进来当作第一个源 (id local)。
function normLocal(c) {
  c = c && typeof c === 'object' ? c : {};
  const extList = Array.isArray(c.exts) ? c.exts : str(c.exts).split(/[\s,，;；]+/);
  const exts = [...new Set([...extList.map(e => str(e).trim().toLowerCase().replace(/^\./, '')).filter(e => MEDIA_EXT.has(e)), ...SNIFFED_EXT])];
  const raw = Array.isArray(c.sources) ? c.sources : [{ id: 'local', name: c.name, enabled: c.enabled, dirs: c.dirs }];
  const used = new Set(), sources = [];
  for (const s of raw.slice(0, 20)) {
    if (!s || typeof s !== 'object') continue;
    let id = str(s.id).trim();
    if (!LOCAL_KEY.test(id) || used.has(id)) id = '';
    if (!id) { if (!used.has('local')) id = 'local'; else for (let n = 2; !id; n++) if (!used.has('local' + n)) id = 'local' + n; }
    used.add(id);
    const adult = Number(s.adult) ? 1 : 0, kids = !adult && Number(s.kids) ? 1 : 0;
    sources.push({ id, name: str(s.name).trim().slice(0, 20) || (id === 'local' ? LOCAL_DEFAULT.name : `${LOCAL_DEFAULT.name} ${id.slice(5)}`),
      enabled: s.enabled !== false, ...(kids ? { kids } : {}), ...(adult ? { adult } : {}), dirs: normDirs(s.dirs) });
  }
  if (!sources.length) sources.push({ id: 'local', name: LOCAL_DEFAULT.name, enabled: true, dirs: [] });
  const rescan = Math.round(Number(c.rescan ?? LOCAL_DEFAULT.rescan));
  return { exts: exts.length > SNIFFED_EXT.length ? exts : LOCAL_DEFAULT.exts, rescan: Math.max(0, Math.min(rescan || 0, 1440)), sources,
    // 以下是算出来的 (不写进文件): 有没有开着的源 / 所有开着的源的目录 (带上所属源)
    enabled: sources.some(s => s.enabled && s.dirs.length),
    dirs: sources.filter(s => s.enabled).flatMap(s => s.dirs.map(d => ({ ...d, src: s.id }))) };
}
const localPersist = c => ({ exts: c.exts, rescan: c.rescan, sources: c.sources });
const localView = c => localPersist(c);
function readLocalCfg() { return normLocal(readJson(LOCAL_CFG, LOCAL_DEFAULT)); }
let localCfg = readLocalCfg();

let localSnap = { mtime: -1, cats: [], items: [], byItem: new Map(), byFile: new Map(), catById: new Map() };
function localIndex() {
  let mtime = -1;
  try { mtime = fs.statSync(LOCAL_INDEX).mtimeMs; } catch {}
  if (mtime !== localSnap.mtime) {
    const idx = readJson(LOCAL_INDEX, {}) || {};
    const cats = idx.cats || [], items = idx.items || [];
    const byItem = new Map(), byFile = new Map();
    for (const it of items) { byItem.set(it.id, it); for (const f of it.files) byFile.set(f.id, { ...f, item: it }); }
    localSnap = { mtime, cats, items, byItem, byFile, catById: new Map(cats.map(c => [c.id, c])) };
  }
  return localSnap;
}
const localSrcOf = c => localCfg.sources.find(x => x.id === ((c && c.src) || 'local'));
// 一个分类的最终定级: 所属源标了成人 → 成人; 源标了少儿或这个分类的目录都标了少儿 → 少儿。
const catAdult = c => !!c && (!!c.adult || !!localSrcOf(c)?.adult);
const catKids = c => !!c && (!!c.kids || !!localSrcOf(c)?.kids) && !catAdult(c);
// 儿童: only 少儿 ones; 标准: everything but 成人; 全部: all. 源停用 / 被删掉了，它的分类也不可见。
const localCatOk = c => { const src = c && localSrcOf(c); if (!src || !src.enabled) return false; return safety.level === 'all' || (safety.level === 'kids' ? catKids(c) : !catAdult(c)); };
// 每个本地源是一个点播源 (key = 源 id)；这个级别下一个分类也看不到的源不出现。
function localSites() {
  const snap = localIndex(), out = [];
  for (const s of localCfg.sources) {
    if (!s.enabled || !s.dirs.length || !snap.cats.some(c => (c.src || 'local') === s.id && localCatOk(c))) continue;
    out.push({ key: s.id, name: s.name, type: 1, api: '', local: 1, ...(safety.level === 'kids' || s.kids ? { kids: 1 } : {}), ...(s.adult ? { adult: 1 } : {}) });
  }
  return out;
}

const LOCAL_PAGE = 30;
const fmtBytes = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1e6)) + ' MB';
// base '' = this web app (relative urls, HLS for what browsers can't play); 'http://host' = external CMS clients.
function localCms(params, base, srcId) {
  const snap = localIndex();
  // 分类标签 (首页「全部分类」那一排 / 分类栏) 的顺序就在这里定: 返回前整体排一遍。
  // 索引落盘时也排过, 但索引可能是老版本代码扫出来的 (或者刚升级还没重扫), 不排的话又是按目录扫描顺序 → 看着像没排序。
  const cats = (localCfg.enabled ? snap.cats.filter(c => localCatOk(c) && (!srcId || (c.src || 'local') === srcId)) : [])
    .sort((a, b) => CAT_CMP(a.name, b.name) || natural(a.name, b.name) || natural(a.src || '', b.src || ''));
  const ok = new Set(cats.map(c => c.id));
  const ids = str(params.ids).split(',').map(s => s.trim()).filter(Boolean);
  let list;
  if (ids.length) list = ids.map(i => snap.byItem.get(i)).filter(it => it && ok.has(it.cat));
  else {
    const t = str(params.t), wd = str(params.wd).trim().toLowerCase();
    list = snap.items.filter(it => ok.has(it.cat) && (!t || it.cat === t)
      && (!wd || it.name.toLowerCase().includes(wd) || str(it.actor).toLowerCase().includes(wd)));
  }
  // 按文件大小 / 更新时间整库排序 (本地索引就在手上, 不用像远程源那样只排已加载的几页)。
  // 「最近更新」(倒序) 索引落盘时已经是这个顺序, 这里只需要处理正序。
  const by = str(params.by);
  if (!ids.length && (by === 'size' || by === 'size_asc')) {
    const sz = new Map(list.map(it => [it, it.files.reduce((n, f) => n + f.size, 0)]));
    const dir = by === 'size_asc' ? 1 : -1;
    list = [...list].sort((a, b) => dir * (sz.get(a) - sz.get(b)));
  }
  if (!ids.length && by === 'time_asc') list = [...list].sort((a, b) => (a.mtime || 0) - (b.mtime || 0));
  const pg = Math.max(1, Number(params.pg) || 1);
  const page = ids.length ? list : list.slice((pg - 1) * LOCAL_PAGE, pg * LOCAL_PAGE);
  return { code: 1, msg: '数据列表', page: pg, pagecount: Math.max(1, Math.ceil(list.length / LOCAL_PAGE)), limit: String(LOCAL_PAGE),
    total: list.length, class: cats.map(c => ({ type_id: c.id, type_pid: 0, type_name: c.name })),
    list: page.map(it => localVod(it, snap.catById.get(it.cat)?.name || '', base)) };
}
function localVod(it, type, base) {
  const url = f => (base || BROWSER_EXT.has(f.ext) || !FFMPEG) ? `${base}/media/f/${f.id}.${f.ext}` : `/media/h/${f.id}/index.m3u8`;
  const size = it.files.reduce((n, f) => n + f.size, 0);
  return { vod_id: it.id, vod_name: it.name, vod_pic: (it.pic || FFMPEG) ? `${base}/media/p/${it.id}?v=${hashId(it.pic + '|' + it.mtime + '|' + it.files.length, 6)}` : '', type_id: it.cat, type_name: type,
    vod_year: it.year || '', vod_actor: it.actor || '', vod_director: it.director || '',
    vod_remarks: it.files.length > 1 ? `${it.files.length}集` : fmtBytes(size), vod_version: it.quality || '',
    vod_content: it.plot || `${it.files.length} 个文件 · ${fmtBytes(size)}`,
    vod_time: new Date(it.mtime).toISOString().replace('T', ' ').slice(0, 19),
    vod_size: size,   // 整部 (所有集) 的字节数: 列表页可以按大小排
    vod_play_from: '本地', vod_play_url: it.files.map(f => `${f.name}$${url(f)}`).join('#') };
}

// ---- scanning (media process) ----
const natural = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
const hashId = (s, n) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
// Category identity: same-named folders merge regardless of case, surrounding spaces or unicode form (NFC/NFD from NAS/macOS).
const catId = (name, src) => hashId('c|' + (src && src !== 'local' ? src + '|' : '') + str(name).normalize('NFC').trim().toLowerCase(), 8);   // 第一个源 (local) 的分类 id 和以前一样; 别的源各算各的，同名分类不跨源合并
// 分类名就是目录名 (原样, 不剥前缀: `01-电影` 就叫「01-电影」, 前缀是用户自己的排序手段)
// 分类顺序: 按目录名排 —— 汉字按拼音 (localeCompare 的 zh-CN 对汉字其实是按部首/编码, 中文用户看着就是「乱序」), 数字按大小, 英文不分大小写
const CAT_CMP = new Intl.Collator('zh-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' }).compare;
const noDelim = s => str(s).replace(/[$#]+/g, ' ').trim(); // $ and # separate episodes in 苹果CMS play lists
const SEASON = /^(?:season|series|s)[\s._-]*(\d{1,2})$|^第\s*([一二三四五六七八九十\d]+)\s*季$/i;
const EP_MARK = /S\d{1,2}[\s._-]?E\d{1,3}|第\s*\d+\s*[集话話期]|(^|[^a-z])EP?[\s._-]?\d{1,3}(\D|$)/i;
const RELEASE = /\s(2160p|1080[pi]|720p|480p|4k|uhd|blu-?ray|bdrip|web-?dl|webrip|hdtv|hdrip|dvdrip|remux|x26[45]|h\.?26[45]|hevc|avc|10bit|hdr|dts|aac|ac3|atmos)\b.*$/i;

const CODE_PROJECT = /^(package\.json|tsconfig(\..+)?\.json|deno\.jsonc?|pnpm-lock\.yaml|yarn\.lock|package-lock\.json)$/i;
const AMBIGUOUS_EXT = new Set(['ts', 'mts']);
// All scan I/O goes through one gate: many requests in flight hide NAS (SMB/NFS) latency, but not unbounded.
const IO_LIMIT = Math.max(8, Math.min(Number(process.env.SCAN_IO) || 24, 64));
let ioBusy = 0; const ioWait = [];
async function io(fn) {
  if (ioBusy >= IO_LIMIT) await new Promise(ok => ioWait.push(ok));
  ioBusy++;
  try { return await fn(); } finally { ioBusy--; ioWait.shift()?.(); }
}
// MPEG-TS = 188-byte packets (192 with a 4-byte timestamp, m2ts) that each start with sync byte 0x47.
// 真正的 MPEG-TS: 每 188 字节 (m2ts 是 192, 前面多 4 字节时间戳) 有一个 0x47 同步字节。录制 / 截取的文件开头可能不对齐，
// 所以在前 ~200 字节里找第一个对齐点，要求连续 5 个同步字节。TypeScript 源码是文本，不会满足。
async function isMpegTs(file) {
  let fh;
  try {
    fh = await io(() => fsp.open(file));
    const b = Buffer.alloc(1400);
    const { bytesRead } = await io(() => fh.read(b, 0, b.length, 0));
    if (bytesRead < 188 * 2) return false;
    for (const step of [188, 192]) {
      for (let o = 0; o < Math.min(step + 4, bytesRead); o++) {
        if (b[o] !== 0x47) continue;
        let n = 0;
        while (o + n * step < bytesRead && b[o + n * step] === 0x47) n++;
        const need = Math.min(5, Math.floor((bytesRead - o - 1) / step) + 1);
        if (n >= need && n >= 2) return true;
      }
    }
    return false;
  } catch { return false; } finally { await fh?.close().catch(() => {}); }
}

async function walkMedia(dir, exts, out, deep, depth = 0) {
  let ents;
  try { ents = await io(() => fsp.readdir(dir, { withFileTypes: true })); } catch { return; }
  const g = { dir, files: [], images: [], nfos: [] }, subs = [], maybe = [];
  for (const e of ents) {
    if (SKIP_NAME.test(e.name)) continue;
    if (e.isDirectory()) { subs.push(e.name); continue; } // symlinked folders are not followed (no loops)
    if (!e.isFile() && !e.isSymbolicLink()) continue;
    const ext = path.extname(e.name).slice(1).toLowerCase();
    if (CODE_PROJECT.test(e.name)) return; // a source tree, not a media folder: .ts here is TypeScript
    if (exts.has(ext)) { if (!SKIP_SAMPLE.test(e.name)) (AMBIGUOUS_EXT.has(ext) ? maybe : g.files).push(e.name); }
    else if (IMG_RE.test(e.name)) g.images.push(e.name);
    else if (/\.nfo$/i.test(e.name)) g.nfos.push(e.name);
  }
  // .ts / .mts are also TypeScript: keep only files that really are MPEG transport streams.
  for (const f of await Promise.all(maybe.map(async f => (await isMpegTs(path.join(dir, f))) ? f : ''))) if (f) g.files.push(f);
  if (g.files.length) out.push(g);
  if (deep && depth < 8) await Promise.all(subs.map(s => walkMedia(path.join(dir, s), exts, out, deep, depth + 1)));
}

function titleOf(raw) {
  let s = raw.replace(/^(\s*(\[[^\]]*\]|【[^】]*】))+\s*/, '');
  if (!/\s/.test(s) && /[._]/.test(s)) s = s.replace(/[._]+/g, ' ');
  let year = '';
  const m = /^(.+)[\s(\[（]+((?:19|20)\d{2})(?=$|[\s)\]）])/.exec(s);
  if (m && m[1].trim()) { s = m[1]; year = m[2]; }
  s = s.replace(RELEASE, '').replace(/[\s(\[（-]+$/, '').trim();
  return { name: noDelim(s) || noDelim(raw), year, quality: qualityOf(raw) };
}
function commonAffix(bases) {
  let pre = bases[0], suf = bases[0];
  for (const b of bases) {
    while (pre && !b.startsWith(pre)) pre = pre.slice(0, -1);
    while (suf && !b.endsWith(suf)) suf = suf.slice(1);
  }
  pre = pre.replace(/\d+$/, ''); suf = suf.replace(/^\d+/, ''); // never cut into the episode number
  if (pre.length + suf.length >= Math.min(...bases.map(b => b.length))) suf = '';
  return [pre, suf];
}
// Episodes: most names carry a marker (S01E02, 第3集, EP04), or the part that differs is a run of
// close numbers. "ABC-123 / ABC-456" in one folder are separate titles, not episodes.
function isSeries(bases) {
  if (bases.filter(b => EP_MARK.test(b)).length * 2 >= bases.length) return true;
  const [pre, suf] = commonAffix(bases);
  const nums = bases.map(b => /^\D{0,2}(\d{1,3})(?!\d)/.exec(b.slice(pre.length, b.length - suf.length)));
  if (nums.some(n => !n)) return false;
  const v = nums.map(n => Number(n[1]));
  return Math.max(...v) - Math.min(...v) < bases.length * 2;
}
function epNames(bases) {
  const se = bases.map(b => /S(\d{1,2})[\s._-]?E(\d{1,3})/i.exec(b));
  if (se.every(Boolean)) {
    const multi = new Set(se.map(m => +m[1])).size > 1;
    return se.map(m => multi ? `S${+m[1]}E${+m[2]}` : `第${+m[2]}集`);
  }
  const [pre, suf] = commonAffix(bases);
  return bases.map(b => {
    const x = b.slice(pre.length, b.length - suf.length).replace(/^[\s._\-–—]+|[\s._\-–—]+$/g, '');
    const n = /^(?:EP?|第)?\s*(\d{1,4})\s*[集话話期]?$/i.exec(x);
    return noDelim(n ? `第${+n[1]}集` : x || b);
  });
}
function pickImage(images, base) {
  const named = images.map(i => [i, i.toLowerCase().replace(IMG_RE, '')]);
  if (base) {
    const b = base.toLowerCase();
    return (named.find(([, n]) => n === b) || named.find(([, n]) => [b + '-poster', b + '.poster', b + '-thumb', b + '-fanart'].includes(n)) || [''])[0];
  }
  for (const p of POSTERS) { const hit = named.find(([, n]) => n === p); if (hit) return hit[0]; }
  return named.length ? named[0][0] : '';
}
async function readNfo(file) {
  let x;
  try {
    const fh = await io(() => fsp.open(file));
    try { const b = Buffer.alloc(256e3); const { bytesRead } = await io(() => fh.read(b, 0, b.length, 0)); x = b.subarray(0, bytesRead).toString('utf8'); }
    finally { await fh.close(); }
  } catch { return null; }
  const tag = t => { const m = new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, 'i').exec(x); return m ? clean(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')) : ''; };
  const actors = [...x.matchAll(/<actor>[\s\S]*?<name>([\s\S]*?)<\/name>/gi)].map(m => noDelim(clean(m[1]))).filter(Boolean);
  const directors = [...x.matchAll(/<director[^>]*>([\s\S]*?)<\/director>/gi)].map(m => noDelim(clean(m[1]))).filter(Boolean);
  return { title: noDelim(tag('title')), plot: tag('plot') || tag('outline'), year: (/\d{4}/.exec(tag('year') || tag('premiered')) || [''])[0],
    actor: [...new Set(actors)].slice(0, 30).join(','), director: [...new Set(directors)].join(',') };
}

// One folder's media files → titles.
async function groupItems(g, root, cat, flat) {
  const stats = await Promise.all(g.files.map(f => io(() => fsp.stat(path.join(g.dir, f))).catch(() => null)));
  const entries = g.files.map((f, i) => ({ f, st: stats[i] })).filter(x => x.st && x.st.isFile()).sort((a, b) => natural(a.f, b.f));
  if (!entries.length) return [];
  const bases = entries.map(x => x.f.replace(/\.[^.]+$/, ''));
  const rec = (x, name) => ({ id: hashId('f|' + path.join(g.dir, x.f), 16), path: path.join(g.dir, x.f),
    ext: path.extname(x.f).slice(1).toLowerCase(), size: x.st.size, name });
  const nfoFor = base => { const n = g.nfos.find(n => n.toLowerCase() === base.toLowerCase() + '.nfo'); return n ? readNfo(path.join(g.dir, n)) : null; };
  const make = (key, t, nfo, files, pic, mtime) => ({ id: hashId('i|' + key, 12), name: nfo?.title || t.name, year: nfo?.year || t.year, cat, quality: t.quality || qualityOf(path.basename(files[0].path)),
    pic: pic ? path.join(g.dir, pic) : '', plot: nfo?.plot || '', actor: nfo?.actor || '', director: nfo?.director || '', mtime, files,
    ...(files.length > 1 || key === g.dir ? { _dir: 1 } : {}) });
  // Files lying directly in a category folder are always titles of their own.
  if (g.dir !== root && !flat && (entries.length === 1 || isSeries(bases))) {
    const folder = path.basename(g.dir), season = SEASON.exec(folder);
    const t = titleOf(season ? path.basename(path.dirname(g.dir)) : folder);
    if (season) t.name += ` 第${season[1] || season[2]}季`;
    const nfoName = g.nfos.find(n => /^(tvshow|movie)\.nfo$/i.test(n)) || (g.nfos.length === 1 ? g.nfos[0] : '');
    const nfo = season ? null : nfoName ? await readNfo(path.join(g.dir, nfoName)) : null;
    const names = entries.length === 1 ? ['正片'] : epNames(bases);
    return [make(g.dir, t, nfo, entries.map((x, i) => rec(x, names[i])), pickImage(g.images, ''), Math.max(...entries.map(x => x.st.mtimeMs)))];
  }
  return Promise.all(entries.map(async (x, i) => make(path.join(g.dir, x.f), titleOf(bases[i]), await nfoFor(bases[i]), [rec(x, '正片')],
    pickImage(g.images, bases[i]), x.st.mtimeMs)));
}

let localScan = { running: false, at: 0, ms: 0, items: 0, files: 0, dirs: [], error: '' };
let scanQueued = false;
async function scanLocal() {
  if (localScan.running) { scanQueued = true; return; }
  const t0 = Date.now(), cfg = localCfg, exts = new Set(cfg.exts);
  const cats = new Map(), items = new Map(), merged = new Map(), dirs = [];
  localScan = { ...localScan, running: true, dirs, error: '' };
  try {
    // Every configured folder and category root is scanned in parallel (I/O is gated by io()); results are
    // merged afterwards in configuration order so the outcome doesn't depend on which finished first.
    const perDir = await Promise.all(cfg.dirs.map(async d => {
      const ds = { path: d.path, src: d.src, items: 0, files: 0, error: '' };
      dirs.push(ds);
      const st = await io(() => fsp.stat(d.path)).catch(() => null);
      if (!st || !st.isDirectory()) { ds.error = '目录不存在或没有权限'; return []; }
      const own = d.name || path.basename(d.path) || d.path;
      const roots = [];
      if (d.sub) {
        const subs = [];
        for (const e of await io(() => fsp.readdir(d.path, { withFileTypes: true })).catch(() => [])) {
          if (e.isDirectory() && !SKIP_NAME.test(e.name)) subs.push(e.name);
        }
        // 分类顺序跟目录名走 (汉字拼音 / 数字大小 / 英文不分大小写), 不再跟 readdir 的返回顺序走;
        // 名字原样当分类名, `01-电影` 就是「01-电影」, 想让某个分类靠前就靠前缀, 不剥。
        subs.sort((a, b) => CAT_CMP(a, b) || natural(a, b));
        for (const s of subs) roots.push({ dir: path.join(d.path, s), cat: s, deep: true });
        roots.push({ dir: d.path, cat: own, deep: false }); // loose files in the folder itself
      } else roots.push({ dir: d.path, cat: own, deep: true });
      return Promise.all(roots.map(async r => {
        const groups = [];
        await walkMedia(r.dir, exts, groups, r.deep);
        groups.sort((a, b) => natural(a.dir, b.dir));
        const found = (await Promise.all(groups.map(g => groupItems(g, r.dir, catId(r.cat, d.src), d.flat)))).flat();
        for (const it of found) { ds.items++; ds.files += it.files.length; }
        return { d, r, found };
      }));
    }));
    for (const res of perDir.flat()) {
      if (!res.found.length) continue;
      const { d, r } = res;
      // The same name from several folders is one category: 成人 if any of them is, 少儿 only if all are.
      const id = catId(r.cat, d.src);
      const c = cats.get(id) || { id, name: r.cat, src: d.src, adult: 0, kids: 1 };
      if (d.adult) c.adult = 1;
      if (!d.kids) c.kids = 0;
      cats.set(id, c);
      for (const it of res.found) {
        if (items.has(it.id)) continue;
        // Same-named series folders (in several folders / same-named subfolders) are one title: merge their episodes.
        const mk = it._dir ? `${it.cat}|${it.name.toLowerCase()}|${it.year}` : '';
        const prev = mk && merged.get(mk);
        if (prev) {
          prev.files.push(...it.files);
          prev.files.sort((a, b) => natural(a.name, b.name) || natural(a.path, b.path));
          prev.mtime = Math.max(prev.mtime, it.mtime);
          prev.pic = prev.pic || it.pic; prev.plot = prev.plot || it.plot; prev.actor = prev.actor || it.actor; prev.director = prev.director || it.director;
          continue;
        }
        items.set(it.id, it);
        if (mk) merged.set(mk, it);
      }
    }
    for (const it of items.values()) delete it._dir;
    const list = [...items.values()].sort((a, b) => b.mtime - a.mtime);
    const used = new Set(list.map(it => it.cat));
    // 分类整体按名字排一遍: 上面每个根目录内部是有序的, 但多个本地源 / 多个目录 / 目录里散落的片子这一档
    // 是各自成段拼进来的, 不整体排就会「第一个目录的一堆 → 第二个目录的一堆」, 看着还是乱。
    const catList = [...cats.values()].filter(c => used.has(c.id))
      .sort((a, b) => CAT_CMP(a.name, b.name) || natural(a.name, b.name) || natural(a.src || '', b.src || ''));
    fs.writeFileSync(LOCAL_INDEX + '.tmp', JSON.stringify({ at: Date.now(), cats: catList, items: list }));
    for (let i = 0; ; i++) { // Windows: EPERM/EBUSY while a web worker is reading the old index
      try { fs.renameSync(LOCAL_INDEX + '.tmp', LOCAL_INDEX); break; }
      catch (e) { if (i >= 8 || !/^(EPERM|EBUSY|EACCES)$/.test(e.code)) throw e; await new Promise(ok => setTimeout(ok, 60 * (i + 1))); }
    }
    localSnap.mtime = -2;
    thumbHot.clear(); // sources may have changed
    localScan = { running: false, at: Date.now(), ms: Date.now() - t0, items: list.length, files: list.reduce((n, it) => n + it.files.length, 0), dirs, error: '' };
  } catch (e) {
    localScan = { ...localScan, running: false, at: Date.now(), error: e.message || String(e) };
  }
  if (scanQueued) { scanQueued = false; scanLocal(); }
}
const localStatus = () => ({ ...localScan, dirs: localScan.dirs.map(d => ({ ...d })) });
rpcHandlers.localStatus = () => localStatus();
rpcHandlers.localScan = () => { if (localCfg.enabled) scanLocal(); return localStatus(); };
rpcHandlers.localSave = b => {
  localCfg = normLocal(b);
  writeJson(LOCAL_CFG, localPersist(localCfg));
  broadcastReload();
  if (localCfg.enabled) scanLocal();
  return { cfg: localView(localCfg), status: localStatus() };
};
// ---- 管理员删除本地资源: 文件(连同同名的 nfo / 字幕 / 海报)移到系统回收站, 不是直接删除 ----
// 系统回收站调不起来时宁可失败也不硬删。返回仍留在原地的路径。
const SIDECAR_EXT = new Set(['nfo', 'srt', 'ass', 'ssa', 'vtt', 'sub', 'idx', 'jpg', 'jpeg', 'png', 'webp']);
let trashErr = '', trashNoBin = false;
async function trashPaths(list) {
  const left = () => list.filter(f => fs.existsSync(f));
  // Windows 的 SHFileOperation 返回码 → 人话
  const hint = c => ({ 0x20: '文件正被别的程序占用', 0x21: '文件正被别的程序占用', 0x5: '没有权限（被拒绝访问）', 0x78: '没有权限（被拒绝访问）', 0x7C: '路径无效（可能太长）', 0x75: '回收站放不下这个文件（太大，或这个盘没有回收站）',
    0x74: '不能删除根目录', 0x402: '未知错误', 0x71: '源和目标相同', 0x76: '路径太长' })[c] || '系统错误';
  const run = (cmd, args, env, pipeOut) => new Promise(ok => {
    const e0 = env ? { ...process.env, ...env } : { ...process.env };
    if (/powershell/i.test(cmd)) { delete e0.PSModulePath; delete e0.PSExecutionPolicyPreference; }   // 服务若是从 PowerShell 7 窗口启动的, 它的 PSModulePath 会被 Windows PowerShell 5.1 继承, 5.1 就找不到自己的基础命令 (Add-Type / Test-Path 都「不是 cmdlet」)
    let p, out = '', err = ''; try { p = spawnRaw(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: e0 }); } catch (e) { trashErr = e.message; return ok(); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} trashErr = '系统回收站 25 秒没有响应（可能弹出了需要确认的窗口，或这个盘的回收站放不下该文件）'; }, 25000);
    p.stdout.on('data', d => { if (out.length < 4000) out += d; });
    p.stderr.on('data', d => { if (err.length < 2000) err += d; });
    p.on('error', e => { clearTimeout(t); trashErr = e.message; ok(); });
    p.on('close', () => {
      clearTimeout(t);
      const lines = out.split(/\r?\n/).filter(l => l.startsWith('TVERR '));
      if (lines.some(l => /^TVERR CODE 117\b/.test(l))) trashNoBin = true;     // 0x75: 回收站放不下 (太大 / 这个盘没有回收站), WANTNUKEWARNING 把「永久删除」拦下来了
      if (lines.length) trashErr = lines.map(l => { const m = /^TVERR CODE (\d+)/.exec(l); return m ? `系统回收站返回 0x${(+m[1]).toString(16).toUpperCase()}：${hint(+m[1])}` : l.slice(6); }).join('；').slice(0, 300);
      else if (!pipeOut && err.trim() && !/^#< CLIXML/.test(err.trim())) trashErr = err.trim().slice(0, 300);
      ok();
    });
  });
  if (!left().length) return [];
  if (process.platform === 'darwin') {
    // 系统的 NSFileManager.trashItem: 进「废纸篓」、能「放回原处」、跨卷也行, 而且不用弹「允许控制 Finder」的授权
    await run('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("Foundation"); function run(argv) { var fm = $.NSFileManager.defaultManager; for (var i = 0; i < argv.length; i++) fm.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(argv[i]), null, null); return ""; }', ...left()]);
    for (const f of left()) {    // 上面没成: 直接挪进 ~/.Trash (同一个卷上才行)
      try {
        const dir = path.join(os.homedir(), '.Trash'); let to = path.join(dir, path.basename(f));
        if (fs.existsSync(to)) to = path.join(dir, path.basename(f, path.extname(f)) + ' ' + Date.now() + path.extname(f));
        fs.renameSync(f, to);
      } catch {}
    }
  } else if (process.platform === 'win32') {
    // SHFileOperation (FO_DELETE + FOF_ALLOWUNDO): 进回收站, 静默: 不弹确认 / 进度 / 出错窗口 (出错窗口没人点会一直卡住)。
    // 脚本走 -EncodedCommand (UTF-16LE base64), 不经过命令行引号转义; 路径走环境变量 (用 | 隔开, Windows 文件名里不会有 |), 中文路径不会乱码。
    const cs = 'using System;using System.Runtime.InteropServices;public static class TvTrash{'
      + '[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]struct F64{public IntPtr h;public uint fn;public string src;public string to;public ushort fl;public int ab;public IntPtr nm;public string tt;}'
      + '[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode,Pack=1)]struct F32{public IntPtr h;public uint fn;public string src;public string to;public ushort fl;public int ab;public IntPtr nm;public string tt;}'
      + '[DllImport("shell32.dll",CharSet=CharSet.Unicode,EntryPoint="SHFileOperationW")]static extern int O64(ref F64 f);'
      + '[DllImport("shell32.dll",CharSet=CharSet.Unicode,EntryPoint="SHFileOperationW")]static extern int O32(ref F32 f);'
      // ALLOWUNDO 0x40 | SILENT 0x4 | NOERRORUI 0x400 | NOCONFIRMATION 0x10 | WANTNUKEWARNING 0x4000:
      // 回收站放不下 (文件太大 / 这个盘没有回收站) 时, NOCONFIRMATION 会让系统不问就永久删除; WANTNUKEWARNING 把这种情况拦下来 (不会静默硬删)
      + 'public static int Trash(string p){string src=p+"\\0\\0";ushort fl=0x40|0x10|0x4|0x400|0x4000;'
      + 'if(IntPtr.Size==8){var f=new F64();f.fn=3;f.src=src;f.fl=fl;return O64(ref f);}else{var f=new F32();f.fn=3;f.src=src;f.fl=fl;return O32(ref f);}}}';
    // 输出全走 stdout 的 TVERR 行; $ProgressPreference + -OutputFormat Text 去掉 PowerShell 往 stderr 吐的 CLIXML 进度噪音 ("#< CLIXML <Objs …")
    // 全程只用 .NET 调用 (不依赖任何 cmdlet): 在命令模块加载不出来的 PowerShell 里也能跑、也能把错误说出来。
    // 主路径: 编译上面的 SHFileOperation 小类。备用 (Add-Type 不可用 / 编译失败): Microsoft.VisualBasic 的 DeleteFile —— 它遇到「回收站放不下」会不问就永久删除,
    // 所以备用路径自己先挡: 不是本地固定盘, 或文件超过盘容量的 10% (回收站默认上限), 一律按「回收站放不下」(0x75) 上报, 交给页面做第二次确认。
    const ps = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $ok = $true; `
      + `try { Add-Type -TypeDefinition @'\n${cs}\n'@ } catch { $ok = $false; $ce = $_.Exception.Message; try { [void][System.Reflection.Assembly]::LoadWithPartialName('Microsoft.VisualBasic') } catch { [Console]::Out.WriteLine('TVERR 回收站组件不可用: ' + $ce); exit 1 } } `
      + `foreach ($p in ($env:TVBOX_TRASH -split '\\|')) { if ($p -and [System.IO.File]::Exists($p)) { try { `
      + `if ($ok) { $r = [TvTrash]::Trash($p); if ($r -ne 0) { [Console]::Out.WriteLine('TVERR CODE ' + $r) } } `
      + `else { $fi = [System.IO.FileInfo]::new($p); $di = [System.IO.DriveInfo]::new($fi.Directory.Root.FullName); `
      + `if ($di.DriveType -ne 'Fixed' -or $fi.Length -gt ($di.TotalSize * 0.1)) { [Console]::Out.WriteLine('TVERR CODE 117') } `
      + `else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } } `
      + `} catch { [Console]::Out.WriteLine('TVERR ' + $_.Exception.Message) } } }`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { TVBOX_TRASH: left().join('|') }, true);
  } else {
    await run('gio', ['trash', '--', ...left()]);
    if (left().length) await run('trash-put', ['--', ...left()]);
  }
  return left();
}
function sidecarsOf(file) {
  const dir = path.dirname(file), base = path.basename(file, path.extname(file)).toLowerCase();
  try { return fs.readdirSync(dir).filter(n => SIDECAR_EXT.has(path.extname(n).slice(1).toLowerCase()) && path.basename(n, path.extname(n)).toLowerCase() === base).map(n => path.join(dir, n)); } catch { return []; }
}
// permanent: 回收站放不下、管理员第二次确认以后才会传 true —— 直接永久删除 (文件 + 同名 nfo / 字幕 / 海报), 不可恢复
async function deleteForever(files) {
  for (const f of files) {
    for (let k = 0; k < 4; k++) {
      try { await fsp.unlink(f); break; }
      catch (e) { if (e.code === 'ENOENT') break; if (k === 3 || !/^(EBUSY|EPERM|EACCES)$/.test(e.code)) { trashErr = `${e.code === 'EBUSY' || e.code === 'EPERM' ? '文件正被别的程序占用' : e.message}`; break; } await new Promise(ok => setTimeout(ok, 500 * (k + 1))); }
    }
  }
  return files.filter(f => fs.existsSync(f));
}
rpcHandlers.localTrash = async ({ ids, permanent }) => {
  const snap = localIndex(), done = [], failed = [], noBin = []; let lastErr = '';
  for (const id of ids) {
    const f = snap.byFile.get(id); if (!f) continue;
    const files = [f.path, ...sidecarsOf(f.path)];
    let left = files; trashNoBin = false;
    // 还有 ffmpeg 在读它 (边转边播 / 封面 / 自动跳过分析) 时 Windows 不让删: 先停掉它们, 删不掉就再试几次 (进程退出到句柄放开有一点延迟)
    for (let k = 0; k < 3; k++) {
      try { hlsJobs.get(id)?.proc?.kill('SIGKILL'); } catch {}
      await releaseFiles(files);
      await rpc('skipRelease', { files }, 5000).catch(() => {});
      if (k) await new Promise(ok => setTimeout(ok, 700 * k));
      trashErr = '';
      left = permanent ? await deleteForever(files) : await trashPaths(files);
      if (!left.includes(f.path)) break;
      if (permanent || trashNoBin) break;
      if (trashErr && !/占用|0x20|0x21|没有响应/.test(trashErr)) break;      // 不是「被占用」: 再试也一样, 直接报原因
    }
    if (!left.includes(f.path)) { done.push(id); continue; }
    lastErr = trashErr;
    // 回收站放不下: Windows 明确告诉了 (0x75); 其他系统只能看「回收站没成功、但文件所在目录能写」(NAS / 网络盘 / U 盘常见)
    const canWrite = (() => { try { fs.accessSync(path.dirname(f.path), fs.constants.W_OK); return true; } catch { return false; } })();
    if (!permanent && (trashNoBin || (process.platform !== 'win32' && canWrite && !/占用/.test(trashErr)))) noBin.push(id); else failed.push(id);
  }
  if (done.length) {
    const gone = new Set(done), idx = readJson(LOCAL_INDEX, null);
    if (idx && Array.isArray(idx.items)) {
      idx.items = idx.items.map(it => it.files.some(f => gone.has(f.id)) ? { ...it, files: it.files.filter(f => !gone.has(f.id)) } : it).filter(it => it.files.length);
      const used = new Set(idx.items.map(it => it.cat));
      idx.cats = (idx.cats || []).filter(c => used.has(c.id));
      fs.writeFileSync(LOCAL_INDEX + '.tmp', JSON.stringify(idx));
      for (let i = 0; ; i++) {
        try { fs.renameSync(LOCAL_INDEX + '.tmp', LOCAL_INDEX); break; }
        catch (e) { if (i >= 8 || !/^(EPERM|EBUSY|EACCES)$/.test(e.code)) throw e; await new Promise(ok => setTimeout(ok, 60 * (i + 1))); }
      }
      localSnap.mtime = -2;
    }
    if (localScan.running) scanQueued = true;    // 正在扫描的那一遍可能带着旧结果, 跑完再扫一遍
  }
  return { done, failed, noBin, error: lastErr };
};
// ---- 重复视频检测 (只读, 管理员): 看扫描索引里的文件 ----
// 两条判据, 各自独立, 都不轻易把内容不同的片子并成一组:
//  · 番号相同 = 同一部 (只认「成人」分类): 文件名 (或独占一个文件夹时的文件夹名) 里带番号就算, 分段 (CD1 / part2 / -A / -B / 上集) 各算各的。
//    普通视频不认番号: 电影 / 剧集 / 录屏 / 教程的名字里 "Movie-2024" "Demo-001" "Screen-2024" 这种「字母+数字」满地都是,
//    光名字撞上就判重复, 会把内容完全不同的两个视频认成同一份。
//  · 大小相同 + 内容指纹相同 = 同一份文件 (所有分类): ≤32 MB 整份比 sha1, 更大的在 16 个均匀位置各取 1 MB 比指纹。
// 每组按规则留一个 (size 最大 / mtime 最近修改 / ctime 最近创建), 其余是多余的; 删除走 /api/local/trash (进回收站)。
const DUP_MIN = 1 << 20;
const SIG_FULL = 32 << 20, SIG_SPAN = 16, SIG_STEP = 1 << 20;
const dupSig = new Map();   // path|size|mtime → 指纹
async function fileSig(p, size, mtime) {
  const key = `${p}|${size}|${mtime}`;
  if (dupSig.has(key)) return dupSig.get(key);
  let fh;
  try {
    fh = await io(() => fsp.open(p));
    const h = crypto.createHash('sha1');
    h.update(String(size));
    if (size <= SIG_FULL) {
      // 小文件整份读完: 「内容相同」不留猜的空间
      const buf = Buffer.alloc(Math.min(size, 1 << 20));
      let pos = 0;
      for (;;) {
        const { bytesRead } = await io(() => fh.read(buf, 0, buf.length, pos));
        if (!bytesRead) break;
        h.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    } else {
      // 大文件抽 16 段: 只看头 / 中 / 尾三处时, 中间大段不同、这三处恰好一样也会被当成同一份
      const buf = Buffer.alloc(SIG_STEP), span = size - SIG_STEP;
      for (let i = 0; i < SIG_SPAN; i++) {
        const { bytesRead } = await io(() => fh.read(buf, 0, SIG_STEP, Math.round(span * i / (SIG_SPAN - 1))));
        h.update(buf.subarray(0, bytesRead));
      }
    }
    const d = h.digest('hex');
    if (dupSig.size > 20000) dupSig.clear();
    dupSig.set(key, d);
    return d;
  } catch { return ''; } finally { await fh?.close().catch(() => {}); }
}
// 番号不像番号的样子: 字母部分是一堆普通词 (MOVIE / VIDEO / DEMO / SCREEN …) 的是片名或版本号, 不是厂牌
const DUP_STOP = /^(?:MOVIE|VIDEO|DEMO|SCREEN|LESSON|CLASS|CHAPTER|CLIP|SAMPLE|TRAILER|FINAL|DRAFT|TEST|REC|RECORDING|CAPTURE|RENDER|EXPORT|OUTPUT|BACKUP|COPY|TEMP|TMP|FILE|RAW|EDIT|TAKE|SCENE|IMG|DSC|VID|SEASON|EP|EPISODE)$/;
// 文件名里的番号 → { code, part }；普通分类 / 名字里没有番号 → null
function dupCodeOf(base, adultCat) {
  if (!adultCat) return null;                                 // 普通视频只按大小 + 内容指纹判, 名字像不算
  const code = javCode(base);
  if (!code || DUP_STOP.test(code.split('-')[0])) return null;
  const up = javUp(base), ps = code.split('-');
  const re = new RegExp(ps.length > 2 ? ps.join('[\\s\\-_]?') : ps[0] + '[\\s\\-_]?0*' + ps[ps.length - 1].replace(/^0+/, ''), 'i');
  const m = re.exec(up);
  if (!m || m.index > 20) return null;
  const rest = up.slice(m.index + m[0].length);
  const pm = /(?:^|[\s._\-[(])(?:CD|DISC|DISK|PART|PT|VOL)[\s._-]?(\d)|^[-_. ]?([AB])(?![A-Z0-9])|^[-_. ](\d)(?![A-Z0-9])|(上|下)\s*(?:集|部|段|篇)?$/.exec(rest);
  return { code, part: pm ? (pm[1] || pm[3] || (pm[4] ? (pm[4] === '上' ? '1' : '2') : (pm[2] === 'A' ? '1' : '2'))) : '' };
}
// ---- 豁免名单 (data/dups-skip.json): 记下的文件以后不再当重复, 「豁免名单」里随时可以恢复 ----
const DUP_SKIP = path.join(DATA, 'dups-skip.json');
const DUP_SKIP_MAX = 5000;
let dupSkipCache = { at: -1, files: [] };
function dupSkipAll() {
  let st;
  try { st = fs.statSync(DUP_SKIP); } catch { if (dupSkipCache.files.length) dupSkipCache = { at: -1, files: [] }; return dupSkipCache.files; }
  if (st.mtimeMs === dupSkipCache.at) return dupSkipCache.files;
  let files = [];
  try {
    const j = JSON.parse(fs.readFileSync(DUP_SKIP, 'utf8'));
    files = (Array.isArray(j?.files) ? j.files : []).filter(x => x && typeof x.path === 'string' && x.path);
  } catch {}
  return (dupSkipCache = { at: st.mtimeMs, files }).files;
}
rpcHandlers.localSkip = ({ add, del, clear } = {}) => {
  const snap = localIndex(), known = new Map();
  for (const it of snap.items) for (const f of it.files) known.set(f.path, it);
  let files = dupSkipAll().slice(), has = new Set(files.map(f => f.path));
  if (clear) { files = []; has = new Set(); }
  for (const p of (Array.isArray(del) ? del : []).map(str)) if (has.delete(p)) files = files.filter(f => f.path !== p);
  let added = 0;
  for (const p of (Array.isArray(add) ? add : []).map(str)) {
    const it = p && known.get(p);
    if (!it || has.has(p) || files.length >= DUP_SKIP_MAX) continue;   // 只收扫描索引里真有的文件, 别把闲杂路径记进来
    has.add(p); files.push({ path: p, name: it.name || path.basename(p), at: Date.now() }); added++;
  }
  if (added || (Array.isArray(del) && del.length) || clear) writeJson(DUP_SKIP, { at: Date.now(), files });
  return { files, added, n: files.length };
};
rpcHandlers.localDups = async ({ rule }) => {
  rule = ['size', 'mtime', 'ctime'].includes(rule) ? rule : 'size';
  const snap = localIndex(), files = [];
  const skip = new Set(dupSkipAll().map(f => f.path));
  if (localCfg.enabled) {
    for (const it of snap.items) {
      const cat = snap.catById.get(it.cat);
      if (!cat || !localCatOk(cat)) continue;
      for (const f of it.files) if (f.size >= DUP_MIN && !skip.has(f.path)) files.push({ ...f, item: it, cat, adult: catAdult(cat) });
    }
  }
  const byCode = new Map(), rest = [];
  for (const f of files) {
    // 番号只看文件名本身: 文件夹名不参与 (文件夹常是 "A盘" / "合集" / 站点名, 拿它当番号会张冠李戴)
    const c = dupCodeOf(path.basename(f.path, path.extname(f.path)), f.adult);
    if (!c) { rest.push(f); continue; }
    f.code = c.code;
    const k = c.code + (c.part ? '#' + c.part : '');
    (byCode.get(k) || byCode.set(k, []).get(k)).push(f);
  }
  const bySize = new Map();
  for (const f of rest) (bySize.get(f.size) || bySize.set(f.size, []).get(f.size)).push(f);
  const cands = [];
  for (const [k, g] of byCode) if (g.length > 1) cands.push({ kind: 'code', code: g[0].code, part: k.includes('#') ? k.split('#')[1] : '', files: g });
  for (const g of bySize.values()) if (g.length > 1) cands.push({ kind: 'same', files: g });
  // 现场 stat (拿最新的大小 / 时间, 文件已经不在的去掉; 同一个物理文件的硬链接只算一个); 内容相同的还要比指纹
  const stats = new Map();
  await Promise.all([...new Set(cands.flatMap(c => c.files))].map(async f => {
    const st = await io(() => fsp.stat(f.path)).catch(() => null);
    if (st && st.isFile()) stats.set(f.id, st);
  }));
  const groups = [];
  for (const c of cands) {
    const seen = new Set();
    const live = c.files.filter(f => {
      const st = stats.get(f.id); if (!st) return false;
      if (!st.ino) return true;
      const k = st.dev + ':' + st.ino; if (seen.has(k)) return false; seen.add(k); return true;
    });
    const sets = [];
    if (c.kind === 'same') {
      const sig = new Map();
      await Promise.all(live.map(async f => { const st = stats.get(f.id), s = await fileSig(f.path, st.size, st.mtimeMs); if (s) (sig.get(s) || sig.set(s, []).get(s)).push(f); }));
      for (const g of sig.values()) sets.push({ ...c, files: g });
    } else sets.push({ ...c, files: live });
    for (const s of sets) if (s.files.length > 1) groups.push(s);
  }
  const out = groups.map(g => {
    const list = g.files.map(f => {
      const st = stats.get(f.id);
      return { id: f.id, path: f.path, size: st.size, mtime: Math.round(st.mtimeMs), ctime: Math.round(st.birthtimeMs || st.ctimeMs), itemId: f.item.id, itemName: f.item.name, itemFiles: f.item.files.length, src: f.cat.src || 'local', cat: f.cat.name,
        pic: (f.item.pic || FFMPEG) ? `/media/p/${f.item.id}?v=${hashId(f.item.pic + '|' + f.item.mtime + '|' + f.item.files.length, 6)}` : '' };
    });
    // 留一个: 规则里最大的; 并列时依次看 大小 / 最近修改 / 路径短的 / 路径字典序, 结果稳定
    list.sort((a, b) => (b[rule] - a[rule]) || (b.size - a.size) || (b.mtime - a.mtime) || (a.path.length - b.path.length) || (a.path < b.path ? -1 : 1));
    list.forEach((f, i) => { f.keep = i === 0; });
    return { kind: g.kind, code: g.code || '', part: g.part || '', name: list[0].itemName, pic: list[0].pic, extra: list.slice(1).reduce((n, f) => n + f.size, 0), files: list };
  }).sort((a, b) => b.extra - a.extra);
  return { rule, groups: out, extraFiles: out.reduce((n, g) => n + g.files.length - 1, 0), extraBytes: out.reduce((n, g) => n + g.extra, 0), skip: skip.size, at: Date.now() };
};
if (IS_MEDIA) {
  setTimeout(() => { if (localCfg.enabled && localCfg.dirs.length) scanLocal(); }, 1500).unref();
  setInterval(() => {
    if (localCfg.enabled && localCfg.rescan && localCfg.dirs.length && !localScan.running
      && Date.now() - localScan.at > localCfg.rescan * 60e3) scanLocal();
  }, 60e3).unref();
}

// ---- posters (media process, cached in data/thumbs) ----
// Cover = the folder's image (downscaled once when it is big) or an ffmpeg frame of the first video. Built for throughput:
//  · own LIFO queue with low concurrency + nice 10 — what the user is looking at now is made first, scrolled-past requests
//    are dropped when the backlog is long (they get a 503 and are simply asked again), and live previews are not starved;
//  · "hot" LRU map id → ready file, so repeat requests need no stat/ffmpeg; disk is capped (oldest-used covers pruned);
//  · cover files are keyed by their source, so a changed image/video yields a new cover instead of a stale one.
const THUMB_CONC = Math.max(1, Math.min(3, CPUS >> 1));
const THUMB_BACKLOG = 240, THUMB_DISK_MAX = 4000, THUMB_HOT_MAX = 3000, PIC_DIRECT = 150e3;
const thumbFail = new Map(), thumbHot = new Map(), thumbQ = [];
let thumbRun = 0;
const hotGet = id => { const f = thumbHot.get(id); if (f) { thumbHot.delete(id); thumbHot.set(id, f); } return f; };
function hotSet(id, f) { thumbHot.delete(id); thumbHot.set(id, f); if (thumbHot.size > THUMB_HOT_MAX) thumbHot.delete(thumbHot.keys().next().value); }
function thumbJob(fn, signal) {
  let off = () => {};
  const p = new Promise((ok, bad) => {
    const job = { fn, ok, bad };
    // 页面已经切走 / 这一屏已经滑过去了: 还排在队里的封面就别做了 (ffmpeg 很贵, 让它先服务现在真的在看的这一页)
    if (signal) {
      if (signal.aborted) return bad(abortErr());
      // 还在排队 → 直接撤掉; 已经在做了 → 让它做完 (同一个文件别的请求还要用, 中途放弃会重复起 ffmpeg)
      const onAbort = () => { const i = thumbQ.indexOf(job); if (i >= 0) { thumbQ.splice(i, 1); bad(abortErr()); } };
      off = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    thumbQ.push(job);
    if (thumbQ.length > THUMB_BACKLOG) thumbQ.shift().bad(new Error('busy')); // oldest request = most likely scrolled away
    drainThumbs();
  });
  return p.finally(() => off());
}
function drainThumbs() {
  while (thumbRun < THUMB_CONC && thumbQ.length) {
    const { fn, ok, bad } = thumbQ.pop(); // newest first
    thumbRun++;
    fn().then(ok, bad).finally(() => { thumbRun--; drainThumbs(); });
  }
}
// Resolves to a file path, null (no cover possible) or rejects with 'busy'.
rpcHandlers.localThumb = ({ id }, ctx) => localThumb(id, ctx?.signal);
async function localThumb(id, signal) {
  const hot = hotGet(id);
  // 「热」缓存里记的是路径: 文件可能已经被清理 (清缓存 / 系统清空间 / 手动删) 了, 别再一直回一个 404
  if (hot) { if (await fsp.access(hot).then(() => true, () => false)) return hot; thumbHot.delete(id); }
  const it = localIndex().byItem.get(id);
  if (!it) return null;
  const pic = it.pic ? await io(() => fsp.stat(it.pic)).catch(() => null) : null;
  if (pic && (pic.size <= PIC_DIRECT || !FFMPEG)) { hotSet(id, it.pic); return it.pic; }
  if (!FFMPEG) return null;
  if (signal?.aborted) throw abortErr();
  const src = pic ? it.pic : it.files[0].path;
  const file = path.join(THUMBS, `local-${hashId(id + '|' + src + '|' + (pic ? pic.mtimeMs : ''), 12)}.jpg`);
  const done = await fsp.stat(file).catch(() => null);
  if (done) { hotSet(id, file); fsp.utimes(file, new Date(), new Date()).catch(() => {}); return file; } // touch = LRU stamp for pruning
  if (Date.now() - (thumbFail.get(id) || 0) < 3600e3) return pic ? it.pic : null;
  const key = 'lt|' + file;
  if (!mediaJobs.has(key)) {
    const tmp = file.replace(/\.jpg$/, '.tmp.jpg');
    const run = pic
      ? () => ffmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vf', 'scale=480:-2:force_original_aspect_ratio=decrease', '-frames:v', '1', '-q:v', '4', tmp], 30000, 10)
      // Skip the opening (logos / black); short clips fall back to the start.
      : () => {
        const args = ss => ['-hide_banner', '-loglevel', 'error', '-y', ...(ss ? ['-ss', String(ss)] : []), '-i', src,
          '-map', '0:v:0', '-vf', 'thumbnail=30,scale=480:-2', '-frames:v', '1', '-q:v', '5', tmp];
        return ffmpeg(args(90), 40000, 10).then(() => fsp.stat(tmp)).catch(() => ffmpeg(args(0), 40000, 10));
      };
    mediaJobs.set(key, thumbJob(run, signal)
      .then(() => fsp.rename(tmp, file)).then(() => { hotSet(id, file); return file; }, e => {
        fsp.rm(tmp, { force: true }).catch(() => {});
        if (e.message === 'busy' || e.name === 'AbortError') throw e; // dropped from the backlog / nobody is looking any more: not a failure of the source
        thumbFail.set(id, Date.now());
        return pic ? it.pic : null; // an image we could not shrink is still better than nothing
      })
      .finally(() => mediaJobs.delete(key)));
  }
  return mediaJobs.get(key);
}
// ---- hover previews: a short gif of the title (media process, cached in data/thumbs) ----
// A title ≥ 40 s long gets three 2 s clips (15 % / 45 % / 75 % in) joined into one gif (6 s), shorter ones a single 5 s clip,
// fitted into 512×288 (aspect kept), 6 fps, 64 colours. Same machinery as the covers: shared LIFO queue (the card being hovered now
// is made next), at most a few ffmpeg at once at nice 10, "hot" LRU id → file, disk cap with oldest-used pruned, failures
// remembered for an hour, files keyed by source path + size + mtime so an edited video gets a new preview.
const GIF_DISK_MAX = 400, GIF_HOT_MAX = 600;
const GIF_FIT = 'scale=512:288:force_original_aspect_ratio=decrease:flags=bilinear'; // shown as tall as the cover, so not tiny
const gifHot = new Map(), gifFail = new Map();
// The gif lane is a side channel and never competes with what the page needs: its own queue (newest request first,
// short backlog, a request that waited > 15 s is dropped as 'busy' — the client simply doesn't show a preview), ONE
// ffmpeg at a time, nice 10, and it only runs while nothing else is being worked on in this process: no cover being
// made or waiting, no folder scan, no transcode for playback. Anything above it always goes first.
const GIF_BACKLOG = 8, GIF_WAIT = 15e3;
const gifQ = []; let gifRun = 0;
const gifIdle = () => thumbRun === 0 && thumbQ.length === 0 && !localScan.running && hlsJobs.size === 0;
function gifJob(fn, signal) {
  let off = () => {};
  const p = new Promise((ok, bad) => {
    const job = { fn, ok, bad, at: Date.now() };
    if (signal) {
      if (signal.aborted) return bad(abortErr());
      const onAbort = () => { const i = gifQ.indexOf(job); if (i >= 0) { gifQ.splice(i, 1); bad(abortErr()); } };
      off = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    gifQ.push(job);
    if (gifQ.length > GIF_BACKLOG) gifQ.shift().bad(new Error('busy'));
    drainGifs();
  });
  return p.finally(() => off());
}
function drainGifs() {
  for (let i = gifQ.length - 1; i >= 0; i--) if (Date.now() - gifQ[i].at > GIF_WAIT) gifQ.splice(i, 1)[0].bad(new Error('busy'));
  while (gifRun < 1 && gifQ.length && gifIdle()) {
    const { fn, ok, bad } = gifQ.pop(); // newest first
    gifRun++;
    fn().then(ok, bad).finally(() => { gifRun--; drainGifs(); });
  }
}
if (IS_MEDIA) setInterval(() => { if (gifQ.length) drainGifs(); }, 1500).unref(); // the gate opens without an event of its own
rpcHandlers.localGif = ({ id }, ctx) => localGif(id, ctx?.signal);
// hover 预览: 鼠标移开卡片 → 浏览器断开这个请求 → 这里没人要了就立刻收工。
// 按文件记引用: 还在排队的撤掉, 已经在跑的 ffmpeg 直接杀掉 (一次 gif 要转好几秒, 不能为看不见的卡片空转)。
const gifCtl = new Map();   // file -> { refs, ctl, job }
function gifLeave(file) {
  const e = gifCtl.get(file);
  if (!e || --e.refs > 0) return;
  gifCtl.delete(file);
  e.ctl.abort();
}
async function localGif(id, signal) {
  const hot = gifHot.get(id);
  if (hot) { if (await fsp.access(hot).then(() => true, () => false)) { gifHot.delete(id); gifHot.set(id, hot); return hot; } gifHot.delete(id); }
  const it = localIndex().byItem.get(id);
  if (!it || !FFMPEG) return null;
  const f = it.files[0];
  if (signal?.aborted) throw abortErr();
  const st = await io(() => fsp.stat(f.path)).catch(() => null);
  if (!st) return null;
  const file = path.join(THUMBS, `localgif3-${hashId(id + '|' + f.path + '|' + st.size + '|' + Math.round(st.mtimeMs), 12)}.gif`);
  const done = await fsp.stat(file).catch(() => null);
  const keep = () => { gifHot.delete(id); gifHot.set(id, file); if (gifHot.size > GIF_HOT_MAX) gifHot.delete(gifHot.keys().next().value); return file; };
  if (done) { fsp.utimes(file, new Date(), new Date()).catch(() => {}); return keep(); } // touch = LRU stamp for pruning
  if (Date.now() - (gifFail.get(id) || 0) < 3600e3) return null;
  let e = gifCtl.get(file);
  if (!e) gifCtl.set(file, e = { refs: 0, ctl: new AbortController(), job: null });
  e.refs++;
  try {
    if (!e.job) {
      // 每次尝试用不一样的临时文件名: 上一次被中途掐掉时的清理 (删 tmp) 不会碰到这一次正在写的那份
      const tmp = file.replace(/\.gif$/, '.' + process.pid + '-' + Date.now() + '.tmp.gif'), sig = e.ctl.signal;
      const run = async () => {
        if (sig.aborted) throw abortErr();
        const { duration: dur = 0 } = await mediaInfo(f.path);
        const clip = dur >= 40 ? 2 : 5;
        const starts = dur >= 40 ? [0.15, 0.45, 0.75].map(p => dur * p) : dur >= 8 ? [Math.min(dur * 0.25, dur - 5.5)] : [0];
        const inputs = starts.flatMap(t => ['-ss', t.toFixed(2), '-t', String(clip), '-i', f.path]);
        const chains = starts.map((_, n) => `[${n}:v:0]fps=6,${GIF_FIT},setpts=PTS-STARTPTS[v${n}]`);
        if (starts.length > 1) chains.push(`${starts.map((_, n) => `[v${n}]`).join('')}concat=n=${starts.length}:v=1:a=0[c]`);
        const fc = [...chains, `${starts.length > 1 ? '[c]' : '[v0]'}split[a][b]`, '[a]palettegen=max_colors=64:stats_mode=diff[p]',
          '[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle'].join(';');
        const base = ['-hide_banner', '-loglevel', 'error', '-y'];
        const tail = ['-an', '-loop', '0', tmp];
        // Odd containers (no index) can't seek; fall back to the first 5 s.
        return ffmpeg([...base, ...inputs, '-filter_complex', fc, ...tail], 60000, 10, sig)
          .catch(err => { if (sig.aborted) throw abortErr(); return ffmpeg([...base, '-t', '5', '-i', f.path, '-an', '-vf', 'fps=6,scale=240:-2:flags=bilinear,split[a][b];[a]palettegen=max_colors=48:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', tmp], 60000, 10, sig); });
      };
      e.job = gifJob(run, sig)
        .then(() => fsp.rename(tmp, file)).then(keep, err => {
          fsp.rm(tmp, { force: true }).catch(() => {});
          if (err.message === 'busy' || err.name === 'AbortError') throw err;
          gifFail.set(id, Date.now());
          return null;
        })
        .finally(() => { if (gifCtl.get(file) === e) e.job = null; });
    }
    return await raceAbort(e.job, signal);
  } finally {
    gifLeave(file);
  }
}

// Disk caps: keep the most recently used covers / gifs (mtime is touched on first use after a restart / LRU eviction).
async function pruneThumbs() {
  try {
    const all = await fsp.readdir(THUMBS);
    for (const n of all) if (/^local(gif\d?)?-.*\.tmp\./.test(n)) fsp.rm(path.join(THUMBS, n), { force: true }).catch(() => {});
    for (const n of all) if (/^localgif[12]?-/.test(n)) fsp.rm(path.join(THUMBS, n), { force: true }).catch(() => {}); // earlier, shorter / smaller previews
    for (const [prefix, cap] of [['local-', THUMB_DISK_MAX], ['localgif3-', GIF_DISK_MAX]]) {
      const names = all.filter(n => n.startsWith(prefix) && !n.includes('.tmp.'));
      if (names.length <= cap) continue;
      const st = [];
      for (let i = 0; i < names.length; i += 64) {
        st.push(...await Promise.all(names.slice(i, i + 64).map(n => fsp.stat(path.join(THUMBS, n)).then(s => ({ n, t: s.mtimeMs }), () => null))));
      }
      const old = st.filter(Boolean).sort((a, b) => a.t - b.t).slice(0, names.length - Math.floor(cap * 0.9));
      await Promise.all(old.map(x => fsp.rm(path.join(THUMBS, x.n), { force: true })));
      (prefix === 'local-' ? thumbHot : gifHot).clear();
    }
  } catch {}
}
if (IS_MEDIA) {
  setTimeout(pruneThumbs, 30e3).unref();
  setInterval(pruneThumbs, 30 * 60e3).unref();
}

// ---- browser playback of mkv/avi/rmvb…: ffmpeg → HLS in data/transcode/<file id>/ (media process) ----
// H.264 video is copied (fast, about disk speed); anything else is encoded to H.264. Audio → AAC stereo.
// The playlist grows while ffmpeg runs (EVENT); a finished one (.done) is kept a day after last use.
const hlsJobs = new Map(), hlsFail = new Map();
const HLS_MAX = Math.max(2, Math.min(4, Math.floor(CPUS / 3)));
const HLS_IDLE = 10 * 60e3;   // 退出播放后转码再跑 10 分钟: 这期间回到这一集是直接接着放的 (顺便把文件转完, 之后有 .done 缓存)
const HLS_VER = 'v2';   // bump when the ffmpeg arguments change: finished transcodes from an older version are redone
// 一个文件能不能直接 copy 是固定的: 记下来, 后面每次重开转码 (拖动 / 续播) 不用再起一个 ffmpeg -i 读头, 少等几百毫秒
const videoProbeCache = new Map();
function probeVideo(file) {
  const hit = videoProbeCache.get(file);
  if (hit) return Promise.resolve(hit);
  return new Promise(ok => {
    let err = '';
    const p = spawn(FFMPEG, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const t = setTimeout(() => p.kill('SIGKILL'), 20000);
    p.stderr.on('data', d => { if (err.length < 64e3) err += d; });
    p.on('error', () => { clearTimeout(t); ok({ copy: false }); });
    p.on('close', () => {
      clearTimeout(t);
      const line = err.split('\n').find(l => /Stream #.*Video:/.test(l) && !/attached pic/.test(l)) || '';
      const v = { copy: /Video: h264\b/.test(line) && !/high 10|10le|4:2:2|4:4:4|yuv42[24]/i.test(line) };
      videoProbeCache.set(file, v);
      if (videoProbeCache.size > 3000) videoProbeCache.delete(videoProbeCache.keys().next().value);
      ok(v);
    });
  });
}
// 「不晚于 t 的最后一个关键帧」在文件里是第几秒。stream copy 的 -ss 只能从关键帧起跳 (实测: 拖到 33 秒, 实际从 30 秒的关键帧开始),
// 客户端拿 offset 换算真实进度, offset 报的是 t 的话, 进度条就会比画面快出这一整个 GOP。这里先问出真实起点, 再按它去 -ss。
const keyCache = new Map();
function keyframeBefore(file, t) {
  const ck = file + '|' + Math.floor(t);
  if (keyCache.has(ck)) return Promise.resolve(keyCache.get(ck));
  return new Promise(ok => {
    let out = '';
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-copyts', '-ss', String(t), '-i', file,
      '-map', '0:V:0?', '-frames:v', '1', '-c', 'copy', '-f', 'framecrc', '-'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const tm = setTimeout(() => p.kill('SIGKILL'), 8000);
    p.stdout.on('data', d => { if (out.length < 20000) out += d; });
    p.on('error', () => { clearTimeout(tm); ok(null); });
    p.on('close', () => {
      clearTimeout(tm);
      const tb = /#tb 0:\s*(\d+)\/(\d+)/.exec(out);
      const row = out.split('\n').find(l => /^\d+,/.test(l));
      let v = null;
      if (tb && row) { const pts = Number(row.split(',')[2]); if (Number.isFinite(pts)) v = Math.max(0, pts * (+tb[1] / +tb[2])); }
      if (v !== null) { keyCache.set(ck, v); if (keyCache.size > 800) keyCache.delete(keyCache.keys().next().value); }
      ok(v);
    });
  });
}
// offset > 0: 从文件这个时间点开始转 (-ss 在 -i 前, 走关键帧快速跳转), 给「拖到还没转出来的地方」用——旧任务先停,
// 新任务从目标时间重开, index.m3u8 仍然是从 0 起 (ffmpeg 默认行为), 真实的文件内时间 = 这段时间轴 + offset, 客户端自己记。
function startHls(f, offset = 0) {
  const dir = path.join(TRANS, f.id);
  if (hlsJobs.size >= HLS_MAX) [...hlsJobs.values()].sort((a, b) => a.last - b.last)[0].stop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(dir, { recursive: true });
  const j = { last: Date.now(), proc: null, stopped: false, exited: false, error: '', offset };
  j.stop = () => {
    j.stopped = true; j.proc?.kill('SIGKILL');
    if (hlsJobs.get(f.id) === j) hlsJobs.delete(f.id);
    // 同步删: 调用方 (比如按需重开转码) 常常紧接着就要在同一个目录重新建任务, 用异步 fsp.rm 会跟新任务自己的 rmSync/mkdirSync 赛跑,
    // 可能把刚起好的新任务目录删掉 (ffmpeg 报「打不开文件」)。这里的目录通常不大, 同步删的阻塞可以接受。
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  };
  hlsJobs.set(f.id, j);
  j.ready = (async () => {
    const v = await probeVideo(f.path);
    if (j.stopped) return;
    // copy 视频时 -ss 只能从关键帧起跳: 先把真实起点问出来, 用关键帧时间当 offset (客户端按它换算进度, 也对齐画面)
    if (offset > 0 && v.copy) {
      const kb = await keyframeBefore(f.path, offset);
      if (j.stopped) return;
      if (kb !== null && kb >= 0 && kb < offset) { offset = kb; j.offset = kb; }
    }
    const vargs = v.copy ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*6)'];
    // Audio: resampled onto one continuous 48 kHz timeline (aresample async) so segment joins don't click / crackle.
    const p = j.proc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      ...(offset > 0 ? ['-ss', String(offset)] : []), '-fflags', '+genpts', '-i', f.path,
      '-map', '0:V:0?', '-map', '0:a:0?', ...vargs, '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '192k', '-af', 'aresample=async=1000:first_pts=0',
      '-max_muxing_queue_size', '1024', '-f', 'hls', '-hls_time', '6', '-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments',
      '-hls_segment_filename', path.join(dir, '%05d.ts'), path.join(dir, 'index.m3u8')], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    try { os.setPriority(p.pid, 10); } catch {} // yields to the request workers
    p.stderr.on('data', d => { j.error = (j.error + d).slice(-300); });
    p.on('error', e => { j.error = e.message; j.exited = true; });
    p.on('exit', code => {
      j.exited = true;
      if (hlsJobs.get(f.id) === j) hlsJobs.delete(f.id);
      if (j.stopped) return;
      // offset>0 转出来的只是从那个点开始的一段, 不是完整文件: 不当「.done」长期缓存 (下次重新来, 已经够少见了)
      if (code === 0 && !j.offset) fs.writeFileSync(path.join(dir, '.done'), HLS_VER);
      else if (code !== 0) hlsFail.set(f.id, { at: Date.now(), error: j.error.trim() || 'exit ' + code });
    });
    // Ready once the first segment is listed (or ffmpeg gave up).
    for (let i = 0; i < 200 && !j.exited && !j.stopped; i++) {
      if (/\.ts\s*$/m.test(await fsp.readFile(path.join(dir, 'index.m3u8'), 'utf8').catch(() => ''))) return;
      await new Promise(ok => setTimeout(ok, 300));
    }
  })();
  return j;
}
// 当前任务 (从 j.offset 开始) 已经转出来到文件内第几秒: 累加 m3u8 里列出的 #EXTINF 时长, 留一个分片的余量 (最后一段可能还在写)。
async function hlsCoveredEnd(dir, offset) {
  const text = await fsp.readFile(path.join(dir, 'index.m3u8'), 'utf8').catch(() => '');
  let sum = 0;
  for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) sum += parseFloat(m[1]) || 0;
  return offset + Math.max(0, sum - 6);
}
// Duration + resolution of a local file: one `ffmpeg -i` (header only), remembered (LRU, 3000 files).
const infoCache = new Map();
function mediaInfo(file) {
  const hit = infoCache.get(file);
  if (hit) { infoCache.delete(file); infoCache.set(file, hit); return Promise.resolve(hit); }
  return new Promise(ok => {
    let err = '';
    const p = spawn(FFMPEG, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    try { os.setPriority(p.pid, 10); } catch {}
    const t = setTimeout(() => p.kill('SIGKILL'), 15000);
    p.stderr.on('data', d => { if (err.length < 64e3) err += d; });
    p.on('error', () => { clearTimeout(t); ok({}); });
    p.on('close', () => {
      clearTimeout(t);
      const line = err.split(/\r?\n/).find(l => /Stream #.*Video:/.test(l) && !/attached pic/.test(l)) || '';
      const m = /[\s,](\d{2,5})x(\d{2,5})[\s,\[]/.exec(line);
      const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const v = {};
      if (m) { v.width = +m[1]; v.height = +m[2]; }
      if (d) v.duration = +d[1] * 3600 + +d[2] * 60 + +d[3];
      if (m || d) { infoCache.set(file, v); if (infoCache.size > 3000) infoCache.delete(infoCache.keys().next().value); }
      ok(v);
    });
  });
}
rpcHandlers.localProbe = async ({ id }, ctx) => {
  const f = localIndex().byFile.get(id);
  if (!f || !FFMPEG) return {};
  if (ctx?.signal?.aborted) throw abortErr();
  const { width, height, duration } = await mediaInfo(f.path);
  return width || duration ? { ...(width ? { width, height } : {}), ...(duration > 0 ? { duration } : {}) } : {};
};
// 同一个文件的开关决定必须串起来做。两个请求同时进来 (控制面的 hlsat + 播放器自己发的 index.m3u8),
// 各自算一遍「要不要从目标时间重开」, 后到的那个会把前一个刚起好的任务删掉重来 —— 谁也别想拿到 m3u8。
const hlsLocks = new Map();
function hlsSerial(id, fn) {
  const prev = hlsLocks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  hlsLocks.set(id, tail);
  tail.then(() => { if (hlsLocks.get(id) === tail) hlsLocks.delete(id); });
  return run;
}
// passive: 这是播放器来拿播放列表本身 (不是「请服务端跳到 t」), 允许等, 不许重开转码。
// 播放器的旧实例在拖动瞬间常常还有一个带旧 t 的请求在路上, 它要是也能重开, 就会把新任务杀掉 (黑屏 + ffmpeg 转换失败)。
async function hlsOpenAt(f, target, passive, depth = 0, signal) {
  if (signal?.aborted) throw abortErr();   // 请求方已经走了 (又划到下一部了): 别再为它起一个转码
  const id = f.id, dir = path.join(TRANS, id), done = path.join(dir, '.done');
  // 整个文件已经转完并缓存: 任何位置都能跳, offset 恒为 0。(并发重开时 .done 可能刚好被删, 读失败就当没有)
  let doneVer = '';
  try { if (fs.existsSync(done)) doneVer = fs.readFileSync(done, 'utf8'); } catch {}
  if (doneVer === HLS_VER) { const now = new Date(); fsp.utimes(done, now, now).catch(() => {}); return { ok: true, offset: 0 }; }
  const fail = hlsFail.get(id);
  // 失败后短暂退避: 磁盘抖动 / 上一次目录刚好被删掉都可能让 ffmpeg 报一次错, 别让这一集 10 分钟都打不开
  if (!hlsJobs.has(id) && fail && Date.now() - fail.at < 90e3) return { error: 'ffmpeg 转换失败：' + fail.error };
  let j = hlsJobs.get(id);
  // 目标时间不在当前任务已经转出来的范围内 (包括往前跳到比 j.offset 还早的位置): 停掉重开, 从目标时间点转。
  // 只超前一点点 (退出时的位置刚好落在转码前沿之后 / 续播点比转码进度稍微靠前) 不算: 任务还在往后转, 等一两秒新分片就出来了,
  // 重开反而要把已经转好的分片全删掉、重新起 ffmpeg、再等第一个分片。
  if (j) {
    const end = await hlsCoveredEnd(dir, j.offset);
    if (!passive && (target < j.offset || target > end + (j.exited ? 0 : 15))) { j.stop(); j = null; }
  }
  if (!j) j = startHls(f, target);
  j.last = Date.now();
  await raceAbort(j.ready, signal);
  if (signal?.aborted) throw abortErr();
  if (fs.existsSync(path.join(dir, 'index.m3u8'))) {
    // 等的这段时间里这个任务可能已经被换成别的了 (目录里的 offset 也就变了): 按新任务再来一次, 别报错也别把旧 offset 交给客户端
    const now = hlsJobs.get(id);
    if (now && now !== j && now.offset !== j.offset && depth < 2) return hlsOpenAt(f, target, passive, depth + 1, signal);
    return { ok: true, offset: j.offset };
  }
  return { error: 'ffmpeg 转换失败：' + (j.error.trim() || '没有输出') };
}
rpcHandlers.hlsOpen = async ({ id, t, passive }, ctx) => {
  const f = localIndex().byFile.get(id);
  if (!f || !FFMPEG) return { error: '找不到文件' };
  const target = Math.max(0, Number(t) || 0), ps = !!passive;
  return hlsSerial(id, () => hlsOpenAt(f, target, ps, 0, ctx?.signal));
};
if (IS_MEDIA) {
  // Unfinished output from an earlier run can't be resumed.
  for (const d of fs.readdirSync(TRANS)) if (!fs.existsSync(path.join(TRANS, d, '.done'))) fs.rmSync(path.join(TRANS, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  setInterval(async () => {
    for (const j of [...hlsJobs.values()]) if (Date.now() - j.last > HLS_IDLE) j.stop();
    for (const d of await fsp.readdir(TRANS).catch(() => [])) {
      const st = await fsp.stat(path.join(TRANS, d, '.done')).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 86400e3) fsp.rm(path.join(TRANS, d), { recursive: true, force: true }).catch(() => {});
    }
  }, 60e3).unref();
}

// /media/p/<item>  poster · /media/f/<file>.<ext>  original file · /media/h/<file>/index.m3u8  HLS for browsers
async function serveMedia(rest, req, res, q) {
  const [kind, raw = '', file = ''] = rest.split('/');
  const snap = localIndex();
  const visible = it => it && localCfg.enabled && localCatOk(snap.catById.get(it.cat));
  if (kind === 'p') {
    const it = snap.byItem.get(raw);
    if (!visible(it)) return send(res, 404, 'not found', 'text/plain');
    // The url carries ?v=<version> (see localVod), so a cover can be cached for good; the ETag covers bare urls.
    const cacheH = { 'Cache-Control': 'public, max-age=2592000, stale-while-revalidate=86400', etag: true };
    let thumb;
    try { thumb = await rpc('localThumb', { id: it.id }, 90000); }
    catch (e) { res.setHeader?.('Retry-After', '5'); return send(res, 503, 'busy', 'text/plain'); }
    return thumb ? sendFile(req, res, thumb, MIME[path.extname(thumb).toLowerCase()] || 'image/jpeg', cacheH) : send(res, 404, 'no poster', 'text/plain');
  }
  if (kind === 'g') {
    const it = snap.byItem.get(raw);
    if (!visible(it)) return send(res, 404, 'not found', 'text/plain');
    let gif;
    try { gif = await rpc('localGif', { id: it.id }, 120000); }
    catch (e) { res.setHeader?.('Retry-After', '5'); return send(res, 503, 'busy', 'text/plain'); }
    return gif ? sendFile(req, res, gif, 'image/gif', { 'Cache-Control': 'public, max-age=604800', etag: true }) : send(res, 404, 'no preview', 'text/plain');
  }
  const f = snap.byFile.get(raw.replace(/\.\w+$/, ''));
  if (!f || !visible(f.item)) return send(res, 404, 'not found', 'text/plain');
  if (kind === 'f') return sendFile(req, res, f.path, MIME['.' + f.ext] || 'application/octet-stream');
  if (kind === 'h' && file === 'index.m3u8') {
    // passive: 拿播放列表本身不重开转码 (重开只由 /api/local/hlsat 这个控制面请求决定), 没有任务时才按 t 起一个
    const r = await rpc('hlsOpen', { id: f.id, t: q?.get('t'), passive: 1 }, 90000);
    if (r.error) return send(res, 500, r.error, 'text/plain; charset=utf-8');
    // 刚返回就可能被另一个请求换成新任务 (目录被删了重建): 读不到就再问一次, 别把这个当成播放失败
    let text = '';
    for (let i = 0; i < 3 && !text; i++) {
      text = await fsp.readFile(path.join(TRANS, f.id, 'index.m3u8'), 'utf8').catch(() => '');
      if (!text) { await rpc('hlsOpen', { id: f.id, t: q?.get('t'), passive: 1 }, 90000).catch(() => {}); }
    }
    if (!text) return send(res, 404, 'not ready', 'text/plain');
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.end(text);
  }
  if (kind === 'h' && /^\d{5}\.ts$/.test(file)) {
    // 分片可能在「拖进度重开转码」的瞬间被删掉: 给个 404 让它按新列表重来, 而不是 502
    const p = path.join(TRANS, f.id, file);
    if (!fs.existsSync(p)) return send(res, 404, 'gone', 'text/plain');
    return sendFile(req, res, p, 'video/mp2t');
  }
  if (kind === 'sub') {
    const key = q?.get('key') || '';
    const hit = localSubs(f.path).find(s => s.file === key);
    if (!hit) return send(res, 404, 'not found', 'text/plain');
    let buf;
    try { buf = await fsp.readFile(path.join(path.dirname(f.path), hit.file)); } catch { return send(res, 404, 'not found', 'text/plain'); }
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end(subToVtt(hit.ext, buf));
  }
  send(res, 404, 'not found', 'text/plain');
}

// ======================= 管理员 (设置页 → 管理员) =======================
// 管理员令牌 (.env 的 TVBOX_ADMIN_TOKEN) 登录后得到一个 HttpOnly Cookie；之后可以：看版本 / 检查更新 / 更新并重启 / 重启 / 清理缓存 / 换令牌。
// 状态和任务都在 leader 进程里 (admin rpc)，其它 web 进程只负责验令牌后转过去。
const updater = require('./updater');
const BOOT = Date.now();
const ADMIN_LAST = path.join(DATA, '.admin-last.json');
const adminJob = { cur: null, ctl: null };   // ctl: 当前任务的 AbortController (取消按钮)
const canRestart = () => !!process.env.TVBOX_SUPERVISED;
function requestRestart(why) { if (!canRestart()) throw new Error('当前不是由看守进程启动的 (TVBOX_NO_SUPERVISOR=1)，没法自动重启，请手动重启'); process.send({ t: 'restart', why }); }
const rmContents = async dir => { for (const e of await fsp.readdir(dir).catch(() => [])) await fsp.rm(path.join(dir, e), { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); };
async function dirSize(dir) {
  let n = 0, files = 0;
  const walk = async d => {
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (files > 30000) return;
      const f = path.join(d, e.name);
      if (e.isDirectory()) await walk(f);
      else { files++; n += (await fsp.stat(f).catch(() => ({ size: 0 }))).size; }
    }
  };
  await walk(dir);
  return n;
}
let sizeMemo = { at: 0, v: null };
async function cacheSizes() {
  if (sizeMemo.v && Date.now() - sizeMemo.at < 30e3) return sizeMemo.v;
  const [transcode, covers, tmp] = await Promise.all([dirSize(TRANS), Promise.all([dirSize(THUMBS), dirSize(IMGS)]).then(a => a[0] + a[1]), dirSize(updater.TMP)]);
  sizeMemo = { at: Date.now(), v: { transcode, covers, tmp } };
  return sizeMemo.v;
}
const saveLast = o => { try { fs.writeFileSync(ADMIN_LAST, JSON.stringify({ ...o, at: Date.now() })); } catch {} };
function startJob(kind, fn) {
  const c = adminJob.cur;
  if (c && (c.status === 'running' || c.status === 'restarting')) throw new Error('已有任务在进行：' + ({ update: '更新', restart: '重启', clear: '清理', rotate: '换令牌' }[c.kind] || c.kind));
  const j = adminJob.cur = { id: Date.now(), kind, status: 'running', log: [], at: Date.now(), error: '', needRestart: false };
  const ctl = adminJob.ctl = new AbortController();
  const log = t => { j.log.push(String(t).slice(0, 300)); if (j.log.length > 60) j.log.shift(); };
  Promise.resolve().then(() => fn(log, j, ctl.signal)).catch(e => {
    j.progress = null;
    if (ctl.signal.aborted || e.message === updater.CANCELLED) { j.status = 'cancelled'; j.error = ''; log('已取消，没有改动任何文件'); saveLast({ kind, ok: false, cancelled: true }); return; }
    j.status = 'error'; j.error = e.message || String(e); log('✘ ' + j.error); saveLast({ kind, ok: false, error: j.error });
  });
  return j;
}
// 到点重启：先让页面拿到响应
function restartSoon(j, log, why, extra = {}) {
  if (!canRestart()) { j.status = 'done'; j.needRestart = true; log('当前不是由看守进程启动的，请手动重启生效'); saveLast({ kind: j.kind, ok: true, needRestart: true, ...extra }); return; }
  j.status = 'restarting'; log('正在重启服务…');
  saveLast({ kind: j.kind, ok: true, ...extra });
  setTimeout(() => { try { requestRestart(why); } catch (e) { j.status = 'error'; j.error = e.message; } }, 800);
}
const autoCheck = () => { if (process.env.TVBOX_NO_AUTOCHECK !== '1') updater.check().catch(() => {}); };
rpcHandlers.admin = async ({ op, body = {} }) => {
  const ok = b => ({ code: 200, body: b }), no = (code, error) => ({ code, body: { error } });
  if (op === 'status') {
    const [ver, caches] = await Promise.all([updater.current().catch(e => ({ mode: 'unknown', error: e.message })), cacheSizes()]);
    let last = null; try { last = JSON.parse(fs.readFileSync(ADMIN_LAST, 'utf8')); } catch {}
    return ok({ authed: true, boot: BOOT, pid: process.pid, uptime: Math.round(process.uptime()), node: process.version, platform: process.platform, workers: WORKERS,
      canRestart: canRestart(), autoCheck: process.env.TVBOX_NO_AUTOCHECK !== '1', ver, update: updater.cachedCheck(), caches, job: adminJob.cur, last,
      ffmpeg: !!FFMPEG, port: PORT });
  }
  if (op === 'job') return ok({ boot: BOOT, job: adminJob.cur });
  if (op === 'check') {
    try { return ok({ update: await updater.check({ force: !!body.force }) }); }
    catch (e) { return ok({ update: updater.cachedCheck(), checkError: e.message }); }
  }
  if (op === 'restart') {
    if (!canRestart()) return no(409, '当前不是由看守进程启动的，没法自动重启，请手动重启');
    const j = startJob('restart', (log, j) => restartSoon(j, log, '管理员：重启'));
    return ok({ job: j });
  }
  if (op === 'update') {
    const j = startJob('update', async (log, j, signal) => {
      log('开始更新…');
      const r = await updater.apply(log, pr => { j.progress = pr; }, signal);
      j.progress = null;
      j.result = r;
      if (!r.changed) { j.status = 'done'; log('已是最新，无需重启'); saveLast({ kind: 'update', ok: true, unchanged: true }); return; }
      restartSoon(j, log, '管理员：更新后重启', { from: r.from, to: r.to });
    });
    return ok({ job: j });
  }
  if (op === 'cancel') {
    const c = adminJob.cur;
    if (!c || c.status !== 'running') return no(409, '没有可以取消的任务');
    adminJob.ctl?.abort();
    return ok({ ok: true });
  }
  if (op === 'clear') {
    const what = body.what;
    if (!['transcode', 'covers'].includes(what)) return no(400, '不认识的缓存类型');
    const j = startJob('clear', async (log, j) => {
      if (what === 'transcode') { log('停掉转码任务并清空转码缓存…'); await rpc('hlsPurge', {}, 30000); }
      else { log('清空封面 / 图片缓存…'); await rmContents(THUMBS); await rmContents(IMGS); }
      sizeMemo = { at: 0, v: null };
      log('已清理');
      if (what === 'covers') return restartSoon(j, log, '管理员：清理封面缓存');   // 各进程里还记着旧封面的索引, 重启后重建
      j.status = 'done'; saveLast({ kind: 'clear', ok: true, what });
    });
    return ok({ job: j });
  }
  if (op === 'rotate') {
    const which = body.which === 'admin' ? AUTH.ADMIN_KEY : '';
    if (!which) return no(400, '只能换管理员令牌');
    if (!canRestart()) return no(409, '换令牌后需要重启才生效，但当前没法自动重启；请手动改 .env 后重启');
    let fresh;
    const j = startJob('rotate', (log, j) => { fresh = AUTH.rotate(which); log('新令牌已写入 .env'); restartSoon(j, log, '管理员：换令牌'); });
    return ok({ job: j, token: fresh, which: body.which });
  }
  return no(404, 'unknown admin op');
};
rpcHandlers.hlsPurge = async () => {
  for (const j of [...hlsJobs.values()]) j.stop();
  hlsFail.clear();
  await rmContents(TRANS);
  return {};
};
if (IS_LEADER) {
  setTimeout(() => { updater.cleanup(); autoCheck(); }, 20e3).unref();   // 启动后清掉上次遗留的更新临时文件，并自动查一次有没有新版本
  setInterval(autoCheck, 3600e3).unref();                                // 之后每小时看一眼 (结果缓存 6 小时，期间不会真的联网)
}
if (IS_MEDIA) for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const j of hlsJobs.values()) { try { j.proc?.kill('SIGKILL'); } catch {} } process.exit(0); });   // 重启时不留孤儿 ffmpeg

// ======================= HTTP =======================
function send(res, code, body, type = 'application/json; charset=utf-8') {
  if (res.destroyed) return;
  let buf = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
  if (buf.length > 1024 && /json|text/.test(type) && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) {
    buf = zlib.gzipSync(buf, { level: 5 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(code, headers);
  res.end(buf);
}
function readBody(req, max = 2e6) {
  return new Promise((ok, fail) => {
    const parts = []; let n = 0, over = false;
    req.on('data', c => { n += c.length; if (n > max) { over = true; parts.length = 0; } else if (!over) parts.push(c); });   // 超限: 把剩下的读掉再报错 (直接断开的话浏览器只看到 fetch failed)
    req.on('end', () => {
      if (over) return fail(new Error(`内容太大（超过 ${Math.round(max / 1048576)} MB）`));
      try { const b = Buffer.concat(parts).toString('utf8'); ok(b ? JSON.parse(b) : {}); } catch { fail(new Error('bad json')); }
    });
    req.on('error', fail);
  });
}
const needAdmin = (res, req) => send(res, 403, { error: '源设置只有管理员才能修改', admin: true });

// ---- batch support ----
const BATCH_MAX = 60, BATCH_PAR = 6;
// Read-only GET routes the client may bundle. Slow ones (search / detail / javdb) don't hold up fast ones: results stream back as each finishes.
const searchNorm = x => str(x).toLowerCase().replace(/[\s\u3000·•・:：\-—–_.,，。、!！?？'"“”‘’()（）\[\]【】《》<>~～]/g, '');
const BATCHABLE = /^(list|categories|detail|search|person|sites|info|live|probe|javdb|douban\/(rating|hot|chart|charts))$/;
// Runs api() as a GET against an in-memory response and returns {status, body}.
async function captureApi(route, params, req) {
  const cap = { destroyed: false, headersSent: false, req: { headers: {} }, code: 200, out: '',
    writeHead(c) { this.code = c; }, setHeader() {}, end(b) { this.out = b == null ? '' : String(b); } };
  try {
    await api(route, params, cap, { method: 'GET', headers: req.headers, socket: req.socket, url: '/api/' + route });
    let body; try { body = JSON.parse(cap.out); } catch { body = { error: 'bad response' }; }
    return { status: cap.code, body };
  } catch (e) { return { status: 502, body: { error: e.message || String(e) } }; }
}
const PREVIEWS = path.join(DATA, 'previews');
// 预览模式: the normal UI opened with ?pv=vod&pvapi=…&pvname=…[&pvcats=…] (a 点播源) or ?pv=live&pvu=… / pvstash=… (a 直播源).
// The page adds those params to every request, so the preview lives entirely in the URL: that one source is the only one visible,
// nothing is read from or written to the config.
function previewOf(q) {
  const kind = q.get('pv');
  if (kind !== 'vod' && kind !== 'live') return null;
  const name = str(q.get('pvname')).slice(0, 60) || '预览';
  if (kind === 'vod') {
    const api = str(q.get('pvapi')).trim();
    if (!/^https?:\/\//.test(api) && !LOCAL_VOD.test(api)) return { bad: '不是可预览的接口地址' };
    let cats = []; try { cats = JSON.parse(q.get('pvcats') || '[]').map(String).filter(Boolean); } catch {}
    return { site: { key: 'preview', name, api, ...(cats.length ? { categories: cats } : {}) }, liveList: [] };
  }
  const url = str(q.get('pvu')).trim(), stash = str(q.get('pvstash'));
  if (!stash && !/^https?:\/\//.test(url) && !/^local:[\w.-]+$/.test(url)) return { bad: '不是可预览的直播源地址' };
  return { site: null, live: { url, stash, name }, liveList: [{ key: 'preview', name, kids: false, adult: false }] };
}
async function previewLive(pv) {
  const { url, stash, name } = pv.live;
  const text = stash ? (/^[a-f0-9]{12}$/.test(stash) ? await fsp.readFile(path.join(PREVIEWS, stash), 'utf8').catch(() => null) : null) : await liveText(url, true);
  if (text === null) return null;
  return parseLive(text, { url, name });
}
async function api(route, q, res, req) {
  const pv = previewOf(q);
  if (pv && (pv.bad || safety.level !== 'all')) return send(res, pv.bad ? 400 : 403, { error: pv.bad || '预览只能在安全级别「全部」下使用' });
  const SITES = pv ? (pv.site ? [pv.site] : []) : visibleSites();
  const write = req.method !== 'GET';
  // Source settings (点播源 / 直播源 / 导入 / 本地媒体 folders) can only be changed at 安全级别「全部」: they carry the 成人 flags
  // that the other levels rely on. Safety level belongs to the account and is changed by an admin (console/users/update).
  if (write && !srcWriteOk(req) && /^(config(\/.*)?|live\/(raw|edit|merge)|vod\/raw|recognize|classify|local)$/.test(route))
    return needAdmin(res, req);

  const leader = async (op, args) => { const r = await rpc(op, args); return send(res, r.code || 200, r.body); };

  // ---- batch: many small reads in one round trip (client DataLoader) ----
  // POST {requests:[{route, q}]} → NDJSON, one line {i, status, body} per request *as it finishes*, so a slow one
  // (javdb is paced) never holds back the fast ones. Each sub-request runs through this very function as a GET,
  // so safety level, site visibility and error handling are identical to the single endpoints. Identical
  // sub-requests in one batch are computed once.
  if (route === 'batch') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const body = await readBody(req);
    const list = (Array.isArray(body.requests) ? body.requests : []).slice(0, BATCH_MAX);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const shared = new Map();
    const run = r => {
      const route = str(r && r.route), params = new URLSearchParams(r && typeof r.q === 'object' && r.q ? r.q : {});
      if (!BATCHABLE.test(route)) return Promise.resolve({ status: 400, body: { error: 'not batchable' } });
      params.sort();
      const key = route + '?' + params;
      if (!shared.has(key)) shared.set(key, captureApi(route, params, req));
      return shared.get(key);
    };
    let next = 0;
    // 一条子请求卡住 (上游不响应 / 本地进程正忙) 不能让整条 NDJSON 流一直开着: 到点就回一条超时,
    // 页面那颗转圈才会停下来给用户一个「重试」, 而不是无限转。
    const SUB_TIMEOUT = Number(process.env.BATCH_SUB_TIMEOUT_MS) || 25e3;
    const withDeadline = p => new Promise(ok => {
      let fin;
      const t = setTimeout(() => fin({ status: 503, body: { error: '加载超时，请重试' } }), SUB_TIMEOUT);
      t.unref?.();
      fin = v => { clearTimeout(t); ok(v); };
      p.then(fin, e => fin({ status: 502, body: { error: e.message || String(e) } }));
    });
    const worker = async () => {
      while (next < list.length && !res.destroyed) {
        const i = next++;
        const out = await withDeadline(run(list[i]));
        if (!res.destroyed) res.write(JSON.stringify({ i, ...out }) + '\n');
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_PAR, list.length) }, worker));
    return res.end();
  }

  // ---- 账号：用户名 + 密码，历史 / 收藏 / 偏好按账号隔离 (users.js)。会话令牌在 X-Session 头里 ----
  if (route === 'acct' || route.startsWith('acct/')) {
    const sub = route.slice(5), body = write ? await readBody(req, 4e6) : {};
    const ip = req.socket.remoteAddress || '';
    const r = await rpc('acct', { sub, method: req.method, body, session: sessionToken(req), ip, ua: str(req.headers['user-agent']), adminOk: adminAuthed(req) });
    if (write && (sub === 'password' || sub === 'delete' || sub === 'logout' || sub === 'level')) broadcastReload();
    return send(res, r.code || 200, r.body);
  }

  // ---- 管理后台 (public/admin/): 只有管理员 (管理员账号 / 管理员令牌) 能用；不受自己当前安全级别影响, 读写的都是完整数据 ----
  if (route.startsWith('console/')) {
    const sub = route.slice(8);
    if (sub === 'me' && !write) return send(res, 200, { admin: adminAuthed(req), user: req.who || null, level: safety.level });
    if (!adminAuthed(req)) return send(res, 403, { error: '需要管理员令牌', admin: true });
    if (sub === 'users' && !write) return leader('acctAdmin', { op: 'list' });
    if (sub === 'users/detail' && !write) return leader('acctAdmin', { op: 'detail', body: { id: q.get('id') } });
    if (sub.startsWith('users/') && write) {
      const op = sub.slice(6);
      if (!['create', 'update', 'password', 'kick', 'delete'].includes(op)) return send(res, 404, { error: 'unknown api' });
      return leader('acctAdmin', { op, body: await readBody(req) });
    }
    if (sub === 'local' && !write) return send(res, 200, { cfg: localView(localCfg), status: await rpc('localStatus'), exts: [...MEDIA_EXT], ffmpeg: !!FFMPEG, urls: lanIps().map(ip => `http://${ip}:${PORT}/api/local/vod`) });
    if (sub === 'local' && req.method === 'PUT') return send(res, 200, await rpc('localSave', await readBody(req)));
    // 字幕源: 内置迅雷 (不用配), 射手网(伪) / OpenSubtitles 填了 Token/Key 才启用
    if (sub === 'subtitle' && !write) return send(res, 200, subCfg);
    if (sub === 'subtitle' && req.method === 'PUT') {
      const b = await readBody(req);
      subCfg = { xunlei: b.xunlei !== false,
        assrt: { enabled: !!(b.assrt && b.assrt.enabled), token: str(b.assrt && b.assrt.token).trim().slice(0, 100) },
        opensubtitles: { enabled: !!(b.opensubtitles && b.opensubtitles.enabled), apiKey: str(b.opensubtitles && b.opensubtitles.apiKey).trim().slice(0, 100) } };
      saveSubCfg();
      broadcastReload();   // 多进程 (cluster): 写盘只在接到这个请求的那个进程里发生, 其它进程 (处理 /api/subtitle/search 的那些) 靠这一步跟着重新读盘
      return send(res, 200, subCfg);
    }
    if (sub === 'local/scan' && write) return send(res, 200, await rpc('localScan'));
    if (sub === 'config' && !write) return send(res, 200, config);   // 完整配置 (含成人源)
    if (sub === 'config' && req.method === 'PUT') return leader('config', { op: 'put', body: await readBody(req) });
    if (sub === 'overview' && !write) {
      const ul = await rpc('acctAdmin', { op: 'list' });
      const us = ul.body.users || [];
      return send(res, 200, { users: us.length, byLevel: { kids: us.filter(u => u.level === 'kids').length, standard: us.filter(u => u.level === 'standard').length, all: us.filter(u => u.level === 'all').length }, unlimited: us.filter(u => u.unlimited).length,
        sites: config.sites.filter(s => !s.members).length, groups: config.sites.filter(s => s.members).length, lives: config.lives.length, adultSites: config.sites.filter(s => s.adult).length, kidsSites: config.sites.filter(s => s.kids).length,
        register: ul.body.register, sessions: us.reduce((n, u) => n + u.sessions, 0), history: us.reduce((n, u) => n + u.history, 0), favs: us.reduce((n, u) => n + u.favs, 0) });
    }
    return send(res, 404, { error: 'unknown api' });
  }

  // ---- 管理员 ----
  if (route.startsWith('admin/')) {
    const sub = route.slice(6), ip = req.socket.remoteAddress || '';
    const isAdmin = adminAuthed(req);
    if (sub === 'login' && write) {
      const f = failures.get('a|' + ip);
      if (f && f.n >= 5 && f.reset > Date.now()) { res.setHeader('Retry-After', '60'); return send(res, 429, { error: '管理员令牌错误次数太多，请 1 分钟后再试' }); }
      const t = String((await readBody(req)).token || '').trim();
      if (!adminTokenOk(t)) {
        const x = f && f.reset > Date.now() ? f : { n: 0, reset: Date.now() + 60000 };
        x.n++; failures.set('a|' + ip, x);
        return send(res, 403, { error: '管理员令牌不对' });
      }
      failures.delete('a|' + ip);
      const secure = req.socket.encrypted || /^https\b/i.test(req.headers['x-forwarded-proto'] || '');
      res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${encodeURIComponent(ADMIN_TOKEN)}; Path=/; Max-Age=315360000; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
      return send(res, 200, { ok: true });
    }
    if (sub === 'logout' && write) { res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`); return send(res, 200, { ok: true }); }
    if (sub === 'status' && !write && !isAdmin) return send(res, 200, { authed: false });
    if (!isAdmin) return send(res, 403, { error: '需要管理员令牌', admin: true });
    if (sub === 'events' && !write) {
      // SSE: 任务状态 (进度 / 日志) 有变化就推一条，空闲时每 10 秒一条心跳; 服务重启时连接断开，浏览器自动重连并拿到新的 boot。
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.socket?.setNoDelay(true); res.socket?.setTimeout(0);
      res.write('retry: 1500\n\n');
      let last = '', beat = 0, gone = false, busy = false;
      const tick = async () => {
        if (gone || busy) return;
        busy = true;
        try {
          const r = await rpc('admin', { op: 'job' }, 5000);
          const data = JSON.stringify(r.body);
          if (data !== last) { last = data; beat = 0; res.write(`event: job\ndata: ${data}\n\n`); }
          else if (++beat >= 10) { beat = 0; res.write(': ping\n\n'); }
        } catch {} finally { busy = false; }
      };
      const timer = setInterval(tick, 1000);
      res.on('close', () => { gone = true; clearInterval(timer); });
      return tick();
    }
    const ops = { status: 'GET', cancel: 'POST', check: 'POST', restart: 'POST', update: 'POST', clear: 'POST', rotate: 'POST' };
    if (ops[sub] !== req.method) return send(res, 404, { error: 'unknown api' });
    return leader('admin', { op: sub, body: write ? await readBody(req) : {} });
  }

  // ---- safety / config: written by the leader, then every worker reloads ----
  if (route === 'safety') {
    // 安全级别属于账号, 不能在这里改 (管理员在后台改账号的级别); 这里只告诉页面「我现在是什么级别、是不是管理员」
    if (write) return send(res, 405, { error: '安全级别由管理员在后台按账号设置' });
    return send(res, 200, { level: safety.level, admin: adminAuthed(req), guest: !req.who, unlimited: !!req.who?.unlimited });
  }
  if (route.startsWith('config')) {
    if (!write) {
      if (safety.level === 'all' || adminAuthed(req)) return send(res, 200, config);   // 管理员永远拿完整配置
      // Outside 全部 the 成人 sources are not even listed (live sources keep their index: a key is a position).
      const keys = new Set(SITES.flatMap(s => [s.key, ...(s.memberSites || []).map(m => m.key)]));
      return send(res, 200, { sites: config.sites.filter(s => keys.has(s.key)).map(s => s.members ? { ...s, members: s.members.filter(k => keys.has(k)) } : s),
        lives: config.lives.map(l => liveSrcOk(l) ? l : { name: '', url: '', hidden: 1 }) });
    }
    if (!srcWriteOk(req)) return needAdmin(res, req);
    const op = { config: 'put', 'config/reset': 'reset', 'config/add': 'add', 'config/import': 'import' }[route];
    if (!op || (op === 'put' && req.method !== 'PUT')) return send(res, 404, { error: 'unknown api' });
    return leader('config', { op, body: await readBody(req) });
  }
  if (route === 'check') {
    deadUntil.clear(); // a user-run test starts clean: no 聚合源 member stays skipped because of an earlier failure
    const t = Date.now();
    try {
      const b = await cmsGet({ name: '', api: q.get('api') }, { ac: 'list' }, true);
      return send(res, 200, { ok: true, ms: Date.now() - t, total: Number(b.total) || 0 });
    } catch (e) { return send(res, 200, { ok: false, error: e.message }); }
  }
  if (route === 'classify' && write) {
    const b = await readBody(req);
    const apis = (Array.isArray(b.apis) ? b.apis : []).map(str).filter(u => /^https?:\/\//.test(u)).slice(0, 200);
    return send(res, 200, { results: await classifyApis(apis), ratio: CLS_RATIO });
  }
  // Preview (a source that is not in the config yet, opened in the normal UI): pasted live lists have no URL, so the text is parked in a file first.
  if (route === 'preview/stash' && write) {
    if (safety.level !== 'all') return send(res, 403, { error: '预览只能在安全级别「全部」下使用' });
    const id = crypto.randomBytes(6).toString('hex');
    await fsp.mkdir(PREVIEWS, { recursive: true });
    // a file, not memory: requests may land on any worker process; old ones are swept away
    for (const n of await fsp.readdir(PREVIEWS).catch(() => [])) { const p = path.join(PREVIEWS, n); if (Date.now() - (await fsp.stat(p).catch(() => ({ mtimeMs: 0 }))).mtimeMs > 24 * 3600e3) fsp.unlink(p).catch(() => {}); }
    await fsp.writeFile(path.join(PREVIEWS, id), str((await readBody(req)).text));
    return send(res, 200, { id });
  }
  if (route === 'recognize' && write) return send(res, 200, await recognize((await readBody(req)).text));
  if (route === 'recognize/stream' && write) {
    // Same as recognize, but streams progress lines (NDJSON) while it works; the last line is {t:'result', …}.
    const body = await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const emit = o => { if (!res.destroyed) res.write(JSON.stringify(o) + '\n'); };
    const beat = setInterval(() => emit({ t: 'ping' }), 8000);
    try { emit({ t: 'result', ...(await recognize(body.text, emit)) }); } catch (e) { emit({ t: 'error', error: e.message || String(e) }); }
    clearInterval(beat); return res.end();
  }
  if (process.env.TVBOX_TEST_HOOKS === '1' && route === '_busy') { const t = Date.now() + (Number(q.get('ms')) || 3000); while (Date.now() < t); return send(res, 200, { ok: 1 }); }
  if (process.env.TVBOX_TEST_HOOKS === '1' && route === '_throw') { setTimeout(() => { throw new Error('test boom'); }, 10); return send(res, 200, { ok: 1 }); }
  if (route === 'health') return send(res, 200, { pid: process.pid, uptime: Math.round(process.uptime()), ...GUARD.stats, limits: global.__tvboxGuard?.limits || null });
  if (route === 'info') return send(res, 200, { urls: lanIps().map(ip => `http://${ip}:${PORT}`), ...(TLS?.cert ? { httpsUrls: lanIps().map(ip => `https://${ip}:${HTTPS_PORT}`) } : {}), ffmpeg: !!FFMPEG, loopback: isLoopback(req), admin: adminAuthed(req) });

  // ---- 本地媒体: folders, scan, and the CMS API for TVBox / FongMi ----
  if (route === 'local') {
    if (!adminAuthed(req)) return needAdmin(res, req);   // 目录路径只给管理员看
    if (!write) return send(res, 200, { cfg: localView(localCfg), status: await rpc('localStatus'), exts: [...MEDIA_EXT], ffmpeg: !!FFMPEG,
      urls: lanIps().map(ip => `http://${ip}:${PORT}/api/local/vod`) });
    if (!srcWriteOk(req)) return needAdmin(res, req);
    return send(res, 200, await rpc('localSave', await readBody(req)));
  }
  // 重复视频: 每组带完整文件路径, 所以只给管理员; rule = 留哪一个 (size 最大 / mtime 最近修改 / ctime 最近创建)
  if (route === 'local/dups' && !write) {
    if (!adminAuthed(req)) return send(res, 403, { error: '重复视频带完整文件路径，只有管理员能看', admin: true });
    return send(res, 200, await rpc('localDups', { rule: q.get('rule') || 'size' }, 300000));
  }
  // 重复视频豁免名单: 记下的文件以后不再算重复 (可以恢复)。GET 看名单, POST {add:[]|del:[]|clear:true} 改
  if (route === 'local/skip') {
    if (!adminAuthed(req)) return send(res, 403, { error: '豁免名单只有管理员能改', admin: true });
    return send(res, 200, await rpc('localSkip', write ? await readBody(req) : {}, 20000));
  }
  // Open a local file in this computer's default player / show it in the file manager. Only for a browser running
  // on this same machine (see isLoopback), and only for files in the scan index that the safety level lets through.
  if (route === 'local/open' && write) {
    if (!isLoopback(req)) return send(res, 403, { error: '只有在这台电脑本机（localhost）上打开才能调用系统播放器' });
    const b = await readBody(req);
    const f = localIndex().byFile.get(str(b.id));
    if (!f || !localCfg.enabled || !localCatOk(localIndex().catById.get(f.item.cat))) return send(res, 404, { error: '找不到文件' });
    if (!['play', 'reveal'].includes(b.action)) return send(res, 400, { error: 'action 要么是 play 要么是 reveal' });
    if (!await fsp.stat(f.path).then(st => st.isFile(), () => false)) return send(res, 404, { error: '文件已不在磁盘上，重新扫描一下' });
    try { await openPath(f.path, b.action === 'reveal'); } catch (e) { return send(res, 500, { error: '打开失败：' + (e.message || e) }); }
    return send(res, 200, { ok: true });
  }
  // 管理员把本地资源的文件移到回收站 (不是硬删)。ids = 文件 id (扫描索引里的 files[].id), 不接受路径
  if (route === 'local/trash' && write) {
    if (!adminAuthed(req)) return send(res, 403, { error: '需要管理员令牌', admin: true });
    const b = await readBody(req), snap = localIndex();
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(str))].filter(id => { const f = snap.byFile.get(id); return f && localCfg.enabled && localCatOk(snap.catById.get(f.item.cat)); }).slice(0, 500);
    if (!ids.length) return send(res, 404, { error: '找不到文件，可能已经被删除，重新扫描一下' });
    const r = await rpc('localTrash', { ids, permanent: b.permanent === true }, 120000).catch(e => ({ done: [], failed: ids, noBin: [], error: e.message }));
    if (!r.done.length && !r.noBin.length) return send(res, 500, { error: (b.permanent === true ? '删除失败' : '移到回收站失败') + (r.error ? '：' + r.error : '（文件可能正被别的程序占用，或没有权限）') });
    // noBinIds: 回收站放不下的那些 —— 页面再向管理员确认一次, 同意了才带 permanent:true 回来永久删除
    return send(res, 200, { ok: true, trashed: r.done.length, failed: r.failed.length, noBinIds: r.noBin, ...(r.error && !r.done.length ? { error: r.error } : {}) });
  }
  // 播放器拖进度条到还没转出来的地方: 先问一句「转到这儿要不要重开」, 等转好 (或确认已经覆盖) 再让 <video> 去取 index.m3u8，
  // 避免两边各自判断导致重复重开。拿到的 offset 是这段 HLS 时间轴 0 点对应文件里的第几秒。
  if (route === 'local/hlsat') return send(res, 200, await rpc('hlsOpen', { id: q.get('id') || '', t: q.get('t') }, 90000));
  // 本地字幕: 视频旁边同名的 .srt/.ass/.ssa/.vtt——只列出来 (真的要内容再读, 这里不碰磁盘以外的大文件)
  if (route === 'local/subs') {
    const f = localIndex().byFile.get(q.get('id') || '');
    if (!f || !localCfg.enabled || !localCatOk(localIndex().catById.get(f.item.cat))) return send(res, 404, { error: '找不到文件' });
    return send(res, 200, { subs: localSubs(f.path).map(s => ({ key: s.file, ext: s.ext, lang: s.lang })) });
  }
  // 远程字幕: 按名字/番号搜索 (内置迅雷, 另加射手网(伪)/OpenSubtitles——配了 Token/Key 才启用)
  // stream=1: 边搜边推 (NDJSON), 前端不用等所有源都回来
  if (route === 'subtitle/search') {
    if (q.get('stream') === '1') return subtitleSearchStream(res, q.get('q') || '');
    return send(res, 200, { results: await subtitleSearch(q.get('q') || '') });
  }
  if (route === 'subtitle/fetch') {
    // <track src> 直接拿这个当 .vtt 用, 所以成功时给纯文本, 不包一层 JSON
    const r = await subtitleFetch({ source: q.get('source') || '', url: q.get('url') || '', ext: q.get('ext') || '', id: q.get('id') || '' });
    if (r.error) return send(res, 404, r.error, 'text/plain; charset=utf-8');
    return send(res, 200, r.vtt, 'text/vtt; charset=utf-8');
  }
  // 成人资源的默认字幕: 按番号搜一遍, 把候选正文下下来比字数和简繁, 挑一条最好的 (见 subtitlePick)
  if (route === 'subtitle/pick') return send(res, 200, (await subtitlePick(q.get('code') || '', q.get('q') || '')) || { pick: null });
  if (route === 'probe') return send(res, 200, await probeStream(q.get('u') || ''));
  if (route === 'speed') return send(res, 200, await speedOf(q.get('u') || '', q.get('fresh') === '1'));
  // 自动识别片头 / 片尾 / 每集重复的广告: 立刻返回，没算完是 pending，客户端过一会儿再问
  if (route === 'skipmarks') {
    // 本地媒体: /media/f/<id>.<ext> 换成磁盘上的文件路径给 ffmpeg (和 /media/f 一样要求这个文件当前看得到)
    // 转码播放的 /media/h/<id>/index.m3u8 也一样 (取原文件的声音, 不取正在边转边写的列表); 已下载的 /dl/<任务>/index.m3u8 | video.mp4 换成下载目录里的文件
    const local = u => {
      u = u || '';
      const m = /^\/media\/f\/([^/?#]+?)(?:\.\w+)?$/.exec(u) || /^\/media\/h\/([^/?#]+)\/index\.m3u8$/.exec(u);
      if (m) {
        const snap = localIndex(), f = snap.byFile.get(m[1]);
        return f && localCfg.enabled && localCatOk(snap.catById.get(f.item.cat)) ? f.path : '';
      }
      const d = /^\/dl\/([\w-]+)\/(index\.m3u8|video\.mp4)$/.exec(u);
      if (d) { const fp = path.join(DL, d[1], d[2]); return fs.existsSync(fp) ? fp : ''; }
      return u;
    };
    return send(res, 200, await rpc('skipmarks', { u: local(q.get('u')), n: local(q.get('n')), peek: q.get('peek') === '1' }, 5000).catch(() => ({ status: 'none' })));
  }
  if (route === 'adsegs') return send(res, 200, await adSegments(q.get('u') || ''));
  if (route === 'local/scan' && write) return send(res, 200, await rpc('localScan'));
  if (route === 'local/vod') {
    const host = /^([\w-]+\.)*[\w-]+(:\d+)?$|^\[[\da-f:]+\](:\d+)?$/i.test(req.headers.host || '') ? req.headers.host : `${lanIps()[0] || '127.0.0.1'}:${PORT}`;
    return send(res, 200, localCms(Object.fromEntries(q), `${req.socket.encrypted ? 'https' : 'http'}://${host}`, LOCAL_KEY.test(q.get('src') || '') ? q.get('src') : ''));
  }

  // ---- live: speed test, raw text editing, covers ----
  if (route === 'checklive') return send(res, 200, await checkLive(q.get('url') || '', q.get('name') || ''));
  if (route === 'vod/group') {
    // Snapshot of a 聚合源 as local list text. The members are read from the saved config (by key); `keys` may also be passed
    // for rows that were just added in the settings page and not saved yet.
    const keys = (q.get('keys') || '').split(',').map(s => s.trim()).filter(Boolean);
    const members = keys.map(k => config.sites.find(x => x.key === k && x.api && !x.members)).filter(Boolean)
      .filter(m => safety.level === 'all' || !m.adult);
    if (!members.length) return send(res, 200, { text: '', error: '这个聚合源的成员都不在已保存的源里（先点「保存」再试），或当前安全级别下不可用' });
    try { return send(res, 200, await groupText({ memberSites: members }, { done: 0, total: 0, titles: 0, cancel: false })); }
    catch (e) { return send(res, 200, { text: '', error: e.message }); }
  }
  if (route === 'vod/snap') {
    const body = write ? await readBody(req) : {};
    const id = String(write ? body.id : q.get('id') || '').replace(/[^\w]/g, '').slice(0, 24);
    if (!id) return send(res, 400, { error: 'missing id' });
    const op = !write ? 'status' : ['start', 'stop', 'cancel', 'commit'].includes(body.op) ? body.op : '';
    if (!op) return send(res, 400, { error: 'bad op' });
    const r = await rpc('vodSnap', { op, id, api: body.api, keys: Array.isArray(body.keys) ? body.keys.map(String) : undefined, withText: q.get('text') === '1' });
    return send(res, 200, r);
  }
  if (route === 'vod/raw') {
    if (req.method === 'GET') {
      try { return send(res, 200, await vodText(q.get('api') || '', { done: 0, total: 0, titles: 0, cancel: false }).then(r => typeof r === 'string' ? { text: r } : r)); }
      catch (e) { return send(res, 200, { text: '', error: e.message }); }
    }
    if (!srcWriteOk(req)) return needAdmin(res, req);
    return leader('config', { op: 'vodRaw', body: await readBody(req, 512e6) });
  }
  if (route === 'live/raw') {
    if (req.method === 'GET') {
      try { return send(res, 200, { text: await liveText(q.get('url') || '', true) }); }
      catch (e) { return send(res, 200, { text: '', error: e.message }); }
    }
    if (!srcWriteOk(req)) return needAdmin(res, req);
    return leader('config', { op: 'liveRaw', body: await readBody(req, 512e6) });
  }
  // 编辑文本 in VS Code (this machine only): the list becomes a local file under data/lives and that file is opened in the
  // editor; saved edits are read from disk on every load, so nothing else has to be done afterwards.
  if (route === 'live/edit' && write) {
    if (!isLoopback(req)) return send(res, 403, { error: '只有在这台电脑本机（localhost）上才能调用 VS Code' });
    if (!srcWriteOk(req)) return needAdmin(res, req);
    const url = str((await readBody(req)).url);
    let file;
    if (url.startsWith('local:')) file = path.basename(url.slice(6));
    else {
      file = crypto.randomBytes(5).toString('hex') + '.m3u';
      await fsp.writeFile(path.join(LIVES, file), await liveText(url, true));
    }
    const full = path.join(LIVES, file);
    try { await openInVSCode(full); } catch (e) { return send(res, 200, { ok: false, url: 'local:' + file, error: e.message }); }
    return send(res, 200, { ok: true, url: 'local:' + file, path: full });
  }
  if (route === 'live/merge' && write) {
    if (!srcWriteOk(req)) return needAdmin(res, req);
    return leader('config', { op: 'liveMerge', body: await readBody(req) });
  }
  if (route === 'live/thumb' || route === 'live/preview') {
    const u = q.get('u') || '';
    if (!/^https?:\/\//.test(u)) return send(res, 400, { error: 'bad url' });
    if (req.method === 'POST' && route === 'live/thumb') {
      // Fallback when the server has no ffmpeg: the browser captured a frame from the hover preview.
      const { data } = await readBody(req);
      const m = /^data:image\/jpeg;base64,(.+)$/.exec(str(data));
      if (m) await fsp.writeFile(mediaFile('thumb', u), Buffer.from(m[1], 'base64'));
      return send(res, 200, { ok: !!m });
    }
    const kind = route === 'live/thumb' ? 'thumb' : 'preview', sig = reqCtx.getStore()?.signal;
    let left = false;
    const leave = () => { if (!left) { left = true; rpc('media', { kind, url: u, hold: 'leave' }).catch(() => {}); } };
    sig?.addEventListener('abort', leave, { once: true });
    let file;
    try { file = await rpc('media', { kind, url: u, hold: 'ref' }, 90000); } finally { sig?.removeEventListener('abort', leave); }
    if (sig?.aborted) return;
    if (!file) return send(res, 404, { error: FFMPEG ? '截不到画面' : '服务端没有 ffmpeg' });
    res.writeHead(200, { 'Content-Type': route === 'live/thumb' ? 'image/jpeg' : 'image/gif', 'Cache-Control': 'max-age=300' });
    return fs.createReadStream(file).pipe(res);
  }

  // ---- javdb (成人元数据，仅在非儿童级别开放) ----
  if (route === 'javdb') {
    if (safety.level !== 'all') return send(res, 200, { found: false });
    return send(res, 200, await rpc('javdb', { code: q.get('code') || '' }));
  }

  // ---- 豆瓣 ----
  if (route === 'douban/rating') return send(res, 200, await rpc('dbRating', { name: q.get('name') || '', year: q.get('year') || '' }));
  if (route === 'douban/hot') return send(res, 200, safety.level === 'kids' ? { list: [] } : await rpc('dbHot', { type: ['movie', 'show', 'anime'].includes(q.get('type')) ? q.get('type') : 'tv' }));
  if (route === 'douban/charts') {
    if (safety.level === 'kids') return send(res, 200, { off: true });
    return send(res, 200, { ...CHARTS, genres: CHARTS.genres.filter(g => !g.adult || safety.level === 'all'), years: chartYears() });
  }
  if (route === 'douban/chart') {
    if (safety.level === 'kids') return send(res, 200, { list: [], end: true, error: '儿童模式下榜单不可用' });
    const args = Object.fromEntries(['kind', 'id', 'type', 'interval', 'genre', 'region', 'year', 'sort', 'start', 'count'].map(k => [k, q.get(k) || '']));
    try { return send(res, 200, await rpc('dbChart', args)); }
    catch (e) { return send(res, 200, { list: [], end: true, error: e.message }); }
  }

  // ---- downloads (leader runs the queue) ----
  if (route === 'downloads') {
    return leader('downloads', { method: req.method, id: q.get('id'), action: q.get('action'), body: req.method === 'POST' ? await readBody(req) : null });
  }

  // ---- 直播 ----
  if (route === 'sites') {
    return send(res, 200, sitesBody(SITES, pv));
  }
  if (route === 'live') {
    if (pv?.live) {
      const parsed = await previewLive(pv);
      return parsed ? send(res, 200, parsed) : send(res, 404, { error: '预览内容已过期，回到设置页重新点预览' });
    }
    const src = config.lives[Number(q.get('src')) || 0];
    if (!src || !liveSrcOk(src)) return send(res, 200, { groups: [] });
    const parsed = parseLive(await liveText(src.url), src);
    return send(res, 200, { ...parsed, groups: liveFilter(parsed.groups, src) });
  }

  // ---- 点播 ----
  // 一个源 / 聚合源的搜索范围; 聚合源标了成人时，它的成员在这里也按成人算 (评分 / 封面走 javdb)
  const scopeSites = only => only.memberSites ? only.memberSites.map(m => only.adult && !m.adult ? { ...m, adult: 1 } : m) : [only];
  if (route === 'person') {
    const name = (q.get('name') || '').trim();
    if (!name) return send(res, 400, { error: '缺少名字' });
    const only = SITES.find(s => s.key === q.get('site'));   // same scope switch as search: one source (a 聚合源 → its members) or all
    const want = only && !only.memberSites ? new Set((q.get('t') || '').split(',').map(x => x.trim()).filter(Boolean)) : new Set();
    return send(res, 200, { list: await person(name, q.get('role'), only ? scopeSites(only) : SITES.filter(s => !s.memberSites), want) });
  }
  if (route === 'search') {
    const wd = (q.get('wd') || '').trim();
    // `site` limits the search to one source (a 聚合源 → its members); without it every source is searched.
    const only = SITES.find(s => s.key === q.get('site'));
    const targets = only ? scopeSites(only) : SITES.filter(s => !s.memberSites);
    // Many sources answer a keyword with loosely related (or unrelated) titles. Keep a title only when the query is in its
    // name / alias, or its name is inside the query (a longer phrase such as "名字 第二季"); actors / directors are covered below.
    const nq = searchNorm(wd);
    const nameHit = d => {
      if (!nq) return true;
      for (const f of [d.vod_name, d.vod_sub, d.vod_en]) {
        const n = searchNorm(f);
        if (n && (n.includes(nq) || (n.length >= 2 && nq.includes(n)))) return true;
      }
      return false;
    };
    // `t` (逗号分隔的分类 id, 只在指定了单个源时生效): 只搜这些分类。源支持 t 就让它在分类里找 (命中更全), 不支持也没关系, 下面再按分类 id 过滤一遍。
    const want = only && !only.memberSites ? new Set((q.get('t') || '').split(',').map(x => x.trim()).filter(Boolean)) : new Set();
    const asks = want.size && want.size <= 3 ? [...want] : [];   // 选得多就不逐个问了: 搜一次再过滤
    const fetchHits = s => asks.length
      ? Promise.all(asks.map(t => cmsGet(s, { ac: 'detail', wd, t }, false, 8000).catch(() => ({ list: [] })))).then(bs => {
        const seen = new Set();
        return { list: bs.flatMap(b => b.list || []).filter(d => !seen.has(str(d.vod_id)) && seen.add(str(d.vod_id))) };
      })
      : cmsGet(s, { ac: 'detail', wd }, false, 8000);
    const out = await Promise.all(targets.map(s => fetchHits(s)
      .then(b => ({ site: s.key, all: (b.list || []).map(d => ({ d, it: item(s, d) })).filter(x => itemOk(s, x.it) && (!want.size || want.has(x.it.typeId))) }))
      .then(o => ({ site: o.site, all: o.all, list: o.all.filter(x => nameHit(x.d)) }))
      .catch(e => ({ site: s.name, error: e.message, list: [] }))));
    // Many sites' `wd` also matches vod_actor / vod_director. Any credited name containing the query counts;
    // hits are grouped per person (most works first), each list one per title + year, newest first.
    const credit = field => {
      const people = new Map();
      for (const { d, it } of out.flatMap(o => o.all || o.list)) {
        if (!wd || /解说|预告/.test(it.name + it.type)) continue;
        for (const p of new Set(splitPeople(d[field]).filter(p => p.includes(wd)))) {
          if (!people.has(p)) people.set(p, { seen: new Set(), list: [] });
          const g = people.get(p), k = it.name.replace(/\s+/g, '').replace(it.year, '') + '|' + it.year;
          if (!g.seen.has(k)) { g.seen.add(k); g.list.push(it); }
        }
      }
      return [...people].map(([name, g]) => ({ name, count: g.list.length }))
        .sort((a, b) => (b.name === wd) - (a.name === wd) || b.count - a.count).slice(0, 30);
    };
    return send(res, 200, { results: out.flatMap(o => o.list.map(x => x.it)), actor: credit('vod_actor'), director: credit('vod_director'),
      failed: out.filter(o => o.error).map(o => o.site) });
  }

  // A source that is not visible at this 安全级别 (e.g. a 成人 one, typed into the URL) is refused, not swapped for another.
  if (q.get('site') && !SITES.some(s => s.key === q.get('site'))) return send(res, 404, { error: '没有这个源（当前安全级别下不可用）' });
  const site = SITES.find(s => s.key === q.get('site')) || SITES[0];
  if (!site) return send(res, 404, { error: safety.level === 'kids' ? '儿童模式下没有少儿源，去「设置」添加' : '还没有点播源，去「设置」里添加' });

  if (route === 'categories') {
    const cats = site.memberSites ? await groupCategories(site) : await categories(site);
    // groups: 搜索页的二级分类树。聚合源没有一级, 全部平铺成一组。
    const groups = site.memberSites ? [{ id: '', name: '', children: cats.map(c => ({ id: c.id, name: c.name })) }] : await categoryGroups(site).catch(() => []);
    return send(res, 200, { categories: cats, groups });
  }
  if (route === 'list' && site.memberSites) return send(res, 200, await groupList(site, q.get('t') || '', q.get('pg') || '1'));
  if (route === 'detail' && site.memberSites) {
    const gd = await groupDetail(site, q.get('id'));
    if (!gd) return send(res, 404, { error: '没有这部（聚合源里的成员都打不开或没有）' });
    const { first, all } = gd, it = item(first.m, first.d);
    if (site.adult) it.adult = 1;   // 聚合源整体标了成人: 它的片都算成人 (成员自己没标也一样)
    if (!itemOk(first.m, it)) return send(res, 403, { error: '当前安全级别下不可看' });
    const ls = all.flatMap(({ m, d }) => lines(d).map(l => ({ ...l, name: `${m.name} · ${l.name}` })));
    const d = first.d;
    return send(res, 200, { ...it, typeId: catKey(it.type), site: site.key, siteName: site.name, id: q.get('id'), quality: it.quality || bestQuality(ls.map(l => l.quality)), blurb: clean(d.vod_content),
      actor: str(d.vod_actor), director: str(d.vod_director), actors: splitPeople(d.vod_actor), directors: splitPeople(d.vod_director), lang: str(d.vod_lang), lines: ls });
  }
  if (route === 'list') {
    let t = q.get('t') || '';
    // Whitelisted (e.g. 少儿) sites: "latest" comes from their first allowed category.
    if (!t && (site.categories || safety.level === 'kids')) t = (await categories(site))[0]?.id || '';
    // by: 只有本地媒体认 (整库排序), 别的源别把这个参数抛给上游
    const b = await cmsGet(site, { ac: 'detail', t, pg: q.get('pg') || '1', ...(site.local ? { by: q.get('by') || '' } : {}) });
    return send(res, 200, { list: (b.list || []).map(d => item(site, d)).filter(it => itemOk(site, it)),
      page: Number(b.page) || 1, pagecount: Number(b.pagecount) || 1 });
  }
  if (route === 'detail') {
    const b = await cmsGet(site, { ac: 'detail', ids: q.get('id') });
    const d = (b.list || [])[0];
    if (!d) return send(res, 404, { error: '没有这部' });
    const it = item(site, d);
    if (!itemOk(site, it)) return send(res, 403, { error: '当前安全级别下不可看' });
    const ls = lines(d);
    return send(res, 200, { ...it, quality: it.quality || bestQuality(ls.map(l => l.quality)), blurb: clean(d.vod_content), actor: str(d.vod_actor), director: str(d.vod_director),
      actors: splitPeople(d.vod_actor), directors: splitPeople(d.vod_director), lang: str(d.vod_lang), lines: ls, ...(site.local ? { local: true } : {}) });
  }
  send(res, 404, { error: 'unknown api' });
}

// ======================= 账号 (SQLite，只在 leader 里读写) =======================
let usersDb = null;
const getUsers = () => usersDb || (usersDb = require('./users')({ file: path.join(DATA, 'users.sqlite'), allowRegister: process.env.TVBOX_ALLOW_REGISTER !== '0' }));
rpcHandlers.acct = args => getUsers().handle(args);
rpcHandlers.who = ({ token }) => getUsers().who(token);
// 管理员后台的账号管理: 改完让所有 worker 丢掉缓存的会话信息 (级别 / 管理员身份马上生效)
rpcHandlers.acctAdmin = async ({ op, body }) => {
  const r = await getUsers().admin(op, body);
  if (op !== 'list') broadcastReload();
  return r;
};

// ======================= leader-side handlers =======================
rpcHandlers.config = async ({ op, body: b }) => {
  let extra = {};
  if (op === 'put') config = normalize(b);
  else if (op === 'reset') config = defaults();
  else if (op === 'liveRaw') {
    const file = str(b.url).startsWith('local:') ? path.basename(str(b.url).slice(6)) : crypto.randomBytes(5).toString('hex') + '.m3u';
    await fsp.writeFile(path.join(LIVES, file), str(b.text));
    broadcastReload();
    return { body: { url: 'local:' + file } };
  } else if (op === 'vodRaw') {
    const parsed = parseVodText(b.text);
    if (!parsed.items.length) return { code: 422, body: { error: '没有读到片：每行写「片名,播放地址」（地址要 http(s)），分类用「分类名,#genre#」' + (parsed.bad.length ? `；第 ${parsed.bad.slice(0, 5).join('、')} 行格式不对` : '') } };
    const file = LOCAL_VOD.test(str(b.api)) ? path.basename(str(b.api).slice(6)) : crypto.randomBytes(5).toString('hex') + '.txt';
    await fsp.writeFile(path.join(VODS, file), str(b.text));
    vodFileCache.clear();
    broadcastReload();
    return { body: { api: 'local:' + file, titles: parsed.items.length, cats: parsed.cats.length, bad: parsed.bad.length } };
  } else if (op === 'liveMerge') {
    // Merge several live sources into one local m3u: same group name joins, same stream url is kept once.
    const srcs = (Array.isArray(b.sources) ? b.sources : []).filter(s => s && s.url);
    const groups = new Map(), seen = new Set(), failed = [];
    let dup = 0;
    await Promise.all(srcs.map(async s => {
      try { s.parsed = parseLive(await liveText(str(s.url), true), { url: str(s.url), name: str(s.name) }).groups; }
      catch (e) { failed.push(str(s.name) || str(s.url)); }
    }));
    // Streams pasted from the clipboard carry the placeholder group 「剪贴板」 (a plain list: 「其他」): in a merge they go
    // under the name their source had before, not under a group of their own.
    for (const s of srcs) for (const g of s.parsed || []) for (const c of g.channels) {
      if (seen.has(c.url)) { dup++; continue; }
      seen.add(c.url);
      const gn = g.name === '剪贴板' || g.name === '其他' ? (str(s.name).trim() || g.name) : g.name;
      if (!groups.has(gn)) groups.set(gn, []);
      groups.get(gn).push(c);
    }
    if (!seen.size) return { code: 422, body: { error: '选中的直播源里没解析出频道' + (failed.length ? '（打不开：' + failed.join('、') + '）' : '') } };
    const clean = t => str(t).replace(/["\r\n]/g, ' ').trim();
    const out = ['#EXTM3U'];
    for (const [g, chs] of groups) for (const c of chs)
      out.push(`#EXTINF:-1${c.logo ? ` tvg-logo="${clean(c.logo)}"` : ''} group-title="${clean(g)}",${clean(c.name).replace(/,/g, ' ')}`, c.url);
    const file = crypto.randomBytes(5).toString('hex') + '.m3u';
    await fsp.writeFile(path.join(LIVES, file), out.join('\n') + '\n');
    broadcastReload();
    return { body: { url: 'local:' + file, channels: seen.size, groups: groups.size, dup, failed } };
  } else if (op === 'import') {
    if (!/^https?:\/\//.test(b.url || '')) return { code: 400, body: { error: '要 http(s) 地址' } };
    const found = await importFrom(b.url);
    const kept = await dropEmptySites(found.sites);
    found.sites = kept.sites;
    const cls = await classifyNew(found.sites);
    if (!found.sites.length && !found.lives.length) return { code: 422, body: { error: kept.dropped ? `找到的 ${kept.dropped} 个点播源都是 0 部内容，没有导入` : '没找到可直连的苹果CMS点播源或直播源' } };
    config = b.replace ? found : normalize({ sites: [...config.sites, ...found.sites], lives: [...config.lives, ...found.lives] });
    extra = { imported: { sites: found.sites.length, lives: found.lives.length, skippedEmpty: kept.dropped, adult: cls.adult, kids: cls.kids } };
  } else if (op === 'add') {
    // From clipboard recognition: append only what isn't there; pasted lists become local files.
    const lives = [];
    const haveText = new Set();
    for (const f of await fsp.readdir(LIVES).catch(() => [])) {
      if (config.lives.some(l => l.url === 'local:' + f)) haveText.add(textKey(await fsp.readFile(path.join(LIVES, f), 'utf8').catch(() => '')));
    }
    for (const l of Array.isArray(b.lives) ? b.lives : []) {
      if (l.empty) continue;
      if (l.text && haveText.has(textKey(l.text))) continue;
      if (l.text) {
        haveText.add(textKey(l.text));
        const file = crypto.randomBytes(5).toString('hex') + '.m3u';
        await fsp.writeFile(path.join(LIVES, file), str(l.text));
        lives.push({ name: str(l.name) || '剪贴板频道', url: 'local:' + file, ...(Number(l.kids) ? { kids: 1 } : {}), ...(Number(l.adult) ? { adult: 1 } : {}) });
      } else if (l.empty) continue;
      else if (/^https?:\/\//.test(str(l.url))) lives.push({ name: str(l.name) || hostOf(l.url), url: str(l.url), ...(Number(l.kids) ? { kids: 1 } : {}), ...(Number(l.adult) ? { adult: 1 } : {}) });
    }
    const haveApi = new Set(config.sites.filter(s => !s.categories).map(s => normApi(s.api)));
    const incoming = [];
    const haveVod = new Set();
    for (const s of config.sites) if (LOCAL_VOD.test(str(s.api))) haveVod.add(textKey(await fsp.readFile(path.join(VODS, path.basename(s.api.slice(6))), 'utf8').catch(() => '')));
    for (const s of Array.isArray(b.sites) ? b.sites : []) {
      if (typeof s.text !== 'string') { incoming.push(s); continue; }
      if (s.empty || haveVod.has(textKey(s.text)) || !parseVodText(s.text).items.length) continue;
      haveVod.add(textKey(s.text));
      const file = crypto.randomBytes(5).toString('hex') + '.txt';
      await fsp.writeFile(path.join(VODS, file), s.text);
      incoming.push({ name: str(s.name) || '分享的片单', api: 'local:' + file, probed: true, ok: true, ...(Number(s.kids) ? { kids: 1 } : {}), ...(Number(s.adult) ? { adult: 1 } : {}) });
    }
    const apiOf = new Map(incoming.filter(s => !s.members).map(s => [str(s.key), s.api]));
    const fresh = incoming.filter(s => s.members || s.categories || !haveApi.has(normApi(s.api)));
    // Already probed (and classified) during recognition: saving does no network work. Only API callers that skip that pay for it here.
    const probed = fresh.filter(s => s.probed), raw = fresh.filter(s => !s.probed);
    const kept = await dropEmptySites(raw);
    const sites = [...fresh.filter(s => s.probed ? !s.empty : kept.sites.includes(s))];
    const skippedEmpty = probed.filter(s => s.empty).length + kept.dropped;
    const cls = await classifyNew(sites.filter(s => !s.probed));
    for (const s of sites) if (s.probed) { if (s.adult) cls.adult++; else if (s.kids) cls.kids++; }
    // A pasted group refers to its members by key; re-point them at whatever source has the same link here.
    for (const g of sites.filter(s => s.members)) {
      g.members = g.members.map(k => {
        const api = apiOf.get(str(k)); if (!api) return k;
        return config.sites.find(x => x.api && normApi(x.api) === normApi(api) && !x.categories)?.key || str(k);
      });
    }
    const before = { s: config.sites.length, l: config.lives.length };
    config = normalize({ sites: [...config.sites, ...sites], lives: [...config.lives, ...lives] });
    extra = { added: { sites: config.sites.length - before.s, lives: config.lives.length - before.l, skippedEmpty, adult: cls.adult, kids: cls.kids } };
  }
  saveConfig();
  broadcastReload();
  return { body: { ...config, ...extra } };
};

// Queue order: strictly increasing, so a batch added in one request keeps its episode order.
let qSeq = 0;
const nextQ = () => (qSeq = Math.max(Date.now() * 1000, qSeq + 1));

rpcHandlers.downloads = async ({ method, id, action, body: b }) => {
  if (method === 'POST') {
    const added = [];
    for (const e of Array.isArray(b.items) ? b.items : [b]) {
      if (!/^https?:\/\//.test(str(e.url))) continue;
      const key = `${e.site}|${e.id}|${e.url}`;
      let j = jobs.find(x => x.key === key);
      if (j) { if (j.status === 'error' || j.status === 'paused') { j.status = 'queued'; j.qat = nextQ(); } }
      else {
        j = { id: crypto.randomBytes(6).toString('hex'), key, site: str(e.site), siteName: str(e.siteName), vid: str(e.id), name: str(e.name),
          pic: str(e.pic), adult: e.adult ? 1 : 0, line: Number(e.line) || 0, ep: Number(e.ep) || 0, epName: str(e.epName), url: e.url,
          status: 'queued', done: 0, total: 0, bytes: 0, at: Date.now(), qat: nextQ() };
        jobs.unshift(j);
      }
      added.push(j.id);
    }
    saveJobs(); pump();
    return { body: { added } };
  }
  if (method === 'DELETE') {
    const j = jobs.find(x => x.id === id);
    if (j) {
      const wasRunning = j.status === 'downloading';
      j.status = 'deleted';                         // stops its run (mine() turns false)
      jobs = jobs.filter(x => x !== j);             // remove first: the index can shift while we await
      saveJobs();
      // A running job's folder is removed again once its run has stopped (see pump()).
      await fsp.rm(path.join(DL, j.id), { recursive: true, force: true, maxRetries: wasRunning ? 3 : 0 }).catch(() => {});
    }
    return { body: { ok: true } };
  }
  if (method === 'PATCH') {
    // id '*' = every job (全部暂停 / 全部开始).
    const order = j => j.qat ?? j.at;
    for (const j of id === '*' ? [...jobs].sort((a, b) => order(a) - order(b)) : jobs.filter(x => x.id === id)) {
      if (action === 'pause' && ['queued', 'downloading'].includes(j.status)) j.status = 'paused';
      if (action === 'resume' && ['paused', 'error'].includes(j.status)) { j.status = 'queued'; j.qat = nextQ(); }
      if (action === 'top' && ['queued', 'paused', 'error'].includes(j.status)) { j.status = 'queued'; j.qat = Math.min(0, ...jobs.map(x => x.qat ?? 0)) - 1; }
    }
    saveJobs(); pump();
    return { body: { ok: true } };
  }
  let free = null;
  try { const st = await fsp.statfs(DL); free = st.bavail * st.bsize; } catch {}
  const queue = jobs.filter(x => x.status === 'queued').sort((a, b) => (a.qat ?? a.at) - (b.qat ?? b.at)).map(x => x.id);
  // 成人 downloads (flagged, or from a source that is hidden at this level) are not listed outside 全部.
  const shown = j => { if (safety.level === 'all') return true; if (j.adult) return false; if (LOCAL_KEY.test(j.site)) return safety.level !== 'kids'; const s = config.sites.find(x => x.key === j.site); return !!s && !s.adult && (safety.level !== 'kids' || !!s.kids); };
  return { body: { jobs: jobs.filter(shown).map(j => ({ ...jobView(j), qpos: queue.indexOf(j.id) + 1 })), free, dir: DL, maxJobs: MAX_JOBS } };
};

// True only for a browser on this very machine: the socket peer is loopback AND the request is addressed to
// localhost (a page on another site that resolves its own name to 127.0.0.1 — DNS rebinding — carries its own
// Host / Origin and is refused).
function isLoopback(req) {
  const peer = str(req.socket.remoteAddress).replace(/^::ffff:/, '');
  if (!(peer === '127.0.0.1' || peer === '::1')) return false;
  const loop = h => { try { const n = new URL('http://' + h).hostname; return n === 'localhost' || n === '127.0.0.1' || n === '[::1]'; } catch { return false; } };
  if (!loop(req.headers.host || '')) return false;
  const o = req.headers.origin;
  if (o && o !== 'null') { try { if (!loop(new URL(o).host)) return false; } catch { return false; } }
  return true;
}
// Hand a file to the OS. Arguments go as an array (no shell), so file names can't inject commands.
// Windows: the window of what we open must stay visible (no windowsHide here), explorer wants backslashes, and
// `/select,"path"` has to reach it with the quotes intact (windowsVerbatimArguments). explorer.exe exits non-zero
// even when it worked, so only a failure to start counts as an error.
function openPath(file, reveal) {
  const win = process.platform === 'win32';
  if (win) file = path.win32.normalize(file.replace(/\//g, '\\'));
  const [cmd, args] = process.platform === 'darwin' ? ['open', reveal ? ['-R', file] : [file]]
    : win ? (reveal ? [process.env.SystemRoot ? path.win32.join(process.env.SystemRoot, 'explorer.exe') : 'explorer.exe', [`/select,"${file}"`]]
        : [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `start "" "${file}"`]])
    : ['xdg-open', [reveal ? path.dirname(file) : file]];
  return new Promise((ok, bad) => {
    const p = spawn(cmd, args, { stdio: 'ignore', detached: !win, windowsVerbatimArguments: win });
    p.on('error', bad);
    p.unref();
    setTimeout(ok, 200);
  });
}
// VS Code: the `code` command when it is on PATH, else the app itself (macOS / Windows default install locations).
function openInVSCode(file) {
  const win = process.platform === 'win32';
  const tries = [[win ? 'code.cmd' : 'code', [file]]];
  if (process.platform === 'darwin') tries.push(['open', ['-a', 'Visual Studio Code', file]]);
  if (win && process.env.LOCALAPPDATA) tries.push([path.win32.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'), [file]]);
  const run = ([cmd, args]) => new Promise((ok, bad) => {
    const p = spawn(cmd, args, { stdio: 'ignore', detached: !win, shell: win && /\.cmd$/i.test(cmd) });
    let done = false;
    p.on('error', e => { if (!done) { done = true; bad(e); } });
    p.on('exit', c => { if (!done && c) { done = true; bad(new Error('exit ' + c)); } });
    p.unref();
    setTimeout(() => { if (!done) { done = true; ok(); } }, 1200);
  });
  return (async () => {
    for (const t of tries) { try { return await run(t); } catch {} }
    throw new Error('没找到 VS Code（命令行 code 不可用）');
  })();
}
function lanIps() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map(i => i.address);
}

// Live source formats: m3u/m3u8 channel list (#EXTINF + group-title), TVBox txt (名称,url + #genre#),
// or a single HLS stream (.m3u8 with #EXT-X-TARGETDURATION / STREAM-INF) → one channel.
function parseLive(text, src = {}) {
  const groups = new Map();
  const add = (g, ch) => { if (!groups.has(g)) groups.set(g, []); groups.get(g).push(ch); };
  const rows = text.split(/\r?\n/).map(l => l.trim());
  if (/^https?:\/\//.test(src.url || '') && /#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE)/.test(text)) {
    add(src.name || '直播', { name: src.name || '直播', logo: '', url: src.url });
  } else if (text.includes('#EXTINF')) {
    let pending = null;
    for (const l of rows) {
      if (l.startsWith('#EXTINF')) {
        const attr = k => (l.match(new RegExp(k + '="([^"]*)"')) || [])[1] || '';
        pending = { name: l.split(',').pop().trim(), group: attr('group-title') || '其他', logo: attr('tvg-logo') };
      } else if (l && !l.startsWith('#') && pending) {
        add(pending.group, { name: pending.name, logo: pending.logo, url: l });
        pending = null;
      }
    }
  } else {
    let g = '其他';
    for (const l of rows) {
      const i = l.indexOf(',');
      if (i < 0) continue;
      const name = l.slice(0, i), rest = l.slice(i + 1);
      if (rest.includes('#genre#')) { g = name; continue; }
      for (const u of rest.split('#')) if (/^https?:\/\//.test(u)) add(g, { name, logo: '', url: u });
    }
  }
  return { groups: [...groups].map(([name, channels]) => ({ name, channels })) };
}

// Stream relay for CDNs without CORS. Rewrites playlist URIs so segments come through here too.
async function relay(target, res, req) {
  let u;
  try { u = new URL(target); } catch { return send(res, 400, 'bad url', 'text/plain'); }
  if (!/^https?:$/.test(u.protocol)) return send(res, 400, 'bad url', 'text/plain');
  const headers = { 'User-Agent': UA };
  if (req.headers.range) headers.Range = req.headers.range;
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  const timer = setTimeout(() => ac.abort(), 20000);
  let r;
  try { r = await fetch(u, { headers, redirect: 'follow', signal: ac.signal }); } finally { clearTimeout(timer); }
  const type = r.headers.get('content-type') || '';
  const isList = /mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(r.url);
  const base = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
  if (isList) {
    const text = await r.text();
    const wrap = x => '/hls?u=' + encodeURIComponent(new URL(x, r.url).toString());
    const out = text.split(/\r?\n/).map(l => {
      if (!l.trim()) return l;
      if (l.startsWith('#')) return l.replace(/URI="([^"]+)"/g, (_, x) => `URI="${wrap(x)}"`);
      return wrap(l.trim());
    }).join('\n');
    res.writeHead(r.status, { ...base, 'Content-Type': 'application/vnd.apple.mpegurl' });
    return res.end(out);
  }
  const h = { ...base, 'Content-Type': type || 'application/octet-stream' };
  for (const k of ['content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) h[k] = r.headers.get(k);
  res.writeHead(r.status, h);
  if (r.body) Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res); else res.end();
}

// Static files: kept in memory with a pre-gzipped copy; re-read when the file changes on disk.
// no-cache + ETag: the browser revalidates, so an updated app.js/style.css shows up on the next load.
const staticCache = new Map();
async function serveStatic(p, req, res) {
  if (p === '/admin') { res.writeHead(301, { Location: '/admin/' }); return res.end(); }
  if (p.endsWith('/')) p += 'index.html';   // /admin/ → public/admin/index.html (管理后台)
  const file = path.normalize(path.join(PUBLIC, p === '/index.html' ? 'index.html' : p));
  if (!file.startsWith(PUBLIC)) return send(res, 403, 'forbidden', 'text/plain');
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return send(res, 404, 'not found', 'text/plain');
  if (file === INDEX_HTML) {
    // 入口页由服务端把「已登录 / 未登录」直接写进 <html data-auth>，首帧就是对的状态：不会先闪出内容再盖蒙层，也不会先闪蒙层再消失。
    let c = staticCache.get(file);
    if (!c || c.mtime !== st.mtimeMs) { c = { mtime: st.mtimeMs, text: await fsp.readFile(file, 'utf8') }; staticCache.set(file, c); }
    let html = c.text.replace(/<html\b/, `<html data-auth="${req.authed ? 1 : 0}"`);
    // 已登录且不是预览页（带 ?pv= 的）：把 /api/sites 的内容直接写进页面，前端 loadSites 不用再发请求。< 转义，防止 </script> 截断。
    if (req.authed && !String(req.url || '').includes('?')) {
      const boot = JSON.stringify(sitesBody(visibleSites(), null)).replace(/</g, '\\u003c');
      html = html.replace('<head>', () => '<head>\n<script>window.__BOOT__=' + boot + '</script>');
    }
    const body = Buffer.from(html);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Cookie', 'Content-Length': body.length });
    return res.end(body);
  }
  let c = staticCache.get(file);
  if (!c || c.mtime !== st.mtimeMs) {
    const buf = await fsp.readFile(file);
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    c = { mtime: st.mtimeMs, buf, type, etag: '"' + crypto.createHash('md5').update(buf).digest('hex').slice(0, 16) + '"',
      gz: /text|javascript|css|svg|json/.test(type) && buf.length > 1024 ? zlib.gzipSync(buf, { level: 9 }) : null };
    staticCache.set(file, c);
  }
  if (req.headers['if-none-match'] === c.etag) { res.writeHead(304, { ETag: c.etag }); return res.end(); }
  const gz = c.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gz ? c.gz : c.buf;
  res.writeHead(200, { 'Content-Type': c.type, 'Cache-Control': 'no-cache', ETag: c.etag, 'Content-Length': body.length,
    ...(gz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) });
  res.end(body);
}

// ---- 管理员令牌 / 账号会话 ----
// 没有访问令牌这道闸了：谁都能打开网页，访客是「标准」级别。账号会话 (tvbox_sess Cookie / X-Session 头) 决定安全级别和是否管理员；
// 管理员令牌 (tvbox_admin Cookie / X-Admin-Token 头) 能重启 / 更新服务、进管理后台。
const INDEX_HTML = path.join(PUBLIC, 'index.html');
const ADMIN_COOKIE = 'tvbox_admin';
const adminHash = crypto.createHash('sha256').update(ADMIN_TOKEN).digest();
const adminTokenOk = v => typeof v === 'string' && v.length > 0 && v.length < 512 &&
  crypto.timingSafeEqual(crypto.createHash('sha256').update(v).digest(), adminHash);
const tokenAdmin = req => adminTokenOk(cookieOf(req, ADMIN_COOKIE)) || adminTokenOk(String(req.headers['x-admin-token'] || ''));
// 管理员只认管理员令牌 (浏览器输入过令牌, 服务端种了 tvbox_admin Cookie)；没有「管理员账号」。
const adminAuthed = req => tokenAdmin(req);
const SESS_COOKIE = 'tvbox_sess';   // 账号会话令牌: 页面 (acct.js) 登录 / 切换账号时种下, <img> <video> 这类带不了请求头的请求也靠它认出是谁
const sessionToken = req => str(req.headers['x-session']) || cookieOf(req, SESS_COOKIE);
// 会话 -> 账号 { id, name, level, admin }；worker 里缓存 20 秒, 账号有改动时 reloadState 会清掉
async function sessionOf(tok) {
  if (!tok || tok.length > 200) return null;
  const c = sessCache.get(tok);
  if (c && Date.now() - c.at < SESS_TTL) return c.u;
  const u = await rpc('who', { token: tok }, 8000).catch(() => (c ? c.u : null));
  sessCache.set(tok, { u: u || null, at: Date.now() });
  if (sessCache.size > 500) sessCache.delete(sessCache.keys().next().value);
  return u || null;
}
const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; } }
  }
  return '';
};
const failures = new Map(); // ip -> { n, reset }  给错管理员令牌的次数（每个 worker 各记各的）
setInterval(() => { const now = Date.now(); for (const [k, v] of failures) if (v.reset < now) failures.delete(k); }, 60000).unref();
// ---- worker protection: heartbeat to the primary, memory / event-loop self check, drain on request, crash handlers ----
{
  const role = !cluster.isWorker ? '' : process.env.TVBOX_LEADER === '1' ? 'leader' : process.env.TVBOX_MEDIA === '1' ? 'media' : 'web';
  let draining = false;
  const drain = why => {
    if (draining) return; draining = true;
    console.log(`  [保护] ${role || 'main'} 进程 ${process.pid} 开始退出：${why}`);
    try { front.close(); tlsOwn?.close(); } catch {}      // no new connections; the ones in flight finish
    const done = () => process.exit(0);
    const t = setInterval(() => { if (!openConns) done(); }, 500); t.unref?.();
    setTimeout(done, 15e3).unref();
  };
  let openConns = 0;
  const watch = GUARD.selfWatch({ role, recycle: why => {
    if (cluster.isWorker) { try { process.send({ t: 'recycle', why }); } catch { drain(why); } }
    else if (process.env.TVBOX_SUPERVISED) { try { process.send({ t: 'restart', why }); } catch {} }   // single-process mode: ask the outer watcher
    else console.log('  [保护] 单进程且没有看守进程，只记录：' + why);
  } });
  if (cluster.isWorker) {
    setInterval(() => { try { process.send({ t: 'hb', stats: GUARD.stats }); } catch {} }, 3000).unref();
    process.on('message', m => { if (m && m.t === 'drain') drain(m.why || ''); });
  }
  process.on('uncaughtException', e => { console.error(`  [保护] ${role || 'main'} 未捕获的异常：`, e && e.stack || e); if (/EADDRINUSE|ENOMEM|out of memory/i.test(String(e && (e.code || e.message)))) process.exit(1); });
  process.on('unhandledRejection', e => console.error(`  [保护] ${role || 'main'} 未处理的 Promise 错误（已拦截）：`, e && e.stack || e));
  global.__tvboxGuard = { limits: watch.limits, track: s => { openConns++; s.on('close', () => { openConns--; }); } };
}
const handle = async (req, res) => {
  const u = new URL(req.url, 'http://x');
  req.authed = true;
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableFinished) gone.abort(); });
  try {
    // 谁在请求: 按会话查出账号 → 安全级别 / 是否管理员。没带会话 = 访客 = 「标准」。静态资源用不着, 不查。
    const dyn = u.pathname === '/' || /^\/(api|hls|dl|media)(\/|$)/.test(u.pathname) || /\.html?$/.test(u.pathname) || u.pathname.endsWith('/');
    const tok = dyn ? sessionToken(req) : '';
    const who = tok ? await sessionOf(tok) : null;
    req.who = who;
    const store = { signal: gone.signal, level: acctLevel(who), who };
    return await reqCtx.run(store, async () => {
      if (u.pathname.startsWith('/api/')) return await api(u.pathname.slice(5), u.searchParams, res, req);
      if (u.pathname === '/hls') return await relay(u.searchParams.get('u') || '', res, req);
      if (u.pathname === '/img') return await imageProxy(u.searchParams.get('u') || '', res);
      if (u.pathname.startsWith('/dl/')) return await serveDownload(u.pathname.slice(4), req, res);
      if (u.pathname.startsWith('/media/')) return await serveMedia(u.pathname.slice(7), req, res, u.searchParams);
      return await serveStatic(decodeURIComponent(u.pathname), req, res);
    });
  } catch (e) {
    if (res.destroyed) return;            // the browser already gave up (page switched)
    if (!res.headersSent) send(res, 502, { error: e.message || String(e) });
    else res.destroy();
  }
};
const server = http.createServer(handle);
const tlsServer = TLS?.cert ? https.createServer({ cert: TLS.cert, key: TLS.key }, handle) : null;
for (const s of [server, tlsServer]) if (s) {
  s.on(s === tlsServer ? 'secureConnection' : 'connection', c => global.__tvboxGuard.track(c));
  s.keepAliveTimeout = 65000;
  s.headersTimeout = 66000;
}
// http 和 https 共用 PORT: 先看每条连接的第一个字节, TLS 握手 (ClientHello) 以 0x16 开头 -> https, 其它 -> http。
// HTTPS_PORT 设成别的端口时, https 单独监听那个端口 (tlsOwn), PORT 上只有 http。
const sameFront = !!tlsServer && HTTPS_PORT === PORT;
const tlsOwn = tlsServer && !sameFront ? tlsServer : null;
// TLS 的底层是原生句柄, 直接读 socket 而不经过 JS 缓冲, 已经读走的 ClientHello 用 unshift 塞不回去:
// 所以 https 连接包一层 Duplex (JS 流), 先把读到的第一块数据推进去, 后面的数据照常转发。
function relayTo(sock, first) {
  const d = new (require('stream').Duplex)({
    read() { sock.resume(); },
    write(chunk, enc, cb) { sock.write(chunk, enc, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  sock.on('data', c => { if (!d.push(c)) sock.pause(); });
  sock.on('end', () => d.push(null));
  sock.on('close', () => d.destroy());
  sock.on('error', e => d.destroy(e));
  d._peer = {}; for (const k of ['remoteAddress', 'remotePort', 'remoteFamily', 'localAddress', 'localPort']) d._peer[k] = sock[k];
  d.setNoDelay = d.setKeepAlive = () => d;
  d.push(first);
  return d;
}
const front = require('net').createServer({ pauseOnConnect: true }, sock => {
  const bail = () => sock.destroy();
  sock.on('error', bail);
  sock.setTimeout(15e3, bail);                         // 连上来却一直不说话的: 不占着
  sock.once('data', buf => {
    sock.removeListener('error', bail); sock.setTimeout(0); sock.removeAllListeners('timeout');
    if (sameFront && buf[0] === 0x16) return tlsServer.emit('connection', relayTo(sock, buf));
    sock.unshift(buf);
    server.emit('connection', sock);
    sock.resume();
  });
  sock.resume();                                       // pauseOnConnect 之后, 加 'data' 监听不会自动开始读, 要手动放行
});
if (tlsServer) {
  // TLSSocket 包着 JS 流时取不到对端地址; 来源判断 (isLoopback / 令牌错误限速) 要用, 从包装流上补回去
  tlsServer.on('secureConnection', c => { const p = c._handle?._parentWrap?.stream?._peer; if (p) for (const k in p) Object.defineProperty(c, k, { value: p[k], configurable: true }); });
  tlsServer.on('tlsClientError', () => {});   // 浏览器对自签名证书的握手中断很常见，不当成错误
  if (tlsOwn && !MEDIA_ONLY) {
    tlsOwn.on('error', e => console.error('  [https] 监听失败，只用 http：', e.message));
    tlsOwn.listen(HTTPS_PORT, HOST);
  }
}
if (!MEDIA_ONLY) front.listen(PORT, HOST, () => {
  if (!cluster.isWorker) banner(1, !!FFMPEG, DL);
  if (IS_LEADER) {
    pump();
    if (cluster.isWorker) process.send({ t: 'ready', ffmpeg: !!FFMPEG, dl: DL });
  }
});
