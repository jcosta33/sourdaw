import { type FocusEvent, type KeyboardEvent, type ReactElement, type RefObject, useId, useRef } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { NUMBER_FIELD_CLASS_NAME } from '../helpers/numberFieldClassName';
import { useReadoutFocusReturn } from '../hooks/useReadoutFocusReturn';
import { type TempoEditorState } from '../hooks/useTempoEditorState';
import { type TimeSignatureControlState } from '../hooks/useTimeSignatureEditorState';

type TimeSigPresentation = {
    ariaLabel: string;
    tooltip: string;
    isReadOnly: boolean;
};

function getTimeSigPresentation(control: TimeSignatureControlState): TimeSigPresentation {
    const activeTimeSig = control.timeSignatureField;
    const meterText = `${activeTimeSig.numerator}/${activeTimeSig.denominator}`;
    const baseText = `${activeTimeSig.baseNumerator}/${activeTimeSig.baseDenominator}`;

    if (!control.hasTransportState) {
        return {
            ariaLabel: `Time signature: ${meterText} (transport state not loaded yet).`,
            tooltip: 'The transport state has not loaded yet.',
            isReadOnly: true,
        };
    }
    if (activeTimeSig.isMidBarEvent && activeTimeSig.changeBeat !== null) {
        return {
            ariaLabel: `Time signature: ${meterText} (mid-bar event at beat ${activeTimeSig.changeBeat}, read-only here).`,
            tooltip: `Active meter at the playhead (mid-bar event at beat ${activeTimeSig.changeBeat}; cannot be edited here).`,
            isReadOnly: true,
        };
    }
    if (activeTimeSig.editTarget === 'event' && activeTimeSig.changeBeat !== null) {
        return {
            ariaLabel: `Time signature: ${meterText} (event at beat ${activeTimeSig.changeBeat}, project base ${baseText}). Click to edit.`,
            tooltip: `Active meter at the playhead (event at beat ${activeTimeSig.changeBeat}; project base ${baseText}). Click to edit.`,
            isReadOnly: false,
        };
    }
    if (activeTimeSig.differsFromBase) {
        return {
            ariaLabel: `Time signature: ${meterText} (project base ${baseText}). Click to edit.`,
            tooltip: `Active meter at the playhead (project base ${baseText}). Click to edit.`,
            isReadOnly: false,
        };
    }
    return {
        ariaLabel: `Time signature: ${meterText}. Click to edit.`,
        tooltip: 'Click to edit time signature',
        isReadOnly: false,
    };
}

const DISABLED_CONTROL_CLASSES =
    'aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-text-secondary aria-disabled:active:translate-y-0 aria-disabled:active:border-0 aria-disabled:active:[background:none] aria-disabled:active:shadow-none';

function TimeSigScopeNote({
    target,
    descriptionId,
}: {
    target: TimeSignatureControlState['timeSigEditTarget'];
    descriptionId: string;
}): ReactElement {
    return (
        <div
            id={descriptionId}
            role="note"
            aria-label="Time signature edit scope"
            data-testid="transport-time-signature-scope"
            className="pointer-events-none mt-2 rounded-md border border-border px-2.5 py-1.5 text-[11px] leading-snug"
        >
            {target?.kind === 'event' ? (
                <>
                    <div className="font-semibold text-foreground">Meter event · beat {target.beat}</div>
                    <div className="text-muted-foreground">
                        Updates this event only. Project base is {target.baseNumerator}/{target.baseDenominator}.
                    </div>
                </>
            ) : (
                <>
                    <div className="font-semibold text-foreground">Project base meter</div>
                    <div className="text-muted-foreground">
                        {target?.hasBeatZeroOverride
                            ? 'Updates the project starting meter. A meter event at beat 0 currently overrides it.'
                            : 'Updates the project-wide starting time signature.'}
                    </div>
                </>
            )}
        </div>
    );
}

/** Numerator and denominator. Enter commits, Escape cancels, and leaving commits. */
const TimeSignatureFields = ({
    time,
    triggerRef,
    descriptionId,
}: {
    time: TempoEditorState;
    triggerRef: RefObject<HTMLButtonElement | null>;
    descriptionId: string;
}): ReactElement => {
    const control = time.timeSignatureControl;

    const commitWhenFocusLeaves = (event: FocusEvent<HTMLSelectElement>): void => {
        const next = event.relatedTarget;
        if (next instanceof Node) {
            const popover = event.currentTarget.closest('[role="dialog"]');
            if (popover?.contains(next) === true) {
                return;
            }
            // Pressing the popover's own readout closes and commits through its toggle. Committing
            // here as well would close first, and the click would open the popover again.
            if (triggerRef.current?.contains(next) === true) {
                return;
            }
        }
        control.commitTimeSig();
    };

    const commitOnEnter = (event: KeyboardEvent<HTMLInputElement | HTMLSelectElement>): void => {
        if (!event.nativeEvent.isComposing && event.key === 'Enter') {
            control.commitTimeSig();
        }
    };

    return (
        <>
            <Row gap={1}>
                <DawCompactInput
                    type="number"
                    value={control.numValue}
                    onChange={(event) => control.setNumValue(event.target.value)}
                    onKeyDown={commitOnEnter}
                    size="micro"
                    align="center"
                    className={cn('w-8', NUMBER_FIELD_CLASS_NAME)}
                    min={1}
                    max={32}
                    autoFocus
                    aria-label="Time signature numerator"
                    aria-describedby={descriptionId}
                />
                <span className="text-xs text-muted-foreground">/</span>
                <DawCompactSelect
                    value={control.denValue}
                    onChange={(event) => control.setDenValue(event.target.value)}
                    onBlur={commitWhenFocusLeaves}
                    onKeyDown={commitOnEnter}
                    align="center"
                    className="w-14 tabular-nums"
                    aria-label="Time signature denominator"
                    aria-describedby={descriptionId}
                >
                    <option value="2">2</option>
                    <option value="4">4</option>
                    <option value="8">8</option>
                    <option value="16">16</option>
                </DawCompactSelect>
            </Row>
            <TimeSigScopeNote target={control.timeSigEditTarget} descriptionId={descriptionId} />
        </>
    );
};

export const TimeSignatureReadout = ({
    time,
    popoverSideOffset,
}: {
    time: TempoEditorState;
    popoverSideOffset?: number;
}): ReactElement => {
    const control = time.timeSignatureControl;
    const activeTimeSig = control.timeSignatureField;
    const { ariaLabel, tooltip, isReadOnly } = getTimeSigPresentation(control);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const scopeDescriptionId = useId();
    const focusReturn = useReadoutFocusReturn(control.editingTimeSig);

    return (
        <Popover
            open={control.editingTimeSig}
            onOpenChange={(open) => {
                if (open) {
                    if (!isReadOnly) {
                        control.startTimeSigEdit();
                    }
                    return;
                }
                control.commitTimeSig();
            }}
        >
            <Tooltip>
                <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                        <Button
                            ref={triggerRef}
                            onClick={focusReturn.onTriggerClick}
                            variant="bare"
                            size="bare"
                            aria-label={ariaLabel}
                            aria-disabled={isReadOnly || undefined}
                            data-testid="transport-time-signature"
                            className={cn(
                                'grid justify-start justify-items-start gap-px rounded-sm font-normal',
                                DISABLED_CONTROL_CLASSES
                            )}
                        >
                            {/* Wide enough for 12/16. */}
                            <span
                                className={cn(
                                    'w-[4.75ch] text-left text-[13px] leading-4 tabular-nums',
                                    activeTimeSig.differsFromBase && 'text-foreground'
                                )}
                            >
                                {activeTimeSig.numerator}/{activeTimeSig.denominator}
                            </span>
                            <span className="text-[11px] leading-[14px] tracking-[0.01em] text-text-tertiary">
                                Time
                            </span>
                        </Button>
                    </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>{tooltip}</TooltipContent>
            </Tooltip>
            <PopoverContent
                sideOffset={popoverSideOffset}
                aria-label="Time signature"
                className="w-auto"
                onKeyDownCapture={focusReturn.onContentKeyDownCapture}
                onPointerDownCapture={focusReturn.onContentPointerDownCapture}
                onCloseAutoFocus={focusReturn.onCloseAutoFocus}
                onEscapeKeyDown={(event) => {
                    // Cancel here: closing on its own would commit.
                    event.preventDefault();
                    if (!event.isComposing) {
                        control.cancelTimeSigEdit();
                    }
                }}
            >
                <TimeSignatureFields time={time} triggerRef={triggerRef} descriptionId={scopeDescriptionId} />
            </PopoverContent>
        </Popover>
    );
};
