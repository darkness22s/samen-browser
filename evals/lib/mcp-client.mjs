// Stdio MCP client wrapper (official @modelcontextprotocol/sdk). Starts one server process per call to connect().
// Records the server's PID by reading the transport's child process so only servers this harness started are stopped.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/** Count the characters and approximate tokens (chars / 4) of a tool result; images are counted separately. */
export function measureResult(res) {
  let text = '';
  let imageChars = 0;
  for (const c of res?.content ?? []) {
    if (c.type === 'text') text += c.text;
    else if (c.type === 'image') imageChars += (c.data ?? '').length;
    else text += JSON.stringify(c);
  }
  return { text, chars: text.length, imageChars, tokensApprox: Math.round(text.length / 4), isError: !!res?.isError };
}

export async function connectMcp({ command, args, env, cwd }) {
  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env, ...env },
    cwd,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'samen-competitor-eval', version: '0.1.0' }, { capabilities: {} });
  const stderr = [];
  transport.stderr?.on('data', (d) => {
    if (stderr.length < 200) stderr.push(String(d));
  });
  await client.connect(transport);
  const pid = transport.pid ?? transport._process?.pid ?? null;
  return {
    pid,
    stderr,
    tools: (await client.listTools()).tools,
    async call(name, args = {}) {
      const t0 = performance.now();
      const res = await client.callTool({ name, arguments: args });
      const ms = performance.now() - t0;
      return { ms, ...measureResult(res), raw: res };
    },
    async close() {
      try {
        await client.close();
      } catch {
        // already gone
      }
    },
  };
}
