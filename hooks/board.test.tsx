import { expect, mock, test } from 'claude-code/testing'

import { isOpenPage, pageSig, startOfDay, stateOf } from './board'
import { findHeavy, refusal } from './heavy'

const PANE = {
  plugin: 'session-board',
  component: 'Pane',
  requestId: 'session-board',
  props: {
    title: 'Sessions',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const NOW = Date.now()
const H = 3_600_000
const sess = (id: string, over: Record<string, unknown>) => ({
  id, cli: `cli-${id}`, title: id, cwd: 'C:\\x', project: 'webapp', archived: false, created: NOW - 9 * H, last: NOW - H,
  appStatus: null, detail: '', needs: '', parent: null, branch: '', transcript: 'C:\\t.jsonl',
  files: [], fileCount: 0, commits: [], media: [], artifacts: [], ...over,
})
const INDEX = {
  sessions: [
    sess('Parser rewrite', {
      appStatus: 'blocked', needs: 'OK to merge', files: ['C:\\r\\a.py'], fileCount: 1,
      media: [{ p: 'C:\\out\\demo_walkthrough.mov', k: 'movie', t: NOW - 2 * H }],
      questions: [{
        p: 'C:\\out\\questions.html', t: NOW - H, title: 'Parser: open questions', qs: [
          { q: 'Q1', to: 'me', title: 'Q1. Keep the old API?', notes: true, opts: [
            { label: 'A. Yes, for one release', value: 'Keep it one release, then remove', rec: true },
            { label: 'B. No', value: 'Remove it now', rec: false },
          ] },
          { q: 'Q2', to: 'parser-tests', title: 'Q2. Fuzz the tokenizer?', notes: true, opts: [
            { label: 'A. Yes', value: 'Fuzz it', rec: false },
          ] },
        ],
      }],
    }),
    sess('Parser edge cases', { appStatus: 'blocked', last: NOW - 3 * 24 * H, parent: 'Parser rewrite' }),
    sess('Docs audit', { project: 'api', files: ['C:\\r\\a.py'], fileCount: 1 }),
    sess('Old probe', { last: NOW - 40 * 24 * H }),
    sess('Archived exporter', {
      archived: true, files: ['C:\\b\\csvExporter.ts'], fileCount: 1, commits: ['a1b2c3d'],
      artifacts: [{ url: 'https://claude.ai/artifact/x', title: 'Export report', t: NOW - 5 * H }],
    }),
  ],
  scanned: 4, cached: 0, missing: 0, ms: 5,
}

const ran: string[][] = []
const sent: { session_id: string; message: string }[] = []
let opened = 0
let placed = true // what the surface answers to ui.open: false = nothing drew the pane
let surfaces: string[] = ['desktop'] // what draws this session: none = nobody is looking at it
let quickRows: Record<string, unknown>[] = [] // what the 20-second check finds in the app's records
let draws = 0 // a drawing reads the trail once: how often the board was drawn
const archived: string[] = [] // sessions the app was asked to archive
// what the indexer says of the Here session's working copy (empty: not a repo)
const asked = new Set<string>() // every file the mod tried to read
let jobsStatus: Record<string, unknown> | null = null // what scripts/jobs.py says of the machine and its queue
const GIT = { branch: 'main', ahead: 1, behind: 0, plus: 1234, minus: 56, files: 7 }
let gitState: Record<string, unknown> = GIT
let closed = 0
// what the app reports of the board's pane: none, or one it keeps open but hidden
let panes: { id: string; title: string; isShown: boolean; isFocused: boolean; isPlaced: boolean }[] = []
const logged: string[] = []
const searched: string[] = []
const started: { title: string; prompt: string }[] = []
const toasts: string[] = []

// files the board writes (its snapshot), shared by every "session" of a test
const disk: Record<string, { text: string; mtimeMs: number }> = {}

// `ownClock` false: the test brings mock.clock (to move time by hand) instead of these stand-ins
function engine(on: any, store: Record<string, unknown> = {}, self = 'cli-elsewhere', ownClock = true) {
  on('session.id', () => ({ value: self }))
  on('session.surfaces', () => ({ value: surfaces }))
  on('ui.log', (_: unknown, e: any) => {
    logged.push(String(e.text ?? JSON.stringify(e)))
    return { value: undefined }
  })
  on('fs.write', (_: unknown, e: any) => {
    disk[e.path] = { text: e.text, mtimeMs: Date.now() }
    return { value: undefined }
  })
  on('fs.read', (_: unknown, e: any) => {
    asked.add(e.path)
    if (!disk[e.path]) throw new Error('ENOENT')
    return { value: disk[e.path].text }
  })
  on('fs.stat', (_: unknown, e: any) => {
    if (!disk[e.path]) throw new Error('ENOENT')
    return { value: { kind: 'file', size: disk[e.path].text.length, mtimeMs: disk[e.path].mtimeMs, isLink: false } }
  })
  on('ui.close', () => {
    closed += 1
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: panes }))
  on('command.register', () => ({ value: { command: 'board' } }))
  on('ui.open', () => {
    opened += 1
    return { value: { isPlaced: placed } }
  })
  on('ui.toast', (_: unknown, e: any) => {
    toasts.push(String(e.text ?? e))
    return { value: undefined }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.attach', (_: unknown, e: any) => ({ clientId: e.clientId }))
  on('store.get', (_: unknown, e: any) => {
    if (e.key === 'trail') draws += 1
    return { value: store[e.key] }
  })
  on('store.set', (_: unknown, e: any) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  if (ownClock) on('clock.every', () => ({ value: undefined }))
  on('process.run', (_: unknown, e: any) => {
    ran.push([...e.argv])
    const isIndexer = String(e.argv[2] ?? '').endsWith('sessionindex.py')
    let stdout = ''
    if (String(e.argv[2] ?? '').endsWith('jobs.py')) stdout = JSON.stringify(jobsStatus ? { ...jobsStatus, at: Date.now() } : '')
    else if (isIndexer && e.argv[3] === '--search') {
      searched.push(String(e.stdin ?? e.init?.stdin))
      stdout = JSON.stringify({ hits: [{ cli: 'cli-Old probe', count: 4, snip: '…the flaky timeout came back…' }], files: 5, ms: 3 })
    } else if (isIndexer && e.argv[3] === '--git') {
      stdout = JSON.stringify(gitState)
    } else if (isIndexer && e.argv[3] === '--quick') {
      stdout = JSON.stringify({ rows: quickRows, written: {} })
    } else if (isIndexer) stdout = JSON.stringify(INDEX)
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('mcp.call', (_: unknown, e: any) => {
    if (e.tool === 'start_session') {
      started.push(e.args)
      return { value: { isError: false, content: [{ type: 'text', text: 'Started local_00000000-0000-0000-0000-000000000001' }] } }
    }
    if (e.tool === 'archive_session') {
      archived.push(e.args.session_id)
      return { value: { isError: false, content: [{ type: 'text', text: 'archived' }] } }
    }
    if (e.tool === 'send_message') {
      sent.push(e.args)
      return { value: { isError: false, content: [{ type: 'text', text: 'delivered' }] } }
    }
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify([{ sessionId: 'Docs audit', isRunning: true }]) }] } }
  })
}

async function start($: any, on: any, store?: Record<string, unknown>, self?: string, ownClock = true) {
  engine(on, store, self, ownClock)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'board' })
}

// full index runs only (not --search or --quick)
const indexRuns = () => ran.filter(a => String(a[2] ?? '').endsWith('sessionindex.py') && !String(a[3] ?? '').startsWith('--')).length

test('a session whose transcript was written in the last minute is working, without the app saying so', () => {
  const now = Date.now()
  const s = (over: Record<string, unknown>) => ({ ...sess('x', {}), touched: 0, ...over }) as any
  expect(stateOf(s({ written: now - 10_000, appStatus: 'blocked' }), {}, now)).toBe('working')
  // a minute and a half quiet: back to what the app said (here: asking)
  expect(stateOf(s({ written: now - 90_000, appStatus: 'blocked', last: now - 90_000 }), {}, now)).toBe('need')
})

test('needs you = touched by you today and not closed, or asking since a day; untouched activity today is Today', () => {
  // a Wednesday afternoon
  const now = new Date(2026, 9, 21, 15).getTime()
  const today = startOfDay(now)
  const s = (over: Record<string, unknown>) => ({ ...sess('x', {}), touched: 0, ...over }) as any
  // you looked at it this morning, it finished days ago: on your plate
  expect(stateOf(s({ touched: today + 3600_000, last: now - 3 * 24 * H }), {}, now)).toBe('need')
  // ...unless you closed it
  expect(stateOf(s({ touched: today + 3600_000 }), { x: { mark: 'done', at: 1 } }, now)).toBe('done')
  // touched yesterday, quiet since: not today's
  expect(stateOf(s({ touched: today - H, last: today - H }), {}, now)).toBe('week')
  // moved today on its own (a subsession finishing), never touched: Today
  expect(stateOf(s({ last: today + 2 * 3600_000 }), {}, now)).toBe('today')
  // asked for you two days ago: still waiting
  expect(stateOf(s({ appStatus: 'blocked', last: now - 2 * 24 * H }), {}, now)).toBe('waiting')
})

// the real board's size; the TIMING line in the test output is the measure to compare against
const SIZE = 660
test('timing at a real size: 660 sessions, first draw, a search keystroke, unfolding a section', async ($, on) => {
  const saved = INDEX.sessions
  const words = ['parser', 'export', 'cache', 'render', 'docs', 'audit', 'probe', 'fold', 'rig', 'mesh', 'shot', 'ui']
  INDEX.sessions = Array.from({ length: Number(SIZE) }, (_, i) => sess(`S${i} ${words[i % 12]} ${words[(i * 7) % 12]} work`, {
    project: `proj${i % 9}`, last: NOW - i * 3 * H, touched: i % 5 === 0 ? NOW - H : 0,
    appStatus: i % 4 === 0 ? 'blocked' : 'completed', parent: i > 20 && i % 6 === 0 ? `S${i - 1} ${words[(i - 1) % 12]} ${words[((i - 1) * 7) % 12]} work` : null,
    files: Array.from({ length: 15 }, (_, k) => `C:\\repo${i % 9}\\src\\file${(i * k) % 200}.py`), fileCount: 15,
    media: Array.from({ length: 3 }, (_, k) => ({ p: `C:\\out\\m${i}_${k}.png`, k: 'image', t: NOW - k * H })),
  })) as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const times: Record<string, number> = {}
    let t0 = performance.now()
    // desktop, as the app draws it (Client cards included)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    times.firstDraw = performance.now() - t0
    t0 = performance.now()
    await ui.input({ key: 'q', text: 'pa', kind: 'change' })
    times.searchKeystroke = performance.now() - t0
    await ui.input({ key: 'q', text: '', kind: 'change' })
    t0 = performance.now()
    await ui.press({ key: 'show-parked' })
    times.unfoldSection = performance.now() - t0
    // single presses are noisy: the middle of 21 redraws
    const middle = async (keys: string[]) => {
      const ms: number[] = []
      for (let i = 0; i < 21; i += 1) {
        t0 = performance.now()
        await ui.press({ key: keys[i % keys.length] })
        ms.push(performance.now() - t0)
      }
      return ms.sort((a, b) => a - b)[10]
    }
    times.redraw = await middle(['hide-parked', 'show-parked'])
    console.log(`TIMING ${JSON.stringify(Object.fromEntries(Object.entries(times).map(([k, v]) => [k, Math.round(v)])))}`)
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
  }
})

test('a subsession that just asked is a short line under its main card, and opens directly', async ($, on) => {
  const child = INDEX.sessions[1] as any
  const saved = { last: child.last }
  child.last = Date.now() // Parser edge cases (a child of Parser rewrite) asks right now
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // its main session is listed in the same project: it is a line under it, not a line of its own
    const nested = 'sl-Parser rewrite>Parser edge cases'
    expect(await ui.find({ key: nested })).toBeDefined()
    expect(await ui.find({ key: 't-Parser edge cases' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /asks you · / })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /sub asks you/ })).toBeUndefined()
    // it needs no "Parent ›" line: it sits under its parent
    expect(await ui.find({ type: 'Text', text: /^Parser rewrite ›$/ })).toBeUndefined()
    // the line stays the same on the unfolded card; a click opens the subsession itself
    await ui.press({ key: 'u-Parser rewrite' })
    expect(await ui.find({ key: 'o-Parser rewrite' })).toBeDefined()
    expect(await ui.find({ key: nested })).toBeDefined()
    await ui.press({ key: nested })
    expect(ran.some(a => a.join(' ').endsWith('epitaxy/Parser edge cases'))).toBe(true)
    await ui.unmount()
  } finally {
    child.last = saved.last
  }
})

test('a subsession that only reported back stays under its parent, which says so', async ($, on) => {
  const child = INDEX.sessions[1] as any
  const saved = { last: child.last, appStatus: child.appStatus }
  Object.assign(child, { last: Date.now(), appStatus: 'completed' }) // finished a turn, asks nothing of you
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /reported · / })).toBeDefined()
    // not asking you: not listed on its own anywhere, a line under its main session
    expect(await ui.find({ key: 'row-Parser edge cases' })).toBeUndefined()
    expect(await ui.find({ key: 'wt-Parser edge cases' })).toBeUndefined()
    expect(await ui.find({ key: 'sl-Parser rewrite>Parser edge cases' })).toBeDefined()
    await ui.press({ key: 'u-Parser rewrite' })
    expect(await ui.find({ key: 'o-Parser rewrite' })).toBeDefined()
    await ui.unmount()
  } finally {
    Object.assign(child, saved)
  }
})

test('a session that just asked for you has a still green dot, not a pulse; only work pulses', async ($, on) => {
  const saved = INDEX.sessions[0].last
  // Parser rewrite asks right now: later than any "seen" an earlier test left (opening it counts as seen)
  INDEX.sessions[0].last = Date.now()
  for (const k of Object.keys(disk)) delete disk[k] // no older snapshot: this index is drawn
  try {
    await start($, on)
    // desktop: the pulses are SVGs
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    // only the working session pulses (Docs audit); the one that asks has a still dot
    const pulses = async () => ((await ui.findAll({ type: 'Svg' } as any)) as any[]).map(s => s?.props?.alt)
    expect(await pulses()).toEqual(['working now'])
    const dot = async () => (await ui.find({ type: 'Text', text: '●', props: { color: '#5fae6e' } } as any))?.props?.color
    expect(await dot()).toBe('#5fae6e')
    const border = async () => (await ui.find({ key: 'c-Parser rewrite' }))?.props?.borderColor
    await ui.press({ key: 'u-Parser rewrite' })
    expect(await border()).toBe('#5fae6e')
    // folded back by its title: looked at now
    await ui.press({ key: 't-Parser rewrite' })
    await ui.press({ key: 'u-Parser rewrite' })
    // looked at: the green border goes; it still asks you: the green dot stays
    expect(await border()).not.toBe('#5fae6e')
    expect(await dot()).toBe('#5fae6e')
    await ui.unmount()
  } finally {
    INDEX.sessions[0].last = saved
  }
})

test('a question page closes when answered anywhere, and opens again only for new questions', () => {
  const q = (n: string) => ({ q: n, to: 'me', title: `${n}. ?`, notes: true, opts: [] })
  const page = { p: 'C:\\r\\q.html', t: 100, title: 'Review', qs: [q('Q1'), q('Q2')] }
  // never answered: open; pasted into a chat: closed
  expect(isOpenPage(page, {})).toBe(true)
  expect(isOpenPage(page, {}, 50)).toBe(false)
  // answered, then the session rewrote the page (newer mtime) with the same questions: still closed
  const answered = { [page.p]: { at: 120, t: 100, sig: pageSig(page) } }
  expect(isOpenPage({ ...page, t: 200 }, answered)).toBe(false)
  // a question added: open again
  expect(isOpenPage({ ...page, t: 300, qs: [q('Q1'), q('Q2'), q('Q3')] }, answered)).toBe(true)
  // an answer from an older board (no signature) stays answered
  expect(isOpenPage({ ...page, t: 300 }, { [page.p]: { at: 120, t: 100 } })).toBe(false)
})

test('a session start opens the board; the first indexes, a second reads its snapshot', async ($, on) => {
  logged.length = 0
  for (const k of Object.keys(disk)) delete disk[k]
  engine(on)
  opened = 0
  const before = indexRuns()
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect([opened, ...logged]).toEqual([1])
  // the indexing runs behind the open; a drawn pane has waited it out
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(indexRuns()).toBe(before + 1)
  expect(Object.keys(disk).some(p => p.endsWith('snapshot.json'))).toBe(true)
  await ui.unmount()
})

test('the board is by project only: no order switch, and no Todos, Media or Graph tabs', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^webapp \d+ · active .* ago/ })).toBeDefined()
  for (const key of ['by-state', 'by-project', 'v-todos', 'v-media', 'v-graph', 'more-views']) {
    expect(await ui.find({ key })).toBeUndefined()
  }
  expect(await ui.find({ type: 'Text', text: /^Needs you / })).toBeUndefined()
  await ui.unmount()
})

test('under Here only your session shows, inside its main session when it is a subsession; not the rest of the family', async ($, on) => {
  const saved = INDEX.sessions
  const old = NOW - 20 * 24 * H
  INDEX.sessions = [
    sess('Top', { last: old }),
    sess('Main', { parent: 'Top' }),
    sess('You', { parent: 'Main' }),
    sess('Your child', { parent: 'You' }),
    sess('Your old child', { parent: 'You', last: old }),
    sess('Sibling', { parent: 'Main' }),
  ] as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, {}, 'cli-You')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // Here is one slim line until its ▸ unfolds it
    expect(await ui.find({ key: 't-@Main' })).toBeUndefined()
    await ui.press({ key: 'here-open' })
    expect(await ui.find({ key: 't-@Main' })).toBeDefined()
    expect(await ui.find({ key: 't-@Main>You' })).toBeDefined()
    // your own subsessions as on any card: the live one a line, the old one behind "1 more"
    expect(await ui.find({ key: 'sl-@Main>You>Your child' })).toBeDefined()
    expect(await ui.find({ key: 'km-@Main>You' })).toBeDefined()
    // no grandparent, no siblings under Here (they are in the board below)
    expect(await ui.find({ key: 't-@Top' })).toBeUndefined()
    expect(await ui.find({ key: 'sl-@Main>Sibling' })).toBeUndefined()
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('the green dot means it asks you, for two days: a finished session or an older ask stays grey', async ($, on) => {
  const saved = INDEX.sessions
  const finishedNow = { appStatus: 'completed', last: NOW - H }
  INDEX.sessions = [
    sess('Asks now', { appStatus: 'blocked', last: NOW - 47 * H }),
    sess('Page open', {
      appStatus: 'completed', last: NOW - H,
      questions: [{ p: 'C:\\out\\q.html', t: NOW - H, title: 'Open page', qs: [{ q: 'Q1', to: 'me', title: 'Q1. Which?', notes: true, opts: [] }] }],
    }),
    sess('Asked long ago', { appStatus: 'blocked', last: NOW - 49 * H }),
    sess('Just finished', finishedNow),
  ] as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // all four are listed; only the first two are green
    for (const id of ['Asks now', 'Page open', 'Asked long ago', 'Just finished']) {
      expect(await ui.find({ key: `row-${id}` })).toBeDefined()
    }
    // the lines' dots: two green; the Waiting strip on top adds its own green dot for all
    // four (two ask you, two finished and not looked at yet), so six green dots in all
    const dots = await ui.findAll({ type: 'Text', text: '●' })
    expect(dots.filter((t: any) => t.text === '●' && t.props?.color === '#5fae6e')).toHaveLength(6)
    // the strip says why each is there: it asks, its open questions, or that it finished
    const said = async (word: string) => (await ui.findAll({ type: 'Text', text: word })).filter((t: any) => t.text === word).length
    expect(await said('asks you')).toBe(1)
    expect(await said('1 question')).toBe(1)
    expect(await said('finished')).toBe(2)
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('the search is a quick switcher: a line per match, the best title match first; Enter opens it', async ($, on) => {
  const saved = INDEX.sessions
  INDEX.sessions = [
    ...Array.from({ length: 30 }, (_, i) => sess(`Old import ${i}`, { last: NOW - (i + 1) * H })),
    sess('Nuke render farm', { last: NOW - 50 * H }),
    sess('Render settings', { last: NOW - 60 * H }),
    sess('Docs', { last: NOW - H, files: ['C:\\r\\render_notes.md'], fileCount: 1 }),
  ] as any
  const clock = mock.clock(on, { now: Date.now() })
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, undefined, undefined, false)
    const tall = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 72 } } } as any)
    await tall.input({ key: 'q', text: 'import', kind: 'change' })
    await clock.advance(200)
    // lines, not cards, as many as the tall pane holds
    expect(await tall.find({ key: 'row-Old import 29' })).toBeDefined()
    expect(await tall.find({ key: 'c-Old import 0' })).toBeUndefined()
    // ranked: the title starting with it first, then a word in it, then only a file matching
    await tall.input({ key: 'q', text: 'render', kind: 'change' })
    await clock.advance(200)
    const order = (await tall.findAll({ type: 'Button' })).map((b: any) => b.key).filter((k: string) => /^t-/.test(k))
    expect(order.slice(0, 3)).toEqual(['t-Render settings', 't-Nuke render farm', 't-Docs'])
    // Enter opens the first, newest-moved or not
    ran.length = 0
    await tall.input({ key: 'q', text: 'render' })
    expect(ran.some(a => a.join(' ').endsWith('epitaxy/Render settings'))).toBe(true)
    await tall.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('what you do on the board is logged locally, one line each, for later suggestions', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  for (const k of Object.keys(disk)) delete disk[k]
  await start($, on, undefined, undefined, false)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'v-tidy' })
  await ui.press({ key: 'v-board' })
  await ui.press({ key: 't-Docs audit' })
  await clock.advance(60_000)
  const file = Object.keys(disk).find(p => /cache[\\/]usage-\d{4}-\d\d-\d\d-[\w-]+\.jsonl$/.test(p))
  expect(file).toBeDefined()
  const lines = disk[file!].text.trim().split('\n').map(l => JSON.parse(l))
  expect(lines.some(l => l.what === 'ui' && l.key === 'view' && l.to === 'tidy')).toBe(true)
  expect(lines.some(l => l.what === 'open' && l.via === 'line-title' && l.id === 'Docs audit')).toBe(true)
  // a later flush keeps what was written before
  await ui.press({ key: 'v-tidy' })
  await clock.advance(60_000)
  const again = disk[file!].text.trim().split('\n')
  expect(again.length).toBe(lines.length + 1)
  await ui.unmount()
})

test('Tidy up hides what has been quiet a month from the board, at once and undoably; search still finds it', async ($, on) => {
  const store: Record<string, unknown> = {}
  const clock = mock.clock(on, { now: Date.now() })
  for (const k of Object.keys(disk)) delete disk[k]
  archived.length = 0
  await start($, on, store, undefined, false)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'show-parked' })
  expect(await ui.find({ key: 'row-Old probe' })).toBeDefined()
  await ui.press({ key: 'v-tidy' })
  expect((await ui.find({ key: 'tidy-hide' }) as any)?.props?.label).toBe('Hide 1 from the board')
  await ui.press({ key: 'tidy-hide' })
  // no approvals asked: the app was not called; kept in the store for every session's board
  expect(archived).toEqual([])
  expect(Object.keys(store.hidden as object)).toEqual(['Old probe'])
  expect(await ui.find({ key: 'td-Old probe' })).toBeUndefined()
  await ui.press({ key: 'v-board' })
  expect(await ui.find({ key: 'row-Old probe' })).toBeUndefined()
  // search still finds it, says so, and its card brings it back
  await ui.input({ key: 'q', text: 'Old probe', kind: 'change' })
  await clock.advance(200)
  expect(await ui.find({ type: 'Text', text: 'hidden' })).toBeDefined()
  await ui.press({ key: 'u-Old probe' })
  await ui.press({ key: 'uh-Old probe' })
  expect(Object.keys(store.hidden as object)).toEqual([])
  await ui.unmount()
})

test('Tidy up hides a session with its subsessions, in one press; one that moves again comes back', async ($, on) => {
  const saved = INDEX.sessions
  const old = NOW - 40 * 24 * H
  INDEX.sessions = [
    sess('Old parent', { last: old }),
    sess('Old child', { last: old, parent: 'Old parent' }),
    sess('Old grandchild', { last: old, parent: 'Old child' }),
    sess('Recent', { last: NOW - H }),
  ] as any
  const store: Record<string, unknown> = {}
  const clock = mock.clock(on, { now: Date.now() })
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, store, undefined, false)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'v-tidy' })
    expect((await ui.find({ key: 'tidy-hide' }) as any)?.props?.label).toBe('Hide 1 from the board')
    await ui.press({ key: 'tidy-hide' })
    // the whole family went at once: nothing left to tidy, so the tab is gone too
    expect(Object.keys(store.hidden as object).sort()).toEqual(['Old child', 'Old grandchild', 'Old parent'])
    await ui.press({ key: 'v-board' })
    expect(await ui.find({ key: 'v-tidy' })).toBeUndefined()
    // the child asks you again: it is back on the board, unhidden by what it did
    quickRows = [{ id: 'Old child', last: Date.now() + 1000, appStatus: 'blocked' }]
    await clock.advance(20_000)
    expect(await ui.find({ key: 'wt-Old child' })).toBeDefined()
    await ui.unmount()
  } finally {
    quickRows = []
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('Tidy up lists what has been quiet a month and archives the ticked ones in the app, worktrees left out', async ($, on) => {
  const saved = INDEX.sessions
  const old = NOW - 40 * 24 * H
  INDEX.sessions = [
    ...saved,
    sess('Old in worktree', { last: old, cwd: 'C:\\r\\.claude\\worktrees\\x' }),
    sess('Old with busy child', { last: old }),
    sess('Busy child', { parent: 'Old with busy child' }),
  ] as any
  for (const k of Object.keys(disk)) delete disk[k]
  archived.length = 0
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // Old probe (40 days) and the worktree one; not the one whose subsession just moved
    expect((await ui.find({ key: 'v-tidy' }) as any)?.props?.label).toBe('Tidy up · 2')
    await ui.press({ key: 'v-tidy' })
    expect(await ui.find({ key: 'td-Old probe' })).toBeDefined()
    expect(await ui.find({ key: 'td-Old with busy child' })).toBeUndefined()
    // all ticked (hiding is harmless); Archive leaves the worktree one out
    expect((await ui.find({ key: 'tk-Old in worktree' }) as any)?.text).toBe('☑')
    expect((await ui.find({ key: 'tidy-archive' }) as any)?.props?.label).toBe('Archive 1 in the app')
    await ui.press({ key: 'tidy-archive' })
    expect(archived).toEqual(['Old probe'])
    // gone from the list at once
    expect(await ui.find({ key: 'td-Old probe' })).toBeUndefined()
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('a session nobody is looking at opens no pane and writes no line in its chat, until a window attaches', async ($, on) => {
  engine(on)
  const before = opened
  logged.length = 0
  surfaces = []
  try {
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    expect(opened).toBe(before)
    expect(logged).toEqual([])
    surfaces = ['desktop']
    await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
    // it opens behind the attach; a tick of the clock lets that finish
    await new Promise(done => setTimeout(done, 50))
    expect(opened).toBe(before + 1)
  } finally {
    surfaces = ['desktop']
  }
})

test('the top line is the session you are in: project, branch, its changes, its folder', async ($, on) => {
  const saved = INDEX.sessions
  INDEX.sessions = [sess('Repo work', { cwd: 'C:\\Users\\someone\\code\\projects\\webapp' })] as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, {}, 'cli-Repo work')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // the git state is read behind the first drawing
    await new Promise(done => setTimeout(done, 50))
    await ui.redraw()
    expect(await ui.find({ type: 'Text', text: /^● webapp$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '⎇ main ↑1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '+1,234 −56' })).toBeDefined()
    // the folder's last parts, not the whole path
    expect(await ui.find({ type: 'Text', text: '…\\code\\projects\\webapp' })).toBeDefined()
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('a session outside a git repo shows just its project and folder on the top line', async ($, on) => {
  const saved = INDEX.sessions
  INDEX.sessions = [sess('Loose files', { cwd: 'C:\\scratch\\notes' })] as any
  for (const k of Object.keys(disk)) delete disk[k]
  gitState = {}
  try {
    await start($, on, {}, 'cli-Loose files')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await new Promise(done => setTimeout(done, 50))
    await ui.redraw()
    expect(await ui.find({ type: 'Text', text: /^● webapp$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'C:\\scratch\\notes' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^⎇/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /no changes|^\+/ })).toBeUndefined()
    await ui.unmount()
  } finally {
    gitState = GIT
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('Waiting for you lists what asks you or finished unseen, newest first; Next opens the first not looked at', async ($, on) => {
  const store: Record<string, unknown> = {}
  mock.clock(on, { now: Date.now() })
  await start($, on, store, undefined, false)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Parser rewrite asks (an hour ago, never looked at); its subsession asked 3 days ago, unseen;
  // Docs audit is working, Old probe a month quiet: neither waits
  expect(await ui.find({ type: 'Text', text: /^Waiting for you 2$/ })).toBeDefined()
  expect(await ui.find({ key: 'wt-Parser rewrite' })).toBeDefined()
  expect(await ui.find({ key: 'wt-Parser edge cases' })).toBeDefined()
  expect(await ui.find({ key: 'wt-Docs audit' })).toBeUndefined()
  ran.length = 0
  await ui.press({ key: 'next' })
  expect(ran.some(a => a.join(' ').endsWith('epitaxy/Parser rewrite'))).toBe(true)
  // looked at now: Next moves on to the one you have not seen; Parser rewrite stays listed, it still asks
  ran.length = 0
  await ui.press({ key: 'next' })
  expect(ran.some(a => a.join(' ').endsWith('epitaxy/Parser edge cases'))).toBe(true)
  // Parser edge cases, seen now and only finished (no longer asking within two days), leaves
  expect(await ui.find({ key: 'wt-Parser rewrite' })).toBeDefined()
  expect(await ui.find({ key: 'wt-Parser edge cases' })).toBeUndefined()
  // ▾ folds the strip to its heading; Next stays
  await ui.press({ key: 'waiting-fold' })
  expect(await ui.find({ key: 'wt-Parser rewrite' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Waiting for you 1$/ })).toBeDefined()
  expect(await ui.find({ key: 'next' })).toBeDefined()
  await ui.press({ key: 'waiting-fold' })
  expect(await ui.find({ key: 'wt-Parser rewrite' })).toBeDefined()
  await ui.unmount()
})

test('pasted text is saved as an .md file and its path goes into the prompt box, not the text', async ($, on) => {
  const fills: { text: string; mode?: string }[] = []
  on('prompt.fill', (_: unknown, e: any) => {
    fills.push({ text: e.text, mode: e.mode })
    return { isFilled: true }
  })
  for (const k of Object.keys(disk)) delete disk[k]
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const log = 'C:\\build> make all\nerror: missing ``` fence\nline three'
  // the box opens from its Paste log button, so the top stays short
  expect(await ui.find({ key: 'paste-0' })).toBeUndefined()
  await ui.press({ key: 'paste-open' })
  await ui.input({ key: 'paste-0', text: log })
  await new Promise(done => setTimeout(done, 50))
  const file = Object.keys(disk).find(p => /cache[\\/]paste-\d{4}-\d\d-\d\d_\d{6}-c-build-make-all\.md$/.test(p))
  expect(file).toBeDefined()
  // kept whole, in a fence the text cannot close (it holds ```)
  expect(disk[file!].text).toContain(`~~~~text\n${log}\n~~~~`)
  // the prompt gets the path and the line count, never the text itself
  expect(fills).toHaveLength(1)
  expect(fills[0].mode).toBe('append')
  expect(fills[0].text).toContain('(3 lines)')
  expect(fills[0].text).toContain(file!.replace(/\\/g, '/'))
  expect(fills[0].text).not.toContain('make all')
  // saved: the box folds away; opened again it is empty
  expect(await ui.find({ key: 'paste-1' })).toBeUndefined()
  await ui.press({ key: 'paste-open' })
  expect(await ui.find({ key: 'paste-1' })).toBeDefined()
  await ui.unmount()
})

test('pastes older than 30 days go to the Recycle Bin, once a day for all sessions', async ($, on) => {
  const store: Record<string, unknown> = {}
  const tidyRuns = () => ran.filter(a => a[0] === 'powershell' && a.join(' ').includes("'paste-*.md'")).length
  const before = tidyRuns()
  await start($, on, store)
  await new Promise(done => setTimeout(done, 50))
  expect(tidyRuns()).toBe(before + 1)
  const cmd = ran.filter(a => a[0] === 'powershell').pop()!.join(' ')
  expect(cmd).toContain('AddDays(-30)')
  expect(cmd).toContain('SendToRecycleBin')
  // a second board the same day does not run it again
  await $.command.run({ command: 'board' })
  await new Promise(done => setTimeout(done, 50))
  expect(tidyRuns()).toBe(before + 1)
})

test('a session that started with no window opens the board when it is shown', async ($, on) => {
  engine(on)
  const before = opened
  surfaces = []
  try {
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    expect(opened).toBe(before)
    // switching to it in the app attaches nothing new; its prompt band is drawn
    surfaces = ['desktop']
    const band = await $.ui.mount(BAND)
    await new Promise(done => setTimeout(done, 50))
    expect(opened).toBe(before + 1)
    // drawn again, open now: no second open
    await band.redraw()
    await new Promise(done => setTimeout(done, 50))
    expect(opened).toBe(before + 1)
    await band.unmount()
  } finally {
    surfaces = ['desktop']
  }
})

test('the 20-second check redraws only when a record really differs', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  await start($, on, undefined, undefined, false)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const docs = INDEX.sessions.find(s => s.id === 'Docs audit')!
  // the same record as the board has: its time window overlaps the last check's
  quickRows = [{ id: docs.id, title: docs.title, last: docs.last, appStatus: docs.appStatus, detail: docs.detail, needs: docs.needs }]
  try {
    await clock.advance(20_000)
    draws = 0
    await clock.advance(20_000)
    expect(draws).toBe(0)
    // a record that did change shows
    quickRows = [{ id: docs.id, title: 'Docs audit, renamed' }]
    await clock.advance(20_000)
    expect(draws).toBeGreaterThan(0)
    expect(await ui.find({ key: 't-Docs audit' })).toBeDefined()
  } finally {
    quickRows = []
    await ui.unmount()
  }
})

test('opening a session you have already seen does not write or redraw for it', async ($, on) => {
  const store: Record<string, unknown> = {}
  await start($, on, store)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // an unseen one is marked on the way out
  await ui.press({ key: 't-Docs audit' })
  const seenAt = (store.seen as Record<string, number>)['Docs audit']
  expect(seenAt).toBeGreaterThan(0)
  // the second time there is nothing new to mark
  await ui.press({ key: 't-Docs audit' })
  expect((store.seen as Record<string, number>)['Docs audit']).toBe(seenAt)
  await ui.unmount()
})

test('a board opened right after another draws the shared snapshot and does not index', async ($, on) => {
  // disk still holds the snapshot the test above wrote, under a minute old
  engine(on)
  const before = indexRuns()
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(indexRuns()).toBe(before)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /shared refresh/ })).toBeDefined()
  await ui.unmount()
})

test('a pause in typing also searches what was said in every conversation; Enter opens its best hit', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  await start($, on, undefined, undefined, false)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  searched.length = 0
  await ui.input({ key: 'q', text: 'timeout', kind: 'change' })
  // the board waits for a pause in typing before it redraws, and a longer one before it searches what was said
  expect(await ui.find({ type: 'Text', text: /^Found for/ })).toBeUndefined()
  await clock.advance(200)
  expect(await ui.find({ type: 'Text', text: /Searching what was said/ })).toBeDefined()
  expect(searched).toEqual([])
  await clock.advance(600)
  expect(searched).toEqual(['timeout'])
  expect(await ui.find({ type: 'Text', text: /Said in conversations \(1\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /flaky timeout came back/ })).toBeDefined()
  // no title matches it: Enter opens the session where it was said
  ran.length = 0
  await ui.input({ key: 'q', text: 'timeout' })
  expect(ran.some(a => a.join(' ').endsWith('epitaxy/Old probe'))).toBe(true)
  // a hit's own line unfolds its card
  // opening it left the search: the box was drawn anew, empty (its key counts the clears)
  await ui.input({ key: 'q1', text: 'timeout', kind: 'change' })
  await clock.advance(800)
  await ui.press({ key: 'ft-Old probe' })
  expect(await ui.find({ key: 'o-ft>Old probe' })).toBeDefined()
  // emptying the box (no Enter) brings the board back at once, with no wait on a timer
  await ui.input({ key: 'q1', text: '', kind: 'change' })
  expect(await ui.find({ type: 'Text', text: /Said in conversations/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^webapp \d+ · active/ })).toBeDefined()
  // a second search after it works too, and clears again
  await ui.input({ key: 'q1', text: 'parser', kind: 'change' })
  await clock.advance(200)
  expect(await ui.find({ type: 'Text', text: /^Found for "parser"/ })).toBeDefined()
  // ✕ clears in one click: the board is back and the box drawn anew, empty
  await ui.press({ key: 'q-clear' })
  expect(await ui.find({ type: 'Text', text: /^Found for/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^webapp \d+ · active/ })).toBeDefined()
  expect(await ui.find({ key: 'q2' })).toBeDefined()
  expect(await ui.find({ key: 'q-clear' })).toBeUndefined()
  await ui.unmount()
})

test('a card that changes section glows, then fades back in three steps', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'u-Parser rewrite' })
  const before = await ui.find({ key: 'c-Parser rewrite' })
  // marked working: its state changes, the card stays open, and glows
  await ui.press({ key: 'w-Parser rewrite' })
  const after = await ui.find({ key: 'c-Parser rewrite' })
  // the brightest glow step right after the change; before it, no glow
  expect(before?.props?.borderColor).not.toBe('#e0b878')
  expect(after?.props?.borderColor).toBe('#e0b878')
  await ui.unmount()
})

test('on the Here card: no Open, and a mark shows as the active button, says so, and toggles back', async ($, on) => {
  await start($, on, {}, 'cli-Parser rewrite')
  // the terminal: Here's ▸ shows the card, its title unfolds the details
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'here-open' })
  await ui.press({ key: 't-@Parser rewrite' })
  expect(await ui.find({ key: 'o-@Parser rewrite' })).toBeUndefined()
  toasts.length = 0
  await ui.press({ key: 'd-@Parser rewrite' })
  expect(await ui.find({ key: 'd-@Parser rewrite' })).toMatchObject({ props: { label: '✓ Done', variant: 'primary' } })
  expect(toasts).toEqual(['Marked done: Parser rewrite'])
  // the same button again: back to automatic
  await ui.press({ key: 'd-@Parser rewrite' })
  expect(await ui.find({ key: 'd-@Parser rewrite' })).toMatchObject({ props: { label: 'Done', variant: 'secondary' } })
  await ui.unmount()
})

test('the watched session is on top under Here and stays in its own place too; its project comes first', async ($, on) => {
  await start($, on, {}, 'cli-Docs audit')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'here-open' })
  expect(await ui.find({ key: 't-@Docs audit' })).toBeDefined()
  // still in its own place, as a line
  expect(await ui.find({ key: 'row-Docs audit' })).toBeDefined()
  // its project (api) is first, though webapp moved as recently
  // the whole heading (name and count); its count alone is a Text of its own too
  const headings = (await ui.findAll({ type: 'Text', text: /^\S.* · active / })).map(t => t.text)
  expect(headings[0]).toMatch(/^api /)
  expect(headings[1]).toMatch(/^webapp /)
  await ui.unmount()
})

test('a watched subsession is drawn inside its main session\'s frame, as on the board', async ($, on) => {
  await start($, on, {}, 'cli-Parser edge cases')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // the slim line names the main session first
  expect(await ui.find({ type: 'Text', text: /^Parser rewrite › $/ })).toBeDefined()
  // unfolded: the main session's whole card, with your subsession as a card on its rail
  await ui.press({ key: 'here-open' })
  expect(await ui.find({ key: 't-@Parser rewrite' })).toBeDefined()
  expect(await ui.find({ key: 't-@Parser rewrite>Parser edge cases' })).toBeDefined()
  expect(await ui.find({ key: 'go-@Parser rewrite' })).toBeDefined()
  // nested, so no "Parent ›" line on the card itself
  expect(await ui.find({ key: 'up-@Parser rewrite>Parser edge cases' })).toBeUndefined()
  await ui.unmount()
})

test('‹ steps back to the session you were in before, › forward again from there', async ($, on) => {
  const saved = INDEX.sessions.map(s => (s as any).touched)
  // you were in Docs audit, before that in Old probe; now in Parser rewrite
  ;(INDEX.sessions[2] as any).touched = NOW - 2 * 60_000
  ;(INDEX.sessions[3] as any).touched = NOW - 9 * 60_000
  for (const k of Object.keys(disk)) delete disk[k]
  const store: Record<string, unknown> = {}
  try {
    await start($, on, store, 'cli-Parser rewrite')
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ key: 'trail-forward' })).toBeUndefined()
    await ui.press({ key: 'trail-back' })
    expect(ran.some(a => a.join(' ').endsWith('epitaxy/Docs audit'))).toBe(true)
    expect(store.trail).toMatchObject({ list: ['Parser rewrite', 'Docs audit', 'Old probe'], pos: 1 })
    await ui.unmount()
  } finally {
    INDEX.sessions.forEach((s, i) => { (s as any).touched = saved[i] })
    // the snapshot this test wrote carries those times: the next test indexes afresh
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('the board is a section per project, the project last edited first, a line per session', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const webapp = await ui.find({ type: 'Text', text: /^webapp \d+ · active .* ago/ })
  const api = await ui.find({ type: 'Text', text: /^api \d+ · active .* ago/ })
  expect(webapp).toBeDefined()
  expect(api).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Needs you / })).toBeUndefined()
  // each session is a line under its project: its title opens the session, ▸ unfolds its card
  expect(await ui.find({ key: 'row-Docs audit' })).toBeDefined()
  await ui.press({ key: 't-Docs audit' })
  expect(ran.some(a => a.join(' ').endsWith('epitaxy/Docs audit'))).toBe(true)
  await ui.press({ key: 'u-Docs audit' })
  expect(await ui.find({ key: 'c-Docs audit' })).toBeDefined()
  // a subsession that asks you is a short line under its main session's line, and opens directly
  expect(await ui.find({ key: 'sl-Parser rewrite>Parser edge cases' })).toBeDefined()
  // its ▾ (or its title) folds the card back into its line
  await ui.press({ key: 'f-Docs audit' })
  expect(await ui.find({ key: 'c-Docs audit' })).toBeUndefined()
  await ui.press({ key: 'u-Docs audit' })
  await ui.press({ key: 't-Docs audit' })
  expect(await ui.find({ key: 'c-Docs audit' })).toBeUndefined()
  expect(await ui.find({ key: 'u-Docs audit' })).toBeDefined()
  await ui.unmount()
})

const BAND = {
  plugin: 'session-board', component: 'AbovePrompt', requestId: 'band', surface: 'desktop',
  props: { hasSurvey: false, isWorking: false, bodyColumns: 80, view: {} },
} as any

test('the button above the prompt is always there, the board open or not', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const band = await $.ui.mount(BAND)
  expect(await band.find({ key: 'open-board' })).toBeDefined()
  await band.unmount()
})

test('a board the app only hid is closed and opened anew, so it shows again', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const band = await $.ui.mount(BAND)
  // the person "closed" it: the app keeps it open, hidden
  panes = [{ id: 'session-board', title: 'Sessions', isShown: false, isFocused: false, isPlaced: true }]
  opened = 0
  closed = 0
  await band.press({ key: 'open-board' })
  expect([closed, opened]).toEqual([1, 1])
  // shown already: just opened (focused), never closed
  panes = [{ id: 'session-board', title: 'Sessions', isShown: true, isFocused: false, isPlaced: true }]
  closed = 0
  await band.press({ key: 'open-board' })
  expect(closed).toBe(0)
  panes = []
  await band.unmount()
})

test('a mark keeps the marks another session wrote since this one loaded', async ($, on) => {
  const store: Record<string, unknown> = {}
  await start($, on, store)
  store.marks = { 'Old probe': { mark: 'done', at: 1 } } // written by another session meanwhile
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'u-Parser rewrite' })
  await ui.press({ key: 'g-Parser rewrite' })
  expect(Object.keys(store.marks as object).sort()).toEqual(['Old probe', 'Parser rewrite'])
  await ui.unmount()
})

test('the board lists each project\'s sessions as lines, quiet ones folded, archived ones not at all, on every surface', async ($, on) => {
  await start($, on)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // the old counts line is gone: no Here here, so the top says only "Sessions"
    expect(await ui.find({ type: 'Text', text: /need you ·/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^Sessions$/ })).toBeDefined()
    expect(await ui.find({ key: 'row-Parser rewrite' })).toBeDefined()
    expect(await ui.find({ key: 'row-Docs audit' })).toBeDefined()
    // the month-quiet one folds into the Parking lot; archived sessions are left off the board (search finds them)
    expect((await ui.find({ key: 'show-parked' }) as any)?.props?.label).toBe('Parking lot · 1 ▾')
    expect(await ui.find({ key: 'row-Archived exporter' })).toBeUndefined()
    await ui.unmount()
  }
})

test('marking a session good enough moves it, and the files overlap shows', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'u-Parser rewrite' })
  // details stay folded until one tab is opened
  expect(await ui.find({ type: 'Text', text: /also editing the same files/ })).toBeUndefined()
  await ui.press({ key: 'tab-Parser rewrite-related' })
  expect(await ui.find({ type: 'Text', text: /also editing the same files: Docs audit/ })).toBeDefined()
  await ui.press({ key: 'o-Parser rewrite' })
  expect(ran.some(a => a.join(' ').includes('claude://claude.ai/epitaxy/Parser rewrite'))).toBe(true)

  // good enough: the card says so, and it leaves Waiting for you
  expect(await ui.find({ key: 'wt-Parser rewrite' })).toBeDefined()
  await ui.press({ key: 'g-Parser rewrite' })
  expect(await ui.find({ key: 'g-Parser rewrite' })).toMatchObject({ props: { label: '✓ Good enough' } })
  expect(await ui.find({ key: 'wt-Parser rewrite' })).toBeUndefined()
  await ui.unmount()
})

test('search finds an archived session by a file it wrote and by its commit', async ($, on) => {
  const clock = mock.clock(on, { now: Date.now() })
  await start($, on, undefined, undefined, false)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.input({ key: 'q', text: 'csvexporter', kind: 'change' })
  await clock.advance(200)
  // the label in capitals, the query in its own case
  expect(await ui.find({ type: 'Text', text: /^Found for "csvexporter" 1(?!\d)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'archived' })).toBeDefined()
  await ui.input({ key: 'q', text: 'a1b2c3d', kind: 'change' })
  await clock.advance(200)
  expect(await ui.find({ type: 'Text', text: /^Found for "a1b2c3d" 1(?!\d)/ })).toBeDefined()
  // opening the found session leaves for it: the board you come back to has no search on
  await ui.press({ key: 't-Archived exporter' })
  expect(await ui.find({ type: 'Text', text: /^Found for/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^webapp \d+ · active/ })).toBeDefined()
  expect(await ui.find({ key: 'q-clear' })).toBeUndefined()
  await ui.unmount()
})

test('a card\'s Media tab lists what the session made, and a click opens the file', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'u-Parser rewrite' })
  await ui.press({ key: 'tab-Parser rewrite-media' })
  await ui.press({ key: 'mo-Parser rewrite-C:\\out\\demo_walkthrough.mov' })
  expect(ran.some(a => a[0] === 'explorer.exe' && a[1] === 'C:\\out\\demo_walkthrough.mov')).toBe(true)
  await ui.unmount()
})

test('subsessions are the same short lines under cards and under lines; the quiet ones fold', async ($, on) => {
  const saved = INDEX.sessions
  INDEX.sessions = [
    ...saved,
    sess('Docs spelling', { project: 'api', parent: 'Docs audit' }),
    sess('Parser old try', { last: NOW - 40 * 24 * H, parent: 'Parser rewrite' }),
    sess('Spelling old part', { project: 'api', last: NOW - 40 * 24 * H, parent: 'Docs spelling' }),
  ]
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

    // Parser edge cases is Parser rewrite's child and waits on you (blocked): a line under it
    expect(await ui.find({ key: 'sl-Parser rewrite>Parser edge cases' })).toBeDefined()
    // Docs audit's line has its subsession under it too
    expect(await ui.find({ key: 'row-Docs audit' })).toBeDefined()
    expect(await ui.find({ key: 'sl-Docs audit>Docs spelling' })).toBeDefined()
    // a month-old subsession waits until the line is unfolded
    expect(await ui.find({ key: 'sl-Parser rewrite>Parser old try' })).toBeUndefined()
    await ui.press({ key: 'u-Parser rewrite' })
    expect(await ui.find({ key: 'sl-Parser rewrite>Parser old try' })).toBeDefined()
    // unfolding a line shows its whole family, every level, as the app's sidebar does
    expect(await ui.find({ key: 'sl-Docs audit>Docs spelling>Spelling old part' })).toBeUndefined()
    await ui.press({ key: 'u-Docs audit' })
    expect(await ui.find({ key: 'sl-Docs audit>Docs spelling' })).toBeDefined()
    expect(await ui.find({ key: 'sl-Docs audit>Docs spelling>Spelling old part' })).toBeDefined()
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('a subsession you are in is marked ◉ on its line under its main session, however old', async ($, on) => {
  const child = INDEX.sessions[1] as any
  const saved = { last: child.last, appStatus: child.appStatus }
  Object.assign(child, { last: NOW - 20 * 24 * H, appStatus: 'completed' }) // quiet for weeks: no line unasked
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, {}, 'cli-Parser edge cases')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const line = await ui.find({ key: 'sb-Parser rewrite>Parser edge cases' })
    expect(line).toBeDefined()
    expect(await ui.findAll({ type: 'Text', text: ' ◉' })).toHaveLength(1)
    await ui.unmount()
  } finally {
    Object.assign(child, saved)
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('the watched session is marked and pinned under Here; elsewhere there is no Here', async ($, on) => {
  await start($, on, {}, 'cli-Parser rewrite')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^HERE$/ })).toBeDefined()
  await ui.press({ key: 'here-open' })
  expect(await ui.find({ type: 'Text', text: /◉ here/ })).toBeDefined()
  expect(await ui.find({ key: 't-@Parser rewrite' })).toBeDefined()
  await ui.unmount()
})

test('desktop: ▸ unfolds a line into its card; its title, grey line and needs line each fold it back', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // no blank layer anywhere: the desktop painted it over the answers and Open
  expect(await ui.find({ key: 'tb-Parser rewrite' })).toBeUndefined()
  for (const line of ['t', 'tm', 'tn']) {
    await ui.press({ key: 'u-Parser rewrite' })
    expect(await ui.find({ key: 'd-Parser rewrite' })).toBeDefined()
    await ui.press({ key: `${line}-Parser rewrite` })
    expect(await ui.find({ key: 'd-Parser rewrite' })).toBeUndefined()
  }
  await ui.unmount()
})

test('a board in a session it does not know shows no Here', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /◉ here/ })).toBeUndefined()
  await ui.unmount()
})

test('a review page\'s questions are listed on the card, to answer on the page; mark answered closes it', async ($, on) => {
  const store: Record<string, unknown> = {}
  await start($, on, store)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // on the card: the count in the accent, its word in the grey of the meta
  await ui.press({ key: 'u-Parser rewrite' })
  expect(await ui.find({ type: 'Text', text: /^\? 2$/ })).toBeDefined()
  // unfolding does not open the questions by itself: the tab does
  expect(await ui.find({ type: 'Text', text: /^Q1\. Keep the old API\?/ })).toBeUndefined()
  await ui.press({ key: 'tab-Parser rewrite-questions' })
  expect(await ui.find({ type: 'Text', text: /^Q1\. Keep the old API\?/ })).toBeDefined()
  // listed only: no options, notes or send on the card
  expect(await ui.find({ key: 'qo-Parser rewrite-0-Q1-1' })).toBeUndefined()
  expect(await ui.find({ key: 'qs-Parser rewrite-0' })).toBeUndefined()

  // answered on the page: marking it closes it, and it is remembered
  await ui.press({ key: 'qpm-Parser rewrite-0' })
  expect(await ui.find({ type: 'Text', text: /^\? 2$/ })).toBeUndefined()
  expect(Object.keys(store.answered as object)).toEqual(['C:\\out\\questions.html'])
  await ui.unmount()
})

test('one click opens a session; a subsession links up to its parent', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // a line's title, one press: the session opens
  ran.length = 0
  await ui.press({ key: 't-Docs audit' })
  expect(ran.some(a => a.join(' ').includes('claude://claude.ai/epitaxy/Docs audit'))).toBe(true)
  // the app takes seconds to switch: the line answers at once
  expect(await ui.find({ type: 'Text', text: /^opening…$/ })).toBeDefined()

  // the subsession's own card (reached from Related) carries its way up, and one "open ↗": its own
  await ui.press({ key: 'u-Parser rewrite' })
  await ui.press({ key: 'tab-Parser rewrite-related' })
  await ui.press({ key: 'r-Parser rewrite-Parser edge cases' })
  expect(await ui.find({ key: 'upo-Parser edge cases' })).toBeUndefined()
  ran.length = 0
  await ui.press({ key: 'go-Parser edge cases' })
  expect(ran.some(a => a.join(' ').includes('claude://claude.ai/epitaxy/Parser edge cases'))).toBe(true)
  await ui.press({ key: 'up-Parser edge cases' })
  expect(await ui.find({ type: 'Text', text: /back to the board/ })).toBeDefined()
  expect(await ui.find({ key: 't-Parser rewrite' })).toBeDefined()
  await ui.unmount()
})

test('an open card lists related sessions, and one opens on its own', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'u-Parser rewrite' })
  // Parser edge cases is its child; Docs audit wrote the same file
  await ui.press({ key: 'tab-Parser rewrite-related' })
  await ui.press({ key: 'r-Parser rewrite-Parser edge cases' })
  expect(await ui.find({ type: 'Text', text: /back to the board/ })).toBeDefined()
  // the focused card is the subsession's own
  expect(await ui.find({ key: 't-Parser edge cases' })).toBeDefined()
  await ui.unmount()
})

test('a session that finished since you last looked says unseen, until you open it', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Parser rewrite finished an hour ago and was never looked at; its subsession asks too
  // said by the border, not a word on the card
  expect(await ui.find({ type: 'Text', text: /unseen · / })).toBeUndefined()
  // unfolded, its whole card is outlined green, not only its dot
  await ui.press({ key: 'u-Parser rewrite' })
  expect((await ui.find({ key: 'c-Parser rewrite' }))?.props?.borderColor).toBe('#5fae6e')
  // folded back by its title: looked at, the green outline goes
  await ui.press({ key: 't-Parser rewrite' })
  await ui.press({ key: 'u-Parser rewrite' })
  expect((await ui.find({ key: 'c-Parser rewrite' }))?.props?.borderColor).not.toBe('#5fae6e')
  await ui.unmount()
})

test('a session started in the wrong folder moves to another project, its subsessions with it, for every board', async ($, on) => {
  const saved = INDEX.sessions
  INDEX.sessions = [
    sess('Wrong place', { project: 'webapp', last: NOW - H }),
    sess('Its child', { project: 'mobile', parent: 'Wrong place', last: NOW - H }),
    sess('Mobile work', { project: 'mobile', last: NOW - 2 * H }),
  ] as any
  const store: Record<string, unknown> = {}
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, store)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const sectionOf = async (id: string) => {
      const headings = (await ui.findAll({ type: 'Text', text: /^\S.* · active / })).map((t: any) => t.text.split(' ')[0])
      return headings
    }
    expect(await sectionOf('')).toEqual(['webapp', 'mobile'])
    await ui.press({ key: 'u-Wrong place' })
    await ui.press({ key: 'mv-Wrong place' })
    await ui.press({ key: 'mvto-Wrong place-mobile' })
    expect(store.moves).toEqual({ 'Wrong place': 'mobile' })
    // now only mobile has sessions: the moved one and its child are listed there
    expect(await sectionOf('')).toEqual(['mobile'])
    // still open where it went; folded, its line and its child under it
    expect(await ui.find({ key: 'c-Wrong place' })).toBeDefined()
    await ui.press({ key: 't-Wrong place' })
    expect(await ui.find({ key: 'row-Wrong place' })).toBeDefined()
    expect(await ui.find({ key: 'sl-Wrong place>Its child' })).toBeDefined()
    // and back again
    await ui.press({ key: 'u-Wrong place' })
    await ui.press({ key: 'mv-Wrong place' })
    await ui.press({ key: 'mvback-Wrong place' })
    expect(store.moves).toEqual({ 'Wrong place': 'webapp' })
    expect(await sectionOf('')).toEqual(['webapp', 'mobile'])
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

const HEAVY = [
  { program: 'blender', args: '(^|\\s)(-b|--background)(\\s|$)', gpu: true, cores: 8 },
  { program: 'nuke[\\d.v]*', args: '(^|\\s)-x(\\s|$)', cores: 8 },
]

test('only a listed heavy program, standing where a program stands, is a heavy job', () => {
  const isHeavy = (c: string) => findHeavy(c, HEAVY)?.part
  expect(isHeavy('blender -b scene.blend -a')).toBe('blender -b scene.blend -a')
  expect(isHeavy('cd /c/work && FOO=1 timeout 600 "C:/Program Files/Blender/blender.exe" --background a.blend'))
    .toBe('"C:/Program Files/Blender/blender.exe" --background a.blend')
  expect(isHeavy('& "C:\\Program Files\\Nuke15.1v1\\Nuke15.1.exe" -x comp.nk')).toBeDefined()
  // let through: its window, searches, texts, scripts handed over, the queue itself
  for (const c of [
    'blender scene.blend', 'grep -rn "blender -b" docs', 'echo "a; blender -b x"', 'git commit -m "run blender -b later"',
    'cat > run.sh <<\'EOF\'\nblender -b a.blend\nEOF', "$t = @'\nblender -b a.blend\n'@\nWrite-Host $t",
    'py -3 "C:/board/scripts/jobs.py" run --gpu --cores 8 -- blender -b a.blend', 'python gpu_wait.py --priority 3', 'claude plugin test .',
  ]) expect(isHeavy(c)).toBeUndefined()
  expect(findHeavy('blender -b a.blend', [])).toBeUndefined()
  // redirections and variables stay with the command
  const full = findHeavy('cd out && FOO=1 blender -b a.blend > log.txt 2>&1 | tail -5', HEAVY)!
  expect(full.part).toBe('blender -b a.blend > log.txt 2>&1')
  expect(refusal(full, 'jobs.py', '')).toContain('\nFOO=1 py -3 "jobs.py" run --gpu --cores 8 -- blender -b a.blend > log.txt 2>&1\n')
  expect(refusal(findHeavy('blender -b a.blend', HEAVY)!, 'C:/board/scripts/jobs.py', 'My "session"'))
    .toContain('py -3 "C:/board/scripts/jobs.py" run --gpu --cores 8 --session "My session" -- blender -b a.blend')
})

test('a heavy command around the queue is refused with the one to use; switched off, or anything else, it runs', async ($, on) => {
  engine(on)
  const shell: string[] = []
  on('tool.call', (_: unknown, e: any) => {
    shell.push(e.command)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  for (const k of Object.keys(disk)) delete disk[k]
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(done => setTimeout(done, 50))
  const base = [...asked].find(p => p.endsWith('jobs.config.json'))!.replace('jobs.config.json', '')
  disk[`${base}jobs.config.json`] = { text: JSON.stringify({ heavy: HEAVY }), mtimeMs: Date.now() }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(done => setTimeout(done, 50))
  const refused = await $.tool.call({ tool: 'Bash', command: 'blender -b a.blend' } as any) as any
  expect(refused.deny).toContain('run --gpu --cores 8')
  expect(refused.deny).toContain('run_in_background')
  await $.tool.call({ tool: 'Bash', command: 'git status' } as any)
  expect(shell).toEqual(['git status'])
  // switched off on the board, for every session
  disk[[...asked].find(p => p.endsWith('jobs-status.json'))!] = { text: JSON.stringify({ guard: false }), mtimeMs: Date.now() }
  await $.tool.call({ tool: 'Bash', command: 'blender -b a.blend' } as any)
  expect(shell).toEqual(['git status', 'blender -b a.blend'])
  for (const k of Object.keys(disk)) delete disk[k]
})

test('This PC shows the load and the job queue; arrows, cancel and pause go to the queue', async ($, on) => {
  const job = (id: number, over: Record<string, unknown>) => ({
    id, project: 'webapp', session: '', sid: '', name: `job ${id}`, gpu: false, cores: 4, priority: 3, state: 'waiting', why: '', code: null, since: NOW, ...over,
  })
  jobsStatus = {
    load: { cpu: 91, ram: 26.1, ramTotal: 64, gpu: 40, vram: 2, vramTotal: 8 }, cores: 24, used: 8, paused: ['api'], guard: true,
    jobs: [job(1, { state: 'running', gpu: true, cores: 8, sid: 'cli-Docs audit' }), job(2, { why: 'GPU busy', gpu: true }), job(3, {})],
    last: [], other: [{ session: 'Elsewhere', job: 'a paint', priority: 3, state: 'waiting' }],
  }
  const clock = mock.clock(on, { now: Date.now() })
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on, undefined, undefined, false)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await clock.advance(20_000)
    // the load, high ones in the accent; the queue in words
    expect((await ui.find({ type: 'Text', text: /^CPU 91%$/ }) as any)?.props?.color).toBe('#c9a26b')
    expect((await ui.find({ type: 'Text', text: /^GPU 40%$/ }) as any)?.props?.color).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: '1 running, 2 waiting · 8 of 24 threads' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /GPU · 4 thr · GPU busy/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /other GPU queue · Elsewhere/ })).toBeDefined()
    // a running one cannot be moved or cancelled; the first waiting one only down
    expect(await ui.find({ key: 'jx-1' })).toBeUndefined()
    expect(await ui.find({ key: 'jup-2' })).toBeUndefined()
    ran.length = 0
    await ui.press({ key: 'jup-3' })
    await ui.press({ key: 'jx-2' })
    await ui.press({ key: 'jp-webapp' })
    await ui.press({ key: 'jp-api' })
    await ui.press({ key: 'jobs-guard' })
    expect(ran.filter(a => a[2]?.endsWith('jobs.py')).map(a => a.slice(3).join(' '))).toEqual(['up 3', 'cancel 2', 'pause webapp', 'resume api', 'guard off'])
    // its session, by name, opens
    await ui.press({ key: 'js-1' })
    expect(ran.some(a => a.join(' ').endsWith('epitaxy/Docs audit'))).toBe(true)
    await ui.unmount()
  } finally {
    jobsStatus = null
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('a session in a session in a session shows nested, each level with its own ⌄', async ($, on) => {
  const saved = INDEX.sessions
  const old = NOW - 20 * 24 * H
  INDEX.sessions = [
    sess('Main', { last: NOW - H }),
    sess('Talks', { parent: 'Main', last: old }),
    sess('Deep and asking', { parent: 'Talks', last: NOW - H, appStatus: 'blocked' }),
    sess('Deep and quiet', { parent: 'Talks', last: old }),
  ] as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // unasked: the one deep down that asks, under its quiet parent; not its quiet sibling
    expect(await ui.find({ key: 'sl-Main>Talks' })).toBeDefined()
    expect(await ui.find({ key: 'sl-Main>Talks>Deep and asking' })).toBeDefined()
    expect(await ui.find({ key: 'sl-Main>Talks>Deep and quiet' })).toBeUndefined()
    // the middle one folds and opens by itself
    await ui.press({ key: 'kx-Main>Talks' })
    expect(await ui.find({ key: 'sl-Main>Talks>Deep and asking' })).toBeUndefined()
    await ui.press({ key: 'kx-Main>Talks' })
    expect(await ui.find({ key: 'sl-Main>Talks>Deep and asking' })).toBeDefined()
    expect(await ui.find({ key: 'sl-Main>Talks>Deep and quiet' })).toBeDefined()
    // a session with nothing under it has no ⌄
    expect(await ui.find({ key: 'kx-Main>Talks>Deep and quiet' })).toBeUndefined()
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('a session whose subsessions mostly run in another project is filed there by itself; a few side jobs do not move it', async ($, on) => {
  const saved = INDEX.sessions
  INDEX.sessions = [
    sess('Began here', { project: 'webapp', last: NOW - 3 * H }),
    ...[1, 2, 3, 4, 5].map(i => sess(`Work ${i}`, { project: 'mobile', parent: i === 1 ? 'Began here' : 'Work 1' })),
    sess('Stray', { project: 'webapp', parent: 'Began here' }),
    // a few side jobs elsewhere do not move a session
    sess('Stays', { project: 'webapp', last: NOW - 2 * H }),
    ...[1, 2, 3, 4].map(i => sess(`Side ${i}`, { project: 'mobile', parent: 'Stays' })),
  ] as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const sectionKeys = async (project: string) => {
      const found = await ui.find({ key: `s-proj-${project}` }) as any
      return found?.text ?? ''
    }
    expect(await sectionKeys('mobile')).toContain('Began here')
    expect(await sectionKeys('webapp')).not.toContain('Began here')
    // its subsession in the old project follows it, and is not listed on its own
    expect(await ui.find({ key: 'row-Stray' })).toBeUndefined()
    expect(await sectionKeys('webapp')).toContain('Stays')
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('⌄ after a title lists all its subsessions, indented a step per level, as the sidebar does', async ($, on) => {
  const saved = INDEX.sessions
  const old = NOW - 20 * 24 * H
  INDEX.sessions = [
    sess('Main', { last: NOW - H }),
    sess('Child', { parent: 'Main', last: old }),
    sess('Grandchild', { parent: 'Child', last: old }),
  ] as any
  for (const k of Object.keys(disk)) delete disk[k]
  try {
    await start($, on)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    // quiet ones wait: only the count after the title
    expect(await ui.find({ key: 'sl-Main>Child' })).toBeUndefined()
    await ui.press({ key: 'kx-Main' })
    const child = await ui.find({ key: 'sb-Main>Child' }) as any
    const grand = await ui.find({ key: 'sb-Main>Child>Grandchild' }) as any
    expect(child?.props?.marginLeft).toBe(4)
    expect(grand?.props?.marginLeft).toBe(7)
    // no tree marks
    expect(await ui.find({ type: 'Text', text: /^[├└] $/ })).toBeUndefined()
    await ui.press({ key: 'kx-Main' })
    expect(await ui.find({ key: 'sl-Main>Child' })).toBeUndefined()
    await ui.unmount()
  } finally {
    INDEX.sessions = saved
    for (const k of Object.keys(disk)) delete disk[k]
  }
})

test('a line is its title and age only; the marks are on its card, and Done folds it away', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // no ✓ ⏸ ↗ on the line itself
  for (const key of ['rd-Docs audit', 'rp-Docs audit', 'go-Docs audit']) expect(await ui.find({ key })).toBeUndefined()
  await ui.press({ key: 'u-Docs audit' })
  await ui.press({ key: 'd-Docs audit' })
  expect(await ui.find({ key: 'row-Docs audit' })).toBeUndefined()
  expect((await ui.find({ key: 'show-done' }) as any)?.props?.label).toBe('Done · 1 ▾')
  await ui.unmount()
})
