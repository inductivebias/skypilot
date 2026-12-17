"""Provider-boundary fixtures for managed-job failure tests."""
# FL START: shared pod evidence for workload OOM regressions.
from types import SimpleNamespace
from unittest import mock

from kubernetes import client as k8s
import pytest

from sky import clouds
from sky.adaptors import kubernetes
from sky.jobs import utils as jobs_utils


@pytest.fixture
def workload_pods(monkeypatch):
    """Keep real classification, replacing only state and provider I/O."""
    handle = SimpleNamespace(
        launched_resources=SimpleNamespace(cloud=clouds.Kubernetes()),
        cluster_yaml='test-cluster.yaml',
        cluster_name_on_cloud='test-cluster-provider-name')
    api = mock.MagicMock()
    api.list_namespaced_pod.return_value = k8s.V1PodList(items=[])
    monkeypatch.setattr(kubernetes, 'core_api',
                        mock.MagicMock(return_value=api))
    monkeypatch.setattr(
        jobs_utils.global_user_state, 'get_cluster_yaml_dict',
        mock.MagicMock(return_value={
            'provider': {
                'context': 'test-context',
                'namespace': 'test-namespace'
            }
        }))

    def set_pods(reason='OOMKilled',
                 previous=False,
                 container='ray-node',
                 healthy_head=False):
        terminated = k8s.V1ContainerState(
            terminated=k8s.V1ContainerStateTerminated(exit_code=137,
                                                      reason=reason))
        status = k8s.V1ContainerStatus(
            name=container,
            image='test-image',
            image_id='test-digest',
            ready=False,
            restart_count=int(previous),
            state=k8s.V1ContainerState(waiting=k8s.V1ContainerStateWaiting(
                reason='CrashLoopBackOff')) if previous else terminated,
            last_state=terminated if previous else None)
        pod = k8s.V1Pod(metadata=k8s.V1ObjectMeta(name='test-worker',
                                                  uid='current-pod'),
                        status=k8s.V1PodStatus(phase='Failed',
                                               container_statuses=[status]))
        pods = [pod]
        if healthy_head:
            head_status = k8s.V1ContainerStatus(
                name='ray-node',
                image='test-image',
                image_id='test-digest',
                ready=True,
                restart_count=0,
                state=k8s.V1ContainerState(
                    running=k8s.V1ContainerStateRunning()))
            pods.insert(
                0,
                k8s.V1Pod(
                    metadata=k8s.V1ObjectMeta(name='test-head',
                                              uid='healthy-head'),
                    status=k8s.V1PodStatus(phase='Running',
                                           container_statuses=[head_status])))
        api.list_namespaced_pod.return_value = k8s.V1PodList(items=pods)
        return pod

    return SimpleNamespace(handle=handle, api=api, set_pods=set_pods)


# FL END: shared pod evidence for workload OOM regressions.
