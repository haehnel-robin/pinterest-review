// Run the Worker locally as a plain Node HTTP server (no Cloudflare needed):
//   PORT=8787 node worker/test/serve.mjs
import http from 'node:http';
import worker from '../src/index.js';

const env = {
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || '*',
  PINTEREST_CLIENT_ID: process.env.PINTEREST_CLIENT_ID,
  PINTEREST_CLIENT_SECRET: process.env.PINTEREST_CLIENT_SECRET,
};
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'expect']);

http
  .createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = Object.entries(req.headers).filter(([k]) => !HOP.has(k));
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
      });
      const r = await worker.fetch(request, env, {});
      const out = Buffer.from(await r.arrayBuffer());
      const h = Object.fromEntries([...r.headers].filter(([k]) => !HOP.has(k)));
      res.writeHead(r.status, h);
      res.end(out);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(err && err.stack));
    }
  })
  .listen(Number(process.env.PORT) || 8787, () => console.log('Worker listening on', process.env.PORT || 8787));
