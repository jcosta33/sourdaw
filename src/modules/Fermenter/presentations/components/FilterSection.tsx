/**
 * Filter section — visualization-first.
 * Large interactive filter response as hero. Model/mode selectors integrated.
 * Knobs below for precision. No isolated sub-tabs.
 */
import { type ReactElement, useEffect, useRef, useState } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginSectionHeader } from '#/components/daw/DawPluginSectionHeader';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { FilterResponse } from '#/components/daw/visualizers/FilterResponse';
import { Row, Stack } from '#/components/layout';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { FILTER_MODE_NAMES, FILTER_MODEL_NAMES } from '../../models/FermenterPatch';

const DEFAULT_GRAPH_WIDTH = 500;

const getFilterDescription = (model: number): string => {
    if (model === 1) {
        return '24dB Moog — Self-oscillating warmth';
    }
    if (model === 2) {
        return '24dB Diode — Asymmetric acid squelch';
    }
    if (model === 3) {
        return 'Vowel morph — Cutoff sweeps A→E→I→O→U';
    }
    if (model === 4) {
        return 'MS-20 — HP→LP cascade, gritty';
    }
    if (model === 5) {
        return 'SEM 12dB — Creamy LP→Notch→HP morph';
    }
    return 'Clean SVF — LP/HP/BP/Notch';
};

type FilterSectionProps = {
    rotaryKnob?: RotaryKnobComponent;
    model: number;
    cutoff: number;
    resonance: number;
    mode: number;
    envAmount: number;
    drive: number;
    keytrack: number;
    onModelChange: (v: number) => void;
    onCutoffChange: (v: number) => void;
    onResonanceChange: (v: number) => void;
    onModeChange: (v: number) => void;
    onEnvAmountChange: (v: number) => void;
    onDriveChange: (v: number) => void;
    onKeytrackChange: (v: number) => void;
};

export const FilterSection = ({
    rotaryKnob: Knob = RotaryKnob,
    model,
    cutoff,
    resonance,
    mode,
    envAmount,
    drive,
    keytrack,
    onModelChange,
    onCutoffChange,
    onResonanceChange,
    onModeChange,
    onEnvAmountChange,
    onDriveChange,
    onKeytrackChange,
}: FilterSectionProps): ReactElement => {
    const graphRef = useRef<HTMLDivElement>(null);
    const [graphWidth, setGraphWidth] = useState(DEFAULT_GRAPH_WIDTH);

    useEffect(() => {
        const graph = graphRef.current;
        if (!graph) {
            return undefined;
        }
        // The response graph uses this same width to map pointer input to frequency.
        const observer = new ResizeObserver(([entry]) => {
            const width = Math.floor(entry?.contentRect.width ?? 0);
            if (width > 0) {
                setGraphWidth(width);
            }
        });
        observer.observe(graph);
        return () => observer.disconnect();
    }, []);

    const isSvf = model === 0;
    const description = getFilterDescription(model);

    return (
        <Stack gap={2} className="w-full min-w-0">
            <DawPluginSectionHeader title="Filter" titleClassName="text-muted-foreground" />
            <Row align="stretch" wrap gap={0.5}>
                {FILTER_MODEL_NAMES.map((name, i) => (
                    <DawPluginChip
                        key={name}
                        active={model === i}
                        tone="cyan"
                        size="xs"
                        onClick={() => onModelChange(i)}
                    >
                        {name}
                    </DawPluginChip>
                ))}
            </Row>
            {isSvf ? (
                <Row align="stretch" wrap gap={0.5}>
                    {FILTER_MODE_NAMES.map((name, i) => (
                        <DawPluginChip
                            key={name}
                            active={mode === i}
                            tone="cyan"
                            size="xs"
                            onClick={() => onModeChange(i)}
                        >
                            {name}
                        </DawPluginChip>
                    ))}
                </Row>
            ) : (
                <span className="text-[11px] text-muted-foreground">{description}</span>
            )}

            {/* HERO: Large interactive filter curve */}
            <div ref={graphRef} className="w-full min-w-0 overflow-hidden rounded-md">
                <FilterResponse
                    cutoff={cutoff}
                    resonance={resonance}
                    filterType={mode}
                    width={graphWidth}
                    height={120}
                    onParamChange={(id, val) => {
                        if (id === 'filterCutoff') {
                            onCutoffChange(val);
                        }
                        if (id === 'filterResonance') {
                            onResonanceChange(val);
                        }
                    }}
                />
            </div>

            <Row align="end" wrap gap={3}>
                <Stack align="center">
                    <Knob
                        paramId="filterCutoff"
                        value={cutoff}
                        onChange={onCutoffChange}
                        min={MIN_AUDIBLE_FREQ_HZ}
                        max={MAX_AUDIBLE_FREQ_HZ}
                        step={10}
                        defaultValue={5000}
                        scale="log"
                        size="xl"
                        tone="sage"
                    />
                    <span className="text-[11px] font-medium text-muted-foreground">Cutoff</span>
                    <span className="text-[11px] font-mono tabular-nums text-foreground">
                        {cutoff >= 1000 ? `${(cutoff / 1000).toFixed(1)}k` : Math.round(cutoff)}
                    </span>
                </Stack>
                <Stack align="center">
                    <Knob
                        paramId="filterResonance"
                        value={resonance}
                        onChange={onResonanceChange}
                        min={0.5}
                        max={20}
                        step={0.1}
                        defaultValue={1}
                        size="xl"
                        tone="sage"
                    />
                    <span className="text-[11px] font-medium text-muted-foreground">Reso</span>
                    <span className="text-[11px] font-mono tabular-nums text-foreground">{resonance.toFixed(1)}</span>
                </Stack>
                <Knob
                    paramId="filterDrive"
                    value={drive}
                    onChange={onDriveChange}
                    min={0}
                    max={10}
                    step={0.1}
                    defaultValue={0}
                    size="lg"
                    label="Drive"
                    tone="sage"
                />
                <Knob
                    paramId="filterEnvAmount"
                    value={envAmount}
                    onChange={onEnvAmountChange}
                    min={-1}
                    max={1}
                    step={0.01}
                    defaultValue={0.5}
                    size="lg"
                    label="Env"
                    tone="sage"
                />
                <Knob
                    paramId="filterKeytrack"
                    value={keytrack}
                    onChange={onKeytrackChange}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    size="lg"
                    label="Key"
                    tone="sage"
                />
            </Row>
        </Stack>
    );
};
