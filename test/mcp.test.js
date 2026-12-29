import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'portloop.js');

function makeFakes(overrides = {}) {
  const calls = [];
  const handlers = {
    portloop_scan(args) {
      calls.push({ tool: 'portloop_scan', args });
      return { ok: true, issues: [] };
    },
    portloop_migrate(args) {
      calls.push({ tool: 'portloop_migrate', args });
      return { ok: true, dryRun: args.dryRun === true, changes: [] };
    },
    portloop_verify(args) {
      calls.push({ tool: 'portloop_verify', args });
      return { ok: true, steps: [] };
    },
    portloop_report(args) {
      calls.push({ tool: 'portloop_report', args });
      return { ok: true, markdown: '# report' };
    },
    ...overrides,
  };
  return { calls, handlers };
}

function req(id, method, params) {
  return { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
}

function textOf(response) {
  assert.equal(response.jsonrpc, '2.0');
  assert.ok(response.result, 'expected a result');
  assert.equal(response.result.isError, false);
  assert.equal(response.result.content.length, 1);
  assert.equal(response.result.content[0].type, 'text');
  return response.result.content[0].text;
}

/* ------------------------------------------------------------------ */
/* handleMessage: handshake and discovery                              */
/* ------------------------------------------------------------------ */

test('initialize echoes requested protocolVersion and returns contract fields', async () => {
  const { handlers } = makeFakes();
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(
    req(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    }),
  );
  assert.deepEqual(res, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'portloop', version: '0.1.0' },
    },
  });
});

test('initialize without params defaults protocolVersion to 2024-11-05', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  const res = await server.handleMessage(req('init-1', 'initialize'));
  assert.equal(res.result.protocolVersion, '2024-11-05');
  assert.equal(res.result.serverInfo.name, 'portloop');
  assert.equal(res.result.serverInfo.version, '0.1.0');
  assert.deepEqual(res.result.capabilities, { tools: {} });

  const res2 = await server.handleMessage(req(2, 'initialize', {}));
  assert.equal(res2.result.protocolVersion, '2024-11-05');
});

test('notifications return null (notifications/initialized and any message without id)', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  assert.equal(
    await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    null,
  );
  assert.equal(
    await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    null,
  );
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'some/notification', params: {} }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'unknown/notify' }), null);
});

test('tools/list returns the 4 PortLoop tools with the contract inputSchema', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  const res = await server.handleMessage(req(7, 'tools/list'));
  assert.equal(res.id, 7);
  const tools = res.result.tools;
  assert.equal(Array.isArray(tools), true);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['portloop_scan', 'portloop_migrate', 'portloop_verify', 'portloop_report'],
  );
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.properties.path.type, 'string');
    assert.equal(tool.inputSchema.properties.target.type, 'string');
    assert.deepEqual(tool.inputSchema.required, ['path']);
  }
  const migrate = tools.find((tool) => tool.name === 'portloop_migrate');
  assert.equal(migrate.inputSchema.properties.dryRun.type, 'boolean');
  for (const tool of tools) {
    if (tool.name !== 'portloop_migrate') {
      assert.equal(tool.inputSchema.properties.dryRun, undefined);
    }
  }
});

/* ------------------------------------------------------------------ */
/* handleMessage: tools/call                                           */
/* ------------------------------------------------------------------ */

test('tools/call dispatches to the matching handler and stringifies the result into content[0].text', async () => {
  const result = { ok: true, root: '/tmp/mod', target: '26.4', issues: [{ id: 'PL001' }] };
  const { handlers, calls } = makeFakes({
    portloop_scan(args) {
      calls.push({ tool: 'portloop_scan', args });
      return result;
    },
  });
  const server = createMcpServer({ handlers });

  const res = await server.handleMessage(
    req(10, 'tools/call', { name: 'portloop_scan', arguments: { path: '/tmp/mod', target: '26.4' } }),
  );
  assert.equal(res.id, 10);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    tool: 'portloop_scan',
    args: { path: '/tmp/mod', target: '26.4' },
  });
  const text = textOf(res);
  assert.deepEqual(JSON.parse(text), result);
});

test('tools/call supports async handlers and passes dryRun through for portloop_migrate', async () => {
  const { handlers, calls } = makeFakes({
    async portloop_migrate(args) {
      calls.push({ tool: 'portloop_migrate', args });
      await Promise.resolve();
      return { ok: true, dryRun: args.dryRun, changes: [{ file: 'build.gradle' }] };
    },
  });
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(
    req(11, 'tools/call', {
      name: 'portloop_migrate',
      arguments: { path: '/tmp/mod', dryRun: true },
    }),
  );
  assert.equal(calls[0].args.dryRun, true);
  assert.deepEqual(JSON.parse(textOf(res)), {
    ok: true,
    dryRun: true,
    changes: [{ file: 'build.gradle' }],
  });
});

test('tools/call for all 4 tools reaches its handler', async () => {
  const { handlers, calls } = makeFakes();
  const server = createMcpServer({ handlers });
  const names = ['portloop_scan', 'portloop_migrate', 'portloop_verify', 'portloop_report'];
  for (let i = 0; i < names.length; i += 1) {
    const res = await server.handleMessage(
      req(100 + i, 'tools/call', { name: names[i], arguments: { path: '/tmp/p' } }),
    );
    assert.equal(res.result.isError, false);
  }
  assert.deepEqual(
    calls.map((call) => call.tool),
    names,
  );
});

test('tools/call handler errors become isError:true with the error message in text', async () => {
  const { handlers } = makeFakes({
    portloop_verify() {
      throw new Error('gradlew not found');
    },
  });
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(
    req(12, 'tools/call', { name: 'portloop_verify', arguments: { path: '/tmp/p' } }),
  );
  assert.equal(res.id, 12);
  assert.equal(res.result.isError, true);
  assert.equal(res.result.content.length, 1);
  assert.equal(res.result.content[0].type, 'text');
  assert.match(res.result.content[0].text, /gradlew not found/);
  assert.equal(res.error, undefined);
});

test('tools/call validates tool name and required path', async () => {
  const { handlers, calls } = makeFakes();
  const server = createMcpServer({ handlers });

  const unknownTool = await server.handleMessage(
    req(13, 'tools/call', { name: 'portloop_nope', arguments: { path: '/tmp/p' } }),
  );
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool: portloop_nope/);

  const missingName = await server.handleMessage(req(14, 'tools/call', { arguments: { path: '/tmp/p' } }));
  assert.equal(missingName.error.code, -32602);

  const missingPath = await server.handleMessage(req(15, 'tools/call', { name: 'portloop_scan' }));
  assert.equal(missingPath.error.code, -32602);
  assert.match(missingPath.error.message, /path/);

  const emptyPath = await server.handleMessage(
    req(16, 'tools/call', { name: 'portloop_scan', arguments: { path: '   ' } }),
  );
  assert.equal(emptyPath.error.code, -32602);

  assert.equal(calls.length, 0, 'handlers must not run for invalid params');
});

/* ------------------------------------------------------------------ */
/* handleMessage: protocol errors                                      */
/* ------------------------------------------------------------------ */

test('unknown method returns -32601 and invalid JSON string returns -32700', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });

  const unknown = await server.handleMessage(req(20, 'resources/list'));
  assert.equal(unknown.jsonrpc, '2.0');
  assert.equal(unknown.id, 20);
  assert.equal(unknown.error.code, -32601);
  assert.match(unknown.error.message, /resources\/list/);
  assert.equal(unknown.result, undefined);

  const parseError = await server.handleMessage('{not valid json');
  assert.equal(parseError.jsonrpc, '2.0');
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, -32700);
  assert.match(parseError.error.message, /Parse error/);

  const notObject = await server.handleMessage('42');
  assert.equal(notObject.error.code, -32600);

  const emptyObject = await server.handleMessage('{}');
  assert.equal(emptyObject.error.code, -32600);
});

test('handleMessage never writes to stdout or stderr', async () => {
  const writes = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk, ...rest) => {
    writes.push(chunk);
    return origOut.call(process.stdout, chunk, ...rest);
  };
  process.stderr.write = (chunk, ...rest) => {
    writes.push(chunk);
    return origErr.call(process.stderr, chunk, ...rest);
  };
  try {
    const server = createMcpServer({ handlers: makeFakes().handlers });
    await server.handleMessage(req(1, 'initialize'));
    await server.handleMessage(req(2, 'tools/list'));
    await server.handleMessage(req(3, 'tools/call', { name: 'portloop_scan', arguments: { path: '/x' } }));
    await server.handleMessage('broken');
    await server.handleMessage(req(4, 'nope'));
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  assert.deepEqual(writes, []);
});

/* ------------------------------------------------------------------ */
/* start(stdin, stdout): newline-delimited stdio loop                 */
/* ------------------------------------------------------------------ */

function startServer(handlers) {
  const server = createMcpServer({ handlers });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk) => {
    out += chunk;
  });
  const done = server.start(stdin, stdout);
  return {
    stdin,
    stdout,
    done,
    get lines() {
      return out
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line));
    },
    get raw() {
      return out;
    },
  };
}

test('start() processes newline-delimited requests and skips notifications', async () => {
  const { handlers, calls } = makeFakes();
  const h = startServer(handlers);
  h.stdin.write(
    `${JSON.stringify(req(1, 'initialize', { protocolVersion: '2024-11-05' }))}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
      `${JSON.stringify(req(2, 'tools/list'))}\n` +
      `${JSON.stringify(req(3, 'tools/call', { name: 'portloop_scan', arguments: { path: '/tmp/p' } }))}\n`,
  );
  h.stdin.end();
  await h.done;

  const lines = h.lines;
  assert.equal(lines.length, 3, 'notification must not produce a response line');
  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.tools.length, 4);
  assert.equal(lines[2].id, 3);
  assert.deepEqual(JSON.parse(lines[2].result.content[0].text), { ok: true, issues: [] });
  assert.equal(calls.length, 1);
  // every line is a complete JSON-RPC 2.0 object and output ends with a newline
  assert.equal(h.raw.endsWith('\n'), true);
  for (const line of lines) assert.equal(line.jsonrpc, '2.0');
});

test('start() handles chunk-split lines, blank lines, CRLF and a final line without newline', async () => {
  const { handlers, calls } = makeFakes();
  const h = startServer(handlers);
  const init = JSON.stringify(req('a', 'initialize'));
  const scan = JSON.stringify(req('b', 'tools/call', { name: 'portloop_scan', arguments: { path: '/tmp/p' } }));
  const report = JSON.stringify(req('c', 'tools/call', { name: 'portloop_report', arguments: { path: '/tmp/p' } }));
  const payload = `\n\r\n${init}\n\n${scan}\r\n${report}`; // no trailing newline

  // Feed in small, awkward chunks that cut across JSON and newline boundaries.
  for (let i = 0; i < payload.length; i += 5) {
    h.stdin.write(payload.slice(i, i + 5));
    await new Promise((resolve) => setImmediate(resolve));
  }
  h.stdin.end();
  await h.done;

  const lines = h.lines;
  assert.equal(lines.length, 3, `expected 3 responses, got ${lines.length}: ${h.raw}`);
  assert.equal(lines[0].id, 'a');
  assert.equal(lines[1].id, 'b');
  assert.equal(lines[2].id, 'c');
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(lines[1].result.content[0].text).ok, true);
  assert.equal(JSON.parse(lines[2].result.content[0].text).markdown, '# report');
});

test('start() writes a -32700 response for malformed lines and keeps processing later lines', async () => {
  const { handlers, calls } = makeFakes();
  const h = startServer(handlers);
  h.stdin.write(
    `not json at all\n` +
      `${JSON.stringify(req(1, 'tools/call', { name: 'portloop_verify', arguments: { path: '/p' } }))}\n` +
      `${JSON.stringify(req(2, 'unknown/method'))}\n`,
  );
  h.stdin.end();
  await h.done;

  const lines = h.lines;
  assert.equal(lines.length, 3);
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[0].id, null);
  assert.equal(lines[1].id, 1);
  assert.equal(lines[1].result.isError, false);
  assert.equal(lines[2].id, 2);
  assert.equal(lines[2].error.code, -32601);
  assert.equal(calls.length, 1);
});

test('start() resolves with no output when stdin ends empty or with only blank lines', async () => {
  const h = startServer(makeFakes().handlers);
  h.stdin.write('\n\n  \n');
  h.stdin.end();
  await h.done;
  assert.equal(h.raw, '');

  const h2 = startServer(makeFakes().handlers);
  h2.stdin.end();
  await h2.done;
  assert.equal(h2.raw, '');
});

test('start() keeps responses ordered even with slow async handlers', async () => {
  const { handlers } = makeFakes({
    async portloop_scan(args) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { tool: 'slow', path: args.path };
    },
    portloop_report(args) {
      return { tool: 'fast', path: args.path };
    },
  });
  const h = startServer(handlers);
  h.stdin.write(
    `${JSON.stringify(req(1, 'tools/call', { name: 'portloop_scan', arguments: { path: '/slow' } }))}\n` +
      `${JSON.stringify(req(2, 'tools/call', { name: 'portloop_report', arguments: { path: '/fast' } }))}\n`,
  );
  h.stdin.end();
  await h.done;
  const lines = h.lines;
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.content[0].text, JSON.stringify({ tool: 'slow', path: '/slow' }));
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.content[0].text, JSON.stringify({ tool: 'fast', path: '/fast' }));
});

/* ------------------------------------------------------------------ */
/* bin/portloop.js mcp subprocess smoke test                           */
/* ------------------------------------------------------------------ */

test('portloop mcp serves JSON-RPC over stdio with logs on stderr only', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: ROOT });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const messages = [
    req(1, 'initialize', { protocolVersion: '2024-11-05' }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    req(2, 'tools/list'),
    req(3, 'bogus/method'),
  ];
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });

  assert.equal(exitCode, 0);
  const lines = stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, 'portloop');
  assert.equal(lines[1].id, 2);
  assert.deepEqual(
    lines[1].result.tools.map((tool) => tool.name),
    ['portloop_scan', 'portloop_migrate', 'portloop_verify', 'portloop_report'],
  );
  assert.equal(lines[2].error.code, -32601);
  assert.match(stderr, /portloop mcp/);
  for (const line of stdout.split('\n').filter(Boolean)) {
    assert.equal(JSON.parse(line).jsonrpc, '2.0');
  }
});
