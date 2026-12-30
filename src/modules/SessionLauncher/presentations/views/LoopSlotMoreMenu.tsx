import { type MouseEvent, type ReactElement, type Ref, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Separator } from '#/components/ui/separator';
import { Slider } from '#/components/ui/slider';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type LoopSlot } from '../../stores/loopStationStore';
import { stopSlot } from '../../useCases/loopStation/stopSlot';
import { type CellFocusTarget } from '../helpers/describeLoopSlotCell';

type FeedbackProps = {
    label: string;
    feedback: number;
    onFeedbackChange: (feedback: number) => void;
};

type LoopSlotMoreMenuProps = {
    ref: Ref<HTMLButtonElement>;
    slot: LoopSlot;
    slotNumber: number;
    trackName: string;
    offersStop: boolean;
    /** Set when the menu and its key leave the cell while either holds focus. */
    focusTargetRef: RefObject<CellFocusTarget | null>;
    feedback: number;
    onFeedbackChange: (feedback: number) => void;
    onClear: () => void;
};

function redoLastLayer(slotId: string): void {
    void executeUserAppAction(
        { type: 'toggleLoopRecord', payload: { slotId, direction: 'redo' } },
        { skipMacroRecording: true }
    ).catch((error: unknown) => logger.error(new Error('Loop Station Redo failed', { cause: error })));
}

function OverdubFeedback({ label, feedback, onFeedbackChange }: FeedbackProps): ReactElement {
    return (
        <>
            <Separator className="-mx-[5px] my-[5px] data-[orientation=horizontal]:w-auto" />
            <Stack gap={1} className="px-2 pt-[3px]">
                <Row justify="between" className="text-dense text-text-secondary">
                    <span>Overdub feedback</span>
                    <span className="text-text-primary tabular-nums">{feedback}%</span>
                </Row>
                <Slider
                    aria-label={label}
                    aria-valuetext={`${feedback}%`}
                    min={0}
                    max={100}
                    step={1}
                    value={[feedback]}
                    onValueChange={(values) => onFeedbackChange(values[0] ?? feedback)}
                />
            </Stack>
        </>
    );
}

type MoreMenuRowsProps = {
    slot: LoopSlot;
    slotNumber: number;
    trackName: string;
    offersStop: boolean;
    onClose: () => void;
    onClear: () => void;
};

function MoreMenuRows({ slot, slotNumber, trackName, offersStop, onClose, onClear }: MoreMenuRowsProps): ReactElement {
    return (
        <>
            {offersStop ? (
                <Button
                    variant="row"
                    size="bar"
                    aria-label={`Stop slot ${slotNumber} on ${trackName}`}
                    onClick={() => {
                        onClose();
                        stopSlot(slot.id);
                    }}
                >
                    Stop
                </Button>
            ) : null}
            <Button
                variant="row"
                size="bar"
                aria-label={`Redo last layer on slot ${slotNumber} for ${trackName}`}
                disabled={slot.overdubHistory !== 'redo'}
                onClick={() => {
                    onClose();
                    redoLastLayer(slot.id);
                }}
            >
                Redo last layer
            </Button>
            <Button
                variant="row"
                size="bar"
                aria-label={`Clear loop, slot ${slotNumber} on ${trackName}`}
                onClick={onClear}
            >
                Clear loop
            </Button>
        </>
    );
}

type MoreKeyProps = {
    ref: Ref<HTMLButtonElement>;
    slotId: string;
    label: string;
    feedback: number;
    /** The next overdub keeps less than all of the loop, which the key marks and words in a tooltip. */
    isFeedbackLowered: boolean;
    onPress: (event: MouseEvent<HTMLButtonElement>) => void;
};

/** Where focus goes as the menu opens, closes and leaves. No row may take it by script after a pointer press. */
function useMoreMenuFocus(slotId: string, focusTargetRef: RefObject<CellFocusTarget | null>) {
    const contentRef = useRef<HTMLDivElement>(null);
    const isPointerPressRef = useRef(false);
    const isClearingRef = useRef(false);

    // A slot that empties on its own takes the menu and its key with it, and any focus in either.
    useLayoutEffect(() => {
        return () => {
            const holder = document.activeElement?.closest('[data-loop-menu]');
            if (holder?.getAttribute('data-loop-menu') === slotId) {
                focusTargetRef.current = 'cell';
            }
        };
    }, [slotId, focusTargetRef]);

    return {
        contentRef,
        notePress: (event: MouseEvent<HTMLButtonElement>): void => {
            isPointerPressRef.current = event.detail > 0;
        },
        noteClearing: (): void => {
            isClearingRef.current = true;
        },
        // A row focused by script would take the next Space, so after a pointer press the menu itself has focus.
        onOpenAutoFocus: (event: Event): void => {
            if (isPointerPressRef.current) {
                event.preventDefault();
                // The menu is not yet placed, so focusing it must not scroll the page to it.
                contentRef.current?.focus({ preventScroll: true });
            }
        },
        // Clearing takes the menu's key away, so focus has already been moved off it.
        onCloseAutoFocus: (event: Event): void => {
            if (isClearingRef.current) {
                event.preventDefault();
                isClearingRef.current = false;
            }
        },
    };
}

function MoreKey({ ref, slotId, label, feedback, isFeedbackLowered, onPress }: MoreKeyProps): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                    <Button
                        ref={ref}
                        variant="ghost"
                        size="bar"
                        className="absolute top-9 left-[183px] w-[37px] gap-0.5 px-0 text-text-tertiary aria-expanded:daw-key-on aria-expanded:text-text-primary"
                        aria-label={label}
                        data-loop-menu={slotId}
                        onClick={onPress}
                    >
                        {isFeedbackLowered ? (
                            <span
                                aria-hidden="true"
                                data-testid="loop-slot-feedback-lamp"
                                className="daw-bulb size-1 shrink-0 rounded-full"
                            />
                        ) : null}
                        More
                    </Button>
                </PopoverTrigger>
            </TooltipTrigger>
            {isFeedbackLowered ? <TooltipContent side="top">Overdub feedback {feedback}%</TooltipContent> : null}
        </Tooltip>
    );
}

/** A slot's less frequent actions, and the feedback its next overdub keeps. */
export const LoopSlotMoreMenu = ({
    ref,
    slot,
    slotNumber,
    trackName,
    offersStop,
    focusTargetRef,
    feedback,
    onFeedbackChange,
    onClear,
}: LoopSlotMoreMenuProps): ReactElement => {
    const [isOpen, setIsOpen] = useState(false);
    const { contentRef, notePress, noteClearing, onOpenAutoFocus, onCloseAutoFocus } = useMoreMenuFocus(
        slot.id,
        focusTargetRef
    );
    const hasLayers = slot.layers.length > 0;
    const menuLabel = `More actions for slot ${slotNumber} on ${trackName}`;

    return (
        <Popover open={isOpen} onOpenChange={setIsOpen}>
            <MoreKey
                ref={ref}
                slotId={slot.id}
                label={menuLabel}
                feedback={feedback}
                isFeedbackLowered={hasLayers && feedback < 100}
                onPress={notePress}
            />
            <PopoverContent
                ref={contentRef}
                aria-label={menuLabel}
                align="start"
                className="w-[212px] p-[5px]"
                data-loop-menu={slot.id}
                data-menu-track={slot.trackId}
                data-row={slot.row}
                onOpenAutoFocus={onOpenAutoFocus}
                onCloseAutoFocus={onCloseAutoFocus}
            >
                <MoreMenuRows
                    slot={slot}
                    slotNumber={slotNumber}
                    trackName={trackName}
                    offersStop={offersStop}
                    onClose={() => setIsOpen(false)}
                    onClear={() => {
                        noteClearing();
                        setIsOpen(false);
                        onClear();
                    }}
                />
                {hasLayers ? (
                    <OverdubFeedback
                        label={`Overdub feedback for ${trackName}, slot ${slotNumber}`}
                        feedback={feedback}
                        onFeedbackChange={onFeedbackChange}
                    />
                ) : null}
            </PopoverContent>
        </Popover>
    );
};
