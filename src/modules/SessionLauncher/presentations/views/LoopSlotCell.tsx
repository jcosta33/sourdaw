import { type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { Plus } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type LoopSlot } from '../../stores/loopStationStore';
import { clearSlot } from '../../useCases/loopStation/clearSlot';
import { createSlot } from '../../useCases/loopStation/createSlot';
import { stopSlot } from '../../useCases/loopStation/stopSlot';
import { triggerSlot } from '../../useCases/loopStation/triggerSlot';
import { describeLoopSlotCell, type LoopSlotCellDescription } from '../helpers/describeLoopSlotCell';
import { formatLoopLength } from '../helpers/loopStationProgress';

import { LoopSlotDisc } from './LoopSlotDisc';
import { LoopSlotMoreMenu } from './LoopSlotMoreMenu';
import { LoopSlotProgressReadout } from './LoopSlotProgressReadout';
import { LoopSlotRecordKey } from './LoopSlotRecordKey';
import { LoopSlotUndoKey, type UndoFocusLoss } from './LoopSlotUndoKey';

type LoopSlotTiming = {
    numerator: number;
    beatsPerBar: number;
    discretePlayheadPosition: number;
};

type LoopSlotCellProps = LoopSlotTiming & {
    trackId: string;
    trackName: string;
    canStartCapture: boolean;
    row: number;
    slot: LoopSlot | undefined;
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
        return <span>{formatLoopLength(slot.lengthBeats, beatsPerBar)}</span>;
    }
    return (
        <LoopSlotProgressReadout
            slot={slot}
            numerator={numerator}
            discretePlayheadPosition={discretePlayheadPosition}
        />
    );
}

function LoopSlotText(props: LoopSlotTextProps): ReactElement {
    const { description } = props;

    return (
        <div className="absolute top-[11px] left-[71px] h-[46px] w-16 text-dense leading-[15px] text-text-tertiary">
            <span
                role="status"
                className={cn(
                    'absolute top-0 left-0 w-16 text-[13px] leading-4',
                    description.tint === 'none' ? 'text-text-secondary' : 'text-text-primary'
                )}
            >
                {description.word}
            </span>
            <div className="absolute top-4 left-0 whitespace-nowrap">
                <LoopSlotSecondLine {...props} />
            </div>
            <div className="absolute top-[31px] left-0 whitespace-nowrap">{description.thirdLine}</div>
        </div>
    );
}

type LoopSlotContentProps = LoopSlotTextProps & {
    slotNumber: number;
    trackName: string;
    feedback: number;
    discRef: RefObject<HTMLButtonElement | null>;
    moreRef: RefObject<HTMLButtonElement | null>;
    undoFocusLossRef: RefObject<UndoFocusLoss | null>;
    onFeedbackChange: (feedback: number) => void;
    onClear: () => void;
};

function LoopSlotContent({
    slotNumber,
    trackName,
    feedback,
    discRef,
    moreRef,
    undoFocusLossRef,
    onFeedbackChange,
    onClear,
    ...textProps
}: LoopSlotContentProps): ReactElement {
    const { slot, description } = textProps;
    const { disc, recordKey } = description;
    const discVerb = disc.action === 'stop' ? 'Stop' : 'Play';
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
            <LoopSlotDisc
                ref={discRef}
                disc={disc}
                lit={description.tint !== 'none'}
                label={`${discVerb} slot ${slotNumber} on ${trackName}`}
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
                    focusLossRef={undoFocusLossRef}
                />
            ) : null}
            {description.hasMore ? (
                <LoopSlotMoreMenu
                    ref={moreRef}
                    slot={slot}
                    slotNumber={slotNumber}
                    trackName={trackName}
                    feedback={feedback}
                    onFeedbackChange={onFeedbackChange}
                    onClear={onClear}
                />
            ) : null}
        </>
    );
}

function NewSlotKey({ label, onPress }: { label: string; onPress: () => void }): ReactElement {
    return (
        <Button
            variant="bare"
            size="bare"
            className="absolute inset-0 gap-[7px] text-dense text-choice-idle hover:text-text-primary focus-visible:ring-inset"
            aria-label={label}
            onClick={onPress}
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
    canStartCapture,
    row,
    slot,
    numerator,
    beatsPerBar,
    discretePlayheadPosition,
}: LoopSlotCellProps): ReactElement => {
    const [draft, setDraft] = useState<{ slotId: string; feedback: number }>();
    const cellRef = useRef<HTMLDivElement>(null);
    const discRef = useRef<HTMLButtonElement>(null);
    const moreRef = useRef<HTMLButtonElement>(null);
    const undoFocusLossRef = useRef<UndoFocusLoss | null>(null);
    const slotNumber = row + 1;
    const description = slot ? describeLoopSlotCell(slot, canStartCapture) : null;
    const isDiscDisabled = description?.disc.disabled === true;
    const feedback = slot && draft?.slotId === slot.id ? draft.feedback : 100;

    useLayoutEffect(() => {
        const undoFocusLoss = undoFocusLossRef.current;
        if (undoFocusLoss !== null) {
            undoFocusLossRef.current = null;
            // A key focused by script takes the next Space, so only a keyboard press is handed on to More.
            const more = undoFocusLoss === 'keyboard' ? moreRef.current : null;
            (more ?? cellRef.current)?.focus();
        }
        // Stopping a slot with nothing recorded disables the key that was pressed.
        if (isDiscDisabled && document.activeElement === discRef.current) {
            cellRef.current?.focus();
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
                    feedback={feedback}
                    discRef={discRef}
                    moreRef={moreRef}
                    undoFocusLossRef={undoFocusLossRef}
                    onFeedbackChange={(value) => setDraft({ slotId: slot.id, feedback: value })}
                    onClear={() => clearHere(slot.id)}
                />
            ) : (
                <NewSlotKey label={`Create loop slot row ${slotNumber} on ${trackName}`} onPress={createHere} />
            )}
        </div>
    );
};
