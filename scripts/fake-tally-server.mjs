/**
 * Serves test-utils/fake-tally.js over HTTP for browser tests and local acceptance, so they do not
 * need a checkout of ../tally. It answers what cronly calls (service leases and settlements with
 * key tly_cronly_test, and the LocalDev top-up and allowance routes behind /api/dev/deposit) and
 * keeps everything in memory. For a real local ledger run `npm run dev:local` in ../tally instead.
 *
 *   node scripts/fake-tally-server.mjs [port]   (default 8790, tally's local port)
 */
import { createServer } from 'node:http';
import { fakeTally } from '../test-utils/fake-tally.js';

const port = Number(process.argv[2] || process.env.FAKE_TALLY_PORT || 8790);
const tally = fakeTally();

createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true,"fake":true}');
      return;
    }
    const request = new Request(`http://localhost:${port}${req.url}`, {
      method: req.method,
      headers: /** @type {Record<string, string>} */ (req.headers),
      body: chunks.length ? Buffer.concat(chunks) : undefined
    });
    const response = await tally.fetch(request);
    res.writeHead(response.status, { 'Content-Type': 'application/json' });
    res.end(await response.text());
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"Bad request","code":"bad_request"}');
  }
}).listen(port, '127.0.0.1', () => console.log(`fake tally on http://localhost:${port}`));
