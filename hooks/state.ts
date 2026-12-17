// What the board keeps: the shared values a drawing subscribes to, the sessions
// in this module's memory, and taking in a new index.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Answered, FullText, HereInfo, Index, IndexMeta, Marks, Moved, Sess, Ui } from '../types'
import { byRecent, chatAnswers, pageSig, stateOf } from './board'
import type { State } from './board'

export type $T = EngineInterface

export const PANE = 'session-board'
export const TITLE = 'Sessions'

// The index's small facts live in shared state (a drawing subscribes to them);
// the sessions themselves (1.2 MB at 660) stay in this module's memory. In
// state they were copied out on every drawing: measured ~200 ms per click or
// keystroke at 660 sessions, growing with the count.
// The engine reads an atom only from a const of the file that uses it, so only
// this file touches them; the others go through the functions below.
const indexAtom = atom({ plugin: 'session-board', key: 'index' } as const,
  { at: 0, note: 'not indexed yet', isLoading: false, version: 0 } as IndexMeta)
const uiAtom = atom({ plugin: 'session-board', key: 'ui' } as const,
  { query: '', project: '', open: '', limits: {}, shown: {}, view: 'board', focus: '', tab: '', label: '' } as Ui)
const marksAtom = atom({ plugin: 'session-board', key: 'marks' } as const, {} as Marks)
const fullTextAtom = atom({ plugin: 'session-board', key: 'fullText' } as const,
  { query: '', hits: [], isLoading: false, note: '' } as FullText)
const movedAtom = atom({ plugin: 'session-board', key: 'moved' } as const, {} as Moved)
const openingAtom = atom({ plugin: 'session-board', key: 'opening' } as const, '')
const answeredAtom = atom({ plugin: 'session-board', key: 'answered' } as const, {} as Answered)
// per session, when you last opened its card or the session: a newer ask pulses
const seenAtom = atom({ plugin: 'session-board', key: 'seen' } as const, {} as Record<string, number>)
// sessions Tidy up took off the board (here only; the app keeps them), by id: when
const hiddenAtom = atom({ plugin: 'session-board', key: 'hidden' } as const, {} as Record<string, number>)

export async function setHidden($: $T, next: Record<string, number>): Promise<void> {
  await update($, hiddenAtom, () => next)
}

// sessions you moved to another project than their folder's (one started in the wrong place)
const movesAtom = atom({ plugin: 'session-board', key: 'moves' } as const, {} as Record<string, string>)

export async function setMoves($: $T, next: Record<string, string>): Promise<void> {
  await update($, movesAtom, () => next)
}

// the top line: this session's branch, changes and context fill
const hereInfoAtom = atom({ plugin: 'session-board', key: 'hereInfo' } as const, { cwd: '' } as HereInfo)

/** Takes a new top line; the same numbers again write nothing (and redraw nothing). */
export async function setHereInfo($: $T, next: HereInfo): Promise<void> {
  await update($, hereInfoAtom, cur => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
}

/** Every shared value a drawing shows; reading them here subscribes the drawing to them. */
export async function readShared($: $T) {
  return {
    hereInfo: (await read($, hereInfoAtom)) ?? { cwd: '' },
    hidden: (await read($, hiddenAtom)) ?? {},
    moves: (await read($, movesAtom)) ?? {},
    ui: await read($, uiAtom),
    marks: (await read($, marksAtom)) ?? {},
    moved: (await read($, movedAtom)) ?? {},
    opening: (await read($, openingAtom)) ?? '',
    answered: (await read($, answeredAtom)) ?? {},
    seen: (await read($, seenAtom)) ?? {},
    fullText: await read($, fullTextAtom),
  }
}

export async function readSeen($: $T): Promise<Record<string, number>> {
  return (await read($, seenAtom)) ?? {}
}

export async function readQuery($: $T): Promise<string> {
  return (await read($, uiAtom)).query
}

export async function updateUi($: $T, fn: (u: Ui) => Ui): Promise<void> {
  await update($, uiAtom, u => {
    const next = fn(u)
    if (next !== u) logUiChange(u, next)
    return next
  })
}

// The usage log: what you click on the board, one JSON line each, so that later
// a session can read how the board is really used and suggest what to change.
// Local only (cache/ is gitignored). The mod's files cannot be appended to, so
// each session keeps its lines and rewrites its own day file once a minute:
// cache/usage-<day>-<session>.jsonl. Sessions never write each other's file.
const pendingUse: string[] = []

export function logUse(what: string, detail: Record<string, unknown> = {}): void {
  pendingUse.push(JSON.stringify({ t: Date.now(), what, ...detail }))
}

const UI_KEYS = ['view', 'boardBy', 'project', 'open', 'tab', 'focus', 'label'] as const

function logUiChange(a: Ui, b: Ui): void {
  for (const k of UI_KEYS) if (a[k] !== b[k]) logUse('ui', { key: k, from: a[k] ?? '', to: b[k] ?? '' })
  // what is typed is not logged letter by letter: a search is logged when it ends (Enter, an open)
  for (const k of Object.keys({ ...a.shown, ...b.shown })) {
    if (!!a.shown[k] !== !!b.shown[k]) logUse('fold', { key: k, shown: !!b.shown[k] })
  }
  for (const k of Object.keys(b.limits)) if (a.limits[k] !== b.limits[k]) logUse('more', { key: k, to: b.limits[k] })
}

export async function flushUse($: $T): Promise<void> {
  if (pendingUse.length === 0) return
  const lines = pendingUse.splice(0)
  const d = new Date()
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const who = (await $.session.id()).replace(/[^\w-]/g, '').slice(0, 8)
  const path = `${$.plugin.root}/cache/usage-${day}-${who}.jsonl`
  const old = await $.fs.read(path).catch(() => '')
  await $.fs.write(path, `${old}${lines.join('\n')}\n`)
}

export async function updateIndexMeta($: $T, fn: (m: IndexMeta) => IndexMeta): Promise<void> {
  await update($, indexAtom, m => fn(m))
}

export async function updateFullText($: $T, fn: (f: FullText) => FullText): Promise<void> {
  await update($, fullTextAtom, f => fn(f))
}

export async function updateOpening($: $T, fn: (id: string) => string): Promise<void> {
  await update($, openingAtom, o => fn(o))
}

export async function setMarks($: $T, next: Marks): Promise<void> {
  await update($, marksAtom, () => next)
}


export async function setAnswered($: $T, next: Answered): Promise<void> {
  await update($, answeredAtom, () => next)
}

export async function setSeen($: $T, next: Record<string, number>): Promise<void> {
  await update($, seenAtom, () => next)
}

/**
 * This module's own memory; a reload starts it over. An object, so the other
 * modules can write to it too.
 */
export const live = {
  sessions: [] as Sess[],
  // Only a session showing the board re-indexes on the timer: with the board
  // installed everywhere, ten open sessions must not all index every 2 minutes.
  // A reload starts it false and the next draw sets it again.
  isShown: false,
  // false once you closed the board in this session: it is not opened again unasked
  wantsBoard: true,
  // when a shown session last tried to open the board unasked (tries are spaced out)
  lastOpenTry: 0,
  // when the top line's git state was last read, and for which folder
  hereInfoAt: 0,
  hereInfoCwd: '',
  // the search field's latest text, while the board waits for a pause in typing
  typedQuery: '',
  // the last placement this board drew; a reload starts it empty (no glow then)
  lastPlace: new Map<string, string>(),
  // fresh cards you opened: they keep their place on top until you close them
  keptOnTop: new Set<string>(),
  // when the last quick check ran: the next one asks only for records changed since
  lastQuick: 0,
  // the time of the last quick check, to see who stopped working since
  lastQuickNow: 0,
}

// The engine follows `$` past an import only into a function declaration (one
// reason `$` is handed from function to function, not kept in an object).
export function background($: $T, work: Promise<unknown>): void {
  work.catch(err => $.ui.log(`session-board: ${String(err)}`, { to: 'debug' }))
}

/** The index as a drawing or a tick uses it: the shared facts plus the sessions from memory. */
export async function readIndex($: $T): Promise<Index> {
  const meta = await read($, indexAtom)
  return { ...meta, sessions: live.sessions }
}

/** Where each session sits now: its section and its rank in it, by recency. */
export function placement(sessions: Sess[], marks: Marks, now: number): Map<string, string> {
  const rank = new Map<State, number>()
  const out = new Map<string, string>()
  for (const s of [...sessions].sort(byRecent)) {
    const st = stateOf(s, marks, now)
    const r = rank.get(st) ?? 0
    rank.set(st, r + 1)
    out.set(s.id, `${st}:${r}`)
  }
  return out
}

// A card that moved or changed state glows and fades back in three steps.
// The pane cannot animate a card sliding to its new place; the glow is what
// lets the eye find where it went.
export const GLOW = ['', '#6b5d45', '#a8895c', '#e0b878']
const GLOW_STEP_MS = 700

export async function glow($: $T, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await update($, movedAtom, m => ({ ...m, ...Object.fromEntries(ids.map(id => [id, 3])) }))
  for (const step of [2, 1, 0]) {
    $.clock.after(GLOW_STEP_MS * (3 - step), () => {
      background($, update($, movedAtom, m => {
        const next = { ...m }
        for (const id of ids) {
          if (step === 0) delete next[id]
          else next[id] = step
        }
        return next
      }))
    })
  }
}

/** Takes a new index; the sessions whose section or rank changed glow (at most 12). */
export async function setIndex($: $T, sessions: Sess[], at: number, note: string, isLoading: boolean, isFull = true): Promise<void> {
  const marks = (await read($, marksAtom)) ?? {}
  const place = placement(sessions, marks, Date.now())
  const moved = live.lastPlace.size === 0 ? [] : [...place].filter(([id, p]) => live.lastPlace.get(id) !== p).map(([id]) => id)
  live.lastPlace = place
  live.sessions = sessions
  // the version bump is what redraws: the sessions themselves are not in state
  await update($, indexAtom, m => ({ at, note, isLoading, version: (m?.version ?? 0) + 1 }))
  if (moved.length <= 12) await glow($, moved)
  if (isFull) await recordChatAnswers($, sessions)
}

/**
 * A page answered by pasting its answers into a chat is recorded like one
 * answered from the board, with its questions' signature, so it stays closed
 * when its session rewrites it and opens again only for new questions.
 */
async function recordChatAnswers($: $T, sessions: Sess[]): Promise<void> {
  const chat = chatAnswers(sessions)
  const stored = ((await $.store.get('answered')) as Answered | undefined) ?? {}
  const added: Answered = {}
  for (const s of sessions) {
    for (const page of s.questions ?? []) {
      const at = chat.get(page.title)
      if (at !== undefined && !stored[page.p]) added[page.p] = { at, t: page.t, sig: pageSig(page) }
    }
  }
  if (Object.keys(added).length === 0) return
  const next = { ...stored, ...added }
  await $.store.set('answered', next)
  await update($, answeredAtom, () => next)
}

/**
 * Takes in what every session's board keeps in the store: marks, answers,
 * seen, hidden, and your board settings. Run at open and on the 2-minute tick,
 * so a change made in one session reaches the others; what did not change
 * keeps its value and redraws nothing.
 */
export async function loadStored($: $T): Promise<void> {
  const same = <V>(cur: V, next: V) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next)
  const marks = (await $.store.get('marks')) as Marks | undefined
  if (marks) await update($, marksAtom, cur => same(cur, marks))
  const answered = (await $.store.get('answered')) as Answered | undefined
  if (answered) await update($, answeredAtom, cur => same(cur, answered))
  const seen = (await $.store.get('seen')) as Record<string, number> | undefined
  if (seen) await update($, seenAtom, cur => same(cur, seen))
  const hidden = (await $.store.get('hidden')) as Record<string, number> | undefined
  if (hidden) await update($, hiddenAtom, cur => same(cur, hidden))
  const moves = (await $.store.get('moves')) as Record<string, string> | undefined
  if (moves) await update($, movesAtom, cur => same(cur, moves))
  // board settings that hold in every session (the Waiting strip folded or not)
  const prefs = (await $.store.get('prefs')) as { waitingFolded?: boolean } | undefined
  if (prefs?.waitingFolded !== undefined) {
    await update($, uiAtom, u => (!!u.shown.waitingFolded === prefs.waitingFolded
      ? u : { ...u, shown: { ...u.shown, waitingFolded: prefs.waitingFolded } }))
  }
}

/** A board setting kept for every session's board. */
export async function setPref($: $T, key: 'waitingFolded', value: boolean): Promise<void> {
  const stored = ((await $.store.get('prefs')) as Record<string, unknown> | undefined) ?? {}
  await $.store.set('prefs', { ...stored, [key]: value })
}
