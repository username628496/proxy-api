const express = require('express');
const fetch = require('node-fetch');
const { HttpsProxyAgent } = require('https-proxy-agent');

const app = express();
const PORT = process.env.PORT || 3000;

const PROXY_USER = process.env.PROXY_USER;
const PROXY_PASS = process.env.PROXY_PASS;
const PROXY_HOST = process.env.PROXY_HOST;
const PROXY_PORT = process.env.PROXY_PORT;
const API_SECRET = process.env.API_SECRET;

app.get('/check', async (req, res) => {
  const secret = req.headers['x-api-secret'];
  if (API_SECRET && secret !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const targetUrl = req.query.url;
  if (!targetUrl) {
    return res.status(400).json({ error: 'Missing url' });
  }

  try {
    const sessionId = Math.random().toString(36).substring(7);
    const proxyUrl = `http://${PROXY_USER}-session-${sessionId}:${PROXY_PASS}@${PROXY_HOST}:${PROXY_PORT}`;
    const agent = new HttpsProxyAgent(proxyUrl);

    const response = await fetch(targetUrl, {
      agent,
      redirect: 'follow',
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      }
    });

    const finalUrl = response.url;
    const originalDomain = new URL(targetUrl).hostname;
    const finalDomain = new URL(finalUrl).hostname;

    res.json({
      original: originalDomain,
      final_domain: finalDomain,
      redirected: finalDomain !== originalDomain,
      status: response.status
    });

  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/ping', (req, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
