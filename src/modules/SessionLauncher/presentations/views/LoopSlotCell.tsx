import { type ReactElement, type RefObject, useLayoutEffect, useRef } from 'react';

import { Plus } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { DEFAULT_OVERDUB_FEEDBACK, type LoopSlot } from '../../stores/loopStationStore';
import { clearSlot } from '../../useCases/loopStation/clearSlot';
import { createSlot } from '../../useCases/loopStation/createSlot';
import { setSlotOverdubFeedback } from '../../useCases/loopStation/setSlotOverdubFeedback';
import { stopSlot } from '../../useCases/loopStation/stopSlot';
import { triggerSlot } from '../../useCases/loopStation/triggerSlot';
import {
    type CaptureAvailability,
    type CellFocusTarget,
    describeLoopSlotCell,
    type LoopSlotCellDescription,
} from '../helpers/describeLoopSlotCell';
import { formatLoopLength } from '../helpers/loopStationProgress';

import { LoopSlotDisc } from './LoopSlotDisc';
import { LoopSlotMoreMenu } from './LoopSlotMoreMenu';
import { LoopSlotProgressReadout } from './LoopSlotProgressReadout';
import { LoopSlotRecordKey } from './LoopSlotRecordKey';
import { LoopSlotUndoKey } from './LoopSlotUndoKey';

import type { describeLoopStationPadKey } from '#/modules/CommandInterface/useCases';

type LoopSlotTiming = {
    numerator: number;
    beatsPerBar: number;
    discretePlayheadPosition: number;
};

type LoopSlotCellProps = LoopSlotTiming & {
    trackId: string;
    trackName: string;
    takesNewSlot: boolean;
    captureAvailability: CaptureAvailability;
    row: number;
    slot: LoopSlot | undefined;
    /** The computer key that plays this pad while the keys are armed, or null where none does. */
    padKey: ReturnType<typeof describeLoopStationPadKey>;
};

type LoopSlotTextProps = LoopSlotTiming & {
    slot: LoopSlot;
    description: LoopSlotCellDescription;
};

function LoopSlotSecondLine({
    slot,
    description,
    numerator,
    beatsPerBar,
    discretePlayheadPosition,
}: LoopSlotTextProps): ReactElement | null {
    if (description.secondLine === 'none') {
        return null;
    }
    if (description.secondLine === 'length') {
        const loopBeatsPerBar = slot.recordedBeatsPerBar === undefined ? beatsPerBar : slot.recordedBeatsPerBar;
        const length = formatLoopLength(slot.lengthBeats, loopBeatsPerBar);
        return length === '' ? null : <div className="whitespace-nowrap">{length}</div>;
    }
    return (
        <LoopSlotProgressReadout
            slot={slot}
            numerator={numerator}
            discretePlayheadPosition={discretePlayheadPosition}
        />
    );
}

// The lines flow, so one with nothing to say leaves no gap above the next.
function LoopSlotText(props: LoopSlotTextProps): ReactElement {
    const { description } = props;

    return (
        <div className="absolute top-[11px] left-[71px] h-[46px] w-16 text-dense leading-[15px] text-(--loop-cell-ink)">
            <span
                role="status"
                className={cn(
                    'block text-[13px] leading-4',
                    description.tint === 'none' ? 'text-text-secondary' : 'text-text-primary'
                )}
            >
                {description.word}
            </span>
            <LoopSlotSecondLine {...props} />
            <div className="whitespace-nowrap">{description.thirdLine}</div>
        </div>
    );
}

type LoopSlotContentProps = LoopSlotTextProps & {
    slotNumber: number;
    trackName: string;
    padKey: LoopSlotCellProps['padKey'];
    feedback: number;
    moreRef: RefObject<HTMLButtonElement | null>;
    focusTargetRef: RefObject<CellFocusTarget | null>;
    onFeedbackChange: (feedback: number) => void;
    onClear: () => void;
};

function LoopSlotContent({
    slotNumber,
    trackName,
    padKey,
    feedback,
    moreRef,
    focusTargetRef,
    onFeedbackChange,
    onClear,
    ...textProps
}: LoopSlotContentProps): ReactElement {
    const { slot, description } = textProps;
    const { disc, recordKey } = description;
    const discVerb = disc.action === 'stop' ? 'Stop' : 'Play';
    // The pad's key only ever plays, so no other disc may claim it.
    const playsByKey = disc.action === 'play' && !disc.disabled;
    const recordLabel = recordKey.word === 'Finish' ? 'Finish' : 'Record or overdub';

    const toggleRecording = (): void => {
        const payload = slot.state === 'playing' ? { slotId: slot.id, feedback } : { slotId: slot.id };
        void executeUserAppAction({ type: 'toggleLoopRecord', payload }).catch((error: unknown) =>
            logger.error(new Error('Loop Station Record action failed', { cause: error }))
        );
    };
    const pressDisc = (): void => {
        if (disc.action === 'stop') {
            stopSlot(slot.id);
            return;
        }
        triggerSlot(slot.id);
    };

    return (
        <>
            {padKey ? <PadLetter label={padKey.label} /> : null}
            <LoopSlotDisc
                slot={slot}
                disc={disc}
                lit={description.tint !== 'none'}
                label={`${discVerb} slot ${slotNumber} on ${trackName}`}
                keyShortcuts={playsByKey ? padKey?.ariaKeyShortcuts : undefined}
                onPress={pressDisc}
            />
            <LoopSlotText {...textProps} />
            <LoopSlotRecordKey
                recordKey={recordKey}
                label={`${recordLabel} slot ${slotNumber} on ${trackName}`}
                onPress={toggleRecording}
            />
            {description.canUndo ? (
                <LoopSlotUndoKey
                    slotId={slot.id}
                    label={`Undo last layer on slot ${slotNumber} for ${trackName}`}
                    focusTargetRef={focusTargetRef}
                />
            ) : null}
            {description.hasMore ? (
                <LoopSlotMoreMenu
                    ref={moreRef}
                    slot={slot}
                    slotNumber={slotNumber}
                    trackName={trackName}
                    offersStop={description.menuOffersStop}
                    focusTargetRef={focusTargetRef}
                    feedback={feedback}
                    onFeedbackChange={onFeedbackChange}
                    onClear={onClear}
                />
            ) : null}
        </>
    );
}

// The corner has room for one key glyph behind at most one modifier; anything longer runs under the disc.
function fitsInCorner(label: string): boolean {
    const glyphs = label.split(' ');
    return glyphs.length <= 2 && glyphs.every((glyph) => glyph.length === 1);
}

// Assistive technology hears the key from the disc it plays, so the letter is for the eye only.
function PadLetter({ label }: { label: string }): ReactElement | null {
    if (!fitsInCorner(label)) {
        return null;
    }

    return (
        <span
            aria-hidden="true"
            data-pad-key=""
            className="pointer-events-none absolute top-[3px] left-[5px] text-[12px] leading-[14px] whitespace-nowrap text-(--loop-cell-ink)"
        >
            {label}
        </span>
    );
}

type NewSlotKeyProps = {
    isOffered: boolean;
    label: string;
    onPress: () => void;
};

function NewSlotKey({ isOffered, label, onPress }: NewSlotKeyProps): ReactElement | null {
    if (!isOffered) {
        return null;
    }

    return (
        <Button
            variant="bare"
            size="bare"
            className="absolute inset-0 gap-[7px] text-dense text-choice-idle hover:text-text-primary focus-visible:ring-inset"
            aria-label={label}
            onClick={(event) => {
                if (event.detail <= 1) {
                    onPress();
                }
            }}
        >
            <Plus aria-hidden="true" className="size-3" />
            New slot
        </Button>
    );
}

/** One track's slot in one row. The element stays through every state, so focus can rest on it. */
export const LoopSlotCell = ({
    trackId,
    trackName,
    takesNewSlot,
    captureAvailability,
    row,
    slot,
    padKey,
    numerator,
    beatsPerBar,
    discretePlayheadPosition,
}: LoopSlotCellProps): ReactElement => {
    const cellRef = useRef<HTMLDivElement>(null);
    const moreRef = useRef<HTMLButtonElement>(null);
    const focusTargetRef = useRef<CellFocusTarget | null>(null);
    const slotNumber = row + 1;
    const description = slot ? describeLoopSlotCell(slot, captureAvailability) : null;
    const feedback = slot?.overdubFeedback ?? DEFAULT_OVERDUB_FEEDBACK;

    useLayoutEffect(() => {
        const focusTarget = focusTargetRef.current;
        if (focusTarget !== null) {
            focusTargetRef.current = null;
            const more = focusTarget === 'more' ? moreRef.current : null;
            (more ?? cellRef.current)?.focus();
        }
        // A key that turns disabled under the focus would drop it to the page.
        const focused = document.activeElement;
        if (focused instanceof HTMLButtonElement && focused.disabled && cellRef.current?.contains(focused)) {
            cellRef.current.focus();
        }
    });

    const createHere = (): void => {
        cellRef.current?.focus();
        void createSlot(trackId, row, row).catch((error: unknown) =>
            logger.error(new Error('Loop Station could not create a slot.', { cause: error }))
        );
    };

    // The key that asked for this is about to go, so focus moves to the cell first.
    const clearHere = (slotId: string): void => {
        cellRef.current?.focus();
        void clearSlot(slotId).catch((error: unknown) =>
            logger.error(new Error('Loop Station could not clear a slot.', { cause: error }))
        );
    };

    return (
        <div
            ref={cellRef}
            role="group"
            aria-label={`Slot ${slotNumber} on ${trackName}`}
            tabIndex={-1}
            data-row={row}
            data-tint={description?.tint ?? 'none'}
            className="loop-cell relative h-[67px] shrink-0 border-b border-l border-border-hairline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring"
        >
            {slot && description ? (
                <LoopSlotContent
                    slot={slot}
                    description={description}
                    numerator={numerator}
                    beatsPerBar={beatsPerBar}
                    discretePlayheadPosition={discretePlayheadPosition}
                    slotNumber={slotNumber}
                    trackName={trackName}
                    padKey={padKey}
                    feedback={feedback}
                    moreRef={moreRef}
                    focusTargetRef={focusTargetRef}
                    onFeedbackChange={(value) => setSlotOverdubFeedback(slot.id, value)}
                    onClear={() => clearHere(slot.id)}
                />
            ) : (
                <NewSlotKey
                    isOffered={takesNewSlot}
                    label={`New slot, row ${slotNumber} on ${trackName}`}
                    onPress={createHere}
                />
            )}
        </div>
    );
};
