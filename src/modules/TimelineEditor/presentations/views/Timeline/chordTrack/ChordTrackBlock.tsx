import { type ComponentPropsWithoutRef, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { DawInlineHint } from '#/components/daw/DawInlineHint';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useFontRevision } from '#/components/useFontRevision';
import { formatChordName } from '#/modules/MIDI/useCases';
import { cn } from '#/utils/Styles/cn';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { HEADER_ITEM_PROPS } from '#/utils/UI/keepFocusOnPress';

import { fitChordLabel, getChordEventName, measureChordLabel } from './chordLabel';
import {
    type ChordTrackEvent,
    type DragState,
    beatToX,
    getUncoveredWidth,
    isChordBlockCulled,
    placeChordName,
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
    /** The chord that has the focus, which stays mounted wherever it stands. */
    focusedChordId: string | null;
    pending: boolean;
    pixelsPerBeat: number;
    scrollX: number;
    viewportWidth: number;
    useFlats: boolean;
    dragHandlers: ChordTrackDragHandlers;
    onChordKeyDown: (keyboardEvent: KeyboardEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    onChordPointerDown: (pointerEvent: PointerEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
};

type ChordTrackBlockProps = {
    event: ChordTrackEvent;
    x: number;
    chipWidth: number;
    /** The beats every chord is drawn at, to tell where the next one covers this chip. */
    starts: number[];
    beat: number;
    pixelsPerBeat: number;
    viewportWidth: number;
    useFlats: boolean;
    pending: boolean;
    expanded: boolean;
    /** The chip is drawn above every other, so nothing covers its name. */
    dragged: boolean;
    onKeyDown: (keyboardEvent: KeyboardEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    onPointerDown: (pointerEvent: PointerEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
};

const ChordTrackBlock = ({
    event,
    x,
    chipWidth,
    starts,
    beat,
    pixelsPerBeat,
    viewportWidth,
    useFlats,
    pending,
    expanded,
    dragged,
    onKeyDown,
    onPointerDown,
}: ChordTrackBlockProps): ReactElement => {
    const rootName = formatChordName({ ...event, quality: 'major' }, useFlats);
    const fontRevision = useFontRevision();
    const measure = (text: string): number => measureChordLabel(text, fontRevision);
    const nameWidth = dragged ? chipWidth : getUncoveredWidth(chipWidth, beat, starts, pixelsPerBeat);
    const name = placeChordName({
        chipLeft: x,
        chipWidth: nameWidth,
        viewportWidth,
        fit: (innerWidth) => fitChordLabel({ rootName, quality: event.quality }, innerWidth, measure),
        measure,
    });
    // The name is centred in the chip, so it moves to the middle of the part that shows.
    const offset = name.label === '' ? 0 : name.offset - (chipWidth - nameWidth) / 2;

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            // Top-aligned: the 17px line in an 18px chip would otherwise be centred a pixel low.
            // The ring and the forced-colours edge are drawn inside the chip, since the lane clips what
            // reaches past it.
            className={cn(
                'absolute top-px bottom-px flex items-start justify-center overflow-hidden rounded-[2px] bg-timeline-chord-chip p-0 text-center text-text-secondary cursor-grab hover:brightness-110 active:cursor-grabbing outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring forced-colors:-outline-offset-1',
                FILLED_SHAPE_EDGE_CLASS_NAME,
                dragged && 'z-10'
            )}
            style={{ left: x, width: chipWidth }}
            aria-disabled={pending}
            aria-expanded={expanded}
            aria-haspopup="menu"
            aria-label={`${getChordEventName(event, useFlats)} chord at beat ${String(event.beat)}`}
            data-chord-event-id={event.id}
            {...HEADER_ITEM_PROPS}
            onKeyDown={(keyboardEvent) => onKeyDown(keyboardEvent, event)}
            onPointerDown={(pointerEvent) => onPointerDown(pointerEvent, event)}
            title={`${getChordEventName(event, useFlats)} — ${event.duration} beats`}
        >
            <span
                className="relative text-[11px] leading-[17px] font-normal whitespace-nowrap"
                style={offset === 0 ? undefined : { left: offset }}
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
    focusedChordId,
    pending,
    pixelsPerBeat,
    scrollX,
    viewportWidth,
    useFlats,
    dragHandlers,
    onChordKeyDown,
    onChordPointerDown,
}: ChordTrackBlocksProps): ReactElement => {
    const previewBeatOf = (event: ChordTrackEvent): number | null =>
        dragState?.eventId === event.id ? dragState.previewBeat : null;
    const starts = events.map((event) => previewBeatOf(event) ?? event.beat);

    return (
        <div className="relative isolate flex-1 h-full" {...dragHandlers}>
            {/* Names the row on hover; it stands under the chips, so they keep their own tooltips. */}
            <div className="absolute inset-y-0 left-0 w-4" title="Chords" aria-hidden="true" />
            {events.map((event) => {
                const dragPreviewBeat = previewBeatOf(event);
                const displayedBeat = dragPreviewBeat ?? event.beat;
                const x = beatToX(displayedBeat, pixelsPerBeat, scrollX);
                const width = resolveChordBlockWidth(event.duration, pixelsPerBeat);
                // Cull off-screen blocks against the real viewport width — a fixed
                // guess here hid chord blocks on wide viewports (#2039). The dragged
                // block holds pointer capture, so it stays mounted wherever its preview
                // sits: unmounting it would release capture and end the drag early. A focused
                // block stays too, or the focus would go with it.
                const isHeld = dragPreviewBeat !== null || event.id === focusedChordId;
                if (!isHeld && isChordBlockCulled(x, width, viewportWidth)) {
                    return null;
                }
                return (
                    <ChordTrackBlock
                        key={event.id}
                        event={event}
                        x={x}
                        chipWidth={width}
                        starts={starts}
                        beat={displayedBeat}
                        pixelsPerBeat={pixelsPerBeat}
                        viewportWidth={viewportWidth}
                        useFlats={useFlats}
                        pending={pending}
                        expanded={expandedChordId === event.id}
                        dragged={dragPreviewBeat !== null}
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
};
