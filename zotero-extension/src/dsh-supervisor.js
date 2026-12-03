/**
 * dsh-supervisor — spawn and own a PRIVATE dsh web instance for the Zotero
 * panel, isolated from whatever dsh the user runs on the desktop.
 *
 * The panel must never attach to the desktop dsh (that shares the user's
 * sessions, models, queue and port). Instead this module starts its own
 * `dsh --profile web --port 0 --no-open` process with a DSH_HOME that lives
 * INSIDE the extension's data directory, reads the URL+token the child prints
 * on stdout, and reports it to discovery. The child dies with Zotero.
 *
 * Classic script (no ESM): publishes `DSHZotero.supervisor`.
 *
 * Dependencies are injected (`Subprocess`, `env`, `paths`) so this file is
 * unit-testable under plain Node without Zotero globals.
 */

(function attachSupervisor(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  /**
   * Pull `http://127.0.0.1:<port>/?token=<token>` out of one stdout line.
   * The web app prints exactly `dsh web: <url>` once it is listening.
   *
   * @param {string} line - one stdout chunk/line.
   * @returns {{wsUrl: string, httpUrl: string, token: string, port: number}|null}
   */
  function parseWebUrlLine(line) {
    if (typeof line !== 'string') return null;
    var match = /(https?:\/\/[^\s"']+\/?\?token=[A-Za-z0-9_]+)/.exec(line);
    if (!match) return null;
    var httpUrl = match[1];
    var parsed;
    try {
      parsed = new URL(httpUrl);
    } catch (_error) {
      return null;
    }
    var hostname = parsed.hostname;
    if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1' && hostname !== '[::1]') {
      return null;
    }
    var port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    var token = parsed.searchParams.get('token');
    if (typeof token !== 'string' || token === '') return null;
    return {
      httpUrl: httpUrl,
      wsUrl: 'ws://127.0.0.1:' + String(port) + '/zotero/bridge',
      token: token,
      port: port,
    };
  }

  /**
   * Build the child invocation from a resolved dsh launcher.
   *
   * `dsh.cmd` on Windows already sets ELECTRON_RUN_AS_NODE and the exe/cli
   * paths, so we invoke it through cmd.exe and only add the profile flags plus
   * our private DSH_HOME. Firefox's Subprocess REPLACES the whole environment
   * with the one we pass, so the caller supplies the full parent environment
   * (`baseEnv`) to merge — dropping PATH/SystemRoot breaks dsh's native
   * modules.
   *
   * @param {object} launcher - `{ command: string, arguments: string[] }`.
   * @param {string} dshHome - absolute private home directory.
   * @param {object} [baseEnv] - the parent process environment to inherit.
   * @param {string} [tempDir] - private temp directory; keeps the child's
   *   scratch files inside our home instead of an inherited (or missing) TEMP.
   * @returns {{command: string, arguments: string[], environment: object, workdir: string}}
   */
  function buildInvocation(launcher, dshHome, baseEnv, tempDir) {
    var env = {};
    var source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i++) env[keys[i]] = source[keys[i]];
    env.DSH_HOME = dshHome;
    env.DSH_PROFILE = 'web';
    // dsh's native addon loader writes under TEMP. An inherited value points
    // outside the profile, and a missing one makes it create `undefined/temp`
    // in the working directory (observed), so the private home owns it.
    if (typeof tempDir === 'string' && tempDir !== '') {
      env.TEMP = tempDir;
      env.TMP = tempDir;
    }
    return {
      command: launcher.command,
      arguments: launcher.arguments,
      environment: env,
      // Sessions inherit the child's cwd — the panel and the host webapp both
      // display it as 当前工作目录. Without a pinned workdir that value is
      // whatever directory Zotero happened to be launched from (non-deterministic
      // on every fresh install, sometimes a protected path). Keeping it inside
      // our home gives every user the same meaningful path and keeps agent
      // writes out of real directories. bootstrap creates <home>/workspace.
      workdir: dshHome + '\\workspace',
    };
  }

  /**
   * Create the supervisor.
   *
   * @param {object} options
   * @param {Function} options.Subprocess - Firefox Subprocess module (`call`).
   * @param {object} options.launcher - `{ command, arguments }` for dsh.
   * @param {string} options.dshHome - private DSH_HOME (inside the extension).
   * @param {object} [options.environment] - parent env to merge (required on
   *   Windows: Subprocess replaces the environment, so PATH must be carried).
   * @param {string} [options.tempDir] - private TEMP/TMP for the child.
   * @param {Function} [options.onUrl] - `(info) => void` when the URL is ready.
   * @param {Function} [options.onExit] - `(code) => void` when the child dies.
   * @param {Function} [options.log] - diagnostic sink.
   * @returns {object} the supervisor.
   */
  function createSupervisor(options) {
    var opts = options || {};
    var Subprocess = opts.Subprocess;
    var launcher = opts.launcher;
    var dshHome = opts.dshHome;
    var baseEnv = opts.environment || null;
    var tempDir = typeof opts.tempDir === 'string' ? opts.tempDir : '';
    var onUrl = typeof opts.onUrl === 'function' ? opts.onUrl : function () {};
    var onExit = typeof opts.onExit === 'function' ? opts.onExit : function () {};
    var log = typeof opts.log === 'function' ? opts.log : function () {};

    var proc = null;
    var info = null;
    var stopped = false;
    var buffer = '';
    var readyWaiters = [];

    /**
     * Split stdout chunks on newlines, feed each complete line to the parser,
     * and resolve the URL exactly once.
     * @param {string} chunk - stdout text chunk.
     */
    function consume(chunk) {
      if (stopped) return;
      buffer += chunk;
      var newline = buffer.indexOf('\n');
      while (newline !== -1) {
        var line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        log('dsh-supervisor: ' + line.trim());
        if (info === null) {
          var found = parseWebUrlLine(line);
          if (found !== null) {
            info = found;
            log('dsh-supervisor: ready at ' + found.httpUrl);
            onUrl(found);
            var waiters = readyWaiters;
            readyWaiters = [];
            for (var w = 0; w < waiters.length; w++) waiters[w](found);
          }
        }
        newline = buffer.indexOf('\n');
      }
    }

    /**
     * Drain stdout until the process exits. `readString` resolves to null at
     * EOF, so this loop ends naturally when the child dies.
     */
    async function pumpStdout() {
      while (proc) {
        var chunk = await proc.stdout.readString();
        if (chunk === null || chunk === '') break;
        consume(chunk);
      }
    }

    /**
     * Start the child if it is not already running. Idempotent.
     * @returns {Promise<void>}
     */
    async function start() {
      if (stopped || proc !== null) return;
      var invocation = buildInvocation(launcher, dshHome, baseEnv, tempDir);
      log('dsh-supervisor: spawning ' + invocation.command + ' ' + invocation.arguments.join(' '));
      proc = await Subprocess.call({
        command: invocation.command,
        arguments: invocation.arguments,
        environment: invocation.environment,
        // Pinned inside our home so session cwd (shown as 当前工作目录 in the
        // panel and host webapp) never leaks Zotero's launch directory.
        workdir: invocation.workdir,
        stderr: 'pipe',
      });
      log('dsh-supervisor: child pid=' + String(proc.pid));

      // Drain stderr in the background so the pipe never fills.
      void (async function drainStderr() {
        try {
          while (proc) {
            var chunk = await proc.stderr.readString();
            if (chunk === null || chunk === '') break;
            log('dsh-supervisor[stderr]: ' + chunk.trim());
          }
        } catch (_error) { /* child gone */ }
      })();

      void pumpStdout();

      var child = proc;
      void (function watchExit() {
        child.wait().then(function (result) {
          if (proc === child) proc = null;
          log('dsh-supervisor: child exited code=' + String(result.exitCode));
          if (!stopped) onExit(result.exitCode);
        }, function () { /* wait rejected: child already reaped */ });
      })();
    }

    /**
     * Kill the child and stop supervising. Idempotent.
     * @returns {Promise<void>}
     */
    async function stop() {
      stopped = true;
      var child = proc;
      proc = null;
      info = null;
      if (child === null) return;
      try {
        child.kill();
      } catch (_error) {
        // already dead
      }
    }

    /** @returns {object|null} the parsed `{httpUrl, wsUrl, token, port}` or null. */
    function getInfo() {
      return info;
    }

    /**
     * Resolve once the child has printed its URL (or reject on timeout/stop).
     * `start()` only spawns; callers that need the token read it after this.
     * @param {number} timeoutMs - how long to wait.
     * @returns {Promise<object>} the parsed info.
     */
    function waitForReady(timeoutMs) {
      if (info !== null) return Promise.resolve(info);
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          var at = readyWaiters.indexOf(waiter);
          if (at !== -1) readyWaiters.splice(at, 1);
          reject(new Error('private dsh did not report its URL within ' + String(timeoutMs) + 'ms'));
        }, timeoutMs);
        function waiter(found) {
          clearTimeout(timer);
          resolve(found);
        }
        readyWaiters.push(waiter);
      });
    }

    /** @returns {boolean} whether the child is currently running. */
    function isRunning() {
      return proc !== null && !stopped;
    }

    return {
      start: start,
      stop: stop,
      getInfo: getInfo,
      waitForReady: waitForReady,
      isRunning: isRunning,
      parseWebUrlLine: parseWebUrlLine,
    };
  }

  ns.supervisor = {
    createSupervisor: createSupervisor,
    parseWebUrlLine: parseWebUrlLine,
    buildInvocation: buildInvocation,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
