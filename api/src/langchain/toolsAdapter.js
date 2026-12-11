// src/langchain/toolsAdapter.js
'use strict';

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  getTool,
  toolsCatalog,
  runTool,
  isWriteTool,
} from '../tools/index.js';
import { toolError, ToolErrorCode } from './toolLoop.js';
import { audit } from '../tools/guard.js';

const agentActor = (session) => ({ id: `agent:${session?.id || 'none'}`, role: 'agent' });

/**
 * Convert a JSON-schema-ish "requires" array into a Zod schema.
 * Slot names come from the intent slot_schema or tool.requires.
 */
function buildZodSchema(tool) {
  const shape = {};
  const requires = Array.isArray(tool?.requires) ? tool.requires : [];
  const schema = tool?.args_schema || tool?.parameters || null;

  // Prefer explicit JSON schema if provided
  if (schema?.properties) {
    for (const [key, def] of Object.entries(schema.properties)) {
      const required = (schema.required || []).includes(key);
      let field;
      switch (def.type) {
        case 'integer':
        case 'number':
          field = z.number();
          break;
        case 'boolean':
          field = z.boolean();
          break;
        case 'array':
          field = z.array(z.any());
          break;
        case 'object':
          field = z.record(z.string(), z.any());
          break;
        default:
          field = z.string();
      }
      shape[key] = required ? field : field.optional().nullable();
    }
  } else {
    // Fallback: every required slot becomes a string
    for (const name of requires) {
      shape[name] = z.string().describe(`Required slot: ${name}`);
    }
  }

  // Always allow extra passthrough args (customer_id, session hints, etc.)
  return z.object(shape).passthrough();
}

/**
 * Wrap one registry tool as a LangChain DynamicStructuredTool.
 */
export function wrapTool(toolDef, { session, provenance = null } = {}) {
  const isWrite = isWriteTool(toolDef.name);
  const description = [
    toolDef.description || `Tool: ${toolDef.name}`,
    toolDef.guidance ? `Store guidance: ${toolDef.guidance}` : null,
    toolDef.requires?.length ? `Required args: ${toolDef.requires.join(', ')}` : null,
    isWrite ? 'WRITE OPERATION — confirmation may be required.' : null,
  ]
    .filter(Boolean)
    .join(' ');

  return new DynamicStructuredTool({
    name: toolDef.name,
    description,
    schema: buildZodSchema(toolDef),
    func: async (args) => {
      const unverified = getUnverifiedArguments(args, {
        session,
        provenance,
        allowControl: !isWrite,
      });
      if (unverified.length) {
        return JSON.stringify(toolError(
          ToolErrorCode.UNVERIFIED_ARGS,
          `these values were not said by the customer or found by a tool: ${unverified.join(', ')}`,
          true,
        ));
      }

      let res;
      const t0 = Date.now();
      try {
        res = await runTool(
          toolDef.name,
          { args, session, sessionId: session?.id || null },
          { session },
        );
      } catch (e) {
        if (isWrite) await audit({ actor: agentActor(session), channel: 'agent', tool: toolDef.name, phase: 'failed', args, ok: false, error: e?.message, durationMs: Date.now() - t0 });
        return JSON.stringify(toolError(ToolErrorCode.EXCEPTION, e?.message || e, true));
      }
      if (isWrite) {
        await audit({ actor: agentActor(session), channel: 'agent', tool: toolDef.name, phase: res?.ok ? 'commit' : 'failed',
          args, ok: !!res?.ok, error: res?.ok ? null : res?.message, durationMs: Date.now() - t0 });
      }
      if (!res?.ok) {
        const msg = res?.message || (typeof res?.error === 'string' ? res.error : res?.error?.message) || 'tool failed';
        return JSON.stringify(toolError(ToolErrorCode.TOOL_FAILED, msg, false));
      }
      if (provenance) provenance.results.push(res.data ?? null);
      // LangChain expects a string return
      return JSON.stringify({
        ok: true,
        tool: toolDef.name,
        data: res.data ?? null,
        message: res.message ?? null,
      });
    },
    returnDirect: false,
  });
}

/**
 * Build the full LangChain tool list, optionally filtered to allowed names.
 */
export function buildLangChainTools({ allowedNames = null, session = null, userText = '', customerSnapshot = null } = {}) {
  const catalog = toolsCatalog();
  const provenance = {
    userText: String(userText || ''),
    customerSnapshot: customerSnapshot || {},
    results: [],
  };
  return catalog
    .filter((t) => !allowedNames || allowedNames.has(t.name))
    .map((t) => {
      const def = getTool(t.name) || t;
      return wrapTool({ ...t, ...def }, { session, provenance });
    });
}

function getUnverifiedArguments(args, { session, provenance, allowControl }) {
  const userText = String(provenance?.userText || '').trim();
  const trusted = [
    session?.slots || {},
    session?.contact_number || null,
    session?.customer_id || null,
    provenance?.customerSnapshot || {},
    ...(provenance?.results || []),
  ];
  const trustedValues = new Set();
  for (const source of trusted) collectScalars(source, trustedValues);

  return Object.entries(args || {})
    .filter(([name, value]) => {
      if (value == null || value === '') return false;
      if (allowControl && isControlArgument(name, value)) return false;
      const key = scalarKey(value);
      return !key || (!trustedValues.has(key) && !isMentionedInText(value, userText));
    })
    .map(([name]) => name);
}

function collectScalars(value, out, depth = 0) {
  if (depth > 5 || value == null) return;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const key = scalarKey(value);
    if (key) out.add(key);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectScalars(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectScalars(item, out, depth + 1);
  }
}

function scalarKey(value) {
  if (value == null || typeof value === 'object') return null;
  return String(value).trim().toLocaleLowerCase();
}

function isMentionedInText(value, userText) {
  const key = scalarKey(value);
  if (!key || !userText) return false;
  if (/^\d+(?:\.\d+)?$/.test(key)) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\D)${escaped}(?=$|\\D)`, 'i').test(userText);
  }
  return userText.toLocaleLowerCase().includes(key);
}

function isControlArgument(name, value) {
  if (['limit', 'offset'].includes(name)) {
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 && number <= 100;
  }
  return name === 'status'
    && ['all', 'pending', 'processing', 'out_for_delivery', 'completed', 'delivered', 'cancelled']
      .includes(String(value).toLowerCase());
}

export function catalogForAgent(allowedNames = null) {
  const catalog = toolsCatalog();
  return allowedNames
    ? catalog.filter((t) => allowedNames.has(t.name))
    : catalog;
}
