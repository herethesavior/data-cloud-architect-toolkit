import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  Panel as FlowPanel,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
} from '@xyflow/react';
import type { AriaLabelConfig, NodeChangeset, NodeTypes, OnSelectionChangeParams, Viewport } from '@xyflow/react';
import {
  ALL_LINEAGE_CONFIDENCES,
  ALL_LINEAGE_NODE_KINDS,
  buildLineageGraph,
  defaultVisibleKinds,
  downloadTextFile,
  exportInventoryJson,
  exportLineageJson,
  exportLineageMarkdown,
  exportLineageMermaid,
  exportLineageSvg,
  filterLineageGraph,
  lineageNeighborhood,
} from '@dcat/exporters';
import type {
  LineageConfidence,
  LineageGraph,
  LineageLayoutDirection,
  LineageNode,
  LineageNodeKind,
  LineageTraceMode,
} from '@dcat/exporters';
import { cardinalityLabel } from '@dcat/core';
import type { InventorySnapshot } from '@dcat/core';
import { navigateFromLink } from '../components/AppShell.tsx';
import { LineageNodeComponent } from '../components/lineage/LineageNode.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import { MoreOptionsButton } from '../components/MoreOptionsButton.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { EmptyState } from '../components/DataStates.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, DataTable, PaginatedList, Panel, SectionHeading } from '../components/ui/index.ts';
import type { BadgeTone } from '../components/ui/index.ts';
import {
  applyLineagePositions,
  buildLineageFlow,
  exceedsLineageSoftLimit,
  filterLineageGraphToConnected,
  getLineagePositions,
  lineageDisplayEdges,
  lineageDisplayNodes,
  lineageMinimapNodeColor,
  lineageNodeMatchesSearch,
  narrowLineageGraphByNamePattern,
} from '../lib/lineageGraph.ts';
import {
  DEFAULT_NAME_PATTERN_FILTER,
  describeNamePatternFilter,
  isNamePatternActive,
  matchesNamePattern,
  suggestNamePrefixes,
} from '../lib/graphNameFilter.ts';
import type { NamePatternFilter } from '../lib/graphNameFilter.ts';
import { NamePatternFilterControl } from '../components/NamePatternFilterControl.tsx';
import { ConnectedOnlyToggle } from '../components/ConnectedOnlyToggle.tsx';
import type { LineageFlowEdge, LineageFlowNode } from '../lib/lineageGraph.ts';
import {
  familiesForFocusKind,
  focusFamilyPending,
  focusForLineageEdge,
  focusForLineageNode,
  focusHref,
  focusNotFoundMessage,
  pageForFocus,
  sameFocusKey,
} from '../lib/focusLink.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import {
  clearLineageViewState,
  loadLineageViewState,
  saveLineageViewState,
} from '../lib/lineagePreferences.ts';
import type { LineageViewState } from '../lib/lineagePreferences.ts';
import { mergeSavedPositions } from '../lib/preferences.ts';
import { PAGE_TITLES, pageHref } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import { getThemePalette } from '../lib/theme.ts';
import { canonicalDataSpace, dataSpaceOptions, useDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';

const nodeTypes: NodeTypes = { lineageStep: LineageNodeComponent };

const confidenceLabels: Record<LineageConfidence, string> = {
  source: 'Named in metadata',
  derived: 'Derived by DCAT',
  missing: 'Missing reference',
};

const kindLabels: Record<LineageNodeKind, string> = {
  connector: 'Sources',
  stream: 'Streams',
  dlo: 'DLOs',
  transform: 'Transforms',
  identity: 'Identity',
  dmo: 'DMOs',
  graph: 'Graphs',
  dataaction: 'Data Actions',
  actiontarget: 'Action Targets',
  insight: 'Insights',
  segment: 'Segments',
  activation: 'Activations',
  target: 'Targets',
  external: 'Gaps',
};

const traceLabels: { value: LineageTraceMode; label: string }[] = [
  { value: 'off', label: 'Trace off' },
  { value: 'both', label: 'Full path' },
  { value: 'upstream', label: 'Upstream' },
  { value: 'downstream', label: 'Downstream' },
];

const formatLabels = { svg: 'SVG', mermaid: 'Mermaid', json: 'Lineage JSON', inventory: 'Inventory JSON', markdown: 'Lineage Markdown' } as const;
type ExportFormat = keyof typeof formatLabels;

const ariaLabelConfig: Partial<AriaLabelConfig> = {
  'node.a11yDescription.default': 'Press Enter to inspect this step and its lineage.',
  'edge.a11yDescription.default': 'Press Enter to inspect this link.',
  'controls.ariaLabel': 'Diagram viewport controls',
  'minimap.ariaLabel': 'Diagram overview',
};

function confidenceTone(confidence: LineageConfidence): BadgeTone {
  if (confidence === 'source') return 'success';
  if (confidence === 'derived') return 'warning';
  return 'danger';
}

function kindTone(kind: LineageNodeKind): BadgeTone {
  if (kind === 'dlo' || kind === 'segment' || kind === 'graph') return 'success';
  if (kind === 'transform' || kind === 'activation' || kind === 'target'
    || kind === 'dataaction' || kind === 'actiontarget') return 'warning';
  if (kind === 'dmo' || kind === 'identity') return 'brand';
  if (kind === 'external') return 'danger';
  return 'neutral';
}

function explorerFor(node: LineageNode): Page | null {
  if (node.kind === 'stream' || node.kind === 'connector') return 'data-streams';
  if (node.kind === 'dlo') return 'dlos';
  if (node.kind === 'transform') return 'data-transforms';
  if (node.kind === 'dmo') return 'dmos';
  if (node.kind === 'segment' || node.kind === 'activation' || node.kind === 'target'
    || node.kind === 'identity' || node.kind === 'graph' || node.kind === 'dataaction'
    || node.kind === 'actiontarget' || node.kind === 'insight') return 'audiences';
  // An unresolved reference with no expected kind is not guessed into an explorer.
  if (node.kind === 'external') return node.expectedKind === 'dmo' ? 'dmos' : node.expectedKind === 'dlo' ? 'dlos' : null;
  return null;
}

interface LineageViewProps {
  context: WorkspaceContext | null;
  inventory: InventorySnapshot;
  freshness: ReactNode;
  onNavigate: (page: Page) => void;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
}

function DataLineageExplorerView({
  context,
  inventory,
  freshness,
  onNavigate,
  focusObject,
  onFocusHandled,
  onFocusObject,
}: LineageViewProps) {
  const contextId = context?.contextId ?? 'none';
  const [initial] = useState(() => loadLineageViewState(contextId));
  const [kinds, setKinds] = useState<LineageNodeKind[]>(initial.kinds);
  const [kindsMode, setKindsMode] = useState<LineageViewState['kindsMode']>(initial.kindsMode);
  const [confidences, setConfidences] = useState<LineageConfidence[]>(initial.confidences);
  // The Data Space choice is shared with every other explorer. The older
  // per-page lineage preference is no longer consulted for it (see
  // useDataSpacePreference for why seeding from it would resurrect
  // cleared choices); the legacy record is cleared on the next save.
  const [storedDataSpace, setStoredDataSpace] = useDataSpacePreference(context);
  const [direction, setDirection] = useState<LineageLayoutDirection>(initial.direction);
  const [traceMode, setTraceMode] = useState<LineageTraceMode>(initial.traceMode);
  const [grid, setGrid] = useState(initial.grid);
  const [minimap, setMinimap] = useState(initial.minimap);
  const [search, setSearch] = useState('');
  // Session-only by design (mirrors the ERD guard): a persisted pattern could
  // make a later visit look empty. The guard opt-in is session-only too.
  const [nameFilter, setNameFilter] = useState<NamePatternFilter>(DEFAULT_NAME_PATTERN_FILTER);
  const [keepPaths, setKeepPaths] = useState(false);
  const [connectedOnly, setConnectedOnly] = useState(false);
  const [drawAllAnyway, setDrawAllAnyway] = useState(false);
  const [message, setMessage] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsCollapsed, setControlsCollapsed] = useState(false);
  // The second toolbar row (step types, layout, grid, minimap) stays out of the way until it is wanted.
  const [moreOptions, setMoreOptions] = useState(false);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const layoutKeyRef = useRef<string | null>(null);
  const flow = useReactFlow<LineageFlowNode, LineageFlowEdge>();

  const fullGraph = useMemo(() => buildLineageGraph(inventory), [inventory]);
  const focusedNodeIds = useMemo(() => {
    const ids = new Set<string>();
    if (selectedNodeId) ids.add(selectedNodeId);
    if (selectedEdgeId) {
      const edge = fullGraph.edges.find((candidate) => candidate.id === selectedEdgeId);
      if (edge) { ids.add(edge.source); ids.add(edge.target); }
    }
    return ids;
  }, [selectedNodeId, selectedEdgeId, fullGraph]);
  const autoKinds = useMemo(
    () => defaultVisibleKinds(fullGraph, focusedNodeIds),
    [fullGraph, focusedNodeIds],
  );
  const effectiveKinds = kindsMode === 'auto' ? autoKinds : kinds;
  // A persisted space that no longer exists in a settled snapshot must not
  // blank the select or shrink the graph to unassigned nodes. While still
  // running, its batch may simply not have arrived yet: keep it selected.
  // The stored choice may carry another family's casing, so resolve it to
  // the graph's own spelling before validating (matching is insensitive).
  const discoveryRunning = inventory.progress?.state === 'running';
  // Validate against the org's space list as well as the graph's: a space
  // that exists but currently contributes no lineage steps must not lose
  // the shared choice for every other explorer — and the selects list the
  // same union, so the active value is always a rendered option.
  const lineageSpaceOptions = useMemo(
    () => dataSpaceOptions(inventory, fullGraph.dataSpaces),
    [inventory, fullGraph],
  );
  const canonicalSpace = canonicalDataSpace(lineageSpaceOptions, storedDataSpace);
  const activeDataSpace = storedDataSpace && (discoveryRunning || canonicalSpace)
    ? (canonicalSpace ?? storedDataSpace)
    : null;

  useEffect(() => {
    if (!discoveryRunning && storedDataSpace && !canonicalSpace) {
      setStoredDataSpace(null);
    }
  }, [discoveryRunning, storedDataSpace, canonicalSpace, setStoredDataSpace]);
  const patternBaseGraph = useMemo(() => filterLineageGraph(fullGraph, { kinds: effectiveKinds, confidences, dataSpace: activeDataSpace }),
    [fullGraph, effectiveKinds, confidences, activeDataSpace]);
  const patternMatchCount = useMemo(
    () => patternBaseGraph.nodes.filter((node) => matchesNamePattern(node.apiName, nameFilter)).length,
    [patternBaseGraph, nameFilter],
  );
  const patternNarrowedGraph = useMemo(
    () => narrowLineageGraphByNamePattern(patternBaseGraph, nameFilter, { keepPathsBetweenMatches: keepPaths }),
    [patternBaseGraph, nameFilter, keepPaths],
  );
  const visibleGraph = useMemo(
    () => (connectedOnly ? filterLineageGraphToConnected(patternNarrowedGraph) : patternNarrowedGraph),
    [patternNarrowedGraph, connectedOnly],
  );
  const pathStepCount = patternNarrowedGraph.nodes.length - patternMatchCount;
  // Per-space counts for the Data Space selects: what selecting a space
  // draws, which includes steps with no Data Space (they stay visible).
  const dataSpaceCounts = useMemo(() => {
    let spaceless = 0;
    const perSpace = new Map<string, number>();
    for (const node of fullGraph.nodes) {
      if (!node.dataSpace) spaceless += 1;
      else {
        const canonical = canonicalDataSpace(lineageSpaceOptions, node.dataSpace) ?? node.dataSpace;
        perSpace.set(canonical, (perSpace.get(canonical) ?? 0) + 1);
      }
    }
    return { spaceless, perSpace };
  }, [fullGraph, lineageSpaceOptions]);
  const spaceOptionLabel = (space: string) =>
    `${space} (${(dataSpaceCounts.perSpace.get(space) ?? 0) + dataSpaceCounts.spaceless})`;
  // Large-graph guard, mirroring the ERD: above the soft limit the canvas is
  // not mounted (and dagre does not run on the full graph) until the view is
  // narrowed or the user opts in for this session. Auto-hidden optional
  // kinds usually keep the visible count under the limit; when core kinds
  // alone exceed it, this panel is the backstop.
  const showLineageGuard = !drawAllAnyway && exceedsLineageSoftLimit(visibleGraph.nodes.length);

  // Fit-after-narrow, mirroring the ERD: discrete narrowing changes
  // (clear, toggles, Enter, guard lifting) reframe the canvas on the drawn
  // subset; typing a pattern does not, so the viewport never jumps
  // mid-keystroke.
  const fitDrawnView = useCallback(() => {
    if (showLineageGuard) return;
    requestAnimationFrame(() => void flow.fitView({ padding: 0.16, maxZoom: 1, duration: 250 }));
  }, [flow, showLineageGuard]);
  const prevShowGuardRef = useRef(showLineageGuard);
  useEffect(() => {
    const wasShowing = prevShowGuardRef.current;
    prevShowGuardRef.current = showLineageGuard;
    if (wasShowing && !showLineageGuard) {
      fitDrawnView();
      // Typing in the guard's pattern field unmounts it as the guard lifts,
      // dropping focus to <body>; move it to the toolbar field instead.
      if (document.activeElement === document.body) {
        document.getElementById('lineage-toolbar-name-pattern')?.focus({ preventScroll: true });
      }
    }
  }, [showLineageGuard, fitDrawnView]);
  const handleNameFilterChange = (next: NamePatternFilter) => {
    const wasActive = isNamePatternActive(nameFilter);
    setNameFilter(next);
    if (wasActive && !isNamePatternActive(next)) fitDrawnView();
  };
  const handleKeepPathsChange = (next: boolean) => {
    setKeepPaths(next);
    fitDrawnView();
  };
  const handleConnectedOnlyChange = (next: boolean) => {
    setConnectedOnly(next);
    fitDrawnView();
  };
  const pathsToggle = isNamePatternActive(nameFilter) ? (
    <>
      <label className="flex items-center gap-2 text-xs text-ink-soft">
        <input
          type="checkbox"
          checked={keepPaths}
          onChange={(event) => handleKeepPathsChange(event.target.checked)}
          className="size-4 accent-brand"
          aria-label="Keep paths between matches"
        />
        Keep paths
      </label>
      {keepPaths && pathStepCount > 0 ? (
        <span className="text-xs text-ink-soft">
          +<span className="tabular-nums">{pathStepCount}</span> path step{pathStepCount === 1 ? '' : 's'} kept
        </span>
      ) : null}
      {connectedOnly && patternNarrowedGraph.nodes.length > visibleGraph.nodes.length ? (
        <span className="text-xs text-ink-soft">
          {patternNarrowedGraph.nodes.length - visibleGraph.nodes.length} unconnected hidden
        </span>
      ) : null}
    </>
  ) : undefined;
  const namePrefixSuggestions = useMemo(
    () => suggestNamePrefixes(patternBaseGraph.nodes.map((node) => node.apiName)),
    [patternBaseGraph],
  );
  const [initialFlow] = useState(() => {
    const initialGraph = filterLineageGraph(fullGraph, {
      kinds: initial.kindsMode === 'auto' ? defaultVisibleKinds(fullGraph) : initial.kinds,
      confidences: initial.confidences,
      dataSpace: activeDataSpace,
    });
    return exceedsLineageSoftLimit(initialGraph.nodes.length)
      ? { nodes: [] as LineageFlowNode[], edges: [] as LineageFlowEdge[] }
      : buildLineageFlow(initialGraph, initial.direction);
  });


  const [nodes, setNodes, onNodesChange] = useNodesState(
    applyLineagePositions(initialFlow.nodes, initial.positions),
  );
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialFlow.edges);

  const flowBase = useMemo(
    () => (showLineageGuard
      ? { nodes: [] as LineageFlowNode[], edges: [] as LineageFlowEdge[] }
      : buildLineageFlow(visibleGraph, direction)),
    [visibleGraph, direction, showLineageGuard],
  );

  // Parity with the ERD: a selection filtered out of the visible graph must
  // not resurrect its detail panel when the filter is removed again. While
  // discovery is running the selection's batch may simply not have arrived.
  useEffect(() => {
    if (discoveryRunning) return;
    if (selectedNodeId && !visibleGraph.nodes.some((node) => node.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
    if (selectedEdgeId && !visibleGraph.edges.some((edge) => edge.id === selectedEdgeId)) {
      setSelectedEdgeId(null);
    }
  }, [discoveryRunning, selectedNodeId, selectedEdgeId, visibleGraph]);

  // The legacy lineage record's dataSpace field is written null from now
  // on: the shared preference above is the only source of truth, and the
  // next save clears the stale per-page value.
  const preferencesRef = useRef({ kinds, kindsMode, confidences, dataSpace: null, direction, traceMode, grid, minimap });
  preferencesRef.current = { kinds, kindsMode, confidences, dataSpace: null, direction, traceMode, grid, minimap };
  // Last saved positions, including nodes the current filter hides: merging
  // against this keeps their dragged spots instead of wiping them on the
  // next control toggle.
  const savedPositionsRef = useRef(initial.positions);

  useEffect(() => {
    // Key includes the ranker tier (see ERD explorer): crossing the soft
    // limit switches dagre rankers, so the other tier's coordinates must
    // not be preserved for existing nodes.
    const layoutKey = `${direction}:${exceedsLineageSoftLimit(flowBase.nodes.length)}`;
    const reapplyLayout = layoutKeyRef.current !== null && layoutKeyRef.current !== layoutKey;
    layoutKeyRef.current = layoutKey;
    setNodes((current) => {
      const byId = new Map(current.map((node) => [node.id, node]));
      return flowBase.nodes.map((node) => {
        const existing = byId.get(node.id);
        return {
          ...node,
          position: reapplyLayout || !existing ? node.position : existing.position,
          selected: existing?.selected ?? false,
        };
      });
    });
    setEdges(flowBase.edges);
  }, [flowBase, direction, setNodes, setEdges]);

  useEffect(() => {
    const syncFullscreen = () => {
      const active = document.fullscreenElement === canvasRef.current;
      setIsFullscreen(active);
      // Collapsing is a fullscreen-only convenience; leaving restores controls.
      if (!active) setControlsCollapsed(false);
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  const persist = useCallback((overrides: Partial<LineageViewState> = {}) => {
    const { positions: overridePositions, viewport: overrideViewport, ...restOverrides } = overrides;
    const positions = mergeSavedPositions(savedPositionsRef.current, {
      ...getLineagePositions(flow.getNodes() as LineageFlowNode[]),
      ...overridePositions,
    });
    savedPositionsRef.current = positions;
    saveLineageViewState(contextId, {
      ...preferencesRef.current,
      ...restOverrides,
      positions,
      viewport: overrideViewport ?? flow.getViewport(),
    });
  }, [contextId, flow]);

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const searchMatches = useMemo(() => {
    // Behind the large-graph guard the canvas nodes are empty; count the
    // pre-guard visible graph instead so Find never falsely reports no matches.
    if (showLineageGuard) {
      const needle = search.trim().toLowerCase();
      if (!needle) return 0;
      return visibleGraph.nodes.filter((node) =>
        [node.label, node.apiName, node.subtitle, node.kind, node.dataSpace ?? '']
          .some((value) => value.toLowerCase().includes(needle))).length;
    }
    return nodes.filter((node) => lineageNodeMatchesSearch(node, search)).length;
  }, [showLineageGuard, visibleGraph, nodes, search]);
  const trace = useMemo(
    () => selectedNodeId && traceMode !== 'off' && visibleGraph.nodes.some((node) => node.id === selectedNodeId)
      ? lineageNeighborhood(visibleGraph, selectedNodeId, traceMode)
      : null,
    [selectedNodeId, traceMode, visibleGraph],
  );

  const displayNodes = useMemo<LineageFlowNode[]>(
    () => lineageDisplayNodes(nodes, search, trace),
    [nodes, search, trace],
  );

  const displayEdges = useMemo<LineageFlowEdge[]>(
    () => lineageDisplayEdges(edges, nodeById, { selectedNodeId, selectedEdgeId, search, trace }),
    [edges, nodeById, search, selectedEdgeId, selectedNodeId, trace],
  );

  const activeConfidence: LineageConfidence | 'all' = confidences.length === ALL_LINEAGE_CONFIDENCES.length
    ? 'all'
    : confidences[0] ?? 'all';

  const focusNode = useCallback((id: string) => {
    setSelectedNodeId(id);
    setSelectedEdgeId(null);
    setNodes((current) => current.map((node) => ({ ...node, selected: node.id === id })));
    setEdges((current) => current.map((edge) => ({ ...edge, selected: false })));
    void flow.fitView({ nodes: [{ id }], padding: 0.6, maxZoom: 1.1, duration: 300 });
  }, [flow, setEdges, setNodes]);

  const focusEdge = useCallback((id: string) => {
    const edge = edges.find((candidate) => candidate.id === id);
    if (!edge) return;
    setSelectedEdgeId(id);
    setSelectedNodeId(edge.source);
    setEdges((current) => current.map((candidate) => ({ ...candidate, selected: candidate.id === id })));
    setNodes((current) => current.map((node) => ({ ...node, selected: node.id === edge.source })));
    // Selecting a link from the detail list must also bring it on screen;
    // otherwise the highlight changes somewhere off-canvas.
    void flow.fitView({ nodes: [{ id: edge.source }, { id: edge.target }], padding: 0.35, maxZoom: 1.1, duration: 300 });
  }, [edges, flow, setEdges, setNodes]);

  const handleNodeClick = useCallback((_: ReactMouseEvent, node: LineageFlowNode) => {
    setSelectedNodeId(node.id);
    setSelectedEdgeId(null);
  }, []);
  const handleEdgeClick = useCallback((_: ReactMouseEvent, edge: LineageFlowEdge) => {
    focusEdge(edge.id);
  }, [focusEdge]);
  const handlePaneClick = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
  }, []);
  const handleMinimapNodeClick = useCallback((_: ReactMouseEvent, node: LineageFlowNode) => {
    focusNode(node.id);
  }, [focusNode]);

  const pendingFocusRef = useRef<{ kind: 'lineage-node' | 'lineage-edge'; id: string } | null>(null);
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;

  // A cross-family link must reach its step even when local filters would hide
  // it. Reset the filters, then focus once the rebuilt graph contains the id.
  useEffect(() => {
    if (!focusObject || (focusObject.kind !== 'lineage-node' && focusObject.kind !== 'lineage-edge')) return;
    const targetId = focusObject.kind === 'lineage-node'
      ? fullGraph.nodes.find((node) => sameFocusKey(node.id, focusObject.apiName))?.id
      : fullGraph.edges.find((edge) => sameFocusKey(edge.id, focusObject.apiName))?.id;
    if (targetId) {
      pendingFocusRef.current = { kind: focusObject.kind, id: targetId };
      setKinds([...ALL_LINEAGE_NODE_KINDS]);
      setKindsMode('custom');
      setConfidences([...ALL_LINEAGE_CONFIDENCES]);
      setStoredDataSpace(null);
      setSearch('');
      setNameFilter(DEFAULT_NAME_PATTERN_FILTER);
      setKeepPaths(false);
      setConnectedOnly(false);
      // A guarded (too-large) canvas can keep the target off screen even
      // though it exists; opt in for this session so focus can resolve.
      // Decide from the widened (full) graph, not the current guard state:
      // the filters being reset above may be exactly what was keeping the
      // visible count under the limit until now.
      if (exceedsLineageSoftLimit(fullGraph.nodes.length)) setDrawAllAnyway(true);
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(inventory, familiesForFocusKind(focusObject.kind))) {
      setMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, fullGraph, inventory]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (pending.kind === 'lineage-node') {
      if (!nodes.some((node) => node.id === pending.id)) return;
      pendingFocusRef.current = null;
      focusNode(pending.id);
    } else {
      if (!edges.some((edge) => edge.id === pending.id)) return;
      pendingFocusRef.current = null;
      focusEdge(pending.id);
    }
  }, [nodes, edges, focusNode, focusEdge]);

  const handleSelectionChange = useCallback(({ nodes: selectedNodes, edges: selectedEdges }: OnSelectionChangeParams<LineageFlowNode, LineageFlowEdge>) => {
    if (selectedNodes[0]) setSelectedNodeId(selectedNodes[0].id);
    else if (!selectedEdges[0]) setSelectedNodeId(null);
    if (selectedEdges[0]) setSelectedEdgeId(selectedEdges[0].id);
    else if (!selectedNodes[0]) setSelectedEdgeId(null);
  }, []);

  const handleNodeDragStop = useCallback((_: unknown, __: LineageFlowNode, dragged: LineageFlowNode[]) => {
    const positions = getLineagePositions(flow.getNodes() as LineageFlowNode[]);
    for (const node of dragged) positions[node.id] = { ...node.position };
    persist({ positions });
  }, [flow, persist]);

  // Mouse drags persist on drag stop; arrow-key moves arrive as completed
  // (non-dragging) position changes and previously were lost on reload.
  const keyboardPersistFrameRef = useRef<number | null>(null);
  const handleNodesChange = useCallback((changes: NodeChangeset<LineageFlowNode>) => {
    onNodesChange(changes);
    if (!changes.getByType('position').some((change) => !change.dragging)) return;
    if (keyboardPersistFrameRef.current !== null) return;
    keyboardPersistFrameRef.current = window.requestAnimationFrame(() => {
      keyboardPersistFrameRef.current = null;
      persist({ positions: getLineagePositions(flow.getNodes() as LineageFlowNode[]) });
    });
  }, [flow, onNodesChange, persist]);

  // The canvas unmounts for the empty state; remember the last viewport so
  // remounting restores where the user was, not the page-load view.
  const lastViewportRef = useRef(initial.viewport ?? undefined);
  const handleMoveEnd = useCallback((_: unknown, viewport: Viewport) => {
    lastViewportRef.current = { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
    persist({ viewport: lastViewportRef.current });
  }, [persist]);

  const handleConfidence = (next: LineageConfidence | 'all') => {
    const selected = next === 'all' ? [...ALL_LINEAGE_CONFIDENCES] : [next];
    setConfidences(selected);
    persist({ confidences: selected });
  };

  const toggleKind = (kind: LineageNodeKind) => {
    // The first manual toggle switches auto mode to a stored custom choice.
    const base = kindsMode === 'auto' ? autoKinds : kinds;
    const next = base.includes(kind)
      ? base.filter((entry) => entry !== kind)
      : [...base, kind];
    if (next.length === 0) {
      setMessage('Keep at least one step type visible.');
      return;
    }
    setKinds(next);
    setKindsMode('custom');
    persist({ kinds: next, kindsMode: 'custom' });
  };

  const showAllKinds = () => {
    setKinds([...ALL_LINEAGE_NODE_KINDS]);
    setKindsMode('custom');
    persist({ kinds: [...ALL_LINEAGE_NODE_KINDS], kindsMode: 'custom' });
  };

  const handleDataSpace = (value: string) => {
    const next = value.trim() ? value : null;
    setStoredDataSpace(next);
    persist();
  };

  const handleDirection = (next: LineageLayoutDirection) => {
    setDirection(next);
    // While guarded there is no mounted canvas to re-layout; building the
    // flow would run dagre over the very graph the guard exists to avoid.
    if (showLineageGuard) {
      persist({ direction: next });
      return;
    }
    const nextFlow = buildLineageFlow(visibleGraph, next);
    const positions = getLineagePositions(nextFlow.nodes);
    setNodes((current) => applyLineagePositions(nextFlow.nodes, positions).map((node) => ({
      ...node,
      selected: current.some((candidate) => candidate.id === node.id && candidate.selected),
    })));
    persist({ direction: next, positions });
    requestAnimationFrame(() => void flow.fitView({ padding: 0.16, maxZoom: 1, duration: 250 }));
  };

  const handleTraceMode = (next: LineageTraceMode) => {
    setTraceMode(next);
    persist({ traceMode: next });
    if (next !== 'off' && !selectedNodeId) {
      setMessage('Select a step in the canvas to trace its path.');
    }
  };

  const handleReset = () => {
    clearLineageViewState(contextId);
    // Forget pre-reset positions (including nodes the reset view hides):
    // otherwise the next persist merges them back from savedPositionsRef.
    savedPositionsRef.current = {};
    const resetGraph = filterLineageGraph(fullGraph, {});
    // Resetting while guarded must not run dagre over the full graph — the
    // sync effect rebuilds the (possibly auto-narrowed) flow, or stays empty
    // behind the guard, once the reset filters apply.
    const resetFlow = exceedsLineageSoftLimit(resetGraph.nodes.length)
      ? { nodes: [] as LineageFlowNode[], edges: [] as LineageFlowEdge[] }
      : buildLineageFlow(resetGraph, 'LR');
    setKinds([...ALL_LINEAGE_NODE_KINDS]);
    setConfidences([...ALL_LINEAGE_CONFIDENCES]);
    // Resetting the view also clears the shared Data Space choice, as it
    // cleared this page's own filter before the choice was shared.
    setStoredDataSpace(null);
    setDirection('LR');
    setTraceMode('off');
    setGrid(true);
    setMinimap(true);
    setSearch('');
    setNameFilter(DEFAULT_NAME_PATTERN_FILTER);
    setKeepPaths(false);
    setConnectedOnly(false);
    setDrawAllAnyway(false);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setNodes(resetFlow.nodes);
    setEdges(resetFlow.edges);
    setKindsMode('auto');
    layoutKeyRef.current = 'LR';
    if (resetFlow.nodes.length > 0) {
      requestAnimationFrame(() => void flow.fitView({ padding: 0.16, maxZoom: 1, duration: 250 }));
    }
    setMessage('Lineage view reset to the current snapshot.');
  };

  const handleZoomIn = () => void flow.zoomIn({ duration: 150 });
  const handleZoomOut = () => void flow.zoomOut({ duration: 150 });
  const handleFit = () => void flow.fitView({ padding: 0.16, maxZoom: 1.15, duration: 250 });

  const handleFullscreen = async () => {
    try {
      if (document.fullscreenElement === canvasRef.current) await document.exitFullscreen();
      else await canvasRef.current?.requestFullscreen();
      requestAnimationFrame(() => void flow.fitView({ padding: 0.12, maxZoom: 1.1, duration: 250 }));
    } catch {
      setMessage('Full screen is unavailable in this browser.');
    }
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    const match = nodes.find((node) => lineageNodeMatchesSearch(node, search));
    if (match) focusNode(match.id);
  };

  const toggleGrid = () => {
    const next = !grid;
    setGrid(next);
    persist({ grid: next });
  };

  const toggleMinimap = () => {
    const next = !minimap;
    setMinimap(next);
    persist({ minimap: next });
  };

  const download = (format: ExportFormat, contents: string, extension: string, mimeType: string) => {
    downloadTextFile(`dcat-lineage-${inventory.org.alias}.${extension}`, contents, mimeType);
    setMessage(`${formatLabels[format]} export downloaded.`);
  };

  // Exports always contain the full graph, even when kinds are auto-hidden.
  const exportItems: ExportMenuItem[] = [
    {
      id: 'svg',
      label: 'SVG',
      description: 'Static diagram of the full flow',
      icon: 'graph',
      onSelect: () => download('svg', exportLineageSvg(fullGraph, getThemePalette(), direction), 'svg', 'image/svg+xml'),
    },
    {
      id: 'mermaid',
      label: 'Mermaid',
      description: 'Portable .mmd text for docs and review',
      icon: 'book',
      onSelect: () => download('mermaid', exportLineageMermaid(fullGraph, direction), 'mmd', 'text/plain'),
    },
    {
      id: 'json',
      label: 'Lineage JSON',
      description: 'Full steps, links, and integrity gaps',
      icon: 'layers',
      onSelect: () => download('json', exportLineageJson(fullGraph), 'json', 'application/json'),
    },
    {
      id: 'inventory',
      label: 'Inventory JSON',
      description: 'Complete machine-readable snapshot',
      icon: 'database',
      onSelect: () => download('inventory', exportInventoryJson(inventory), 'json', 'application/json'),
    },
    {
      id: 'markdown',
      label: 'Lineage Markdown',
      description: 'Review-friendly flow documentation',
      icon: 'book',
      onSelect: () => download('markdown', exportLineageMarkdown(fullGraph), 'md', 'text/markdown'),
    },
  ];

  const hiddenKinds = kindsMode === 'auto'
    ? ALL_LINEAGE_NODE_KINDS.filter((kind) => !effectiveKinds.includes(kind))
    : [];
  const hiddenKindCounts = new Map<LineageNodeKind, number>();
  for (const node of fullGraph.nodes) {
    if (hiddenKinds.includes(node.kind)) {
      hiddenKindCounts.set(node.kind, (hiddenKindCounts.get(node.kind) ?? 0) + 1);
    }
  }
  const visibleStepCount = fullGraph.nodes.length
    - [...hiddenKindCounts.values()].reduce((sum, count) => sum + count, 0);
  const hiddenKindsSummary = `Showing ${visibleStepCount} of ${fullGraph.nodes.length} steps. Hidden: ${hiddenKinds.map((kind) => `${kindLabels[kind]} (${hiddenKindCounts.get(kind) ?? 0})`).join(', ')}.`;

  const selectedGraphNode = selectedNodeId
    ? visibleGraph.nodes.find((node) => node.id === selectedNodeId) ?? null
    : null;
  const selectedGraphEdge = selectedEdgeId
    ? visibleGraph.edges.find((edge) => edge.id === selectedEdgeId) ?? null
    : null;
  const selectedNodeFlow = selectedNodeId ? nodeById.get(selectedNodeId) : null;
  const selectedFocus = selectedGraphNode
    ? focusForLineageNode(selectedGraphNode)
    : selectedGraphEdge
      ? focusForLineageEdge(selectedGraphEdge)
      : null;
  const selectedPage = selectedGraphNode
    ? explorerFor(selectedGraphNode)
    : selectedFocus
      ? pageForFocus(selectedFocus)
      : null;
  const gaps = visibleGraph.gaps;
  const warningGaps = gaps.filter((gap) => gap.severity === 'warning').length;
  const searchStatusText = !search
    ? null
    : showLineageGuard
      ? searchMatches === 0
        ? `No steps match “${search}”.`
        : `${searchMatches} matching step${searchMatches === 1 ? '' : 's'}, but still too many to draw. Narrow further by Data Space, step types, or API name pattern.`
      : searchMatches === 0
        ? `No steps match “${search}”.`
        : `${searchMatches} matching step${searchMatches === 1 ? '' : 's'}. Press Enter to focus the first match.`;

  return (
    <>
      <ExportNotice mode={context?.mode ?? 'demo'} />
      <PageIntro
        title="Data Lineage Explorer"
        description="Trace data from source systems through streams, Data Lake Objects (DLOs), mappings and transforms to the Data Model Objects (DMOs) teams consume — then on through identity resolution, data graphs, actions, insights, segments, and activations. Links come from snapshot metadata; missing references stay visible as gaps."
        actions={
          <>
            {freshness}
            <ExportMenu items={exportItems} />
          </>
        }
        meta={
          <>
            <Badge tone="brand">{visibleGraph.nodes.length} steps</Badge>
            <Badge tone="neutral">{edges.length} visible links</Badge>
            <Badge tone={warningGaps > 0 ? 'danger' : 'neutral'} dot={warningGaps > 0}>
              {gaps.length} gap{gaps.length === 1 ? '' : 's'}
            </Badge>
          </>
        }
      />

      {message ? <p className="mb-4 text-xs text-ink-soft" role="status">{message}</p> : null}

      <div ref={canvasRef} className="lineage-fullscreen-shell">
      <Panel padded={false} aria-label="Lineage filters and view controls" className={`graph-control-panel mb-3 p-3${controlsCollapsed ? ' hidden' : ''}`}>
      <div className="flex flex-wrap items-end gap-x-3 gap-y-3">
        <div className="min-w-0 flex-[1_1_14rem] sm:max-w-sm">
          <label htmlFor="lineage-search" className="label-xs mb-1.5 block">Find a step</label>
          <div className="relative">
          <input
            id="lineage-search"
            aria-label="Find a step in the lineage"
            className="input h-9 py-0 pr-16 text-xs"
            list="lineage-step-list"
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Find a step in the lineage"
            value={search}
          />
          <datalist id="lineage-step-list">
            {visibleGraph.nodes.map((node) => <option key={node.id} value={node.label} />)}
          </datalist>
          {search ? (
            <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-ink-faint">
              {searchMatches} match{searchMatches === 1 ? '' : 'es'}
            </span>
          ) : null}
          </div>
        </div>

        {lineageSpaceOptions.length > 0 ? (
          <div className="min-w-0 flex-[1_1_13rem] sm:max-w-56">
            <label htmlFor="lineage-data-space" className="label-xs mb-1.5 block">Data Space</label>
            <select
              id="lineage-data-space"
              aria-label="Filter lineage by Data Space"
              className="input h-9 w-full py-0 text-xs"
              onChange={(event) => handleDataSpace(event.target.value)}
              value={activeDataSpace ?? ''}
            >
              <option value="">All data spaces</option>
              {lineageSpaceOptions.map((space) => <option key={space} value={space}>{spaceOptionLabel(space)}</option>)}
            </select>
          </div>
        ) : null}

        <NamePatternFilterControl
          liveRegion={!showLineageGuard}
          idPrefix="lineage-toolbar"
          filter={nameFilter}
          onChange={handleNameFilterChange}
          matchCount={patternMatchCount}
          totalCount={patternBaseGraph.nodes.length}
          onEnter={fitDrawnView}
          belowStatus={pathsToggle}
        />
      </div>

      <div className="graph-controls-row mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2">
        <ConnectedOnlyToggle
          id="lineage-connected-only"
          checked={connectedOnly}
          onChange={handleConnectedOnlyChange}
        />
        <div className="graph-segmented inline-flex flex-wrap rounded-lg border border-line bg-surface p-1" role="group" aria-label="Filter links by grounding">
          {([
            { value: 'all' as const, label: 'All links' },
            ...ALL_LINEAGE_CONFIDENCES.map((value) => ({ value, label: confidenceLabels[value] })),
          ]).map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => handleConfidence(option.value)}
              aria-pressed={activeConfidence === option.value}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                activeConfidence === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="graph-segmented inline-flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-1" role="group" aria-label="Trace mode">
          {traceLabels.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => handleTraceMode(option.value)}
              aria-pressed={traceMode === option.value}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                traceMode === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-ink-faint">
          {trace && selectedNodeId
            ? `${trace.upstreamCount} upstream · ${trace.downstreamCount} downstream steps in view`
            : 'Select a step to highlight every path into and out of it.'}
        </span>
        <div className="ml-auto inline-flex flex-wrap items-center gap-1.5">
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={visibleGraph.nodes.length === 0 || showLineageGuard} title={visibleGraph.nodes.length === 0 ? 'Available once steps are loaded' : showLineageGuard ? 'Available once the view is narrowed to draw' : undefined} aria-label="Zoom out" onClick={handleZoomOut}>Zoom out</button>
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={visibleGraph.nodes.length === 0 || showLineageGuard} title={visibleGraph.nodes.length === 0 ? 'Available once steps are loaded' : showLineageGuard ? 'Available once the view is narrowed to draw' : undefined} aria-label="Zoom in" onClick={handleZoomIn}>Zoom in</button>
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={visibleGraph.nodes.length === 0 || showLineageGuard} title={visibleGraph.nodes.length === 0 ? 'Available once steps are loaded' : showLineageGuard ? 'Available once the view is narrowed to draw' : undefined} aria-label="Fit diagram" onClick={handleFit}>Fit</button>
          <MoreOptionsButton open={moreOptions} onToggle={() => setMoreOptions((open) => !open)} controls="lineage-more-options" hint="Step types, layout, grid and minimap" />
          <button
            type="button"
            className="btn-secondary px-2.5 text-xs"
            aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
            onClick={() => void handleFullscreen()}
          >
            {isFullscreen ? 'Exit full screen' : 'Full screen'}
          </button>
        </div>
      </div>

      <div id="lineage-more-options" hidden={!moreOptions} className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2">
        <span className="label-xs">Step types</span>
        <div className="inline-flex flex-wrap items-center gap-1.5" role="group" aria-label="Show or hide step types">
          {ALL_LINEAGE_NODE_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`btn-quiet px-2.5 text-xs ${effectiveKinds.includes(kind) ? 'text-brand' : ''}`}
              aria-pressed={effectiveKinds.includes(kind)}
              onClick={() => toggleKind(kind)}
            >
              {kindLabels[kind]}
            </button>
          ))}
        </div>
        <div className="ml-auto inline-flex flex-wrap items-center gap-1.5">
          <label className="flex items-center gap-2 text-xs text-ink-soft">
            <span>Arrange</span>
            <select
              aria-label="Auto-layout direction"
              className="input h-9 w-auto py-0 text-xs"
              onChange={(event) => handleDirection(event.target.value as LineageLayoutDirection)}
              value={direction}
            >
              <option value="LR">Left to right</option>
              <option value="TB">Top to bottom</option>
            </select>
          </label>
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={visibleGraph.nodes.length === 0 || showLineageGuard} title={visibleGraph.nodes.length === 0 ? 'Available once steps are loaded' : showLineageGuard ? 'Available once the view is narrowed to draw' : undefined} onClick={() => handleDirection(direction)}>Auto layout</button>
          <button type="button" className="btn-quiet px-2.5 text-xs" onClick={handleReset}>Reset view</button>
          <button type="button" className="btn-quiet px-2.5 text-xs" aria-pressed={grid} onClick={toggleGrid}>Grid {grid ? 'on' : 'off'}</button>
          <button type="button" className="btn-quiet px-2.5 text-xs" aria-pressed={minimap} onClick={toggleMinimap}>Minimap {minimap ? 'on' : 'off'}</button>
        </div>
      </div>
      </Panel>

      <p className={`graph-status-line mb-2 min-h-[1.34em] text-xs text-ink-soft${search ? '' : ' invisible'}${controlsCollapsed ? ' hidden' : ''}`} role="status">
        {searchStatusText}
      </p>
      {/* In full screen the visible line collapses (display:none), which can
          swallow the live-region announcement; mirror it for screen readers. */}
      {isFullscreen && searchStatusText ? <p className="sr-only" role="status">{searchStatusText}</p> : null}
      {/* Reserved single line in every state: the summary appears when auto
          mode hides kinds above the soft limit and disappears on the first
          manual kind toggle (switch to custom mode). Mounting it on demand
          shifted the canvas by its full height (measured 44px in the guard
          state); truncating the text (full text in the title) keeps the
          row one line at any width. */}
      <div className={`graph-status-line mb-2 flex min-h-[1.34em] items-center gap-1.5 text-xs text-ink-soft${hiddenKinds.length > 0 ? '' : ' invisible'}${controlsCollapsed ? ' hidden' : ''}`}>
        <p role="status" title={hiddenKinds.length > 0 ? `${hiddenKindsSummary} Exports always contain the full graph.` : undefined} className="min-w-0 flex-1 truncate">
          {hiddenKinds.length > 0 ? hiddenKindsSummary : null}
        </p>
        {hiddenKinds.length > 0 ? (
          <>
            <button type="button" className="shrink-0 font-medium text-brand underline underline-offset-2" onClick={showAllKinds}>
              Show them
            </button>
            <span className="hidden shrink-0 sm:inline">. Exports always contain the full graph.</span>
          </>
        ) : null}
      </div>
      <section aria-label="Data lineage canvas" className="panel lineage-canvas-shell relative overflow-hidden">
        <div className="lineage-stage">
          {visibleGraph.nodes.length === 0 ? (
            <div className="grid h-full place-items-center px-6 py-8">
              {inventory.progress?.state === 'running' ? (
                <EmptyState
                  title="Lineage is still loading"
                  description="Steps will appear here as metadata batches arrive."
                  icon="route"
                />
              ) : fullGraph.nodes.length === 0 ? (
                <EmptyState
                  title="No lineage steps in this snapshot"
                  description="This inventory contains no objects to trace yet."
                  icon="route"
                />
              ) : isNamePatternActive(nameFilter) && patternBaseGraph.nodes.length > 0 ? (
                <EmptyState
                  title={`No API names match “${nameFilter.value.trim()}”`}
                  description={`${describeNamePatternFilter(nameFilter)} in this view. Try a different pattern, or clear it to return to all ${patternBaseGraph.nodes.length} steps.`}
                  icon="route"
                  action={(
                    <span className="flex flex-wrap justify-center gap-2">
                      <Button variant="secondary" onClick={() => setNameFilter({ ...nameFilter, value: '' })}>
                        Clear name filter
                      </Button>
                      <Button variant="secondary" onClick={handleReset}>Reset view</Button>
                    </span>
                  )}
                />
              ) : connectedOnly && patternNarrowedGraph.nodes.length > 0 ? (
                <EmptyState
                  title="No connected steps"
                  description="Every step matching these filters is unconnected. Turn off Connected only to see them."
                  icon="route"
                  action={(
                    <span className="flex flex-wrap justify-center gap-2">
                      <Button variant="secondary" onClick={() => setConnectedOnly(false)}>
                        Show all steps
                      </Button>
                      <Button variant="secondary" onClick={handleReset}>Reset view</Button>
                    </span>
                  )}
                />
              ) : (
                <EmptyState
                  title="No lineage steps match these filters"
                  description="Reset the view to show every object in the current snapshot."
                  icon="route"
                  action={<Button variant="secondary" onClick={handleReset}>Reset view</Button>}
                />
              )}
            </div>
          ) : showLineageGuard ? (
            <div className="flex h-full items-center justify-center px-6 text-center">
              <div className="w-full max-w-xl space-y-4">
                <p className="text-sm font-medium text-ink">
                  {visibleGraph.nodes.length} steps is too many to draw at once. Narrow the view by
                  choosing a Data Space, step types, or an API name pattern.
                </p>
                {lineageSpaceOptions.length > 0 ? (
                  <div className="mx-auto w-full max-w-md text-left">
                    <label htmlFor="lineage-guard-data-space" className="label-xs mb-1.5 block">Data Space</label>
                    <select
                      id="lineage-guard-data-space"
                      aria-label="Data Space"
                      className="input h-9 w-full py-0 text-xs"
                      onChange={(event) => handleDataSpace(event.target.value)}
                      value={activeDataSpace ?? ''}
                    >
                      <option value="">All data spaces</option>
                      {lineageSpaceOptions.map((space) => <option key={space} value={space}>{spaceOptionLabel(space)}</option>)}
                    </select>
                  </div>
                ) : null}
                <NamePatternFilterControl
                  layout="stacked"
                  idPrefix="lineage-guard"
                  filter={nameFilter}
                  onChange={handleNameFilterChange}
                  matchCount={patternMatchCount}
                  totalCount={patternBaseGraph.nodes.length}
                  suggestions={namePrefixSuggestions}
                  onEnter={fitDrawnView}
                  belowStatus={pathsToggle}
                />
                <div className="flex justify-center">
                  <ConnectedOnlyToggle
                    id="lineage-guard-connected-only"
                    checked={connectedOnly}
                    onChange={handleConnectedOnlyChange}
                  />
                </div>
                <p className="text-xs text-ink-faint">
                  Step-type toggles above the canvas also narrow the view.
                </p>
                <div>
                  <button
                    type="button"
                    className="btn-secondary px-3 py-1.5 text-xs"
                    onClick={() => setDrawAllAnyway(true)}
                  >
                    Draw all {visibleGraph.nodes.length} anyway
                  </button>
                  <p className="mt-1 text-xs text-ink-faint">This may be slow.</p>
                </div>
              </div>
            </div>
          ) : (
            <ReactFlow
              nodes={displayNodes}
              edges={displayEdges}
              onNodesChange={handleNodesChange}
              onEdgesChange={onEdgesChange}
              nodeTypes={nodeTypes}
              defaultViewport={lastViewportRef.current}
              fitView={!lastViewportRef.current}
              fitViewOptions={{ padding: 0.16, maxZoom: 1 }}
              minZoom={0.12}
              maxZoom={2.25}
              nodesConnectable={false}
              nodesDraggable
              nodesFocusable
              edgesFocusable
              elementsSelectable
              selectNodesOnDrag={false}
              snapToGrid
              snapGrid={[8, 8]}
              zoomOnDoubleClick={false}
              deleteKeyCode={null}
              multiSelectionKeyCode={null}
              proOptions={{ hideAttribution: false }}
              ariaLabelConfig={ariaLabelConfig}
              onNodeClick={handleNodeClick}
              onEdgeClick={handleEdgeClick}
              onPaneClick={handlePaneClick}
              onSelectionChange={handleSelectionChange}
              onNodeDragStop={handleNodeDragStop}
              onMoveEnd={handleMoveEnd}
            >
              {grid ? (
                <Background variant={BackgroundVariant.Dots} gap={20} size={1.4} color="var(--color-line-strong)" />
              ) : null}
              {minimap ? (
                <MiniMap
                  pannable
                  zoomable
                  className="lineage-minimap"
                  nodeColor={lineageMinimapNodeColor}
                  nodeStrokeColor="var(--color-surface)"
                  nodeStrokeWidth={2}
                  nodeBorderRadius={2}
                  maskColor="var(--color-minimap-mask)"
                  maskStrokeColor="var(--color-line-strong)"
                  maskStrokeWidth={2}
                  onNodeClick={handleMinimapNodeClick}
                />
              ) : null}
              <FlowPanel position="bottom-left" className="lineage-legend">
                <span className="lineage-legend-line" aria-hidden="true" />
                <span>Named in metadata</span>
                <span className="lineage-legend-line lineage-legend-dashed" aria-hidden="true" />
                <span>Derived</span>
                <span className="lineage-legend-line lineage-legend-dotted" aria-hidden="true" />
                <span>Missing</span>
              </FlowPanel>
              {isFullscreen ? (
                <FlowPanel position="top-right" className="m-3">
                  <button
                    type="button"
                    className="btn-secondary px-2.5 text-xs"
                    aria-expanded={!controlsCollapsed}
                    aria-label={controlsCollapsed ? 'Show controls' : 'Hide controls'}
                    onClick={() => setControlsCollapsed((current) => !current)}
                  >
                    {controlsCollapsed ? 'Show controls' : 'Hide controls'}
                  </button>
                </FlowPanel>
              ) : null}
            </ReactFlow>
          )}
        </div>
      </section>
      </div>

      <div className="mt-5 grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
        <Panel className="min-w-0 overflow-hidden">
          <SectionHeading
            title="Flow links"
            description="Every link is derived from a metadata reference in this snapshot. Select one to inspect its detail."
          />
          <PaginatedList
            items={edges}
            pageSize={25}
            getKey={(edge) => edge.id}
            container={(children) => (
              <div className="max-h-80 space-y-2 overflow-y-auto pr-1">{children}</div>
            )}
            emptyMessage="No links match this filter."
            render={(edge) => (
              <button
                type="button"
                onClick={() => focusEdge(edge.id)}
                className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors ${
                  selectedEdgeId === edge.id ? 'border-brand bg-brand-soft' : 'border-line-strong bg-surface-alt hover:border-brand'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={confidenceTone(edge.data?.confidence ?? 'source')} dot>
                    {confidenceLabels[edge.data?.confidence ?? 'source']}
                  </Badge>
                  <span className="text-xs text-ink-faint">{edge.data?.kind?.replace(/-/g, ' ')}</span>
                  {edge.data?.fieldCount ? <span className="text-xs tabular-nums text-ink-faint">{edge.data.fieldCount} fields</span> : null}
                </div>
                <p className="mono mt-1.5 truncate text-xs text-ink">
                  {edge.source} <span className="text-ink-faint">→</span> {edge.target}
                </p>
                <p className="mt-0.5 text-xs text-ink-soft">Link: {edge.data?.label}</p>
              </button>
            )}
          />
        </Panel>

        <div className="min-w-0 space-y-4">
          <Panel>
            <SectionHeading
              title="Step detail"
              description={selectedGraphNode || selectedGraphEdge
                ? 'Provenance and path context for the selected step or link.'
                : 'Select a step or link in the canvas to inspect it.'}
            />
            {selectedGraphNode ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={kindTone(selectedGraphNode.kind)} dot>{kindLabels[selectedGraphNode.kind]}</Badge>
                  {selectedGraphNode.status ? <Badge tone="neutral">{selectedGraphNode.status}</Badge> : null}
                  {selectedGraphNode.unresolved ? <Badge tone="danger">Not in snapshot</Badge> : null}
                </div>
                <div>
                  <p className="text-sm font-semibold text-ink">{selectedGraphNode.label}</p>
                  <p className="mono mt-0.5 break-all text-xs text-ink-faint">{selectedGraphNode.apiName}</p>
                  <p className="mt-2 text-xs text-ink-soft">
                    <span className="tabular-nums">{selectedGraphNode.degree}</span> direct link{selectedGraphNode.degree === 1 ? '' : 's'}
                    {selectedGraphNode.dataSpace ? ` · ${selectedGraphNode.dataSpace}` : ''}
                  </p>
                </div>
                {selectedNodeFlow ? (
                  <p className="text-xs text-ink-soft">{selectedNodeFlow.data.subtitle}</p>
                ) : null}
                {selectedGraphNode.provenance ? (
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border border-line bg-surface-alt px-3 py-2 text-xs">
                    <dt className="text-ink-faint">Endpoint</dt>
                    <dd className="mono break-all text-ink">{selectedGraphNode.provenance.sourceEndpoint}</dd>
                    <dt className="text-ink-faint">Retrieved</dt>
                    <dd className="text-ink-soft">{selectedGraphNode.provenance.retrievedAt}</dd>
                    <dt className="text-ink-faint">Confidence</dt>
                    <dd className="text-ink-soft">{selectedGraphNode.provenance.confidence}</dd>
                  </dl>
                ) : (
                  <p className="text-xs text-ink-faint">Source systems are named by stream metadata, not a separate endpoint.</p>
                )}
                {trace ? (
                  <p className="rounded-lg border border-line px-3 py-2 text-xs text-ink-soft" role="status">
                    <span className="tabular-nums">{trace.upstreamCount}</span> upstream and <span className="tabular-nums">{trace.downstreamCount}</span> downstream steps highlighted in the visible graph.
                  </p>
                ) : null}
                {selectedPage ? (
                  <a
                    href={selectedFocus ? focusHref(selectedPage, selectedFocus) : pageHref(selectedPage)}
                    onClick={(event) => {
                      if (!selectedFocus || !onFocusObject) {
                        navigateFromLink(event, selectedPage, onNavigate);
                        return;
                      }
                      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      onFocusObject(selectedFocus);
                    }}
                    className="text-xs font-semibold text-brand underline underline-offset-2"
                  >
                    Open in {PAGE_TITLES[selectedPage]} →
                  </a>
                ) : null}
                {selectedGraphNode.kind === 'transform' ? (
                  <p className="text-xs text-ink-soft">
                    This view shows the transform as one step. The <strong>How it works</strong> tab in the Data Transform Explorer lists each filter, join, and formula in plain language, and Field Trace follows single fields through it.
                  </p>
                ) : null}
              </div>
            ) : selectedGraphEdge ? (
              <div className="space-y-3">
                <Badge tone={confidenceTone(selectedGraphEdge.confidence)} dot>
                  {confidenceLabels[selectedGraphEdge.confidence]}
                </Badge>
                <div>
                  <p className="text-sm font-semibold text-ink">{selectedGraphEdge.label}</p>
                  <p className="mono mt-0.5 break-all text-xs text-ink-faint">
                    {selectedGraphEdge.source} → {selectedGraphEdge.target}
                  </p>
                </div>
                <p className="text-xs text-ink-soft">{selectedGraphEdge.detail}</p>
                {selectedGraphEdge.relationshipCertainty ? (
                  <p className="text-xs text-ink-soft">
                    Source certainty: <span className="font-semibold">{selectedGraphEdge.relationshipCertainty}</span>
                  </p>
                ) : null}
                {selectedGraphEdge.kind === 'relationship' && selectedGraphEdge.cardinality ? (
                  <p className="text-xs text-ink-soft">
                    Cardinality:{' '}
                    <span className="font-semibold">
                      {selectedGraphEdge.cardinality.canonical
                        ? selectedGraphEdge.cardinality.canonical
                        : cardinalityLabel(selectedGraphEdge.cardinality)}
                    </span>
                  </p>
                ) : null}
                {selectedGraphEdge.relationshipStatus ? (
                  <p className="text-xs text-ink-soft">
                    Source status: <span className="font-semibold">{selectedGraphEdge.relationshipStatus}</span>
                  </p>
                ) : null}
                {selectedGraphEdge.fieldLinks.length > 0 ? (
                  <div className="rounded-lg border border-line">
                    <DataTable
                      columns={[
                        { key: 'source', header: 'Source field', render: (field) => <span className="mono text-ink">{field.sourceField}</span> },
                        { key: 'target', header: 'Target field', render: (field) => <span className="mono text-ink">{field.targetField}</span> },
                        { key: 'transform', header: 'Transform', render: (field) => <span className="text-xs text-ink-soft">{field.transformation ?? '—'}</span> },
                      ]}
                      rows={selectedGraphEdge.fieldLinks}
                      getRowKey={(field) => `${field.sourceField}:${field.targetField}`}
                      ariaLabel={`Field mappings for ${selectedGraphEdge.label}`}
                      pageSize={50}
                    />
                  </div>
                ) : null}
                {selectedGraphEdge.provenance ? (
                  <p className="text-xs text-ink-faint">
                    {selectedGraphEdge.provenance.sourceEndpoint} · {selectedGraphEdge.provenance.retrievedAt}
                  </p>
                ) : null}
                {selectedPage && selectedFocus ? (
                  <a
                    href={focusHref(selectedPage, selectedFocus)}
                    onClick={(event) => {
                      if (!onFocusObject) {
                        navigateFromLink(event, selectedPage, onNavigate);
                        return;
                      }
                      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      onFocusObject(selectedFocus);
                    }}
                    className="text-xs font-semibold text-brand underline underline-offset-2"
                  >
                    Open in {PAGE_TITLES[selectedPage]} →
                  </a>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-ink-soft">
                Click a step, tab to it and press Enter, or use the search above. Turn on Trace to highlight complete paths.
              </p>
            )}
          </Panel>

          <Panel>
            <SectionHeading
              title="Integrity gaps"
              description="Missing references and unconnected objects are shown here instead of being silently dropped."
            />
            <PaginatedList
              items={gaps}
              pageSize={20}
              getKey={(gap) => gap.id}
              container={(children) => <div className="space-y-2">{children}</div>}
              emptyMessage="No unresolved references or unconnected objects in the visible graph."
              render={(gap) => (
                <button
                  type="button"
                  onClick={() => {
                    if (gap.focusNodeId) focusNode(gap.focusNodeId);
                  }}
                  className="w-full rounded-lg border border-line-strong bg-surface-alt px-3 py-2 text-left transition-colors hover:border-brand"
                >
                  <div className="flex items-center gap-2">
                    <Badge tone={gap.severity === 'warning' ? 'danger' : 'neutral'} dot>{gap.severity}</Badge>
                    <span className="min-w-0 break-all text-xs font-medium text-ink">{gap.label}</span>
                  </div>
                  <p className="mt-1 break-all text-xs text-ink-soft">{gap.detail}</p>
                </button>
              )}
            />
          </Panel>
        </div>
      </div>

      <p className="mt-3 text-xs text-ink-faint">
        Graph powered by React Flow. Layout, filters, and viewport preferences are stored only in this browser.
      </p>
    </>
  );
}

export function DataLineageExplorer({
  context,
  onNavigate,
  focusObject,
  onFocusHandled,
  onFocusObject,
}: {
  context: WorkspaceContext | null;
  onNavigate: (page: Page) => void;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
}) {
  const query = useInventory(context);
  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => (
        <ReactFlowProvider>
          <DataLineageExplorerView
            context={context}
            inventory={inventory}
            freshness={freshness}
            onNavigate={onNavigate}
            focusObject={focusObject}
            onFocusHandled={onFocusHandled}
            onFocusObject={onFocusObject}
          />
        </ReactFlowProvider>
      )}
    </InventoryBoundary>
  );
}
