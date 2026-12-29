import { type ReactElement, type RefObject } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Grid, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type YeastProcessorInfo } from '../../stores/yeastStore';
import { StepPatternEditor } from '../components/StepPatternEditor';
import { dispatchAddYeastProcessor } from '../helpers/rackActions';
import { useYeastArpPattern } from '../hooks/useYeastArpPattern';
import { useYeastParamActions, type YeastParamActions } from '../hooks/useYeastParamActions';

import { KnobCol, YeastChip, YeastKnob } from './YeastPanelParts';
import {
    ARPEGGIATOR_DEFAULT_FIXED_VELOCITY,
    ARPEGGIATOR_DEFAULT_GATE,
    ARPEGGIATOR_DEFAULT_OCTAVE_RANGE,
    ARPEGGIATOR_DEFAULT_RATE_DENOM,
    ARPEGGIATOR_DEFAULT_SWING,
} from './yeastPanelModel';

import type { YeastPanelModel } from './useYeastPanel';

type PhraseControlsProps = {
    arp: YeastProcessorInfo;
    paramActions: YeastParamActions;
};

type PhraseModeControlsProps = PhraseControlsProps & {
    modeRef: RefObject<HTMLSelectElement | null>;
};

function PhraseModeAndRate({ arp, paramActions, modeRef }: PhraseModeControlsProps): ReactElement {
    // Latch is processor param state, not view state: the guarded param action
    // commits it to yeastStore, and a reload or undo that restores the
    // arpeggiator must restore its latch with it.
    const latchOn = arp.params?.latch === 1;

    return (
        <>
            {/* Mode */}
            <Stack align="center" gap={1}>
                <span className="text-micro text-muted-foreground uppercase tracking-widest">Mode</span>
                <DawCompactSelect
                    ref={modeRef}
                    size="micro"
                    tone="inset"
                    className="w-full max-w-32"
                    aria-label="Mode"
                    onChange={(event) => {
                        paramActions.applyParam(arp.id, 'mode', parseInt(event.target.value));
                    }}
                    value={arp.params?.mode ?? 0}
                >
                    <option value={0}>Up</option>
                    <option value={1}>Down</option>
                    <option value={2}>Up-Down</option>
                    <option value={3}>Down-Up</option>
                    <option value={4}>Random</option>
                    <option value={5}>Order</option>
                    <option value={6}>Chord</option>
                    <option value={7}>Pattern</option>
                </DawCompactSelect>
            </Stack>
            {/* Rate */}
            <Stack align="center" gap={1}>
                <span className="text-micro text-muted-foreground uppercase tracking-widest">Rate</span>
                <YeastKnob
                    aria-label="Rate"
                    value={paramActions.displayValue(
                        arp.id,
                        'rate_denom',
                        arp.params?.rate_denom ?? ARPEGGIATOR_DEFAULT_RATE_DENOM
                    )}
                    onChange={(value, isTransient) => {
                        paramActions.applyParam(arp.id, 'rate_denom', Math.round(value), isTransient);
                    }}
                    min={1}
                    max={32}
                    step={1}
                    defaultValue={ARPEGGIATOR_DEFAULT_RATE_DENOM}
                    size="lg"
                />
                <span className="text-micro text-muted-foreground font-mono">
                    1/{arp.params?.rate_denom ?? ARPEGGIATOR_DEFAULT_RATE_DENOM}
                </span>
            </Stack>
            {/* Latch */}
            <YeastChip
                size="sm"
                active={latchOn}
                className="place-self-center"
                onClick={() => {
                    const next = !latchOn;
                    paramActions.applyParam(arp.id, 'latch', next ? 1 : 0);
                }}
            >
                Latch
            </YeastChip>
        </>
    );
}

function PhraseTimingKnobs({ arp, paramActions }: PhraseControlsProps): ReactElement {
    return (
        <>
            <KnobCol
                label="Gate"
                value={paramActions.displayValue(arp.id, 'gate', arp.params?.gate ?? ARPEGGIATOR_DEFAULT_GATE)}
                onChange={(value, isTransient) => {
                    paramActions.applyParam(arp.id, 'gate', value, isTransient);
                }}
                min={0.01}
                max={2}
                step={0.01}
                // Gate is a note-length multiplier (Arpeggiator.ts multiplies the
                // step length by this value), not a percentage — 0.8 does not mean
                // "80%", it means "0.8x the step". "%" here previously read every
                // sub-1 value as 0% or 1%.
                unit="×"
                defaultValue={ARPEGGIATOR_DEFAULT_GATE}
            />
            <KnobCol
                label="Swing"
                value={paramActions.displayValue(
                    arp.id,
                    'swing',
                    arp.params?.swing ?? ARPEGGIATOR_DEFAULT_SWING
                )}
                onChange={(value, isTransient) => {
                    paramActions.applyParam(arp.id, 'swing', value, isTransient);
                }}
                min={0}
                max={1}
                step={0.01}
                unit="%"
                defaultValue={ARPEGGIATOR_DEFAULT_SWING}
            />
        </>
    );
}

function PhraseRangeKnobs({ arp, paramActions }: PhraseControlsProps): ReactElement {
    return (
        <>
            <KnobCol
                label="Octaves"
                value={paramActions.displayValue(
                    arp.id,
                    'octave_range',
                    arp.params?.octave_range ?? ARPEGGIATOR_DEFAULT_OCTAVE_RANGE
                )}
                onChange={(value, isTransient) => {
                    paramActions.applyParam(arp.id, 'octave_range', value, isTransient);
                }}
                min={1}
                max={4}
                step={1}
                unit=""
                defaultValue={ARPEGGIATOR_DEFAULT_OCTAVE_RANGE}
            />
            <KnobCol
                label="Velocity"
                value={paramActions.displayValue(
                    arp.id,
                    'fixed_velocity',
                    arp.params?.fixed_velocity ?? ARPEGGIATOR_DEFAULT_FIXED_VELOCITY
                )}
                onChange={(value, isTransient) => {
                    paramActions.applyParam(arp.id, 'fixed_velocity', value, isTransient);
                }}
                min={1}
                max={127}
                step={1}
                unit=""
                defaultValue={ARPEGGIATOR_DEFAULT_FIXED_VELOCITY}
            />
        </>
    );
}

function PhraseControls({
    arp,
    modeRef,
}: {
    arp: YeastProcessorInfo;
    modeRef: RefObject<HTMLSelectElement | null>;
}): ReactElement {
    const paramActions = useYeastParamActions();

    return (
        <Grid gap={2} className="grid-cols-[repeat(auto-fit,minmax(min(100%,4.5rem),1fr))]">
            <PhraseModeAndRate arp={arp} paramActions={paramActions} modeRef={modeRef} />
            <PhraseTimingKnobs arp={arp} paramActions={paramActions} />
            <PhraseRangeKnobs arp={arp} paramActions={paramActions} />
        </Grid>
    );
}

function ArpPatternSection({ state }: { state: YeastPanelModel['state'] }): ReactElement {
    const pattern = useYeastArpPattern(state);

    if (!pattern.arp) {
        return (
            <div className="text-micro leading-3 text-muted-foreground/60">
                Add an Arpeggiator to program a step pattern.
            </div>
        );
    }

    return (
        // The pattern binds the FIRST arpeggiator. Naming it is the only way a rack
        // with two of them can tell whose persisted pattern is on screen.
        <div role="group" aria-label={`Arp pattern — ${pattern.arp.name}`}>
            <div className="text-nano text-muted-foreground/60">{pattern.arp.name}</div>
            <StepPatternEditor
                steps={pattern.steps}
                currentStep={0}
                onStrokeStart={pattern.onStrokeStart}
                onStrokeEnd={pattern.onStrokeEnd}
                onStepChange={pattern.onStepChange}
                onLengthChange={pattern.onLengthChange}
            />
        </div>
    );
}

export function YeastPhraseSection({ panel }: { panel: YeastPanelModel }): ReactElement {
    const arp = panel.arp;
    if (!arp) {
        return (
            <section className="yeast-window rounded-lg p-2">
                <Button
                    type="button"
                    ref={panel.addArpeggiatorRef}
                    onClick={() => dispatchAddYeastProcessor('arpeggiator')}
                >
                    Add Arpeggiator
                </Button>
            </section>
        );
    }

    return (
        <Grid gap={2} className="grid-cols-1 @[600px]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <section aria-label="Arpeggiator controls" className="yeast-window min-w-0 rounded-lg p-2">
                <PhraseControls arp={arp} modeRef={panel.phraseModeRef} />
            </section>
            <section aria-label="Arp step pattern" className="yeast-window min-w-0 rounded-lg p-2">
                <ArpPatternSection state={panel.state} />
            </section>
        </Grid>
    );
}
