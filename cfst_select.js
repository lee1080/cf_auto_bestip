// cron "0 23 * * 4" cfst_select.js, tag:CFST优选测速
function Env(name) { this.name = name; }
const $ = new Env('CFST优选测速');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  resolveDataDir,
  loadEnvFromConfigTxtIfNeeded,
  loadEnvFromQingLongConfigIfNeeded,
  findBinaryRecursive,
  resolveLocalFilePath,
  httpGetBuffer,
  httpGetText,
  extractIpv4FromBuffer,
  sendNotification,
  expandCidrs,
  extractValidIpv4Candidates,
  spawnWithCleanOutput,
  createProcessLock,
  execFilePromise,
  formatError,
  formatDuration,
  maskSensitiveUrl,
  maskBarkPush,
  applyGithubProxy,
  toBool,
} = require('./utils/shared');

function getSelectDataPaths(dataRootDir = resolveDataDir()) {
  const dataDir = path.join(dataRootDir, 'cfst_select');
  return {
    dataRootDir,
    dataDir,
    outputSpeedFile: path.join(dataDir, 'speed_results.txt'),
    outputIpFile: path.join(dataDir, 'valid_ips.txt'),
    outputPreferredIpFile: path.join(dataDir, 'preferred_ips.txt'),
    tempIpFile: path.join(dataDir, 'ips.txt'),
    resultCsvFile: path.join(dataDir, 'result.csv'),
    lockFile: path.join(dataDir, 'cfst_select.lock'),
  };
}

// ================================
// 先加载配置，再解析数据目录（修复 LOCAL_DATA_DIR 时序问题）
// ================================

const CONFIG_TXT_PATH = path.join(__dirname, 'config.txt');
// 优先级：青龙面板环境变量 > 青龙 config.json/config.sh > 本地 config.txt
loadEnvFromQingLongConfigIfNeeded();
loadEnvFromConfigTxtIfNeeded(CONFIG_TXT_PATH);

const SELECT_DATA_PATHS = getSelectDataPaths();
const DATA_DIR = SELECT_DATA_PATHS.dataDir;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { }

const OUTPUT_SPEED_FILE = SELECT_DATA_PATHS.outputSpeedFile;
const OUTPUT_IP_FILE = SELECT_DATA_PATHS.outputIpFile;
const OUTPUT_PREFERRED_IP_FILE = SELECT_DATA_PATHS.outputPreferredIpFile;
const TEMP_IP_FILE = SELECT_DATA_PATHS.tempIpFile;
const RESULT_CSV_FILE = SELECT_DATA_PATHS.resultCsvFile;
const LOCK_FILE = SELECT_DATA_PATHS.lockFile;

// ================================
// CloudflareST 自动下载与执行
// ================================

const cfstCandidates = os.platform() === 'win32' ? ['CloudflareST.exe', 'cfst.exe'] : ['CloudflareST', 'cfst'];
let cfstExecutable = cfstCandidates[0];
let CFST_PATH = path.join(__dirname, cfstExecutable);

function getReleaseAssetPrefix(platform, arch) {
  if (platform === 'linux') {
    return `cfst_linux_${arch === 'arm64' ? 'arm64' : arch === 'arm' ? 'arm' : 'amd64'}`;
  }
  if (platform === 'darwin') {
    return `cfst_darwin_${arch === 'arm64' ? 'arm64' : 'amd64'}`;
  }
  if (platform === 'win32') {
    return `cfst_windows_${arch === 'arm64' ? 'arm64' : arch === 'ia32' ? '386' : 'amd64'}`;
  }
  throw new Error(`不支持的操作系统: ${platform}`);
}

function normalizeLatencyTestConcurrency(rawValue) {
  if (typeof rawValue === 'number' && Number.isInteger(rawValue)) {
    return rawValue > 0 ? rawValue : 200;
  }

  const value = String(rawValue ?? '').trim();
  if (!/^-?\d+$/.test(value)) return 200;

  const parsed = Number.parseInt(value, 10);
  return parsed > 0 ? parsed : 200;
}

function toInt(val, defaultValue) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const n = Number.parseInt(String(val).trim(), 10);
  return Number.isFinite(n) ? n : defaultValue;
}

function toFloat(val, defaultValue) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const n = Number.parseFloat(String(val).trim());
  return Number.isFinite(n) ? n : defaultValue;
}

async function downloadCFST(config = {}) {
  const platform = os.platform();
  const arch = os.arch();
  const githubProxy = (config.github_proxy || process.env.GITHUB_PROXY || process.env.github_proxy || '').trim();
  const assetPrefix = getReleaseAssetPrefix(platform, arch);

  async function fetchLatestReleaseAssetUrl(prefix) {
    const apiUrl = 'https://api.github.com/repos/XIU2/CloudflareSpeedTest/releases/latest';
    try {
      const jsonText = await httpGetText(apiUrl, {
        timeoutMs: 15000,
        retries: 2,
        headers: { 'User-Agent': 'cfst-local-script', Accept: 'application/vnd.github+json' },
      });
      const release = JSON.parse(jsonText);
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const matched = assets.find((a) => a && typeof a.name === 'string' && a.name.startsWith(prefix));
      if (matched && matched.browser_download_url) {
        return { name: matched.name, url: matched.browser_download_url };
      }
    } catch (apiErr) {
      console.warn(`查询 GitHub Release API 失败 (${formatError(apiErr)})，尝试使用默认最新下载链接...`);
    }

    // 兜底：直接拼 latest/download URL（配合 github_proxy 可绕过 api.github.com 限流）
    const ext = platform === 'win32' ? '.zip' : '.tar.gz';
    const fallbackName = `${prefix}${ext}`;
    return {
      name: fallbackName,
      url: `https://github.com/XIU2/CloudflareSpeedTest/releases/latest/download/${fallbackName}`,
    };
  }

  const latest = await fetchLatestReleaseAssetUrl(assetPrefix);
  const fileName = latest.name;
  const isZip = fileName.endsWith('.zip');
  const destPath = path.join(__dirname, fileName);

  function isGzipFile(fp) {
    try {
      const fd = fs.openSync(fp, 'r');
      const buf = Buffer.alloc(2);
      fs.readSync(fd, buf, 0, 2, 0);
      fs.closeSync(fd);
      return buf[0] === 0x1f && buf[1] === 0x8b;
    } catch (e) {
      return false;
    }
  }

  async function curlDownload(url) {
    console.log(`正在下载 CloudflareSpeedTest... (URL: ${url})`);
    await execFilePromise(
      'curl',
      ['-L', '--fail', '--retry', '2', '--retry-delay', '1', '--connect-timeout', '15', '--max-time', '180', '-o', destPath, url],
      { timeout: 190000 },
    );
  }

  const directUrl = latest.url;
  const primaryUrl = applyGithubProxy(directUrl, githubProxy);

  try {
    await curlDownload(primaryUrl);
  } catch (err) {
    if (primaryUrl !== directUrl) {
      console.warn(`通过加速代理下载失败 (${formatError(err)})，切换直连 GitHub 重试...`);
      try { fs.unlinkSync(destPath); } catch (e) { }
      await curlDownload(directUrl);
    } else {
      throw err;
    }
  }

  if (!isZip && !isGzipFile(destPath)) {
    console.warn('下载到的 tar.gz 文件格式异常，自动切换直连 GitHub 重试一次...');
    try { fs.unlinkSync(destPath); } catch (e) { }
    await curlDownload(directUrl);
  }

  console.log('正在解压...');
  try {
    if (isZip) {
      try {
        await execFilePromise('unzip', ['-o', destPath, '-d', __dirname], { timeout: 120000 });
      } catch (unzipErr) {
        await execFilePromise('tar', ['-xf', destPath, '-C', __dirname], { timeout: 120000 });
      }
    } else {
      if (!isGzipFile(destPath)) {
        throw new Error('tar.gz 文件格式异常（不是 gzip 压缩包），请检查 github_proxy 或网络重定向。');
      }
      await execFilePromise('tar', ['-xzf', destPath, '-C', __dirname], { timeout: 120000 });
    }
  } finally {
    try { fs.unlinkSync(destPath); } catch (e) { }
  }

  console.log(`正在从 ${__dirname} 探测可执行文件 (${cfstCandidates.join(', ')})...`);
  const foundPath = findBinaryRecursive(__dirname, cfstCandidates);
  if (!foundPath) throw new Error(`解压成功但未找到 ${cfstCandidates.join(' 或 ')} 文件`);

  CFST_PATH = foundPath;
  cfstExecutable = path.basename(foundPath);
  console.log(`✅ 已成功定位二进制文件: ${CFST_PATH}`);
  if (platform !== 'win32') fs.chmodSync(CFST_PATH, 0o755);
}

// ================================
// 配置与辅助逻辑
// ================================

const DEFAULT_CFST_SPEED_TEST_URL = 'https://speed.cloudflare.com/__down?bytes=50000000';

function loadConfig() {
  const env = process.env;
  const preferredIpCount = Math.max(1, toInt(env.PREFERRED_IP_COUNT, 10));
  const httpingEnabled = toBool(env.CFST_SELECT_HTTPING) ?? true;
  const rawSpeedUrl = (env.CFST_SELECT_SPEED_TEST_URL || '').trim();
  const lossRate = toFloat(env.CFST_SELECT_LOSS_RATE, 0.25);

  const config = {
    ip_source_url: (env.IP_SOURCE_URL || '').trim() || null,
    ip_random_source_url: (env.IP_RANDOM_SOURCE_URL || '').trim() || null,
    ip_random_sample_count: Math.max(0, toInt(env.IP_RANDOM_SAMPLE_COUNT, 300)),
    cfst_select_latency_threshold: Math.max(1, toInt(env.CFST_SELECT_LATENCY_THRESHOLD, 500)),
    cfst_select_loss_rate: Math.min(1, Math.max(0, lossRate)),
    cfst_select_httping: httpingEnabled,
    cfst_select_speed_test_duration_s: Math.max(1, toInt(env.CFST_SELECT_SPEED_TEST_DURATION_S, 10)),
    cfst_select_download_speed_threshold_mbps: Math.max(0, toFloat(env.CFST_SELECT_DOWNLOAD_SPEED_THRESHOLD_MBPS, 10)),
    cfst_select_test_count: Math.max(1, toInt(env.CFST_SELECT_TEST_COUNT, 30)),
    preferred_ip_count: preferredIpCount,
    cfst_select_latency_test_concurrency: normalizeLatencyTestConcurrency(env.CFST_SELECT_LATENCY_TEST_CONCURRENCY),
    cfst_select_speed_test_url: rawSpeedUrl || (httpingEnabled ? DEFAULT_CFST_SPEED_TEST_URL : null),
    github_proxy: (env.GITHUB_PROXY || env.github_proxy || '').trim(),
    ip_upload_api: (env.IP_UPLOAD_API || '').trim() || null,
    ip_files_base_url: (env.IP_FILES_BASE_URL || '').trim() || null,
    min_upload_ip_count: Math.max(1, toInt(env.MIN_UPLOAD_IP_COUNT, Math.min(3, preferredIpCount))),
    cfst_max_run_s: Math.max(60, toInt(env.CFST_MAX_RUN_S, 1800)),
  };

  if (!config.ip_source_url && !config.ip_random_source_url) {
    console.error('错误: 请至少配置 IP_SOURCE_URL 或 IP_RANDOM_SOURCE_URL');
    return null;
  }
  return config;
}

function getDerivedSpeedResultsUrl(config) {
  if (config.ip_files_base_url) {
    return `${config.ip_files_base_url.replace(/\/$/, '')}/speed_results.txt`;
  }
  if (config.ip_upload_api) {
    try {
      const u = new URL(config.ip_upload_api);
      const filesPath = u.pathname.replace(/^\/upload/, '/files');
      return `${u.origin}${filesPath}/speed_results.txt`;
    } catch (e) {
      return null;
    }
  }
  return null;
}

function displayConfig(config) {
  console.log('========== CFST 当前运行配置 ==========');
  console.log(`数据目录: ${DATA_DIR}`);
  console.log(`固定 IP 来源: ${config.ip_source_url || '未定义'}`);
  console.log(`随机采样来源: ${config.ip_random_source_url || '未定义'} (采样 ${config.ip_random_sample_count})`);
  console.log(`测速 URL: ${config.cfst_select_speed_test_url || '[CloudflareST 默认]'}`);
  console.log(`测速模式 / 丢包上限: ${config.cfst_select_httping ? 'HTTPing' : 'TCPing'} / ${config.cfst_select_loss_rate}`);
  console.log(`延迟阈值 / 并发 / 测速数 / 时长: ${config.cfst_select_latency_threshold}ms / ${config.cfst_select_latency_test_concurrency} / ${config.cfst_select_test_count} / ${config.cfst_select_speed_test_duration_s}s`);
  console.log(`速度门槛 / 优选数 / 保底上传数: ${config.cfst_select_download_speed_threshold_mbps} MB/s / ${config.preferred_ip_count} / ${config.min_upload_ip_count}`);
  console.log(`上传 API: ${config.ip_upload_api ? maskSensitiveUrl(config.ip_upload_api) : '未定义'}`);
  const activeBark = (process.env.BESTIP_BARK_PUSH || process.env.BARK_PUSH || '').trim();
  const barkType = process.env.BESTIP_BARK_PUSH ? '专用 BESTIP_BARK_PUSH' : (process.env.BARK_PUSH ? '通用 BARK_PUSH' : '未配置');
  console.log(`Bark 推送: ${activeBark ? maskBarkPush(activeBark) : '未配置'} (${barkType})`);
  console.log('=======================================');
}

async function loadIpsFromUrl(urlString, config = {}) {
  try {
    if (!urlString) return [];
    const sources = urlString.split(',').map((u) => u.trim()).filter(Boolean);
    const allIps = new Set();

    const parseIpsFromText = (text) => expandCidrs(
      extractValidIpv4Candidates(text).map((candidate) => (candidate.includes(':') ? candidate.split(':')[0] : candidate)),
    );

    for (const source of sources) {
      try {
        let foundIps = [];
        if (/^https?:\/\//i.test(source)) {
          const fetchUrl = applyGithubProxy(source, config.github_proxy);
          const rawBuf = await httpGetBuffer(fetchUrl, {
            timeoutMs: 25000,
            retries: 3,
            retryDelayMs: 2000,
            onRetry: (attempt, total, err) => {
              console.warn(`  ⚠️ 获取 ${maskSensitiveUrl(source)} 第 ${attempt}/${total} 次失败 (${formatError(err)})，2s 后重试...`);
            },
          });
          const parsed = extractIpv4FromBuffer(rawBuf, { preferPort443: true });
          foundIps = parsed.ips;
          console.log(`  ✅ 远程 URL [${parsed.format}] 提取 ${foundIps.length} 个有效 IP: ${maskSensitiveUrl(source)}`);
        } else {
          const resolved = resolveLocalFilePath(source, __dirname);
          if (resolved) {
            const rawBuf = fs.readFileSync(resolved);
            const parsed = extractIpv4FromBuffer(rawBuf, { preferPort443: true });
            foundIps = parsed.ips;
            console.log(`  ✅ 本地文件 [${parsed.format}] 提取 ${foundIps.length} 个有效 IP: ${resolved}`);
          } else {
            // 兼容直接写单个 IP 或 CIDR
            foundIps = parseIpsFromText(source);
            if (foundIps.length === 0) {
              console.warn(`  ⚠️ 来源不存在且不是有效公网 IP，已跳过: ${source}`);
            }
          }
        }
        foundIps.forEach((ip) => allIps.add(ip));
      } catch (e) {
        console.warn(`  ⚠️ 获取 ${maskSensitiveUrl(source)} 失败: ${formatError(e)}`);
      }
    }
    return Array.from(allIps);
  } catch (e) {
    return [];
  }
}

function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
}

function parseCsvResults(csvPath) {
  if (!fs.existsSync(csvPath)) return [];
  const data = fs.readFileSync(csvPath, 'utf8');
  const lines = data.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length <= 1) return [];
  const results = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length >= 6) {
      const ip = (cols[0] || '').trim();
      const latency = parseFloat(cols[4]);
      const speed = parseFloat(cols[5]);
      if (!Number.isNaN(speed) && ip) {
        results.push({
          ip,
          speed,
          latency: Number.isFinite(latency) ? Math.round(latency) : null,
        });
      }
    }
  }
  return results;
}

async function saveResults(finalResults, preferredIpCount) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const speedFileContent = finalResults.map((r) => `${r.ip}, ${r.speed.toFixed(2)} MB/s`).join('\n');
  fs.writeFileSync(OUTPUT_SPEED_FILE, speedFileContent);

  const ipFileContent = finalResults.map((r) => r.ip).join('\n');
  fs.writeFileSync(OUTPUT_IP_FILE, ipFileContent);

  const preferredIps = finalResults.slice(0, preferredIpCount).map((r) => r.ip).join('\n');
  fs.writeFileSync(OUTPUT_PREFERRED_IP_FILE, preferredIps);

  console.log('结果文件已保存：');
  console.log(`- ${OUTPUT_SPEED_FILE}`);
  console.log(`- ${OUTPUT_IP_FILE}`);
  console.log(`- ${OUTPUT_PREFERRED_IP_FILE}`);
}

function countExistingPreferredIps() {
  try {
    if (!fs.existsSync(OUTPUT_PREFERRED_IP_FILE)) return 0;
    const raw = fs.readFileSync(OUTPUT_PREFERRED_IP_FILE, 'utf8');
    return extractValidIpv4Candidates(raw).length;
  } catch (e) {
    return 0;
  }
}

async function runCfstResultUpload(config) {
  if (!config.ip_upload_api) {
    return { status: '未配置上传 API', speedResultsUrl: getDerivedSpeedResultsUrl(config) };
  }

  const candidates = [
    path.join(__dirname, 'inject', 'cfst_select_upload.js'),
    path.join('/ql/data/scripts/inject', 'cfst_select_upload.js'),
  ];

  for (const modulePath of candidates) {
    if (!fs.existsSync(modulePath)) continue;
    try {
      const upload = require(modulePath);
      if (typeof upload.uploadCfstResultFiles !== 'function') continue;
      const uploadResult = await upload.uploadCfstResultFiles({
        preferredIpFile: OUTPUT_PREFERRED_IP_FILE,
        speedResultsFile: OUTPUT_SPEED_FILE,
        validIpsFile: OUTPUT_IP_FILE,
      });

      const uploaded = (uploadResult && Array.isArray(uploadResult.results))
        ? uploadResult.results.filter((item) => item.ok && item.url)
        : [];
      const speedItem = uploaded.find((item) => item.file === 'speed_results.txt');
      return {
        status: uploadResult && uploadResult.skipped ? `跳过上传 (${uploadResult.reason})` : '上传成功',
        speedResultsUrl: (speedItem && speedItem.url) || getDerivedSpeedResultsUrl(config),
      };
    } catch (error) {
      console.warn(`[cfst upload] 上传失败: ${formatError(error)}`);
      return {
        status: `上传失败 (${formatError(error)})`,
        speedResultsUrl: getDerivedSpeedResultsUrl(config),
      };
    }
  }

  console.warn('[cfst upload] 未找到上传模块（仓库 inject/ 或 /ql/data/scripts/inject/）');
  return {
    status: '跳过上传（未找到 inject/cfst_select_upload.js）',
    speedResultsUrl: getDerivedSpeedResultsUrl(config),
  };
}

// ================================
// 主流程
// ================================

async function main() {
  const taskStart = Date.now();
  console.log(`=== CloudflareSpeedTest 优选脚本开始运行 (${new Date().toLocaleString()}) ===`);

  const lock = createProcessLock(LOCK_FILE);
  if (!lock.acquire()) {
    return;
  }

  try {
    console.log('正在加载配置...');
    const config = loadConfig();
    if (!config) return;
    displayConfig(config);

    const existingPath = findBinaryRecursive(__dirname, cfstCandidates);
    if (existingPath) {
      CFST_PATH = existingPath;
      cfstExecutable = path.basename(existingPath);
      if (os.platform() !== 'win32') {
        try { fs.chmodSync(CFST_PATH, 0o755); } catch (e) { }
      }
      console.log(`✅ 检测到已安装 CloudflareSpeedTest: ${CFST_PATH}`);
    } else {
      console.log(`未找到 ${cfstCandidates.join(' 或 ')}，准备自动下载...`);
      try {
        await downloadCFST(config);
      } catch (error) {
        const msg = formatError(error);
        console.error(`自动下载 CloudflareST 失败: ${msg}`);
        await sendNotification('CFST优选失败', `自动下载 CloudflareST 失败: ${msg}`);
        return;
      }
    }

    console.log('\n[1/3] 获取候选 IP 列表...');
    const ipsFull = await loadIpsFromUrl(config.ip_source_url, config);
    let ipsToSample = (config.ip_random_source_url && config.ip_random_sample_count > 0)
      ? await loadIpsFromUrl(config.ip_random_source_url, config)
      : [];

    if (ipsToSample.length > config.ip_random_sample_count) {
      console.log(`正在从采样源 (${ipsToSample.length} 个) 中随机抽取 ${config.ip_random_sample_count} 个 IP...`);
      shuffleArray(ipsToSample);
      ipsToSample = ipsToSample.slice(0, config.ip_random_sample_count);
    }

    const uniqueCleanIps = Array.from(new Set([...ipsFull, ...ipsToSample].map((ip) => ip.split(':')[0]).filter(Boolean)));
    if (uniqueCleanIps.length === 0) {
      console.error('错误：未能从任何来源获取到有效公网 IP 地址。');
      await sendNotification('CFST优选失败', '未能从任何 URL 或本地文件获取到有效公网 IP 地址。');
      return;
    }

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TEMP_IP_FILE, uniqueCleanIps.join('\n'));
    console.log(`去重后共计 ${uniqueCleanIps.length} 个待测 IP，已写入 ${TEMP_IP_FILE}`);

    if (fs.existsSync(RESULT_CSV_FILE)) {
      try { fs.unlinkSync(RESULT_CSV_FILE); } catch (e) { }
    }

    const cfstArgs = [
      '-f', TEMP_IP_FILE,
      '-o', RESULT_CSV_FILE,
      '-tl', String(config.cfst_select_latency_threshold),
      '-tlr', String(config.cfst_select_loss_rate),
      '-sl', String(config.cfst_select_download_speed_threshold_mbps),
      '-dn', String(config.cfst_select_test_count || Math.max(config.preferred_ip_count, 10)),
      '-dt', String(config.cfst_select_speed_test_duration_s),
      '-n', String(config.cfst_select_latency_test_concurrency),
    ];
    if (config.cfst_select_httping) {
      cfstArgs.push('-httping');
    }
    if (config.cfst_select_speed_test_url) {
      cfstArgs.push('-url', config.cfst_select_speed_test_url);
    }

    console.log('\n[2/3] 开始执行 CloudflareSpeedTest...');
    console.log(`CMD: ${cfstExecutable} ${cfstArgs.join(' ')}\n`);

    try {
      const exitCode = await spawnWithCleanOutput(CFST_PATH, cfstArgs, {
        cwd: DATA_DIR,
        timeoutMs: config.cfst_max_run_s * 1000,
      });
      console.log(`\nCloudflareST 执行完毕，退出码: ${exitCode}`);
      if (exitCode !== 0 && !fs.existsSync(RESULT_CSV_FILE)) {
        await sendNotification('CFST优选异常', `CloudflareST 异常退出 (code=${exitCode})，未生成测速结果。`);
        return;
      }
    } catch (err) {
      const msg = formatError(err);
      console.error(`执行 CloudflareST 时出错: ${msg}`);
      await sendNotification('CFST优选异常', `执行 CloudflareST 失败: ${msg}`);
      return;
    }

    console.log('\n[3/3] 解析测速结果并落盘...');
    const results = parseCsvResults(RESULT_CSV_FILE);
    if (results.length === 0) {
      console.log('未找到达标节点（result.csv 不存在或无有效记录）。');
      await sendNotification(
        'CFST优选失败',
        `待测 ${uniqueCleanIps.length} 个 IP，无节点通过阈值（延迟 <= ${config.cfst_select_latency_threshold}ms，速度 >= ${config.cfst_select_download_speed_threshold_mbps} MB/s）。`,
      );
      return;
    }

    results.sort((a, b) => b.speed - a.speed || ((a.latency ?? 9999) - (b.latency ?? 9999)));
    const preferredList = results.slice(0, config.preferred_ip_count);

    // 保底防误覆盖保护：达标数低于保护阈值时，若本地已有可用优选池则不覆写本地，也不上传覆盖远端
    const existingPreferredCount = countExistingPreferredIps();
    let uploadStatus = '未配置上传 API';
    let speedResultsUrl = getDerivedSpeedResultsUrl(config);

    if (results.length < config.min_upload_ip_count) {
      if (existingPreferredCount >= config.min_upload_ip_count) {
        uploadStatus = config.ip_upload_api
          ? `跳过覆盖与上传（达标 ${results.length} < 保底阈值 ${config.min_upload_ip_count}，已保留原有 ${existingPreferredCount} 个本地优选 IP）`
          : `跳过本地覆盖（达标 ${results.length} < 保底阈值 ${config.min_upload_ip_count}，已保留原有 ${existingPreferredCount} 个本地优选 IP）`;
        console.warn(`警告: ${uploadStatus}`);
      } else {
        await saveResults(results, config.preferred_ip_count);
        uploadStatus = config.ip_upload_api
          ? `已保存本地，跳过远端上传（达标 ${results.length} < 保底阈值 ${config.min_upload_ip_count}）`
          : '已保存本地（未配置上传 API）';
        if (config.ip_upload_api) console.warn(`警告: ${uploadStatus}`);
      }
    } else {
      await saveResults(results, config.preferred_ip_count);
      const uploadOutcome = await runCfstResultUpload(config);
      uploadStatus = uploadOutcome.status;
      speedResultsUrl = uploadOutcome.speedResultsUrl;
    }

    // 合并成一条汇总通知（推送主题与 xray 脚本明确区分）
    const totalElapsed = formatDuration(Date.now() - taskStart);
    const summaryLines = [
      `总耗时: ${totalElapsed}`,
      `统计: 待测 ${uniqueCleanIps.length} → 达标 ${results.length} → 优选 ${preferredList.length}`,
      `同步状态: ${uploadStatus}`,
    ];
    if (speedResultsUrl) {
      summaryLines.push(`详情文件: ${speedResultsUrl}`);
    }
    summaryLines.push('', `Top ${preferredList.length} 优选 IP:`);
    preferredList.forEach((r, idx) => {
      const latText = r.latency !== null ? `, ${r.latency}ms` : '';
      summaryLines.push(`${idx + 1}. ${r.ip} (${r.speed.toFixed(2)} MB/s${latText})`);
    });

    const hasWarning = uploadStatus.includes('失败') || uploadStatus.includes('跳过');
    const notifyTitle = hasWarning ? 'CFST优选完成(请注意同步状态)' : 'CFST优选成功';
    const notifyParams = speedResultsUrl ? { url: speedResultsUrl } : {};
    await sendNotification(notifyTitle, summaryLines.join('\n'), notifyParams);

    console.log(`\n=== CFST 优选脚本运行结束，总耗时 ${totalElapsed} ===`);
  } finally {
    lock.release();
  }
}

module.exports = {
  getReleaseAssetPrefix,
  getSelectDataPaths,
  loadConfig,
  main,
  normalizeLatencyTestConcurrency,
  parseCsvResults,
  saveResults,
};

if (require.main === module) {
  main().catch(async (error) => {
    const msg = formatError(error);
    console.error(`脚本全局错误: ${error.stack || msg}`);
    await sendNotification('CFST优选异常', `脚本运行异常: ${msg}`);
    process.exitCode = 1;
  });
}
