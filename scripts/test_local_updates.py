"""Run with bundled Python 3.12 on Windows. All mutations use private release/profile trees."""
import _winapi as api
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import unittest
import uuid
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import local_updates as u
import desktop_lifecycle as d

COMPOSER = 'dsh-composer-enter-bindings'


class WorkerTests(unittest.TestCase):
    def test_only_shared_shell_job_without_kill_or_other_limits(self):
        me = os.getpid()
        shell = me + 1
        self.assertTrue(d.shared_shell_job(0x1800, {me, shell}, shell))
        for flags in (0, 0x2800, 0x3800, 0x1801):
            self.assertFalse(d.shared_shell_job(flags, {me, shell}, shell))
        for members in ({me}, {shell}, set()):
            self.assertFalse(d.shared_shell_job(0x1800, members, shell))


class QueueFixture(unittest.TestCase):
    def setUp(self):
        # TemporaryDirectory uses an owner-only ACL on Windows. Use an independent
        # sibling with normal inherited permissions, just like the two real candidates.
        parent = u.ROOT / '.local-releases'
        u.physical(parent)
        self.root = parent / ('dsh-batch-test-' + uuid.uuid4().hex)
        self.root.mkdir()
        def cleanup():
            self.assertEqual(self.root.resolve(strict=True), self.root)
            self.assertEqual(self.root.parent, parent)
            self.assertTrue(self.root.name.startswith('dsh-batch-test-'))
            shutil.rmtree(self.root)
        self.addCleanup(cleanup)
        self.profile = self.root / 'desktop'
        (self.root / '.local-releases').mkdir()
        (self.profile / 'node_modules').mkdir(parents=True)
        self.q = u.Queue(self.root, self.profile)
        self.pins = {}
        self.scripts = self.root / 'scripts'
        self.scripts.mkdir()
        for name in ('check-local-links.mjs', 'local-bundles.json', 'local_updates.py', 'desktop_lifecycle.py', 'publish_session_delete.py'):
            shutil.copyfile(u.ROOT / 'scripts' / name, self.scripts / name)

    def pack_source(self, name=COMPOSER):
        # Only pack the requested plugin into this fixture, never a real release.
        pub = self.q.pubs[name]
        source = u.ROOT / 'plugins' / name
        version = u.release_version(source, name)
        dest = self.root / 'plugins' / name
        dest.mkdir(parents=True)
        deps = Path(sys.executable).parents[1]
        subprocess.run([deps / 'node/bin/node.exe', deps / 'pnpm/bin/pnpm.mjs', 'pack', '--pack-destination', dest],
                       cwd=source, check=True, timeout=45, stdout=subprocess.DEVNULL)
        archive = dest / f'{name}-{version}.tgz'
        with tarfile.open(archive, 'r:gz') as package:
            for member in package:
                self.assertTrue(member.isfile() and member.name.startswith('package/'))
                package.extract(member, dest, filter='data')
        shutil.copytree(dest / 'package', pub.next)
        pub.current.mkdir()
        (pub.current / 'package.json').write_text(json.dumps(dict(name=name, version='0.0.0')))
        api.CreateJunction(str(pub.current), str(pub.link))
        self.pins[name] = (version, hashlib.sha256(archive.read_bytes()).hexdigest())


class ReviewTests(QueueFixture):
    def test_session_delete_uses_single_entry_and_scoped_checks(self):
        name = 'dsh-session-delete'
        self.assertEqual(u.BUNDLES[name]['entries'], {'session-deletion': '.'})
        self.assertEqual(u.infer_scope(self.q.pubs[name], ['dist/client.js']), 'client')
        self.assertEqual(u.review_plan(name, 'upstream', 'both')['smoke'], 'link')
        self.assertEqual(u.review_plan(name, 'local', 'metadata')['smoke'], 'link')
        for scope in ('compat', 'host', 'both'):
            self.assertEqual(u.review_plan(name, 'local', scope)['smoke'], 'package')

    def test_diagnose_separates_release_and_checkout(self):
        pub = self.q.pubs[COMPOSER]
        pub.current.mkdir()
        api.CreateJunction(str(pub.current), str(pub.link))
        source = self.root / 'plugins' / COMPOSER / 'package.json'
        source.parent.mkdir(parents=True)
        old = dict(name=COMPOSER, version='0.1.1', engines={'dsh': '=0.1.0'})
        (pub.current / 'package.json').write_text(json.dumps(old))
        source.write_text(json.dumps(dict(old, version='0.1.2', engines={'dsh': '*'})))
        item = self.q.diagnose()['packages'][COMPOSER]
        self.assertFalse(item['admitted'])
        self.assertEqual(item['unmet'], {'engines.dsh': '=0.1.0'})
        self.assertTrue(item['sourceManifest']['admitted'])
        self.assertEqual(item['sourceManifest']['version'], '0.1.2')
        source.write_text('not JSON')
        self.assertIn('error', self.q.diagnose()['packages'][COMPOSER]['sourceManifest'])
        self.assertNotIn('sourceManifest', self.q.installed_compatibility()['packages'][COMPOSER])

    def test_scope_and_origin(self):
        self.pack_source()
        pub = self.q.pubs[COMPOSER]
        manifest = u.read(pub.next / 'package.json')
        (pub.current / 'package.json').write_text(json.dumps(dict(manifest, version='0.0.0')))
        self.assertEqual(u.infer_scope(pub, ['package.json', 'README.md', 'test/plan.test.mjs']), 'metadata')
        self.assertEqual(u.infer_scope(pub, ['client.js', 'locale/en.json']), 'client')
        self.assertEqual(u.infer_scope(pub, ['index.js', 'client.js']), 'both')
        (pub.current / 'package.json').write_text(json.dumps(dict(manifest, engines={'dsh': '=0.1.0'}, version='0.0.0')))
        self.assertEqual(u.infer_scope(pub, ['package.json']), 'compat')
        with patch.object(u.Publisher, 'smoke') as smoke, patch.object(u, 'linked_check', return_value='linked') as links:
            data = self.q.stage(self.pins, '0.4.0-rc.1', reviews={COMPOSER: ('upstream', 'client')})
            smoke.assert_not_called()
            links.assert_called_once()
            self.assertEqual(data['checks']['packages'][COMPOSER]['smoke'], 'link')
            data['checks']['packages'][COMPOSER]['smoke'] = 'package'
            self.q.write(data, 'pending')
            with self.assertRaisesRegex(RuntimeError, 'Transaction changed'):
                self.q.load()

    def test_quick_candidate_checks(self):
        # Only the locally reviewed desktop tool needs its quick check.
        self.pack_source('dsh-session-delete')
        self.pack_source('multiverse')
        # The artifact may have been compiled on a different compatible Desktop.
        runtime = self.q.installed_compatibility()['version']
        data = self.q.stage(self.pins, runtime, reviews={'dsh-session-delete': ('upstream', 'auto'),
                                                        'multiverse': ('local', 'compat')})
        desktop, linked = data['preflight']
        self.assertIn('private desktop, cwd', desktop)
        self.assertNotIn('job_kill', desktop)
        self.assertIn('2 linked entries', linked)

    def test_composer_compat(self):
        self.pack_source()
        runtime = self.q.installed_compatibility()['version']
        data = self.q.stage(self.pins, runtime, reviews={COMPOSER: ('local', 'compat')})
        self.assertIn('apply: all assertions passed', data['preflight'][0])
        self.assertIn('1 linked entries', data['preflight'][-1])


class BatchTests(QueueFixture):
    def setUp(self):
        super().setUp()
        for name in ('dsh-session-delete', 'multiverse'):
            pub = self.q.pubs[name]
            src = u.ROOT / '.local-releases' / name
            candidate = src.with_name(name + '.next')
            if not candidate.is_dir():
                candidate = src
            u.snapshot(candidate)
            version = u.release_version(candidate, name)
            archive = u.ROOT / 'plugins' / name / f'{name}-{version}.tgz'
            dest = self.root / 'plugins' / name / archive.name
            dest.parent.mkdir(parents=True)
            shutil.copyfile(archive, dest)
            shutil.copytree(candidate, pub.next)
            if candidate != src and src.exists():
                u.snapshot(src)
                shutil.copytree(src, pub.current)
            else:
                # A fresh checkout can have a tested .next but no first binding yet.
                pub.current.mkdir()
                (pub.current / 'package.json').write_text(json.dumps(dict(name=name, version='0.0.0')))
            api.CreateJunction(str(pub.current), str(pub.link))
            self.pins[name] = (version, hashlib.sha256(dest.read_bytes()).hexdigest())
        self.runtime = self.q.installed_compatibility()['version']

    def stage(self):
        with patch.object(u.Queue, 'smoke', return_value=['fixture']):
            return self.q.stage(self.pins, self.runtime)

    def check(self, data, state):
        for pub, item in self.q.pairs(data):
            self.assertEqual(u.layout(pub, item), state)

    @contextmanager
    def offline(self):
        with patch.object(d, 'require_closed'), patch.object(u, 'linked_check', return_value='fixture'), \
                patch.object(u.Publisher, 'smoke', return_value='fixture'):
            yield

    def test_persistent_queue_duplicate_exclusion_and_cancel(self):
        data = self.stage()
        self.assertNotIn('deadline', data)
        other = u.Queue(self.root, self.profile)
        self.assertEqual(other.status()['state'], 'pending')
        with self.assertRaisesRegex(RuntimeError, 'Unfinished'):
            self.stage()
        with self.assertRaisesRegex(RuntimeError, 'Stale'):
            other.cancel('wrong-id')
        with self.assertRaisesRegex(RuntimeError, 'managed update'):
            other.pubs[u.ALLOWED[0]].check_legacy_access()
        other.cancel(data['id'])
        self.assertEqual(self.q.status()['state'], 'cancelled')
        self.check(data, 'original')
        self.assertNotEqual(self.stage()['id'], data['id'])
        self.assertEqual(u.read(self.q.folder / (data['id'] + '.json'))['state'], 'cancelled')

    def test_failed_second_rename_restores_both(self):
        data = self.stage()
        original = Path.rename
        def rename(src, dst):
            if src == self.q.pubs['multiverse'].next:
                raise PermissionError('second plugin locked')
            return original(src, dst)
        with self.offline(), patch.object(Path, 'rename', rename), self.assertRaises(PermissionError):
            self.q.commit(data, lambda: None)
        self.check(data, 'original')
        self.assertEqual(self.q.status()['state'], 'rolled-back')

    def test_crash_between_renames_recovery(self):
        data = self.stage()
        self.q.write(data, 'committing')
        for pub, item in self.q.pairs(data):
            self.assertEqual(u.layout(pub, item), 'original')
            pub.current.rename(pub.backup(item))
            if pub.name != 'multiverse':
                pub.next.rename(pub.current)
        restarted = u.Queue(self.root, self.profile)
        self.assertEqual(restarted.status()['state'], 'interrupted')
        with self.offline():
            restarted.recover(data['id'])
        self.assertEqual(restarted.status()['state'], 'rolled-back')
        self.check(data, 'original')

    def test_reject_unknown_layout(self):
        data = self.stage()
        self.q.write(data, 'committing')
        (self.q.pubs['multiverse'].current / 'unexpected').write_text('foreign')
        with self.offline(), self.assertRaisesRegex(RuntimeError, 'Unexpected directory'):
            self.q.recover(data['id'])
        self.assertTrue(all(p.current.exists() and p.next.exists() for p, _ in self.q.pairs(data)))

    def test_changed_desktop_and_candidate_do_not_execute(self):
        data = self.stage()
        with patch.object(u, 'installation', return_value=[]), self.assertRaisesRegex(RuntimeError, 'Desktop installation'):
            self.q.verify(data)
        (self.q.pubs['multiverse'].next / 'extra').write_text('not pinned')
        with patch.object(d, 'require_closed'), patch.object(u.Publisher, 'smoke') as smoke, self.assertRaisesRegex(RuntimeError, 'does not match'):
            self.q.commit(data, lambda: None)
        smoke.assert_not_called()
        self.assertEqual(self.q.status()['state'], 'blocked')

    def test_failed_preflight_never_queued(self):
        with patch.object(u.Publisher, 'smoke', side_effect=RuntimeError('not ready')), self.assertRaisesRegex(RuntimeError, 'not ready'):
            self.q.stage(self.pins, self.runtime)
        self.assertEqual(self.q.status()['state'], 'empty')

    def test_only_stage_executes_functional_checks(self):
        with patch.object(u.Publisher, 'smoke', return_value='ok') as smoke, \
                patch.object(u, 'linked_check', wraps=u.linked_check) as linked, patch.object(d, 'require_closed'):
            data = self.q.stage(self.pins, self.runtime,
                                reviews={'multiverse': ('local', 'host'), 'dsh-session-delete': ('local', 'host')})
            self.q.commit(data, lambda: None)
            self.assertEqual([call.kwargs['quick'] for call in smoke.call_args_list], [False, True])
            linked.assert_called_once()
            self.assertIn('2 linked entries', data['preflight'][-1])
            self.assertEqual(self.q.status()['state'], 'applied')

    def test_early_relaunch(self):
        data = self.stage()
        with self.offline(), patch.object(d, 'require_closed', side_effect=[None, RuntimeError('early restart')]), self.assertRaisesRegex(RuntimeError, 'early restart'):
            self.q.commit(data, lambda: None)
        self.check(data, 'original')
        self.assertEqual(self.q.status()['state'], 'blocked')
        self.assertEqual([r['event'] for r in self.q.status()['events']][-2:], ['verifying', 'blocked'])

    def test_retry_keeps_previous_blocker(self):
        data = self.stage()
        data.pop('events')
        data.update(state='blocked', detail='prior attempt', attempt='previous')
        self.q.write(data, 'waiting', attempt='next')
        previous, current = self.q.status()['events']
        self.assertEqual((previous['detail'], previous['attempt']), ('prior attempt', 'previous'))
        self.assertEqual((current['event'], current['attempt']), ('waiting', 'next'))
        with patch.object(d, 'process_tree', return_value={42: (33, 'multiverse.exe')}):
            with self.assertRaisesRegex(RuntimeError, 'multiverse.exe pid=42 parent=33'):
                d.require_closed()

    def test_stale_receipt(self):
        data = self.stage()
        data['items']['multiverse']['old'] = '../other'
        self.q.write(data, 'pending')
        with self.assertRaisesRegex(RuntimeError, 'Transaction changed'):
            self.q.load()

    def test_registry_and_unknown_package(self):
        for pattern in ('*/package.json', '@*/*/package.json'):
            for package in (u.ROOT / 'plugins').glob(pattern):
                self.assertIn(u.read(package)['name'], u.ALLOWED)
        with self.assertRaisesRegex(RuntimeError, 'supported plugin'):
            self.q.stage({'unknown': ('1.0.0', '0' * 64)}, self.runtime)
        with self.assertRaisesRegex(RuntimeError, 'Unknown local bundle'):
            u.Publisher(self.root, self.profile, '../other')
        data = self.stage()
        registry = self.scripts / 'local-bundles.json'
        registry.write_text(json.dumps({'another': {'entries': {'other': '.'}}}))
        with self.assertRaisesRegex(RuntimeError, 'registry changed'):
            self.q.verify(data)
        registry.write_text(json.dumps({'../other': {'entries': {'other': '.'}}}))
        with self.assertRaisesRegex(RuntimeError, 'Unsafe local package'):
            u.registered_bundles(registry)
        registry.write_text('{"x":{"entries":{"row":".","row":"./other"}}}')
        with self.assertRaisesRegex(RuntimeError, 'Duplicate key'):
            u.registered_bundles(registry)
        registry.write_text(json.dumps({'x': {'entries': {'row': '../other'}}}))
        with self.assertRaisesRegex(RuntimeError, 'Host entry'):
            u.registered_bundles(registry)

    def test_shortcut_only_and_mixed_without_core(self):
        self.pack_source()
        data = self.q.stage({COMPOSER: self.pins[COMPOSER]}, self.runtime)
        self.assertIn('apply: all assertions passed', data['preflight'][0])
        self.assertIn('1 linked entries', data['preflight'][-1])
        self.q.cancel(data['id'])
        with self.assertRaisesRegex(RuntimeError, 'managed update'):
            self.q.pubs['dsh-session-delete'].check_legacy_access()
        log = u.linked_check(self.root, [self.q.pubs[COMPOSER], self.q.pubs['multiverse']], self.runtime)
        self.assertIn('2 linked entries', log)

    def test_third_rename_restores_every_plugin(self):
        self.pack_source()
        data = self.stage()
        original = Path.rename
        def rename(src, dst):
            if src == self.q.pubs[COMPOSER].next:
                raise PermissionError('third plugin locked')
            return original(src, dst)
        with self.offline(), patch.object(Path, 'rename', rename), self.assertRaises(PermissionError):
            self.q.commit(data, lambda: None)
        self.check(data, 'original')
        self.assertEqual(self.q.status()['state'], 'rolled-back')

    def test_diagnostic_and_validator_pin(self):
        data = self.stage()
        report = self.q.diagnose()
        self.assertEqual(report['version'], self.runtime)
        self.assertTrue(report['sameInstallation'])
        for name, item in data['items'].items():
            self.assertEqual(report['packages'][name]['target'], item['new'])
        script = self.scripts / 'check-local-links.mjs'
        with script.open('a') as file:
            file.write('// changed')
        with self.assertRaisesRegex(RuntimeError, 'validator changed'):
            self.q.verify(data)

    def test_single_package_and_live_confirmation(self):
        self.pins.pop('multiverse')
        data = self.stage()
        data['target'] = {'pid': 1, 'created': 3}
        with self.offline():
            self.q.commit(data, lambda: None)
        self.assertEqual(self.q.status()['state'], 'applied')
        with patch.object(d, 'target', return_value=data['target']), self.assertRaisesRegex(RuntimeError, 'new runtime'):
            self.q.confirm(data['id'])
        with patch.object(d, 'target', return_value={'pid': 2, 'created': 4}):
            self.q.confirm(data['id'])
        self.assertEqual(self.q.status()['state'], 'confirmed')
        self.assertTrue(self.q.pubs['multiverse'].next.is_dir())

    def test_supersede_only_refused_after_desktop_change(self):
        data = self.stage()
        txid = data['id']
        with self.assertRaisesRegex(RuntimeError, 'Not awaiting'):
            self.q.supersede(txid)
        with self.offline():
            self.q.commit(data, lambda: None)
        with self.assertRaisesRegex(RuntimeError, 'has not changed'):
            self.q.supersede(txid)
        report = dict(version=self.runtime, packages={name: dict(version=item['new'], admitted=True)
                                                     for name, item in data['items'].items()})
        with patch.object(u, 'installation', return_value=['new']), \
                patch.object(self.q, 'installed_compatibility', return_value=report):
            with self.assertRaisesRegex(RuntimeError, 'version has not changed'):
                self.q.supersede(txid)
            report['version'] = '9.0.0'
            with self.assertRaisesRegex(RuntimeError, 'No bundle'):
                self.q.supersede(txid)
            report['packages']['multiverse']['admitted'] = False
            pub = self.q.pubs['multiverse']
            backup = pub.backup(data['items']['multiverse'])
            original_snapshot = u.snapshot
            with patch.object(u, 'snapshot', side_effect=lambda p: {} if p == backup else original_snapshot(p)):
                with self.assertRaisesRegex(RuntimeError, 'Unexpected directory'):
                    self.q.supersede(txid)
            self.assertEqual(self.q.status()['state'], 'applied')
            self.q.supersede(txid)
        receipt = self.q.load(txid)
        self.assertEqual(receipt['state'], 'superseded')
        self.assertEqual(receipt['events'][:-1], data['events'])
        self.check(receipt, 'updated')
        with self.assertRaisesRegex(RuntimeError, 'Not awaiting'):
            self.q.confirm(txid)

    def test_cancel_during_validation(self):
        data = self.stage()
        with self.offline():
            self.q.commit(data, lambda: (_ for _ in ()).throw(d.Cancelled()))
        self.assertEqual(self.q.status()['state'], 'cancelled')
        self.check(data, 'original')

    def test_relaunch_uses_official_exe_once_and_clean_environment(self):
        with patch.object(d, 'require_closed'), patch.object(d.subprocess, 'Popen') as popen:
            d.reopen()
            popen.assert_called_once()
            self.assertEqual(popen.call_args.args[0], [u.EXE])
            self.assertNotIn('ELECTRON_RUN_AS_NODE', popen.call_args.kwargs['env'])
        with patch.object(d, 'require_closed', side_effect=RuntimeError('other instance')), patch.object(d.subprocess, 'Popen') as blocked:
            with self.assertRaisesRegex(RuntimeError, 'other instance'):
                d.reopen()
            blocked.assert_not_called()

    def exercise_worker(self, cancel):
        # Real detached worker and OS process-exit event. A private Python process stands in
        # for the Desktop lifetime; the launch callback records the order, never opens DSH.
        data = self.stage()
        fixture = self.scripts / 'fixture.py'
        fixture.write_text('\n'.join([
            'import sys,os,json', 'from pathlib import Path',
            'sys.path.insert(0,str(Path(__file__).resolve().parent))',
            'import local_updates as u, desktop_lifecycle as d',
            "assert u.ROOT.name.startswith('dsh-batch-test-')",
            'u.__file__ = __file__',
            "profile = u.ROOT / 'desktop'",
            'q = u.Queue(u.ROOT,profile)',
            'd.EXE = Path(sys.executable)',
            'd.desktop_ids = lambda tree: set()',
            'd.require_closed = lambda: None',
            'def reopened():',
            '    assert q.load()["state"] == "applied"',
            '    assert all(u.layout(p,i)=="updated" for p,i in q.pairs(q.load()))',
            '    return 12345',
            'd.reopen = reopened',
            "if sys.argv[1]=='worker':",
            '    q.worker(json.loads(sys.stdin.readline()))',
            'else:',
            '    pid=int(sys.argv[1])',
            '    h=d.api.OpenProcess(d.QUERY_LIMITED,False,pid)',
            '    d.target=lambda:dict(pid=pid,created=d.identify(h))',
            "    print(q.arm(q.load()['id'], True))",
        ]), encoding='utf-8')
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', 'import sys;sys.stdin.read()'], stdin=subprocess.PIPE) as demo:
            result = subprocess.run([sys.executable, '-I', '-B', fixture, str(demo.pid)], capture_output=True, timeout=25)
            self.assertEqual(result.returncode, 0, (result.stdout, result.stderr))
            waiting = self.q.status()
            self.assertTrue(waiting['locked'] and waiting['independent'])
            self.assertEqual(waiting['state'], 'waiting')
            self.check(data, 'original')
            worker = api.OpenProcess(d.SYNCHRONIZE, False, waiting['pid'])
            try:
                if cancel:
                    self.q.cancel(data['id'])
                else:
                    demo.stdin.close()
                self.assertEqual(api.WaitForSingleObject(worker, 180000), 0)
            finally:
                api.CloseHandle(worker)
            final = self.q.status()
            self.assertFalse(final['locked'])
            if cancel:
                self.assertEqual(final['state'], 'cancelled', final)
                self.check(data, 'original')
                self.assertNotIn('launchedPid', final)
            else:
                self.assertEqual(final['state'], 'applied', final)
                self.assertEqual(final.get('launchedPid'), 12345, final)
                self.assertEqual([r['event'] for r in final['events']], [
                    'pending', 'waiting', 'target-exited', 'verifying', 'committing',
                    *('switched:' + name for name in self.pins), 'applied', 'reopen-launched'])
                self.assertIn('digests match preflight', final['verification'][-1])
                self.assertEqual(final['preflight'], data['preflight'])
                self.check(data, 'updated')

    def test_detached_cancel(self):
        self.exercise_worker(True)

    def test_detached_real_candidates(self):
        self.exercise_worker(False)

    def test_detached_three_candidates(self):
        self.pack_source()
        self.exercise_worker(False)


if __name__ == '__main__':
    unittest.main(verbosity=2)
