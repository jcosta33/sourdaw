import { type ComponentPropsWithoutRef, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { formatChordName } from '#/modules/MIDI/useCases';
import { HEADER_ITEM_PROPS } from '#/utils/UI/keepFocusOnPress';
import { useFontRevision } from '#/utils/UI/useFontRevision';

import { fitChordLabel, getChordDisplayName, measureChordLabel } from './chordLabel';
import { type ChordTrackEvent, type DragState, beatToX, isChordBlockCulled, placeChordName } from './chordTrackModel';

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
    viewportWidth: number;
    pending: boolean;
    expanded: boolean;
    onKeyDown: (keyboardEvent: KeyboardEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    onPointerDown: (pointerEvent: PointerEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
};

const ChordTrackBlock = ({
    event,
    x,
    width,
    viewportWidth,
    pending,
    expanded,
    onKeyDown,
    onPointerDown,
}: ChordTrackBlockProps): ReactElement => {
    // The pixel left free parts one chip from the next.
    const chipWidth = Math.max(width - 1, 0);
    const rootName = formatChordName({ ...event, quality: 'major' });
    const fontRevision = useFontRevision();
    const measure = (text: string): number => measureChordLabel(text, fontRevision);
    const name = placeChordName({
        chipLeft: x,
        chipWidth,
        viewportWidth,
        fit: (innerWidth) => fitChordLabel({ rootName, quality: event.quality }, innerWidth, measure),
        measure,
    });

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            // Top-aligned: the 17px line in an 18px chip would otherwise be centred a pixel low.
            className="absolute top-px bottom-px flex items-start justify-center overflow-hidden rounded-[2px] bg-timeline-chord-chip p-0 text-center text-text-secondary cursor-grab hover:brightness-110 active:cursor-grabbing"
            style={{ left: x, width: chipWidth }}
            aria-disabled={pending}
            aria-expanded={expanded}
            aria-haspopup="menu"
            aria-label={`${formatChordName(event)} chord at beat ${String(event.beat)}`}
            data-chord-event-id={event.id}
            {...HEADER_ITEM_PROPS}
            onKeyDown={(keyboardEvent) => onKeyDown(keyboardEvent, event)}
            onPointerDown={(pointerEvent) => onPointerDown(pointerEvent, event)}
            title={`${getChordDisplayName(rootName, event.quality)} — ${event.duration} beats`}
        >
            <span
                className="relative text-[11px] leading-[17px] font-normal whitespace-nowrap"
                style={name.offset === 0 ? undefined : { left: name.offset }}
            >
                {name.label}
            </span>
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
    <div className="relative flex-1 h-full" {...dragHandlers}>
        {/* Names the row on hover; it stands under the chips, so they keep their own tooltips. */}
        <div className="absolute inset-y-0 left-0 w-4" title="Chords" aria-hidden="true" />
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
                    viewportWidth={viewportWidth}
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
