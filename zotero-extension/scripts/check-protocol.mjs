#!/usr/bin/env node
/**
 * Protocol drift check: the host contract (`bridge-zotero/src/protocol.ts` +
 * the tool-name lists in `bridge-zotero/src/tools.ts`) versus the Zotero-side
 * mirror (`src/protocol.js`).
 *
 * The two halves are maintained by hand in different languages, so a edit on
 * one side can silently break discovery or tool dispatch. This check compares
 * the tool-name list, both port ranges, the bridge path, and the hello
 * timeout, and exits 1 on any mismatch. `scripts/build.mjs` runs it before
 * producing an XPI.
 *
 * NOTE: `protocol.ts` deliberately does not carry the tool names — those live
 * in `tools.ts` as `READ_TOOL_NAMES` / `WRITE_TOOL_NAMES`. This checker reads
 * both host files for that reason.
 *
 * Usage: node scripts/check-protocol.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, '..');
const workspaceRoot = path.resolve(extensionRoot, '..');

const HOST_PROTOCOL = path.join(workspaceRoot, 'bridge-zotero', 'src', 'protocol.ts');
const HOST_TOOLS = path.join(workspaceRoot, 'bridge-zotero', 'src', 'tools.ts');
const CLIENT_PROTOCOL = path.join(extensionRoot, 'src', 'protocol.js');

/** Read a file as UTF-8, or return undefined when it is missing. */
function tryRead(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Extract an array of integers assigned to a variable, e.g.
 * `BEACON_PORTS = [43199, 43200]` or `HELLO_TIMEOUT_MS = 5_000`.
 * @param {string} source - file text.
 * @param {string} name - variable name.
 * @returns {number[]|undefined} the numbers, or undefined when absent.
 */
function extractNumberArray(source, name) {
  if (source === undefined) return undefined;
  const match = new RegExp(`\\b${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(source);
  if (!match) return undefined;
  return [...match[1].matchAll(/\d+/g)].map((hit) => Number(hit[0]));
}

/**
 * Extract an array of quoted strings assigned to a variable. The terminator
 * (`;` or `as const`) is optional because the two dialects differ.
 * @param {string} source - file text.
 * @param {string} name - variable name.
 * @returns {string[]|undefined} the strings, or undefined when absent.
 */
function extractStringArray(source, name) {
  if (source === undefined) return undefined;
  const match = new RegExp(`\\b${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*(?:as const)?\\s*;?`).exec(source);
  if (!match) return undefined;
  return [...match[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((hit) => hit[1] ?? hit[2]);
}

/**
 * Extract a single- or double-quoted string constant, in either
 * `export const NAME = 'x'` or `var NAME = 'x'` form.
 * @param {string} source - file text.
 * @param {string} name - variable name.
 * @returns {string|undefined} the value, or undefined when absent.
 */
function extractStringConstant(source, name) {
  if (source === undefined) return undefined;
  const pattern = new RegExp(`\\b(?:export\\s+const|var)\\s+${name}\\s*=\\s*['"]([^'"]+)['"]`);
  const match = pattern.exec(source);
  return match ? match[1] : undefined;
}

/**
 * Extract a numeric constant, tolerating `_` digit separators.
 * @param {string} source - file text.
 * @param {string} name - variable name.
 * @returns {number|undefined} the value, or undefined when absent.
 */
function extractNumberConstant(source, name) {
  if (source === undefined) return undefined;
  const pattern = new RegExp(`\\b(?:export\\s+const|var)\\s+${name}\\s*=\\s*([\\d_]+)`);
  const match = pattern.exec(source);
  return match ? Number(match[1].replace(/_/g, '')) : undefined;
}

/**
 * Compare two values collected from both sides and record a problem when
 * they differ (including when either side is missing the value).
 * @param {string} label - human name for the comparison.
 * @param {*} hostValue - value from the bridge-zotero sources.
 * @param {*} clientValue - value from src/protocol.js.
 * @param {string[]} problems - accumulator.
 * @returns {void}
 */
function compare(label, hostValue, clientValue, problems) {
  if (hostValue === undefined) {
    problems.push(`${label}: missing on the host side (bridge-zotero)`);
    return;
  }
  if (clientValue === undefined) {
    problems.push(`${label}: missing on the extension side (src/protocol.js)`);
    return;
  }
  const hostJson = JSON.stringify(hostValue);
  const clientJson = JSON.stringify(clientValue);
  if (hostJson !== clientJson) {
    problems.push(`${label}: host=${hostJson} extension=${clientJson}`);
  }
}

/**
 * Run the full drift check.
 * @returns {{problems: string[], summary: {toolCount: number, beaconPorts: number[], legacyPorts: number[]}}}
 */
export function runCheck() {
  const hostProtocol = tryRead(HOST_PROTOCOL);
  const hostTools = tryRead(HOST_TOOLS);
  const clientProtocol = tryRead(CLIENT_PROTOCOL);

  const problems = [];
  if (hostProtocol === undefined) problems.push(`host protocol not found: ${HOST_PROTOCOL}`);
  if (hostTools === undefined) problems.push(`host tools not found: ${HOST_TOOLS}`);
  if (clientProtocol === undefined) problems.push(`client protocol not found: ${CLIENT_PROTOCOL}`);

  // Tool names: READ + WRITE on the host, one literal list on the client.
  const hostToolNames = [
    ...(extractStringArray(hostTools, 'READ_TOOL_NAMES') ?? []),
    ...(extractStringArray(hostTools, 'WRITE_TOOL_NAMES') ?? []),
  ];
  const clientToolNames = extractStringArray(clientProtocol, 'TOOL_NAMES');

  compare('tool names', hostToolNames, clientToolNames, problems);
  if (hostToolNames.length === 0) {
    problems.push('tool names: no names extracted from bridge-zotero/src/tools.ts');
  }
  if (clientToolNames === undefined || clientToolNames.length === 0) {
    problems.push('tool names: no names extracted from src/protocol.js');
  }

  // Port ranges, path, and timeouts.
  compare('BEACON_PORTS', extractNumberArray(hostProtocol, 'BEACON_PORTS'), extractNumberArray(clientProtocol, 'BEACON_PORTS'), problems);
  compare('LEGACY_BRIDGE_PORTS', extractNumberArray(hostProtocol, 'LEGACY_BRIDGE_PORTS'), extractNumberArray(clientProtocol, 'LEGACY_BRIDGE_PORTS'), problems);
  compare('BRIDGE_PATH', extractStringConstant(hostProtocol, 'BRIDGE_PATH'), extractStringConstant(clientProtocol, 'BRIDGE_PATH'), problems);
  compare('BRIDGE_CONFIG_PATH', extractStringConstant(hostProtocol, 'BRIDGE_CONFIG_PATH'), extractStringConstant(clientProtocol, 'BRIDGE_CONFIG_PATH'), problems);
  compare('HELLO_TIMEOUT_MS', extractNumberConstant(hostProtocol, 'HELLO_TIMEOUT_MS'), extractNumberConstant(clientProtocol, 'HELLO_TIMEOUT_MS'), problems);
  compare('PING_INTERVAL_MS', extractNumberConstant(hostProtocol, 'PING_INTERVAL_MS'), extractNumberConstant(clientProtocol, 'PING_INTERVAL_MS'), problems);
  compare('DEFAULT_ZOTERO_READ_MAX_CHARS', extractNumberConstant(hostProtocol, 'DEFAULT_ZOTERO_READ_MAX_CHARS'), extractNumberConstant(clientProtocol, 'DEFAULT_READ_MAX_CHARS'), problems);
  compare('MIN_ZOTERO_READ_MAX_CHARS', extractNumberConstant(hostProtocol, 'MIN_ZOTERO_READ_MAX_CHARS'), extractNumberConstant(clientProtocol, 'MIN_READ_MAX_CHARS'), problems);

  const beaconPorts = extractNumberArray(clientProtocol, 'BEACON_PORTS') ?? [];
  const legacyPorts = extractNumberArray(clientProtocol, 'LEGACY_BRIDGE_PORTS') ?? [];

  return {
    problems,
    summary: { toolCount: clientToolNames?.length ?? 0, beaconPorts, legacyPorts },
  };
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const { problems, summary } = runCheck();
  if (problems.length > 0) {
    console.error('protocol drift check: FAIL');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  const beaconFirst = summary.beaconPorts[0];
  const beaconLast = summary.beaconPorts[summary.beaconPorts.length - 1];
  console.log('protocol drift check: PASS');
  console.log(`  tool names: ${String(summary.toolCount)}`);
  console.log(`  beacon ports: ${String(beaconFirst)}-${String(beaconLast)} (${String(summary.beaconPorts.length)})`);
  console.log(`  legacy ports: ${summary.legacyPorts.join(', ')}`);
}
