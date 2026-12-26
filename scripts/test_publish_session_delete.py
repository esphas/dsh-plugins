"""Windows-only publication tests. All moves are inside an owned temporary directory."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch
import _winapi

sys.path.insert(0, str(Path(__file__).resolve().parent))
import publish_session_delete as release


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='dsh-publish-test-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.assertEqual(self.root.parent, Path(tempfile.gettempdir()).resolve())
        self.assertTrue(self.root.name.startswith('dsh-publish-test-'))
        (self.root / '.local-releases').mkdir()
        self.profile = self.root / 'desktop'
        self.pub = release.Publisher(self.root, self.profile)
        self.pub.link.parent.mkdir(parents=True)
        self.archive_dir = self.root / 'plugins' / release.NAME
        self.archive_dir.mkdir(parents=True)
        for folder, version in [(self.pub.current, '0.0.0'), (self.pub.next, '0.0.1')]:
            folder.mkdir()
            (folder / 'package.json').write_text(json.dumps(dict(name=release.NAME, version=version)))
        _winapi.CreateJunction(str(self.pub.current), str(self.pub.link))
        self.archive = self.archive_dir / f'{release.NAME}-0.0.1.tgz'
        with tarfile.open(self.archive, 'w:gz') as out:
            out.add(self.pub.next / 'package.json', arcname='package/package.json')
        self.plan = dict(self.pub.inspect(), id='test', deadline=time.time() + 10)

    def receipt(self):
        return json.loads(self.pub.status.read_bytes())

    def untouched(self):
        self.assertEqual(release.release_version(self.pub.link), '0.0.0')
        self.assertTrue(self.pub.next.is_dir())
        self.assertFalse(self.pub.backup(self.plan).exists())

    def test_exclusive(self):
        with self.pub.exclusive():
            with self.assertRaisesRegex(RuntimeError, 'already pending'):
                with self.pub.exclusive():
                    self.fail('Duplicate worker acquired lock')
        with self.pub.exclusive():
            self.untouched()

    def test_reject_existing_backup(self):
        self.pub.backup(self.plan).mkdir()
        with self.assertRaisesRegex(RuntimeError, 'Existing backup'):
            self.pub.verify(self.plan)

    def test_archive_identity(self):
        with self.assertRaisesRegex(RuntimeError, 'Unexpected candidate version'):
            self.pub.inspect('0.0.2')
        with self.assertRaisesRegex(RuntimeError, 'archive digest'):
            self.pub.inspect('0.0.1', '0' * 64)
        self.untouched()

    def test_no_links_in_release(self):
        _winapi.CreateJunction(str(self.pub.current), str(self.pub.next / 'unexpected'))
        with self.assertRaisesRegex(RuntimeError, 'Linked entry'):
            self.pub.inspect()
        self.untouched()

    def test_cancel_and_expiry(self):
        release.atomic_record(self.pub.cancel, {'id': 'test'})
        self.pub.waiting(self.plan, running=lambda: True)
        self.assertEqual(self.receipt()['state'], 'cancelled')
        self.pub.waiting(dict(self.plan, id='later', deadline=0), running=lambda: True)
        self.assertEqual(self.receipt()['state'], 'expired')
        self.untouched()

    def test_modified_candidate_never_executes(self):
        (self.pub.next / 'extra').write_bytes(b'changed')
        with patch.object(self.pub, 'smoke') as smoke, self.assertRaisesRegex(RuntimeError, 'does not match'):
            self.pub.waiting(self.plan, running=lambda: False, quiet=0, interval=0)
        smoke.assert_not_called()
        self.assertEqual(self.receipt()['state'], 'failed')
        self.untouched()

    def test_recheck_after_smoke(self):
        def change():
            (self.pub.current / 'extra').write_bytes(b'changed')
        with patch.object(self.pub, 'smoke', change), self.assertRaisesRegex(RuntimeError, 'changed since preflight'):
            self.pub.waiting(self.plan, running=lambda: False, quiet=0, interval=0)
        self.untouched()

    def test_reopened_desktop_aborts(self):
        states = iter([False, False, False, True])
        with patch.object(self.pub, 'smoke'), self.assertRaisesRegex(RuntimeError, 'restarted'):
            self.pub.waiting(self.plan, running=lambda: next(states), quiet=0, interval=0)
        self.untouched()

    def test_cancel_during_final_smoke(self):
        def cancel():
            release.atomic_record(self.pub.cancel, {'id': 'test'})
        with patch.object(self.pub, 'smoke', cancel):
            self.pub.waiting(self.plan, running=lambda: False, quiet=0, interval=0)
        self.assertEqual(self.receipt()['state'], 'cancelled')
        self.untouched()

    def test_smoke_failure_prevents_switch(self):
        with patch.object(self.pub, 'smoke', side_effect=RuntimeError('not ready')), self.assertRaisesRegex(RuntimeError, 'not ready'):
            self.pub.waiting(self.plan, running=lambda: False, quiet=0, interval=0)
        self.assertEqual(self.receipt()['state'], 'failed')
        self.untouched()

    def test_failed_rename_rolls_back(self):
        rename = Path.rename
        def fail(source, target):
            if source == self.pub.next:
                raise PermissionError('candidate locked')
            return rename(source, target)
        with patch.object(Path, 'rename', fail), self.assertRaises(PermissionError):
            self.pub.switch(self.plan, lambda: None)
        self.untouched()

    def test_postcheck_rolls_back(self):
        real = release.snapshot
        def mismatch(path):
            return {} if path == self.pub.current and self.pub.backup(self.plan).exists() else real(path)
        with patch.object(release, 'snapshot', mismatch), patch.object(release, 'desktop_running', return_value=False):
            with self.assertRaisesRegex(RuntimeError, 'Post-switch'):
                self.pub.switch(self.plan, lambda: None)
        self.untouched()

    def test_independent_worker_with_real_release(self):
        # Copy the publisher and actual packed candidate, never the user's profile.
        source = release.ROOT / '.local-releases' / (release.NAME + '.next')
        if not source.exists():
            source = source.with_name(release.NAME)
        release.snapshot(source)
        version = release.release_version(source)
        shutil.copytree(source, self.pub.next, dirs_exist_ok=True)
        archive = release.ROOT / 'plugins' / release.NAME / f'{release.NAME}-{version}.tgz'
        shutil.copyfile(archive, self.archive_dir / archive.name)
        plan = self.pub.inspect()
        scripts = self.root / 'scripts'
        scripts.mkdir()
        shutil.copyfile(release.__file__, scripts / 'publish_session_delete.py')
        shutil.copyfile(release.ROOT / 'scripts/local-bundles.json', scripts / 'local-bundles.json')
        # Only the fixture substitutes a Desktop lifetime marker. No production override.
        fixture = scripts / 'fixture.py'
        fixture.write_text('\n'.join([
            'import sys, os', 'from pathlib import Path',
            'sys.path.insert(0,str(Path(__file__).parent))',
            'import publish_session_delete as p',
            'p.__file__ = __file__',
            "os.environ['DSH_PROFILE_DIR'] = str(p.ROOT / 'desktop')",
            "p.desktop_running = lambda: (p.ROOT / 'running').exists()",
            'p.main()',
        ]), encoding='utf-8')
        marker = self.root / 'running'
        marker.touch()
        launcher = subprocess.run([sys.executable, '-I', '-B', fixture, 'arm', '--version', version,
                                   '--sha256', plan['sha256'], '--minutes', '1'], capture_output=True, timeout=75)
        self.assertEqual(launcher.returncode, 0, (launcher.stdout, launcher.stderr))
        waiting = self.receipt()
        self.assertEqual(waiting['state'], 'waiting')
        self.assertTrue(waiting['independent'])
        self.untouched()
        # The launcher has returned. The worker must still exist and hold the lock.
        handle = _winapi.OpenProcess(0x00100000, False, waiting['pid'])  # SYNCHRONIZE
        try:
            self.assertEqual(_winapi.WaitForSingleObject(handle, 0), 258)
            with self.assertRaisesRegex(RuntimeError, 'already pending'):
                with self.pub.exclusive():
                    self.fail('Worker did not retain the lock')
            marker.rename(self.root / 'closed')
            self.assertEqual(_winapi.WaitForSingleObject(handle, 75000), 0)
        finally:
            _winapi.CloseHandle(handle)
        result = self.receipt()
        self.assertEqual(result['state'], 'published', result)
        self.assertEqual(result['id'], waiting['id'])
        self.assertEqual(release.digest(release.snapshot(self.pub.current)), plan['after'])
        self.assertEqual(release.release_version(self.pub.link), version)
        self.assertEqual(release.release_version(self.pub.backup(plan)), '0.0.0')
        self.assertFalse(self.pub.next.exists())
        print(f'PASS: launcher exited before worker {waiting["pid"]}; isolated {version} published; backup intact.')


if __name__ == '__main__':
    unittest.main(verbosity=2)
