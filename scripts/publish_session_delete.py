"""Shared Windows release primitives. For routine publication use local_updates.py, not the legacy CLI."""
import argparse
import contextlib
import ctypes as ct
from ctypes import wintypes as win
from datetime import datetime, timezone
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import time
import uuid

NAME = 'dsh-session-delete'
ROOT = Path(__file__).resolve().parents[1]
EXE = Path(os.environ['LOCALAPPDATA']) / 'Programs/DeepSeek Harness/DeepSeek Harness.exe'
KERNEL = ct.WinDLL('kernel32', use_last_error=True)


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def in_job():
    result = win.BOOL()
    if not KERNEL.IsProcessInJob(ct.c_void_p(-1), None, ct.byref(result)):
        raise ct.WinError(ct.get_last_error())
    return bool(result.value)


class ProcessEntry(ct.Structure):
    _fields_ = [('size', win.DWORD), ('usage', win.DWORD), ('pid', win.DWORD),
                ('heap', ct.c_size_t), ('module', win.DWORD), ('threads', win.DWORD),
                ('parent', win.DWORD), ('priority', win.LONG), ('flags', win.DWORD),
                ('exe', win.WCHAR * 260)]


def process_tree():
    # Check all Desktop processes, including the tray and processes without readable paths.
    KERNEL.CreateToolhelp32Snapshot.restype = win.HANDLE
    handle = win.HANDLE(KERNEL.CreateToolhelp32Snapshot(2, 0))  # TH32CS_SNAPPROCESS
    if handle.value == ct.c_void_p(-1).value:
        raise ct.WinError(ct.get_last_error())
    try:
        entry = ProcessEntry()
        entry.size = ct.sizeof(entry)
        if not KERNEL.Process32FirstW(handle, ct.byref(entry)):
            raise ct.WinError(ct.get_last_error())
        processes = {}
        while True:
            processes[entry.pid] = (entry.parent, entry.exe)
            if not KERNEL.Process32NextW(handle, ct.byref(entry)):
                if ct.get_last_error() == 18:  # ERROR_NO_MORE_FILES
                    return processes
                raise ct.WinError(ct.get_last_error())
    finally:
        KERNEL.CloseHandle(handle)


def desktop_running():
    return any(name.casefold() == EXE.name.casefold() for _, name in process_tree().values())


def physical(path):
    require(path.resolve(strict=True) == path and not path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT,
            f'Unexpected link: {path}')


def snapshot(directory):
    physical(directory)
    files = {}
    def visit(folder):
        for path in folder.iterdir():
            info = path.lstat()
            require(not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, f'Linked entry: {path}')
            if path.is_dir():
                require(path.name != 'node_modules', 'Private dependency tree in release')
                visit(path)
            else:
                require(path.is_file() and info.st_nlink == 1, f'Unexpected release entry: {path}')
                files[path.relative_to(directory).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    visit(directory)
    return files


def digest(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def release_version(directory, name=NAME):
    pkg = json.loads((directory / 'package.json').read_bytes())
    require(pkg['name'] == name and re.fullmatch(r'\d+\.\d+\.\d+', pkg['version']), f'Invalid package: {directory}')
    return pkg['version']


def atomic_record(path, data):
    temp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    with temp.open('x', encoding='utf-8') as out:
        json.dump(data, out, ensure_ascii=False, indent=2)
        out.flush()
        os.fsync(out.fileno())
    os.replace(temp, path)


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec='seconds')


def registered_bundles(path):
    physical(path)
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), 'Duplicate key in local bundle registry')
        return obj
    bundles = json.loads(path.read_bytes(), object_pairs_hook=unique)
    require(isinstance(bundles, dict) and bundles, 'Empty local bundle registry')
    row_ids = set()
    for name, spec in bundles.items():
        require(re.fullmatch(r'(?:@[a-z0-9][a-z0-9_-]*/)?[a-z0-9][a-z0-9_-]*', name)
                and not Path(name).is_reserved(), f'Unsafe local package name: {name}')
        require(isinstance(spec, dict) and set(spec) <= {'entries', 'reviewedDsh', 'confidence'}
                and isinstance(spec.get('entries'), dict) and spec['entries'], f'Invalid entries: {name}')
        require(spec.get('confidence', 'low') in ('low', 'medium', 'high'), f'Invalid confidence: {name}')
        for row, key in spec['entries'].items():
            require(row and row not in row_ids and isinstance(key, str) and re.fullmatch(r'\.(?:/[a-zA-Z0-9_-]+)*', key),
                    f'Invalid or duplicate Host entry: {name} / {row}')
            row_ids.add(row)
        if 'reviewedDsh' in spec:
            require(isinstance(spec['reviewedDsh'], list) and spec['reviewedDsh'] and all(
                isinstance(v, str) and re.fullmatch(r'\d+\.\d+\.\d+(-[\w.-]+)?', v) for v in spec['reviewedDsh']),
                f'Expected exact reviewed DSH versions: {name}')
    return bundles


BUNDLES = registered_bundles(ROOT / 'scripts/local-bundles.json')


class Publisher:
    def __init__(self, root, profile, name=NAME):
        require(name in BUNDLES, 'Unknown local bundle')
        self.name = name
        self.root = root
        self.base = root / '.local-releases'
        physical(self.base)
        self.current = self.base / name
        self.next = self.base / (name + '.next')
        self.link = profile / 'node_modules' / name
        self.status = self.base / (name + '.publish.json')
        self.cancel = self.base / (name + '.cancel.json')
        # Serialize the queue and the previous single-package maintenance tool.
        self.lock = self.base / (NAME + '.publish.lock')

    @contextlib.contextmanager
    def exclusive(self):
        # OS lock is released even on a crash. Never remove/recreate a held lock file.
        with self.lock.open('a+b') as file:
            file.seek(0)
            try:
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise RuntimeError('Another publication is already pending or in progress') from exc
            yield

    def backup(self, plan):
        require(re.fullmatch(r'\d+\.\d+\.\d+', plan['old']), 'Invalid backup version')
        return self.base / (self.name + '.backup-' + plan['old'])

    def inspect(self, version=None, sha=None, *, changes=None):
        physical(self.base)
        physical(self.current.parent)
        require(self.link.resolve(strict=True) == self.current, 'Desktop link changed')
        before, after = snapshot(self.current), snapshot(self.next)
        old, new = release_version(self.current, self.name), release_version(self.next, self.name)
        require(version is None or new == version, 'Unexpected candidate version')
        require(tuple(map(int, new.split('.'))) > tuple(map(int, old.split('.'))), 'Not an upgrade')
        archive = self.root / 'plugins' / self.name / f"{self.name.lstrip('@').replace('/', '-')}-{new}.tgz"
        physical(archive)
        actual = hashlib.sha256(archive.read_bytes()).hexdigest()
        require(sha is None or actual == sha.lower(), 'Release archive digest changed')
        expected = {}
        with tarfile.open(archive, 'r:gz') as bundle:
            for entry in bundle:
                key = entry.name.removeprefix('package/')
                require(entry.isfile() and key != entry.name and key not in expected and key in after,
                        f'Unexpected archive entry: {entry.name}')
                expected[key] = hashlib.sha256(bundle.extractfile(entry).read()).hexdigest()
        require(after == expected, 'Candidate does not match the verified archive')
        if changes is not None:
            changes.extend(sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k)))
        plan = dict(old=old, new=new, sha256=actual, before=digest(before), after=digest(after))
        require(not os.path.lexists(self.backup(plan)), 'Existing backup: ' + str(self.backup(plan)))
        return plan

    def verify(self, plan):
        current = self.inspect(plan['new'], plan['sha256'])
        require(all(plan[k] == value for k, value in current.items()), 'Release changed since preflight')

    def smoke(self, *, quick=False):
        physical(self.next / 'scripts/smoke-linked.mjs')
        env = dict(os.environ, ELECTRON_RUN_AS_NODE='1',
                   DSH_INSTALL_DIR=str(EXE.parent / 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'))
        args = [EXE, '--expose-internals', self.next / 'scripts/smoke-linked.mjs', self.next]
        if quick:
            args.append('--quick')
        result = subprocess.run(args,
                                cwd=self.root, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                                encoding='utf-8', errors='replace', creationflags=subprocess.CREATE_NO_WINDOW,
                                timeout=100)
        marker = ('PASS: all five providers mounted together' if self.name == NAME else
                  f'PASS: linked {self.name}@{release_version(self.next, self.name)}')
        passed = marker in result.stdout if self.name == NAME else result.stdout.rstrip().splitlines()[-1:] == [marker]
        require(result.returncode == 0 and passed,
                'Linked smoke failed: ' + (result.stderr or result.stdout)[-1600:])
        return result.stdout.strip()

    def check_legacy_access(self):
        queue = self.base / '.updates/current.json'
        require(not queue.exists(), 'A managed update exists; use local_updates.py status and stage')

    def switch(self, plan, guard):
        self.verify(plan)
        backup = self.backup(plan)
        guard()  # Last process, cancellation and deadline check immediately before the renames.
        self.current.rename(backup)
        try:
            self.next.rename(self.current)
        except Exception:
            backup.rename(self.current)
            raise
        try:
            require(self.link.resolve(strict=True) == self.current and digest(snapshot(self.current)) == plan['after'],
                    'Post-switch link or digest mismatch')
        except Exception:
            require(not desktop_running(), 'Desktop reopened; manual offline recovery required')
            self.current.rename(self.next)
            backup.rename(self.current)
            raise

    def record(self, plan, state, detail=''):
        atomic_record(self.status, dict(plan, state=state, pid=os.getpid(), updated=utc(time.time()), detail=detail))

    def waiting(self, plan, running=None, quiet=2.0, interval=0.5):
        running = running or desktop_running
        stop = time.monotonic() + max(0, plan['deadline'] - time.time())

        def guard():
            if self.cancel.exists() and json.loads(self.cancel.read_bytes())['id'] == plan['id']:
                raise InterruptedError('Cancelled before switch')
            if time.time() >= plan['deadline'] or time.monotonic() >= stop:
                raise TimeoutError('Publication deadline expired')

        def closed():
            guard()
            require(not running(), 'Desktop restarted during verification; release unchanged')

        try:
            idle = None
            while True:
                guard()
                if running():
                    idle = None
                elif idle is None:
                    idle = time.monotonic()
                elif time.monotonic() - idle >= quiet:
                    break
                time.sleep(interval)
            self.record(plan, 'verifying')
            self.verify(plan)
            closed()
            self.smoke()
            closed()
            self.record(plan, 'switching')
            self.switch(plan, closed)
        except InterruptedError as exc:
            self.record(plan, 'cancelled', str(exc))
        except TimeoutError as exc:
            self.record(plan, 'expired', str(exc))
        except Exception as exc:
            self.record(plan, 'failed', str(exc))
            raise
        else:
            self.record(plan, 'published', f'Backup: {self.backup(plan)}')

    def worker(self, request):
        require(not in_job(), 'Worker still belongs to a Windows job; not arming')
        with self.exclusive():
            self.check_legacy_access()
            expected = request['release']
            plan = self.inspect(expected['new'], expected['sha256'])
            require(plan == expected, 'Different release from launcher')
            plan.update(id=request['id'], deadline=request['deadline'], expires=utc(request['deadline']), independent=True)
            require(time.time() < plan['deadline'], 'Expired request')
            self.record(plan, 'starting')
            print('READY ' + plan['id'], flush=True)
            # EOF before acknowledgment (e.g. launcher failure) is not authorization.
            if sys.stdin.readline().strip() != plan['id']:
                self.record(plan, 'cancelled', 'Launcher did not acknowledge')
                return
            self.record(plan, 'waiting')
            print('WAITING ' + plan['id'], flush=True)
            sys.stdout.close()
            sys.stdin.close()
            self.waiting(plan)


def launch(command, request, env):
    # The managed shell runs in a kill-on-close job. Only use Windows' explicitly
    # permitted independent child mode. Refuse to arm if the OS disallows it.
    flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    if in_job():
        flags |= subprocess.CREATE_BREAKAWAY_FROM_JOB
    child = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             env=env, creationflags=flags, close_fds=True, text=True, encoding='utf-8', errors='replace')
    try:
        child.stdin.write(json.dumps(request) + '\n')
        child.stdin.flush()
        response = child.stdout.readline().strip()
        require(response == 'READY ' + request['id'], 'Worker refused: ' + response)
        child.stdin.write(request['id'] + '\n')
        child.stdin.close()
        response = child.stdout.readline().strip()
        require(response == 'WAITING ' + request['id'], 'Worker not ready: ' + response)
    finally:
        child.stdin.close()
        child.stdout.close()
    return child


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['check', 'now', 'arm', 'status', 'cancel', 'worker'])
    parser.add_argument('--version')
    parser.add_argument('--sha256')
    parser.add_argument('--minutes', type=int, default=30, choices=range(1, 61), metavar='1..60')
    args = parser.parse_args()
    profile = Path(os.environ.get('DSH_PROFILE_DIR') or Path(os.environ.get('DSH_HOME') or Path.home() / '.dsh') / 'profiles/desktop')
    require(profile.name == 'desktop' and profile.is_absolute(), 'Expected Desktop profile')
    pub = Publisher(ROOT, profile)
    if args.mode == 'worker':
        pub.worker(json.loads(sys.stdin.readline()))
        return
    if args.mode in ('status', 'cancel'):
        record = json.loads(pub.status.read_bytes())
        if args.mode == 'cancel':
            require(record['state'] in ('waiting', 'verifying'), 'No cancellable publication')
            atomic_record(pub.cancel, {'id': record['id']})
            print('Cancellation requested; confirm cancelled via -Status.')
        else:
            if record['state'] in ('starting', 'waiting', 'verifying', 'switching'):
                try:
                    with pub.exclusive():
                        record = json.loads(pub.status.read_bytes())
                        if record['state'] in ('starting', 'waiting', 'verifying', 'switching'):
                            record['state'] = 'interrupted'
                except RuntimeError:  # Publisher currently holds the release lock.
                    pass
            print(json.dumps(record, indent=2))
        return
    if args.mode == 'arm':
        require(args.version and args.sha256 and len(args.sha256) == 64, 'Pin both version and SHA-256')
        require(desktop_running(), 'Desktop already closed; use immediate offline publication')
    def closed():
        require(not desktop_running(), 'Desktop running; use -AfterExit instead of switching live')
    with pub.exclusive():
        if args.mode != 'check':
            pub.check_legacy_access()
        if args.mode == 'now':
            closed()
        plan = pub.inspect(args.version, args.sha256)
        print(pub.smoke())
        pub.verify(plan)
        if args.mode == 'check':
            print('Verified only:', json.dumps(plan))
            return
        if args.mode == 'now':
            pub.switch(plan, closed)
            pub.record(plan, 'published', f'Backup: {pub.backup(plan)}')
            print('Published', NAME, plan['new'])
            return
    request = dict(id=uuid.uuid4().hex, release=plan, deadline=time.time() + args.minutes * 60)
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'PATH',
        'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMSPEC', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH'}}
    env['DSH_PROFILE_DIR'] = str(profile)
    child = launch([sys.executable, '-I', '-B', str(Path(__file__).resolve()), 'worker'], request, env)
    print(f"Waiting for Desktop exit: pid={child.pid} id={request['id']} expires={utc(request['deadline'])}")
    print('Receipt:', pub.status)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('ERROR:', exc, flush=True)
        sys.exit(1)
