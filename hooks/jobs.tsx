// The machine's load and its one job queue (scripts/jobs.py) on the board: what
// runs, what waits and why, the order, pausing a project; and the refusal of a
// heavy command that goes around the queue.
import { atom, read, update } from 'claude-code'

import type { JobsStatus } from '../types'
import { projectColor, projectLabel } from './board'
import { openSession } from './actions'
import { ACCENT, BORDER, SEEN, short, WORKING } from './draw'
import type { Drawing } from './draw'
import { findHeavy, refusal } from './heavy'
import type { Heavy } from './heavy'
import { background, live, logUse } from './state'
import type { $T } from './state'

const jobsAtom = atom({ plugin: 'session-board', key: 'jobs' } as const, null as JobsStatus | null)

// this module's memory: the heavy list, read at start and with every status
const memory = { heavy: [] as Heavy[] }

export async function readJobs($: $T): Promise<JobsStatus | null> {
  return (await read($, jobsAtom)) ?? null
}

/** The machine's own list of heavy programs; none without a jobs.config.json, and nothing is refused then. */
export async function loadHeavy($: $T): Promise<void> {
  try {
    const cfg = JSON.parse(await $.fs.read(`${$.plugin.root}/jobs.config.json`)) as { heavy?: Heavy[] }
    memory.heavy = cfg.heavy ?? []
  } catch {
    memory.heavy = []
  }
}

async function savedStatus($: $T): Promise<JobsStatus | undefined> {
  try {
    return JSON.parse(await $.fs.read(`${$.plugin.root}/cache/jobs-status.json`)) as JobsStatus
  } catch {
    return undefined
  }
}

/**
 * The queue's state. A status another board wrote in the last 15 seconds is taken
 * as it is, so many open boards cost one reading. With `args` (["up", "12"]) it
 * does that first.
 */
export async function refreshJobs($: $T, args?: string[]): Promise<void> {
  if (!args) {
    if (!live.isShown) return
    await loadHeavy($)
    const saved = await savedStatus($)
    if (saved && Date.now() - saved.at < 15_000) {
      await update($, jobsAtom, () => saved)
      return
    }
  }
  const run = await $.process.run(['py', '-3', `${$.plugin.root}/scripts/jobs.py`, ...(args ?? ['status', '--json'])], { timeoutMs: 30_000 })
  if (run.exitCode !== 0 || !run.stdout.trim().startsWith('{')) return
  const next = JSON.parse(run.stdout) as JobsStatus
  await update($, jobsAtom, () => next)
}

/**
 * Why this shell command is refused, or undefined to let it run. Everything but a
 * listed heavy program passes at once, with nothing read or started.
 */
export async function refuseHeavy($: $T, command: string): Promise<string | undefined> {
  const found = findHeavy(command, memory.heavy)
  if (!found) return undefined
  if ((await savedStatus($))?.guard === false) return undefined
  const cli = await $.session.id()
  const title = live.sessions.find(s => s.cli === cli)?.title ?? ''
  logUse('job-refused', { program: found.rule.program })
  return refusal(found, `${$.plugin.root}/scripts/jobs.py`.replace(/\\/g, '/'), title)
}

const span = (ms: number) => {
  const m = Math.max(0, Math.floor(ms / 60_000))
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

/** One line of load, always; under it the jobs, when there are any. */
export function jobsStrip($: $T, d: Drawing, jobs: JobsStatus | null) {
  const { Box, Text, Button } = d.table
  const { ui, setUi, now, narrow, all } = d
  if (!jobs) return null
  const { load } = jobs
  const isOpen = ui.shown.jobsOpen ?? (jobs.jobs.length > 0 || jobs.other.length > 0)
  const act = (...args: string[]) => {
    logUse('jobs', { what: args[0] })
    background($, refreshJobs($, args))
  }
  const waiting = jobs.jobs.filter(j => j.state === 'waiting')
  const projects = [...new Set([...jobs.paused, ...jobs.jobs.map(j => j.project)])]
  const meter = (label: string, value: string, isHigh: boolean) => (
    <Text key={`load-${label}`} color={isHigh ? ACCENT : undefined} dimColor={!isHigh}>{label} {value}</Text>
  )
  const sessionOf = (sid: string) => all.find(s => s.id === sid || s.cli === sid)
  return (
    <Box key="s-jobs" flexDirection="column" marginBottom={1}>
      <Box flexDirection="row" flexWrap="wrap" columnGap={2} alignItems="center">
        <Button key="jobs-fold" plain onPress={() => setUi(u => ({ ...u, shown: { ...u.shown, jobsOpen: !isOpen } }))}>{isOpen ? '▾' : '▸'}</Button>
        <Text bold>This PC</Text>
        {load.cpu !== undefined && meter('CPU', `${load.cpu}%`, load.cpu >= 85)}
        {load.ram !== undefined && meter('memory', `${load.ram} of ${load.ramTotal} GB`, load.ram >= load.ramTotal! * 0.85)}
        {load.gpu !== undefined && meter('GPU', `${load.gpu}%`, load.gpu >= 85)}
        {load.vram !== undefined && meter('GPU memory', `${load.vram} of ${load.vramTotal} GB`, load.vram >= load.vramTotal! * 0.85)}
        {jobs.jobs.length > 0 && (
          <Text dimColor>{jobs.jobs.length - waiting.length} running, {waiting.length} waiting · {jobs.used} of {jobs.cores} threads</Text>
        )}
      </Box>
      {isOpen && (
        <Box flexDirection="column" borderStyle="round" borderColor={BORDER} paddingX={1}>
          {jobs.jobs.length === 0 && jobs.other.length === 0 && <Text dimColor>No heavy jobs queued.</Text>}
          {jobs.jobs.map(j => {
            const s = sessionOf(j.sid)
            const i = waiting.indexOf(j)
            const isRunning = j.state === 'running'
            return (
              <Box key={`job-${j.id}`} flexDirection="row" gap={1} alignItems="center" minWidth={0} overflow="hidden">
                <Text color={isRunning ? WORKING : SEEN}>●</Text>
                <Text color={projectColor(j.project)}>{short(projectLabel(j.project), narrow ? 10 : 16)}</Text>
                <Box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
                  <Button key={`js-${j.id}`} plain onPress={() => { if (s) background($, openSession($, s.id, 'job')) }}>
                    <Text wrap="truncate-end">{s?.title || j.session || 'a session'} <Text dimColor>{j.name}</Text></Text>
                  </Button>
                </Box>
                <Box flexDirection="row" gap={1} flexShrink={0}>
                  <Text dimColor>{j.gpu ? 'GPU · ' : ''}{j.cores} thr · {isRunning ? span(now - j.since) : j.why || 'waiting'}</Text>
                  {i > 0 && <Button key={`jup-${j.id}`} plain onPress={() => act('up', String(j.id))}>▲</Button>}
                  {i >= 0 && i < waiting.length - 1 && <Button key={`jdn-${j.id}`} plain onPress={() => act('down', String(j.id))}>▼</Button>}
                  {i >= 0 && <Button key={`jx-${j.id}`} plain onPress={() => act('cancel', String(j.id))}>✕</Button>}
                </Box>
              </Box>
            )
          })}
          {/* the lines of a GPU queue kept elsewhere: seen and respected, ordered there */}
          {jobs.other.map((o, i) => (
            <Text key={`other-${i}`} dimColor wrap="truncate-end">{o.state === 'running' ? '●' : '○'} other GPU queue · {o.session} · {o.job}</Text>
          ))}
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            {projects.map(p => {
              const isPaused = jobs.paused.includes(p)
              return (
                <Button key={`jp-${p}`} variant={isPaused ? 'primary' : 'secondary'} label={`${isPaused ? 'Resume' : 'Pause'} ${projectLabel(p)}`}
                  onPress={() => act(isPaused ? 'resume' : 'pause', p)} />
              )
            })}
            {/* the switch of the refusal, for every session at once */}
            <Button key="jobs-guard" variant="secondary" label={`Heavy jobs must queue: ${jobs.guard ? 'on' : 'off'}`}
              onPress={() => act('guard', jobs.guard ? 'off' : 'on')} />
          </Box>
        </Box>
      )}
    </Box>
  )
}
