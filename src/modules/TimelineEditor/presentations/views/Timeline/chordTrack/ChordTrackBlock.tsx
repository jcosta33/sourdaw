import { type ComponentPropsWithoutRef, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { formatChordName } from '#/modules/MIDI/useCases';
import { cn } from '#/utils/Styles/cn';

import {
    type ChordTrackEvent,
    type DragState,
    CHORD_BLOCK_COMPACT_WIDTH_THRESHOLD,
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
    const showLabel = width >= CHORD_BLOCK_LABEL_MIN_WIDTH;
    const isCompact = width < CHORD_BLOCK_COMPACT_WIDTH_THRESHOLD;
    let surfaceClass = 'rounded-[3px] border border-white/10 hover:border-white/20';
    let labelClass =
        'text-[9px] font-bold text-white/90 tracking-tight whitespace-nowrap overflow-hidden text-ellipsis px-1.5 drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]';

    if (!showLabel) {
        surfaceClass =
            width < CHORD_BLOCK_DIVIDER_MIN_WIDTH
                ? 'rounded-[1px] hover:brightness-125'
                : 'rounded-[1px] border-y border-r border-black/30 hover:border-white/40';
        labelClass = 'sr-only';
    } else if (isCompact) {
        surfaceClass = 'rounded-[2px] border border-white/15 hover:border-white/30';
        labelClass =
            'text-[9px] font-bold text-white/90 tracking-tight whitespace-nowrap overflow-hidden text-ellipsis px-0.5 drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]';
    }

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={cn(
                'absolute top-1 bottom-1 flex items-center p-0 text-left cursor-grab active:cursor-grabbing',
                'transition-colors focus-visible:ring-inset',
                'shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]',
                surfaceClass
            )}
            style={{
                left: x,
                width,
                backgroundColor: color,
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
            <span className={labelClass}>{formatChordName(event)}</span>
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
                <DawInlineHint>Right-click to add chords · Drag to reposition</DawInlineHint>
            </Row>
        ) : null}
    </div>
);
