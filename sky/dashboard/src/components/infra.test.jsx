import { fireEvent, render, screen } from '@testing-library/react';
import {
  aggregateCpuJobsCapacity,
  aggregateGPUsForContexts,
  buildNodeJobRows,
  ContextDetails,
  DirectVMInfrastructure,
  getNodeJobInfrastructureOptions,
  GpuTypeSummaryStrip,
  groupKubernetesNodePools,
  inferVcpuPerNode,
  InfrastructureSection,
  NodeJobHistory,
  paginateNodeJobRows,
  sortInfrastructureSections,
  summarizeCpuPoolCapacity,
  summarizeDirectVMZones,
} from '@/components/infra';
import { getInfraContextHref } from '@/utils/infraUtils';

describe('getInfraContextHref', () => {
  it('links only infrastructure with a context detail page', () => {
    expect(getInfraContextHref('Kubernetes', 'cks-use06a')).toBe(
      '/infra/cks-use06a'
    );
    expect(getInfraContextHref('SSH', 'deploy-lambda-1')).toBe(
      '/infra/ssh-deploy-lambda-1'
    );
    expect(getInfraContextHref('Slurm', 'training/partition')).toBe(
      '/infra/training%2Fpartition'
    );
    expect(getInfraContextHref('AWS', 'us-east-1')).toBeNull();
    expect(getInfraContextHref('Kubernetes', null)).toBeNull();
  });
});

describe('getNodeJobInfrastructureOptions', () => {
  it('keeps the persisted SSH context prefix when filtering jobs', () => {
    expect(
      getNodeJobInfrastructureOptions('ssh-deploy-lambda-1')
    ).toMatchObject({
      cloud: 'SSH',
      region: 'ssh-deploy-lambda-1',
      requireNodeNames: true,
    });
  });

  it('uses the Kubernetes context unchanged when filtering jobs', () => {
    expect(getNodeJobInfrastructureOptions('cks-use06a')).toMatchObject({
      cloud: 'Kubernetes',
      region: 'cks-use06a',
      requireNodeNames: true,
    });
  });
});

it('keeps tertiary infrastructure after inactive SSH node pools', () => {
  const sections = [
    { name: 'Personal VMs', hasActivity: true, tertiary: true, priority: 6 },
    { name: 'Kubernetes', hasActivity: true, priority: 2 },
    { name: 'SSH Node Pool', hasActivity: false, priority: 5 },
  ];

  expect(sortInfrastructureSections(sections).map(({ name }) => name)).toEqual([
    'Kubernetes',
    'SSH Node Pool',
    'Personal VMs',
  ]);
});

describe('aggregateGPUsForContexts', () => {
  const gpus = [
    {
      context: 'ssh-lambda',
      gpu_name: 'NVIDIA H100',
      gpu_total: 20,
      gpu_free: 4,
      gpu_not_ready: 1,
    },
    {
      context: 'gke-west',
      gpu_name: 'H100',
      gpu_total: 48,
      gpu_free: 8,
      gpu_not_ready: 2,
    },
    {
      context: 'gke-east',
      gpu_name: 'H100',
      gpu_total: 8,
      gpu_free: 3,
      gpu_not_ready: 0,
    },
    {
      context: 'gke-west',
      gpu_name: 'A100',
      gpu_total: 4,
      gpu_free: 4,
      gpu_not_ready: 0,
    },
  ];

  it('keeps overlapping GPU types separate across context sets', () => {
    expect(aggregateGPUsForContexts(gpus, ['ssh-lambda'])).toEqual([
      {
        gpu_name: 'H100',
        gpu_total: 20,
        gpu_free: 4,
        gpu_not_ready: 1,
      },
    ]);
    expect(aggregateGPUsForContexts(gpus, ['gke-west', 'gke-east'])).toEqual([
      {
        gpu_name: 'H100',
        gpu_total: 56,
        gpu_free: 11,
        gpu_not_ready: 2,
      },
      {
        gpu_name: 'A100',
        gpu_total: 4,
        gpu_free: 4,
        gpu_not_ready: 0,
      },
    ]);
  });

  it('combines section summaries including Slurm without requiring contexts', () => {
    const sections = [
      { gpus: aggregateGPUsForContexts(gpus, ['ssh-lambda']) },
      { gpus: aggregateGPUsForContexts(gpus, ['gke-west']) },
      { gpus: [{ gpu_name: 'NVIDIA H100', gpu_total: 8, gpu_free: 2 }] },
      {}, // Cloud currently has no GPU inventory.
    ];
    expect(
      aggregateGPUsForContexts(
        sections.flatMap((section) => section.gpus || [])
      )
    ).toEqual([
      { gpu_name: 'H100', gpu_total: 76, gpu_free: 14, gpu_not_ready: 3 },
      { gpu_name: 'A100', gpu_total: 4, gpu_free: 4, gpu_not_ready: 0 },
    ]);
    expect(aggregateGPUsForContexts([])).toEqual([]);
  });

  it('excludes contexts removed by workspace filtering', () => {
    expect(aggregateGPUsForContexts(gpus, ['gke-west'])).toEqual([
      {
        gpu_name: 'H100',
        gpu_total: 48,
        gpu_free: 8,
        gpu_not_ready: 2,
      },
      {
        gpu_name: 'A100',
        gpu_total: 4,
        gpu_free: 4,
        gpu_not_ready: 0,
      },
    ]);
  });

  it('combines autoscaling bounds with fixed capacity', () => {
    expect(
      aggregateGPUsForContexts([
        {
          context: 'cks-use06a',
          gpu_name: 'H100',
          gpu_total: 64,
          gpu_free: 0,
          gpu_not_ready: 0,
          gpu_min: 64,
          gpu_max: 160,
          gpu_requestable_qty_per_node: 8,
        },
        {
          context: 'fixed-context',
          gpu_name: 'H100',
          gpu_total: 8,
          gpu_free: 8,
          gpu_not_ready: 0,
        },
      ])
    ).toEqual([
      {
        gpu_name: 'H100',
        gpu_total: 72,
        gpu_free: 8,
        gpu_not_ready: 0,
        gpu_min: 72,
        gpu_max: 168,
        gpu_requestable_qty_per_node: 8,
      },
    ]);
  });
});

it('renders direct VMs separately from schedulable capacity', () => {
  render(
    <DirectVMInfrastructure
      isLoading={false}
      inventory={{
        configured: true,
        errors: [],
        instances: [
          {
            cloud: 'GCP',
            project: 'flourish-gpu',
            name: 'alice-gpu',
            owner: 'alice',
            status: 'RUNNING',
            gpu_type: 'a100-40',
            gpu_count: 2,
            machine_type: 'a2-highgpu-1g',
            zone: 'us-central1-a',
          },
          {
            cloud: 'GCP',
            project: 'flourish-gpu',
            name: 'carol-cpu',
            owner: 'carol',
            status: 'RUNNING',
            gpu_type: '',
            gpu_count: 0,
            machine_type: 'n2-standard-8',
            zone: 'us-central1-a',
          },
          {
            cloud: 'GCP',
            project: 'flourish-gpu',
            name: 'bob-cpu',
            owner: 'bob',
            status: 'TERMINATED',
            gpu_type: '',
            gpu_count: 0,
            machine_type: 'n2-standard-8',
            zone: 'us-central1-b',
          },
        ],
      }}
    />
  );

  expect(
    screen.getByRole('heading', { name: 'Personal VMs' })
  ).toBeInTheDocument();
  expect(screen.queryByText('alice-gpu')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '1 CPU nodes' })).toHaveAttribute(
    'aria-pressed',
    'false'
  );
  expect(
    screen.getByRole('button', {
      name: '1 GPU nodes (2 physical GPUs)',
    })
  ).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('Show:')).toBeInTheDocument();
  expect(screen.getByText('GCP · us-central1-a')).toBeInTheDocument();
  expect(
    screen.queryByTitle('n2-standard-8: 1 node · Owners: carol (1)')
  ).not.toBeInTheDocument();
  expect(
    screen.getByTitle(
      'Running a100-40: 1 node · 2 physical GPUs · Machines: a2-highgpu-1g (1) · Owners: alice (1)'
    )
  ).toHaveClass('bg-yellow-500', 'text-gray-800');
  expect(screen.queryByText('GCP · us-central1-b')).not.toBeInTheDocument();
  expect(screen.queryByText('bob-cpu')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '1 CPU nodes' }));

  expect(screen.getByRole('button', { name: '1 CPU nodes' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  expect(
    screen.getByTitle('Running n2-standard-8: 1 node · Owners: carol (1)')
  ).toHaveClass('bg-green-600', 'text-gray-800');

  fireEvent.click(screen.getByRole('button', { name: 'Show all VMs' }));

  expect(screen.getByText('alice-gpu')).toBeInTheDocument();
  expect(screen.getByText('carol-cpu')).toBeInTheDocument();
  expect(screen.queryByText('bob-cpu')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('checkbox', { name: 'Show stopped' }));

  expect(screen.getByText('bob-cpu')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '2 CPU nodes' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  expect(screen.getByText('GCP · us-central1-b')).toBeInTheDocument();
  expect(
    screen.getByTitle('Stopped n2-standard-8: 1 node · Owners: bob (1)')
  ).toHaveClass('bg-stone-300', 'text-gray-800');
  expect(
    screen.getByText(/not included in schedulable capacity/)
  ).toBeInTheDocument();
});

it('summarizes direct VM composition by cloud and zone', () => {
  expect(
    summarizeDirectVMZones([
      {
        cloud: 'GCP',
        zone: 'us-central1-a',
        owner: 'alice',
        machine_type: 'e2-standard-8',
        gpu_count: 0,
      },
      {
        cloud: 'GCP',
        zone: 'us-central1-a',
        owner: 'bob',
        machine_type: 'a3-highgpu-2g',
        gpu_type: 'h100',
        gpu_count: 2,
      },
    ])
  ).toMatchObject([
    {
      cloud: 'GCP',
      zone: 'us-central1-a',
      cpuNodes: 1,
      gpuNodes: 1,
      physicalGpus: 2,
      cpuTypes: [
        {
          label: 'e2-standard-8',
          isStopped: false,
          nodeCount: 1,
          owners: [{ label: 'alice', count: 1 }],
        },
      ],
      gpuTypes: [
        {
          label: 'h100',
          isStopped: false,
          nodeCount: 1,
          physicalGpus: 2,
          machines: [{ label: 'a3-highgpu-2g', count: 1 }],
          owners: [{ label: 'bob', count: 1 }],
        },
      ],
    },
  ]);
});

it('renders GPU counts with free green, allocated yellow, and not ready red', () => {
  render(
    <GpuTypeSummaryStrip
      gpus={[
        { gpu_name: 'H100', gpu_total: 72, gpu_free: 24, gpu_not_ready: 8 },
      ]}
    />
  );
  expect(screen.getByText('H100')).toBeInTheDocument();
  expect(screen.getByText(/of 72 free/)).toHaveTextContent('24 of 72 free');
  expect(screen.getByTitle('24 free')).toHaveClass('bg-green-600');
  expect(screen.getByTitle('40 allocated')).toHaveClass('bg-yellow-500');
  expect(screen.getByTitle('8 not ready')).toHaveClass('bg-red-600');
});

it('renders autoscaling headroom as one aggregate GPU segment', () => {
  render(
    <GpuTypeSummaryStrip
      gpus={[
        {
          gpu_name: 'H100',
          gpu_total: 64,
          gpu_free: 0,
          gpu_not_ready: 0,
          gpu_min: 64,
          gpu_max: 160,
          gpu_requestable_qty_per_node: 8,
        },
      ]}
    />
  );

  expect(screen.getByText('64 min · 160 max')).toBeInTheDocument();
  const headroom = screen.getByTitle('96 autoscaling headroom');
  expect(headroom).toHaveClass('bg-gray-400');
  expect(headroom).toHaveStyle({ width: '60%' });
  expect(screen.getByTitle('64 allocated')).toHaveStyle({ width: '40%' });
  expect(screen.queryByTitle(/Unallocated node/)).not.toBeInTheDocument();
});

it('aggregates heterogeneous autoscaling pools by GPU count', () => {
  render(
    <GpuTypeSummaryStrip
      gpus={[
        {
          gpu_name: 'A100',
          gpu_total: 21,
          gpu_free: 1,
          gpu_not_ready: 0,
          gpu_min: 4,
          gpu_max: 42,
        },
      ]}
    />
  );

  expect(screen.getByText('4 min · 42 max')).toBeInTheDocument();
  const headroom = screen.getByTitle('21 autoscaling headroom');
  expect(headroom).toHaveClass('bg-gray-400');
  expect(headroom).toHaveStyle({ width: '50%' });
  expect(screen.queryByTitle(/Unallocated node/)).not.toBeInTheDocument();
});

it('renders one unified per-context table without a Requestable column', () => {
  const context = 'ssh-deploy-lambda-1';
  const gpu = {
    context,
    gpu_name: 'H100',
    gpu_requestable_qty_per_node: 8,
    gpu_total: 8,
    gpu_free: 0,
    gpu_not_ready: 0,
    gpu_min: 8,
    gpu_max: 16,
  };
  const { container } = render(
    <InfrastructureSection
      title="SSH Node Pool"
      isLoading={false}
      isDataLoaded={true}
      contexts={[context]}
      gpus={[gpu]}
      groupedPerContextGPUs={{ [context]: [gpu] }}
      groupedPerNodeGPUs={{
        [context]: [{ cpu_count: 208, memory_gb: 1772 }],
      }}
      handleContextClick={() => {}}
      isSSH
      isInitialLoad={false}
    />
  );

  const table = container.querySelector('table');
  expect(table).toHaveTextContent('deploy-lambda-1');
  expect(table).toHaveTextContent('Node Type');
  expect(table).toHaveTextContent('0 of 8 free');
  expect(table).not.toHaveTextContent('Requestable');
  expect(container.querySelectorAll('table')).toHaveLength(1);
  expect(screen.getByText('Autoscaling')).toBeInTheDocument();
  expect(screen.queryByText('Autoscaling headroom')).not.toBeInTheDocument();
});

it('shows Kubernetes jobs, pending pods, and provider queue demand', () => {
  const context = 'cks-prod-rno2a-spot';
  const gpu = {
    context,
    gpu_name: 'H100',
    gpu_total: 0,
    gpu_free: 0,
    gpu_not_ready: 0,
    gpu_min: 0,
    gpu_max: 64,
  };
  render(
    <InfrastructureSection
      title="Kubernetes"
      isLoading={false}
      isDataLoaded={true}
      contexts={[context]}
      gpus={[gpu]}
      groupedPerContextGPUs={{ [context]: [gpu] }}
      groupedPerNodeGPUs={{ [context]: [] }}
      handleContextClick={() => {}}
      jobsData={{ [`kubernetes/${context}`]: { jobs: 1 } }}
      demandByContext={{
        [context]: {
          pendingPods: 1,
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
        },
      }}
      isJobsDataLoading={false}
      loadedContexts={new Set([context])}
      isInitialLoad={false}
    />
  );

  expect(screen.getByText('Demand')).toBeInTheDocument();
  expect(screen.getByText('1 job · 1 pending pod')).toBeInTheDocument();
  expect(screen.getByText('1 queued · 0 provisioning')).toBeInTheDocument();
  expect(screen.getAllByText('Waiting for provider capacity')).toHaveLength(2);
  expect(screen.getByText('Pending pods')).toBeInTheDocument();
  expect(screen.getByText('Queued nodes')).toBeInTheDocument();
});

it('classifies Kubernetes pools by accelerator capacity', () => {
  const nodes = Array.from({ length: 10 }, () => ({
    node_pool: 'spot',
    gpu_total: 8,
  }));
  const gpus = [
    { node_pool: 'spot', gpu_name: 'H100', gpu_total: 80, gpu_free: 0 },
    { node_pool: 'idle', gpu_name: 'H100', gpu_total: 0, gpu_max: 0 },
  ];
  const capacity = [
    {
      node_pool: 'spot',
      accelerators_per_node: 8,
      current_nodes: 10,
      target_nodes: 18,
      queued_nodes: 8,
      max_nodes: 20,
    },
    { node_pool: 'idle', accelerators_per_node: 8, max_nodes: 0 },
    { node_pool: 'cpu', accelerators_per_node: 0, max_nodes: 8 },
  ];

  const [cpu, idle, spot] = groupKubernetesNodePools(nodes, gpus, capacity);
  expect(cpu.label).toBe('CPU pool');
  expect(idle.label).toBe('GPU pool');
  expect(idle.typeAgg[0]).toMatchObject({ gpu_name: 'H100', gpu_total: 0 });
  expect(spot.label).toBe('GPU pool');
  expect(spot.nodes).toHaveLength(10);
  expect(spot.typeAgg[0]).toMatchObject({ gpu_name: 'H100', gpu_total: 80 });
  expect(spot.autoscaling.queued_nodes).toBe(8);
});

it('separates mixed GKE node pools into GPU, CPU jobs, and system capacity', () => {
  const context = 'gke_project_us-central1-a_cluster';
  const idleCpuPool = {
    node_pool: 'deploy-gke-us-central1-cpu-large',
    accelerators_per_node: 0,
    instance_type: 'n2d-standard-96',
    current_nodes: 0,
    min_nodes: 0,
    max_nodes: 8,
  };
  const nodes = [
    {
      node_name: 'gpu-node',
      node_pool: 'deploy-a100-4',
      instance_type: 'a2-highgpu-2g',
      autoscaling: {
        node_pool: 'deploy-a100-4',
        current_nodes: 1,
        min_nodes: 0,
        max_nodes: 20,
      },
      gpu_name: 'A100',
      gpu_total: 2,
      gpu_free: 1,
      cpu_count: 24,
      memory_gb: 167,
      taints: [],
    },
    {
      node_name: 'cpu-jobs-node',
      node_pool: 'deploy-gke-us-central1-cpu',
      instance_type: 'e2-standard-16',
      autoscaling: {
        node_pool: 'deploy-gke-us-central1-cpu',
        current_nodes: 1,
        min_nodes: 1,
        max_nodes: 50,
      },
      gpu_name: '-',
      gpu_total: 0,
      gpu_free: 0,
      cpu_count: 16,
      memory_gb: 64,
      taints: [
        {
          key: 'workload',
          value: 'jobs',
          effect: 'NoSchedule',
          tolerated: false,
        },
      ],
    },
    {
      node_name: 'system-node',
      node_pool: 'default-pool',
      instance_type: 'e2-medium',
      gpu_name: '-',
      gpu_total: 0,
      gpu_free: 0,
      cpu_count: 2,
      memory_gb: 8,
      taints: [],
    },
  ];
  const gpus = [
    {
      context,
      node_pool: 'deploy-a100-4',
      gpu_name: 'A100',
      gpu_total: 2,
      gpu_free: 1,
      gpu_not_ready: 0,
      gpu_requestable_qty_per_node: 2,
    },
  ];
  expect(groupKubernetesNodePools(nodes, gpus)).toEqual([
    expect.objectContaining({
      nodePool: 'default-pool',
      label: 'CPU system pool',
    }),
    expect.objectContaining({ nodePool: 'deploy-a100-4', label: 'GPU pool' }),
    expect.objectContaining({
      nodePool: 'deploy-gke-us-central1-cpu',
      label: 'CPU jobs pool',
    }),
  ]);

  render(
    <InfrastructureSection
      title="Kubernetes"
      isLoading={false}
      isDataLoaded={true}
      contexts={[context]}
      gpus={gpus}
      groupedPerContextGPUs={{ [context]: gpus }}
      groupedPerNodeGPUs={{ [context]: nodes }}
      handleContextClick={() => {}}
      jobsData={{ [`kubernetes/${context}`]: { jobs: 1 } }}
      demandByContext={{ [context]: { autoscalingCapacity: [idleCpuPool] } }}
      isJobsDataLoading={false}
      loadedContexts={new Set([context])}
      isInitialLoad={false}
    />
  );

  expect(screen.getByText('Node Pool')).toBeInTheDocument();
  expect(screen.getByText('Node Type')).toBeInTheDocument();
  expect(screen.getByText('Capacity')).toBeInTheDocument();
  expect(screen.getAllByText('deploy-a100-4')).toHaveLength(2);
  expect(screen.getAllByText('deploy-gke-us-central1-cpu')).toHaveLength(2);
  expect(screen.getAllByText('default-pool')).toHaveLength(2);
  expect(screen.getAllByText(/CPU jobs pool/)).toHaveLength(2);
  expect(screen.getAllByText(/CPU system pool/)).toHaveLength(2);
  expect(screen.getAllByText(/e2-standard-16/)).toHaveLength(2);
  expect(screen.getAllByText(/1 min · 50 max/)).toHaveLength(2);
  expect(screen.getByText(/a2-highgpu-2g/)).toBeInTheDocument();
  expect(screen.getByLabelText('1 of 50 nodes')).toBeInTheDocument();
  expect(screen.getAllByText(idleCpuPool.node_pool)).toHaveLength(2);
  expect(screen.getAllByText(/n2d-standard-96/)).toHaveLength(2);
  expect(screen.getByLabelText('0 of 0 vCPU free')).toBeInTheDocument();
  expect(screen.getAllByText('0 min · 768 max')).toHaveLength(2);
  expect(screen.getAllByTitle('768 vCPU autoscaling headroom')).toHaveLength(2);
  expect(screen.getByTitle('1 current node')).toHaveClass('bg-green-600');
  expect(screen.getByTitle('49 autoscaling headroom')).toHaveClass(
    'bg-gray-400'
  );
});

it('shows vCPU allocation, per-pool demand, and CPU summary for busy CPU pools', () => {
  const context = 'gke_flourish-gpu_us-central1-a_deploy-gke';
  const cpuLargeNodes = Array.from({ length: 8 }, (_, index) => ({
    node_name: `cpu-large-${index}`,
    node_pool: 'deploy-gke-us-central1-cpu-large',
    instance_type: 'n2d-standard-96',
    autoscaling: {
      node_pool: 'deploy-gke-us-central1-cpu-large',
      current_nodes: 8,
      min_nodes: 0,
      max_nodes: 8,
    },
    gpu_name: '-',
    gpu_total: 0,
    gpu_free: 0,
    cpu_count: 96,
    cpu_free: 16,
    memory_gb: 377.9,
    memory_free_gb: 161.2,
    is_ready: true,
    is_cordoned: false,
    taints: [
      {
        key: 'workload',
        value: 'jobs',
        effect: 'NoSchedule',
        tolerated: false,
      },
    ],
  }));
  const nodes = [
    {
      node_name: 'system-node',
      node_pool: 'default-pool',
      gpu_name: '-',
      gpu_total: 0,
      gpu_free: 0,
      cpu_count: 2,
      cpu_free: 0,
      memory_gb: 7.8,
      memory_free_gb: 5.7,
      taints: [],
    },
    {
      node_name: 'gpu-node',
      node_pool: 'deploy-a100-4',
      instance_type: 'a2-highgpu-2g',
      autoscaling: {
        node_pool: 'deploy-a100-4',
        current_nodes: 1,
        min_nodes: 1,
        max_nodes: 10,
      },
      gpu_name: 'A100',
      gpu_total: 2,
      gpu_free: 1,
      cpu_count: 24,
      cpu_free: 20,
      memory_gb: 167,
      memory_free_gb: 149.9,
      taints: [],
    },
    {
      node_name: 'cpu-small-0',
      node_pool: 'deploy-gke-us-central1-cpu',
      instance_type: 'e2-standard-16',
      autoscaling: {
        node_pool: 'deploy-gke-us-central1-cpu',
        current_nodes: 1,
        min_nodes: 1,
        max_nodes: 50,
      },
      gpu_name: '-',
      gpu_total: 0,
      gpu_free: 0,
      cpu_count: 16,
      cpu_free: 16,
      memory_gb: 62.8,
      memory_free_gb: 62.2,
      taints: [
        {
          key: 'workload',
          value: 'jobs',
          effect: 'NoSchedule',
          tolerated: false,
        },
      ],
    },
    ...cpuLargeNodes,
  ];
  const gpus = [
    {
      context,
      node_pool: 'deploy-a100-4',
      gpu_name: 'A100',
      gpu_total: 2,
      gpu_free: 1,
      gpu_not_ready: 0,
      gpu_min: 2,
      gpu_max: 20,
      gpu_requestable_qty_per_node: 2,
    },
  ];
  const jobIdsByNode = {
    'gpu-node': [100],
    'cpu-large-0': Array.from({ length: 20 }, (_, i) => 200 + i),
    'cpu-large-1': Array.from({ length: 25 }, (_, i) => 300 + i),
  };

  render(
    <InfrastructureSection
      title="Kubernetes"
      isLoading={false}
      isDataLoaded={true}
      contexts={[context]}
      gpus={gpus}
      groupedPerContextGPUs={{ [context]: gpus }}
      groupedPerNodeGPUs={{ [context]: nodes }}
      handleContextClick={() => {}}
      jobsData={{
        [`kubernetes/${context}`]: {
          jobs: 57,
          pendingJobs: 11,
          jobIdsByNode,
        },
      }}
      demandByContext={{ [context]: { autoscalingCapacity: [] } }}
      isJobsDataLoading={false}
      loadedContexts={new Set([context])}
      isInitialLoad={false}
    />
  );

  // Top summary strip includes aggregated CPU (jobs) excluding default-pool.
  expect(screen.getByText('CPU (jobs)')).toBeInTheDocument();
  expect(screen.getByText(/144/)).toBeInTheDocument();
  expect(screen.getByText('16 min · 1,568 max')).toBeInTheDocument();

  // Busy cpu-large pool shows allocated yellow + free green vCPUs, not 100% green.
  expect(screen.getByLabelText('128 of 768 vCPU free')).toBeInTheDocument();
  expect(screen.getByText('0 min · 768 max')).toBeInTheDocument();
  expect(screen.getAllByTitle('640 vCPU allocated')[0]).toHaveClass(
    'bg-yellow-500'
  );
  expect(screen.getByTitle('128 vCPU free')).toHaveClass('bg-green-600');
  expect(screen.queryByTitle(/vCPU not ready/)).not.toBeInTheDocument();

  // Demand is attributed per pool, with context total under the context name.
  expect(screen.getByText('57 jobs · 11 pending')).toBeInTheDocument();
  expect(screen.getByText('45 jobs')).toBeInTheDocument();
  expect(screen.getByText('1 job')).toBeInTheDocument();
});

it('avoids duplicate job counts on single-pool contexts and 0-job queue lines', () => {
  const activeContext = 'cks-prod-rno2a';
  const queuedContext = 'cks-use06a';
  render(
    <InfrastructureSection
      title="Kubernetes"
      isLoading={false}
      isDataLoaded={true}
      contexts={[activeContext, queuedContext]}
      gpus={[
        {
          gpu_name: 'H100',
          gpu_total: 8,
          gpu_free: 0,
          gpu_not_ready: 0,
          gpu_min: 8,
          gpu_max: 168,
        },
      ]}
      groupedPerContextGPUs={{
        [activeContext]: [
          {
            context: activeContext,
            node_pool: '8xh100-reserve',
            gpu_name: 'H100',
            gpu_total: 8,
            gpu_free: 0,
            gpu_not_ready: 0,
          },
        ],
        [queuedContext]: [
          {
            context: queuedContext,
            node_pool: 'flourish-h100-spot',
            gpu_name: 'H100',
            gpu_total: 0,
            gpu_free: 0,
            gpu_not_ready: 0,
            gpu_min: 0,
            gpu_max: 160,
          },
        ],
      }}
      groupedPerNodeGPUs={{
        [activeContext]: [
          {
            node_name: 'g7354ac',
            node_pool: '8xh100-reserve',
            gpu_name: 'H100',
            gpu_total: 8,
            gpu_free: 0,
            cpu_count: 128,
            cpu_free: 64,
            memory_gb: 1024,
          },
        ],
        [queuedContext]: [],
      }}
      handleContextClick={() => {}}
      jobsData={{
        [`kubernetes/${activeContext}`]: {
          jobs: 2,
          pendingJobs: 0,
          unassignedJobs: 0,
          jobIdsByNode: { g7354ac: [1, 2] },
        },
        [`kubernetes/${queuedContext}`]: {
          jobs: 0,
          pendingJobs: 0,
          unassignedJobs: 0,
          jobIdsByNode: {},
        },
      }}
      demandByContext={{
        [activeContext]: { autoscalingCapacity: [] },
        [queuedContext]: {
          autoscalingCapacity: [
            {
              node_pool: 'flourish-h100-spot',
              accelerator_type: 'H100',
              accelerators_per_node: 8,
              current_nodes: 0,
              min_nodes: 0,
              max_nodes: 20,
              queued_nodes: 1,
              in_progress_nodes: 0,
            },
          ],
          capacityIssues: [],
        },
      }}
      isJobsDataLoading={false}
      loadedContexts={new Set([activeContext, queuedContext])}
      isInitialLoad={false}
    />
  );

  // Single-pool context shows "2 jobs" once (in Demand), not duplicated under Name.
  expect(screen.getAllByText('2 jobs')).toHaveLength(1);
  // Queued-only pool shows queue line without a redundant "0 jobs" label.
  expect(screen.getByText('1 queued · 0 provisioning')).toBeInTheDocument();
  expect(screen.queryByText('0 jobs')).not.toBeInTheDocument();
});

it('keeps Zero GPU for SSH zero-GPU pools and preserves unmapped context job totals', () => {
  const sshContext = 'ssh-cpu-pool';
  render(
    <InfrastructureSection
      title="SSH Node Pool"
      isLoading={false}
      isDataLoaded={true}
      contexts={[sshContext]}
      gpus={[]}
      groupedPerContextGPUs={{ [sshContext]: [] }}
      groupedPerNodeGPUs={{
        [sshContext]: [
          {
            node_name: 'ssh-node-0',
            cpu_count: 32,
            cpu_free: 16,
            memory_gb: 128,
          },
        ],
      }}
      handleContextClick={() => {}}
      isSSH
      isInitialLoad={false}
    />
  );

  expect(screen.getByText('Zero GPU')).toBeInTheDocument();
  expect(screen.queryByText(/vCPU free/)).not.toBeInTheDocument();
});

it('shows context job total on a single-pool context when node mapping is unavailable', () => {
  const context = 'cks-prod-rno2a';
  render(
    <InfrastructureSection
      title="Kubernetes"
      isLoading={false}
      isDataLoaded={true}
      contexts={[context]}
      gpus={[]}
      groupedPerContextGPUs={{ [context]: [] }}
      groupedPerNodeGPUs={{
        [context]: [
          {
            node_name: 'g7354ac',
            node_pool: '8xh100-reserve',
            gpu_name: 'H100',
            gpu_total: 8,
            gpu_free: 0,
            cpu_count: 128,
            cpu_free: 64,
            memory_gb: 1024,
          },
        ],
      }}
      handleContextClick={() => {}}
      jobsData={{ [`kubernetes/${context}`]: { jobs: 5 } }}
      demandByContext={{
        [context]: {
          autoscalingCapacity: [],
          capacityIssues: [
            {
              nodePool: '8xh100-reserve',
              reason: 'ProviderQueue',
              message: 'Waiting',
            },
          ],
        },
      }}
      isJobsDataLoading={false}
      loadedContexts={new Set([context])}
      isInitialLoad={false}
    />
  );

  expect(screen.getByText('5 jobs')).toBeInTheDocument();
  expect(screen.queryByText('0 jobs')).not.toBeInTheDocument();
});

describe('CPU pool capacity helpers', () => {
  it('infers vCPU count from standard and custom GCP machine types', () => {
    expect(inferVcpuPerNode({ instanceType: 'n2d-standard-96' })).toBe(96);
    expect(inferVcpuPerNode({ instanceType: 'e2-standard-16' })).toBe(16);
    expect(inferVcpuPerNode({ instanceType: 'n2-custom-8-16384' })).toBe(8);
    expect(inferVcpuPerNode({ instanceType: 'unknown-machine' })).toBeNull();
  });

  it('marks cordoned or non-jobs-tainted CPU nodes not ready while keeping workload=jobs healthy', () => {
    const summary = summarizeCpuPoolCapacity({
      nodes: [
        {
          cpu_count: 96,
          cpu_free: 16,
          is_ready: true,
          is_cordoned: false,
          taints: [
            {
              key: 'workload',
              value: 'jobs',
              effect: 'NoSchedule',
              tolerated: false,
            },
          ],
        },
        {
          cpu_count: 96,
          cpu_free: 96,
          is_ready: true,
          is_cordoned: true,
          taints: [],
        },
      ],
      autoscaling: { min_nodes: 0, max_nodes: 4 },
    });

    expect(summary).toEqual({
      cpu_total: 192,
      cpu_free: 16,
      cpu_used: 80,
      cpu_not_ready: 96,
      cpu_min: 0,
      cpu_max: 384,
    });
  });

  it('reports an all-cordoned CPU pool as 100% not ready instead of falling back', () => {
    const summary = summarizeCpuPoolCapacity({
      nodes: [
        {
          cpu_count: 96,
          cpu_free: 96,
          is_ready: true,
          is_cordoned: true,
          taints: [],
        },
      ],
      autoscaling: { min_nodes: 0, max_nodes: 2 },
    });

    expect(summary).toEqual({
      cpu_total: 96,
      cpu_free: 0,
      cpu_used: 0,
      cpu_not_ready: 96,
      cpu_min: 0,
      cpu_max: 192,
    });
  });

  it('aggregates schedulable CPU jobs pools and excludes system pools', () => {
    const context = 'gke-cluster';
    const summary = aggregateCpuJobsCapacity(
      [context],
      { [context]: [] },
      {
        [context]: [
          {
            node_name: 'sys-0',
            node_pool: 'default-pool',
            cpu_count: 4,
            cpu_free: 0,
            taints: [],
          },
          {
            node_name: 'cpu-0',
            node_pool: 'cpu-jobs',
            cpu_count: 16,
            cpu_free: 12,
            autoscaling: { min_nodes: 1, max_nodes: 10 },
            taints: [
              {
                key: 'workload',
                value: 'jobs',
                effect: 'NoSchedule',
                tolerated: false,
              },
            ],
          },
        ],
      },
      { [context]: { autoscalingCapacity: [] } }
    );

    expect(summary).toEqual({
      cpu_total: 16,
      cpu_free: 12,
      cpu_not_ready: 0,
      cpu_min: 16,
      cpu_max: 160,
    });
  });
});

it('reports a ready jobs-only node as healthy and shows CPU pool capacity', () => {
  render(
    <ContextDetails
      contextName="gke_project_us-central1-a_cluster"
      gpusInContext={[]}
      nodesInContext={[
        {
          node_name: 'cpu-jobs-node',
          node_pool: 'deploy-gke-us-central1-cpu-large',
          gpu_name: '-',
          gpu_total: 0,
          gpu_free: 0,
          cpu_count: 96,
          cpu_free: 16,
          is_ready: true,
          is_cordoned: false,
          taints: [
            {
              key: 'workload',
              value: 'jobs',
              effect: 'NoSchedule',
              tolerated: false,
            },
          ],
        },
      ]}
    />
  );

  expect(screen.getByText('Healthy')).toBeInTheDocument();
  expect(screen.getByText('NoSchedule: workload=jobs')).toBeInTheDocument();
  expect(screen.getByText('Available CPU Pools')).toBeInTheDocument();
  expect(screen.getByText('16 of 96 vCPU free')).toBeInTheDocument();
});

describe('node job history', () => {
  const context = 'cks-use06a';
  const nodes = [
    { node_name: 'g123422', ip_address: '10.192.206.243' },
    { node_name: 'gd8c0da', ip_address: '10.192.207.5' },
  ];
  const jobs = [
    {
      id: 42,
      name: 'training-current',
      status: 'RUNNING',
      cloud: 'Kubernetes',
      region: context,
      node_names: 'g123422',
      requested_resources: 'H100:8',
      submitted_at: new Date('2026-09-18T12:00:00Z'),
    },
    {
      id: 41,
      name: 'training-finished',
      status: 'SUCCEEDED',
      cloud: 'Kubernetes',
      region: context,
      node_names: 'g-autoscaled-away',
      node_name_lineage: '[["g123422", "g-autoscaled-away"]]',
      submitted_at: new Date('2026-09-17T12:00:00Z'),
    },
    {
      id: 40,
      name: 'other-context',
      status: 'RUNNING',
      cloud: 'Kubernetes',
      region: 'other-context',
      node_names: 'g123422',
    },
  ];

  it('groups current and terminal jobs and retains removed node IDs', () => {
    expect(buildNodeJobRows(jobs, context, nodes)).toEqual([
      {
        node_name: 'g123422',
        ip_address: '10.192.206.243',
        is_present: true,
        current_jobs: [expect.objectContaining({ id: 42 })],
        job_history: [expect.objectContaining({ id: 41 })],
      },
      {
        node_name: 'gd8c0da',
        ip_address: '10.192.207.5',
        is_present: true,
        current_jobs: [],
        job_history: [],
      },
      {
        node_name: 'g-autoscaled-away',
        ip_address: null,
        is_present: false,
        current_jobs: [],
        job_history: [expect.objectContaining({ id: 41 })],
      },
    ]);
  });

  it('paginates history while keeping current jobs visible', () => {
    const rows = buildNodeJobRows(
      [
        ...jobs,
        {
          id: 39,
          name: 'older-job',
          status: 'FAILED',
          cloud: 'Kubernetes',
          region: context,
          node_names: 'gd8c0da',
          submitted_at: new Date('2026-09-16T12:00:00Z'),
        },
      ],
      context,
      nodes
    );

    const firstPage = paginateNodeJobRows(rows, 1, 1);
    expect(firstPage).toMatchObject({
      currentPage: 1,
      totalPages: 2,
      totalCount: 2,
      startIndex: 0,
      endIndex: 1,
    });
    expect(firstPage.rows).toHaveLength(2);
    expect(firstPage.rows[0].current_jobs).toEqual([
      expect.objectContaining({ id: 42 }),
    ]);
    expect(firstPage.rows[0].job_history).toEqual([
      expect.objectContaining({ id: 41 }),
    ]);

    const secondPage = paginateNodeJobRows(rows, 2, 1);
    expect(secondPage.rows).toHaveLength(2);
    expect(secondPage.rows[0].current_jobs).toEqual([
      expect.objectContaining({ id: 42 }),
    ]);
    expect(secondPage.rows[0].job_history).toEqual([]);
    expect(secondPage.rows[1]).toMatchObject({
      node_name: 'gd8c0da',
      is_present: true,
      job_history: [expect.objectContaining({ id: 39 })],
    });
  });

  it('aggregates pipeline tasks before classifying the job', () => {
    const pipelineTasks = [
      {
        id: 50,
        name: 'pipeline',
        status: 'SUCCEEDED',
        cloud: 'Kubernetes',
        region: context,
        node_names: 'g123422',
      },
      {
        id: 50,
        name: 'pipeline',
        status: 'RUNNING',
        cloud: 'Kubernetes',
        region: context,
        node_names: 'g123422',
      },
    ];

    const [node] = buildNodeJobRows(pipelineTasks, context, nodes);
    expect(node.current_jobs).toEqual([
      expect.objectContaining({ id: 50, status: 'RUNNING' }),
    ]);
    expect(node.job_history).toEqual([]);
  });

  it('shows starting and setting-up jobs as current node consumers', () => {
    const active = [
      { ...jobs[0], id: 60, status: 'STARTING' },
      { ...jobs[0], id: 61, status: 'SETTING_UP' },
    ];

    const [node] = buildNodeJobRows(active, context, nodes);
    expect(node.current_jobs.map((job) => job.status).sort()).toEqual([
      'SETTING_UP',
      'STARTING',
    ]);
  });

  it('does not show a recovering job as a current GPU consumer', () => {
    const recovering = [{ ...jobs[0], status: 'RECOVERING' }];

    const [node] = buildNodeJobRows(recovering, context, nodes);
    expect(node.current_jobs).toEqual([]);
    expect(node.job_history).toEqual([
      expect.objectContaining({ id: 42, status: 'RECOVERING' }),
    ]);
  });

  it('renders the node identifier, current IP, current job, and history', () => {
    render(<NodeJobHistory contextName={context} nodes={nodes} jobs={jobs} />);

    expect(screen.getByText('g123422')).toBeInTheDocument();
    expect(screen.getByText('10.192.206.243')).toBeInTheDocument();
    expect(screen.getByText('training-current')).toBeInTheDocument();
    expect(screen.getByText('H100:8')).toBeInTheDocument();
    expect(screen.getAllByText('training-finished')).toHaveLength(2);
    expect(screen.getByText('g-autoscaled-away')).toBeInTheDocument();
    expect(screen.getByText('removed')).toBeInTheDocument();
    expect(screen.getByText('History jobs per page:')).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toHaveValue('5');
    expect(
      screen.getByRole('combobox').querySelectorAll('option')
    ).toHaveLength(5);
    expect(screen.queryByText('other-context')).not.toBeInTheDocument();
  });

  it('uses the server total for history pagination', () => {
    render(
      <NodeJobHistory
        contextName={context}
        nodes={nodes}
        jobs={jobs}
        historyPage={2}
        historyPageSize={10}
        historyTotal={21}
      />
    );

    expect(screen.getByText('11 – 20 of 21')).toBeInTheDocument();
    expect(screen.getByText('training-current')).toBeInTheDocument();
    expect(screen.getAllByText('training-finished')).toHaveLength(2);
  });
});
