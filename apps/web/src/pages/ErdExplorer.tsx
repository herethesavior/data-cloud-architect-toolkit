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
  downloadTextFile,
  exportErdMermaid,
  exportErdSvg,
  exportInventoryJson,
  exportInventoryMarkdown,
} from '@dcat/exporters';
import type { ErdCertaintyFilter, ErdLayoutDirection } from '@dcat/exporters';
import { navigateFromLink } from '../components/AppShell.tsx';
import { EmptyState } from '../components/DataStates.tsx';
import { ErdObjectNodeComponent } from '../components/erd/ErdObjectNode.tsx';
import { ExportMenu } from '../components/ExportMenu.tsx';
import { MoreOptionsButton } from '../components/MoreOptionsButton.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, DataTable, PaginatedList, Panel, SectionHeading } from '../components/ui/index.ts';
import {
  familiesForFocusKind,
  focusFamilyPending,
  focusHref,
  focusNotFoundMessage,
  sameFocusKey,
} from '../lib/focusLink.ts';
import type { FocusObject } from '../lib/objectDetail.ts';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import {
  applyErdPositions,
  buildErdGraph,
  erdDisplayEdges,
  erdDisplayNodes,
  erdConnectedApiNames,
  countErdCardinalities,
  erdMinimapNodeColor,
  exceedsErdSoftLimit,
  filterErdEdges,
  getErdPositions,
  nodeMatchesSearch,
  perspectiveCardinality,
  relatedNodeIds,
  erdTraceHighlight,
} from '../lib/erdGraph.ts';
import type {
  ErdCardinalityFilter,
  ErdGraph,
  ErdObjectNode,
  ErdObjectType,
  ErdRelationshipEdge,
  ErdSortMode,
  ErdTraceMode,
} from '../lib/erdGraph.ts';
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
import { clearErdViewState, loadErdViewState, saveErdViewState } from '../lib/erdPreferences.ts';
import type { ErdViewState } from '../lib/erdPreferences.ts';
import { mergeSavedPositions } from '../lib/preferences.ts';
import { canonicalDataSpace, dataSpaceOptions, useDataSpacePreference } from '../lib/dataSpaceFilter.ts';
import { isFamilyLoading } from '../lib/inventoryDisplay.ts';
import { sameName } from '../lib/inventory.ts';
import { getThemePalette } from '../lib/theme.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext } from '../lib/workspace.ts';
import { cardinalityWords, normalizeCardinality } from '@dcat/core';
import type { InventorySnapshot } from '@dcat/core';

const filters: { value: ErdCertaintyFilter; label: string }[] = [
  { value: 'all', label: 'All edges' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'inferred', label: 'Inferred' },
];

const objectTypeOptions: { value: ErdObjectType; label: string }[] = [
  { value: 'dmo', label: 'DMO only' },
  { value: 'dlo', label: 'DLO only' },
  { value: 'both', label: 'DLO + DMO' },
];

const traceOptions: { value: ErdTraceMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'full', label: 'Full path' },
  { value: 'upstream', label: 'Upstream' },
  { value: 'downstream', label: 'Downstream' },
];

const cardinalityFilters: { value: ErdCardinalityFilter; label: string }[] = [
  { value: 'all', label: 'All cardinalities' },
  { value: '1:1', label: '1:1' },
  { value: '1:N', label: '1:N' },
  { value: 'N:1', label: 'N:1' },
  { value: 'M:N', label: 'M:N' },
  { value: 'none', label: 'Not provided' },
];

const formatLabels = { svg: 'SVG', mermaid: 'Mermaid', json: 'JSON', markdown: 'Markdown' } as const;
type ExportFormat = keyof typeof formatLabels;

const nodeTypes: NodeTypes = { erdObject: ErdObjectNodeComponent };

/** Placeholder graph while the large-graph guard is showing: no layout has run. */
const EMPTY_ERD_GRAPH: ErdGraph = { nodes: [], edges: [], skippedFlowReferences: 0, ambiguousFlowReferences: 0 };

/** Cheap object count for a selector mode — lengths only, no graph build. */
function erdObjectCount(inventory: InventorySnapshot, objectType: ErdObjectType): number {
  return (objectType !== 'dmo' ? inventory.dlos.length : 0)
    + (objectType !== 'dlo' ? inventory.dmos.length : 0);
}

const ariaLabelConfig: Partial<AriaLabelConfig> = {
  'node.a11yDescription.default': 'Press Enter to inspect this object and its relationships.',
  'edge.a11yDescription.default': 'Press Enter to inspect this relationship.',
  'controls.ariaLabel': 'Diagram viewport controls',
  'minimap.ariaLabel': 'Diagram overview',
};

function badgeTone(certainty: 'confirmed' | 'inferred' | 'unknown') {
  return certainty === 'confirmed' ? 'success' : certainty === 'inferred' ? 'warning' : 'neutral';
}

interface ErdViewProps {
  context: WorkspaceContext | null;
  inventory: InventorySnapshot;
  freshness: ReactNode;
  onNavigate: (page: Page) => void;
  focusObject?: FocusObject | null;
  onFocusHandled?: () => void;
  onFocusObject?: (target: FocusObject) => void;
}

function ErdExplorerView({
  context,
  inventory,
  freshness,
  onNavigate,
  focusObject,
  onFocusHandled,
  onFocusObject,
}: ErdViewProps) {
  const contextId = context?.contextId ?? 'none';
  const [initial] = useState(() => loadErdViewState(contextId));
  const [filter, setFilter] = useState<ErdCertaintyFilter>(initial.filter);
  const [cardinalityFilter, setCardinalityFilter] = useState<ErdCardinalityFilter>(initial.cardinality);
  const [objectType, setObjectType] = useState<ErdObjectType>(initial.objectType);
  const [traceMode, setTraceMode] = useState<ErdTraceMode>(initial.traceMode);
  const [draggingNode, setDraggingNode] = useState(false);
  const [controlsCollapsed, setControlsCollapsed] = useState(false);
  // The second toolbar row (layout, sorting, grid, minimap) stays out of the way until it is wanted.
  const [moreOptions, setMoreOptions] = useState(false);
  const [drawAllAnyway, setDrawAllAnyway] = useState(false);
  // The Data Space choice is the shared per-workspace preference, with a
  // visible toolbar select below; unlike the name pattern it persists, so
  // the space picked in any explorer narrows this graph on arrival too.
  const [storedDataSpace, setStoredDataSpace] = useDataSpacePreference(context);
  const setGuardDataSpace = (next: string) => setStoredDataSpace(next === 'all' ? null : next);
  // Session-only by design (like the Find search): a persisted pattern
  // could make a later visit look like an empty org.
  const [nameFilter, setNameFilter] = useState<NamePatternFilter>(DEFAULT_NAME_PATTERN_FILTER);
  const [connectedOnly, setConnectedOnly] = useState(false);
  const [direction, setDirection] = useState<ErdLayoutDirection>(initial.direction);
  const [sortMode, setSortMode] = useState<ErdSortMode>(initial.sortMode);
  const [grid, setGrid] = useState(initial.grid);
  const [minimap, setMinimap] = useState(initial.minimap);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const layoutKeyRef = useRef<string | null>(null);
  const flow = useReactFlow<ErdObjectNode, ErdRelationshipEdge>();
  const [initialGraph] = useState(() => (exceedsErdSoftLimit(erdObjectCount(inventory, initial.objectType))
    ? EMPTY_ERD_GRAPH
    : buildErdGraph(inventory, {
      direction: initial.direction,
      sortMode: initial.sortMode,
      objectType: initial.objectType,
    })));

  const [nodes, setNodes, onNodesChange] = useNodesState(
    applyErdPositions(initialGraph.nodes, initial.positions),
  );
  const [edges, setEdges, onEdgesChange] = useEdgesState(
    filterErdEdges(
      initialGraph.edges,
      initial.objectType === 'dlo' ? 'all' : initial.filter,
      initial.objectType === 'dlo' ? 'all' : initial.cardinality,
    ),
  );

  // Options span the org's Data Spaces plus the spaces on the objects of
  // the current type, so the shared choice is always selectable here.
  const guardSpaces = useMemo(() => dataSpaceOptions(
    inventory,
    [...(objectType === 'dmo' ? [] : inventory.dlos), ...(objectType === 'dlo' ? [] : inventory.dmos)]
      .map((object) => object.dataSpace),
  ), [inventory, objectType]);
  const guardDataSpace = canonicalDataSpace(guardSpaces, storedDataSpace) ?? 'all';

  // Narrowing happens on raw inventory objects BEFORE any dagre layout.
  // The large-org guard previously only avoided mounting ReactFlow — the
  // layout itself ran on the full graph first, which costs hundreds of ms
  // per progressive snapshot at scale and can overflow dagre's recursive
  // rank walk entirely on deep graphs. Now the guard decision is made from
  // cheap counts/filters, and buildErdGraph only ever sees the subset that
  // will actually be drawn (or the full set after an explicit draw-all).
  // The first graph seeds React Flow state, but progressive snapshots keep
  // arriving after mount, so the narrowed inventory always tracks the
  // current snapshot.
  const narrowed = useMemo(() => {
    const typeDlos = objectType === 'dmo' ? [] : inventory.dlos;
    const typeDmos = objectType === 'dlo' ? [] : inventory.dmos;
    const typeCount = typeDlos.length + typeDmos.length;
    const overLimit = exceedsErdSoftLimit(typeCount) && !drawAllAnyway;
    let dlos = typeDlos;
    let dmos = typeDmos;
    // A chosen guard Data Space applies whenever it is selected — not only
    // while the guard is active — so "draw all anyway" draws exactly the
    // labelled subset (space ∩ pattern) and the summary line can explain it.
    // Objects with no Data Space stay visible (the Lineage filter rule).
    if (guardDataSpace !== 'all') {
      const wanted = guardDataSpace.trim().toLowerCase();
      const inSpace = (object: { dataSpace?: string | null }) =>
        !object.dataSpace || object.dataSpace.trim().toLowerCase() === wanted;
      dlos = dlos.filter(inSpace);
      dmos = dmos.filter(inSpace);
    }
    const afterSpaceCount = dlos.length + dmos.length;
    const suggestions = suggestNamePrefixes(
      [...dlos, ...dmos].map((object) => object.apiName),
    );
    // The name pattern narrows at any graph size (isolating one naming
    // family); below the guard limit it is a filter, above it, it is also
    // the way back under the draw limit.
    if (isNamePatternActive(nameFilter)) {
      dlos = dlos.filter((object) => matchesNamePattern(object.apiName, nameFilter));
      dmos = dmos.filter((object) => matchesNamePattern(object.apiName, nameFilter));
    }
    const afterPatternCount = dlos.length + dmos.length;
    let afterConnectedCount = afterPatternCount;
    if (connectedOnly) {
      // View-relative (like Lineage): connected within the space+pattern
      // subset being drawn, not merely somewhere in the org.
      const subsetNames = new Set([...dlos, ...dmos].map((object) => object.apiName.toLowerCase()));
      const connectedNames = erdConnectedApiNames(inventory, subsetNames);
      dlos = dlos.filter((object) => connectedNames.has(object.apiName.toLowerCase()));
      dmos = dmos.filter((object) => connectedNames.has(object.apiName.toLowerCase()));
      afterConnectedCount = dlos.length + dmos.length;
    }
    // The guard panel suggests searching to narrow the view; while guarded,
    // a search must actually narrow the drawn subset to its matches instead
    // of merely dimming a canvas that never mounts.
    if (overLimit && search.trim()) {
      const needle = search.trim().toLowerCase();
      const matchesSearch = (object: (typeof inventory.dlos)[number]) =>
        [object.label ?? '', object.apiName, ...object.fields.flatMap((field) => [field.label ?? '', field.apiName])]
          .some((value) => value.toLowerCase().includes(needle));
      dlos = dlos.filter(matchesSearch);
      dmos = dmos.filter(matchesSearch);
    }
    const narrowedCount = dlos.length + dmos.length;
    return {
      inventory: { ...inventory, dlos, dmos },
      typeCount,
      afterSpaceCount,
      afterPatternCount,
      afterConnectedCount,
      narrowedCount,
      suggestions,
      guardSkipped: overLimit && exceedsErdSoftLimit(narrowedCount),
    };
  }, [inventory, objectType, guardDataSpace, nameFilter, connectedOnly, search, drawAllAnyway]);

  const graph = useMemo(
    () => (narrowed.guardSkipped
      ? EMPTY_ERD_GRAPH
      : buildErdGraph(narrowed.inventory, { direction, sortMode, objectType })),
    [narrowed, direction, sortMode, objectType],
  );

  const guardActive = !drawAllAnyway && exceedsErdSoftLimit(narrowed.typeCount);
  const namePatternMatchCount = narrowed.afterPatternCount;
  const namePrefixSuggestions = narrowed.suggestions;
  const filteredGraph = graph;
  const showGuardPanel = narrowed.guardSkipped;
  const canvasMounted = !showGuardPanel && filteredGraph.nodes.length > 0;
  // Empty-canvas reasons must not be conflated: a guard search miss and a
  // still-loading family are not an org with no objects.
  const erdSearchMiss = guardActive && search.trim() !== '' && narrowed.typeCount > 0
    && narrowed.narrowedCount === 0;
  const erdNamePatternMiss = isNamePatternActive(nameFilter) && narrowed.afterPatternCount === 0
    && narrowed.typeCount > 0;
  const erdConnectedMiss = connectedOnly && narrowed.afterPatternCount > 0
    && narrowed.narrowedCount === 0 && narrowed.typeCount > 0;
  // Per-space counts for the guard select: what selecting a space draws,
  // which includes objects with no Data Space (they always stay visible).
  const guardSpaceCounts = useMemo(() => {
    let spaceless = 0;
    const perSpace = new Map<string, number>();
    for (const object of [...(objectType === 'dmo' ? [] : inventory.dlos), ...(objectType === 'dlo' ? [] : inventory.dmos)]) {
      if (!object.dataSpace) spaceless += 1;
      else {
        const canonical = canonicalDataSpace(guardSpaces, object.dataSpace) ?? object.dataSpace;
        perSpace.set(canonical, (perSpace.get(canonical) ?? 0) + 1);
      }
    }
    return { spaceless, perSpace };
  }, [inventory, objectType, guardSpaces]);

  // Fit-after-narrow: narrowing changes the drawn subset's coordinates, so
  // a viewport framed for the full graph can leave the subset tiny or
  // off-screen. Discrete changes (clear, toggles, Enter, guard lifting)
  // reframe; typing a pattern does not, so the viewport never jumps
  // mid-keystroke.
  const fitDrawnView = useCallback(() => {
    if (showGuardPanel) return;
    requestAnimationFrame(() => void flow.fitView({ padding: 0.16, maxZoom: 1, duration: 250 }));
  }, [flow, showGuardPanel]);
  const prevShowGuardPanelRef = useRef(showGuardPanel);
  useEffect(() => {
    const wasShowing = prevShowGuardPanelRef.current;
    prevShowGuardPanelRef.current = showGuardPanel;
    if (wasShowing && !showGuardPanel) {
      fitDrawnView();
      // Typing in the guard's pattern field unmounts it as the guard lifts,
      // dropping focus to <body>; move it to the toolbar field instead.
      if (document.activeElement === document.body) {
        document.getElementById('erd-toolbar-name-pattern')?.focus({ preventScroll: true });
      }
    }
  }, [showGuardPanel, fitDrawnView]);
  const handleNameFilterChange = (next: NamePatternFilter) => {
    const wasActive = isNamePatternActive(nameFilter);
    setNameFilter(next);
    if (wasActive && !isNamePatternActive(next)) fitDrawnView();
  };
  const handleConnectedOnlyChange = (next: boolean) => {
    setConnectedOnly(next);
    fitDrawnView();
  };
  const erdLoading = objectType === 'dlo'
    ? isFamilyLoading(inventory, 'dlos')
    : objectType === 'dmo'
      ? isFamilyLoading(inventory, 'dmos')
      : isFamilyLoading(inventory, 'dlos') || isFamilyLoading(inventory, 'dmos');

  // A selection filtered out of the graph must not resurrect its detail
  // panel when the filter is removed again.
  useEffect(() => {
    if (selectedNodeId && inventory.progress?.state !== 'running'
      && !filteredGraph.nodes.some((node) => node.id === selectedNodeId)) {
      setSelectedNodeId(null);
    }
  }, [selectedNodeId, filteredGraph, inventory.progress?.state]);

  const preferencesRef = useRef({ filter, cardinality: cardinalityFilter, objectType, traceMode, direction, sortMode, grid, minimap });
  preferencesRef.current = { filter, cardinality: cardinalityFilter, objectType, traceMode, direction, sortMode, grid, minimap };
  const savedPositionsRef = useRef(initial.positions);

  useEffect(() => {
    // The key includes the layout ranker tier: crossing the soft limit
    // changes the dagre ranker, so positions from the other tier's
    // coordinate system must not be preserved for existing nodes. The
    // object type belongs in the key for the same reason: switching
    // DMO/DLO modes mixes two dagre layouts (kept positions for existing
    // nodes, fresh positions for new ones) and the nodes overlap.
    const layoutKey = `${objectType}:${direction}:${sortMode}:${exceedsErdSoftLimit(filteredGraph.nodes.length)}`;
    const reapplyLayout = layoutKeyRef.current !== null && layoutKeyRef.current !== layoutKey;
    layoutKeyRef.current = layoutKey;

    setNodes((current) => {
      const byId = new Map(current.map((node) => [node.id, node]));
      return filteredGraph.nodes.map((node) => {
        const existing = byId.get(node.id);
        return {
          ...node,
          position: reapplyLayout || !existing ? node.position : existing.position,
          selected: existing?.selected ?? false,
        };
      });
    });
    // In DLO-only mode every edge is flow: certainty/cardinality filters do not apply.
    setEdges(filterErdEdges(
      filteredGraph.edges,
      objectType === 'dlo' ? 'all' : filter,
      objectType === 'dlo' ? 'all' : cardinalityFilter,
    ));
  }, [filteredGraph, filter, cardinalityFilter, direction, sortMode, setNodes, setEdges]);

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

  const persist = useCallback((overrides: Partial<ErdViewState> = {}) => {
    const { positions: overridePositions, viewport: overrideViewport, ...restOverrides } = overrides;
    const positions = mergeSavedPositions(savedPositionsRef.current, {
      ...getErdPositions(flow.getNodes() as ErdObjectNode[]),
      ...overridePositions,
    });
    savedPositionsRef.current = positions;
    saveErdViewState(contextId, {
      ...preferencesRef.current,
      ...restOverrides,
      positions,
      viewport: overrideViewport ?? flow.getViewport(),
    });
  }, [contextId, flow]);

  // Keyed on the built graph, not the flow nodes state: positions change
  // on every drag frame, and rebuilding this map (and everything derived
  // from it) per frame is what made dragging feel heavy at scale.
  const nodeById = useMemo(() => new Map(filteredGraph.nodes.map((node) => [node.id, node])), [filteredGraph]);
  const searchMatches = useMemo(() => {
    // Behind the large-graph guard the canvas (and its nodes) is empty, so
    // counting flow nodes would falsely report "no matches"; the narrowed
    // object count is the match count there. Otherwise count over the
    // built graph, whose identity is stable across drags and selections.
    if (showGuardPanel) return narrowed.narrowedCount;
    return filteredGraph.nodes.filter((node) => nodeMatchesSearch(node, search)).length;
  }, [showGuardPanel, narrowed, filteredGraph, search]);

  const related = useMemo(
    () => relatedNodeIds(edges.find((edge) => edge.id === selectedEdgeId), selectedNodeId),
    [edges, selectedEdgeId, selectedNodeId],
  );

  const trace = useMemo(
    () => erdTraceHighlight(edges, traceMode, selectedNodeId, selectedEdgeId),
    [edges, traceMode, selectedNodeId, selectedEdgeId],
  );
  const traceActive = traceMode !== 'off' && trace.nodeIds.size > 0;

  const displayNodes = useMemo<ErdObjectNode[]>(
    () => erdDisplayNodes(nodes, related, search, traceActive ? trace.nodeIds : null),
    [nodes, related, search, trace, traceActive],
  );

  const displayEdges = useMemo<ErdRelationshipEdge[]>(
    () => erdDisplayEdges(edges, nodeById, {
      selectedNodeId,
      selectedEdgeId,
      search,
      traceEdgeIds: traceActive ? trace.edgeIds : null,
    }),
    [edges, nodeById, search, selectedEdgeId, selectedNodeId, trace, traceActive],
  );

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

  const handleNodeClick = useCallback((_: ReactMouseEvent, node: ErdObjectNode) => {
    setSelectedNodeId(node.id);
    setSelectedEdgeId(null);
  }, []);
  const handleEdgeClick = useCallback((_: ReactMouseEvent, edge: ErdRelationshipEdge) => {
    focusEdge(edge.id);
  }, [focusEdge]);
  const handlePaneClick = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
  }, []);
  const handleMinimapNodeClick = useCallback((_: ReactMouseEvent, node: ErdObjectNode) => {
    focusNode(node.id);
  }, [focusNode]);

  const pendingFocusRef = useRef<{ kind: 'relationship' | 'dmo'; id: string } | null>(null);
  const focusHandledRef = useRef(onFocusHandled);
  focusHandledRef.current = onFocusHandled;

  // A cross-family link must reach its node or edge even when the certainty
  // filter would hide the relationship. Reset the filter, then focus it once
  // the rebuilt canvas contains the id.
  useEffect(() => {
    if (!focusObject || (focusObject.kind !== 'relationship' && focusObject.kind !== 'dmo' && focusObject.kind !== 'dlo')) return;
    // Resolve against raw inventory, not the built graph: while the guard
    // is skipping the layout there is no graph to find the target in, and
    // deriving the would-be node/edge id lets the pending focus resolve as
    // soon as the widened graph mounts. Object-type scoping matches what
    // the built graph would have contained.
    let targetId: string | null = null;
    if (focusObject.kind === 'relationship') {
      if (objectType !== 'dlo') {
        const relationship = inventory.relationships.find((edge) => sameFocusKey(edge.id, focusObject.apiName));
        const dmoKeys = new Set(inventory.dmos.map((object) => object.apiName.trim().toLowerCase()));
        if (relationship
          && dmoKeys.has(relationship.source.trim().toLowerCase())
          && dmoKeys.has(relationship.target.trim().toLowerCase())) {
          targetId = relationship.id;
        }
      }
    } else if (focusObject.kind === 'dlo' ? objectType !== 'dmo' : objectType !== 'dlo') {
      const kind = focusObject.kind;
      const object = (kind === 'dlo' ? inventory.dlos : inventory.dmos)
        .find((candidate) => sameFocusKey(candidate.apiName, focusObject.apiName));
      if (object) targetId = kind === 'dlo' ? `dlo:${object.apiName}` : object.apiName;
    }
    if (targetId) {
      pendingFocusRef.current = {
        kind: focusObject.kind === 'relationship' ? 'relationship' : 'dmo',
        id: targetId,
      };
      if (focusObject.kind === 'relationship') {
        setFilter('all');
        setCardinalityFilter('all');
      }
      setSearch('');
      setNameFilter(DEFAULT_NAME_PATTERN_FILTER);
      setConnectedOnly(false);
      // A guard Data Space (or the >150 guard) can keep the target off the
      // mounted canvas even though it exists in the graph; widen both so
      // the pending focus can actually resolve.
      setGuardDataSpace('all');
      if (exceedsErdSoftLimit(narrowed.typeCount)) setDrawAllAnyway(true);
      focusHandledRef.current?.();
    } else if (!focusFamilyPending(inventory, familiesForFocusKind(focusObject.kind))) {
      // Saved view prefs must not veto a cross-link: a relationship cannot
      // appear in DLO-only mode, and a DLO/DMO node needs the combined
      // graph. Widen once, then let the effect re-run against the new graph.
      if (focusObject.kind === 'relationship' && objectType === 'dlo') {
        handleObjectType('dmo');
        return;
      }
      if ((focusObject.kind === 'dlo' || focusObject.kind === 'dmo') && objectType !== 'both') {
        handleObjectType('both');
        return;
      }
      setMessage(focusNotFoundMessage(focusObject));
      focusHandledRef.current?.();
    }
  }, [focusObject, inventory, objectType, narrowed.typeCount]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (pending.kind === 'dmo') {
      if (!nodes.some((node) => node.id === pending.id)) return;
      pendingFocusRef.current = null;
      focusNode(pending.id);
    } else {
      // A deduped inferred duplicate's own id is not drawn; resolve it to
      // the kept edge for the same pair and join field instead of waiting.
      const relationship = inventory.relationships.find((edge) => sameFocusKey(edge.id, pending.id));
      const targetId = edges.some((edge) => edge.id === pending.id)
        ? pending.id
        : relationship
          ? edges.find((edge) => edge.data?.kind === 'relationship'
            && sameName(edge.source, relationship.source)
            && sameName(edge.target, relationship.target)
            && sameName(edge.data.joinField, relationship.label ?? ''))?.id
          : undefined;
      if (!targetId) return;
      pendingFocusRef.current = null;
      focusEdge(targetId);
    }
  }, [nodes, edges, focusNode, focusEdge, inventory]);

  const handleSelectionChange = useCallback(({ nodes: selectedNodes, edges: selectedEdges }: OnSelectionChangeParams<ErdObjectNode, ErdRelationshipEdge>) => {
    if (selectedNodes[0]) setSelectedNodeId(selectedNodes[0].id);
    else if (!selectedEdges[0]) setSelectedNodeId(null);
    if (selectedEdges[0]) setSelectedEdgeId(selectedEdges[0].id);
    else if (!selectedNodes[0]) setSelectedEdgeId(null);
  }, []);

  const handleNodeDragStop = useCallback((_: MouseEvent | TouchEvent, __: ErdObjectNode, dragged: ErdObjectNode[]) => {
    setDraggingNode(false);
    const positions = getErdPositions(flow.getNodes() as ErdObjectNode[]);
    for (const node of dragged) positions[node.id] = { ...node.position };
    persist({ positions });
  }, [flow, persist]);

  // Mouse drags persist on drag stop; arrow-key moves arrive as completed
  // (non-dragging) position changes and previously were lost on reload.
  const keyboardPersistFrameRef = useRef<number | null>(null);
  const handleNodesChange = useCallback((changes: NodeChangeset<ErdObjectNode>) => {
    onNodesChange(changes);
    if (!changes.getByType('position').some((change) => !change.dragging)) return;
    if (keyboardPersistFrameRef.current !== null) return;
    keyboardPersistFrameRef.current = window.requestAnimationFrame(() => {
      keyboardPersistFrameRef.current = null;
      persist({ positions: getErdPositions(flow.getNodes() as ErdObjectNode[]) });
    });
  }, [flow, onNodesChange, persist]);

  // The canvas unmounts for empty/guard states; remember the last viewport
  // so remounting restores where the user was, not the page-load view.
  const lastViewportRef = useRef(initial.viewport ?? undefined);
  const handleMoveEnd = useCallback((_: unknown, viewport: Viewport) => {
    lastViewportRef.current = { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
    persist({ viewport: lastViewportRef.current });
  }, [persist]);

  const handleFilter = (next: ErdCertaintyFilter) => {
    setFilter(next);
    persist({ filter: next });
  };

  const handleCardinalityFilter = (next: ErdCardinalityFilter) => {
    setCardinalityFilter(next);
    persist({ cardinality: next });
  };

  const cardinalityCounts = useMemo(() => {
    if (!narrowed.guardSkipped) return countErdCardinalities(graph.edges);
    // Guarded: no graph was built, so count cardinalities straight from the
    // snapshot relationships (DMO endpoints only, as buildErdGraph does).
    const counts: Record<ErdCardinalityFilter, number> = {
      all: 0, '1:1': 0, '1:N': 0, 'N:1': 0, 'M:N': 0, none: 0,
    };
    const dmoKeys = new Set(inventory.dmos.map((object) => object.apiName.trim().toLowerCase()));
    for (const relationship of inventory.relationships) {
      if (!dmoKeys.has(relationship.source.trim().toLowerCase())
        || !dmoKeys.has(relationship.target.trim().toLowerCase())) continue;
      counts.all += 1;
      const canonical = normalizeCardinality(relationship.cardinality).canonical;
      if (canonical) counts[canonical] += 1;
      else counts.none += 1;
    }
    return counts;
  }, [graph, narrowed.guardSkipped, inventory]);

  const handleObjectType = (next: ErdObjectType) => {
    setObjectType(next);
    setDrawAllAnyway(false);
    // The shared Data Space choice deliberately survives the switch: it
    // is the user's investigation scope, not a per-mode view setting.
    persist({ objectType: next });
  };

  const handleTraceMode = (next: ErdTraceMode) => {
    setTraceMode(next);
    persist({ traceMode: next });
  };

  const applyLayout = useCallback((nextDirection: ErdLayoutDirection, nextSortMode: ErdSortMode) => {
    // While guarded there is no canvas to re-layout; building the graph
    // would run dagre over the very subset the guard exists to avoid.
    if (narrowed.guardSkipped) {
      persist({ direction: nextDirection, sortMode: nextSortMode });
      return;
    }
    const nextGraph = buildErdGraph(narrowed.inventory, { direction: nextDirection, sortMode: nextSortMode, objectType });
    const positions = getErdPositions(nextGraph.nodes);
    setNodes((current) => applyErdPositions(nextGraph.nodes, positions).map((node) => ({
      ...node,
      selected: current.some((candidate) => candidate.id === node.id && candidate.selected),
    })));
    persist({ direction: nextDirection, sortMode: nextSortMode, positions });
    requestAnimationFrame(() => void flow.fitView({ padding: 0.16, maxZoom: 1, duration: 250 }));
  }, [flow, narrowed, objectType, persist, setNodes]);

  const handleDirection = (next: ErdLayoutDirection) => {
    setDirection(next);
    applyLayout(next, sortMode);
  };

  const handleSortMode = (next: ErdSortMode) => {
    setSortMode(next);
    applyLayout(direction, next);
  };

  const handleReset = () => {
    clearErdViewState(contextId);
    // Forget pre-reset positions (including nodes the reset view hides):
    // otherwise the next persist merges them back from savedPositionsRef.
    savedPositionsRef.current = {};
    // The reset view is DMO-only; if that alone exceeds the draw limit, skip
    // building its dagre layout here at all (the graph memo/effect owns it).
    const resetGraph = exceedsErdSoftLimit(inventory.dmos.length)
      ? null
      : buildErdGraph(inventory, { direction: 'LR', sortMode: 'connected', objectType: 'dmo' });
    setFilter('all');
    setCardinalityFilter('all');
    setObjectType('dmo');
    setTraceMode('off');
    setDrawAllAnyway(false);
    setGuardDataSpace('all');
    setNameFilter(DEFAULT_NAME_PATTERN_FILTER);
    setConnectedOnly(false);
    setDirection('LR');
    setSortMode('connected');
    setGrid(true);
    setMinimap(true);
    setSearch('');
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    // When the reset view is itself over the draw limit, don't seed the
    // canvas state with it: the sync effect keeps the nodes behind the
    // guard panel, and fitView has no mounted canvas to frame.
    if (resetGraph) {
      setNodes(resetGraph.nodes);
      setEdges(filterErdEdges(resetGraph.edges, 'all', 'all'));
      layoutKeyRef.current = 'LR:connected';
      requestAnimationFrame(() => void flow.fitView({ padding: 0.16, maxZoom: 1, duration: 250 }));
    }
    setMessage('Layout and view reset to the detected relationships.');
  };

  const handleZoomIn = () => void flow.zoomIn({ duration: 150 });
  const handleZoomOut = () => void flow.zoomOut({ duration: 150 });
  const handleFit = () => void flow.fitView({ padding: 0.16, maxZoom: 1.15, duration: 250 });

  const handleFullscreen = async () => {
    try {
      if (document.fullscreenElement === canvasRef.current) {
        await document.exitFullscreen();
      } else {
        await canvasRef.current?.requestFullscreen();
      }
      requestAnimationFrame(() => void flow.fitView({ padding: 0.12, maxZoom: 1.1, duration: 250 }));
    } catch {
      setMessage('Full screen is unavailable in this browser.');
    }
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    const match = nodes.find((node) => nodeMatchesSearch(node, search));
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
    downloadTextFile(`dcat-erd-${inventory.org.alias}.${extension}`, contents, mimeType);
    setMessage(`${formatLabels[format]} export downloaded.`);
  };

  const exportItems: ExportMenuItem[] = [
    {
      id: 'svg',
      label: 'SVG',
      description: 'Static diagram of all DMO relationships (full, ignores narrowing) in the current theme',
      icon: 'graph',
      // Exports are DMO relationships in every mode; in DLO-only mode the
      // certainty/cardinality groups are hidden, so export unfiltered there.
      onSelect: () => download('svg', exportErdSvg(inventory, getThemePalette(), objectType === 'dlo' ? 'all' : filter, objectType === 'dlo' ? 'all' : cardinalityFilter), 'svg', 'image/svg+xml'),
    },
    {
      id: 'mermaid',
      label: 'Mermaid',
      description: 'Portable .mmd text of all DMO relationships (full, ignores narrowing) for docs and review',
      icon: 'book',
      onSelect: () => download('mermaid', exportErdMermaid(inventory, objectType === 'dlo' ? 'all' : filter, direction, objectType === 'dlo' ? 'all' : cardinalityFilter), 'mmd', 'text/plain'),
    },
    {
      id: 'json',
      label: 'JSON',
      description: 'Complete machine-readable inventory',
      icon: 'layers',
      onSelect: () => download('json', exportInventoryJson(inventory), 'json', 'application/json'),
    },
    {
      id: 'markdown',
      label: 'Markdown',
      description: 'Complete architecture documentation (full inventory)',
      icon: 'book',
      onSelect: () => download('markdown', exportInventoryMarkdown(inventory), 'md', 'text/markdown'),
    },
  ];

  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) : null;
  const selectedKind = selectedNode?.data.kind ?? 'dmo';
  const selectedObject = selectedNode
    ? (selectedKind === 'dlo'
      ? inventory.dlos.find((object) => object.apiName === selectedNode.data.apiName)
      : inventory.dmos.find((object) => object.apiName === selectedNode.data.apiName))
    : null;
  const selectedRelationships = selectedNodeId
    ? edges.filter((edge) => edge.source === selectedNodeId || edge.target === selectedNodeId)
    : [];
  const selectedEdge = selectedEdgeId ? edges.find((edge) => edge.id === selectedEdgeId) : null;
  const searchStatusText = !search
    ? null
    : showGuardPanel
      ? searchMatches === 0
        ? `No objects or fields match “${search}”.`
        : `${searchMatches} matching object${searchMatches === 1 ? '' : 's'}, but still too many to draw. Narrow further by Data Space or API name pattern.`
      : searchMatches === 0
        ? `No objects or fields match “${search}”.`
        : `${searchMatches} matching object${searchMatches === 1 ? '' : 's'}. Press Enter to focus the first match.`;

  return (
    <>
      <ExportNotice mode={context?.mode ?? 'demo'} />
      <PageIntro
        title="ERD Explorer"
        description="Explore the Data 360 model as an interactive graph. Drag objects, zoom and pan, auto-arrange the view, or focus one object's relationships."
        actions={
          <>
            {freshness}
            <ExportMenu items={exportItems} />
          </>
        }
        meta={
          <>
            <Badge tone="brand">{narrowed.narrowedCount} objects</Badge>
            <Badge tone="neutral">{edges.length} visible edges</Badge>
          </>
        }
      />

      {message ? <p className="mb-4 text-xs text-ink-soft" role="status">{message}</p> : null}

      <div ref={canvasRef} className="erd-fullscreen-shell">
      <Panel padded={false} aria-label="ERD filters and view controls" className={`graph-control-panel mb-3 p-3${controlsCollapsed ? ' hidden' : ''}`}>
      <div className="flex flex-wrap items-end gap-x-3 gap-y-3">
        <div className="min-w-0 flex-[1_1_14rem] sm:max-w-sm">
          <label htmlFor="erd-search" className="label-xs mb-1.5 block">Find an object</label>
          <div className="relative">
          <input
            id="erd-search"
            aria-label="Find an object or field"
            className="input h-9 py-0 pr-16 text-xs"
            list="erd-object-list"
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Find an object or field"
            value={search}
          />
          <datalist id="erd-object-list">
            {(narrowed.guardSkipped
              ? [...(objectType === 'dmo' ? [] : inventory.dlos), ...(objectType === 'dlo' ? [] : inventory.dmos)]
                .map((object) => object.label ?? object.apiName)
              : graph.nodes.map((node) => node.data.label)
            ).slice(0, 200).map((label, index) => <option key={`${label}-${index}`} value={label} />)}
          </datalist>
          {search ? (
            <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-ink-faint">
              {searchMatches} match{searchMatches === 1 ? '' : 'es'}
            </span>
          ) : null}
          </div>
        </div>

        <div className="min-w-0 flex-[1_1_12rem] sm:max-w-56">
          <label htmlFor="erd-data-space" className="label-xs mb-1.5 block">Data Space</label>
          <select
            id="erd-data-space"
            aria-label="Filter ERD by Data Space"
            className="input h-9 w-full py-0 text-xs"
            value={guardDataSpace}
            onChange={(event) => {
              setGuardDataSpace(event.target.value);
              fitDrawnView();
            }}
          >
            <option value="all">All data spaces</option>
            {guardSpaces.map((space) => (
              <option key={space} value={space}>
                {space} ({(guardSpaceCounts.perSpace.get(space) ?? 0) + guardSpaceCounts.spaceless})
              </option>
            ))}
          </select>
        </div>

        <NamePatternFilterControl
          liveRegion={!showGuardPanel}
          idPrefix="erd-toolbar"
          filter={nameFilter}
          onChange={handleNameFilterChange}
          matchCount={namePatternMatchCount}
          totalCount={narrowed.afterSpaceCount}
          onEnter={fitDrawnView}
          belowStatus={connectedOnly && narrowed.afterConnectedCount < narrowed.afterPatternCount ? (
            <span className="text-xs text-ink-soft">
              {narrowed.afterPatternCount - narrowed.afterConnectedCount} unconnected hidden
            </span>
          ) : undefined}
        />

      </div>

      <div className="graph-controls-row mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2">
          <ConnectedOnlyToggle
            id="erd-connected-only"
            checked={connectedOnly}
            onChange={handleConnectedOnlyChange}
          />
          {/* Certainty/cardinality filters describe relationships only; in
              DLO-only mode every edge is flow, so both groups are hidden. */}
          {objectType !== 'dlo' ? (
            <div className="graph-segmented inline-flex flex-wrap rounded-lg border border-line bg-surface p-1" role="group" aria-label="Filter relationships by certainty">
              {filters.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => handleFilter(option.value)}
                  aria-pressed={filter === option.value}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    filter === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
          {objectType !== 'dlo' ? (
            <div className="graph-segmented inline-flex flex-wrap rounded-lg border border-line bg-surface p-1" role="group" aria-label="Filter relationships by cardinality">
              {cardinalityFilters.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => handleCardinalityFilter(option.value)}
                  aria-pressed={cardinalityFilter === option.value}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium tabular-nums transition-colors ${
                    cardinalityFilter === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
                  }`}
                >
                  {option.label} ({cardinalityCounts[option.value]})
                </button>
              ))}
            </div>
          ) : null}
        <div className="graph-segmented inline-flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-1" role="group" aria-label="Trace mode">
          {traceOptions.map((option) => (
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
        <div className="inline-flex basis-full flex-wrap items-center gap-2">
          <div className="graph-segmented inline-flex flex-wrap items-center rounded-lg border border-line bg-surface p-1" role="group" aria-label="Objects">
            <span className="px-2 text-xs font-medium text-ink-soft">Objects:</span>
            {objectTypeOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => handleObjectType(option.value)}
                aria-pressed={objectType === option.value}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  objectType === option.value ? 'bg-brand-soft text-brand' : 'text-ink-soft hover:bg-surface-alt'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:ml-auto">
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={!canvasMounted} title={!canvasMounted ? 'Available once objects are loaded' : undefined} aria-label="Zoom out" onClick={handleZoomOut}>
            Zoom out
          </button>
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={!canvasMounted} title={!canvasMounted ? 'Available once objects are loaded' : undefined} aria-label="Zoom in" onClick={handleZoomIn}>
            Zoom in
          </button>
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={!canvasMounted} title={!canvasMounted ? 'Available once objects are loaded' : undefined} aria-label="Fit diagram" onClick={handleFit}>
            Fit
          </button>
          <MoreOptionsButton open={moreOptions} onToggle={() => setMoreOptions((open) => !open)} controls="erd-more-options" hint="Layout, sorting, grid and minimap" />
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
        </div>
      </div>

      <div id="erd-more-options" hidden={!moreOptions} className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-2">
        <label className="flex items-center gap-2 text-xs text-ink-soft">
          <span>Arrange</span>
          <select
            aria-label="Auto-layout direction"
            className="input h-9 w-auto py-0 text-xs"
            onChange={(event) => handleDirection(event.target.value as ErdLayoutDirection)}
            value={direction}
          >
            <option value="LR">Left to right</option>
            <option value="TB">Top to bottom</option>
          </select>
        </label>

        <label className="flex items-center gap-2 text-xs text-ink-soft">
          <span>Sort</span>
          <select
            aria-label="Auto-sort objects"
            className="input h-9 w-auto py-0 text-xs"
            onChange={(event) => handleSortMode(event.target.value as ErdSortMode)}
            value={sortMode}
          >
            <option value="connected">Most connected</option>
            <option value="alphabetical">A to Z</option>
          </select>
        </label>

        <div className="inline-flex flex-wrap items-center gap-1.5">
          <button type="button" className="btn-quiet px-2.5 text-xs disabled:opacity-40" disabled={!canvasMounted} title={!canvasMounted ? 'Available once objects are loaded' : undefined} onClick={() => applyLayout(direction, sortMode)}>
            Auto layout
          </button>
          <button type="button" className="btn-quiet px-2.5 text-xs" onClick={handleReset}>
            Reset view
          </button>
          <button type="button" className="btn-quiet px-2.5 text-xs" aria-pressed={grid} onClick={toggleGrid}>
            Grid {grid ? 'on' : 'off'}
          </button>
          <button type="button" className="btn-quiet px-2.5 text-xs" aria-pressed={minimap} onClick={toggleMinimap}>
            Minimap {minimap ? 'on' : 'off'}
          </button>
        </div>
      </div>
      </Panel>

      <p className={`graph-status-line mb-2 min-h-[1.34em] text-xs text-ink-soft${search ? '' : ' invisible'}${controlsCollapsed ? ' hidden' : ''}`} role="status">
        {searchStatusText}
      </p>
      {/* In full screen the visible line collapses (display:none), which can
          swallow the live-region announcement; mirror it for screen readers. */}
      {isFullscreen && searchStatusText ? <p className="sr-only" role="status">{searchStatusText}</p> : null}

      {guardDataSpace !== 'all' && !showGuardPanel && !controlsCollapsed ? (
        <p className="mb-2 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
          Showing {narrowed.narrowedCount} of {narrowed.typeCount} objects in {guardDataSpace}.
          <button
            type="button"
            className="btn-quiet px-2 py-1 text-xs"
            onClick={() => {
              setGuardDataSpace('all');
              // This button unmounts itself; keep keyboard focus in the toolbar.
              document.getElementById('erd-toolbar-name-pattern')?.focus({ preventScroll: true });
            }}
          >
            Show all Data Spaces
          </button>
        </p>
      ) : null}

      {traceActive && !controlsCollapsed ? (
        <p className="mb-2 flex flex-wrap items-center gap-2 text-xs text-ink-soft">
          Tracing {traceMode} from{' '}
          {selectedEdge
            ? `${selectedEdge.data?.sourceLabel ?? selectedEdge.source} → ${selectedEdge.data?.targetLabel ?? selectedEdge.target}`
            : selectedNode?.data.label ?? selectedNodeId}
          {' '}— {trace.nodeIds.size} object{trace.nodeIds.size === 1 ? '' : 's'}, {trace.edgeIds.size} link{trace.edgeIds.size === 1 ? '' : 's'} highlighted.
          <button
            type="button"
            className="btn-quiet px-2 py-1 text-xs"
            onClick={() => handleTraceMode('off')}
          >
            Clear trace
          </button>
        </p>
      ) : null}

      <section
        aria-label="ERD canvas"
        className="panel erd-canvas-shell relative overflow-hidden"
      >
        <div className="erd-stage">
          {filteredGraph.nodes.length === 0 && !showGuardPanel ? (
            <div className="grid h-full place-items-center px-6 py-8">
              <EmptyState
                title={erdNamePatternMiss
                  ? `No API names match “${nameFilter.value.trim()}”`
                  : erdConnectedMiss
                  ? 'No connected objects'
                  : erdSearchMiss
                  ? `No objects match “${search.trim()}”`
                  : erdLoading
                    ? 'Objects are still loading'
                    : objectType === 'dlo'
                      ? 'No data lake objects available'
                      : objectType === 'both'
                        ? 'No data lake or data model objects available'
                        : 'No data model objects available'}
                description={erdNamePatternMiss
                  ? `${describeNamePatternFilter(nameFilter)} in this view. Try a different pattern, or clear it to return to all ${narrowed.typeCount} objects.`
                  : erdConnectedMiss
                  ? 'Every object matching these filters is unconnected. Turn off Connected only to see them.'
                  : erdSearchMiss
                  ? 'Try a different search, or clear it to return to the full list.'
                  : erdLoading
                    ? 'Matching objects will appear here as batches arrive.'
                    : objectType === 'dlo'
                      ? 'The current inventory has no DLOs to place on the diagram.'
                      : objectType === 'both'
                        ? 'The current inventory has no DLOs or DMOs to place on the diagram.'
                        : 'The current inventory has no DMOs to place on the diagram.'}
                action={erdNamePatternMiss ? (
                  <button
                    type="button"
                    className="btn-secondary px-3 py-1.5 text-xs"
                    onClick={() => setNameFilter({ ...nameFilter, value: '' })}
                  >
                    Clear name filter
                  </button>
                ) : erdConnectedMiss ? (
                  <button
                    type="button"
                    className="btn-secondary px-3 py-1.5 text-xs"
                    onClick={() => setConnectedOnly(false)}
                  >
                    Show all objects
                  </button>
                ) : undefined}
              />
            </div>
          ) : showGuardPanel ? (
            <div className="flex h-full items-center justify-center px-6 text-center">
              <div className="w-full max-w-xl space-y-4">
                <p className="text-sm font-medium text-ink">
                  {narrowed.narrowedCount} objects is too many to draw at once. Narrow the view by
                  choosing a Data Space, an API name pattern, or searching for an object.
                </p>
                <div className="mx-auto w-full max-w-md text-left">
                  <label htmlFor="erd-guard-data-space" className="label-xs mb-1.5 block">Data Space</label>
                  <select
                    id="erd-guard-data-space"
                    aria-label="Data Space"
                    className="input h-9 w-full py-0 text-xs"
                    onChange={(event) => setGuardDataSpace(event.target.value)}
                    value={guardDataSpace}
                  >
                    <option value="all">All data spaces</option>
                    {guardSpaces.map((space) => (
                      <option key={space} value={space}>
                        {space} ({(guardSpaceCounts.perSpace.get(space) ?? 0) + guardSpaceCounts.spaceless})
                      </option>
                    ))}
                  </select>
                </div>
                <NamePatternFilterControl
                  layout="stacked"
                  idPrefix="erd-guard"
                  filter={nameFilter}
                  onChange={handleNameFilterChange}
                  matchCount={namePatternMatchCount}
                  totalCount={narrowed.afterSpaceCount}
                  suggestions={namePrefixSuggestions}
                  onEnter={fitDrawnView}
                  belowStatus={connectedOnly && narrowed.afterConnectedCount < narrowed.afterPatternCount ? (
                    <span className="text-xs text-ink-soft">
                      {narrowed.afterPatternCount - narrowed.afterConnectedCount} unconnected hidden
                    </span>
                  ) : undefined}
                />
                <div className="flex justify-center">
                  <ConnectedOnlyToggle
                    id="erd-guard-connected-only"
                    checked={connectedOnly}
                    onChange={handleConnectedOnlyChange}
                  />
                </div>
                <div>
                  <button
                    type="button"
                    className="btn-secondary px-3 py-1.5 text-xs"
                    onClick={() => setDrawAllAnyway(true)}
                  >
                    Draw all {namePatternMatchCount} anyway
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
              onNodeDragStart={() => setDraggingNode(true)}
              onNodeDragStop={handleNodeDragStop}
              onMoveEnd={handleMoveEnd}
            >
              {grid ? (
                <Background
                  variant={BackgroundVariant.Dots}
                  gap={20}
                  size={1.4}
                  color="var(--color-line-strong)"
                />
              ) : null}
              {/* The minimap re-renders every node rect on each store
                  change; while a node is being dragged that per-frame
                  work is pure lag, so the minimap rests until drag end. */}
              {minimap && !draggingNode ? (
                <MiniMap
                  pannable
                  zoomable
                  nodeColor={erdMinimapNodeColor}
                  nodeStrokeColor="var(--color-surface)"
                  nodeStrokeWidth={2}
                  nodeBorderRadius={2}
                  maskColor="var(--color-minimap-mask)"
                  maskStrokeColor="var(--color-line-strong)"
                  maskStrokeWidth={2}
                  onNodeClick={handleMinimapNodeClick}
                  className="erd-minimap"
                />
              ) : null}
              <FlowPanel position="bottom-left" className="erd-legend">
                <span className="erd-legend-line" aria-hidden="true" />
                <span>Confirmed</span>
                <span className="erd-legend-line erd-legend-dashed" aria-hidden="true" />
                <span>Inferred / unknown</span>
                {objectType !== 'dmo' ? (
                  <>
                    <span className="erd-legend-line erd-legend-flow" aria-hidden="true" />
                    <span>Data flow (mapping / transform)</span>
                  </>
                ) : null}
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

      {graph.skippedFlowReferences > 0 ? (
        <p className="mt-2 text-xs text-ink-faint">
          {graph.skippedFlowReferences} reference{graph.skippedFlowReferences === 1 ? '' : 's'} not in this snapshot
        </p>
      ) : null}
      {graph.ambiguousFlowReferences > 0 ? (
        <p className="mt-2 text-xs text-ink-faint">
          {graph.ambiguousFlowReferences} transform flow{graph.ambiguousFlowReferences === 1 ? '' : 's'} not drawn: the metadata does not say which input feeds which output. See Data Lineage Explorer for the transform-mediated path.
        </p>
      ) : null}
      <p className="mt-2 text-xs text-ink-faint">
        ERD exports contain DMO relationships; use the Lineage export for data flow.
      </p>

      <div className="mt-5 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(280px,360px)]">
        <Panel>
          <SectionHeading
            title="Relationship detail"
            description="Certainty is shown on every edge so inferred links are never mistaken for source facts."
          />
          <div className="mb-3 space-y-1 text-xs text-ink-soft">
            <p>
              <span className="mono font-semibold">1:1</span> one-to-one ·{' '}
              <span className="mono font-semibold">1:N</span> one-to-many ·{' '}
              <span className="mono font-semibold">N:1</span> many-to-one ·{' '}
              <span className="mono font-semibold">M:N</span> many-to-many
            </p>
            <p>
              “Not provided” means Salesforce did not state a cardinality, so DCAT shows none.
              N:1 reads source → target. Mapping and transform arrows show data flow, not cardinality.
              Choosing a cardinality filter hides flow arrows.
            </p>
          </div>
          <PaginatedList
            items={edges}
            pageSize={25}
            getKey={(edge) => edge.id}
            container={(children) => <div className="grid gap-2 md:grid-cols-2">{children}</div>}
            emptyMessage="No relationships match this filter."
            render={(edge) => (
              <button
                type="button"
                onClick={() => focusEdge(edge.id)}
                className={`rounded-lg border px-3 py-3 text-left transition-colors ${
                  selectedEdgeId === edge.id ? 'border-brand bg-brand-soft' : 'border-line-strong bg-surface-alt hover:border-brand'
                }`}
              >
                {edge.data?.kind === 'flow' ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral" dot>Data flow</Badge>
                    <span className="text-xs text-ink-soft">
                      {edge.data.flows && edge.data.flows.length > 1
                        ? `${edge.data.flows.length} flows · ${edge.data.via}`
                        : `${edge.data.flowKind === 'mapping' ? 'Mapping' : 'Transform'} · ${edge.data.via}`}
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={badgeTone(edge.data?.certainty ?? 'unknown')} dot>{edge.data?.certainty ?? 'unknown'}</Badge>
                    {edge.data?.status ? (
                      <Badge tone={edge.data.status === 'ACTIVE' ? 'success' : 'neutral'} dot>{edge.data.status}</Badge>
                    ) : null}
                    {edge.data?.cardinalityCanonical ? (
                      <span className="text-xs text-ink-soft">
                        Cardinality:{' '}
                        <span className="font-semibold">
                          {edge.data.cardinalityCanonical} · {cardinalityWords(edge.data.cardinalityCanonical)}
                        </span>
                        {edge.data.cardinality && edge.data.cardinality !== edge.data.cardinalityCanonical
                          ? ` (raw: ${edge.data.cardinality})`
                          : ''}
                      </span>
                    ) : (
                      <span className="text-xs italic text-ink-faint">Cardinality not provided</span>
                    )}
                  </div>
                )}
                <p className="mono mt-2 text-xs text-ink">
                  {edge.source} <span className="text-ink-faint">→</span> {edge.target}
                </p>
                {edge.data?.kind === 'flow' ? (
                  edge.data.flows && edge.data.flows.length > 1 ? (
                    <p className="mt-1 text-xs text-ink-soft">
                      Via:
                      {edge.data.flows.map((flow) => (
                        <span key={`${flow.flowKind}:${flow.via}`} className="mono block">
                          {flow.flowKind}: {flow.via}
                        </span>
                      ))}
                    </p>
                  ) : (
                    <p className="mt-1 text-xs text-ink-soft">
                      Via: <span className="mono">{edge.data.via}</span>
                    </p>
                  )
                ) : (
                  <p className="mt-1 text-xs text-ink-soft">
                    Join fields: <span className="mono">{edge.data?.joinField}</span>
                    {edge.data?.targetField && edge.data.targetField !== edge.data.joinField ? (
                      <><span className="text-ink-faint"> → </span><span className="mono">{edge.data.targetField}</span></>
                    ) : null}
                  </p>
                )}
              </button>
            )}
          />
        </Panel>

        <Panel>
          <SectionHeading
            title="Object detail"
            description={selectedObject ? 'Fields and links for the focused object.' : 'Select an object in the diagram to inspect it.'}
          />
          {selectedObject && selectedNode ? (
            <div className="space-y-4">
              <div>
                <p className="text-sm font-semibold text-ink">{selectedNode.data.label}</p>
                <p className="mono mt-0.5 text-xs text-ink-faint">{selectedObject.apiName}</p>
                <p className="mt-2 text-xs text-ink-soft">
                  <span className="tabular-nums">{selectedObject.fields.length}</span> fields · <span className="tabular-nums">{selectedRelationships.length}</span> relationships
                </p>
                {selectedRelationships.length > 0 ? (
                  <div className="mt-2 space-y-1 text-xs text-ink-soft">
                    {selectedRelationships.filter((edge) => edge.data?.kind === 'relationship').map((edge) => {
                      const canonical = edge.data?.cardinalityCanonical ?? null;
                      const perspective = perspectiveCardinality(canonical, edge.source === selectedNodeId);
                      return (
                        <p key={edge.id}>
                          <span className="mono">{edge.data?.joinField}</span>
                          {': Cardinality '}
                          {perspective ? (
                            <span className="font-semibold">
                              {perspective} · {cardinalityWords(perspective)}
                              {edge.data?.cardinality && edge.data.cardinality !== canonical
                                ? ` (raw: ${edge.data.cardinality})`
                                : ''}
                            </span>
                          ) : (
                            <span className="italic text-ink-faint">not provided</span>
                          )}
                        </p>
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <div className="rounded-lg border border-line">
                <DataTable
                  columns={[
                    { key: 'field', header: 'Field', render: (field) => <span className="mono text-ink">{field.apiName}</span> },
                    { key: 'type', header: 'Type', render: (field) => <span className="text-xs text-ink-soft">{field.dataType}</span> },
                    {
                      key: 'key',
                      header: 'Key',
                      render: (field) => (
                        <span className="text-xs text-ink-soft">
                          {[
                            field.isPrimaryKey ? 'PK' : '',
                            field.isForeignKey ? 'FK' : '',
                          ].filter(Boolean).join(' / ') || '—'}
                        </span>
                      ),
                    },
                  ]}
                  rows={selectedNode.data.fields}
                  getRowKey={(field) => field.apiName}
                  ariaLabel={`Fields for ${selectedNode.data.label}`}
                  pageSize={50}
                />
              </div>
              <a
                href={focusHref(selectedKind === 'dlo' ? 'dlos' : 'dmos', { kind: selectedKind, apiName: selectedObject.apiName })}
                onClick={(event) => {
                  if (!onFocusObject) {
                    navigateFromLink(event, selectedKind === 'dlo' ? 'dlos' : 'dmos', onNavigate);
                    return;
                  }
                  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onFocusObject({ kind: selectedKind, apiName: selectedObject.apiName });
                }}
                className="text-xs font-semibold text-brand underline underline-offset-2"
              >
                Open in {selectedKind === 'dlo' ? 'DLO' : 'DMO'} Explorer →
              </a>
              {selectedEdge ? (() => {
                const href = `${pagePath('change-impact')}?target=${encodeURIComponent(`relationship:${selectedEdge.id}`)}`;
                const canonical = selectedEdge.data?.cardinalityCanonical ?? null;
                const rawCardinality = selectedEdge.data?.cardinality ?? '';
                const cardinalityText = canonical
                  ? `${canonical}${rawCardinality && rawCardinality !== canonical ? ` (raw: ${rawCardinality})` : ''}`
                  : rawCardinality
                    ? `Unrecognised (raw: ${rawCardinality})`
                    : 'Not provided';
                const rows: Array<[string, string]> = selectedEdge.data?.kind === 'flow'
                  ? [
                    ['Source', selectedEdge.data?.sourceLabel ?? selectedEdge.source],
                    ['Target', selectedEdge.data?.targetLabel ?? selectedEdge.target],
                    ['Via', selectedEdge.data?.flows && selectedEdge.data.flows.length > 1
                      ? selectedEdge.data.flows.map((flow) => `${flow.flowKind}: ${flow.via}`).join(' · ')
                      : selectedEdge.data?.via ?? '—'],
                    ['Flow', selectedEdge.data?.flows && selectedEdge.data.flows.length > 1
                      ? `${selectedEdge.data.flows.length} flows`
                      : selectedEdge.data?.flowKind === 'mapping' ? 'Mapping' : 'Transform'],
                  ]
                  : [
                    ['Source', selectedEdge.data?.sourceLabel ?? selectedEdge.source],
                    ['Target', selectedEdge.data?.targetLabel ?? selectedEdge.target],
                    ['Join field', selectedEdge.data?.joinField ?? '—'],
                    ['Target field', selectedEdge.data?.targetField ?? '—'],
                    ['Cardinality', cardinalityText],
                    ['Certainty', selectedEdge.data?.certainty ?? 'unknown'],
                    ['Status', selectedEdge.data?.status ?? '—'],
                  ];
                return (
                  <div className="rounded-lg border border-line bg-surface-alt px-3 py-2 text-xs text-ink-soft">
                    <dl className="space-y-1">
                      {rows.map(([term, value]) => (
                        <div key={term} className="flex gap-2">
                          <dt className="w-24 shrink-0 text-ink-faint">{term}</dt>
                          <dd className="mono break-all">{value}</dd>
                        </div>
                      ))}
                    </dl>
                    {/* Impact targets exist only for objects/fields/relationships;
                        a flow edge id would never resolve, so offer no dead link. */}
                    {selectedEdge.data?.kind === 'relationship' ? (
                      <a
                        href={href}
                        onClick={(event) => {
                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                          event.preventDefault();
                          window.history.pushState(null, '', href);
                          onNavigate('change-impact');
                        }}
                        className="mt-2 inline-block font-semibold text-brand underline underline-offset-2"
                      >
                        Analyze impact
                      </a>
                    ) : null}
                  </div>
                );
              })() : null}
            </div>
          ) : (
            <p className="text-sm text-ink-soft">
              Click a node, tab to it and press Enter, or use the object search above.
            </p>
          )}
        </Panel>
      </div>

      <p className="mt-3 text-xs text-ink-faint">
        Graph powered by React Flow. Layout and viewport preferences are stored only in this browser.
      </p>
    </>
  );
}

export function ErdExplorer({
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
          <ErdExplorerView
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
