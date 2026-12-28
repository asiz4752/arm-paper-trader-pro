import express from 'express';
import fetch from 'node-fetch';

const app = express();
const PORT = 3000;

// Replicate the Vercel handler logic
const ALLOWED_HOSTS = new Set(['api.upstox.com', 'assets.upstox.com']);

app.all('/api/upstox', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
  
  if (req.method === 'OPTIONS') return res.status(204).end();

  let target;
  try {
    target = new URL(String(req.query.url || ''));
  } catch {
    return res.status(400).json({ error: 'Missing or invalid ?url=' });
  }
  
  if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(403).json({ error: 'Host not allowed' });
  }

  const headers = { Accept: req.headers.accept || 'application/json' };
  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];

  try {
    const upstream = await fetch(target, { 
      method: req.method, 
      headers, 
      body: req.method === 'POST' ? req.body : undefined 
    });
    
    const buf = await upstream.arrayBuffer();
    res.status(upstream.status);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
    return res.send(Buffer.from(buf));
  } catch (e) {
    return res.status(502).json({ error: 'Upstream request failed', detail: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`CORS proxy running at http://localhost:${PORT}/api/upstox`);
});
