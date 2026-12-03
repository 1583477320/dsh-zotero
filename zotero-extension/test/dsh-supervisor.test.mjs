/** Unit tests for src/dsh-supervisor.js and src/private-home.js. */
import { test } from 'node:test'
import assert from 'node:assert'
import { loadScriptContext } from './load-script.mjs'

function loadSupervisor() {
  const { ns } = loadScriptContext('dsh-supervisor.js', { protocol: false })
  assert.ok(ns.supervisor, 'dsh-supervisor must publish DSHZotero.supervisor')
  return ns.supervisor
}

function loadPrivateHome() {
  const { ns } = loadScriptContext('private-home.js', { protocol: false })
  assert.ok(ns.privateHome, 'private-home must publish DSHZotero.privateHome')
  return ns.privateHome
}

// --------------------------------------------------------------------------
// parseWebUrlLine
// --------------------------------------------------------------------------
test('parseWebUrlLine extracts wsUrl/token/port from the dsh web banner', () => {
  const s = loadSupervisor()
  const info = s.parseWebUrlLine('dsh web: http://127.0.0.1:61494/?token=SrfjIntCzqVODykYzd4TJCVKOMFtrC10')
  assert.ok(info)
  assert.equal(info.port, 61494)
  assert.equal(info.token, 'SrfjIntCzqVODykYzd4TJCVKOMFtrC10')
  assert.equal(info.wsUrl, 'ws://127.0.0.1:61494/zotero/bridge')
})

test('parseWebUrlLine rejects a non-loopback host', () => {
  const s = loadSupervisor()
  assert.equal(s.parseWebUrlLine('dsh web: http://10.0.0.5:8080/?token=abc'), null)
})

test('parseWebUrlLine ignores unrelated lines', () => {
  const s = loadSupervisor()
  assert.equal(s.parseWebUrlLine('starting up...'), null)
  assert.equal(s.parseWebUrlLine('dsh web: opening the default browser'), null)
})

// --------------------------------------------------------------------------
// buildInvocation
// --------------------------------------------------------------------------
test('buildInvocation merges the parent env and sets the private DSH_HOME', () => {
  const s = loadSupervisor()
  const inv = s.buildInvocation(
    { command: 'cmd.exe', arguments: ['/c', 'dsh.cmd', '--profile', 'web'] },
    'C:/ext/.dsh-home',
    { PATH: 'C:/x', SystemRoot: 'C:/Windows' },
  )
  assert.equal(inv.command, 'cmd.exe')
  assert.equal(inv.environment.DSH_HOME, 'C:/ext/.dsh-home')
  assert.equal(inv.environment.DSH_PROFILE, 'web')
  assert.equal(inv.environment.PATH, 'C:/x', 'parent PATH is carried through')
  assert.equal(inv.environment.SystemRoot, 'C:/Windows')
  // Session cwd (shown as 当前工作目录) must be pinned inside our home, not
  // whatever directory Zotero was launched from.
  assert.equal(inv.workdir, 'C:/ext/.dsh-home\\workspace')
})

// --------------------------------------------------------------------------
// createSupervisor: stdout parsing + lifecycle
// --------------------------------------------------------------------------
function fakeSubprocess(chunks) {
  const queue = chunks.slice()
  const listeners = {}
  const calls = []
  const child = {
    pid: 4321,
    stdout: {
      async readString() { return queue.length > 0 ? queue.shift() : null },
    },
    stderr: {
      async readString() { return null },
    },
    kill() { child.killed = true; if (listeners.exit) listeners.exit({ exitCode: 0 }) },
    wait() { return new Promise((resolve) => { listeners.exit = resolve }); },
    killed: false,
  }
  return {
    child,
    calls,
    Subprocess: {
      async call(options) { calls.push(options); return child },
    },
  }
}

test('supervisor starts, parses the URL, and reports it via onUrl', async () => {
  const s = loadSupervisor()
  const fake = fakeSubprocess(['dsh web: http://127.0.0.1:51234/?token=tok123\n'])
  let reported = null
  const sup = s.createSupervisor({
    Subprocess: fake.Subprocess,
    launcher: { command: 'cmd.exe', arguments: [] },
    dshHome: 'C:/h',
    onUrl: (info) => { reported = info },
  })
  await sup.start()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(reported, 'onUrl fired')
  assert.equal(reported.port, 51234)
  assert.equal(sup.getInfo().token, 'tok123')
  assert.equal(sup.isRunning(), true)
  assert.equal(fake.calls[0].workdir, 'C:/h\\workspace',
    'the child cwd is pinned inside the private home (session 当前工作目录)')
})

test('supervisor stop() kills the child and marks not running', async () => {
  const s = loadSupervisor()
  const fake = fakeSubprocess(['dsh web: http://127.0.0.1:50001/?token=abc\n'])
  const sup = s.createSupervisor({
    Subprocess: fake.Subprocess,
    launcher: { command: 'cmd.exe', arguments: [] },
    dshHome: 'C:/h',
  })
  await sup.start()
  await sup.stop()
  assert.equal(fake.child.killed, true)
  assert.equal(sup.isRunning(), false)
  assert.equal(sup.getInfo(), null)
})

// --------------------------------------------------------------------------
// private-home seeding
// --------------------------------------------------------------------------
function memIo(seed, dirs) {
  const files = new Map(Object.entries(seed || {}))
  const dirSet = new Set(dirs || [])
  return {
    files,
    async exists(p) {
      if (dirSet.has(p)) return true
      for (const key of files.keys()) if (key.startsWith(p + '/')) return true
      return files.has(p)
    },
    async read(p) { return files.get(p) },
    async write(p, text) { files.set(p, text) },
  }
}

test('ensureHome seeds profile files, copies config, and appends the bridge row', async () => {
  const ph = loadPrivateHome()
  const io = memIo({
    'C:/desktop/.env': 'MAGPIE_GATEWAY_KEY=magpie\n',
    'C:/desktop/.credentials.yaml': 'a: b\n',
    'C:/desktop/settings.yaml': 'llm-pi-ai: {}\n',
    'C:/desktop/profiles/web/cordis.patch.yml': '- id: llm-pi-ai\n  config: {}\n',
  })
  const result = await ph.ensureHome({
    io,
    homeDir: 'C:/home',
    desktopHome: 'C:/desktop',
    bridgeName: 'dsh-zotero-bridge',
  })
  assert.equal(result.seeded, true)
  assert.equal(io.files.get('C:/home/.env'), 'MAGPIE_GATEWAY_KEY=magpie\n')
  assert.equal(io.files.get('C:/home/.credentials.yaml'), 'a: b\n')
  const pkg = io.files.get('C:/home/profiles/web/package.json')
  assert.ok(pkg.includes('dsh-zotero-bridge'))
  assert.ok(pkg.includes('@deepseek-ai/dsh-web-app'))
  const patch = io.files.get('C:/home/profiles/web/cordis.patch.yml')
  assert.ok(patch.includes('llm-pi-ai'), 'provider patch carried over')
  assert.ok(patch.includes('dsh-zotero-bridge'), 'bridge row appended')
  assert.ok(patch.includes('provider: deepseek-account'), 'model default is the DeepSeek account route')
})

test('ensureHome is idempotent when the profile and credentials already exist', async () => {
  const ph = loadPrivateHome()
  const io = memIo({
    'C:/home/profiles/web/package.json': '{}',
    'C:/home/llm-deepseek/files-v3.json': '{}',
  })
  const result = await ph.ensureHome({ io, homeDir: 'C:/home', desktopHome: 'C:/desktop' })
  assert.equal(result.seeded, false)
})

test('ensureHome re-seeds a home that lacks the DeepSeek credential store', async () => {
  const ph = loadPrivateHome()
  const copied = []
  const io = {
    files: new Map([['C:/home/profiles/web/package.json', '{}']]),
    async exists(p) { return this.files.has(p) },
    async read(p) { return this.files.get(p) },
    async write(p, text) { this.files.set(p, text) },
    async copyDir(from, to) { copied.push([from, to]) },
  }
  const result = await ph.ensureHome({ io, homeDir: 'C:/home', desktopHome: 'C:/desktop' })
  assert.equal(result.seeded, true, 'a home without llm-deepseek is seeded again')
  assert.deepEqual(copied, [['C:/desktop/llm-deepseek', 'C:/home/llm-deepseek']])
})
