/**
 * Shared utilities for cfst_select.js and ip_sync.js
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { spawn, execFile } = require('child_process');

// Node 20+/24 默认 Happy Eyeballs 单次握手超时仅 250ms，跨海高延迟/弱网环境极易误报 ETIMEDOUT + ENETUNREACH
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
}

// --- Constants ---

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 5;
const DEFAULT_LOCK_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50MB
const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024; // 20MB
const MAX_ZIP_TOTAL_BYTES = 100 * 1024 * 1024; // 100MB

// --- Process & Signal Cleanup Registry ---

const activeChildProcesses = new Set();
const cleanupCallbacks = new Set();
let signalHandlersRegistered = false;
let isShuttingDown = false;

function runAllCleanupsSync() {
  for (const child of activeChildProcesses) {
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch (e) { }
  }
  activeChildProcesses.clear();

  for (const cb of cleanupCallbacks) {
    try {
      cb();
    } catch (e) { }
  }
}

function registerCleanupHook(cb) {
  if (typeof cb === 'function') {
    cleanupCallbacks.add(cb);
  }
  if (!signalHandlersRegistered) {
    signalHandlersRegistered = true;
    const onSignal = (signal) => {
      if (isShuttingDown) return;
      isShuttingDown = true;
      console.warn(`\n收到 ${signal} 信号，正在清理子进程与临时资源...`);
      runAllCleanupsSync();
      process.exit(130);
    };
    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('exit', () => runAllCleanupsSync());
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function createProcessLock(lockFilePath, staleMs = DEFAULT_LOCK_STALE_MS) {
  let acquired = false;

  const release = () => {
    if (!acquired) return;
    acquired = false;
    try {
      if (fs.existsSync(lockFilePath)) {
        fs.unlinkSync(lockFilePath);
      }
    } catch (e) { }
  };

  const acquire = () => {
    try {
      fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
      if (fs.existsSync(lockFilePath)) {
        const raw = fs.readFileSync(lockFilePath, 'utf8').trim();
        const [pidStr, tsStr] = raw.split(':');
        const pid = parseInt(pidStr, 10);
        const ts = parseInt(tsStr, 10) || 0;
        const isFresh = (Date.now() - ts) < staleMs;
        if (pid && isFresh && isProcessAlive(pid)) {
          console.warn(`检测到已有实例正在运行 (PID: ${pid})，为避免青龙任务重叠冲突，本次退出。`);
          return false;
        }
        console.log(`清理过期锁文件 (PID: ${pid || '未知'})...`);
      }
      fs.writeFileSync(lockFilePath, `${process.pid}:${Date.now()}`);
      acquired = true;
      registerCleanupHook(release);
      return true;
    } catch (err) {
      console.warn(`警告: 无法创建锁文件 (${formatError(err)})，继续执行。`);
      return true;
    }
  };

  return { acquire, release };
}

// --- General helpers ---

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatError(err) {
  if (!err) return '未知错误';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map((e) => e.message || e.code || String(e)).join('; ');
  }
  return err.code || String(err);
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}分${sec}秒` : `${sec}秒`;
}

function toBool(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const s = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return undefined;
}

function maskSensitiveUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  try {
    const u = new URL(rawUrl);
    if (u.username && u.username.length > 8) {
      u.username = `${u.username.slice(0, 4)}****${u.username.slice(-4)}`;
    }
    if (u.password) u.password = '****';
    const sensitiveKeys = ['token', 'key', 'secret', 'password', 'pwd', 'auth', 'apikey', 'api_key'];
    for (const k of Array.from(u.searchParams.keys())) {
      if (sensitiveKeys.some((sk) => k.toLowerCase().includes(sk))) {
        u.searchParams.set(k, '***');
      }
    }
    return u.toString();
  } catch (e) {
    return rawUrl.replace(/([?&](?:token|key|secret|password|auth)=)[^&\s]+/gi, '$1***');
  }
}

function maskBarkPush(rawBark) {
  if (!rawBark || typeof rawBark !== 'string') return '';
  const trimmed = rawBark.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const segments = u.pathname.split('/').filter(Boolean);
      if (segments.length > 0) {
        const last = segments[segments.length - 1];
        segments[segments.length - 1] = last.length > 8
          ? `${last.slice(0, 4)}****${last.slice(-4)}`
          : '****';
        u.pathname = `/${segments.join('/')}`;
      }
      return u.toString();
    } catch (e) {
      return '****';
    }
  }
  return trimmed.length > 8 ? `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}` : '****';
}

function normalizeProxyPrefix(proxy) {
  if (!proxy || typeof proxy !== 'string') return '';
  const trimmed = proxy.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function applyGithubProxy(url, githubProxy) {
  const prefix = normalizeProxyPrefix(githubProxy);
  if (!prefix || !url) return url;
  if (url.startsWith(prefix)) return url;
  if (/^https?:\/\/(github\.com|raw\.githubusercontent\.com|gist\.githubusercontent\.com)\//i.test(url)) {
    return `${prefix}${url}`;
  }
  return url;
}

function execFilePromise(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr ? `${error.message}: ${stderr.trim()}` : error.message));
      else resolve(stdout);
    });
  });
}

// --- Directory & config loading ---

function resolveDataDir() {
  const envDir = process.env.LOCAL_DATA_DIR;
  const resolved = envDir
    ? path.isAbsolute(envDir) ? envDir : path.resolve(PROJECT_ROOT, envDir)
    : path.join(PROJECT_ROOT, 'data');
  try { fs.mkdirSync(resolved, { recursive: true }); } catch (e) { }
  return resolved;
}

function parseValueStrippingQuotesAndComment(rawVal) {
  const val = String(rawVal ?? '').trim();
  if (!val) return '';
  if (val.startsWith('"')) {
    const endQuote = val.indexOf('"', 1);
    return endQuote !== -1 ? val.slice(1, endQuote) : val.slice(1);
  }
  if (val.startsWith("'")) {
    const endQuote = val.indexOf("'", 1);
    return endQuote !== -1 ? val.slice(1, endQuote) : val.slice(1);
  }
  const commentIdx = val.search(/\s+#/);
  return commentIdx !== -1 ? val.slice(0, commentIdx).trim() : val;
}

function loadEnvFromConfigTxtIfNeeded(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('export ')) trimmed = trimmed.slice('export '.length).trim();
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const value = parseValueStrippingQuotesAndComment(trimmed.slice(idx + 1));
    if (process.env[key] === undefined || process.env[key] === '') {
      process.env[key] = value;
    }
  }
}

function parseConfigShToEnv(data) {
  const parsed = {};
  const lines = String(data || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.startsWith('export ')) continue;
    const match = trimmed.match(/^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    const key = match[1];
    const value = parseValueStrippingQuotesAndComment(match[2]);
    parsed[key] = value;
    parsed[key.toLowerCase()] = value;

    // 仅在环境变量未设置时注入，不覆盖青龙「环境变量」页更高优先级配置
    if (process.env[key] === undefined || process.env[key] === '') {
      process.env[key] = value;
    }
  }
  return parsed;
}

function loadEnvFromQingLongConfigIfNeeded() {
  const candidates = [
    '/ql/data/config/config.json',
    '/ql/config/config.json',
    '/ql/data/config/config.sh'
  ];
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const raw = fs.readFileSync(fp, 'utf8');
      if (fp.endsWith('.json')) {
        const json = JSON.parse(raw);
        if (json && typeof json === 'object') {
          for (const [k, v] of Object.entries(json)) {
            if (v === undefined || v === null) continue;
            const str = String(v);
            if (process.env[k] === undefined || process.env[k] === '') {
              process.env[k] = str;
            }
          }
        }
      } else {
        parseConfigShToEnv(raw);
      }
      console.log(`已加载青龙配置文件: ${fp}`);
      return fp;
    } catch (e) {
      console.warn(`无法加载青龙配置 ${fp}: ${e.message}`);
    }
  }
  return null;
}

// --- File system helpers ---

function findBinaryRecursive(dir, targetNames) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch (e) {
    return null;
  }
  for (const file of files) {
    if (file === '.git' || file === 'node_modules') continue;
    const fullPath = path.join(dir, file);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch (e) {
      continue;
    }
    if (stat.isDirectory()) {
      const found = findBinaryRecursive(fullPath, targetNames);
      if (found) return found;
    } else if (targetNames.includes(file)) {
      return fullPath;
    }
  }
  return null;
}

function findFileUpwards(filename, startDir) {
  let currentDir = startDir || __dirname;
  const root = path.parse(currentDir).root;
  while (currentDir !== root) {
    const fp = path.join(currentDir, filename);
    if (fs.existsSync(fp)) return fp;
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }
  return null;
}

function resolveLocalFilePath(rawPath, baseDir = PROJECT_ROOT) {
  if (!rawPath) return null;
  const cleaned = rawPath.startsWith('file://') ? rawPath.slice('file://'.length) : rawPath;
  const candidates = [
    cleaned,
    path.resolve(baseDir, cleaned),
    path.resolve(PROJECT_ROOT, cleaned),
    path.resolve(process.cwd(), cleaned),
    path.resolve('/ql', cleaned),
    path.resolve('/ql/data', cleaned),
    path.resolve('/ql/data/scripts', cleaned)
  ];

  const strippedData = cleaned.replace(/^\.?\/?data\//, '');
  if (strippedData !== cleaned) {
    candidates.push(path.resolve('/ql/data', strippedData));
  }

  const seen = new Set();
  for (const p of candidates) {
    const normalized = path.normalize(p);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    try {
      if (fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
        return normalized;
      }
    } catch (e) { }
  }
  return null;
}

// --- Cloudflare 域名识别与优选 IP 自动兜底 ---

const CLOUDFLARE_IPV4_CIDRS = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

function ipv4ToUint32(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

const CLOUDFLARE_PARSED_RANGES = CLOUDFLARE_IPV4_CIDRS.map((cidr) => {
  const [ip, maskStr] = cidr.split('/');
  const maskBits = Number(maskStr);
  const mask = maskBits === 0 ? 0 : ((~0 << (32 - maskBits)) >>> 0);
  return { base: (ipv4ToUint32(ip) & mask) >>> 0, mask };
});

function isCloudflareOfficialIp(ip) {
  const num = ipv4ToUint32(ip);
  if (num === null) return false;
  return CLOUDFLARE_PARSED_RANGES.some((r) => ((num & r.mask) >>> 0) === r.base);
}

const cfHostnameCache = new Map();
async function isCloudflareHostedHostname(hostname) {
  if (!hostname || isValidIpv4(hostname)) return isCloudflareOfficialIp(hostname);
  const key = hostname.toLowerCase();
  if (cfHostnameCache.has(key)) return cfHostnameCache.get(key);

  let isCf = false;
  try {
    const records = await dns.promises.lookup(key, { family: 4, all: true });
    isCf = Array.isArray(records) && records.some((r) => isCloudflareOfficialIp(r.address));
  } catch (e) {
    isCf = false;
  }
  cfHostnameCache.set(key, isCf);
  return isCf;
}

function extractPort443IpsFromText(text) {
  const matches = String(text || '').match(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g) || [];
  const out = [];
  for (const m of matches) {
    if (m.includes(':')) {
      const [ip, port] = m.split(':');
      if (port === '443' && isPublicIpv4(ip)) out.push(ip);
    } else if (isPublicIpv4(m)) {
      out.push(m);
    }
  }
  return out;
}

let cachedFallbackIps = null;
async function getCloudflareFallbackIps() {
  if (cachedFallbackIps !== null) return cachedFallbackIps;

  const ipSet = new Set();
  const addIp = (ip) => {
    if (isPublicIpv4(ip)) ipSet.add(ip);
  };

  // 1. 可选手动指定 CF_FETCH_IP
  const manual = String(process.env.CF_FETCH_IP || '').trim();
  if (manual) {
    extractPort443IpsFromText(manual).forEach(addIp);
  }

  // 2. 优先解析用户已保活的优选域名 CF_DOMAIN（如 bestip.example.com）
  const cfDomain = String(process.env.CF_DOMAIN || '').trim();
  if (cfDomain && !isValidIpv4(cfDomain)) {
    try {
      const records = await dns.promises.lookup(cfDomain, { family: 4, all: true });
      if (Array.isArray(records)) {
        records.forEach((r) => addIp(r.address));
      }
    } catch (e) { }
  }

  // 3. 本地已有健康/优选 IP 文件（在岗 serving_ips > 优选 preferred_ips > 有效 valid_ips）
  const dataRoot = resolveDataDir();
  const localCandidateFiles = [
    path.join(dataRoot, 'ip_sync', 'serving_ips.txt'),
    '/ql/data/scripts/lee1080_cf_auto_bestip/data/ip_sync/serving_ips.txt',
    '/ql/data/scripts/cf_auto_bestip/data/ip_sync/serving_ips.txt',
    path.join(dataRoot, 'cfst_select', 'preferred_ips.txt'),
    '/ql/data/scripts/lee1080_cf_auto_bestip/data/cfst_select/preferred_ips.txt',
    '/ql/data/scripts/myjs/xray/xray_preferred_ips.txt',
    path.join(dataRoot, 'cfst_select', 'valid_ips.txt'),
    '/ql/data/scripts/myjs/xray/xray_valid_ips.txt',
  ];

  const seenFiles = new Set();
  for (const fp of localCandidateFiles) {
    const normalized = path.normalize(fp);
    if (seenFiles.has(normalized)) continue;
    seenFiles.add(normalized);
    try {
      if (fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
        const text = fs.readFileSync(normalized, 'utf8');
        extractPort443IpsFromText(text).forEach(addIp);
      }
    } catch (e) { }
  }

  cachedFallbackIps = Array.from(ipSet);
  return cachedFallbackIps;
}

function createFixedIpLookup(targetIp) {
  return (hostname, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (opts && opts.all) {
      return cb(null, [{ address: targetIp, family: 4 }]);
    }
    return cb(null, targetIp, 4);
  };
}

// --- Robust HTTP GET (Buffer + Text, timeout + redirects + User-Agent + CF preferred-IP fallback) ---

function httpGetBufferOnce(url, options = {}, redirectCount = 0) {
  const timeoutMs = options.timeoutMs || 15000;
  const userAgent = options.userAgent || process.env.USER_AGENT || DEFAULT_USER_AGENT;
  const overrideIp = options.overrideIp || null;

  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(new Error(`无效 URL: ${url}`));
    }

    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) reject(err);
      else resolve(val);
    };

    const reqOpts = {
      timeout: timeoutMs,
      headers: {
        'User-Agent': userAgent,
        Accept: '*/*',
        ...(options.headers || {}),
      },
    };

    if (overrideIp && isHttps && (!parsed.port || parsed.port === '443')) {
      reqOpts.lookup = createFixedIpLookup(overrideIp);
      reqOpts.servername = parsed.hostname;
      reqOpts.agent = false;
      reqOpts.headers.Host = parsed.host;
    }

    const req = client.get(parsed, reqOpts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectCount >= MAX_REDIRECTS) {
          return done(new Error(`重定向次数超过上限 (${MAX_REDIRECTS})`));
        }
        const nextParsed = new URL(res.headers.location, parsed);
        const nextOpts =
          overrideIp && nextParsed.hostname === parsed.hostname
            ? options
            : { ...options, overrideIp: null };
        clearTimeout(hardTimer);
        settled = true;
        return httpGetBufferOnce(nextParsed.toString(), nextOpts, redirectCount + 1).then(resolve, reject);
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return done(new Error(`HTTP 状态码 ${res.statusCode}`));
      }

      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_DOWNLOAD_BYTES) {
          res.destroy();
          return done(new Error(`响应体超过最大限制 (${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)}MB)`));
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(null, Buffer.concat(chunks)));
      res.on('error', (err) => done(new Error(`响应读取错误: ${formatError(err)}`)));
    });

    const totalTimeoutMs = options.totalTimeoutMs || Math.max(timeoutMs * 2, 30000);
    const hardTimer = setTimeout(() => {
      req.destroy();
      done(new Error(`请求总超时 (${totalTimeoutMs}ms)`));
    }, totalTimeoutMs);

    req.on('timeout', () => {
      req.destroy();
      done(new Error(`连接超时 (${timeoutMs}ms)`));
    });

    req.on('error', (err) => done(new Error(`网络错误: ${formatError(err)}`)));
  });
}

async function httpGetBuffer(url, options = {}) {
  const maxAttempts = Math.max(1, options.retries || 1);
  const retryDelayMs = options.retryDelayMs ?? 2000;
  const cfFallbackRetries = options.cfFallbackRetries ?? 3;
  const allowCfFallback = options.cfFallback !== false;

  // 第 1 次始终按原系统 DNS 直连（快速超时，避免死等拥堵默认 IP）
  let lastError;
  try {
    const firstTimeout = Math.min(options.timeoutMs || 15000, 15000);
    return await httpGetBufferOnce(
      url,
      { ...options, timeoutMs: firstTimeout, totalTimeoutMs: Math.max(firstTimeout + 5000, 20000) },
      0,
    );
  } catch (err) {
    lastError = err;
  }

  // 若直连失败且目标为 Cloudflare 托管域名，优先切换最多 3 个健康优选节点重试
  if (allowCfFallback && cfFallbackRetries > 0) {
    let parsed = null;
    try { parsed = new URL(url); } catch (e) { }
    if (parsed && parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
      const isCf = await isCloudflareHostedHostname(parsed.hostname);
      if (isCf) {
        const candidates = (await getCloudflareFallbackIps()).slice(0, cfFallbackRetries);
        if (candidates.length > 0) {
          console.warn(
            `  ⚡ 直连 ${maskSensitiveUrl(url)} 失败 (${formatError(lastError)})，检测到 Cloudflare 域名，切换优选节点重试 (最多 ${candidates.length} 个)...`,
          );
          for (let i = 0; i < candidates.length; i++) {
            const ip = candidates[i];
            try {
              const buf = await httpGetBufferOnce(
                url,
                {
                  ...options,
                  overrideIp: ip,
                  timeoutMs: 15000,
                  totalTimeoutMs: 30000,
                },
                0,
              );
              console.log(`  ✅ 通过优选节点 ${ip} 成功拉取 ${maskSensitiveUrl(url)}`);
              return buf;
            } catch (fbErr) {
              lastError = fbErr;
              console.warn(
                `  ⚠️ 优选节点 ${ip} 第 ${i + 1}/${candidates.length} 次拉取失败 (${formatError(fbErr)})`,
              );
            }
          }
          throw lastError;
        }
      }
    }
  }

  // 非 CF 域名或无可用优选节点：按原逻辑继续常规重试
  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    if (typeof options.onRetry === 'function') {
      options.onRetry(attempt - 1, maxAttempts, lastError);
    }
    await sleep(retryDelayMs);
    try {
      return await httpGetBufferOnce(url, options, 0);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function httpGetText(url, options = {}) {
  const buf = await httpGetBuffer(url, options);
  return buf.toString('utf8');
}

// --- Pure-Node ZIP / GZIP extraction for IP sources ---

function isZipBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05) &&
    (buf[3] === 0x04 || buf[3] === 0x06)
  );
}

function isGzipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isReadableTextZipEntry(name) {
  const normalized = String(name || '').replace(/\\/g, '/');
  if (!normalized || normalized.endsWith('/')) return false;
  if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) return false;
  const base = path.posix.basename(normalized);
  if (!base || base.startsWith('._') || base === '.DS_Store') return false;
  const ext = path.posix.extname(base).toLowerCase();
  return ext === '' || ['.txt', '.csv', '.list', '.ip', '.ips', '.json', '.conf', '.log', '.html', '.htm'].includes(ext);
}

function inferPortFromZipEntryName(entryName) {
  const normalized = String(entryName || '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return null;

  for (let i = 0; i < parts.length - 1; i++) {
    if (/^\d{1,5}$/.test(parts[i])) {
      const p = Number(parts[i]);
      if (p >= 1 && p <= 65535) return String(p);
    }
  }

  const base = parts[parts.length - 1];
  const stem = base.replace(/\.[^.]+$/, '');
  if (/^\d{1,5}$/.test(stem)) {
    const p = Number(stem);
    if (p >= 1 && p <= 65535) return String(p);
  }
  const suffixMatch = stem.match(/[-_](\d{1,5})$/);
  if (suffixMatch) {
    const p = Number(suffixMatch[1]);
    if (p >= 1 && p <= 65535) return String(p);
  }
  return null;
}

function parseZipTextEntries(buf) {
  if (!isZipBuffer(buf)) return [];

  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('无效的 ZIP 文件（未找到 EOCD 目录尾）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error('ZIP 中央目录偏移越界');
  }

  const entries = [];
  let offset = cdOffset;
  let totalExtractedBytes = 0;

  for (let i = 0; i < totalEntries && offset + 46 <= cdOffset + cdSize; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;

    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const fileName = buf.subarray(offset + 46, offset + 46 + fileNameLen).toString('utf8');
    offset += 46 + fileNameLen + extraLen + commentLen;

    if (!isReadableTextZipEntry(fileName)) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) continue;
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let contentBuf = null;
    try {
      if (method === 0) {
        contentBuf = rawSlice;
      } else if (method === 8) {
        contentBuf = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
      } else {
        continue;
      }
    } catch (e) {
      continue;
    }

    totalExtractedBytes += contentBuf.length;
    if (totalExtractedBytes > MAX_ZIP_TOTAL_BYTES) {
      console.warn('警告: ZIP 解压总大小超过安全上限 (100MB)，已停止读取剩余文件。');
      break;
    }

    entries.push({
      name: fileName,
      port: inferPortFromZipEntryName(fileName),
      text: contentBuf.toString('utf8'),
    });
  }

  return entries;
}

function extractIpv4FromBuffer(buf, options = {}) {
  const preferPort443 = options.preferPort443 !== false;
  const parseText = (text) =>
    expandCidrs(
      extractValidIpv4Candidates(text).map((candidate) =>
        candidate.includes(':') ? candidate.split(':')[0] : candidate,
      ),
    );

  if (isZipBuffer(buf)) {
    const entries = parseZipTextEntries(buf);
    const hasPort443Entries = entries.some((e) => e.port === '443');
    const selectedEntries =
      preferPort443 && hasPort443Entries
        ? entries.filter((e) => e.port === '443' || e.port === null)
        : entries;

    const ipSet = new Set();
    for (const entry of selectedEntries) {
      for (const ip of parseText(entry.text)) {
        ipSet.add(ip);
      }
    }
    const format =
      preferPort443 && hasPort443Entries
        ? `ZIP (筛选443端口, ${selectedEntries.length}/${entries.length} 个文件)`
        : `ZIP (${entries.length} 个文件)`;
    return { ips: Array.from(ipSet), format };
  }

  if (isGzipBuffer(buf)) {
    const unzipped = zlib.gunzipSync(buf, { maxOutputLength: MAX_ZIP_ENTRY_BYTES }).toString('utf8');
    return { ips: Array.from(new Set(parseText(unzipped))), format: 'GZIP' };
  }

  return { ips: Array.from(new Set(parseText(buf.toString('utf8')))), format: '文本' };
}

// --- Unified Notification (BESTIP_BARK_PUSH + QingLong sendNotify.js + BARK_PUSH fallback + notify.py) ---

function normalizeBarkEndpoint(rawBark) {
  if (!rawBark || typeof rawBark !== 'string') return null;
  let trimmed = rawBark.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://api.day.app/${trimmed}`;
  }
  try {
    new URL(trimmed);
    return trimmed;
  } catch (e) {
    return null;
  }
}

function postJsonOnce(urlStr, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const client = parsed.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');

    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) reject(err);
      else resolve(val);
    };

    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': bodyBuf.length,
          'User-Agent': process.env.USER_AGENT || DEFAULT_USER_AGENT,
        },
      },
      (res) => {
        let responseBody = '';
        res.on('data', (chunk) => { responseBody += chunk; });
        res.on('end', () => done(null, { statusCode: res.statusCode, body: responseBody }));
        res.on('error', (err) => done(err));
      },
    );

    const hardTimer = setTimeout(() => {
      req.destroy();
      done(new Error(`请求总超时 (${timeoutMs + 1000}ms)`));
    }, timeoutMs + 1000);

    req.on('timeout', () => {
      req.destroy();
      done(new Error(`连接超时 (${timeoutMs}ms)`));
    });
    req.on('error', (err) => done(err));

    req.write(bodyBuf);
    req.end();
  });
}

async function sendBarkNotification(title, content, extraParams = {}, explicitTarget = null) {
  const rawTarget = explicitTarget || process.env.BESTIP_BARK_PUSH || process.env.BARK_PUSH || '';
  const endpoint = normalizeBarkEndpoint(rawTarget);
  if (!endpoint) return false;

  const group = process.env.BESTIP_BARK_GROUP || process.env.BARK_GROUP || 'CF优选';
  const sound = process.env.BESTIP_BARK_SOUND || process.env.BARK_SOUND || '';
  const icon = process.env.BESTIP_BARK_ICON || process.env.BARK_ICON || '';
  const level = process.env.BESTIP_BARK_LEVEL || process.env.BARK_LEVEL || 'active';
  const archive = process.env.BESTIP_BARK_ARCHIVE || process.env.BARK_ARCHIVE || '';
  const jumpUrl = extraParams.url || process.env.BESTIP_BARK_URL || process.env.BARK_URL || '';

  const payload = { title, body: content };
  if (group) payload.group = group;
  if (sound) payload.sound = sound;
  if (icon) payload.icon = icon;
  if (level) payload.level = level;
  if (archive !== '') payload.isArchive = archive;
  if (jumpUrl) payload.url = jumpUrl;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { statusCode, body } = await postJsonOnce(endpoint, payload, 15000);
      let parsed = null;
      try { parsed = JSON.parse(body); } catch (e) { }

      if (statusCode >= 200 && statusCode < 300 && (!parsed || parsed.code === 200)) {
        console.log(`✓ Bark 推送成功 (${maskBarkPush(endpoint)})`);
        return true;
      }
      const errDetail = parsed && parsed.message ? parsed.message : body.slice(0, 200);
      throw new Error(`HTTP ${statusCode}: ${errDetail}`);
    } catch (err) {
      console.warn(`Bark 第 ${attempt} 次推送失败 (${formatError(err)})`);
      if (attempt < 3) await sleep(2000);
    }
  }
  return false;
}

async function sendNotification(title, content, extraParams = {}) {
  console.log(`\n准备发送通知 [${title}]...`);
  let sentAny = false;
  let barkSentDirectly = false;

  const dedicatedBark = (process.env.BESTIP_BARK_PUSH || '').trim();
  const generalBark = (process.env.BARK_PUSH || '').trim();
  const skipQlNotify = toBool(process.env.SKIP_QL_NOTIFY) || false;

  // 渠道 1: 若配置了专用 BESTIP_BARK_PUSH，直接推送（不与青龙 sendNotify 重复）
  if (dedicatedBark) {
    barkSentDirectly = await sendBarkNotification(title, content, extraParams, dedicatedBark);
    if (barkSentDirectly) sentAny = true;
  }

  // 渠道 2: 青龙 sendNotify.js（传入 extraParams 支持 Bark 点击跳转）
  let qlNotifySent = false;
  if (!skipQlNotify) {
    try {
      const sendNotifyPath = findFileUpwards('sendNotify.js', PROJECT_ROOT);
      if (sendNotifyPath) {
        const notify = require(sendNotifyPath);
        if (notify && typeof notify.sendNotify === 'function') {
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              await notify.sendNotify(title, content, extraParams);
              console.log('✓ 通知发送成功 (sendNotify.js)');
              qlNotifySent = true;
              sentAny = true;
              break;
            } catch (sendErr) {
              console.warn(`sendNotify.js 第 ${attempt} 次发送失败: ${formatError(sendErr)}`);
              if (attempt < 3) await sleep(2000);
            }
          }
        }
      }
    } catch (e) {
      console.warn(`sendNotify.js 加载失败: ${formatError(e)}`);
    }
  }

  // 渠道 3: 内置 Bark 兜底（当设置了 SKIP_QL_NOTIFY=true 或未找到/失败 sendNotify.js，且配置了通用 BARK_PUSH 时）
  if (!barkSentDirectly && !qlNotifySent && generalBark) {
    const ok = await sendBarkNotification(title, content, extraParams, generalBark);
    if (ok) sentAny = true;
  }

  // 渠道 4: 备用 notify.py（execFile 安全传参）
  if (!sentAny && !skipQlNotify) {
    const notifyScript = '/ql/scripts/notify.py';
    if (fs.existsSync(notifyScript)) {
      try {
        const stdout = await execFilePromise('python3', [notifyScript, title, content]);
        if (stdout && stdout.trim()) console.log(`notify.py 输出: ${stdout.trim()}`);
        console.log('✓ 通知发送成功 (notify.py)');
        sentAny = true;
      } catch (e) {
        console.warn(`notify.py 发送失败: ${formatError(e)}`);
      }
    }
  }

  if (!sentAny) {
    console.log('未找到可用通知渠道，跳过通知。');
  }
}

// --- CIDR expansion & IPv4 validation ---

function isValidIpv4(ip) {
  const parts = String(ip).split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
  );
}

function isPublicIpv4(ip) {
  if (!isValidIpv4(ip)) return false;
  const [a, b] = String(ip).split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

function cidrToIps(cidr) {
  const m = String(cidr).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!m) return [cidr];
  const parts = [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), parseInt(m[4], 10)];
  const mask = parseInt(m[5], 10);
  if (parts.some((p) => p > 255) || mask < 0 || mask > 32) return [];
  const hostBits = 32 - mask;
  // 使用 Math.pow 避免 JS 32 位位运算在 hostBits >= 31 时溢出为负数或 1
  const count = Math.pow(2, hostBits);
  if (count > 2000000) {
    console.warn(`CIDR ${cidr} 包含 ${count} 个 IP (>200万)，已跳过`);
    return [];
  }
  if (count > 1000000) {
    console.warn(`CIDR ${cidr} 包含 ${count} 个 IP，展开可能消耗较多内存`);
  }
  const ipInt = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  const maskBits = hostBits === 32 ? 0 : (~((1 << hostBits) - 1)) >>> 0;
  const base = (ipInt & maskBits) >>> 0;
  const ips = [];
  for (let i = 0; i < count; i++) {
    const a = (base + i) >>> 0;
    ips.push(`${(a >>> 24) & 0xff}.${(a >>> 16) & 0xff}.${(a >>> 8) & 0xff}.${a & 0xff}`);
  }
  return ips;
}

function expandCidrs(ipList) {
  return ipList.flatMap((ip) => cidrToIps(ip));
}

function normalizeIpv4Candidate(raw, options = {}) {
  const publicOnly = options.publicOnly !== false;
  const checkIp = publicOnly ? isPublicIpv4 : isValidIpv4;
  const value = String(raw || '').trim();
  if (!value) return '';

  if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(value)) {
    const [ip, mask] = value.split('/');
    const maskNum = Number(mask);
    return checkIp(ip) && maskNum >= 0 && maskNum <= 32 ? value : '';
  }

  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(value)) {
    const [ip, portStr] = value.split(':');
    const port = Number(portStr);
    return checkIp(ip) && port >= 1 && port <= 65535 ? value : '';
  }

  return checkIp(value) ? value : '';
}

function extractValidIpv4Candidates(text, options = {}) {
  const matches = String(text || '').match(/\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?(?::\d{1,5})?\b/g) || [];
  return matches.map((candidate) => normalizeIpv4Candidate(candidate, options)).filter(Boolean);
}

// --- cfst output cleaning (QingLong compatibility + signal cleanup + timeout) ---

function spawnWithCleanOutput(command, args, options = {}) {
  const { timeoutMs, ...spawnOpts } = options;
  registerCleanupHook(null);

  const child = spawn(command, args, {
    ...spawnOpts,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeChildProcesses.add(child);

  let stdoutBuffer = '';
  let lastStdoutLine = '';
  let timedOut = false;

  // 进度节流状态（防刷屏：延迟按 20% 阶梯/完成输出，下载按达标数变化或每 15s 心跳输出）
  let lastLatencyStep = -1;
  let lastLatencyEmitAt = 0;
  let lastDownloadDone = -1;
  let lastDownloadTotal = 0;
  let lastDownloadEmitAt = 0;
  let downloadStartAt = 0;

  const emitStdoutLine = (raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (/\[[↗↘↙↖↕↔_\-= ]+\]/.test(trimmed)) return;
    if (/^\d+\s*\/\s*\d+\s*$/.test(trimmed)) return;
    if (trimmed === lastStdoutLine) return;
    lastStdoutLine = trimmed;
    if (trimmed.includes('开始下载测速')) {
      downloadStartAt = Date.now();
      lastDownloadDone = -1;
      lastDownloadEmitAt = Date.now();
    }
    process.stdout.write(trimmed + '\n');
  };

  child.stdout.on('data', (data) => {
    const text = data.toString('utf8');
    for (const ch of text) {
      if (ch === '\n' || ch === '\r') {
        if (stdoutBuffer) {
          emitStdoutLine(stdoutBuffer);
          stdoutBuffer = '';
        }
      } else {
        stdoutBuffer += ch;
      }
    }
  });

  // CloudflareST 的进度条通过 stderr 逐帧写入（非 TTY 管道下无 \r/\n）
  const progressRegex = /(\d+)\s*\/\s*(\d+)\s*\[[↗↘↙↖↕↔_\-= ]+\](?:\s*(可用:\s*(\d*)))?/g;
  child.stderr.on('data', (data) => {
    const text = data.toString('utf8');
    let matchedProgress = false;
    let m;
    progressRegex.lastIndex = 0;
    const now = Date.now();

    while ((m = progressRegex.exec(text)) !== null) {
      matchedProgress = true;
      const doneCount = Number(m[1]);
      const totalCount = Number(m[2]);
      const isLatencyBar = Boolean(m[3]);
      const availText = (m[4] || '').trim();

      if (totalCount <= 0) continue;

      if (isLatencyBar) {
        const pct = Math.min(100, Math.floor((doneCount / totalCount) * 100));
        const step = Math.floor(pct / 20); // 每 20% 输出一次（20/40/60/80/100%）
        const isFinished = doneCount >= totalCount;
        const timeElapsedEnough = now - lastLatencyEmitAt >= 8000 && doneCount > 0;
        if (isFinished || (step > lastLatencyStep && doneCount > 0) || timeElapsedEnough) {
          if (isFinished && lastLatencyStep === 999) continue;
          lastLatencyStep = isFinished ? 999 : Math.max(lastLatencyStep, step);
          lastLatencyEmitAt = now;
          const availPart = availText !== '' ? ` | 可用: ${availText}` : '';
          process.stdout.write(`延迟测速进度: ${doneCount} / ${totalCount} (${pct}%)${availPart}\n`);
        }
      } else {
        if (!downloadStartAt) downloadStartAt = now;
        lastDownloadTotal = totalCount;
        const pct = Math.min(100, Math.floor((doneCount / totalCount) * 100));
        const countChanged = doneCount !== lastDownloadDone && doneCount > 0;
        const heartbeatDue = now - lastDownloadEmitAt >= 15000;
        if (countChanged) {
          lastDownloadDone = doneCount;
          lastDownloadEmitAt = now;
          process.stdout.write(`下载测速进度: 已达标 ${doneCount} / ${totalCount} (${pct}%) [耗时 ${formatDuration(now - downloadStartAt)}]\n`);
        } else if (heartbeatDue) {
          lastDownloadEmitAt = now;
          const shown = Math.max(0, lastDownloadDone);
          process.stdout.write(`下载测速中... 已达标 ${shown} / ${totalCount} [耗时 ${formatDuration(now - downloadStartAt)}]\n`);
        }
      }
    }

    // 非进度条的真实 stderr 报错信息原样输出
    if (!matchedProgress) {
      const cleaned = text.replace(/\r/g, '\n').trim();
      if (cleaned && !/\[[↗↘↙↖↕↔_\-= ]+\]/.test(cleaned)) {
        process.stdout.write(cleaned + '\n');
      }
    }
  });

  let timer = null;
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
      } catch (e) { }
      setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        } catch (e) { }
      }, 1500);
    }, timeoutMs);
  }

  return new Promise((resolve, reject) => {
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      activeChildProcesses.delete(child);
      if (stdoutBuffer.trim()) emitStdoutLine(stdoutBuffer);
      if (timedOut) {
        reject(new Error(`子进程执行超时 (${Math.round(timeoutMs / 1000)}s)`));
        return;
      }
      resolve(code);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      activeChildProcesses.delete(child);
      reject(err);
    });
  });
}

module.exports = {
  PROJECT_ROOT,
  DEFAULT_USER_AGENT,
  resolveDataDir,
  loadEnvFromConfigTxtIfNeeded,
  parseConfigShToEnv,
  loadEnvFromQingLongConfigIfNeeded,
  findBinaryRecursive,
  findFileUpwards,
  resolveLocalFilePath,
  httpGetBuffer,
  httpGetText,
  isCloudflareOfficialIp,
  isCloudflareHostedHostname,
  getCloudflareFallbackIps,
  isZipBuffer,
  isGzipBuffer,
  inferPortFromZipEntryName,
  parseZipTextEntries,
  extractIpv4FromBuffer,
  sendBarkNotification,
  normalizeBarkEndpoint,
  sendNotification,
  cidrToIps,
  expandCidrs,
  extractValidIpv4Candidates,
  isValidIpv4,
  isPublicIpv4,
  normalizeIpv4Candidate,
  spawnWithCleanOutput,
  createProcessLock,
  registerCleanupHook,
  execFilePromise,
  formatError,
  formatDuration,
  maskSensitiveUrl,
  maskBarkPush,
  applyGithubProxy,
  sleep,
  toBool,
};
