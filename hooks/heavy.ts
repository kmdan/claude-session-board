// Which part of a shell command is a heavy job, by the machine's own list
// (jobs.config.json). Pure and quick: it looks at every shell command of every
// session, and matches only a listed program where a program stands, never a
// word inside a text, a search or a script handed over as input.

export type Heavy = { program: string; args?: string; gpu?: boolean; cores?: number }

/** The commands of a shell line: split at ; & | and line ends outside quotes, input texts left out. */
export function parts(command: string): string[] {
  const text = command
    // `<<EOF … EOF` and PowerShell's @' … '@: text handed over, not commands
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, '$3')
    .replace(/@(['"])\r?\n[\s\S]*?\n\1@/g, '""')
    // 2>&1 and &> are redirections, not the end of a command
    .replace(/(\d?>)&(\d)/g, '$1\u0001$2').replace(/&>/g, '\u0001>')
  const out: string[] = []
  let part = ''
  let quote = ''
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (';&|\n(){}'.includes(c)) {
      out.push(part)
      part = ''
      continue
    }
    part += c
  }
  out.push(part)
  return out.map(p => p.replace(/\u0001/g, '&').trim()).filter(Boolean)
}

/** The first heavy job of a command that does not go through the queue, or undefined. */
export function findHeavy(command: string, heavy: Heavy[]): { part: string; rule: Heavy; vars?: string } | undefined {
  if (heavy.length === 0) return undefined
  for (const part of parts(command)) {
    // what stands before a program: VAR=x, time, timeout 60
    const bare = part.replace(/^(?:\w+=(?:"[^"]*"|'[^']*'|\S*)\s+|time\s+|timeout\s+(?:-\S+\s+)*\S+\s+)+/, '')
    const m = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s*([\s\S]*)$/.exec(bare)
    if (!m) continue
    const program = (m[1] ?? m[2] ?? m[3]).split(/[\\/]/).pop()!.replace(/\.(exe|bat|cmd)$/i, '')
    const rule = heavy.find(r => new RegExp(`^(?:${r.program})$`, 'i').test(program) && (!r.args || new RegExp(r.args).test(m[4])))
    if (rule) {
      const vars = /^(?:\w+=(?:"[^"]*"|'[^']*'|\S*)\s+)+/.exec(part)?.[0]
      return { part: bare, rule, ...(vars ? { vars } : {}) }
    }
  }
  return undefined
}

/** What the session reads when its command is refused: why, and the exact command to run instead. */
export function refusal(found: { part: string; rule: Heavy; vars?: string }, script: string, title: string): string {
  const { gpu, cores } = found.rule
  const session = title ? ` --session "${title.replace(/["`$\\]/g, '')}"` : ''
  return 'Not run: heavy jobs share this machine through one queue (session board). Run it through the queue, '
    + 'in the background (run_in_background: true), since it may wait for its turn:\n\n'
    + `${found.vars ?? ''}py -3 "${script}" run${gpu ? ' --gpu' : ''} --cores ${cores ?? 4}${session} -- ${found.part}\n\n`
    + 'Keep the rest of your command (a cd before it, what follows). It waits, runs, prints the output and ends with the job\'s exit code. Set --cores to the threads it really uses, '
    + '--priority 1 to 5 (3 is normal). Keep --gpu when it renders or opens any GPU context; leave it out when it '
    + 'surely does not (building or exporting geometry), so it does not wait for the GPU.'
}
