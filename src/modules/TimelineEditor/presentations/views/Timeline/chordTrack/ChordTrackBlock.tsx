import { type ComponentPropsWithoutRef, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { formatChordName } from '#/modules/MIDI/useCases';
import { cn } from '#/utils/Styles/cn';

import { type ChordTrackEvent, type DragState, beatToX, chordRootColor, isChordBlockCulled } from './chordTrackModel';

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
}: ChordTrackBlockProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        className={cn(
            'absolute top-1 bottom-1 rounded-[3px] flex items-center p-0 text-left cursor-grab active:cursor-grabbing',
            'border border-white/10 hover:border-white/20 transition-all',
            'shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
        )}
        style={{
            left: x,
            width: Math.max(width, 24),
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
        <span className="text-[9px] font-bold text-white/90 tracking-tight whitespace-nowrap overflow-hidden text-ellipsis px-1.5 drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]">
            {formatChordName(event)}
        </span>
    </Button>
);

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
    <div className="relative flex-1 h-full" {...dragHandlers}>
        {events.map((event) => {
            const dragPreviewBeat = dragState?.eventId === event.id ? dragState.previewBeat : null;
            const displayedBeat = dragPreviewBeat ?? event.beat;
            const x = beatToX(displayedBeat, pixelsPerBeat, scrollX);
            const width = event.duration * pixelsPerBeat;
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
