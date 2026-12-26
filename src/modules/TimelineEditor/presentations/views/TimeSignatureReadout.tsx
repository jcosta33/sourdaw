import { type FocusEvent, type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { NUMBER_FIELD_CLASS_NAME } from '../helpers/numberFieldClassName';
import { type TempoEditorState } from '../hooks/useTempoEditorState';

/** Numerator and denominator. Enter commits, Escape cancels, and leaving commits. */
const TimeSignatureFields = ({ time }: { time: TempoEditorState }): ReactElement => {
    const commitWhenFocusLeaves = (event: FocusEvent<HTMLSelectElement>): void => {
        const next = event.relatedTarget;
        const popover = event.currentTarget.closest('[role="dialog"]');
        if (next instanceof Node && popover?.contains(next) === true) {
            return;
        }
        time.commitTimeSig();
    };

    return (
        <Row gap={1}>
            <DawCompactInput
                type="number"
                value={time.numValue}
                onChange={(event) => time.setNumValue(event.target.value)}
                onKeyDown={(event) => {
                    if (!event.nativeEvent.isComposing && event.key === 'Enter') {
                        time.commitTimeSig();
                    }
                }}
                size="micro"
                align="center"
                className={cn('w-8', NUMBER_FIELD_CLASS_NAME)}
                min={1}
                max={32}
                autoFocus
                aria-label="Time signature numerator"
            />
            <span className="text-xs text-muted-foreground">/</span>
            <DawCompactSelect
                value={time.denValue}
                onChange={(event) => time.setDenValue(event.target.value)}
                onBlur={commitWhenFocusLeaves}
                align="center"
                className="w-14 tabular-nums"
                aria-label="Time signature denominator"
            >
                <option value="2">2</option>
                <option value="4">4</option>
                <option value="8">8</option>
                <option value="16">16</option>
            </DawCompactSelect>
        </Row>
    );
};

export const TimeSignatureReadout = ({ time }: { time: TempoEditorState }): ReactElement => {
    const { timeSignatureNumerator, timeSignatureDenominator } = time.transport;
    const signature = `${timeSignatureNumerator}/${timeSignatureDenominator}`;

    return (
        <Popover
            open={time.editingTimeSig}
            onOpenChange={(open) => {
                if (open) {
                    time.startTimeSigEdit();
                    return;
                }
                time.commitTimeSig();
            }}
        >
            <Tooltip>
                <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                        <Button
                            variant="bare"
                            size="bare"
                            aria-label={`Time signature: ${signature}. Click to edit.`}
                            data-testid="transport-time-signature"
                            className="grid justify-start justify-items-start gap-px rounded-sm font-normal"
                        >
                            {/* Wide enough for 12/16. */}
                            <span className="w-[4.75ch] text-left text-[13px] leading-4 tabular-nums">{signature}</span>
                            <span className="text-[11px] leading-[14px] tracking-[0.01em] text-text-tertiary">
                                Time
                            </span>
                        </Button>
                    </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>Click to edit time signature</TooltipContent>
            </Tooltip>
            <PopoverContent
                aria-label="Time signature"
                className="w-auto"
                onEscapeKeyDown={(event) => {
                    // Cancel here: closing on its own would commit.
                    event.preventDefault();
                    if (!event.isComposing) {
                        time.cancelTimeSigEdit();
                    }
                }}
            >
                <TimeSignatureFields time={time} />
            </PopoverContent>
        </Popover>
    );
};
