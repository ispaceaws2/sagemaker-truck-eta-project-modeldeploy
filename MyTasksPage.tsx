import React, { useMemo, useState, useEffect, useCallback, memo, useRef, useDeferredValue } from 'react';
import { createPortal } from 'react-dom';
import { notifyComplete, notifyAssign, notifyAbandon, notifyViewRack, notifyTpvrSubmitted } from '../lib/notify';
import { useAppStore } from '../store';
import { useIsolatedSelector, EMPTY_RACKS, EMPTY_ARRAY } from '../core/viewIsolation';
import { selectRacks, selectCabling, selectNetwork, selectBuilders, selectUsers, selectHandoffs } from '../store/selectors';
import type { CablingRequirement } from '../types';
import { useAppStore as useAppStoreDirect } from '../store';
import { getCachedRackSelector, getCachedCablingSelector, getCachedNetworkSelector } from '../store/selectors';
import { VIRTUAL_LIST_THRESHOLD, VIRTUAL_LIST_DEFAULT_HEIGHT, TASK_ROW_HEIGHT } from '../constants/virtualList';
import { RackReceivingPage } from './RackReceivingPage';
import { TaskManualEntryData } from '../components/TaskManualEntryPanel';
import { ConfirmationModal, useConfirmationModal } from '../components/ConfirmationModal';
import { InputModal, useInputModal } from '../components/InputModal';
import { requiresTPVR } from '../utils/taskUtils';
import { getWorkflowNotifier } from '../utils/workflowNotifierLoader';

// Heavy modals + task list — lazy load to shrink initial MyTasksPage bundle
const TaskManualEntryPanel = React.lazy(() => import('../components/TaskManualEntryPanel').then(m => ({ default: m.TaskManualEntryPanel })));
const HeavyModals = React.lazy(() => import('./HeavyModals').then(m => ({ default: m.HeavyModals })));
const TaskRows = React.lazy(() => import('./TaskRows').then(m => ({ default: m.TaskRows })));
import { RackLandingPage } from './RackLandingPage';
import { PODPairingPage } from './PODPairingPage';
import { BrickPatchingPage } from './BrickPatchingPage';
import { FiberCablingPage } from './FiberCablingPage';
import { CopperCablingPage } from './CopperCablingPage';
import { CablingDetailPage } from './CablingDetailPage';
import { NetworkDetailPage } from './NetworkDetailPage';
import { CablePatchingPage } from './CablePatchingPage';
import { TORPatchingPage } from './TORPatchingPage';
const RackHandoffPage = React.lazy(() => import('./RackHandoffPage').then(m => ({ default: m.RackHandoffPage })));
import { getDataService } from '../features/shared/serviceLoader';
// Removed all mock data - using only real data via AppSync
import { RackTask, CablingRequirement, ServerRackHandoff, WorkflowStageWithSubtasks, RackReceivingEntry, Rack, RACK_STATUS_OPTIONS } from '../types';
import { 
  SortAsc, 
  SortDesc,
  Loader2, 
  ChevronDown, 
  ChevronRight,
  ChevronUp,
  UserPlus,
  CheckCircle2,
  Clock,
  AlertCircle,
  Cable,
  Network,
  Wrench,
  Package,
  Activity,
  QrCode,
  User,
  Calendar,
  MapPin,
  Tag,
  AlertTriangle,
  Users,
  FileText,
  ExternalLink,
  Edit2,
  Save,
  X,
  Info,
  ClipboardList,
  UserCheck,
  UserX,
  ArrowRight,
  RotateCcw,
  Eye
} from 'lucide-react';
import { TaskMetaChips } from '../components/tasks/TaskMetaChips';
import { ActionGroup } from '../components/tasks/ActionGroup';

interface WorkflowStep {
  id: string;
  name: string;
  completed: boolean;
  completedBy?: string;
  completedAt?: string;
}

interface ScanField {
  id: string;
  label: string;
  value?: string;
  scannedAt?: string;
  scannedBy?: string;
  required: boolean;
}

interface UnifiedTask {
  id: string;
  name: string;
  description: string;
  taskType: 
    | 'rack-receiving'
    | 'rack-landing-rack-move'
    | 'trn2p-pod-cabling'
    | 'brick-patching'
    | 'fiber-cabling-run'
    | 'copper-cabling-run'
    | 'cable-patching-fiber'
    | 'cable-patching-copper'
    | 'tor-patching'
    | 'rack-handoff-final-verification'
    | 'network-rack-receive'
    | 'builder-workflow-updates'
    | 'miscellaneous';
  status: 'pending' | 'in-progress' | 'completed' | 'pending-verification';
  priority?: 'low' | 'medium' | 'high';
  
  // Core Info
  dateReceived?: string;
  site?: string;
  positionId?: string;
  position?: string;
  assetId?: string;
  assignedTo: string;
  handedOff?: boolean;
  remaining?: boolean;
  
  // Workflow Steps
  workflowSteps?: WorkflowStep[];
  
  // Scan Fields
  scanFields?: ScanField[];
  
  // Escalation/Team
  escalatedTo?: 'Central-Ops Support (Boost)' | 'Transportation' | 'QA' | null;
  
  // ML Racks Query
  mlRacksQuery?: string;
  
  // Boost Workflow Link
  boostLink?: string;
  
  // Rack Status (for tasks that update rack status)
  rackStatus?: string;
  
  // Builder name fields (from spreadsheet)
  rackReceivedBy?: string;
  rackMoveBy?: string;
  podPairingBy?: string;
  torPatchBy?: string;
  tsHandoffBy?: string;
  
  // Resource Links (Infra, Boost, RDPM, Tickets)
  resourceLinks?: {
    infra?: string;
    boost?: string;
    rdpm?: string;
    ticket?: string;
  };
  
  estimatedDuration?: number;
  completedAt?: string;
  notes?: string;
  source: 'rack-task' | 'cabling' | 'handoff' | 'workflow' | 'rack-receiving' | 'network';
  originalData: any;
}

// Helper function to determine if a task is claimable based on rackStatus
// A task can only be claimed if:
// 1. rackStatus indicates the rack is ready for that task
// 2. The task is not already assigned to another builder
// 3. The task status is "pending"
const isTaskClaimable = (taskType: UnifiedTask['taskType'], rackStatus?: string, assignedTo?: string, taskStatus?: string): boolean => {
  // If task is already assigned to someone else, not claimable
  if (assignedTo && assignedTo !== '') {
    return false;
  }
  
  // If task is not pending, not claimable
  if (taskStatus && taskStatus !== 'pending') {
    return false;
  }
  
  // If no rackStatus, allow claiming (rack might be new)
  if (!rackStatus) {
    return true;
  }
  
  const statusLower = rackStatus.toLowerCase();
  
  // Map task types to required rackStatus values
  const taskStatusMap: Record<string, string[]> = {
    'rack-receiving': ['rejected', ''], // Can receive if rejected or no status
    'rack-landing-rack-move': ['cabling in progress', 'WIP', ''], // After receiving
    'trn2p-pod-cabling': ['cabling in progress', 'WIP', ''], // During cabling phase
    'fiber-cabling-run': ['cabling in progress', 'pending brick', 'WIP', ''], // Cabling phase
    'copper-cabling-run': ['cabling in progress', 'pending brick', 'WIP', ''], // Cabling phase
    'cable-patching-fiber': ['cabling in progress', 'pending brick', 'WIP', ''], // During cabling
    'cable-patching-copper': ['cabling in progress', 'pending brick', 'WIP', ''], // During cabling
    'brick-patching': ['pending brick', 'cabling in progress', 'WIP', ''], // Brick patching phase
    'tor-patching': ['pending tor patching', 'cabled', ''], // After cabling complete
    'rack-handoff-final-verification': ['cabled', 'needs troubleshooting', 'PSC verification', 'power pending', ''], // Final stages
  };
  
  const allowedStatuses = taskStatusMap[taskType] || [];
  
  // If task type not in map, allow claiming
  if (allowedStatuses.length === 0) {
    return true;
  }
  
  // Check if current rackStatus allows this task
  return allowedStatuses.some(allowed => {
    if (allowed === '') return true; // Empty string means any status
    return statusLower.includes(allowed.toLowerCase()) || statusLower === allowed.toLowerCase();
  });
};

// --- Selector Island: shared constants for task building (used by useTaskListData only) ---
const newRackTaskMappingsForIsland = [
  { taskType: 'boost-workflow-receive' as const, nameField: 'boostWorkflowReceiveTaskName', assignedToField: 'boostWorkflowReceiveAssignedTo', statusField: 'boostWorkflowReceiveStatus', unifiedTaskType: 'rack-receiving' as const, defaultName: 'Boost Workflow Receive', description: 'Receive rack via Boost Workflow', order: 1 },
  { taskType: 'pod-pairing' as const, nameField: 'podPairingTaskName', assignedToField: 'podPairingAssignedTo', statusField: 'podPairingStatus', unifiedTaskType: 'trn2p-pod-cabling' as const, defaultName: 'POD Pairing', description: 'Pair POD with rack', order: 2 },
  { taskType: 'tor-patching' as const, nameField: 'torPatchingTaskName', assignedToField: 'torPatchingAssignedTo', statusField: 'torPatchingStatus', unifiedTaskType: 'tor-patching' as const, defaultName: 'TOR Patching', description: 'Patch TOR switches', order: 3 },
  { taskType: 'boost-workflow-handoff' as const, nameField: 'boostWorkflowHandOffTaskName', assignedToField: 'boostWorkflowHandOffAssignedTo', statusField: 'boostWorkflowHandOffStatus', unifiedTaskType: 'rack-handoff-final-verification' as const, defaultName: 'Boost Workflow Hand-Off', description: 'Final hand-off via Boost Workflow', order: 4 },
];
const cablingTaskMappingsForIsland = [
  { taskType: 'label-printing' as const, nameField: 'labelPrintingTaskName', assignedToField: 'labelPrintingAssignedTo', statusField: 'labelPrintingStatus', defaultName: 'Label Printing', unifiedTaskType: 'fiber-cabling-run' as const },
  { taskType: 'cable-staging' as const, nameField: 'cableStagingTaskName', assignedToField: 'cableStagingAssignedTo', statusField: 'cableStagingStatus', defaultName: 'Cable Staging', unifiedTaskType: 'fiber-cabling-run' as const },
  { taskType: 'cable-labeling' as const, nameField: 'cableLabelingTaskName', assignedToField: 'cableLabelingAssignedTo', statusField: 'cableLabelingStatus', defaultName: 'Cable Labeling', unifiedTaskType: 'fiber-cabling-run' as const },
  { taskType: 'copper-fiber-running' as const, nameField: 'copperFiberRunningTaskName', assignedToField: 'copperFiberRunningAssignedTo', statusField: 'copperFiberRunningStatus', defaultName: 'Copper and Fiber Running', unifiedTaskType: 'fiber-cabling-run' as const },
  { taskType: 'brick-patching' as const, nameField: 'brickPatchingTaskName', assignedToField: 'brickPatchingAssignedTo', statusField: 'brickPatchingStatus', defaultName: 'Brick Patching', unifiedTaskType: 'brick-patching' as const },
  { taskType: 'fusion-rack-patching' as const, nameField: 'fusionRackPatchingTaskName', assignedToField: 'fusionRackPatchingAssignedTo', statusField: 'fusionRackPatchingStatus', defaultName: 'Fusion Rack Patching', unifiedTaskType: 'cable-patching-fiber' as const },
];
const camelCaseToSpaceSeparatedForIsland = (field: string): string =>
  field.replace(/([A-Z])/g, ' $1').trim().replace(/^./, (str) => str.toUpperCase());

// Selector Island: task list data hook — subscribes to heavy store slices so the page does not.
interface TaskListDataIslandProps {
  currentUserName: string;
  requirementsVersion: number;
  selectedTaskType: string;
  selectedStatus: string;
  sortBy: 'priority' | 'status' | 'name' | 'position' | 'created';
  sortOrder: 'asc' | 'desc';
  taskGroups: { id: string; label: string; icon: any; subtasks: { value: string; label: string; taskType: string }[] }[];
  children: (data: {
    filteredAndSortedTasks: UnifiedTask[];
    allTasks: UnifiedTask[];
    racks: Record<string, Rack> | null | undefined;
    getRack: (id: string) => Rack | undefined;
    cabling: CablingRequirement[];
    network: any[];
  }) => React.ReactNode;
}
const TaskListDataIsland = React.memo(function TaskListDataIsland(props: TaskListDataIslandProps) {
  if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') console.count('TaskListDataIsland render');
  const { currentUserName, requirementsVersion, selectedTaskType, selectedStatus, sortBy, sortOrder, taskGroups, children } = props;
  const racks = useIsolatedSelector(selectRacks, EMPTY_RACKS);
  const cabling = useIsolatedSelector(selectCabling, EMPTY_ARRAY) ?? [];
  const network = useIsolatedSelector(selectNetwork, EMPTY_ARRAY) ?? [];
  const builders = useIsolatedSelector(selectBuilders, EMPTY_ARRAY) ?? [];
  const handoffs = useIsolatedSelector(selectHandoffs, EMPTY_ARRAY) ?? [];
  const selectedSite = useAppStore((s) => s.selectedSite);
  const selectedDataHall = useAppStore((s) => s.selectedDataHall);
  const getRack = useAppStore((s) => s.getRack);
  const isUserAssigned = useCallback((assignedTo: string | undefined | null): boolean => {
    if (!assignedTo || !currentUserName) return false;
    const currentUserLower = currentUserName.toLowerCase().trim();
    // Split by comma, space, or newline so "builder1, builder2" and "builder1 builder2" both work
    const builders = assignedTo.split(/[,\s\n]+/).map(b => {
      const match = b.match(/\[ASSIGNED\s*-\s*[^\]]+\]\s*\[TASK:\s*[^\]]+\]\s+([^\s(]+)/);
      return match ? match[1].trim() : b.trim();
    }).filter(b => b !== '');
    return builders.some(b => b.toLowerCase() === currentUserLower);
  }, [currentUserName]);
  const allTasks = useMemo(() => {
    if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') {
      console.count('computeAllTasks');
      console.time('computeAllTasks');
    }
    try {
      const safeRacks = racks || {};
      const tasks: UnifiedTask[] = [];
      const allRacks = Object.values(safeRacks) as Rack[];
      const newRackTaskMappings = newRackTaskMappingsForIsland;
      const cablingTaskMappings = cablingTaskMappingsForIsland;
      const camelCaseToSpaceSeparated = camelCaseToSpaceSeparatedForIsland;
      try {
        allRacks.forEach((rack) => {
          if (!rack || !rack.positionId) return;
          const positionId = rack.positionId;
          const allTasksForPosition = newRackTaskMappings.map((mapping) => {
            const taskName = (rack as any)[mapping.nameField];
            const spaceSeparatedAssignedToField = camelCaseToSpaceSeparated(mapping.assignedToField);
            const assignedTo = (rack as any)[mapping.assignedToField] || (rack as any)[spaceSeparatedAssignedToField] || '';
            const spaceSeparatedStatusField = camelCaseToSpaceSeparated(mapping.statusField);
            const taskStatus = (rack as any)[mapping.statusField] || (rack as any)[spaceSeparatedStatusField] || 'pending';
            const statusNorm = String(taskStatus).toLowerCase().trim();
            let status: 'pending' | 'in-progress' | 'completed' | 'pending-verification' =
              statusNorm === 'completed' || statusNorm === 'complete' ? 'completed'
              : statusNorm === 'pending-verification' || statusNorm === 'pending_verification' || statusNorm === 'partially-verified' || statusNorm === 'partially_verified' ? 'pending-verification'
              : statusNorm === 'in_progress' || statusNorm === 'in-progress' || statusNorm === 'in progress' ? 'in-progress'
              : 'pending';
            return { ...mapping, taskName: taskName || mapping.defaultName, assignedTo, taskStatus, status };
          }).filter(task => typeof task.assignedTo === 'string' && isUserAssigned(task.assignedTo));
          if (allTasksForPosition.length === 0) return;
          
          // Site/room filtering
          const rackSite = (rack as any)?.site || (rack as any)?.['Site'] || '';
          const rackRoom = (rack as any)?.room || (rack as any)?.dataHall || (rack as any)?.['Room'] || (rack as any)?.['Data Hall'] || (rack as any)?.['DataHall'] || '';
          const normalizedSite = rackSite ? String(rackSite).replace(/\s+/g, '') : '';
          const normalizedSelectedSite = selectedSite ? String(selectedSite).replace(/\s+/g, '') : '';
          if (normalizedSelectedSite?.trim() && (!normalizedSite || normalizedSite.toLowerCase() !== normalizedSelectedSite.toLowerCase())) return;
          if (selectedDataHall?.trim()) {
            const normalizedRoom = rackRoom ? String(rackRoom).toLowerCase().trim() : '';
            if (!normalizedRoom || normalizedRoom !== String(selectedDataHall).toLowerCase().trim()) return;
          }
          const getRackPriority = (): 'low' | 'medium' | 'high' | undefined => {
            const priority = (rack as any).priority || (rack as any)['Priority'];
            if (priority) { const p = String(priority).toLowerCase().trim(); if (p === 'high' || p === 'medium' || p === 'low') return p as 'low' | 'medium' | 'high'; }
            return undefined;
          };
          // O(T) previousTasks: single pass by order instead of O(T²) filter per task
          const sortedByOrder = [...allTasksForPosition].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          const completedSoFar: { taskType: string; taskName: string; assignedTo: string; status: string; order: number; nameField: string; assignedToField: string; statusField: string }[] = [];
          for (const currentTask of sortedByOrder) {
            if (!currentTask || !currentTask.assignedTo) continue;
            const previousTasks = completedSoFar.map(t => ({ taskType: t.taskType, taskName: t.taskName, assignedTo: t.assignedTo, status: t.status, order: t.order, nameField: t.nameField, assignedToField: t.assignedToField, statusField: t.statusField }));
            tasks.push({
              id: `rack-task-${positionId}-${currentTask.taskType}`,
              name: currentTask.taskName,
              description: `${currentTask.taskName} for ${positionId}`,
              taskType: currentTask.unifiedTaskType as UnifiedTask['taskType'],
              status: currentTask.status,
              priority: getRackPriority(),
              positionId,
              position: positionId,
              assignedTo: currentTask.assignedTo,
              site: rackSite,
              source: 'rack-task',
              originalData: { rack, taskType: currentTask.taskType, nameField: currentTask.nameField, assignedToField: currentTask.assignedToField, statusField: currentTask.statusField, previousTasks, allTasksForPosition },
            });
            if (currentTask.status === 'completed') {
              completedSoFar.push({ taskType: currentTask.taskType, taskName: currentTask.taskName, assignedTo: currentTask.assignedTo, status: currentTask.status, order: currentTask.order ?? 0, nameField: currentTask.nameField, assignedToField: currentTask.assignedToField, statusField: currentTask.statusField });
            }
          }
        });
      } catch (rackError) {
        console.error('❌ [MyTasksPage] Error processing rack tasks:', rackError);
      }
      try {
        (cabling || []).forEach((cablingItem: CablingRequirement) => {
          if (!cabling) return;
          const cablingPositionId = (cablingItem as any).positionId || (cablingItem as any).position || (cablingItem as any).rackId || (cablingItem as any)['Position ID'] || (cablingItem as any)['Position'] || cablingItem.id;
          let currentTask: { taskType: string; nameField: string; assignedToField: string; statusField: string; defaultName: string; unifiedTaskType: string; taskName: string; assignedTo: string; taskStatus: string; status: 'pending' | 'in-progress' | 'completed'; order: number } | null = null;
          const allTasksForPosition = cablingTaskMappings.map((mapping, index) => {
            const spaceSeparatedAssignedToField = camelCaseToSpaceSeparated(mapping.assignedToField);
            const assignedTo = (cablingItem as any)[spaceSeparatedAssignedToField] || (cablingItem as any)[mapping.assignedToField] || '';
            const spaceSeparatedStatusField = camelCaseToSpaceSeparated(mapping.statusField);
            const taskStatus = (cablingItem as any)[spaceSeparatedStatusField] || (cablingItem as any)[mapping.statusField] || 'pending';
            const statusNorm = String(taskStatus).toLowerCase().trim();
            let status: 'pending' | 'in-progress' | 'completed' | 'pending-verification' =
              statusNorm === 'completed' || statusNorm === 'complete' ? 'completed'
              : statusNorm === 'pending-verification' || statusNorm === 'pending_verification' || statusNorm === 'partially-verified' || statusNorm === 'partially_verified' ? 'pending-verification'
              : statusNorm === 'in_progress' || statusNorm === 'in-progress' || statusNorm === 'in progress' ? 'in-progress'
              : 'pending';
            return { ...mapping, taskName: (cablingItem as any)[mapping.nameField] || mapping.defaultName, assignedTo, taskStatus, status, order: index + 1 };
          });
          
          // Filter to only tasks assigned to current user
          const userClaimedTasks = allTasksForPosition.filter(task => typeof task.assignedTo === 'string' && isUserAssigned(task.assignedTo));
          if (userClaimedTasks.length === 0) return;
          
          // Site/room filtering
          const cablingSite = (cablingItem as any)?.site || cablingItem?.site || '';
          const cablingRoom = (cablingItem as any)?.room || (cablingItem as any)?.dataHall || '';
          const normalizedSite = cablingSite ? String(cablingSite).replace(/\s+/g, '') : '';
          const normalizedSelectedSite = selectedSite ? String(selectedSite).replace(/\s+/g, '') : '';
          if (normalizedSelectedSite?.trim() && (!normalizedSite || normalizedSite.toLowerCase() !== normalizedSelectedSite.toLowerCase())) return;
          if (selectedDataHall?.trim() && cablingRoom?.toLowerCase().trim() !== String(selectedDataHall).toLowerCase().trim()) return;
          const getPriority = (): 'low' | 'medium' | 'high' | undefined => {
            const p = String((cabling as any).priority || '').toLowerCase();
            if (p === 'high' || p === 'medium' || p === 'low') return p as 'low' | 'medium' | 'high';
            return undefined;
          };
          // O(T) previousTasks: single pass by order instead of O(T²) filter per task
          const sortedCablingByOrder = [...allTasksForPosition].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          const cablingCompletedSoFar: { taskType: string; taskName: string; assignedTo: string; status: string; completedBy: string | null; order: number; nameField: string; assignedToField: string; statusField: string }[] = [];
          const previousTasksByCablingTask = new Map<typeof allTasksForPosition[0], typeof cablingCompletedSoFar>();
          for (const t of sortedCablingByOrder) {
            previousTasksByCablingTask.set(t, cablingCompletedSoFar.map(x => ({ ...x })));
            if (t.status === 'completed') {
              const completedByFieldCamel = `${t.statusField.replace('Status', 'CompletedBy')}`;
              cablingCompletedSoFar.push({ taskType: t.taskType, taskName: t.taskName, assignedTo: t.assignedTo, status: t.status, completedBy: (cablingItem as any)[completedByFieldCamel] || null, order: t.order ?? 0, nameField: t.nameField, assignedToField: t.assignedToField, statusField: t.statusField });
            }
          }
          userClaimedTasks.forEach((currentTask) => {
            const previousTasks = previousTasksByCablingTask.get(currentTask) ?? [];
            tasks.push({
              id: `cabling-${cablingPositionId}-${currentTask.taskType}`,
              name: currentTask.taskName,
              description: `${currentTask.taskName} for ${cablingItem.position || cablingPositionId}`,
              taskType: currentTask.unifiedTaskType as UnifiedTask['taskType'],
              status: currentTask.status,
              priority: getPriority(),
              positionId: cablingPositionId,
              position: cablingItem.position || cablingPositionId,
              assignedTo: currentTask.assignedTo,
              notes: cablingItem.notes,
              site: cablingSite,
              source: 'cabling',
              originalData: { cabling: cablingItem, taskType: currentTask.taskType, nameField: currentTask.nameField, assignedToField: currentTask.assignedToField, statusField: currentTask.statusField, previousTasks, allTasksForPosition },
            });
          });
        });
      } catch (cablingError) {
        console.error('❌ [MyTasksPage] Error processing cabling tasks:', cablingError);
      }
      try {
        (handoffs || []).forEach((handoff: ServerRackHandoff) => {
          if (!handoff) return;
          const getHandoffPriority = (): 'low' | 'medium' | 'high' | undefined => {
            const p = String((handoff as any).priority || '').toLowerCase();
            if (p === 'high' || p === 'medium' || p === 'low') return p as 'low' | 'medium' | 'high';
            return undefined;
          };
          if (handoff.receivedBy === currentUserName) {
            tasks.push({ id: `handoff-receive-${handoff.id}`, name: handoff.position, description: `Receive rack ${handoff.assetId} at ${handoff.position}`, taskType: 'rack-receiving', status: handoff.received ? 'completed' : 'pending', priority: getHandoffPriority(), positionId: handoff.positionId, position: handoff.position, assignedTo: handoff.receivedBy, source: 'handoff', originalData: handoff });
          }
          if (handoff.torPatchedBy === currentUserName) {
            tasks.push({ id: `handoff-tor-${handoff.id}`, name: handoff.position, description: `Patch TOR switches for ${handoff.position}`, taskType: 'tor-patching', status: handoff.status === 'completed' ? 'completed' : handoff.status === 'in-progress' ? 'in-progress' : 'pending', priority: getHandoffPriority(), positionId: handoff.positionId, position: handoff.position, assignedTo: handoff.torPatchedBy || '', source: 'handoff', originalData: handoff });
          }
        });
      } catch (handoffError) {
        console.error('❌ [MyTasksPage] Error processing handoff tasks:', handoffError);
      }
      try {
        (network || []).forEach((networkItem: any) => {
          if (!networkItem) return;
          const networkSite = (networkItem as any)?.site || (networkItem as any)?.['Site'] || '';
          const networkRoom = (networkItem as any)?.room || (networkItem as any)?.dataHall || (networkItem as any)?.['Room'] || (networkItem as any)?.['Data Hall'] || (networkItem as any)?.['DataHall'] || '';
          const normalizedNetworkSite = networkSite ? String(networkSite).replace(/\s+/g, '') : '';
          const normalizedSelectedSite = selectedSite ? String(selectedSite).replace(/\s+/g, '') : '';
          if (normalizedSelectedSite?.trim() && (!normalizedNetworkSite || normalizedNetworkSite.toLowerCase() !== normalizedSelectedSite.toLowerCase())) return;
          if (selectedDataHall?.trim()) {
            const normalizedRoom = networkRoom ? String(networkRoom).toLowerCase().trim() : '';
            if (!normalizedRoom || normalizedRoom !== String(selectedDataHall).toLowerCase().trim()) return;
          }
          const networkReceivedBy = networkItem.networkRackReceivedBy || (networkItem as any).networkRackReceivedBy || (networkItem as any)['Network Rack Received By'] || null;
          const networkMovedBy = networkItem.networkRackMovedByAssignedTo || (networkItem as any).networkRackMovedByAssignedTo || (networkItem as any)['Network Rack Moved By Assigned To'] || networkItem.networkRackMovementBy || (networkItem as any).networkRackMovementBy || null;
          const isReceiveTaskClaimed = isUserAssigned(networkReceivedBy);
          const isMoveTaskClaimed = isUserAssigned(networkMovedBy);
          const networkMovedByStatus = networkItem.networkRackMovedByStatus || (networkItem as any).networkRackMovedByStatus || (networkItem as any)['Network Rack Moved By Status'] || 'pending';
          const networkReceiveStatus = networkItem.networkRackStatus || (networkItem as any)['Network Rack Status'] || (networkItem as any)['Received'] || (networkItem as any)._receivedRaw || networkItem.received || 'pending';
          const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
          const isReceiveTaskCompleted = networkReceiveStatus === 'completed' || networkReceiveStatus === 'COMPLETED' || (typeof networkReceiveStatus === 'string' && networkReceiveStatus.toLowerCase() === 'completed');
          if (!isReceiveTaskClaimed && !isMoveTaskClaimed) return;
          
          const getNetworkPriority = (): 'low' | 'medium' | 'high' | undefined => {
            const priority = (networkItem as any).priority || (networkItem as any).Priority;
            if (priority) { const p = String(priority).toLowerCase().trim(); if (p === 'high' || p === 'medium' || p === 'low') return p as 'low' | 'medium' | 'high'; }
            return undefined;
          };
          const positionId = networkItem.positionId || networkItem.position || networkItem.rackId;
          
          // Create a separate task card for EACH claimed network task
          const norm = (s: string) => String(s).toLowerCase().trim();
          const toStatus = (s: string): 'pending' | 'in-progress' | 'completed' | 'pending-verification' =>
            s === 'completed' || s === 'complete' ? 'completed'
            : norm(s) === 'pending-verification' || norm(s) === 'pending_verification' || norm(s) === 'partially-verified' || norm(s) === 'partially_verified' ? 'pending-verification'
            : norm(s) === 'in_progress' || norm(s) === 'in-progress' || norm(s) === 'in progress' ? 'in-progress'
            : 'pending';
          if (isReceiveTaskClaimed) {
            const receiveTaskStatus = isReceiveTaskCompleted ? 'completed' : toStatus(networkReceiveStatus);
            tasks.push({ id: `network-${positionId}-network-rack-receive`, name: 'Network Rack Receive', description: `Network Rack Receive for ${positionId}`, taskType: 'network-rack-receive', status: receiveTaskStatus, priority: getNetworkPriority(), positionId, position: networkItem.position || networkItem.rackId, assignedTo: networkReceivedBy, source: 'network', originalData: { network: networkItem, taskType: 'network-rack-receive', previousTaskType: null } });
          }
          if (isMoveTaskClaimed) {
            const moveTaskName = networkItem.networkRackMovedByTaskName || (networkItem as any).networkRackMovedByTaskName || 'Network Rack Moved By';
            const moveTaskStatus = isMoveTaskCompleted ? 'completed' : toStatus(networkMovedByStatus);
            tasks.push({ id: `network-${positionId}-rack-landing-rack-move`, name: moveTaskName, description: `${moveTaskName} for ${positionId}`, taskType: 'rack-landing-rack-move', status: moveTaskStatus, priority: getNetworkPriority(), positionId, position: networkItem.position || networkItem.rackId, assignedTo: networkMovedBy, source: 'network', originalData: { network: networkItem, taskType: 'rack-landing-rack-move', previousTaskType: 'network-rack-receive' } });
          }
        });
      } catch (networkError) {
        console.error('❌ [MyTasksPage] Error processing network tasks:', networkError);
      }
      const uniqueTasks = new Map<string, UnifiedTask>();
      tasks.forEach(task => {
        if (!task?.id) return;
        const key = task.id || `${task.positionId}-${task.taskType}`;
        if (!uniqueTasks.has(key)) uniqueTasks.set(key, task);
        else {
          const existing = uniqueTasks.get(key)!;
          if (task.assignedTo && !existing.assignedTo) uniqueTasks.set(key, task);
        }
      });
      const result = Array.from(uniqueTasks.values());
      if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') console.timeEnd('computeAllTasks');
      if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') {
        console.log('TITAN DEBUG tasks built:', tasks.length, 'unique:', uniqueTasks.size);
      }
      return result;
    } catch (error) {
      console.error('❌ [MyTasksPage] Error processing tasks:', error);
      if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') console.timeEnd('computeAllTasks');
      return [];
    }
  // Minimal deps: all listed are used to compute allTasks; shallow on selectors reduces rerenders when ref changes but content is shallow-equal
  }, [currentUserName, racks, cabling, network, builders, handoffs, selectedSite, selectedDataHall, getRack, requirementsVersion, isUserAssigned]);
  const filteredAndSortedTasks = useMemo(() => {
    if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') console.time('filteredAndSortedTasks');
    try {
      if (!Array.isArray(allTasks)) return [];
      let filtered = allTasks;
      if (selectedTaskType !== 'all') {
        let mappedTaskType: string | undefined;
        for (const group of taskGroups) {
          const subtask = group.subtasks.find(s => s.value === selectedTaskType);
          if (subtask) { mappedTaskType = subtask.taskType; break; }
        }
        if (mappedTaskType) filtered = filtered.filter((task) => task.taskType === mappedTaskType);
        else filtered = filtered.filter((task) => task.taskType === selectedTaskType);
      }
      if (selectedStatus !== 'all') filtered = filtered.filter((task) => task.status === selectedStatus);
      const sorted = [...filtered].sort((a, b) => {
        let comparison = 0;
        switch (sortBy) {
          case 'priority': comparison = ({ high: 3, medium: 2, low: 1 }[b.priority || 'low'] || 0) - ({ high: 3, medium: 2, low: 1 }[a.priority || 'low'] || 0); break;
          case 'status': comparison = ({ 'in-progress': 3, pending: 2, completed: 1 }[b.status] || 0) - ({ 'in-progress': 3, pending: 2, completed: 1 }[a.status] || 0); break;
          case 'name': comparison = a.name.localeCompare(b.name); break;
          case 'position': comparison = (a.position || '').localeCompare(b.position || ''); break;
          default: break;
        }
        return sortOrder === 'asc' ? comparison : -comparison;
      });
      const result = sorted;
      if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') console.timeEnd('filteredAndSortedTasks');
      return result;
    } catch (error) {
      console.error('❌ [MyTasksPage] Error filtering/sorting tasks:', error);
      if (typeof process !== 'undefined' && process.env.NODE_ENV === 'development') console.timeEnd('filteredAndSortedTasks');
      return [];
    }
  }, [allTasks, selectedTaskType, selectedStatus, sortBy, sortOrder, taskGroups, selectedSite, selectedDataHall]);
  return <>{children({ filteredAndSortedTasks, allTasks, racks, getRack, cabling, network })}</>;
});

export const MyTasksPage: React.FC = () => {
  if (process.env.NODE_ENV === 'development') console.count('RENDER MyTasksPage');
  const authSession = useAppStore((s) => s.authSession);
  const requirementsVersion = useAppStore((s) => s.requirementsSlice.version);
  const setActiveTab = useAppStore((state) => state.setActiveTab);
  const getRack = useAppStore((state) => state.getRack);
  const claimTaskForRack = useAppStore((state) => state.claimTaskForRack);
  const abandonTask = useAppStore((state) => state.abandonTask);
  const abandonTaskForCabling = useAppStore((state) => state.abandonTaskForCabling);
  const abandonTaskForNetwork = useAppStore((state) => state.abandonTaskForNetwork);
  const assignTaskToBuilder = useAppStore((state) => state.assignTaskToBuilder);
  const completeTask = useAppStore((state) => state.completeTask);
  const completeTaskForCabling = useAppStore((state) => state.completeTaskForCabling);
  const completeTaskForRack = useAppStore((state) => state.completeTaskForRack);
  const completeTaskForNetwork = useAppStore((state) => state.completeTaskForNetwork);
  const undoCompleteTask = useAppStore((state) => state.undoCompleteTask);
  const undoCompleteTaskForCabling = useAppStore((state) => state.undoCompleteTaskForCabling);
  const undoCompleteTaskForNetwork = useAppStore((state) => state.undoCompleteTaskForNetwork);
  const updateRack = useAppStore((state) => state.updateRack);
  const claimTaskForCabling = useAppStore((state) => state.claimTaskForCabling);
  const claimTaskForNetwork = useAppStore((state) => state.claimTaskForNetwork);
  
  const currentUserName = authSession?.user?.name || '';
  
  // Helper function to check if current user is in the assignedTo field (supports comma-separated list)
  const isUserAssigned = (assignedTo: string | undefined | null): boolean => {
    if (!assignedTo || !currentUserName) {
      return false;
    }
    
    const currentUserLower = currentUserName.toLowerCase().trim();
    
    // Parse builders from comma-, space-, or newline-separated list (so "builder1 builder2" and "builder1, builder2" both work)
    // Also handle legacy timestamped format for backward compatibility
    const builders = assignedTo
      .split(/[,\s\n]+/)
      .map(b => {
        // Extract builder name from timestamped format if present (backward compatibility)
        const match = b.match(/\[ASSIGNED\s*-\s*[^\]]+\]\s*\[TASK:\s*[^\]]+\]\s+([^\s(]+)/);
        return match ? match[1].trim() : b.trim();
      })
      .filter(b => b !== '');
    
    return builders.some(b => b.toLowerCase().trim() === currentUserLower);
  };
  
  const [selectedTaskType, setSelectedTaskType] = useState<string>('all');
  const [selectedStatus, setSelectedStatus] = useState<'all' | 'pending' | 'in-progress' | 'completed'>('all');
  const [sortBy, setSortBy] = useState<'priority' | 'status' | 'name' | 'position'>('priority');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [expandedTask, setExpandedTask] = useState<string | null>(null);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [selectedRackForOverview, setSelectedRackForOverview] = useState<string | null>(null);
  const [isRackOverviewOpen, setIsRackOverviewOpen] = useState(false);
  
  // Workflow notifier – loaded on first use (task completion / TPVR) to defer notification bundle
  const notifierRef = useRef<Awaited<ReturnType<typeof getWorkflowNotifier>> | null>(null);
  const getNotifier = useCallback(async () => {
    if (notifierRef.current) return notifierRef.current;
    const n = await getWorkflowNotifier();
    notifierRef.current = n;
    return n;
  }, []);

  // TPVR/workflow utils – loaded async so they're not in initial MyTasksPage bundle
  const [tvprUtils, setTvprUtils] = useState<{
    getTPVRFieldNames: (taskType: string, source?: string) => { verificationRequestedTo?: string; verifiedApproved: string; verificationStatus?: string; status: string; completedBy?: string; completedAt?: string; verifiedBy: string } | null;
    parseVerifiedBy: (value: string) => string[];
    parseVerifiedApproved: (value: string) => string[];
    countApprovalsFromRequired: (approved: string, required: string[]) => number;
  } | null>(null);
  const [resolveTPVRStateFn, setResolveTPVRStateFn] = useState<((task: any) => any) | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      import('../utils/tvprStrictUtils').then(m => m),
      import('../utils/tpvrWorkflowResolver').then(m => m),
    ]).then(([strict, resolver]) => {
      if (!cancelled) {
        setTvprUtils({
          getTPVRFieldNames: strict.getTPVRFieldNames,
          parseVerifiedBy: strict.parseVerifiedBy,
          parseVerifiedApproved: strict.parseVerifiedApproved,
          countApprovalsFromRequired: strict.countApprovalsFromRequired,
        });
        setResolveTPVRStateFn(() => resolver.resolveTPVRState);
      }
    });
    return () => { cancelled = true; };
  }, []);

  const [selectedBuilderForAssignment, setSelectedBuilderForAssignment] = useState<string>('');
  const [showCableMeasurements, setShowCableMeasurements] = useState(false);
  const [showSwitchInfo, setShowSwitchInfo] = useState(false);
  const [showBlockers, setShowBlockers] = useState(false);
  const [showLinks, setShowLinks] = useState(false);
  const [taskAssignmentModal, setTaskAssignmentModal] = useState<{
    isOpen: boolean;
    positionId: string;
    taskName: string;
    taskType: string;
    mappedTaskType: string;
    source?: string;
    assignedTo?: string;
    isClaimed: boolean;
  } | null>(null);
  const [cableMeasurements, setCableMeasurements] = useState({
    fiberLength: '',
    copperLengthOrange: '',
    copperCountOrange: '',
    copperLengthGreen: '',
    copperCountGreen: '',
  });
  const [rackSwitchInfo, setRackSwitchInfo] = useState({
    switch1Serial: '',
    switch2Serial: '',
    consoleSwitchSerial: '',
  });
  const [links, setLinks] = useState({
    rdpmLink: '',
    fireflyLink: '',
    boostLink: '',
    infraLink: '',
    createTicketLink: '',
  });
  const [networkBlocker, setNetworkBlocker] = useState<{
    idBlocker: boolean;
    blockerReason: string;
  }>({
    idBlocker: false,
    blockerReason: '',
  });
  const [undoReason, setUndoReason] = useState('');
  const [completionNotes, setCompletionNotes] = useState('');
  
  // TPVR state
  const [showTPVRSelection, setShowTPVRSelection] = useState(false);
  const [verifier1, setVerifier1] = useState('');
  const [verifier2, setVerifier2] = useState('');
  const [availableUsersForTPVR, setAvailableUsersForTPVR] = useState<Array<{ id: string; name: string; role?: string }>>([]);
  
  // Production safety: Prevent double-submission race conditions
  const [isCompletingTask, setIsCompletingTask] = useState(false);
  const [isUndoingTask, setIsUndoingTask] = useState(false);
  const [isClaimingTask, setIsClaimingTask] = useState(false);
  const [isAssigningTask, setIsAssigningTask] = useState(false);
  const [taskEscalations, setTaskEscalations] = useState<Record<string, 'Central-Ops Support (Boost)' | 'Transportation' | 'QA' | null>>({});
  const [taskRackStatuses, setTaskRackStatuses] = useState<Record<string, string>>({});
  const [editingBuilderName, setEditingBuilderName] = useState<Record<string, boolean>>({});
  const [builderNames, setBuilderNames] = useState<Record<string, {
    rackReceivedBy?: string;
    rackMoveBy?: string;
    podPairingBy?: string;
    torPatchBy?: string;
    tsHandoffBy?: string;
  }>>({});
  const [selectedTaskForDetail, setSelectedTaskForDetail] = useState<{ taskId: string; positionId: string; taskType: string } | null>(null);
  const [manualEntryOpen, setManualEntryOpen] = useState(false);
  const confirmationModal = useConfirmationModal();
  const inputModal = useInputModal();

  /** Returns true if the given task is completed (so user must undo before abandoning). */
  const isTaskCompleted = useCallback((
    source: string | undefined,
    positionId: string,
    taskType: string,
    cablingData: any[],
    networkData: any[],
    racksData: Record<string, any> | null
  ): boolean => {
    const posNorm = String(positionId ?? '').trim().toLowerCase();
    const stripPos = (p: string) => (p ?? '').toString().trim().toLowerCase().replace(/^cab-/, '');
    const taskNorm = (taskType ?? '').toString().trim().toLowerCase();
    const isCompleted = (s: string) => (s === 'completed' || (typeof s === 'string' && s.toLowerCase().trim() === 'completed'));
    if (source === 'cabling') {
      const cablingItem = (cablingData || []).find((c: any) => stripPos((c.positionId || c.position || c.rackId || '') as string) === stripPos(posNorm));
      if (!cablingItem) return false;
      const mapping = cablingTaskMappingsForIsland.find(m => m.taskType === taskNorm || m.taskType === taskType);
      if (!mapping) return false;
      const status = (cablingItem as any)[mapping.statusField];
      return isCompleted(status);
    }
    if (source === 'network') {
      const net = (networkData || []).find((n: any) => stripPos((n.positionId || n.position || n.rackId || '') as string) === stripPos(posNorm));
      if (!net) return false;
      if (taskNorm === 'network-rack-receive' || taskType === 'network-rack-receive') {
        const s = (net as any).networkRackStatus ?? (net as any)['Network Rack Status'];
        return isCompleted(s);
      }
      if (taskNorm === 'rack-landing-rack-move' || taskType === 'rack-landing-rack-move') {
        const s = (net as any).networkRackMovedByStatus ?? (net as any)['Network Rack Moved By Status'];
        return isCompleted(s);
      }
      return false;
    }
    if (source === 'rack-task' || source === 'rack-receiving') {
      const rackByKey = racksData && (racksData as any)[positionId];
      const rackFromFind = racksData ? Object.values(racksData).find((r: any) => stripPos((r.positionId || r.position || '') as string) === stripPos(posNorm)) : undefined;
      const rack = rackByKey ?? rackFromFind;
      if (!rack) return false;
      const mapping = newRackTaskMappingsForIsland.find(m => m.taskType === taskNorm || m.taskType === taskType || m.unifiedTaskType === taskType);
      if (!mapping) return false;
      const status = (rack as any)[mapping.statusField] ?? (rack as any)[camelCaseToSpaceSeparatedForIsland(mapping.statusField)];
      return isCompleted(status);
    }
    return false;
  }, []);
  const [selectedTaskForEntry, setSelectedTaskForEntry] = useState<{
    taskType: 'rack-receiving' | 'cable-running' | 'cable-staging' | 'blockers' | 'general';
    positionId: string;
    taskName: string;
    mappedTaskType: string;
    source?: string;
  } | null>(null);
  
  // Add Builder Modal State
  const [addBuilderModal, setAddBuilderModal] = useState<{
    isOpen: boolean;
    positionId: string;
    taskName: string;
    taskType: string;
    mappedTaskType: string;
    source?: string;
    currentBuilders: string[];
  } | null>(null);
  const [newBuilderName, setNewBuilderName] = useState<string>('');
  
  // Completion modal state for tasks that need notes and blockers
  const [tpvrModal, setTPVRModal] = useState<{
    isOpen: boolean;
    positionId: string;
    taskName: string;
    taskType?: string;
    source?: string;
  } | null>(null);

  const [completionModal, setCompletionModal] = useState<{
    isOpen: boolean;
    positionId: string;
    taskName: string;
    taskType: string;
    mappedTaskType: string;
    source?: string;
  } | null>(null);

  // TPVR modal state removed - now handled via notifications

  const [abandonModal, setAbandonModal] = useState<{
    isOpen: boolean;
    positionId: string;
    taskName: string;
    source?: 'cabling' | 'rack-task' | 'rack-receiving' | 'network';
    taskType: string;
    mappedTaskType?: string;
    onConfirm: (blockers: {
      blockedOnFiber: boolean;
      blockedOnOrangeCopper: boolean;
      blockedOnGreenCopper: boolean;
      blockerReason: string;
    }) => Promise<void>;
  }>({
    isOpen: false,
    positionId: '',
    taskName: '',
    source: 'cabling',
    taskType: '',
    mappedTaskType: '',
    onConfirm: async () => {},
  });
  const [undoModal, setUndoModal] = useState<{
    isOpen: boolean;
    positionId: string;
    taskName: string;
    taskType: string;
    mappedTaskType: string;
    source?: string;
  } | null>(null);

  // Lock body scroll when View Rack, Assign, Abandon, or other modals are open
  const isAnyModalOpen = isRackOverviewOpen || (taskAssignmentModal?.isOpen ?? false) || abandonModal.isOpen ||
    completionModal?.isOpen || tpvrModal?.isOpen || (undoModal?.isOpen ?? false);
  useEffect(() => {
    if (isAnyModalOpen) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = prev || ''; };
    }
  }, [isAnyModalOpen]);

  // Builder options for assignment dropdown: useMemo + useDeferredValue to avoid dropdown freeze (heavy list). Read from store (TaskListDataIsland is the subscriber).
  const builderOptionsList = useMemo(() => {
    const state = useAppStore.getState();
    const list = (state.usersSlice?.data ?? []) as any[];
    return list
      .filter((b: any) => (b.role === 'builder' || b.role === 'Builder'))
      .map((b: any) => ({
        id: b.id || b.name,
        name: b.name,
        role: b.role || 'builder'
      }));
  }, [refreshTrigger]);
  const deferredBuilderOptions = useDeferredValue(builderOptionsList);

  // TPVR users from store only (kernel populates cabling).
  const usersPreloadRef = useRef(false);
  useEffect(() => {
    if (usersPreloadRef.current) return;
    usersPreloadRef.current = true;
    const cached = useAppStore.getState().usersSlice?.data ?? [];
    if (cached.length > 0) {
      const users = cached.map((u: any) => ({
        id: u.id || u.userId || u.name || '',
        name: u.name || '',
        role: u.role,
      })).filter((u: any) => u.id && u.name);
      setAvailableUsersForTPVR(users);
    }
  }, []);

  useEffect(() => {
    if (completionModal && completionModal.isOpen) {
      const state = useAppStore.getState();
      const cabling = (state.cablingSlice?.data ?? []) as any[];
      const network = (state.networkSlice?.data ?? []) as any[];
      const list = (state.usersSlice?.data ?? []) as any[];
      const usersForTPVR = list.map((u: any) => ({
        id: u.id || u.userId || u.name || '',
        name: u.name || '',
        role: u.role,
      })).filter((u: any) => u.id && u.name);
      setAvailableUsersForTPVR(usersForTPVR);
      
      // Auto-expand TPVR selection if TPVR is required
      const taskTypeForTPVR = completionModal.mappedTaskType || completionModal.taskType || '';
      const needsTPVR = requiresTPVR(taskTypeForTPVR, completionModal.source || 'cabling');
      if (needsTPVR) {
        setShowTPVRSelection(true);
      } else {
        setShowTPVRSelection(false);
      }
      
      // Reset verifiers when modal opens
      setVerifier1('');
      setVerifier2('');
      // Initialize links and blockers when modal opens
      let hasExistingBlocker = false;
      
      if (completionModal.source === 'cabling') {
        const cablingRecord = cabling.find((c: any) => {
          const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
          return cPositionId === completionModal.positionId;
        });
        if (cablingRecord) {
          // Initialize links from cabling record
          setLinks({
            rdpmLink: (cablingRecord as any).rdpmLink || (cablingRecord as any).rdpm || '',
            fireflyLink: (cablingRecord as any).fireflyLink || (cablingRecord as any).firefly || '',
            boostLink: (cablingRecord as any).boostWfLink || (cablingRecord as any).boostLink || '',
            infraLink: '',
            createTicketLink: '',
          });
          
          // Initialize cable measurements
          setCableMeasurements({
            fiberLength: (cablingRecord as any).fiberLength || (cablingRecord as any)['Fiber Length'] || '',
            copperLengthOrange: (cablingRecord as any).copperLengthOrange || (cablingRecord as any)['Copper Length (Orange)'] || '',
            copperCountOrange: (cablingRecord as any).copperCountOrange || (cablingRecord as any)['Copper Count (Orange)'] || '',
            copperLengthGreen: (cablingRecord as any).copperLengthGreen || (cablingRecord as any)['Copper Length (Green)'] || '',
            copperCountGreen: (cablingRecord as any).copperCountGreen || (cablingRecord as any)['Copper Count (Green)'] || '',
          });
          
          const blockedOnFiber = (cablingRecord as any).blockedOnFiber || (cablingRecord as any)['Blocked on Fiber?'] === 'Yes' || (cablingRecord as any)['Blocked on Fiber?'] === true;
          const blockedOnOrangeCopper = (cablingRecord as any).blockedOnOrangeCopper || (cablingRecord as any)['Blocked on Orange Copper?'] === 'Yes' || (cablingRecord as any)['Blocked on Orange Copper?'] === true;
          const blockedOnGreenCopper = (cablingRecord as any).blockedOnGreenCopper || (cablingRecord as any)['Blocked on Green Copper?'] === 'Yes' || (cablingRecord as any)['Blocked on Green Copper?'] === true;
          hasExistingBlocker = blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper;
          
          // Set checkbox states and button visibility after DOM is ready
          setTimeout(() => {
            const blockedOnFiberCheckbox = document.getElementById('blocked-on-fiber') as HTMLInputElement;
            const blockedOnOrangeCopperCheckbox = document.getElementById('blocked-on-orange-copper') as HTMLInputElement;
            const blockedOnGreenCopperCheckbox = document.getElementById('blocked-on-green-copper') as HTMLInputElement;
            const completeButton = document.getElementById('complete-task-button') as HTMLButtonElement;
            const saveBlockersButton = document.getElementById('save-blockers-button') as HTMLButtonElement;
            
            if (blockedOnFiberCheckbox) blockedOnFiberCheckbox.checked = blockedOnFiber;
            if (blockedOnOrangeCopperCheckbox) blockedOnOrangeCopperCheckbox.checked = blockedOnOrangeCopper;
            if (blockedOnGreenCopperCheckbox) blockedOnGreenCopperCheckbox.checked = blockedOnGreenCopper;
            
            if (completeButton) completeButton.classList.toggle('hidden', hasExistingBlocker);
            if (saveBlockersButton) saveBlockersButton.classList.toggle('hidden', !hasExistingBlocker);
          }, 50);
        }
      } else if (completionModal.source === 'network') {
        // For network tasks
        const networkRecord = network?.find((n: any) => {
          const nPositionId = n.positionId || n.position || n.rackId || '';
          return nPositionId === completionModal.positionId;
        });
        
        if (networkRecord) {
          // Initialize links from network record
          setLinks({
            rdpmLink: '',
            fireflyLink: '',
            boostLink: (networkRecord as any).boost || (networkRecord as any).boostLink || '',
            infraLink: (networkRecord as any).infra || (networkRecord as any).infraLink || '',
            createTicketLink: (networkRecord as any).tickets || (networkRecord as any).ticketsLink || '',
          });
          
          // Initialize network blocker state
          const existingIdBlocker = (networkRecord as any).idBlocker || (networkRecord as any).Blocker || false;
          
          // Extract blocker reason from notes if it exists (format: [BLOCKER REASON]: reason text)
          let existingBlockerReason = '';
          const networkNotes = (networkRecord as any).notes || (networkRecord as any).Notes || '';
          if (networkNotes) {
            const blockerReasonMatch = networkNotes.match(/\[BLOCKER REASON\]:\s*(.+?)(?:\n|$)/);
            if (blockerReasonMatch) {
              existingBlockerReason = blockerReasonMatch[1].trim();
            }
          }
          
          setNetworkBlocker({
            idBlocker: existingIdBlocker,
            blockerReason: existingBlockerReason,
          });
          
          // Initialize switch information (empty for network tasks)
          setRackSwitchInfo({
            switch1Serial: '',
            switch2Serial: '',
            consoleSwitchSerial: '',
          });
          
          // Initialize cable measurements (empty for network tasks)
          setCableMeasurements({
            fiberLength: '',
            copperLengthOrange: '',
            copperCountOrange: '',
            copperLengthGreen: '',
            copperCountGreen: '',
          });
        }
      } else {
        // For rack tasks
        const rack = getRack(completionModal.positionId);
        if (rack) {
          // Initialize links from rack record
          setLinks({
            rdpmLink: (rack as any).rdpmLink || (rack as any).rdpm || '',
            fireflyLink: '',
            boostLink: (rack as any).boostLink || (rack as any).boostWfLink || '',
            infraLink: (rack as any).infraLink || '',
            createTicketLink: (rack as any).createTicketLink || '',
          });
          
          // Initialize switch information from rack record
          setRackSwitchInfo({
            switch1Serial: (rack as any).switch1Serial || (rack as any)['Switch 1 Serial'] || '',
            switch2Serial: (rack as any).switch2Serial || (rack as any)['Switch 2 Serial'] || '',
            consoleSwitchSerial: (rack as any).consoleSerial || (rack as any)['Console Switch Serial'] || '',
          });
          
          // Initialize cable measurements (empty for rack tasks)
          setCableMeasurements({
            fiberLength: '',
            copperLengthOrange: '',
            copperCountOrange: '',
            copperLengthGreen: '',
            copperCountGreen: '',
          });
          
          hasExistingBlocker = rack.blockedOnFiber || rack.blockedOnOrangeCopper || rack.blockedOnGreenCopper || false;
          
          // Set checkbox states and button visibility after DOM is ready
          setTimeout(() => {
            const blockedOnFiberCheckbox = document.getElementById('blocked-on-fiber') as HTMLInputElement;
            const blockedOnOrangeCopperCheckbox = document.getElementById('blocked-on-orange-copper') as HTMLInputElement;
            const blockedOnGreenCopperCheckbox = document.getElementById('blocked-on-green-copper') as HTMLInputElement;
            const completeButton = document.getElementById('complete-task-button') as HTMLButtonElement;
            const saveBlockersButton = document.getElementById('save-blockers-button') as HTMLButtonElement;
            
            if (blockedOnFiberCheckbox) blockedOnFiberCheckbox.checked = rack.blockedOnFiber || false;
            if (blockedOnOrangeCopperCheckbox) blockedOnOrangeCopperCheckbox.checked = rack.blockedOnOrangeCopper || false;
            if (blockedOnGreenCopperCheckbox) blockedOnGreenCopperCheckbox.checked = rack.blockedOnGreenCopper || false;
            
            if (completeButton) completeButton.classList.toggle('hidden', hasExistingBlocker);
            if (saveBlockersButton) saveBlockersButton.classList.toggle('hidden', !hasExistingBlocker);
          }, 50);
        }
      }
    } else {
      // Reset links and measurements when modal closes
      setLinks({
        rdpmLink: '',
        fireflyLink: '',
        boostLink: '',
        infraLink: '',
        createTicketLink: '',
      });
      setCableMeasurements({
        fiberLength: '',
        copperLengthOrange: '',
        copperCountOrange: '',
        copperLengthGreen: '',
        copperCountGreen: '',
      });
      setRackSwitchInfo({
        switch1Serial: '',
        switch2Serial: '',
        consoleSwitchSerial: '',
      });
      setShowCableMeasurements(false);
      setShowSwitchInfo(false);
      setShowBlockers(false);
      setShowLinks(false);
      setNetworkBlocker({
        idBlocker: false,
        blockerReason: '',
      });
      setCompletionNotes('');
      // Reset TPVR state when modal closes
      setShowTPVRSelection(false);
      setVerifier1('');
      setVerifier2('');
    }
  }, [completionModal, getRack]);

  // Helper function to determine if a task requires manual entry
  const requiresManualEntry = (taskType: string, source?: string): 'rack-receiving' | 'cable-running' | 'cable-staging' | 'blockers' | 'general' | null => {
    // Rack tasks should use completion modal (popup), not manual entry panel
    if (source === 'rack-task' || source === 'rack-receiving') {
      return null; // Use completion modal for all rack tasks
    }
    // Only 'copper-fiber-running' task requires cable measurements (fiber length, copper length, copper count)
    if (taskType === 'copper-fiber-running') {
      return 'cable-running';
    }
    // 'cable-staging' task allows editing copper count/length (orange and green)
    if (taskType === 'cable-staging') {
      return 'cable-staging';
    }
    // All other tasks will show completion modal with notes and blockers
    return null;
  };

  // Helper function to compute display task name for completion modal (for network tasks)
  const getCompletionModalDisplayTaskName = (): string => {
    if (!completionModal) return '';
    
    // For network tasks, dynamically determine the current task name
    if (completionModal.source === 'network' && completionModal.positionId) {
      const networkData = useAppStore.getState().networkSlice?.data ?? [];
      const networkRecord = networkData.find((n: any) => {
        const nPositionId = n.positionId || n.position || n.rackId || '';
        return nPositionId === completionModal.positionId;
      });
      
      if (networkRecord) {
        const networkMovedByAssignedTo = networkRecord.networkRackMovedByAssignedTo || 
                                         (networkRecord as any).networkRackMovedByAssignedTo ||
                                         (networkRecord as any)['Network Rack Moved By Assigned To'] ||
                                         null;
        const networkMovedByStatus = networkRecord.networkRackMovedByStatus || (networkRecord as any).networkRackMovedByStatus || 'pending';
        const networkReceiveStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received || 'pending';
        
        const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                 networkMovedByAssignedTo !== null && 
                                 networkMovedByAssignedTo !== undefined &&
                                 String(networkMovedByAssignedTo).trim() !== '';
        const isMoveTaskInProgress = networkMovedByStatus === 'in_progress' || networkMovedByStatus === 'in-progress' || networkMovedByStatus === 'IN_PROGRESS';
        const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus?.toLowerCase() === 'completed';
        const isReceiveTaskCompleted = networkReceiveStatus === 'completed' || networkReceiveStatus?.toLowerCase() === 'completed' || 
                                       (typeof networkReceiveStatus === 'string' && networkReceiveStatus.toLowerCase() === 'completed');
        
        // Determine current task name based on mappedTaskType or network state
        if (completionModal.mappedTaskType === 'rack-landing-rack-move' || 
            isMoveTaskClaimed || isMoveTaskInProgress || isMoveTaskCompleted || 
            (isReceiveTaskCompleted && !isMoveTaskCompleted)) {
          // Move task is active
          return networkRecord.networkRackMovedByTaskName || (networkRecord as any).networkRackMovedByTaskName || 'Network Rack Moved By';
        } else {
          // Receive task is active
          return 'Network Rack Receive';
        }
      }
    }
    // For other task types, use the modal's taskName
    return completionModal.taskName;
  };

  // Handler to close completion modal
  const handleCompletionModalClose = useCallback(() => {
    setCompletionModal(null);
    setShowCableMeasurements(false);
    setShowSwitchInfo(false);
    setShowLinks(false);
    setCompletionNotes('');
  }, []);

  // Handler for cabling blocker checkbox changes (preserves DOM manipulation for UI state)
  const handleCablingBlockerChange = useCallback((blockerId: 'blocked-on-fiber' | 'blocked-on-orange-copper' | 'blocked-on-green-copper', checked: boolean) => {
    // This is handled by the DOM manipulation in the modal component
    // We keep this callback for consistency but the actual state is managed via DOM
  }, []);

  // Handler to save blockers without completing task (for cabling tasks)
  const handleSaveBlockers = useCallback(async () => {
    if (!completionModal) return;
    
    const blockerReasonInput = document.getElementById('blocker-reason') as HTMLTextAreaElement;
    const blockedOnFiber = (document.getElementById('blocked-on-fiber') as HTMLInputElement)?.checked || false;
    const blockedOnOrangeCopper = (document.getElementById('blocked-on-orange-copper') as HTMLInputElement)?.checked || false;
    const blockedOnGreenCopper = (document.getElementById('blocked-on-green-copper') as HTMLInputElement)?.checked || false;
    const blockerReason = blockerReasonInput ? blockerReasonInput.value.trim() : '';
    
    try {
      // For cabling tasks, save blockers to cabling record
      if (completionModal.source === 'cabling') {
        const { dataService } = await getDataService();
        const cablingData = useAppStore.getState().cablingSlice?.data ?? [];
        const cablingRecord = cablingData.find((c: any) => {
          const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
          return cPositionId === completionModal.positionId;
        });
        
        if (cablingRecord) {
          const cablingUpdate: any = {
            ...cablingRecord,
            blockedOnFiber: blockedOnFiber,
            blockedOnOrangeCopper: blockedOnOrangeCopper,
            blockedOnGreenCopper: blockedOnGreenCopper,
          };
          if (blockerReason) {
            cablingUpdate.blockerReason = blockerReason;
          }
          
          // Update cablingStatus based on blockers or current task
          if (blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper) {
            // If any blocker is set, set status to "Cables Blocked"
            cablingUpdate.cablingStatus = 'Cables Blocked';
          } else {
            // If blockers are cleared, determine status based on current active task
            // Check which task is currently in progress or pending
            const labelPrintingStatus = (cablingRecord as any).labelPrintingStatus || (cablingRecord as any)['Label Printing Status'];
            const cableStagingStatus = (cablingRecord as any).cableStagingStatus || (cablingRecord as any)['Cable Staging Status'];
            const cableLabelingStatus = (cablingRecord as any).cableLabelingStatus || (cablingRecord as any)['Cable Labeling Status'];
            const copperFiberRunningStatus = (cablingRecord as any).copperFiberRunningStatus || (cablingRecord as any)['Copper Fiber Running Status'];
            const brickPatchingStatus = (cablingRecord as any).brickPatchingStatus || (cablingRecord as any)['Brick Patching Status'];
            const fusionRackPatchingStatus = (cablingRecord as any).fusionRackPatchingStatus || (cablingRecord as any)['Fusion Rack Patching Status'];
            
            // Determine current task based on status
            if (labelPrintingStatus === 'in_progress' || labelPrintingStatus === 'pending') {
              cablingUpdate.cablingStatus = 'Pending Labeling';
            } else if (cableStagingStatus === 'in_progress' || cableStagingStatus === 'pending' || 
                       cableLabelingStatus === 'in_progress' || cableLabelingStatus === 'pending' ||
                       copperFiberRunningStatus === 'in_progress' || copperFiberRunningStatus === 'pending') {
              cablingUpdate.cablingStatus = 'Pending Cable Run';
            } else if (brickPatchingStatus === 'in_progress' || brickPatchingStatus === 'pending') {
              cablingUpdate.cablingStatus = 'Pending Brick Patch';
            } else if (fusionRackPatchingStatus === 'in_progress' || fusionRackPatchingStatus === 'pending') {
              cablingUpdate.cablingStatus = 'Pending Firefly WF';
            } else if (fusionRackPatchingStatus === 'completed') {
              cablingUpdate.cablingStatus = 'Completed';
            }
            // If all tasks are completed, status should already be "Completed"
          }
          
          // Ensure position and id are preserved
          if (!cablingUpdate.position) {
            cablingUpdate.position = (cablingRecord as any).position || cablingRecord.positionId || (cablingRecord as any).rackId || completionModal.positionId;
          }
          if (!cablingUpdate.positionId) {
            cablingUpdate.positionId = cablingRecord.positionId || (cablingRecord as any).position || (cablingRecord as any).rackId || completionModal.positionId;
          }
          if (!cablingUpdate.id) {
            cablingUpdate.id = cablingRecord.id || `CAB-${cablingUpdate.position || cablingUpdate.positionId}`;
          }
          
          await dataService.saveCabling(cablingUpdate);
          console.log('✅ Blockers saved successfully!');
          setRefreshTrigger(prev => prev + 1);
          setCompletionModal(null); // Close modal after saving blockers
        }
      }
      // Note: Save Blockers button only appears for cabling tasks, so rack task code is not needed here
    } catch (error) {
      console.error('Error saving blockers:', error);
      console.error('Failed to save blockers');
    }
  }, [completionModal, setRefreshTrigger]);

  // Handler to open TPVR modal when Complete is clicked and TPVR is required
  const handleOpenTPVR = useCallback(() => {
    if (!completionModal) return;
    
    const taskTypeForTPVR = completionModal.mappedTaskType || completionModal.taskType || '';
    const needsTPVR = requiresTPVR(taskTypeForTPVR, completionModal.source || 'cabling');
    
    if (needsTPVR) {
      // Open TPVR modal instead of completing
      setTPVRModal({
        isOpen: true,
        positionId: completionModal.positionId,
        taskName: completionModal.taskName,
        taskType: taskTypeForTPVR,
        source: completionModal.source,
      });
    }
  }, [completionModal, requiresTPVR]);

  // Handler when user confirms two verifiers in TPVR modal: call store to request verification and send notifications to both
  const handleTpvrConfirm = useCallback(
    async (verifier1: string, verifier2: string) => {
      if (!tpvrModal?.isOpen || !tpvrModal.positionId || !tpvrModal.taskType) {
        setTPVRModal(null);
        setCompletionModal(null);
        return;
      }
      const { positionId, taskType, source } = tpvrModal;
      try {
        if (source === 'cabling') {
          await completeTaskForCabling(positionId, taskType, currentUserName, verifier1.trim(), verifier2.trim());
        } else if (source === 'network') {
          const networkTaskType: 'network-rack-receive' | 'rack-landing-rack-move' =
            taskType === 'rack-landing-rack-move' ? 'rack-landing-rack-move' : 'network-rack-receive';
          await completeTaskForNetwork(positionId, networkTaskType, currentUserName, verifier1.trim(), verifier2.trim());
        } else if (source === 'rack' || source === 'rack-task' || source === 'rack-receiving') {
          await completeTaskForRack(positionId, taskType, currentUserName, verifier1.trim(), verifier2.trim());
        } else {
          await completeTaskForCabling(positionId, taskType, currentUserName, verifier1.trim(), verifier2.trim());
        }
        notifyTpvrSubmitted({ poc1: verifier1.trim(), poc2: verifier2.trim() });
      } catch (err) {
        console.error('❌ [MyTasksPage] TPVR confirm failed:', err);
        throw err;
      } finally {
        setTPVRModal(null);
        setCompletionModal(null);
        setRefreshTrigger((prev) => prev + 1);
      }
    },
    [tpvrModal, currentUserName, completeTaskForCabling, completeTaskForRack, completeTaskForNetwork]
  );

  // Handler to complete task (called when TPVR is NOT required, or after TPVR is submitted)
  const handleCompleteTask = useCallback(async () => {
    console.log(`🚀 [handleCompleteTask] FUNCTION CALLED`, {
      hasCompletionModal: !!completionModal,
      isCompletingTask,
      completionModal: completionModal ? {
        positionId: completionModal.positionId,
        taskType: completionModal.taskType,
        mappedTaskType: completionModal.mappedTaskType,
        source: completionModal.source,
      } : null,
    });
    
    if (!completionModal) {
      console.warn('⚠️ [handleCompleteTask] No completion modal - returning early');
      return;
    }
    
    // Production safety: Prevent double-submission
    if (isCompletingTask) {
      console.warn('⚠️ [handleCompleteTask] Already completing task - ignoring duplicate click');
      return; // Already processing, ignore duplicate click
    }
    
    // Use state for notes (controlled input)
    const newNotes = completionNotes.trim();
    console.log(`🔍 [handleCompleteTask] Notes check:`, {
      notesLength: newNotes.length,
      notes: newNotes.substring(0, 50),
      hasNotes: !!newNotes,
    });
    
    if (!newNotes) {
      console.warn('⚠️ [handleCompleteTask] Notes are required - returning early');
      if (import.meta.env.DEV) {
        console.warn('Notes are required to complete this task.');
      }
      return;
    }
    
    console.log(`✅ [handleCompleteTask] Notes validated, setting isCompletingTask = true`);
    setIsCompletingTask(true);
    
    // Read blockers from DOM (preserving original behavior)
    const blockerReasonInput = document.getElementById('blocker-reason') as HTMLTextAreaElement;
    const blockedOnFiber = (document.getElementById('blocked-on-fiber') as HTMLInputElement)?.checked || false;
    const blockedOnOrangeCopper = (document.getElementById('blocked-on-orange-copper') as HTMLInputElement)?.checked || false;
    const blockedOnGreenCopper = (document.getElementById('blocked-on-green-copper') as HTMLInputElement)?.checked || false;
    
    // Check if any blocker is checked - if so, prevent completion
    console.log(`🔍 [handleCompleteTask] Blocker check:`, {
      blockedOnFiber,
      blockedOnOrangeCopper,
      blockedOnGreenCopper,
      hasBlocker: blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper,
    });
    
    if (blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper) {
      const blockers = [];
      if (blockedOnFiber) blockers.push('Fiber');
      if (blockedOnOrangeCopper) blockers.push('Orange Copper');
      if (blockedOnGreenCopper) blockers.push('Green Copper');
      
      console.warn(`⚠️ [handleCompleteTask] Cannot complete task: This task is blocked on ${blockers.join(', ')}. Please resolve the blocker before completing the task.`);
      setIsCompletingTask(false);
      return;
    }
    
    console.log(`✅ [handleCompleteTask] No blockers, proceeding...`);
    
    const blockerReason = blockerReasonInput ? blockerReasonInput.value.trim() : '';
    
    console.log(`🔍 [handleCompleteTask] Starting try block, source:`, completionModal.source);
    
    try {
      // TEMPORARILY SKIP notes save - the import is hanging
      // Go directly to TPVR check and completeTaskForCabling
      // Notes can be saved later by completeTaskForCabling if needed
      if (completionModal.source === 'cabling') {
        console.log(`🔍 [handleCompleteTask] Processing cabling task...`);
        console.log(`⚠️ [handleCompleteTask] SKIPPING notes save step - going directly to TPVR check`);
        console.log(`⚠️ [handleCompleteTask] Notes will be handled by completeTaskForCabling if needed`);
        
        // Check if TPVR is required before completing
        console.log(`🔍 [handleCompleteTask] About to check TPVR requirements...`);
        console.log(`🔍 [handleCompleteTask] Current state:`, {
          hasCompletionModal: !!completionModal,
          modalPositionId: completionModal?.positionId,
          modalMappedTaskType: completionModal?.mappedTaskType,
          modalSource: completionModal?.source,
        });
        const taskTypeForTPVR = completionModal.mappedTaskType || completionModal.taskType || '';
        const needsTPVR = requiresTPVR(taskTypeForTPVR, completionModal.source || 'cabling');
        
        // CRITICAL: Use verifiers passed from modal callback, fallback to state
        // This avoids React state batching issues where state might not be updated yet
        const currentVerifier1 = modalVerifier1 || verifier1 || '';
        const currentVerifier2 = modalVerifier2 || verifier2 || '';
        
        console.log(`🔍 [handleCompleteTask] TPVR check:`, {
          taskTypeForTPVR,
          needsTPVR,
          modalVerifier1,
          modalVerifier2,
          stateVerifier1: verifier1,
          stateVerifier2: verifier2,
          finalVerifier1: currentVerifier1,
          finalVerifier2: currentVerifier2,
          verifier1Empty: !currentVerifier1,
          verifier2Empty: !currentVerifier2,
          verifiersSame: currentVerifier1 === currentVerifier2,
        });
        
        if (needsTPVR) {
          // Validate verifiers are selected
          if (!currentVerifier1 || !currentVerifier2 || currentVerifier1 === currentVerifier2) {
            console.error('❌ [handleCompleteTask] TPVR validation failed:', {
              verifier1: currentVerifier1,
              verifier2: currentVerifier2,
              verifier1Empty: !currentVerifier1,
              verifier2Empty: !currentVerifier2,
              verifiersSame: currentVerifier1 === currentVerifier2,
              stateVerifier1: verifier1,
              stateVerifier2: verifier2,
              error: 'TPVR requires two different verifiers to be selected',
            });
            if (import.meta.env.DEV) {
              console.warn('⚠️ TPVR requires two different verifiers to be selected');
            }
            setIsCompletingTask(false);
            return;
          }
          
          try {
            const modalPositionId = completionModal.positionId;
            const modalMappedTaskType = completionModal.mappedTaskType;
            const modalSource = completionModal.source || 'cabling';
            
            console.log(`🚀 [handleCompleteTask] About to call completeTaskForCabling:`, {
              modalPositionId,
              modalMappedTaskType,
              currentUserName,
              verifier1: currentVerifier1,
              verifier2: currentVerifier2,
              modalSource,
              hasCompleteTaskForCabling: !!completeTaskForCabling,
            });
            
            // DON'T close modal yet - wait for mutation to complete
            // This ensures the UI shows the correct state during the mutation
            
            // Use the store completion function which handles TPVR correctly
            // This will set status to pending-verification, create notifications, and save to DynamoDB
            console.log(`🚀 [MyTasksPage] Calling completeTaskForCabling with:`, {
              modalPositionId,
              modalMappedTaskType,
              currentUserName,
              verifier1: currentVerifier1,
              verifier2: currentVerifier2,
              modalSource,
            });
            
            if (modalSource === 'cabling' && completeTaskForCabling) {
              console.log(`✅ [handleCompleteTask] Calling completeTaskForCabling NOW...`);
              try {
                await completeTaskForCabling(modalPositionId, modalMappedTaskType, currentUserName, currentVerifier1, currentVerifier2);
                console.log(`✅ [handleCompleteTask] completeTaskForCabling returned successfully`);
                
                // Reset loading state before closing modal
                setIsCompletingTask(false);
                
                // Only close modal after successful mutation
                setCompletionModal(null);
                setVerifier1('');
                setVerifier2('');
                setShowTPVRSelection(false);
                setRefreshTrigger(prev => prev + 1);
                
                if (import.meta.env.DEV) {
                  console.log('✅ TPVR verification requested. Task status set to pending-verification. Waiting for verifiers to approve.');
                }
              } catch (error) {
                console.error('❌ [handleCompleteTask] Error in completeTaskForCabling:', error);
                // Reset loading state on error - don't close modal to let user retry
                setIsCompletingTask(false);
                // Don't rethrow - let user see the error and retry
              }
            } else if ((modalSource === 'rack-task' || modalSource === 'rack-receiving') && completeTaskForRack) {
              await completeTaskForRack(modalPositionId, modalMappedTaskType, currentUserName, verifier1, verifier2);
              setRefreshTrigger(prev => prev + 1);
              
              if (import.meta.env.DEV) {
                console.log('✅ TPVR verification requested. Task status set to pending-verification. Waiting for verifiers to approve.');
              }
            } else if (modalSource === 'network' && completeTaskForNetwork) {
              await completeTaskForNetwork(
                modalPositionId,
                modalMappedTaskType as 'network-rack-receive' | 'rack-landing-rack-move',
                currentUserName,
                verifier1,
                verifier2
              );
              setRefreshTrigger(prev => prev + 1);
              
              if (import.meta.env.DEV) {
                console.log('✅ TPVR verification requested. Task status set to pending-verification. Waiting for verifiers to approve.');
              }
            }
            
            setIsCompletingTask(false);
          } catch (error) {
            console.error('Error requesting TPVR verification:', error);
            setIsCompletingTask(false);
            // Don't close modal on error - let user retry
            setCompletionModal({
              ...completionModal,
              isOpen: true,
            });
          }
          
          return; // Don't complete yet - wait for TPVR approval
        }
        
        // Close completion modal immediately and trigger immediate UI refresh
        const modalPositionId = completionModal.positionId;
        const modalMappedTaskType = completionModal.mappedTaskType;
        const modalSource = completionModal.source || 'cabling';
        setCompletionModal(null);
        
        // Complete the task - AWAIT properly
        if (completeTaskForCabling) {
          try {
            const result = await completeTaskForCabling(modalPositionId, modalMappedTaskType, currentUserName);
            
            // Single refresh after mutation settles
            setRefreshTrigger(prev => prev + 1);
            notifyComplete();
            
            // Notify about next task instead of opening modal directly
            if (result && result.hasNextTask && result.nextTaskType && result.nextTaskName) {
              // Check if next task is already completed (urgency task completed out of order)
              if (result.nextTaskStatus === 'completed' || result.nextTaskStatus === 'COMPLETED') {
                // Next task is already completed - send TASK_COMPLETED notification instead
                const { useNotificationStore } = await import('../store/notificationStore');
                const notificationStore = useNotificationStore.getState();
                
                // Get who completed the next task (if available)
                const store = useAppStore.getState();
                const cabling = store.cablingSlice.data.find((c: any) => 
                  (c.positionId === modalPositionId || c.position === modalPositionId || c.rackId === modalPositionId)
                );
                
                if (cabling) {
                  const nextTaskCompletedByField = `${result.nextTaskType.replace(/-/g, '')}CompletedBy`;
                  const nextTaskCompletedBy = (cabling as any)[nextTaskCompletedByField] || 
                                            (cabling as any)[nextTaskCompletedByField.replace(/([A-Z])/g, ' $1').trim()] ||
                                            currentUserName;
                  
                  notificationStore.addNotificationForUser(nextTaskCompletedBy, {
                    type: 'TASK_COMPLETED',
                    title: 'Task Already Completed',
                    message: `Next task "${result.nextTaskName}" at position ${modalPositionId} was already completed (urgency task)`,
                    positionId: modalPositionId,
                    taskId: `${modalPositionId}-${result.nextTaskType}`,
                    payload: {
                      positionId: modalPositionId,
                      taskType: result.nextTaskType,
                      taskName: result.nextTaskName,
                      source: 'cabling',
                      completedBy: nextTaskCompletedBy,
                      wasUrgencyTask: true,
                    },
                  });
                  
                  console.log(`📬 [MyTasksPage] Next task "${result.nextTaskName}" is already completed - sent TASK_COMPLETED notification`);
                }
              } else {
                getNotifier().then((n) => n.notifyNextTask({
                  positionId: modalPositionId,
                  nextTaskType: result.nextTaskType,
                  nextTaskName: result.nextTaskName,
                  currentBuilder: currentUserName,
                  source: 'cabling',
                }));
              }
            } else {
              if (import.meta.env.DEV) {
                console.log('✅ Task completed successfully!');
              }
            }
          } catch (error) {
            console.error('Error completing cabling task:', error);
            setRefreshTrigger(prev => prev + 1);
          }
        }
      } else {
        // For rack/network tasks
        // Close completion modal immediately and trigger immediate UI refresh
        const modalPositionId = completionModal.positionId;
        const modalMappedTaskType = completionModal.mappedTaskType;
        const modalSource = completionModal.source;
        setCompletionModal(null);
        
        // Single immediate refresh for fast UI update
        setRefreshTrigger(prev => prev + 1);
        
        const rack = getRack(modalPositionId);
        if (rack) {
          // Append notes to existing notes with timestamp and task type (similar to undo modal)
          // Include task type so notes can be matched to specific tasks in admin panel
          const existingNotes = rack.notes || '';
          const taskTypeForNotes = modalMappedTaskType || 'rack-task';
          const timestampedNotes = `[COMPLETED - ${new Date().toISOString()}] [TASK: ${taskTypeForNotes}] ${newNotes}`;
          const updatedNotes = existingNotes 
            ? `${existingNotes}\n${timestampedNotes}` 
            : timestampedNotes;
          
          const updateData: any = {
            notes: updatedNotes,
          };
          
          // Save switch information if provided (for rack tasks)
          if (modalSource === 'rack-task' || modalSource === 'rack-receiving') {
            if (rackSwitchInfo.switch1Serial) {
              updateData.switch1Serial = rackSwitchInfo.switch1Serial;
            }
            if (rackSwitchInfo.switch2Serial) {
              updateData.switch2Serial = rackSwitchInfo.switch2Serial;
            }
            if (rackSwitchInfo.consoleSwitchSerial) {
              updateData.consoleSerial = rackSwitchInfo.consoleSwitchSerial;
            }
          }
          
          // Save links if provided
          if (links.rdpmLink) {
            updateData.rdpmLink = links.rdpmLink;
          }
          if (links.boostLink) {
            updateData.boostLink = links.boostLink;
          }
          if (links.infraLink) {
            updateData.infraLink = links.infraLink;
          }
          if (links.createTicketLink) {
            updateData.createTicketLink = links.createTicketLink;
          }
          
          // Update rack immediately (synchronously updates cache, saves to DB in background)
          updateRack(modalPositionId, updateData);
        }
        
        // Check source FIRST to determine which completion function to use
        // Rack tasks from racks table should use completeTaskForRack
        // Network tasks from network table should use completeTaskForNetwork
        if ((modalSource === 'rack-task' || modalSource === 'rack-receiving') && completeTaskForRack && modalMappedTaskType) {
          // Use completeTaskForRack for rack tasks from racks table
          // Notes are already in cache from updateRack call above (synchronous cache update)
          // AWAIT mutation properly - no multiple refreshes needed
          try {
            const rackResult = await completeTaskForRack(modalPositionId, modalMappedTaskType, currentUserName);
            
            // Single refresh after mutation settles (store already updated with authoritative response)
            setRefreshTrigger(prev => prev + 1);
            
            // Notify about next task instead of opening modal directly
            if (rackResult && typeof rackResult === 'object' && 'hasNextTask' in rackResult && rackResult.hasNextTask) {
              getNotifier().then((n) => n.notifyNextTask({
                positionId: modalPositionId,
                nextTaskType: (rackResult as any).nextTaskType || '',
                nextTaskName: (rackResult as any).nextTaskName || '',
                currentBuilder: currentUserName,
                source: modalSource as 'cabling' | 'rack-task' | 'rack-receiving' | 'network',
              }));
            }
          } catch (error) {
            console.error('Error completing rack task:', error);
            // Single refresh on error
            setRefreshTrigger(prev => prev + 1);
          }
        } else if (modalSource === 'network' && completeTaskForNetwork) {
          // Modal already closed above, just use cached variables
          
          // For network tasks, save blocker information and links first
          const networkData = useAppStore.getState().networkSlice?.data ?? [];
          const networkRecord = networkData.find((n: any) => {
            const nPositionId = n.positionId || n.position || n.rackId || '';
            return nPositionId === modalPositionId;
          });
          
          // Save blocker information and notes before completing the task
          if (networkRecord) {
            getDataService().then(({ dataService }) => {
              // Append blocker reason to notes if blocker is set and reason is provided
              let updatedNotes = newNotes;
              if (networkBlocker.idBlocker && networkBlocker.blockerReason && networkBlocker.blockerReason.trim() !== '') {
                const blockerNote = `\n\n[BLOCKER REASON]: ${networkBlocker.blockerReason}`;
                updatedNotes = updatedNotes + blockerNote;
              }
              
              // Append notes to existing notes with timestamp and task type (similar to undo modal)
              // Include task type so notes can be matched to specific tasks in admin panel
              const existingNotes = (networkRecord as any).notes || (networkRecord as any).Notes || '';
              const taskTypeForNotes = modalMappedTaskType || completionModal.taskType || 'network-task';
              const timestampedNotes = `[COMPLETED - ${new Date().toISOString()}] [TASK: ${taskTypeForNotes}] ${updatedNotes}`;
              const finalNotes = existingNotes 
                ? `${existingNotes}\n${timestampedNotes}` 
                : timestampedNotes;
              
              // Ensure position field is preserved (required for GraphQL schema)
              const networkUpdate: any = {
                position: (networkRecord as any).position || networkRecord.positionId || (networkRecord as any).rackId || modalPositionId,
                positionId: networkRecord.positionId || (networkRecord as any).position || (networkRecord as any).rackId || modalPositionId,
                idBlocker: networkBlocker.idBlocker,
                notes: finalNotes,
                // Save links if provided
                boost: links.boostLink || networkRecord.boost || '',
                infra: links.infraLink || networkRecord.infra || '',
                tickets: links.createTicketLink || networkRecord.tickets || '',
                // Preserve other schema fields
                site: (networkRecord as any).site,
                room: (networkRecord as any).room || (networkRecord as any).dataHall,
                dataHall: (networkRecord as any).dataHall || (networkRecord as any).room,
                asset: (networkRecord as any).asset,
                assetId: (networkRecord as any).assetId,
                priority: (networkRecord as any).priority,
                networkRackStatus: networkRecord.networkRackStatus,
                networkRackReceivedBy: networkRecord.networkRackReceivedBy,
                networkRackMovementBy: (networkRecord as any).networkRackMovementBy,
                networkRackMovedByTaskName: (networkRecord as any).networkRackMovedByTaskName,
                networkRackMovedByAssignedTo: networkRecord.networkRackMovedByAssignedTo,
                networkRackMovedByStatus: networkRecord.networkRackMovedByStatus,
                networkRackMovedByCompletedBy: (networkRecord as any).networkRackMovedByCompletedBy,
              };
              
              // Remove fields that are not in UpdateNetworkInput schema
              delete (networkUpdate as any).received; // This is Boolean in schema, not String
              delete (networkUpdate as any)['Received']; // Not in schema
              delete (networkUpdate as any)._receivedRaw; // Not in schema
              delete (networkUpdate as any)['Network Rack Received By']; // Space-separated field - not in schema
              delete (networkUpdate as any)['Network Rack Moved By Assigned To']; // Space-separated field - not in schema
              
              // Update the store's network slice immediately so completeTaskForNetwork has the latest data
              const store = useAppStoreDirect.getState();
              const updatedNetworkList = (store.networkSlice.data || []).map((n: any) => {
                const nPositionId = n.positionId || n.position || n.rackId || '';
                if (nPositionId === modalPositionId) {
                  return { ...n, ...networkUpdate };
                }
                return n;
              });
              
              useAppStoreDirect.setState({
                networkSlice: { data: updatedNetworkList },
              });
              
              // Save blocker, notes, and links to DynamoDB in background (don't wait)
              dataService.saveNetwork(networkUpdate)
                .then(() => {
                  console.log('✅ Network notes saved');
                })
                .catch((error) => {
                  console.error('Error saving network notes:', error);
                });
            });
          }
          
          // Check if TPVR is required before completing network task
          const taskTypeForTPVR = modalMappedTaskType || completionModal.taskType || '';
          const needsTPVR = requiresTPVR(taskTypeForTPVR, 'network');
          
          if (needsTPVR) {
            // Validate verifiers are selected
            if (!verifier1 || !verifier2 || verifier1 === verifier2) {
              if (import.meta.env.DEV) {
                console.warn('⚠️ TPVR requires two different verifiers to be selected');
              }
              setIsCompletingTask(false);
              return;
            }
            
            // Prevent builder from being a verifier
            if (verifier1 === currentUserName || verifier2 === currentUserName) {
              if (import.meta.env.DEV) {
                console.warn('⚠️ Builder cannot be a verifier for their own task');
              }
              setIsCompletingTask(false);
              return;
            }
            
            // Use store completion (same as cabling/rack) – calls requestTaskVerification mutation
            if (completeTaskForNetwork) {
              try {
                await completeTaskForNetwork(
                  modalPositionId,
                  taskTypeForTPVR as 'network-rack-receive' | 'rack-landing-rack-move',
                  currentUserName,
                  verifier1,
                  verifier2
                );
                setCompletionModal(null);
                setVerifier1('');
                setVerifier2('');
                setShowTPVRSelection(false);
                setRefreshTrigger(prev => prev + 1);
                if (import.meta.env.DEV) {
                  console.log('✅ TPVR verification requested for network. Waiting for verifiers to approve.');
                }
              } catch (error) {
                console.error('Error requesting TPVR for network:', error);
                setIsCompletingTask(false);
                return;
              }
              setIsCompletingTask(false);
              return;
            }
          }
          
          // Complete the network task without TPVR (same pattern as cabling/rack — use next task result)
          if (completeTaskForNetwork) {
            try {
              const result = await completeTaskForNetwork(
                modalPositionId,
                taskTypeForTPVR as 'network-rack-receive' | 'rack-landing-rack-move',
                currentUserName
              );
              setIsCompletingTask(false);
              setCompletionModal(null);
              setVerifier1('');
              setVerifier2('');
              setShowTPVRSelection(false);
              setRefreshTrigger(prev => prev + 1);
              if (result && result.hasNextTask && result.nextTaskType && result.nextTaskName) {
                getNotifier().then((n) => n.notifyNextTask({
                  positionId: modalPositionId,
                  nextTaskType: result.nextTaskType!,
                  nextTaskName: result.nextTaskName,
                  currentBuilder: currentUserName,
                  source: 'network',
                }));
              }
              if (import.meta.env.DEV) {
                console.log('✅ Task completed successfully!');
              }
            } catch (error) {
              console.error('Error completing network task:', error);
              setIsCompletingTask(false);
              setRefreshTrigger(prev => prev + 1);
            }
          }
        } else if ((modalSource === 'rack' || modalSource === 'rack-task' || modalSource === 'rack-receiving') && completeTaskForRack && modalMappedTaskType) {
          // Check if TPVR is required before completing rack task
          const taskTypeForTPVR = modalMappedTaskType || completionModal.taskType || '';
          const needsTPVR = requiresTPVR(taskTypeForTPVR, 'rack');
          
          if (needsTPVR) {
            // Validate verifiers are selected
            if (!verifier1 || !verifier2 || verifier1 === verifier2) {
              if (import.meta.env.DEV) {
                console.warn('⚠️ TPVR requires two different verifiers to be selected');
              }
              setIsCompletingTask(false);
              return;
            }
            
            // Prevent builder from being a verifier
            if (verifier1 === currentUserName || verifier2 === currentUserName) {
              if (import.meta.env.DEV) {
                console.warn('⚠️ Builder cannot be a verifier for their own task');
              }
              setIsCompletingTask(false);
              return;
            }
            
            try {
              const verifiedBy = `${verifier1}, ${verifier2}`;
              const notifier = await getNotifier();
              await notifier.notifyTVPR({
                positionId: modalPositionId,
                taskName: completionModal.taskName || 'Task',
                taskType: taskTypeForTPVR,
                source: modalSource as 'cabling' | 'rack-task' | 'rack-receiving' | 'network',
                verifier1: verifier1,
                verifier2: verifier2,
                requestedBy: currentUserName,
              });
              
              // Update rack task with verifiedBy and set status to pending_verification
              const rack = getRack(modalPositionId);
              if (rack) {
                const taskTypeMap: Record<string, keyof NonNullable<Rack['taskState']>> = {
                  'rack-receiving': 'rackReceiving',
                  'tor-patching': 'torPatching',
                };
                
                const taskStateKey = taskTypeMap[taskTypeForTPVR] || taskTypeForTPVR as keyof NonNullable<Rack['taskState']>;
                const taskState = rack.taskState?.[taskStateKey];
                
                if (taskState) {
                  const updatedTaskState = {
                    ...rack.taskState,
                    [taskStateKey]: {
                      ...taskState,
                      status: 'pending_verification' as const,
                      verifiedBy: verifiedBy,
                    },
                  };
                  
                  const updateData: any = {
                    ...rack,
                    taskState: updatedTaskState,
                  };
                  
                  const { dataService } = await getDataService();
                  await dataService.saveRack(updateData);
                  
                  setRefreshTrigger(prev => prev + 1);
                }
              }
              
              setCompletionModal(null);
              setVerifier1('');
              setVerifier2('');
              setShowTPVRSelection(false);
              setIsCompletingTask(false);
            } catch (error) {
              console.error('Error saving TPVR verification:', error);
              setIsCompletingTask(false);
            }
            return; // Don't complete yet - wait for TPVR approval
          }
          
          // Complete the rack task without TPVR
          if (completeTaskForRack) {
            completeTaskForRack(modalPositionId, modalMappedTaskType, currentUserName)
              .then((result: any) => {
                setRefreshTrigger(prev => prev + 1);
                
                // Notify about next task instead of opening modal directly
                if (result && typeof result === 'object' && 'hasNextTask' in result && result.hasNextTask && result.nextTaskType && result.nextTaskName) {
                  getNotifier().then((n) => n.notifyNextTask({
                    positionId: modalPositionId,
                    nextTaskType: result.nextTaskType,
                    nextTaskName: result.nextTaskName,
                    currentBuilder: currentUserName,
                    source: modalSource as 'cabling' | 'rack-task' | 'rack-receiving' | 'network',
                  }));
                }
              })
              .catch((error) => {
                console.error('Error completing rack task:', error);
                setRefreshTrigger(prev => prev + 1);
              });
          }
        } else if (completeTask && modalMappedTaskType) {
          const taskPromise = completeTask(modalPositionId, modalMappedTaskType, currentUserName);
          if (taskPromise && typeof taskPromise.then === 'function') {
            taskPromise
              .then(() => {
                setRefreshTrigger(prev => prev + 1);
              })
              .catch((error) => {
                console.error('Error completing task:', error);
                setRefreshTrigger(prev => prev + 1);
              });
          } else {
            setRefreshTrigger(prev => prev + 1);
          }
        }
      }
    } catch (error: any) {
      console.error('❌ [handleCompleteTask] Error completing task:', error);
      
      // ALWAYS reset loading state on error
      setIsCompletingTask(false);
      
      // Don't close modal on error - let user retry (unless it's a non-retryable error)
      // Only close if it's a network error or other critical error
      const isNetworkError = 
        error?.isNetworkError ||
        error?.message?.includes('Network connection error') ||
        error?.message?.includes('No internet connection') ||
        error?.message?.includes('Unable to connect') ||
        error?.message?.includes('Failed to fetch') ||
        error?.message?.includes('ERR_INTERNET_DISCONNECTED');
      
      if (isNetworkError) {
        console.error('❌ Network Error: Unable to save changes. Please check your internet connection and try again.\n\nYour changes have been saved locally but may not be synced to the server.');
        // Close modal on network error - user can retry later
        setCompletionModal(null);
      } else if (error?.message?.includes('TPVR')) {
        // TPVR validation errors - keep modal open for user to fix
        console.log('⚠️ [handleCompleteTask] Keeping modal open for user to fix TPVR issues');
      } else {
        console.error(`Failed to complete task: ${error?.message || 'Unknown error'}`);
        // Other errors - keep modal open so user can retry
      }
    }
  }, [completionModal, completionNotes, cableMeasurements, rackSwitchInfo, links, networkBlocker, getRack, updateRack, completeTaskForCabling, completeTaskForRack, completeTaskForNetwork, completeTask, requiresTPVR, currentUserName, setRefreshTrigger, setCompletionModal, getNotifier]);

  // Memoized handler for undo modal close
  const handleUndoModalClose = useCallback(() => {
    setUndoModal(null);
    setUndoReason('');
  }, []);

  // Memoized handler for undo task action
  const handleUndoTask = useCallback(async () => {
    // Production safety: Prevent double-submission
    if (isUndoingTask) {
      return; // Already processing, ignore duplicate click
    }
    
    if (!undoReason || !undoReason.trim()) {
      if (import.meta.env.DEV) {
        console.warn('Undo reason is required to undo this task.');
      }
      return;
    }
    
    try {
      if (!undoModal) {
        if (import.meta.env.DEV) {
          console.error('Error: Modal state is missing. Please try again.');
        }
        return;
      }
      
      setIsUndoingTask(true);
      
      const currentUserName = authSession?.user?.name || '';
      
      // Close modal immediately and trigger immediate UI refresh
      const undoPositionId = undoModal.positionId || '';
      const undoMappedTaskType = undoModal.mappedTaskType || undoModal.taskType;
      const undoSource = undoModal.source;
      setUndoModal(null);
      setUndoReason('');
      setRefreshTrigger(prev => prev + 1);
      
      // Undo task in background
      if (undoSource === 'cabling' && undoCompleteTaskForCabling) {
        const taskType = undoMappedTaskType || 'cabling';
        undoCompleteTaskForCabling(undoPositionId, taskType, currentUserName, undoReason)
          .then(() => {
            if (import.meta.env.DEV) {
              console.log('✅ Task completion undone successfully!');
            }
            setRefreshTrigger(prev => prev + 1);
          })
          .catch((error) => {
            console.error('Error undoing task completion:', error);
            console.error('Failed to undo task completion');
            setRefreshTrigger(prev => prev + 1);
          });
      } else if (undoSource === 'network' && undoCompleteTaskForNetwork) {
        // Use mappedTaskType if available, otherwise determine from taskType
        const networkTaskType = undoMappedTaskType || (undoModal.taskType === 'network-rack-receive' ? 'network-rack-receive' : 'rack-landing-rack-move');
                if (import.meta.env.DEV) {
                  console.log(`🔄 [MyTasksPage] Undoing network task: ${networkTaskType} for position: ${undoPositionId}`);
                }
        undoCompleteTaskForNetwork(undoPositionId, networkTaskType as 'network-rack-receive' | 'rack-landing-rack-move', currentUserName, undoReason)
          .then(() => {
            if (import.meta.env.DEV) {
              console.log('✅ Task completion undone successfully!');
            }
            setRefreshTrigger(prev => prev + 1);
          })
          .catch((error) => {
            console.error('Error undoing task completion:', error);
            console.error('Failed to undo task completion');
            setRefreshTrigger(prev => prev + 1);
          });
      } else if (undoCompleteTask) {
        const taskType = undoMappedTaskType || 'rack-task';
        undoCompleteTask(undoPositionId, taskType, currentUserName, undoReason)
          .then(() => {
            if (import.meta.env.DEV) {
              console.log('✅ Task completion undone successfully!');
            }
            setRefreshTrigger(prev => prev + 1);
          })
          .catch((error) => {
            console.error('Error undoing task completion:', error);
            console.error('Failed to undo task completion');
            setRefreshTrigger(prev => prev + 1);
          });
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        console.error('Error in undo handler:', error);
      }
      // Modal already closed above
    } finally {
      // Always reset submitting state, even on error
      setIsUndoingTask(false);
    }
  }, [undoModal, undoReason, authSession?.user?.name, undoCompleteTaskForCabling, undoCompleteTaskForNetwork, undoCompleteTask, setRefreshTrigger, isUndoingTask]);

  // Memoized display task name for undo modal
  const undoModalDisplayTaskName = useMemo(() => {
    if (!undoModal) return 'Unknown Task';
    // For network tasks, dynamically determine the current task name
    if (undoModal.source === 'network' && undoModal.positionId) {
      const networkData = useAppStore.getState().networkSlice?.data ?? [];
      const networkRecord = networkData.find((n: any) => {
        const nPositionId = n.positionId || n.position || n.rackId || '';
        return nPositionId === undoModal.positionId;
      });
      
      if (networkRecord) {
        // Use mappedTaskType to determine which task to show
        if (undoModal.mappedTaskType === 'rack-landing-rack-move') {
          return networkRecord.networkRackMovedByTaskName || (networkRecord as any).networkRackMovedByTaskName || 'Network Rack Moved By';
        } else {
          return 'Network Rack Receive';
        }
      }
    }
    // For other task types, use the modal's taskName
    return undoModal.taskName || 'Unknown Task';
  }, [undoModal]);

  // Next task modal handlers removed - modals now open only from NotificationsPage

  // Handle manual entry save
  const handleManualEntrySave = async (data: TaskManualEntryData) => {
    if (!selectedTaskForEntry) return;

    try {
      const currentUserName = authSession?.user?.name || '';
      
      // Handle cabling tasks - save to cabling table, not racks table
      if (selectedTaskForEntry.source === 'cabling') {
        const { dataService } = await getDataService();
        
        // Get the cabling record
        const cablingData = useAppStore.getState().cablingSlice?.data ?? [];
        const cablingRecord = cablingData.find((c: any) => {
          const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
          return cPositionId === selectedTaskForEntry.positionId;
        });
        
        if (!cablingRecord) {
          console.error('Cabling record not found. Please refresh the page.');
          return;
        }
        
        // Check for existing blockers before allowing completion
        const blockedOnFiber = (cablingRecord as any).blockedOnFiber || (cablingRecord as any)['Blocked on Fiber?'] === 'Yes' || (cablingRecord as any)['Blocked on Fiber?'] === true;
        const blockedOnOrangeCopper = (cablingRecord as any).blockedOnOrangeCopper || (cablingRecord as any)['Blocked on Orange Copper?'] === 'Yes' || (cablingRecord as any)['Blocked on Orange Copper?'] === true;
        const blockedOnGreenCopper = (cablingRecord as any).blockedOnGreenCopper || (cablingRecord as any)['Blocked on Green Copper?'] === 'Yes' || (cablingRecord as any)['Blocked on Green Copper?'] === true;
        
        // Also check if blockers are being set in the form data
        const hasBlocker = blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper || 
                          data.blockedOnFiber || data.blockedOnOrangeCopper || data.blockedOnGreenCopper;
        
        if (hasBlocker) {
          const blockers = [];
          if (blockedOnFiber || data.blockedOnFiber) blockers.push('Fiber');
          if (blockedOnOrangeCopper || data.blockedOnOrangeCopper) blockers.push('Orange Copper');
          if (blockedOnGreenCopper || data.blockedOnGreenCopper) blockers.push('Green Copper');
          
          console.warn(`⚠️ Cannot complete task: This task is blocked on ${blockers.join(', ')}. Please resolve the blocker before completing the task.`);
          return;
        }
        
        // Prepare update data for cabling
        const cablingUpdate: any = {
          ...cablingRecord,
          notes: data.notes || cablingRecord.notes, // Notes are always required
        };
        
        // Add task-specific fields based on task type
        if (selectedTaskForEntry.taskType === 'cable-running') {
          // For copper-fiber-running task - save all cable measurements
          if (data.fiberLength) cablingUpdate.fiberLength = data.fiberLength;
          
          // Orange Copper
          if (data.copperLengthOrange) {
            cablingUpdate.copperLengthOrange = data.copperLengthOrange;
            // Also update legacy field for backward compatibility
            cablingUpdate.copperLength = data.copperLengthOrange;
          } else if (data.copperLength) {
            // Fallback to copperLength if copperLengthOrange not provided
            cablingUpdate.copperLength = data.copperLength;
            cablingUpdate.copperLengthOrange = data.copperLength;
          }
          
          if (data.copperCountOrange) {
            cablingUpdate.copperCountOrange = data.copperCountOrange;
            // Also update legacy field for backward compatibility
            cablingUpdate.copperCount = data.copperCountOrange;
          } else if (data.copperCount) {
            // Fallback to copperCount if copperCountOrange not provided
            cablingUpdate.copperCount = data.copperCount;
            cablingUpdate.copperCountOrange = data.copperCount;
          }
          
          // Green Copper
          if (data.copperLengthGreen) {
            cablingUpdate.copperLengthGreen = data.copperLengthGreen;
          }
          if (data.copperCountGreen) {
            cablingUpdate.copperCountGreen = data.copperCountGreen;
          }
        } else if (selectedTaskForEntry.taskType === 'cable-staging') {
          // For cable-staging task - orange and green copper
          if (data.copperLengthOrange) {
            cablingUpdate.copperLengthOrange = data.copperLengthOrange;
          }
          if (data.copperCountOrange) {
            cablingUpdate.copperCountOrange = data.copperCountOrange;
          }
          if (data.copperLengthGreen) {
            cablingUpdate.copperLengthGreen = data.copperLengthGreen;
          }
          if (data.copperCountGreen) {
            cablingUpdate.copperCountGreen = data.copperCountGreen;
          }
        }
        
        // Ensure position and id are preserved
        if (!cablingUpdate.position) {
          cablingUpdate.position = (cablingRecord as any).position || cablingRecord.positionId || (cablingRecord as any).rackId || selectedTaskForEntry.positionId;
        }
        if (!cablingUpdate.positionId) {
          cablingUpdate.positionId = cablingRecord.positionId || (cablingRecord as any).position || (cablingRecord as any).rackId || selectedTaskForEntry.positionId;
        }
        if (!cablingUpdate.id) {
          cablingUpdate.id = cablingRecord.id || `CAB-${cablingUpdate.position || cablingUpdate.positionId}`;
        }
        
        // Save cabling record with manual entry data
        console.log(`💾 Saving cabling manual entry data for ${selectedTaskForEntry.positionId}:`, {
          fiberLength: cablingUpdate.fiberLength,
          copperLength: cablingUpdate.copperLength,
          copperCount: cablingUpdate.copperCount,
          notes: cablingUpdate.notes,
        });
        await dataService.saveCabling(cablingUpdate);
        
        // Check if TPVR is required before completing
        const needsTPVR = requiresTPVR(selectedTaskForEntry.mappedTaskType, selectedTaskForEntry.source);
        
        if (needsTPVR) {
          try {
            const allUsers = useAppStore.getState().usersSlice.data ?? [];
            const builderUsers = allUsers
              .filter((u: any) => (u.role === 'builder' || u.role === 'Builder') && u.name !== currentUserName)
              .map((u: any) => u.name);
            const [v1, v2] = builderUsers;
            const notifier = await getNotifier();
            await notifier.notifyTVPR({
              positionId: selectedTaskForEntry.positionId,
              taskName: selectedTaskForEntry.taskName || 'Task',
              taskType: selectedTaskForEntry.mappedTaskType,
              source: selectedTaskForEntry.source as 'cabling' | 'rack-task' | 'rack-receiving' | 'network',
              verifier1: v1 || '',
              verifier2: v2 || '',
              requestedBy: currentUserName,
            });
            
              setManualEntryOpen(false);
              setSelectedTaskForEntry(null);
          } catch (error) {
            console.error('Error creating TVPR notification:', error);
            setManualEntryOpen(false);
            setSelectedTaskForEntry(null);
          }
          return; // Don't complete yet - wait for TVPR via notification
        }
        
        // Close panel immediately
        setManualEntryOpen(false);
        setSelectedTaskForEntry(null);
        
        // Complete the task after saving manual entry (no TPVR required) - AWAIT properly
        if (completeTaskForCabling) {
          try {
            await completeTaskForCabling(selectedTaskForEntry.positionId, selectedTaskForEntry.mappedTaskType, currentUserName);
            // Single refresh after mutation settles
        setRefreshTrigger(prev => prev + 1);
          } catch (error) {
            console.error('Error completing task:', error);
          setRefreshTrigger(prev => prev + 1);
          }
        }
        
        console.log('✅ Task completed successfully! The next task in the flow is now available.');
        return;
      }
      
      // Handle rack/network tasks - use existing logic
      const rack = getRack(selectedTaskForEntry.positionId);
      if (!rack) {
        console.error('Rack not found');
        return;
      }

      // Check for existing blockers before allowing completion
      const blockedOnFiber = rack.blockedOnFiber || false;
      const blockedOnOrangeCopper = rack.blockedOnOrangeCopper || false;
      const blockedOnGreenCopper = rack.blockedOnGreenCopper || false;
      
      // Also check if blockers are being set in the form data
      const hasBlocker = blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper || 
                        data.blockedOnFiber || data.blockedOnOrangeCopper || data.blockedOnGreenCopper;
      
      if (hasBlocker) {
        const blockers = [];
        if (blockedOnFiber || data.blockedOnFiber) blockers.push('Fiber');
        if (blockedOnOrangeCopper || data.blockedOnOrangeCopper) blockers.push('Orange Copper');
        if (blockedOnGreenCopper || data.blockedOnGreenCopper) blockers.push('Green Copper');
        
        console.warn(`⚠️ Cannot complete task: This task is blocked on ${blockers.join(', ')}. Please resolve the blocker before completing the task.`);
        return;
      }

      // Prepare update data
      const updateData: any = {
        notes: data.notes, // Notes are always required
      };

      // Add task-specific fields
      if (selectedTaskForEntry.taskType === 'rack-receiving') {
        updateData.switch1Serial = data.switch1Serial;
        updateData.switch2Serial = data.switch2Serial;
        updateData.consoleSerial = data.consoleSwitchSerial;
      } else if (selectedTaskForEntry.taskType === 'cable-running') {
        if (data.fiberLength) updateData.fiberLength = data.fiberLength;
        if (data.copperLength) updateData.copperLength = data.copperLength;
        if (data.copperCount) updateData.copperCount = data.copperCount;
      }

      // Update rack with manual entry data
      await updateRack(selectedTaskForEntry.positionId, updateData);

      // Check if TPVR is required before completing
      const needsTPVR = requiresTPVR(selectedTaskForEntry.mappedTaskType, selectedTaskForEntry.source);
      
      if (needsTPVR) {
        try {
          const allUsers = useAppStore.getState().usersSlice.data ?? [];
          const builderUsers = allUsers
            .filter((u: any) => (u.role === 'builder' || u.role === 'Builder') && u.name !== currentUserName)
            .map((u: any) => u.name);
          const [v1, v2] = builderUsers;
          const notifier = await getNotifier();
          await notifier.notifyTVPR({
            positionId: selectedTaskForEntry.positionId,
            taskName: selectedTaskForEntry.taskName || 'Task',
            taskType: selectedTaskForEntry.mappedTaskType,
            source: selectedTaskForEntry.source as 'cabling' | 'rack-task' | 'rack-receiving' | 'network',
            verifier1: v1 || '',
            verifier2: v2 || '',
            requestedBy: currentUserName,
          });
          setManualEntryOpen(false);
          setSelectedTaskForEntry(null);
        } catch (error) {
          console.error('Error creating TVPR notification:', error);
          setManualEntryOpen(false);
          setSelectedTaskForEntry(null);
        }
        return; // Don't complete yet - wait for TVPR via notification
      }
      
      // Close panel immediately
      const taskPositionId = selectedTaskForEntry.positionId;
      const taskType = selectedTaskForEntry.mappedTaskType;
      
      // Complete the task after saving manual entry (no TPVR required) in background
      if (selectedTaskForEntry.source === 'network' && completeTaskForNetwork) {
        completeTaskForNetwork(
          taskPositionId,
          taskType as 'network-rack-receive' | 'rack-landing-rack-move',
          currentUserName
        )
          .then(() => {
            console.log('✅ Task completed successfully!');
          })
          .catch((error) => {
            console.error('Error completing network task:', error);
          });
      } else if (completeTask) {
        completeTask(taskPositionId, taskType, currentUserName)
          .then(() => {
            console.log('✅ Task completed successfully!');
          })
          .catch((error) => {
            console.error('Error completing task:', error);
          });
      }

      // Close panel and refresh
      setManualEntryOpen(false);
      setSelectedTaskForEntry(null);
      setRefreshTrigger(prev => prev + 1);
    } catch (error) {
      console.error('Error saving manual entry:', error);
      console.error('Failed to save manual entry');
    }
  };


  // Task groups with subtasks structure - defined early so it can be used in useMemo
  interface TaskGroup {
    id: string;
    label: string;
    icon: any;
    subtasks: Array<{
      value: string;
      label: string;
      taskType: UnifiedTask['taskType'];
    }>;
  }

  const taskGroups: TaskGroup[] = [
    {
      id: 'cable-prep',
      label: 'Cable Prep',
      icon: Cable,
      subtasks: [
        { value: 'label-printing', label: 'Label Printing', taskType: 'fiber-cabling-run' },
        { value: 'cable-staging', label: 'Cable Staging', taskType: 'fiber-cabling-run' },
        { value: 'cable-labeling', label: 'Cable Labeling', taskType: 'fiber-cabling-run' },
      ],
    },
    {
      id: 'cabling',
      label: 'Cabling',
      icon: Cable,
      subtasks: [
        { value: 'copper-fiber-running', label: 'Copper and Fiber Running', taskType: 'fiber-cabling-run' },
        { value: 'brick-patching', label: 'Brick Patching', taskType: 'brick-patching' },
        { value: 'fusion-rack-patching', label: 'Fusion Rack Patching', taskType: 'cable-patching-fiber' },
      ],
    },
    {
      id: 'rack-receive',
      label: 'Rack Receive',
      icon: Package,
      subtasks: [
        { value: 'boost-workflow-receive', label: 'Boost Workflow Receive', taskType: 'rack-receiving' },
        { value: 'pod-pairing', label: 'POD Pairing', taskType: 'trn2p-pod-cabling' },
      ],
    },
    {
      id: 'handoff',
      label: 'Hand-Off',
      icon: CheckCircle2,
      subtasks: [
        { value: 'tor-patching', label: 'TOR Patching', taskType: 'tor-patching' },
        { value: 'boost-workflow-handoff', label: 'Boost Workflow Hand-Off', taskType: 'rack-handoff-final-verification' },
      ],
    },
  ];

  const handleTaskTypeClick = (taskType: string, taskId: string, positionId?: string) => {
    // All tasks should open their respective task pages
    if (positionId) {
      setSelectedTaskForDetail({ taskId, positionId, taskType });
    }
  };

  // Helper function to check if a task is assigned to the current builder or is unassigned
  const isTaskRelevant = (positionId: string | undefined, taskType: UnifiedTask['taskType']): boolean => {
    if (!positionId || !currentUserName) return false;
    
    const rack = getRack(positionId);
    if (!rack) return true; // If rack doesn't exist, show it (unassigned)
    
    const assignments = rack.builderAssignments || {};
    
    // Map task types to builder assignment fields
    const taskTypeToField: Record<string, keyof NonNullable<Rack['builderAssignments']>> = {
      'rack-receiving': 'rackReceivingBy',
      'rack-landing-rack-move': 'rackMoveBy',
      'trn2p-pod-cabling': 'podBy',
      'tor-patching': 'torBy',
      'rack-handoff-final-verification': 'handoffBy',
      'fiber-cabling-run': 'fiberCableRunBy',
      'copper-cabling-run': 'copperCableRunBy',
      'brick-patching': 'brickSidePatchedBy',
      'cable-patching-fiber': 'brickSidePatchedBy',
      'cable-patching-copper': 'copperSidePatchedBy',
    };
    
    const field = taskTypeToField[taskType];
    if (!field) return true; // If task type doesn't map to a field, show it
    
    const assignedBuilder = assignments[field];
    
    // Show if assigned to current builder OR unassigned (null/undefined/empty)
    return assignedBuilder === currentUserName || !assignedBuilder;
  };

  // Helper for row rendering (status/field names)
  const camelCaseToSpaceSeparated = camelCaseToSpaceSeparatedForIsland;

  
  // Memoize task groups to prevent recreation on every render
  const memoizedTaskGroups = useMemo(() => taskGroups, [taskGroups]);

  // Flatten for dropdown - includes "All Tasks" and all subtasks
  const taskTypes = [
    { value: 'all', label: 'All Tasks', icon: Activity },
    ...taskGroups.flatMap(group => 
      group.subtasks.map(subtask => ({
        value: subtask.value,
        label: `${group.label} > ${subtask.label}`,
        icon: group.icon,
        taskType: subtask.taskType,
        isSubtask: true,
        parentGroup: group.label,
      }))
    ),
  ];

  // Get builder workflow step names for rack receiving
  const getBuilderWorkflowStepName = (stepId: string) => {
    const stepNames: Record<string, string> = {
      'step-1': 'Builder who received rack at Loading Dock + scanned assets',
      'step-2': 'Builder who escorted VADS + completed Rack Move',
      'step-3': 'Builder who connected TRN2P Pod with OSFP cabling',
      'step-4': 'Builder who completed TOR patching',
      'step-5': 'Builder who performed troubleshooting',
    };
    return stepNames[stepId] || stepId;
  };

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'completed':
        return <CheckCircle2 className="w-5 h-5 text-green-500" />;
      case 'pending-verification':
      case 'pending_verification':
        return <Clock className="w-5 h-5 text-yellow-500" />;
      case 'in-progress':
        return <Clock className="w-5 h-5 text-yellow-500" />;
      case 'pending':
        return <AlertCircle className="w-5 h-5 text-gray-400" />;
      default:
        return <Clock className="w-5 h-5 text-gray-400" />;
    }
  };

  const getPriorityBadge = (priority?: string) => {
    if (!priority) return null;
    const colors = {
      high: 'bg-red-100 text-red-800 border-red-300',
      medium: 'bg-yellow-100 text-yellow-800 border-yellow-300',
      low: 'bg-blue-100 text-blue-800 border-blue-300',
    };
    return (
      <span className={`px-2 py-1 text-xs font-semibold rounded border ${colors[priority as keyof typeof colors] || colors.low}`}>
        {priority.toUpperCase()}
      </span>
    );
  };

  // Show Rack Receiving page if a rack receiving task is selected
  if (selectedTaskForDetail?.taskType === 'rack-receiving' && selectedTaskForDetail.positionId) {
    return (
      <RackReceivingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Rack Landing page if a rack landing task is selected
  if (selectedTaskForDetail?.taskType === 'rack-landing-rack-move' && selectedTaskForDetail.positionId) {
    return (
      <RackLandingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show POD Pairing page if a POD pairing task is selected
  if (selectedTaskForDetail?.taskType === 'trn2p-pod-cabling' && selectedTaskForDetail.positionId) {
    return (
      <PODPairingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Brick Patching page if a brick patching task is selected
  if (selectedTaskForDetail?.taskType === 'brick-patching' && selectedTaskForDetail.positionId) {
    return (
      <BrickPatchingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Fiber Cabling page if a fiber cabling task is selected
  if (selectedTaskForDetail?.taskType === 'fiber-cabling-run' && selectedTaskForDetail.positionId) {
    return (
      <FiberCablingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Copper Cabling page if a copper cabling task is selected
  if (selectedTaskForDetail?.taskType === 'copper-cabling-run' && selectedTaskForDetail.positionId) {
    return (
      <CopperCablingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Cabling Detail page for combined 'cabling' task type (opens in same page, loads via AppSync)
  // Show Network Detail page if a network task is selected
  if ((selectedTaskForDetail?.taskType === 'network-rack-receive' || selectedTaskForDetail?.taskType === 'rack-landing-rack-move') && selectedTaskForDetail.positionId) {
    console.log('🔵 Rendering NetworkDetailPage for positionId:', selectedTaskForDetail.positionId);
    // Ensure rack overview is closed when showing network detail
    if (isRackOverviewOpen) {
      setIsRackOverviewOpen(false);
      setSelectedRackForOverview(null);
    }
    return (
      <NetworkDetailPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => {
          console.log('🔵 Closing NetworkDetailPage');
          setSelectedTaskForDetail(null);
        }}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Check taskType to ensure it's a cabling task
  if (selectedTaskForDetail?.taskType === 'cabling' && selectedTaskForDetail.positionId) {
    console.log('🔵 Rendering CablingDetailPage for positionId:', selectedTaskForDetail.positionId);
    // Ensure rack overview is closed when showing cabling detail
    if (isRackOverviewOpen) {
      setIsRackOverviewOpen(false);
      setSelectedRackForOverview(null);
    }
    return (
      <CablingDetailPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => {
          console.log('🔵 Closing CablingDetailPage');
          setSelectedTaskForDetail(null);
        }}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Cable Patching page if a cable patching task is selected (fiber or copper)
  if ((selectedTaskForDetail?.taskType === 'cable-patching-fiber' || selectedTaskForDetail?.taskType === 'cable-patching-copper') && selectedTaskForDetail.positionId) {
    return (
      <CablePatchingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show TOR Patching page if a TOR patching task is selected
  if (selectedTaskForDetail?.taskType === 'tor-patching' && selectedTaskForDetail.positionId) {
    return (
      <TORPatchingPage
        positionId={selectedTaskForDetail.positionId}
        onBack={() => setSelectedTaskForDetail(null)}
        onViewRackDetails={() => {
          setActiveTab('task-requirements');
          window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
        }}
      />
    );
  }

  // Show Rack Handoff page if a rack handoff task is selected (lazy-loaded chunk)
  if (selectedTaskForDetail?.taskType === 'rack-handoff-final-verification' && selectedTaskForDetail.positionId) {
    return (
      <React.Suspense fallback={<div className="flex items-center justify-center p-8"><div className="animate-spin rounded-full h-10 w-10 border-b-2 border-yellow-600" /></div>}>
        <RackHandoffPage
          positionId={selectedTaskForDetail.positionId}
          onBack={() => setSelectedTaskForDetail(null)}
          onViewRackDetails={() => {
            setActiveTab('task-requirements');
            window.history.pushState({}, '', `?positionId=${selectedTaskForDetail.positionId}`);
          }}
        />
      </React.Suspense>
    );
  }

  // safeAllTasks / safeFilteredTasks come from TaskListDataIsland render prop (inside the island wrapper below)
  const listHeight = VIRTUAL_LIST_DEFAULT_HEIGHT;
  const taskRowHeight = TASK_ROW_HEIGHT;
  const TaskRowWithEntities = memo(function TaskRowWithEntities({
    task,
    children,
  }: {
    task: UnifiedTask;
    children: (data: { rack: any; cabling: any; network: any }) => React.ReactNode;
  }) {
    const rack = useAppStore(getCachedRackSelector(task.positionId));
    const cabling = useAppStore(getCachedCablingSelector(task.positionId)) ?? [];
    const network = useAppStore(getCachedNetworkSelector(task.positionId)) ?? [];
    return <>{children({ rack, cabling, network })}</>;
  });

  return (
    <>
    <div className="w-full h-full bg-gray-100 text-gray-900 p-6 pb-24 overflow-y-auto font-amazon">
      <div className="max-w-7xl mx-auto">
        {/* Header */}
        <TaskListDataIsland
          currentUserName={currentUserName}
          requirementsVersion={requirementsVersion}
          selectedTaskType={selectedTaskType}
          selectedStatus={selectedStatus}
          sortBy={sortBy}
          sortOrder={sortOrder}
          taskGroups={taskGroups}
        >
          {({ filteredAndSortedTasks, allTasks, racks, getRack, cabling, network }) => {
            const safeAllTasks = Array.isArray(allTasks) ? allTasks : [];
            const safeFilteredTasks = Array.isArray(filteredAndSortedTasks) ? filteredAndSortedTasks : [];
            return (
              <>
        {/* Filters and Controls */}
        <div className="mb-6">
          <div className="flex flex-nowrap items-center gap-3 overflow-x-auto">
            <select
              value={selectedTaskType}
              onChange={(e) => setSelectedTaskType(e.target.value)}
              className="bg-transparent text-gray-900 px-3 py-1.5 rounded border border-gray-300 focus:outline-none focus:ring-2 focus:ring-yellow-500 font-amazon text-sm flex-shrink-0"
            >
              <option value="all">All Tasks</option>
              {taskGroups.map((group) => (
                <optgroup key={group.id} label={group.label}>
                  {group.subtasks.map((subtask) => (
                    <option key={subtask.value} value={subtask.value}>
                      &nbsp;&nbsp;{subtask.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <select
              value={selectedStatus}
              onChange={(e) => setSelectedStatus(e.target.value as any)}
              className="bg-transparent text-gray-900 px-3 py-1.5 rounded border border-gray-300 focus:outline-none focus:ring-2 focus:ring-yellow-500 font-amazon text-sm flex-shrink-0"
            >
              <option value="all">All Status</option>
              <option value="pending">Available / Pending</option>
              <option value="in-progress">In Progress</option>
              <option value="completed">Done / Completed</option>
            </select>
            <span className="text-gray-600 font-amazon text-sm flex-shrink-0">Sort by:</span>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as any)}
              className="bg-transparent text-gray-900 px-3 py-1.5 rounded border border-gray-300 focus:outline-none focus:ring-2 focus:ring-yellow-500 font-amazon text-sm flex-shrink-0"
            >
              <option value="priority">Priority</option>
              <option value="status">Status</option>
              <option value="name">Name</option>
              <option value="position">Position</option>
            </select>
            <button
              type="button"
              onClick={() => setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-transparent hover:bg-gray-100 border border-gray-300 text-gray-900 rounded transition-colors font-amazon text-sm flex-shrink-0"
            >
              {sortOrder === 'asc' ? (
                <SortAsc className="w-4 h-4" />
              ) : (
                <SortDesc className="w-4 h-4" />
              )}
              <span>{sortOrder === 'asc' ? 'Ascending' : 'Descending'}</span>
            </button>
            <button
              type="button"
              onClick={() => setRefreshTrigger((prev) => prev + 1)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded transition-colors font-amazon text-sm flex-shrink-0"
              title="Re-render from current store (TITAN: no full domain reload)"
            >
              <Loader2 className="w-4 h-4" />
              <span>Refresh</span>
            </button>
            <div className="ml-auto flex items-center gap-2 text-gray-600 text-xs flex-shrink-0">
              <span>
                Showing <span className="text-gray-900 font-semibold">{safeFilteredTasks.length}</span> of <span className="text-gray-900 font-semibold">{safeAllTasks.length}</span>
              </span>
              <span className="text-gray-500">|</span>
              <span>Pending: <span className="text-gray-900 font-medium">{safeAllTasks.filter(t => t.status === 'pending').length}</span></span>
              <span>In Progress: <span className="text-yellow-600 font-medium">{safeAllTasks.filter(t => t.status === 'in-progress').length}</span></span>
              <span>Completed: <span className="text-green-600 font-medium">{safeAllTasks.filter(t => t.status === 'completed').length}</span></span>
            </div>
          </div>
        </div>

        {/* Tasks List */}
        <div className="space-y-3">
          {!safeFilteredTasks || safeFilteredTasks.length === 0 ? (
            <div className="bg-white rounded-lg p-8 text-center border border-gray-300">
              <p className="text-gray-600 text-lg font-amazon">No tasks found</p>
              <p className="text-gray-900-muted text-sm mt-2 font-amazon">
                {selectedTaskType !== 'all' 
                  ? (() => {
                      const subtask = taskGroups
                        .flatMap(g => g.subtasks)
                        .find(s => s.value === selectedTaskType);
                      return subtask 
                        ? `No ${subtask.label.toLowerCase()} tasks assigned to you`
                        : 'No tasks assigned to you';
                    })()
                  : 'No tasks assigned to you'}
              </p>
            </div>
          ) : (
            (() => {
              const renderOneTaskRow = (task: UnifiedTask, _r: any, _c: any, _n: any) => (
              <div
                key={task.id}
                className="bg-white rounded-lg border border-gray-300 hover:border-yellow-500 transition-colors shadow-sm"
              >
                <div
                  className="p-4 cursor-pointer"
                  onClick={() => setExpandedTask(expandedTask === task.id ? null : task.id)}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-start gap-4 flex-1">
                      <div className="mt-1">
                        {expandedTask === task.id ? (
                          <ChevronDown className="w-5 h-5 text-gray-600" />
                        ) : (
                          <ChevronRight className="w-5 h-5 text-gray-600" />
                        )}
                      </div>
                      <div className="flex-1">
                        <div className="flex items-center gap-3 mb-2">
                          {(() => {
                            // Calculate actual status from source record (rack, network, or cabling)
                            // Always read from the latest store data to ensure consistency
                            let displayStatus = task.status;
                            // Normalize: show verification badge (1/2) when task is partially-verified
                            const displayStatusNorm = displayStatus ? String(displayStatus).toLowerCase().trim() : '';
                            if (displayStatusNorm === 'partially-verified' || displayStatusNorm === 'partially_verified') {
                              displayStatus = 'pending-verification';
                            }
                            
                            // For rack tasks, read actual status from rack (same logic as cabling: store + camelCase + space-separated)
                            if (task.source === 'rack-task' || task.source === 'rack-receiving' || task.source === 'rack') {
                              const hasValidPositionId = task.positionId && task.positionId.trim() !== '' && !task.positionId.startsWith('undo-');
                              const rackTaskFieldMap: Record<string, { statusField: string; nameField: string; assignedToField: string }> = {
                                'boost-workflow-receive': { statusField: 'boostWorkflowReceiveStatus', nameField: 'boostWorkflowReceiveTaskName', assignedToField: 'boostWorkflowReceiveAssignedTo' },
                                'pod-pairing': { statusField: 'podPairingStatus', nameField: 'podPairingTaskName', assignedToField: 'podPairingAssignedTo' },
                                'tor-patching': { statusField: 'torPatchingStatus', nameField: 'torPatchingTaskName', assignedToField: 'torPatchingAssignedTo' },
                                'boost-workflow-handoff': { statusField: 'boostWorkflowHandOffStatus', nameField: 'boostWorkflowHandOffTaskName', assignedToField: 'boostWorkflowHandOffAssignedTo' },
                              };
                              const unifiedToRackTaskType: Record<string, string> = { 'rack-receiving': 'boost-workflow-receive', 'trn2p-pod-cabling': 'pod-pairing', 'tor-patching': 'tor-patching', 'rack-handoff-final-verification': 'boost-workflow-handoff' };
                              const rackFromStore = hasValidPositionId && racks && typeof racks === 'object'
                                ? (racks as any)[task.positionId] ?? Object.values(racks as Record<string, unknown>).find((r: any) => (r?.positionId ?? r?.position ?? r?.id ?? '') === task.positionId) ?? null
                                : null;
                              const latestRack = rackFromStore || (hasValidPositionId ? getRack(task.positionId) : null) || task.originalData?.rack;
                              if (latestRack) {
                                const rackTaskType = task.originalData?.taskType ?? unifiedToRackTaskType[task.taskType] ?? task.taskType;
                                const taskInfo = rackTaskFieldMap[rackTaskType];
                                const statusField = task.originalData?.statusField ?? taskInfo?.statusField;
                                if (statusField) {
                                  const spaceSep = camelCaseToSpaceSeparated(statusField);
                                  const actualTaskStatus = (latestRack as any)[statusField] || (latestRack as any)[spaceSep] || 'pending';
                                  const statusLower = String(actualTaskStatus).toLowerCase().trim();
                                  if (statusLower === 'completed' || statusLower === 'complete') displayStatus = 'completed';
                                  else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') displayStatus = 'pending-verification';
                                  else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') displayStatus = 'in-progress';
                                  else displayStatus = 'pending';
                                } else {
                                  let foundTaskType: string | null = null;
                                  for (const [taskType, info] of Object.entries(rackTaskFieldMap)) {
                                    const taskName = (latestRack as any)[info.nameField];
                                    const assignedTo = (latestRack as any)[info.assignedToField] || (latestRack as any)[camelCaseToSpaceSeparated(info.assignedToField)];
                                    if (taskName && taskName === task.name && isUserAssigned(assignedTo)) {
                                      foundTaskType = taskType;
                                      break;
                                    }
                                  }
                                  if (foundTaskType) {
                                    const info = rackTaskFieldMap[foundTaskType];
                                    const spaceSep = camelCaseToSpaceSeparated(info.statusField);
                                    const actualTaskStatus = (latestRack as any)[info.statusField] || (latestRack as any)[spaceSep] || 'pending';
                                    const statusLower = String(actualTaskStatus).toLowerCase().trim();
                                    if (statusLower === 'completed' || statusLower === 'complete') displayStatus = 'completed';
                                    else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') displayStatus = 'pending-verification';
                                    else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') displayStatus = 'in-progress';
                                    else displayStatus = 'pending';
                                  } else displayStatus = task.status;
                                }
                              } else displayStatus = task.status;
                            }
                            // For network tasks, calculate actual status from network record
                            else if (task.source === 'network') {
                              const networkFromCache = network?.find((n: any) => {
                                const nPositionId = n.positionId || n.position || n.rackId || '';
                                return nPositionId === task.positionId;
                              });
                              
                              if (networkFromCache) {
                                const network = networkFromCache;
                                const networkMovedByAssignedTo = network.networkRackMovedByAssignedTo || 
                                                                 (network as any).networkRackMovedByAssignedTo ||
                                                                 (network as any)['Network Rack Moved By Assigned To'] ||
                                                                 null;
                                const networkReceivedBy = network.networkRackReceivedBy || 
                                                         (network as any).networkRackReceivedBy ||
                                                         (network as any)['Network Rack Received By'] ||
                                                         null;
                                const networkMovedByStatus = network.networkRackMovedByStatus || (network as any).networkRackMovedByStatus || (network as any)['Network Rack Moved By Status'];
                                const networkRackStatus = network.networkRackStatus || (network as any)['Network Rack Status'] || (network as any)['Received'] || (network as any)._receivedRaw || network.received || '';
                                
                                // Check which task the current user is assigned to
                                const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                                const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                                
                                // Determine which status to use based on user's assignment
                                let status: string | undefined;
                                if (isMoveTaskClaimedByUser) {
                                  // User is assigned to move task - use move task status
                                  status = networkMovedByStatus;
                                } else if (isReceiveTaskClaimedByUser) {
                                  // User is assigned to receive task - use receive task status
                                  status = networkRackStatus;
                                } else {
                                  // Fallback to receive task status
                                  status = networkRackStatus;
                                }
                                
                                // Normalize status
                                const statusLower = status ? String(status).toLowerCase().trim() : '';
                                if (statusLower === 'completed' || statusLower === 'complete') {
                                  displayStatus = 'completed';
                                } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                  displayStatus = 'pending-verification';
                                } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                  displayStatus = 'in-progress';
                                } else {
                                  displayStatus = 'pending';
                                }
                              }
                            }
                            // For cabling tasks, read actual status from cabling record (so icon matches verification state)
                            else if (task.source === 'cabling') {
                              const cablingFromCache = cabling.find((c: any) => {
                                const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                                return cPositionId === task.positionId;
                              });
                              if (cablingFromCache) {
                                const cablingRecord = cablingFromCache;
                                const taskInfoMap: Record<string, { statusField: string; nameField: string }> = {
                                  'label-printing': { statusField: 'labelPrintingStatus', nameField: 'labelPrintingTaskName' },
                                  'cable-staging': { statusField: 'cableStagingStatus', nameField: 'cableStagingTaskName' },
                                  'cable-labeling': { statusField: 'cableLabelingStatus', nameField: 'cableLabelingTaskName' },
                                  'copper-fiber-running': { statusField: 'copperFiberRunningStatus', nameField: 'copperFiberRunningTaskName' },
                                  'brick-patching': { statusField: 'brickPatchingStatus', nameField: 'brickPatchingTaskName' },
                                  'fusion-rack-patching': { statusField: 'fusionRackPatchingStatus', nameField: 'fusionRackPatchingTaskName' },
                                };
                                let actualTaskType = task.originalData?.taskType ?? task.taskType;
                                if (!actualTaskType || !taskInfoMap[actualTaskType]) {
                                  for (const [taskType, taskInfo] of Object.entries(taskInfoMap)) {
                                    const taskName = (cablingRecord as any)[taskInfo.nameField];
                                    if (taskName && taskName === task.name) {
                                      actualTaskType = taskType;
                                      break;
                                    }
                                  }
                                }
                                const taskInfo = actualTaskType ? taskInfoMap[actualTaskType] : null;
                                if (taskInfo) {
                                  const spaceSep = camelCaseToSpaceSeparated(taskInfo.statusField);
                                  const actualTaskStatus = (cablingRecord as any)[taskInfo.statusField] ?? (cablingRecord as any)[spaceSep] ?? '';
                                  const statusLower = String(actualTaskStatus).toLowerCase().trim();
                                  if (statusLower === 'completed' || statusLower === 'complete') {
                                    displayStatus = 'completed';
                                  } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                    displayStatus = 'pending-verification';
                                  } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                    displayStatus = 'in-progress';
                                  } else {
                                    displayStatus = 'pending';
                                  }
                                }
                              }
                            }
                            return getStatusIcon(displayStatus);
                          })()}
                          <h3 className="text-lg font-semibold text-gray-900">
                            {(() => {
                              // For network tasks, dynamically determine the current task name based on which task the user is assigned to
                              if (task.source === 'network') {
                                const networkFromCache = network?.find((n: any) => {
                                  const nPositionId = n.positionId || n.position || n.rackId || '';
                                  return nPositionId === task.positionId;
                                });
                                
                                if (networkFromCache) {
                                  const network = networkFromCache;
                                  const networkMovedByAssignedTo = network.networkRackMovedByAssignedTo || 
                                                                   (network as any).networkRackMovedByAssignedTo ||
                                                                   (network as any)['Network Rack Moved By Assigned To'] ||
                                                                   null;
                                  const networkReceivedBy = network.networkRackReceivedBy || 
                                                           (network as any).networkRackReceivedBy ||
                                                           (network as any)['Network Rack Received By'] ||
                                                           null;
                                  
                                  // Check which task the current user is assigned to (not just any claimed task)
                                  const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                                  const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                                  
                                  // Determine current task name based on user's assignment
                                  if (isMoveTaskClaimedByUser) {
                                    // User is assigned to move task
                                    return network.networkRackMovedByTaskName || (network as any).networkRackMovedByTaskName || 'Network Rack Moved By';
                                  } else if (isReceiveTaskClaimedByUser) {
                                    // User is assigned to receive task
                                    return 'Network Rack Receive';
                                  } else {
                                    // Fallback to task.name if user is not assigned to either (shouldn't happen, but handle gracefully)
                                    return task.name;
                                  }
                                }
                              }
                              // For other task types, use the static name
                              return task.name;
                            })()}
                          </h3>
                          {getPriorityBadge(task.priority)}
                        </div>
                        <p className="text-gray-600 text-sm mb-2 font-amazon">
                          {(() => {
                            const displayName = (() => {
                              // For network tasks, dynamically determine the current task name based on which task the user is assigned to
                              if (task.source === 'network') {
                                const networkFromCache = network?.find((n: any) => {
                                  const nPositionId = n.positionId || n.position || n.rackId || '';
                                  return nPositionId === task.positionId;
                                });
                                
                                if (networkFromCache) {
                                  const network = networkFromCache;
                                  const networkMovedByAssignedTo = network.networkRackMovedByAssignedTo || 
                                                                   (network as any).networkRackMovedByAssignedTo ||
                                                                   (network as any)['Network Rack Moved By Assigned To'] ||
                                                                   null;
                                  const networkReceivedBy = network.networkRackReceivedBy || 
                                                           (network as any).networkRackReceivedBy ||
                                                           (network as any)['Network Rack Received By'] ||
                                                           null;
                                  
                                  // Check which task the current user is assigned to (not just any claimed task)
                                  const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                                  const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                                  
                                  // Determine current task name based on user's assignment
                                  if (isMoveTaskClaimedByUser) {
                                    // User is assigned to move task
                                    return network.networkRackMovedByTaskName || (network as any).networkRackMovedByTaskName || 'Network Rack Moved By';
                                  } else if (isReceiveTaskClaimedByUser) {
                                    // User is assigned to receive task
                                    return 'Network Rack Receive';
                                  } else {
                                    // Fallback to task.name if user is not assigned to either (shouldn't happen, but handle gracefully)
                                    return task.name;
                                  }
                                }
                              }
                              // For other task types, use the static name
                              return task.name;
                            })();
                            
                            return displayName?.startsWith('Verify:') 
                              ? `Hey, you have to verify someone's work: ${task.description || displayName.replace('Verify: ', '')}`
                              : task.description;
                          })()}
                        </p>
                        <div className="flex items-center gap-4 text-sm text-gray-600 flex-wrap font-amazon">
                          {task.dateReceived && (
                            <span className="flex items-center gap-1">
                              <Calendar className="w-4 h-4" />
                              <span>Received: <span className="text-gray-900 font-medium">{task.dateReceived}</span></span>
                            </span>
                          )}
                          {task.site && (
                            <span className="flex items-center gap-1">
                              <MapPin className="w-4 h-4" />
                              <span>Site: <span className="text-gray-900 font-medium">{task.site}</span></span>
                            </span>
                          )}
                          {task.position && (
                            <span>Position: <span className="text-gray-900 font-semibold">{task.position}</span></span>
                          )}
                          {task.assetId && (
                            <span className="flex items-center gap-1">
                              <Tag className="w-4 h-4" />
                              <span>Asset: <span className="text-gray-900 font-medium">{task.assetId}</span></span>
                            </span>
                          )}
                          {task.workflowSteps && (
                            <span className="text-xs">
                              Progress: <span className="text-yellow-600 font-semibold">
                                {task.workflowSteps.filter(s => s.completed).length}/{task.workflowSteps.length}
                              </span>
                            </span>
                          )}
                          {task.escalatedTo && (
                            <span className="flex items-center gap-1 text-orange-600">
                              <AlertTriangle className="w-4 h-4" />
                              <span>Escalated: {task.escalatedTo}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="ml-4 flex flex-col items-end gap-2">
                      
                        <div className="flex items-center gap-2">
                        {/* View Rack - always show when positionId exists */}
                        {task.positionId && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedRackForOverview(task.positionId || null);
                              setIsRackOverviewOpen(true);
                              notifyViewRack({ positionId: task.positionId || undefined });
                            }}
                            className="flex items-center gap-1 px-2 py-1 text-gray-700 bg-gray-100 hover:bg-gray-200 text-xs font-medium rounded-md transition-colors border border-gray-300"
                            title="View rack details (Asset ID, Site, Position ID, Brick Name)"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            View Rack
                          </button>
                        )}
                        {(() => {
                          // Calculate actual status from source record (rack, network, or cabling)
                          // Always read from the latest store data to ensure consistency with button
                          let displayStatus = task.status;
                          // Normalize: show verification badge (1/2) when task is partially-verified
                          const displayStatusNorm = displayStatus ? String(displayStatus).toLowerCase().trim() : '';
                          if (displayStatusNorm === 'partially-verified' || displayStatusNorm === 'partially_verified') {
                            displayStatus = 'pending-verification';
                          }
                          
                          // For rack tasks, read actual status from rack (same logic as cabling: store + taskType + camelCase + space-separated)
                          if (task.source === 'rack-task' || task.source === 'rack-receiving' || task.source === 'rack') {
                            const hasValidPositionId = task.positionId && task.positionId.trim() !== '' && !task.positionId.startsWith('undo-');
                            const rackTaskFieldMap: Record<string, { statusField: string; nameField: string; assignedToField: string }> = {
                              'boost-workflow-receive': { statusField: 'boostWorkflowReceiveStatus', nameField: 'boostWorkflowReceiveTaskName', assignedToField: 'boostWorkflowReceiveAssignedTo' },
                              'pod-pairing': { statusField: 'podPairingStatus', nameField: 'podPairingTaskName', assignedToField: 'podPairingAssignedTo' },
                              'tor-patching': { statusField: 'torPatchingStatus', nameField: 'torPatchingTaskName', assignedToField: 'torPatchingAssignedTo' },
                              'boost-workflow-handoff': { statusField: 'boostWorkflowHandOffStatus', nameField: 'boostWorkflowHandOffTaskName', assignedToField: 'boostWorkflowHandOffAssignedTo' },
                            };
                            const unifiedToRackTaskType: Record<string, string> = { 'rack-receiving': 'boost-workflow-receive', 'trn2p-pod-cabling': 'pod-pairing', 'tor-patching': 'tor-patching', 'rack-handoff-final-verification': 'boost-workflow-handoff' };
                            const rackFromStore = hasValidPositionId && racks && typeof racks === 'object'
                              ? (racks as any)[task.positionId] ?? Object.values(racks as Record<string, unknown>).find((r: any) => (r?.positionId ?? r?.position ?? r?.id ?? '') === task.positionId) ?? null
                              : null;
                            const latestRack = rackFromStore || (hasValidPositionId ? getRack(task.positionId) : null) || task.originalData?.rack;
                            if (latestRack) {
                              const rackTaskType = task.originalData?.taskType ?? unifiedToRackTaskType[task.taskType] ?? task.taskType;
                              const taskInfo = rackTaskFieldMap[rackTaskType];
                              const statusField = task.originalData?.statusField ?? taskInfo?.statusField;
                              if (statusField) {
                                const spaceSep = camelCaseToSpaceSeparated(statusField);
                                const actualTaskStatus = (latestRack as any)[statusField] || (latestRack as any)[spaceSep] || 'pending';
                                const statusLower = String(actualTaskStatus).toLowerCase().trim();
                                if (statusLower === 'completed' || statusLower === 'complete') displayStatus = 'completed';
                                else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') displayStatus = 'pending-verification';
                                else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') displayStatus = 'in-progress';
                                else displayStatus = 'pending';
                              } else {
                                let foundTaskType: string | null = null;
                                for (const [taskType, info] of Object.entries(rackTaskFieldMap)) {
                                  const taskName = (latestRack as any)[info.nameField];
                                  const assignedTo = (latestRack as any)[info.assignedToField] || (latestRack as any)[camelCaseToSpaceSeparated(info.assignedToField)];
                                  if (taskName && taskName === task.name && isUserAssigned(assignedTo)) {
                                    foundTaskType = taskType;
                                    break;
                                  }
                                }
                                if (foundTaskType) {
                                  const info = rackTaskFieldMap[foundTaskType];
                                  const spaceSep = camelCaseToSpaceSeparated(info.statusField);
                                  const actualTaskStatus = (latestRack as any)[info.statusField] || (latestRack as any)[spaceSep] || 'pending';
                                  const statusLower = String(actualTaskStatus).toLowerCase().trim();
                                  if (statusLower === 'completed' || statusLower === 'complete') displayStatus = 'completed';
                                  else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') displayStatus = 'pending-verification';
                                  else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') displayStatus = 'in-progress';
                                  else displayStatus = 'pending';
                                }
                              }
                            }
                          }
                          // For cabling tasks, calculate actual status from cabling record
                          else if (task.source === 'cabling') {
                            const cablingFromCache = cabling.find((c: any) => {
                              const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                              return cPositionId === task.positionId;
                            });
                            
                            if (cablingFromCache) {
                              const cabling = cablingFromCache;
                              // Map task type to status field
                              const taskStatusMap: Record<string, string> = {
                                'label-printing': 'labelPrintingStatus',
                                'cable-staging': 'cableStagingStatus',
                                'cable-labeling': 'cableLabelingStatus',
                                'copper-fiber-running': 'copperFiberRunningStatus',
                                'brick-patching': 'brickPatchingStatus',
                                'fusion-rack-patching': 'fusionRackPatchingStatus',
                              };
                              const taskNameToTypeMap: Record<string, { statusField: string; nameField: string }> = {
                                'label-printing': { statusField: 'labelPrintingStatus', nameField: 'labelPrintingTaskName' },
                                'cable-staging': { statusField: 'cableStagingStatus', nameField: 'cableStagingTaskName' },
                                'cable-labeling': { statusField: 'cableLabelingStatus', nameField: 'cableLabelingTaskName' },
                                'copper-fiber-running': { statusField: 'copperFiberRunningStatus', nameField: 'copperFiberRunningTaskName' },
                                'brick-patching': { statusField: 'brickPatchingStatus', nameField: 'brickPatchingTaskName' },
                                'fusion-rack-patching': { statusField: 'fusionRackPatchingStatus', nameField: 'fusionRackPatchingTaskName' },
                              };
                              let resolvedTaskType = task.taskType && taskStatusMap[task.taskType] ? task.taskType : null;
                              if (!resolvedTaskType) {
                                for (const [taskType, taskInfo] of Object.entries(taskNameToTypeMap)) {
                                  const taskName = (cabling as any)[taskInfo.nameField];
                                  if (taskName && taskName === task.name) {
                                    resolvedTaskType = taskType;
                                    break;
                                  }
                                }
                              }
                              const statusField = resolvedTaskType ? taskStatusMap[resolvedTaskType] : null;
                              if (statusField) {
                                // Check both camelCase (GraphQL) and space-separated (DynamoDB) field names
                                // DynamoDB uses space-separated: "Label Printing Status"
                                // GraphQL uses camelCase: "labelPrintingStatus"
                                const spaceSeparatedStatusField = camelCaseToSpaceSeparated(statusField);
                                // Try camelCase first (GraphQL format from mutation response), then space-separated (DynamoDB format)
                                const actualTaskStatus = (cabling as any)[statusField] || 
                                                        (cabling as any)[spaceSeparatedStatusField] || 
                                                        (cabling as any)[`${spaceSeparatedStatusField}`] ||
                                                        'pending';
                                const statusLower = actualTaskStatus ? String(actualTaskStatus).toLowerCase().trim() : '';
                                
                                console.log(`🔍 [Status Badge] Cabling task status check:`, {
                                  taskType: task.taskType,
                                  statusField,
                                  spaceSeparatedStatusField,
                                  actualTaskStatus,
                                  statusLower,
                                  cablingKeys: Object.keys(cabling).filter(k => k.includes('Status') || k.includes('status')),
                                });
                                
                                if (statusLower === 'completed' || statusLower === 'complete') {
                                  displayStatus = 'completed';
                                } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'pending verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                  displayStatus = 'pending-verification';
                                } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                  displayStatus = 'in-progress';
                                } else {
                                  displayStatus = 'pending';
                                }
                                
                                console.log(`✅ [Status Badge] Final displayStatus:`, displayStatus);
                              }
                            }
                          }
                          // For network tasks, calculate actual status from network record
                          else if (task.source === 'network') {
                            const networkFromCache = network?.find((n: any) => {
                              const nPositionId = n.positionId || n.position || n.rackId || '';
                              return nPositionId === task.positionId;
                            });
                            
                            if (networkFromCache) {
                              const network = networkFromCache;
                              const networkMovedByAssignedTo = network.networkRackMovedByAssignedTo || 
                                                               (network as any).networkRackMovedByAssignedTo ||
                                                               (network as any)['Network Rack Moved By Assigned To'] ||
                                                               null;
                              const networkReceivedBy = network.networkRackReceivedBy || 
                                                       (network as any).networkRackReceivedBy ||
                                                       (network as any)['Network Rack Received By'] ||
                                                       null;
                              const networkMovedByStatus = network.networkRackMovedByStatus || (network as any).networkRackMovedByStatus;
                              const networkRackStatus = network.networkRackStatus || (network as any)['Received'] || (network as any)._receivedRaw || network.received || '';
                              
                              // Check which task the current user is assigned to
                              const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                              const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                              
                              // Determine which status to use based on user's assignment
                              let status: string | undefined;
                              if (isMoveTaskClaimedByUser) {
                                // User is assigned to move task - use move task status
                                status = networkMovedByStatus;
                              } else if (isReceiveTaskClaimedByUser) {
                                // User is assigned to receive task - use receive task status
                                status = networkRackStatus;
                              } else {
                                // Fallback to receive task status
                                status = networkRackStatus;
                              }
                              
                              // Normalize status
                              const statusLower = status ? String(status).toLowerCase().trim() : '';
                              if (statusLower === 'completed' || statusLower === 'complete') {
                                displayStatus = 'completed';
                              } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                displayStatus = 'pending-verification';
                              } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                displayStatus = 'in-progress';
                              } else {
                                displayStatus = 'pending';
                              }
                            }
                          }
                          
                          // Central workflow: derive effective status from TPVR data when available (refetched data has VerifiedBy/VerifiedApproved)
                          const normalizedSource = (task.source === 'rack-task' || task.source === 'rack-receiving') ? 'rack' : task.source;
                          const tpvrFields = tvprUtils?.getTPVRFieldNames(task.taskType, normalizedSource) ?? null;
                          let record: any = null;
                          if (task.source === 'cabling') {
                            record = cabling.find((c: any) => {
                              const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                              return cPositionId === task.positionId;
                            });
                          } else if (task.source === 'rack-task' || task.source === 'rack-receiving' || task.source === 'rack') {
                            record = getRack(task.positionId);
                          } else if (task.source === 'network') {
                            record = network.find((n: any) => {
                              const nPositionId = n.positionId || (n as any).position || (n as any).rackId || '';
                              return nPositionId === task.positionId;
                            });
                          }
                          let verifiedByVal: string | null = null;
                          let verifiedApprovedVal: string | null = null;
                          if (record && tpvrFields) {
                            const vbKey = tpvrFields.verifiedBy;
                            const vaKey = tpvrFields.verifiedApproved;
                            const vbSpace = camelCaseToSpaceSeparated(vbKey);
                            const vaSpace = camelCaseToSpaceSeparated(vaKey);
                            verifiedByVal = (record as any)[vbKey] ?? (record as any)[vbSpace] ?? null;
                            verifiedApprovedVal = (record as any)[vaKey] ?? (record as any)[vaSpace] ?? null;
                            if (!verifiedApprovedVal && typeof (record as any)[vaKey] === 'string') verifiedApprovedVal = (record as any)[vaKey];
                            if (!verifiedApprovedVal && record && typeof record === 'object') {
                              const key = Object.keys(record).find((k) => k.toLowerCase().includes('verified') && k.toLowerCase().includes('approved'));
                              if (key && (record as any)[key]) verifiedApprovedVal = String((record as any)[key]);
                            }
                            if (task.source === 'cabling' && tpvrFields.verificationRequestedTo) {
                              const vrtKey = tpvrFields.verificationRequestedTo;
                              const vrtSpace = camelCaseToSpaceSeparated(vrtKey);
                              verifiedByVal = verifiedByVal ?? (record as any)[vrtKey] ?? (record as any)[vrtSpace] ?? null;
                            }
                          }
const requiredVerifiers = tvprUtils?.parseVerifiedBy(verifiedByVal) ?? [];
                            const approvedVerifiers = tvprUtils?.parseVerifiedApproved(verifiedApprovedVal) ?? [];
                          let approvalCount = requiredVerifiers.length > 0
                            ? (tvprUtils?.countApprovalsFromRequired(verifiedApprovedVal, requiredVerifiers) ?? 0)
                            : approvedVerifiers.length;
                          const totalRequired = requiredVerifiers.length > 0 ? requiredVerifiers.length : 2;
                          const bothApproved = totalRequired >= 2 && approvalCount >= totalRequired;
                          const recordStatusVal = record && tpvrFields?.status ? ((record as any)[tpvrFields.status] ?? (record as any)[camelCaseToSpaceSeparated(tpvrFields.status)] ?? '') : '';
                          const recordStatusLower = String(recordStatusVal).toLowerCase().trim();
                          if (approvalCount === 0 && (recordStatusLower === 'partially-verified' || recordStatusLower === 'partially_verified') && totalRequired >= 2) {
                            approvalCount = 1;
                          }
                          if ((recordStatusLower === 'partially-verified' || recordStatusLower === 'partially_verified') && approvalCount > 1) {
                            approvalCount = 1;
                          }
                          const taskForTPVR = { status: displayStatus, verifiedBy: verifiedByVal, verifiedApproved: verifiedApprovedVal, verificationCount: approvalCount };
                          const workflow = resolveTPVRStateFn?.(taskForTPVR);
                          if (!workflow) return <span className="px-3 py-1 rounded-full text-xs text-gray-500">—</span>;
                          if (workflow.state === 'awaiting-verification' || workflow.state === 'verified') {
                            return (
                              <span className={`px-3 py-1 rounded-full text-xs font-semibold font-amazon ${workflow.state === 'verified' ? 'bg-green-600 text-white' : 'bg-yellow-500 text-amazon-dark'}`}>
                                {workflow.state === 'verified' ? `✓ ${workflow.label}` : `⏳ Waiting on Verify`}
                              </span>
                            );
                          }
                          const normalLabel = workflow.label;
                          const isProgress = normalLabel.toLowerCase().includes('progress');
                          return (
                            <span className={`px-3 py-1 rounded-full text-xs font-semibold font-amazon ${
                              normalLabel.toLowerCase().includes('verified') ? 'bg-green-600 text-white'
                                : isProgress ? 'bg-yellow-500 text-amazon-dark'
                                : 'bg-white text-gray-600'
                            }`}>
                              {normalLabel.replace(/-/g, ' ').toUpperCase()}
                            </span>
                          );
                        })()}
                        
                        {/* Toggle Complete/Undo button - always visible */}
                        {(() => {
                          // Get current status from rack to ensure accuracy (only if positionId is valid)
                          const hasValidPositionId = task.positionId && task.positionId.trim() !== '' && !task.positionId.startsWith('undo-');
                          const rack = hasValidPositionId ? getRack(task.positionId) : null;
                          const taskTypeMap: Record<string, string> = {
                            'rack-receiving': 'rackReceiving',
                            'rack-landing-rack-move': 'rackMove',
                            'trn2p-pod-cabling': 'podPairing',
                            'fiber-cabling-run': 'fiberCabling',
                            'copper-cabling-run': 'copperCabling',
                            'cabling': 'cabling', // Combined cabling task
                            'cable-patching-fiber': 'cablePatching',
                            'cable-patching-copper': 'cablePatching',
                            'brick-patching': 'brickPatching',
                            'tor-patching': 'torPatching',
                            'rack-handoff-final-verification': 'rackHandoff',
                          };
                          
                          const mappedTaskType = taskTypeMap[task.taskType] || task.taskType;
                          
                          // Check actual status from rack
                          let actualStatus = task.status;
                          // Normalize: treat partially-verified as pending-verification so button is disabled and shows "Awaiting Verification"
                          const actualStatusNorm = actualStatus ? String(actualStatus).toLowerCase().trim() : '';
                          if (actualStatusNorm === 'partially-verified' || actualStatusNorm === 'partially_verified') {
                            actualStatus = 'pending-verification';
                          }
                          
                          // For rack tasks, check task-specific status fields (include 'rack' for tasks built with source rack)
                          if ((task.source === 'rack-task' || task.source === 'rack-receiving' || task.source === 'rack')) {
                            // Always read directly from racks object (dependency of useMemo) to ensure fresh data
                            // This ensures status updates immediately after completion without page refresh
                            const rackFromStore = hasValidPositionId && racks ? (racks as any)[task.positionId] : null;
                            const latestRack = rackFromStore || rack || task.originalData?.rack;
                            // Initialize currentTaskType at the beginning of the block
                            let currentTaskType: string | null = null;
                            
                            // Map unified task types to specific task types (define at top level so it's always available)
                            const unifiedToRackTaskType: Record<string, string> = {
                              'rack-receiving': 'boost-workflow-receive',
                              'rack-landing-rack-move': 'rack-landing-rack-move',
                              'trn2p-pod-cabling': 'pod-pairing',
                              'tor-patching': 'tor-patching',
                              'rack-handoff-final-verification': 'boost-workflow-handoff',
                            };
                            
                            if (latestRack) {
                              // Map task type to rack task field names
                              const rackTaskFieldMap: Record<string, { statusField: string; nameField: string; assignedToField: string }> = {
                                'boost-workflow-receive': { 
                                  statusField: 'boostWorkflowReceiveStatus',
                                  nameField: 'boostWorkflowReceiveTaskName',
                                  assignedToField: 'boostWorkflowReceiveAssignedTo'
                                },
                                'pod-pairing': { 
                                  statusField: 'podPairingStatus',
                                  nameField: 'podPairingTaskName',
                                  assignedToField: 'podPairingAssignedTo'
                                },
                                'tor-patching': { 
                                  statusField: 'torPatchingStatus',
                                  nameField: 'torPatchingTaskName',
                                  assignedToField: 'torPatchingAssignedTo'
                                },
                                'boost-workflow-handoff': { 
                                  statusField: 'boostWorkflowHandOffStatus',
                                  nameField: 'boostWorkflowHandOffTaskName',
                                  assignedToField: 'boostWorkflowHandOffAssignedTo'
                                },
                              };
                              
                              // Try to find the current task type by matching task name or task type
                              // First, try to match by task name (most reliable)
                              let foundTaskType: string | null = null;
                              for (const [taskType, taskInfo] of Object.entries(rackTaskFieldMap)) {
                                const taskName = (latestRack as any)[taskInfo.nameField];
                                const assignedTo = (latestRack as any)[taskInfo.assignedToField];
                                
                                // Match by task name (most reliable)
                                if (taskName && taskName === task.name && isUserAssigned(assignedTo)) {
                                  foundTaskType = taskType;
                                  break;
                                }
                              }
                              
                              // If not found by name, try to match by unified task type
                              if (!foundTaskType) {
                                // Try to find by unified task type
                                if (unifiedToRackTaskType[task.taskType]) {
                                  foundTaskType = unifiedToRackTaskType[task.taskType];
                                } else {
                                  // Last resort: find first task assigned to current user
                                  const rackWorkflowOrder = ['boost-workflow-receive', 'pod-pairing', 'tor-patching', 'boost-workflow-handoff'];
                                  for (const taskType of rackWorkflowOrder) {
                                    const taskInfo = rackTaskFieldMap[taskType];
                                    if (taskInfo) {
                                      const taskName = (latestRack as any)[taskInfo.nameField];
                                      const assignedTo = (latestRack as any)[taskInfo.assignedToField];
                                      
                                      if (taskName && isUserAssigned(assignedTo)) {
                                        foundTaskType = taskType;
                                        break;
                                      }
                                    }
                                  }
                                }
                              }
                              
                              // If we found the task type, get its status
                              // Store foundTaskType as currentTaskType for use in undo modal
                              currentTaskType = foundTaskType;
                              
                              if (foundTaskType) {
                                const taskInfo = rackTaskFieldMap[foundTaskType];
                                if (taskInfo) {
                                  const status = (latestRack as any)[taskInfo.statusField];
                                  // Normalize status
                                  const statusLower = status ? String(status).toLowerCase().trim() : '';
                                  if (statusLower === 'completed' || statusLower === 'complete') {
                                    actualStatus = 'completed';
                                  } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'pending verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                    actualStatus = 'pending-verification';
                                  } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                    actualStatus = 'in-progress';
                                  } else {
                                    actualStatus = 'pending';
                                  }
                                }
                              }
                              
                              // CRITICAL: If task.taskType is a specific task type (not a generic one), use it instead
                              // This ensures we undo the exact task that was clicked, not the first task found
                              if (task.taskType && rackTaskFieldMap[task.taskType]) {
                                // task.taskType is a specific task type like 'boost-workflow-handoff'
                                currentTaskType = task.taskType;
                                console.log(`✅ Using task.taskType for undo: ${task.taskType} (instead of foundTaskType: ${foundTaskType})`);
                              } else if (task.taskType && unifiedToRackTaskType[task.taskType]) {
                                // task.taskType is a unified type like 'rack-handoff-final-verification', map it
                                currentTaskType = unifiedToRackTaskType[task.taskType];
                                console.log(`✅ Mapped task.taskType for undo: ${task.taskType} -> ${currentTaskType}`);
                              }
                            }
                          } else if (rack?.taskState && mappedTaskType) {
                            const taskStateKey = mappedTaskType as keyof NonNullable<Rack['taskState']>;
                            const taskState = rack.taskState[taskStateKey];
                            if (taskState) {
                              const taskStatus = taskState.status;
                              if (taskStatus === 'completed') {
                                actualStatus = 'completed';
                              } else if (taskStatus === 'pending-verification' || taskStatus === 'pending_verification' || taskStatus === 'partially-verified' || taskStatus === 'partially_verified') {
                                actualStatus = 'pending-verification';
                              } else if (taskStatus === 'in_progress' || taskStatus === 'in-progress') {
                                actualStatus = 'in-progress';
                              } else {
                                actualStatus = 'pending';
                              }
                            }
                          } else if (task.source === 'cabling') {
                            // For cabling tasks, check the specific task status field
                            const cablingRecord = cabling.find((c: any) => {
                              const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                              return cPositionId === task.positionId;
                            });
                            if (cablingRecord) {
                              // Map task type to status field and task name field
                              const taskInfoMap: Record<string, { statusField: string; nameField: string }> = {
                                'label-printing': { statusField: 'labelPrintingStatus', nameField: 'labelPrintingTaskName' },
                                'cable-staging': { statusField: 'cableStagingStatus', nameField: 'cableStagingTaskName' },
                                'cable-labeling': { statusField: 'cableLabelingStatus', nameField: 'cableLabelingTaskName' },
                                'copper-fiber-running': { statusField: 'copperFiberRunningStatus', nameField: 'copperFiberRunningTaskName' },
                                'brick-patching': { statusField: 'brickPatchingStatus', nameField: 'brickPatchingTaskName' },
                                'fusion-rack-patching': { statusField: 'fusionRackPatchingStatus', nameField: 'fusionRackPatchingTaskName' },
                              };
                              
                              // First try to get task type from originalData
                              let actualTaskType = task.originalData?.taskType;
                              
                              // If not found, try to find by matching task name
                              if (!actualTaskType) {
                                for (const [taskType, taskInfo] of Object.entries(taskInfoMap)) {
                                  const taskName = (cablingRecord as any)[taskInfo.nameField];
                                  if (taskName && taskName === task.name) {
                                    actualTaskType = taskType;
                                    break;
                                  }
                                }
                              }
                              
                              // If still not found, use task.taskType as fallback
                              if (!actualTaskType) {
                                actualTaskType = task.taskType;
                              }
                              
                              const taskInfo = taskInfoMap[actualTaskType];
                              if (taskInfo) {
                                const status = (cablingRecord as any)[taskInfo.statusField];
                                const statusLower = status ? String(status).toLowerCase().trim() : '';
                                if (statusLower === 'completed' || statusLower === 'complete') {
                                  actualStatus = 'completed';
                                } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'pending verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                  actualStatus = 'pending-verification';
                                } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                  actualStatus = 'in-progress';
                                } else {
                                  actualStatus = 'pending';
                                }
                              }
                            }
                          } else if (task.source === 'network') {
                            // For network tasks, check the correct status field based on which task the current user is assigned to
                            const networkRecord = network?.find((n: any) => {
                              const nPositionId = n.positionId || n.position || n.rackId || '';
                              return nPositionId === task.positionId;
                            });
                            if (networkRecord) {
                              // CRITICAL: Check both camelCase (GraphQL) and space-separated (DynamoDB) field names
                              const networkMovedByAssignedTo = networkRecord.networkRackMovedByAssignedTo || 
                                                              (networkRecord as any).networkRackMovedByAssignedTo ||
                                                              (networkRecord as any)['Network Rack Moved By Assigned To'] ||
                                                              null;
                              const networkMovedByStatus = networkRecord.networkRackMovedByStatus || (networkRecord as any).networkRackMovedByStatus;
                              const networkReceivedBy = networkRecord.networkRackReceivedBy || 
                                                       (networkRecord as any).networkRackReceivedBy ||
                                                       (networkRecord as any)['Network Rack Received By'] ||
                                                       null;
                              const networkRackStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received || '';
                              
                              // Check which task the current user is assigned to (not just any claimed task)
                              const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                              const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                              
                              const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                              const isReceiveTaskCompleted = networkRackStatus === 'completed' || networkRackStatus === 'COMPLETED' || 
                                                             (typeof networkRackStatus === 'string' && networkRackStatus.toLowerCase() === 'completed');
                              
                              // Check the correct status field based on which task the current user is assigned to
                              // Priority: Check which task the user is assigned to, then check status
                              let status: string | undefined;
                              if (isMoveTaskClaimedByUser) {
                                // User is assigned to move task - check move task status
                                status = networkMovedByStatus;
                              } else if (isReceiveTaskClaimedByUser) {
                                // User is assigned to receive task - check receive task status
                                status = networkRackStatus;
                              } else {
                                // User is not assigned to either task - default to receive task status
                                status = networkRackStatus;
                              }
                              
                              // Normalize status - handle all possible status field variations
                              const statusLower = status ? String(status).toLowerCase().trim() : '';
                              if (statusLower === 'completed' || statusLower === 'complete') {
                                actualStatus = 'completed';
                              } else if (statusLower === 'pending-verification' || statusLower === 'pending_verification' || statusLower === 'pending verification' || statusLower === 'partially-verified' || statusLower === 'partially_verified') {
                                actualStatus = 'pending-verification';
                              } else if (statusLower === 'in_progress' || statusLower === 'in-progress' || statusLower === 'in progress') {
                                actualStatus = 'in-progress';
                              } else {
                                actualStatus = 'pending';
                              }
                            }
                          }
                          
                          // Final normalize: ensure partially-verified is always treated as pending-verification (disabled button, "Awaiting Verification")
                          const finalStatusLower = actualStatus ? String(actualStatus).toLowerCase().trim() : '';
                          if (finalStatusLower === 'partially-verified' || finalStatusLower === 'partially_verified') {
                            actualStatus = 'pending-verification';
                          }
                          
                          // Derive effective status from TPVR data when available (so UI updates after refetch with VerifiedBy/VerifiedApproved)
                          const btnNormalizedSource = (task.source === 'rack-task' || task.source === 'rack-receiving') ? 'rack' : task.source;
                          const btnTpvrFields = tvprUtils?.getTPVRFieldNames(task.taskType, btnNormalizedSource) ?? null;
                          let btnRecord: any = null;
                          if (task.source === 'cabling') {
                            btnRecord = cabling.find((c: any) => (c.positionId || (c as any).position || (c as any).rackId || '') === task.positionId);
                          } else if (task.source === 'rack-task' || task.source === 'rack-receiving' || task.source === 'rack') {
                            btnRecord = getRack(task.positionId);
                          } else if (task.source === 'network') {
                            btnRecord = network.find((n: any) => (n.positionId || (n as any).position || (n as any).rackId || '') === task.positionId);
                          }
                          let btnApprovalCount = 0;
                          let btnTotalRequired = 0;
                          let btnVerifiedBy: string | null = null;
                          let btnVerifiedApproved: string | null = null;
                          if (btnRecord && btnTpvrFields) {
                            const vbKey = btnTpvrFields.verifiedBy;
                            const vaKey = btnTpvrFields.verifiedApproved;
                            const vbSpace = camelCaseToSpaceSeparated(vbKey);
                            const vaSpace = camelCaseToSpaceSeparated(vaKey);
                            btnVerifiedBy = (btnRecord as any)[vbKey] ?? (btnRecord as any)[vbSpace] ?? null;
                            btnVerifiedApproved = (btnRecord as any)[vaKey] ?? (btnRecord as any)[vaSpace] ?? null;
                            let vaVal = btnVerifiedApproved;
                            if (!vaVal && typeof (btnRecord as any)[vaKey] === 'string') vaVal = (btnRecord as any)[vaKey];
                            if (!vaVal && btnRecord && typeof btnRecord === 'object') {
                              const key = Object.keys(btnRecord).find((k) => k.toLowerCase().includes('verified') && k.toLowerCase().includes('approved'));
                              if (key && (btnRecord as any)[key]) vaVal = String((btnRecord as any)[key]);
                            }
                            btnVerifiedApproved = vaVal;
                            if (task.source === 'cabling' && btnTpvrFields.verificationRequestedTo) {
                              btnVerifiedBy = btnVerifiedBy ?? (btnRecord as any)[btnTpvrFields.verificationRequestedTo] ?? (btnRecord as any)[camelCaseToSpaceSeparated(btnTpvrFields.verificationRequestedTo)] ?? null;
                            }
                            const reqV = tvprUtils?.parseVerifiedBy(btnVerifiedBy) ?? [];
                            const appV = tvprUtils?.parseVerifiedApproved(vaVal) ?? [];
                            btnTotalRequired = reqV.length > 0 ? reqV.length : 2;
                            btnApprovalCount = reqV.length > 0 ? (tvprUtils?.countApprovalsFromRequired(vaVal, reqV) ?? 0) : appV.length;
                            const btnRecordStatusVal = (btnRecord as any)[btnTpvrFields.status] ?? (btnRecord as any)[camelCaseToSpaceSeparated(btnTpvrFields.status)] ?? '';
                            const btnRecordStatusLower = String(btnRecordStatusVal).toLowerCase().trim();
                            if (btnApprovalCount === 0 && (btnRecordStatusLower === 'partially-verified' || btnRecordStatusLower === 'partially_verified') && btnTotalRequired >= 2) btnApprovalCount = 1;
                            if ((btnRecordStatusLower === 'partially-verified' || btnRecordStatusLower === 'partially_verified') && btnApprovalCount > 1) btnApprovalCount = 1;
                          }
                          const btnTaskForTPVR = { status: actualStatus, verifiedBy: btnVerifiedBy, verifiedApproved: btnVerifiedApproved, verificationCount: btnApprovalCount };
                          const buttonWorkflow = resolveTPVRStateFn?.(btnTaskForTPVR);
                          if (!buttonWorkflow) return null;
                          return (
                            <button
                              type="button"
                              onClick={async (e) => {
                                try {
                                  e.stopPropagation();
                                  // When task is completed (verified), allow click to open undo modal; only block when awaiting TPVR
                                  if (buttonWorkflow.disableCompleteButton && buttonWorkflow.state !== 'verified') return;
                                  console.log('Complete button clicked:', {
                                    taskSource: task.source,
                                    taskType: task.taskType,
                                    positionId: task.positionId,
                                    actualStatus,
                                    taskName: task.name,
                                  });
                                  
                                  const currentUserName = authSession?.user?.name || '';
                                  
                                  // Check if this is a verification task
                                  if (task.name?.startsWith('Verify:')) {
                                    // Handle verification action
                                    try {
                                      // Extract original task info from verification task name
                                      // Format: "Verify: [taskName] at [positionId]"
                                      const verifyMatch = task.name.match(/^Verify: (.+) at (.+)$/);
                                      if (verifyMatch) {
                                        const originalTaskName = verifyMatch[1];
                                        const verifyPositionId = verifyMatch[2] || task.positionId;
                                        
                                        // Find the original task to update TPVR fields
                                        if (task.source === 'cabling') {
                                          const cablingList = useAppStore.getState().cablingSlice.data ?? [];
                                          const cabling = cablingList.find((c: any) => (c.positionId || c.position || c.rackId) === verifyPositionId);
                                          if (cabling) {
                                            const { dataService } = await getDataService();
                                            // Map task name to task type and TPVR fields
                                            const taskNameToType: Record<string, { taskType: string; verifier1Field: string; verifier2Field: string }> = {
                                              'Label Printing': { taskType: 'label-printing', verifier1Field: 'labelPrintingVerifiedBy1', verifier2Field: 'labelPrintingVerifiedBy2' },
                                              'Cable Labeling': { taskType: 'cable-labeling', verifier1Field: 'cableLabelingVerifiedBy1', verifier2Field: 'cableLabelingVerifiedBy2' },
                                              'Copper and Fiber Running': { taskType: 'copper-fiber-running', verifier1Field: 'copperFiberRunningVerifiedBy1', verifier2Field: 'copperFiberRunningVerifiedBy2' },
                                              'Brick Patching': { taskType: 'brick-patching', verifier1Field: 'brickPatchingVerifiedBy1', verifier2Field: 'brickPatchingVerifiedBy2' },
                                              'Fusion Rack Patching': { taskType: 'fusion-rack-patching', verifier1Field: 'fusionRackPatchingVerifiedBy1', verifier2Field: 'fusionRackPatchingVerifiedBy2' },
                                            };
                                            
                                            const taskInfo = taskNameToType[originalTaskName];
                                            if (taskInfo) {
                                              const updatedCabling: any = { ...cabling };
                                              // Set verifier 1 or 2 based on which is empty
                                              if (!(updatedCabling as any)[taskInfo.verifier1Field]) {
                                                (updatedCabling as any)[taskInfo.verifier1Field] = currentUserName;
                                              } else if (!(updatedCabling as any)[taskInfo.verifier2Field]) {
                                                (updatedCabling as any)[taskInfo.verifier2Field] = currentUserName;
                                              }
                                              
                                              await dataService.saveCabling(updatedCabling);
                                              
                                              // Mark verification task as completed
                                              if (completeTaskForCabling) {
                                                await completeTaskForCabling(verifyPositionId, taskInfo.taskType, currentUserName);
                                              }
                                              
                                              console.log(`✅ Verification completed! You have verified ${originalTaskName} at position ${verifyPositionId}.`);
                                              setRefreshTrigger(prev => prev + 1);
                                              return;
                                            }
                                          }
                                        } else if (task.source === 'rack-task' || task.source === 'rack-receiving') {
                                          const rack = getRack(verifyPositionId);
                                          if (rack) {
                                            const taskNameToType: Record<string, { taskType: string; verifier1Field: string; verifier2Field: string }> = {
                                              'Boost Workflow Receive': { taskType: 'boost-workflow-receive', verifier1Field: 'boostWorkflowReceiveVerifiedBy1', verifier2Field: 'boostWorkflowReceiveVerifiedBy2' },
                                              'TOR Patching': { taskType: 'tor-patching', verifier1Field: 'torPatchingVerifiedBy1', verifier2Field: 'torPatchingVerifiedBy2' },
                                            };
                                            
                                            const taskInfo = taskNameToType[originalTaskName];
                                            if (taskInfo) {
                                              const updatedRack: any = { ...rack };
                                              // Set verifier 1 or 2 based on which is empty
                                              if (!(updatedRack as any)[taskInfo.verifier1Field]) {
                                                (updatedRack as any)[taskInfo.verifier1Field] = currentUserName;
                                              } else if (!(updatedRack as any)[taskInfo.verifier2Field]) {
                                                (updatedRack as any)[taskInfo.verifier2Field] = currentUserName;
                                              }
                                              
                                              await updateRack(verifyPositionId, updatedRack);
                                              
                                              // Mark verification task as completed
                                              if (completeTaskForRack) {
                                                await completeTaskForRack(verifyPositionId, taskInfo.taskType, currentUserName);
                                              }
                                              
                                              console.log(`✅ Verification completed! You have verified ${originalTaskName} at position ${verifyPositionId}.`);
                                              setRefreshTrigger(prev => prev + 1);
                                              return;
                                            }
                                          }
                                        }
                                      }
                                    } catch (verifyError) {
                                      console.error('Error handling verification:', verifyError);
                                      console.error('Error completing verification');
                                      return;
                                    }
                                  }
                                  
                                  // For rack tasks, check if there's a next task available
                                  // If current task is completed but next task exists, allow completing the next task
                                  if ((task.source === 'rack-task' || task.source === 'rack-receiving') && actualStatus === 'completed') {
                                  const rack = task.originalData?.rack;
                                  if (rack) {
                                    // Map task type to rack task field names
                                    const rackTaskFieldMap: Record<string, { nameField: string; statusField: string; assignedToField: string }> = {
                                      'boost-workflow-receive': {
                                        nameField: 'boostWorkflowReceiveTaskName',
                                        statusField: 'boostWorkflowReceiveStatus',
                                        assignedToField: 'boostWorkflowReceiveAssignedTo'
                                      },
                                      'pod-pairing': {
                                        nameField: 'podPairingTaskName',
                                        statusField: 'podPairingStatus',
                                        assignedToField: 'podPairingAssignedTo'
                                      },
                                      'tor-patching': {
                                        nameField: 'torPatchingTaskName',
                                        statusField: 'torPatchingStatus',
                                        assignedToField: 'torPatchingAssignedTo'
                                      },
                                      'boost-workflow-handoff': {
                                        nameField: 'boostWorkflowHandOffTaskName',
                                        statusField: 'boostWorkflowHandOffStatus',
                                        assignedToField: 'boostWorkflowHandOffAssignedTo'
                                      },
                                    };
                                    
                                    // Find current task type (for undo modal)
                                    let currentTaskType: string | null = null;
                                    const rackWorkflowOrder = ['boost-workflow-receive', 'pod-pairing', 'tor-patching', 'boost-workflow-handoff'];
                                    for (const taskType of rackWorkflowOrder) {
                                      const taskInfo = rackTaskFieldMap[taskType];
                                      if (taskInfo) {
                                        const taskName = (rack as any)[taskInfo.nameField];
                                        const assignedTo = (rack as any)[taskInfo.assignedToField];
                                        const status = (rack as any)[taskInfo.statusField];
                                        
                                        if (taskName && isUserAssigned(assignedTo)) {
                                          const statusLower = status ? String(status).toLowerCase().trim() : '';
                                          if (statusLower === 'completed' || statusLower === 'complete') {
                                            currentTaskType = taskType;
                                            break;
                                          }
                                        }
                                      }
                                    }
                                    
                                    // Open undo modal for rack task (no "complete next task" prompt)
                                    try {
                                      // CRITICAL: Determine the exact task type to undo
                                      // Priority: 1. originalData.taskType (most reliable - contains the specific task type), 2. currentTaskType (found from rack), 3. task.taskType (unified type), 4. fallback
                                      
                                      // Map unified task types to specific task types
                                      const unifiedToRackTaskType: Record<string, string> = {
                                        'rack-receiving': 'boost-workflow-receive',
                                        'rack-landing-rack-move': 'rack-landing-rack-move',
                                        'trn2p-pod-cabling': 'pod-pairing',
                                        'tor-patching': 'tor-patching',
                                        'rack-handoff-final-verification': 'boost-workflow-handoff',
                                      };
                                      
                                      // List of specific task types that have direct fields
                                      const specificTaskTypes = ['boost-workflow-receive', 'pod-pairing', 'tor-patching', 'boost-workflow-handoff'];
                                      
                                      let actualTaskType: string;
                                      
                                      // Priority 1: Use originalData.taskType (most reliable - contains the specific task type like 'pod-pairing')
                                      // This is set when the task is created and contains the exact task type, not the unified type
                                      if (task.originalData?.taskType && specificTaskTypes.includes(task.originalData.taskType)) {
                                        actualTaskType = task.originalData.taskType;
                                        console.log(`✅ Using originalData.taskType (specific): ${actualTaskType}`);
                                      }
                                      // Priority 2: Use currentTaskType found from rack (if available)
                                      else if (currentTaskType && specificTaskTypes.includes(currentTaskType)) {
                                        actualTaskType = currentTaskType;
                                        console.log(`✅ Using currentTaskType (from rack): ${actualTaskType}`);
                                      }
                                      // Priority 3: If task.taskType is a specific task type, use it directly
                                      else if (task.taskType && specificTaskTypes.includes(task.taskType)) {
                                        actualTaskType = task.taskType;
                                        console.log(`✅ Using task.taskType (specific): ${actualTaskType}`);
                                      }
                                      // Priority 4: If task.taskType is a unified type, map it
                                      else if (task.taskType && unifiedToRackTaskType[task.taskType]) {
                                        actualTaskType = unifiedToRackTaskType[task.taskType];
                                        console.log(`⚠️ Mapped task.taskType (unified): ${task.taskType} -> ${actualTaskType} (this may be wrong if multiple tasks share this unified type)`);
                                      }
                                      // Priority 5: Fallback to originalData.taskType even if not in specificTaskTypes
                                      else if (task.originalData?.taskType) {
                                        actualTaskType = task.originalData.taskType;
                                        console.log(`⚠️ Using originalData.taskType (fallback): ${actualTaskType}`);
                                      }
                                      // Priority 6: Last resort fallback
                                      else {
                                        actualTaskType = task.taskType || 'rack-task';
                                        console.log(`⚠️ Using fallback taskType: ${actualTaskType}`);
                                      }
                                      
                                      console.log('Opening undo modal for rack task:', {
                                        positionId: task.positionId,
                                        taskName: task.name,
                                        taskType: task.taskType,
                                        currentTaskType,
                                        actualTaskType,
                                        originalDataTaskType: task.originalData?.taskType,
                                      });
                                      
                                      // Open undo modal for rack task
                                      setUndoModal({
                                        isOpen: true,
                                        positionId: task.positionId || '',
                                        taskName: task.name || 'Unknown Task',
                                        taskType: task.taskType || 'rack-task',
                                        mappedTaskType: actualTaskType,
                                        source: task.source === 'rack-receiving' ? 'rack-receiving' : 'rack-task',
                                      });
                                      setUndoReason('');
                                      return;
                                    } catch (error) {
                                      console.error('Error opening undo modal for rack task:', error);
                                      console.error('Error opening undo modal');
                                      return;
                                    }
                                  } else {
                                    // Rack not found in originalData, but task is completed - still open undo modal
                                    try {
                                      // Use same priority logic as above - prioritize originalData.taskType
                                      const unifiedToRackTaskType: Record<string, string> = {
                                        'rack-receiving': 'boost-workflow-receive',
                                        'rack-landing-rack-move': 'rack-landing-rack-move',
                                        'trn2p-pod-cabling': 'pod-pairing',
                                        'tor-patching': 'tor-patching',
                                        'rack-handoff-final-verification': 'boost-workflow-handoff',
                                      };
                                      
                                      const specificTaskTypes = ['boost-workflow-receive', 'pod-pairing', 'tor-patching', 'boost-workflow-handoff'];
                                      
                                      let actualTaskType: string;
                                      
                                      // Priority 1: Use originalData.taskType (most reliable)
                                      if (task.originalData?.taskType && specificTaskTypes.includes(task.originalData.taskType)) {
                                        actualTaskType = task.originalData.taskType;
                                        console.log(`✅ Using originalData.taskType (specific): ${actualTaskType}`);
                                      }
                                      // Priority 2: If task.taskType is a specific task type, use it directly
                                      else if (task.taskType && specificTaskTypes.includes(task.taskType)) {
                                        actualTaskType = task.taskType;
                                        console.log(`✅ Using task.taskType (specific): ${actualTaskType}`);
                                      }
                                      // Priority 3: If task.taskType is a unified type, map it
                                      else if (task.taskType && unifiedToRackTaskType[task.taskType]) {
                                        actualTaskType = unifiedToRackTaskType[task.taskType];
                                        console.log(`⚠️ Mapped task.taskType (unified): ${task.taskType} -> ${actualTaskType}`);
                                      }
                                      // Priority 4: Fallback to originalData.taskType even if not in specificTaskTypes
                                      else if (task.originalData?.taskType) {
                                        actualTaskType = task.originalData.taskType;
                                        console.log(`⚠️ Using originalData.taskType (fallback): ${actualTaskType}`);
                                      }
                                      // Priority 5: Last resort fallback
                                      else {
                                        actualTaskType = task.taskType || 'rack-task';
                                        console.log(`⚠️ Using fallback taskType: ${actualTaskType}`);
                                      }
                                      
                                      setUndoModal({
                                        isOpen: true,
                                        positionId: task.positionId || '',
                                        taskName: task.name || 'Unknown Task',
                                        taskType: task.taskType || 'rack-task',
                                        mappedTaskType: actualTaskType,
                                        source: task.source === 'rack-receiving' ? 'rack-receiving' : 'rack-task',
                                      });
                                      setUndoReason('');
                                      return;
                                    } catch (error) {
                                      console.error('Error opening undo modal for rack task:', error);
                                      console.error('Error opening undo modal');
                                      return;
                                    }
                                  }
                                }
                                
                                // For network tasks, check if task is completed - if so, open undo modal
                                if ((task.source === 'network') && (actualStatus === 'completed' || actualStatus?.toLowerCase() === 'completed')) {
                                  try {
                                    // Get network data from cache to determine current active task
                                    const networkFromCache = network?.find((n: any) => {
                                      const nPositionId = n.positionId || n.position || n.rackId || '';
                                      const taskPositionId = task.positionId || task.position || '';
                                      return nPositionId === taskPositionId;
                                    });
                                    
                                    const networkRecord = networkFromCache || task.originalData?.network || task.originalData;
                                    
                                    // CRITICAL: Determine the exact task type to undo
                                    // Priority: 1. originalData.taskType (if it's a specific task type), 2. Determine from network status, 3. fallback
                                    
                                    // CRITICAL: Check both camelCase (GraphQL) and space-separated (DynamoDB) field names
                                    const networkReceivedBy = networkRecord?.networkRackReceivedBy ||
                                                             (networkRecord as any)?.networkRackReceivedBy ||
                                                             (networkRecord as any)?.['Network Rack Received By'] ||
                                                             null;
                                    const networkMovedByAssignedTo = networkRecord?.networkRackMovedByAssignedTo ||
                                                                     (networkRecord as any)?.networkRackMovedByAssignedTo ||
                                                                     (networkRecord as any)?.['Network Rack Moved By Assigned To'] ||
                                                                     null;
                                    const networkMovedByStatus = networkRecord?.networkRackMovedByStatus || (networkRecord as any)?.networkRackMovedByStatus;
                                    const networkRackStatus = networkRecord?.networkRackStatus || networkRecord?.received || '';
                                    
                                    // Check which task the current user is assigned to (not just any claimed task)
                                    const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                                    const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                                    
                                    const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                                    const isReceiveTaskCompleted = networkRackStatus === 'completed' || networkRackStatus === 'COMPLETED' || 
                                                                   (typeof networkRackStatus === 'string' && networkRackStatus.toLowerCase() === 'completed');
                                    
                                    // List of specific network task types
                                    const networkTaskTypes = ['network-rack-receive', 'rack-landing-rack-move'];
                                    
                                    let networkTaskType: 'network-rack-receive' | 'rack-landing-rack-move';
                                    let taskName: string;
                                    
                                    // Priority 1: Use originalData.taskType if it's a specific network task type
                                    if (task.originalData?.taskType && networkTaskTypes.includes(task.originalData.taskType)) {
                                      networkTaskType = task.originalData.taskType as 'network-rack-receive' | 'rack-landing-rack-move';
                                      taskName = networkTaskType === 'network-rack-receive' 
                                        ? 'Network Rack Receive' 
                                        : (networkRecord?.networkRackMovedByTaskName || 'Network Rack Moved By');
                                      console.log(`✅ Using originalData.taskType (specific): ${networkTaskType}`);
                                    }
                                    // Priority 2: Determine from which task the user is assigned to and which is completed
                                    else if (isMoveTaskClaimedByUser && isMoveTaskCompleted) {
                                      // User is assigned to move task and it's completed - undo move task
                                      networkTaskType = 'rack-landing-rack-move';
                                      taskName = networkRecord?.networkRackMovedByTaskName || (networkRecord as any)?.networkRackMovedByTaskName || 'Network Rack Moved By';
                                      console.log(`✅ Determined from user assignment: ${networkTaskType} (user assigned to move task, it's completed)`);
                                    }
                                    else if (isReceiveTaskClaimedByUser && isReceiveTaskCompleted) {
                                      // User is assigned to receive task and it's completed - undo receive task
                                      networkTaskType = 'network-rack-receive';
                                      taskName = 'Network Rack Receive';
                                      console.log(`✅ Determined from user assignment: ${networkTaskType} (user assigned to receive task, it's completed)`);
                                    }
                                    // Priority 3: If move task is completed (regardless of assignment), undo it
                                    else if (isMoveTaskCompleted) {
                                      networkTaskType = 'rack-landing-rack-move';
                                      taskName = networkRecord?.networkRackMovedByTaskName || (networkRecord as any)?.networkRackMovedByTaskName || 'Network Rack Moved By';
                                      console.log(`✅ Determined from status: ${networkTaskType} (move task is completed)`);
                                    }
                                    // Priority 4: If receive task is completed (regardless of assignment), undo it
                                    else if (isReceiveTaskCompleted) {
                                      networkTaskType = 'network-rack-receive';
                                      taskName = 'Network Rack Receive';
                                      console.log(`✅ Determined from status: ${networkTaskType} (receive task is completed)`);
                                    }
                                    // Priority 5: Fallback to receive task
                                    else {
                                      networkTaskType = 'network-rack-receive';
                                      taskName = 'Network Rack Receive';
                                      console.log(`⚠️ Using fallback: ${networkTaskType}`);
                                    }
                                    
                                    console.log('Opening undo modal for network task:', {
                                      positionId: task.positionId,
                                      taskName: taskName,
                                      taskType: task.taskType,
                                      originalDataTaskType: task.originalData?.taskType,
                                      networkTaskType,
                                      isMoveTaskClaimedByUser,
                                      isReceiveTaskClaimedByUser,
                                      isMoveTaskCompleted,
                                      isReceiveTaskCompleted,
                                      networkReceivedBy,
                                      networkMovedByAssignedTo,
                                    });
                                    
                                    // Open undo modal for network task
                                    setUndoModal({
                                      isOpen: true,
                                      positionId: task.positionId || '',
                                      taskName: taskName,
                                      taskType: task.taskType || 'network-rack-receive',
                                      mappedTaskType: networkTaskType,
                                      source: 'network',
                                    });
                                    setUndoReason('');
                                    return;
                                  } catch (error) {
                                    console.error('Error opening undo modal for network task:', error);
                                    console.error('Error opening undo modal');
                                    return;
                                  }
                                }
                                
                                // For cabling tasks, check if there's a next task available
                                // If current task is completed but next task exists, allow completing the next task
                                // Check status from both actualStatus and directly from cabling
                                let isCablingTaskCompleted = false;
                                if (task.source === 'cabling') {
                                  // First check actualStatus
                                  if (actualStatus === 'completed' || actualStatus?.toLowerCase() === 'completed') {
                                    isCablingTaskCompleted = true;
                                  } else {
                                    // Double-check by reading directly from cabling
                                    const cablingCheck = (cabling || []).find((c: any) => {
                                      const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                                      return cPositionId === task.positionId;
                                    });
                                    if (cablingCheck) {
                                      const taskType = task.originalData?.taskType || task.taskType;
                                      const taskStatusMap: Record<string, string> = {
                                        'label-printing': 'labelPrintingStatus',
                                        'cable-staging': 'cableStagingStatus',
                                        'cable-labeling': 'cableLabelingStatus',
                                        'copper-fiber-running': 'copperFiberRunningStatus',
                                        'brick-patching': 'brickPatchingStatus',
                                        'fusion-rack-patching': 'fusionRackPatchingStatus',
                                      };
                                      const statusField = taskStatusMap[taskType];
                                      if (statusField) {
                                        const status = (cablingCheck as any)[statusField];
                                        const statusLower = status ? String(status).toLowerCase().trim() : '';
                                        if (statusLower === 'completed' || statusLower === 'complete') {
                                          isCablingTaskCompleted = true;
                                        }
                                      }
                                    }
                                  }
                                }
                                
                                if (isCablingTaskCompleted) {
                                  // Open undo modal (no "complete next task" prompt)
                                  // Get actual task type for cabling tasks - use originalData.taskType which is the most reliable
                                  try {
                                    const actualTaskType = task.originalData?.taskType || task.taskType || 'cabling';
                                    
                                    console.log('Opening undo modal for cabling task:', {
                                      positionId: task.positionId,
                                      taskName: task.name,
                                      taskType: task.taskType,
                                      actualTaskType,
                                    });
                                    
                                    // Open undo modal for cabling task
                                    setUndoModal({
                                      isOpen: true,
                                      positionId: task.positionId || '',
                                      taskName: task.name || 'Unknown Task',
                                      taskType: task.taskType || 'cabling',
                                      mappedTaskType: actualTaskType, // This should be like 'label-printing', 'cable-staging', etc.
                                      source: 'cabling',
                                    });
                                    setUndoReason('');
                                    return;
                                  } catch (error) {
                                    console.error('Error opening undo modal:', error);
                                    console.error('Error opening undo modal');
                                    return;
                                  }
                                }
                                
                                // If task is not a completed cabling task, continue with normal flow
                                // Check if task requires manual entry
                                const manualEntryType = requiresManualEntry(task.taskType, task.source);
                                
                                if (manualEntryType) {
                                  // Load initial data from rack if available
                                  const rack = getRack(task.positionId);
                                  
                                  // For cabling tasks, get the actual task type from originalData
                                  let actualTaskType = mappedTaskType;
                                  if (task.source === 'cabling' && task.originalData?.taskType) {
                                    actualTaskType = task.originalData.taskType; // e.g., 'label-printing', 'cable-labeling'
                                  }
                                  
                                  // Open manual entry panel (only for cabling tasks that need it)
                                  setSelectedTaskForEntry({
                                    taskType: manualEntryType,
                                    positionId: task.positionId,
                                    taskName: task.name,
                                    mappedTaskType: actualTaskType, // Use actual task type for cabling tasks
                                    source: task.source,
                                  });
                                  setManualEntryOpen(true);
                                } else {
                                  // Check for existing blockers before showing completion modal
                                  let hasExistingBlocker = false;
                                  let blockerMessage = '';
                                  
                                  if (task.source === 'cabling') {
                                    const cablingRecord = cabling.find((c: any) => {
                                      const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                                      return cPositionId === task.positionId;
                                    });
                                    
                                    if (cablingRecord) {
                                      const blockedOnFiber = (cablingRecord as any).blockedOnFiber || (cablingRecord as any)['Blocked on Fiber?'] === 'Yes' || (cablingRecord as any)['Blocked on Fiber?'] === true;
                                      const blockedOnOrangeCopper = (cablingRecord as any).blockedOnOrangeCopper || (cablingRecord as any)['Blocked on Orange Copper?'] === 'Yes' || (cablingRecord as any)['Blocked on Orange Copper?'] === true;
                                      const blockedOnGreenCopper = (cablingRecord as any).blockedOnGreenCopper || (cablingRecord as any)['Blocked on Green Copper?'] === 'Yes' || (cablingRecord as any)['Blocked on Green Copper?'] === true;
                                      
                                      if (blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper) {
                                        hasExistingBlocker = true;
                                        const blockers = [];
                                        if (blockedOnFiber) blockers.push('Fiber');
                                        if (blockedOnOrangeCopper) blockers.push('Orange Copper');
                                        if (blockedOnGreenCopper) blockers.push('Green Copper');
                                        blockerMessage = `This task is blocked on: ${blockers.join(', ')}. Please resolve the blocker before completing the task.`;
                                      }
                                    }
                                  } else {
                                    const rack = getRack(task.positionId);
                                    if (rack) {
                                      const blockedOnFiber = rack.blockedOnFiber || false;
                                      const blockedOnOrangeCopper = rack.blockedOnOrangeCopper || false;
                                      const blockedOnGreenCopper = rack.blockedOnGreenCopper || false;
                                      
                                      if (blockedOnFiber || blockedOnOrangeCopper || blockedOnGreenCopper) {
                                        hasExistingBlocker = true;
                                        const blockers = [];
                                        if (blockedOnFiber) blockers.push('Fiber');
                                        if (blockedOnOrangeCopper) blockers.push('Orange Copper');
                                        if (blockedOnGreenCopper) blockers.push('Green Copper');
                                        blockerMessage = `This task is blocked on: ${blockers.join(', ')}. Please resolve the blocker before completing the task.`;
                                      }
                                    }
                                  }
                                  
                                  if (hasExistingBlocker) {
                                    console.warn(`⚠️ ${blockerMessage}`);
                                    return;
                                  }
                                  
                                  // Show completion modal with notes and blockers (for all tasks except copper-fiber-running and cable-staging)
                                  // Get actual task type from originalData (works for both cabling and rack tasks)
                                  let actualTaskType = mappedTaskType;
                                  if (task.originalData?.taskType) {
                                    // Use taskType from originalData (set when task was created)
                                    actualTaskType = task.originalData.taskType;
                                    console.log(`✅ [MyTasksPage] Using task type from originalData: ${actualTaskType}`);
                                  } else if (task.source === 'cabling' && task.originalData?.taskType) {
                                    actualTaskType = task.originalData.taskType;
                                  } else if ((task.source === 'rack-task' || task.source === 'rack-receiving') && task.originalData) {
                                    // FALLBACK: For rack tasks, find the task by checking which task is assigned to the current user
                                    const rack = task.originalData.rack || getRack(task.positionId);
                                    
                                    const rackTaskFieldMap: Record<string, string> = {
                                      'boost-workflow-receive': 'boostWorkflowReceiveTaskName',
                                      'pod-pairing': 'podPairingTaskName',
                                      'tor-patching': 'torPatchingTaskName',
                                      'boost-workflow-handoff': 'boostWorkflowHandOffTaskName',
                                    };
                                    
                                    // Try to find the task by checking which task is assigned to the current user
                                    let foundTaskType = false;
                                    for (const [rackTaskType, nameField] of Object.entries(rackTaskFieldMap)) {
                                      const taskName = (rack as any)?.[nameField];
                                      const assignedTo = (rack as any)?.[nameField.replace('TaskName', 'AssignedTo')];
                                      if (taskName && isUserAssigned(assignedTo)) {
                                        actualTaskType = rackTaskType;
                                        foundTaskType = true;
                                        console.log(`✅ [MyTasksPage] Found rack task type by assignment: ${rackTaskType} for user ${currentUserName}`);
                                        break;
                                      }
                                    }
                                    
                                    // If not found by assignment, try to match by task name
                                    if (!foundTaskType) {
                                      for (const [rackTaskType, nameField] of Object.entries(rackTaskFieldMap)) {
                                        const taskName = (rack as any)?.[nameField];
                                        if (taskName && taskName === task.name) {
                                          actualTaskType = rackTaskType;
                                          foundTaskType = true;
                                          console.log(`✅ [MyTasksPage] Found rack task type by name: ${rackTaskType} for task "${task.name}"`);
                                          break;
                                        }
                                      }
                                    }
                                    
                                    // LAST RESORT: Use unified task type mapping if still not found
                                    if (!foundTaskType) {
                                      const unifiedToRackTaskType: Record<string, string> = {
                                        'rack-receiving': 'boost-workflow-receive',
                                        'rack-landing-rack-move': 'rack-landing-rack-move',
                                        'tor-patching': 'tor-patching',
                                        'rack-handoff-final-verification': 'boost-workflow-handoff',
                                      };
                                      
                                      if (unifiedToRackTaskType[task.taskType]) {
                                        actualTaskType = unifiedToRackTaskType[task.taskType];
                                        console.log(`⚠️ [MyTasksPage] Using fallback unified task type mapping: ${task.taskType} -> ${actualTaskType}`);
                                      }
                                    }
                                  }
                                  
                                  // Check if task is completed - if so, open undo modal instead
                                  let isTaskCompleted = false;
                                  if (task.source === 'cabling') {
                                    const cablingRecordForStatus = cabling.find((c: any) => {
                                      const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                                      return cPositionId === task.positionId;
                                    });
                                    if (cablingRecordForStatus) {
                                      // Map task type to status field
                                      const taskStatusMap: Record<string, string> = {
                                        'label-printing': 'labelPrintingStatus',
                                        'cable-staging': 'cableStagingStatus',
                                        'cable-labeling': 'cableLabelingStatus',
                                        'copper-fiber-running': 'copperFiberRunningStatus',
                                        'brick-patching': 'brickPatchingStatus',
                                        'fusion-rack-patching': 'fusionRackPatchingStatus',
                                      };
                                      const statusField = taskStatusMap[actualTaskType] || taskStatusMap[task.taskType];
                                      if (statusField) {
                                        const status = (cablingRecordForStatus as any)[statusField];
                                        isTaskCompleted = status === 'completed' || status === 'COMPLETED';
                                      }
                                    }
                                  } else if (task.source === 'network') {
                                    const networkRecordForStatus = network?.find((n: any) => {
                                      const nPositionId = n.positionId || n.position || n.rackId || '';
                                      return nPositionId === task.positionId;
                                    });
                                    if (networkRecordForStatus) {
                                      // Determine which task is active: move task or receive task
                                      // CRITICAL: Check both camelCase (GraphQL) and space-separated (DynamoDB) field names
                                      const networkMovedByAssignedTo = networkRecordForStatus.networkRackMovedByAssignedTo || 
                                                                       (networkRecordForStatus as any).networkRackMovedByAssignedTo ||
                                                                       (networkRecordForStatus as any)['Network Rack Moved By Assigned To'] ||
                                                                       null;
                                      const networkMovedByStatus = networkRecordForStatus.networkRackMovedByStatus || (networkRecordForStatus as any).networkRackMovedByStatus;
                                      const networkReceivedBy = networkRecordForStatus.networkRackReceivedBy ||
                                                               (networkRecordForStatus as any).networkRackReceivedBy ||
                                                               (networkRecordForStatus as any)['Network Rack Received By'] ||
                                                               null;
                                      // Check receive task status from multiple possible fields
                                      const networkRackStatus = networkRecordForStatus.networkRackStatus || (networkRecordForStatus as any)['Received'] || (networkRecordForStatus as any)._receivedRaw || networkRecordForStatus.received || '';
                                      const networkReceiveStatusStr = networkRackStatus ? String(networkRackStatus).trim().toLowerCase() : '';
                                      
                                      // Determine if move task is active (claimed or completed)
                                      // CRITICAL: Task is claimed only if assignedTo has a non-empty value
                                      const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                                                 networkMovedByAssignedTo !== null && 
                                                                 networkMovedByAssignedTo !== undefined &&
                                                                 String(networkMovedByAssignedTo).trim() !== '';
                                      const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED' ||
                                                                  (networkMovedByStatus && String(networkMovedByStatus).trim().toLowerCase() === 'completed');
                                      const isMoveTaskActive = isMoveTaskClaimed || isMoveTaskCompleted;
                                      
                                      // Check receive task completion status
                                      const isReceiveTaskCompleted = networkReceiveStatusStr === 'completed' || networkReceiveStatusStr === 'complete' ||
                                                                      networkRackStatus === 'completed' || networkRackStatus === 'COMPLETED';
                                      
                                      // Check the correct status field based on active task
                                      if (isMoveTaskActive) {
                                        // Move task is active - check move task status
                                        isTaskCompleted = isMoveTaskCompleted;
                                        console.log(`🔍 [MyTasksPage] Checking move task completion: ${isTaskCompleted} (status: ${networkMovedByStatus})`);
                                      } else {
                                        // Receive task is active - check receive task status
                                        isTaskCompleted = isReceiveTaskCompleted;
                                        console.log(`🔍 [MyTasksPage] Checking receive task completion: ${isTaskCompleted} (status: ${networkRackStatus}, normalized: ${networkReceiveStatusStr})`);
                                      }
                                    }
                                  } else {
                                    // For rack tasks, check taskState
                                    const rack = getRack(task.positionId);
                                    if (rack && rack.taskState) {
                                      const taskTypeMap: Record<string, keyof NonNullable<Rack['taskState']>> = {
                                        'rackReceiving': 'rackReceiving',
                                        'rackMove': 'rackMove',
                                        'podPairing': 'podPairing',
                                        'fiberCabling': 'fiberCabling',
                                        'copperCabling': 'copperCabling',
                                        'cablePatching': 'cablePatching',
                                        'brickPatching': 'brickPatching',
                                        'torPatching': 'torPatching',
                                        'rackHandoff': 'rackHandoff',
                                      };
                                      const taskStateKey = taskTypeMap[actualTaskType] || actualTaskType as keyof NonNullable<Rack['taskState']>;
                                      if (taskStateKey && rack.taskState[taskStateKey]) {
                                        isTaskCompleted = rack.taskState[taskStateKey]?.status === 'completed';
                                      }
                                    }
                                  }
                                  
                                  // If task is completed, open undo modal; otherwise open completion modal
                                  if (isTaskCompleted) {
                                    // For network tasks, determine the correct task type and name
                                    let undoTaskName = task.name;
                                    let undoTaskType = task.taskType;
                                    let undoMappedTaskType = actualTaskType;
                                    
                                    if (task.source === 'network') {
                                      // Get network data from cache to determine current active task
                                      const networkFromCache = network?.find((n: any) => {
                                        const nPositionId = n.positionId || n.position || n.rackId || '';
                                        return nPositionId === task.positionId;
                                      });
                                      
                                      const networkRecord = networkFromCache || task.originalData?.network || task.originalData;
                                      
                                      if (networkRecord) {
                                        const networkMovedByAssignedTo = networkRecord.networkRackMovedByAssignedTo || 
                                                                       (networkRecord as any).networkRackMovedByAssignedTo ||
                                                                       (networkRecord as any)['Network Rack Moved By Assigned To'] ||
                                                                       null;
                                        const networkReceivedBy = networkRecord.networkRackReceivedBy || 
                                                                 (networkRecord as any).networkRackReceivedBy ||
                                                                 (networkRecord as any)['Network Rack Received By'] ||
                                                                 null;
                                        const networkMovedByStatus = networkRecord.networkRackMovedByStatus || (networkRecord as any).networkRackMovedByStatus;
                                        const networkRackStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received || '';
                                        
                                        // Check which task the current user is assigned to (not just any claimed task)
                                        const isMoveTaskClaimedByUser = isUserAssigned(networkMovedByAssignedTo);
                                        const isReceiveTaskClaimedByUser = isUserAssigned(networkReceivedBy);
                                        
                                        const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                                        const isReceiveTaskCompleted = networkRackStatus === 'completed' || networkRackStatus === 'COMPLETED' || 
                                                                       (typeof networkRackStatus === 'string' && networkRackStatus.toLowerCase() === 'completed');
                                        
                                        // Determine which task is completed and should be undone
                                        // Priority: Check which task the user is assigned to and which is completed
                                        if (isMoveTaskClaimedByUser && isMoveTaskCompleted) {
                                          // User is assigned to move task and it's completed - undo move task
                                          undoTaskType = 'rack-landing-rack-move';
                                          undoMappedTaskType = 'rack-landing-rack-move';
                                          undoTaskName = networkRecord.networkRackMovedByTaskName || (networkRecord as any).networkRackMovedByTaskName || 'Network Rack Moved By';
                                        } else if (isReceiveTaskClaimedByUser && isReceiveTaskCompleted) {
                                          // User is assigned to receive task and it's completed - undo receive task
                                          undoTaskType = 'network-rack-receive';
                                          undoMappedTaskType = 'network-rack-receive';
                                          undoTaskName = 'Network Rack Receive';
                                        } else if (isMoveTaskCompleted) {
                                          // Move task is completed (regardless of assignment)
                                          undoTaskType = 'rack-landing-rack-move';
                                          undoMappedTaskType = 'rack-landing-rack-move';
                                          undoTaskName = networkRecord.networkRackMovedByTaskName || (networkRecord as any).networkRackMovedByTaskName || 'Network Rack Moved By';
                                        } else if (isReceiveTaskCompleted) {
                                          // Receive task is completed (regardless of assignment)
                                          undoTaskType = 'network-rack-receive';
                                          undoMappedTaskType = 'network-rack-receive';
                                          undoTaskName = 'Network Rack Receive';
                                        }
                                      }
                                    }
                                    
                                    setUndoModal({
                                      isOpen: true,
                                      positionId: task.positionId,
                                      taskName: undoTaskName,
                                      taskType: undoTaskType,
                                      mappedTaskType: undoMappedTaskType,
                                      source: task.source,
                                    });
                                    setUndoReason(''); // Reset undo reason when opening modal
                                  } else {
                                    // For network tasks, dynamically determine the current task based on network record state
                                    let modalTaskName = task.name;
                                    let modalTaskType = task.taskType;
                                    let modalMappedTaskType = actualTaskType;
                                    
                                    if (task.source === 'network') {
                                      // Read from cache to get latest network state
                                      const networkFromCache = network?.find((n: any) => {
                                        const nPositionId = n.positionId || n.position || n.rackId || '';
                                        return nPositionId === task.positionId;
                                      });
                                      
                                      if (networkFromCache) {
                                        const networkRecord = networkFromCache;
                                        const networkReceivedBy = networkRecord.networkRackReceivedBy || 
                                                                 (networkRecord as any).networkRackReceivedBy ||
                                                                 (networkRecord as any)['Network Rack Received By'] ||
                                                                 null;
                                        const networkMovedByAssignedTo = networkRecord.networkRackMovedByAssignedTo || 
                                                                       (networkRecord as any).networkRackMovedByAssignedTo ||
                                                                       (networkRecord as any)['Network Rack Moved By Assigned To'] ||
                                                                       null;
                                        const networkMovedByStatus = networkRecord.networkRackMovedByStatus || (networkRecord as any).networkRackMovedByStatus || 'pending';
                                        const networkReceiveStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received || 'pending';
                                        
                                        const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                                                 networkMovedByAssignedTo !== null && 
                                                                 networkMovedByAssignedTo !== undefined &&
                                                                 String(networkMovedByAssignedTo).trim() !== '';
                                        const isMoveTaskInProgress = networkMovedByStatus === 'in_progress' || networkMovedByStatus === 'in-progress' || networkMovedByStatus === 'IN_PROGRESS';
                                        const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                                        const isReceiveTaskCompleted = networkReceiveStatus === 'completed' || networkReceiveStatus === 'COMPLETED' || 
                                                                       (typeof networkReceiveStatus === 'string' && networkReceiveStatus.toLowerCase() === 'completed');
                                        
                                        // Determine which task should be shown in the modal
                                        if (isMoveTaskClaimed || isMoveTaskInProgress || (isReceiveTaskCompleted && !isMoveTaskCompleted)) {
                                          // Move task is the current task
                                          modalTaskName = networkRecord.networkRackMovedByTaskName || (networkRecord as any).networkRackMovedByTaskName || 'Network Rack Moved By';
                                          modalTaskType = 'rack-landing-rack-move';
                                          modalMappedTaskType = 'rack-landing-rack-move';
                                        } else {
                                          // Receive task is the current task
                                          modalTaskName = 'Network Rack Receive';
                                          modalTaskType = 'network-rack-receive';
                                          modalMappedTaskType = 'network-rack-receive';
                                        }
                                      }
                                    }
                                    
                                    setCompletionModal({
                                      isOpen: true,
                                      positionId: task.positionId,
                                      taskName: modalTaskName,
                                      taskType: modalTaskType,
                                      mappedTaskType: modalMappedTaskType,
                                      source: task.source,
                                    });
                                  }
                                }
                                } catch (error) {
                                  console.error('Error in complete button click handler:', error);
                                  console.error('An error occurred');
                                }
                              }}
                              className={`flex items-center gap-1 px-3 py-1 text-white text-xs font-medium rounded-md transition-colors ${
                                buttonWorkflow.state === 'verified'
                                  ? 'bg-green-600 hover:bg-green-700'
                                  : buttonWorkflow.state === 'awaiting-verification'
                                  ? 'bg-yellow-500 hover:bg-yellow-600 cursor-not-allowed opacity-75'
                                  : task.name?.startsWith('Verify:')
                                  ? 'bg-purple-600 hover:bg-purple-700'
                                  : 'bg-blue-600 hover:bg-blue-700'
                              } ${(buttonWorkflow.disableCompleteButton && buttonWorkflow.state !== 'verified') ? 'cursor-not-allowed opacity-75' : 'cursor-pointer'}`}
                              disabled={buttonWorkflow.disableCompleteButton && buttonWorkflow.state !== 'verified'}
                              title={
                                buttonWorkflow.buttonLabel === 'Completed'
                                  ? 'Task completed - Click to undo'
                                  : buttonWorkflow.disableCompleteButton
                                  ? 'Task is waiting for TPVR verification - Cannot complete until both verifiers approve'
                                  : task.name?.startsWith('Verify:')
                                  ? 'Verify this work'
                                  : 'Complete Task'
                              }
                            >
                                  <CheckCircle2 size={14} />
                                  {task.name?.startsWith('Verify:') ? 'Verify' : (buttonWorkflow.buttonLabel === 'Awaiting Verification' ? 'Waiting on Verify' : buttonWorkflow.buttonLabel)}
                            </button>
                          );
                        })()}
                        
                        {/* Task Assignment Actions Button - Show for all tasks (not just assigned to current user) */}
                        {task.positionId && (() => {
                          // Map task type to the correct field
                          let mappedTaskType = task.taskType;
                          
                          // For rack tasks, map unified task type to new rack task type
                          if ((task.source === 'rack-task' || task.source === 'rack-receiving')) {
                            const rack = getRack(task.positionId) || task.originalData?.rack;
                            if (rack) {
                              // Direct mapping for new rack task types
                              const rackTaskFieldMap: Record<string, string> = {
                                'boost-workflow-receive': 'boostWorkflowReceiveTaskName',
                                'pod-pairing': 'podPairingTaskName',
                                'tor-patching': 'torPatchingTaskName',
                                'boost-workflow-handoff': 'boostWorkflowHandOffTaskName',
                              };
                              
                              // Try to find the task by checking which task fields are set
                              for (const [rackTaskType, nameField] of Object.entries(rackTaskFieldMap)) {
                                const taskName = (rack as any)?.[nameField];
                                if (taskName && taskName === task.name) {
                                  mappedTaskType = rackTaskType as any;
                                  break;
                                }
                              }
                              
                              // If not found by name, try to match by task type directly
                              if (mappedTaskType === task.taskType && rackTaskFieldMap[task.taskType]) {
                                mappedTaskType = task.taskType;
                              }
                            }
                          } else if (task.source === 'cabling') {
                            // For cabling tasks, use the actual task type from originalData (e.g., 'label-printing', 'cable-staging')
                            // The task.taskType is the unifiedTaskType ('fiber-cabling-run'), but we need the actual cabling task type
                            // These are the actual cabling task types that assignTaskToBuilder expects
                            // CRITICAL: originalData.taskType contains the specific task type (e.g., 'label-printing')
                            if (task.originalData?.taskType) {
                              mappedTaskType = task.originalData.taskType;
                              console.log(`✅ [MyTasksPage] Using originalData.taskType for cabling: ${mappedTaskType} (task.taskType was: ${task.taskType})`);
                            } else {
                              // Fallback: try to find by matching task name with cabling record
                              const cabling = task.originalData?.cabling;
                              if (cabling) {
                                const taskInfoMap: Record<string, { nameField: string }> = {
                                  'label-printing': { nameField: 'labelPrintingTaskName' },
                                  'cable-staging': { nameField: 'cableStagingTaskName' },
                                  'cable-labeling': { nameField: 'cableLabelingTaskName' },
                                  'copper-fiber-running': { nameField: 'copperFiberRunningTaskName' },
                                  'brick-patching': { nameField: 'brickPatchingTaskName' },
                                  'fusion-rack-patching': { nameField: 'fusionRackPatchingTaskName' },
                                };
                                
                                for (const [taskType, taskInfo] of Object.entries(taskInfoMap)) {
                                  const taskName = (cabling as any)[taskInfo.nameField];
                                  if (taskName && taskName === task.name) {
                                    // Type assertion: taskType from Object.entries is string, but we know it's a valid task type
                                    mappedTaskType = taskType as UnifiedTask['taskType'];
                                    console.log(`✅ [MyTasksPage] Found cabling task type by name match: ${taskType} for task name: ${task.name}`);
                                    break;
                                  }
                                }
                              }
                              
                              // Last resort: use task.taskType (unified type) - this should not happen
                              if (!mappedTaskType || mappedTaskType === task.taskType) {
                                console.warn(`⚠️ [MyTasksPage] Could not find specific cabling task type for "${task.name}", using unified type: ${task.taskType}`);
                                mappedTaskType = task.taskType;
                              }
                            }
                          } else if (task.source === 'network') {
                            // For network tasks, use the actual task type directly
                            mappedTaskType = task.taskType; // Keep as-is: 'network-rack-receive', 'rack-landing-rack-move'
                          } else {
                            // For rack tasks and other types, use the standard mapping
                            const taskTypeMap: Record<string, string> = {
                              'rack-receiving': 'rackReceiving',
                              'rack-landing-rack-move': 'rackMove',
                              'trn2p-pod-cabling': 'podPairing',
                              'fiber-cabling-run': 'fiberCabling',
                              'copper-cabling-run': 'copperCabling',
                              'cabling': 'cabling',
                              'cable-patching-fiber': 'cablePatching',
                              'cable-patching-copper': 'cablePatching',
                              'brick-patching': 'brickPatching',
                              'tor-patching': 'torPatching',
                              'rack-handoff-final-verification': 'rackHandoff',
                              // Cabling task types - keep as-is for assignTaskToBuilder
                              'label-printing': 'label-printing',
                              'cable-staging': 'cable-staging',
                              'cable-labeling': 'cable-labeling',
                              'copper-fiber-running': 'copper-fiber-running',
                              'fusion-rack-patching': 'fusion-rack-patching',
                            };
                            mappedTaskType = (taskTypeMap[task.taskType] || task.taskType) as any;
                          }
                          
                          // Determine if task is claimed - for rack tasks, check task-specific assignedTo field
                          let isClaimed = false;
                          let actualAssignedTo = task.assignedTo || '';
                          
                          if ((task.source === 'rack-task' || task.source === 'rack-receiving')) {
                            const rack = getRack(task.positionId) || task.originalData?.rack;
                            if (rack) {
                              const rackTaskFieldMap: Record<string, { assignedToField: string }> = {
                                'boost-workflow-receive': { assignedToField: 'boostWorkflowReceiveAssignedTo' },
                                'pod-pairing': { assignedToField: 'podPairingAssignedTo' },
                                'tor-patching': { assignedToField: 'torPatchingAssignedTo' },
                                'boost-workflow-handoff': { assignedToField: 'boostWorkflowHandOffAssignedTo' },
                              };
                              
                              const taskInfo = rackTaskFieldMap[mappedTaskType];
                              if (taskInfo) {
                                actualAssignedTo = (rack as any)[taskInfo.assignedToField] || task.assignedTo || '';
                                isClaimed = !!actualAssignedTo && actualAssignedTo.trim() !== '';
                              }
                            }
                          } else {
                            isClaimed = !!task.assignedTo && task.assignedTo.trim() !== '';
                          }
                          
                          return (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                console.log('🔍 Opening Task Assignment Modal:', {
                                  taskName: task.name,
                                  taskType: task.taskType,
                                  mappedTaskType,
                                  positionId: task.positionId,
                                  source: task.source,
                                  actualAssignedTo,
                                  isClaimed,
                                  originalDataTaskType: task.originalData?.taskType,
                                });
                                setTaskAssignmentModal({
                                  isOpen: true,
                                  positionId: task.positionId,
                                  taskName: task.name,
                                  // CRITICAL: For cabling tasks, use mappedTaskType (the actual task type like 'label-printing')
                                  // not the unified type ('fiber-cabling-run')
                                  // mappedTaskType is already calculated correctly above
                                  taskType: task.source === 'cabling' ? mappedTaskType : (task.source === 'network' ? mappedTaskType : task.taskType),
                                  mappedTaskType: mappedTaskType,
                                  source: task.source,
                                  assignedTo: actualAssignedTo,
                                  isClaimed: isClaimed,
                                });
                              }}
                              className="flex items-center gap-1 px-3 py-1 text-white text-xs font-medium rounded-md transition-colors bg-purple-600 hover:bg-purple-700"
                              title="Assign task to another builder"
                            >
                              <UserPlus className="w-3 h-3" />
                              Assign
                            </button>
                          );
                        })()}
                      </div>
                      {task.workflowSteps && (
                        <div className="text-xs text-gray-400">
                          {task.workflowSteps.filter(s => s.completed).length}/{task.workflowSteps.length} steps
                        </div>
                      )}
                      {task.handedOff && (
                        <span className="text-xs text-green-400">✓ Handed-off</span>
                      )}
                      {task.escalatedTo && (
                        <span className="text-xs text-orange-400 flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" />
                          Escalated
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Expanded Details - Simplified */}
                {expandedTask === task.id && (
                  <div className="border-t border-gray-300 p-4 bg-gray-50">
                    <div className="bg-white rounded-lg p-4 text-sm space-y-4 border border-gray-300">
                {/* Rack Task Overview - Show when expanded */}
                {(task.source === 'rack-task' || task.source === 'rack-receiving') && (() => {
                  // Use latest rack data from store to ensure we have the most up-to-date status
                  // Always get fresh rack data to ensure status is up-to-date
                  const rackFromStore = racks ? (racks as any)[task.positionId] : null;
                  const latestRack = rackFromStore || getRack(task.positionId) || task.originalData?.rack;

                  if (!latestRack) return null;
                  
                  const rack = latestRack;

                        // Map task types to their field names for cabling tasks
                        const taskFields: Record<string, { nameField: string; statusField: string; assignedToField: string; completedByField: string }> = {
                          'label-printing': {
                            nameField: 'labelPrintingTaskName',
                            statusField: 'labelPrintingStatus',
                            assignedToField: 'labelPrintingAssignedTo',
                            completedByField: 'labelPrintingCompletedBy'
                          },
                          'cable-staging': {
                            nameField: 'cableStagingTaskName',
                            statusField: 'cableStagingStatus',
                            assignedToField: 'cableStagingAssignedTo',
                            completedByField: 'cableStagingCompletedBy'
                          },
                          'cable-labeling': {
                            nameField: 'cableLabelingTaskName',
                            statusField: 'cableLabelingStatus',
                            assignedToField: 'cableLabelingAssignedTo',
                            completedByField: 'cableLabelingCompletedBy'
                          },
                          'copper-fiber-running': {
                            nameField: 'copperFiberRunningTaskName',
                            statusField: 'copperFiberRunningStatus',
                            assignedToField: 'copperFiberRunningAssignedTo',
                            completedByField: 'copperFiberRunningCompletedBy'
                          },
                          'brick-patching': {
                            nameField: 'brickPatchingTaskName',
                            statusField: 'brickPatchingStatus',
                            assignedToField: 'brickPatchingAssignedTo',
                            completedByField: 'brickPatchingCompletedBy'
                          },
                          'fusion-rack-patching': {
                            nameField: 'fusionRackPatchingTaskName',
                            statusField: 'fusionRackPatchingStatus',
                            assignedToField: 'fusionRackPatchingAssignedTo',
                            completedByField: 'fusionRackPatchingCompletedBy'
                          },
                        };

                  // Map task types to their field names for rack tasks
                  const rackTaskFieldMap: Record<string, { nameField: string; statusField: string; assignedToField: string; completedByField: string }> = {
                    'boost-workflow-receive': {
                      nameField: 'boostWorkflowReceiveTaskName',
                      statusField: 'boostWorkflowReceiveStatus',
                      assignedToField: 'boostWorkflowReceiveAssignedTo',
                      completedByField: 'boostWorkflowReceiveCompletedBy'
                    },
                    'pod-pairing': {
                      nameField: 'podPairingTaskName',
                      statusField: 'podPairingStatus',
                      assignedToField: 'podPairingAssignedTo',
                      completedByField: 'podPairingCompletedBy'
                    },
                    'tor-patching': {
                      nameField: 'torPatchingTaskName',
                      statusField: 'torPatchingStatus',
                      assignedToField: 'torPatchingAssignedTo',
                      completedByField: 'torPatchingCompletedBy'
                    },
                    'boost-workflow-handoff': {
                      nameField: 'boostWorkflowHandOffTaskName',
                      statusField: 'boostWorkflowHandOffStatus',
                      assignedToField: 'boostWorkflowHandOffAssignedTo',
                      completedByField: 'boostWorkflowHandOffCompletedBy'
                    },
                  };

                  // Determine current task type - use originalData.taskType first (most reliable)
                  // This is set when the task entry is created and represents the current active task
                  let currentTaskType: string | null = task.originalData?.taskType || null;
                  
                  // If not found in originalData, find by checking which task is assigned to current user
                  if (!currentTaskType) {
                    const rackWorkflowOrder = ['boost-workflow-receive', 'pod-pairing', 'tor-patching', 'boost-workflow-handoff'];

                    for (const taskType of rackWorkflowOrder) {
                      const taskInfo = rackTaskFieldMap[taskType];
                      if (taskInfo) {
                        const taskName = (rack as any)[taskInfo.nameField];
                        const assignedTo = (rack as any)[taskInfo.assignedToField];
                        const status = (rack as any)[taskInfo.statusField];

                        // If task exists and is assigned to current user (including completed tasks)
                        if (taskName && isUserAssigned(assignedTo)) {
                          // Include all tasks assigned to current user (pending, in-progress, and completed)
                          // This allows completed tasks to show in the overview
                          currentTaskType = taskType;
                          break;
                        }
                      }
                    }
                  }

                  const currentTaskInfo = currentTaskType ? rackTaskFieldMap[currentTaskType] : null;

                  if (!currentTaskInfo) {
                    // Show basic current task info if detailed info can't be determined
                    return (
                      <div className="border-t border-gray-700 p-4 bg-gray-750">
                        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                          <h4 className="text-sm font-semibold text-blue-800 mb-2">Current Task</h4>
                          <div className="space-y-1 text-sm text-blue-700">
                            <div><strong>Task:</strong> {task.name}</div>
                            <div><strong>Status:</strong> {task.status}</div>
                            <div><strong>Assigned To:</strong> {task.assignedTo}</div>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const currentTaskName = (rack as any)[currentTaskInfo.nameField] || task.name;
                  // Read status - check both camelCase and space-separated field names
                  let currentTaskStatus = (rack as any)[currentTaskInfo.statusField] || 
                                         (rack as any)[currentTaskInfo.statusField.replace(/([A-Z])/g, ' $1').trim()] || 
                                         task.status;
                  const currentTaskAssignedTo = (rack as any)[currentTaskInfo.assignedToField] || task.assignedTo;
                  const currentTaskCompletedBy = (rack as any)[currentTaskInfo.completedByField];

                  // Task flow order for finding previous and next tasks
                  const taskFlowOrder: Record<string, { previousTaskType: string | null; nextTaskType: string | null }> = {
                    'boost-workflow-receive': { previousTaskType: null, nextTaskType: 'pod-pairing' },
                    'pod-pairing': { previousTaskType: 'boost-workflow-receive', nextTaskType: 'tor-patching' },
                    'tor-patching': { previousTaskType: 'pod-pairing', nextTaskType: 'boost-workflow-handoff' },
                    'boost-workflow-handoff': { previousTaskType: 'tor-patching', nextTaskType: null },
                  };

                  const flowInfo = taskFlowOrder[currentTaskType] || { previousTaskType: null, nextTaskType: null };
                  const previousTaskType = flowInfo.previousTaskType;
                  const nextTaskType = flowInfo.nextTaskType;

                  // Get previous task info
                  const previousTaskInfo = previousTaskType ? rackTaskFieldMap[previousTaskType] : null;
                  const previousTaskName = previousTaskInfo ? (rack as any)[previousTaskInfo.nameField] : null;
                  // Read status - check both camelCase and space-separated field names
                  const previousTaskStatus = previousTaskInfo ? 
                    ((rack as any)[previousTaskInfo.statusField] || 
                     (rack as any)[previousTaskInfo.statusField.replace(/([A-Z])/g, ' $1').trim()] || 
                     null) : null;
                  const previousTaskAssignedTo = previousTaskInfo ? (rack as any)[previousTaskInfo.assignedToField] : null;
                  const previousTaskCompletedBy = previousTaskInfo ? (rack as any)[previousTaskInfo.completedByField] : null;

                  // Get next task info
                  const nextTaskInfo = nextTaskType ? rackTaskFieldMap[nextTaskType] : null;
                  const nextTaskName = nextTaskInfo ? (rack as any)[nextTaskInfo.nameField] : null;
                  const nextTaskStatus = nextTaskInfo ? (rack as any)[nextTaskInfo.statusField] : null;
                  const nextTaskAssignedTo = nextTaskInfo ? (rack as any)[nextTaskInfo.assignedToField] : null;

                  // Normalize status for comparison
                  const normalizeStatus = (status: any): string => {
                    if (!status) return '';
                    const statusStr = String(status).toLowerCase().trim();
                    if (statusStr === 'completed' || statusStr === 'complete') return 'completed';
                    if (statusStr === 'in_progress' || statusStr === 'in-progress' || statusStr === 'in progress') return 'in-progress';
                    return statusStr || 'pending';
                  };
                  
                  const currentTaskStatusNormalized = normalizeStatus(currentTaskStatus);
                  const previousTaskStatusNormalized = normalizeStatus(previousTaskStatus);
                  
                  const isCurrentTaskCompleted = currentTaskStatusNormalized === 'completed';
                  const isPreviousTaskCompleted = previousTaskStatusNormalized === 'completed';
                  const hasPreviousTask = previousTaskName && previousTaskName.trim() !== '';

                  return (
                    <div className="mb-6 pb-4 border-b border-gray-600">
                      {/* Previous Task Section - Only show if previous task exists */}
                      {hasPreviousTask && (
                        <div className="mb-6 pb-4 border-b border-gray-600">
                          <h4 className="text-md font-semibold text-gray-400 mb-3 flex items-center gap-2">
                            <CheckCircle2 className={`w-4 h-4 ${isPreviousTaskCompleted ? 'text-green-400' : 'text-gray-500'}`} />
                            Previous Task: {previousTaskName}
                          </h4>
                          
                          {/* Previous Task Fields */}
                          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                            <div>
                              <span className="text-gray-600 block mb-1 text-xs">Position</span>
                              <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                            </div>
                            <div>
                              <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                              <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                            </div>
                            <div>
                              <span className="text-gray-600 block mb-1 text-xs">Site</span>
                              <span className="text-gray-900 font-semibold">{(rack as any)?.site || 'N/A'}</span>
                            </div>
                            <div>
                              <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                              <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                            </div>
                          </div>
                          
                          {/* Previous Task Status */}
                          <div className="mb-4">
                            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                <span className="text-gray-900 font-semibold">{previousTaskName}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                <span className="text-gray-900 font-semibold">{previousTaskAssignedTo || 'Unassigned'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Status</span>
                                <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                  isPreviousTaskCompleted
                                    ? 'bg-green-100 text-green-800' 
                                    : previousTaskStatus === 'in_progress' || previousTaskStatus === 'in-progress' || previousTaskStatus === 'IN_PROGRESS'
                                    ? 'bg-yellow-100 text-yellow-800'
                                    : 'bg-gray-100 text-gray-800'
                                }`}>
                                  {isPreviousTaskCompleted ? 'COMPLETED' : previousTaskStatus === 'in_progress' || previousTaskStatus === 'in-progress' || previousTaskStatus === 'IN_PROGRESS' ? 'IN PROGRESS' : (previousTaskStatus || 'PENDING').toUpperCase()}
                                </span>
                              </div>
                            </div>
                          </div>
                          
                          {/* Completed By for Previous Task */}
                          {isPreviousTaskCompleted && previousTaskCompletedBy && (
                            <div className="mt-4">
                              <span className="text-gray-600 block mb-1 text-xs">Completed By</span>
                              <span className="text-gray-900 font-semibold">{previousTaskCompletedBy}</span>
                            </div>
                          )}
                        </div>
                      )}
                      
                      {/* Current Task Section */}
                      <h4 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
                        <CheckCircle2 className={`w-5 h-5 ${isCurrentTaskCompleted ? 'text-green-400' : 'text-amazon-orange'}`} />
                        Current Task: {currentTaskName}
                      </h4>
                      
                      {/* Current Task Fields */}
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Position</span>
                          <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                          <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Site</span>
                          <span className="text-gray-900 font-semibold">{(rack as any)?.site || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                          <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                        </div>
                      </div>
                      
                      {/* Current Task Status */}
                      <div className="mb-4">
                        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                          <div>
                            <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                            <span className="text-gray-900 font-semibold">{currentTaskName}</span>
                          </div>
                          <div>
                            <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                            <span className="text-gray-900 font-semibold">{currentTaskAssignedTo || 'Unassigned'}</span>
                          </div>
                          <div>
                            <span className="text-gray-600 block mb-1 text-xs">Status</span>
                            <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                              currentTaskStatus === 'completed' || currentTaskStatus === 'COMPLETED'
                                ? 'bg-green-100 text-green-800' 
                                : currentTaskStatus === 'in_progress' || currentTaskStatus === 'in-progress' || currentTaskStatus === 'IN_PROGRESS'
                                ? 'bg-yellow-100 text-yellow-800'
                                : 'bg-gray-100 text-gray-800'
                            }`}>
                              {currentTaskStatus === 'completed' || currentTaskStatus === 'COMPLETED' 
                                ? 'COMPLETED' 
                                : currentTaskStatus === 'in_progress' || currentTaskStatus === 'in-progress' || currentTaskStatus === 'IN_PROGRESS'
                                ? 'IN PROGRESS'
                                : currentTaskStatus === 'pending' || currentTaskStatus === 'PENDING'
                                ? 'PENDING'
                                : (currentTaskStatus || 'PENDING').toUpperCase()}
                            </span>
                          </div>
                        </div>
                      </div>
                      
                      {/* Notes for Current Task */}
                      {task.notes && (
                        <div className="mt-4">
                          <span className="text-gray-600 block mb-1 text-xs">Notes</span>
                          <span className="text-gray-900">{task.notes}</span>
                        </div>
                      )}
                      
                      {/* Completed By for Current Task */}
                      {isCurrentTaskCompleted && currentTaskCompletedBy && (
                        <div className="mt-4">
                          <span className="text-gray-600 block mb-1 text-xs">Completed By</span>
                          <span className="text-gray-900 font-semibold">{currentTaskCompletedBy}</span>
                        </div>
                      )}
                      
                      {/* Approved by (TPVR verifiers) - in overview only */}
                      {currentTaskType && (() => {
                        const tpvrFields = tvprUtils?.getTPVRFieldNames(currentTaskType, 'rack') ?? null;
                        const verifiedApprovedVal = tpvrFields?.verifiedApproved
                          ? ((rack as any)[tpvrFields.verifiedApproved] ?? (rack as any)[tpvrFields.verifiedApproved.replace(/([A-Z])/g, ' $1').trim()] ?? '')
                          : '';
                        const approvedList = verifiedApprovedVal ? (tvprUtils?.parseVerifiedApproved(verifiedApprovedVal) ?? []) : [];
                        if (approvedList.length === 0) return null;
                        return (
                          <div className="mt-4">
                            <span className="text-gray-600 block mb-1 text-xs">Approved by</span>
                            <span className="text-gray-900 font-semibold">{approvedList.join(', ')}</span>
                          </div>
                        );
                      })()}
                    </div>
                  );
                })()}

                {/* Next Task Section for Rack Tasks - Show next task with claim/assign/abandon options */}
                {(task.source === 'rack-task' || task.source === 'rack-receiving') && (() => {
                  // Use latest rack data from store to ensure we have the most up-to-date status
                  // Always get fresh rack data to ensure status is up-to-date
                  const rackFromStore = racks ? (racks as any)[task.positionId] : null;
                  const latestRack = rackFromStore || getRack(task.positionId) || task.originalData?.rack;
                  if (!latestRack) return null;
                  
                  const rack = latestRack;

                  // Map task types to their field names for rack tasks
                  const rackTaskFieldMap: Record<string, { nameField: string; statusField: string; assignedToField: string; completedByField: string }> = {
                    'boost-workflow-receive': {
                      nameField: 'boostWorkflowReceiveTaskName',
                      statusField: 'boostWorkflowReceiveStatus',
                      assignedToField: 'boostWorkflowReceiveAssignedTo',
                      completedByField: 'boostWorkflowReceiveCompletedBy'
                    },
                    'pod-pairing': {
                      nameField: 'podPairingTaskName',
                      statusField: 'podPairingStatus',
                      assignedToField: 'podPairingAssignedTo',
                      completedByField: 'podPairingCompletedBy'
                    },
                    'tor-patching': {
                      nameField: 'torPatchingTaskName',
                      statusField: 'torPatchingStatus',
                      assignedToField: 'torPatchingAssignedTo',
                      completedByField: 'torPatchingCompletedBy'
                    },
                    'boost-workflow-handoff': {
                      nameField: 'boostWorkflowHandOffTaskName',
                      statusField: 'boostWorkflowHandOffStatus',
                      assignedToField: 'boostWorkflowHandOffAssignedTo',
                      completedByField: 'boostWorkflowHandOffCompletedBy'
                    },
                  };

                  // Determine current task type - use originalData.taskType first (most reliable)
                  let currentTaskType: string | null = task.originalData?.taskType || null;
                  
                  // If not found in originalData, find by checking which task is assigned to current user
                  if (!currentTaskType) {
                    const rackWorkflowOrder = ['boost-workflow-receive', 'pod-pairing', 'tor-patching', 'boost-workflow-handoff'];

                    for (const taskType of rackWorkflowOrder) {
                      const taskInfo = rackTaskFieldMap[taskType];
                      if (taskInfo) {
                        const taskName = (rack as any)[taskInfo.nameField];
                        const assignedTo = (rack as any)[taskInfo.assignedToField];
                        const status = (rack as any)[taskInfo.statusField];

                        // Check if task is assigned to current user (including completed tasks)
                        if (taskName && isUserAssigned(assignedTo)) {
                          // Include all tasks assigned to current user (pending, in-progress, and completed)
                          // This allows completed tasks to show in the overview
                          currentTaskType = taskType;
                          break;
                        }
                      }
                    }
                  }

                  // Task flow order for finding next task
                  const taskFlowOrder: Record<string, { nextTaskType: string | null; nextTaskFields: { nameField: string; statusField: string; assignedToField: string } }> = {
                    'boost-workflow-receive': {
                      nextTaskType: 'pod-pairing',
                      nextTaskFields: {
                        nameField: 'podPairingTaskName',
                        statusField: 'podPairingStatus',
                        assignedToField: 'podPairingAssignedTo'
                      }
                    },
                    'pod-pairing': {
                      nextTaskType: 'tor-patching',
                      nextTaskFields: {
                        nameField: 'torPatchingTaskName',
                        statusField: 'torPatchingStatus',
                        assignedToField: 'torPatchingAssignedTo'
                      }
                    },
                    'tor-patching': {
                      nextTaskType: 'boost-workflow-handoff',
                      nextTaskFields: {
                        nameField: 'boostWorkflowHandOffTaskName',
                        statusField: 'boostWorkflowHandOffStatus',
                        assignedToField: 'boostWorkflowHandOffAssignedTo'
                      }
                    },
                  };

                  const nextTaskInfo = currentTaskType ? taskFlowOrder[currentTaskType] : null;
                  if (!nextTaskInfo || !rack) return null;

                  const nextTaskName = (rack as any)[nextTaskInfo.nextTaskFields.nameField];
                  // Read status - check both camelCase and space-separated field names
                  const nextTaskStatus = (rack as any)[nextTaskInfo.nextTaskFields.statusField] || 
                                        (rack as any)[nextTaskInfo.nextTaskFields.statusField.replace(/([A-Z])/g, ' $1').trim()] || 
                                        'pending';
                  const nextTaskAssignedTo = (rack as any)[nextTaskInfo.nextTaskFields.assignedToField];

                  // Only show if next task exists
                  if (!nextTaskName) return null;

                  const isAssigned = nextTaskAssignedTo && nextTaskAssignedTo.trim() !== '';
                        const isAssignedToCurrentUser = isUserAssigned(nextTaskAssignedTo);
                  // Normalize status for comparison
                  const nextTaskStatusNormalized = nextTaskStatus ? String(nextTaskStatus).toLowerCase().trim() : '';
                  const isCompleted = nextTaskStatusNormalized === 'completed' || nextTaskStatusNormalized === 'complete';

                  return (
                    <div className="mb-6 pb-4 border-b border-gray-600">
                      <h4 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
                        <Activity className="w-5 h-5 text-amazon-orange" />
                        Next Task: {nextTaskName}
                      </h4>
                      
                      {/* Required Fields */}
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Position</span>
                          <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                          <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Site</span>
                          <span className="text-gray-900 font-semibold">{(rack as any)?.site || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                          <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                        </div>
                      </div>
                      
                      {/* Next Task Status */}
                      <div className="mb-4">
                        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                          <div>
                            <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                            <span className="text-gray-900 font-semibold">{nextTaskName}</span>
                          </div>
                          <div>
                            <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                            <span className="text-gray-900 font-semibold">{nextTaskAssignedTo || 'Unassigned'}</span>
                          </div>
                          <div>
                            <span className="text-gray-600 block mb-1 text-xs">Status</span>
                            <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                              isCompleted
                                ? 'bg-green-100 text-green-800' 
                                : nextTaskStatusNormalized === 'in_progress' || nextTaskStatusNormalized === 'in-progress' || nextTaskStatusNormalized === 'in progress'
                                ? 'bg-yellow-100 text-yellow-800'
                                : 'bg-gray-100 text-gray-800'
                            }`}>
                              {isCompleted 
                                ? 'COMPLETED' 
                                : nextTaskStatusNormalized === 'in_progress' || nextTaskStatusNormalized === 'in-progress' || nextTaskStatusNormalized === 'in progress'
                                ? 'IN PROGRESS'
                                : 'PENDING'}
                            </span>
                          </div>
                        </div>
                      </div>
                      
                      {/* Next Task Actions */}
                      {!isCompleted && (
                        <div className="flex flex-wrap gap-2">
                          {!isAssigned ? (
                            // Not assigned - show Claim, Assign to Builder, and Abandon buttons
                            <>
                              <button
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  confirmationModal.showConfirmation(
                                    `Claim task "${nextTaskName}"?`,
                                    async () => {
                                  if (claimTaskForRack) {
                                    try {
                                      await claimTaskForRack(task.positionId, nextTaskInfo.nextTaskType!, currentUserName);
                                      setRefreshTrigger(prev => prev + 1);
                                      setTimeout(() => {
                                        setRefreshTrigger(prev => prev + 1);
                                      }, 500);
                                          console.log(`Task "${nextTaskName}" claimed successfully!`);
                                    } catch (error) {
                                      console.error('Error claiming task:', error);
                                    }
                                  }
                                    },
                                    { title: 'Claim Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                  );
                                }}
                                className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors"
                              >
                                <UserCheck className="w-4 h-4" />
                                Claim This Task
                              </button>
                              <button
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  // Show input modal to select builder
                                  const builderOptions = builders?.filter((b: any) => b.role === 'builder').map((b: any) => b.name).join('\n') || '';
                                  inputModal.showInput(
                                    `Assign task "${nextTaskName}" to a builder`,
                                    (builderName) => {
                                  if (builderName && builderName.trim()) {
                                        confirmationModal.showConfirmation(
                                          `Assign this task to "${builderName.trim()}"?`,
                                          async () => {
                                    if (assignTaskToBuilder) {
                                      try {
                                        await assignTaskToBuilder(task.positionId, nextTaskInfo.nextTaskType!, builderName.trim(), currentUserName);
                                        setRefreshTrigger(prev => prev + 1);
                                        setTimeout(() => {
                                          setRefreshTrigger(prev => prev + 1);
                                        }, 500);
                                        notifyAssign({ builderName: builderName.trim() });
                                                console.log(`Task "${nextTaskName}" assigned to "${builderName.trim()}" successfully!`);
                                      } catch (error) {
                                        console.error('Error assigning task:', error);
                                              }
                                            }
                                          },
                                          { title: 'Assign Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                        );
                                      }
                                    },
                                    {
                                      message: `Available builders:`,
                                      placeholder: 'Enter builder name',
                                      showAvailableOptions: builderOptions,
                                      confirmText: 'Next',
                                      cancelText: 'Cancel',
                                      variant: 'info',
                                      required: true
                                  }
                                  );
                                }}
                                className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors font-amazon"
                              >
                                <UserPlus className="w-4 h-4" />
                                Assign to Builder
                              </button>
                              <button
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  // Get current builders from the task
                                  const currentBuilders: string[] = [];
                                  if (nextTaskAssignedTo) {
                                    const builders = nextTaskAssignedTo.split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                    currentBuilders.push(...builders);
                                  }
                                  
                                  setAddBuilderModal({
                                    isOpen: true,
                                    positionId: task.positionId,
                                    taskName: nextTaskName,
                                    taskType: nextTaskInfo.nextTaskType!,
                                    mappedTaskType: nextTaskInfo.nextTaskType!,
                                    source: task.source,
                                    currentBuilders: currentBuilders,
                                  });
                                  setNewBuilderName('');
                                }}
                                className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors font-amazon"
                              >
                                <UserPlus className="w-4 h-4" />
                                + Add Builder
                              </button>
                            </>
                          ) : isAssignedToCurrentUser ? (
                            // Assigned to current user - show Complete button and Add Builder
                            <>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  // This will be handled by the Complete button in the task card
                                }}
                                className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors shadow-sm hover:shadow-md"
                                disabled
                              >
                                <CheckCircle2 className="w-4 h-4" />
                                Assigned to You - Use Complete Button Above
                              </button>
                              <button
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  // Get current builders from the task
                                  const currentBuilders: string[] = [];
                                  if (nextTaskAssignedTo) {
                                    const builders = nextTaskAssignedTo.split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                    currentBuilders.push(...builders);
                                  }
                                  
                                  setAddBuilderModal({
                                    isOpen: true,
                                    positionId: task.positionId,
                                    taskName: nextTaskName,
                                    taskType: nextTaskInfo.nextTaskType!,
                                    mappedTaskType: nextTaskInfo.nextTaskType!,
                                    source: task.source,
                                    currentBuilders: currentBuilders,
                                  });
                                  setNewBuilderName('');
                                }}
                                className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors font-amazon"
                              >
                                <UserPlus className="w-4 h-4" />
                                + Add Builder
                              </button>
                            </>
                          ) : (
                            // Assigned to someone else - show Add Builder option
                            <>
                              <div className="text-gray-400 text-sm">
                                Assigned to: <span className="font-semibold text-white">{nextTaskAssignedTo}</span>
                              </div>
                              <button
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  // Get current builders from the task
                                  const currentBuilders: string[] = [];
                                  if (nextTaskAssignedTo) {
                                    const builders = nextTaskAssignedTo.split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                    currentBuilders.push(...builders);
                                  }
                                  
                                  setAddBuilderModal({
                                    isOpen: true,
                                    positionId: task.positionId,
                                    taskName: nextTaskName,
                                    taskType: nextTaskInfo.nextTaskType!,
                                    mappedTaskType: nextTaskInfo.nextTaskType!,
                                    source: task.source,
                                    currentBuilders: currentBuilders,
                                  });
                                  setNewBuilderName('');
                                }}
                                className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors font-amazon"
                              >
                                <UserPlus className="w-4 h-4" />
                                + Add Builder
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                      {/* Current Task Section - Show current task details */}
                      {task.source === 'cabling' && task.originalData && (() => {
                        const cabling = task.originalData.cabling;
                        const currentTaskType = task.originalData.taskType;
                        
                        // Map task type to its fields
                        const taskFields: Record<string, { nameField: string; statusField: string; assignedToField: string; completedByField: string }> = {
                          'label-printing': {
                            nameField: 'labelPrintingTaskName',
                            statusField: 'labelPrintingStatus',
                            assignedToField: 'labelPrintingAssignedTo',
                            completedByField: 'labelPrintingCompletedBy'
                          },
                          'cable-staging': {
                            nameField: 'cableStagingTaskName',
                            statusField: 'cableStagingStatus',
                            assignedToField: 'cableStagingAssignedTo',
                            completedByField: 'cableStagingCompletedBy'
                          },
                          'cable-labeling': {
                            nameField: 'cableLabelingTaskName',
                            statusField: 'cableLabelingStatus',
                            assignedToField: 'cableLabelingAssignedTo',
                            completedByField: 'cableLabelingCompletedBy'
                          },
                          'copper-fiber-running': {
                            nameField: 'copperFiberRunningTaskName',
                            statusField: 'copperFiberRunningStatus',
                            assignedToField: 'copperFiberRunningAssignedTo',
                            completedByField: 'copperFiberRunningCompletedBy'
                          },
                          'brick-patching': {
                            nameField: 'brickPatchingTaskName',
                            statusField: 'brickPatchingStatus',
                            assignedToField: 'brickPatchingAssignedTo',
                            completedByField: 'brickPatchingCompletedBy'
                          },
                          'fusion-rack-patching': {
                            nameField: 'fusionRackPatchingTaskName',
                            statusField: 'fusionRackPatchingStatus',
                            assignedToField: 'fusionRackPatchingAssignedTo',
                            completedByField: 'fusionRackPatchingCompletedBy'
                          },
                        };
                        
                        // Task flow order for finding previous task
                        const taskFlowOrder: Record<string, string> = {
                          'cable-staging': 'label-printing',
                          'cable-labeling': 'cable-staging',
                          'copper-fiber-running': 'cable-labeling',
                          'brick-patching': 'copper-fiber-running',
                          'fusion-rack-patching': 'brick-patching',
                        };
                        
                        const currentTaskInfo = currentTaskType ? taskFields[currentTaskType] : null;
                        if (!currentTaskInfo || !cabling) return null;
                        
                        const currentTaskName = (cabling as any)[currentTaskInfo.nameField] || task.name;
                        const currentTaskStatus = (cabling as any)[currentTaskInfo.statusField] || task.status;
                        const currentTaskAssignedTo = (cabling as any)[currentTaskInfo.assignedToField] || task.assignedTo;
                        const currentTaskCompletedBy = (cabling as any)[currentTaskInfo.completedByField];
                        const isCurrentTaskCompleted = currentTaskStatus === 'completed' || currentTaskStatus === 'COMPLETED';
                        
                        // Get previous task if available
                        const previousTaskType = currentTaskType ? taskFlowOrder[currentTaskType] : null;
                        let previousTaskInfo = null;
                        if (previousTaskType && taskFields[previousTaskType]) {
                          previousTaskInfo = {
                            taskType: previousTaskType,
                            ...taskFields[previousTaskType]
                          };
                        }
                        
                        const previousTaskName = previousTaskInfo ? ((cabling as any)[previousTaskInfo.nameField] || '') : '';
                        const previousTaskStatus = previousTaskInfo ? ((cabling as any)[previousTaskInfo.statusField] || '') : '';
                        const previousTaskCompletedBy = previousTaskInfo ? ((cabling as any)[previousTaskInfo.completedByField] || '') : '';
                        const hasPreviousTask = previousTaskName && previousTaskName.trim() !== '';
                        const isPreviousTaskCompleted = previousTaskStatus === 'completed' || previousTaskStatus === 'COMPLETED';
                        
                        return (
                          <div className="mb-6 pb-4 border-b border-gray-300">
                            {/* Previous Task Section - Only show if previous task exists */}
                            {hasPreviousTask && (
                              <div className="mb-6 pb-4 border-b border-gray-300">
                                <h4 className="text-md font-semibold text-gray-400 mb-3 flex items-center gap-2">
                                  <CheckCircle2 className={`w-4 h-4 ${isPreviousTaskCompleted ? 'text-green-400' : 'text-gray-500'}`} />
                                  Previous Task: {previousTaskName}
                                </h4>
                                
                                {/* Previous Task Fields */}
                                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                        <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Position</span>
                                    <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                                  </div>
                                  <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                                    <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Site</span>
                                    <span className="text-gray-900 font-semibold">{(cabling as any)?.site || 'N/A'}</span>
                        </div>
                                  <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                                    <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                                  </div>
                                </div>
                                
                                {/* Previous Task Status */}
                                <div className="mb-4">
                      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                        <div>
                                      <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                      <span className="text-gray-900 font-semibold">{previousTaskName}</span>
                                    </div>
                                    <div>
                                      <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                      <span className="text-gray-900 font-semibold">{(cabling as any)[previousTaskInfo.assignedToField] || 'Unassigned'}</span>
                                    </div>
                                    <div>
                                      <span className="text-gray-600 block mb-1 text-xs">Status</span>
                                      <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                        isPreviousTaskCompleted
                                          ? 'bg-green-100 text-green-800' 
                                          : previousTaskStatus === 'in_progress' || previousTaskStatus === 'in-progress' || previousTaskStatus === 'IN_PROGRESS'
                                          ? 'bg-yellow-100 text-yellow-800'
                                          : 'bg-gray-100 text-gray-800'
                                      }`}>
                                        {isPreviousTaskCompleted ? 'COMPLETED' : previousTaskStatus === 'in_progress' || previousTaskStatus === 'in-progress' || previousTaskStatus === 'IN_PROGRESS' ? 'IN PROGRESS' : (previousTaskStatus || 'PENDING').toUpperCase()}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                                
                                {/* Completed By for Previous Task */}
                                {isPreviousTaskCompleted && previousTaskCompletedBy && (
                                  <div className="mt-4">
                                    <span className="text-gray-600 block mb-1 text-xs">Completed By</span>
                                    <span className="text-gray-900 font-semibold">{previousTaskCompletedBy}</span>
                                  </div>
                                )}
                              </div>
                            )}
                            
                            {/* Current Task Section */}
                            <h4 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
                              <CheckCircle2 className={`w-5 h-5 ${isCurrentTaskCompleted ? 'text-green-400' : 'text-amazon-orange'}`} />
                              Current Task: {currentTaskName}
                            </h4>
                            
                            {/* Current Task Fields */}
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Position</span>
                          <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                        </div>
                        <div>
                                <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                                <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Site</span>
                                <span className="text-gray-900 font-semibold">{(cabling as any)?.site || 'N/A'}</span>
                        </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                                <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                              </div>
                            </div>
                            
                            {/* Current Task Status */}
                            <div className="mb-4">
                              <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                  <span className="text-gray-900 font-semibold">{currentTaskName}</span>
                                </div>
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                  <span className="text-gray-900 font-semibold">{currentTaskAssignedTo || 'Unassigned'}</span>
                                </div>
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Status</span>
                                  <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                    currentTaskStatus === 'completed' || currentTaskStatus === 'COMPLETED'
                                      ? 'bg-green-100 text-green-800' 
                                      : currentTaskStatus === 'in_progress' || currentTaskStatus === 'in-progress' || currentTaskStatus === 'IN_PROGRESS'
                                      ? 'bg-yellow-100 text-yellow-800'
                                      : 'bg-gray-100 text-gray-800'
                                  }`}>
                                    {currentTaskStatus === 'completed' || currentTaskStatus === 'COMPLETED' 
                                      ? 'COMPLETED' 
                                      : currentTaskStatus === 'in_progress' || currentTaskStatus === 'in-progress' || currentTaskStatus === 'IN_PROGRESS'
                                      ? 'IN PROGRESS'
                                      : currentTaskStatus === 'pending' || currentTaskStatus === 'PENDING'
                                      ? 'PENDING'
                                      : (currentTaskStatus || 'PENDING').toUpperCase()}
                          </span>
                        </div>
                              </div>
                            </div>
                            
                            {/* Notes for Current Task */}
                            {task.notes && (
                              <div className="mt-4">
                                <span className="text-gray-400 block mb-1 text-xs">Notes</span>
                                <span className="text-gray-300">{task.notes}</span>
                              </div>
                            )}
                            
                            {/* Completed By for Current Task */}
                            {isCurrentTaskCompleted && currentTaskCompletedBy && (
                              <div className="mt-4">
                                <span className="text-gray-400 block mb-1 text-xs">Completed By</span>
                                <span className="text-gray-300 font-semibold">{currentTaskCompletedBy}</span>
                              </div>
                            )}
                            
                            {/* Approved by (TPVR verifiers) - in overview only */}
                            {currentTaskType && cabling && (() => {
                              const tpvrFields = tvprUtils?.getTPVRFieldNames(currentTaskType, 'cabling') ?? null;
                              const verifiedApprovedVal = tpvrFields?.verifiedApproved
                                ? ((cabling as any)[tpvrFields.verifiedApproved] ?? (cabling as any)[tpvrFields.verifiedApproved.replace(/([A-Z])/g, ' $1').trim()] ?? '')
                                : '';
                              const approvedList = verifiedApprovedVal ? (tvprUtils?.parseVerifiedApproved(verifiedApprovedVal) ?? []) : [];
                              if (approvedList.length === 0) return null;
                              return (
                                <div className="mt-4">
                                  <span className="text-gray-400 block mb-1 text-xs">Approved by</span>
                                  <span className="text-gray-300 font-semibold">{approvedList.join(', ')}</span>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })()}
                      
                      {/* Network Task Overview - Show previous and current task (like cabling) */}
                      {task.source === 'network' && task.originalData && (() => {
                        // CRITICAL FIX: Read from cache instead of task.originalData snapshot
                        // task.originalData is a snapshot that doesn't update when cache changes
                        const networkFromCache = network?.find((n: any) => {
                          const nPositionId = n.positionId || n.position || n.rackId || '';
                          const taskPositionId = task.positionId || task.position || '';
                          return nPositionId === taskPositionId;
                        });
                        
                        // Use cache data if available, otherwise fall back to originalData
                        const networkRecord = networkFromCache || task.originalData.network || task.originalData;
                        
                        // Dynamically determine current task type based on which task is claimed
                        // If move task is claimed, that's the current task; otherwise receive task is current
                        // CRITICAL: Check both camelCase (GraphQL) and space-separated (DynamoDB) field names
                        const networkReceivedBy = networkRecord.networkRackReceivedBy ||
                                                 (networkRecord as any).networkRackReceivedBy ||
                                                 (networkRecord as any)['Network Rack Received By'] ||
                                                 null;
                        const networkMovedByAssignedTo = networkRecord.networkRackMovedByAssignedTo ||
                                                         (networkRecord as any).networkRackMovedByAssignedTo ||
                                                         (networkRecord as any)['Network Rack Moved By Assigned To'] ||
                                                         null;
                        // CRITICAL: Task is claimed only if assignedTo has a non-empty value
                        const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                                 networkMovedByAssignedTo !== null && 
                                                 networkMovedByAssignedTo !== undefined &&
                                                 String(networkMovedByAssignedTo).trim() !== '';
                        const isReceiveTaskClaimed = networkReceivedBy && 
                                                    networkReceivedBy !== null && 
                                                    networkReceivedBy !== undefined &&
                                                    String(networkReceivedBy).trim() !== '';
                        
                        // Determine current task type based on task status and assignment:
                        // 1. If move task is claimed/in-progress/completed, that's the current task
                        // 2. Otherwise, receive task is the current task
                        const networkMovedByStatus = networkRecord.networkRackMovedByStatus || (networkRecord as any).networkRackMovedByStatus || 'pending';
                        const networkReceiveStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received || 'pending';
                        const isMoveTaskInProgress = networkMovedByStatus === 'in_progress' || networkMovedByStatus === 'in-progress' || networkMovedByStatus === 'IN_PROGRESS';
                        const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                        const isReceiveTaskCompleted = networkReceiveStatus === 'completed' || networkReceiveStatus === 'COMPLETED' || 
                                                       (typeof networkReceiveStatus === 'string' && networkReceiveStatus.toLowerCase() === 'completed');
                        
                        let currentTaskType: 'network-rack-receive' | 'rack-landing-rack-move';
                        if (isMoveTaskClaimed || isMoveTaskInProgress || isMoveTaskCompleted) {
                          // Move task is active (claimed, in-progress, or completed)
                          currentTaskType = 'rack-landing-rack-move';
                        } else if (isReceiveTaskClaimed || !isReceiveTaskCompleted) {
                          // Receive task is active (claimed or not completed)
                          currentTaskType = 'network-rack-receive';
                        } else {
                          // Receive is completed but move task not started - move should be current
                          currentTaskType = 'rack-landing-rack-move';
                        }
                        
                        // Previous task is only shown when current task is 'rack-landing-rack-move'
                        // Previous task is always 'network-rack-receive'
                        const previousTaskType = currentTaskType === 'rack-landing-rack-move' ? 'network-rack-receive' : null;
                        
                        // Map task types to their fields
                        const taskFields: Record<string, { nameField: string; statusField: string; assignedToField: string; completedByField?: string }> = {
                          'network-rack-receive': {
                            nameField: 'networkRackReceivedBy', // Not a name field, but we'll use default name
                            statusField: 'networkRackStatus',
                            assignedToField: 'networkRackReceivedBy',
                          },
                          'rack-landing-rack-move': {
                            nameField: 'networkRackMovedByTaskName',
                            statusField: 'networkRackMovedByStatus',
                            assignedToField: 'networkRackMovedByAssignedTo',
                            completedByField: 'networkRackMovedByCompletedBy',
                          },
                        };
                        
                        const currentTaskInfo = currentTaskType ? taskFields[currentTaskType] : null;
                        if (!currentTaskInfo || !networkRecord) return null;
                        
                        // Get current task details
                        let currentTaskName: string;
                        let currentTaskStatus: string;
                        let currentTaskAssignedTo: string;
                        let currentTaskCompletedBy: string | null = null;
                        
                        if (currentTaskType === 'network-rack-receive') {
                          currentTaskName = 'Network Rack Receive';
                          // For receive task, check networkRackStatus (mapped from backend 'Received' field)
                          // Also check the raw 'Received' field as fallback
                          const receivedStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received;
                          const statusStr = receivedStatus ? String(receivedStatus).trim().toLowerCase() : '';
                          
                          if (statusStr === 'completed' || statusStr === 'complete') {
                            currentTaskStatus = 'completed';
                          } else if (statusStr === 'in_progress' || statusStr === 'in-progress' || statusStr === 'inprogress') {
                            currentTaskStatus = 'in-progress';
                          } else {
                            currentTaskStatus = 'pending';
                          }
                          currentTaskAssignedTo = networkRecord.networkRackReceivedBy || '';
                        } else {
                          // For move task, check networkRackMovedByStatus (task-specific field)
                          currentTaskName = networkRecord.networkRackMovedByTaskName || (networkRecord as any).networkRackMovedByTaskName || 'Network Rack Moved By';
                          const networkMovedByStatus = networkRecord.networkRackMovedByStatus || (networkRecord as any).networkRackMovedByStatus;
                          const statusStr = networkMovedByStatus ? String(networkMovedByStatus).trim().toLowerCase() : '';
                          
                          if (statusStr === 'completed' || statusStr === 'complete') {
                            currentTaskStatus = 'completed';
                          } else if (statusStr === 'in_progress' || statusStr === 'in-progress' || statusStr === 'inprogress') {
                            currentTaskStatus = 'in-progress';
                          } else {
                            currentTaskStatus = 'pending';
                          }
                          currentTaskAssignedTo = networkRecord.networkRackMovedByAssignedTo || (networkRecord as any).networkRackMovedByAssignedTo || '';
                          currentTaskCompletedBy = networkRecord.networkRackMovedByCompletedBy || (networkRecord as any).networkRackMovedByCompletedBy || null;
                        }
                        
                        const isCurrentTaskCompleted = currentTaskStatus === 'completed' || currentTaskStatus === 'COMPLETED';
                        
                        // Get previous task if available
                        let previousTaskInfo = null;
                        if (previousTaskType && taskFields[previousTaskType]) {
                          previousTaskInfo = {
                            taskType: previousTaskType,
                            ...taskFields[previousTaskType]
                          };
                        }
                        
                        let previousTaskName = '';
                        let previousTaskStatus = '';
                        let previousTaskAssignedTo = '';
                        let previousTaskCompletedBy: string | null = null;
                        let hasPreviousTask = false;
                        
                        if (previousTaskInfo && previousTaskInfo.taskType === 'network-rack-receive') {
                          previousTaskName = 'Network Rack Receive';
                          // For previous receive task, check networkRackStatus (mapped from backend 'Received' field)
                          const receivedStatus = networkRecord.networkRackStatus || (networkRecord as any)['Received'] || (networkRecord as any)._receivedRaw || networkRecord.received;
                          const statusStr = receivedStatus ? String(receivedStatus).trim().toLowerCase() : '';
                          
                          if (statusStr === 'completed' || statusStr === 'complete') {
                            previousTaskStatus = 'completed';
                          } else if (statusStr === 'in_progress' || statusStr === 'in-progress' || statusStr === 'inprogress') {
                            previousTaskStatus = 'in-progress';
                          } else {
                            previousTaskStatus = 'pending';
                          }
                          previousTaskAssignedTo = networkRecord.networkRackReceivedBy || '';
                          hasPreviousTask = true;
                        }
                        
                        const isPreviousTaskCompleted = previousTaskStatus === 'completed' || previousTaskStatus === 'COMPLETED';
                        
                        return (
                          <div className="mb-6 pb-4 border-b border-gray-300">
                            {/* Previous Task Section - Only show if previous task exists */}
                            {hasPreviousTask && (
                              <div className="mb-6 pb-4 border-b border-gray-300">
                                <h4 className="text-md font-semibold text-gray-400 mb-3 flex items-center gap-2">
                                  <CheckCircle2 className={`w-4 h-4 ${isPreviousTaskCompleted ? 'text-green-400' : 'text-gray-500'}`} />
                                  Previous Task: {previousTaskName}
                                </h4>
                                
                                {/* Previous Task Fields */}
                                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                                  <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Position</span>
                                    <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                                  </div>
                                  <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                                    <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                                  </div>
                                    <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Site</span>
                                    <span className="text-gray-900 font-semibold">{(networkRecord as any)?.site || 'N/A'}</span>
                                  </div>
                                  <div>
                                    <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                                    <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                                  </div>
                                </div>
                                
                                {/* Previous Task Status */}
                                <div className="mb-4">
                                  <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                    <div>
                                      <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                      <span className="text-gray-900 font-semibold">{previousTaskName}</span>
                                    </div>
                                    <div>
                                      <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                      <span className="text-gray-900 font-semibold">{previousTaskAssignedTo || 'Unassigned'}</span>
                                    </div>
                                    <div>
                                      <span className="text-gray-400 block mb-1 text-xs">Status</span>
                                      <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                        isPreviousTaskCompleted
                                          ? 'bg-green-100 text-green-800' 
                                          : previousTaskStatus === 'in_progress' || previousTaskStatus === 'in-progress' || previousTaskStatus === 'IN_PROGRESS'
                                          ? 'bg-yellow-100 text-yellow-800'
                                          : 'bg-gray-100 text-gray-800'
                                      }`}>
                                        {isPreviousTaskCompleted ? 'COMPLETED' : previousTaskStatus === 'in_progress' || previousTaskStatus === 'in-progress' || previousTaskStatus === 'IN_PROGRESS' ? 'IN PROGRESS' : (previousTaskStatus || 'PENDING').toUpperCase()}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            )}
                            
                            {/* Current Task Section */}
                            <h4 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
                              <CheckCircle2 className={`w-5 h-5 ${isCurrentTaskCompleted ? 'text-green-400' : 'text-amazon-orange'}`} />
                              Current Task: {currentTaskName}
                            </h4>
                            
                            {/* Current Task Fields */}
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Position</span>
                                <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                                <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Site</span>
                                <span className="text-gray-900 font-semibold">{(networkRecord as any)?.site || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                                <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                              </div>
                            </div>
                            
                            {/* Current Task Status */}
                            <div className="mb-4">
                              <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                  <span className="text-gray-900 font-semibold">{currentTaskName}</span>
                                </div>
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                  <span className="text-gray-900 font-semibold">{currentTaskAssignedTo || 'Unassigned'}</span>
                                </div>
                                <div>
                                  <span className="text-gray-400 block mb-1 text-xs">Status</span>
                                  <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                    isCurrentTaskCompleted
                                      ? 'bg-green-100 text-green-800' 
                                      : currentTaskStatus === 'in_progress' || currentTaskStatus === 'in-progress' || currentTaskStatus === 'IN_PROGRESS'
                                      ? 'bg-yellow-100 text-yellow-800'
                                      : 'bg-gray-100 text-gray-800'
                                  }`}>
                                    {isCurrentTaskCompleted 
                                      ? 'COMPLETED' 
                                      : currentTaskStatus === 'in_progress' || currentTaskStatus === 'in-progress' || currentTaskStatus === 'IN_PROGRESS'
                                      ? 'IN PROGRESS'
                                      : currentTaskStatus === 'pending' || currentTaskStatus === 'PENDING'
                                      ? 'PENDING'
                                      : (currentTaskStatus || 'PENDING').toUpperCase()}
                                  </span>
                                </div>
                              </div>
                            </div>
                            
                            {/* Notes for Current Task */}
                            {task.notes && (
                              <div className="mt-4">
                                <span className="text-gray-400 block mb-1 text-xs">Notes</span>
                                <span className="text-gray-300">{task.notes}</span>
                              </div>
                            )}
                            
                            {/* Completed By for Current Task */}
                            {isCurrentTaskCompleted && currentTaskCompletedBy && (
                              <div className="mt-4">
                                <span className="text-gray-400 block mb-1 text-xs">Completed By</span>
                                <span className="text-gray-300 font-semibold">{currentTaskCompletedBy}</span>
                              </div>
                            )}
                            
                            {/* Approved by (TPVR verifiers) - in overview only */}
                            {currentTaskType && networkRecord && (() => {
                              const tpvrFields = tvprUtils?.getTPVRFieldNames(currentTaskType, 'network') ?? null;
                              const verifiedApprovedVal = tpvrFields?.verifiedApproved
                                ? ((networkRecord as any)[tpvrFields.verifiedApproved] ?? (networkRecord as any)[tpvrFields.verifiedApproved.replace(/([A-Z])/g, ' $1').trim()] ?? '')
                                : '';
                              const approvedList = verifiedApprovedVal ? (tvprUtils?.parseVerifiedApproved(verifiedApprovedVal) ?? []) : [];
                              if (approvedList.length === 0) return null;
                              return (
                                <div className="mt-4">
                                  <span className="text-gray-400 block mb-1 text-xs">Approved by</span>
                                  <span className="text-gray-300 font-semibold">{approvedList.join(', ')}</span>
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })()}
                      
                      {/* Next Task Section for Network Tasks - Show next task with claim/assign/abandon options */}
                      {task.source === 'network' && task.originalData && (() => {
                        // CRITICAL: Read from cache instead of task.originalData snapshot
                        const networkFromCache = network?.find((n: any) => {
                          const nPositionId = n.positionId || n.position || n.rackId || '';
                          const taskPositionId = task.positionId || task.position || '';
                          return nPositionId === taskPositionId;
                        });
                        
                        // Use cache data if available, otherwise fall back to originalData
                        const networkRecord2 = networkFromCache || task.originalData;
                        
                        // Determine current task type from the overview section logic
                        // Check which task is actually claimed/active
                        const networkReceivedBy = networkRecord2.networkRackReceivedBy ||
                                                 (networkRecord2 as any).networkRackReceivedBy ||
                                                 (networkRecord2 as any)['Network Rack Received By'] ||
                                                 null;
                        const networkMovedByAssignedTo = networkRecord2.networkRackMovedByAssignedTo ||
                                                         (networkRecord2 as any).networkRackMovedByAssignedTo ||
                                                         (networkRecord2 as any)['Network Rack Moved By Assigned To'] ||
                                                         null;
                        const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                                 networkMovedByAssignedTo !== null && 
                                                 networkMovedByAssignedTo !== undefined &&
                                                 String(networkMovedByAssignedTo).trim() !== '';
                        const isReceiveTaskClaimed = networkReceivedBy && 
                                                    networkReceivedBy !== null && 
                                                    networkReceivedBy !== undefined &&
                                                    String(networkReceivedBy).trim() !== '';
                        
                        // Determine actual current task type
                        let actualCurrentTaskType: 'network-rack-receive' | 'rack-landing-rack-move';
                        if (isMoveTaskClaimed) {
                          actualCurrentTaskType = 'rack-landing-rack-move';
                        } else if (isReceiveTaskClaimed) {
                          actualCurrentTaskType = 'network-rack-receive';
                        } else {
                          // Fallback to task.taskType
                          actualCurrentTaskType = (task.taskType || 'network-rack-receive') as 'network-rack-receive' | 'rack-landing-rack-move';
                        }
                        
                        // Network task flow: network-rack-receive → rack-landing-rack-move
                        // Only show next task if current task is 'network-rack-receive'
                        // There is no next task after 'rack-landing-rack-move' (it's the last task)
                        if (actualCurrentTaskType !== 'network-rack-receive') {
                          return null; // No next task if current is the move task
                        }
                        
                        const taskFlowOrder: Record<string, { nextTaskType: string; nextTaskFields: { nameField: string; statusField: string; assignedToField: string } }> = {
                          'network-rack-receive': {
                            nextTaskType: 'rack-landing-rack-move',
                            nextTaskFields: {
                              nameField: 'networkRackMovedByTaskName',
                              statusField: 'networkRackMovedByStatus',
                              assignedToField: 'networkRackMovedByAssignedTo'
                            }
                          },
                        };
                        
                        const nextTaskInfo = taskFlowOrder[actualCurrentTaskType];
                        if (!nextTaskInfo || !networkRecord2) return null;
                        
                        const nextTaskName = (networkRecord2 as any)[nextTaskInfo.nextTaskFields.nameField] || 'Network Rack Moved By';
                        const nextTaskStatus = (networkRecord2 as any)[nextTaskInfo.nextTaskFields.statusField] || 'pending';
                        const nextTaskAssignedTo = (networkRecord2 as any)[nextTaskInfo.nextTaskFields.assignedToField] || '';
                        
                        // Always show next task section when current is receive task
                        // The next task (move task) will be shown even if it doesn't exist yet (will be auto-created)
                        
                        const isAssigned = nextTaskAssignedTo && String(nextTaskAssignedTo).trim() !== '';
                        const isAssignedToCurrentUser = isAssigned && nextTaskAssignedTo.toLowerCase() === currentUserName.toLowerCase();
                        const isCompleted = nextTaskStatus === 'completed' || nextTaskStatus === 'COMPLETED';
                        
                        return (
                          <div className="mb-6 pb-4 border-b border-gray-300">
                            <h4 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
                              <Activity className="w-5 h-5 text-amazon-orange" />
                              Next Task: {nextTaskName}
                            </h4>
                            
                            {/* Required Fields */}
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Position</span>
                                <span className="text-gray-900 font-semibold">{task.position || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Position ID</span>
                                <span className="text-gray-900 font-semibold">{task.positionId || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Site</span>
                                <span className="text-gray-900 font-semibold">{(networkRecord2 as any)?.site || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                                <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                              </div>
                            </div>
                            
                            {/* Next Task Status */}
                            <div className="mb-4">
                              <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                  <span className="text-gray-900 font-semibold">{nextTaskName}</span>
                                </div>
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                  <span className="text-gray-900 font-semibold">{nextTaskAssignedTo || 'Unassigned'}</span>
                                </div>
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Status</span>
                                  <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                    isCompleted
                                      ? 'bg-green-100 text-green-800' 
                                      : nextTaskStatus === 'in_progress' || nextTaskStatus === 'in-progress' || nextTaskStatus === 'IN_PROGRESS'
                                      ? 'bg-yellow-100 text-yellow-800'
                                      : 'bg-gray-100 text-gray-800'
                                  }`}>
                                    {isCompleted 
                                      ? 'COMPLETED' 
                                      : nextTaskStatus === 'in_progress' || nextTaskStatus === 'in-progress' || nextTaskStatus === 'IN_PROGRESS'
                                      ? 'IN PROGRESS'
                                      : nextTaskStatus === 'pending' || nextTaskStatus === 'PENDING'
                                      ? 'PENDING'
                                      : (nextTaskStatus || 'PENDING').toUpperCase()}
                                  </span>
                                </div>
                              </div>
                            </div>
                            
                            {/* Next Task Actions */}
                            {!isCompleted && (
                              <div className="flex flex-wrap gap-2">
                                {!isAssigned ? (
                                  // Not assigned - show Claim, Assign to Builder, and Abandon buttons
                                  <>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        confirmationModal.showConfirmation(
                                          `Claim task "${nextTaskName}"?`,
                                          async () => {
                                        if (claimTaskForNetwork) {
                                          try {
                                            await claimTaskForNetwork(task.positionId, nextTaskInfo.nextTaskType as 'network-rack-receive' | 'rack-landing-rack-move', currentUserName);
                                            setRefreshTrigger(prev => prev + 1);
                                            setTimeout(() => {
                                              setRefreshTrigger(prev => prev + 1);
                                            }, 500);
                                                console.log(`Task "${nextTaskName}" claimed successfully!`);
                                          } catch (error) {
                                            console.error('Error claiming task:', error);
                                          }
                                        }
                                          },
                                          { title: 'Claim Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserCheck className="w-4 h-4" />
                                      Claim This Task
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Show input modal to select builder
                                        const builderOptions = builders?.filter((b: any) => b.role === 'builder').map((b: any) => b.name).join('\n') || '';
                                        inputModal.showInput(
                                          `Assign task "${nextTaskName}" to a builder`,
                                          (builderName) => {
                                        if (builderName && builderName.trim()) {
                                              confirmationModal.showConfirmation(
                                                `Assign this task to "${builderName.trim()}"?`,
                                                async () => {
                                                  // Use assignTaskToBuilder to append instead of replace
                                                  // This ensures the original user remains in the assignedTo field
                                                  if (assignTaskToBuilder) {
                                                    try {
                                                      await assignTaskToBuilder(
                                                        task.positionId,
                                                        nextTaskInfo.nextTaskType as 'network-rack-receive' | 'rack-landing-rack-move',
                                                        builderName.trim(),
                                                        currentUserName
                                                      );
                                            setRefreshTrigger(prev => prev + 1);
                                            setTimeout(() => {
                                              setRefreshTrigger(prev => prev + 1);
                                            }, 500);
                                            notifyAssign({ builderName: builderName.trim() });
                                                      console.log(`Task assigned to ${builderName.trim()} successfully!`);
                                          } catch (error) {
                                            console.error('Error assigning task:', error);
                                                    }
                                                  } else {
                                                    console.error('assignTaskToBuilder function not available');
                                                  }
                                                },
                                                { title: 'Assign Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                              );
                                          }
                                          },
                                          {
                                            message: `Available builders:`,
                                            placeholder: 'Enter builder name',
                                            showAvailableOptions: builderOptions,
                                            confirmText: 'Next',
                                            cancelText: 'Cancel',
                                            variant: 'info',
                                            required: true
                                          }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors shadow-sm hover:shadow-md"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      Assign to Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Get current builders
                                        const currentBuilders: string[] = [];
                                        const currentAssignedTo = (network as any)[nextTaskInfo.nextTaskFields.assignedToField];
                                        if (currentAssignedTo) {
                                          const builders = String(currentAssignedTo).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                          currentBuilders.push(...builders);
                                        }
                                        
                                        setAddBuilderModal({
                                          isOpen: true,
                                          positionId: task.positionId,
                                          taskName: nextTaskName,
                                          taskType: nextTaskInfo.nextTaskType as string,
                                          mappedTaskType: nextTaskInfo.nextTaskType as string,
                                          source: 'network',
                                          currentBuilders: currentBuilders,
                                        });
                                        setNewBuilderName('');
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      + Add Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        confirmationModal.showConfirmation(
                                          `Abandon task "${nextTaskName}"?\n\nThis will remove you from the task. If other users are assigned, they will keep access.`,
                                          async () => {
                                        try {
                                          if (abandonTaskForNetwork) {
                                            await abandonTaskForNetwork(task.positionId, nextTaskInfo.nextTaskType as 'network-rack-receive' | 'rack-landing-rack-move', currentUserName);
                                          setRefreshTrigger(prev => prev + 1);
                                          setTimeout(() => {
                                            setRefreshTrigger(prev => prev + 1);
                                          }, 500);
                                                console.log(`Task "${nextTaskName}" abandoned.`);
                                          } else {
                                            throw new Error('abandonTaskForNetwork function not available');
                                          }
                                        } catch (error) {
                                          console.error('Error abandoning task:', error);
                                        }
                                          },
                                          { title: 'Abandon Task', confirmText: 'Yes', cancelText: 'No', variant: 'warning' }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserX className="w-4 h-4" />
                                      Abandon Task
                                    </button>
                                  </>
                                ) : isAssignedToCurrentUser ? (
                                  // Assigned to current user - show Assign to Builder, Add Builder, Abandon, and Complete options
                                  <>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        inputModal.showInput(
                                          `Assign task "${nextTaskName}" to another builder`,
                                          (newBuilderName) => {
                                            if (newBuilderName && newBuilderName.trim()) {
                                              confirmationModal.showConfirmation(
                                                `Assign this task to "${newBuilderName.trim()}"?`,
                                                async () => {
                                                  // Use assignTaskToBuilder to append instead of replace
                                                  // This ensures the original user remains in the assignedTo field
                                                  if (assignTaskToBuilder) {
                                                    try {
                                                      await assignTaskToBuilder(
                                                        task.positionId,
                                                        nextTaskInfo.nextTaskType as 'network-rack-receive' | 'rack-landing-rack-move',
                                                        newBuilderName.trim(),
                                                        currentUserName
                                                      );
                                                      setRefreshTrigger(prev => prev + 1);
                                                      setTimeout(() => {
                                                        setRefreshTrigger(prev => prev + 1);
                                                      }, 500);
                                                      notifyAssign({ builderName: newBuilderName.trim() });
                                                      console.log(`Task assigned to ${newBuilderName.trim()} successfully!`);
                                                    } catch (error) {
                                                      console.error('Error assigning task:', error);
                                                      console.error('Failed to assign task');
                                                    }
                                                  } else {
                                                    console.error('assignTaskToBuilder function not available');
                                                  }
                                                },
                                                { title: 'Assign Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                              );
                                            }
                                          },
                                          {
                                            placeholder: 'Enter builder name',
                                            confirmText: 'Next',
                                            cancelText: 'Cancel',
                                            variant: 'info',
                                            required: true
                                          }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors shadow-sm hover:shadow-md"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      Assign to Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Get current builders
                                        const currentBuilders: string[] = [];
                                        const currentAssignedTo = (network as any)[nextTaskInfo.nextTaskFields.assignedToField];
                                        if (currentAssignedTo) {
                                          const builders = String(currentAssignedTo).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                          currentBuilders.push(...builders);
                                        }
                                        
                                        setAddBuilderModal({
                                          isOpen: true,
                                          positionId: task.positionId,
                                          taskName: nextTaskName,
                                          taskType: nextTaskInfo.nextTaskType as string,
                                          mappedTaskType: nextTaskInfo.nextTaskType as string,
                                          source: 'network',
                                          currentBuilders: currentBuilders,
                                        });
                                        setNewBuilderName('');
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      + Add Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        confirmationModal.showConfirmation(
                                          `Abandon task "${nextTaskName}"?\n\nThis will remove you from the task. If other users are assigned, they will keep access.`,
                                          async () => {
                                            try {
                                              if (abandonTaskForNetwork) {
                                                await abandonTaskForNetwork(task.positionId, nextTaskInfo.nextTaskType as 'network-rack-receive' | 'rack-landing-rack-move', currentUserName);
                                                setRefreshTrigger(prev => prev + 1);
                                                setTimeout(() => {
                                                  setRefreshTrigger(prev => prev + 1);
                                                }, 500);
                                                console.log(`Task "${nextTaskName}" abandoned.`);
                                              } else {
                                                throw new Error('abandonTaskForNetwork function not available');
                                              }
                                            } catch (error) {
                                              console.error('Error abandoning task:', error);
                                              console.error('Failed to abandon task');
                                            }
                                          },
                                          { title: 'Abandon Task', confirmText: 'Yes', cancelText: 'No', variant: 'warning' }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <X className="w-4 h-4" />
                                      Abandon Task
                                    </button>
                                  <button
                                    onClick={async (e) => {
                                      e.stopPropagation();
                                      // Open completion modal for the next task
                                      setCompletionModal({
                                        isOpen: true,
                                        positionId: task.positionId,
                                        taskName: nextTaskName,
                                          taskType: nextTaskInfo.nextTaskType,
                                        mappedTaskType: nextTaskInfo.nextTaskType,
                                        source: 'network',
                                      });
                                    }}
                                    className="flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-md text-sm font-medium transition-colors"
                                  >
                                    <CheckCircle2 className="w-4 h-4" />
                                    Complete This Task
                                  </button>
                                  </>
                                ) : (
                                  // Assigned to someone else - show Add Builder option
                                  <>
                                  <div className="text-gray-400 text-sm">
                                      Assigned to: <span className="font-semibold text-white">{nextTaskAssignedTo}</span>
                                  </div>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Get current builders
                                        const currentBuilders: string[] = [];
                                        const currentAssignedTo = (network as any)[nextTaskInfo.nextTaskFields.assignedToField];
                                        if (currentAssignedTo) {
                                          const builders = String(currentAssignedTo).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                          currentBuilders.push(...builders);
                                        }
                                        
                                        setAddBuilderModal({
                                          isOpen: true,
                                          positionId: task.positionId,
                                          taskName: nextTaskName,
                                          taskType: nextTaskInfo.nextTaskType as string,
                                          mappedTaskType: nextTaskInfo.nextTaskType as string,
                                          source: 'network',
                                          currentBuilders: currentBuilders,
                                        });
                                        setNewBuilderName('');
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors font-amazon"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      + Add Builder
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      
                      {/* Cabling overview removed to avoid conflicts - rack overview is now outside expanded section */}
                      
                      {/* Next Task Section - Show next task with claim/assign/abandon options */}
                      {task.source === 'cabling' && task.originalData && (() => {
                        const cabling = task.originalData.cabling;
                        const currentTaskType = task.originalData.taskType;
                        
                        {/* Broken code removed - rack overview is now outside expanded section */}
                        const taskFlowOrder: Record<string, { nextTaskType: string; nextTaskFields: { nameField: string; statusField: string; assignedToField: string } }> = {
                          'label-printing': {
                            nextTaskType: 'cable-staging',
                            nextTaskFields: {
                              nameField: 'cableStagingTaskName',
                              statusField: 'cableStagingStatus',
                              assignedToField: 'cableStagingAssignedTo'
                            }
                          },
                          'cable-staging': {
                            nextTaskType: 'cable-labeling',
                            nextTaskFields: {
                              nameField: 'cableLabelingTaskName',
                              statusField: 'cableLabelingStatus',
                              assignedToField: 'cableLabelingAssignedTo'
                            }
                          },
                          'cable-labeling': {
                            nextTaskType: 'copper-fiber-running',
                            nextTaskFields: {
                              nameField: 'copperFiberRunningTaskName',
                              statusField: 'copperFiberRunningStatus',
                              assignedToField: 'copperFiberRunningAssignedTo'
                            }
                          },
                          'copper-fiber-running': {
                            nextTaskType: 'brick-patching',
                            nextTaskFields: {
                              nameField: 'brickPatchingTaskName',
                              statusField: 'brickPatchingStatus',
                              assignedToField: 'brickPatchingAssignedTo'
                            }
                          },
                          'brick-patching': {
                            nextTaskType: 'fusion-rack-patching',
                            nextTaskFields: {
                              nameField: 'fusionRackPatchingTaskName',
                              statusField: 'fusionRackPatchingStatus',
                              assignedToField: 'fusionRackPatchingAssignedTo'
                            }
                          },
                        };
                        
                        const nextTaskInfo = currentTaskType ? taskFlowOrder[currentTaskType] : null;
                        if (!nextTaskInfo || !cabling) return null;
                        
                        const nextTaskName = (cabling as any)[nextTaskInfo.nextTaskFields.nameField];
                        const nextTaskStatus = (cabling as any)[nextTaskInfo.nextTaskFields.statusField];
                        const nextTaskAssignedTo = (cabling as any)[nextTaskInfo.nextTaskFields.assignedToField];
                        
                        // Only show if next task exists
                        if (!nextTaskName) return null;
                        
                        const isAssigned = nextTaskAssignedTo && nextTaskAssignedTo.trim() !== '';
                        const isAssignedToCurrentUser = isUserAssigned(nextTaskAssignedTo);
                        const isCompleted = nextTaskStatus === 'completed' || nextTaskStatus === 'COMPLETED';
                        
                        return (
                          <div className="mb-6 pb-4 border-b border-gray-300">
                            <h4 className="text-lg font-semibold text-gray-900 mb-3 flex items-center gap-2">
                              <Activity className="w-5 h-5 text-amazon-orange" />
                              Next Task: {nextTaskName}
                            </h4>
                            
                            {/* Required Fields */}
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                              <div>
                                <span className="text-gray-400 block mb-1 text-xs">Position</span>
                                <span className="text-gray-300 font-semibold">{task.position || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-400 block mb-1 text-xs">Position ID</span>
                                <span className="text-gray-300 font-semibold">{task.positionId || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-400 block mb-1 text-xs">Site</span>
                                <span className="text-gray-300 font-semibold">{(cabling as any)?.site || 'N/A'}</span>
                              </div>
                              <div>
                                <span className="text-gray-600 block mb-1 text-xs">Priority</span>
                                <span className="text-gray-900 font-semibold">{task.priority ? task.priority.toUpperCase() : 'N/A'}</span>
                              </div>
                            </div>
                            
                            {/* Next Task Status */}
                            <div className="mb-4">
                              <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Task Name</span>
                                  <span className="text-gray-900 font-semibold">{nextTaskName}</span>
                                </div>
                                <div>
                                  <span className="text-gray-600 block mb-1 text-xs">Assigned To</span>
                                  <span className="text-gray-900 font-semibold">{nextTaskAssignedTo || 'Unassigned'}</span>
                        </div>
                        <div>
                          <span className="text-gray-600 block mb-1 text-xs">Status</span>
                          <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${
                                    nextTaskStatus === 'completed' || nextTaskStatus === 'COMPLETED'
                              ? 'bg-green-100 text-green-800' 
                                      : nextTaskStatus === 'in_progress' || nextTaskStatus === 'in-progress' || nextTaskStatus === 'IN_PROGRESS'
                                      ? 'bg-yellow-100 text-yellow-800'
                              : 'bg-gray-100 text-gray-800'
                          }`}>
                                    {nextTaskStatus === 'completed' || nextTaskStatus === 'COMPLETED' 
                                      ? 'COMPLETED' 
                                      : nextTaskStatus === 'in_progress' || nextTaskStatus === 'in-progress' || nextTaskStatus === 'IN_PROGRESS'
                                      ? 'IN PROGRESS'
                                      : nextTaskStatus === 'pending' || nextTaskStatus === 'PENDING'
                                      ? 'PENDING'
                                      : (nextTaskStatus || 'PENDING').toUpperCase()}
                          </span>
                        </div>
                      </div>
                            </div>
                            
                            {/* Next Task Actions */}
                            {!isCompleted && (
                              <div className="flex flex-wrap gap-2">
                                {!isAssigned ? (
                                  // Not assigned - show Claim, Assign to Builder, and Abandon buttons
                                  <>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        confirmationModal.showConfirmation(
                                          `Claim task "${nextTaskName}"?`,
                                          async () => {
                                        if (claimTaskForCabling) {
                                          try {
                                            await claimTaskForCabling(task.positionId, nextTaskInfo.nextTaskType, currentUserName);
                                            setRefreshTrigger(prev => prev + 1);
                                            setTimeout(() => {
                                              setRefreshTrigger(prev => prev + 1);
                                            }, 500);
                                                console.log(`Task "${nextTaskName}" claimed successfully!`);
                                          } catch (error) {
                                            console.error('Error claiming task:', error);
                                          }
                                        }
                                          },
                                          { title: 'Claim Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserCheck className="w-4 h-4" />
                                      Claim This Task
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Show input modal to select builder
                                        const builderOptions = builders?.filter((b: any) => b.role === 'builder').map((b: any) => b.name).join('\n') || '';
                                        inputModal.showInput(
                                          `Assign task "${nextTaskName}" to a builder`,
                                          (builderName) => {
                                        if (builderName && builderName.trim()) {
                                              confirmationModal.showConfirmation(
                                                `Assign this task to "${builderName.trim()}"?`,
                                                async () => {
                                                  // Use assignTaskToBuilder to append instead of replace
                                                  // This ensures the original user remains in the assignedTo field
                                                  if (assignTaskToBuilder) {
                                                    try {
                                                      await assignTaskToBuilder(
                                                        task.positionId,
                                                        nextTaskInfo.nextTaskType,
                                                        builderName.trim(),
                                                        currentUserName
                                                      );
                                            setRefreshTrigger(prev => prev + 1);
                                            setTimeout(() => {
                                              setRefreshTrigger(prev => prev + 1);
                                            }, 500);
                                            notifyAssign({ builderName: builderName.trim() });
                                                      console.log(`Task assigned to ${builderName.trim()} successfully!`);
                                          } catch (error) {
                                            console.error('Error assigning task:', error);
                                                    }
                                                  } else {
                                                    console.error('assignTaskToBuilder function not available');
                                                  }
                                                },
                                                { title: 'Assign Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                              );
                                          }
                                          },
                                          {
                                            message: `Available builders:`,
                                            placeholder: 'Enter builder name',
                                            showAvailableOptions: builderOptions,
                                            confirmText: 'Next',
                                            cancelText: 'Cancel',
                                            variant: 'info',
                                            required: true
                                          }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors shadow-sm hover:shadow-md"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      Assign to Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Get current builders
                                        const currentBuilders: string[] = [];
                                        const currentAssignedTo = (cabling as any)[nextTaskInfo.nextTaskFields.assignedToField];
                                        if (currentAssignedTo) {
                                          const builders = String(currentAssignedTo).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                          currentBuilders.push(...builders);
                                        }
                                        
                                        setAddBuilderModal({
                                          isOpen: true,
                                          positionId: task.positionId,
                                          taskName: nextTaskName,
                                          taskType: nextTaskInfo.nextTaskType,
                                          mappedTaskType: nextTaskInfo.nextTaskType,
                                          source: 'cabling',
                                          currentBuilders: currentBuilders,
                                        });
                                        setNewBuilderName('');
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      + Add Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        confirmationModal.showConfirmation(
                                          `Abandon task "${nextTaskName}"?\n\nThis will remove you from the task. If other users are assigned, they will keep access.`,
                                          async () => {
                                        try {
                                          if (abandonTaskForCabling) {
                                            await abandonTaskForCabling(task.positionId, nextTaskInfo.nextTaskType, currentUserName);
                                          setRefreshTrigger(prev => prev + 1);
                                          setTimeout(() => {
                                            setRefreshTrigger(prev => prev + 1);
                                          }, 500);
                                                console.log(`Task "${nextTaskName}" abandoned.`);
                                          } else {
                                            throw new Error('abandonTaskForCabling function not available');
                                          }
                                        } catch (error) {
                                          console.error('Error abandoning task:', error);
                                              console.error('Failed to abandon task');
                                        }
                                          },
                                          { title: 'Abandon Task', confirmText: 'Yes', cancelText: 'No', variant: 'warning' }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserX className="w-4 h-4" />
                                      Abandon Task
                                    </button>
                                  </>
                                ) : isAssignedToCurrentUser ? (
                                  // Assigned to current user - show Assign to Builder and Abandon options
                                  <>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        inputModal.showInput(
                                          `Assign task "${nextTaskName}" to another builder`,
                                          (newBuilderName) => {
                                        if (newBuilderName && newBuilderName.trim()) {
                                              confirmationModal.showConfirmation(
                                                `Assign this task to "${newBuilderName.trim()}"?`,
                                                async () => {
                                                  // Use assignTaskToBuilder to append instead of replace
                                                  // This ensures the original user remains in the assignedTo field
                                                  if (assignTaskToBuilder) {
                                                    try {
                                                      await assignTaskToBuilder(
                                                        task.positionId,
                                                        nextTaskInfo.nextTaskType,
                                                        newBuilderName.trim(),
                                                        currentUserName
                                                      );
                                            setRefreshTrigger(prev => prev + 1);
                                            setTimeout(() => {
                                              setRefreshTrigger(prev => prev + 1);
                                            }, 500);
                                            notifyAssign(newBuilderName.trim());
                                            setCelebrationState({ type: 'assign' });
                                                      console.log(`Task assigned to ${newBuilderName.trim()} successfully!`);
                                          } catch (error) {
                                            console.error('Error assigning task:', error);
                                                      console.error('Failed to assign task');
                                                    }
                                                  } else {
                                                    console.error('assignTaskToBuilder function not available');
                                          }
                                                },
                                                { title: 'Assign Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                              );
                                            }
                                          },
                                          {
                                            placeholder: 'Enter builder name',
                                            confirmText: 'Next',
                                            cancelText: 'Cancel',
                                            variant: 'info',
                                            required: true
                                          }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-sm font-medium transition-colors shadow-sm hover:shadow-md"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      Assign to Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        // Get current builders
                                        const currentBuilders: string[] = [];
                                        const currentAssignedTo = (cabling as any)[nextTaskInfo.nextTaskFields.assignedToField];
                                        if (currentAssignedTo) {
                                          const builders = String(currentAssignedTo).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                          currentBuilders.push(...builders);
                                        }
                                        
                                        setAddBuilderModal({
                                          isOpen: true,
                                          positionId: task.positionId,
                                          taskName: nextTaskName,
                                          taskType: nextTaskInfo.nextTaskType,
                                          mappedTaskType: nextTaskInfo.nextTaskType,
                                          source: 'cabling',
                                          currentBuilders: currentBuilders,
                                        });
                                        setNewBuilderName('');
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <UserPlus className="w-4 h-4" />
                                      + Add Builder
                                    </button>
                                    <button
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        confirmationModal.showConfirmation(
                                          `Abandon task "${nextTaskName}"?\n\nThis will remove you from the task. If other users are assigned, they will keep access.`,
                                          async () => {
                                        try {
                                          if (abandonTaskForCabling) {
                                            await abandonTaskForCabling(task.positionId, nextTaskInfo.nextTaskType, currentUserName);
                                          setRefreshTrigger(prev => prev + 1);
                                          setTimeout(() => {
                                            setRefreshTrigger(prev => prev + 1);
                                          }, 500);
                                                console.log(`Task "${nextTaskName}" abandoned.`);
                                          } else {
                                            throw new Error('abandonTaskForCabling function not available');
                                          }
                                        } catch (error) {
                                          console.error('Error abandoning task:', error);
                                              console.error('Failed to abandon task');
                                        }
                                          },
                                          { title: 'Abandon Task', confirmText: 'Yes', cancelText: 'No', variant: 'warning' }
                                        );
                                      }}
                                      className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md text-sm font-medium transition-colors"
                                    >
                                      <X className="w-4 h-4" />
                                      Abandon Task
                                    </button>
                                  </>
                                ) : (
                                  // Assigned to someone else
                                  <div className="text-gray-400 text-sm">
                                    This task is assigned to: <span className="text-white font-semibold">{nextTaskAssignedTo}</span>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      
                      {/* Builder Assignment Actions - Show when task is claimed by current builder and NOT completed */}
                      {isUserAssigned(task.assignedTo) && task.positionId && task.status !== 'completed' && (
                        <div className="border-t border-gray-600 pt-4 mt-4">
                          <h4 className="text-gray-300 font-semibold mb-3 text-sm flex items-center gap-2">
                            <User className="w-4 h-4" />
                            Task Assignment Actions
                          </h4>
                          <div className="flex flex-wrap gap-2">
                            {/* Assign Task to Another Builder */}
                            <button
                              onClick={async (e) => {
                                e.stopPropagation();
                                inputModal.showInput(
                                  `Assign task "${task.name}" to another builder`,
                                  (newBuilderName) => {
                                if (newBuilderName && newBuilderName.trim()) {
                                      confirmationModal.showConfirmation(
                                        `Assign this task to "${newBuilderName.trim()}"?`,
                                        async () => {
                                  // Task type the store expects: cabling (label-printing, etc.), rack (boost-workflow-receive, etc.), network (network-rack-receive | rack-landing-rack-move)
                                  const taskTypeForStore = task.source === 'cabling'
                                    ? (task.originalData?.taskType || task.taskType)
                                    : task.source === 'network'
                                      ? (task.taskType === 'rack-landing-rack-move' ? 'rack-landing-rack-move' : 'network-rack-receive')
                                      : (task.originalData?.taskType || task.taskType);
                                  
                                  if (assignTaskToBuilder && taskTypeForStore) {
                                    try {
                                      await assignTaskToBuilder(task.positionId, taskTypeForStore, newBuilderName.trim(), currentUserName);
                                      // Wait a moment for the store to update, then refresh
                                      setTimeout(() => {
                                        setRefreshTrigger(prev => prev + 1);
                                      }, 500);
                                      notifyAssign({ builderName: newBuilderName.trim() });
                                              console.log(`Task assigned to ${newBuilderName.trim()} successfully!`);
                                    } catch (error) {
                                      console.error('Error assigning task:', error);
                                              console.error('Failed to assign task');
                                    }
                                  }
                                        },
                                        { title: 'Assign Task', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                                      );
                                    }
                                  },
                                  {
                                    placeholder: 'Enter builder name',
                                    confirmText: 'Next',
                                    cancelText: 'Cancel',
                                    variant: 'info',
                                    required: true
                                  }
                                );
                              }}
                              className="flex items-center gap-2 px-3 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md text-xs font-medium transition-colors shadow-sm hover:shadow-md"
                              title="Assign this task to another builder"
                            >
                              <UserPlus className="w-3 h-3" />
                              Assign to Builder
                            </button>
                            <button
                              onClick={async (e) => {
                                e.stopPropagation();
                                // Get current builders from the task
                                const currentBuilders: string[] = [];
                                
                                // For network tasks, extract builders from network record
                                if (task.source === 'network') {
                                  const networkFromCache = network?.find((n: any) => {
                                    const nPositionId = n.positionId || n.position || n.rackId || '';
                                    return nPositionId === task.positionId;
                                  });
                                  
                                  if (networkFromCache) {
                                    const network = networkFromCache;
                                    // Determine which task is active to get the correct assignedTo field
                                    const networkMovedByAssignedTo = network.networkRackMovedByAssignedTo || 
                                                                   (network as any).networkRackMovedByAssignedTo ||
                                                                   (network as any)['Network Rack Moved By Assigned To'] ||
                                                                   null;
                                    const networkReceivedBy = network.networkRackReceivedBy || 
                                                             (network as any).networkRackReceivedBy ||
                                                             (network as any)['Network Rack Received By'] ||
                                                             null;
                                    const networkMovedByStatus = network.networkRackMovedByStatus || (network as any).networkRackMovedByStatus || 'pending';
                                    const networkReceiveStatus = network.networkRackStatus || (network as any)['Received'] || (network as any)._receivedRaw || network.received || 'pending';
                                    
                                    const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                                             networkMovedByAssignedTo !== null && 
                                                             networkMovedByAssignedTo !== undefined &&
                                                             String(networkMovedByAssignedTo).trim() !== '';
                                    const isMoveTaskInProgress = networkMovedByStatus === 'in_progress' || networkMovedByStatus === 'in-progress' || networkMovedByStatus === 'IN_PROGRESS';
                                    const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                                    const isReceiveTaskCompleted = networkReceiveStatus === 'completed' || networkReceiveStatus === 'COMPLETED' || 
                                                                   (typeof networkReceiveStatus === 'string' && networkReceiveStatus.toLowerCase() === 'completed');
                                    
                                    // Determine which task is active and get its assignedTo
                                    let assignedToField = '';
                                    if (isMoveTaskClaimed || isMoveTaskInProgress || isMoveTaskCompleted || (isReceiveTaskCompleted && !isMoveTaskCompleted)) {
                                      // Move task is active
                                      assignedToField = networkMovedByAssignedTo || '';
                                    } else {
                                      // Receive task is active
                                      assignedToField = networkReceivedBy || '';
                                    }
                                    
                                    if (assignedToField) {
                                      const builders = String(assignedToField).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                      currentBuilders.push(...builders);
                                    }
                                  }
                                } else {
                                  // For other task types, use task.assignedTo
                                const assignedTo = task.assignedTo || (task as any).assignedBuilders?.[0];
                                if (assignedTo) {
                                  const builders = String(assignedTo).split(/[,\n]/).map(b => b.trim()).filter(b => b);
                                  currentBuilders.push(...builders);
                                  }
                                }
                                
                                // Determine task type and source
                                let taskType = task.taskType || '';
                                let mappedTaskType = task.taskType || '';
                                let source: string | undefined = task.source;
                                
                                // For network tasks, ensure mappedTaskType is correct
                                if (task.source === 'network') {
                                  const networkFromCache = network?.find((n: any) => {
                                    const nPositionId = n.positionId || n.position || n.rackId || '';
                                    return nPositionId === task.positionId;
                                  });
                                  
                                  if (networkFromCache) {
                                    const network = networkFromCache;
                                    const networkMovedByAssignedTo = network.networkRackMovedByAssignedTo || 
                                                                     (network as any).networkRackMovedByAssignedTo ||
                                                                     (network as any)['Network Rack Moved By Assigned To'] ||
                                                                     null;
                                    const networkMovedByStatus = network.networkRackMovedByStatus || (network as any).networkRackMovedByStatus || 'pending';
                                    const networkReceiveStatus = network.networkRackStatus || (network as any)['Received'] || (network as any)._receivedRaw || network.received || 'pending';
                                    
                                    const isMoveTaskClaimed = networkMovedByAssignedTo && 
                                                             networkMovedByAssignedTo !== null && 
                                                             networkMovedByAssignedTo !== undefined &&
                                                             String(networkMovedByAssignedTo).trim() !== '';
                                    const isMoveTaskInProgress = networkMovedByStatus === 'in_progress' || networkMovedByStatus === 'in-progress' || networkMovedByStatus === 'IN_PROGRESS';
                                    const isMoveTaskCompleted = networkMovedByStatus === 'completed' || networkMovedByStatus === 'COMPLETED';
                                    const isReceiveTaskCompleted = networkReceiveStatus === 'completed' || networkReceiveStatus === 'COMPLETED' || 
                                                                   (typeof networkReceiveStatus === 'string' && networkReceiveStatus.toLowerCase() === 'completed');
                                    
                                    // Determine which task is active
                                    if (isMoveTaskClaimed || isMoveTaskInProgress || isMoveTaskCompleted || (isReceiveTaskCompleted && !isMoveTaskCompleted)) {
                                      // Move task is active
                                      taskType = 'rack-landing-rack-move';
                                      mappedTaskType = 'rack-landing-rack-move';
                                    } else {
                                      // Receive task is active
                                      taskType = 'network-rack-receive';
                                      mappedTaskType = 'network-rack-receive';
                                    }
                                  }
                                }
                                
                                setAddBuilderModal({
                                  isOpen: true,
                                  positionId: task.positionId,
                                  taskName: task.name,
                                  taskType: taskType,
                                  mappedTaskType: mappedTaskType,
                                  source: source,
                                  currentBuilders: currentBuilders,
                                });
                                setNewBuilderName('');
                              }}
                              className="flex items-center gap-2 px-3 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-xs font-medium transition-colors shadow-sm hover:shadow-md"
                              title="Add additional builders to this task"
                            >
                              <UserPlus className="w-3 h-3" />
                              + Add Builder
                            </button>
                            
                            {/* Abandon Task */}
                            {(task.status as string) !== 'completed' && (
                              <button
                                onClick={async (e) => {
                                  e.stopPropagation();
                                  confirmationModal.showConfirmation(
                                    `Are you sure you want to abandon task "${task.name}"?\n\nThis will unassign the task and make it available for others to claim.`,
                                    async () => {
                                  // Task type the store expects per table
                                  const taskTypeForStore = task.source === 'cabling'
                                    ? (task.originalData?.taskType || task.taskType)
                                    : task.source === 'network'
                                      ? (task.taskType === 'rack-landing-rack-move' ? 'rack-landing-rack-move' : 'network-rack-receive')
                                      : (task.originalData?.taskType || task.taskType);
                                  if (!taskTypeForStore) return;
                                  try {
                                    if (task.source === 'cabling') {
                                      if (abandonTaskForCabling) {
                                        await abandonTaskForCabling(task.positionId, taskTypeForStore, currentUserName);
                                        setRefreshTrigger(prev => prev + 1);
                                        console.log('Cabling task abandoned successfully.');
                                      }
                                    } else if (task.source === 'network') {
                                      if (abandonTaskForNetwork) {
                                        await abandonTaskForNetwork(task.positionId, taskTypeForStore as 'network-rack-receive' | 'rack-landing-rack-move', currentUserName);
                                        setRefreshTrigger(prev => prev + 1);
                                        console.log('Network task abandoned successfully.');
                                      }
                                    } else if (task.source === 'rack-task' || task.source === 'rack-receiving') {
                                      if (abandonTask) {
                                        await abandonTask(task.positionId, taskTypeForStore, currentUserName);
                                        setRefreshTrigger(prev => prev + 1);
                                        console.log('Rack task abandoned successfully.');
                                      }
                                    }
                                  } catch (error) {
                                    console.error('Error abandoning task:', error);
                                  }
                                    },
                                    { title: 'Abandon Task', confirmText: 'Yes', cancelText: 'No', variant: 'warning' }
                                  );
                                }}
                                className="flex items-center gap-2 px-3 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md text-xs font-medium transition-colors"
                                title="Abandon this task and make it available for others"
                              >
                                <X className="w-3 h-3" />
                                Abandon Task
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
              return safeFilteredTasks.length > VIRTUAL_LIST_THRESHOLD ? (
                <TaskRows
                  items={safeFilteredTasks}
                  height={listHeight}
                  itemHeight={taskRowHeight}
                  threshold={VIRTUAL_LIST_THRESHOLD}
                  getItemKey={(t) => t.id}
                  renderItem={(task) => (
                    <TaskRowWithEntities task={task}>
                      {({ rack, cabling, network }) => renderOneTaskRow(task, rack, cabling, network)}
                    </TaskRowWithEntities>
                  )}
                />
              ) : (
                safeFilteredTasks.map((task) => (
                  <TaskRowWithEntities key={task.id} task={task}>
                    {({ rack, cabling, network }) => renderOneTaskRow(task, rack, cabling, network)}
                  </TaskRowWithEntities>
                ))
              );
            })()
          )}
        </div>

      {/* Rack Overview Modal - Portal to body, fixed to viewport */}
      {isRackOverviewOpen && selectedRackForOverview && typeof document !== 'undefined' && (() => {
        const rack = getRack(selectedRackForOverview);
        const cablingRecord = (cabling || []).find((c: any) => {
          const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
          return cPositionId === selectedRackForOverview;
        });
        const networkRecord = (network || []).find((n: any) => {
          const nPositionId = n.positionId || (n as any).position || (n as any).rackId || '';
          return nPositionId === selectedRackForOverview;
        });
        const record = rack || cablingRecord || networkRecord;
        if (!record) return null;
        
        const positionId = (record as any).positionId || (record as any).position || (record as any).rackId || selectedRackForOverview;
        const site = (record as any).site || (record as any).Site || '-';
        const assetId = (record as any).assetId || (record as any).asset || (record as any).Asset || '-';
        const brickName = (record as any).brickName || (record as any).brick || (record as any)['Brick Name'] || (record as any).Brick || '-';
        const isRackRecord = !!rack;

        return createPortal(
          <div className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/40 backdrop-blur-sm">
            <div className="relative w-full max-w-4xl mx-4 max-h-[85vh] overflow-auto rounded-2xl bg-white p-6 shadow-2xl border border-gray-300">
              <div className="flex items-center justify-between mb-6 pb-4 border-b border-gray-300">
                <div>
                  <h2 className="text-2xl font-bold text-gray-900">Rack Overview</h2>
                  <p className="text-sm text-gray-600 mt-1">Position: {positionId}</p>
                </div>
                <button
                  onClick={() => {
                    setIsRackOverviewOpen(false);
                    setSelectedRackForOverview(null);
                  }}
                  className="text-gray-400 hover:text-gray-600 transition-colors p-1 hover:bg-gray-100 rounded"
                >
                  <X size={24} />
                </button>
              </div>
              
              <div className="space-y-6">
                {/* Basic Information - Asset ID, Site, Position ID, Brick Name */}
                <div>
                  <h3 className="text-lg font-semibold mb-3 flex items-center gap-2 text-yellow-600">
                    <Package className="w-5 h-5" />
                    Basic Information
                  </h3>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <div>
                      <label className="block text-xs text-gray-600 mb-2">Position ID</label>
                      <p className="text-gray-900 font-medium font-mono tabular-nums">{positionId}</p>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-600 mb-2">Site</label>
                      <p className="text-gray-900 font-medium">{site}</p>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-600 mb-2">Asset ID</label>
                      <p className="text-gray-900 font-medium font-mono tabular-nums">{assetId}</p>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-600 mb-2">Brick Name</label>
                      <p className="text-gray-900 font-medium font-mono tabular-nums">{brickName}</p>
                    </div>
                    {isRackRecord && (
                      <>
                        <div>
                          <label className="block text-xs text-gray-600 mb-2">Room</label>
                          <p className="text-gray-900 font-medium">{(rack as any).room || '-'}</p>
                        </div>
                        <div>
                          <label className="block text-xs text-gray-600 mb-2">Rack Type</label>
                          <p className="text-gray-900 font-medium">{(rack as any).rackType || '-'}</p>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* Builder Assignments - only for rack records */}
                {isRackRecord && (
                <div>
                  <h3 className="text-lg font-semibold mb-3 flex items-center gap-2 text-yellow-600">
                    <Users className="w-5 h-5" />
                    Builder Assignments
                  </h3>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                    {(rack as any).receivedBy && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">Received By</label>
                        <p className="text-gray-900 font-medium">{(rack as any).receivedBy}</p>
                      </div>
                    )}
                    {(rack as any).rackMoveBy && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">Rack Move By</label>
                        <p className="text-gray-900 font-medium">{(rack as any).rackMoveBy}</p>
                      </div>
                    )}
                    {(rack as any).podPairing && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">POD Pairing</label>
                        <p className="text-gray-900 font-medium">{(rack as any).podPairing}</p>
                      </div>
                    )}
                    {(rack as any).torBy && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">TOR By</label>
                        <p className="text-gray-900 font-medium">{(rack as any).torBy}</p>
                      </div>
                    )}
                    {(rack as any).handoffBy && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">Handoff By</label>
                        <p className="text-gray-900 font-medium">{(rack as any).handoffBy}</p>
                      </div>
                    )}
                  </div>
                </div>
                )}

                {/* Links - only for rack records */}
                {isRackRecord && (
                <div>
                  <h3 className="text-lg font-semibold mb-3 flex items-center gap-2 text-yellow-600">
                    <ExternalLink className="w-5 h-5" />
                    Links
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {(rack as any).rdpmLink && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">RDPM Link</label>
                        <a
                          href={(rack as any).rdpmLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-yellow-600 hover:text-yellow-700 flex items-center gap-1 font-medium"
                        >
                          {(rack as any).rdpmLink}
                          <ExternalLink className="w-4 h-4" />
                        </a>
                      </div>
                    )}
                    {(rack as any).infraLink && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">Infra Link</label>
                        <a
                          href={(rack as any).infraLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-yellow-600 hover:text-yellow-700 flex items-center gap-1 font-medium"
                        >
                          {(rack as any).infraLink}
                          <ExternalLink className="w-4 h-4" />
                        </a>
                      </div>
                    )}
                    {(rack as any).boostLink && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">Boost Link</label>
                        <a
                          href={(rack as any).boostLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-yellow-600 hover:text-yellow-700 flex items-center gap-1 font-medium"
                        >
                          {(rack as any).boostLink}
                          <ExternalLink className="w-4 h-4" />
                        </a>
                      </div>
                    )}
                    {(rack as any).createTicketLink && (
                      <div>
                        <label className="block text-xs text-gray-600 mb-2">Create Ticket Link</label>
                        <a
                          href={(rack as any).createTicketLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-yellow-600 hover:text-yellow-700 flex items-center gap-1 font-medium"
                        >
                          {(rack as any).createTicketLink}
                          <ExternalLink className="w-4 h-4" />
                        </a>
                      </div>
                    )}
                  </div>
                </div>
                )}

                {/* Notes - only for rack records */}
                {isRackRecord && rack.notes && (
                  <div>
                    <h3 className="text-lg font-semibold mb-3 flex items-center gap-2 text-yellow-600">
                      <FileText className="w-5 h-5" />
                      Notes
                    </h3>
                    <p className="text-gray-900 bg-gray-50 border border-gray-300 p-4 rounded-lg whitespace-pre-wrap">{rack.notes}</p>
                  </div>
                )}

              </div>
              
              <div className="mt-6 flex justify-end">
                <button
                  onClick={() => {
                    setIsRackOverviewOpen(false);
                    setSelectedRackForOverview(null);
                  }}
                  className="px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md transition-colors font-medium"
                >
                  Close
                </button>
              </div>
            </div>
          </div>,
          document.body
        );
      })()}
              </>
            );
          }}
        </TaskListDataIsland>
      </div>

      {/* Next Task Modal removed - now handled via NotificationsPage */}

      {/* Manual Entry Panel – lazy */}
      {selectedTaskForEntry && (
        <React.Suspense fallback={<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"><div className="animate-spin rounded-full h-10 w-10 border-2 border-yellow-500 border-t-transparent" /></div>}>
        <TaskManualEntryPanel
          isOpen={manualEntryOpen}
          onClose={() => {
            setManualEntryOpen(false);
            setSelectedTaskForEntry(null);
          }}
          onSave={handleManualEntrySave}
          taskType={selectedTaskForEntry.taskType}
          positionId={selectedTaskForEntry.positionId}
          taskName={selectedTaskForEntry.taskName}
          initialData={(() => {
            const initialData: Partial<TaskManualEntryData> = {};
            const cablingFromStore = (useAppStore.getState().cablingSlice?.data ?? []) as any[];
            if (selectedTaskForEntry.taskType === 'cable-staging' && selectedTaskForEntry.source === 'cabling') {
              // For cable-staging, get from cabling record
              const cablingRecord = cablingFromStore.find((c: any) => {
                const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                return cPositionId === selectedTaskForEntry.positionId;
              });
              if (cablingRecord) {
                initialData.copperLengthOrange = (cablingRecord as any).copperLengthOrange || (cablingRecord as any)['Copper Length (Orange)'] || '';
                initialData.copperCountOrange = (cablingRecord as any).copperCountOrange || (cablingRecord as any)['Copper Count (Orange)'] || '';
                initialData.copperLengthGreen = (cablingRecord as any).copperLengthGreen || (cablingRecord as any)['Copper Length (Green)'] || '';
                initialData.copperCountGreen = (cablingRecord as any).copperCountGreen || (cablingRecord as any)['Copper Count (Green)'] || '';
                initialData.notes = (cablingRecord as any).notes || (cablingRecord as any)['Notes'] || '';
              }
            } else if (selectedTaskForEntry.taskType === 'cable-running' && selectedTaskForEntry.source === 'cabling') {
              // For copper-fiber-running, get from cabling record
              const cablingRecord = cabling.find((c: any) => {
                const cPositionId = c.positionId || (c as any).position || (c as any).rackId || '';
                return cPositionId === selectedTaskForEntry.positionId;
              });
              if (cablingRecord) {
                initialData.fiberLength = (cablingRecord as any).fiberLength || (cablingRecord as any)['Fiber Length'] || '';
                initialData.copperLengthOrange = (cablingRecord as any).copperLengthOrange || (cablingRecord as any)['Copper Length (Orange)'] || (cablingRecord as any).copperLength || (cablingRecord as any)['Copper Length'] || '';
                initialData.copperCountOrange = (cablingRecord as any).copperCountOrange || (cablingRecord as any)['Copper Count (Orange)'] || (cablingRecord as any).copperCount || (cablingRecord as any)['Copper count'] || '';
                initialData.copperLengthGreen = (cablingRecord as any).copperLengthGreen || (cablingRecord as any)['Copper Length (Green)'] || '';
                initialData.copperCountGreen = (cablingRecord as any).copperCountGreen || (cablingRecord as any)['Copper Count (Green)'] || '';
                // Also set legacy fields for backward compatibility
                initialData.copperLength = initialData.copperLengthOrange || '';
                initialData.copperCount = initialData.copperCountOrange || '';
                initialData.notes = (cablingRecord as any).notes || (cablingRecord as any)['Notes'] || '';
              }
            } else {
            // Load initial data from rack if available
            const rack = getRack(selectedTaskForEntry.positionId);
              if (rack) {
                initialData.notes = rack.notes || '';
            
            if (selectedTaskForEntry.taskType === 'rack-receiving') {
              initialData.switch1Serial = rack.switch1Serial || '';
              initialData.switch2Serial = rack.switch2Serial || '';
              initialData.consoleSwitchSerial = rack.consoleSerial || '';
            } else if (selectedTaskForEntry.taskType === 'cable-running') {
              initialData.fiberLength = rack.fiberLength || '';
              initialData.copperLength = rack.copperLength || '';
              initialData.copperCount = rack.copperCount || '';
                }
              }
            }
            
            return initialData;
          })()}
        />
        </React.Suspense>
      )}

      {/* Heavy modals chunk: CompleteTask, TPVR, Undo, Abandon — single lazy load */}
      {(completionModal?.isOpen || tpvrModal?.isOpen || undoModal?.isOpen || abandonModal.isOpen) && (
        <React.Suspense fallback={<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"><div className="animate-spin rounded-full h-10 w-10 border-2 border-yellow-500 border-t-transparent" /></div>}>
          <HeavyModals
            completionModal={completionModal && completionModal.isOpen ? {
              isOpen: completionModal.isOpen,
              positionId: completionModal.positionId,
              taskName: completionModal.taskName,
              source: completionModal.source as 'cabling' | 'rack-task' | 'rack-receiving' | 'network' | undefined,
              mappedTaskType: completionModal.mappedTaskType,
              taskType: completionModal.taskType,
              displayTaskName: getCompletionModalDisplayTaskName(),
              notes: completionNotes,
              onNotesChange: setCompletionNotes,
              showCableMeasurements,
              onToggleCableMeasurements: () => setShowCableMeasurements(!showCableMeasurements),
              cableMeasurements,
              onCableMeasurementsChange: setCableMeasurements,
              showSwitchInfo,
              onToggleSwitchInfo: () => setShowSwitchInfo(!showSwitchInfo),
              rackSwitchInfo,
              onRackSwitchInfoChange: setRackSwitchInfo,
              showLinks,
              onToggleLinks: () => setShowLinks(!showLinks),
              links,
              onLinksChange: setLinks,
              showBlockers,
              onToggleBlockers: () => setShowBlockers(!showBlockers),
              networkBlocker,
              onNetworkBlockerChange: setNetworkBlocker,
              onCablingBlockerChange: handleCablingBlockerChange,
              requiresTPVR: completionModal ? requiresTPVR(completionModal.mappedTaskType || completionModal.taskType || '', completionModal.source || 'cabling') : false,
              onOpenTPVR: handleOpenTPVR,
              isLoading: isCompletingTask,
              onClose: handleCompletionModalClose,
              onSaveBlockers: handleSaveBlockers,
              onComplete: handleCompleteTask,
            } : null}
            tpvrModal={tpvrModal}
            onTpvrClose={() => setTPVRModal(null)}
            onTpvrConfirm={handleTpvrConfirm}
            currentUserName={currentUserName}
            availableUsersForTPVR={availableUsersForTPVR}
            undoModal={undoModal}
            undoModalDisplayTaskName={undoModalDisplayTaskName}
            undoReason={undoReason}
            onUndoReasonChange={setUndoReason}
            onUndoModalClose={handleUndoModalClose}
            onUndo={handleUndoTask}
            abandonModal={abandonModal}
            onAbandonClose={() => setAbandonModal({ ...abandonModal, isOpen: false })}
          />
        </React.Suspense>
      )}

      {/* Task Assignment Actions Modal - Portal to body, fixed to viewport */}
      {taskAssignmentModal && taskAssignmentModal.isOpen && typeof document !== 'undefined' && createPortal(
        <div className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/40 backdrop-blur-sm">
          <div className="relative w-full max-w-lg max-h-[85vh] overflow-auto mx-4 rounded-2xl bg-white p-6 shadow-lg border border-gray-300">
            <div className="flex items-center justify-between mb-4 pb-4 border-b border-gray-300">
              <div>
                <h2 className="text-xl font-bold text-gray-900">Task Assignment Actions</h2>
                <p className="text-sm text-gray-600 mt-1">Task: {taskAssignmentModal.taskName}</p>
              </div>
              <button
                onClick={() => setTaskAssignmentModal(null)}
                className="text-gray-400 hover:text-gray-600 transition-colors p-1 hover:bg-gray-100 rounded"
              >
                <X size={20} />
              </button>
            </div>
            <p className="text-sm text-gray-600 mb-6 flex items-center gap-2">
              <MapPin size={14} className="text-yellow-600" />
              Position: <span className="font-medium text-gray-900">{taskAssignmentModal.positionId}</span>
            </p>
            
            <div className="space-y-4">
              {/* Claim Status */}
              {taskAssignmentModal.isClaimed ? (
                <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3">
                  <p className="text-gray-700 text-sm flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-yellow-600" />
                    <span>Claimed by: <span className="font-semibold text-gray-900">{taskAssignmentModal.assignedTo}</span></span>
                  </p>
                </div>
              ) : (
                <div className="bg-gray-50 border border-gray-300 rounded-lg p-3">
                  <p className="text-gray-600 text-sm">Not claimed yet</p>
                </div>
              )}
              
              {/* Assign to Builder - dropdown only (users from DynamoDB) */}
              <div>
                <label className="block text-sm font-medium text-gray-600 mb-2">
                  Assign to Builder
                </label>
                <select
                  value={selectedBuilderForAssignment}
                  onChange={(e) => setSelectedBuilderForAssignment(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-gray-300 rounded-md text-gray-900 focus:outline-none focus:ring-2 focus:ring-yellow-500"
                >
                  <option value="">Select a builder...</option>
                  {deferredBuilderOptions.map((builder) => (
                    <option key={builder.id} value={builder.name}>
                      {builder.name}
                    </option>
                  ))}
                </select>
              </div>
              
              {/* Action Buttons */}
              <div className="flex gap-3 mt-6 pt-4 border-t border-gray-300">
                <button
                  onClick={() => {
                    setTaskAssignmentModal(null);
                    setSelectedBuilderForAssignment('');
                  }}
                  className="flex-1 px-4 py-2 bg-gray-200 hover:bg-gray-300 text-gray-900 rounded-md transition-colors font-medium"
                >
                  Cancel
                </button>
                
                {/* When dropdown has a builder selected: show Assign and Abandon and Assign only (hide Abandon Task) */}
                {selectedBuilderForAssignment.trim() ? (
                  <>
                    <button
                      onClick={async () => {
                        if (!selectedBuilderForAssignment.trim()) {
                          console.warn('Please select a builder.');
                          return;
                        }
                        let taskTypeToUse = taskAssignmentModal.mappedTaskType;
                        if (taskAssignmentModal.source === 'cabling' || taskAssignmentModal.source === 'network') {
                          taskTypeToUse = taskAssignmentModal.taskType;
                        }
                        if (!taskTypeToUse) {
                          console.error('❌ No task type found for assignment');
                          return;
                        }
                        const modalPositionId = taskAssignmentModal.positionId;
                        const modalSource = taskAssignmentModal.source;
                        const builderName = selectedBuilderForAssignment.trim();
                        setTaskAssignmentModal(null);
                        setSelectedBuilderForAssignment('');
                        setRefreshTrigger(prev => prev + 1);
                        try {
                          if (assignTaskToBuilder) {
                            // Co-assign: do not pass assignedBy so current user stays; new builder is appended (comma-separated)
                            await assignTaskToBuilder(modalPositionId, taskTypeToUse, builderName);
                            console.log(`✅ Task assigned to ${builderName} successfully!`);
                            notifyAssign({ builderName });
                            setRefreshTrigger(prev => prev + 1);
                          } else {
                            console.error('❌ assignTaskToBuilder function not available');
                          }
                        } catch (error) {
                          console.error('❌ Error assigning task:', error);
                          setRefreshTrigger(prev => prev + 1);
                        }
                      }}
                      className="flex-1 px-4 py-2 bg-yellow-500 hover:bg-yellow-600 text-gray-900 rounded-md transition-colors flex items-center justify-center gap-2 font-medium shadow-sm hover:shadow-md"
                    >
                      <UserPlus size={16} />
                      Assign to Builder
                    </button>
                    <button
                      onClick={async () => {
                        if (!selectedBuilderForAssignment.trim()) {
                          console.warn('Please select a builder.');
                          return;
                        }
                        const modalPositionId = taskAssignmentModal.positionId;
                        const modalSource = taskAssignmentModal.source;
                        const modalTaskType = taskAssignmentModal.taskType || taskAssignmentModal.mappedTaskType;
                        const modalMappedTaskType = taskAssignmentModal.mappedTaskType;
                        let taskTypeToUse = taskAssignmentModal.mappedTaskType;
                        if (taskAssignmentModal.source === 'cabling' || taskAssignmentModal.source === 'network') {
                          taskTypeToUse = taskAssignmentModal.taskType;
                        }
                        if (!taskTypeToUse) {
                          console.error('❌ No task type for abandon and assign');
                          return;
                        }
                        const taskTypeForCheck = modalMappedTaskType || modalTaskType || '';
                        const _state = useAppStore.getState();
                        const _cabling = (_state.cablingSlice?.data ?? []) as any[];
                        const _network = (_state.networkSlice?.data ?? []) as any[];
                        const _racks = _state.racksSlice?.data ?? {};
                        if (taskTypeForCheck && isTaskCompleted(modalSource, modalPositionId, taskTypeForCheck, _cabling, _network, _racks)) {
                          confirmationModal.showConfirmation(
                            'You cannot abandon a completed task. Go undo first.',
                            () => {},
                            { title: 'Cannot Abandon', confirmText: 'OK', cancelText: 'Cancel', variant: 'warning' }
                          );
                          return;
                        }
                        const builderName = selectedBuilderForAssignment.trim();
                        setTaskAssignmentModal(null);
                        setSelectedBuilderForAssignment('');
                        setRefreshTrigger(prev => prev + 1);
                        setRefreshTrigger(prev => prev + 1);
                        try {
                          const emptyBlockers = { blockerReason: '' };
                          if (modalSource === 'cabling') {
                            if (abandonTaskForCabling && modalTaskType) {
                              await abandonTaskForCabling(modalPositionId, modalTaskType, currentUserName, emptyBlockers);
                            }
                          } else if (modalSource === 'network') {
                            if (abandonTaskForNetwork && modalTaskType) {
                              await abandonTaskForNetwork(modalPositionId, modalTaskType as 'network-rack-receive' | 'rack-landing-rack-move', currentUserName, emptyBlockers);
                            }
                          } else {
                            if (abandonTask && modalMappedTaskType) {
                              await abandonTask(modalPositionId, modalMappedTaskType, currentUserName, emptyBlockers);
                            }
                          }
                          if (assignTaskToBuilder) {
                            // Co-assign: do not pass assignedBy so new builder is appended (comma-separated)
                            await assignTaskToBuilder(modalPositionId, taskTypeToUse, builderName);
                            notifyAssign({ builderName });
                          }
                          notifyAbandon();
                          setRefreshTrigger(prev => prev + 1);
                        } catch (error) {
                          console.error('❌ Error in abandon and assign:', error);
                          setRefreshTrigger(prev => prev + 1);
                        }
                      }}
                      className="flex-1 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-md transition-colors flex items-center justify-center gap-2 font-medium shadow-sm hover:shadow-md"
                      title="Abandon task and assign to the selected builder without blocker notes"
                    >
                      <X size={16} />
                      Abandon and Assign
                    </button>
                  </>
                ) : (
                  <>
                    {/* When no builder is selected: Abandon Task in middle, empty space on right */}
                    <button
                      onClick={async () => {
                        const modalPositionId = taskAssignmentModal.positionId;
                        const modalSource = taskAssignmentModal.source;
                        const modalTaskType = taskAssignmentModal.taskType || taskAssignmentModal.mappedTaskType;
                        const modalMappedTaskType = taskAssignmentModal.mappedTaskType;
                        const taskTypeForCheck = modalMappedTaskType || modalTaskType || '';
                        const state = useAppStore.getState();
                        const cablingData = (state.cablingSlice?.data ?? []) as any[];
                        const networkData = (state.networkSlice?.data ?? []) as any[];
                        const racksData = state.racksSlice?.data ?? {};
                        if (taskTypeForCheck && isTaskCompleted(modalSource, modalPositionId, taskTypeForCheck, cablingData, networkData, racksData)) {
                          confirmationModal.showConfirmation(
                            'You cannot abandon a completed task. Go undo first.',
                            () => {},
                            { title: 'Cannot Abandon', confirmText: 'OK', cancelText: 'Cancel', variant: 'warning' }
                          );
                          return;
                        }
                        setTaskAssignmentModal(null);
                        setSelectedBuilderForAssignment('');
                        setAbandonModal({
                          isOpen: true,
                          positionId: modalPositionId,
                          taskName: taskAssignmentModal.taskName,
                          source: modalSource as 'cabling' | 'rack-task' | 'rack-receiving' | 'network',
                          taskType: modalTaskType || '',
                          mappedTaskType: modalMappedTaskType,
                          onConfirm: async (blockers) => {
                            // Close modal immediately - don't wait for async operation
                            setAbandonModal({ ...abandonModal, isOpen: false });
                            
                            try {
                              setRefreshTrigger(prev => prev + 1);
                              if (modalSource === 'cabling') {
                                const taskTypeToUse = modalTaskType || modalMappedTaskType;
                                if (abandonTaskForCabling && taskTypeToUse) {
                                  abandonTaskForCabling(modalPositionId, taskTypeToUse, currentUserName, blockers)
                                    .then(() => {
                                      console.log('✅ Task abandoned with blockers');
                                      notifyAbandon();
                                    })
                                    .catch((error) => {
                                      console.error('❌ Error abandoning task:', error);
                                    });
                                }
                              } else if (modalSource === 'network') {
                                const taskTypeToUse = modalTaskType || modalMappedTaskType;
                                if (abandonTaskForNetwork && taskTypeToUse) {
                                  abandonTaskForNetwork(
                                    modalPositionId,
                                    taskTypeToUse as 'network-rack-receive' | 'rack-landing-rack-move',
                                    currentUserName,
                                    { blockerReason: blockers.blockerReason }
                                  )
                                    .then(() => {
                                      console.log('✅ Task abandoned');
                                      notifyAbandon();
                                    })
                                    .catch((error) => {
                                      console.error('❌ Error abandoning task:', error);
                                    });
                                }
                              } else {
                                if (abandonTask && modalMappedTaskType) {
                                  abandonTask(modalPositionId, modalMappedTaskType, currentUserName, { blockerReason: blockers.blockerReason })
                                    .then(() => {
                                      console.log('✅ Task abandoned');
                                      notifyAbandon();
                                    })
                                    .catch((error) => {
                                      console.error('❌ Error abandoning task:', error);
                                    });
                                }
                              }
                            } catch (error) {
                              console.error('Error in abandon handler:', error);
                            }
                          },
                        });
                      }}
                      className="flex-[2] px-4 py-2 bg-red-500 hover:bg-red-600 text-white rounded-md transition-colors flex items-center justify-center gap-2 font-medium shadow-sm hover:shadow-md"
                    >
                      <X size={16} />
                      Abandon Task
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* TPVR Modal removed - now handled via NotificationsPage */}

      {/* Add Builder Modal */}
      {addBuilderModal && addBuilderModal.isOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl p-6 max-w-md w-full mx-4">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xl font-bold text-gray-900 font-amazon">Add Builder</h2>
              <button
                onClick={() => {
                  setAddBuilderModal(null);
                  setNewBuilderName('');
                }}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            
            <div className="mb-4">
              <p className="text-sm text-gray-600 mb-2 font-amazon">
                Task: <span className="font-semibold text-gray-900">{addBuilderModal.taskName}</span>
              </p>
              <p className="text-sm text-gray-600 mb-4 font-amazon">
                Position: <span className="font-medium text-gray-900">{addBuilderModal.positionId}</span>
              </p>
              
              {addBuilderModal.currentBuilders.length > 0 && (
                <div className="mb-4">
                  <p className="text-sm font-semibold text-gray-700 mb-2 font-amazon">Current Builders:</p>
                  <div className="flex flex-wrap gap-2">
                    {addBuilderModal.currentBuilders.map((builder, idx) => (
                      <span
                        key={idx}
                        className="px-3 py-1 bg-yellow-100 text-yellow-800 rounded-full text-sm font-amazon"
                      >
                        {builder}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              
              <label className="block text-sm font-semibold text-gray-700 mb-2 font-amazon">
                Builder Name:
              </label>
              <input
                type="text"
                value={newBuilderName}
                onChange={(e) => setNewBuilderName(e.target.value)}
                placeholder="Enter builder name (or comma-separated names)"
                className="w-full px-4 py-2 border border-gray-300 rounded-md text-gray-900 font-amazon focus:outline-none focus:ring-2 focus:ring-yellow-500"
                onKeyPress={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    // Trigger add builder
                    const builderNames = newBuilderName.split(',').map(b => b.trim()).filter(b => b);
                    if (builderNames.length > 0 && assignTaskToBuilder) {
                      // Close modal immediately and trigger immediate UI refresh
                      const modalPositionId = addBuilderModal.positionId;
                      const modalTaskType = addBuilderModal.mappedTaskType;
                      const modalSource = addBuilderModal.source;
                      setAddBuilderModal(null);
                      setNewBuilderName('');
                      
                      // Trigger multiple immediate refreshes for fast UI update
                      setRefreshTrigger(prev => prev + 1);
                      // CLOUD-NATIVE PATTERN: assignTaskToBuilder already handles cloud refetch
                      // Just trigger UI refresh - the store will update automatically
                      setRefreshTrigger(prev => prev + 1);
                      
                      // Add each builder in background
                      const promises = builderNames.map(builder => 
                        assignTaskToBuilder(
                          modalPositionId,
                          modalTaskType,
                            builder,
                            currentUserName
                        )
                          );
                      
                      Promise.all(promises)
                        .then(() => {
                          console.log(`Added ${builderNames.length} builder(s) successfully!`);
                      setRefreshTrigger(prev => prev + 1);
                        })
                        .catch((error) => {
                          console.error(`Error adding builders:`, error);
                        setRefreshTrigger(prev => prev + 1);
                        });
                    }
                  }
                }}
              />
              <p className="text-xs text-gray-500 mt-1 font-amazon">
                You can enter multiple builders separated by commas
              </p>
            </div>
            
            <div className="flex gap-3">
              <button
                onClick={async () => {
                  const builderNames = newBuilderName.split(',').map(b => b.trim()).filter(b => b);
                  if (builderNames.length === 0) {
                    console.warn('Please enter at least one builder name.');
                    return;
                  }
                  
                  confirmationModal.showConfirmation(
                    `Add ${builderNames.length} builder(s) to this task?`,
                    async () => {
                  // Close modal immediately and trigger immediate UI refresh
                  const modalPositionId = addBuilderModal.positionId;
                  const modalTaskType = addBuilderModal.mappedTaskType;
                  const modalSource = addBuilderModal.source;
                  setAddBuilderModal(null);
                  setNewBuilderName('');
                  setRefreshTrigger(prev => prev + 1);
                  try {
                    // Add each builder using assignTaskToBuilder (it will append to existing builders)
                    const promises = builderNames.map(builder => 
                      assignTaskToBuilder(
                        modalPositionId,
                        modalTaskType,
                        builder,
                        currentUserName
                      )
                      );
                    
                    Promise.all(promises)
                      .then(() => {
                        console.log(`✅ Added ${builderNames.length} builder(s) successfully!`);
                    setRefreshTrigger(prev => prev + 1);
                      })
                      .catch((error) => {
                        console.error('Error adding builders:', error);
                      setRefreshTrigger(prev => prev + 1);
                      });
                  } catch (error) {
                    console.error('Error in add builders handler:', error);
                        console.error('Failed to add builders');
                  }
                    },
                    { title: 'Add Builders', confirmText: 'Yes', cancelText: 'No', variant: 'info' }
                  );
                }}
                className="flex-1 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md transition-colors font-medium font-amazon"
              >
                Add Builder(s)
              </button>
              <button
                onClick={() => {
                  setAddBuilderModal(null);
                  setNewBuilderName('');
                }}
                className="flex-1 px-4 py-2 bg-gray-300 hover:bg-gray-400 text-gray-800 rounded-md transition-colors font-medium font-amazon"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal - portaled to body so it appears above Task Assignment modal (z-[2000]) */}
      {confirmationModal.config && typeof document !== 'undefined' && createPortal(
        <ConfirmationModal
          isOpen={confirmationModal.isOpen}
          onClose={confirmationModal.close}
          onConfirm={confirmationModal.config.onConfirm}
          message={confirmationModal.config.message}
          title={confirmationModal.config.title}
          confirmText={confirmationModal.config.confirmText}
          cancelText={confirmationModal.config.cancelText}
          variant={confirmationModal.config.variant}
        />,
        document.body
      )}

      {/* Input Modal */}
      {inputModal.config && (
        <InputModal
          isOpen={inputModal.isOpen}
          onClose={inputModal.close}
          onConfirm={inputModal.config.onConfirm}
          title={inputModal.config.title}
          message={inputModal.config.message}
          placeholder={inputModal.config.placeholder}
          confirmText={inputModal.config.confirmText}
          cancelText={inputModal.config.cancelText}
          variant={inputModal.config.variant}
          initialValue={inputModal.config.initialValue}
          required={inputModal.config.required}
          showAvailableOptions={inputModal.config.showAvailableOptions}
        />
      )}

    </div>
    </>
  );
};
