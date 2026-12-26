import { type ComponentPropsWithoutRef, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { SIGNAL_TINT_CLASS, SIGNAL_TOP_LINE_CLASS, signalColorStyle } from '#/components/daw/signalTintStyle';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useFontRevision } from '#/components/useFontRevision';
import { formatChordName } from '#/modules/MIDI/useCases';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';

import { fitChordLabel, measureChordLabel } from './chordLabel';
import {
    type ChordTrackEvent,
    type DragState,
    CHORD_BLOCK_DIVIDER_MIN_WIDTH,
    CHORD_BLOCK_LABEL_MIN_WIDTH,
    CHORD_TRACK_BLOCKS_HEIGHT,
    beatToX,
    chordRootColor,
    isChordBlockCulled,
    resolveChordBlockWidth,
} from './chordTrackModel';

type ChordTrackDragHandlers = Pick<
    ComponentPropsWithoutRef<'div'>,
    'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture'
>;

export type ChordTrackBlocksProps = {
    events: ChordTrackEvent[];
    dragState: DragState | null;
    expandedChordId: string | null;
    pending: boolean;
    pixelsPerBeat: number;
    scrollX: number;
    viewportWidth: number;
    dragHandlers: ChordTrackDragHandlers;
    onChordKeyDown: (keyboardEvent: KeyboardEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    onChordPointerDown: (pointerEvent: PointerEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
};

type ChordTrackBlockProps = {
    event: ChordTrackEvent;
    x: number;
    width: number;
    color: string;
    pending: boolean;
    expanded: boolean;
    onKeyDown: (keyboardEvent: KeyboardEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    onPointerDown: (pointerEvent: PointerEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
};

const ChordTrackBlock = ({
    event,
    x,
    width,
    color,
    pending,
    expanded,
    onKeyDown,
    onPointerDown,
}: ChordTrackBlockProps): ReactElement => {
    const fontRevision = useFontRevision();
    const showLabel = width >= CHORD_BLOCK_LABEL_MIN_WIDTH;
    let surfaceClass = 'rounded-micro';
    let labelClass = 'text-[11px] leading-[17px] font-medium whitespace-nowrap overflow-hidden text-clip px-0.5';
    // A shown label is chosen to fit; the clip only guards a font that measures differently.
    let label = formatChordName(event);

    if (showLabel) {
        label = fitChordLabel(
            {
                fullName: formatChordName(event),
                rootName: formatChordName({ ...event, quality: 'major' }),
                quality: event.quality,
            },
            // The block's width less the label's 2px of padding on each side.
            width - 4,
            (text) => measureChordLabel(text, fontRevision)
        );
    } else {
        // Too narrow for text: the name stays for assistive technology, and a divider parts the neighbours.
        labelClass = 'sr-only';
        if (width >= CHORD_BLOCK_DIVIDER_MIN_WIDTH) {
            surfaceClass = 'rounded-micro border-r border-bg-well';
        }
    }

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(
                'absolute top-1 bottom-1 flex items-center p-0 text-left cursor-grab active:cursor-grabbing',
                'hover:brightness-110 transition-all focus-visible:ring-inset',
                SIGNAL_TINT_CLASS,
                SIGNAL_TOP_LINE_CLASS,
                FORCED_EDGE_CLASS_NAME,
                surfaceClass
            )}
            style={{
                ...signalColorStyle(color),
                left: x,
                width,
            }}
            aria-disabled={pending}
            aria-expanded={expanded}
            aria-haspopup="menu"
            aria-label={`${formatChordName(event)} chord at beat ${String(event.beat)}`}
            data-chord-event-id={event.id}
            onKeyDown={(keyboardEvent) => onKeyDown(keyboardEvent, event)}
            onPointerDown={(pointerEvent) => onPointerDown(pointerEvent, event)}
            title={`${formatChordName(event)} — ${event.duration} beats`}
        >
            <span className={labelClass}>{label}</span>
        </Button>
    );
};

export const ChordTrackBlocks = ({
    events,
    dragState,
    expandedChordId,
    pending,
    pixelsPerBeat,
    scrollX,
    viewportWidth,
    dragHandlers,
    onChordKeyDown,
    onChordPointerDown,
}: ChordTrackBlocksProps): ReactElement => (
    <div className="relative w-full overflow-hidden" style={{ height: CHORD_TRACK_BLOCKS_HEIGHT }} {...dragHandlers}>
        {events.map((event) => {
            const dragPreviewBeat = dragState?.eventId === event.id ? dragState.previewBeat : null;
            const displayedBeat = dragPreviewBeat ?? event.beat;
            const x = beatToX(displayedBeat, pixelsPerBeat, scrollX);
            const width = resolveChordBlockWidth(event.duration, pixelsPerBeat);
            // Cull off-screen blocks against the real viewport width — a fixed
            // guess here hid chord blocks on wide viewports (#2039). The dragged
            // block holds pointer capture, so it stays mounted wherever its preview
            // sits: unmounting it would release capture and end the drag early.
            if (dragPreviewBeat === null && isChordBlockCulled(x, width, viewportWidth)) {
                return null;
            }
            return (
                <ChordTrackBlock
                    key={event.id}
                    event={event}
                    x={x}
                    width={width}
                    color={chordRootColor(event.root)}
                    pending={pending}
                    expanded={expandedChordId === event.id}
                    onKeyDown={onChordKeyDown}
                    onPointerDown={onChordPointerDown}
                />
            );
        })}
        {events.length === 0 ? (
            <Row justify="center" className="h-full">
                <DawInlineHint className="py-0 text-[11px] leading-4 text-text-tertiary">
                    Right-click to add chords · Drag to reposition
                </DawInlineHint>
            </Row>
        ) : null}
    </div>
);
