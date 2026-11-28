#!/usr/bin/env node
import { startDaemon } from './daemon.js';

try {
  const daemon = await startDaemon();
  process.stderr.write(`samen daemon listening on 127.0.0.1:${daemon.port}\n`);
  await daemon.closed;
  process.exit(0);
} catch (err) {
  process.stderr.write(`samen daemon failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
