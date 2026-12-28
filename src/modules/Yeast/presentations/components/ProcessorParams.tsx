/**
 * ProcessorParams — renders parameter controls for a specific Yeast processor.
 * Each processor type gets its own set of knobs/selectors based on its parameters.
 */
import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { formatMidiNoteName } from '#/utils/noteNames';

import { PROCESSOR_PARAM_DEFAULTS, type ProcessorType } from '../../models/ProcessorCatalog';
import { PROCESSOR_SCALAR_CONTROLS, type ProcessorScalarControl } from '../../models/ProcessorScalarControls';

import type { ChordMemoryCommand } from '../../models/YeastProcessorCommand';

type OnSetParam = (id: string, name: string, value: number, isTransient?: boolean) => void;
type OnCommand = (id: string, command: ChordMemoryCommand) => Promise<unknown> | void;
type GrooveTemplateOption = { id: string; name: string };
type OnSetGrooveTemplate = (
    processorId: string,
    templateId: string,
    amount?: number,
    isTransient?: boolean
) => Promise<unknown> | void;

type Props = {
    processorId: string;
    processorType: ProcessorType;
    /** Live per-parameter values from yeastStore; each control falls back to its compiled default when absent. */
    params?: Record<string, number>;
    onSetParam: OnSetParam;
    onCommand: OnCommand;
    grooveTemplates?: readonly GrooveTemplateOption[];
    selectedGrooveTemplateId?: string;
    grooveAmount?: number;
    onSetGrooveTemplate?: OnSetGrooveTemplate;
};

function formatParamReadout(
    value: number,
    step: number,
    unit?: string,
    formatValue?: (value: number) => string
): string {
    if (formatValue) {
        return formatValue(value);
    }
    const formatted = value.toFixed(step < 1 ? 2 : 0);
    return unit ? `${formatted}${unit}` : formatted;
}

function formatMidiNoteReadout(value: number): string {
    const rounded = Math.round(value);
    return formatMidiNoteName(rounded) ?? String(rounded);
}

const K = ({
    id,
    name,
    label,
    value,
    min,
    max,
    step,
    unit,
    formatValue,
    defaultValue,
    onSetParam,
    onKnobChange,
}: {
    id: string;
    name: string;
    label: string;
    value: number;
    min: number;
    max: number;
    step: number;
    unit?: string;
    formatValue?: (value: number) => string;
    /** Compiled default for this param — alt-click/double-click resets here, not to the live value. */
    defaultValue: number;
    onSetParam: OnSetParam;
    /** Overrides the default param route — the groove amount's knob, which
     *  must never reach the param action (see the groove case below). */
    onKnobChange?: (value: number, isTransient?: boolean) => void;
}): ReactElement => (
    <Stack align="center">
        <RotaryKnob
            value={value}
            // The strip contract: transient samples drive the preview path of
            // onSetParam only (the panel's gesture overlay keeps this
            // controlled knob live under the thumb), and the SETTLED value is
            // the gesture's single guarded dispatch — one write, one undo
            // entry per drag (#2111).
            onChange={(nextValue, isTransient) => {
                if (onKnobChange) {
                    onKnobChange(nextValue, isTransient);
                    return;
                }
                onSetParam(id, name, nextValue, isTransient);
            }}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            size="sm"
            tone="rose"
            aria-label={label}
        />
        <span className="text-nano leading-none text-muted-foreground">{label}</span>
        <span className="text-nano leading-none text-foreground font-mono tabular-nums">
            {formatParamReadout(value, step, unit, formatValue)}
        </span>
    </Stack>
);

const Sel = ({
    id,
    name,
    label,
    options,
    value,
    onSetParam,
}: {
    id: string;
    name: string;
    label: string;
    options: readonly { value: number; label: string }[];
    value: number;
    onSetParam: OnSetParam;
}): ReactElement => (
    <Stack align="center" gap={0.5}>
        <DawCompactSelect
            aria-label={label}
            size="sm"
            tone="inset"
            className="text-[length:var(--text-nano)]"
            value={value}
            onChange={(event) => onSetParam(id, name, parseInt(event.target.value))}
        >
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </DawCompactSelect>
        <span className="text-nano text-muted-foreground">{label}</span>
    </Stack>
);

export const ProcessorParams = ({
    processorId: pid,
    processorType,
    params = {},
    onSetParam,
    onCommand,
    grooveTemplates = [],
    selectedGrooveTemplateId = '',
    grooveAmount = 0.5,
    onSetGrooveTemplate,
}: Props): ReactElement | null => {
    const handleCommand = (command: ChordMemoryCommand): void => {
        const result = onCommand(pid, command);
        if (result) {
            void result.catch(() => undefined);
        }
    };

    const controls = PROCESSOR_SCALAR_CONTROLS[processorType];
    if (!controls) {
        return null;
    }

    const renderControl = (control: ProcessorScalarControl): ReactElement => {
        const value = params[control.id] ?? control.defaultValue;
        if (control.kind === 'choice') {
            return (
                <Sel
                    key={control.id}
                    id={pid}
                    name={control.id}
                    label={control.label}
                    options={control.options}
                    value={value}
                    onSetParam={onSetParam}
                />
            );
        }
        return (
            <K
                key={control.id}
                id={pid}
                name={control.id}
                label={control.label}
                value={value}
                min={control.min}
                max={control.max}
                step={control.step}
                unit={control.unit}
                formatValue={control.format === 'midiNote' ? formatMidiNoteReadout : undefined}
                defaultValue={control.defaultValue}
                onSetParam={onSetParam}
            />
        );
    };

    switch (processorType) {
        case 'chordMemory':
            return (
                <Row align="stretch" wrap gap={2} className="px-1 py-1">
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="px-2 py-1 text-nano rounded border border-border/30 cursor-pointer hover:text-foreground text-muted-foreground"
                        onClick={() => handleCommand('learn')}
                    >
                        Learn
                    </Button>
                    {controls.map(renderControl)}
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        className="px-2 py-1 text-nano rounded border border-[var(--color-state-danger)]/30 cursor-pointer text-muted-foreground hover:text-[var(--color-state-danger)]"
                        onClick={() => handleCommand('clear')}
                    >
                        Clear All
                    </Button>
                </Row>
            );

        case 'groove':
            return (
                <Row align="stretch" wrap gap={2} className="px-1 py-1">
                    <Stack as="label" align="center" gap={0.5} className="text-nano text-muted-foreground">
                        <DawCompactSelect
                            aria-label="Groove template"
                            size="sm"
                            tone="inset"
                            className="text-[length:var(--text-nano)]"
                            value={selectedGrooveTemplateId}
                            onChange={(event) => {
                                const result = onSetGrooveTemplate?.(pid, event.target.value);
                                if (result) {
                                    void result.catch(() => undefined);
                                }
                            }}
                        >
                            {grooveTemplates.map((template) => (
                                <option key={template.id} value={template.id}>
                                    {template.name}
                                </option>
                            ))}
                        </DawCompactSelect>
                        Template
                    </Stack>
                    <K
                        id={pid}
                        name="amount"
                        label="Amount"
                        value={grooveAmount}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={PROCESSOR_PARAM_DEFAULTS.groove.amount!}
                        onSetParam={onSetParam}
                        // EXCLUSION (#2111): the groove amount is owned by the
                        // groove assignment, so the knob settles through
                        // `setYeastGrooveTemplate` (whose assignGrooveTemplate
                        // action is the gesture's single undo entry) instead
                        // of the param action, which refuses this parameter.
                        onKnobChange={(value, isTransient) =>
                            onSetGrooveTemplate?.(pid, selectedGrooveTemplateId, value, isTransient)
                        }
                    />
                </Row>
            );

        default:
            return (
                <Row align="stretch" wrap gap={2} className="px-1 py-1">
                    {controls.map(renderControl)}
                    {processorType === 'markov' ? (
                        <span className="text-[6px] text-muted-foreground/50 self-center">
                            Hold notes to set states
                        </span>
                    ) : null}
                </Row>
            );
    }
};
