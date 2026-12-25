/**
 * SignalFlowDiagram — SVG-based routing visualization.
 *
 * Shows the current algorithm topology: input → processing stages → output.
 * Updates dynamically when the algorithm or routing changes.
 */
import { type ReactElement, useId } from 'react';

import { DawDiagramFrame } from '#/components/daw/DawDiagramFrame';

import { type ProofChamberAlgorithm } from '../../models/ProofChamberState';

type SignalFlowDiagramProps = {
    algorithm: ProofChamberAlgorithm;
    shimmerEnabled: boolean;
    freezeEnabled: boolean;
};

const NODE_WIDTH = 92;
const NODE_HEIGHT = 30;
const HALF_WIDTH = NODE_WIDTH / 2;
const HALF_HEIGHT = NODE_HEIGHT / 2;

type FlowNode = { id: string; label: string; x: number; y: number; active: boolean; color: string };
type FlowEdge = { from: string; to: string; label?: string; curve?: 'above' | 'below' | 'left' | 'right' };
type FlowGraph = { nodes: FlowNode[]; edges: FlowEdge[] };

const CYAN = 'var(--color-accent-cyan)';
const LAVENDER = 'var(--color-accent-lavender)';
const MINT = 'var(--color-accent-mint)';
const PEACH = 'var(--color-accent-peach)';
const SECONDARY = 'var(--color-text-secondary)';

function buildPlateFlow({ shimmer, freeze }: { shimmer: boolean; freeze: boolean }): FlowGraph {
    const nodes: FlowNode[] = [
        { id: 'in', label: 'Input', x: 52, y: 58, active: !freeze, color: CYAN },
        { id: 'bw', label: 'BW Filter', x: 160, y: 58, active: true, color: CYAN },
        { id: 'diff', label: '4× Diffuser', x: 268, y: 58, active: true, color: CYAN },
        { id: 'tank_l', label: 'Tank L', x: 426, y: 28, active: true, color: LAVENDER },
        { id: 'tank_r', label: 'Tank R', x: 426, y: 88, active: true, color: LAVENDER },
        { id: 'taps', label: '14 Taps', x: 584, y: 58, active: true, color: CYAN },
        { id: 'out', label: 'Stereo Out', x: 702, y: 58, active: true, color: CYAN },
    ];
    const edges: FlowEdge[] = [
        { from: 'in', to: 'bw' },
        { from: 'bw', to: 'diff' },
        { from: 'diff', to: 'tank_l' },
        { from: 'diff', to: 'tank_r' },
        { from: 'tank_l', to: 'tank_r', label: '×decay', curve: 'right' },
        { from: 'tank_r', to: 'tank_l', label: '×decay', curve: 'left' },
        { from: 'tank_l', to: 'taps' },
        { from: 'tank_r', to: 'taps' },
        { from: 'taps', to: 'out' },
    ];
    if (shimmer) {
        nodes.push({ id: 'shim', label: 'Shimmer', x: 584, y: 108, active: true, color: PEACH });
        edges.push({ from: 'tank_l', to: 'shim' }, { from: 'shim', to: 'tank_r' });
    }
    return { nodes, edges };
}

function buildFdnFlow(nodeCount: 8 | 16, freeze: boolean): FlowGraph {
    return {
        nodes: [
            { id: 'in', label: 'Input', x: 58, y: 58, active: !freeze, color: CYAN },
            { id: 'early', label: 'Early Ref', x: 196, y: 26, active: true, color: MINT },
            { id: 'fdn', label: `FDN-${nodeCount}`, x: 274, y: 66, active: true, color: LAVENDER },
            { id: 'matrix', label: 'Hadamard', x: 422, y: 66, active: true, color: LAVENDER },
            { id: 'absorb', label: 'Absorptive', x: 422, y: 112, active: true, color: SECONDARY },
            { id: 'mix', label: 'E/L Mix', x: 566, y: 50, active: true, color: CYAN },
            { id: 'out', label: 'Stereo Out', x: 696, y: 50, active: true, color: CYAN },
        ],
        edges: [
            { from: 'in', to: 'early' },
            { from: 'in', to: 'fdn' },
            { from: 'fdn', to: 'matrix' },
            { from: 'matrix', to: 'fdn', label: 'feedback', curve: 'above' },
            { from: 'matrix', to: 'absorb' },
            { from: 'absorb', to: 'fdn', curve: 'below' },
            { from: 'early', to: 'mix' },
            { from: 'matrix', to: 'mix' },
            { from: 'mix', to: 'out' },
        ],
    };
}

function buildSpringFlow(): FlowGraph {
    return {
        nodes: [
            { id: 'in', label: 'Input', x: 76, y: 52, active: true, color: CYAN },
            { id: 'disp', label: '80× Allpass', x: 236, y: 52, active: true, color: PEACH },
            { id: 'delay', label: 'Spring Delay', x: 422, y: 52, active: true, color: PEACH },
            { id: 'damp', label: 'Damping', x: 422, y: 108, active: true, color: SECONDARY },
            { id: 'out', label: 'Stereo Out', x: 640, y: 52, active: true, color: CYAN },
        ],
        edges: [
            { from: 'in', to: 'disp' },
            { from: 'disp', to: 'delay' },
            { from: 'delay', to: 'damp' },
            { from: 'damp', to: 'disp', label: 'feedback', curve: 'below' },
            { from: 'delay', to: 'out' },
        ],
    };
}

// Reverse is the one engine with no feedback path: input fills one of
// two buffers while the other is read backwards, so the diagram is a
// straight line through the swap rather than a loop. `reverse.rs`.
function buildReverseFlow(freeze: boolean): FlowGraph {
    return {
        nodes: [
            { id: 'in', label: 'Input', x: 64, y: 52, active: !freeze, color: CYAN },
            { id: 'buf', label: 'Reverse Buf', x: 204, y: 52, active: true, color: LAVENDER },
            { id: 'swap', label: 'A/B Swap', x: 300, y: 108, active: true, color: SECONDARY },
            { id: 'flip', label: 'Grain Flip', x: 396, y: 52, active: true, color: PEACH },
            { id: 'fade', label: 'Hann Fade', x: 544, y: 52, active: true, color: CYAN },
            { id: 'out', label: 'Stereo Out', x: 690, y: 52, active: true, color: CYAN },
        ],
        edges: [
            { from: 'in', to: 'buf' },
            { from: 'buf', to: 'swap' },
            { from: 'swap', to: 'flip' },
            { from: 'buf', to: 'flip', label: 'backwards' },
            { from: 'flip', to: 'fade' },
            { from: 'fade', to: 'out' },
        ],
    };
}

function getFlowForAlgorithm({
    algorithm,
    shimmer,
    freeze,
}: {
    algorithm: ProofChamberAlgorithm;
    shimmer: boolean;
    freeze: boolean;
}): FlowGraph {
    switch (algorithm) {
        case 'plate':
            return buildPlateFlow({ shimmer, freeze });
        case 'fdn-8':
            return buildFdnFlow(8, freeze);
        case 'fdn-16':
            return buildFdnFlow(16, freeze);
        case 'spring':
            return buildSpringFlow();
        case 'reverse':
            return buildReverseFlow(freeze);
        default:
            return { nodes: [], edges: [] };
    }
}

type FlowConnection = { from: FlowNode; to: FlowNode; label: FlowEdge['label']; curve?: FlowEdge['curve'] };

function getEdgeEndpoints(
    from: FlowNode,
    to: FlowNode,
    curve?: FlowEdge['curve']
): { x1: number; y1: number; x2: number; y2: number } {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.abs(dx) < 2) {
        if (curve === 'left' || curve === 'right') {
            const side = curve === 'right' ? 1 : -1;
            return {
                x1: from.x + side * HALF_WIDTH,
                y1: from.y,
                x2: to.x + side * HALF_WIDTH,
                y2: to.y,
            };
        }
        const direction = dy >= 0 ? 1 : -1;
        return {
            x1: from.x,
            y1: from.y + direction * HALF_HEIGHT,
            x2: to.x,
            y2: to.y - direction * HALF_HEIGHT,
        };
    }
    const direction = dx >= 0 ? 1 : -1;
    return {
        x1: from.x + direction * HALF_WIDTH,
        y1: from.y,
        x2: to.x - direction * HALF_WIDTH,
        y2: to.y,
    };
}

function getCurveGeometry(
    { x1, y1, x2, y2 }: { x1: number; y1: number; x2: number; y2: number },
    curve: NonNullable<FlowEdge['curve']>
): { cx: number; cy: number; labelX: number; labelY: number; textAnchor: 'start' | 'end' | 'middle' } {
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    if (curve === 'left') {
        return { cx: midX - 22, cy: midY, labelX: midX - 10, labelY: midY + 3, textAnchor: 'end' };
    }
    if (curve === 'right') {
        return { cx: midX + 22, cy: midY, labelX: midX + 10, labelY: midY + 3, textAnchor: 'start' };
    }
    const offset = curve === 'above' ? -22 : 22;
    const cy = midY + offset;
    return { cx: midX, cy, labelX: midX, labelY: curve === 'above' ? cy - 2 : cy + 10, textAnchor: 'middle' };
}

function SignalFlowEdges({
    connections,
    arrowheadId,
    feedbackArrowheadId,
}: {
    connections: readonly FlowConnection[];
    arrowheadId: string;
    feedbackArrowheadId: string;
}): ReactElement {
    return (
        <>
            {connections.map(({ from, to, label, curve }) => {
                const isFeedback = label === 'feedback' || label === '×decay';
                const stroke = isFeedback ? LAVENDER : CYAN;
                const markerEnd = `url(#${isFeedback ? feedbackArrowheadId : arrowheadId})`;
                const strokeDasharray = isFeedback ? '4 3' : undefined;
                const { x1, y1, x2, y2 } = getEdgeEndpoints(from, to, curve);

                if (curve) {
                    const { cx, cy, labelX, labelY, textAnchor } = getCurveGeometry({ x1, y1, x2, y2 }, curve);
                    return (
                        <g key={`${from.id}-${to.id}-${curve}`}>
                            <path
                                d={`M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`}
                                fill="none"
                                stroke={stroke}
                                strokeWidth="1.5"
                                strokeDasharray={strokeDasharray}
                                markerEnd={markerEnd}
                            />
                            {label ? (
                                <text
                                    x={labelX}
                                    y={labelY}
                                    fill={SECONDARY}
                                    fontSize="10"
                                    style={{ fontWeight: 'var(--text-weight-small)' }}
                                    textAnchor={textAnchor}
                                >
                                    {label}
                                </text>
                            ) : null}
                        </g>
                    );
                }

                return (
                    <g key={`${from.id}-${to.id}`}>
                        <line
                            x1={x1}
                            y1={y1}
                            x2={x2}
                            y2={y2}
                            stroke={stroke}
                            strokeWidth="1.5"
                            strokeDasharray={strokeDasharray}
                            markerEnd={markerEnd}
                        />
                        {label ? (
                            <text
                                x={(x1 + x2) / 2}
                                y={(y1 + y2) / 2 - 6}
                                fill={SECONDARY}
                                fontSize="10"
                                style={{ fontWeight: 'var(--text-weight-small)' }}
                                textAnchor="middle"
                            >
                                {label}
                            </text>
                        ) : null}
                    </g>
                );
            })}
        </>
    );
}

export const SignalFlowDiagram = ({
    algorithm,
    shimmerEnabled,
    freezeEnabled,
}: SignalFlowDiagramProps): ReactElement => {
    const diagramId = useId();
    const arrowheadId = `${diagramId}-arrowhead`;
    const feedbackArrowheadId = `${diagramId}-feedback-arrowhead`;
    const descriptionId = `${diagramId}-description`;
    const { nodes, edges } = getFlowForAlgorithm({ algorithm, shimmer: shimmerEnabled, freeze: freezeEnabled });
    const connections = edges.flatMap((edge) => {
        const from = nodes.find((node) => node.id === edge.from);
        const to = nodes.find((node) => node.id === edge.to);
        return from && to ? [{ from, to, label: edge.label, curve: edge.curve }] : [];
    });
    const description = connections
        .map(({ from, to, label }) => `${from.label} to ${to.label}${label ? ` (${label})` : ''}.`)
        .join(' ');

    return (
        <DawDiagramFrame
            title="Signal flow"
            compact
            className="border-border-soft bg-surface-inset"
            viewportClassName="overflow-visible p-2"
        >
            <svg
                role="img"
                aria-label="Signal flow diagram"
                aria-describedby={descriptionId}
                viewBox="0 0 760 132"
                className="block h-auto max-h-[168px] min-h-[112px] w-full"
                xmlns="http://www.w3.org/2000/svg"
            >
                <desc id={descriptionId}>{description}</desc>
                <SignalFlowEdges
                    connections={connections}
                    arrowheadId={arrowheadId}
                    feedbackArrowheadId={feedbackArrowheadId}
                />

                {nodes.map((node) => (
                    <g key={node.id}>
                        <rect
                            x={node.x - HALF_WIDTH}
                            y={node.y - HALF_HEIGHT}
                            width={NODE_WIDTH}
                            height={NODE_HEIGHT}
                            rx="5"
                            fill={node.active ? 'var(--color-surface-raised)' : 'var(--color-surface-well)'}
                            stroke={node.active ? node.color : 'var(--color-border-active)'}
                            strokeDasharray={node.active ? undefined : '3 2'}
                            strokeWidth="1.25"
                        />
                        <text
                            x={node.x}
                            y={node.y + 0.5}
                            fill={node.active ? node.color : SECONDARY}
                            fontSize="11.5"
                            style={{ fontWeight: 'var(--text-weight-small)' }}
                            textAnchor="middle"
                            dominantBaseline="middle"
                        >
                            {node.label}
                        </text>
                    </g>
                ))}

                <defs>
                    <marker id={arrowheadId} markerWidth="7" markerHeight="5" refX="6" refY="2.5" orient="auto">
                        <polygon points="0 0, 7 2.5, 0 5" fill="var(--color-accent-cyan)" />
                    </marker>
                    <marker id={feedbackArrowheadId} markerWidth="7" markerHeight="5" refX="6" refY="2.5" orient="auto">
                        <polygon points="0 0, 7 2.5, 0 5" fill="var(--color-accent-lavender)" />
                    </marker>
                </defs>
            </svg>
        </DawDiagramFrame>
    );
};
