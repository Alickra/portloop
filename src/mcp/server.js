/**
 * PortLoop stdio MCP server.
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout.
 * stdout carries protocol messages only; any diagnostics go to stderr.
 *
 * `createMcpServer({ handlers })` accepts injected handlers keyed by tool name
 * (useful for tests). `handleMessage(msg)` resolves to a JSON-RPC response
 * object, or `null` for notifications (messages without an `id` and
 * `notifications/initialized`).
 */

import path from 'node:path';
import { LATEST_TARGET, resolveVersion } from '../core/versions.js';

const SERVER_NAME = 'portloop';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const PATH_SCHEMA = { type: 'string', description: 'Path to the Fabric mod project directory' };
const TARGET_SCHEMA = {
  type: 'string',
  description: `Target Minecraft version (default: ${LATEST_TARGET})`,
};

/** Tools exposed through `tools/list`. */
const TOOLS = [
  {
    name: 'portloop_scan',
    description:
      'Read-only audit of a Fabric mod project against a Minecraft target. Reports build, mappings, Java, Fabric API and metadata issues.',
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_SCHEMA,
        target: TARGET_SCHEMA,
      },
      required: ['path'],
    },
  },
  {
    name: 'portloop_migrate',
    description:
      'Apply the mechanical Minecraft 26.x migration to a Fabric mod project. Set dryRun=true to preview changes and the manual checklist without writing files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_SCHEMA,
        target: TARGET_SCHEMA,
        dryRun: {
          type: 'boolean',
          description: 'Compute changes without writing files (default: false)',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'portloop_verify',
    description:
      'Run the Gradle build headlessly for a Fabric mod project and triage failures (compile, dependency, mixin, Java version, network, test).',
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_SCHEMA,
        target: TARGET_SCHEMA,
      },
      required: ['path'],
    },
  },
  {
    name: 'portloop_report',
    description:
      'Render a Markdown migration report for a Fabric mod project, including scan issues, planned changes, manual checklist and next steps.',
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_SCHEMA,
        target: TARGET_SCHEMA,
      },
      required: ['path'],
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

/**
 * Accept a target string (e.g. "26.4" or "26.4.1") and normalize it to a known key.
 * @param {unknown} value
 */
function normalizeTarget(value) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : LATEST_TARGET;
  return resolveVersion(raw)?.key ?? raw;
}

/**
 * Default handlers that call the real core modules lazily, so importing this
 * module never pulls in or executes the core scan/migrate/verify/report code.
 */
const DEFAULT_HANDLERS = {
  async portloop_scan(args) {
    const { scanProject } = await import('../core/scan.js');
    const root = path.resolve(String(args.path));
    const result = await scanProject(root, { target: normalizeTarget(args.target) });
    return result ?? { ok: false, root, target: normalizeTarget(args.target), error: 'scan returned no result' };
  },
  async portloop_migrate(args) {
    const { migrateProject } = await import('../core/migrate.js');
    const root = path.resolve(String(args.path));
    const target = normalizeTarget(args.target);
    const dryRun = args.dryRun === true;
    const result = await migrateProject(root, { target, dryRun, write: dryRun ? false : true });
    return result ?? { ok: false, root, target, dryRun, error: 'migration returned no result' };
  },
  async portloop_verify(args) {
    const { verifyProject } = await import('../core/verify.js');
    const root = path.resolve(String(args.path));
    const target = normalizeTarget(args.target);
    const options = { target };
    if (Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0) {
      options.timeoutMs = Math.round(Number(args.timeoutMs));
    }
    if (typeof args.skipBuild === 'boolean') options.skipBuild = args.skipBuild;
    if (typeof args.runGametest === 'boolean') options.runGametest = args.runGametest;
    const result = await verifyProject(root, options);
    return result ?? { ok: false, root, target, steps: [], triage: null };
  },
  async portloop_report(args) {
    const { scanProject } = await import('../core/scan.js');
    const { migrateProject } = await import('../core/migrate.js');
    const { renderReport } = await import('../core/report.js');
    const root = path.resolve(String(args.path));
    const target = normalizeTarget(args.target);
    const scan = await scanProject(root, { target });
    let migration = null;
    try {
      migration = await migrateProject(root, { target, dryRun: true, write: false });
    } catch {
      migration = null;
    }
    const markdown = await renderReport(scan, migration);
    return { ok: true, root, target, markdown, scan, migration };
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorResponse(id, code, message, data) {
  /** @type {{ jsonrpc: string, id: any, error: { code: number, message: string, data?: any } }} */
  const response = { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
  if (data !== undefined) response.error.data = data;
  return response;
}

function errorText(err) {
  if (err instanceof Error && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

/**
 * Create an MCP server instance with JSON-RPC message handling and a stdio loop.
 * @param {{ handlers?: Record<string, (args: Record<string, any>) => any> }} [options]
 * @returns {{ handleMessage(msg: string | object): Promise<object | null>, start(stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream): Promise<void> }}
 */
export function createMcpServer({ handlers = {} } = {}) {
  /** @type {Record<string, (args: Record<string, any>) => any>} */
  const resolvedHandlers = { ...DEFAULT_HANDLERS };
  if (handlers && typeof handlers === 'object') {
    for (const [name, handler] of Object.entries(handlers)) {
      if (typeof handler === 'function') resolvedHandlers[name] = handler;
    }
  }

  /**
   * Handle one JSON-RPC message.
   * @param {string | object} raw
   * @returns {Promise<object | null>} response object, or null for notifications
   */
  async function handleMessage(raw) {
    let msg = raw;
    if (typeof raw === 'string') {
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        return errorResponse(null, -32700, `Parse error: ${errorText(err)}`);
      }
    } else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        return errorResponse(null, -32700, `Parse error: ${errorText(err)}`);
      }
    }

    if (!isPlainObject(msg)) {
      return errorResponse(null, -32600, 'Invalid Request: expected a JSON object');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const id = hasId ? msg.id : null;
    const method = msg.method;
    const params = isPlainObject(msg.params) ? msg.params : {};

    if (typeof method !== 'string' || method.length === 0) {
      return errorResponse(id, -32600, 'Invalid Request: missing method');
    }

    // MCP handshake notification: never responds.
    if (method === 'notifications/initialized') return null;

    // Any JSON-RPC notification (no id) gets no response.
    if (!hasId) return null;

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
                  ? params.protocolVersion
                  : DEFAULT_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string' || name.length === 0) {
            return errorResponse(id, -32602, 'Invalid params: tools/call requires a tool name');
          }
          if (!TOOL_NAMES.has(name)) {
            return errorResponse(id, -32602, `Unknown tool: ${name}`);
          }
          const handler = resolvedHandlers[name];
          if (typeof handler !== 'function') {
            return errorResponse(id, -32601, `Tool handler not available: ${name}`);
          }
          const args = isPlainObject(params.arguments) ? params.arguments : {};
          if (typeof args.path !== 'string' || args.path.trim() === '') {
            return errorResponse(id, -32602, 'Invalid params: missing required "path" string');
          }
          try {
            const result = await handler(args);
            const text = JSON.stringify(result === undefined ? null : result);
            return {
              jsonrpc: '2.0',
              id,
              result: { content: [{ type: 'text', text }], isError: false },
            };
          } catch (err) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `Error: ${errorText(err)}`,
                  },
                ],
                isError: true,
              },
            };
          }
        }

        default:
          return errorResponse(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return errorResponse(id, -32603, `Internal error: ${errorText(err)}`);
    }
  }

  /**
   * Process newline-delimited JSON-RPC from `stdin`, writing responses to `stdout`.
   * Handles chunked lines, blank lines and a final line without a trailing newline.
   * Resolves once the input stream has ended and all queued responses were written.
   * @param {NodeJS.ReadableStream} stdin
   * @param {NodeJS.WritableStream} stdout
   * @returns {Promise<void>}
   */
  function start(stdin, stdout) {
    return new Promise((resolve) => {
      let buffer = '';
      let queue = Promise.resolve();
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        queue.then(() => resolve(), () => resolve());
      };

      const writeResponse = (response) => {
        if (!response) return;
        try {
          stdout.write(`${JSON.stringify(response)}\n`);
        } catch (err) {
          process.stderr.write(`portloop mcp: failed to write response: ${errorText(err)}\n`);
        }
      };

      const enqueueLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '').trim();
        if (!line) return;
        queue = queue.then(async () => {
          let response = null;
          try {
            response = await handleMessage(line);
          } catch (err) {
            response = errorResponse(null, -32603, `Internal error: ${errorText(err)}`);
          }
          writeResponse(response);
        });
        // A failed line must never break the queue for subsequent lines.
        queue = queue.catch((err) => {
          process.stderr.write(`portloop mcp: line processing failed: ${errorText(err)}\n`);
        });
      };

      const drainBuffer = () => {
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          enqueueLine(line);
          idx = buffer.indexOf('\n');
        }
      };

      const onData = (chunk) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        drainBuffer();
      };

      const onEnd = () => {
        if (buffer.length > 0) {
          const leftover = buffer;
          buffer = '';
          enqueueLine(leftover);
        }
        finish();
      };

      const onClose = () => {
        if (buffer.length > 0) {
          const leftover = buffer;
          buffer = '';
          enqueueLine(leftover);
        }
        finish();
      };

      if (typeof stdin.setEncoding === 'function') {
        try {
          stdin.setEncoding('utf8');
        } catch {
          // Some custom streams are not encodable; fall back to Buffer#toString.
        }
      }
      stdin.on('data', onData);
      stdin.once('end', onEnd);
      stdin.once('close', onClose);
      stdin.once('error', (err) => {
        process.stderr.write(`portloop mcp: stdin error: ${errorText(err)}\n`);
        finish();
      });
    });
  }

  return { handleMessage, start };
}

/**
 * Start the MCP server on the process's stdin/stdout.
 * Diagnostic output goes to stderr only.
 */
export async function startMcpServer() {
  const server = createMcpServer();
  process.stderr.write(`portloop mcp: listening on stdio (${TOOLS.length} tools)\n`);
  await server.start(process.stdin, process.stdout);
}
