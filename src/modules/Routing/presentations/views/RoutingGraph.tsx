import { type ReactElement } from 'react';

import { DawDiagramFrame } from '#/components/daw/DawDiagramFrame';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { getHiddenTrackIds, selectTrackRevealingHidden } from '#/modules/Arrangement/useCases';
import { resolveToken } from '#/utils/UI/resolveToken';

import { type Track } from '../../models/TrackViewTypes';
import { defaultSidechainStoreState, sidechainStore } from '../../stores/sidechainStore';

type RoutingTrackState = {
    tracks: Track[];
    selectedTrackId: string | null;
};

type RoutingSidechainRoute = {
    id: string;
    sourceTrackId: string;
    targetTrackId: string;
};

const defaultTrackState: RoutingTrackState = { tracks: [], selectedTrackId: null };

const NODE_W = 100;
const NODE_H = 32;
const COL_GAP = 80;
const ROW_GAP = 12;
const PAD = 16;

const BYPASS_BUS_CLEARANCE = 18;
const BYPASS_LANE_GAP = 8;
const BYPASS_CORNER_R = 6;
const BYPASS_ENTRY_START = 8;
const BYPASS_EXIT_END = 14;
const BYPASS_X_STEP = 6;
const PORT_OFFSET = 8;
const SEND_PORT_OFFSET = 4;
const PARALLEL_EDGE_OFFSET = 6;

type EdgeVariant = 'output' | 'send' | 'sidechain';
type Point = { x: number; y: number };
type BypassSide = 'above' | 'below';
type BypassRoute = { xEntry: number; xExit: number; laneY: number };
type NodePosition = { x: number; y: number; track: Track };
type RawEdge = {
    key: string;
    variant: EdgeVariant;
    fromPos: NodePosition;
    toPos: NodePosition;
    label?: string;
    isBypass: boolean;
    side: BypassSide;
};
type RoutedEdge = {
    key: string;
    variant: EdgeVariant;
    from: Point;
    to: Point;
    label?: string;
    labelX?: number;
    bypass?: BypassRoute;
    highlighted: boolean;
};

const KIND_FILLS: Record<string, string> = {
    audio: resolveToken('--color-palette-steel', '#4a7090'),
    midi: resolveToken('--color-accent-lavender', '#a89bc4'),
    bus: resolveToken('--color-palette-amber', '#b09040'),
    master: resolveToken('--color-state-record', '#c45040'),
    folder: resolveToken('--color-text-tertiary', '#737373'),
};

function layoutBasePositions(tracks: Track[]) {
    const sources = tracks.filter((t) => t.kind === 'audio' || t.kind === 'midi');
    const buses = tracks.filter((t) => t.kind === 'bus');
    const masterTrack = tracks.find((t) => t.kind === 'master') ?? null;

    const busColX = PAD + NODE_W + COL_GAP;
    const masterColX = buses.length > 0 ? busColX + NODE_W + COL_GAP : busColX;
    const master = masterTrack ? { x: masterColX, y: 0, track: masterTrack } : null;

    return {
        sources: sources.map((track, i) => ({ x: PAD, y: i * (NODE_H + ROW_GAP), track })),
        buses: buses.map((track, i) => ({ x: busColX, y: i * (NODE_H + ROW_GAP), track })),
        master,
        width: (master ? master.x + NODE_W : busColX + NODE_W) + PAD,
        busBottom: buses.length > 0 ? buses.length * (NODE_H + ROW_GAP) - ROW_GAP : 0,
    };
}

function getNodeCenter(pos: NodePosition, side: 'left' | 'right'): Point {
    return { x: side === 'right' ? pos.x + NODE_W : pos.x, y: pos.y + NODE_H / 2 };
}

function hasIntermediateNode(fromPos: NodePosition, toPos: NodePosition, allPositions: NodePosition[]): boolean {
    const fromRight = fromPos.x + NODE_W;
    return fromRight < toPos.x && allPositions.some((other) => other.x >= fromRight && other.x + NODE_W <= toPos.x);
}

function collectRawEdges(params: {
    sourcesAndBuses: NodePosition[];
    master: NodePosition | null;
    positionMap: Map<string, NodePosition>;
    allPositions: NodePosition[];
    sidechainRoutes: RoutingSidechainRoute[];
    busMidY: number;
}): RawEdge[] {
    const { sourcesAndBuses, master, positionMap, allPositions, sidechainRoutes, busMidY } = params;
    const sideOf = (pos: NodePosition): BypassSide => (getNodeCenter(pos, 'right').y <= busMidY ? 'above' : 'below');
    const edges: RawEdge[] = [];

    for (const pos of sourcesAndBuses) {
        const targetPos = pos.track.outputId === 'master' ? master : (positionMap.get(pos.track.outputId) ?? master);
        if (targetPos) {
            edges.push({
                key: `out-${pos.track.id}`,
                variant: 'output',
                fromPos: pos,
                toPos: targetPos,
                isBypass: hasIntermediateNode(pos, targetPos, allPositions),
                side: sideOf(pos),
            });
        }
        for (const send of pos.track.sends) {
            const busPos = send.level > 0 ? positionMap.get(send.busId) : undefined;
            if (busPos) {
                edges.push({
                    key: `send-${pos.track.id}-${send.busId}`,
                    variant: 'send',
                    fromPos: pos,
                    toPos: busPos,
                    label: `${(send.level * 100).toFixed(0)}%${send.preFader ? ' pre' : ''}`,
                    isBypass: false,
                    side: sideOf(pos),
                });
            }
        }
    }
    for (const route of sidechainRoutes) {
        const src = positionMap.get(route.sourceTrackId);
        const dst = positionMap.get(route.targetTrackId);
        if (src && dst) {
            edges.push({
                key: `sc-${route.id}`,
                variant: 'sidechain',
                fromPos: src,
                toPos: dst,
                isBypass: hasIntermediateNode(src, dst, allPositions),
                side: sideOf(src),
            });
        }
    }
    return edges;
}

function computeSourcePortY(
    edge: RawEdge,
    nodesWithSends: Set<string>,
    outputBypassSides: Map<string, BypassSide>
): number {
    const cy = getNodeCenter(edge.fromPos, 'right').y;
    const fromId = edge.fromPos.track.id;
    if (edge.variant === 'sidechain') {
        return cy;
    }
    if (edge.variant === 'output') {
        if (!nodesWithSends.has(fromId)) {
            return cy;
        }
        return edge.isBypass ? cy + (edge.side === 'above' ? -PORT_OFFSET : PORT_OFFSET) : cy + PARALLEL_EDGE_OFFSET;
    }
    const bypassSide = outputBypassSides.get(fromId);
    if (bypassSide === 'above') {
        return cy + SEND_PORT_OFFSET;
    }
    return bypassSide === 'below' ? cy - SEND_PORT_OFFSET : cy - PARALLEL_EDGE_OFFSET;
}

function assignRange(targetMap: Map<string, number>, edges: RawEdge[], range: [number, number, number]): void {
    const [minY, maxY, singleY] = range;
    for (const [i, edge] of edges.entries()) {
        targetMap.set(edge.key, edges.length <= 1 ? singleY : minY + (maxY - minY) * (i / (edges.length - 1)));
    }
}

function assignMasterTargetY(rawEdges: RawEdge[], master: NodePosition): Map<string, number> {
    const targetMap = new Map<string, number>();
    const masterEdges = rawEdges.filter((e) => e.toPos.track.id === master.track.id);
    const cy = master.y + NODE_H / 2;
    if (masterEdges.length <= 1) {
        for (const e of masterEdges) {
            targetMap.set(e.key, cy);
        }
        return targetMap;
    }
    const byY = (a: RawEdge, b: RawEdge) => a.fromPos.y - b.fromPos.y;
    const above = masterEdges.filter((e) => e.isBypass && e.side === 'above').sort(byY);
    const mid = masterEdges.filter((e) => !e.isBypass).sort(byY);
    const below = masterEdges.filter((e) => e.isBypass && e.side === 'below').sort(byY);
    assignRange(targetMap, above, [master.y + 4, cy - 4, cy - 8]);
    assignRange(targetMap, mid, [cy - 4, cy + 4, cy]);
    assignRange(targetMap, below, [cy + 4, master.y + NODE_H - 4, cy + 8]);
    return targetMap;
}

function assignBypassLanes(params: {
    rawEdges: RawEdge[];
    sourceYByKey: Map<string, number>;
    side: BypassSide;
    busBottom: number;
}): Map<string, BypassRoute> {
    const { rawEdges, sourceYByKey, side, busBottom } = params;
    const routes = new Map<string, BypassRoute>();
    const group = rawEdges
        .filter((e) => e.isBypass && e.side === side)
        .sort((a, b) => {
            const ya = sourceYByKey.get(a.key) ?? 0;
            const yb = sourceYByKey.get(b.key) ?? 0;
            return side === 'above' ? yb - ya : ya - yb;
        });

    let prevY =
        side === 'above' ? -BYPASS_BUS_CLEARANCE + BYPASS_LANE_GAP : busBottom + BYPASS_BUS_CLEARANCE - BYPASS_LANE_GAP;
    const entrySpan = COL_GAP * 0.4 - BYPASS_ENTRY_START;
    const exitSpan = COL_GAP * 0.4 - BYPASS_EXIT_END;
    const entryStep = group.length > 1 ? Math.min(BYPASS_X_STEP, entrySpan / (group.length - 1)) : 0;
    const exitStep = group.length > 1 ? Math.min(BYPASS_X_STEP, exitSpan / (group.length - 1)) : 0;
    for (const [idx, edge] of group.entries()) {
        const fromY = sourceYByKey.get(edge.key) ?? 0;
        const laneY =
            side === 'above' ? Math.min(prevY - BYPASS_LANE_GAP, fromY) : Math.max(prevY + BYPASS_LANE_GAP, fromY);
        prevY = laneY;
        const sourceRight = edge.fromPos.x + NODE_W;
        const offsetIndex = group.length - 1 - idx;
        routes.set(edge.key, {
            xEntry: sourceRight + BYPASS_ENTRY_START + offsetIndex * entryStep,
            xExit: edge.toPos.x - BYPASS_EXIT_END - offsetIndex * exitStep,
            laneY,
        });
    }
    return routes;
}

function indexEdgeRelationships(rawEdges: RawEdge[]) {
    const nodesWithSends = new Set<string>();
    const outputBypassSides = new Map<string, BypassSide>();
    const outputTargets = new Set<string>();
    const sendTargets = new Set<string>();

    for (const edge of rawEdges) {
        const pairKey = `${edge.fromPos.track.id}:${edge.toPos.track.id}`;
        if (edge.variant === 'send') {
            nodesWithSends.add(edge.fromPos.track.id);
            sendTargets.add(pairKey);
        } else if (edge.variant === 'output') {
            outputTargets.add(pairKey);
            if (edge.isBypass) {
                outputBypassSides.set(edge.fromPos.track.id, edge.side);
            }
        }
    }
    return { nodesWithSends, outputBypassSides, outputTargets, sendTargets };
}

function buildMaxEntryBySourceSide(rawEdges: RawEdge[], bypassByKey: Map<string, BypassRoute>): Map<string, number> {
    const result = new Map<string, number>();
    for (const edge of rawEdges) {
        const route = bypassByKey.get(edge.key);
        if (!route) {
            continue;
        }
        const sr = edge.fromPos.x + NODE_W;
        const key = `${sr}:${edge.side}`;
        result.set(key, Math.max(result.get(key) ?? sr, route.xEntry));
    }
    return result;
}

function routeGraph(params: {
    tracks: Track[];
    sidechainRoutes: RoutingSidechainRoute[];
    isConnectedToSelected: (trackId: string) => boolean;
}): { allPositions: NodePosition[]; edges: RoutedEdge[]; width: number; height: number } {
    const { sources, buses, master, width, busBottom } = layoutBasePositions(params.tracks);
    const sourcesAndBuses = [...sources, ...buses];
    const basePositions = [...sourcesAndBuses];
    if (master) {
        basePositions.push(master);
    }
    const positionMap = new Map(basePositions.map((pos) => [pos.track.id, pos]));
    const rawEdges = collectRawEdges({
        sourcesAndBuses,
        master,
        positionMap,
        allPositions: basePositions,
        sidechainRoutes: params.sidechainRoutes,
        busMidY: busBottom / 2,
    });

    const { nodesWithSends, outputBypassSides, outputTargets, sendTargets } = indexEdgeRelationships(rawEdges);
    const sourceYByKey = new Map(
        rawEdges.map((edge) => [edge.key, computeSourcePortY(edge, nodesWithSends, outputBypassSides)])
    );
    const masterTargetY = master ? assignMasterTargetY(rawEdges, master) : new Map<string, number>();
    const aboveRoutes = assignBypassLanes({ rawEdges, sourceYByKey, side: 'above', busBottom });
    const belowRoutes = assignBypassLanes({ rawEdges, sourceYByKey, side: 'below', busBottom });
    const bypassByKey = new Map([...aboveRoutes, ...belowRoutes]);

    const aboveLanes = Array.from(aboveRoutes.values(), (r) => r.laneY);
    const belowLanes = Array.from(belowRoutes.values(), (r) => r.laneY);
    const minY = aboveLanes.length > 0 ? Math.min(0, ...aboveLanes) : 0;
    const topOffset = minY < 0 ? PAD - minY : PAD;
    const allPositions = basePositions.map((pos) => ({ ...pos, y: pos.y + topOffset }));
    const maxNodeBottom = allPositions.reduce((max, pos) => Math.max(max, pos.y + NODE_H), PAD);
    const height = Math.max(maxNodeBottom, belowLanes.length > 0 ? Math.max(...belowLanes) + topOffset : 0) + PAD;
    const maxEntryBySourceSide = buildMaxEntryBySourceSide(rawEdges, bypassByKey);

    const edges: RoutedEdge[] = rawEdges.map((edge) => {
        const fromId = edge.fromPos.track.id;
        const toId = edge.toPos.track.id;
        const pairKey = `${fromId}:${toId}`;
        const fromX = edge.fromPos.x + NODE_W;
        const fromY = (sourceYByKey.get(edge.key) ?? getNodeCenter(edge.fromPos, 'right').y) + topOffset;
        let baseToY = masterTargetY.get(edge.key) ?? getNodeCenter(edge.toPos, 'left').y;
        if (!masterTargetY.has(edge.key) && outputTargets.has(pairKey) && sendTargets.has(pairKey)) {
            baseToY += edge.variant === 'output' ? PARALLEL_EDGE_OFFSET : -PARALLEL_EDGE_OFFSET;
        }
        const route = bypassByKey.get(edge.key);
        const maxEntryX = maxEntryBySourceSide.get(`${fromX}:${edge.side}`) ?? fromX;
        return {
            key: edge.key,
            variant: edge.variant,
            from: { x: fromX, y: fromY },
            to: { x: edge.toPos.x, y: baseToY + topOffset },
            label: edge.label,
            labelX: edge.variant === 'send' ? (Math.max(fromX, maxEntryX) + edge.toPos.x) / 2 : undefined,
            bypass: route ? { ...route, laneY: route.laneY + topOffset } : undefined,
            highlighted: params.isConnectedToSelected(fromId) || params.isConnectedToSelected(toId),
        };
    });

    return { allPositions, edges, width, height };
}

function clampRadius(lenA: number, lenB: number): number {
    return Math.min(BYPASS_CORNER_R, Math.abs(lenA) / 2, Math.abs(lenB) / 2);
}

function buildBypassPath(from: Point, to: Point, bypass: BypassRoute): string {
    const { xEntry, xExit, laneY } = bypass;
    const flatEntry = Math.abs(from.y - laneY) < 1;
    const flatExit = Math.abs(laneY - to.y) < 1;
    if (flatEntry && flatExit) {
        return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
    }

    const parts: string[] = [`M ${from.x} ${from.y}`];
    if (!flatEntry) {
        const dy1 = laneY > from.y ? 1 : -1;
        const r1 = clampRadius(xEntry - from.x, laneY - from.y);
        const r2 = clampRadius(xExit - xEntry, laneY - from.y);
        parts.push(
            `L ${xEntry - r1} ${from.y}`,
            `Q ${xEntry} ${from.y}, ${xEntry} ${from.y + dy1 * r1}`,
            `L ${xEntry} ${laneY - dy1 * r2}`,
            `Q ${xEntry} ${laneY}, ${xEntry + r2} ${laneY}`
        );
    }
    if (flatExit) {
        parts.push(`L ${to.x} ${to.y}`);
        return parts.join(' ');
    }
    const dy2 = to.y > laneY ? 1 : -1;
    const r3 = clampRadius(flatEntry ? xExit - from.x : xExit - xEntry, to.y - laneY);
    const r4 = clampRadius(to.x - xExit, to.y - laneY);
    parts.push(
        `L ${xExit - r3} ${laneY}`,
        `Q ${xExit} ${laneY}, ${xExit} ${laneY + dy2 * r3}`,
        `L ${xExit} ${to.y - dy2 * r4}`,
        `Q ${xExit} ${to.y}, ${xExit + r4} ${to.y}`,
        `L ${to.x} ${to.y}`
    );
    return parts.join(' ');
}

const TrackNode = ({
    pos,
    isSelected,
    isHidden,
}: {
    pos: NodePosition;
    isSelected: boolean;
    isHidden: boolean;
}): ReactElement => {
    const fill = KIND_FILLS[pos.track.kind] ?? resolveToken('--color-text-tertiary', '#737373');

    return (
        <g
            className={isHidden ? 'cursor-pointer opacity-50' : 'cursor-pointer'}
            onClick={() => {
                selectTrackRevealingHidden(pos.track.id);
            }}
            role="button"
            tabIndex={0}
            aria-label={`Select ${pos.track.name}${isHidden ? ' (hidden)' : ''}`}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    selectTrackRevealingHidden(pos.track.id);
                }
            }}
        >
            <rect
                x={pos.x}
                y={pos.y}
                width={NODE_W}
                height={NODE_H}
                rx={4}
                fill={fill}
                fillOpacity={0.15}
                stroke={isSelected ? resolveToken('--color-text-primary', '#eaeaea') : fill}
                strokeWidth={isSelected ? 2 : 1}
            />
            <text
                x={pos.x + NODE_W / 2}
                y={pos.y + NODE_H / 2}
                textAnchor="middle"
                dominantBaseline="central"
                className="fill-foreground text-[9px] pointer-events-none select-none"
            >
                {pos.track.name.length > 12 ? `${pos.track.name.slice(0, 11)}…` : pos.track.name}
            </text>
        </g>
    );
};

const ConnectionLine = ({ edge }: { edge: RoutedEdge }): ReactElement => {
    const strokeColor = (() => {
        if (edge.variant === 'sidechain') {
            return resolveToken('--color-state-record', '#c45040');
        }
        if (edge.highlighted) {
            return resolveToken('--color-text-primary', '#eaeaea');
        }
        return resolveToken('--color-text-tertiary', '#737373');
    })();

    const dashArray = (() => {
        if (edge.variant === 'output') {
            return undefined;
        }
        if (edge.variant === 'send') {
            return '4 3';
        }
        return '2 3';
    })();

    const midX = (edge.from.x + edge.to.x) / 2;
    let path = `M ${edge.from.x} ${edge.from.y} C ${midX} ${edge.from.y}, ${midX} ${edge.to.y}, ${edge.to.x} ${edge.to.y}`;
    if (edge.bypass) {
        path = buildBypassPath(edge.from, edge.to, edge.bypass);
    }
    const labelX = edge.labelX ?? midX;

    return (
        <g>
            <path
                d={path}
                fill="none"
                stroke={strokeColor}
                strokeWidth={edge.highlighted ? 1.5 : 1}
                strokeDasharray={dashArray}
                opacity={edge.highlighted ? 1 : 0.5}
            />
            {edge.label ? (
                <text
                    x={labelX}
                    y={(edge.from.y + edge.to.y) / 2 - 6}
                    textAnchor="middle"
                    className="fill-muted-foreground text-[10px] pointer-events-none select-none"
                >
                    {edge.label}
                </text>
            ) : null}
        </g>
    );
};

function isTrackConnectedToSelected(
    trackId: string,
    selectedTrackId: string | null,
    tracks: Track[],
    sidechainRoutes: RoutingSidechainRoute[]
): boolean {
    if (!selectedTrackId) {
        return false;
    }
    if (trackId === selectedTrackId) {
        return true;
    }
    const selectedTrack = tracks.find((time) => time.id === selectedTrackId);
    if (!selectedTrack) {
        return false;
    }
    if (selectedTrack.outputId === trackId || selectedTrack.sends.some((s) => s.busId === trackId)) {
        return true;
    }
    const track = tracks.find((time) => time.id === trackId);
    if (track && (track.outputId === selectedTrackId || track.sends.some((s) => s.busId === selectedTrackId))) {
        return true;
    }
    return sidechainRoutes.some(
        (r) =>
            (r.sourceTrackId === selectedTrackId && r.targetTrackId === trackId) ||
            (r.targetTrackId === selectedTrackId && r.sourceTrackId === trackId)
    );
}

export const RoutingGraph = (): ReactElement => {
    const state = useStore<RoutingTrackState>(trackStore, defaultTrackState);
    // §201.1 — subscribe reactively so adding/removing a sidechain
    // route re-renders the graph instead of showing stale connections.
    const sidechainState = useStore(sidechainStore, defaultSidechainStoreState);

    const { tracks, selectedTrackId } = state;
    const sidechainRoutes: RoutingSidechainRoute[] = sidechainState.routes;

    const hiddenTrackIds = getHiddenTrackIds(tracks);
    const isConnectedToSelected = (trackId: string): boolean =>
        isTrackConnectedToSelected(trackId, selectedTrackId, tracks, sidechainRoutes);

    const { allPositions, edges, width, height } = routeGraph({ tracks, sidechainRoutes, isConnectedToSelected });

    if (tracks.length === 0) {
        return (
            <DawDiagramFrame title="Routing graph" className="h-full">
                <Row justify="center" className="h-full p-4">
                    <div className="max-w-xs">
                        <DawEmptyState
                            title="No routing to display"
                            description="Add tracks or buses to inspect the project signal graph."
                        />
                    </div>
                </Row>
            </DawDiagramFrame>
        );
    }

    return (
        <DawDiagramFrame
            title="Routing graph"
            className="h-full"
            viewportClassName="p-3"
            footer={
                <Row wrap gap={4} className="text-[10px] text-muted-foreground">
                    <Row gap={2}>
                        <span className="h-px w-4 bg-muted-foreground/70" />
                        Output
                    </Row>
                    <Row gap={2}>
                        <span className="h-px w-4 border-t border-dashed border-muted-foreground/70" />
                        Send
                    </Row>
                    <Row gap={2}>
                        <span className="h-px w-4 border-t border-dashed border-[var(--color-state-record)]/80" />
                        Sidechain
                    </Row>
                </Row>
            }
        >
            <div className="overflow-x-auto">
                <svg
                    viewBox={`0 0 ${width} ${height}`}
                    className="min-w-[420px]"
                    role="img"
                    aria-label="Signal routing graph"
                    data-testid="routing-graph"
                >
                    {edges.map((edge) => (
                        <ConnectionLine key={edge.key} edge={edge} />
                    ))}

                    {allPositions.map((pos) => (
                        <TrackNode
                            key={pos.track.id}
                            pos={pos}
                            isSelected={pos.track.id === selectedTrackId}
                            isHidden={hiddenTrackIds.has(pos.track.id)}
                        />
                    ))}
                </svg>
            </div>
        </DawDiagramFrame>
    );
};
