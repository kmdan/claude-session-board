"""Tests of the job queue: real launchers with tiny dummy jobs, in a temporary folder. Never a GPU job.

    py -3 scripts/test_jobs.py
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

JOBS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jobs.py')
HEAD = '# GPU queue\r\n\r\n| added | session | job | estimate | priority | state |\r\n|---|---|---|---|---|---|\r\n'


class JobsTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.file = os.path.join(self.dir.name, 'gpu_queue.md')
        self.write_queue('')
        cfg = os.path.join(self.dir.name, 'config.json')
        with open(cfg, 'w') as f:
            json.dump({'cores': 8, 'gpu_file': self.file}, f)
        self.env = dict(os.environ, BOARD_JOBS_DIR=self.dir.name, BOARD_JOBS_CONFIG=cfg, BOARD_JOBS_POLL='0.1', BOARD_JOBS_SETTLE='0.1')
        self.env.pop('BOARD_JOB', None)
        self.procs = []

    def tearDown(self):
        for p in self.procs:
            if p.poll() is None:
                p.kill()
            p.communicate()
        self.dir.cleanup()

    def write_queue(self, rows):
        with open(self.file, 'w', encoding='utf-8', newline='') as f:
            f.write(HEAD + rows)

    def read_queue(self):
        with open(self.file, encoding='utf-8', newline='') as f:
            return f.read()

    def do(self, *args):
        out = subprocess.run([sys.executable, JOBS, *args], env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def job(self, name, *args, seconds=20.0, code=None):
        code = code or f'import time; time.sleep({seconds})'
        p = subprocess.Popen([sys.executable, JOBS, 'run', '--name', name, '--project', 'webapp', *args, '--', sys.executable, '-c', code],
                             env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.procs.append(p)
        return p

    def states(self):
        return {j['name']: j['state'] for j in self.do('status', '--json')['jobs']}

    def until(self, test, what):
        end = time.time() + 15
        while time.time() < end:
            if test():
                return
            time.sleep(0.1)
        self.fail(f'never happened: {what}; {self.states()}')

    def test_exit_code_and_output_come_through(self):
        p = self.job('fails', code='import os; print("threads", os.environ["OMP_NUM_THREADS"]); raise SystemExit(7)')
        out, _ = p.communicate(timeout=20)
        self.assertEqual(p.returncode, 7)
        self.assertIn('threads 4', out)
        self.assertEqual(self.do('status', '--json')['last'][0]['code'], 7)

    def test_one_gpu_job_at_a_time_while_cpu_jobs_go_on(self):
        first = self.job('gpu 1', '--gpu', '--cores', '1')
        self.until(lambda: self.states().get('gpu 1') == 'running', 'first GPU job runs')
        self.job('gpu 2', '--gpu', '--cores', '1')
        self.job('cpu', '--cores', '1')
        self.until(lambda: self.states() == {'gpu 1': 'running', 'gpu 2': 'waiting', 'cpu': 'running'}, 'CPU job passes')
        # the launcher is killed: its job dies with it, its place and its line in the other queue are given back
        self.assertIn('running [board job', self.read_queue())
        first.kill()
        self.until(lambda: self.states().get('gpu 2') == 'running', 'second GPU job follows')
        self.assertEqual(self.read_queue().count('[board job'), 1)

    def test_a_killed_launcher_takes_its_job_along(self):
        mark = os.path.join(self.dir.name, 'alive.txt')
        code = f'import time\nwhile True:\n open({mark!r}, "a").write("x"); time.sleep(.1)'
        p = self.job('loop', code=code)
        self.until(lambda: os.path.exists(mark), 'the job runs')
        p.kill()
        p.wait()
        time.sleep(0.5)
        size = os.path.getsize(mark)
        time.sleep(0.6)
        self.assertEqual(os.path.getsize(mark), size)

    def test_thread_budget_order_and_pause(self):
        self.job('six', '--cores', '6')
        self.until(lambda: self.states().get('six') == 'running', 'six runs')
        self.job('five', '--cores', '5')
        self.until(lambda: 'five' in self.states(), 'five queued')
        self.job('two', '--cores', '2')
        self.until(lambda: 'two' in self.states(), 'two queued')
        time.sleep(0.5)
        # two would fit, but five is first: it is not starved by small ones
        self.assertEqual(self.states(), {'six': 'running', 'five': 'waiting', 'two': 'waiting'})
        self.do('pause', 'webapp')
        two = next(j for j in self.do('status', '--json')['jobs'] if j['name'] == 'two')
        self.do('up', str(two['id']))
        time.sleep(0.4)
        self.assertEqual(self.states()['two'], 'waiting')
        self.do('resume', 'webapp')
        self.until(lambda: self.states()['two'] == 'running', 'two, moved up, starts')

    def test_cancel_a_waiting_job(self):
        self.do('pause', 'webapp')
        p = self.job('never')
        self.until(lambda: 'never' in self.states(), 'queued')
        self.do('cancel', str(self.do('status', '--json')['jobs'][0]['id']))
        p.communicate(timeout=15)
        self.assertEqual(p.returncode, 3)

    def test_the_other_gpu_queue_is_respected(self):
        me = os.getpid()
        theirs = '| 2026-01-01 10:00 | Their session | a paint | 5 min | 3 | {} |\r\n'
        self.write_queue(theirs.format(f'waiting [waiter pid {me}]'))
        self.job('ours', '--gpu')
        self.until(lambda: any('Their session' in j['why'] for j in self.do('status', '--json')['jobs']), 'waits for them')
        self.write_queue(theirs.format('running'))
        time.sleep(0.4)
        self.assertEqual(self.states(), {'ours': 'waiting'})
        # parked, or its waiter gone: no longer in the way. Our line is in their file while we run
        self.write_queue(theirs.format('parked'))
        self.until(lambda: self.states() == {'ours': 'running'}, 'ours starts')
        text = self.read_queue()
        self.assertIn('| parked |', text)
        self.assertIn('running [board job', text)
        self.assertNotIn('\n', text.replace('\r\n', ''))

    @unittest.skipUnless(os.name == 'nt', 'Windows priorities')
    def test_jobs_and_their_children_run_below_normal(self):
        child = 'import ctypes; k=ctypes.WinDLL("kernel32"); k.GetCurrentProcess.restype=ctypes.c_void_p; ' \
                'k.GetPriorityClass.argtypes=[ctypes.c_void_p]; print("class", hex(k.GetPriorityClass(k.GetCurrentProcess())))'
        p = self.job('prio', code=f'import subprocess, sys; subprocess.run([sys.executable, "-c", {child!r}])')
        out, _ = p.communicate(timeout=20)
        self.assertIn('class 0x4000', out)


if __name__ == '__main__':
    unittest.main()
