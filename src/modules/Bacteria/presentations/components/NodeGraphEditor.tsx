import { type ReactElement, useId, useState } from 'react';

import { type BacteriaBand, type BacteriaRoutingMode } from '../../models/BacteriaPatch';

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

function buildGraph(width: number, height: number, count: number, bands: BacteriaBand[], mode: BacteriaRoutingMode) {
    const nodes: Node[] = [];
    const connections: Connection[] = [];
    const active = bands.slice(0, count);
    const hasSolo = active.some((band) => band.solo);
    const add = (
        id: string,
        label: string,
        x: number,
        y: number,
        detail?: string,
        effects: string[] = [],
        inactive = false,
        color = 'rgb(200,200,200)'
    ) => {
        const node = {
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
        nodes.push(node);
        return node;
    };
    const connect = (from: Node, to: Node, inactive = false) => connections.push({ from, to, inactive });
    const bandNode = (index: number, x: number, y: number) => {
        const band = active[index]!;
        const unused = mode === 'mid-side' && index > 1;
        const excluded = !band.enabled || band.mute || (mode !== 'mid-side' && hasSolo && !band.solo);
        let detail: string | undefined;
        if (unused) {
            detail = 'Unused';
        } else if (excluded && mode === 'serial') {
            detail = 'Bypass';
        } else if (excluded && mode === 'mid-side') {
            detail = index === 0 ? 'Mid · Silent' : 'Side · Silent';
        } else if (excluded) {
            detail = 'Silent';
        } else if (mode === 'mid-side') {
            detail = index === 0 ? 'Mid' : 'Side';
        }
        const effects =
            unused || excluded ? [] : EFFECTS.filter(([key]) => band[key] === true).map(([, label]) => label);
        return add(`band-${index}`, `Band ${index + 1}`, x, y, detail, effects, unused || excluded, COLORS[index]);
    };
    if (mode === 'serial') {
        const graphWidth = Math.max(width, (count + 2) * 76);
        const step = graphWidth / (count + 2);
        const y = 35;
        add('input', 'Input', step / 2, y, undefined, [], false, 'rgb(255,255,255)');
        for (let i = 0; i < count; i++) {
            bandNode(i, step * (i + 1.5), y);
        }
        add('output', 'Output', step * (count + 1.5), y, undefined, [], false, 'rgb(255,255,255)');
        const rowHeight = Math.max(...nodes.map((node) => node.height));
        const rowCenter = Math.max(height / 2, rowHeight / 2 + 20);
        for (const node of nodes) {
            node.y = rowCenter - node.height / 2;
        }
        for (let i = 0; i < nodes.length - 1; i++) {
            connect(nodes[i]!, nodes[i + 1]!);
        }
        return {
            nodes,
            connections,
            width: graphWidth,
            height: Math.max(height, ...nodes.map((node) => node.y + node.height + 20)),
            horizontal: true,
        };
    }
    const columns = mode === 'mid-side' ? 2 : count;
    const graphWidth = Math.max(width, (mode === 'mid-side' ? Math.max(2, count - 2) : columns) * 76);
    const center = graphWidth / 2;
    const position = (index: number) => ((index + 0.5) * graphWidth) / columns;
    const input = add('input', 'Input', center, 20, undefined, [], false, 'rgb(255,255,255)');
    let split: Node | undefined;
    if (mode !== 'parallel' || count !== 1) {
        const label = mode === 'parallel' ? 'Crossover' : 'Encode M/S';
        split = add('split', label, center, 65);
    }
    const bandY = split ? 112 : 65;
    const bandNodes: Node[] = [];
    const routedCount = mode === 'mid-side' ? Math.min(count, 2) : count;
    for (let i = 0; i < routedCount; i++) {
        bandNodes.push(bandNode(i, position(i), bandY));
    }
    if (mode === 'mid-side' && count === 1) {
        bandNodes.push(add('direct', 'Direct Side', position(1), bandY));
    }
    const bandBottom = Math.max(...bandNodes.map((node) => node.y + node.height));
    let sum: Node | undefined;
    if (mode !== 'parallel' || count !== 1) {
        const label = mode === 'parallel' ? 'Sum' : 'Decode M/S';
        sum = add('sum', label, center, bandBottom + 36);
    }
    const output = add(
        'output',
        'Output',
        center,
        (sum ? sum.y + sum.height : bandBottom) + 36,
        undefined,
        [],
        false,
        'rgb(255,255,255)'
    );
    if (split) {
        connect(input, split);
    }
    for (const node of bandNodes) {
        connect(split ?? input, node, node.inactive);
        connect(node, sum ?? output, node.inactive);
    }
    if (sum) {
        connect(sum, output);
    }
    const outputBottom = output.y + output.height;
    if (mode === 'mid-side') {
        for (let i = 2; i < count; i++) {
            bandNode(i, ((i - 1.5) * graphWidth) / Math.max(count - 2, 1), outputBottom + 24);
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

export const NodeGraphEditor = ({
    width,
    height,
    bandCount,
    bands,
    globalRouting,
}: NodeGraphEditorProps): ReactElement => {
    const graph = buildGraph(width, height, bandCount, bands, globalRouting);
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
                    {`${globalRouting} routing. ${connectionsDescription}. ${nodesDescription}${soloIgnored ? '. Solo ignored in M/S' : ''}`}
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
                    <g key={node.id} onMouseEnter={() => setHovered(node.id)} onMouseLeave={() => setHovered(null)}>
                        <rect
                            x={node.x - node.width / 2}
                            y={node.y}
                            width={node.width}
                            height={node.height}
                            rx={6}
                            fill={node.color}
                            fillOpacity={hovered === node.id ? 0.2 : 0.1}
                            stroke={node.color}
                            strokeWidth={hovered === node.id ? 1.5 : 1}
                            strokeOpacity={0.5}
                            strokeDasharray={node.inactive ? '4 3' : undefined}
                        />
                        {[node.label, ...(node.detail ? [node.detail] : []), ...node.effects].map((label, index) => (
                            <text
                                key={`${index}-${label}`}
                                x={node.x}
                                y={node.y + 14 + index * 10}
                                textAnchor="middle"
                                dominantBaseline="middle"
                                fill="currentColor"
                                fontSize={index === 0 ? 10 : 9}
                            >
                                {label}
                            </text>
                        ))}
                    </g>
                ))}
                <text x={graph.width - 8} y={12} textAnchor="end" fill="currentColor" fontSize={9}>
                    {globalRouting}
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
