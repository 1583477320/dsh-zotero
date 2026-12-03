/**
 * Private dsh home for the Zotero panel's own background dsh instance.
 *
 * Lives INSIDE the extension data directory (`<profile>/dsh-zotero/.dsh-home`)
 * so it travels with the plugin and never touches the user's `~/.dsh`. A
 * seeded home reuses the desktop's model configuration (.env / credentials /
 * settings + the web profile's provider patch) and adds the
 * `dsh-zotero-bridge` bundle so the private instance exposes the same 12
 * tools and the panel RPC channel.
 *
 * Pure module: filesystem access is injected (`io`) so it is unit-testable
 * under Node.
 */

(function attachPrivateHome(root) {
  'use strict';

  if (!root) return;
  var ns = (root.DSHZotero = root.DSHZotero || {});

  /** Files copied verbatim from the desktop home into the private home. */
  var COPIED_FILES = ['.env', '.credentials.yaml', 'settings.yaml'];

  /**
   * Directories copied from the desktop home. `llm-deepseek` holds the
   * DeepSeek account credential store (`files-v3.json`); without it the
   * private instance answers every `deepseek-official` request with 401.
   */
  var COPIED_DIRS = ['llm-deepseek'];

  /** The private web profile's bundle list (base + web app + the bridge). */
  var WEB_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-zotero-bridge'];

  /** The bridge row appended to the profile patch so the tool + RPC surface mounts. */
  var BRIDGE_PATCH_ROW = [
    '- insert:',
    '    - id: dsh-zotero-bridge',
    '      name: dsh-zotero-bridge',
  ].join('\n');

  /**
   * Force the private instance onto the same model route the desktop uses
   * (the magpie provider block the copied patch already declares). Appended
   * LAST so it wins over whatever default the copied web patch carried
   * (`deepseek-official` has no key inside the private home).
   */
  var DEFAULT_MODEL_ROW = [
    '- id: agent-default-model',
    '  config:',
    '    provider: magpie',
    '    model: workbuddy/deepseek-v4.1-flash',
    '    reasoningEffort: off',
  ].join('\n');

  /**
   * The static parts of a private web profile.
   * @param {string} bridgeName - package name of the bridge bundle.
   * @returns {Record<string,string>} relative path -> file contents.
   */
  function profileSeedFiles(bridgeName) {
    var bundles = WEB_BUNDLES.map(function (name) {
      return '        "' + (name === 'dsh-zotero-bridge' ? bridgeName : name) + '"';
    });
    return {
      'profiles/web/cordis.yml': [
        '# dsh profile root — empty entry list; the tree is composed as patches.',
        '[]',
        '',
      ].join('\n'),
      'profiles/web/pnpm-workspace.yaml': 'packages: []\n',
      'profiles/web/package.json': [
        '{',
        '  "name": "dsh-profile-web",',
        '  "private": true,',
        '  "dependencies": {},',
        '  "dsh": {',
        '    "profile": {',
        '      "bundles": [',
        bundles.join(',\n'),
        '      ]',
        '    }',
        '  }',
        '}',
        '',
      ].join('\n'),
    };
  }

  /**
   * Ensure the private home exists and is seeded. Idempotent: a home that
   * already has `profiles/web/package.json` is left alone.
   *
   * @param {object} options
   * @param {object} options.io - `{ exists(p), read(p), write(p, text), mkdir(p), copyDir? }`.
   * @param {string} options.homeDir - absolute private home directory.
   * @param {string} options.desktopHome - absolute desktop dsh home.
   * @param {string} options.bridgeName - bridge package name.
   * @param {Function} [options.log] - diagnostic sink.
   * @returns {Promise<{seeded: boolean}>}
   */
  async function ensureHome(options) {
    var opts = options || {};
    var io = opts.io;
    var homeDir = opts.homeDir;
    var desktopHome = opts.desktopHome;
    var bridgeName = opts.bridgeName || 'dsh-zotero-bridge';
    var log = typeof opts.log === 'function' ? opts.log : function () {};

    var seed = profileSeedFiles(bridgeName);
    var marker = homeDir + '/profiles/web/package.json';
    var credMarker = homeDir + '/' + COPIED_DIRS[0];

    // Seeded already AND the credential store arrived: nothing to do. A home
    // seeded by an older build lacks the credential dir, so it re-copies now.
    if (await io.exists(marker) && await io.exists(credMarker)) {
      log('private-home: already seeded');
      return { seeded: false };
    }

    log('private-home: seeding ' + homeDir);

    // 1. Copy the model configuration files from the desktop home.
    for (var i = 0; i < COPIED_FILES.length; i++) {
      var name = COPIED_FILES[i];
      var src = desktopHome + '/' + name;
      if (await io.exists(src)) {
        var text = await io.read(src);
        await io.write(homeDir + '/' + name, text);
      }
    }

    // 1a. Copy the DeepSeek credential store so the private instance can serve
    //     `deepseek-official` exactly like the desktop does.
    if (typeof io.copyDir === 'function') {
      for (var d = 0; d < COPIED_DIRS.length; d++) {
        await io.copyDir(desktopHome + '/' + COPIED_DIRS[d], homeDir + '/' + COPIED_DIRS[d]);
      }
    }

    // 2. Copy the desktop profile's provider patch (LLM config the user
    //    actually uses — the desktop profile, not the bare web profile), then
    //    append the bridge row and the model-default override.
    var basePatch = '';
    var desktopPatch = desktopHome + '/profiles/desktop/cordis.patch.yml';
    if (await io.exists(desktopPatch)) {
      basePatch = await io.read(desktopPatch);
    } else {
      // Fall back to the web profile patch when the desktop one is absent.
      var webPatch = desktopHome + '/profiles/web/cordis.patch.yml';
      if (await io.exists(webPatch)) basePatch = await io.read(webPatch);
    }
    var patch = basePatch.replace(/\s*$/, '') + '\n'
      + BRIDGE_PATCH_ROW + '\n'
      + DEFAULT_MODEL_ROW + '\n';
    // The copied patch may already carry one or more `agent-default-model`
    // blocks pointing at a provider with no key inside the private home
    // (`deepseek-official`). The loader keeps the FIRST block for a given id,
    // so trailing our magpie row does not win — rewrite every existing block's
    // provider/model fields in place instead.
    patch = patch.replace(
      /(- id: agent-default-model[^\n]*\n\s*config:\n)((?:\s+(?!- id:)[^\n]*\n)*)/g,
      function (whole, head, body) {
        var hasProvider = /^\s+provider:/m.test(body);
        var hasModel = /^\s+model:/m.test(body);
        var rewritten = head
          + (hasProvider
            ? body.replace(/^(\s+)provider:.*$/m, '$1provider: magpie')
            : body + '    provider: magpie\n')
          + '';
        if (!hasModel) rewritten += '    model: workbuddy/deepseek-v4.1-flash\n';
        else rewritten = rewritten.replace(/^(\s+)model:.*$/m, '$1model: workbuddy/deepseek-v4.1-flash');
        return rewritten;
      },
    );

    // 3. Write the static profile files.
    var paths = Object.keys(seed);
    for (var j = 0; j < paths.length; j++) {
      await io.write(homeDir + '/' + paths[j], seed[paths[j]]);
    }
    await io.write(homeDir + '/profiles/web/cordis.patch.yml', patch);

    log('private-home: seeded (' + paths.length + ' profile files + patch)');
    return { seeded: true };
  }

  ns.privateHome = {
    ensureHome: ensureHome,
    profileSeedFiles: profileSeedFiles,
    COPIED_FILES: COPIED_FILES,
    WEB_BUNDLES: WEB_BUNDLES,
    DEFAULT_MODEL_ROW: DEFAULT_MODEL_ROW,
  };
})(
  typeof this !== 'undefined' && this
    ? this
    : (typeof globalThis !== 'undefined' ? globalThis : undefined),
);
