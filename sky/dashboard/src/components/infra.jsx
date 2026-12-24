import React, { useState, useEffect, useCallback } from 'react';
import { CircularProgress } from '@mui/material';
import { Layout } from '@/components/elements/layout';
import { EmptyState } from '@/components/elements/EmptyState';
import { ServerIcon } from '@/components/elements/icons';
import {
  AlertTriangleIcon,
  RotateCwIcon,
  PlusIcon,
  EditIcon,
  TrashIcon,
  PlayIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from 'lucide-react';
import { useMobile } from '@/hooks/useMobile';
import {
  checkGrafanaAvailability,
  getGrafanaUrl,
  buildGrafanaUrl,
  openGrafana,
} from '@/utils/grafana';
import {
  formatCpu,
  formatMemory,
  calculateAggregatedResource,
} from '@/utils/resourceUtils';
import {
  buildContextStatsKey,
  buildContextStatsKeyFromCloud,
} from '@/utils/infraUtils';
import { canonicalizeGpuName } from '@/utils/gpuUtils';
import { getPersistedPageSize, persistPageSize } from '@/lib/utils';
import {
  getWorkspaceInfrastructure,
  getWorkspaceContexts,
  getContextGPUData,
  getCloudInfrastructure,
  getDirectVMInventory,
  getEnabledCloudsList,
  getContextJobs,
  getContextClusters,
  getSlurmInfrastructure,
} from '@/data/connectors/infra';
import { CLOUDS_LIST } from '@/data/connectors/constants';
import {
  runSkyCheck,
  getWorkspaces,
  getEnabledCloudsBatch,
} from '@/data/connectors/workspaces';
import { getClusters } from '@/data/connectors/clusters';
import { computeJobGroupStatus, getManagedJobs } from '@/data/connectors/jobs';
import { apiClient } from '@/data/connectors/client';
import {
  getSSHNodePools,
  updateSSHNodePools,
  deleteSSHNodePool,
  deploySSHNodePool,
  sshDownNodePool,
  getSSHNodePoolStatus,
  streamSSHDeploymentLogs,
  streamSSHOperationLogs,
} from '@/data/connectors/ssh-node-pools';
import { SSHNodePoolModal } from '@/components/ssh-node-pool-modal';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import dashboardCache from '@/lib/cache';
import { trackInfraAction } from '@/lib/analytics';
import cachePreloader from '@/lib/cache-preloader';
import { REFRESH_INTERVALS } from '@/lib/config';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { PluginSlot } from '@/plugins/PluginSlot';
import { PluginWrapperSlot } from '@/plugins/PluginWrapperSlot';
import {
  useAllDataProviders,
  usePluginComponents,
} from '@/plugins/PluginProvider';
import {
  NonCapitalizedTooltip,
  LastUpdatedTimestamp,
  TimestampWithTooltip,
} from '@/components/utils';
import { PaginationControls } from '@/components/elements/PaginationControls';
import { Tooltip } from '@nextui-org/tooltip';
import { Card } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

// Set the refresh interval to align with other pages
const REFRESH_INTERVAL = REFRESH_INTERVALS.REFRESH_INTERVAL;
const INFRA_PAGE_SIZE_OPTIONS = [10, 25, 50, 100];
const NODE_JOB_HISTORY_PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100];
const INFRA_PAGE_SIZE_STORAGE_KEY = 'skypilot-infra-page-size';
const NODE_JOB_HISTORY_PAGE_SIZE_STORAGE_KEY =
  'skypilot-infra-node-job-history-page-size-v2';
const JOB_NODE_FIELDS = [
  'job_id',
  'job_name',
  'user_name',
  'submitted_at',
  'status',
  'resources',
  'cloud',
  'region',
  'node_names',
  'is_primary_in_job_group',
];
const LEGACY_JOB_HISTORY_OPTIONS = {
  allUsers: true,
  skipFinished: false,
  fields: JOB_NODE_FIELDS,
};

export function getNodeJobInfrastructureOptions(selectedContext) {
  const isSSH = selectedContext.startsWith('ssh-');
  return {
    cloud: isSSH ? 'SSH' : 'Kubernetes',
    // Managed jobs persist the full SSH context name as their region.
    region: selectedContext,
    requireNodeNames: true,
    fields: JOB_NODE_FIELDS,
    allUsers: true,
  };
}

export function sortInfrastructureSections(sections) {
  return [...sections].sort((a, b) => {
    if (Boolean(a.tertiary) !== Boolean(b.tertiary)) {
      return a.tertiary ? 1 : -1;
    }
    if (a.hasActivity !== b.hasActivity) {
      return a.hasActivity ? -1 : 1;
    }
    return a.priority - b.priority;
  });
}

const TERMINAL_JOB_STATUSES = new Set([
  'SUCCEEDED',
  'CANCELLED',
  'FAILED',
  'FAILED_SETUP',
  'FAILED_PRECHECKS',
  'FAILED_NO_RESOURCE',
  'FAILED_CONTROLLER',
]);
const CURRENT_NODE_JOB_STATUSES = new Set([
  'RUNNING',
  'STARTING',
  'SETTING_UP',
  'WINDING_DOWN',
  'CANCELLING',
]);

// The unified infra table's Name column is wide; allow much longer names
// before middle-ellipsis truncation kicks in (full name stays in the tooltip).
const INFRA_NAME_TRUNCATE_LENGTH = 45;

// Aggregate GPU availability, optionally limited to selected contexts.
// A GPU type can exist in both SSH and Kubernetes contexts, so filtering a
// global aggregate by GPU name would repeat the combined total in both cards.
export function aggregateGPUsForContexts(perContextGPUs, contexts) {
  const selectedContexts = contexts ? new Set(contexts) : null;
  const gpuSummary = new Map();

  perContextGPUs.forEach((gpu) => {
    if (selectedContexts && !selectedContexts.has(gpu.context)) return;

    const gpuName = canonicalizeGpuName(gpu.gpu_name);
    const summary = gpuSummary.get(gpuName) || {
      gpu_name: gpuName,
      gpu_total: 0,
      gpu_free: 0,
      gpu_not_ready: 0,
      capacity_min: 0,
      capacity_max: 0,
      has_capacity_bounds: false,
      gpus_per_node: undefined,
    };
    const gpuTotal = gpu.gpu_total || 0;
    const hasCapacityBounds =
      Number.isFinite(gpu.gpu_min) && Number.isFinite(gpu.gpu_max);
    summary.gpu_total += gpuTotal;
    summary.gpu_free += gpu.gpu_free || 0;
    summary.gpu_not_ready += gpu.gpu_not_ready || 0;
    summary.capacity_min += hasCapacityBounds ? gpu.gpu_min : gpuTotal;
    summary.capacity_max += hasCapacityBounds ? gpu.gpu_max : gpuTotal;
    summary.has_capacity_bounds ||= hasCapacityBounds;
    const gpusPerNode = gpu.gpu_requestable_qty_per_node;
    if (hasCapacityBounds && Number.isFinite(gpusPerNode) && gpusPerNode > 0) {
      if (summary.gpus_per_node === undefined) {
        summary.gpus_per_node = gpusPerNode;
      } else if (summary.gpus_per_node !== gpusPerNode) {
        summary.gpus_per_node = null;
      }
    }
    gpuSummary.set(gpuName, summary);
  });

  return Array.from(gpuSummary.values()).map((summary) => {
    const {
      capacity_min: capacityMin,
      capacity_max: capacityMax,
      has_capacity_bounds: hasCapacityBounds,
      gpus_per_node: gpusPerNode,
      ...gpu
    } = summary;
    const capacity = hasCapacityBounds
      ? { gpu_min: capacityMin, gpu_max: capacityMax }
      : {};
    const nodeSize =
      hasCapacityBounds && Number.isFinite(gpusPerNode) && gpusPerNode > 0
        ? { gpu_requestable_qty_per_node: gpusPerNode }
        : {};
    return { ...gpu, ...capacity, ...nodeSize };
  });
}

function aggregateGpuTypes(gpuList) {
  const byType = new Map();
  gpuList.forEach((gpu) => {
    const name = canonicalizeGpuName(gpu.gpu_name);
    const prev = byType.get(name) || {
      gpu_name: name,
      gpu_total: 0,
      gpu_free: 0,
      gpu_not_ready: 0,
      requestableQtys: new Set(),
    };
    prev.gpu_total += gpu.gpu_total || 0;
    prev.gpu_free += gpu.gpu_free || 0;
    prev.gpu_not_ready += gpu.gpu_not_ready || 0;
    if (Number.isFinite(gpu.gpu_min) && Number.isFinite(gpu.gpu_max)) {
      prev.gpu_min = (prev.gpu_min || 0) + gpu.gpu_min;
      prev.gpu_max = (prev.gpu_max || 0) + gpu.gpu_max;
    }
    if (gpu.gpu_requestable_qty_per_node !== undefined) {
      prev.requestableQtys.add(gpu.gpu_requestable_qty_per_node);
    }
    byType.set(name, prev);
  });
  return Array.from(byType.values()).map((gpu) => {
    if (gpu.requestableQtys.size !== 1) return gpu;
    return {
      ...gpu,
      gpu_requestable_qty_per_node: Array.from(gpu.requestableQtys)[0],
    };
  });
}

function isJobsNodePool(nodes) {
  return nodes.some((node) =>
    (node.taints || []).some(
      (taint) => taint?.key === 'workload' && taint?.value === 'jobs'
    )
  );
}

export function groupKubernetesNodePools(
  nodes,
  gpuList,
  autoscalingCapacity = []
) {
  const autoscalingByPool = new Map(
    autoscalingCapacity
      .filter((capacity) => capacity?.node_pool)
      .map((capacity) => [capacity.node_pool, capacity])
  );
  if (!nodes.some((node) => node.node_pool) && autoscalingByPool.size === 0) {
    return [
      {
        nodePool: null,
        label: null,
        nodes,
        typeAgg: aggregateGpuTypes(gpuList),
      },
    ];
  }

  const poolNames = new Set([
    ...nodes.map((node) => node.node_pool).filter(Boolean),
    ...gpuList.map((gpu) => gpu.node_pool).filter(Boolean),
    ...autoscalingByPool.keys(),
  ]);
  return Array.from(poolNames)
    .sort()
    .map((nodePool) => {
      const poolNodes = nodes.filter((node) => node.node_pool === nodePool);
      const poolGpus = gpuList.filter((gpu) => gpu.node_pool === nodePool);
      const autoscaling =
        autoscalingByPool.get(nodePool) ||
        poolNodes.find((node) => node.autoscaling)?.autoscaling;
      const hasGpu =
        autoscaling?.accelerators_per_node > 0 ||
        poolNodes.some((node) => (node.gpu_total || 0) > 0) ||
        poolGpus.some(
          (gpu) => (gpu.gpu_total || 0) > 0 || (gpu.gpu_max || 0) > 0
        );
      const label = hasGpu
        ? 'GPU pool'
        : isJobsNodePool(poolNodes)
          ? 'CPU jobs pool'
          : poolNodes.length > 0
            ? 'CPU system pool'
            : 'CPU pool';
      return {
        nodePool,
        label,
        nodes: poolNodes,
        typeAgg: aggregateGpuTypes(poolGpus),
        autoscaling: autoscaling || null,
        instanceType:
          autoscaling?.instance_type ||
          poolNodes.find((node) => node.instance_type)?.instance_type ||
          null,
      };
    });
}

function isNodeNotReadyForCpu(node) {
  const isReady = node?.is_ready !== false;
  const isCordoned = node?.is_cordoned === true;
  // CPU jobs pools carry `workload=jobs` to isolate jobs from system pods;
  // that taint is tolerated by CPU job pods and does not mean the node is down.
  const hasOtherUntoleratedTaint = (node?.taints || []).some(
    (taint) =>
      taint &&
      taint.tolerated !== true &&
      !(taint.key === 'workload' && taint.value === 'jobs')
  );
  return !isReady || isCordoned || hasOtherUntoleratedTaint;
}

export function inferVcpuPerNode(pool) {
  const nodesWithCpu = (pool?.nodes || []).filter(
    (node) => Number.isFinite(node?.cpu_count) && node.cpu_count > 0
  );
  if (nodesWithCpu.length > 0) {
    const sum = nodesWithCpu.reduce((acc, node) => acc + node.cpu_count, 0);
    return Math.round(sum / nodesWithCpu.length);
  }
  const instanceType =
    pool?.instanceType || pool?.autoscaling?.instance_type || '';
  if (typeof instanceType !== 'string' || !instanceType) {
    return null;
  }
  const standardMatch = instanceType.match(
    /^[a-z]\d+[a-z]?-(?:standard|highmem|highcpu|ultramem|megamem|lssd)-(\d+)$/i
  );
  if (standardMatch) {
    return Number.parseInt(standardMatch[1], 10);
  }
  const customMatch = instanceType.match(/^[a-z]\d+[a-z]?-custom-(\d+)-/i);
  if (customMatch) {
    return Number.parseInt(customMatch[1], 10);
  }
  return null;
}

export function summarizeCpuPoolCapacity(pool) {
  const nodes = pool?.nodes || [];
  const autoscaling = pool?.autoscaling || null;
  const vcpuPerNode = inferVcpuPerNode(pool);

  let totalRaw = 0;
  let freeRaw = 0;
  let notReadyRaw = 0;
  let hasCpuCount = false;
  let hasCpuFree = false;
  let memoryTotalRaw = 0;
  let memoryFreeRaw = 0;
  let hasMemoryFree = false;

  nodes.forEach((node) => {
    if (Number.isFinite(node?.cpu_count) && node.cpu_count > 0) {
      hasCpuCount = true;
      totalRaw += node.cpu_count;
      if (isNodeNotReadyForCpu(node)) {
        notReadyRaw += node.cpu_count;
      } else if (Number.isFinite(node?.cpu_free)) {
        hasCpuFree = true;
        freeRaw += Math.min(node.cpu_count, Math.max(0, node.cpu_free));
      }
    }
    if (
      Number.isFinite(node?.memory_gb) &&
      node.memory_gb > 0 &&
      Number.isFinite(node?.memory_free_gb)
    ) {
      hasMemoryFree = true;
      memoryTotalRaw += node.memory_gb;
      memoryFreeRaw += Math.min(
        node.memory_gb,
        Math.max(0, node.memory_free_gb)
      );
    }
  });

  if (
    nodes.length > 0 &&
    (!hasCpuCount || (!hasCpuFree && notReadyRaw === 0))
  ) {
    return null;
  }
  if (nodes.length === 0 && (!autoscaling || !vcpuPerNode)) {
    return null;
  }

  const cpuTotal = Math.round(totalRaw);
  const cpuNotReady = Math.min(cpuTotal, Math.round(notReadyRaw));
  const cpuFree = Math.min(cpuTotal - cpuNotReady, Math.round(freeRaw));
  const cpuUsed = Math.max(0, cpuTotal - cpuFree - cpuNotReady);

  const hasBounds =
    autoscaling &&
    Number.isFinite(autoscaling.min_nodes) &&
    Number.isFinite(autoscaling.max_nodes) &&
    Number.isFinite(vcpuPerNode) &&
    vcpuPerNode > 0;
  const cpuMin = hasBounds ? autoscaling.min_nodes * vcpuPerNode : undefined;
  const cpuMax = hasBounds
    ? Math.max(cpuTotal, autoscaling.max_nodes * vcpuPerNode)
    : undefined;

  return {
    cpu_total: cpuTotal,
    cpu_free: cpuFree,
    cpu_used: cpuUsed,
    cpu_not_ready: cpuNotReady,
    ...(hasBounds ? { cpu_min: cpuMin, cpu_max: cpuMax } : {}),
    ...(hasMemoryFree
      ? {
          memory_total_gb: Math.round(memoryTotalRaw),
          memory_free_gb: Math.round(memoryFreeRaw),
        }
      : {}),
  };
}

function isSchedulableCpuJobsPool(pool) {
  return (
    (pool?.typeAgg || []).length === 0 &&
    (pool?.label === 'CPU jobs pool' ||
      (pool?.label === 'CPU pool' && Boolean(pool?.autoscaling)))
  );
}

export function aggregateCpuJobsCapacity(
  contexts,
  groupedPerContextGPUs = {},
  groupedPerNodeGPUs = {},
  demandByContext = {}
) {
  let cpuTotal = 0;
  let cpuFree = 0;
  let cpuNotReady = 0;
  let cpuMin = 0;
  let cpuMax = 0;
  let hasBounds = false;
  let poolCount = 0;

  (contexts || []).forEach((context) => {
    const nodes = groupedPerNodeGPUs[context] || [];
    const gpuList = groupedPerContextGPUs[context] || [];
    const demand = demandByContext[context] || null;
    const pools = groupKubernetesNodePools(
      nodes,
      gpuList,
      demand?.autoscalingCapacity
    );
    pools.forEach((pool) => {
      if (!isSchedulableCpuJobsPool(pool)) return;
      const summary = summarizeCpuPoolCapacity(pool);
      if (!summary) return;
      poolCount += 1;
      cpuTotal += summary.cpu_total;
      cpuFree += summary.cpu_free;
      cpuNotReady += summary.cpu_not_ready;
      const poolHasBounds =
        Number.isFinite(summary.cpu_min) && Number.isFinite(summary.cpu_max);
      cpuMin += poolHasBounds ? summary.cpu_min : summary.cpu_total;
      cpuMax += poolHasBounds ? summary.cpu_max : summary.cpu_total;
      hasBounds ||= poolHasBounds;
    });
  });

  if (poolCount === 0) {
    return null;
  }
  return {
    cpu_total: cpuTotal,
    cpu_free: cpuFree,
    cpu_not_ready: cpuNotReady,
    ...(hasBounds ? { cpu_min: cpuMin, cpu_max: cpuMax } : {}),
  };
}

// Skeleton badge for loading cells - replaces CircularProgress size={12}
const SkeletonBadge = () => (
  <span className="px-2 py-0.5 bg-muted rounded text-xs font-medium inline-flex items-center">
    <span
      className="infra-skeleton-text"
      style={{ width: '20px', height: '12px' }}
    />
  </span>
);

// Single source of truth for the GPU utilization states, their labels, and
// their segment colors. Both the bar and the legend derive from this so the
// two can never drift. Order = left-to-right fill order in the bar.
//
// Allocated is yellow, not ready is red, free is green, and capacity that the
// autoscaler may still provision is gray.
const GPU_UTILIZATION_STATES = [
  { key: 'used', label: 'allocated', colorClass: 'bg-yellow-500' },
  { key: 'notReady', label: 'not ready', colorClass: 'bg-red-600' },
  { key: 'free', label: 'free', colorClass: 'bg-green-600' },
  {
    key: 'headroom',
    label: 'autoscaling headroom',
    legendLabel: 'autoscaling',
    colorClass: 'bg-gray-400',
  },
];

// Color key for the utilization bar, rendered on the section header row:
// square swatches with capitalized labels.
const UtilizationLegend = ({ className = '', showHeadroom = false }) => (
  <div className={`flex items-center gap-3 ${className}`.trim()}>
    {GPU_UTILIZATION_STATES.filter(
      (s) => s.key !== 'headroom' || showHeadroom
    ).map((s) => (
      <span
        key={s.key}
        className="flex items-center gap-1.5 text-xs text-gray-500 whitespace-nowrap"
      >
        <span
          className={`inline-block w-3 h-3 rounded-sm border border-gray-300 ${s.colorClass}`}
        />
        {(s.legendLabel ?? s.label).charAt(0).toUpperCase() +
          (s.legendLabel ?? s.label).slice(1)}
      </span>
    ))}
  </div>
);

// Clean segmented utilization bar (used / not-ready / free / autoscaling
// headroom) with no text baked inside the segments — colors only, detail on
// hover. 14px tall, gray track, colors from GPU_UTILIZATION_STATES.
const CleanUtilizationBar = ({
  gpu,
  unit = '',
  className = '',
  heightClass = 'h-3.5',
  roundedClass = 'rounded',
}) => {
  const total = gpu?.gpu_total || 0;
  const capacity = Math.max(total, gpu?.gpu_max || 0);
  const notReady = gpu?.gpu_not_ready || 0;
  const free = gpu?.gpu_free || 0;
  const used = Math.max(0, total - free - notReady);
  const headroom = Math.max(0, capacity - total);
  const valueByKey = { used, notReady, free, headroom };
  const pct = (v) => (capacity > 0 ? (v / capacity) * 100 : 0);
  // Each segment carries its own tooltip so hover reports exactly the
  // segment under the cursor ("552 used"), not a whole-bar summary. Dark
  // tooltip (gray-800/white) for contrast against the segment colors.
  const segment = (value, label, colorClass) => {
    if (value <= 0) return null;
    const segmentLabel = unit ? `${unit} ${label}` : label;
    return (
      <Tooltip
        placement="top"
        content={
          <span className="px-2 py-1 text-xs text-white bg-gray-800 rounded whitespace-nowrap">
            {value.toLocaleString()} {segmentLabel}
          </span>
        }
      >
        <div
          className={`${colorClass} h-full cursor-pointer hover:opacity-80`}
          style={{ width: `${pct(value)}%` }}
          title={`${value.toLocaleString()} ${segmentLabel}`}
        />
      </Tooltip>
    );
  };
  return (
    <div
      className={`bg-gray-200/70 flex overflow-hidden ${heightClass} ${roundedClass} ${className}`.trim()}
    >
      {/* Provisioned capacity reads from the left; headroom is rightmost. */}
      {GPU_UTILIZATION_STATES.flatMap((s) => {
        const el = segment(valueByKey[s.key], s.label, s.colorClass);
        return el ? [React.cloneElement(el, { key: s.key })] : [];
      })}
    </div>
  );
};

const NodeAutoscalingCapacity = ({ autoscaling }) => {
  const currentNodes = autoscaling.current_nodes;
  const minNodes = autoscaling.min_nodes;
  const maxNodes = autoscaling.max_nodes;

  return (
    <div className="tabular-nums whitespace-nowrap">
      <div
        className="text-gray-500"
        aria-label={`${currentNodes.toLocaleString()} of ${maxNodes.toLocaleString()} nodes`}
      >
        <span className="font-semibold text-gray-600">
          {currentNodes.toLocaleString()}
        </span>{' '}
        of {maxNodes.toLocaleString()} nodes
      </div>
      <div className="text-[11px] text-gray-400">
        {minNodes.toLocaleString()} min · {maxNodes.toLocaleString()} max
      </div>
    </div>
  );
};

const NodeAutoscalingBar = ({ autoscaling }) => {
  const currentNodes = autoscaling.current_nodes;
  const maxNodes = autoscaling.max_nodes;
  const headroom = Math.max(0, maxNodes - currentNodes);
  const percent = (value) => (maxNodes > 0 ? (value / maxNodes) * 100 : 0);

  return (
    <div className="flex h-3.5 min-w-[140px] overflow-hidden rounded">
      {currentNodes > 0 && (
        <div
          className="h-full bg-green-600"
          style={{ width: `${percent(currentNodes)}%` }}
          title={`${currentNodes.toLocaleString()} current ${
            currentNodes === 1 ? 'node' : 'nodes'
          }`}
        />
      )}
      {headroom > 0 && (
        <div
          className="h-full bg-gray-400"
          style={{ width: `${percent(headroom)}%` }}
          title={`${headroom.toLocaleString()} autoscaling headroom`}
        />
      )}
    </div>
  );
};

// Aggregated per-GPU-type summary rendered above the unified infrastructure
// table: one compact card per GPU type (type name + free/total count + a slim
// segmented utilization bar). Hover the bar for the allocated / not-ready /
// free breakdown. Sorted by capacity so the biggest fleets read first.
export const GpuTypeSummaryStrip = ({ gpus, cpuSummary = null }) => {
  const hasGpus = Array.isArray(gpus) && gpus.length > 0;
  if (!hasGpus && !cpuSummary) {
    return null;
  }
  const sorted = hasGpus
    ? [...gpus].sort((a, b) => (b.gpu_total || 0) - (a.gpu_total || 0))
    : [];
  const cpuHasBounds =
    cpuSummary &&
    Number.isFinite(cpuSummary.cpu_min) &&
    Number.isFinite(cpuSummary.cpu_max);
  return (
    <div className="bg-gray-50 rounded-lg border border-gray-100 px-4 py-3 mb-4">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-x-10 gap-y-3">
        {sorted.map((gpu) => {
          const free = gpu.gpu_free ?? 0;
          const total = gpu.gpu_total ?? 0;
          const hasCapacityBounds =
            Number.isFinite(gpu.gpu_min) && Number.isFinite(gpu.gpu_max);
          return (
            <div key={gpu.gpu_name} className="min-w-0">
              <div className="flex items-baseline justify-between gap-2 mb-1.5">
                <span className="text-[13px] font-medium text-gray-800 truncate">
                  {canonicalizeGpuName(gpu.gpu_name)}
                </span>
                <div className="text-right whitespace-nowrap tabular-nums">
                  <div className="text-xs text-gray-600">
                    <span
                      className={`font-semibold ${
                        free > 0 ? 'text-gray-900' : 'text-gray-500'
                      }`}
                    >
                      {free.toLocaleString()}
                    </span>
                    {' of '}
                    {total.toLocaleString()} free
                  </div>
                  {hasCapacityBounds && (
                    <div className="text-[11px] text-gray-500">
                      {gpu.gpu_min.toLocaleString()} min ·{' '}
                      {gpu.gpu_max.toLocaleString()} max
                    </div>
                  )}
                </div>
              </div>
              <CleanUtilizationBar gpu={gpu} className="w-full" />
            </div>
          );
        })}
        {cpuSummary && (
          <div key="cpu-jobs" className="min-w-0">
            <div className="flex items-baseline justify-between gap-2 mb-1.5">
              <span className="text-[13px] font-medium text-gray-800 truncate">
                CPU (jobs)
              </span>
              <div className="text-right whitespace-nowrap tabular-nums">
                <div className="text-xs text-gray-600">
                  <span
                    className={`font-semibold ${
                      cpuSummary.cpu_free > 0
                        ? 'text-gray-900'
                        : 'text-gray-500'
                    }`}
                  >
                    {cpuSummary.cpu_free.toLocaleString()}
                  </span>
                  {' of '}
                  {cpuSummary.cpu_total.toLocaleString()} vCPU free
                </div>
                {cpuHasBounds && (
                  <div className="text-[11px] text-gray-500">
                    {cpuSummary.cpu_min.toLocaleString()} min ·{' '}
                    {cpuSummary.cpu_max.toLocaleString()} max
                  </div>
                )}
              </div>
            </div>
            <CleanUtilizationBar
              gpu={{
                gpu_total: cpuSummary.cpu_total,
                gpu_free: cpuSummary.cpu_free,
                gpu_not_ready: cpuSummary.cpu_not_ready,
                gpu_max: cpuSummary.cpu_max,
              }}
              unit="vCPU"
              className="w-full"
            />
          </div>
        )}
      </div>
    </div>
  );
};

function getNodeLineages(job) {
  if (job.node_name_lineage) {
    try {
      const parsed = JSON.parse(job.node_name_lineage);
      if (Array.isArray(parsed)) {
        return parsed
          .map((lineage) =>
            (Array.isArray(lineage) ? lineage : [lineage]).filter(Boolean)
          )
          .filter((lineage) => lineage.length > 0);
      }
    } catch {
      // Older API servers only return the current comma-separated names.
    }
  }
  return (job.node_names || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => [name]);
}

function aggregateJobs(jobs) {
  const tasksByJob = new Map();
  jobs.forEach((job) => {
    if (!tasksByJob.has(job.id)) tasksByJob.set(job.id, []);
    tasksByJob.get(job.id).push(job);
  });

  return Array.from(tasksByJob.values()).map((tasks) => {
    const first = tasks[0];
    const resources = [
      ...new Set(tasks.map((task) => task.requested_resources).filter(Boolean)),
    ];
    const lineages =
      tasks.map(getNodeLineages).find((candidate) => candidate.length > 0) ||
      [];
    return {
      id: first.id,
      name: first.name || `Job ${first.id}`,
      status: computeJobGroupStatus(tasks),
      requested_resources:
        resources.length <= 1
          ? resources[0]
          : `${resources[0]} (+${resources.length - 1} more)`,
      submitted_at: first.submitted_at,
      cloud: first.cloud,
      region: first.region,
      lineages,
    };
  });
}

export function buildNodeJobRows(jobs, contextName, nodes) {
  const contextKey = buildContextStatsKey(contextName);
  const rowsByNode = new Map();

  (nodes || []).forEach((node) => {
    rowsByNode.set(node.node_name, {
      node_name: node.node_name,
      ip_address: node.ip_address || null,
      is_present: true,
      current_jobs: [],
      job_history: [],
    });
  });

  const addJob = (nodeName, collection, jobSummary) => {
    if (!rowsByNode.has(nodeName)) {
      rowsByNode.set(nodeName, {
        node_name: nodeName,
        ip_address: null,
        is_present: false,
        current_jobs: [],
        job_history: [],
      });
    }
    const row = rowsByNode.get(nodeName);
    if (!row[collection].some((existing) => existing.id === jobSummary.id)) {
      row[collection].push(jobSummary);
    }
  };

  aggregateJobs(jobs || []).forEach((job) => {
    if (buildContextStatsKeyFromCloud(job.cloud, job.region) !== contextKey) {
      return;
    }
    const jobSummary = {
      id: job.id,
      name: job.name,
      status: job.status,
      requested_resources: job.requested_resources,
      submitted_at: job.submitted_at,
      is_terminal: TERMINAL_JOB_STATUSES.has(job.status),
    };
    const latestNames = new Set(job.lineages.map((lineage) => lineage.at(-1)));
    job.lineages.forEach((lineage) => {
      lineage.forEach((nodeName) => {
        const isLatestName = latestNames.has(nodeName);
        const isCurrentAssignment =
          !jobSummary.is_terminal &&
          CURRENT_NODE_JOB_STATUSES.has(job.status) &&
          isLatestName &&
          rowsByNode.get(nodeName)?.is_present;
        const isHistoricalAssignment =
          jobSummary.is_terminal ||
          job.status === 'RECOVERING' ||
          (CURRENT_NODE_JOB_STATUSES.has(job.status) && !isCurrentAssignment);
        if (isCurrentAssignment || isHistoricalAssignment) {
          addJob(
            nodeName,
            isCurrentAssignment ? 'current_jobs' : 'job_history',
            jobSummary
          );
        }
      });
    });
  });

  const newestFirst = (a, b) => {
    const aTime = a.submitted_at?.getTime?.() || 0;
    const bTime = b.submitted_at?.getTime?.() || 0;
    return bTime - aTime || (b.id || 0) - (a.id || 0);
  };
  rowsByNode.forEach((row) => {
    row.current_jobs.sort(newestFirst);
    row.job_history.sort(newestFirst);
  });

  return Array.from(rowsByNode.values())
    .filter(
      (row) =>
        row.current_jobs.length > 0 ||
        row.job_history.length > 0 ||
        row.is_present
    )
    .sort(
      (a, b) =>
        Number(b.is_present) - Number(a.is_present) ||
        a.node_name.localeCompare(b.node_name)
    );
}

export function paginateNodeJobRows(rows, requestedPage, pageSize) {
  const terminalJobs = new Map();
  rows.forEach((row) =>
    row.job_history.forEach((job) => {
      if (job.is_terminal && !terminalJobs.has(job.id)) {
        terminalJobs.set(job.id, job);
      }
    })
  );
  const orderedJobIds = Array.from(terminalJobs.values())
    .sort((a, b) => {
      const aTime = a.submitted_at?.getTime?.() || 0;
      const bTime = b.submitted_at?.getTime?.() || 0;
      return bTime - aTime || (b.id || 0) - (a.id || 0);
    })
    .map((job) => job.id);
  const totalCount = orderedJobIds.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const currentPage = Math.min(Math.max(requestedPage, 1), totalPages);
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, totalCount);
  const visibleHistoryJobIds = new Set(
    orderedJobIds.slice(startIndex, endIndex)
  );
  const visibleRows = new Map();

  const addRow = (row) => {
    if (!visibleRows.has(row.node_name)) {
      visibleRows.set(row.node_name, {
        ...row,
        current_jobs: [...row.current_jobs],
        job_history: [],
      });
    }
    return visibleRows.get(row.node_name);
  };

  rows
    .filter((row) => row.current_jobs.length > 0)
    .forEach((row) => addRow(row));
  rows.forEach((row) => {
    row.job_history.forEach((job) => {
      if (!job.is_terminal || visibleHistoryJobIds.has(job.id)) {
        addRow(row).job_history.push(job);
      }
    });
  });

  return {
    rows: Array.from(visibleRows.values()),
    currentPage,
    totalPages,
    totalCount,
    startIndex,
    endIndex,
  };
}

const JobList = ({ jobs }) => {
  if (jobs.length === 0) {
    return <span className="text-gray-400">—</span>;
  }
  return (
    <div className="flex flex-col gap-2">
      {jobs.map((job) => (
        <div key={job.id} className="min-w-0">
          <Link
            href={`/jobs/${job.id}`}
            className="text-blue-600 hover:underline font-medium break-words"
          >
            {job.name}
          </Link>
          <div className="text-xs text-gray-500 mt-0.5">
            #{job.id} · {job.status}
          </div>
          {job.requested_resources && (
            <div className="text-xs text-gray-500 mt-0.5">
              {job.requested_resources}
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

export const NodeJobHistory = ({
  contextName,
  nodes,
  jobs,
  isLoading = false,
  historyPage = 1,
  historyPageSize = 5,
  historyTotal = null,
  onHistoryPageChange = () => {},
  onHistoryPageSizeChange = () => {},
}) => {
  const rows = buildNodeJobRows(jobs, contextName, nodes);
  const clientPaginated = paginateNodeJobRows(
    rows,
    historyPage,
    historyPageSize
  );
  const isServerPaginated = historyTotal !== null;
  const totalCount = isServerPaginated
    ? historyTotal
    : clientPaginated.totalCount;
  const totalPages = Math.max(1, Math.ceil(totalCount / historyPageSize));
  const currentPage = Math.min(Math.max(historyPage, 1), totalPages);
  const startIndex = (currentPage - 1) * historyPageSize;
  const endIndex = Math.min(startIndex + historyPageSize, totalCount);
  const displayedRows = isServerPaginated ? rows : clientPaginated.rows;

  useEffect(() => {
    if (historyPage !== currentPage) onHistoryPageChange(currentPage);
  }, [currentPage, historyPage, onHistoryPageChange]);

  return (
    <div className="mt-6">
      <h4 className="text-lg font-semibold mb-4">Jobs by Node</h4>
      {isLoading ? (
        <div className="flex items-center text-sm text-gray-500">
          <CircularProgress size={16} className="mr-2" />
          Loading job history...
        </div>
      ) : displayedRows.length === 0 ? (
        <div className="rounded-md border border-gray-200 shadow-sm">
          <EmptyState
            icon={<ServerIcon className="w-5 h-5" />}
            title="No node job history"
            description="No managed jobs have recorded a node in this context"
          />
        </div>
      ) : (
        <div className="rounded-md border border-gray-200 shadow-sm">
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-100">
                <tr>
                  <th className="p-3 text-left font-medium text-gray-600">
                    Node
                  </th>
                  <th className="p-3 text-left font-medium text-gray-600">
                    IP Address
                  </th>
                  <th className="p-3 text-left font-medium text-gray-600">
                    Current Jobs
                  </th>
                  <th className="p-3 text-left font-medium text-gray-600">
                    History
                  </th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-gray-200">
                {displayedRows.map((row) => (
                  <tr
                    key={row.node_name}
                    className="align-top hover:bg-gray-50"
                  >
                    <td className="p-3 whitespace-nowrap text-gray-700">
                      {row.node_name}
                      {!row.is_present && (
                        <span className="ml-2 text-xs text-gray-400">
                          removed
                        </span>
                      )}
                    </td>
                    <td className="p-3 whitespace-nowrap text-gray-700">
                      {row.ip_address || '—'}
                    </td>
                    <td className="p-3 min-w-64">
                      <JobList jobs={row.current_jobs} />
                    </td>
                    <td className="p-3 min-w-64">
                      <JobList jobs={row.job_history} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PaginationControls
            currentPage={currentPage}
            totalPages={totalPages}
            totalCount={totalCount}
            startIndex={startIndex}
            endIndex={endIndex}
            onPageChange={onHistoryPageChange}
            onPreviousPage={() =>
              onHistoryPageChange(Math.max(1, currentPage - 1))
            }
            onNextPage={() =>
              onHistoryPageChange(Math.min(totalPages, currentPage + 1))
            }
            isPrevDisabled={currentPage <= 1}
            isNextDisabled={currentPage >= totalPages}
            pageSize={historyPageSize}
            onPageSizeChange={onHistoryPageSizeChange}
            pageSizeOptions={NODE_JOB_HISTORY_PAGE_SIZE_OPTIONS}
            itemLabel="History jobs"
          />
        </div>
      )}
    </div>
  );
};

function KubernetesCapacityIssue({ demand }) {
  const issues = demand?.capacityIssues || [];
  if (issues.length === 0) return null;

  const firstIssue = issues[0];
  const tooltip = issues
    .map(
      (issue) =>
        `${issue.nodePool || 'Node pool'}: ${issue.reason}${
          issue.message ? ` — ${issue.message}` : ''
        }`
    )
    .join('\n');
  const transitionDate = firstIssue.lastTransitionTime
    ? new Date(firstIssue.lastTransitionTime)
    : null;

  return (
    <div className="mt-1 flex items-center gap-1.5 text-xs">
      <NonCapitalizedTooltip
        content={tooltip}
        className="text-sm text-muted-foreground"
      >
        <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800 cursor-help">
          <AlertTriangleIcon className="h-3 w-3" />
          Waiting for provider capacity
        </span>
      </NonCapitalizedTooltip>
      {transitionDate && !Number.isNaN(transitionDate.getTime()) && (
        <TimestampWithTooltip date={transitionDate} />
      )}
    </div>
  );
}

function KubernetesDemandSummary({ activeJobs, demand }) {
  const pendingPods = demand?.pendingPods || 0;
  const queuedNodes = demand?.queuedNodes || 0;
  const inProgressNodes = demand?.inProgressNodes || 0;

  return (
    <div className="text-gray-500 tabular-nums whitespace-nowrap">
      <div>
        {activeJobs} {activeJobs === 1 ? 'job' : 'jobs'} · {pendingPods} pending{' '}
        {pendingPods === 1 ? 'pod' : 'pods'}
      </div>
      <div className="text-[11px] text-gray-400">
        {queuedNodes} queued · {inProgressNodes} provisioning
      </div>
      <KubernetesCapacityIssue demand={demand} />
    </div>
  );
}

// Reusable component for infrastructure sections (SSH Node Pool or Kubernetes)
export function InfrastructureSection({
  title,
  isLoading,
  isDataLoaded,
  contexts,
  gpus,
  groupedPerContextGPUs,
  groupedPerNodeGPUs,
  handleContextClick,
  contextStats = {},
  jobsData = {},
  demandByContext = {},
  isJobsDataLoading = true,
  isClusterDataLoading = true, // Loading state for cluster data
  isSSH = false, // To differentiate between SSH and Kubernetes
  isSlurm = false, // To differentiate Slurm clusters
  actionButton = null, // Optional action button for the header
  contextWorkspaceMap = {}, // Mapping of contexts to workspaces
  contextErrors = {}, // Mapping of contexts to error messages
  gpuMetricsRefreshTrigger = 0, // Counter for forcing iframe refresh
  loadedContexts = new Set(), // Set of contexts that have had their GPU data loaded
  isInitialLoad = true, // Controls panel-level loading spinner (not cell spinners)
  statusByKey = null, // Map<`${kind}:${id}`, Status> from plugin data providers
}) {
  // Add defensive check for contexts (memoized so downstream useMemos don't
  // recompute on every render when `contexts` is nullish)
  const safeContexts = React.useMemo(() => contexts || [], [contexts]);

  const contextDisplayName = useCallback(
    (context) => (isSSH ? context.replace(/^ssh-/, '') : context),
    [isSSH]
  );

  const contextNoun = isSSH ? 'pool' : isSlurm ? 'cluster' : 'context';

  // Per-context derived data, shared by the desktop table and the mobile cards
  // so both render identical numbers from one computation.
  const deriveContextData = (context) => {
    const gpuList = groupedPerContextGPUs[context] || [];
    const nodes = groupedPerNodeGPUs[context] || [];
    const demand = demandByContext[context] || null;

    const typeAgg = aggregateGpuTypes(gpuList);
    const nodePools =
      !isSSH && !isSlurm
        ? groupKubernetesNodePools(nodes, gpuList, demand?.autoscalingCapacity)
        : [{ nodePool: null, label: null, nodes, typeAgg }];

    const contextStatsKey = buildContextStatsKey(context, { isSSH, isSlurm });
    const stats = contextStats[contextStatsKey] || { clusters: 0, jobs: 0 };

    // Kubernetes uses progressive per-context loading; Slurm/SSH load all at once.
    const hasGpuData =
      isSlurm || isSSH ? !isLoading : loadedContexts.has(context);
    const hasNodeData = hasGpuData;

    const aggregatedCpu = calculateAggregatedResource(nodes, 'cpu_count', true);
    const aggregatedMemory = calculateAggregatedResource(
      nodes,
      'memory_gb',
      true
    );

    const displayName = contextDisplayName(context);
    const rowId = displayName;
    const rowKind = isSSH ? 'ssh' : isSlurm ? 'slurm' : 'k8s';
    // Workspace annotation is shown only when the context is in more than
    // one workspace (a single "default" everywhere is noise).
    const allWorkspaces = contextWorkspaceMap[context] || [];
    const workspaces = allWorkspaces.length > 1 ? allWorkspaces : [];

    return {
      gpuList,
      nodes,
      typeAgg,
      nodePools,
      contextStatsKey,
      stats,
      demand,
      hasGpuData,
      hasNodeData,
      aggregatedCpu,
      aggregatedMemory,
      displayName,
      rowId,
      rowKind,
      workspaces,
    };
  };

  // Only show "no data" message after data has been loaded and confirmed empty
  // Check this FIRST so that during refresh, we keep showing the message instead of a spinner
  if (isDataLoaded && safeContexts.length === 0) {
    return (
      <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
        <div className="p-5">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-lg font-semibold">{title}</h3>
            {actionButton}
          </div>
          <p className="text-sm text-gray-500">
            No {title} found or {title} is not configured.
          </p>
        </div>
      </div>
    );
  }

  // Show panel-level loading spinner ONLY during initial load
  // On subsequent refreshes, show the table with cell-level spinners instead
  if (
    isInitialLoad &&
    isLoading &&
    !isDataLoaded &&
    safeContexts.length === 0
  ) {
    return (
      <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
        <div className="p-5">
          <h3 className="text-lg font-semibold mb-4">{title}</h3>
          <div className="flex items-center justify-center py-6">
            <CircularProgress size={24} className="mr-3" />
            <span className="text-gray-500">Loading {title}...</span>
          </div>
        </div>
      </div>
    );
  }

  // Determine if table should show refreshing state
  // For K8s: show during loading or when contexts haven't all loaded yet
  // For SSH/Slurm: only show during loading
  const isTableRefreshing =
    !isInitialLoad &&
    (isLoading ||
      (!(isSlurm || isSSH) &&
        safeContexts.length > 0 &&
        !safeContexts.every((c) => loadedContexts.has(c))));

  // Show table if we have contexts to display, even if some data is still loading
  if (safeContexts.length > 0) {
    const sectionCpuSummary =
      !isSSH && !isSlurm
        ? aggregateCpuJobsCapacity(
            safeContexts,
            groupedPerContextGPUs,
            groupedPerNodeGPUs,
            demandByContext
          )
        : null;
    const sectionHasHeadroom =
      (gpus || []).some((gpu) => (gpu.gpu_max || 0) > (gpu.gpu_total || 0)) ||
      (sectionCpuSummary
        ? (sectionCpuSummary.cpu_max || 0) > sectionCpuSummary.cpu_total
        : false);

    return (
      <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
        <div className="p-5">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center">
              <h3 className="text-lg font-semibold">{title}</h3>
              <span className="ml-2 px-2 py-0.5 bg-blue-100 text-blue-800 rounded-full text-xs font-medium">
                {safeContexts.length}{' '}
                {safeContexts.length === 1 ? contextNoun : `${contextNoun}s`}
              </span>
            </div>
            <div className="flex items-center gap-4">
              {actionButton}
              {/* Color key for the Utilization bars, pinned to the right end. */}
              {((gpus && gpus.length > 0) || sectionCpuSummary) && (
                <UtilizationLegend
                  className="hidden sm:flex"
                  showHeadroom={sectionHasHeadroom}
                />
              )}
            </div>
          </div>
          <GpuTypeSummaryStrip gpus={gpus} cpuSummary={sectionCpuSummary} />
          {/* Desktop: unified full-width table. No inner vertical scroll —
              per-type sub-rows make row count = contexts x GPU types, so a
              fixed max-height would clip rows mid-way. */}
          <div
            className={`hidden md:block overflow-x-auto rounded-md border shadow-sm bg-card ${
              isTableRefreshing ? 'infra-table-refreshing' : ''
            }`}
          >
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 sticky top-0 z-10">
                <tr>
                  {/* Leading status-dot column (plugin-filled): fixed narrow
                      width, no header label. Collapses to nothing when no
                      plugin fills the slot. */}
                  <th className="w-0 p-0" aria-hidden="true" />
                  {/* Fixed shares for the two anchor columns (Name 22%,
                      Utilization 20%); the compact data columns share the
                      rest. */}
                  <th className="p-3 text-left font-medium text-gray-600 w-[22%]">
                    Name
                  </th>
                  {!isSSH && !isSlurm && (
                    <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                      Node Pool
                    </th>
                  )}
                  <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                    Nodes
                  </th>
                  {!isSSH && !isSlurm && (
                    <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                      Demand
                    </th>
                  )}
                  {!isSlurm && (
                    <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                      CPU
                    </th>
                  )}
                  {!isSlurm && (
                    <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                      Memory
                    </th>
                  )}
                  <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                    Node Type
                  </th>
                  <th className="p-3 text-left font-medium text-gray-600 whitespace-nowrap">
                    {!isSSH && !isSlurm ? 'Capacity' : 'GPUs'}
                  </th>
                  {/* Fixed 20% share: the bar reads at a consistent scale and
                      the remaining columns arrange around it. */}
                  <th className="p-3 text-left font-medium text-gray-600 w-[20%] min-w-[160px]">
                    Utilization
                  </th>
                  {/* Actions column fully collapses when no plugin fills it,
                      so there is no dead gutter at the table edge. */}
                  <th className="w-0 p-0" />
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-gray-200">
                {safeContexts.map((context) => {
                  const {
                    nodes,
                    typeAgg,
                    nodePools,
                    contextStatsKey,
                    stats,
                    demand,
                    hasGpuData,
                    hasNodeData,
                    aggregatedCpu,
                    aggregatedMemory,
                    displayName,
                    rowId,
                    rowKind,
                    workspaces,
                  } = deriveContextData(context);

                  const poolRows = nodePools.flatMap((pool) => {
                    const poolTypes = hasGpuData
                      ? pool.typeAgg.length > 0
                        ? pool.typeAgg
                        : [null]
                      : [null];
                    return poolTypes.map((typeEntry, poolTypeIndex) => ({
                      pool,
                      typeEntry,
                      poolTypeIndex,
                      poolRowCount: poolTypes.length,
                    }));
                  });
                  const subRowCount = Math.max(1, poolRows.length);
                  const sharedCellClass =
                    subRowCount > 1 ? 'p-3 align-top' : 'p-3';
                  const hasNamedPools =
                    !isSSH &&
                    !isSlurm &&
                    nodePools.some((pool) => pool.nodePool);
                  const contextJobStats = jobsData[contextStatsKey] || {
                    jobs: 0,
                  };
                  const jobIdsByNode = contextJobStats.jobIdsByNode || null;
                  const poolCpuByName = new Map(
                    nodePools.map((pool) => [
                      pool,
                      !isSSH && !isSlurm && pool.typeAgg.length === 0
                        ? summarizeCpuPoolCapacity(pool)
                        : null,
                    ])
                  );
                  const poolJobCounts = new Map();
                  let totalAssignedPoolJobs = 0;
                  nodePools.forEach((pool) => {
                    const ids = new Set();
                    if (jobIdsByNode) {
                      pool.nodes.forEach((node) => {
                        (jobIdsByNode[node.node_name] || []).forEach((id) => {
                          ids.add(id);
                        });
                      });
                    }
                    poolJobCounts.set(pool, ids.size);
                    totalAssignedPoolJobs += ids.size;
                  });
                  const totalContextJobs = contextJobStats.jobs || 0;
                  const pendingContextJobs = contextJobStats.pendingJobs || 0;
                  const unassignedContextJobs =
                    contextJobStats.unassignedJobs || 0;
                  const renderedPoolNames = new Set(
                    nodePools.map((pool) => pool.nodePool).filter(Boolean)
                  );
                  const unattributedIssues = (
                    demand?.capacityIssues || []
                  ).filter(
                    (issue) =>
                      !issue.nodePool || !renderedPoolNames.has(issue.nodePool)
                  );
                  const contextSummaryParts = [
                    totalContextJobs > 0 &&
                    (nodePools.length > 1 ||
                      totalAssignedPoolJobs === 0 ||
                      pendingContextJobs > 0 ||
                      unassignedContextJobs > 0)
                      ? `${totalContextJobs} ${totalContextJobs === 1 ? 'job' : 'jobs'}`
                      : null,
                    pendingContextJobs > 0
                      ? `${pendingContextJobs} pending`
                      : null,
                    unassignedContextJobs > 0
                      ? `${unassignedContextJobs} unassigned`
                      : null,
                    (demand?.pendingPods || 0) > 0
                      ? `${demand.pendingPods} pending ${
                          demand.pendingPods === 1 ? 'pod' : 'pods'
                        }`
                      : null,
                  ].filter(Boolean);

                  const getPoolResources = (pool) => {
                    const poolCpu = calculateAggregatedResource(
                      pool.nodes,
                      'cpu_count',
                      true
                    );
                    const poolMemory = calculateAggregatedResource(
                      pool.nodes,
                      'memory_gb',
                      true
                    );
                    return { poolCpu, poolMemory };
                  };

                  const renderPoolIdentityCells = (pool, rowSpan) => {
                    const showNodeBounds =
                      pool.autoscaling &&
                      (pool.typeAgg.length > 0 ||
                        Boolean(poolCpuByName.get(pool)));
                    return (
                      <>
                        {!isSSH && !isSlurm && (
                          <td
                            className={`${sharedCellClass} whitespace-nowrap`}
                            rowSpan={rowSpan}
                          >
                            {pool.nodePool ? (
                              <div>
                                <div className="font-medium text-gray-700">
                                  {pool.nodePool}
                                </div>
                                <div className="text-xs text-gray-400 mt-0.5">
                                  {pool.label}
                                </div>
                              </div>
                            ) : (
                              <span className="text-gray-400">-</span>
                            )}
                          </td>
                        )}
                        <td
                          className={`${sharedCellClass} text-gray-500 tabular-nums whitespace-nowrap`}
                          rowSpan={rowSpan}
                        >
                          {!hasNodeData ? (
                            <SkeletonBadge />
                          ) : (
                            <div>
                              <div>{pool.nodes.length}</div>
                              {showNodeBounds && (
                                <div className="text-[11px] text-gray-400">
                                  {pool.autoscaling.min_nodes.toLocaleString()}{' '}
                                  min ·{' '}
                                  {pool.autoscaling.max_nodes.toLocaleString()}{' '}
                                  max
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                      </>
                    );
                  };

                  const renderPoolDemandCell = (pool, rowSpan) => {
                    const poolJobs = poolJobCounts.get(pool) || 0;
                    const poolQueued = pool.autoscaling?.queued_nodes || 0;
                    const poolProvisioning =
                      pool.autoscaling?.in_progress_nodes || 0;
                    const poolIssues = (demand?.capacityIssues || []).filter(
                      (issue) =>
                        pool.nodePool && issue.nodePool === pool.nodePool
                    );
                    const hasQueueActivity =
                      poolQueued > 0 || poolProvisioning > 0;
                    const isEmpty =
                      poolJobs === 0 &&
                      !hasQueueActivity &&
                      poolIssues.length === 0;
                    return (
                      <td className={sharedCellClass} rowSpan={rowSpan}>
                        {!hasNodeData || isJobsDataLoading ? (
                          <SkeletonBadge />
                        ) : isEmpty ? (
                          <span className="text-gray-400">—</span>
                        ) : (
                          <div className="text-gray-500 tabular-nums whitespace-nowrap">
                            {poolJobs > 0 && (
                              <div>
                                {poolJobs} {poolJobs === 1 ? 'job' : 'jobs'}
                              </div>
                            )}
                            {hasQueueActivity && (
                              <div className="text-[11px] text-gray-400">
                                {poolQueued} queued · {poolProvisioning}{' '}
                                provisioning
                              </div>
                            )}
                            {poolIssues.length > 0 && (
                              <KubernetesCapacityIssue
                                demand={{ capacityIssues: poolIssues }}
                              />
                            )}
                          </div>
                        )}
                      </td>
                    );
                  };

                  const renderPoolResourceCells = (pool, rowSpan) => {
                    const { poolCpu, poolMemory } = getPoolResources(pool);
                    return (
                      <>
                        {!isSlurm && (
                          <td
                            className={`${sharedCellClass} text-gray-500 tabular-nums whitespace-nowrap`}
                            rowSpan={rowSpan}
                          >
                            {!hasNodeData ? (
                              <SkeletonBadge />
                            ) : (
                              formatCpu(poolCpu)
                            )}
                          </td>
                        )}
                        {!isSlurm && (
                          <td
                            className={`${sharedCellClass} text-gray-500 tabular-nums whitespace-nowrap`}
                            rowSpan={rowSpan}
                          >
                            {!hasNodeData ? (
                              <SkeletonBadge />
                            ) : (
                              formatMemory(poolMemory)
                            )}
                          </td>
                        )}
                      </>
                    );
                  };

                  const renderGpuCells = (typeEntry, pool) => {
                    if (!hasGpuData) {
                      return (
                        <>
                          <td className="p-3">
                            <SkeletonBadge />
                          </td>
                          <td className="p-3">
                            <SkeletonBadge />
                          </td>
                          <td className="p-3">
                            <SkeletonBadge />
                          </td>
                        </>
                      );
                    }
                    if (!typeEntry) {
                      const cpuCap = poolCpuByName.get(pool);
                      if (cpuCap) {
                        const cpuHasBounds =
                          Number.isFinite(cpuCap.cpu_min) &&
                          Number.isFinite(cpuCap.cpu_max);
                        const memoryTooltip =
                          Number.isFinite(cpuCap.memory_total_gb) &&
                          cpuCap.memory_total_gb > 0
                            ? `Memory: ${cpuCap.memory_free_gb.toLocaleString()} of ${cpuCap.memory_total_gb.toLocaleString()} GB free`
                            : undefined;
                        return (
                          <>
                            <td
                              className={`${sharedCellClass} text-gray-500 whitespace-nowrap`}
                            >
                              {pool.instanceType || '-'}
                            </td>
                            <td
                              className={`${sharedCellClass} text-gray-500 tabular-nums whitespace-nowrap`}
                              title={memoryTooltip}
                            >
                              <div
                                aria-label={`${cpuCap.cpu_free.toLocaleString()} of ${cpuCap.cpu_total.toLocaleString()} vCPU free`}
                              >
                                <span
                                  className={`font-semibold ${
                                    cpuCap.cpu_free > 0
                                      ? 'text-gray-600'
                                      : 'text-gray-500'
                                  }`}
                                >
                                  {cpuCap.cpu_free.toLocaleString()}
                                </span>
                                {' of '}
                                {cpuCap.cpu_total.toLocaleString()} vCPU free
                              </div>
                              {cpuHasBounds && (
                                <div className="text-[11px] text-gray-400">
                                  {cpuCap.cpu_min.toLocaleString()} min ·{' '}
                                  {cpuCap.cpu_max.toLocaleString()} max
                                </div>
                              )}
                            </td>
                            <td className={sharedCellClass}>
                              <CleanUtilizationBar
                                gpu={{
                                  gpu_total: cpuCap.cpu_total,
                                  gpu_free: cpuCap.cpu_free,
                                  gpu_not_ready: cpuCap.cpu_not_ready,
                                  gpu_max: cpuCap.cpu_max,
                                }}
                                unit="vCPU"
                                className={`w-full min-w-[140px] ${
                                  subRowCount > 1 ? 'mt-1' : ''
                                }`}
                              />
                            </td>
                          </>
                        );
                      }
                      return (
                        <>
                          <td
                            className={`${sharedCellClass} text-gray-500 whitespace-nowrap`}
                          >
                            {pool.instanceType || '-'}
                          </td>
                          <td className={sharedCellClass}>
                            {pool.autoscaling ? (
                              <NodeAutoscalingCapacity
                                autoscaling={pool.autoscaling}
                              />
                            ) : (
                              <span className="text-gray-400">Zero GPU</span>
                            )}
                          </td>
                          <td className={sharedCellClass}>
                            {pool.autoscaling ? (
                              <div className={subRowCount > 1 ? 'mt-1' : ''}>
                                <NodeAutoscalingBar
                                  autoscaling={pool.autoscaling}
                                />
                              </div>
                            ) : (
                              <span className="text-gray-400">-</span>
                            )}
                          </td>
                        </>
                      );
                    }
                    const requestable = Array.from(
                      typeEntry.requestableQtys
                    ).filter((qty) => qty !== undefined && qty !== null);
                    return (
                      <>
                        <td className={`${sharedCellClass} whitespace-nowrap`}>
                          <NonCapitalizedTooltip
                            content={
                              requestable.length > 0
                                ? `Requestable: ${requestable.join(', ')} / node`
                                : typeEntry.gpu_name
                            }
                            className="text-sm text-muted-foreground"
                          >
                            <span className="text-gray-500 cursor-default">
                              {typeEntry.gpu_name}
                            </span>
                          </NonCapitalizedTooltip>
                        </td>
                        <td
                          className={`${sharedCellClass} text-gray-500 tabular-nums whitespace-nowrap`}
                        >
                          <div>
                            <span
                              className={`font-semibold ${
                                typeEntry.gpu_free > 0
                                  ? 'text-gray-600'
                                  : 'text-gray-500'
                              }`}
                            >
                              {typeEntry.gpu_free.toLocaleString()}
                            </span>
                            {' of '}
                            {typeEntry.gpu_total.toLocaleString()} free
                          </div>
                          {Number.isFinite(typeEntry.gpu_min) &&
                            Number.isFinite(typeEntry.gpu_max) && (
                              <div className="text-[11px] text-gray-400">
                                {typeEntry.gpu_min.toLocaleString()} min ·{' '}
                                {typeEntry.gpu_max.toLocaleString()} max
                              </div>
                            )}
                        </td>
                        <td className={sharedCellClass}>
                          <CleanUtilizationBar
                            gpu={typeEntry}
                            className={`w-full min-w-[140px] ${
                              subRowCount > 1 ? 'mt-1' : ''
                            }`}
                          />
                        </td>
                      </>
                    );
                  };

                  return (
                    <React.Fragment key={context}>
                      <tr
                        className={
                          !hasGpuData && !isInitialLoad
                            ? 'infra-loading-row'
                            : ''
                        }
                      >
                        {/* Leading status-dot column: its own cell before the
                            name so a long name can't push the dot onto a second
                            line. Plugin-filled; empty (zero-width) otherwise. */}
                        <td
                          className="w-0 px-0 py-3 align-top"
                          rowSpan={subRowCount}
                        >
                          {/* h-5 matches the name link's line height so the dot
                              centers on the name; pl-3 gives the left inset,
                              empty:hidden drops it (and the gutter) entirely
                              when no plugin fills the slot. */}
                          <div className="flex h-5 items-center pl-3 empty:hidden">
                            <PluginSlot
                              name="infra.row.namePrefix"
                              context={{
                                id: rowId,
                                kind: rowKind,
                                status: statusByKey?.get(`${rowKind}:${rowId}`),
                              }}
                            />
                          </div>
                        </td>
                        <td className={sharedCellClass} rowSpan={subRowCount}>
                          <div className="flex items-center gap-2 flex-wrap">
                            <NonCapitalizedTooltip
                              content={displayName}
                              className="text-sm text-muted-foreground"
                            >
                              <span
                                className="text-blue-600 hover:underline cursor-pointer font-medium"
                                onClick={() => handleContextClick(context)}
                              >
                                {displayName.length > INFRA_NAME_TRUNCATE_LENGTH
                                  ? `${displayName.substring(0, Math.floor((INFRA_NAME_TRUNCATE_LENGTH - 3) / 2))}...${displayName.substring(displayName.length - Math.ceil((INFRA_NAME_TRUNCATE_LENGTH - 3) / 2))}`
                                  : displayName}
                              </span>
                            </NonCapitalizedTooltip>
                            {contextErrors[context] && !statusByKey && (
                              // Hidden when a plugin is contributing status data
                              // via the infra.row.namePrefix slot — the plugin's
                              // status dot + per-context detail page cover this
                              // information already.
                              <NonCapitalizedTooltip
                                content={`Context unreachable: ${contextErrors[context]}`}
                                className="text-sm text-muted-foreground"
                              >
                                <AlertTriangleIcon className="w-4 h-4 text-yellow-500 flex-shrink-0" />
                              </NonCapitalizedTooltip>
                            )}
                          </div>
                          {workspaces.length > 0 && (
                            <div className="text-sm text-gray-500 mt-1.5">
                              (workspaces: {workspaces.join(', ')})
                            </div>
                          )}
                          {hasNamedPools &&
                            hasNodeData &&
                            !isJobsDataLoading &&
                            (contextSummaryParts.length > 0 ||
                              unattributedIssues.length > 0) && (
                              <div className="text-xs text-gray-500 mt-1 tabular-nums">
                                {contextSummaryParts.length > 0 && (
                                  <div>{contextSummaryParts.join(' · ')}</div>
                                )}
                                {unattributedIssues.length > 0 && (
                                  <KubernetesCapacityIssue
                                    demand={{
                                      capacityIssues: unattributedIssues,
                                    }}
                                  />
                                )}
                              </div>
                            )}
                        </td>
                        {renderPoolIdentityCells(
                          poolRows[0].pool,
                          poolRows[0].poolRowCount
                        )}
                        {!isSSH &&
                          !isSlurm &&
                          (hasNamedPools ? (
                            renderPoolDemandCell(
                              poolRows[0].pool,
                              poolRows[0].poolRowCount
                            )
                          ) : (
                            <td
                              className={sharedCellClass}
                              rowSpan={subRowCount}
                            >
                              {!hasNodeData || isJobsDataLoading ? (
                                <SkeletonBadge />
                              ) : (
                                <KubernetesDemandSummary
                                  activeJobs={totalContextJobs}
                                  demand={demand}
                                />
                              )}
                            </td>
                          ))}
                        {renderPoolResourceCells(
                          poolRows[0].pool,
                          poolRows[0].poolRowCount
                        )}
                        {renderGpuCells(
                          poolRows[0].typeEntry,
                          poolRows[0].pool
                        )}
                        <td
                          className="w-0 p-0 whitespace-nowrap text-right align-top"
                          rowSpan={subRowCount}
                        >
                          <PluginSlot
                            name="infra.row.actions"
                            context={{ id: rowId, kind: rowKind }}
                          />
                        </td>
                      </tr>
                      {poolRows.slice(1).map((poolRow) => (
                        <tr
                          key={`${context}-${poolRow.pool.nodePool || 'all'}-${poolRow.typeEntry?.gpu_name || 'cpu'}-${poolRow.poolTypeIndex}`}
                        >
                          {poolRow.poolTypeIndex === 0 &&
                            renderPoolIdentityCells(
                              poolRow.pool,
                              poolRow.poolRowCount
                            )}
                          {hasNamedPools &&
                            poolRow.poolTypeIndex === 0 &&
                            renderPoolDemandCell(
                              poolRow.pool,
                              poolRow.poolRowCount
                            )}
                          {poolRow.poolTypeIndex === 0 &&
                            renderPoolResourceCells(
                              poolRow.pool,
                              poolRow.poolRowCount
                            )}
                          {renderGpuCells(poolRow.typeEntry, poolRow.pool)}
                        </tr>
                      ))}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile: one card per context (the table doesn't fit narrow screens) */}
          <div className="md:hidden space-y-3">
            {safeContexts.map((context) => {
              const {
                nodes,
                typeAgg,
                nodePools,
                contextStatsKey,
                stats,
                demand,
                hasGpuData,
                hasNodeData,
                aggregatedCpu,
                aggregatedMemory,
                displayName,
                rowId,
                rowKind,
                workspaces,
              } = deriveContextData(context);
              const mobileStats = [
                {
                  label: 'Clusters',
                  loading: isClusterDataLoading,
                  value: stats.clusters,
                },
                {
                  label: 'Jobs',
                  loading: isJobsDataLoading,
                  value: jobsData[contextStatsKey]?.jobs || 0,
                },
                ...(!isSSH && !isSlurm
                  ? [
                      {
                        label: 'Pending pods',
                        loading: !hasNodeData,
                        value: demand?.pendingPods || 0,
                      },
                      {
                        label: 'Queued nodes',
                        loading: !hasNodeData,
                        value: demand?.queuedNodes || 0,
                      },
                    ]
                  : []),
                { label: 'Nodes', loading: !hasNodeData, value: nodes.length },
                ...(!isSlurm
                  ? [
                      {
                        label: 'CPU',
                        loading: !hasNodeData,
                        value: formatCpu(aggregatedCpu),
                      },
                      {
                        label: 'Memory',
                        loading: !hasNodeData,
                        value: formatMemory(aggregatedMemory),
                      },
                    ]
                  : []),
              ];
              return (
                <div
                  key={context}
                  className="rounded-lg border border-gray-200 bg-card shadow-sm p-3"
                >
                  <div className="flex items-start justify-between gap-2 mb-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        {/* Status dot (plugin-filled), before the name to match
                            the desktop table's leading dot column. */}
                        <div className="flex h-5 items-center flex-shrink-0 empty:hidden">
                          <PluginSlot
                            name="infra.row.namePrefix"
                            context={{
                              id: rowId,
                              kind: rowKind,
                              status: statusByKey?.get(`${rowKind}:${rowId}`),
                            }}
                          />
                        </div>
                        <span
                          className="text-blue-600 hover:underline cursor-pointer font-medium truncate"
                          onClick={() => handleContextClick(context)}
                        >
                          {displayName}
                        </span>
                      </div>
                      {workspaces.length > 0 && (
                        <div className="text-sm text-gray-500 mt-1.5 truncate">
                          (workspaces: {workspaces.join(', ')})
                        </div>
                      )}
                    </div>
                    <PluginSlot
                      name="infra.row.actions"
                      context={{ id: rowId, kind: rowKind }}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-y-2 gap-x-3 mb-3">
                    {mobileStats.map((s) => (
                      <div key={s.label} className="flex flex-col gap-0.5">
                        <span className="text-[11px] uppercase tracking-wide text-gray-400">
                          {s.label}
                        </span>
                        {s.loading ? (
                          <SkeletonBadge />
                        ) : (
                          <span className="text-sm text-gray-500">
                            {s.value}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                  {!isSSH &&
                    !isSlurm &&
                    hasNodeData &&
                    nodePools.some((pool) => pool.nodePool) && (
                      <div className="border-t border-gray-100 pt-3 mb-3 space-y-2">
                        {nodePools.map((pool) => {
                          const mobileCpuCap =
                            pool.typeAgg.length === 0
                              ? summarizeCpuPoolCapacity(pool)
                              : null;
                          return (
                            <div
                              key={pool.nodePool || 'all'}
                              className="rounded border border-gray-100 px-2.5 py-2"
                            >
                              <div className="text-xs font-medium text-gray-700">
                                {pool.nodePool || 'Unassigned'}
                              </div>
                              <div className="text-[11px] text-gray-400">
                                {pool.label} · {pool.nodes.length}{' '}
                                {pool.nodes.length === 1 ? 'node' : 'nodes'}
                                {pool.autoscaling &&
                                  ` · ${pool.autoscaling.min_nodes} min · ${pool.autoscaling.max_nodes} max`}
                                {pool.instanceType && ` · ${pool.instanceType}`}{' '}
                                ·{' '}
                                {formatCpu(
                                  calculateAggregatedResource(
                                    pool.nodes,
                                    'cpu_count',
                                    true
                                  )
                                )}{' '}
                                CPU ·{' '}
                                {formatMemory(
                                  calculateAggregatedResource(
                                    pool.nodes,
                                    'memory_gb',
                                    true
                                  )
                                )}{' '}
                                ·{' '}
                                {pool.typeAgg.length > 0
                                  ? pool.typeAgg
                                      .map((gpu) => gpu.gpu_name)
                                      .join(', ')
                                  : mobileCpuCap
                                    ? `${mobileCpuCap.cpu_free.toLocaleString()} of ${mobileCpuCap.cpu_total.toLocaleString()} vCPU free`
                                    : 'Zero GPU'}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  {!isSSH && !isSlurm && hasNodeData && (
                    <KubernetesCapacityIssue demand={demand} />
                  )}
                  {hasGpuData && typeAgg.length > 0 && (
                    <div className="border-t border-gray-100 pt-3 space-y-2">
                      {typeAgg.map((t) => (
                        <div
                          key={t.gpu_name}
                          className="flex items-center gap-2"
                        >
                          <span className="text-xs font-medium text-gray-700 w-20 truncate shrink-0">
                            {t.gpu_name}
                          </span>
                          <CleanUtilizationBar
                            gpu={t}
                            className="flex-1 min-w-0"
                          />
                          <span className="text-xs text-gray-500 whitespace-nowrap shrink-0 w-14 text-right">
                            {t.gpu_free.toLocaleString()} free
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {!hasGpuData && (
                    <div className="border-t border-gray-100 pt-3">
                      <SkeletonBadge />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return null;
}

// Reusable component for context details
export function ContextDetails({
  contextName,
  gpusInContext,
  nodesInContext,
  jobs = [],
  isJobHistoryLoading = false,
  jobHistoryPage = 1,
  jobHistoryPageSize = 5,
  jobHistoryTotal = null,
  onJobHistoryPageChange = () => {},
  onJobHistoryPageSizeChange = () => {},
  gpuMetricsRefreshTrigger = 0,
  isSlurm = false,
}) {
  // Determine if this is an SSH context
  const isSSHContext = contextName.startsWith('ssh-');
  const displayTitle = isSSHContext ? 'Node Pool' : 'Context';

  // State for filtering controls
  const [availableHosts, setAvailableHosts] = useState([]);
  const [selectedHosts, setSelectedHosts] = useState('$__all');
  const [timeRange, setTimeRange] = useState({
    from: 'now-1h',
    to: 'now',
  });
  const [isLoadingHosts, setIsLoadingHosts] = useState(false);
  const [isGrafanaAvailable, setIsGrafanaAvailable] = useState(false);

  // Check Grafana availability on mount
  useEffect(() => {
    const checkGrafana = async () => {
      const available = await checkGrafanaAvailability();
      setIsGrafanaAvailable(available);
    };

    if (typeof window !== 'undefined') {
      checkGrafana();
    }
  }, []);

  // Function to fetch available hosts from Prometheus for the specific cluster
  const fetchAvailableHosts = useCallback(async () => {
    if (!isGrafanaAvailable) return;

    setIsLoadingHosts(true);
    try {
      const grafanaUrl = getGrafanaUrl();
      const clusterParam = contextName === 'in-cluster' ? '^$' : contextName;

      // Build query to get nodes for specific cluster
      const query =
        'query=' +
        encodeURIComponent(
          `group by (node) (DCGM_FI_DEV_GPU_TEMP{cluster=~"${clusterParam}"} or label_replace(amd_gpu_gfx_activity{cluster=~"${clusterParam}"}, "node", "$1", "hostname", "(.*)"))`
        );

      const endpoint = `/api/datasources/proxy/1/api/v1/query?${query}`;

      try {
        const response = await fetch(`${grafanaUrl}${endpoint}`, {
          method: 'GET',
          credentials: 'include',
          headers: {
            Accept: 'application/json',
          },
        });

        if (response.ok) {
          const data = await response.json();
          if (data.data && data.data.result && data.data.result.length > 0) {
            const nodes = data.data.result
              .map((result) => result.metric.node)
              .filter(Boolean)
              .sort();
            setAvailableHosts(nodes);
            console.log(
              `Successfully fetched hosts for cluster ${clusterParam || 'in-cluster'}:`,
              nodes
            );
          } else {
            console.log('No nodes found for this cluster');
            setAvailableHosts([]);
          }
        } else {
          console.log(
            `HTTP ${response.status} from ${endpoint}: ${response.statusText}`
          );
          setAvailableHosts([]);
        }
      } catch (error) {
        console.log(`Failed to fetch from ${endpoint}:`, error);
        setAvailableHosts([]);
      }
    } catch (error) {
      console.error('Error fetching available hosts:', error);
      setAvailableHosts([]);
    } finally {
      setIsLoadingHosts(false);
    }
  }, [isGrafanaAvailable, contextName]);

  // Fetch hosts when component mounts and Grafana is available
  useEffect(() => {
    if (isGrafanaAvailable && nodesInContext && nodesInContext.length > 0) {
      fetchAvailableHosts();
    }
  }, [nodesInContext, isGrafanaAvailable, fetchAvailableHosts]);

  // Function to build Grafana panel URL with filters
  const buildGrafanaUrlForContext = (panelId) => {
    const grafanaUrl = getGrafanaUrl();
    // When "All Nodes" is selected (.*), pass .* directly to match all nodes
    const hostParam = selectedHosts;

    // Cluster parameter logic for k8s contexts only
    // For in-cluster: regex to match only missing/empty cluster labels
    // For external clusters: exact cluster name
    const clusterParam = contextName === 'in-cluster' ? '^$' : contextName;

    return `${grafanaUrl}/d-solo/skypilot-dcgm-cluster-dashboard/skypilot-dcgm-kubernetes-cluster-dashboard?orgId=1&timezone=browser&var-datasource=prometheus&var-host=${encodeURIComponent(hostParam)}&var-gpu=$__all&var-cluster=${encodeURIComponent(clusterParam)}&refresh=5s&theme=light&from=${encodeURIComponent(timeRange.from)}&to=${encodeURIComponent(timeRange.to)}&panelId=${panelId}&__feature.dashboardSceneSolo`;
  };

  // Handle host selection change
  const handleHostChange = (event) => {
    setSelectedHosts(event.target.value);
  };

  // Handle time range preset change
  const handleTimeRangePreset = (preset) => {
    trackInfraAction('time_range_change', { range: preset });
    const presets = {
      '15m': { from: 'now-15m', to: 'now' },
      '1h': { from: 'now-1h', to: 'now' },
      '6h': { from: 'now-6h', to: 'now' },
      '24h': { from: 'now-24h', to: 'now' },
      '7d': { from: 'now-7d', to: 'now' },
    };
    setTimeRange(presets[preset]);
  };

  return (
    <div className="mb-4">
      {/* infra.contextDetail.headerActions used to render here, but the
          actions look right next to the page heading rather than above
          the panels. The slot is now rendered alongside the h1 in the
          GPUs component's return. */}
      <PluginSlot
        name="infra.contextDetail.statusPanel"
        context={{ contextName, isSlurm }}
      />
      <div className="rounded-lg border bg-card text-card-foreground shadow-sm h-full">
        <div className="p-5">
          <div className="flex items-center justify-between mb-4">
            <h4 className="text-lg font-semibold">Nodes</h4>
          </div>
          {gpusInContext.length > 0 && (
            <div className="mb-6">
              <h4 className="text-base font-semibold mb-3">Available GPUs</h4>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {gpusInContext.map((gpu) => {
                  return (
                    <div
                      key={gpu.gpu_name}
                      className="p-3 bg-gray-50 rounded-md border border-gray-200 shadow-sm"
                    >
                      <div className="flex justify-between items-center mb-1.5 flex-wrap">
                        <div className="font-medium text-gray-800 text-sm">
                          {canonicalizeGpuName(gpu.gpu_name)}
                          <span className="text-xs text-gray-500 ml-2">
                            (Requestable: {gpu.gpu_requestable_qty_per_node} /
                            node)
                          </span>
                        </div>
                        <span className="text-xs font-medium">
                          {(gpu.gpu_free ?? 0).toLocaleString()} of{' '}
                          {(gpu.gpu_total ?? 0).toLocaleString()} free
                        </span>
                      </div>
                      <div className="w-full">
                        <CleanUtilizationBar gpu={gpu} className="w-full" />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {(() => {
            if (isSlurm || isSSHContext) return null;
            const cpuPools = groupKubernetesNodePools(nodesInContext, [])
              .filter(isSchedulableCpuJobsPool)
              .map((pool) => ({
                pool,
                summary: summarizeCpuPoolCapacity(pool),
              }))
              .filter((entry) => entry.summary);
            if (cpuPools.length === 0) return null;
            return (
              <div className="mb-6">
                <h4 className="text-base font-semibold mb-3">
                  Available CPU Pools
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {cpuPools.map(({ pool, summary }) => {
                    const hasBounds =
                      Number.isFinite(summary.cpu_min) &&
                      Number.isFinite(summary.cpu_max);
                    return (
                      <div
                        key={pool.nodePool || 'cpu-pool'}
                        className="p-3 bg-gray-50 rounded-md border border-gray-200 shadow-sm"
                      >
                        <div className="flex justify-between items-baseline mb-1.5 flex-wrap gap-1">
                          <div className="font-medium text-gray-800 text-sm">
                            {pool.nodePool || 'CPU jobs pool'}
                            <span className="text-xs text-gray-500 ml-2">
                              ({pool.nodes.length}{' '}
                              {pool.nodes.length === 1 ? 'node' : 'nodes'})
                            </span>
                          </div>
                          <div className="text-right tabular-nums">
                            <div className="text-xs font-medium">
                              {summary.cpu_free.toLocaleString()} of{' '}
                              {summary.cpu_total.toLocaleString()} vCPU free
                            </div>
                            {hasBounds && (
                              <div className="text-[11px] text-gray-500">
                                {summary.cpu_min.toLocaleString()} min ·{' '}
                                {summary.cpu_max.toLocaleString()} max
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="w-full">
                          <CleanUtilizationBar
                            gpu={{
                              gpu_total: summary.cpu_total,
                              gpu_free: summary.cpu_free,
                              gpu_not_ready: summary.cpu_not_ready,
                              gpu_max: summary.cpu_max,
                            }}
                            unit="vCPU"
                            className="w-full"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {nodesInContext.length === 0 && (
            <div className="rounded-md border border-gray-200 shadow-sm">
              <EmptyState
                icon={<ServerIcon className="w-5 h-5" />}
                title="No nodes found"
                description="No nodes are available in this context"
              />
            </div>
          )}

          {nodesInContext.length > 0 && (
            <div className="overflow-x-auto rounded-md border border-gray-200 shadow-sm">
              <table className="min-w-full text-sm">
                <thead className="bg-gray-100">
                  <tr>
                    <th className="p-3 text-left font-medium text-gray-600">
                      Node
                    </th>
                    {!isSlurm && (
                      <>
                        <th className="p-3 text-left font-medium text-gray-600">
                          IP Address
                        </th>
                        <th className="p-3 text-left font-medium text-gray-600">
                          vCPU
                        </th>
                        <th className="p-3 text-left font-medium text-gray-600">
                          Memory (GB)
                        </th>
                      </>
                    )}
                    <th className="p-3 text-left font-medium text-gray-600">
                      GPU
                    </th>
                    <th className="p-3 text-left font-medium text-gray-600">
                      GPU Utilization
                    </th>
                    <th className="p-3 text-left font-medium text-gray-600">
                      Node Status
                    </th>
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-gray-200">
                  {nodesInContext.map((node, index) => {
                    // Format CPU display: "X of Y free" or just "Y" if free is unknown
                    let cpuDisplay = '-';
                    if (
                      node.cpu_count !== null &&
                      node.cpu_count !== undefined
                    ) {
                      const cpuTotal = formatCpu(node.cpu_count);
                      if (
                        node.cpu_free !== null &&
                        node.cpu_free !== undefined
                      ) {
                        const cpuFree = formatCpu(node.cpu_free);
                        cpuDisplay = `${cpuFree} of ${cpuTotal} free`;
                      } else {
                        cpuDisplay = cpuTotal;
                      }
                    }

                    // Format memory display: "X of Y free" or just "Y" if free is unknown
                    // (GB is in column header, so don't include it in values)
                    let memoryDisplay = '-';
                    if (
                      node.memory_gb !== null &&
                      node.memory_gb !== undefined
                    ) {
                      const memoryTotal = node.memory_gb.toFixed(1);
                      if (
                        node.memory_free_gb !== null &&
                        node.memory_free_gb !== undefined
                      ) {
                        const memoryFree = node.memory_free_gb.toFixed(1);
                        memoryDisplay = `${memoryFree} of ${memoryTotal} free`;
                      } else {
                        memoryDisplay = memoryTotal;
                      }
                    }

                    // Build utilization string
                    const utilizationStr = `${node.gpu_free} of ${node.gpu_total} free`;

                    // Build node status string
                    const statusInfo = [];

                    // Add not ready info
                    if (node.is_ready === false) {
                      statusInfo.push('NotReady');
                    }

                    // Add cordoned info
                    if (node.is_cordoned === true) {
                      statusInfo.push('Cordoned');
                    }

                    // Build taint info separately. Taints whose
                    // `tolerated` flag is set by the backend (i.e. matched
                    // by `kubernetes.pod_config.spec.tolerations`) do not
                    // count against node health on the Infra page — they're
                    // surfaced in the GPU Manager drawer instead.
                    const taints = node.taints || [];
                    const untoleratedTaints = taints.filter(
                      (t) => t && t.tolerated !== true
                    );
                    let taintInfo = null;
                    if (untoleratedTaints.length > 0) {
                      const taintsByEffect = {};
                      for (const taint of untoleratedTaints) {
                        const effect = taint.effect;
                        const key = taint.value
                          ? `${taint.key}=${taint.value}`
                          : taint.key;
                        if (!taintsByEffect[effect]) {
                          taintsByEffect[effect] = [];
                        }
                        taintsByEffect[effect].push(key);
                      }
                      const taintStrs = Object.entries(taintsByEffect).map(
                        ([effect, keys]) => `${effect}: ${keys.join(', ')}`
                      );
                      if (taintStrs.length > 0) {
                        taintInfo = taintStrs.join(', ');
                      }
                    }

                    const nodeStatusStr =
                      statusInfo.length > 0 ? statusInfo.join(', ') : 'Healthy';
                    const isNodeHealthy = statusInfo.length === 0;

                    return (
                      <tr
                        key={`${node.node_name}-${index}`}
                        className="hover:bg-gray-50"
                      >
                        <td className="p-3 whitespace-nowrap text-gray-700">
                          {node.node_name}
                        </td>
                        {!isSlurm && (
                          <>
                            <td className="p-3 whitespace-nowrap text-gray-700">
                              {node.ip_address || '-'}
                            </td>
                            <td className="p-3 whitespace-nowrap text-gray-700">
                              {cpuDisplay}
                            </td>
                            <td className="p-3 whitespace-nowrap text-gray-700">
                              {memoryDisplay}
                            </td>
                          </>
                        )}
                        <td className="p-3 whitespace-nowrap text-gray-700">
                          {canonicalizeGpuName(node.gpu_name)}
                        </td>
                        <td className="p-3 whitespace-nowrap text-gray-700">
                          {utilizationStr}
                        </td>
                        <td className="p-3 max-w-xs">
                          <div className="flex flex-col gap-1.5">
                            {nodeStatusStr && (
                              <span
                                className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium w-fit ${
                                  isNodeHealthy
                                    ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-600/20'
                                    : 'bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-600/20'
                                }`}
                              >
                                {nodeStatusStr}
                              </span>
                            )}
                            {taintInfo && (
                              <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium w-fit bg-gray-50 text-gray-700 ring-1 ring-inset ring-gray-600/20">
                                {taintInfo}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!isSlurm && (
            <NodeJobHistory
              contextName={contextName}
              nodes={nodesInContext}
              jobs={jobs}
              isLoading={isJobHistoryLoading}
              historyPage={jobHistoryPage}
              historyPageSize={jobHistoryPageSize}
              historyTotal={jobHistoryTotal}
              onHistoryPageChange={onJobHistoryPageChange}
              onHistoryPageSizeChange={onJobHistoryPageSizeChange}
            />
          )}

          {/* GPU Metrics Section - only show for k8s contexts, not SSH node pools or Slurm */}
          {isGrafanaAvailable &&
            gpusInContext &&
            gpusInContext.length > 0 &&
            !isSSHContext &&
            !isSlurm && (
              <>
                <h4 className="text-lg font-semibold mb-4 mt-6">GPU Metrics</h4>

                {/* Filtering Controls */}
                <div className="mb-4 p-4 bg-gray-50 rounded-md border border-gray-200">
                  <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center">
                    {/* Host Selection - only show if we have node info */}
                    {nodesInContext && nodesInContext.length > 0 && (
                      <div className="flex items-center gap-2">
                        <label
                          htmlFor="host-select"
                          className="text-sm font-medium text-gray-700 whitespace-nowrap"
                        >
                          Node:
                        </label>
                        <select
                          id="host-select"
                          value={selectedHosts}
                          onChange={handleHostChange}
                          disabled={isLoadingHosts}
                          className="px-3 py-1 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-sky-blue focus:border-transparent"
                        >
                          <option value="$__all">All Nodes</option>
                          {availableHosts.map((host) => (
                            <option key={host} value={host}>
                              {host}
                            </option>
                          ))}
                        </select>
                        {isLoadingHosts && (
                          <div className="ml-2">
                            <CircularProgress size={16} />
                          </div>
                        )}
                      </div>
                    )}

                    {/* Time Range Selection */}
                    <div className="flex items-center gap-2">
                      <label className="text-sm font-medium text-gray-700 whitespace-nowrap">
                        Time Range:
                      </label>
                      <div className="flex gap-1">
                        {[
                          { label: '15m', value: '15m' },
                          { label: '1h', value: '1h' },
                          { label: '6h', value: '6h' },
                          { label: '24h', value: '24h' },
                          { label: '7d', value: '7d' },
                        ].map((preset) => (
                          <button
                            key={preset.value}
                            onClick={() => handleTimeRangePreset(preset.value)}
                            className={`px-2 py-1 text-xs font-medium rounded border transition-colors ${
                              timeRange.from === `now-${preset.value}` &&
                              timeRange.to === 'now'
                                ? 'bg-sky-blue text-white border-sky-blue'
                                : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
                            }`}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Show current selection info */}
                  <div className="mt-2 text-xs text-gray-500">
                    {nodesInContext && nodesInContext.length > 0 ? (
                      <>
                        Showing:{' '}
                        {selectedHosts === '$__all'
                          ? 'All nodes'
                          : selectedHosts}{' '}
                        • Time: {timeRange.from} to {timeRange.to}
                        {availableHosts.length > 0 && (
                          <span>
                            {' '}
                            • {availableHosts.length} nodes available
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        Cluster:{' '}
                        {isSSHContext
                          ? contextName.replace(/^ssh-/, '')
                          : contextName}{' '}
                        • Time: {timeRange.from} to {timeRange.to} • Showing
                        metrics for all nodes in cluster
                      </>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                  {/* GPU Utilization */}
                  <div className="bg-white rounded-md border border-gray-200 shadow-sm">
                    <div className="p-2">
                      <iframe
                        src={buildGrafanaUrlForContext('6')}
                        width="100%"
                        height="400"
                        frameBorder="0"
                        title="GPU Utilization"
                        className="rounded"
                        key={`gpu-util-${selectedHosts}-${timeRange.from}-${timeRange.to}-${gpuMetricsRefreshTrigger || 0}`}
                      />
                    </div>
                  </div>

                  {/* GPU Memory */}
                  <div className="bg-white rounded-md border border-gray-200 shadow-sm">
                    <div className="p-2">
                      <iframe
                        src={buildGrafanaUrlForContext('18')}
                        width="100%"
                        height="400"
                        frameBorder="0"
                        title="GPU Memory"
                        className="rounded"
                        key={`gpu-memory-${selectedHosts}-${timeRange.from}-${timeRange.to}-${gpuMetricsRefreshTrigger || 0}`}
                      />
                    </div>
                  </div>

                  {/* GPU Power Consumption */}
                  <div className="bg-white rounded-md border border-gray-200 shadow-sm">
                    <div className="p-2">
                      <iframe
                        src={buildGrafanaUrlForContext('10')}
                        width="100%"
                        height="400"
                        frameBorder="0"
                        title="GPU Power Consumption"
                        className="rounded"
                        key={`gpu-power-${selectedHosts}-${timeRange.from}-${timeRange.to}-${gpuMetricsRefreshTrigger || 0}`}
                      />
                    </div>
                  </div>

                  {/* GPU Temperature */}
                  <div className="bg-white rounded-md border border-gray-200 shadow-sm">
                    <div className="p-2">
                      <iframe
                        src={buildGrafanaUrlForContext('12')}
                        width="100%"
                        height="400"
                        frameBorder="0"
                        title="GPU Temperature"
                        className="rounded"
                        key={`gpu-temp-${selectedHosts}-${timeRange.from}-${timeRange.to}-${gpuMetricsRefreshTrigger || 0}`}
                      />
                    </div>
                  </div>

                  {/* CPU Utilization */}
                  <div className="bg-white rounded-md border border-gray-200 shadow-sm">
                    <div className="p-2">
                      <iframe
                        src={buildGrafanaUrlForContext('22')}
                        width="100%"
                        height="400"
                        frameBorder="0"
                        title="CPU Utilization"
                        className="rounded"
                        key={`cpu-util-${selectedHosts}-${timeRange.from}-${timeRange.to}-${gpuMetricsRefreshTrigger || 0}`}
                      />
                    </div>
                  </div>

                  {/* Memory Utilization */}
                  <div className="bg-white rounded-md border border-gray-200 shadow-sm">
                    <div className="p-2">
                      <iframe
                        src={buildGrafanaUrlForContext('21')}
                        width="100%"
                        height="400"
                        frameBorder="0"
                        title="Memory Utilization"
                        className="rounded"
                        key={`memory-util-${selectedHosts}-${timeRange.from}-${timeRange.to}-${gpuMetricsRefreshTrigger || 0}`}
                      />
                    </div>
                  </div>
                </div>
              </>
            )}
        </div>
      </div>
    </div>
  );
}

// SSH Node Pool Details component
function SSHNodePoolDetails({
  poolName,
  gpusInContext,
  nodesInContext,
  jobs,
  isJobHistoryLoading,
  jobHistoryPage,
  jobHistoryPageSize,
  jobHistoryTotal,
  onJobHistoryPageChange,
  onJobHistoryPageSizeChange,
  handleDeploySSHPool,
  handleEditSSHPool,
  handleDeleteSSHPool,
  poolConfig,
}) {
  const [statusData, setStatusData] = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);

  // Confirmation dialog state
  const [confirmDialog, setConfirmDialog] = useState({
    isOpen: false,
    action: null, // 'deploy', 'repair', or 'delete'
    loading: false,
  });

  // Deployment streaming dialog state
  const [streamingDialog, setStreamingDialog] = useState({
    isOpen: false,
    logs: '',
    isStreaming: false,
    deploymentComplete: false,
    deploymentSuccess: false,
    requestId: null,
  });

  // Fetch status when component mounts
  useEffect(() => {
    const fetchStatus = async () => {
      try {
        setStatusLoading(true);
        const status = await getSSHNodePoolStatus(poolName);
        setStatusData(status);
      } catch (error) {
        console.error('Failed to fetch SSH Node Pool status:', error);
        setStatusData({
          pool_name: poolName,
          status: 'Error',
          reason: 'Failed to fetch status',
        });
      } finally {
        setStatusLoading(false);
      }
    };

    fetchStatus();
  }, [poolName]);

  const StatusBadge = ({ status, reason }) => {
    const isReady = status === 'Ready';
    const isNotReady = status === 'Not Ready';
    const bgColor = isReady ? 'bg-green-100' : 'bg-red-100';
    const textColor = isReady ? 'text-green-800' : 'text-red-800';

    // Show helpful hint for "Not Ready" status
    const displayReason = isNotReady
      ? 'Click Deploy to set up this node pool'
      : reason;

    return (
      <div className="flex items-center space-x-2">
        <span
          className={`px-2 py-0.5 rounded text-xs font-medium ${bgColor} ${textColor}`}
        >
          {status}
        </span>
        {!isReady && displayReason && (
          <span className="text-sm text-gray-600">({displayReason})</span>
        )}
      </div>
    );
  };

  // Clean up SSH deployment logs
  const cleanSSHDeploymentLogs = (logs) => {
    if (!logs) return '';

    return logs
      .split('\n')
      .map((line) => {
        // Remove ANSI escape codes
        line = line.replace(/\x1b\[[0-9;]*m/g, '');

        // Skip debug lines (starting with D)
        if (line.match(/^D \d{2}-\d{2} \d{2}:\d{2}:\d{2}/)) {
          return null;
        }

        // Clean up tree characters and extra formatting
        line = line.replace(/├──/g, '├─');
        line = line.replace(/└──/g, '└─');

        return line;
      })
      .filter((line) => line !== null && line.trim() !== '')
      .join('\n');
  };

  const handleEditClick = () => {
    console.log('Edit button clicked for pool:', poolName);
    console.log('Pool config:', poolConfig);
    console.log('handleEditSSHPool function:', handleEditSSHPool);
    if (handleEditSSHPool) {
      handleEditSSHPool(poolName, poolConfig);
    } else {
      console.error('handleEditSSHPool function not provided');
    }
  };

  // Determine button states based on status
  const getButtonStates = () => {
    if (!statusData) {
      return {
        deployDisabled: true,
      };
    }

    const status = statusData.status;

    if (status === 'Ready') {
      return {
        deployDisabled: true,
      };
    } else if (status === 'Error') {
      return {
        deployDisabled: true,
      };
    } else {
      // Not Ready or other status
      return {
        deployDisabled: false,
      };
    }
  };

  const { deployDisabled } = getButtonStates();

  const handleDeployClick = () => {
    setConfirmDialog({
      isOpen: true,
      action: 'deploy',
      loading: false,
    });
  };

  const handleDeleteClick = () => {
    setConfirmDialog({
      isOpen: true,
      action: 'delete',
      loading: false,
    });
  };

  const handleConfirmAction = async () => {
    setConfirmDialog({ ...confirmDialog, loading: true });

    try {
      if (confirmDialog.action === 'deploy') {
        // Hide confirmation dialog and show streaming dialog
        setConfirmDialog({ isOpen: false, action: null, loading: false });
        setStreamingDialog({
          isOpen: true,
          logs: '',
          isStreaming: true,
          deploymentComplete: false,
          deploymentSuccess: false,
          requestId: null,
        });

        try {
          const response = await handleDeploySSHPool(poolName);
          const requestId = response.request_id;

          setStreamingDialog((prev) => ({ ...prev, requestId }));

          // Create an AbortController for this streaming session
          const abortController = new AbortController();

          await streamSSHDeploymentLogs({
            requestId,
            signal: abortController.signal,
            onNewLog: (log) => {
              setStreamingDialog((prev) => ({
                ...prev,
                logs: prev.logs + log,
              }));
            },
          });

          // Deployment completed successfully
          setStreamingDialog((prev) => ({
            ...prev,
            isStreaming: false,
            deploymentComplete: true,
            deploymentSuccess: true,
          }));

          // Refresh status after successful deployment
          setTimeout(async () => {
            const fetchStatus = async () => {
              try {
                const status = await getSSHNodePoolStatus(poolName);
                setStatusData(status);
              } catch (error) {
                console.error(
                  'Failed to fetch SSH Node Pool status after deployment:',
                  error
                );
              }
            };
            fetchStatus();
          }, 1000);
        } catch (error) {
          console.error('Deployment failed:', error);
          setStreamingDialog((prev) => ({
            ...prev,
            isStreaming: false,
            deploymentComplete: true,
            deploymentSuccess: false,
            logs: prev.logs + `\nDeployment failed: ${error.message}`,
          }));
        }
      } else if (confirmDialog.action === 'delete') {
        // Hide confirmation dialog and show streaming dialog
        setConfirmDialog({ isOpen: false, action: null, loading: false });
        setStreamingDialog({
          isOpen: true,
          logs: '',
          isStreaming: true,
          deploymentComplete: false,
          deploymentSuccess: false,
          requestId: null,
        });

        try {
          // Step 1: Call sshDownNodePool to get request_id for streaming
          const downResponse = await sshDownNodePool(poolName);
          const requestId = downResponse.request_id;

          setStreamingDialog((prev) => ({ ...prev, requestId }));

          if (requestId) {
            // Stream the down operation logs
            await streamSSHOperationLogs({
              requestId,
              signal: null, // No abort signal for now
              onNewLog: (log) => {
                setStreamingDialog((prev) => ({
                  ...prev,
                  logs: prev.logs + log,
                }));
              },
              operationType: 'down',
            });
          }

          // Step 2: After streaming completes, call the parent's delete handler
          // which will handle the actual deletion and navigation
          await handleDeleteSSHPool(poolName);

          // Down operation completed successfully
          setStreamingDialog((prev) => ({
            ...prev,
            isStreaming: false,
            deploymentComplete: true,
            deploymentSuccess: true,
            logs:
              prev.logs + '\nSSH Node Pool teardown completed successfully.',
          }));
        } catch (error) {
          console.error('Down operation failed:', error);
          setStreamingDialog((prev) => ({
            ...prev,
            isStreaming: false,
            deploymentComplete: true,
            deploymentSuccess: false,
            logs: prev.logs + `\nTeardown failed: ${error.message}`,
          }));
        }
      }
    } catch (error) {
      console.error('Action failed:', error);
      setConfirmDialog({ ...confirmDialog, loading: false });
    }
  };

  const handleCancelAction = () => {
    setConfirmDialog({ isOpen: false, action: null, loading: false });
  };

  const handleCloseStreamingDialog = () => {
    setStreamingDialog({
      isOpen: false,
      logs: '',
      isStreaming: false,
      deploymentComplete: false,
      deploymentSuccess: false,
      requestId: null,
    });

    // Refresh status after deployment
    if (streamingDialog.deploymentComplete) {
      setTimeout(() => {
        const fetchStatus = async () => {
          try {
            const status = await getSSHNodePoolStatus(poolName);
            setStatusData(status);
          } catch (error) {
            console.error('Failed to refresh status:', error);
          }
        };
        fetchStatus();
      }, 1000);
    }
  };

  const getDialogContent = () => {
    if (confirmDialog.action === 'deploy') {
      return {
        title: 'Deploy SSH Node Pool',
        description: `Are you sure you want to deploy SSH Node Pool "${poolName}"?`,
        details: [
          '• Set up SkyPilot runtime on the configured SSH hosts',
          '• Install required components and dependencies',
          '• Make the node pool available for workloads',
          '',
          'This process may take a few minutes to complete.',
        ],
      };
    } else {
      return {
        title: 'Delete SSH Node Pool',
        description: `Are you sure you want to delete SSH Node Pool "${poolName}"?`,
        details: [
          '• Clean up any deployed resources',
          '• Remove the SSH Node Pool configuration',
        ],
      };
    }
  };

  const dialogContent = getDialogContent();

  return (
    <div>
      <PluginSlot name="infra.sshDetail.statusPanel" context={{ poolName }} />
      {/* SSH Node Pool Info Card */}
      <div className="mb-6">
        <div className="rounded-lg border bg-card text-card-foreground shadow-sm">
          <div className="flex items-center justify-between px-4 pt-4">
            <h3 className="text-lg font-semibold">SSH Node Pool Details</h3>
            <div className="flex items-center space-x-2">
              <button
                className={`px-3 py-1 text-sm border rounded flex items-center ${
                  deployDisabled
                    ? 'border-gray-300 bg-gray-100 text-gray-400 cursor-not-allowed'
                    : 'border-green-300 bg-green-50 text-green-700 hover:bg-green-100'
                }`}
                onClick={deployDisabled ? undefined : handleDeployClick}
                disabled={deployDisabled}
              >
                <PlayIcon className="w-4 h-4 mr-2" />
                Deploy
              </button>
              <button
                className="px-3 py-1 text-sm border border-gray-300 rounded hover:bg-gray-50 flex items-center text-red-600 hover:text-red-700"
                onClick={handleDeleteClick}
              >
                <TrashIcon className="w-4 h-4 mr-2" />
                Delete
              </button>
            </div>
          </div>
          <div className="p-4">
            <div className="grid grid-cols-2 gap-6">
              <div>
                <div className="text-gray-600 font-medium text-base">
                  Pool Name
                </div>
                <div className="text-base mt-1">{poolName}</div>
              </div>
              <div>
                <div className="text-gray-600 font-medium text-base">Nodes</div>
                <div className="text-base mt-1">
                  {nodesInContext ? nodesInContext.length : 0}
                </div>
              </div>
              <div>
                <div className="text-gray-600 font-medium text-base">
                  Status
                </div>
                <div className="text-base mt-1">
                  {statusLoading ? (
                    <div className="flex items-center">
                      <CircularProgress size={16} className="mr-2" />
                      <span className="text-gray-500">Loading...</span>
                    </div>
                  ) : statusData ? (
                    <StatusBadge
                      status={statusData.status}
                      reason={statusData.reason}
                    />
                  ) : (
                    <span className="text-gray-500">Unknown</span>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* GPU and Node Details */}
      <ContextDetails
        contextName={`ssh-${poolName}`}
        gpusInContext={gpusInContext}
        nodesInContext={nodesInContext}
        jobs={jobs}
        isJobHistoryLoading={isJobHistoryLoading}
        jobHistoryPage={jobHistoryPage}
        jobHistoryPageSize={jobHistoryPageSize}
        jobHistoryTotal={jobHistoryTotal}
        onJobHistoryPageChange={onJobHistoryPageChange}
        onJobHistoryPageSizeChange={onJobHistoryPageSizeChange}
      />

      {/* Confirmation Dialog */}
      <Dialog open={confirmDialog.isOpen} onOpenChange={handleCancelAction}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader className="">
            <DialogTitle className="">{dialogContent.title}</DialogTitle>
            <DialogDescription className="">
              {dialogContent.description}
            </DialogDescription>
          </DialogHeader>

          <div className="py-4">
            <div className="text-sm text-gray-600 space-y-1">
              <p className="font-medium mb-2">This will:</p>
              {dialogContent.details.map((detail, index) => (
                <p key={index} className={detail === '' ? 'pt-2' : ''}>
                  {detail}
                </p>
              ))}
            </div>
          </div>

          <DialogFooter className="">
            <Button
              variant="outline"
              onClick={handleCancelAction}
              disabled={confirmDialog.loading}
              className=""
            >
              Cancel
            </Button>
            <Button
              onClick={handleConfirmAction}
              disabled={confirmDialog.loading}
              className={
                confirmDialog.action === 'deploy'
                  ? 'bg-green-600 hover:bg-green-700 text-white'
                  : 'bg-red-600 hover:bg-red-700 text-white'
              }
            >
              {confirmDialog.loading ? (
                <>
                  <CircularProgress size={16} className="mr-2" />
                  {confirmDialog.action === 'deploy'
                    ? 'Deploying...'
                    : 'Deleting...'}
                </>
              ) : confirmDialog.action === 'deploy' ? (
                'Deploy'
              ) : (
                'Delete'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Deployment Streaming Dialog */}
      <Dialog
        open={streamingDialog.isOpen}
        onOpenChange={
          !streamingDialog.isStreaming ? handleCloseStreamingDialog : undefined
        }
      >
        <DialogContent className="sm:max-w-4xl max-h-[80vh]">
          <DialogHeader className="">
            <DialogTitle className="">
              Deploying SSH Node Pool: {poolName}
            </DialogTitle>
            <DialogDescription className="">
              {streamingDialog.isStreaming
                ? 'Deployment in progress. Do not close this dialog.'
                : streamingDialog.deploymentSuccess
                  ? 'Deployment completed successfully!'
                  : 'Deployment completed with errors.'}
            </DialogDescription>
          </DialogHeader>

          <div className="py-4">
            <div className="bg-black text-green-400 p-4 rounded-md font-mono text-sm max-h-96 overflow-y-auto">
              <pre className="whitespace-pre-wrap">
                {cleanSSHDeploymentLogs(streamingDialog.logs)}
              </pre>
              {streamingDialog.isStreaming && (
                <div className="flex items-center mt-2">
                  <CircularProgress size={16} className="mr-2 text-green-400" />
                  <span className="text-green-400">Streaming logs...</span>
                </div>
              )}
            </div>
          </div>

          <DialogFooter className="">
            <Button
              onClick={handleCloseStreamingDialog}
              disabled={streamingDialog.isStreaming}
              className={
                streamingDialog.deploymentSuccess
                  ? 'bg-green-600 hover:bg-green-700 text-white'
                  : streamingDialog.deploymentComplete &&
                      !streamingDialog.deploymentSuccess
                    ? 'bg-red-600 hover:bg-red-700 text-white'
                    : 'bg-gray-600 hover:bg-gray-700 text-white'
              }
            >
              {streamingDialog.isStreaming ? (
                <>
                  <CircularProgress size={16} className="mr-2" />
                  Deploying...
                </>
              ) : (
                'Close'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// SSH Node Pool Table component with status fetching
function SSHNodePoolTable({ pools, handleContextClick }) {
  const [poolStatuses, setPoolStatuses] = useState({});
  const [statusLoading, setStatusLoading] = useState({});

  // Fetch status for deployed pools
  useEffect(() => {
    const fetchStatuses = async () => {
      const deployedPools = pools.filter((pool) => pool.isDeployed);

      for (const pool of deployedPools) {
        setStatusLoading((prev) => ({ ...prev, [pool.name]: true }));

        try {
          const status = await getSSHNodePoolStatus(pool.name);
          setPoolStatuses((prev) => ({ ...prev, [pool.name]: status }));
        } catch (error) {
          console.error(`Failed to fetch status for pool ${pool.name}:`, error);
          setPoolStatuses((prev) => ({
            ...prev,
            [pool.name]: {
              status: 'Error',
              reason: 'Failed to fetch status',
            },
          }));
        } finally {
          setStatusLoading((prev) => ({ ...prev, [pool.name]: false }));
        }
      }
    };

    if (pools.length > 0) {
      fetchStatuses();
    }
  }, [pools]);

  const StatusDisplay = ({ pool }) => {
    if (!pool.isDeployed) {
      return (
        <span className="px-2 py-0.5 bg-gray-100 text-gray-500 rounded text-xs font-medium">
          Not Deployed
        </span>
      );
    }

    if (statusLoading[pool.name]) {
      return (
        <div className="flex items-center">
          <CircularProgress size={16} className="mr-2" />
          <span className="text-gray-500 text-xs">Loading...</span>
        </div>
      );
    }

    const status = poolStatuses[pool.name];
    if (!status) {
      return (
        <span className="px-2 py-0.5 bg-gray-100 text-gray-500 rounded text-xs font-medium">
          Unknown
        </span>
      );
    }

    const isReady = status.status === 'Ready';
    const bgColor = isReady ? 'bg-green-100' : 'bg-red-100';
    const textColor = isReady ? 'text-green-800' : 'text-red-800';

    return (
      <div className="flex items-center space-x-2">
        <span
          className={`px-2 py-0.5 rounded text-xs font-medium ${bgColor} ${textColor}`}
        >
          {status.status}
        </span>
        {!isReady && status.reason && (
          <span className="text-xs text-gray-600" title={status.reason}>
            (
            {status.reason.length > 30
              ? status.reason.substring(0, 30) + '...'
              : status.reason}
            )
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="overflow-x-auto rounded-md border border-gray-200 shadow-sm bg-white">
      <table className="min-w-full text-sm">
        <thead className="bg-gray-50">
          <tr>
            <th className="p-3 text-left font-medium text-gray-600">
              Pool Name
            </th>
            <th className="p-3 text-left font-medium text-gray-600">Status</th>
            <th className="p-3 text-left font-medium text-gray-600">
              Clusters
            </th>
            <th className="p-3 text-left font-medium text-gray-600">Jobs</th>
            <th className="p-3 text-left font-medium text-gray-600">Nodes</th>
            <th className="p-3 text-left font-medium text-gray-600">
              GPU Types
            </th>
            <th className="p-3 text-left font-medium text-gray-600">GPUs</th>
          </tr>
        </thead>
        <tbody className="bg-white divide-y divide-gray-200">
          {pools.map((pool) => {
            // Check if this pool has complete data loaded
            const hasCompleteData =
              pool.clusters !== undefined &&
              pool.jobs !== undefined &&
              pool.nodes !== undefined &&
              pool.gpuTypes !== undefined &&
              pool.totalGPUs !== undefined;

            return (
              <tr
                key={pool.name}
                className="hover:bg-gray-50 cursor-pointer"
                onClick={() => handleContextClick(`ssh-${pool.name}`)}
              >
                <td className="p-3 font-medium text-gray-700">
                  {pool.displayName}
                </td>
                <td className="p-3">
                  <StatusDisplay pool={pool} />
                </td>
                <td className="p-3">
                  {!hasCompleteData ? (
                    <div className="flex items-center justify-center">
                      <CircularProgress size={16} />
                    </div>
                  ) : pool.clusters > 0 ? (
                    <span className="px-2 py-0.5 bg-blue-100 text-blue-800 rounded text-xs font-medium">
                      {pool.clusters}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 bg-gray-100 text-gray-500 rounded text-xs font-medium">
                      0
                    </span>
                  )}
                </td>
                <td className="p-3">
                  {!hasCompleteData ? (
                    <div className="flex items-center justify-center">
                      <CircularProgress size={16} />
                    </div>
                  ) : pool.jobs > 0 ? (
                    <span className="px-2 py-0.5 bg-green-100 text-green-800 rounded text-xs font-medium">
                      {pool.jobs}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 bg-gray-100 text-gray-500 rounded text-xs font-medium">
                      0
                    </span>
                  )}
                </td>
                <td className="p-3">
                  {!hasCompleteData ? (
                    <div className="flex items-center justify-center">
                      <CircularProgress size={16} />
                    </div>
                  ) : (
                    pool.nodes
                  )}
                </td>
                <td className="p-3">
                  {!hasCompleteData ? (
                    <div className="flex items-center justify-center">
                      <CircularProgress size={16} />
                    </div>
                  ) : (
                    pool.gpuTypes
                  )}
                </td>
                <td className="p-3">
                  {!hasCompleteData ? (
                    <div className="flex items-center justify-center">
                      <CircularProgress size={16} />
                    </div>
                  ) : (
                    pool.totalGPUs
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// Infrastructure Hint component for when all infrastructure is disabled
function InfrastructureHint() {
  return (
    <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
      <div className="p-5">
        <div className="flex items-start">
          <div className="ml-3 flex-1">
            <h3 className="text-lg font-semibold text-gray-900 mb-2">
              No Infrastructure Enabled
            </h3>
            <p className="text-sm text-gray-600 mb-4">
              No cloud providers, Kubernetes contexts, SSH node pools, or Slurm
              clusters are currently enabled or configured.
            </p>
            <div className="space-y-2 mb-4">
              <p className="text-sm text-gray-600">
                To check enabled infrastructures, you can:
              </p>
              <ul className="list-disc list-inside text-sm text-gray-600 space-y-1 ml-2">
                <li>
                  Click <strong>&quot;Refresh&quot;</strong>.
                </li>
                <li>
                  Run{' '}
                  <code className="bg-gray-100 px-1.5 py-0.5 rounded">
                    sky check
                  </code>{' '}
                  in your CLI.
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const STOPPED_DIRECT_VM_STATUSES = new Set([
  'STOPPED',
  'SUSPENDED',
  'TERMINATED',
]);

const DIRECT_VM_TYPE_COLORS = {
  cpu: ['bg-green-600'],
  gpu: ['bg-yellow-500'],
  stopped: ['bg-gray-200', 'bg-gray-300', 'bg-slate-200', 'bg-stone-300'],
};

function directVMTypeColor(label, nodeType, isStopped) {
  const hash = Array.from(label).reduce(
    (total, character) => total + character.charCodeAt(0),
    0
  );
  const colors = isStopped
    ? DIRECT_VM_TYPE_COLORS.stopped
    : DIRECT_VM_TYPE_COLORS[nodeType];
  return colors[hash % colors.length];
}

function incrementCount(counts, key, amount = 1) {
  counts.set(key, (counts.get(key) || 0) + amount);
}

function sortedBreakdown(counts) {
  return Array.from(counts, ([label, count]) => ({ label, count })).sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label)
  );
}

export function summarizeDirectVMZones(instances) {
  const zones = new Map();

  instances.forEach((instance) => {
    const cloud = instance.cloud || 'Unknown cloud';
    const zone = instance.zone || 'Unknown zone';
    const zoneKey = `${cloud}:${zone}`;
    const summary = zones.get(zoneKey) || {
      key: zoneKey,
      cloud,
      zone,
      cpuNodes: 0,
      gpuNodes: 0,
      physicalGpus: 0,
      cpuTypes: new Map(),
      gpuTypes: new Map(),
    };
    const gpuCount = Number(instance.gpu_count) || 0;
    const machineType = instance.machine_type || 'Unknown machine';
    const owner = instance.owner || 'Unknown owner';
    const isStopped = STOPPED_DIRECT_VM_STATUSES.has(instance.status);
    const lifecycle = isStopped ? 'stopped' : 'running';

    if (gpuCount > 0) {
      summary.gpuNodes += 1;
      summary.physicalGpus += gpuCount;
      const gpuType = instance.gpu_type || 'Unknown GPU';
      const typeKey = `${gpuType}:${lifecycle}`;
      const typeSummary = summary.gpuTypes.get(typeKey) || {
        key: typeKey,
        label: gpuType,
        isStopped,
        nodeCount: 0,
        physicalGpus: 0,
        machines: new Map(),
        owners: new Map(),
      };
      typeSummary.nodeCount += 1;
      typeSummary.physicalGpus += gpuCount;
      incrementCount(typeSummary.machines, machineType);
      incrementCount(typeSummary.owners, owner);
      summary.gpuTypes.set(typeKey, typeSummary);
    } else {
      summary.cpuNodes += 1;
      const typeKey = `${machineType}:${lifecycle}`;
      const typeSummary = summary.cpuTypes.get(typeKey) || {
        key: typeKey,
        label: machineType,
        isStopped,
        nodeCount: 0,
        owners: new Map(),
      };
      typeSummary.nodeCount += 1;
      incrementCount(typeSummary.owners, owner);
      summary.cpuTypes.set(typeKey, typeSummary);
    }
    zones.set(zoneKey, summary);
  });

  return Array.from(zones.values())
    .map((summary) => ({
      ...summary,
      cpuTypes: Array.from(summary.cpuTypes.values())
        .map((type) => ({ ...type, owners: sortedBreakdown(type.owners) }))
        .sort(
          (a, b) =>
            Number(a.isStopped) - Number(b.isStopped) ||
            b.nodeCount - a.nodeCount ||
            a.label.localeCompare(b.label)
        ),
      gpuTypes: Array.from(summary.gpuTypes.values())
        .map((type) => ({
          ...type,
          machines: sortedBreakdown(type.machines),
          owners: sortedBreakdown(type.owners),
        }))
        .sort(
          (a, b) =>
            Number(a.isStopped) - Number(b.isStopped) ||
            b.nodeCount - a.nodeCount ||
            a.label.localeCompare(b.label)
        ),
    }))
    .sort(
      (a, b) => a.cloud.localeCompare(b.cloud) || a.zone.localeCompare(b.zone)
    );
}

function formatDirectVMBreakdown(items) {
  return items.map(({ label, count }) => `${label} (${count})`).join(', ');
}

function DirectVMCompositionBar({
  label,
  nodeType,
  segments,
  physicalGpus = null,
}) {
  const totalNodes = segments.reduce(
    (total, segment) => total + segment.nodeCount,
    0
  );
  if (totalNodes === 0) return null;

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[8rem_minmax(0,1fr)] sm:items-center">
      <div>
        <div className="text-sm font-medium text-gray-700">{label}</div>
        <div className="text-xs text-gray-500">
          {totalNodes} {totalNodes === 1 ? 'node' : 'nodes'}
          {physicalGpus !== null &&
            ` · ${physicalGpus} physical ${physicalGpus === 1 ? 'GPU' : 'GPUs'}`}
        </div>
      </div>
      <div className="flex h-8 overflow-hidden rounded-md border border-gray-200 bg-gray-100">
        {segments.map((segment) => {
          const machineBreakdown = segment.machines
            ? ` · Machines: ${formatDirectVMBreakdown(segment.machines)}`
            : '';
          const physicalGpuBreakdown = Number.isFinite(segment.physicalGpus)
            ? ` · ${segment.physicalGpus} physical ${segment.physicalGpus === 1 ? 'GPU' : 'GPUs'}`
            : '';
          const lifecycle = segment.isStopped ? 'Stopped' : 'Running';
          const details = `${lifecycle} ${segment.label}: ${segment.nodeCount} ${segment.nodeCount === 1 ? 'node' : 'nodes'}${physicalGpuBreakdown}${machineBreakdown} · Owners: ${formatDirectVMBreakdown(segment.owners)}`;
          return (
            <Tooltip
              key={segment.key}
              placement="top"
              content={
                <span className="block max-w-md rounded bg-gray-800 px-2 py-1 text-xs text-white">
                  {details}
                </span>
              }
            >
              <div
                className={`flex min-w-10 items-center justify-center border-r border-white/50 px-2 text-xs font-medium text-gray-800 last:border-r-0 ${directVMTypeColor(segment.label, nodeType, segment.isStopped)}`}
                style={{ flexBasis: 0, flexGrow: segment.nodeCount }}
                title={details}
                aria-label={details}
              >
                <span className="truncate">
                  {segment.label} · {segment.nodeCount}
                </span>
              </div>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

function DirectVMZoneSummary({ summary }) {
  const [isExpanded, setIsExpanded] = useState(true);
  const contentId = `direct-vm-zone-${summary.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

  return (
    <div className="rounded-md border border-gray-200 bg-gray-50/60">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-gray-50"
        aria-controls={contentId}
        aria-expanded={isExpanded}
        onClick={() => setIsExpanded((expanded) => !expanded)}
      >
        <span className="flex min-w-0 items-center gap-2">
          {isExpanded ? (
            <ChevronDownIcon className="h-4 w-4 shrink-0 text-gray-500" />
          ) : (
            <ChevronRightIcon className="h-4 w-4 shrink-0 text-gray-500" />
          )}
          <span className="truncate text-sm font-semibold text-gray-800">
            {summary.cloud} · {summary.zone}
          </span>
        </span>
        <span className="shrink-0 text-xs text-gray-500">
          {summary.cpuNodes} CPU nodes · {summary.gpuNodes} GPU nodes (
          {summary.physicalGpus} physical GPUs)
        </span>
      </button>
      {isExpanded && (
        <div id={contentId} className="space-y-3 border-t px-3 py-3">
          <DirectVMCompositionBar
            label="CPU nodes"
            nodeType="cpu"
            segments={summary.cpuTypes}
          />
          <DirectVMCompositionBar
            label="GPU nodes"
            nodeType="gpu"
            segments={summary.gpuTypes}
            physicalGpus={summary.physicalGpus}
          />
        </div>
      )}
    </div>
  );
}

export function DirectVMInfrastructure({ inventory, isLoading }) {
  const [showStopped, setShowStopped] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [visibleNodeTypes, setVisibleNodeTypes] = useState({
    cpu: false,
    gpu: true,
  });
  const instances = inventory?.instances || [];
  const visibleInstances = showStopped
    ? instances
    : instances.filter(
        (instance) => !STOPPED_DIRECT_VM_STATUSES.has(instance.status)
      );
  const gpuNodes = visibleInstances.filter(
    (instance) => (instance.gpu_count || 0) > 0
  ).length;
  const gpuCount = visibleInstances.reduce(
    (total, instance) => total + (instance.gpu_count || 0),
    0
  );
  const cpuNodes = visibleInstances.length - gpuNodes;
  const filteredInstances = visibleInstances.filter((instance) =>
    (instance.gpu_count || 0) > 0 ? visibleNodeTypes.gpu : visibleNodeTypes.cpu
  );
  const zoneSummaries = summarizeDirectVMZones(filteredInstances);
  const toggleNodeType = (nodeType) => {
    setVisibleNodeTypes((current) => {
      const next = { ...current, [nodeType]: !current[nodeType] };
      return next.cpu || next.gpu ? next : current;
    });
  };

  return (
    <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
      <div className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
          <div className="flex items-center">
            <h3 className="text-lg font-semibold">Personal VMs</h3>
            <span className="ml-2 px-2 py-0.5 bg-gray-100 text-gray-600 rounded-full text-xs font-medium">
              outside scheduler
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-sm text-gray-600">
              <input
                type="checkbox"
                checked={showStopped}
                onChange={(event) => setShowStopped(event.target.checked)}
              />
              Show stopped
            </label>
            <button
              type="button"
              className="flex items-center gap-1 text-sm font-medium text-gray-600 hover:text-gray-900"
              aria-expanded={showTable}
              aria-controls="direct-vm-table"
              onClick={() => setShowTable((visible) => !visible)}
            >
              {showTable ? (
                <ChevronDownIcon className="h-4 w-4" />
              ) : (
                <ChevronRightIcon className="h-4 w-4" />
              )}
              {showTable ? 'Hide all VMs' : 'Show all VMs'}
            </button>
          </div>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          Personal VMs created outside SkyPilot. They are inventory only and are
          not included in schedulable capacity.
        </p>
        {inventory?.errors?.map((error) => (
          <div
            key={error.project}
            className="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
          >
            {error.project}: {error.message || 'inventory unavailable'}
          </div>
        ))}
        {isLoading && instances.length === 0 ? (
          <div className="flex items-center py-2 text-sm text-gray-500">
            <CircularProgress size={16} className="mr-2" />
            Loading...
          </div>
        ) : visibleInstances.length === 0 ? (
          <p className="text-sm text-gray-500">
            {showStopped
              ? 'No personal VMs found.'
              : 'No running or transitional personal VMs found.'}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 mb-3 text-xs">
              <span className="font-medium text-gray-600">Show:</span>
              <button
                type="button"
                aria-pressed={visibleNodeTypes.cpu}
                onClick={() => toggleNodeType('cpu')}
                className={`rounded px-2 py-1 font-medium transition-opacity ${
                  visibleNodeTypes.cpu
                    ? 'bg-green-100 text-green-900 ring-1 ring-inset ring-green-300'
                    : 'bg-gray-100 text-gray-500 opacity-60 hover:opacity-100'
                }`}
              >
                {cpuNodes} CPU nodes
              </button>
              <button
                type="button"
                aria-pressed={visibleNodeTypes.gpu}
                onClick={() => toggleNodeType('gpu')}
                className={`rounded px-2 py-1 font-medium transition-opacity ${
                  visibleNodeTypes.gpu
                    ? 'bg-yellow-100 text-yellow-900 ring-1 ring-inset ring-yellow-300'
                    : 'bg-gray-100 text-gray-500 opacity-60 hover:opacity-100'
                }`}
              >
                {gpuNodes} GPU nodes ({gpuCount} physical GPUs)
              </button>
            </div>
            {filteredInstances.length === 0 ? (
              <p className="mb-3 text-sm text-gray-500">
                No personal VMs match the selected node types.
              </p>
            ) : (
              <div className="space-y-2 mb-3">
                {zoneSummaries.map((summary) => (
                  <DirectVMZoneSummary key={summary.key} summary={summary} />
                ))}
              </div>
            )}
            {showTable && filteredInstances.length > 0 && (
              <div
                id="direct-vm-table"
                className="overflow-x-auto rounded-md border shadow-sm bg-card"
              >
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      {[
                        'Name',
                        'Owner',
                        'State',
                        'Resources',
                        'Machine',
                        'Zone',
                        'Project',
                      ].map((heading) => (
                        <th
                          key={heading}
                          className="p-3 text-left font-medium text-gray-600"
                        >
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="bg-card divide-y divide-gray-200">
                    {filteredInstances.map((instance) => (
                      <tr
                        key={`${instance.cloud}:${instance.project}:${instance.name}`}
                        className="hover:bg-muted/50"
                      >
                        <td className="p-3 font-medium text-gray-700">
                          {instance.name || '—'}
                        </td>
                        <td className="p-3">{instance.owner || '—'}</td>
                        <td className="p-3">{instance.status || 'UNKNOWN'}</td>
                        <td className="p-3">
                          {(instance.gpu_count || 0) > 0
                            ? `${instance.gpu_count}× ${instance.gpu_type || 'GPU'}`
                            : 'CPU'}
                        </td>
                        <td className="p-3">{instance.machine_type || '—'}</td>
                        <td className="p-3">{instance.zone || '—'}</td>
                        <td className="p-3">{instance.project || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function GPUs() {
  // Plugin-contributed extra rows + status data.
  //
  // OSS does not know any plugin id; we discover providers by hook name.
  // Each provider's `useExtraInfraRows` hook is called inside its own
  // child component (`ProviderInfraRowsLoader`, defined below GPUs)
  // rather than directly in GPUs, so adding/removing data providers does
  // NOT change the count of hooks called per GPUs render — that would
  // be a Rules-of-Hooks violation.
  const allDataProviders = useAllDataProviders();
  const extraInfraProviders = React.useMemo(
    () => allDataProviders.filter((p) => p.hooks?.useExtraInfraRows),
    [allDataProviders]
  );
  const [extraInfraResultsById, setExtraInfraResultsById] = useState({});
  const recordExtraInfraResult = React.useCallback((id, result) => {
    setExtraInfraResultsById((prev) => {
      if (prev[id] === result) return prev;
      return { ...prev, [id]: result };
    });
  }, []);
  const hasInfraExtension = extraInfraProviders.length > 0;
  const extraInfraResults = React.useMemo(
    () => Object.values(extraInfraResultsById),
    [extraInfraResultsById]
  );
  const extraInfraRows = React.useMemo(
    () => extraInfraResults.flatMap((r) => r?.rows ?? []),
    [extraInfraResults]
  );
  const extraStatusByKey = React.useMemo(() => {
    const m = new Map();
    for (const r of extraInfraResults) {
      if (!r?.statusByKey) continue;
      for (const [k, v] of r.statusByKey) m.set(k, v);
    }
    return m;
  }, [extraInfraResults]);
  const pluginInfraLoading =
    hasInfraExtension &&
    (extraInfraResults.length < extraInfraProviders.length ||
      extraInfraResults.some((r) => r?.loading));
  const refreshExtraInfra = React.useCallback(
    () =>
      Promise.all(
        extraInfraResults.map((r) => r?.refresh?.(true)).filter(Boolean)
      ),
    [extraInfraResults]
  );

  // Separate loading states for different data sources
  const [kubeLoading, setKubeLoading] = useState(true);
  const [cloudLoading, setCloudLoading] = useState(true);
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const refreshDataRef = React.useRef(null);
  const isMobile = useMobile();
  const [kubeDataLoaded, setKubeDataLoaded] = useState(false);
  const [cloudDataLoaded, setCloudDataLoaded] = useState(false);
  const [directVMLoading, setDirectVMLoading] = useState(true);
  const router = useRouter();

  const [allKubeContextNames, setAllKubeContextNames] = useState([]);
  const [perContextGPUs, setPerContextGPUs] = useState([]);
  const [perNodeGPUs, setPerNodeGPUs] = useState([]);
  const [kubernetesDemandByContext, setKubernetesDemandByContext] = useState(
    {}
  );
  // Track which contexts have had their GPU/node data loaded (for progressive loading)
  const [loadedContexts, setLoadedContexts] = useState(new Set());
  const [allSlurmGPUs, setAllSlurmGPUs] = useState([]);
  const [perClusterSlurmGPUs, setPerClusterSlurmGPUs] = useState([]);
  const [perNodeSlurmGPUs, setPerNodeSlurmGPUs] = useState([]);
  const [cloudInfraData, setCloudInfraData] = useState([]);
  const [directVMInventory, setDirectVMInventory] = useState({
    configured: false,
    instances: [],
    errors: [],
  });
  const [totalClouds, setTotalClouds] = useState(0);
  // Separate cluster/job counts for Cloud panel (for progressive loading)
  const [cloudClusterCounts, setCloudClusterCounts] = useState({});
  const [cloudJobCounts, setCloudJobCounts] = useState({});
  const [contextStats, setContextStats] = useState({});
  const [contextWorkspaceMap, setContextWorkspaceMap] = useState({});
  const [contextErrors, setContextErrors] = useState({});

  // Workspace-aware infrastructure state
  const [workspaceInfrastructure, setWorkspaceInfrastructure] = useState({});
  const [selectedWorkspace, setSelectedWorkspace] = useState('all');
  const [availableWorkspaces, setAvailableWorkspaces] = useState([]);

  // SSH Node Pool state
  const [sshNodePools, setSshNodePools] = useState({});
  const [sshModalOpen, setSshModalOpen] = useState(false);
  const [editingPool, setEditingPool] = useState(null);
  const [sshLoading, setSshLoading] = useState(false);

  // Slurm loading state (separate from Kubernetes/SSH for parallel loading)
  const [slurmLoading, setSlurmLoading] = useState(true);
  const [slurmDataLoaded, setSlurmDataLoaded] = useState(false);

  const [sshAndKubeJobsDataLoading, setSshAndKubeJobsDataLoading] =
    useState(true);
  const [sshAndKubeJobsData, setSshAndKubeJobsData] = useState({});
  const [jobHistory, setJobHistory] = useState([]);
  const [jobHistoryLoading, setJobHistoryLoading] = useState(false);
  const [jobHistoryPage, setJobHistoryPage] = useState(1);
  const [jobHistoryPageSize, setJobHistoryPageSize] = useState(() =>
    getPersistedPageSize(
      NODE_JOB_HISTORY_PAGE_SIZE_STORAGE_KEY,
      NODE_JOB_HISTORY_PAGE_SIZE_OPTIONS,
      5
    )
  );
  const [jobHistoryTotal, setJobHistoryTotal] = useState(null);
  const jobHistoryPaginationModeRef = React.useRef(null);
  const jobHistoryRequestIdRef = React.useRef(0);
  const [clusterDataLoading, setClusterDataLoading] = useState(true);
  const [lastFetchedTime, setLastFetchedTime] = useState(null);

  // Counter incremented on refresh to force GPU metrics iframes to reload.
  // When this value changes, the iframe key changes, causing React to remount the iframe.
  const [gpuMetricsRefreshTrigger, setGpuMetricsRefreshTrigger] = useState(0);

  // Ref to track previous loading state for detecting when loading completes
  const wasLoadingRef = React.useRef(true);

  // State and refs for tracking ALL in-flight fetches (including background refresh)
  const [isFetching, setIsFetching] = useState(false);
  const pendingContextCountRef = React.useRef(0);
  const mainFetchDoneRef = React.useRef(false);

  // Selected context for subpage view
  const [selectedContext, setSelectedContext] = useState(null);

  const fetchJobHistoryData = React.useCallback(
    async (forceRefresh = false, showLoadingIndicator = true) => {
      if (!selectedContext) return;
      const requestId = ++jobHistoryRequestIdRef.current;
      try {
        if (showLoadingIndicator) setJobHistoryLoading(true);
        const infrastructureOptions =
          getNodeJobInfrastructureOptions(selectedContext);
        const currentOptions = {
          ...infrastructureOptions,
          skipFinished: true,
        };
        const historyOptions = {
          ...infrastructureOptions,
          finishedOnly: true,
          page: jobHistoryPage,
          limit: jobHistoryPageSize,
          sortBy: 'submitted_at',
          sortOrder: 'desc',
        };
        const fetchJobs = (options) =>
          forceRefresh
            ? getManagedJobs(options)
            : dashboardCache.get(getManagedJobs, [options]);
        const fetchLegacyHistory = async () => {
          const legacyData = await fetchJobs(LEGACY_JOB_HISTORY_OPTIONS);
          if (requestId !== jobHistoryRequestIdRef.current) return;
          setJobHistory(legacyData?.jobs || []);
          setJobHistoryTotal(null);
          jobHistoryPaginationModeRef.current = 'client';
        };
        if (jobHistoryPaginationModeRef.current === 'client') {
          await fetchLegacyHistory();
          return;
        }
        let currentData;
        let historyData;
        try {
          [currentData, historyData] = await Promise.all([
            fetchJobs(currentOptions),
            fetchJobs(historyOptions),
          ]);
        } catch (error) {
          // An updated API server can still be connected to an older jobs
          // controller or runner that does not support node-history filters.
          await fetchLegacyHistory();
          return;
        }

        if (requestId !== jobHistoryRequestIdRef.current) return;

        // API servers before v57 ignore the infrastructure/history filters.
        // Keep those deployments usable while limiting the unbounded fallback
        // to the compatibility path only.
        if (!historyData?.apiVersion || historyData.apiVersion < 57) {
          await fetchLegacyHistory();
        } else {
          setJobHistory([
            ...(currentData?.jobs || []),
            ...(historyData?.jobs || []),
          ]);
          setJobHistoryTotal(historyData?.total || 0);
          jobHistoryPaginationModeRef.current = 'server';
        }
      } catch (error) {
        if (requestId !== jobHistoryRequestIdRef.current) return;
        console.error('Error fetching node job history:', error);
        setJobHistory([]);
        setJobHistoryTotal(0);
      } finally {
        if (
          requestId === jobHistoryRequestIdRef.current &&
          showLoadingIndicator
        ) {
          setJobHistoryLoading(false);
        }
      }
    },
    [jobHistoryPage, jobHistoryPageSize, selectedContext]
  );

  const fetchData = React.useCallback(
    async (options = { showLoadingIndicators: true }) => {
      const { showLoadingIndicators = true, forceRefresh = false } = options;

      // Track fetch cycle for top-right spinner (works for both foreground and background refresh)
      setIsFetching(true);
      mainFetchDoneRef.current = false;

      if (showLoadingIndicators) {
        setKubeLoading(true);
        setCloudLoading(true);
        setDirectVMLoading(true);
        setSshLoading(true);
        setSlurmLoading(true);
        setSshAndKubeJobsDataLoading(true);
        setClusterDataLoading(true);
        // Note: Don't reset kubeDataLoaded/cloudDataLoaded here - that would cause
        // the entire panel to show a loading spinner. Instead, keep the table visible
        // and just show inline spinners on the counts via sshAndKubeJobsDataLoading/clusterDataLoading.
      }

      try {
        // Run sky check in parallel with data fetches (not blocking)
        // Sky check refreshes cloud credentials but shouldn't delay data display
        const skyCheckPromise = forceRefresh
          ? runSkyCheck().catch((error) => {
              console.error('Error during sky check refresh:', error);
            })
          : Promise.resolve();

        // Start job history in the background so it does not delay node and
        // capacity rendering. Current and historical jobs remain parallel
        // within fetchJobHistoryData.
        if (selectedContext) {
          void fetchJobHistoryData(forceRefresh, showLoadingIndicators);
        }

        // Fetch all primary page data in parallel (including sky check)
        // SSH Node Pools are fetched independently - they don't depend on Kubernetes data.
        // The SSH GPU info comes from getWorkspaceInfrastructure() which handles both K8s and SSH contexts.
        await Promise.all([
          skyCheckPromise,
          fetchKubernetesData(forceRefresh, showLoadingIndicators),
          fetchSSHNodePools(forceRefresh),
          fetchCloudData(forceRefresh),
          fetchDirectVMData(forceRefresh),
          fetchManagedJobsData(),
          fetchClusterStatsData(),
          fetchSlurmData(),
        ]);

        // Mark main fetch as done, check if we can set isFetching = false
        mainFetchDoneRef.current = true;
        if (pendingContextCountRef.current === 0) {
          setIsFetching(false); // No pending K8s contexts, all done
        }
        // If pendingContextCountRef > 0, isFetching stays true until contexts finish
      } catch (error) {
        console.error('Error in fetchData:', error);
        // On error, we should still mark data as loaded but with empty values
        setWorkspaceInfrastructure({});
        setAllKubeContextNames([]);
        setPerContextGPUs([]);
        setPerNodeGPUs([]);
        setKubernetesDemandByContext({});
        setContextStats({});
        setContextWorkspaceMap({});
        setContextErrors({});
        setAvailableWorkspaces([]);
        setKubeDataLoaded(true);
        setKubeLoading(false);
        setClusterDataLoading(false);
        setCloudInfraData([]);
        setTotalClouds(0);
        setCloudClusterCounts({});
        setCloudJobCounts({});
        setCloudDataLoaded(true);
        setDirectVMInventory({
          configured: true,
          instances: [],
          errors: [{ project: 'GCP', message: 'Inventory unavailable' }],
        });
        setDirectVMLoading(false);
        setSshNodePools({});
        setSshLoading(false);
        setSlurmLoading(false);
        setAllSlurmGPUs([]);
        setPerClusterSlurmGPUs([]);
        setPerNodeSlurmGPUs([]);
        setSshAndKubeJobsData({});
        setSshAndKubeJobsDataLoading(false);

        // On error, still mark main fetch as done
        mainFetchDoneRef.current = true;
        if (pendingContextCountRef.current === 0) {
          setIsFetching(false);
        }
      } finally {
        // Always clear loading states when showLoadingIndicators is true
        // This prevents infinite loading state
        if (showLoadingIndicators) {
          setKubeLoading(false);
          setCloudLoading(false);
          setDirectVMLoading(false);
          setSshLoading(false);
          setSlurmLoading(false);
          setSshAndKubeJobsDataLoading(false);
          setClusterDataLoading(false);
        }

        // Set isInitialLoad to false only after the first fetch cycle initiated with showLoadingIndicators:true
        if (isInitialLoad && showLoadingIndicators) {
          setIsInitialLoad(false);
        }
      }
    },
    [fetchJobHistoryData, isInitialLoad, selectedContext]
  );

  useEffect(() => {
    jobHistoryRequestIdRef.current += 1;
    setJobHistoryLoading(false);
    if (selectedContext) {
      setJobHistoryPage(1);
    } else {
      setJobHistory([]);
    }
    // Page changes are fetched by the separate effect below; resetting the
    // page here is only tied to navigation between infrastructure contexts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedContext]);

  useEffect(() => {
    if (selectedContext && jobHistoryPaginationModeRef.current !== 'client') {
      fetchJobHistoryData();
    }
  }, [fetchJobHistoryData, selectedContext]);

  const handleJobHistoryPageSizeChange = React.useCallback((event) => {
    const nextPageSize = Number(event.target.value);
    setJobHistoryPageSize(nextPageSize);
    persistPageSize(NODE_JOB_HISTORY_PAGE_SIZE_STORAGE_KEY, nextPageSize);
    setJobHistoryPage(1);
  }, []);

  const fetchKubernetesData = async (
    forceRefresh,
    showLoadingIndicators = true
  ) => {
    try {
      // Phase 1: Get context names quickly (without GPU data)
      // This allows UI to show contexts immediately while GPU data loads
      const contextsData = forceRefresh
        ? await getWorkspaceContexts()
        : await dashboardCache.get(getWorkspaceContexts);

      if (!contextsData) {
        setWorkspaceInfrastructure({});
        setAllKubeContextNames([]);
        setPerContextGPUs([]);
        setPerNodeGPUs([]);
        setKubernetesDemandByContext({});
        setContextWorkspaceMap({});
        setContextErrors({});
        setAvailableWorkspaces([]);
        setKubeDataLoaded(true);
        setKubeLoading(false);
        return;
      }

      const {
        workspaces: fetchedWorkspaceInfrastructure,
        allContextNames: fetchedAllKubeContextNames,
        contextWorkspaceMap: fetchedContextWorkspaceMap,
      } = contextsData;

      // Update UI immediately with context names (before GPU data loads)
      setWorkspaceInfrastructure(fetchedWorkspaceInfrastructure || {});
      setAllKubeContextNames(fetchedAllKubeContextNames || []);
      setContextWorkspaceMap(fetchedContextWorkspaceMap || {});

      // Extract available workspaces
      const workspaceNames = Object.keys(fetchedWorkspaceInfrastructure || {});
      setAvailableWorkspaces(workspaceNames.sort());

      // Mark contexts as loaded so UI can show them (GPU details will fill in progressively)
      setKubeDataLoaded(true);
      setKubeLoading(false);

      // Phase 2: Fetch GPU data for each context in parallel, updating UI as each completes
      const validContexts = (fetchedAllKubeContextNames || []).filter(
        (context) => context && typeof context === 'string'
      );

      if (validContexts.length === 0) {
        // No contexts to fetch GPU data for
        // Only clear data during initial/manual refresh, not interval refresh
        if (showLoadingIndicators) {
          setPerContextGPUs([]);
          setPerNodeGPUs([]);
          setKubernetesDemandByContext({});
          setContextErrors({});
          setLoadedContexts(new Set());
        }
        return;
      }

      // Reset loadedContexts to show spinners in info columns during refresh
      // But DON'T clear GPU data arrays - this keeps the GPU panel visible with existing data
      // while new data loads progressively
      if (showLoadingIndicators) {
        setLoadedContexts(new Set()); // Reset to show spinners
        setContextErrors({}); // Clear errors for fresh fetch
      }

      // Set pending count to track in-flight K8s context fetches (for top-right spinner)
      pendingContextCountRef.current = validContexts.length;

      // Fetch GPU data for all contexts in parallel, updating state as each completes
      // For manual refresh (forceRefresh), fetch fresh data directly
      // For interval refresh (!forceRefresh), use cache for quick response
      validContexts.forEach((context) => {
        const gpuDataPromise = forceRefresh
          ? getContextGPUData(context)
          : dashboardCache.get(getContextGPUData, [context]);
        gpuDataPromise
          .then((gpuData) => {
            // Mark this context as loaded (even if it has no GPUs)
            setLoadedContexts((prev) => new Set([...prev, context]));

            // Update perContextGPUs - merge in data for this context
            setPerContextGPUs((prev) => {
              // Remove any existing entries for this context, then add new ones
              const filtered = prev.filter((gpu) => gpu.context !== context);
              return [...filtered, ...gpuData.perContextGPUs];
            });

            // Update perNodeGPUs - merge in data for this context
            setPerNodeGPUs((prev) => {
              const filtered = prev.filter((node) => node.context !== context);
              return [...filtered, ...gpuData.perNodeGPUs];
            });

            setKubernetesDemandByContext((prev) => ({
              ...prev,
              [context]: gpuData.demand,
            }));

            // Update context errors if there was an error
            if (gpuData.error) {
              setContextErrors((prev) => ({
                ...prev,
                [context]: gpuData.error,
              }));
            }
          })
          .catch((error) => {
            // Mark context as loaded even on error to prevent infinite spinner
            setLoadedContexts((prev) => new Set([...prev, context]));
            setKubernetesDemandByContext((prev) => ({
              ...prev,
              [context]: null,
            }));
            setContextErrors((prev) => ({
              ...prev,
              [context]: error.message || 'Failed to load GPU data',
            }));
          })
          .finally(() => {
            // Decrement pending count and check if ALL fetches are complete
            pendingContextCountRef.current--;
            if (
              pendingContextCountRef.current === 0 &&
              mainFetchDoneRef.current
            ) {
              setIsFetching(false); // Everything done, stop spinner
            }
          });
      });
    } catch (error) {
      console.error('Error in fetchKubernetesData:', error);
      setWorkspaceInfrastructure({});
      setAllKubeContextNames([]);
      setPerContextGPUs([]);
      setPerNodeGPUs([]);
      setKubernetesDemandByContext({});
      setContextWorkspaceMap({});
      setContextErrors({});
      setAvailableWorkspaces([]);
      setKubeDataLoaded(true);
      setKubeLoading(false);
    }
  };

  const fetchManagedJobsData = async () => {
    try {
      // Always use cache - it's already invalidated if refreshing
      // Jobs data doesn't depend on sky check, so no need to bypass cache
      // Use shared cache key (no field filtering) - preloader uses same args
      const jobsData = await dashboardCache.get(getManagedJobs, [
        { allUsers: true, skipFinished: true },
      ]);
      const jobs = jobsData?.jobs || [];
      setSshAndKubeJobsData(await getContextJobs(jobs));

      // Also compute cloud job counts for the Cloud panel (progressive loading)
      const cloudCounts = {};
      jobs.forEach((job) => {
        if (job.cloud) {
          cloudCounts[job.cloud] = (cloudCounts[job.cloud] || 0) + 1;
        }
      });
      setCloudJobCounts(cloudCounts);

      setSshAndKubeJobsDataLoading(false);
    } catch (error) {
      console.error('Error in fetchManagedJobsData:', error);
      setSshAndKubeJobsData({});
      setCloudJobCounts({});
      setSshAndKubeJobsDataLoading(false);
    }
  };

  // Fetch cluster stats separately for fast loading (similar to jobs)
  const fetchClusterStatsData = async () => {
    try {
      // Get clusters from cache (fast - already cached)
      const clustersData = await dashboardCache.get(getClusters);
      const clusters = clustersData || [];
      // Compute cluster stats per context (fast - local computation)
      const clusterStats = await getContextClusters(clusters);
      setContextStats(clusterStats);

      // Also compute cloud cluster counts for the Cloud panel (progressive loading)
      const cloudCounts = {};
      clusters.forEach((cluster) => {
        if (cluster.cloud) {
          cloudCounts[cluster.cloud] = (cloudCounts[cluster.cloud] || 0) + 1;
        }
      });
      setCloudClusterCounts(cloudCounts);

      setClusterDataLoading(false);
    } catch (error) {
      console.error('Error in fetchClusterStatsData:', error);
      setContextStats({});
      setCloudClusterCounts({});
      setClusterDataLoading(false);
    }
  };

  // Fetch Slurm data separately for parallel loading with Kubernetes/SSH
  const fetchSlurmData = async () => {
    try {
      const slurmData = await dashboardCache.get(getSlurmInfrastructure);
      if (slurmData) {
        setAllSlurmGPUs(slurmData.allSlurmGPUs || []);
        setPerClusterSlurmGPUs(slurmData.perClusterSlurmGPUs || []);
        setPerNodeSlurmGPUs(slurmData.perNodeSlurmGPUs || []);
      }
      setSlurmDataLoaded(true);
      setSlurmLoading(false);
    } catch (error) {
      console.error('Error in fetchSlurmData:', error);
      setAllSlurmGPUs([]);
      setPerClusterSlurmGPUs([]);
      setPerNodeSlurmGPUs([]);
      setSlurmDataLoaded(true);
      setSlurmLoading(false);
    }
  };

  // Fetch enabled clouds list fast (without counts) for progressive loading
  // Counts come from cloudClusterCounts and cloudJobCounts (computed separately)
  const fetchCloudData = async (forceRefresh) => {
    try {
      // Use fast function that only gets enabled cloud names (no counts)
      const cloudData = forceRefresh
        ? await getEnabledCloudsList()
        : await dashboardCache.get(getEnabledCloudsList);

      // Set cloud data with defensive checks
      if (cloudData) {
        setCloudInfraData(cloudData.clouds || []);
        setTotalClouds(cloudData.totalClouds || 0);
        setCloudDataLoaded(true);
      } else if (cloudData === null) {
        // Data was explicitly null (not just missing)
        setCloudInfraData([]);
        setTotalClouds(0);
        setCloudDataLoaded(true);
      }
      // Clear loading state as soon as Cloud list is ready
      setCloudLoading(false);
    } catch (error) {
      console.error('Error in fetchCloudData:', error);
      setCloudInfraData([]);
      setTotalClouds(0);
      setCloudDataLoaded(true);
      setCloudLoading(false);
    }
  };

  const fetchDirectVMData = async (forceRefresh) => {
    try {
      const inventory = forceRefresh
        ? await getDirectVMInventory()
        : await dashboardCache.get(getDirectVMInventory);
      setDirectVMInventory(inventory);
    } catch (error) {
      console.error('Error in fetchDirectVMData:', error);
      setDirectVMInventory({
        configured: true,
        instances: [],
        errors: [
          {
            project: 'GCP',
            message: error.message || 'Inventory unavailable',
          },
        ],
      });
    } finally {
      setDirectVMLoading(false);
    }
  };

  // SSH Node Pool data fetching
  const fetchSSHNodePools = async (forceRefresh) => {
    try {
      const pools = forceRefresh
        ? await getSSHNodePools()
        : await dashboardCache.get(getSSHNodePools);
      setSshNodePools(pools);
      setSshLoading(false);
    } catch (error) {
      console.error('Failed to fetch SSH Node Pools:', error);
      setSshNodePools({});
      setSshLoading(false);
    }
  };

  // SSH Node Pool handlers
  const handleAddSSHPool = () => {
    setEditingPool(null);
    setSshModalOpen(true);
  };

  const handleEditSSHPool = (poolName, poolConfig) => {
    setEditingPool({ name: poolName, config: poolConfig });
    setSshModalOpen(true);
  };

  const handleDeleteSSHPool = async (poolName) => {
    try {
      // Just handle the actual deletion and navigation
      // The streaming is now handled in the SSHNodePoolDetails component
      await deleteSSHNodePool(poolName);
      await fetchSSHNodePools(); // Refresh the list

      // Clear selected context and navigate back to infra home page after successful deletion
      setSelectedContext(null);
      router.push('/infra');
    } catch (error) {
      console.error('Failed to delete SSH Node Pool:', error);
      // Let the error bubble up to be handled by the dialog
      throw error;
    }
  };

  const handleDeploySSHPool = async (poolName) => {
    try {
      await deploySSHNodePool(poolName);
    } catch (error) {
      console.error('Failed to deploy SSH Node Pool:', error);
      // Let the error bubble up to be handled by the dialog
      throw error;
    }
  };

  const handleSaveSSHPool = async (poolName, poolConfig) => {
    setSshLoading(true);
    try {
      const updatedPools = { ...sshNodePools };
      updatedPools[poolName] = poolConfig;

      await updateSSHNodePools(updatedPools);
      await fetchSSHNodePools(); // Refresh the list
      setSshModalOpen(false);
    } catch (error) {
      console.error('Failed to save SSH Node Pool:', error);
      alert('Failed to save SSH Node Pool. Please try again.');
    } finally {
      setSshLoading(false);
    }
  };

  // Effect for assigning fetchData to refreshDataRef, stable after isInitialLoad becomes false.
  useEffect(() => {
    refreshDataRef.current = fetchData;
  }, [fetchData]);

  // Effect for initial load.
  useEffect(() => {
    // This calls the fetchData version defined when isInitialLoad is true.
    // That fetchData will then set isInitialLoad to false within its finally block.
    const initializeData = async () => {
      // Trigger cache preloading for infra page and background preload other pages
      await cachePreloader.preloadForPage('infra');

      await fetchData({ showLoadingIndicators: true });
    };

    initializeData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Effect for interval refresh.
  useEffect(() => {
    let isCurrent = true;
    const interval = setInterval(() => {
      if (
        isCurrent &&
        refreshDataRef.current &&
        window.document.visibilityState === 'visible'
      ) {
        // Calls the latest fetchData from the ref, with showLoadingIndicators: false
        refreshDataRef.current({ showLoadingIndicators: false });
      }
    }, REFRESH_INTERVAL);

    return () => {
      isCurrent = false;
      clearInterval(interval);
    };
  }, []); // Remove REFRESH_INTERVAL as it's a constant

  // Reset states when component unmounts
  useEffect(() => {
    return () => {
      // Don't invalidate cache on unmount - this was causing premature cache invalidation
      // Cache should only be invalidated on manual refresh or TTL expiration
      // Reset loading states for fresh load next time
      setKubeDataLoaded(false);
      setCloudDataLoaded(false);
      setDirectVMLoading(false);
      setSshLoading(false);
      setSlurmLoading(false);
      setSlurmDataLoaded(false);
      setIsInitialLoad(true);
      setSshAndKubeJobsDataLoading(false);
      setJobHistory([]);
      setJobHistoryLoading(false);
      setClusterDataLoading(false);
    };
  }, []);

  // Memoized so the keyboard-shortcut and `skydashboard:infra:refresh`
  // listeners below close over a fresh refreshExtraInfra each render.
  // Without this, the listeners capture the first-render handleRefresh
  // (which closes over an empty extraInfraResults) and never see the
  // plugin-contributed results that resolve after first paint.
  const handleRefresh = React.useCallback(async () => {
    trackInfraAction('refresh');
    // Invalidate cache to ensure fresh data is fetched
    dashboardCache.invalidate(getClusters);
    dashboardCache.invalidateFunction(getManagedJobs);
    dashboardCache.invalidate(getWorkspaceContexts);
    dashboardCache.invalidate(getWorkspaceInfrastructure); // Keep for backwards compatibility
    dashboardCache.invalidate(getEnabledCloudsList);
    // `getWorkspaceContexts` reads `getEnabledCloudsBatch` internally
    // through the cache; without this invalidation, re-running
    // `getWorkspaceContexts` after Refresh sees a stale batch and
    // reports outdated context lists. invalidateFunction clears every
    // (workspaces, expand) variant in one call.
    dashboardCache.invalidateFunction(getEnabledCloudsBatch);
    dashboardCache.invalidate(getCloudInfrastructure, [false]); // Keep for backwards compatibility
    dashboardCache.invalidate(getDirectVMInventory);
    dashboardCache.invalidate(getSSHNodePools);
    dashboardCache.invalidate(getSlurmInfrastructure);

    // Increment GPU metrics refresh trigger to force iframe reload
    setGpuMetricsRefreshTrigger((prev) => prev + 1);

    // Run OSS data refresh and plugin extras refresh in parallel so the
    // status dots update as soon as the (much faster) plugin call returns
    // — without this, dots stay frozen on stale data until the slower
    // sky-check pass finishes.
    await Promise.all([
      refreshDataRef.current
        ? refreshDataRef.current({
            showLoadingIndicators: true,
            forceRefresh: true, // Force refresh to run sky check
          })
        : Promise.resolve(),
      refreshExtraInfra(),
    ]);
  }, [refreshExtraInfra]);

  // Effect for keyboard shortcut (Cmd+R / Ctrl+R) to force refresh
  useEffect(() => {
    const handleKeyDown = (event) => {
      // Check for Cmd+R (Mac) or Ctrl+R (Windows/Linux)
      if ((event.metaKey || event.ctrlKey) && event.key === 'r') {
        event.preventDefault(); // Prevent browser refresh
        handleRefresh(); // Trigger our force refresh
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleRefresh]);

  // Listen for plugin-emitted refresh requests, e.g. when a plugin's
  // "Add infra" / "Remove infra" flow finishes, so the host page picks up
  // the new state without the user having to click Refresh manually.
  useEffect(() => {
    const onRefreshEvent = () => handleRefresh();
    window.addEventListener('skydashboard:infra:refresh', onRefreshEvent);
    return () => {
      window.removeEventListener('skydashboard:infra:refresh', onRefreshEvent);
    };
  }, [handleRefresh]);

  // Group perContextGPUs by context (already flattened from the backend)
  const groupedPerContextGPUs = React.useMemo(() => {
    if (!perContextGPUs) return {};
    return perContextGPUs.reduce((acc, gpu) => {
      const { context } = gpu;
      if (!acc[context]) {
        acc[context] = [];
      }
      acc[context].push(gpu);
      return acc;
    }, {});
  }, [perContextGPUs]);

  // Filter contexts based on selected workspace
  const filterContextsByWorkspace = React.useCallback(
    (contexts) => {
      if (selectedWorkspace === 'all') {
        return contexts;
      }
      return contexts.filter((context) => {
        const workspaces = contextWorkspaceMap[context] || [];
        return workspaces.includes(selectedWorkspace);
      });
    },
    [selectedWorkspace, contextWorkspaceMap]
  );

  // Get enabled clouds for the selected workspace
  const workspaceEnabledClouds = React.useMemo(() => {
    // If Kubernetes data is still loading and workspaceInfrastructure is empty,
    // return null to indicate we should show all enabled clouds without filtering
    if (kubeLoading && Object.keys(workspaceInfrastructure).length === 0) {
      return null;
    }

    if (selectedWorkspace === 'all') {
      // Return all unique clouds across all workspaces
      const allCloudsSet = new Set();
      Object.values(workspaceInfrastructure).forEach((wsData) => {
        if (wsData.clouds && Array.isArray(wsData.clouds)) {
          wsData.clouds.forEach((cloud) => {
            // Extract base cloud name (e.g., 'aws' from 'aws', 'kubernetes' from 'kubernetes/context')
            const baseCloud = cloud.toLowerCase().split('/')[0];
            allCloudsSet.add(baseCloud);
          });
        }
      });
      return Array.from(allCloudsSet);
    } else {
      // Return clouds for the selected workspace only
      const wsData = workspaceInfrastructure[selectedWorkspace];
      if (!wsData || !wsData.clouds || !Array.isArray(wsData.clouds)) {
        return [];
      }
      const cloudsSet = new Set();
      wsData.clouds.forEach((cloud) => {
        const baseCloud = cloud.toLowerCase().split('/')[0];
        cloudsSet.add(baseCloud);
      });
      return Array.from(cloudsSet);
    }
  }, [selectedWorkspace, workspaceInfrastructure, kubeLoading]);

  // Filter cloud infrastructure data based on selected workspace, then merge
  // in any plugin-contributed cloud rows (e.g. misconfigured clouds that have
  // credentials registered but didn't show up in workspace-enabled clouds).
  const filteredCloudInfraData = React.useMemo(() => {
    const base = (() => {
      if (!cloudInfraData || cloudInfraData.length === 0) return [];
      if (workspaceEnabledClouds === null) return cloudInfraData;
      return cloudInfraData.filter((cloud) =>
        workspaceEnabledClouds.includes(cloud.name.toLowerCase())
      );
    })();
    // Merge plugin-contributed cloud rows by id (case-insensitive).
    const seen = new Set(base.map((c) => (c.id || c.name || '').toLowerCase()));
    const extras = extraInfraRows
      .filter((r) => r.kind === 'cloud')
      .filter((r) => !seen.has((r.id || '').toLowerCase()))
      .map((r) => ({
        id: r.id,
        name: r.name || r.id,
        clusters: 0,
        jobs: 0,
        // Storage-only infrastructure (object storage that cannot host
        // clusters or managed jobs). Such rows render a "—" in the Clusters
        // and Jobs columns instead of a misleading 0.
        storageOnly: r.storageOnly === true,
      }));
    return [...base, ...extras];
  }, [cloudInfraData, workspaceEnabledClouds, extraInfraRows]);

  // Calculate enabled clouds count for the selected workspace
  const filteredEnabledCloudsCount = React.useMemo(() => {
    return filteredCloudInfraData.length;
  }, [filteredCloudInfraData]);

  // Separate SSH contexts from Kubernetes contexts using allKubeContextNames
  const sshContexts = React.useMemo(() => {
    if (!allKubeContextNames || !Array.isArray(allKubeContextNames)) {
      return [];
    }
    const contexts = allKubeContextNames.filter((context) =>
      context.startsWith('ssh-')
    );
    return filterContextsByWorkspace(contexts);
  }, [allKubeContextNames, filterContextsByWorkspace]);

  const kubeContexts = React.useMemo(() => {
    if (!allKubeContextNames || !Array.isArray(allKubeContextNames)) {
      return [];
    }
    const contexts = allKubeContextNames.filter(
      (context) => !context.startsWith('ssh-')
    );
    return filterContextsByWorkspace(contexts);
  }, [allKubeContextNames, filterContextsByWorkspace]);

  const sshGPUs = React.useMemo(
    () => aggregateGPUsForContexts(perContextGPUs, sshContexts),
    [perContextGPUs, sshContexts]
  );

  const kubeGPUs = React.useMemo(
    () => aggregateGPUsForContexts(perContextGPUs, kubeContexts),
    [perContextGPUs, kubeContexts]
  );

  // Extract Slurm cluster names from perClusterSlurmGPUs
  const slurmClusters = React.useMemo(() => {
    if (!perClusterSlurmGPUs || !Array.isArray(perClusterSlurmGPUs)) {
      return [];
    }
    const clusters = [
      ...new Set(perClusterSlurmGPUs.map((gpu) => gpu.cluster)),
    ];
    return clusters.sort();
  }, [perClusterSlurmGPUs]);

  // Group perClusterSlurmGPUs by cluster
  const groupedPerClusterSlurmGPUs = React.useMemo(() => {
    if (!perClusterSlurmGPUs) return {};
    return perClusterSlurmGPUs.reduce((acc, gpu) => {
      const { cluster } = gpu;
      if (!acc[cluster]) {
        acc[cluster] = [];
      }
      acc[cluster].push(gpu);
      return acc;
    }, {});
  }, [perClusterSlurmGPUs]);

  // Group perNodeSlurmGPUs by cluster
  const groupedPerNodeSlurmGPUs = React.useMemo(() => {
    if (!perNodeSlurmGPUs) return {};
    return perNodeSlurmGPUs.reduce((acc, node) => {
      const { cluster } = node;
      if (!acc[cluster]) {
        acc[cluster] = [];
      }
      acc[cluster].push(node);
      return acc;
    }, {});
  }, [perNodeSlurmGPUs]);

  // Group perNodeGPUs by context
  const groupedPerNodeGPUs = React.useMemo(() => {
    if (!perNodeGPUs) return {};
    return perNodeGPUs.reduce((acc, node) => {
      const { context } = node;
      if (!acc[context]) {
        acc[context] = [];
      }
      acc[context].push(node);
      return acc;
    }, {});
  }, [perNodeGPUs]);

  // Check if all infrastructure is disabled
  const allInfrastructureDisabled = (() => {
    // Ensure all data has been loaded
    if (
      !cloudDataLoaded ||
      !kubeDataLoaded ||
      !slurmDataLoaded ||
      kubeLoading ||
      cloudLoading ||
      directVMLoading ||
      slurmLoading ||
      pluginInfraLoading
    ) {
      return false; // Still loading, don't show hint
    }

    // Check all infrastructure types
    const noCloud = filteredEnabledCloudsCount === 0;
    const noSSH = sshContexts.length === 0;
    const noKubernetes = kubeContexts.length === 0;
    const noSlurm = slurmClusters.length === 0;
    const noDirectVMs = !directVMInventory.configured;

    return noCloud && noSSH && noKubernetes && noSlurm && noDirectVMs;
  })();

  // Check URL on component mount to set initial context
  useEffect(() => {
    if (router.isReady && router.query.context) {
      // The dynamic route is a catch-all (`[...context].js`), so the
      // segments come back as an array — rejoin them so context names
      // containing slashes (e.g. EKS ARNs) survive a page refresh.
      const contextParam = Array.isArray(router.query.context)
        ? router.query.context.join('/')
        : router.query.context;
      setSelectedContext(decodeURIComponent(contextParam));
    }
  }, [router.isReady, router.query.context]);

  // Handler for clicking on a context
  const handleContextClick = (context) => {
    trackInfraAction('view_context');
    // Don't setSelectedContext here — let the URL effect on the
    // destination page set it. Setting it locally causes the source
    // /infra page to render the context-detail view briefly (firing
    // its data fetches and mounting any plugin slots) right before
    // router.push unmounts it, which doubles every fetch on
    // navigation and delays the user-visible status by the time the
    // destination's mount fights for connection slots against OSS's
    // own enabled_clouds calls.
    const targetPath = `/infra/${encodeURIComponent(context)}`;
    if (router.asPath !== targetPath) {
      router.push(targetPath);
    }
  };

  // Handler to go back to main view
  const handleBackClick = () => {
    setSelectedContext(null);
    // Use push instead of replace for proper browser history
    // Only navigate if we're not already on the infra page
    if (router.asPath !== '/infra') {
      router.push('/infra');
    }
  };

  // Render context details
  const renderContextDetails = (contextName) => {
    // Check if this is a Slurm cluster
    const isSlurmCluster = slurmClusters.includes(contextName);

    // Get the appropriate GPU and node data based on context type
    const gpusInContext = isSlurmCluster
      ? groupedPerClusterSlurmGPUs[contextName] || []
      : groupedPerContextGPUs[contextName] || [];
    const nodesInContext = isSlurmCluster
      ? groupedPerNodeSlurmGPUs[contextName] || []
      : groupedPerNodeGPUs[contextName] || [];

    // Check if this is an SSH context
    const isSSHContext = contextName.startsWith('ssh-');

    if (isSSHContext) {
      // Extract pool name from context (remove 'ssh-' prefix)
      const poolName = contextName.replace(/^ssh-/, '');
      return (
        <SSHNodePoolDetails
          poolName={poolName}
          gpusInContext={gpusInContext}
          nodesInContext={nodesInContext}
          jobs={jobHistory}
          isJobHistoryLoading={jobHistoryLoading}
          jobHistoryPage={jobHistoryPage}
          jobHistoryPageSize={jobHistoryPageSize}
          jobHistoryTotal={jobHistoryTotal}
          onJobHistoryPageChange={setJobHistoryPage}
          onJobHistoryPageSizeChange={handleJobHistoryPageSizeChange}
          handleDeploySSHPool={handleDeploySSHPool}
          handleEditSSHPool={handleEditSSHPool}
          handleDeleteSSHPool={handleDeleteSSHPool}
          poolConfig={sshNodePools[poolName]}
        />
      );
    }

    // For Kubernetes and Slurm contexts, show the regular context details
    return (
      <ContextDetails
        contextName={contextName}
        gpusInContext={gpusInContext}
        nodesInContext={nodesInContext}
        jobs={jobHistory}
        isJobHistoryLoading={jobHistoryLoading}
        jobHistoryPage={jobHistoryPage}
        jobHistoryPageSize={jobHistoryPageSize}
        jobHistoryTotal={jobHistoryTotal}
        onJobHistoryPageChange={setJobHistoryPage}
        onJobHistoryPageSizeChange={handleJobHistoryPageSizeChange}
        gpuMetricsRefreshTrigger={gpuMetricsRefreshTrigger}
        isSlurm={isSlurmCluster}
      />
    );
  };

  // Cloud rows are only styled as clickable links when a plugin is wrapping
  // them with the infra.cloudRow.link slot — pure OSS has no per-cloud
  // detail page, so making them look clickable would be misleading.
  const cloudRowIsClickable =
    usePluginComponents('infra.cloudRow.link').length > 0;

  const renderCloudInfrastructure = () => {
    // Show panel-level loading spinner only during initial load when no cloud data at all
    // On subsequent loads, show the table structure with cell-level spinners instead
    if (
      isInitialLoad &&
      cloudLoading &&
      (!cloudInfraData || cloudInfraData.length === 0)
    ) {
      return (
        <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
          <div className="p-5">
            <h3 className="text-lg font-semibold mb-4">Cloud</h3>
            <div className="flex items-center justify-center py-6">
              <CircularProgress size={24} className="mr-3" />
              <span className="text-gray-500">Loading Cloud...</span>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="rounded-lg border bg-card text-card-foreground shadow-sm mb-6">
        <div className="p-5">
          <div className="flex items-center mb-4">
            <h3 className="text-lg font-semibold">Cloud</h3>
            <span className="ml-2 px-2 py-0.5 bg-blue-100 text-blue-800 rounded-full text-xs font-medium">
              {filteredEnabledCloudsCount} of {totalClouds} enabled
            </span>
          </div>
          {!filteredCloudInfraData || filteredCloudInfraData.length === 0 ? (
            (cloudLoading && !cloudDataLoaded) ||
            (hasInfraExtension && pluginInfraLoading) ? (
              // Don't show "No enabled clouds" while we're still waiting on
              // either OSS's cloud fetch or a plugin-contributed data feed —
              // either could still surface clouds before the table renders.
              <div className="flex items-center py-2 text-sm text-gray-500">
                <CircularProgress size={16} className="mr-2" />
                Loading...
              </div>
            ) : (
              <p className="text-sm text-gray-500">
                {selectedWorkspace === 'all'
                  ? 'No enabled clouds available.'
                  : `No enabled clouds for workspace "${selectedWorkspace}".`}
              </p>
            )
          ) : (
            <div
              className={`overflow-x-auto rounded-md border shadow-sm bg-card ${
                !isInitialLoad &&
                (clusterDataLoading || sshAndKubeJobsDataLoading)
                  ? 'infra-table-refreshing'
                  : ''
              }`}
            >
              <table className="min-w-full text-sm">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="p-3 text-left font-medium text-gray-600 w-32">
                      Cloud
                    </th>
                    <th className="p-3 text-left font-medium text-gray-600 w-24">
                      Clusters
                    </th>
                    <th className="p-3 text-left font-medium text-gray-600 w-24">
                      Jobs
                    </th>
                    <th className="p-3 text-right font-medium text-gray-600 w-12" />
                  </tr>
                </thead>
                <tbody className="bg-card divide-y divide-gray-200">
                  {filteredCloudInfraData.map((cloud) => {
                    // Use separate loading states for progressive loading
                    // Clusters and jobs load independently (clusters often ready first)
                    const clusterCount =
                      cloudClusterCounts[cloud.name] ?? cloud.clusters;
                    const jobCount = cloudJobCounts[cloud.name] ?? cloud.jobs;
                    const cloudId = (
                      cloud.id ||
                      cloud.name ||
                      ''
                    ).toLowerCase();

                    const rowInner = (
                      <>
                        <td className="p-3">
                          <div className="flex items-center gap-1.5">
                            <PluginSlot
                              name="infra.row.namePrefix"
                              context={{
                                id: cloudId,
                                kind: 'cloud',
                                status: extraStatusByKey?.get(
                                  `cloud:${cloudId}`
                                ),
                              }}
                            />
                            <span
                              className={
                                cloudRowIsClickable
                                  ? 'text-blue-600 hover:underline cursor-pointer font-medium'
                                  : 'font-medium text-gray-700'
                              }
                            >
                              {cloud.name}
                            </span>
                          </div>
                        </td>
                        <td className="p-3">
                          {cloud.storageOnly ? (
                            <NonCapitalizedTooltip content="Storage-only infrastructure does not run clusters">
                              <span className="px-1.5 py-0.5 text-gray-400 text-xs font-medium cursor-help">
                                —
                              </span>
                            </NonCapitalizedTooltip>
                          ) : clusterDataLoading ? (
                            <SkeletonBadge />
                          ) : (
                            <span className="px-2 py-0.5 bg-gray-100 text-gray-500 rounded text-xs font-medium">
                              {clusterCount ?? 0}
                            </span>
                          )}
                        </td>
                        <td className="p-3">
                          {cloud.storageOnly ? (
                            <NonCapitalizedTooltip content="Storage-only infrastructure does not run managed jobs">
                              <span className="px-1.5 py-0.5 text-gray-400 text-xs font-medium cursor-help">
                                —
                              </span>
                            </NonCapitalizedTooltip>
                          ) : sshAndKubeJobsDataLoading ? (
                            <SkeletonBadge />
                          ) : (
                            <span className="px-2 py-0.5 bg-gray-100 text-gray-500 rounded text-xs font-medium">
                              {jobCount ?? 0}
                            </span>
                          )}
                        </td>
                        <td className="p-3 text-right">
                          <PluginSlot
                            name="infra.row.actions"
                            context={{ id: cloudId, kind: 'cloud' }}
                          />
                        </td>
                      </>
                    );

                    // PluginWrapperSlot renders `children` when no plugin is
                    // registered, so we don't need an explicit fallback.
                    return (
                      <PluginWrapperSlot
                        key={cloud.name}
                        name="infra.cloudRow.link"
                        context={{ id: cloudId }}
                      >
                        <tr className="hover:bg-muted/50">{rowInner}</tr>
                      </PluginWrapperSlot>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderDirectVMInfrastructure = () => (
    <DirectVMInfrastructure
      inventory={directVMInventory}
      isLoading={directVMLoading}
    />
  );

  const renderSSHNodePoolInfrastructure = () => {
    return (
      <InfrastructureSection
        title="SSH Node Pool"
        isLoading={kubeLoading}
        isDataLoaded={kubeDataLoaded}
        contexts={sshContexts}
        gpus={sshGPUs}
        groupedPerContextGPUs={groupedPerContextGPUs}
        groupedPerNodeGPUs={groupedPerNodeGPUs}
        handleContextClick={handleContextClick}
        contextStats={contextStats}
        jobsData={sshAndKubeJobsData}
        isJobsDataLoading={sshAndKubeJobsDataLoading}
        isClusterDataLoading={clusterDataLoading}
        isSSH={true}
        contextWorkspaceMap={contextWorkspaceMap}
        contextErrors={contextErrors}
        gpuMetricsRefreshTrigger={gpuMetricsRefreshTrigger}
        loadedContexts={loadedContexts}
        isInitialLoad={isInitialLoad}
        statusByKey={extraStatusByKey}
        actionButton={
          // TODO: Add back when SSH Node Pool add operation is more robust
          // <button
          //   className="px-3 py-1 text-sm border border-gray-300 rounded hover:bg-gray-50 flex items-center"
          //   onClick={handleAddSSHPool}
          // >
          //   <PlusIcon className="w-4 h-4 mr-2" />
          //   Add SSH Node Pool
          // </button>
          null
        }
      />
    );
  };

  const renderKubernetesInfrastructure = () => {
    return (
      <InfrastructureSection
        title="Kubernetes"
        isLoading={kubeLoading}
        isDataLoaded={kubeDataLoaded}
        contexts={kubeContexts}
        gpus={kubeGPUs}
        groupedPerContextGPUs={groupedPerContextGPUs}
        groupedPerNodeGPUs={groupedPerNodeGPUs}
        handleContextClick={handleContextClick}
        contextStats={contextStats}
        jobsData={sshAndKubeJobsData}
        demandByContext={kubernetesDemandByContext}
        isJobsDataLoading={sshAndKubeJobsDataLoading}
        isClusterDataLoading={clusterDataLoading}
        isSSH={false}
        contextWorkspaceMap={contextWorkspaceMap}
        contextErrors={contextErrors}
        gpuMetricsRefreshTrigger={gpuMetricsRefreshTrigger}
        loadedContexts={loadedContexts}
        isInitialLoad={isInitialLoad}
        statusByKey={extraStatusByKey}
      />
    );
  };

  const renderSlurmInfrastructure = () => {
    return (
      <InfrastructureSection
        title="Slurm"
        isLoading={slurmLoading}
        isDataLoaded={slurmDataLoaded}
        contexts={slurmClusters}
        gpus={allSlurmGPUs}
        groupedPerContextGPUs={groupedPerClusterSlurmGPUs}
        groupedPerNodeGPUs={groupedPerNodeSlurmGPUs}
        handleContextClick={handleContextClick}
        contextStats={contextStats}
        jobsData={sshAndKubeJobsData}
        isJobsDataLoading={sshAndKubeJobsDataLoading}
        isClusterDataLoading={clusterDataLoading}
        isSSH={false}
        isSlurm={true}
        contextWorkspaceMap={{}}
        isInitialLoad={isInitialLoad}
        statusByKey={extraStatusByKey}
      />
    );
  };

  const renderKubernetesTab = () => {
    // If a context is selected, show its details immediately. Don't gate
    // on kubeLoading — the page-level fetch can take 5-10s on tenants
    // with many contexts (some failing K8s API calls), and gating the
    // entire detail view behind it makes plugin-contributed content
    // (status panels, etc.) wait for OSS data they don't depend on.
    // ContextDetails handles empty gpus/nodes arrays gracefully; OSS
    // sub-sections render their own skeletons while data loads.
    if (selectedContext) {
      return renderContextDetails(selectedContext);
    }

    // Dynamically determine section order based on current data availability
    // Sections will reorder automatically as data becomes ready
    const sections = [];

    // Helper function to check if contexts have activity
    const hasContextActivity = (contexts, isSSH = false) => {
      return contexts.some((context) => {
        const contextKey = isSSH
          ? `ssh/${context.replace(/^ssh-/, '')}`
          : `kubernetes/${context}`;
        const stats = contextStats[contextKey] || { clusters: 0, jobs: 0 };
        return stats.clusters > 0 || stats.jobs > 0;
      });
    };

    // If all infrastructure is disabled, show ONLY the empty-state hint —
    // hide the per-type cards (which would all be empty anyway). Plugins can
    // replace the default OSS hint via the `infra.emptyState` slot (e.g. to
    // show a richer "Connect your first infrastructure" CTA).
    if (allInfrastructureDisabled) {
      sections.push({
        name: 'Infrastructure Hint',
        render: () => (
          <PluginSlot
            name="infra.emptyState"
            fallback={<InfrastructureHint />}
          />
        ),
        hasActivity: false,
        priority: 0, // Highest priority, always show at the top
      });
    } else {
      // Add per-type sections (each handles its own loading/empty states).

      // Add Kubernetes section (always show) - Priority 1 to show at top
      // Kubernetes section is active if there are any contexts available (similar to Cloud logic)
      const kubeHasActivity = kubeContexts.length > 0;
      sections.push({
        name: 'Kubernetes',
        gpus: kubeGPUs,
        render: renderKubernetesInfrastructure,
        hasActivity: kubeHasActivity,
        priority: 2,
      });

      if (directVMInventory.configured || directVMLoading) {
        sections.push({
          name: 'Personal VMs',
          render: renderDirectVMInfrastructure,
          hasActivity: directVMInventory.instances.length > 0,
          tertiary: true,
          priority: 6,
        });
      }

      // Add Slurm section (always show)
      const slurmHasActivity = slurmClusters.length > 0;
      sections.push({
        name: 'Slurm',
        gpus: allSlurmGPUs,
        render: renderSlurmInfrastructure,
        hasActivity: slurmHasActivity,
        priority: 3,
      });

      // Add Cloud section (always show)
      // Cloud section is active if there are any enabled clouds or
      // storage-only cloud rows.
      const cloudHasActivity = filteredEnabledCloudsCount > 0;
      sections.push({
        name: 'Cloud',
        render: renderCloudInfrastructure,
        hasActivity: cloudHasActivity,
        priority: 4,
      });

      // Add SSH section (always show)
      const sshHasActivity = sshContexts.length > 0;
      sections.push({
        name: 'SSH Node Pool',
        gpus: sshGPUs,
        render: renderSSHNodePoolInfrastructure,
        hasActivity: sshHasActivity,
        priority: 5,
      });
    }

    // Sum the same inventory shown by each section; cloud sections currently
    // expose cluster/job counts only, so they contribute no GPU inventory.
    const totalGPUs = aggregateGPUsForContexts(
      sections.flatMap((section) => section.gpus || [])
    );
    const totalCpuSummary = aggregateCpuJobsCapacity(
      kubeContexts,
      groupedPerContextGPUs,
      groupedPerNodeGPUs,
      kubernetesDemandByContext
    );
    const totalHasHeadroom =
      totalGPUs.some((gpu) => (gpu.gpu_max || 0) > (gpu.gpu_total || 0)) ||
      (totalCpuSummary
        ? (totalCpuSummary.cpu_max || 0) > totalCpuSummary.cpu_total
        : false);

    // Active scheduler infrastructure moves first. Tertiary inventory stays
    // last even when it has activity and a scheduler section does not.
    const sortedSections = sortInfrastructureSections(sections);

    return (
      <>
        {(totalGPUs.length > 0 || totalCpuSummary) && (
          <div className="bg-white rounded-lg border p-5 mb-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">Total</h2>
              <UtilizationLegend showHeadroom={totalHasHeadroom} />
            </div>
            <GpuTypeSummaryStrip
              gpus={totalGPUs}
              cpuSummary={totalCpuSummary}
            />
          </div>
        )}
        {sortedSections.map((section, index) => (
          <React.Fragment key={index}>{section.render()}</React.Fragment>
        ))}
      </>
    );
  };

  // Check if K8s context node info is still loading (Phase 2 progressive loading)
  const isKubeContextsLoading =
    allKubeContextNames.length > 0 &&
    loadedContexts.size < allKubeContextNames.length;

  // Check if any data is currently loading (all panels and subcomponents).
  // Plugin-contributed rows count toward "any loading" so Refresh disables
  // and the indicator stays visible until plugin data resolves too.
  const isAnyLoading =
    kubeLoading ||
    cloudLoading ||
    directVMLoading ||
    slurmLoading ||
    sshAndKubeJobsDataLoading ||
    clusterDataLoading ||
    isKubeContextsLoading ||
    isFetching ||
    (hasInfraExtension && pluginInfraLoading);

  // Check if all data has been loaded at least once
  const isAllDataLoaded =
    kubeDataLoaded && cloudDataLoaded && slurmDataLoaded && !isInitialLoad;

  // Update lastFetchedTime when loading completes (transitions from loading to not loading)
  useEffect(() => {
    if (wasLoadingRef.current && !isAnyLoading) {
      // Loading just completed
      setLastFetchedTime(new Date());
    }
    wasLoadingRef.current = isAnyLoading;
  }, [isAnyLoading]);

  return (
    <>
      {/* One loader component per registered data-provider that exposes
          `useExtraInfraRows`. Each loader owns its own hook calls; the
          plugin's hook count never affects GPUs's hook count. */}
      {extraInfraProviders.map((p) => (
        <ProviderInfraRowsLoader
          key={p.id}
          providerId={p.id}
          useHook={p.hooks.useExtraInfraRows}
          onResult={recordExtraInfraResult}
        />
      ))}
      {selectedContext && (
        // Detail-view header: small back button on its own line, then a
        // larger h1 row below (rendered further down). This matches the
        // dashboard's other detail pages and gives the leaf identifier
        // proper visual weight.
        <div className="mb-2">
          <Link
            href="/infra"
            className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700 cursor-pointer"
          >
            ← Infrastructure
          </Link>
        </div>
      )}
      {/* List-view top bar: title link + workspace selector + Refresh +
          plugin header actions. Skipped entirely on a detail page —
          the back link above already serves as the leaf navigation,
          and the page-level Refresh / Add Infra controls don't apply
          when viewing one infra. Hiding the whole row also closes the
          ~36px gap (h-5 + mb-4) between the back link and the h1. */}
      {!selectedContext && (
        <div className="flex items-center justify-between mb-4 h-5">
          <div className="text-base flex items-center">
            <Link href="/infra" className="text-sky-blue cursor-default">
              Infrastructure
            </Link>
          </div>
          <div className="flex items-center">
            {/* Workspace Selector */}
            {availableWorkspaces.length > 0 && (
              <div className="flex items-center mr-4">
                <label className="text-sm font-medium text-gray-700 mr-2">
                  Workspace:
                </label>
                <Select
                  value={selectedWorkspace}
                  onValueChange={setSelectedWorkspace}
                >
                  <SelectTrigger className="w-40 h-8 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Workspaces</SelectItem>
                    {availableWorkspaces.map((workspace) => (
                      <SelectItem key={workspace} value={workspace}>
                        {workspace}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {isAnyLoading && (
              <div className="flex items-center mr-2">
                <CircularProgress size={15} className="mt-0" />
                <span className="ml-2 text-gray-500">Loading...</span>
              </div>
            )}
            {!isAnyLoading && lastFetchedTime && (
              <LastUpdatedTimestamp
                timestamp={lastFetchedTime}
                className="mr-2"
              />
            )}
            <button
              onClick={handleRefresh}
              disabled={isAnyLoading}
              className="text-sky-blue hover:text-sky-blue-bright flex items-center"
            >
              <RotateCwIcon className="h-4 w-4 mr-1.5" />
              {!isMobile && 'Refresh'}
            </button>
            <PluginSlot name="infra.headerActions" wrapperClassName="ml-3" />
          </div>
        </div>
      )}

      <PluginSlot name="infra.attentionBanner" />

      {selectedContext && (
        // Large h1 title + plugin-injected header actions (e.g. Remove)
        // on a single row.
        <div className="flex items-center justify-between gap-3 mb-5">
          <h1
            className={`text-2xl font-semibold text-gray-900 leading-tight tracking-tight ${
              selectedContext.startsWith('ssh-') ||
              slurmClusters.includes(selectedContext)
                ? ''
                : 'font-mono'
            }`}
          >
            {selectedContext.startsWith('ssh-')
              ? selectedContext.replace(/^ssh-/, '')
              : selectedContext}
          </h1>
          <PluginSlot
            name="infra.contextDetail.headerActions"
            context={{
              contextName: selectedContext.startsWith('ssh-')
                ? selectedContext.replace(/^ssh-/, '')
                : selectedContext,
              isSlurm: slurmClusters.includes(selectedContext),
              isSsh: selectedContext.startsWith('ssh-'),
            }}
            wrapperClassName="flex items-center gap-2"
          />
        </div>
      )}

      {/* Each section handles its own loading state */}
      {renderKubernetesTab()}

      {/* SSH Node Pool Modal - Always available */}
      <SSHNodePoolModal
        isOpen={sshModalOpen}
        onClose={() => setSshModalOpen(false)}
        onSave={handleSaveSSHPool}
        poolData={editingPool}
        isLoading={sshLoading}
      />
    </>
  );
}

// Renders nothing, but calls a plugin-provided custom hook in its own
// component scope. This isolates the plugin's hook calls from the parent
// page's render — so adding/removing data providers doesn't change the
// number of hooks called per parent render (which would be a Rules-of-
// Hooks violation). Used by GPUs to enumerate `useExtraInfraRows`
// hooks contributed by plugin data providers.
//
// The effect MUST depend on `result` (not run on every render) — otherwise
// any plugin hook that returns a fresh object literal each render will
// re-fire onResult forever, the parent re-renders, and the page stalls.
function ProviderInfraRowsLoader({ providerId, useHook, onResult }) {
  const result = useHook();
  React.useEffect(() => {
    onResult(providerId, result);
  }, [providerId, result, onResult]);
  return null;
}

// Helper table component for cloud GPUs
function CloudGpuTable({ data, title }) {
  const [currentPage, setCurrentPage] = React.useState(1);
  // Restore the last "rows per page" choice persisted in localStorage,
  // falling back to the default of 10.
  const [pageSize, setPageSize] = React.useState(() =>
    getPersistedPageSize(
      INFRA_PAGE_SIZE_STORAGE_KEY,
      INFRA_PAGE_SIZE_OPTIONS,
      10
    )
  );

  // Add defensive check for data
  const safeData = data || [];

  if (safeData.length === 0) {
    return (
      <>
        <h3 className="text-lg font-semibold mb-3">{title}</h3>
        <p className="text-sm text-gray-500">
          No GPUs found for this category.
        </p>
      </>
    );
  }

  const totalPages = Math.ceil(safeData.length / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, safeData.length);
  const paginatedData = safeData.slice(startIndex, endIndex);

  const goToPreviousPage = () => {
    setCurrentPage((page) => Math.max(page - 1, 1));
  };
  const goToNextPage = () => {
    setCurrentPage((page) => Math.min(page + 1, totalPages));
  };
  const handlePageSizeChange = (e) => {
    const newSize = parseInt(e.target.value, 10);
    setPageSize(newSize);
    // Remember the choice so it sticks across reloads.
    persistPageSize(INFRA_PAGE_SIZE_STORAGE_KEY, newSize);
    setCurrentPage(1); // Reset to first page when page size changes
  };

  return (
    <>
      <h3 className="text-lg font-semibold mb-3">{title}</h3>
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm border-b border-gray-200">
          <thead className="bg-gray-100">
            <tr>
              <th className="p-2 text-left font-medium text-gray-600">GPU</th>
              <th className="p-2 text-left font-medium text-gray-600">
                Available Quantities / Node
              </th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-200">
            {paginatedData.map((gpu, idx) => (
              <tr key={`${gpu.gpu_name}-${idx}`}>
                <td className="p-2 whitespace-nowrap text-gray-700">
                  {canonicalizeGpuName(gpu.gpu_name)}
                </td>
                <td className="p-2 whitespace-nowrap text-gray-700">
                  {gpu.gpu_quantities}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* Pagination controls */}
      {safeData.length > pageSize && (
        <div className="flex justify-end items-center py-2 px-4 text-sm text-gray-700">
          <div className="flex items-center space-x-4">
            <div className="flex items-center">
              <span className="mr-2">Rows per page:</span>
              <div className="relative inline-block">
                <select
                  value={pageSize}
                  onChange={handlePageSizeChange}
                  className="py-1 pl-2 pr-6 appearance-none outline-none cursor-pointer border-none bg-transparent"
                  style={{ minWidth: '40px' }}
                >
                  <option value={10}>10</option>
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-4 w-4 text-gray-500 absolute right-0 top-1/2 transform -translate-y-1/2 pointer-events-none"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 9l-7 7-7-7"
                  />
                </svg>
              </div>
            </div>
            <div>
              {startIndex + 1} – {endIndex} of {safeData.length}
            </div>
            <div className="flex items-center space-x-2">
              <button
                className="p-1 rounded-full hover:bg-gray-200 disabled:opacity-30 disabled:hover:bg-transparent"
                onClick={goToPreviousPage}
                disabled={currentPage === 1}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
              <button
                className="p-1 rounded-full hover:bg-gray-200 disabled:opacity-30 disabled:hover:bg-transparent"
                onClick={goToNextPage}
                disabled={currentPage === totalPages || totalPages === 0}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
