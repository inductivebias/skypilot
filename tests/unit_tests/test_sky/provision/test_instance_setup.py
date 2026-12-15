"""Tests for sky.provision.instance_setup."""
import subprocess
from unittest import mock

import pytest

from sky.provision import common
from sky.provision import instance_setup


class _FakeRunner:

    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def run_setup(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        return self.handler(len(self.calls), cmd, kwargs)


def _cluster_info() -> common.ClusterInfo:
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

    runner = _FakeRunner(_exec_in_bash)
    p1, p2, p3, p4 = _patch_setup_dependencies(runner, tmp_path)
    with p1, p2, p3, p4:
        instance_setup.setup_runtime_on_cluster(
            cluster_name='test-cluster',
            setup_commands=['printf "wheel-installed" # trailing comment'],
            cluster_info=_cluster_info(),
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

    runner = _FakeRunner(_truncate_first_then_succeed)
    p1, p2, p3, p4 = _patch_setup_dependencies(runner, tmp_path)
    with p1, p2, p3, p4:
        instance_setup.setup_runtime_on_cluster(
            cluster_name='test-cluster',
            setup_commands=[
                'echo "=== Skypilot wheel installation completed ==="'
            ],
            cluster_info=_cluster_info(),
            ssh_credentials={},
        )

    assert len(runner.calls) == 2


def test_setup_runtime_on_cluster_fails_closed_on_persistent_truncation(
        tmp_path):

    def _always_truncate(attempt, cmd, kwargs):
        del attempt, cmd, kwargs
        return 0, '=== Logs for asynchronous SSH setup ===\n', ''

    runner = _FakeRunner(_always_truncate)
    p1, p2, p3, p4 = _patch_setup_dependencies(runner, tmp_path)
    with p1, p2, p3, p4:
        with pytest.raises(RuntimeError, match='completion marker'):
            instance_setup.setup_runtime_on_cluster(
                cluster_name='test-cluster',
                setup_commands=['echo "should-not-silently-pass"'],
                cluster_info=_cluster_info(),
                ssh_credentials={},
            )

    assert len(runner.calls) == 6
