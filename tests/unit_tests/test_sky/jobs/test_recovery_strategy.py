"""Unit tests for sky.jobs.recovery_strategy helpers."""

import asyncio
import contextlib
import threading
from types import SimpleNamespace
from unittest import mock

import pytest

from sky.jobs import recovery_strategy
from sky.server import common as server_common
from sky.utils import status_lib


def _launch_executor() -> recovery_strategy.StrategyExecutor:
    executor = recovery_strategy.StrategyExecutor.__new__(
        recovery_strategy.StrategyExecutor)
    executor.cluster_name = 'job-1'
    executor.pool = None
    executor.file_mounts_blob_id = None
    executor.job_id = 1
    executor.task_id = 0
    executor.dag = SimpleNamespace(tasks=[])
    executor.starting = set()
    executor.starting_lock = asyncio.Lock()
    executor.starting_signal = asyncio.Condition(lock=executor.starting_lock)
    executor._cleanup_cluster = mock.MagicMock()
    return executor


def _patch_launch_loop(monkeypatch):

    @contextlib.asynccontextmanager
    async def scheduled_launch(*args, **kwargs):
        del args, kwargs
        yield

    monkeypatch.setattr(recovery_strategy.scheduler, 'scheduled_launch',
                        scheduled_launch)
    monkeypatch.setattr(recovery_strategy.sdk, 'api_start', mock.MagicMock())
    monkeypatch.setattr(
        recovery_strategy.sdk, 'launch',
        mock.MagicMock(return_value=server_common.RequestId('launch-request')))
    monkeypatch.setattr(recovery_strategy.state, 'set_restarting_async',
                        mock.AsyncMock())
    monkeypatch.setattr(recovery_strategy.state, 'set_backoff_pending_async',
                        mock.AsyncMock())
    monkeypatch.setattr(recovery_strategy.asyncio, 'sleep', mock.AsyncMock())
    monkeypatch.setattr(
        recovery_strategy.common_utils, 'Backoff',
        mock.MagicMock(return_value=SimpleNamespace(current_backoff=lambda: 0)))


def test_is_oom_failure_detects_oomkilled():
    exc = RuntimeError(
        'Failed to run setup commands on an instance. (exit code 1). '
        'Pod p terminated: OOMKilled (exit code 137).')
    assert recovery_strategy._is_oom_failure(exc) is True


def test_is_oom_failure_detects_out_of_memory_phrase():
    assert recovery_strategy._is_oom_failure(
        RuntimeError('The container ran out of memory.')) is True


def test_is_oom_failure_is_case_insensitive():
    assert recovery_strategy._is_oom_failure(
        RuntimeError('reason: oomkilled')) is True


def test_is_oom_failure_false_for_unrelated():
    assert recovery_strategy._is_oom_failure(
        RuntimeError('/bin/bash: line 1: conda: command not found')) is False


@pytest.mark.asyncio
async def test_submit_request_cancelled_before_id_cancels_submitted_request():
    executor = recovery_strategy.StrategyExecutor.__new__(
        recovery_strategy.StrategyExecutor)
    executor._cancel_request = mock.AsyncMock()
    submit_started = threading.Event()
    finish_submit = threading.Event()

    def submit() -> server_common.RequestId[None]:
        submit_started.set()
        assert finish_submit.wait(timeout=5)
        return server_common.RequestId('launch-request')

    task = asyncio.create_task(executor._submit_request(submit))
    assert await asyncio.to_thread(submit_started.wait, 5)

    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()

    finish_submit.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    executor._cancel_request.assert_awaited_once_with('launch-request')


@pytest.mark.asyncio
async def test_cancel_request_api_failure_does_not_raise(monkeypatch):
    executor = recovery_strategy.StrategyExecutor.__new__(
        recovery_strategy.StrategyExecutor)
    monkeypatch.setattr(
        recovery_strategy.sdk, 'api_cancel',
        mock.MagicMock(side_effect=RuntimeError('server unreachable')))
    sdk_get = mock.MagicMock()
    monkeypatch.setattr(recovery_strategy.sdk, 'get', sdk_get)

    await executor._cancel_request('launch-request')

    sdk_get.assert_not_called()


@pytest.mark.asyncio
async def test_wait_until_job_starts_cluster_preempted_marks_retryable(
        monkeypatch):
    executor = _launch_executor()
    monkeypatch.setattr(
        recovery_strategy.backend_utils, 'refresh_cluster_status_handle',
        mock.MagicMock(return_value=(status_lib.ClusterStatus.STOPPED, None)))

    submitted_at, cluster_unavailable = await (
        executor._wait_until_job_starts_on_cluster())

    assert submitted_at is None
    assert cluster_unavailable is True


# FL START: OOM is terminal during startup and recovery.
@pytest.mark.asyncio
@pytest.mark.parametrize('refresh_raises', [False, True])
async def test_wait_until_job_starts_oom_is_terminal(monkeypatch, workload_pods,
                                                     refresh_raises):
    executor = _launch_executor()
    workload_pods.set_pods()
    refresh = mock.MagicMock(return_value=(status_lib.ClusterStatus.INIT,
                                           workload_pods.handle))
    if refresh_raises:
        refresh.side_effect = RuntimeError(
            'command terminated with exit code 137')
    monkeypatch.setattr(recovery_strategy.backend_utils,
                        'refresh_cluster_status_handle', refresh)
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))
    with pytest.raises(recovery_strategy.exceptions.ClusterSetUpError,
                       match='OOMKilled'):
        await executor._wait_until_job_starts_on_cluster()
    assert refresh.call_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize('reason,refresh_raises', [
    ('Error', False),
    ('OOMKilled', True),
])
async def test_startup_unreadable_oom_evidence_waits_then_resumes(
        monkeypatch, workload_pods, reason, refresh_raises):
    executor = _launch_executor()
    workload_pods.set_pods(reason=reason)
    readable_pods = workload_pods.api.list_namespaced_pod.return_value
    outages = recovery_strategy.MAX_JOB_CHECKING_RETRY + 2
    workload_pods.api.list_namespaced_pod.side_effect = [
        RuntimeError('503 unavailable') for _ in range(outages)
    ] + [readable_pods]
    refresh = mock.MagicMock(return_value=(status_lib.ClusterStatus.INIT,
                                           workload_pods.handle))
    if refresh_raises:
        refresh.side_effect = [
            RuntimeError('exec failed: OOMKilled') for _ in range(outages)
        ] + [(status_lib.ClusterStatus.INIT, workload_pods.handle)]
    monkeypatch.setattr(recovery_strategy.backend_utils,
                        'refresh_cluster_status_handle', refresh)
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))
    sleep = mock.AsyncMock()
    monkeypatch.setattr(recovery_strategy.asyncio, 'sleep', sleep)

    if reason == 'OOMKilled':
        with pytest.raises(recovery_strategy.exceptions.ClusterSetUpError,
                           match='OOMKilled'):
            await executor._wait_until_job_starts_on_cluster()
    else:
        assert await executor._wait_until_job_starts_on_cluster() == (None,
                                                                      True)
    assert workload_pods.api.list_namespaced_pod.call_count == outages + 1
    assert sleep.await_count == outages
    assert all(0 < call.args[0] <= 10 for call in sleep.await_args_list)


@pytest.mark.asyncio
@pytest.mark.parametrize('failed_read', ['pod', 'cluster'])
async def test_startup_unreadable_evidence_wait_can_be_cancelled(
        monkeypatch, workload_pods, failed_read):
    executor = _launch_executor()
    refresh = mock.MagicMock(return_value=(status_lib.ClusterStatus.INIT,
                                           workload_pods.handle))
    if failed_read == 'pod':
        workload_pods.api.list_namespaced_pod.side_effect = RuntimeError('503')
    else:
        refresh.side_effect = (
            recovery_strategy.exceptions.ClusterStatusFetchingError('503'))
    monkeypatch.setattr(recovery_strategy.backend_utils,
                        'refresh_cluster_status_handle', refresh)
    waiting = asyncio.Event()
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))

    async def wait_for_cancellation(delay):
        assert delay > 0
        waiting.set()
        await asyncio.Future()

    monkeypatch.setattr(recovery_strategy.asyncio, 'sleep',
                        wait_for_cancellation)
    task = asyncio.create_task(executor._wait_until_job_starts_on_cluster())
    try:
        # Cancel only after the provider outage reaches its backoff wait.
        await asyncio.wait_for(waiting.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
        assert task.cancelled()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize('container,message', [
    ('ray-node', 'command terminated with exit code 137'),
    ('log-sidecar', 'Pod failed: OOMKilled (exit code 137)'),
])
async def test_launch_confirms_workload_oom_before_recovery_cleanup(
        monkeypatch, workload_pods, container, message):
    executor = _launch_executor()
    _patch_launch_loop(monkeypatch)
    workload_pods.set_pods(container=container)
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))
    monkeypatch.setattr(recovery_strategy.sdk, 'stream_and_get',
                        mock.MagicMock(side_effect=RuntimeError(message)))
    if container == 'ray-node':
        with pytest.raises(recovery_strategy.exceptions.ClusterSetUpError,
                           match='OOMKilled'):
            await executor._launch(max_retry=1, raise_on_failure=False)
        executor._cleanup_cluster.assert_not_called()
    else:
        assert await executor._launch(max_retry=1,
                                      raise_on_failure=False) is None
        executor._cleanup_cluster.assert_called_once()
    assert recovery_strategy.sdk.launch.call_count == 1
    recovery_strategy.state.set_backoff_pending_async.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize('reason', ['OOMKilled', 'Error'])
async def test_launch_preserves_pod_until_failure_evidence_is_readable(
        monkeypatch, workload_pods, reason):
    executor = _launch_executor()
    _patch_launch_loop(monkeypatch)
    workload_pods.set_pods(reason=reason)
    readable_pods = workload_pods.api.list_namespaced_pod.return_value
    reads = 0

    def read_pods(*args, **kwargs):
        nonlocal reads
        executor._cleanup_cluster.assert_not_called()
        recovery_strategy.sdk.launch.assert_called_once()
        reads += 1
        if reads <= 2:
            raise RuntimeError('503 unavailable')
        return readable_pods

    workload_pods.api.list_namespaced_pod.side_effect = read_pods
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))
    monkeypatch.setattr(recovery_strategy.sdk, 'stream_and_get',
                        mock.MagicMock(side_effect=RuntimeError('exit 137')))
    if reason == 'OOMKilled':
        with pytest.raises(recovery_strategy.exceptions.ClusterSetUpError,
                           match='OOMKilled'):
            await executor._launch(max_retry=1, raise_on_failure=False)
        executor._cleanup_cluster.assert_not_called()
    else:
        assert await executor._launch(max_retry=1,
                                      raise_on_failure=False) is None
        executor._cleanup_cluster.assert_called_once()
    assert reads == 3


@pytest.mark.asyncio
@pytest.mark.parametrize('phase', ['startup', 'launch'])
async def test_shared_pool_oom_is_not_attributed_to_current_job(
        monkeypatch, workload_pods, phase):
    executor = _launch_executor()
    executor.pool = 'shared-pool'
    workload_pods.set_pods(previous=True)
    if phase == 'startup':
        monkeypatch.setattr(
            recovery_strategy.backend_utils, 'refresh_cluster_status_handle',
            mock.MagicMock(return_value=(status_lib.ClusterStatus.INIT,
                                         workload_pods.handle)))
        assert await executor._wait_until_job_starts_on_cluster() == (None,
                                                                      True)
    else:
        _patch_launch_loop(monkeypatch)
        monkeypatch.setattr(recovery_strategy.serve_utils,
                            'get_next_cluster_name',
                            mock.MagicMock(return_value='shared-replica'))
        monkeypatch.setattr(recovery_strategy.sdk, 'exec',
                            mock.MagicMock(return_value='exec-request'))
        monkeypatch.setattr(
            recovery_strategy.sdk, 'get',
            mock.MagicMock(side_effect=RuntimeError('replica OOMKilled')))
        assert await executor._launch(max_retry=1,
                                      raise_on_failure=False) is None
    workload_pods.api.list_namespaced_pod.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize('field,message,raise_on_failure', [
    ('cluster_yaml', 'launch stream disconnected', False),
    ('cluster_yaml', 'Pod failed: OOMKilled', True),
    ('cluster_yaml', 'Pod failed: OOMKilled', False),
    ('cluster_name_on_cloud', 'Pod failed: OOMKilled', True),
])
async def test_launch_cleared_cluster_identity_preserves_failure_policy(
        monkeypatch, workload_pods, field, message, raise_on_failure):
    executor = _launch_executor()
    _patch_launch_loop(monkeypatch)
    # Failover may retain the handle after removing its cluster config.
    setattr(workload_pods.handle, field, None)
    if field == 'cluster_yaml':
        recovery_strategy.global_user_state.get_cluster_yaml_dict.side_effect = (
            ValueError('Attempted to read a None YAML.'))
    workload_pods.set_pods()
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))
    monkeypatch.setattr(recovery_strategy.sdk, 'stream_and_get',
                        mock.MagicMock(side_effect=RuntimeError(message)))
    launch = executor._launch(max_retry=1, raise_on_failure=raise_on_failure)
    if raise_on_failure:
        with pytest.raises(recovery_strategy.exceptions.ClusterSetUpError,
                           match='OOMKilled'):
            await asyncio.wait_for(launch, timeout=5)
        executor._cleanup_cluster.assert_not_called()
    else:
        assert await asyncio.wait_for(launch, timeout=5) is None
        executor._cleanup_cluster.assert_called_once()
    recovery_strategy.sdk.launch.assert_called_once()
    recovery_strategy.global_user_state.get_cluster_yaml_dict.assert_not_called(
    )
    workload_pods.api.list_namespaced_pod.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize('error',
                         [ValueError('invalid YAML'),
                          KeyError('provider')])
async def test_startup_local_config_error_uses_bounded_retry_budget(
        monkeypatch, workload_pods, error):
    executor = _launch_executor()
    refresh = mock.MagicMock(side_effect=error)
    monkeypatch.setattr(recovery_strategy.backend_utils,
                        'refresh_cluster_status_handle', refresh)
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=workload_pods.handle))
    recovery_strategy.global_user_state.get_cluster_yaml_dict.side_effect = error
    sleep = mock.AsyncMock()
    monkeypatch.setattr(recovery_strategy.asyncio, 'sleep', sleep)
    assert await asyncio.wait_for(executor._wait_until_job_starts_on_cluster(),
                                  timeout=5) == (None, False)
    assert refresh.call_count == recovery_strategy.MAX_JOB_CHECKING_RETRY
    workload_pods.api.list_namespaced_pod.assert_not_called()
    sleep.assert_not_awaited()


# FL END: OOM is terminal during startup and recovery.


@pytest.mark.asyncio
async def test_launch_repeated_controller_error_fails_after_one_retry(
        monkeypatch):
    executor = _launch_executor()
    _patch_launch_loop(monkeypatch)
    stream = mock.MagicMock(side_effect=OSError('handle is closed'))
    monkeypatch.setattr(recovery_strategy.sdk, 'stream_and_get', stream)

    with pytest.raises(recovery_strategy.exceptions.ManagedJobControllerError,
                       match='after 2 unexpected controller/dispatch failures'):
        await executor._launch(max_retry=None)

    assert recovery_strategy.sdk.launch.call_count == 2
    assert stream.call_count == 2
    assert executor._cleanup_cluster.call_count == 2
    recovery_strategy.state.set_backoff_pending_async.assert_awaited_once()


@pytest.mark.asyncio
async def test_launch_resource_unavailable_resets_controller_failure_budget(
        monkeypatch):
    executor = _launch_executor()
    _patch_launch_loop(monkeypatch)
    unavailable = recovery_strategy.exceptions.ResourcesUnavailableError(
        'capacity unavailable')
    unavailable.with_failover_history([
        recovery_strategy.exceptions.ResourcesUnavailableError(
            'provider stock unavailable')
    ])
    stream = mock.MagicMock(side_effect=[
        OSError('handle is closed'), unavailable,
        OSError('handle is closed'),
        OSError('handle is closed')
    ])
    monkeypatch.setattr(recovery_strategy.sdk, 'stream_and_get', stream)

    with pytest.raises(recovery_strategy.exceptions.ManagedJobControllerError):
        await executor._launch(max_retry=None)

    assert recovery_strategy.sdk.launch.call_count == 4
    assert executor._cleanup_cluster.call_count == 4


@pytest.mark.asyncio
async def test_launch_healthy_runtime_without_job_fails_after_one_retry(
        monkeypatch):
    executor = _launch_executor()
    _patch_launch_loop(monkeypatch)
    monkeypatch.setattr(recovery_strategy.sdk, 'stream_and_get',
                        mock.MagicMock())
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=None))
    executor._wait_until_job_starts_on_cluster = mock.AsyncMock(
        return_value=(None, False))

    with pytest.raises(recovery_strategy.exceptions.ManagedJobControllerError,
                       match='runtime was healthy'):
        await executor._launch(max_retry=None)

    assert recovery_strategy.sdk.launch.call_count == 2
    assert executor._cleanup_cluster.call_count == 2
    assert executor._wait_until_job_starts_on_cluster.await_count == 2


@pytest.mark.asyncio
async def test_failover_launch_persists_provider_cluster_name(monkeypatch):

    async def fake_launch(self,
                          max_retry=3,
                          raise_on_failure=True,
                          recovery=False):
        del self, max_retry, raise_on_failure, recovery
        return 123.0

    class FakeHandle:

        def __init__(self):
            self.launched_resources = SimpleNamespace(cloud='Kubernetes',
                                                      region='cks-dev-rno2a',
                                                      zone=None)
            self.cached_cluster_info = None
            self.cluster_name_on_cloud = 'job-76-2efc4401'

    monkeypatch.setattr(recovery_strategy.StrategyExecutor, '_launch',
                        fake_launch)
    monkeypatch.setattr(recovery_strategy.backends, 'CloudVmRayResourceHandle',
                        FakeHandle)
    monkeypatch.setattr(recovery_strategy.global_user_state,
                        'get_handle_from_cluster_name',
                        mock.MagicMock(return_value=FakeHandle()))
    set_job_infra = mock.MagicMock()
    set_cluster_name_on_cloud = mock.MagicMock()
    monkeypatch.setattr(recovery_strategy.state, 'set_job_infra', set_job_infra)
    monkeypatch.setattr(recovery_strategy.state, 'set_cluster_name_on_cloud',
                        set_cluster_name_on_cloud)
    executor = recovery_strategy.FailoverStrategyExecutor.__new__(
        recovery_strategy.FailoverStrategyExecutor)
    executor.cluster_name = 'job-76'
    executor.job_id = 76
    executor.task_id = 0

    submitted_at = await executor._launch()

    assert submitted_at == 123.0
    set_job_infra.assert_called_once_with(76,
                                          cloud='Kubernetes',
                                          region='cks-dev-rno2a',
                                          zone=None,
                                          current_node_names=None)
    set_cluster_name_on_cloud.assert_called_once_with(76, 0, 'job-76-2efc4401')
