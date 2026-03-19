const express = require('express');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fetch = require('node-fetch');
const { HttpsProxyAgent } = require('https-proxy-agent');

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 3000;

const PROXY_USER = process.env.PROXY_USER;
const PROXY_PASS = process.env.PROXY_PASS;
const PROXY_HOST = process.env.PROXY_HOST;
const PROXY_PORT = process.env.PROXY_PORT;
const API_SECRET = process.env.API_SECRET;
const CONCURRENCY = 10;
const MAX_URLS_PER_BATCH = 100;
const MAX_RETRIES = 3;

app.use(express.json({ limit: '1mb' }));

let MODE = 'fetch';

// Kiểm tra curl khi khởi động
execFileAsync('curl', ['--version']).then(() => {
  MODE = 'curl';
  console.log('Mode: curl (TLS fingerprint Chrome-grade)');
}).catch(() => {
  MODE = 'fetch';
  console.log('Mode: node-fetch (fallback)');
});

function authMiddleware(req, res, next) {
  if (API_SECRET && req.headers['x-api-secret'] !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function extractDomain(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function buildProxyUrl() {
  return `http://${PROXY_USER}:${PROXY_PASS}@${PROXY_HOST}:${PROXY_PORT}`;
}

const CHROME_HEADERS = [
  '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  '-H', 'Accept-Language: en-US,en;q=0.9',
  '-H', 'Accept-Encoding: gzip, deflate, br',
  '-H', 'Cache-Control: no-cache',
  '-H', 'Pragma: no-cache',
  '-H', 'Sec-Fetch-Dest: document',
  '-H', 'Sec-Fetch-Mode: navigate',
  '-H', 'Sec-Fetch-Site: none',
  '-H', 'Sec-Fetch-User: ?1',
  '-H', 'Upgrade-Insecure-Requests: 1',
  '-H', 'sec-ch-ua: "Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
  '-H', 'sec-ch-ua-mobile: ?0',
  '-H', 'sec-ch-ua-platform: "Windows"',
  '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
];

async function checkWithCurl(url, retryCount = 0) {
  const originalDomain = extractDomain(url);
  if (!originalDomain) {
    return { original: url, final_domain: url, redirected: false, error: 'Invalid URL' };
  }

  const args = [
    '--silent',
    '--location',
    '--max-redirs', '10',
    '--connect-timeout', '10',
    '--max-time', '20',
    '--proxy', buildProxyUrl(),
    '--write-out', '%{url_effective}|%{http_code}|%{num_redirects}',
    '--output', '/dev/null',
    '--compressed',
    '--tlsv1.2',
    '--tls-max', '1.3',
    ...CHROME_HEADERS,
    url
  ];

  try {
    const { stdout } = await execFileAsync('curl', args, { timeout: 25000 });
    const [finalUrl, httpCodeStr, numRedirectsStr] = stdout.trim().split('|');
    const httpCode = parseInt(httpCodeStr) || 0;
    const numRedirects = parseInt(numRedirectsStr) || 0;
    const finalDomain = extractDomain(finalUrl) || originalDomain;

    if ((httpCode === 403 || httpCode === 429) && retryCount < MAX_RETRIES) {
      await sleep(1000 * (retryCount + 1));
      return checkWithCurl(url, retryCount + 1);
    }

    return {
      original: originalDomain,
      final_domain: finalDomain,
      redirected: finalDomain !== originalDomain,
      status: httpCode,
      num_redirects: numRedirects,
      retries: retryCount,
      mode: 'curl'
    };

  } catch(e) {
    if (retryCount < MAX_RETRIES) {
      await sleep(1000 * (retryCount + 1));
      return checkWithCurl(url, retryCount + 1);
    }
    return {
      original: originalDomain,
      final_domain: originalDomain,
      redirected: false,
      error: e.message,
      retries: retryCount,
      mode: 'curl'
    };
  }
}

async function checkWithFetch(url, retryCount = 0) {
  const originalDomain = extractDomain(url);
  if (!originalDomain) {
    return { original: url, final_domain: url, redirected: false, error: 'Invalid URL' };
  }

  const agent = new HttpsProxyAgent(buildProxyUrl());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, {
      agent,
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Upgrade-Insecure-Requests': '1',
        'sec-ch-ua': '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      }
    });

    clearTimeout(timer);
    const finalDomain = extractDomain(response.url) || originalDomain;

    if ((response.status === 403 || response.status === 429) && retryCount < MAX_RETRIES) {
      await sleep(1000 * (retryCount + 1));
      return checkWithFetch(url, retryCount + 1);
    }

    return {
      original: originalDomain,
      final_domain: finalDomain,
      redirected: finalDomain !== originalDomain,
      status: response.status,
      retries: retryCount,
      mode: 'fetch'
    };

  } catch(e) {
    clearTimeout(timer);
    if (retryCount < MAX_RETRIES) {
      await sleep(1000 * (retryCount + 1));
      return checkWithFetch(url, retryCount + 1);
    }
    return {
      original: originalDomain,
      final_domain: originalDomain,
      redirected: false,
      error: e.name === 'AbortError' ? 'Timeout' : e.message,
      retries: retryCount,
      mode: 'fetch'
    };
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function checkUrl(url, retryCount = 0) {
  return MODE === 'curl'
    ? checkWithCurl(url, retryCount)
    : checkWithFetch(url, retryCount);
}

async function runWithConcurrency(tasks, limit) {
  const results = new Array(tasks.length);
  let index = 0;
  async function worker() {
    while (index < tasks.length) {
      const current = index++;
      results[current] = await tasks[current]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

app.get('/check', authMiddleware, async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: 'Missing url' });
  const result = await checkUrl(url);
  res.json(result);
});

app.post('/batch', authMiddleware, async (req, res) => {
  const { urls } = req.body;
  if (!urls || !Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: 'Missing or empty urls array' });
  }
  if (urls.length > MAX_URLS_PER_BATCH) {
    return res.status(400).json({ error: `Max ${MAX_URLS_PER_BATCH} URLs per batch` });
  }

  const tasks = urls.map(url => () => checkUrl(url));
  const results = await runWithConcurrency(tasks, CONCURRENCY);

  res.json({
    total: results.length,
    redirected: results.filter(r => r.redirected).length,
    errors: results.filter(r => r.error).length,
    mode: MODE,
    results
  });
});

app.get('/ping', (req, res) => res.json({
  status: 'ok',
  timestamp: new Date().toISOString(),
  mode: MODE,
  proxy: `${PROXY_HOST}:${PROXY_PORT}`,
  concurrency: CONCURRENCY,
  max_batch: MAX_URLS_PER_BATCH,
  max_retries: MAX_RETRIES
}));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Proxy: ${PROXY_HOST}:${PROXY_PORT}`);
  console.log(`Concurrency: ${CONCURRENCY} | Max batch: ${MAX_URLS_PER_BATCH} | Max retries: ${MAX_RETRIES}`);
});
