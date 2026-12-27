import { type KeyboardEvent, type ReactElement, useId } from 'react';

import { createPortal } from 'react-dom';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { type TimeSignatureControlState } from '../hooks/useTimeSignatureEditorState';

type TimeSignatureControlProps = {
    control: TimeSignatureControlState;
};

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

function TimeSigScopeNote({
    target,
    position,
    onPanelElement,
    descriptionId,
}: {
    target: TimeSignatureControlState['timeSigEditTarget'];
    position: TimeSignatureControlState['timeSigPanelPosition'];
    onPanelElement: TimeSignatureControlState['setTimeSigPanelElement'];
    descriptionId: string;
}): ReactElement {
    return (
        <div
            ref={onPanelElement}
            id={descriptionId}
            role="note"
            aria-label="Time signature edit scope"
            data-testid="transport-time-signature-scope"
            className="daw-floating-surface pointer-events-none fixed z-50 w-56 rounded-lg px-2.5 py-1.5 text-[11px] leading-snug"
            style={{
                ...position,
                maxWidth: 'min(14rem, calc(100vw - 1.5rem))',
            }}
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

const DISABLED_CONTROL_CLASSES =
    'aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-text-secondary aria-disabled:active:translate-y-0 aria-disabled:active:border-0 aria-disabled:active:[background:none] aria-disabled:active:shadow-none';

function TimeSigInlineEditor({
    control,
    onEditorElement,
    onPanelElement,
    descriptionId,
}: {
    control: TimeSignatureControlState;
    onEditorElement: TimeSignatureControlState['setTimeSigEditorElement'];
    onPanelElement: TimeSignatureControlState['setTimeSigPanelElement'];
    descriptionId: string;
}): ReactElement {
    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLSelectElement>): void => {
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            control.commitTimeSig();
        }
        if (event.key === 'Escape') {
            control.cancelTimeSigEdit();
        }
    };

    return (
        <>
            <div ref={onEditorElement} className="inline-flex items-center">
                <Row gap={0.5}>
                    <DawCompactInput
                        type="number"
                        value={control.numValue}
                        onChange={(event) => control.setNumValue(event.target.value)}
                        onKeyDown={handleKeyDown}
                        size="micro"
                        align="center"
                        monospace
                        className="w-8"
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
                        onKeyDown={handleKeyDown}
                        onBlur={control.commitTimeSig}
                        align="center"
                        className="w-10 font-mono"
                        aria-label="Time signature denominator"
                        aria-describedby={descriptionId}
                    >
                        <option value="2">2</option>
                        <option value="4">4</option>
                        <option value="8">8</option>
                        <option value="16">16</option>
                    </DawCompactSelect>
                </Row>
            </div>
            {createPortal(
                <TimeSigScopeNote
                    target={control.timeSigEditTarget}
                    position={control.timeSigPanelPosition}
                    onPanelElement={onPanelElement}
                    descriptionId={descriptionId}
                />,
                document.body
            )}
        </>
    );
}

export const TimeSignatureControl = ({ control }: TimeSignatureControlProps): ReactElement => {
    const scopeDescriptionId = useId();
    const activeTimeSig = control.timeSignatureField;
    const { ariaLabel, tooltip, isReadOnly } = getTimeSigPresentation(control);

    if (control.editingTimeSig) {
        return (
            <TimeSigInlineEditor
                control={control}
                onEditorElement={control.setTimeSigEditorElement}
                onPanelElement={control.setTimeSigPanelElement}
                descriptionId={scopeDescriptionId}
            />
        );
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                        if (isReadOnly) {
                            return;
                        }
                        control.startTimeSigEdit();
                    }}
                    aria-label={ariaLabel}
                    aria-disabled={isReadOnly || undefined}
                    data-testid="transport-time-signature"
                    className={cn('px-2 py-0.5', DISABLED_CONTROL_CLASSES)}
                >
                    <span
                        className={cn(
                            'text-lg font-mono font-medium',
                            activeTimeSig.differsFromBase ? 'text-foreground' : 'text-muted-foreground'
                        )}
                    >
                        {activeTimeSig.numerator}/{activeTimeSig.denominator}
                    </span>
                </Button>
            </TooltipTrigger>
            <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
    );
};
