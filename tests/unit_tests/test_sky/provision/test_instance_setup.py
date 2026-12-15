"""Unit tests for fast Kubernetes Ray readiness and setup optimizations."""
# pylint: disable=protected-access
import json
import os
import socket
import subprocess
import sys
import types
from unittest import mock

import pytest

from sky.provision import common
from sky.provision import instance_setup
from sky.provision import provisioner
from sky.skylet import constants
from sky.skylet import ray_patches
from sky.utils import message_utils
from sky.utils import resources_utils


class _FakeRunner:

    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def run(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        return self.handler(cmd, kwargs)


def _cluster_info(num_nodes: int = 1) -> common.ClusterInfo:
    instances = {
        f'node-{i}': [
            common.InstanceInfo(
                instance_id=f'node-{i}',
                internal_ip=f'10.0.0.{i + 1}',
                external_ip=None,
                tags={},
            )
        ] for i in range(num_nodes)
    }
    return common.ClusterInfo(
        instances=instances,
        head_instance_id='node-0',
        provider_name='kubernetes',
    )


def test_ray_start_commands_guard_ray_stop_and_emit_ready_marker():
    head_cmd = instance_setup.ray_head_start_command(custom_resource=None,
                                                     custom_ray_options=None)
    worker_cmd = instance_setup.ray_worker_start_command(
        custom_resource=None, custom_ray_options=None, no_restart=False)

    assert '\n' not in head_cmd
    assert '\n' not in worker_cmd
    assert 'grep -qxE "raylet|gcs_server" /proc/[0-9]*/comm' in head_cmd
    assert 'grep -qxE "raylet|gcs_server" /proc/[0-9]*/comm' in worker_cmd
    assert 'from ray._raylet import GcsClient' in (
        instance_setup._RAY_HEAD_WAIT_SCRIPT)
    assert 'DEBUG_AUTOSCALING_STATUS' in instance_setup._RAY_HEAD_WAIT_SCRIPT
    assert 'from ray._raylet import GcsClient' in (
        instance_setup._WAIT_K8S_RAY_READY_SCRIPT)
    assert 'DEBUG_AUTOSCALING_STATUS' in (
        instance_setup._WAIT_K8S_RAY_READY_SCRIPT)
    assert f'rm -f {instance_setup._RAY_HEAD_READY_FILE};' in head_cmd
    assert f'touch {instance_setup._RAY_HEAD_READY_FILE};' in head_cmd
    assert head_cmd.index('rm -f') < head_cmd.index('start --head')
    assert head_cmd.index('start --head') < head_cmd.index('touch ')


def test_ray_port_command_single_python_payload_decodes(tmp_path):
    sky_dir = tmp_path / '.sky'
    sky_dir.mkdir()
    port_file = tmp_path / constants.SKY_REMOTE_RAY_PORT_FILE
    port_file.parent.mkdir(parents=True, exist_ok=True)
    port_file.write_text(json.dumps({'ray_port': 7777}), encoding='utf-8')

    cmd = instance_setup._RAY_PORT_COMMAND.replace(
        constants.SKY_PYTHON_CMD, sys.executable)
    env = dict(os.environ,
               **{constants.SKY_RUNTIME_DIR_ENV_VAR_KEY: str(tmp_path)})
    proc = subprocess.run(['/bin/bash', '-c', cmd],
                          env=env,
                          capture_output=True,
                          text=True,
                          check=True)
    assert message_utils.decode_payload(proc.stdout) == {'ray_port': 7777}


def test_wait_for_k8s_ray_ready_single_node_fast_path_and_fused_skylet(
        tmp_path):
    # Open a real local TCP listener simulating Ray GCS on a dynamic port.
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(('127.0.0.1', 0))
    sock.listen(1)
    port = sock.getsockname()[1]

    port_file = tmp_path / constants.SKY_REMOTE_RAY_PORT_FILE
    port_file.parent.mkdir(parents=True, exist_ok=True)
    port_file.write_text(json.dumps({'ray_port': port}), encoding='utf-8')
    ready_marker = tmp_path / 'ray_head_ready'
    ready_marker.write_text('', encoding='utf-8')
    failed_marker = tmp_path / 'runtime-setup.failed'
    skylet_ran_marker = tmp_path / 'skylet_ran'

    # Provide a fake sky.skylet.attempt_skylet module on PYTHONPATH to verify
    # fused execution without spawning a real skylet daemon.
    fake_pkg = tmp_path / 'fake_site'
    (fake_pkg / 'sky' / 'skylet').mkdir(parents=True)
    (fake_pkg / 'sky' / '__init__.py').write_text('', encoding='utf-8')
    (fake_pkg / 'sky' / 'skylet' / '__init__.py').write_text('',
                                                             encoding='utf-8')
    (fake_pkg / 'sky' / 'skylet' / 'attempt_skylet.py').write_text(
        f'import pathlib; pathlib.Path({str(skylet_ran_marker)!r})'
        '.write_text("ok", encoding="utf-8")\n',
        encoding='utf-8',
    )

    def _exec(cmd, kwargs):
        del kwargs
        local_cmd = cmd.replace(constants.SKY_PYTHON_CMD, sys.executable)
        local_cmd = local_cmd.replace(constants.ACTIVATE_SKY_REMOTE_PYTHON_ENV,
                                      'true')
        env = dict(
            os.environ,
            PYTHONPATH=str(fake_pkg),
            **{constants.SKY_RUNTIME_DIR_ENV_VAR_KEY: str(tmp_path)},
        )
        proc = subprocess.run(['/bin/bash', '-c', local_cmd],
                              cwd=str(fake_pkg),
                              env=env,
                              capture_output=True,
                              text=True,
                              check=False)
        return proc.returncode, proc.stdout, proc.stderr

    runner = _FakeRunner(_exec)
    launched_resources = mock.MagicMock()
    launched_resources.use_spot = False
    launched_resources.cloud = None
    launched_resources.region = 'gke-dev'
    launched_resources.zone = None
    launched_resources.instance_type = '1CPU--2GB'
    launched_resources.accelerators = None

    try:
        with mock.patch.object(instance_setup, '_RAY_HEAD_READY_FILE',
                               str(ready_marker)), \
             mock.patch.object(instance_setup, '_RUNTIME_SETUP_FAILED_FILE',
                               str(failed_marker)), \
             mock.patch.object(instance_setup, '_set_usage_run_id_cmd',
                               return_value='true'), \
             mock.patch.object(instance_setup, '_build_skylet_env_var_cmd',
                               return_value='export TEST_SKYLET=1'), \
             mock.patch('sky.provision.logging.get_log_path',
                        return_value=str(tmp_path / 'provision.log')):
            res = instance_setup.wait_for_k8s_ray_ready(
                head_runner=runner,
                cluster_name=resources_utils.ClusterName('c', 'c-cloud'),
                cluster_info=_cluster_info(1),
                launched_resources=launched_resources,
                timeout_s=5,
                fuse_skylet=True,
            )
    finally:
        sock.close()

    assert res == (port, True, False, True)
    assert len(runner.calls) == 1
    assert skylet_ran_marker.read_text(encoding='utf-8') == 'ok'


def test_wait_for_k8s_ray_ready_fails_closed_when_port_closed(tmp_path):
    # Bind and immediately close to pick a closed port.
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(('127.0.0.1', 0))
    closed_port = sock.getsockname()[1]
    sock.close()

    port_file = tmp_path / constants.SKY_REMOTE_RAY_PORT_FILE
    port_file.parent.mkdir(parents=True, exist_ok=True)
    port_file.write_text(json.dumps({'ray_port': closed_port}),
                         encoding='utf-8')
    ready_marker = tmp_path / 'ray_head_ready'
    ready_marker.write_text('', encoding='utf-8')
    failed_marker = tmp_path / 'runtime-setup.failed'
    # Pre-create failed marker so fallback ray status exits immediately.
    failed_marker.write_text('failed', encoding='utf-8')

    def _exec(cmd, kwargs):
        del kwargs
        local_cmd = cmd.replace(constants.SKY_PYTHON_CMD, sys.executable)
        local_cmd = local_cmd.replace(constants.SKY_RAY_CMD, 'false')
        env = dict(os.environ,
                   **{constants.SKY_RUNTIME_DIR_ENV_VAR_KEY: str(tmp_path)})
        proc = subprocess.run(['/bin/bash', '-c', local_cmd],
                              cwd=str(tmp_path),
                              env=env,
                              capture_output=True,
                              text=True,
                              check=False)
        return proc.returncode, proc.stdout, proc.stderr

    runner = _FakeRunner(_exec)
    with mock.patch.object(instance_setup, '_RAY_HEAD_READY_FILE',
                           str(ready_marker)), \
         mock.patch.object(instance_setup, '_RUNTIME_SETUP_FAILED_FILE',
                           str(failed_marker)), \
         mock.patch('sky.provision.logging.get_log_path',
                    return_value=str(tmp_path / 'provision.log')):
        res = instance_setup.wait_for_k8s_ray_ready(
            head_runner=runner,
            cluster_name=resources_utils.ClusterName('c', 'c-cloud'),
            cluster_info=_cluster_info(1),
            launched_resources=mock.MagicMock(),
            timeout_s=2,
            fuse_skylet=False,
        )

    assert res == (closed_port, False, True, False)


def test_ray_patches_stamp_skips_redundant_patch_invocations(tmp_path):
    ray_dir = tmp_path / 'ray'
    rel_targets = (
        'ray/_private/log_monitor.py',
        'ray/_private/worker.py',
        'ray/dashboard/modules/job/cli.py',
        'ray/autoscaler/_private/autoscaler.py',
        'ray/autoscaler/_private/command_runner.py',
        'ray/autoscaler/_private/resource_demand_scheduler.py',
        'ray/autoscaler/_private/updater.py',
    )
    for rel in rel_targets:
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('# target\n', encoding='utf-8')

    fake_ray = types.ModuleType('ray')
    fake_ray.__file__ = str(ray_dir / '__init__.py')
    (ray_dir / '__init__.py').write_text('', encoding='utf-8')

    calls = []

    def _fake_run_patch(target_file, patch_file,
                        version=constants.SKY_REMOTE_RAY_VERSION):
        calls.append((target_file, patch_file))
        orig = f'{target_file}-v{version}.orig'
        with open(orig, 'w', encoding='utf-8') as f:
            f.write('# orig\n')

    with mock.patch.dict(sys.modules, {'ray': fake_ray}), \
         mock.patch.object(ray_patches, '_run_patch',
                           side_effect=_fake_run_patch):
        ray_patches.patch()
        assert len(calls) == 7

        # Second call with matching stamp + .orig files skips all 7 patches.
        ray_patches.patch()
        assert len(calls) == 7

        # Tampering with stamp forces a full re-patch.
        stamp = ray_patches._patch_stamp_path(str(ray_dir))
        with open(stamp, 'w', encoding='utf-8') as f:
            f.write('stale-digest')
        ray_patches.patch()
        assert len(calls) == 14


def test_provisioner_skips_duplicate_start_skylet_when_fused(tmp_path):
    del tmp_path
    c_info = _cluster_info(1)
    record = common.ProvisionRecord(
        provider_name='kubernetes',
        region='gke-dev',
        zone=None,
        cluster_name='c-cloud',
        head_instance_id='node-0',
        resumed_instance_ids=[],
        created_instance_ids=['node-0'],
    )
    launched_resources = mock.MagicMock()
    launched_resources.cloud.__repr__ = lambda self: 'Kubernetes'
    launched_resources.cloud.uses_ray.return_value = True

    with mock.patch.object(provisioner.global_user_state,
                           'get_cluster_yaml_dict',
                           return_value={
                               'provider': {
                                   'module': 'sky.provision.kubernetes',
                               },
                               'auth': {
                                   'ssh_user': 'root',
                                   'ssh_private_key': '/tmp/key',
                               },
                               'setup_commands': ['true'],
                               'file_mounts': {},
                           }), \
         mock.patch.object(provisioner.global_user_state,
                           'get_handle_from_cluster_name',
                           return_value=mock.MagicMock()), \
         mock.patch.object(provisioner.global_user_state,
                           'update_cluster_handle'), \
         mock.patch.object(provisioner.provision, 'get_cluster_info',
                           return_value=c_info), \
         mock.patch.object(provisioner.provision, 'get_command_runners',
                           return_value=[mock.MagicMock()]), \
         mock.patch.object(provisioner.instance_setup,
                           'internal_file_mounts'), \
         mock.patch.object(provisioner.instance_setup,
                           'setup_runtime_on_cluster'), \
         mock.patch.object(provisioner.logs, 'get_logging_agent',
                           return_value=None), \
         mock.patch.object(
             provisioner.instance_setup,
             'wait_for_k8s_ray_ready',
             return_value=(6380, True, False, True)) as wait_mock, \
         mock.patch.object(provisioner.instance_setup,
                           'start_skylet_on_head_node') as skylet_mock:
        provisioner._post_provision_setup(
            launched_resources=launched_resources,
            cluster_name=resources_utils.ClusterName('c', 'c-cloud'),
            handle_cluster_yaml='unused.yaml',
            provision_record=record,
            custom_resource=None,
        )

    wait_mock.assert_called_once()
    assert wait_mock.call_args.kwargs['fuse_skylet'] is True
    skylet_mock.assert_not_called()


def test_provisioner_falls_back_to_start_skylet_when_logging_agent_set():
    c_info = _cluster_info(1)
    record = common.ProvisionRecord(
        provider_name='kubernetes',
        region='gke-dev',
        zone=None,
        cluster_name='c-cloud',
        head_instance_id='node-0',
        resumed_instance_ids=[],
        created_instance_ids=['node-0'],
    )
    launched_resources = mock.MagicMock()
    launched_resources.cloud.__repr__ = lambda self: 'Kubernetes'
    launched_resources.cloud.uses_ray.return_value = True
    fake_agent = mock.MagicMock()

    with mock.patch.object(provisioner.global_user_state,
                           'get_cluster_yaml_dict',
                           return_value={
                               'provider': {
                                   'module': 'sky.provision.kubernetes',
                               },
                               'auth': {
                                   'ssh_user': 'root',
                                   'ssh_private_key': '/tmp/key',
                               },
                               'setup_commands': ['true'],
                               'file_mounts': {},
                           }), \
         mock.patch.object(provisioner.global_user_state,
                           'get_handle_from_cluster_name',
                           return_value=mock.MagicMock()), \
         mock.patch.object(provisioner.global_user_state,
                           'update_cluster_handle'), \
         mock.patch.object(provisioner.provision, 'get_cluster_info',
                           return_value=c_info), \
         mock.patch.object(provisioner.provision, 'get_command_runners',
                           return_value=[mock.MagicMock()]), \
         mock.patch.object(provisioner.instance_setup,
                           'internal_file_mounts'), \
         mock.patch.object(provisioner.instance_setup,
                           'setup_runtime_on_cluster'), \
         mock.patch.object(provisioner.instance_setup,
                           'setup_logging_on_cluster') as log_setup_mock, \
         mock.patch.object(provisioner.logs, 'get_logging_agent',
                           return_value=fake_agent), \
         mock.patch.object(
             provisioner.instance_setup,
             'wait_for_k8s_ray_ready',
             return_value=(6380, True, False, False)) as wait_mock, \
         mock.patch.object(provisioner.instance_setup,
                           'start_skylet_on_head_node') as skylet_mock:
        provisioner._post_provision_setup(
            launched_resources=launched_resources,
            cluster_name=resources_utils.ClusterName('c', 'c-cloud'),
            handle_cluster_yaml='unused.yaml',
            provision_record=record,
            custom_resource=None,
        )

    assert wait_mock.call_args.kwargs['fuse_skylet'] is False
    log_setup_mock.assert_called_once()
    skylet_mock.assert_called_once()


class _SetupFakeRunner:

    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def run_setup(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        return self.handler(len(self.calls), cmd, kwargs)


def _setup_setup_cluster_info() -> common.ClusterInfo:
    return common.ClusterInfo(
        instances={
            'head-0': [
                common.InstanceInfo(
                    instance_id='head-0',
                    internal_ip='10.0.0.1',
                    external_ip=None,
                    tags={},
                )
            ]
        },
        head_instance_id='head-0',
        provider_name='kubernetes',
    )


def _patch_setup_dependencies(runner, tmp_path):
    log_path = str(tmp_path / 'provision.log')
    return (
        mock.patch('sky.provision.get_command_runners', return_value=[runner]),
        mock.patch('sky.provision.logging.get_log_path', return_value=log_path),
        mock.patch('sky.provision.metadata_utils.cache_func',
                   side_effect=lambda *args, **kwargs: (lambda fn: fn)),
        mock.patch('sky.provision.instance_setup.time.sleep'),
    )


def test_setup_runtime_on_cluster_real_bash_multiline_no_trailing_newline(
        tmp_path):

    def _exec_in_bash(attempt, cmd, kwargs):
        del attempt, kwargs
        proc = subprocess.run(['/bin/bash', '-c', cmd],
                              capture_output=True,
                              text=True,
                              check=False)
        return proc.returncode, proc.stdout, proc.stderr

    runner = _SetupFakeRunner(_exec_in_bash)
    p1, p2, p3, p4 = _patch_setup_dependencies(runner, tmp_path)
    with p1, p2, p3, p4:
        instance_setup.setup_runtime_on_cluster(
            cluster_name='test-cluster',
            setup_commands=['printf "wheel-installed" # trailing comment'],
            cluster_info=_setup_cluster_info(),
            ssh_credentials={},
        )

    assert len(runner.calls) == 1


def test_setup_runtime_on_cluster_retries_truncated_zero_exit_stream(tmp_path):

    def _truncate_first_then_succeed(attempt, cmd, kwargs):
        del kwargs
        if attempt == 1:
            # Simulates kubectl exec disconnecting mid-command with exit code 0
            # before skypilot_wheel_installation_commands executes.
            return (
                0,
                '=== Logs for asynchronous SSH setup ===\n'
                '+ apt_install_with_retries gcc\n',
                '',
            )
        proc = subprocess.run(['/bin/bash', '-c', cmd],
                              capture_output=True,
                              text=True,
                              check=False)
        return proc.returncode, proc.stdout, proc.stderr

    runner = _SetupFakeRunner(_truncate_first_then_succeed)
    p1, p2, p3, p4 = _patch_setup_dependencies(runner, tmp_path)
    with p1, p2, p3, p4:
        instance_setup.setup_runtime_on_cluster(
            cluster_name='test-cluster',
            setup_commands=[
                'echo "=== Skypilot wheel installation completed ==="'
            ],
            cluster_info=_setup_cluster_info(),
            ssh_credentials={},
        )

    assert len(runner.calls) == 2


def test_setup_runtime_on_cluster_fails_closed_on_persistent_truncation(
        tmp_path):

    def _always_truncate(attempt, cmd, kwargs):
        del attempt, cmd, kwargs
        return 0, '=== Logs for asynchronous SSH setup ===\n', ''

    runner = _SetupFakeRunner(_always_truncate)
    p1, p2, p3, p4 = _patch_setup_dependencies(runner, tmp_path)
    with p1, p2, p3, p4:
        with pytest.raises(RuntimeError, match='completion marker'):
            instance_setup.setup_runtime_on_cluster(
                cluster_name='test-cluster',
                setup_commands=['echo "should-not-silently-pass"'],
                cluster_info=_setup_cluster_info(),
                ssh_credentials={},
            )

    assert len(runner.calls) == 6
