"""Persistent, opt-in batches for registered Windows Desktop bundles. No startup hooks."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
import desktop_lifecycle as desktop
from publish_session_delete import (BUNDLES, EXE, ROOT, Publisher, atomic_record, digest,
                                    launch, physical, registered_bundles, release_version, require, snapshot, utc)

ALLOWED = tuple(BUNDLES)
FINAL = {'confirmed', 'cancelled', 'rolled-back', 'superseded'}
STAGED = {'pending', 'waiting', 'verifying', 'blocked'}
DIRTY = {'committing', 'rolling-back', 'recovery-required'}
ANCHOR = EXE.parent / 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'


def read(path):
    physical(path)
    return json.loads(path.read_bytes())


def installation():
    # A replacement Desktop (even a different build of the same version) needs review.
    def identity(path):
        s = path.stat()
        return [s.st_size, s.st_mtime_ns, s.st_ino]
    return [identity(EXE), identity(EXE.parent / 'resources/app.asar')]


def validator(root):
    script = root / 'scripts/check-local-links.mjs'
    physical(script)
    registry = root / 'scripts/local-bundles.json'
    require(registered_bundles(registry) == BUNDLES, 'Bundle registry changed; audit again')
    return digest([script.read_text(encoding='utf-8'), registry.read_text(encoding='utf-8')])


def plan_digest(data):
    # Keep completed receipts written before scoped reviews readable.
    fields = [data[k] for k in ('id', 'profile', 'runtime', 'install', 'validator', 'items')]
    if 'checks' in data:
        fields.append(data['checks'])
    return digest(fields)


def infer_scope(pub, changes):
    """Compare shipped files with the actual release, not merely HEAD~1."""
    areas = set()
    for path in changes:
        if path == 'package.json':
            old, new = (read(folder / path) for folder in (pub.current, pub.next))
            keys = {k for k in old.keys() | new.keys() if old.get(k) != new.get(k)}
            keys -= {'version', 'description', 'license', 'scripts', 'files', 'devDependencies'}
            if keys:
                areas.add('compat' if keys <= {'engines', 'peerDependencies', 'peerDependenciesMeta'} else 'host')
        elif path.startswith(('test/', 'docs/', 'locale/')) or path.endswith(('.md', '.map')) or path in ('NOTICE', 'icon.svg'):
            continue
        elif path.startswith(('scripts/smoke-', 'scripts/test-')):
            continue
        elif path == 'client.js' or path.startswith(('client-', 'client/')):
            areas.add('client')
        else:
            areas.add('host')
    if 'client' in areas and len(areas) > 1:
        return 'both'
    return next((area for area in ('host', 'compat', 'client') if area in areas), 'metadata')


def review_plan(name, source, scope, integration=False):
    require(source in ('upstream', 'local'), f'Unknown source: {source}')
    require(scope in ('metadata', 'compat', 'client', 'host', 'both'), f'Unknown scope: {scope}')
    confidence = BUNDLES[name].get('confidence', 'low')
    host = scope in ('host', 'both', 'compat')
    smoke = 'link'
    if name == 'dsh-session-delete':
        # Even a UI-only release ships replacement providers. Exercise their
        # startup once, but don't submit a deletion for unrelated changes.
        smoke = 'package' if host and source == 'local' else 'quick'
    elif name == 'multiverse':
        if host and not integration and (source == 'local' or scope == 'compat'):
            smoke = 'quick'
    elif name == 'dsh-composer-enter-bindings' and scope == 'host':
        smoke = 'link'  # The packaged tests exercise client key events, not Config.
    elif scope != 'metadata' and (source == 'local' or scope == 'compat' or confidence == 'low'):
        smoke = 'package'
    return dict(source=source, scope=scope, confidence=confidence, smoke=smoke)


def linked_check(root, pubs, runtime, *, checks=None):
    env = dict(os.environ, ELECTRON_RUN_AS_NODE='1', DSH_INSTALL_DIR=str(ANCHOR))
    env['DSH_LOCAL_CHECKS'] = json.dumps(checks or {})
    result = subprocess.run([EXE, '--expose-internals', root / 'scripts/check-local-links.mjs', runtime,
                             *(p.next for p in pubs)], env=env, cwd=root, stdin=subprocess.DEVNULL,
                            capture_output=True, encoding='utf-8', errors='replace', timeout=45,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    require(result.returncode == 0 and f'PASS: DSH {runtime},' in result.stdout,
            'Profile check failed: ' + (result.stderr or result.stdout)[-1600:])
    return result.stdout.strip()


def layout(pub, item):
    """Classify both sides of each rename from pinned contents, not just the last receipt."""
    physical(pub.base)
    require(pub.link.resolve(strict=False) == pub.current, f'Wrong link: {pub.name}')
    def fingerprint(path):
        return digest(snapshot(path)) if os.path.lexists(path) else None
    old, new = item['before'], item['after']
    state = (fingerprint(pub.current), fingerprint(pub.next), fingerprint(pub.backup(item)))
    known = {(old, new, None): 'original', (None, new, old): 'gap', (new, None, old): 'updated'}
    require(state in known, f'Unexpected directory contents: {pub.name}; manual review required')
    return known[state]


class Queue:
    def __init__(self, root, profile):
        self.root, self.profile = root, profile
        self.pubs = {name: Publisher(root, profile, name) for name in ALLOWED}
        self.lock = self.pubs[ALLOWED[0]].exclusive
        self.folder = root / '.local-releases/.updates'
        self.folder.mkdir(exist_ok=True)
        physical(self.folder)
        self.file = self.folder / 'current.json'

    def load(self, txid=None):
        data = read(self.file)
        require(data['schema'] == 1 and re.fullmatch('[0-9a-f]{32}', data['id']), 'Invalid queue record')
        require(txid is None or data['id'] == txid, 'Stale transaction id')
        require(data['profile'] == str(self.profile), 'Profile changed')
        require(data['items'] and set(data['items']) <= set(ALLOWED), 'Unknown plugin')
        require(data['plan'] == plan_digest(data), 'Transaction changed; review required')
        return data

    def write(self, data, state, detail='', *, event=None, **fields):
        physical(self.folder)
        new = dict(data, state=state, updated=utc(time.time()), detail=detail, **fields)
        # Preserve the prior attempt, including receipts created before event tracking.
        history = list(data.get('events', []))
        if not history and 'state' in data:
            history.append(self.event(data, data['state']))
        history.append(self.event(new, event or state))
        new['events'] = history
        atomic_record(self.file, new)
        data.update(new)

    @staticmethod
    def event(record, name):
        return dict(event=name, **{k: record[k] for k in ('updated', 'attempt', 'pid', 'target', 'detail',
                                                          'reopen', 'launchedPid') if k in record})

    def pairs(self, data):
        return [(self.pubs[name], item) for name, item in data['items'].items()]

    def verify(self, data):
        require(installation() == data['install'], 'Desktop installation changed; audit again')
        require(validator(self.root) == data['validator'], 'Combined validator changed; audit again')
        for pub, item in self.pairs(data):
            pub.verify(item)

    def smoke(self, data):
        self.verify(data)
        logs = []
        checks = data['checks']
        for pub, _ in self.pairs(data):
            mode = checks['packages'][pub.name]['smoke']
            if mode != 'link':
                logs.append(pub.smoke(quick=mode == 'quick'))
        logs.append(linked_check(self.root, [p for p, _ in self.pairs(data)], data['runtime'], checks=checks))
        self.verify(data)
        return logs

    def stage(self, pins, runtime, *, reviews=None, integration=False):
        with self.lock():
            if self.file.exists():
                old = self.load()
                require(old['state'] in FINAL, 'Unfinished batch; inspect status first')
                atomic_record(self.folder / (old['id'] + '.json'), old)
            require(pins and set(pins) <= set(ALLOWED), 'Select a supported plugin')
            reviews = reviews or {}
            require(set(reviews) <= set(pins), 'Review must refer to a selected package')
            require(not integration or {'multiverse', 'dsh-session-delete'} <= set(pins),
                    'Integration requires both Multiverse and Session Delete in this batch')
            require(re.fullmatch(r'\d+\.\d+\.\d+(-[\w.-]+)?', runtime), 'Pin an exact Desktop version')
            items = {}
            checks = dict(integration=integration, packages={})
            for name, (version, sha) in pins.items():
                require(re.fullmatch('[0-9a-fA-F]{64}', sha), 'Pin the reviewed archive SHA-256')
                pub = self.pubs[name]
                changes = []
                items[name] = pub.inspect(version, sha, changes=changes)
                source, scope = reviews.get(name, ('local', 'auto'))
                if scope == 'auto':
                    scope = infer_scope(pub, changes)
                checks['packages'][name] = review_plan(name, source, scope, integration)
            txid = uuid.uuid4().hex
            install = installation()
            data = dict(schema=1, id=txid, profile=str(self.profile), items=items, runtime=runtime, install=install,
                        validator=validator(self.root), checks=checks, created=utc(time.time()))
            data['plan'] = plan_digest(data)
            logs = self.smoke(data)
            self.write(data, 'pending', preflight=logs)
            return data

    def status(self):
        if not self.file.exists():
            return {'state': 'empty'}
        try:
            with self.lock():
                data = self.load()
                data['locked'] = False
        except RuntimeError as exc:
            if 'already pending' not in str(exc):
                raise
            data = self.load()
            data['locked'] = True
        if not data['locked'] and data['state'] in ('waiting', 'verifying', 'committing', 'rolling-back'):
            data['interruptedDuring'] = data['state']
            data['state'] = 'interrupted'
        return data

    def installed_compatibility(self, *, include_source=False):
        # Works even when all plugin modules were rejected. No profile load or code from
        # installed bundles. Use DSH's own evaluator, not a second semver implementation.
        manifests = {}
        for name, pub in self.pubs.items():
            pair = manifests[name] = {}
            try:
                require(pub.link.resolve(strict=True) == pub.current, f'Unexpected link: {name}')
                pair['release'] = read(pub.current / 'package.json')
            except (OSError, ValueError, RuntimeError) as exc:
                pair['release'] = {'error': str(exc)}
            if include_source:
                try:
                    pair['source'] = read(self.root / 'plugins' / name / 'package.json')
                except (OSError, ValueError, RuntimeError) as exc:
                    pair['source'] = {'error': str(exc)}
        script = """
        const path = require('node:path');
        const local = require('node:module').createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
        const {getDshRuntimeVersion, evaluatePluginCompatibility} = local('@deepseek-ai/dsh-app-boot');
        const version = getDshRuntimeVersion(), packages = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
        function inspect(name, m) {
          if (m?.error) return m;
          if (m.name !== name) throw Error('Unexpected package ' + name);
          const issue = evaluatePluginCompatibility(m, {}, version);
          return {version:m.version, requirement:m.engines?.dsh, admitted:issue === undefined,
                  unmet:issue?.requirements};
        }
        for (const [name, pair] of Object.entries(packages)) {
          const release = packages[name] = inspect(name, pair.release);
          if (!Object.hasOwn(pair, 'source')) continue;
          // A broken checkout must not hide the linked release's verdict.
          try { release.sourceManifest = inspect(name, pair.source); }
          catch (e) { release.sourceManifest = {error:e.message}; }
        }
        console.log(JSON.stringify({version,packages}));
        """
        result = subprocess.run([EXE, '-e', script], input=json.dumps(manifests), capture_output=True,
                                env=dict(os.environ, ELECTRON_RUN_AS_NODE='1', DSH_INSTALL_DIR=str(ANCHOR)),
                                creationflags=subprocess.CREATE_NO_WINDOW, encoding='utf-8', timeout=20)
        require(result.returncode == 0, result.stderr[-1200:])
        return json.loads(result.stdout)

    def diagnose(self):
        report = self.installed_compatibility(include_source=True)
        for name, package in report['packages'].items():
            package['confidence'] = BUNDLES[name].get('confidence', 'low')
        state = self.status()
        report['queue'] = {k: state[k] for k in ('state', 'id', 'locked', 'detail') if k in state}
        if 'items' in state:
            report['sameInstallation'] = installation() == state['install']
            for name, item in state['items'].items():
                report['packages'][name]['target'] = item['new']
        return report

    def cancel(self, txid):
        data = self.load(txid)
        require(data['state'] in STAGED, 'Cannot cancel a committing or completed batch')
        if data['state'] in ('waiting', 'verifying') and self.status()['locked']:
            desktop.signal_cancel(data['attempt'])
            return 'Cancellation signalled; check status (not yet confirmed).'
        with self.lock():
            data = self.load(txid)
            require(data['state'] in STAGED, 'Too late to cancel')
            self.write(data, 'cancelled')
            return 'Cancelled; all release trees retained.'

    def restore(self, data, reason):
        # A crash can leave the second package half-applied even if the first has completed.
        # Validate the entire layout before moving anything. Repeating recovery is safe.
        desktop.require_closed()
        states = [(pub, item, layout(pub, item)) for pub, item in self.pairs(data)]
        self.write(data, 'rolling-back', reason)
        for pub, item, state in reversed(states):
            if state == 'original':
                continue
            desktop.require_closed()
            if state == 'updated':
                pub.current.rename(pub.next)
            pub.backup(item).rename(pub.current)
            require(layout(pub, item) == 'original', 'Recovery failed')
        self.write(data, 'rolled-back', reason)

    def recover(self, txid):
        with self.lock():
            data = self.load(txid)
            require(data['state'] in DIRTY, 'No partial switch to restore')
            self.restore(data, 'Explicit offline recovery')

    def commit(self, data, check):
        def guard():
            check()
            desktop.require_closed()
        try:
            guard()
            self.write(data, 'verifying')
            # Functional checks already passed at stage. Only publish those exact
            # artifacts on that installation; don't rerun tests while Desktop is down.
            self.verify(data)
            require(self.load(data['id'])['plan'] == data['plan'], 'Queue changed')
            guard()
        except desktop.Cancelled as exc:
            self.write(data, 'cancelled', str(exc))
            return
        except Exception as exc:
            self.write(data, 'blocked', str(exc))
            raise
        self.write(data, 'committing', verification=['Installation, validator, links and release digests match preflight'])
        try:
            check()  # close the cancellation race as the receipt leaves 'verifying'
        except desktop.Cancelled as exc:
            self.write(data, 'cancelled', str(exc))
            return
        try:
            for pub, item in self.pairs(data):
                pub.verify(item)
                desktop.require_closed()
                # No IO between the two moves other than the moves themselves.
                backup = pub.backup(item)
                pub.current.rename(backup)
                try:
                    pub.next.rename(pub.current)
                except Exception:
                    backup.rename(pub.current)
                    raise
                require(layout(pub, item) == 'updated', 'Verification failed after rename')
                self.write(data, 'committing', event='switched:' + pub.name)
            require(installation() == data['install'], 'Desktop changed during publication')
            self.write(data, 'applied')
        except Exception as exc:
            try:
                self.restore(data, str(exc))
            except Exception as rollback:
                self.write(data, 'recovery-required', f'{exc}; recovery: {rollback}')
            raise

    def worker(self, request):
        require(desktop.independent_worker(), 'Worker is not independent')
        with self.lock(), desktop.ExitWatch() as watch:
            data = self.load(request['id'])
            require(data['plan'] == request['plan'] and data['state'] in STAGED, 'Batch changed')
            self.verify(data)
            watch.bind(request['attempt'], request['target'])
            print('READY ' + data['id'], flush=True)
            if sys.stdin.readline().strip() != data['id']:
                return
            self.write(data, 'waiting', target=request['target'], attempt=request['attempt'],
                       independent=True, pid=os.getpid(), reopen=request['reopen'])
            print('WAITING ' + data['id'], flush=True)
            sys.stdin.close()
            sys.stdout.close()
            try:
                watch.wait(lambda remaining: self.write(data, 'waiting', remaining, event='target-exited'))
            except desktop.Cancelled as exc:
                self.write(data, 'cancelled', str(exc))
                return
            except Exception as exc:
                self.write(data, 'blocked', str(exc))
                return
            self.commit(data, watch.check)
            if data['state'] == 'applied' and data['reopen']:
                try:
                    require(installation() == data['install'], 'Desktop changed after publication')
                    pid = desktop.reopen()
                except Exception as exc:
                    self.write(data, 'applied', 'Reopen skipped: ' + str(exc), event='reopen-skipped')
                else:
                    self.write(data, 'applied', event='reopen-launched', launchedPid=pid)

    def arm(self, txid, reopen):
        with self.lock():
            data = self.load(txid)
            require(data['state'] in STAGED, 'Batch cannot be armed')
            self.verify(data)
            request = dict(id=txid, plan=data['plan'], target=desktop.target(), attempt=uuid.uuid4().hex, reopen=reopen)
        env = desktop.user_environment()
        env['DSH_PROFILE_DIR'] = str(self.profile)
        child = launch([sys.executable, '-I', '-B', str(Path(__file__).resolve()), 'worker'], request, env)
        return dict(request, pid=child.pid)

    def supersede(self, txid):
        # A Desktop upgrade may make the previous live check impossible. Preserve
        # the receipt as unverified; never treat this as confirm or recovery.
        with self.lock():
            data = self.load(txid)
            require(data['state'] == 'applied', 'Not awaiting live confirmation')
            current = installation()
            require(current != data['install'], 'Desktop installation has not changed')
            report = self.installed_compatibility()
            require(report['version'] != data['runtime'], 'Desktop version has not changed')
            refused = []
            for pub, item in self.pairs(data):
                require(layout(pub, item) == 'updated', 'Expected intact switched directories')
                package = report['packages'][pub.name]
                require(package.get('version') == item['new'] and type(package.get('admitted')) is bool,
                        'Could not verify installed package: ' + pub.name)
                if not package['admitted']:
                    refused.append(pub.name)
            require(refused, 'No bundle from this batch was refused')
            require(installation() == current, 'Desktop changed during inspection')
            self.write(data, 'superseded', 'Not live-verified; DSH ' + report['version'] +
                       ' rejected: ' + ', '.join(refused), supersededRuntime=report['version'])

    def confirm(self, txid):
        # Human/Agent attestation only after checking the live Host and Client, never automatic.
        with self.lock():
            data = self.load(txid)
            require(data['state'] == 'applied', 'Not awaiting live confirmation')
            require(installation() == data['install'] and desktop.target() != data['target'], 'Check the new runtime')
            for pub, item in self.pairs(data):
                require(layout(pub, item) == 'updated' and release_version(pub.link, pub.name) == item['new'], 'Wrong version')
            self.write(data, 'confirmed', 'Live checks attested by operator')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='mode', required=True)
    stage = actions.add_parser('stage')
    stage.add_argument('--runtime', required=True)
    stage.add_argument('--package', nargs=3, action='append', required=True, metavar=('NAME', 'VERSION', 'SHA256'))
    stage.add_argument('--review', nargs=3, action='append', default=[], metavar=('NAME', 'SOURCE', 'SCOPE'),
                       help='per package: local (default) or upstream; auto (default), metadata, compat, client, host, both')
    stage.add_argument('--integration', action='store_true', help='exercise desktop_exec on replacement AgentLoop')
    for name in ('arm', 'cancel', 'recover', 'confirm', 'supersede'):
        command = actions.add_parser(name)
        command.add_argument('id')
        if name == 'arm':
            command.add_argument('--reopen', action='store_true')
    actions.add_parser('status')
    actions.add_parser('diagnose')
    actions.add_parser('worker')
    args = parser.parse_args()
    profile = Path(os.getenv('DSH_PROFILE_DIR') or Path(os.getenv('DSH_HOME') or Path.home() / '.dsh') / 'profiles/desktop')
    require(profile.is_absolute() and profile.name == 'desktop', 'Expected Windows Desktop profile')
    queue = Queue(ROOT, profile)
    if args.mode == 'worker':
        queue.worker(json.loads(sys.stdin.readline()))
        return
    if args.mode == 'stage':
        pins = {name: (version, sha) for name, version, sha in args.package}
        require(len(pins) == len(args.package), 'Duplicate package')
        reviews = {name: (source, scope) for name, source, scope in args.review}
        require(len(reviews) == len(args.review), 'Duplicate review')
        result = queue.stage(pins, args.runtime, reviews=reviews, integration=args.integration)
    elif args.mode == 'status':
        result = queue.status()
    elif args.mode == 'diagnose':
        result = queue.diagnose()
    elif args.mode == 'arm':
        result = queue.arm(args.id, args.reopen)
    elif args.mode == 'cancel':
        result = queue.cancel(args.id)
    else:
        getattr(queue, args.mode)(args.id)
        result = queue.status()
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        if not sys.stdout.closed:
            print('ERROR:', exc, flush=True)
        sys.exit(1)
