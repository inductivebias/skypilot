"""Data Models for SkyPilot."""

import collections
import dataclasses
import enum
import getpass
import os
from typing import Any, ClassVar, Dict, List, Optional

import pydantic

from sky.skylet import constants
from sky.utils import common_utils


class UserType(enum.Enum):
    """Enum for user types."""
    # Internal system users (SERVER_ID, SKYPILOT_SYSTEM_USER_ID)
    SYSTEM = 'system'
    # Users authenticated by basic auth on the API server that have a password
    BASIC = 'basic'
    # Service accounts
    SA = 'sa'
    # Users authenticated via SSO
    SSO = 'sso'
    # Users authenticated by basic auth on the ingress that have no password
    LEGACY = 'legacy'


@dataclasses.dataclass
class User:
    """Dataclass to store user information."""
    # User hash
    id: str
    # Display name of the user
    name: Optional[str] = None
    password: Optional[str] = None
    created_at: Optional[int] = None
    user_type: Optional[str] = None
    # The user's preferred default workspace, if one has been set.
    # Resolution and RBAC validation live in sky/workspaces/; this field is
    # just the persisted value. None means "no preference set".
    preferred_workspace: Optional[str] = None

    def __init__(
        self,
        id: str,  # pylint: disable=redefined-builtin
        name: Optional[str] = None,
        password: Optional[str] = None,
        created_at: Optional[int] = None,
        user_type: Optional[str] = None,
        preferred_workspace: Optional[str] = None,
    ):
        self.id = id.strip().lower()
        self.name = name
        self.password = password
        self.created_at = created_at
        self.user_type = user_type
        self.preferred_workspace = preferred_workspace

    def to_dict(self) -> Dict[str, Any]:
        return {
            'id': self.id,
            'name': self.name,
            'user_type': self.user_type,
            'preferred_workspace': self.preferred_workspace,
        }

    @classmethod
    def get_current_user(cls) -> 'User':
        """Returns the current user."""
        user_name = os.getenv(constants.USER_ENV_VAR, getpass.getuser())
        user_hash = common_utils.get_user_hash()
        return User(id=user_hash, name=user_name)

    def is_service_account(self) -> bool:
        """Check if the user is a service account."""
        return self.id.lower().startswith('sa-')


RealtimeGpuAvailability = collections.namedtuple(
    'RealtimeGpuAvailability', ['gpu', 'counts', 'capacity', 'available'])


@dataclasses.dataclass
class KubernetesNodeInfo:
    """Dataclass to store Kubernetes node information."""
    name: str
    accelerator_type: Optional[str]
    # Resources available on the node. E.g., {'nvidia.com/gpu': '2'}
    total: Dict[str, int]
    free: Dict[str, int]
    # IP address of the node (external IP preferred, fallback to internal IP)
    ip_address: Optional[str] = None
    # CPU count (total CPUs available on the node)
    cpu_count: Optional[float] = None
    # Memory in GB (total memory available on the node)
    memory_gb: Optional[float] = None
    # Free CPU count (free CPUs available on the node after pod allocations)
    cpu_free: Optional[float] = None
    # Free memory in GB (free memory available on the node after pod
    # allocations)
    memory_free_gb: Optional[float] = None
    # Whether the node is ready (all conditions are satisfied)
    is_ready: bool = True
    # Whether the node is cordoned (spec.unschedulable is true)
    is_cordoned: bool = False
    # List of taints on the node, each taint is a dict with 'key', 'value',
    # 'effect', and optionally 'tolerated' (a bool indicating whether the
    # taint is matched by an entry in the configured
    # `kubernetes.pod_config.spec.tolerations`).
    taints: Optional[List[Dict[str, Any]]] = None
    # Provider node-pool name when exposed as a Kubernetes node label.
    node_pool: Optional[str] = None


@dataclasses.dataclass
class KubernetesAutoscalingCapacity:
    """One autoscaled Kubernetes node pool's live capacity bounds."""
    node_pool: str
    accelerator_type: Optional[str]
    accelerators_per_node: int
    current_nodes: int
    min_nodes: int
    max_nodes: int
    # Provider-specific live demand. None means the provider does not expose
    # the field; zero is an authoritative zero.
    target_nodes: Optional[int] = None
    queued_nodes: Optional[int] = None
    in_progress_nodes: Optional[int] = None
    # The provider's exact capacity condition, when available.
    capacity_condition: Optional[Dict[str, str]] = None
    # Provider machine type for this node pool, when available.
    instance_type: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            key: value
            for key, value in dataclasses.asdict(self).items()
            if value is not None
        }


@dataclasses.dataclass
class KubernetesPodAllocation:
    """One scheduled pod's accelerator request and selected labels."""
    node_name: str
    labels: Dict[str, str]
    accelerators: int

    def to_dict(self) -> Dict[str, Any]:
        return dataclasses.asdict(self)


@dataclasses.dataclass
class KubernetesPodObservation:
    """One selected pod's scheduling identity and condition evidence."""
    name: str
    namespace: str
    uid: str
    phase: Optional[str]
    node_name: Optional[str]
    labels: Dict[str, str]
    accelerators: int
    created_at: Optional[str]
    conditions: List[Dict[str, str]]
    containers: List[Dict[str, Any]]

    def to_dict(self) -> Dict[str, Any]:
        return dataclasses.asdict(self)


@dataclasses.dataclass
class KubernetesNodesInfo:
    """Dataclass to store Kubernetes node info map."""
    # The nodes in the cluster, keyed by node name.
    node_info_dict: Dict[str, KubernetesNodeInfo]
    # Additional hint for the node info.
    hint: str
    # One exact read-only custom resource requested with the node snapshot.
    custom_resource: Optional[Dict[str, Any]] = None
    # Live bounds for autoscaled accelerator node pools, when the configured
    # provider exposes a queryable source of truth.
    autoscaling_capacity: Optional[List[KubernetesAutoscalingCapacity]] = None
    # Scheduled accelerator requests. None means they were not requested or
    # could not be observed; an empty list is an authoritative zero.
    pod_allocations: Optional[List[KubernetesPodAllocation]] = None
    # Accelerator pods and labeled zero-accelerator pods, including pods not
    # assigned to a node yet. Conditions retain Kubernetes' exact evidence.
    pod_observations: Optional[List[KubernetesPodObservation]] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            'node_info_dict': {
                node_name: dataclasses.asdict(node_info)
                for node_name, node_info in self.node_info_dict.items()
            },
            'hint': self.hint,
            'custom_resource': self.custom_resource,
            'autoscaling_capacity': [
                capacity.to_dict()
                for capacity in (self.autoscaling_capacity or [])
            ],
            'pod_allocations':
                (None if self.pod_allocations is None else
                 [allocation.to_dict() for allocation in self.pod_allocations]),
            'pod_observations': (None if self.pod_observations is None else [
                observation.to_dict() for observation in self.pod_observations
            ]),
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> 'KubernetesNodesInfo':
        return cls(
            node_info_dict={
                node_name: KubernetesNodeInfo(**node_info)
                for node_name, node_info in data['node_info_dict'].items()
            },
            hint=data['hint'],
            custom_resource=data.get('custom_resource'),
            autoscaling_capacity=[
                KubernetesAutoscalingCapacity(**{
                    'accelerator_type': None,
                    **capacity,
                }) for capacity in data.get('autoscaling_capacity', [])
            ],
            pod_allocations=(None if data.get('pod_allocations') is None else [
                KubernetesPodAllocation(**allocation)
                for allocation in data['pod_allocations']
            ]),
            pod_observations=(None
                              if data.get('pod_observations') is None else [
                                  KubernetesPodObservation(**observation)
                                  for observation in data['pod_observations']
                              ]),
        )


class VolumeConfig(pydantic.BaseModel):
    """Configuration for creating a volume."""
    # If any fields changed, increment the version. For backward compatibility,
    # modify the __setstate__ method to handle the old version.
    _VERSION: ClassVar[int] = 1

    _version: int
    name: str
    type: str
    cloud: str
    region: Optional[str]
    zone: Optional[str]
    name_on_cloud: str
    size: Optional[str]
    config: Dict[str, Any] = {}
    labels: Optional[Dict[str, str]] = None
    id_on_cloud: Optional[str] = None

    def __getstate__(self) -> Dict[str, Any]:
        state = super().__getstate__()
        state['_version'] = self._VERSION
        return state

    def __setstate__(self, state: Dict[str, Any]) -> None:
        """Set state from pickled state, for backward compatibility."""
        super().__setstate__(state)
        version = state.pop('_version', None)
        if version is None:
            version = -1

        if version < 0:
            state['id_on_cloud'] = None

        state['_version'] = self._VERSION
        self.__dict__.update(state)
