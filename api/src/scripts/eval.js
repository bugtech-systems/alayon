#!/usr/bin/env node
/**
 * Taglish eval: runs each utterance as a fresh conversation through the same
 * turn engine the API uses, and reports intent accuracy, tool accuracy and
 * latency. Run it on the machine that has Ollama and your database.
 *
 *   npm run eval                                   # eval/taglish.sample.jsonl
 *   npm run eval -- --file eval/my-set.jsonl --tenant tnt_alayon --limit 50
 *   npm run eval -- --from-db 200                  # sample reviewed ai_training rows
 *
 * Each JSONL line: { "text": "...", "expected_intent": "...", "expected_tool"?: "...",
 *                    "expected_args"?: { ... } }
 * Results go to eval/results/<timestamp>.json. Write tools never run: the first
 * turn of a write intent always stops at the confirmation question.
 * Note: --from-db rows are also in RAG, so that score is optimistic. Keep a
 * hand-written set that is not in ai_training for the real baseline.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { withTenant, q, pool } from '../db.js';
import { config } from '../config.js';

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const tenant = arg('tenant', config.defaultTenantId);
const limit = Number(arg('limit', 0)) || Infinity;
const fromDb = arg('from-db', null);
const file = arg('file', 'eval/taglish.sample.jsonl');

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);
const quantile = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

async function loadCases() {
  if (fromDb) {
    const rows = await q(
      `SELECT user_text AS text, COALESCE(current_intent, intent) AS expected_intent
         FROM ai_training
        WHERE deleted_at IS NULL AND is_active AND kind IN ('example','promoted')
          AND COALESCE(current_intent, intent) IS NOT NULL
        ORDER BY random() LIMIT $1`, [Number(fromDb) || 200]);
    return rows;
  }
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
}

async function main() {
  const { runTurn } = await import('../langchain/turn.js');
  const cases = (await loadCases()).slice(0, limit);
  const out = [];
  for (const [i, c] of cases.entries()) {
    const t0 = Date.now();
    let r; let err = null;
    try {
      r = await runTurn({ channel: 'eval', contactNumber: `eval-${Date.now()}-${i}`, text: c.text, returnTrace: false });
    } catch (e) { err = e.message; }
    if (!err && r?.ok === false) err = r.error || 'turn_failed';
    if (!err && r?.trace?.recovery?.kind === 'fatal') err = 'turn_fatal';
    const ms = Date.now() - t0;
    const tools = (r?.tool_runs || []).map((t) => t.tool);
    const intent = r?.intent || null;
    const row = {
      text: c.text, expected_intent: c.expected_intent, intent,
      intent_ok: intent === c.expected_intent,
      expected_tool: c.expected_tool || null, tools,
      tool_ok: c.expected_tool ? tools.includes(c.expected_tool) : null,
      args_ok: c.expected_args ? matchArgs(r, c) : null,
      awaiting: r?.awaiting || null, confidence: r?.confidence ?? null, ms, error: err,
    };
    out.push(row);
    process.stdout.write(`${row.intent_ok ? '✓' : '✗'} ${String(ms).padStart(6)}ms  ${c.expected_intent} → ${intent}  ${c.text}\n`);
  }

  const lat = out.map((r) => r.ms);
  const withTool = out.filter((r) => r.tool_ok !== null);
  const withArgs = out.filter((r) => r.args_ok !== null);
  const summary = {
    tenant, model: config.ollama.chatModel, cases: out.length,
    intent_accuracy: pct(out.filter((r) => r.intent_ok).length, out.length),
    tool_accuracy: pct(withTool.filter((r) => r.tool_ok).length, withTool.length),
    tool_arg_accuracy: pct(withArgs.filter((r) => r.args_ok).length, withArgs.length),
    errors: out.filter((r) => r.error).length,
    latency_ms: { p50: quantile(lat, 0.5), p95: quantile(lat, 0.95), max: Math.max(0, ...lat) },
    at: new Date().toISOString(),
  };
  fs.mkdirSync('eval/results', { recursive: true });
  const dest = path.join('eval/results', `${summary.at.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(dest, JSON.stringify({ summary, results: out }, null, 2));
  console.log('\n', summary, `\nSaved ${dest}`);
}

function matchArgs(r, c) {
  const call = (r?.tool_runs || []).find((t) => t.tool === c.expected_tool)?.call?.args || {};
  return Object.entries(c.expected_args).every(([k, v]) => String(call[k]).toLowerCase() === String(v).toLowerCase());
}

try {
  await withTenant(tenant, main);
} catch (e) {
  console.error('✗', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
  const { closeRedis } = await import('../runtime/redis.js');
  await closeRedis();
  // tool modules and the model client can hold handles open
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
}
