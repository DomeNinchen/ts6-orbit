// Secrets of a virtual server ({{secret.name}}) in bot flows: where a flow may name one and
// which ones it names. A secret is only ever sent out, never shown, so it may stand only in the
// fields of an HTTP Request or Webhook node that leave the manager: the address, the headers
// and the body. Anywhere else (a message, a channel name, a log line, a variable) it is refused.

import type { UserAvatarRef } from '../types/auth.js';
import { byCodeUnit } from './compare.js';

/** A secret's name: letters, digits, _ and -, like a global variable. */
export const SECRET_NAME_PATTERN = /^[\w-]{1,100}$/;

/** `{{secret.name}}` with a valid name, spaces inside the braces allowed. */
export const SECRET_REF_PATTERN = /\{\{\s*secret\.([\w-]{1,100})\s*\}\}/g;

/** Anything that looks like a secret reference, also a broken one (`{{secret.}}`, `{{ secret.a|upper }}`). */
const SECRET_REF_LOOSE = /\{\{\s*secret\./i;

/** The node types (editor and engine form) whose address, headers and body may name a secret. */
const SENDING_TYPES: ReadonlySet<string> = new Set(['action_httpRequest', 'action_webhook', 'httpRequest', 'webhook']);

/** A secret as the Secrets card lists it; the value is never part of it. */
export interface BotSecretInfo {
  id: number;
  name: string;
  /** Hosts the value may be sent to; a host also covers its subdomains. */
  allowedHosts: string[];
  description: string | null;
  updatedAt: string;
  updatedBy: string | null;
  userAvatar?: UserAvatarRef;
  /** The value cannot be decrypted with the current key (a restored database): it has to be set again. */
  unreadable: boolean;
  usedBy: Array<{ id: number; name: string }>;
}

export interface FlowSecretUsage {
  /** Every secret the flow names in an allowed field, sorted, once each. */
  names: string[];
  /** Where a secret reference stands where it may not (or is not a valid reference). */
  forbidden: Array<{ node: string; field: string }>;
}

/** The secret names in one text, in order of appearance, repeats included. */
export function secretRefs(text: string): string[] {
  return [...text.matchAll(SECRET_REF_PATTERN)].map((m) => m[1]);
}

/** True when the text names a secret, validly or not. */
export function mentionsSecret(text: string): boolean {
  return SECRET_REF_LOOSE.test(text);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Every string inside a value with its path, at any depth; object keys count as text too (path ends in " (name)"). */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') { yield [path, value]; return; }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) yield* strings(value[i], `${path}.${i}`); return; }
  if (!isRecord(value)) return;
  for (const [k, v] of Object.entries(value)) {
    const p = path ? `${path}.${k}` : k;
    yield [`${p} (name)`, k];
    yield* strings(v, p);
  }
}

/**
 * The secrets a flow names (editor or engine format) and every place one is named where it may
 * not be: allowed are only `url`, `body` and the header values of HTTP Request and Webhook nodes.
 */
export function flowSecretUsage(flowData: unknown): FlowSecretUsage {
  const names = new Set<string>();
  const forbidden: FlowSecretUsage['forbidden'] = [];
  const nodes = isRecord(flowData) && Array.isArray(flowData.nodes) ? flowData.nodes : [];
  for (const node of nodes) {
    if (!isRecord(node)) continue;
    const id = String(node.id ?? '');
    const settings = isRecord(node.config) ? node.config : isRecord(node.data) ? node.data : {};
    const sending = SENDING_TYPES.has(String(node.type ?? '')) || SENDING_TYPES.has(String(settings.actionType ?? ''));
    const allowed = (field: string) => sending && (field === 'url' || field === 'body' || field === 'headersRaw' || /^headers\.[^.]+$/.test(field));
    for (const [path, text] of strings(node, '')) {
      if (!mentionsSecret(text)) continue;
      const fromSettings = /^(config|data)\./.test(path);
      const field = path.replace(/^(config|data)\./, '');
      // Something that looks like a reference but is none (a filter, an empty name) is refused even in an allowed field.
      if (fromSettings && allowed(field) && !mentionsSecret(text.replace(SECRET_REF_PATTERN, ''))) {
        for (const n of secretRefs(text)) names.add(n);
      } else {
        forbidden.push({ node: id, field });
      }
    }
  }
  return { names: [...names].sort(byCodeUnit), forbidden };
}

/** A copy of the flow with each `{{secret.from}}` renamed by the map (an import's assignment); unmapped names stay. */
export function renameFlowSecrets<T>(flowData: T, map: Readonly<Record<string, string>>): T {
  const rename = (v: unknown): unknown => {
    if (typeof v === 'string') return v.replace(SECRET_REF_PATTERN, (ref, name: string) => (map[name] ? `{{secret.${map[name]}}}` : ref));
    if (Array.isArray(v)) return v.map(rename);
    if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rename(x)]));
    return v;
  };
  return rename(flowData) as T;
}

/** The host of an allowed-hosts entry, lower case ("https://", a path and a port are cut off), or null when it is none. */
export function normalizeSecretHost(entry: string): string | null {
  const h = entry.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/:?#].*$/, '').replace(/\.$/, '');
  return /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(h) ? h : null;
}

/** The address's host is one of the allowed hosts or a subdomain of one. */
export function secretHostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return allowed.some((a) => h === a || h.endsWith(`.${a}`));
}
