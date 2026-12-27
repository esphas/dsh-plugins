"""Windows notifications for a single, explicitly selected Desktop lifetime."""
import _winapi as api
import contextlib
import ctypes as ct
from ctypes import wintypes as win
import os
from pathlib import Path
import subprocess

from publish_session_delete import EXE, KERNEL as k, in_job, process_tree, require

SYNCHRONIZE = 0x100000
QUERY_LIMITED = 0x1000
k.CreateEventW.restype = k.OpenEventW.restype = win.HANDLE


class Cancelled(Exception):
    pass


def cancel_name(token):
    return 'Local\\DSHLocalUpdate-' + token


def signal_cancel(token):
    handle = k.OpenEventW(2, False, cancel_name(token))  # EVENT_MODIFY_STATE
    if not handle:
        raise ct.WinError(ct.get_last_error())
    try:
        if not k.SetEvent(win.HANDLE(handle)):
            raise ct.WinError(ct.get_last_error())
    finally:
        api.CloseHandle(handle)


def desktop_ids(tree):
    return {pid for pid, (_, name) in tree.items() if name.casefold() == EXE.name.casefold()}


def describe(tree, pids):
    # Use the same snapshot as the guard, even if a process dies immediately afterwards.
    return ', '.join(f'{tree[pid][1]} pid={pid} parent={tree[pid][0]}' for pid in sorted(pids))


def require_closed():
    tree = process_tree()
    busy = desktop_ids(tree) | {pid for pid, (_, name) in tree.items() if name.casefold() == 'multiverse.exe'}
    require(not busy, f'Desktop or Multiverse still active: {describe(tree, busy)}')


def shared_shell_job(flags, members, shell_pid):
    # Only BREAKAWAY_OK | SILENT_BREAKAWAY_OK. Reject KILL_ON_JOB_CLOSE,
    # additional limits and any job not shared with the Windows shell.
    return flags == 0x1800 and os.getpid() in members and shell_pid in members


def independent_worker():
    if not in_job():
        return True
    # On some Windows desktops even a detached breakaway child stays in a
    # session-wide job. NULL queries the innermost job, not an ancestor.
    limits = ct.create_string_buffer(144)  # JOBOBJECT_EXTENDED_LIMIT_INFORMATION (Win64)
    ids = (ct.c_size_t * 8192)()  # two DWORD counts followed by ULONG_PTR[]
    if not k.QueryInformationJobObject(None, 9, limits, ct.sizeof(limits), None):
        return False
    if not k.QueryInformationJobObject(None, 3, ids, ct.sizeof(ids), None):
        return False
    flags = win.DWORD.from_buffer(limits, 16).value
    count = win.DWORD.from_buffer(ids, 4).value
    offset = 8 // ct.sizeof(ct.c_size_t)
    members = set(ids[offset:offset + count])
    shell = Path(os.environ['SystemRoot']) / 'System32/ShellHost.exe'
    for pid, (_, name) in process_tree().items():
        if name.lower() != 'shellhost.exe' or not shared_shell_job(flags, members, pid):
            continue
        handle = api.OpenProcess(QUERY_LIMITED, False, pid)
        try:
            buf = ct.create_unicode_buffer(32768)
            length = win.DWORD(len(buf))
            if k.QueryFullProcessImageNameW(win.HANDLE(handle), 0, buf, ct.byref(length)) and Path(buf.value) == shell:
                return True
        finally:
            api.CloseHandle(handle)
    return False


def identify(handle):
    buf = ct.create_unicode_buffer(32768)
    length = win.DWORD(len(buf))
    stamps = (ct.c_ulonglong * 4)()
    if not k.QueryFullProcessImageNameW(win.HANDLE(handle), 0, buf, ct.byref(length)):
        raise ct.WinError(ct.get_last_error())
    if not k.GetProcessTimes(win.HANDLE(handle), *(ct.byref(stamps, i * 8) for i in range(4))):
        raise ct.WinError(ct.get_last_error())
    require(Path(buf.value) == EXE, 'Not the installed Desktop')
    return stamps[0]


def target():
    # Do not guess from the newest Electron process; the CLI, Host and GPU have the same name.
    tree = process_tree()
    ids = desktop_ids(tree)
    roots = [pid for pid in ids if tree[pid][0] not in ids]
    require(len(roots) == 1, f'Expected one Desktop process tree; roots: {roots}')
    pid = roots[0]
    require(any(parent == pid for parent, _ in tree.values()), 'Missing Desktop children')
    handle = api.OpenProcess(SYNCHRONIZE | QUERY_LIMITED, False, pid)
    try:
        return {'pid': pid, 'created': identify(handle)}
    finally:
        api.CloseHandle(handle)


class ExitWatch(contextlib.ExitStack):
    """Wait on kernel objects, never on a time window. A replacement Desktop is not our target."""

    def bind(self, token, selected):
        ct.set_last_error(0)
        handle = k.CreateEventW(None, True, False, cancel_name(token))
        if not handle:
            raise ct.WinError(ct.get_last_error())
        exists = ct.get_last_error() == 183
        self.callback(api.CloseHandle, handle)
        require(not exists, 'Cancellation event already exists')
        self.cancel = handle
        self.pid = selected['pid']
        self.main = api.OpenProcess(SYNCHRONIZE | QUERY_LIMITED, False, self.pid)
        self.callback(api.CloseHandle, self.main)
        require(identify(self.main) == selected['created'], 'Desktop instance changed')
        self.original = desktop_ids(process_tree())

    def check(self):
        if api.WaitForSingleObject(self.cancel, 0) == 0:
            raise Cancelled('Cancelled before committing')

    def wait(self, on_exit=None):
        if api.WaitForMultipleObjects([self.cancel, self.main], False, api.INFINITE) == 0:
            raise Cancelled('Cancelled while waiting for Desktop')
        # Existing helper processes can briefly outlive the main process. Never follow
        # a second launch. A new or unknown process blocks the transaction instead.
        tree = process_tree()
        remaining = desktop_ids(tree)
        if on_exit:
            on_exit(describe(tree, remaining))
        unexpected = remaining - self.original
        require(not unexpected, f'New Desktop process detected: {describe(tree, unexpected)}')
        for pid in remaining:
            try:
                proc = api.OpenProcess(SYNCHRONIZE | QUERY_LIMITED, False, pid)
            except OSError as error:
                if error.winerror == 87:  # process already gone
                    continue
                raise
            try:
                identify(proc)
                if api.WaitForMultipleObjects([self.cancel, proc], False, api.INFINITE) == 0:
                    raise Cancelled('Cancelled while waiting for Desktop helpers')
            finally:
                api.CloseHandle(proc)
        require_closed()


def user_environment():
    # The Agent shell contains ELECTRON_RUN_AS_NODE=1 and session-specific DSH variables.
    # Start Desktop with a fresh user environment rather than cloning the Agent's environment.
    token = win.HANDLE()
    env = ct.c_void_p()
    advapi = ct.WinDLL('advapi32', use_last_error=True)
    userenv = ct.WinDLL('userenv', use_last_error=True)
    if not advapi.OpenProcessToken(win.HANDLE(-1), 0x000a, ct.byref(token)):
        raise ct.WinError(ct.get_last_error())
    try:
        if not userenv.CreateEnvironmentBlock(ct.byref(env), token, False):
            raise ct.WinError(ct.get_last_error())
        result = {}
        ptr = env.value
        while row := ct.wstring_at(ptr):
            key, _, value = row.partition('=')
            if key and key.upper() not in ('ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'):
                result[key] = value
            ptr += len(row.encode('utf-16-le', 'surrogatepass')) + 2
        return result
    finally:
        if env.value:
            userenv.DestroyEnvironmentBlock(env)
        k.CloseHandle(token)


def reopen():
    env = user_environment()
    require_closed()
    # Fixed official executable, no arbitrary command, shortcut, auto-start or retry.
    return subprocess.Popen([EXE], cwd=EXE.parent, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True).pid
