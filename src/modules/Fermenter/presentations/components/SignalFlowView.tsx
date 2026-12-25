/**
 * Signal Flow View — interactive audio path visualization.
 * Shows the complete audio path from generators through effects to output.
 * Each node is interactive — clicking opens its controls in the inspector.
 */
import { type MouseEvent, type ReactElement, useEffect, useRef, useState } from 'react';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { DawDiagramFrame } from '#/components/daw/DawDiagramFrame';
import { Button } from '#/components/ui/button';
import { resolveToken } from '#/utils/UI/resolveToken';

import { ENGINE_NAMES, FILTER_MODEL_NAMES, WARP_MODE_NAMES, type FermenterPatch } from '../../models/FermenterPatch';
import { appliedWarp } from '../../models/FermenterWarp';

import type { FermenterSection } from './SectionNav';

type SignalFlowDestination = Extract<FermenterSection, 'osc' | 'filter' | 'fx'>;

type SignalFlowViewProps = {
    patch: FermenterPatch;
    numLayers: number;
    activeLayer: number;
    onSelectSection: (section: SignalFlowDestination) => void;
};

const PAD_X = 10;
const PAD_Y = 10;
const NODE_W = 90;
const NODE_H = 34;
const SMALL_NODE_H = 28;
const GAP_X = 16;
const LAYER_GAP_Y = 6;
const ROW_GAP_Y = 24;
const BRANCH_GAP_Y = 18;
const BUS_LEFT_X = 4;
const BUS_RIGHT_PAD = 6;
const SCROLL_STEP_PX = 220;
const ARROW_SIZE = 3.5;

const LABEL_FONT = '600 10px system-ui, -apple-system, sans-serif';
const SUBTITLE_FONT = '500 9px system-ui, -apple-system, sans-serif';
const DASH_PATTERN: number[] = [3, 2];

const CANVAS_ARIA_LABEL =
    'Fermenter signal flow diagram: layers through warp, filter, voice FX, distortion, compressor, reverb, EQ, width, and master, with parallel delay, chorus, and phaser send branch';

/** Map signal flow node sections to the actual SectionNav section IDs */
const SECTION_MAP = {
    osc: 'osc',
    warp: 'osc',
    filter: 'filter',
    voicefx: 'fx',
    dist: 'fx',
    comp: 'fx',
    reverb: 'fx',
    eq: 'fx',
    delay: 'fx',
    chorus: 'fx',
    phaser: 'fx',
    width: 'fx',
    master: 'fx',
} as const satisfies Record<string, SignalFlowDestination>;

type SignalFlowNodeSection = keyof typeof SECTION_MAP;

type FlowNode = {
    label: string;
    subtitle?: string;
    active: boolean;
    color: string;
    section: SignalFlowNodeSection;
    x: number;
    y: number;
    w: number;
    h: number;
};

type FlowGraph = {
    nodes: FlowNode[];
    connections: Array<[number, number]>;
    canvasW: number;
    canvasH: number;
    row1Bottom: number;
    row2Y: number;
};

type ScrollOverflowState = { overflows: boolean; canScrollLeft: boolean; canScrollRight: boolean };
const INITIAL_SCROLL_STATE: ScrollOverflowState = { overflows: false, canScrollLeft: false, canScrollRight: false };

function colX(col: number): number {
    return PAD_X + col * (NODE_W + GAP_X);
}

function readSignalFlowPalette() {
    return {
        raisedSurface: resolveToken('--color-surface-raised', '#1c1917'),
        wellSurface: resolveToken('--color-bg-well', '#0e0c0b'),
        activeBorder: resolveToken('--color-text-secondary', '#a3a3a3'),
        inactiveBorder: resolveToken('--color-control-rail-edge', '#857e78'),
        inactiveAccent: resolveToken('--color-text-disabled', '#404040'),
        textPrimary: resolveToken('--color-text-primary', '#eaeaea'),
        textSecondary: resolveToken('--color-text-secondary', '#a3a3a3'),
        activeEdge: resolveToken('--color-text-secondary', '#a3a3a3'),
        inactiveEdge: resolveToken('--color-control-rail-edge', '#857e78'),
        cyan: resolveToken('--color-accent-cyan', '#7fb8c4'),
        mint: resolveToken('--color-accent-mint', '#7db8a0'),
        lavender: resolveToken('--color-accent-lavender', '#a89bc4'),
        peach: resolveToken('--color-accent-peach', '#c9a07a'),
        amber: resolveToken('--color-accent-amber', '#c4aa5f'),
        coral: resolveToken('--color-accent-coral', '#e07a6e'),
        master: resolveToken('--color-text-primary', '#eaeaea'),
    };
}

type SignalFlowPalette = ReturnType<typeof readSignalFlowPalette>;

type ArrowTip = {
    tipX: number;
    tipY: number;
    direction: 'right' | 'up';
};

type GraphBuilder = {
    nodes: FlowNode[];
    connections: Array<[number, number]>;
    palette: SignalFlowPalette;
};

type NodeRow = [
    section: SignalFlowNodeSection,
    col: number,
    row: 0 | 1 | 2,
    label: string,
    subtitle: string | undefined,
    active: boolean,
    color: string,
];

function appendRows(builder: GraphBuilder, rows: NodeRow[], rowY: readonly [number, number, number]): void {
    for (const [section, col, row, label, subtitle, active, color] of rows) {
        const h = row === 2 ? SMALL_NODE_H : NODE_H;
        builder.nodes.push({ label, subtitle, active, color, section, x: colX(col), y: rowY[row], w: NODE_W, h });
    }
}

function buildLayerRows(
    patch: FermenterPatch,
    numLayers: number,
    activeLayer: number,
    palette: SignalFlowPalette
): FlowNode[] {
    const colors = [palette.cyan, palette.mint, palette.peach, palette.lavender];
    return Array.from({ length: numLayers }, (_, i) => {
        const active = i === activeLayer;
        return {
            label: `Layer ${i + 1}`,
            subtitle: active ? (ENGINE_NAMES[patch.oscEngine] ?? 'WT') : '—',
            active,
            color: colors[i] ?? palette.textSecondary,
            section: 'osc' as const,
            x: colX(0),
            y: PAD_Y + i * (NODE_H + LAYER_GAP_Y),
            w: NODE_W,
            h: NODE_H,
        };
    });
}

function buildEffectRows(p: FermenterPatch, c: SignalFlowPalette): NodeRow[] {
    const pct = (v: number): string => `${Math.round(v * 100)}%`;
    const active = (cond: boolean, text: string): string => (cond ? text : 'Off');
    const warp = appliedWarp(p.warpMode, p.warpAmount);
    const eqOn = Math.abs(p.eqLowGain) > 0.1 || Math.abs(p.eqMidGain) > 0.1 || Math.abs(p.eqHighGain) > 0.1;
    const vdOn = p.voiceDrive > 0.001;
    const distOn = p.distMix > 0.001;
    const compOn = p.compMix > 0.001;
    const revOn = p.reverbMix > 0.001;
    const delOn = p.delayMix > 0.001;
    const chrOn = p.chorusMix > 0.001;
    const phOn = p.phaserMix > 0.001;
    return [
        ['warp', 1, 0, 'Warp', warp ? WARP_MODE_NAMES[warp.mode] : 'Off', warp !== null, c.peach],
        ['filter', 2, 0, 'Filter', FILTER_MODEL_NAMES[p.filterModel] ?? 'SVF', true, c.cyan],
        ['voicefx', 3, 0, 'Voice FX', active(vdOn, `Drive ${p.voiceDrive.toFixed(1)}`), vdOn, c.coral],
        ['dist', 4, 0, 'Distortion', active(distOn, pct(p.distMix)), distOn, c.coral],
        ['comp', 0, 1, 'Compressor', active(compOn, `${p.compRatio.toFixed(0)}:1`), compOn, c.lavender],
        ['reverb', 1, 1, p.reverbType === 0 ? 'Plate Rev' : 'FDN Rev', active(revOn, pct(p.reverbMix)), revOn, c.mint],
        ['eq', 2, 1, 'EQ', eqOn ? '3-Band' : 'Flat', eqOn, c.amber],
        ['width', 3, 1, 'Width', pct(p.stereoWidth), Math.abs(p.stereoWidth - 1.0) > 0.01, c.lavender],
        ['master', 4, 1, 'Master', `${(p.masterGain * 100).toFixed(0)}%`, true, c.master],
        ['delay', 0, 2, 'Delay', active(delOn, `${Math.round(p.delayTime)}ms`), delOn, c.cyan],
        ['chorus', 1, 2, 'Chorus', active(chrOn, pct(p.chorusMix)), chrOn, c.cyan],
        ['phaser', 2, 2, 'Phaser', active(phOn, pct(p.phaserMix)), phOn, c.cyan],
    ];
}

function buildNodeGraph(
    patch: FermenterPatch,
    numLayers: number,
    activeLayer: number,
    palette: SignalFlowPalette
): FlowGraph {
    const safeLayers = Math.max(1, numLayers);
    const row1Bottom = PAD_Y + safeLayers * NODE_H + (safeLayers - 1) * LAYER_GAP_Y;
    const row2Y = row1Bottom + ROW_GAP_Y;
    const row3Y = row2Y + NODE_H + BRANCH_GAP_Y;
    const builder: GraphBuilder = {
        nodes: buildLayerRows(patch, numLayers, activeLayer, palette),
        connections: [],
        palette,
    };
    const base = builder.nodes.length;
    appendRows(builder, buildEffectRows(patch, palette), [PAD_Y, row2Y, row3Y]);

    const [warp, filter, vd, dist, comp, rev, eq, width, master, del, chr, ph] = [
        base,
        base + 1,
        base + 2,
        base + 3,
        base + 4,
        base + 5,
        base + 6,
        base + 7,
        base + 8,
        base + 9,
        base + 10,
        base + 11,
    ] as const;
    for (let i = 0; i < numLayers; i++) {
        builder.connections.push([i, warp]);
    }
    builder.connections.push(
        [warp, filter],
        [filter, vd],
        [vd, dist],
        [dist, comp],
        [comp, rev],
        [rev, eq],
        [eq, width],
        [width, master],
        [dist, del],
        [del, rev],
        [del, chr],
        [chr, rev],
        [chr, ph]
    );

    return {
        nodes: builder.nodes,
        connections: builder.connections,
        canvasW: colX(4) + NODE_W + GAP_X,
        canvasH: row3Y + SMALL_NODE_H + PAD_Y,
        row1Bottom,
        row2Y,
    };
}

function drawArrowhead(ctx: CanvasRenderingContext2D, arrow: ArrowTip, color: string): void {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(arrow.tipX, arrow.tipY);
    if (arrow.direction === 'right') {
        ctx.lineTo(arrow.tipX - ARROW_SIZE, arrow.tipY - ARROW_SIZE * 0.7);
        ctx.lineTo(arrow.tipX - ARROW_SIZE, arrow.tipY + ARROW_SIZE * 0.7);
    } else {
        ctx.lineTo(arrow.tipX - ARROW_SIZE * 0.7, arrow.tipY + ARROW_SIZE);
        ctx.lineTo(arrow.tipX + ARROW_SIZE * 0.7, arrow.tipY + ARROW_SIZE);
    }
    ctx.closePath();
    ctx.fill();
}

function traceConnectionPath(
    ctx: CanvasRenderingContext2D,
    fromNode: FlowNode,
    toNode: FlowNode,
    graph: FlowGraph
): ArrowTip {
    const fromMidY = fromNode.y + fromNode.h / 2;
    const toMidY = toNode.y + toNode.h / 2;

    if (fromNode.section === 'osc' && toNode.section === 'warp') {
        const elbowX = fromNode.x + fromNode.w + GAP_X / 2;
        ctx.moveTo(fromNode.x + fromNode.w, fromMidY);
        ctx.lineTo(elbowX, fromMidY);
        ctx.lineTo(elbowX, toMidY);
        ctx.lineTo(toNode.x, toMidY);
        return { tipX: toNode.x, tipY: toMidY, direction: 'right' };
    }

    if (fromNode.section === 'dist' && toNode.section === 'comp') {
        const gutterY = graph.row1Bottom + ROW_GAP_Y / 2;
        const busRightX = fromNode.x + fromNode.w + BUS_RIGHT_PAD;
        ctx.moveTo(fromNode.x + fromNode.w, fromMidY);
        ctx.lineTo(busRightX, fromMidY);
        ctx.lineTo(busRightX, gutterY);
        ctx.lineTo(BUS_LEFT_X, gutterY);
        ctx.lineTo(BUS_LEFT_X, toMidY);
        ctx.lineTo(toNode.x, toMidY);
        return { tipX: toNode.x, tipY: toMidY, direction: 'right' };
    }

    if (fromNode.section === 'dist' && toNode.section === 'delay') {
        ctx.moveTo(BUS_LEFT_X, graph.row2Y + NODE_H / 2);
        ctx.lineTo(BUS_LEFT_X, toMidY);
        ctx.lineTo(toNode.x, toMidY);
        return { tipX: toNode.x, tipY: toMidY, direction: 'right' };
    }

    if ((fromNode.section === 'delay' || fromNode.section === 'chorus') && toNode.section === 'reverb') {
        const branchGutterY = graph.row2Y + NODE_H + BRANCH_GAP_Y / 2;
        const entryOffset = fromNode.section === 'delay' ? 0.33 : 0.67;
        const entryX = toNode.x + toNode.w * entryOffset;
        const bottomY = toNode.y + toNode.h;
        ctx.moveTo(fromNode.x + fromNode.w / 2, fromNode.y);
        ctx.lineTo(fromNode.x + fromNode.w / 2, branchGutterY);
        ctx.lineTo(entryX, branchGutterY);
        ctx.lineTo(entryX, bottomY);
        return { tipX: entryX, tipY: bottomY, direction: 'up' };
    }

    ctx.moveTo(fromNode.x + fromNode.w, fromMidY);
    ctx.lineTo(toNode.x, toMidY);
    return { tipX: toNode.x, tipY: toMidY, direction: 'right' };
}

function drawConnections(ctx: CanvasRenderingContext2D, graph: FlowGraph, palette: SignalFlowPalette): void {
    for (const activePass of [false, true]) {
        for (const [fromIdx, toIdx] of graph.connections) {
            const fromNode = graph.nodes[fromIdx];
            const toNode = graph.nodes[toIdx];
            if (!fromNode || !toNode || fromNode.active !== activePass) {
                continue;
            }
            const edgeColor = activePass ? palette.activeEdge : palette.inactiveEdge;
            ctx.strokeStyle = edgeColor;
            ctx.lineWidth = activePass ? 1.25 : 1;
            ctx.setLineDash(activePass ? [] : DASH_PATTERN);
            ctx.beginPath();
            const arrow = traceConnectionPath(ctx, fromNode, toNode, graph);
            ctx.stroke();
            ctx.setLineDash([]);
            drawArrowhead(ctx, arrow, edgeColor);
        }
    }
}

function drawFlowNode(ctx: CanvasRenderingContext2D, node: FlowNode, palette: SignalFlowPalette): void {
    ctx.globalAlpha = 1;
    ctx.fillStyle = node.active ? palette.raisedSurface : palette.wellSurface;
    ctx.beginPath();
    ctx.roundRect(node.x, node.y, node.w, node.h, 5);
    ctx.fill();

    ctx.strokeStyle = node.active ? palette.activeBorder : palette.inactiveBorder;
    ctx.lineWidth = 1;
    ctx.setLineDash(node.active ? [] : DASH_PATTERN);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = node.active ? node.color : palette.inactiveAccent;
    ctx.beginPath();
    ctx.roundRect(node.x, node.y, 3, node.h, [5, 0, 0, 5]);
    ctx.fill();

    const textCenterX = node.x + node.w / 2 + 1;
    const maxTextWidth = node.w - 10;
    const labelY = node.h >= NODE_H ? node.y + 14 : node.y + 11;
    const subtitleY = node.h >= NODE_H ? node.y + 26 : node.y + 22;

    ctx.textAlign = 'center';
    ctx.fillStyle = node.active ? palette.textPrimary : palette.textSecondary;
    ctx.font = LABEL_FONT;
    ctx.fillText(node.label, textCenterX, labelY, maxTextWidth);

    if (node.subtitle) {
        ctx.fillStyle = node.active ? node.color : palette.textSecondary;
        ctx.font = SUBTITLE_FONT;
        ctx.fillText(node.subtitle, textCenterX, subtitleY, maxTextWidth);
    }
}

function measureScrollOverflow(scroller: HTMLDivElement): ScrollOverflowState {
    const overflows = scroller.scrollWidth > scroller.clientWidth + 1;
    return {
        overflows,
        canScrollLeft: overflows && scroller.scrollLeft > 1,
        canScrollRight: overflows && scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1,
    };
}

function findHitSection(nodes: FlowNode[], mx: number, my: number): SignalFlowDestination | null {
    for (const node of nodes) {
        if (mx >= node.x && mx <= node.x + node.w && my >= node.y && my <= node.y + node.h) {
            return SECTION_MAP[node.section];
        }
    }
    return null;
}

const SignalFlowHeaderActions = ({
    scrollState,
    onScrollStep,
}: {
    scrollState: ScrollOverflowState;
    onScrollStep: (direction: -1 | 1) => void;
}): ReactElement => (
    <div className="flex items-center gap-2">
        <span className="flex items-center gap-1 text-[10px] text-text-secondary">
            <span
                aria-hidden="true"
                className="inline-block h-2 w-2 rounded-[2px] border border-text-secondary bg-surface-raised"
            />
            Active
        </span>
        <span className="flex items-center gap-1 text-[10px] text-text-secondary">
            <span
                aria-hidden="true"
                className="inline-block h-2 w-2 rounded-[2px] border border-dashed border-control-rail-edge bg-surface-inset"
            />
            Off
        </span>
        {scrollState.overflows ? (
            <div className="flex items-center gap-0.5">
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Scroll signal flow left"
                    disabled={!scrollState.canScrollLeft}
                    onClick={() => onScrollStep(-1)}
                >
                    <ChevronLeft className="size-3.5" />
                </Button>
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Scroll signal flow right"
                    disabled={!scrollState.canScrollRight}
                    onClick={() => onScrollStep(1)}
                >
                    <ChevronRight className="size-3.5" />
                </Button>
            </div>
        ) : null}
    </div>
);

function useRootThemeVersion(): number {
    const [themeVersion, setThemeVersion] = useState(0);

    useEffect(() => {
        const observer = new MutationObserver(() => {
            setThemeVersion((version) => version + 1);
        });
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style'],
        });
        return () => observer.disconnect();
    }, []);

    return themeVersion;
}

function useScrollOverflow(contentWidth: number) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const [scrollState, setScrollState] = useState<ScrollOverflowState>(INITIAL_SCROLL_STATE);

    useEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) {
            return undefined;
        }
        const sync = (): void => {
            setScrollState(measureScrollOverflow(scroller));
        };
        sync();
        if (typeof ResizeObserver === 'undefined') {
            return undefined;
        }
        const resizeObserver = new ResizeObserver(sync);
        resizeObserver.observe(scroller);
        return () => resizeObserver.disconnect();
    }, [contentWidth]);

    const handleScroll = (scroller: HTMLDivElement): void => {
        setScrollState(measureScrollOverflow(scroller));
    };

    const scrollStep = (direction: -1 | 1): void => {
        scrollRef.current?.scrollBy({ left: direction * SCROLL_STEP_PX, behavior: 'smooth' });
    };

    return { scrollRef, scrollState, handleScroll, scrollStep };
}

function paintSignalFlowCanvas(
    canvas: HTMLCanvasElement,
    patch: FermenterPatch,
    numLayers: number,
    activeLayer: number
): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }

    const currentPalette = readSignalFlowPalette();
    const currentGraph = buildNodeGraph(patch, numLayers, activeLayer, currentPalette);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = currentGraph.canvasW * dpr;
    canvas.height = currentGraph.canvasH * dpr;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, currentGraph.canvasW, currentGraph.canvasH);

    drawConnections(ctx, currentGraph, currentPalette);
    for (const node of currentGraph.nodes) {
        drawFlowNode(ctx, node, currentPalette);
    }
}

export const SignalFlowView = ({
    patch,
    numLayers,
    activeLayer,
    onSelectSection,
}: SignalFlowViewProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const themeVersion = useRootThemeVersion();

    const palette = readSignalFlowPalette();
    const graph = buildNodeGraph(patch, numLayers, activeLayer, palette);
    const { scrollRef, scrollState, handleScroll, scrollStep } = useScrollOverflow(graph.canvasW);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        paintSignalFlowCanvas(canvas, patch, numLayers, activeLayer);
    }, [patch, numLayers, activeLayer, themeVersion]);

    const handleCanvasClick = (event: MouseEvent<HTMLCanvasElement>): void => {
        const rect = event.currentTarget.getBoundingClientRect();
        const scaleX = rect.width > 0 ? graph.canvasW / rect.width : 1;
        const scaleY = rect.height > 0 ? graph.canvasH / rect.height : 1;
        const mx = (event.clientX - rect.left) * scaleX;
        const my = (event.clientY - rect.top) * scaleY;
        const hit = findHitSection(graph.nodes, mx, my);
        if (hit !== null) {
            onSelectSection(hit);
        }
    };

    return (
        <DawDiagramFrame
            title="Signal flow"
            compact
            actions={<SignalFlowHeaderActions scrollState={scrollState} onScrollStep={scrollStep} />}
            className="bg-surface-inset"
            viewportClassName="p-2"
        >
            <div className="relative">
                {scrollState.canScrollLeft ? (
                    <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r from-surface-inset to-transparent"
                    />
                ) : null}
                {scrollState.canScrollRight ? (
                    <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-surface-inset to-transparent"
                    />
                ) : null}
                <div
                    ref={scrollRef}
                    className="overflow-x-auto"
                    onScroll={(event) => handleScroll(event.currentTarget)}
                >
                    <canvas
                        ref={canvasRef}
                        role="img"
                        aria-label={CANVAS_ARIA_LABEL}
                        style={{ width: graph.canvasW, height: graph.canvasH }}
                        className="cursor-pointer"
                        onClick={handleCanvasClick}
                    />
                </div>
            </div>
        </DawDiagramFrame>
    );
};
