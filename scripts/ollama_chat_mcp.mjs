#!/usr/bin/env node
/**
 * @file scripts/ollama_chat_mcp.mjs
 * @intent:responsibility
 *   Ollama 純正 /api/chat を呼び出すゼロ依存 stdio MCP サーバー。
 *   Antigravity IDE から think:false・num_ctx・keep_alive を制御したローカル LLM 連携を提供する。
 *
 * Lightweight zero-dependency stdio MCP server for Ollama native /api/chat.
 *
 * Replaces @iflow-mcp/ollama-mcp (which sends raw:true to /api/generate and
 * drops chat templates / think:false / num_ctx / keep_alive).
 *
 * Supports:
 *   - chat_completion         (native /api/chat with think, num_ctx, keep_alive)
 *   - generate_commit_message (Context Offloading: git diff -> /api/chat)
 *   - summarize_file          (Context Offloading: disk file -> /api/chat)
 *   - list                    (/api/tags + /api/ps)
 *   - show                    (/api/show)
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import readline from 'node:readline';

const execFileAsync = promisify(execFile);

const DEFAULT_HOST = 'http://host.docker.internal:11434';
const DEFAULT_MODEL = process.env.FBB_OLLAMA_MODEL || 'qwen3:8b';
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_INPUT_CHARS = 16000;

function normalizeHost(raw) {
  let value = (raw || process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL || DEFAULT_HOST).trim();
  if (!value) value = DEFAULT_HOST;
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
  return value.replace(/\/+$/, '');
}

function isFastModel(model) {
  const low = String(model || '').toLowerCase();
  return [':8b', ':7b', ':4b', ':3b', ':1.5b', ':9b', 'mini', 'small'].some((t) => low.includes(t));
}

function defaultNumCtx(model) {
  return isFastModel(model) ? 8192 : 16384;
}

function defaultKeepAlive(model) {
  return isFastModel(model) ? '30m' : '5m';
}

function truncateText(text, maxChars = MAX_INPUT_CHARS, headTail = false) {
  if (text.length <= maxChars) return text;
  if (!headTail) {
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars] ...`;
  }
  const headLen = Math.floor(maxChars * 0.35);
  const tailLen = maxChars - headLen;
  return `${text.slice(0, headLen)}\n... [truncated ${text.length - headLen - tailLen} chars] ...\n${text.slice(-tailLen)}`;
}

function httpJson(method, urlStr, payload = null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === 'https:' ? https : http;
    const body = payload !== null ? Buffer.from(JSON.stringify(payload), 'utf8') : null;
    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: body
          ? { 'Content-Type': 'application/json', 'Content-Length': body.length }
          : {},
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { chunks += c; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 400) {
            return reject(new Error(`Ollama HTTP ${res.statusCode}: ${chunks}`));
          }
          try {
            resolve(JSON.parse(chunks));
          } catch (e) {
            reject(new Error(`Invalid JSON from Ollama: ${e.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Ollama request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function callOllamaChat({
  model = DEFAULT_MODEL,
  messages,
  think = false,
  num_ctx,
  temperature = 0.2,
  keep_alive,
  format,
  num_predict,
  repeat_penalty = 1.1,
  timeout = DEFAULT_TIMEOUT_MS,
}) {
  const host = normalizeHost();
  const options = {
    temperature,
    num_ctx: num_ctx ?? defaultNumCtx(model),
    repeat_penalty,
  };
  if (num_predict !== undefined) options.num_predict = num_predict;
  const payload = {
    model,
    messages,
    stream: false,
    think: Boolean(think),
    keep_alive: keep_alive ?? defaultKeepAlive(model),
    options,
  };
  if (format) payload.format = format;
  return httpJson('POST', `${host}/api/chat`, payload, timeout);
}

const TOOLS = [
  {
    name: 'chat_completion',
    description: 'Call Ollama native /api/chat with proper chat templates, think=false default, num_ctx, and keep_alive.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: `Ollama model name (default: ${DEFAULT_MODEL})` },
        messages: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant'] },
              content: { type: 'string' },
            },
            required: ['role', 'content'],
          },
        },
        think: { type: 'boolean', description: 'Enable thinking mode (default: false)' },
        num_ctx: { type: 'number', description: 'Context length (default: 8192 for small models, 16384 for large)' },
        temperature: { type: 'number', minimum: 0, maximum: 2, description: 'Sampling temperature (default: 0.1)' },
        keep_alive: { type: 'string', description: 'Ollama keep_alive duration (e.g. 30m, 5m, 0)' },
        format: { type: 'string', description: 'Optional response format (e.g. json)' },
        timeout: { type: 'number', minimum: 1000, description: 'Timeout in ms (default: 120000)' },
      },
      required: ['messages'],
      additionalProperties: false,
    },
  },
  {
    name: 'generate_commit_message',
    description: 'Context Offloading: read git diff directly in cwd and generate an English Conventional Commits message via Ollama /api/chat.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Git repository directory path' },
        staged: { type: 'boolean', description: 'Only inspect staged changes' },
        hint: { type: 'string', description: 'Optional short intent hint' },
        model: { type: 'string', description: `Ollama model name (default: ${DEFAULT_MODEL})` },
        think: { type: 'boolean', description: 'Enable thinking mode (default: false)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'summarize_file',
    description: 'Context Offloading: read a log or text file directly from disk and summarize key findings via Ollama /api/chat.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to file to summarize' },
        focus: { type: 'string', description: 'What to extract (default: errors, root cause, failing tests, file/line refs)' },
        model: { type: 'string', description: `Ollama model name (default: ${DEFAULT_MODEL})` },
        think: { type: 'boolean', description: 'Enable thinking mode (default: false)' },
        max_chars: { type: 'number', description: `Max chars read (default: ${MAX_INPUT_CHARS})` },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list',
    description: 'List installed (/api/tags) and currently loaded (/api/ps) Ollama models.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'show',
    description: 'Show model metadata via /api/show.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Model name' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
];

async function runGit(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

async function handleToolCall(name, args = {}) {
  const host = normalizeHost();

  if (name === 'list') {
    const [tags, ps] = await Promise.all([
      httpJson('GET', `${host}/api/tags`, null, 10000),
      httpJson('GET', `${host}/api/ps`, null, 10000),
    ]);
    const lines = [`Host: ${host}`, 'Installed:'];
    for (const m of tags.models || []) {
      const gb = ((m.size || 0) / 1024 ** 3).toFixed(1);
      lines.push(`  - ${m.name} (${gb} GB)`);
    }
    lines.push('Loaded:');
    const loaded = ps.models || [];
    if (loaded.length === 0) {
      lines.push('  (none)');
    } else {
      for (const m of loaded) {
        const gb = ((m.size_vram || m.size || 0) / 1024 ** 3).toFixed(1);
        lines.push(`  - ${m.name} (mem=${gb} GB, ctx=${m.context_length})`);
      }
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }

  if (name === 'show') {
    const data = await httpJson('POST', `${host}/api/show`, { name: args.name }, 15000);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          details: data.details,
          model_info: {
            architecture: data.model_info?.['general.architecture'],
            parameter_count: data.model_info?.['general.parameter_count'],
          },
          parameters: data.parameters,
        }, null, 2),
      }],
    };
  }

  if (name === 'chat_completion') {
    const model = args.model || DEFAULT_MODEL;
    const data = await callOllamaChat({
      model,
      messages: args.messages,
      think: args.think ?? false,
      num_ctx: args.num_ctx,
      temperature: args.temperature ?? 0.1,
      keep_alive: args.keep_alive,
      format: args.format,
      timeout: args.timeout ?? DEFAULT_TIMEOUT_MS,
    });
    const content = data?.message?.content ?? '';
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          model,
          content,
          eval_count: data.eval_count,
          total_duration_ms: data.total_duration ? Math.round(data.total_duration / 1e6) : undefined,
        }, null, 2),
      }],
    };
  }

  if (name === 'generate_commit_message') {
    const cwd = args.cwd || process.cwd();
    let diff = await runGit(cwd, ['diff', '--cached']);
    let stat = '';
    if (diff) {
      stat = await runGit(cwd, ['diff', '--cached', '--stat']);
    } else if (!args.staged) {
      diff = await runGit(cwd, ['diff']);
      stat = await runGit(cwd, ['diff', '--stat']);
    }
    if (!diff) {
      return { content: [{ type: 'text', text: 'No git diff found.' }], isError: true };
    }
    const hintBlock = args.hint ? `\nExtra context: ${args.hint}\n` : '';
    const data = await callOllamaChat({
      model: args.model || DEFAULT_MODEL,
      think: args.think ?? false,
      num_predict: args.think ? 512 : 256,
      messages: [
        {
          role: 'system',
          content:
            'Write an accurate English Conventional Commits message based ONLY on the provided git diff. ' +
            'Rules: (1) Subject line <= 72 chars using type(scope): summary. ' +
            '(2) Blank line followed by 2-6 concise bullet points. ' +
            '(3) Never write code, never invent files, functions, or tests not present in the diff. ' +
            '(4) Output ONLY the commit message text with no markdown fences or commentary.',
        },
        {
          role: 'user',
          content: `Diff stat:\n${stat}\n${hintBlock}\nDiff:\n${truncateText(diff, MAX_INPUT_CHARS, false)}`,
        },
      ],
    });
    return { content: [{ type: 'text', text: (data?.message?.content ?? '').trim() }] };
  }

  if (name === 'summarize_file') {
    const raw = fs.readFileSync(args.path, 'utf8');
    const maxChars = args.max_chars || MAX_INPUT_CHARS;
    const focus = args.focus || 'errors, root cause, failing tests, and key file/line references';
    const data = await callOllamaChat({
      model: args.model || DEFAULT_MODEL,
      think: args.think ?? false,
      num_predict: args.think ? 768 : 512,
      messages: [
        {
          role: 'system',
          content:
            'Summarize the input concisely for an embedded/FPGA software engineer. ' +
            `Focus on: ${focus}. ` +
            'Quote exact error messages, symbols, file paths, and line numbers when present. ' +
            'Never fabricate details not present in the input.',
        },
        {
          role: 'user',
          content: truncateText(raw, maxChars, true),
        },
      ],
    });
    return { content: [{ type: 'text', text: (data?.message?.content ?? '').trim() }] };
  }

  throw new Error(`Unknown tool: ${name}`);
}

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
});

function send(msg) {
  if (process.stdout.destroyed) return;
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'ollama-chat-mcp', version: '1.0.0' },
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments);
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      },
    });
  }
});
