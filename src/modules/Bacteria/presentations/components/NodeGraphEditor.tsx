import { type ReactElement, useId, useState } from 'react';

import { type BacteriaBand, type BacteriaRoutingMode } from '../../models/BacteriaPatch';

import { ROUTING_MODE_LABELS } from './routingModeLabels';

type Node = {
    id: string;
    label: string;
    detail?: string;
    effects: string[];
    color: string;
    x: number;
    y: number;
    width: number;
    height: number;
    inactive: boolean;
};
type NodeInput = Pick<Node, 'id' | 'label' | 'x' | 'y'> &
    Partial<Pick<Node, 'detail' | 'effects' | 'inactive' | 'color'>>;
type Connection = { from: Node; to: Node; inactive: boolean };
type NodeGraphEditorProps = {
    width: number;
    height: number;
    bandCount: number;
    bands: BacteriaBand[];
    globalRouting: BacteriaRoutingMode;
    crossoverFreqs: number[];
};

const COLORS = [
    'rgb(244,63,94)',
    'rgb(251,146,60)',
    'rgb(250,204,21)',
    'rgb(74,222,128)',
    'rgb(96,165,250)',
    'rgb(167,139,250)',
];
const EFFECTS = [
    ['distortionEnabled', 'Dist'],
    ['filterEnabled', 'Filter'],
    ['chorusEnabled', 'Chorus'],
    ['phaserEnabled', 'Phaser'],
    ['granularEnabled', 'Grain'],
    ['spectralEnabled', 'Spectral'],
    ['freqShiftEnabled', 'FShift'],
    ['lofiEnabled', 'Lo-Fi'],
    ['convolutionEnabled', 'Body'],
] as const satisfies ReadonlyArray<readonly [keyof BacteriaBand, string]>;

function createNode(input: NodeInput): Node {
    const { id, label, x, y, detail, effects = [], inactive = false, color = 'rgb(200,200,200)' } = input;
    return {
        id,
        label,
        detail,
        x,
        y,
        width: id === 'split' || id === 'sum' ? 88 : 64,
        height: 28 + (detail ? 12 : 0) + effects.length * 10,
        effects,
        inactive,
        color,
    };
}

function bandPresentation({
    band,
    mode,
    index,
    hasSolo,
}: {
    band: BacteriaBand;
    mode: BacteriaRoutingMode;
    index: number;
    hasSolo: boolean;
}): Pick<Node, 'detail' | 'inactive'> {
    if (mode === 'mid-side') {
        if (index > 1) {
            return { detail: 'Unused', inactive: true };
        }
        const role = index === 0 ? 'Mid' : 'Side';
        if (!band.enabled || band.mute) {
            return { detail: `${role} · Silent`, inactive: true };
        }
        return { detail: role, inactive: false };
    }
    const excluded = !band.enabled || band.mute || (hasSolo && !band.solo);
    if (excluded) {
        return { detail: mode === 'serial' ? 'Bypass' : 'Silent', inactive: true };
    }
    return { inactive: false };
}

function createBandNode({
    band,
    index,
    x,
    y,
    mode,
    hasSolo,
}: {
    band: BacteriaBand;
    index: number;
    x: number;
    y: number;
    mode: BacteriaRoutingMode;
    hasSolo: boolean;
}): Node {
    const presentation = bandPresentation({ band, mode, index, hasSolo });
    let effects: string[] = [];
    if (!presentation.inactive) {
        effects = EFFECTS.filter(([key]) => band[key] === true).map(([, label]) => label);
    }
    return createNode({
        id: `band-${index}`,
        label: `Band ${index + 1}`,
        x,
        y,
        detail: presentation.detail,
        effects,
        inactive: presentation.inactive,
        color: COLORS[index],
    });
}

function buildSerialGraph({
    width,
    height,
    active,
    hasSolo,
}: {
    width: number;
    height: number;
    active: BacteriaBand[];
    hasSolo: boolean;
}) {
    const count = active.length;
    const graphWidth = Math.max(width, (count + 2) * 76);
    const step = graphWidth / (count + 2);
    const y = 35;
    const input = createNode({ id: 'input', label: 'Input', x: step / 2, y, color: 'rgb(255,255,255)' });
    const bandNodes = active.map((band, index) =>
        createBandNode({ band, index, x: step * (index + 1.5), y, mode: 'serial', hasSolo })
    );
    const output = createNode({ id: 'output', label: 'Output', x: step * (count + 1.5), y, color: 'rgb(255,255,255)' });
    const nodes = [input, ...bandNodes, output];
    const rowHeight = Math.max(...nodes.map((node) => node.height));
    const rowCenter = Math.max(height / 2, rowHeight / 2 + 20);
    for (const node of nodes) {
        node.y = rowCenter - node.height / 2;
    }
    const connections: Connection[] = [];
    let previous = input;
    for (const node of nodes.slice(1)) {
        connections.push({ from: previous, to: node, inactive: false });
        previous = node;
    }
    return {
        nodes,
        connections,
        width: graphWidth,
        height: Math.max(height, ...nodes.map((node) => node.y + node.height + 20)),
        horizontal: true,
    };
}

function connectBranchNodes({
    input,
    split,
    bandNodes,
    sum,
    output,
}: {
    input: Node;
    split?: Node;
    bandNodes: Node[];
    sum?: Node;
    output: Node;
}): Connection[] {
    const connections: Connection[] = [];
    if (split) {
        connections.push({ from: input, to: split, inactive: false });
    }
    for (const node of bandNodes) {
        connections.push({ from: split ?? input, to: node, inactive: node.inactive });
        connections.push({ from: node, to: sum ?? output, inactive: node.inactive });
    }
    if (sum) {
        connections.push({ from: sum, to: output, inactive: false });
    }
    return connections;
}

type BranchMode = Exclude<BacteriaRoutingMode, 'serial'>;
type BranchLayout = {
    columns: number;
    minimumColumns: number;
    routedCount: number;
    splitLabel?: string;
    sumLabel?: string;
    directSide: boolean;
};

function branchLayout(count: number, mode: BranchMode): BranchLayout {
    if (mode === 'mid-side') {
        return {
            columns: 2,
            minimumColumns: Math.max(2, count - 2),
            routedCount: Math.min(count, 2),
            splitLabel: 'Encode M/S',
            sumLabel: 'Decode M/S',
            directSide: count === 1,
        };
    }
    if (count === 1) {
        return { columns: 1, minimumColumns: 1, routedCount: 1, directSide: false };
    }
    return {
        columns: count,
        minimumColumns: count,
        routedCount: count,
        splitLabel: 'Crossover',
        sumLabel: 'Sum',
        directSide: false,
    };
}

function buildBranchGraph({
    width,
    height,
    active,
    mode,
    hasSolo,
}: {
    width: number;
    height: number;
    active: BacteriaBand[];
    mode: BranchMode;
    hasSolo: boolean;
}) {
    const nodes: Node[] = [];
    const add = (input: NodeInput) => {
        const node = createNode(input);
        nodes.push(node);
        return node;
    };
    const bandNode = (band: BacteriaBand, index: number, x: number, y: number) => {
        const node = createBandNode({ band, index, x, y, mode, hasSolo });
        nodes.push(node);
        return node;
    };
    const count = active.length;
    const layout = branchLayout(count, mode);
    const graphWidth = Math.max(width, layout.minimumColumns * 76);
    const center = graphWidth / 2;
    const position = (index: number) => ((index + 0.5) * graphWidth) / layout.columns;
    const input = add({ id: 'input', label: 'Input', x: center, y: 20, color: 'rgb(255,255,255)' });
    let split: Node | undefined;
    if (layout.splitLabel) {
        split = add({ id: 'split', label: layout.splitLabel, x: center, y: 65 });
    }
    const bandY = split ? 112 : 65;
    const bandNodes: Node[] = [];
    for (const [index, band] of active.slice(0, layout.routedCount).entries()) {
        bandNodes.push(bandNode(band, index, position(index), bandY));
    }
    if (layout.directSide) {
        bandNodes.push(add({ id: 'direct', label: 'Direct Side', x: position(1), y: bandY }));
    }
    const bandBottom = Math.max(...bandNodes.map((node) => node.y + node.height));
    let sum: Node | undefined;
    if (layout.sumLabel) {
        sum = add({ id: 'sum', label: layout.sumLabel, x: center, y: bandBottom + 36 });
    }
    const output = add({
        id: 'output',
        label: 'Output',
        x: center,
        y: (sum ? sum.y + sum.height : bandBottom) + 36,
        color: 'rgb(255,255,255)',
    });
    const connections = connectBranchNodes({ input, split, bandNodes, sum, output });
    const outputBottom = output.y + output.height;
    if (mode === 'mid-side') {
        for (const [offset, band] of active.slice(2).entries()) {
            const index = offset + 2;
            bandNode(band, index, ((index - 1.5) * graphWidth) / Math.max(count - 2, 1), outputBottom + 24);
        }
    }
    return {
        nodes,
        connections,
        width: graphWidth,
        height: Math.max(height, ...nodes.map((node) => node.y + node.height + 20)),
        horizontal: false,
    };
}

function buildGraph({
    width,
    height,
    bandCount: count,
    bands,
    globalRouting: mode,
}: Pick<NodeGraphEditorProps, 'width' | 'height' | 'bandCount' | 'bands' | 'globalRouting'>) {
    const active = bands.slice(0, count);
    if (active.length !== count) {
        throw new Error(`Expected ${count} active bands, received ${active.length}`);
    }
    const hasSolo = active.some((band) => band.solo);
    if (mode === 'serial') {
        return buildSerialGraph({ width, height, active, hasSolo });
    }
    return buildBranchGraph({ width, height, active, mode, hasSolo });
}

function RoutingGraphNode({
    node,
    hovered,
    onHover,
}: {
    node: Node;
    hovered: boolean;
    onHover: (id: string | null) => void;
}): ReactElement {
    const labels = [node.label];
    if (node.detail) {
        labels.push(node.detail);
    }
    labels.push(...node.effects);
    return (
        <g onMouseEnter={() => onHover(node.id)} onMouseLeave={() => onHover(null)}>
            <rect
                x={node.x - node.width / 2}
                y={node.y}
                width={node.width}
                height={node.height}
                rx={6}
                fill={node.color}
                fillOpacity={hovered ? 0.2 : 0.1}
                stroke={node.color}
                strokeWidth={hovered ? 1.5 : 1}
                strokeOpacity={0.5}
                strokeDasharray={node.inactive ? '4 3' : undefined}
            />
            {labels.map((label, index) => (
                <text
                    key={`${index}-${label}`}
                    x={node.x}
                    y={node.y + 14 + index * 10}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fill="currentColor"
                    fontSize={index === 0 ? 10 : 9}
                    style={{ fontWeight: 'var(--weight-small)' }}
                >
                    {label}
                </text>
            ))}
        </g>
    );
}

export const NodeGraphEditor = ({
    width,
    height,
    bandCount,
    bands,
    globalRouting,
}: NodeGraphEditorProps): ReactElement => {
    const graph = buildGraph({ width, height, bandCount, bands, globalRouting });
    const [hovered, setHovered] = useState<string | null>(null);
    const descriptionId = useId();
    const soloIgnored = globalRouting === 'mid-side' && bands.slice(0, bandCount).some((band) => band.solo);
    const connectionsDescription = graph.connections
        .map(
            (connection) => `${connection.from.label} to ${connection.to.label}${connection.inactive ? ', silent' : ''}`
        )
        .join('; ');
    const nodesDescription = graph.nodes
        .filter((node) => node.detail || node.effects.length > 0)
        .map((node) => `${node.label}: ${[node.detail, ...node.effects].filter(Boolean).join(', ')}`)
        .join('; ');

    return (
        <div
            className="max-w-full overflow-auto"
            role={graph.width > width ? 'region' : undefined}
            tabIndex={graph.width > width ? 0 : undefined}
            aria-label={graph.width > width ? 'Scrollable routing diagram' : undefined}
        >
            <svg
                role="img"
                aria-label="Bacteria signal routing"
                aria-describedby={descriptionId}
                width={graph.width}
                height={graph.height}
                className="rounded-lg border border-border/30 bg-surface-inset"
            >
                <desc id={descriptionId}>
                    {`${ROUTING_MODE_LABELS[globalRouting]} routing. ${connectionsDescription}. ${nodesDescription}${soloIgnored ? '. Solo ignored in M/S' : ''}`}
                </desc>
                <defs>
                    <pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse">
                        <rect width="20" height="20" fill="none" stroke="rgba(255,255,255,0.02)" strokeWidth="0.5" />
                    </pattern>
                </defs>
                <rect width={graph.width} height={graph.height} fill="url(#grid)" />
                {graph.connections.map((connection) => {
                    const from = connection.from;
                    const to = connection.to;
                    const x1 = graph.horizontal ? from.x + from.width / 2 : from.x;
                    const y1 = graph.horizontal ? from.y + from.height / 2 : from.y + from.height;
                    const x2 = graph.horizontal ? to.x - to.width / 2 : to.x;
                    const y2 = graph.horizontal ? to.y + to.height / 2 : to.y;
                    return (
                        <path
                            key={`${connection.from.id}-${connection.to.id}`}
                            d={`M ${x1} ${y1} L ${x2} ${y2}`}
                            fill="none"
                            stroke="rgba(244, 63, 94, 0.5)"
                            strokeWidth={1.5}
                            strokeDasharray={connection.inactive ? '4 3' : undefined}
                        />
                    );
                })}
                {graph.nodes.map((node) => (
                    <RoutingGraphNode key={node.id} node={node} hovered={hovered === node.id} onHover={setHovered} />
                ))}
                <text
                    x={graph.width - 8}
                    y={12}
                    textAnchor="end"
                    fill="currentColor"
                    fontSize={9}
                    style={{ fontWeight: 'var(--weight-small)' }}
                    className="font-mono"
                >
                    {ROUTING_MODE_LABELS[globalRouting]}
                </text>
                {soloIgnored ? (
                    <text x={8} y={12} fill="currentColor" fontSize={8}>
                        Solo ignored in M/S
                    </text>
                ) : null}
            </svg>
        </div>
    );
};
