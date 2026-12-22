import { apiClient } from '@/data/connectors/client';
import {
  getContextGPUData,
  getContextJobs,
  getDirectVMInventory,
  summarizeKubernetesDemand,
} from '@/data/connectors/infra';

jest.mock('@/data/connectors/client', () => ({
  apiClient: {
    post: jest.fn(),
    get: jest.fn(),
  },
}));

describe('getContextGPUData', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses provider-discovered CKS capacity without a pool selector', async () => {
    apiClient.post.mockResolvedValue({
      ok: true,
      headers: { get: () => 'request-id' },
    });
    apiClient.get.mockResolvedValue({
      ok: true,
      json: async () => ({
        return_value: JSON.stringify({
          node_info_dict: Object.fromEntries(
            Array.from({ length: 8 }, (_, index) => [
              `node-${index}`,
              {
                name: `node-${index}`,
                accelerator_type: 'H100',
                total: { accelerator_count: 8 },
                free: { accelerators_available: 0 },
              },
            ])
          ),
          autoscaling_capacity: [
            {
              node_pool: 'flourish-h100-spot',
              accelerator_type: 'H100',
              accelerators_per_node: 8,
              current_nodes: 8,
              min_nodes: 8,
              max_nodes: 20,
            },
          ],
        }),
      }),
    });

    const result = await getContextGPUData('cks-use06a');

    expect(apiClient.post).toHaveBeenCalledWith('/kubernetes_node_info', {
      context: 'cks-use06a',
    });
    expect(result.perContextGPUs).toEqual([
      expect.objectContaining({
        gpu_name: 'H100',
        gpu_total: 64,
        gpu_min: 64,
        gpu_max: 160,
      }),
    ]);
  });

  it('derives heterogeneous GKE headroom from every autoscaled GPU pool', async () => {
    apiClient.post.mockResolvedValue({
      ok: true,
      headers: { get: () => 'request-id' },
    });
    apiClient.get.mockResolvedValue({
      ok: true,
      json: async () => ({
        return_value: JSON.stringify({
          node_info_dict: Object.fromEntries([
            ...Array.from({ length: 1 }, (_, index) => [
              `one-gpu-${index}`,
              {
                name: `one-gpu-${index}`,
                node_pool: 'a100-1',
                accelerator_type: 'A100',
                total: { accelerator_count: 1 },
                free: { accelerators_available: 0 },
              },
            ]),
            ...Array.from({ length: 4 }, (_, index) => [
              `two-gpu-${index}`,
              {
                name: `two-gpu-${index}`,
                node_pool: 'a100-2',
                accelerator_type: 'A100',
                total: { accelerator_count: 2 },
                free: { accelerators_available: 0 },
              },
            ]),
            ...Array.from({ length: 3 }, (_, index) => [
              `four-gpu-${index}`,
              {
                name: `four-gpu-${index}`,
                node_pool: 'a100-4',
                accelerator_type: 'A100',
                total: { accelerator_count: 4 },
                free: { accelerators_available: 1 },
              },
            ]),
            [
              'cpu-node',
              {
                name: 'cpu-node',
                node_pool: 'cpu',
                accelerator_type: null,
                total: { accelerator_count: 0 },
                free: { accelerators_available: 0 },
              },
            ],
          ]),
          autoscaling_capacity: [
            {
              node_pool: 'a100-1',
              instance_type: 'a2-highgpu-1g',
              accelerator_type: 'A100',
              accelerators_per_node: 1,
              current_nodes: 1,
              min_nodes: 0,
              max_nodes: 10,
            },
            {
              node_pool: 'a100-2',
              accelerator_type: 'A100',
              accelerators_per_node: 2,
              current_nodes: 4,
              min_nodes: 0,
              max_nodes: 10,
            },
            {
              node_pool: 'a100-4',
              accelerator_type: 'A100',
              accelerators_per_node: 4,
              current_nodes: 3,
              min_nodes: 1,
              max_nodes: 3,
            },
            {
              node_pool: 'cpu',
              accelerator_type: null,
              accelerators_per_node: 0,
              current_nodes: 1,
              min_nodes: 1,
              max_nodes: 50,
              instance_type: 'e2-standard-16',
            },
            {
              node_pool: 'cpu-large',
              accelerators_per_node: 0,
              current_nodes: 0,
              min_nodes: 0,
              max_nodes: 8,
              instance_type: 'n2d-standard-96',
            },
          ],
        }),
      }),
    });

    const result = await getContextGPUData('gke_project_us-central1-a_cluster');

    expect(apiClient.post).toHaveBeenCalledWith('/kubernetes_node_info', {
      context: 'gke_project_us-central1-a_cluster',
    });
    expect(result.perContextGPUs).toEqual([
      expect.objectContaining({
        node_pool: 'a100-1',
        gpu_name: 'A100',
        gpu_total: 1,
        gpu_min: 0,
        gpu_max: 10,
      }),
      expect.objectContaining({
        node_pool: 'a100-2',
        gpu_name: 'A100',
        gpu_total: 8,
        gpu_min: 0,
        gpu_max: 20,
      }),
      expect.objectContaining({
        node_pool: 'a100-4',
        gpu_name: 'A100',
        gpu_total: 12,
        gpu_free: 3,
        gpu_min: 4,
        gpu_max: 12,
      }),
    ]);
    expect(result.demand.autoscalingCapacity).toContainEqual({
      node_pool: 'cpu-large',
      accelerators_per_node: 0,
      current_nodes: 0,
      min_nodes: 0,
      max_nodes: 8,
      instance_type: 'n2d-standard-96',
    });
    expect(result.perNodeGPUs[0]).toEqual(
      expect.objectContaining({
        node_pool: 'a100-1',
        instance_type: 'a2-highgpu-1g',
      })
    );
    expect(result.perNodeGPUs).toContainEqual(
      expect.objectContaining({
        node_pool: 'cpu',
        instance_type: 'e2-standard-16',
        autoscaling: expect.objectContaining({ min_nodes: 1, max_nodes: 50 }),
      })
    );
  });

  it('summarizes pending pods and exact provider capacity evidence', () => {
    expect(
      summarizeKubernetesDemand(
        [
          { phase: 'Pending', accelerators: 8 },
          { phase: 'Running', accelerators: 8 },
          { phase: 'Pending', accelerators: 0 },
        ],
        [
          {
            node_pool: 'h100ib-rno2a-spot',
            target_nodes: 1,
            queued_nodes: 1,
            in_progress_nodes: 0,
            capacity_condition: {
              status: 'False',
              reason: 'CWInsufficientCapacity',
              message: '1 pending node awaits spot capacity.',
              lastTransitionTime: '2026-10-25T03:00:05Z',
            },
          },
        ]
      )
    ).toEqual({
      pendingPods: 1,
      pendingGpus: 8,
      runningPods: 1,
      targetNodes: 1,
      queuedNodes: 1,
      inProgressNodes: 0,
      capacityIssues: [
        {
          nodePool: 'h100ib-rno2a-spot',
          reason: 'CWInsufficientCapacity',
          message: '1 pending node awaits spot capacity.',
          lastTransitionTime: '2026-10-25T03:00:05Z',
        },
      ],
    });
  });
});

describe('getDirectVMInventory', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns normalized direct VM inventory from the immediate endpoint', async () => {
    apiClient.get.mockResolvedValue({
      ok: true,
      json: async () => ({
        configured: true,
        observed_at: '2026-10-19T12:00:00+00:00',
        instances: [{ name: 'alice-gpu', status: 'RUNNING' }],
        errors: [],
      }),
    });

    await expect(getDirectVMInventory()).resolves.toEqual({
      configured: true,
      observed_at: '2026-10-19T12:00:00+00:00',
      instances: [{ name: 'alice-gpu', status: 'RUNNING' }],
      errors: [],
    });
    expect(apiClient.get).toHaveBeenCalledWith('/direct_vm_inventory');
  });
});

describe('getContextJobs', () => {
  it('attributes active jobs to nodes and tracks pending jobs per context', async () => {
    const stats = await getContextJobs([
      {
        id: 101,
        cloud: 'Kubernetes',
        region: 'gke-cluster',
        status: 'RUNNING',
        node_names: 'cpu-node-1, cpu-node-2',
      },
      {
        id: 101,
        cloud: 'Kubernetes',
        region: 'gke-cluster',
        status: 'RUNNING',
        node_names: 'cpu-node-1',
      },
      {
        id: 102,
        cloud: 'Kubernetes',
        region: 'gke-cluster',
        status: 'PENDING',
        node_names: 'stale-node',
      },
      {
        id: 103,
        cloud: 'Kubernetes',
        region: 'gke-cluster',
        status: 'STARTING',
        node_names: '',
      },
    ]);

    expect(stats['kubernetes/gke-cluster']).toEqual({
      clusters: 0,
      jobs: 4,
      pendingJobs: 1,
      unassignedJobs: 1,
      jobIdsByNode: {
        'cpu-node-1': [101],
        'cpu-node-2': [101],
      },
    });
  });
});
