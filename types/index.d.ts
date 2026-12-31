/** A movie, image or html page a session mentioned that is on disk now. */
export type Media = { p: string; k: 'movie' | 'image' | 'page' | 'file'; t: number }

/** A page the session published. */
export type Art = { url: string; title: string; t: number }

/** One question of a review page: its id (Q1), who the answer is for, the options. */
export type Question = {
  q: string
  to: string
  title: string
  /** `value` is the full answer text the page copies; `rec` marks the session's own pick */
  opts: { label: string; value: string; rec: boolean }[]
  notes: boolean
}

/** A review page a session wrote that asks questions: its path, mtime, title, questions. */
export type QPage = { p: string; t: number; title: string; qs: Question[] }

/**
 * Pages answered (from the board, or pasted into any session's chat): path ->
 * when, and the questions' signature then. A session often rewrites its page
 * after the answers (marking what was decided), so only NEW QUESTIONS ask
 * again; an entry without a signature (older boards) stays answered.
 */
export type Answered = Record<string, { at: number; t: number; sig?: string }>

/** What is picked or written on a page before it is sent, by `${page}#${q}` ('#general' for the free text). */
export type Drafts = Record<string, { pick?: string; note?: string }>

/** One session as the indexer reports it (scripts/sessionindex.py). */
export type Sess = {
  id: string
  /** the transcript's name: what `$.session.id()` answers inside that session */
  cli: string
  title: string
  cwd: string
  project: string
  archived: boolean
  created: number
  last: number
  /** when YOU last touched it (looked at it or wrote in it); 0 = never recorded */
  touched: number
  /** when you last wrote in it; looking at it does not count (missing in older indexes) */
  replied?: number
  /** when its transcript was last written: a working session keeps writing, a waiting one stops */
  written: number
  /** the app's own post-turn verdict: completed | blocked | review_ready | null */
  appStatus: string | null
  detail: string
  needs: string
  parent: string | null
  branch: string
  transcript: string
  files: string[]
  fileCount: number
  commits: string[]
  media: Media[]
  artifacts: Art[]
  questions: QPage[]
  /** review pages the person answered in this session's chat ("Answers from <title>:"), by page title */
  answers: { title: string; at: number }[]
  /** filled from the app's live session list; false when that list was unreachable */
  running: boolean
  /** taken off the board by Tidy up (the board then counts it as archived; the app does not) */
  hidden?: boolean
  /** the folder's own project, when you moved the session to another one on the board */
  movedFrom?: string
}

export type Index = {
  sessions: Sess[]
  /** epoch ms of the last successful index */
  at: number
  /** what the last refresh said: counts, or why it failed */
  note: string
  isLoading: boolean
}

/** What of the index sits in shared state: everything but the sessions, plus a version that redraws. */
export type IndexMeta = Omit<Index, 'sessions'> & { version: number }

/** A state the person set by hand; it wins over the automatic one. */
export type Mark = 'working' | 'good' | 'done' | 'parked'

export type Marks = Record<string, { mark: Mark; at: number }>

/**
 * A todo (a quick note) on a session, or in the Inbox when it has none yet.
 * `sent` says where it went, if anywhere; `session` is the session a todo
 * from the Inbox started.
 */
export type Note = {
  id: string
  text: string
  at: number
  sent?: 'prompt' | 'subsession' | 'session'
  done?: boolean
  labels?: string[]
  /** due day, `YYYY-MM-DD` */
  due?: string
  session?: string
}

/** Todos by session id; the Inbox's are under INBOX. */
export type Notes = Record<string, Note[]>

export type Ui = {
  query: string
  /** how often the search box was cleared by its ✕: its key, so the app draws a fresh empty box */
  cleared?: number
  /** project filter; '' = all */
  project: string
  /** the card shown open, '' = none */
  open: string
  /** per section, how many cards are shown */
  limits: Record<string, number>
  /** sections shown expanded beyond the default */
  shown: Record<string, boolean>
  /**
   * board = the sections; todos = every todo by due day; media = everything
   * made, newest first; focus = one session and its relatives; graph = the
   * recent sessions as dots, related ones close together; tidy = what could be
   * archived, to tick and archive in one go
   */
  view: 'board' | 'todos' | 'media' | 'focus' | 'graph' | 'tidy'
  /** how often something was pasted and saved: the paste box's key, so it is drawn anew, empty */
  pasted?: number
  /** Tidy up: ticked or unticked by hand, by session id (the rest keep their default) */
  tidyPick?: Record<string, boolean>
  /** label filter of the Todos view; '' = all */
  label: string
  focus: string
  /** the board's order: by project, last edited first (the default), or by what sessions need of you */
  boardBy?: 'state' | 'project'
  /** the view a focus was opened from, so "back" returns there */
  from?: 'graph'
  /** the one detail tab open on the open card, one at a time keeps an open card short:
   *  '' = automatic (Questions while some are open), 'none' = closed by hand */
  tab: '' | 'none' | 'questions' | 'media' | 'files' | 'related' | 'notes'
}

/** A full-text search over the conversations: one hit per matching session. */
export type TextHit = { cli: string; count: number; snip: string }

export type FullText = {
  query: string
  hits: TextHit[]
  isLoading: boolean
  /** what the last search said: how many conversations it read, how long, or why it failed */
  note: string
}

/**
 * The session this board is drawn in, as the top line shows it: its working
 * copy's branch, ahead/behind, lines added/removed (new files counted), and how
 * full its context is. `cwd` says whose; empty fields when not a git repo.
 */
export type HereInfo = {
  cwd: string
  branch?: string
  ahead?: number
  behind?: number
  plus?: number
  minus?: number
  files?: number
  /** percent of the context window in use, when known */
  context?: number
}

/** One heavy job of the machine's queue (scripts/jobs.py). */
export type Job = {
  id: number
  project: string
  session: string
  /** the session it was started from, by either of its ids */
  sid: string
  name: string
  gpu: boolean
  cores: number
  priority: number
  state: 'waiting' | 'running' | 'done' | 'lost'
  /** why it still waits */
  why: string
  code: number | null
  /** epoch ms: queued, started or ended, by its state */
  since: number
}

export type JobsStatus = {
  at: number
  /** the whole machine: percent, and GB in use of the total; what could not be read is missing */
  load: { cpu?: number; ram?: number; ramTotal?: number; gpu?: number; vram?: number; vramTotal?: number }
  /** the thread budget for jobs, and how much of it running jobs declared */
  cores: number
  used: number
  /** projects that start nothing new */
  paused: string[]
  /** heavy commands outside the queue are refused */
  guard: boolean
  jobs: Job[]
  last: Job[]
  /** lines of another GPU queue this one respects */
  other: { session: string; job: string; priority: number; state: 'running' | 'waiting' }[]
}

/** Sessions that just moved or changed state, and how bright their glow still is (3 = brightest). */
export type Moved = Record<string, number>

declare module 'claude-code' {
  interface PluginState {
    'session-board': {
      index: IndexMeta; ui: Ui; marks: Marks; notes: Notes; fullText: FullText; moved: Moved
      /** the session an "open" was just pressed for, while the app switches to it; '' = none */
      opening: string
      answered: Answered
      drafts: Drafts
      seen: Record<string, number>
      hereInfo: HereInfo
      /** sessions Tidy up took off the board (the app keeps them), by id: when */
      hidden: Record<string, number>
      /** sessions you moved to another project than their folder's, by id: that project */
      moves: Record<string, string>
      /** the machine's load and its job queue, as scripts/jobs.py last said; null before that */
      jobs: JobsStatus | null
    }
  }
}
