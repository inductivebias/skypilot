"""Unit tests for sky/ssh_node_pools/deploy/deploy.py helpers."""
# pylint: disable=missing-class-docstring,protected-access

import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
from typing import Any, List, Optional, Union

import filelock
import pytest
import yaml

from sky.adaptors import kubernetes
from sky.ssh_node_pools.deploy import deploy
from sky.ssh_node_pools.deploy import tunnel_utils

_KUBECONFIG_PATH = '/tmp/kubeconfig'
_KUBECTL_PATH = shutil.which('kubectl')


# FL:START
def _use_synthetic_tunnel(tmp_path: Path,
                          monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep tunnel files away from the real installation."""
    monkeypatch.setattr(deploy.constants, 'NODE_POOLS_INFO_DIR', str(tmp_path))
    monkeypatch.setattr(tunnel_utils, 'SCRIPT_DIR', str(tmp_path))
    (tmp_path / 'tunnel').mkdir()
    (tmp_path / 'tunnel/ssh-tunnel.sh').write_text('# synthetic exec plugin\n')


def _write_test_kubeconfig(path: Path,
                           contexts: List[str],
                           current: str,
                           token: str = 'synthetic') -> None:
    """Write fake local credentials; these tests never contact Kubernetes."""
    path.write_text(
        yaml.safe_dump({
            'apiVersion': 'v1',
            'kind': 'Config',
            'current-context': current,
            'contexts': [{
                'name': name,
                'context': {
                    'cluster': name,
                    'user': name
                }
            } for name in contexts],
            'clusters': [{
                'name': name,
                'cluster': {
                    'server': 'https://127.0.0.1:1'
                }
            } for name in contexts],
            'users': [{
                'name': name,
                'user': {
                    'token': token
                }
            } for name in contexts],
        }))


@pytest.mark.skipif(_KUBECTL_PATH is None, reason='kubectl is not installed')
@pytest.mark.parametrize('current',
                         ['ssh-pool', 'reserved', None, 'deleted-pool'])
def test_merge_context_keeps_published_config_readable(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        current: Optional[str]) -> None:
    published, incoming = tmp_path / 'config', tmp_path / 'incoming'
    if current is not None:
        _write_test_kubeconfig(published, ['reserved', 'ssh-pool'], current)
    _write_test_kubeconfig(incoming, ['ssh-pool'],
                           'ssh-pool',
                           token='replacement')
    _use_synthetic_tunnel(tmp_path, monkeypatch)
    monkeypatch.setenv('KUBECONFIG', str(published))
    before = published.read_bytes() if published.exists() else None
    if current == 'deleted-pool':
        # Live teardown must still refuse this state, while replacement can
        # repair the private candidate without changing unrelated contexts.
        with pytest.raises(RuntimeError, match='unrelated invalid context'):
            deploy._remove_kubeconfig_context('ssh-pool', str(published))
        assert published.read_bytes() == before
    real_run = subprocess.run
    reads = []

    def run(cmd: List[str], **kwargs: Any) -> subprocess.CompletedProcess:
        # Read before every external mutation, including the gap where the
        # old attach path deleted its current context before merging it back.
        assert os.environ['KUBECONFIG'] == str(published)
        if published.exists():
            assert published.read_bytes() == before
            # A dangling default is repaired only at publication. Healthy
            # readers must keep seeing the previous valid configuration.
            if current != 'deleted-pool':
                contexts, selected = kubernetes.list_kube_config_contexts()
                reads.append(selected['name'])
                assert {c['name'] for c in contexts} == {'reserved', 'ssh-pool'}
                assert selected['name'] == current
        return real_run(cmd, check=kwargs.pop('check', False), **kwargs)

    monkeypatch.setattr(subprocess, 'run', run)
    deploy._merge_kubeconfig_context('ssh-pool',
                                     str(published),
                                     str(incoming),
                                     head_node='192.0.2.1',
                                     ssh_user='synthetic',
                                     ssh_key='')
    contexts, selected = kubernetes.list_kube_config_contexts()
    assert selected['name'] == 'ssh-pool'
    assert {c['name'] for c in contexts
           } == ({'ssh-pool'} if current is None else {'reserved', 'ssh-pool'})
    users = {
        u['name']: u['user']['token']
        for u in yaml.safe_load(published.read_text())['users']
    }
    assert users['ssh-pool'] == 'replacement'
    if current is not None:
        assert users['reserved'] == 'synthetic'
        if current != 'deleted-pool':
            assert reads
    assert published.stat().st_mode & 0o777 == 0o600
    assert not list(tmp_path.glob('.sky-kubeconfig-*'))


@pytest.mark.skipif(_KUBECTL_PATH is None, reason='kubectl is not installed')
@pytest.mark.parametrize('failure', ['merge', 'select', 'publish'])
def test_merge_context_failure_preserves_previous_config(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str) -> None:
    published, incoming = tmp_path / 'config', tmp_path / 'incoming'
    _write_test_kubeconfig(published, ['reserved', 'ssh-pool'], 'ssh-pool')
    _write_test_kubeconfig(incoming, ['ssh-pool'],
                           'ssh-pool',
                           token='replacement')
    _use_synthetic_tunnel(tmp_path, monkeypatch)
    before = published.read_bytes()
    real_run = subprocess.run

    def run(cmd: List[str], **kwargs: Any) -> subprocess.CompletedProcess:
        if (failure == 'merge' and
                '--flatten' in cmd) or (failure == 'select' and cmd[-2:]
                                        == ['use-context', 'ssh-pool']):
            raise OSError('injected command failure')
        return real_run(cmd, check=kwargs.pop('check', False), **kwargs)

    def fail_replace(source: str, destination: str) -> None:
        raise OSError('injected publication failure')

    monkeypatch.setattr(subprocess, 'run', run)
    if failure == 'publish':
        monkeypatch.setattr(os, 'replace', fail_replace)
    with pytest.raises(OSError, match='injected'):
        deploy._merge_kubeconfig_context('ssh-pool',
                                         str(published),
                                         str(incoming),
                                         head_node='192.0.2.1',
                                         ssh_user='synthetic',
                                         ssh_key='')
    assert published.read_bytes() == before
    assert not list(tmp_path.glob('.sky-kubeconfig-*'))


@pytest.mark.skipif(_KUBECTL_PATH is None, reason='kubectl is not installed')
@pytest.mark.parametrize('use_ssh_config', [False, True])
@pytest.mark.parametrize('failure', [None, 'set-cluster', 'set-credentials'])
def test_deploy_single_cluster_tunnel_uses_destination_not_inherited_config(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch, use_ssh_config: bool,
        failure: Optional[str]) -> None:
    published, inherited = tmp_path / 'config', tmp_path / 'inherited'
    _write_test_kubeconfig(published, ['reserved'], 'reserved')
    _write_test_kubeconfig(inherited, ['unrelated'], 'unrelated')
    original_inherited = inherited.read_bytes()
    # Reserve a port in the destination so discovery must read that file too.
    config = yaml.safe_load(published.read_text())
    config['clusters'][0]['cluster']['server'] = 'https://127.0.0.1:6443'
    published.write_text(yaml.safe_dump(config))
    before = published.read_bytes()
    monkeypatch.setenv('KUBECONFIG', str(inherited))
    _use_synthetic_tunnel(tmp_path, monkeypatch)
    real_run = subprocess.run
    failed_commands = []

    def run(cmd: Union[str, List[str]],
            **kwargs: Any) -> subprocess.CompletedProcess:
        # Keep the full attachment/tunnel code and real kubectl. No SSH,
        # network, host port inventory or nested Sky process runs in this test.
        if isinstance(cmd, str):
            assert cmd.startswith('ssh ')
        elif cmd[0] == 'scp':
            _write_test_kubeconfig(Path(cmd[-1]), ['default'], 'default')
        elif cmd[0] not in ('ssh', 'sky', 'netstat'):
            # Every local configuration edit, including tunnel setup, must
            # finish on staging before readers see the new configuration.
            assert published.read_bytes() == before
            if failure is not None and failure in cmd:
                failed_commands.append(failure)
                return subprocess.CompletedProcess(cmd,
                                                   1,
                                                   stdout='',
                                                   stderr='injected failure')
            return real_run(cmd, check=kwargs.pop('check', False), **kwargs)
        return subprocess.CompletedProcess(cmd, 0, stdout='', stderr='')

    monkeypatch.setattr(subprocess, 'run', run)

    def attach() -> List[str]:
        return deploy.deploy_single_cluster(cluster_name='pool',
                                            head_node='192.0.2.1',
                                            worker_nodes=[],
                                            ssh_user='synthetic',
                                            ssh_key='',
                                            context_name='ssh-pool',
                                            password=None,
                                            head_use_ssh_config=use_ssh_config,
                                            worker_use_ssh_config=[],
                                            kubeconfig_path=str(published),
                                            cleanup=False)

    if failure is not None:
        with pytest.raises(RuntimeError, match='Failed to configure tunnel'):
            attach()
        assert failed_commands == [failure]
        assert published.read_bytes() == before
        assert inherited.read_bytes() == original_inherited
        assert not list(tmp_path.glob('.sky-kubeconfig-*'))
        return

    failed_nodes = attach()
    assert not failed_nodes
    config = yaml.safe_load(published.read_text())
    clusters = {c['name']: c['cluster'] for c in config['clusters']}
    users = {u['name']: u['user'] for u in config['users']}
    assert clusters['ssh-pool']['server'] == 'https://127.0.0.1:6444'
    assert users['ssh-pool']['exec']['command'].endswith('/ssh-tunnel.sh')
    assert users['reserved']['token'] == 'synthetic'
    assert inherited.read_bytes() == original_inherited


@pytest.mark.skipif(_KUBECTL_PATH is None, reason='kubectl is not installed')
def test_merge_context_concurrent_attachments_preserve_both_tunnels(
        tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Hold a writer at tunnel setup while another attachment starts."""
    published = tmp_path / 'config'
    _write_test_kubeconfig(published, ['reserved'], 'reserved')
    before = published.read_bytes()
    for name in ('ssh-a', 'ssh-b'):
        _write_test_kubeconfig(tmp_path / name, [name], name)
    _use_synthetic_tunnel(tmp_path, monkeypatch)
    configured, resume, second_started = (threading.Event() for _ in range(3))
    real_run = subprocess.run

    def run(cmd: List[str], **kwargs: Any) -> subprocess.CompletedProcess:
        if cmd[0] == 'netstat':
            return subprocess.CompletedProcess(cmd, 0, stdout='', stderr='')
        result = real_run(cmd, check=kwargs.pop('check', False), **kwargs)
        if 'set-credentials' in cmd and 'ssh-a' in cmd:
            configured.set()
            assert resume.wait(timeout=10)
        return result

    def attach(name: str) -> None:
        if name == 'ssh-b':
            second_started.set()
        deploy._merge_kubeconfig_context(name,
                                         str(published),
                                         str(tmp_path / name),
                                         head_node='192.0.2.1',
                                         ssh_user='synthetic',
                                         ssh_key='')

    monkeypatch.setattr(subprocess, 'run', run)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(attach, 'ssh-a')
        try:
            assert configured.wait(timeout=10)
            # The actual filesystem lock must still cover the tunnel edits,
            # preventing B from copying A's unfinished configuration.
            with pytest.raises(filelock.Timeout):
                with filelock.FileLock(
                        deploy._kubeconfig_lock_path(
                            str(published))).acquire(timeout=0):
                    pass
            second = workers.submit(attach, 'ssh-b')
            assert second_started.wait(timeout=10)
            assert published.read_bytes() == before
        finally:
            resume.set()
        first.result(timeout=10)
        second.result(timeout=10)

    config = yaml.safe_load(published.read_text())
    clusters = {c['name']: c['cluster'] for c in config['clusters']}
    users = {u['name']: u['user'] for u in config['users']}
    assert {clusters[name]['server'] for name in ('ssh-a', 'ssh-b')
           } == {'https://127.0.0.1:6443', 'https://127.0.0.1:6444'}
    for name in ('ssh-a', 'ssh-b'):
        assert name in users[name]['exec']['args']
        assert users[name]['exec']['command'].endswith('/ssh-tunnel.sh')
    assert users['reserved']['token'] == 'synthetic'
    assert not list(tmp_path.glob('.sky-kubeconfig-*'))


# FL:END


class _FakeKubeconfig:

    def __init__(self,
                 contexts,
                 current_context,
                 fail_action=None,
                 dangling_after_cleanup=False):
        self.contexts = list(contexts)
        self.clusters = list(contexts)
        self.users = list(contexts)
        self.current_context = current_context
        self.fail_action = fail_action
        self.dangling_after_cleanup = dangling_after_cleanup
        self.calls = []
        self.view_count = 0

    def run_command(self, cmd, shell=False, silent=False):
        assert shell is False
        assert silent is True
        assert cmd[:4] == [
            'kubectl', '--kubeconfig', _KUBECONFIG_PATH, 'config'
        ]
        self.calls.append(cmd)
        args = cmd[4:]

        if args == ['view', '--raw', '-o', 'json']:
            self.view_count += 1
            current_context = self.current_context
            if self.dangling_after_cleanup and self.view_count > 1:
                current_context = 'missing-context'
            return json.dumps({
                'current-context': current_context or '',
                'contexts': [{
                    'name': name
                } for name in self.contexts],
                'clusters': [{
                    'name': name
                } for name in self.clusters],
                'users': [{
                    'name': name
                } for name in self.users],
            })

        action = args[0]
        if action == self.fail_action:
            return None
        if action == 'use-context':
            self.current_context = args[1]
            return f'Switched to context {args[1]!r}.'
        if action == 'unset':
            self.current_context = None
            return 'Property current-context unset.'

        name = args[1]
        entries = {
            'delete-context': self.contexts,
            'delete-cluster': self.clusters,
            'delete-user': self.users,
        }[action]
        entries.remove(name)
        return f'Deleted {name!r}.'


def _config_action(call):
    return call[4]


def _run_real_kubectl(kubeconfig_path, *args, check=True):
    assert _KUBECTL_PATH is not None
    return subprocess.run(
        [_KUBECTL_PATH, '--kubeconfig',
         str(kubeconfig_path), *args],
        check=check,
        capture_output=True,
        text=True)


def test_kubeconfig_lock_path_does_not_conflict_with_kubectl_lock():
    lock_path = deploy._kubeconfig_lock_path(_KUBECONFIG_PATH)

    assert lock_path == f'{_KUBECONFIG_PATH}.sky-ssh-node-pools.lock'
    assert lock_path != f'{_KUBECONFIG_PATH}.lock'


def test_remove_kubeconfig_context_serializes_same_kubeconfig(
        monkeypatch, tmp_path):
    first_entered = threading.Event()
    release_first = threading.Event()
    calls = []

    def remove_locked(context_name, kubeconfig_path):
        calls.append((context_name, kubeconfig_path))
        if len(calls) == 1:
            first_entered.set()
            assert release_first.wait(timeout=2)

    monkeypatch.setattr(deploy, '_remove_kubeconfig_context_locked',
                        remove_locked)
    kubeconfig_path = str(tmp_path / 'config')
    first = threading.Thread(target=deploy._remove_kubeconfig_context,
                             args=('ssh-pool-a', kubeconfig_path))
    second = threading.Thread(target=deploy._remove_kubeconfig_context,
                              args=('ssh-pool-b', kubeconfig_path))

    first.start()
    assert first_entered.wait(timeout=2)
    second.start()
    second.join(timeout=0.1)

    assert second.is_alive()
    assert calls == [('ssh-pool-a', kubeconfig_path)]

    release_first.set()
    first.join(timeout=2)
    second.join(timeout=2)
    assert not first.is_alive()
    assert not second.is_alive()
    assert calls == [('ssh-pool-a', kubeconfig_path),
                     ('ssh-pool-b', kubeconfig_path)]


def test_remove_kubeconfig_context_current_switches_before_delete(monkeypatch):
    config = _FakeKubeconfig(['gke-prod', 'ssh-pool-7'], 'ssh-pool-7')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)

    assert config.current_context == 'gke-prod'
    assert config.contexts == ['gke-prod']
    assert config.clusters == ['gke-prod']
    assert config.users == ['gke-prod']
    actions = [_config_action(call) for call in config.calls]
    assert actions.index('use-context') < actions.index('delete-context')
    use_context_call = next(
        call for call in config.calls if _config_action(call) == 'use-context')
    assert use_context_call[-1] == 'gke-prod'


@pytest.mark.skipif(_KUBECTL_PATH is None, reason='kubectl is not installed')
def test_remove_kubeconfig_context_real_kubectl_repairs_quoted_name_bug(
        tmp_path):
    kubeconfig_path = tmp_path / 'config'
    gke_context = 'gke_flourish-gpu_us-central1-a_deploy-gke'
    target_context = 'ssh-deploy-lambda-7'
    for context_name in [gke_context, target_context]:
        _run_real_kubectl(kubeconfig_path, 'config', 'set-cluster',
                          context_name, '--server=https://127.0.0.1')
        _run_real_kubectl(kubeconfig_path, 'config', 'set-credentials',
                          context_name, '--token=synthetic')
        _run_real_kubectl(kubeconfig_path, 'config', 'set-context',
                          context_name, f'--cluster={context_name}',
                          f'--user={context_name}')
    _run_real_kubectl(kubeconfig_path, 'config', 'use-context', target_context)

    old_fallback = _run_real_kubectl(kubeconfig_path, 'config', 'view', '-o',
                                     'jsonpath=\'{.contexts[0].name}\'').stdout
    single_quote = chr(39)
    assert (old_fallback.startswith(single_quote) and
            old_fallback.endswith(single_quote))
    old_switch = _run_real_kubectl(kubeconfig_path,
                                   'config',
                                   'use-context',
                                   old_fallback,
                                   check=False)
    assert old_switch.returncode != 0

    deploy._remove_kubeconfig_context(target_context, str(kubeconfig_path))

    state = json.loads(
        _run_real_kubectl(kubeconfig_path, 'config', 'view', '--raw', '-o',
                          'json').stdout)
    assert state['current-context'] == gke_context
    for key in ['contexts', 'clusters', 'users']:
        assert target_context not in {
            entry['name'] for entry in state.get(key) or []
        }


def test_remove_kubeconfig_context_non_current_preserves_current(monkeypatch):
    config = _FakeKubeconfig(['gke-prod', 'ssh-pool-7'], 'gke-prod')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)

    assert config.current_context == 'gke-prod'
    actions = [_config_action(call) for call in config.calls]
    assert 'use-context' not in actions
    assert 'unset' not in actions


def test_remove_kubeconfig_context_only_context_unsets_before_delete(
        monkeypatch):
    config = _FakeKubeconfig(['ssh-pool-7'], 'ssh-pool-7')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)

    assert config.current_context is None
    actions = [_config_action(call) for call in config.calls]
    assert actions.index('unset') < actions.index('delete-context')


def test_remove_kubeconfig_context_dangling_target_repairs_before_cleanup(
        monkeypatch):
    config = _FakeKubeconfig(['gke-prod'], 'ssh-pool-7')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)

    assert config.current_context == 'gke-prod'
    actions = [_config_action(call) for call in config.calls]
    assert actions == ['view', 'use-context', 'view']


def test_remove_kubeconfig_context_unrelated_dangling_current_fails_closed(
        monkeypatch):
    config = _FakeKubeconfig(['gke-prod', 'ssh-pool-7'], 'missing-context')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    with pytest.raises(RuntimeError, match='unrelated invalid context'):
        deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)

    actions = [_config_action(call) for call in config.calls]
    assert actions == ['view']


def test_remove_kubeconfig_context_switch_failure_raises_before_delete(
        monkeypatch):
    config = _FakeKubeconfig(['gke-prod', 'ssh-pool-7'],
                             'ssh-pool-7',
                             fail_action='use-context')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    with pytest.raises(RuntimeError, match='switch current context'):
        deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)

    actions = [_config_action(call) for call in config.calls]
    assert 'delete-context' not in actions


def test_remove_kubeconfig_context_delete_failure_raises(monkeypatch):
    config = _FakeKubeconfig(['gke-prod', 'ssh-pool-7'],
                             'gke-prod',
                             fail_action='delete-context')
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    with pytest.raises(RuntimeError, match='delete context'):
        deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)


def test_remove_kubeconfig_context_dangling_postcondition_raises(monkeypatch):
    config = _FakeKubeconfig(['gke-prod', 'ssh-pool-7'],
                             'gke-prod',
                             dangling_after_cleanup=True)
    monkeypatch.setattr(deploy.deploy_utils, 'run_command', config.run_command)

    with pytest.raises(RuntimeError, match='missing-context'):
        deploy._remove_kubeconfig_context('ssh-pool-7', _KUBECONFIG_PATH)


def test_prometheus_install_cmd_contains_required_fields():
    askpass_block = 'echo "askpass"'
    cmd = deploy._prometheus_install_cmd(askpass_block)

    # Must include the askpass block verbatim (consistent with sibling helpers).
    assert askpass_block in cmd

    # Must self-install helm if missing — the gpu-operator path installs
    # helm for GPU pools, but CPU-only pools skip that step.
    assert 'command -v helm' in cmd
    assert 'get-helm-3' in cmd

    # Must use the prometheus-community repo and the plain prometheus chart
    # (NOT kube-prometheus-stack — see spec "Do NOT use kube-prometheus-stack").
    assert 'prometheus-community' in cmd
    assert 'prometheus-community/prometheus' in cmd
    assert 'kube-prometheus-stack' not in cmd

    # Repo-scoped update is cheaper than a global `helm repo update`.
    assert 'helm repo update prometheus-community' in cmd

    # Must be idempotent (upgrade --install).
    assert 'helm upgrade --install' in cmd

    # Must target the correct kubeconfig on the remote head node.
    assert '--kubeconfig ~/.kube/config' in cmd
    assert '--namespace skypilot' in cmd
    assert '--create-namespace' in cmd

    # Release name hardcoded.
    assert 'skypilot-prometheus' in cmd

    # Must NOT pass --kube-context. The command runs on the pool's head node,
    # where `~/.kube/config` only has the default context k3s wrote — any
    # `ssh-<pool>` context name only exists in the client's merged kubeconfig.
    # The sibling `_dcgm_exporter_service_cmd` correctly omits it.
    assert '--kube-context' not in cmd

    # Values file must be created via mktemp so concurrent pool deploys don't
    # race on a shared path.
    assert 'mktemp' in cmd

    # Helm exit code must be explicitly captured and re-raised. The rm-after-
    # helm pattern would otherwise mask a helm failure with a clean exit 0.
    assert 'HELM_RET=$?' in cmd
    assert 'exit $HELM_RET' in cmd

    # Must enable node-exporter (the deliberate deviation from the skill
    # example).
    assert 'prometheus-node-exporter' in cmd

    # pushgateway and alertmanager explicitly disabled.
    assert 'prometheus-pushgateway' in cmd
    assert 'alertmanager' in cmd


def test_prometheus_install_cmd_node_exporter_enabled_not_disabled():
    """Regression: guard against ever flipping node-exporter to disabled."""
    cmd = deploy._prometheus_install_cmd('')
    # Find the prometheus-node-exporter section and verify it's enabled: true,
    # not enabled: false.
    ne_section = cmd[cmd.index('prometheus-node-exporter'):]
    # The first 'enabled:' after the node-exporter key must be 'true'.
    enabled_line = ne_section[ne_section.index('enabled:'):].splitlines()[0]
    assert enabled_line.strip() == 'enabled: true'
