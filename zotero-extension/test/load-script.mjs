/**
 * Load one of the shipped classic scripts (src/*.js) inside a fresh
 * `node:vm` context, exactly the way Zotero's
 * `Services.scriptloader.loadSubScriptWithOptions` would: as a classic
 * script whose top-level `this` is the target object.
 *
 * One source format therefore serves both runtimes:
 *   - Zotero: subscript loaded with `target: ctx`
 *   - Node:   `vm.runInContext` with a contextified plain object
 *
 * `protocol.js` is loaded first by default so the other three modules can
 * read their constants from `DSHZotero.protocol`, mirroring bootstrap.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as nodeSetTimeout, clearTimeout as nodeClearTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

/**
 * Build a contextified object usable as a subscript target.
 * Provides the handful of host globals the modules expect, plus any
 * test-specific overrides (e.g. a fake clock).
 *
 * @param {Record<string, unknown>} [globals] - values injected into the context.
 * @returns {Record<string, any>} the contextified sandbox.
 */
export function createScriptContext(globals = {}) {
  const ctx = {
    console,
    setTimeout: nodeSetTimeout,
    clearTimeout: nodeClearTimeout,
    AbortController: globalThis.AbortController,
    URL: globalThis.URL,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    ...globals,
  };
  vm.createContext(ctx);
  return ctx;
}

/**
 * Execute `src/<relPath>` in an existing context.
 * @param {Record<string, any>} ctx - contextified sandbox.
 * @param {string} relPath - path relative to `src/`.
 * @returns {void}
 */
export function runScriptInContext(ctx, relPath) {
  const file = path.join(srcDir, relPath);
  const source = fs.readFileSync(file, 'utf8');
  vm.runInContext(source, ctx, { filename: relPath });
}

/**
 * Load a shipped module in a brand-new context.
 *
 * @param {string} relPath - module filename under `src/`.
 * @param {object} [options]
 * @param {boolean} [options.protocol=true] - preload `src/protocol.js` first.
 * @param {Record<string, unknown>} [options.globals] - extra context globals.
 * @returns {{ ns: Record<string, any>, ctx: Record<string, any> }} namespace + sandbox.
 */
export function loadScriptContext(relPath, { protocol = true, globals = {} } = {}) {
  const ctx = createScriptContext(globals);
  if (protocol && relPath !== 'protocol.js') {
    runScriptInContext(ctx, 'protocol.js');
  }
  runScriptInContext(ctx, relPath);
  const ns = ctx.DSHZotero;
  if (!ns) {
    throw new Error(`${relPath} did not attach a DSHZotero namespace to its subscript target`);
  }
  return { ns, ctx };
}

/**
 * Convenience wrapper returning only the `DSHZotero` namespace.
 * @param {string} relPath - module filename under `src/`.
 * @param {object} [options] - see {@link loadScriptContext}.
 * @returns {Record<string, any>} the shared namespace object.
 */
export function loadScript(relPath, options) {
  return loadScriptContext(relPath, options).ns;
}
