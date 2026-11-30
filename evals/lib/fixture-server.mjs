// Local fixture server on 127.0.0.1 with an ephemeral port. Serves evals/fixtures first, then test/fixtures.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

export async function startFixtureServer(dirs) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    let name;
    try {
      name = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '') || 'form.html';
    } catch {
      res.writeHead(400).end('bad url');
      return;
    }
    if (name.includes('..')) {
      res.writeHead(404).end('not found');
      return;
    }
    for (const dir of dirs) {
      try {
        const body = await readFile(join(dir, name));
        res.writeHead(200, { 'content-type': TYPES[extname(name)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(body);
        return;
      } catch {
        // try the next directory
      }
    }
    res.writeHead(404).end('not found');
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
