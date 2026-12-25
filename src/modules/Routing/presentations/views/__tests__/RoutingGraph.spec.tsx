import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Send, type Track } from '../../../models/TrackViewTypes';
import { RoutingGraph } from '../RoutingGraph';

type RoutingTrackState = { tracks: Track[]; selectedTrackId: string | null };
type RoutingSidechainState = { routes: { id: string; sourceTrackId: string; targetTrackId: string }[] };

type Mocks = {
    trackState: RoutingTrackState;
    sidechainState: RoutingSidechainState;
    selectTrackRevealingHidden: ReturnType<typeof vi.fn>;
};

const mocks = vi.hoisted((): Mocks => ({
    trackState: { tracks: [], selectedTrackId: null },
    sidechainState: { routes: [] },
    selectTrackRevealingHidden: vi.fn(),
}));

// Both stores are read via `useStore(store, default)` directly (no shared
// hook), so the mock below tags each store with an `__id` and branches on it —
// the pattern already used for multi-store views (see ModulationMatrix.spec.tsx).
vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: { __id: 'track' },
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    selectTrackRevealingHidden: mocks.selectTrackRevealingHidden,
    getHiddenTrackIds: (tracks: { id: string; hidden: boolean }[]) =>
        new Set(tracks.filter((item) => item.hidden).map((item) => item.id)),
}));

vi.mock('../../../stores/sidechainStore', () => ({
    sidechainStore: { __id: 'sidechain' },
    defaultSidechainStoreState: { routes: [] },
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: { __id?: string }, defaultValue: unknown) => {
        if (store.__id === 'track') {
            return mocks.trackState;
        }
        if (store.__id === 'sidechain') {
            return mocks.sidechainState;
        }
        return defaultValue;
    }),
}));

function track(overrides: Partial<Track> & { id: string }): Track {
    return {
        name: overrides.id,
        kind: 'audio',
        color: '#123456',
        sends: [],
        outputId: 'master',
        parentId: null,
        hidden: false,
        ...overrides,
    };
}

function send(overrides: Partial<Send> & { busId: string }): Send {
    return { level: 1, preFader: false, ...overrides };
}

type Point = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };
type ViewBox = { minX: number; minY: number; width: number; height: number };
type EdgeVariant = 'output' | 'send' | 'sidechain';

const SAMPLES_PER_SEGMENT = 32;
const BUS_CLEARANCE_PX = 4;
const LABEL_CLEARANCE_PX = 8;
const PARALLEL_EDGE_SEPARATION_PX = 4;

function readNumericAttr(el: Element, name: string): number {
    const raw = el.getAttribute(name);
    if (raw === null) {
        throw new Error(`Missing numeric attribute "${name}" on <${el.tagName}>`);
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
        throw new TypeError(`Non-finite attribute "${name}=${raw}" on <${el.tagName}>`);
    }
    return value;
}

function getViewBox(svg: Element): ViewBox {
    const raw = svg.getAttribute('viewBox');
    if (!raw) {
        throw new Error('Missing viewBox attribute on SVG');
    }
    const [minX, minY, width, height] = raw.trim().split(/\s+/).map(Number);
    if (
        minX === undefined ||
        minY === undefined ||
        width === undefined ||
        height === undefined ||
        !Number.isFinite(minX) ||
        !Number.isFinite(minY) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height)
    ) {
        throw new Error(`Invalid viewBox "${raw}"`);
    }
    return { minX, minY, width, height };
}

function getNodeRect(ariaLabel: string): Rect {
    const node = screen.getByRole('button', { name: ariaLabel });
    const rect = node.querySelector('rect');
    if (!rect) {
        throw new Error(`No <rect> found inside node "${ariaLabel}"`);
    }
    return {
        x: readNumericAttr(rect, 'x'),
        y: readNumericAttr(rect, 'y'),
        width: readNumericAttr(rect, 'width'),
        height: readNumericAttr(rect, 'height'),
    };
}

function sampleCubic(p0: Point, p1: Point, p2: Point, p3: Point, steps: number): Point[] {
    const points: Point[] = [];
    for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        const mt = 1 - t;
        points.push({
            x: mt ** 3 * p0.x + 3 * mt ** 2 * t * p1.x + 3 * mt * t ** 2 * p2.x + t ** 3 * p3.x,
            y: mt ** 3 * p0.y + 3 * mt ** 2 * t * p1.y + 3 * mt * t ** 2 * p2.y + t ** 3 * p3.y,
        });
    }
    return points;
}

function sampleQuad(p0: Point, p1: Point, p2: Point, steps: number): Point[] {
    const points: Point[] = [];
    for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        const mt = 1 - t;
        points.push({
            x: mt ** 2 * p0.x + 2 * mt * t * p1.x + t ** 2 * p2.x,
            y: mt ** 2 * p0.y + 2 * mt * t * p1.y + t ** 2 * p2.y,
        });
    }
    return points;
}

function sampleLine(p0: Point, p1: Point, steps: number): Point[] {
    const points: Point[] = [];
    for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        points.push({
            x: p0.x + (p1.x - p0.x) * t,
            y: p0.y + (p1.y - p0.y) * t,
        });
    }
    return points;
}

function takeCoord(tokens: string[], index: number, cmd: string): number {
    const token = tokens[index];
    const num = Number(token);
    if (token === undefined || !Number.isFinite(num)) {
        throw new Error(`Invalid coordinate for SVG command "${cmd}" at token index ${index}`);
    }
    return num;
}

function firstPoint(points: Point[]): Point {
    const point = points[0];
    if (!point) {
        throw new Error('Expected at least one sampled SVG path point');
    }
    return point;
}

function samplePathPoints(d: string): Point[] {
    const tokens = d.match(/[MLQC]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
    if (!tokens || tokens.length === 0) {
        throw new Error(`Could not parse SVG path "${d}"`);
    }

    const points: Point[] = [];
    let current: Point = { x: 0, y: 0 };
    let i = 0;

    while (i < tokens.length) {
        const cmd = tokens[i];
        i += 1;
        if (cmd === undefined) {
            break;
        }

        if (cmd === 'M') {
            const x = takeCoord(tokens, i, cmd);
            const y = takeCoord(tokens, i + 1, cmd);
            i += 2;
            current = { x, y };
            points.push(current);
            continue;
        }
        if (cmd === 'L') {
            const x = takeCoord(tokens, i, cmd);
            const y = takeCoord(tokens, i + 1, cmd);
            i += 2;
            const end = { x, y };
            points.push(...sampleLine(current, end, SAMPLES_PER_SEGMENT));
            current = end;
            continue;
        }
        if (cmd === 'Q') {
            const cx = takeCoord(tokens, i, cmd);
            const cy = takeCoord(tokens, i + 1, cmd);
            const x = takeCoord(tokens, i + 2, cmd);
            const y = takeCoord(tokens, i + 3, cmd);
            i += 4;
            const end = { x, y };
            points.push(...sampleQuad(current, { x: cx, y: cy }, end, SAMPLES_PER_SEGMENT));
            current = end;
            continue;
        }
        if (cmd === 'C') {
            const c1x = takeCoord(tokens, i, cmd);
            const c1y = takeCoord(tokens, i + 1, cmd);
            const c2x = takeCoord(tokens, i + 2, cmd);
            const c2y = takeCoord(tokens, i + 3, cmd);
            const x = takeCoord(tokens, i + 4, cmd);
            const y = takeCoord(tokens, i + 5, cmd);
            i += 6;
            const end = { x, y };
            points.push(...sampleCubic(current, { x: c1x, y: c1y }, { x: c2x, y: c2y }, end, SAMPLES_PER_SEGMENT));
            current = end;
            continue;
        }

        throw new Error(`Unsupported SVG path command "${cmd}" in "${d}"`);
    }

    return points;
}

function isPointInsideExpandedRect(point: Point, rect: Rect, margin: number): boolean {
    return (
        point.x > rect.x - margin &&
        point.x < rect.x + rect.width + margin &&
        point.y > rect.y - margin &&
        point.y < rect.y + rect.height + margin
    );
}

function minDistancePointToPath(point: Point, pathPoints: Point[]): number {
    let minDist = Infinity;
    for (const candidate of pathPoints) {
        const dist = Math.hypot(point.x - candidate.x, point.y - candidate.y);
        if (dist < minDist) {
            minDist = dist;
        }
    }
    return minDist;
}

function minDistanceInXRange(pathA: Point[], pathB: Point[], minX: number, maxX: number): number {
    const aInRange = pathA.filter((pt) => pt.x >= minX && pt.x <= maxX);
    const bInRange = pathB.filter((pt) => pt.x >= minX && pt.x <= maxX);
    if (aInRange.length === 0 || bInRange.length === 0) {
        throw new Error(`No sampled path points in x range [${minX}, ${maxX}]`);
    }
    let minDist = Infinity;
    for (const pt of aInRange) {
        const dist = minDistancePointToPath(pt, bInRange);
        if (dist < minDist) {
            minDist = dist;
        }
    }
    return minDist;
}

function getEdgeVariant(path: SVGPathElement): EdgeVariant {
    const dash = path.getAttribute('stroke-dasharray');
    if (dash === '4 3') {
        return 'send';
    }
    if (dash === '2 3') {
        return 'sidechain';
    }
    return 'output';
}

function isOnNodeEdge(point: Point, rect: Rect, side: 'left' | 'right'): boolean {
    const expectedX = side === 'right' ? rect.x + rect.width : rect.x;
    return Math.abs(point.x - expectedX) <= 1 && point.y >= rect.y && point.y <= rect.y + rect.height;
}

function findEdgePoints(container: HTMLElement, variant: EdgeVariant, fromRect: Rect, toRect: Rect): Point[] {
    const paths = Array.from(container.querySelectorAll<SVGPathElement>('svg path'));
    const match = paths.find((path) => {
        if (getEdgeVariant(path) !== variant) {
            return false;
        }
        const d = path.getAttribute('d');
        if (!d) {
            return false;
        }
        const points = samplePathPoints(d);
        const start = points[0];
        const end = points[points.length - 1];
        if (!start || !end) {
            return false;
        }
        return isOnNodeEdge(start, fromRect, 'right') && isOnNodeEdge(end, toRect, 'left');
    });

    if (!match) {
        throw new Error(`Could not find ${variant} path connecting requested nodes`);
    }
    return samplePathPoints(match.getAttribute('d') ?? '');
}

function expectPointsInsideViewBox(points: Point[], viewBox: ViewBox): void {
    for (const point of points) {
        expect(point.x).toBeGreaterThanOrEqual(viewBox.minX);
        expect(point.x).toBeLessThanOrEqual(viewBox.minX + viewBox.width);
        expect(point.y).toBeGreaterThanOrEqual(viewBox.minY);
        expect(point.y).toBeLessThanOrEqual(viewBox.minY + viewBox.height);
    }
}

describe('RoutingGraph', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.trackState = { tracks: [], selectedTrackId: null };
        mocks.sidechainState = { routes: [] };
    });

    it('renders the empty state when there are no tracks', () => {
        render(<RoutingGraph />);

        expect(screen.getByText('No routing to display')).toBeInTheDocument();
        expect(screen.queryByRole('img', { name: 'Signal routing graph' })).not.toBeInTheDocument();
    });

    it('renders one node per track and truncates long names', () => {
        mocks.trackState = {
            tracks: [
                track({ id: 't1', name: 'Kick' }),
                track({ id: 't2', name: 'A Very Long Track Name Indeed', outputId: 'master' }),
            ],
            selectedTrackId: null,
        };

        render(<RoutingGraph />);

        expect(screen.getAllByRole('button')).toHaveLength(2);
        expect(screen.getByText('Kick')).toBeInTheDocument();
        expect(screen.getByText('A Very Long…')).toBeInTheDocument();
    });

    it('skips the output connection when the destination cannot be resolved and there is no master', () => {
        mocks.trackState = {
            tracks: [track({ id: 't1', name: 'Orphan', outputId: 'nowhere' })],
            selectedTrackId: null,
        };

        const { container } = render(<RoutingGraph />);

        expect(container.querySelectorAll('path')).toHaveLength(0);
    });

    it('renders send connections only for positive levels resolvable to a real bus, labelled with level and pre-fader flag', () => {
        mocks.trackState = {
            tracks: [
                track({
                    id: 'src',
                    name: 'Source',
                    outputId: 'bus',
                    sends: [
                        send({ busId: 'bus', level: 0.3, preFader: true }),
                        send({ busId: 'bus', level: 0 }), // filtered: level is 0
                        send({ busId: 'ghost', level: 0.9 }), // filtered: no such bus
                    ],
                }),
                track({ id: 'bus', name: 'Bus', kind: 'bus', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };

        const { container } = render(<RoutingGraph />);

        // One output connection (src -> bus, bus -> master) plus exactly one send line.
        expect(container.querySelectorAll('path')).toHaveLength(3);
        expect(screen.getByText('30% pre')).toBeInTheDocument();
    });

    it('renders a sidechain connection between the routed tracks', () => {
        mocks.trackState = {
            tracks: [
                track({ id: 'a', name: 'A', outputId: 'master' }),
                track({ id: 'b', name: 'B', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };
        mocks.sidechainState = { routes: [{ id: 'sc1', sourceTrackId: 'a', targetTrackId: 'b' }] };

        const { container } = render(<RoutingGraph />);

        // 2 output connections (a -> master, b -> master) + 1 sidechain connection.
        expect(container.querySelectorAll('path')).toHaveLength(3);
        expect(container.querySelectorAll('path[stroke-dasharray="2 3"]')).toHaveLength(1);
    });

    it('highlights connections that touch the selected track and leaves unrelated ones dim', () => {
        mocks.trackState = {
            tracks: [
                track({ id: 'kick', name: 'Kick', outputId: 'drums-bus' }),
                track({ id: 'drums-bus', name: 'Drums Bus', kind: 'bus', outputId: 'master' }),
                track({ id: 'util-bus', name: 'Util Bus', kind: 'bus', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: 'kick',
        };

        const { container } = render(<RoutingGraph />);

        // kick -> drums-bus and drums-bus -> master both touch the selected
        // track (directly, then via its resolved output), util-bus -> master
        // touches neither.
        expect(container.querySelectorAll('path[opacity="1"]')).toHaveLength(2);
        expect(container.querySelectorAll('path[opacity="0.5"]')).toHaveLength(1);
    });

    it('marks the selected node with a thicker stroke than unselected nodes', () => {
        mocks.trackState = {
            tracks: [
                track({ id: 't1', name: 'Selected', outputId: 'master' }),
                track({ id: 't2', name: 'Other', outputId: 'master' }),
            ],
            selectedTrackId: 't1',
        };

        const { container } = render(<RoutingGraph />);

        expect(container.querySelectorAll('rect[stroke-width="2"]')).toHaveLength(1);
        expect(container.querySelectorAll('rect[stroke-width="1"]')).toHaveLength(1);
    });

    it('selects a track on click and on Enter/Space keydown', () => {
        mocks.trackState = {
            tracks: [track({ id: 't1', name: 'Kick', outputId: 'master' })],
            selectedTrackId: null,
        };

        render(<RoutingGraph />);
        const node = screen.getByRole('button', { name: 'Select Kick' });

        fireEvent.click(node);
        expect(mocks.selectTrackRevealingHidden).toHaveBeenCalledWith('t1');

        mocks.selectTrackRevealingHidden.mockClear();
        fireEvent.keyDown(node, { key: 'Enter' });
        expect(mocks.selectTrackRevealingHidden).toHaveBeenCalledWith('t1');

        mocks.selectTrackRevealingHidden.mockClear();
        fireEvent.keyDown(node, { key: ' ' });
        expect(mocks.selectTrackRevealingHidden).toHaveBeenCalledWith('t1');
    });

    it('marks a hidden track node as hidden and still selects that track on click', () => {
        mocks.trackState = {
            tracks: [track({ id: 't1', name: 'Kick' }), track({ id: 't2', name: 'Snare', hidden: true })],
            selectedTrackId: null,
        };

        render(<RoutingGraph />);

        expect(screen.getByRole('button', { name: 'Select Kick' })).toBeInTheDocument();
        const hiddenNode = screen.getByRole('button', { name: 'Select Snare (hidden)' });
        expect(hiddenNode).toHaveClass('opacity-50');

        fireEvent.click(hiddenNode);

        expect(mocks.selectTrackRevealingHidden).toHaveBeenCalledWith('t2');
    });

    it.each(['analog-kit', 'bass'] as const)(
        'routes direct-to-master outputs clear of Bus 1 and separates send edge and label (selected: %s)',
        (selectedTrackId) => {
            mocks.trackState = {
                tracks: [
                    track({
                        id: 'analog-kit',
                        name: 'Analog Kit',
                        kind: 'midi',
                        outputId: 'master',
                        sends: [send({ busId: 'bus-1', level: 0.5, preFader: true })],
                    }),
                    track({ id: 'bass', name: 'Bass', kind: 'midi', outputId: 'master' }),
                    track({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' }),
                    track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
                ],
                selectedTrackId,
            };

            const { container } = render(<RoutingGraph />);
            const analogRect = getNodeRect('Select Analog Kit');
            const bassRect = getNodeRect('Select Bass');
            const bus1Rect = getNodeRect('Select Bus 1');
            const masterRect = getNodeRect('Select Master');

            const analogOut = findEdgePoints(container, 'output', analogRect, masterRect);
            const bassOut = findEdgePoints(container, 'output', bassRect, masterRect);
            const analogSend = findEdgePoints(container, 'send', analogRect, bus1Rect);

            const hitsBusAnalog = analogOut.filter((pt) => isPointInsideExpandedRect(pt, bus1Rect, BUS_CLEARANCE_PX));
            const hitsBusBass = bassOut.filter((pt) => isPointInsideExpandedRect(pt, bus1Rect, BUS_CLEARANCE_PX));
            expect(hitsBusAnalog).toHaveLength(0);
            expect(hitsBusBass).toHaveLength(0);

            expect(Math.abs(firstPoint(analogSend).y - firstPoint(analogOut).y)).toBeGreaterThanOrEqual(
                PARALLEL_EDGE_SEPARATION_PX
            );
            const gapDistance = minDistanceInXRange(analogSend, analogOut, analogRect.x + analogRect.width, bus1Rect.x);
            expect(gapDistance).toBeGreaterThanOrEqual(PARALLEL_EDGE_SEPARATION_PX);

            const sendLabel = screen.getByText('50% pre');
            const labelAnchor: Point = {
                x: readNumericAttr(sendLabel, 'x'),
                y: readNumericAttr(sendLabel, 'y'),
            };
            expect(minDistancePointToPath(labelAnchor, analogOut)).toBeGreaterThanOrEqual(LABEL_CLEARANCE_PX);
        }
    );

    it('routes multiple source-to-master outputs around multiple buses and stays inside viewBox', () => {
        mocks.trackState = {
            tracks: [
                track({
                    id: 's1',
                    name: 'S1',
                    outputId: 'master',
                    sends: [send({ busId: 'bus-1', level: 0.4 })],
                }),
                track({
                    id: 's2',
                    name: 'S2',
                    outputId: 'master',
                    sends: [send({ busId: 'bus-2', level: 0.6 })],
                }),
                track({ id: 's3', name: 'S3', outputId: 'master' }),
                track({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' }),
                track({ id: 'bus-2', name: 'Bus 2', kind: 'bus', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };

        const { container } = render(<RoutingGraph />);
        const svg = screen.getByRole('img', { name: 'Signal routing graph' });
        const viewBox = getViewBox(svg);
        const masterRect = getNodeRect('Select Master');
        const busRects = [getNodeRect('Select Bus 1'), getNodeRect('Select Bus 2')];
        const sourceRects = [getNodeRect('Select S1'), getNodeRect('Select S2'), getNodeRect('Select S3')];

        for (const sourceRect of sourceRects) {
            const outputPoints = findEdgePoints(container, 'output', sourceRect, masterRect);
            for (const busRect of busRects) {
                const hits = outputPoints.filter((pt) => isPointInsideExpandedRect(pt, busRect, BUS_CLEARANCE_PX));
                expect(hits).toHaveLength(0);
            }
        }

        const allPaths = Array.from(container.querySelectorAll('svg path'));
        for (const path of allPaths) {
            expectPointsInsideViewBox(samplePathPoints(path.getAttribute('d') ?? ''), viewBox);
        }
    });

    it('routes a sidechain spanning the bus column clear of Bus 1 and within viewBox', () => {
        mocks.trackState = {
            tracks: [
                track({ id: 's1', name: 'S1', kind: 'midi', outputId: 'master' }),
                track({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };
        mocks.sidechainState = { routes: [{ id: 'sc-1', sourceTrackId: 's1', targetTrackId: 'master' }] };

        const { container } = render(<RoutingGraph />);
        const svg = screen.getByRole('img', { name: 'Signal routing graph' });
        const viewBox = getViewBox(svg);
        const s1Rect = getNodeRect('Select S1');
        const bus1Rect = getNodeRect('Select Bus 1');
        const masterRect = getNodeRect('Select Master');

        const sidechainPoints = findEdgePoints(container, 'sidechain', s1Rect, masterRect);
        const hits = sidechainPoints.filter((pt) => isPointInsideExpandedRect(pt, bus1Rect, BUS_CLEARANCE_PX));
        expect(hits).toHaveLength(0);
        expectPointsInsideViewBox(sidechainPoints, viewBox);
    });

    it('separates output and send paths vertically when a source targets and sends to the same bus', () => {
        mocks.trackState = {
            tracks: [
                track({
                    id: 'src',
                    name: 'Source',
                    outputId: 'bus',
                    sends: [send({ busId: 'bus', level: 0.5 })],
                }),
                track({ id: 'bus', name: 'Bus', kind: 'bus', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };

        const { container } = render(<RoutingGraph />);
        const srcRect = getNodeRect('Select Source');
        const busRect = getNodeRect('Select Bus');

        const outputPoints = findEdgePoints(container, 'output', srcRect, busRect);
        const sendPoints = findEdgePoints(container, 'send', srcRect, busRect);

        expect(Math.abs(firstPoint(outputPoints).y - firstPoint(sendPoints).y)).toBeGreaterThanOrEqual(
            PARALLEL_EDGE_SEPARATION_PX
        );
        const gapDistance = minDistanceInXRange(outputPoints, sendPoints, srcRect.x + srcRect.width, busRect.x);
        expect(gapDistance).toBeGreaterThanOrEqual(PARALLEL_EDGE_SEPARATION_PX);
    });

    it('keeps viewBox compact and paths inside bounds when there are no buses', () => {
        mocks.trackState = {
            tracks: [
                track({ id: 's1', name: 'S1', outputId: 'master' }),
                track({ id: 's2', name: 'S2', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };

        const { container } = render(<RoutingGraph />);
        const svg = screen.getByRole('img', { name: 'Signal routing graph' });
        const viewBox = getViewBox(svg);

        // Two rows (32px each) with 12px row gap and 16px top/bottom padding = 108px.
        expect(viewBox.height).toBeLessThanOrEqual(120);

        const allPaths = Array.from(container.querySelectorAll('svg path'));
        for (const path of allPaths) {
            expectPointsInsideViewBox(samplePathPoints(path.getAttribute('d') ?? ''), viewBox);
        }
    });

    it('scales bypass exit riser spacing and scopes send label shift by side in a dense graph', () => {
        mocks.trackState = {
            tracks: [
                track({
                    id: 's0',
                    name: 'S0',
                    outputId: 'master',
                    sends: [send({ busId: 'bus-1', level: 1, preFader: true })],
                }),
                track({ id: 's1', name: 'S1', outputId: 'master' }),
                track({ id: 's2', name: 'S2', outputId: 'master' }),
                track({ id: 's3', name: 'S3', outputId: 'master' }),
                track({ id: 's4', name: 'S4', outputId: 'master' }),
                track({ id: 's5', name: 'S5', outputId: 'master' }),
                track({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' }),
                track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
            ],
            selectedTrackId: null,
        };

        const { container } = render(<RoutingGraph />);
        const bus1Rect = getNodeRect('Select Bus 1');
        const masterRect = getNodeRect('Select Master');
        const exitMinX = bus1Rect.x + bus1Rect.width;
        const exitMaxX = masterRect.x - 1;

        const belowExitXs = new Set<string>();
        for (const name of ['S1', 'S2', 'S3', 'S4', 'S5']) {
            const sourceRect = getNodeRect(`Select ${name}`);
            const points = findEdgePoints(container, 'output', sourceRect, masterRect);
            const riserPoint = points.find((pt, idx) => {
                if (idx === 0 || pt.x <= exitMinX || pt.x >= exitMaxX) {
                    return false;
                }
                const prev = points[idx - 1];
                if (!prev) {
                    return false;
                }
                return Math.abs(pt.x - prev.x) < 0.01 && Math.abs(pt.y - prev.y) > 0.1;
            });
            expect(riserPoint).toBeDefined();
            belowExitXs.add(riserPoint?.x.toFixed(2) ?? '');
        }
        expect(belowExitXs.size).toBe(5);

        const sendLabel = screen.getByText('100% pre');
        expect(readNumericAttr(sendLabel, 'x')).toBeLessThanOrEqual(165);
    });
});
