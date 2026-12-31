"""One queue for the heavy jobs of every session on this machine.

    py -3 scripts/jobs.py run [--gpu] [--cores N] [--priority 1-5] [--session TITLE] [--name TEXT] -- COMMAND ...

waits until the job may start, runs it, and exits with its exit code. Run it in the
background: the wait can be long. Rules:

  * one GPU job at a time;
  * the declared threads of all running jobs stay within a budget (config `cores`,
    default: all but 8). It is what a job DECLARES: usual thread pools are told that
    number (OMP_NUM_THREADS and the like), nothing caps a program that ignores it;
  * lower priority number first (1 most urgent, 3 normal), then first come; the
    board's arrows change the order; a paused project starts nothing new;
  * jobs run at below-normal Windows priority, their children too, so the machine
    stays usable. A running job is never stopped to let another one in.

There is no daemon. Each launcher holds its own place for as long as it lives, and
its job dies with it, so a crash frees the place.

Other commands: status [--json], up ID, down ID, cancel ID (a waiting one),
pause PROJECT, resume PROJECT, guard on|off.

Settings, all optional, in jobs.config.json beside the plugin (git ignores it):
  cores      thread budget
  gpu_file   another GPU queue kept as a Markdown table (added | session | job |
             estimate | priority | state): its running and waiting lines are
             respected, and a line is kept there while a GPU job runs here
  gpu_procs  parts of command lines that mean "a GPU job started outside any queue"
  heavy      what the board refuses outside this queue: [{"program", "args", "gpu", "cores"}]
"""
import argparse
import ctypes
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.environ.get('BOARD_JOBS_DIR') or os.path.join(ROOT, 'cache')
CONFIG = os.environ.get('BOARD_JOBS_CONFIG') or os.path.join(ROOT, 'jobs.config.json')
POLL = float(os.environ.get('BOARD_JOBS_POLL') or 2)
SETTLE = float(os.environ.get('BOARD_JOBS_SETTLE') or 3)
CLAIM_MIN = 10
IS_WINDOWS = os.name == 'nt'


def config():
    try:
        with open(CONFIG, encoding='utf-8') as f:
            c = json.load(f)
    except (OSError, ValueError):
        c = {}
    c.setdefault('cores', max(2, (os.cpu_count() or 4) - 8))
    return c


# ---------------------------------------------------------------- processes

if IS_WINDOWS:
    k32 = ctypes.WinDLL('kernel32', use_last_error=True)
    k32.OpenProcess.restype = ctypes.c_void_p
    k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    k32.CloseHandle.argtypes = [ctypes.c_void_p]
    k32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    k32.GetProcessTimes.argtypes = [ctypes.c_void_p] + [ctypes.c_void_p] * 4
    k32.CreateJobObjectW.restype = ctypes.c_void_p
    k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
    k32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    k32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]


def started(pid):
    """When this process started, as a number that tells a reused pid apart; None when it is not running."""
    if not pid:
        return None
    if not IS_WINDOWS:
        try:
            with open(f'/proc/{pid}/stat') as f:
                return int(f.read().rsplit(')', 1)[1].split()[19])
        except (OSError, IndexError, ValueError):
            return None
    h = k32.OpenProcess(0x1000, 0, int(pid))    # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return None
    try:
        code = ctypes.c_uint32()
        k32.GetExitCodeProcess(h, ctypes.byref(code))
        if code.value != 259:                    # STILL_ACTIVE
            return None
        t = [ctypes.c_uint64() for _ in range(4)]
        k32.GetProcessTimes(h, *[ctypes.byref(x) for x in t])
        return t[0].value
    finally:
        k32.CloseHandle(h)


class _Basic(ctypes.Structure):
    _fields_ = [('PerProcessUserTimeLimit', ctypes.c_int64), ('PerJobUserTimeLimit', ctypes.c_int64),
                ('LimitFlags', ctypes.c_uint32), ('MinimumWorkingSetSize', ctypes.c_size_t),
                ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', ctypes.c_uint32),
                ('Affinity', ctypes.c_size_t), ('PriorityClass', ctypes.c_uint32), ('SchedulingClass', ctypes.c_uint32)]


class _Extended(ctypes.Structure):
    _fields_ = [('Basic', _Basic), ('Io', ctypes.c_uint64 * 6), ('ProcessMemoryLimit', ctypes.c_size_t),
                ('JobMemoryLimit', ctypes.c_size_t), ('PeakProcessMemoryUsed', ctypes.c_size_t),
                ('PeakJobMemoryUsed', ctypes.c_size_t)]


def spawn(cmd, env):
    """
    Starts the job at below-normal priority inside a Windows job object that ends
    it, children included, when this launcher ends: the place in the queue is never
    freed while the work goes on. Returns the process and the handle to keep.
    """
    exe = shutil.which(cmd[0])
    cmd = [exe or cmd[0], *cmd[1:]]
    if not IS_WINDOWS:
        return subprocess.Popen(cmd, env=env, preexec_fn=lambda: os.nice(5)), None
    job = k32.CreateJobObjectW(None, None)
    info = _Extended()
    info.Basic.LimitFlags = 0x2000 | 0x20        # KILL_ON_JOB_CLOSE | PRIORITY_CLASS
    info.Basic.PriorityClass = 0x4000            # BELOW_NORMAL
    k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
    # suspended until it is in the job object: no child can slip out before
    p = subprocess.Popen(cmd, env=env, creationflags=0x4 | 0x4000)
    k32.AssignProcessToJobObject(job, int(p._handle))
    ctypes.WinDLL('ntdll').NtResumeProcess(ctypes.c_void_p(int(p._handle)))
    return p, job


def outside_gpu(patterns):
    """Command lines of running programs that match: GPU work nobody queued. '?' when they cannot be read."""
    if not patterns or not IS_WINDOWS:
        return []
    ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(python|mayapy)' } | ForEach-Object { $_.CommandLine }"
    try:
        r = subprocess.run(['powershell', '-NoProfile', '-Command', ps], capture_output=True, text=True,
                           errors='replace', timeout=60, creationflags=0x08000000)
    except (OSError, subprocess.SubprocessError):
        return ['?']
    if r.returncode or not r.stdout.strip():      # this script is a python itself: an empty list was not read
        return ['?']
    return [line.strip()[:120] for line in r.stdout.splitlines()
            if any(p in line for p in patterns) and 'gpu_wait.py' not in line and 'jobs.py' not in line]


# ---------------------------------------------------------------- the queue

SCHEMA = """
create table if not exists jobs(
  id integer primary key autoincrement, project text, session text, sid text, name text, gpu int, cores int,
  priority int, pos real, state text, pid int, pstart int, added real, begun real, ended real, code int, why text);
create table if not exists settings(key text primary key, value text);
"""


class Queue:
    """Every operation is one immediate transaction, so two launchers never both take the last place."""

    def __init__(self):
        os.makedirs(CACHE, exist_ok=True)
        self.db = sqlite3.connect(os.path.join(CACHE, 'jobs.db'), timeout=30, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def __enter__(self):
        self.db.execute('begin immediate')
        return self.db

    def __exit__(self, kind, *_):
        self.db.execute('rollback' if kind else 'commit')

    def close(self):
        self.db.close()


def setting(db, key, default):
    row = db.execute('select value from settings where key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else default


def put(db, key, value):
    db.execute('insert or replace into settings values(?,?)', (key, json.dumps(value)))


def reap(db):
    """Jobs whose launcher is gone give their place back; finished ones are kept a week."""
    for r in db.execute("select id,pid,pstart from jobs where state in ('waiting','running')").fetchall():
        if started(r['pid']) != r['pstart']:
            db.execute("update jobs set state='lost', ended=? where id=?", (time.time(), r['id']))
    db.execute('delete from jobs where ended < ?', (time.time() - 7 * 86400,))


ORDER = 'order by priority, pos, id'


def allowed(db, budget):
    """The waiting jobs that may start now, in order, and why each of the others waits."""
    paused = set(setting(db, 'paused', []))
    running = db.execute("select * from jobs where state='running'").fetchall()
    gpu_busy = any(r['gpu'] for r in running)
    used = sum(r['cores'] for r in running)
    start, why = [], {}
    held = False                                  # a big job at the head is not starved by small ones behind it
    for r in db.execute(f"select * from jobs where state='waiting' {ORDER}").fetchall():
        need = min(r['cores'], budget)
        if r['project'] in paused:
            why[r['id']] = 'project paused'
        elif r['gpu'] and gpu_busy:
            why[r['id']] = 'GPU busy'
        elif held or used + need > budget:
            why[r['id']] = f'threads: {used} of {budget} in use'
            held = True
        else:
            start.append(r['id'])
            used += need
            gpu_busy = gpu_busy or bool(r['gpu'])
    return start, why


# ---------------------------------------------------------------- the other GPU queue, a Markdown table

def cells(line):
    return [c.strip() for c in line.strip().strip('|').split('|')]


TAG = re.compile(r'\[board job (\d+) pid (\d+) start (\d+)\]')


def read_file(path):
    try:
        with open(path, encoding='utf-8', newline='') as f:
            return f.read()
    except OSError:
        return None


def write_file(path, text):
    tmp = f'{path}.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8', newline='') as f:
        f.write(text)
    os.replace(tmp, path)


def file_lines(text):
    """The queue's lines that count: (session, job, priority, state, our tag or None)."""
    out = []
    for line in (text or '').splitlines():
        c = cells(line)
        if line.lstrip().startswith('|') and len(c) >= 6 and re.fullmatch(r'\d', c[4] or ''):
            out.append((c[1], c[2], int(c[4]), c[5], TAG.search(c[5])))
    return out


def file_blockers(text, priority, patterns, my_id=None):
    """Who in the other queue goes first: any running line, and a live waiting one of our priority or higher."""
    out = []
    for session, _job, p, state, tag in file_lines(text):
        s = state.lower()
        if tag and int(tag.group(1)) == my_id:
            continue
        if s.startswith('running'):
            m = re.search(r'\[claimed (\d\d):(\d\d)', s)
            if m:
                t = time.localtime()
                age = (t.tm_hour * 60 + t.tm_min - int(m.group(1)) * 60 - int(m.group(2))) % 1440
                # a claim whose job never started: that queue lets it lapse after ten minutes, so do we
                # (whether one runs is looked at in claim(), not on every poll)
                if age >= CLAIM_MIN and patterns:
                    continue
            out.append(session)
        elif re.search('waiting|next|queued', s) and p <= priority:
            m = re.search(r'\[waiter pid (\d+)\]', s)
            if not (m and started(int(m.group(1))) is None):
                out.append(session)
    return out


def file_add(path, row):
    """Our line, after the last line of the table."""
    text = read_file(path)
    if text is None:
        return
    nl = '\r\n' if '\r\n' in text else '\n'
    lines = text.split(nl)
    last = max((i for i, l in enumerate(lines) if l.lstrip().startswith('|')), default=len(lines) - 1)
    lines.insert(last + 1, row)
    write_file(path, nl.join(lines))


def file_clean(path, my_id=None):
    """Takes out our own line (`my_id`), and any line of a launcher that is gone: it would block that queue for good."""
    text = read_file(path) if path else None
    if text is None or '[board job ' not in text:
        return
    nl = '\r\n' if '\r\n' in text else '\n'
    keep = []
    for line in text.split(nl):
        m = TAG.search(line)
        if m and (int(m.group(1)) == my_id or started(int(m.group(2))) != int(m.group(3))):
            continue
        keep.append(line)
    if nl.join(keep) != text:
        write_file(path, nl.join(keep))


# ---------------------------------------------------------------- run

def project_of(cwd):
    """The folder a session works in; a worktree counts as its repository."""
    parts = re.split(r'[\\/]\.claude[\\/]worktrees[\\/]', cwd)[0]
    return os.path.basename(parts.rstrip('\\/')) or cwd


def say(text):
    print(f'[jobs {time.strftime("%H:%M:%S")}] {text}', flush=True)


def claim(gpu_file, cfg, jid, a, name):
    """
    The last look before a GPU job starts: our line goes into the other queue, and
    after a moment neither a line of theirs nor an unqueued GPU program may be
    running. Two GPU jobs at once can hang the driver. Empty when it is ours.
    """
    loose = 'a GPU job outside the queue is running'
    if outside_gpu(cfg.get('gpu_procs')):
        return loose
    if gpu_file:
        me = os.getpid()
        file_clean(gpu_file)
        # the session goes with the job, not in the session column: that queue finds a session's own line by that column
        job = f'{a.session}: {name}' if a.session else name
        file_add(gpu_file, f'| {time.strftime("%Y-%m-%d %H:%M")} | board queue | {job.replace("|", "/")} | - | {a.priority} | '
                           f'running [board job {jid} pid {me} start {started(me)}] |')
        time.sleep(SETTLE)
        text = read_file(gpu_file)
        others = file_blockers(text, 0, cfg.get('gpu_procs'), jid)
        if others:
            file_clean(gpu_file, jid)
            return 'GPU queue: ' + others[0][:60]
        # the file has no lock: somebody else's write in the same moment can have dropped our line
        if text is not None and f'[board job {jid} ' not in text:
            return 'GPU queue: our line was lost, trying again'
        if outside_gpu(cfg.get('gpu_procs')):
            file_clean(gpu_file, jid)
            return loose
    return ''


def finish(q, jid, code):
    with q as db:
        db.execute("update jobs set state='done', ended=?, code=? where id=?", (time.time(), code, jid))


def run(a):
    cmd = a.command[1:] if a.command[:1] == ['--'] else a.command
    if not cmd:
        sys.exit('nothing to run: put the command after --')
    if os.environ.get('BOARD_JOB'):               # already inside a job: it has the place
        return subprocess.call([shutil.which(cmd[0]) or cmd[0], *cmd[1:]])
    cfg = config()
    gpu_file = cfg.get('gpu_file') if a.gpu else None
    name = a.name or ' '.join(os.path.basename(c) if i < 2 else c for i, c in enumerate(cmd))[:80]
    sid = os.environ.get('CLAUDE_CODE_HOST_SESSION_ID') or os.environ.get('CLAUDE_CODE_SESSION_ID') or ''
    cores = max(1, min(a.cores, cfg['cores']))
    q = Queue()
    with q as db:
        reap(db)
        jid = db.execute(
            'insert into jobs(project,session,sid,name,gpu,cores,priority,pos,state,pid,pstart,added) values(?,?,?,?,?,?,?,?,?,?,?,?)',
            (a.project or project_of(os.getcwd()), a.session, sid, name, int(a.gpu), cores, a.priority, time.time(),
             'waiting', os.getpid(), started(os.getpid()), time.time())).lastrowid
    say(f'job {jid} queued: {name}')
    said = ''
    try:
        while True:
            blockers = file_blockers(read_file(gpu_file), a.priority, cfg.get('gpu_procs'), jid) if gpu_file else []
            with q as db:
                reap(db)
                row = db.execute('select state from jobs where id=?', (jid,)).fetchone()
                if row is None or row['state'] == 'cancelled':
                    say('cancelled on the board')
                    return 3
                start, why = allowed(db, cfg['cores'])
                reason = why.get(jid, 'waiting') if jid not in start else 'GPU queue: ' + blockers[0][:60] if blockers else ''
                if reason:
                    db.execute('update jobs set why=? where id=?', (reason, jid))
                else:
                    db.execute("update jobs set state='running', begun=?, why='' where id=?", (time.time(), jid))
            pause = POLL
            if not reason and a.gpu:
                reason = claim(gpu_file, cfg, jid, a, name)
                if reason:
                    pause = POLL * 10             # a claim costs a process list and two writes: not every two seconds
                    with q as db:
                        db.execute("update jobs set state='waiting', begun=null, why=? where id=?", (reason, jid))
            if not reason:
                break
            if reason != said:
                say(f'waiting: {reason}')
                said = reason
            time.sleep(pause)
        say('started')
        env = dict(os.environ, BOARD_JOB=str(jid))
        for k in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'NUMEXPR_MAX_THREADS', 'NUMBA_NUM_THREADS'):
            env.setdefault(k, str(cores))
        try:
            p, _keep = spawn(cmd, env)
        except OSError as err:
            say(f'could not start: {err}')
            finish(q, jid, 127)
            return 127
        code = p.wait()
        finish(q, jid, code)
        say(f'finished with exit code {code}')
        return code
    except KeyboardInterrupt:
        finish(q, jid, 130)
        return 130
    finally:
        file_clean(gpu_file, jid)


# ---------------------------------------------------------------- status

def sample(db):
    """CPU, memory and GPU of the whole machine; shared, so many boards cost one reading every few seconds."""
    old = setting(db, 'load', {})
    if time.time() - old.get('at', 0) < 8:
        return old
    out = {}
    if IS_WINDOWS:
        def times():
            t = [ctypes.c_uint64() for _ in range(3)]
            k32.GetSystemTimes(*[ctypes.byref(x) for x in t])
            return t[0].value, t[1].value + t[2].value    # idle; kernel (idle included) + user
        a = old.get('raw') if time.time() - old.get('at', 0) < 90 else None
        if not a:
            a = times()
            time.sleep(0.4)
        b = times()
        if b[1] > a[1]:
            out['cpu'] = max(0, min(100, round(100 * (1 - (b[0] - a[0]) / (b[1] - a[1])))))
        out['raw'] = b
        m = (ctypes.c_uint64 * 8)()
        ctypes.cast(m, ctypes.POINTER(ctypes.c_uint32))[0] = 64
        if k32.GlobalMemoryStatusEx(m):
            out['ram'], out['ramTotal'] = round((m[1] - m[2]) / 2**30, 1), round(m[1] / 2**30)
    try:
        r = subprocess.run(['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
                           capture_output=True, text=True, timeout=5, creationflags=0x08000000 if IS_WINDOWS else 0)
        g = [float(x) for x in r.stdout.splitlines()[0].split(',')]
        out['gpu'], out['vram'], out['vramTotal'] = round(g[0]), round(g[1] / 1024, 1), round(g[2] / 1024)
    except (OSError, IndexError, ValueError, subprocess.SubprocessError):
        pass
    out['at'] = time.time()
    put(db, 'load', out)
    return out


def status():
    cfg = config()
    file_clean(cfg.get('gpu_file'))
    q = Queue()
    with q as db:
        reap(db)
        load = sample(db)
        _start, why = allowed(db, cfg['cores'])
        rows = [dict(r) for r in db.execute(f"select * from jobs where state in ('running','waiting') {ORDER}")]
        last = [dict(r) for r in db.execute("select * from jobs where state in ('done','lost') order by ended desc limit 5")]
        out = {'at': round(time.time() * 1000), 'load': {k: v for k, v in load.items() if k not in ('raw', 'at')},
               'cores': cfg['cores'], 'used': sum(r['cores'] for r in rows if r['state'] == 'running'),
               'paused': setting(db, 'paused', []), 'guard': setting(db, 'guard', True)}
    q.close()

    def job(r):
        return {'id': r['id'], 'project': r['project'], 'session': r['session'] or '', 'sid': r['sid'] or '', 'name': r['name'],
                'gpu': bool(r['gpu']), 'cores': r['cores'], 'priority': r['priority'], 'state': r['state'], 'code': r['code'],
                'why': (why.get(r['id']) or r['why'] or '') if r['state'] == 'waiting' else '',
                'since': round(1000 * (r['ended'] or r['begun'] or r['added']))}
    out['jobs'] = [job(r) for r in rows]
    out['last'] = [job(r) for r in last]
    out['other'] = [{'session': s, 'job': j[:80], 'priority': p, 'state': 'running' if st.lower().startswith('running') else 'waiting'}
                    for s, j, p, st, tag in file_lines(read_file(cfg['gpu_file']) if cfg.get('gpu_file') else '')
                    if not tag and re.match('running|waiting|next|queued', st.lower())]
    tmp = os.path.join(CACHE, f'jobs-status.{os.getpid()}.tmp')
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(out, f)
    try:
        os.replace(tmp, os.path.join(CACHE, 'jobs-status.json'))
    except OSError:                               # another board is reading it: the next one writes it
        os.remove(tmp)
    return out


def move(jid, step):
    """Changes places with the waiting job above (-1) or below (1), its priority included."""
    with Queue() as db:
        rows = db.execute(f"select id,priority,pos from jobs where state='waiting' {ORDER}").fetchall()
        i = next((n for n, r in enumerate(rows) if r['id'] == jid), None)
        if i is None or not 0 <= i + step < len(rows):
            return
        a, b = rows[i], rows[i + step]
        db.execute('update jobs set priority=?, pos=? where id=?', (b['priority'], b['pos'], a['id']))
        db.execute('update jobs set priority=?, pos=? where id=?', (a['priority'], a['pos'], b['id']))


def main():
    ap = argparse.ArgumentParser(description='One queue for the heavy jobs of every session on this machine.')
    sub = ap.add_subparsers(dest='do', required=True)
    r = sub.add_parser('run')
    r.add_argument('--gpu', action='store_true')
    r.add_argument('--cores', type=int, default=4)
    r.add_argument('--priority', type=int, default=3, choices=range(1, 6))
    r.add_argument('--session', default='')
    r.add_argument('--project', default='')
    r.add_argument('--name', default='')
    r.add_argument('command', nargs=argparse.REMAINDER)
    s = sub.add_parser('status')
    s.add_argument('--json', action='store_true')
    for c in ('up', 'down', 'cancel'):
        sub.add_parser(c).add_argument('id', type=int)
    for c in ('pause', 'resume'):
        sub.add_parser(c).add_argument('project')
    sub.add_parser('guard').add_argument('to', choices=('on', 'off'))
    a = ap.parse_args()
    if a.do == 'run':
        sys.exit(run(a))
    if a.do in ('up', 'down'):
        move(a.id, -1 if a.do == 'up' else 1)
    elif a.do == 'cancel':
        with Queue() as db:
            db.execute("update jobs set state='cancelled', ended=? where id=? and state='waiting'", (time.time(), a.id))
    elif a.do in ('pause', 'resume'):
        with Queue() as db:
            p = set(setting(db, 'paused', [])) - {a.project}
            put(db, 'paused', sorted(p | {a.project} if a.do == 'pause' else p))
    elif a.do == 'guard':
        with Queue() as db:
            put(db, 'guard', a.to == 'on')
    out = status()
    if a.do == 'status' and not a.json:
        l = out['load']
        print(f"CPU {l.get('cpu', '?')}%  memory {l.get('ram', '?')} of {l.get('ramTotal', '?')} GB  GPU {l.get('gpu', '?')}%"
              f"  GPU memory {l.get('vram', '?')} of {l.get('vramTotal', '?')} GB  job threads {out['used']} of {out['cores']}")
        for j in out['jobs']:
            print(f"  {j['id']:>4} {j['state']:8} p{j['priority']} {'GPU ' if j['gpu'] else '    '}{j['cores']:>2} thr  "
                  f"{j['project']} | {j['session']} | {j['name']}  {j['why']}")
        for j in out['other']:
            print(f"   GPU queue file: {j['state']} p{j['priority']} {j['session']} | {j['job']}")
    else:
        sys.stdout.buffer.write(json.dumps(out).encode('ascii'))


if __name__ == '__main__':
    main()
