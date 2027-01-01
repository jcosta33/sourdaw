import { type CSSProperties, type ReactElement } from 'react';

import { selectTrack } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';
import { parseCssColor } from '#/utils/UI/signalInk';

import { type Track } from '../../../models/TrackViewTypes';

import { claimRemoveKey } from './claimRemoveKey';

export type BusIncomingNode = {
    id: string;
    name: string;
    color: string;
    levelLabel: string;
};

type BusSignalFlowDiagramProps = {
    track: Track;
    incoming: readonly BusIncomingNode[];
    outputLabel: string;
    outputTrack: Track | undefined;
};

const NODE_HEIGHT = 26;
const INCOMING_GAP = 5;
const STAGE_GAP = 14;
const INCOMING_LEFT = 26;

const NODE_CLASS =
    'absolute flex h-[26px] items-center gap-2 overflow-hidden rounded-[4px] pr-[9px] text-left text-xs ' +
    'leading-4 text-text-primary shadow-[inset_0_0_0_1px_var(--color-border-soft)] focus-visible:outline-none ' +
    'focus-visible:ring-1 focus-visible:ring-border-focus';

const BUS_NODE_BACKGROUND =
    'linear-gradient(90deg, color-mix(in oklab, var(--track-color-shown, var(--color-text-tertiary)) 17%, ' +
    'var(--color-surface-panel)), transparent 75%)';

type TrackStripStyle = CSSProperties & { '--track-color-shown'?: string };

function stripColorStyle(color: string | undefined): TrackStripStyle {
    if (color === undefined || parseCssColor(color) === null) {
        return {};
    }
    return { '--track-color-shown': `oklch(from ${color} l min(c, var(--track-color-max-chroma)) h)` };
}

function wireColor(color: string | undefined): string {
    const valid = color !== undefined && parseCssColor(color) !== null;
    const safeColor = valid
        ? `oklch(from ${color} l min(c, var(--track-color-max-chroma)) h)`
        : 'var(--color-text-tertiary)';
    return `color-mix(in oklab, ${safeColor} 62%, var(--color-picture-mix))`;
}

function buildBusNodeStyle(color: string | undefined, top: number): TrackStripStyle {
    const style: TrackStripStyle = {
        left: 0,
        right: 0,
        top,
        background: BUS_NODE_BACKGROUND,
    };
    if (color !== undefined && parseCssColor(color) !== null) {
        style['--track-color-shown'] = `oklch(from ${color} l min(c, var(--track-color-max-chroma)) h)`;
    }
    return style;
}

type IncomingPosition = {
    item: BusIncomingNode;
    top: number;
};

type FlowWiresProps = {
    incomingPositions: readonly IncomingPosition[];
    busTop: number;
    outTop: number;
    busColor: string;
};

const FlowWires = ({ incomingPositions, busTop, outTop, busColor }: FlowWiresProps): ReactElement => (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full overflow-visible">
        {[...incomingPositions].reverse().map(({ item, top }) => (
            <path
                key={item.id}
                d={`M${INCOMING_LEFT} ${top + 13}H16Q12 ${top + 13} 12 ${top + 17}V${busTop}`}
                fill="none"
                strokeWidth={1.5}
                style={{ stroke: wireColor(item.color) }}
            />
        ))}
        <path
            d={`M6 ${busTop + NODE_HEIGHT}V${outTop}`}
            fill="none"
            strokeWidth={1.5}
            style={{ stroke: wireColor(busColor) }}
        />
    </svg>
);

type FlowNodeProps = {
    label: string;
    left: number;
    top: number;
    color?: string;
    detail?: string;
    isCurrent?: boolean;
    onSelect?: () => void;
};

const FlowNode = ({ label, left, top, color, detail, isCurrent = false, onSelect }: FlowNodeProps): ReactElement => {
    const content = (
        <>
            <span
                aria-hidden="true"
                className="track-row-strip w-0.5 shrink-0 self-stretch"
                style={stripColorStyle(color)}
            />
            <span className="min-w-0 truncate">{label}</span>{' '}
            {detail === undefined ? null : (
                <span className="ml-auto shrink-0 text-[11px] leading-[14px] tabular-nums text-text-tertiary">
                    {detail}
                </span>
            )}
        </>
    );

    if (isCurrent) {
        return (
            <button
                type="button"
                aria-current="location"
                className={NODE_CLASS}
                style={buildBusNodeStyle(color, top)}
                onKeyDown={claimRemoveKey}
            >
                {content}
            </button>
        );
    }

    if (onSelect) {
        return (
            <button
                type="button"
                className={cn(NODE_CLASS, 'hover:bg-choice-fill-hover')}
                style={{ left, right: 0, top }}
                onClick={onSelect}
                onKeyDown={claimRemoveKey}
            >
                {content}
            </button>
        );
    }

    return (
        <div className={NODE_CLASS} style={{ left, right: 0, top }}>
            {content}
        </div>
    );
};

export const BusSignalFlowDiagram = ({
    track,
    incoming,
    outputLabel,
    outputTrack,
}: BusSignalFlowDiagramProps): ReactElement => {
    const incomingPositions = incoming.map((item, index) => ({
        item,
        top: index * (NODE_HEIGHT + INCOMING_GAP),
    }));
    const busTop =
        incoming.length > 0 ? incoming.length * NODE_HEIGHT + (incoming.length - 1) * INCOMING_GAP + STAGE_GAP : 0;
    const outTop = busTop + NODE_HEIGHT + STAGE_GAP;
    const totalHeight = outTop + NODE_HEIGHT;
    const outputColor = outputTrack?.kind === 'master' ? undefined : outputTrack?.color;
    let selectOutput: (() => void) | undefined;
    if (outputTrack) {
        selectOutput = () => selectTrack(outputTrack.id);
    }

    return (
        <div className="relative" style={{ height: totalHeight }} data-testid="bus-signal-flow">
            <FlowWires incomingPositions={incomingPositions} busTop={busTop} outTop={outTop} busColor={track.color} />
            {incomingPositions.map(({ item, top }) => (
                <FlowNode
                    key={item.id}
                    label={item.name}
                    detail={item.levelLabel}
                    left={INCOMING_LEFT}
                    top={top}
                    color={item.color}
                    onSelect={() => selectTrack(item.id)}
                />
            ))}
            <FlowNode label={track.name} left={0} top={busTop} color={track.color} isCurrent />
            <FlowNode label={outputLabel} left={0} top={outTop} color={outputColor} onSelect={selectOutput} />
        </div>
    );
};
