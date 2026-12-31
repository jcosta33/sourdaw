import { type ReactElement } from 'react';

import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Grid, Row, Stack } from '#/components/layout';

import { type BacteriaSnapshot } from '../../models/BacteriaPatch';
import { CrossoverDisplay } from '../components/CrossoverDisplay';
import { FitRendererWidth } from '../components/FitRendererWidth';
import { ROUTING_MODE_LABELS } from '../components/routingModeLabels';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { XYMorphPad } from '../components/XYMorphPad';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BChip, K, SectionHeader } from './BacteriaPanelParts';

type MorphSectionProps = { panel: BacteriaPanelModel };

const MACRO_INDICES = [1, 2, 3, 4, 5, 6, 7, 8] as const;

const MorphPad = ({ panel }: MorphSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={2} className="bacteria-window min-w-0 p-2 @[36rem]/morph:col-start-1 @[36rem]/morph:row-start-1">
            <SectionHeader
                eyebrow="Petri pad"
                title="Morph field"
                description="Drag the crosshair and smear the patch between the four snapshot corners."
                detail="A/B/C/D"
            />
            <Stack grow align="center" justify="center">
                <FitRendererWidth maxWidth={264}>
                    {(width) => (
                        <XYMorphPad
                            x={state.patch.morphX}
                            y={state.patch.morphY}
                            onChange={(x, y) => panel.applyMorph(x, y)}
                            snapshots={state.patch.snapshots}
                            width={width}
                            height={212}
                        />
                    )}
                </FitRendererWidth>
            </Stack>
        </Stack>
    );
};

const MorphSnapshotCard = ({
    panel,
    snapshot,
    index,
}: MorphSectionProps & { snapshot: BacteriaSnapshot; index: number }): ReactElement => {
    const populated = Object.keys(snapshot.paramValues).length > 0;
    return (
        <Stack align="start" gap={1} className="bacteria-window px-2 py-2">
            <span className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Snap {snapshot.id}</span>
            <span className="max-w-full text-compact wrap-anywhere text-foreground">{snapshot.name}</span>
            <BChip
                className={`focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-border-focus ${
                    populated
                        ? 'border-[var(--color-accent-mint)]/60 bg-[var(--color-accent-mint)]/12 text-[var(--color-accent-mint)]'
                        : ''
                }`}
                aria-label={`Capture snapshot ${snapshot.id}`}
                aria-description={populated ? 'Populated; capturing overwrites the stored snapshot' : undefined}
                onClick={() => panel.captureSnapshot(index)}
            >
                Capture
            </BChip>
        </Stack>
    );
};

const MorphSnapshots = ({ panel }: MorphSectionProps): ReactElement => (
    <div
        role="group"
        aria-label="Morph snapshots"
        className="@container/snapshots @[36rem]/morph:col-span-2 @[36rem]/morph:row-start-2"
    >
        <Grid gap={2} className="grid-cols-2 @[24rem]/snapshots:grid-cols-4">
            {panel.state.patch.snapshots.slice(0, 4).map((snapshot, index) => (
                <MorphSnapshotCard key={snapshot.id} panel={panel} snapshot={snapshot} index={index} />
            ))}
        </Grid>
    </div>
);

const MorphQuickRead = ({ panel }: MorphSectionProps): ReactElement => {
    const { state } = panel;
    const crossoverFreqs = [
        state.patch.crossoverFreq1,
        state.patch.crossoverFreq2,
        state.patch.crossoverFreq3,
        state.patch.crossoverFreq4,
        state.patch.crossoverFreq5,
    ];
    return (
        <Stack gap={2.5} className="min-w-0 @[36rem]/morph:col-start-2 @[36rem]/morph:row-start-1">
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Quick read"
                    title="Current broth"
                    description="The analyzer and split map stay visible so the patch never feels like a blind box."
                    detail={ROUTING_MODE_LABELS[state.patch.globalRouting]}
                />
                <FitRendererWidth maxWidth={560}>
                    {(width) => (
                        <SpectrumAnalyzer
                            width={width}
                            height={86}
                            crossoverFreqs={crossoverFreqs}
                            bandCount={state.patch.bandCount}
                            showHeatmap
                        />
                    )}
                </FitRendererWidth>
                <CrossoverDisplay
                    bandCount={state.patch.bandCount}
                    crossoverFreqs={crossoverFreqs}
                    crossoverMode={state.patch.crossoverMode}
                    activeBand={state.activeBand}
                    onBandSelect={panel.setActiveBand}
                    onCrossoverChange={panel.setCrossoverFreq}
                    onCrossoverCommit={panel.commitCrossoverFreq}
                    onCrossoverCancel={panel.cancelCrossoverFreq}
                />
            </Stack>
        </Stack>
    );
};

export const MorphHero = ({ panel }: MorphSectionProps): ReactElement => (
    <Grid gap={2} className="p-2 @[36rem]/morph:grid-cols-2">
        <MorphPad panel={panel} />
        <MorphSnapshots panel={panel} />
        <MorphQuickRead panel={panel} />
    </Grid>
);

const MorphMacros = ({ panel }: MorphSectionProps): ReactElement => (
    <Stack gap={3} className="@container/macros bacteria-window min-w-0 p-3">
        <SectionHeader
            eyebrow="Macros"
            title="Performance cluster"
            description="Eight knobs for pushing the patch around without diving into the microscope."
            detail="8 slots"
        />
        <Grid gapX={2} gapY={4} className="grid-cols-2 @[18rem]/macros:grid-cols-4 @[36rem]/macros:grid-cols-8">
            {MACRO_INDICES.map((index) => (
                <K
                    key={index}
                    v={panel.state.patch[`macro${index}`]}
                    k={`macro${index}`}
                    label={`Macro ${index}`}
                    min={0}
                    max={1}
                    step={0.01}
                    def={0.5}
                    onGlobalChange={panel.setGlobalParam}
                />
            ))}
        </Grid>
    </Stack>
);

const MorphOffsets = ({ panel }: MorphSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Morph"
                title="Crosshair offsets"
                description="Fine-tune the resting position without dragging the pad."
            />
            <Row wrap gap={4}>
                <Stack align="center" gap={1} className="min-w-[58px]">
                    <RotaryKnob
                        value={state.patch.morphX}
                        onChange={(value) => panel.applyMorph(value, state.patch.morphY)}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={0.5}
                        size="sm"
                        tone="mint"
                        aria-label="Morph X"
                    />
                    <span className="text-micro leading-none text-muted-foreground">X</span>
                </Stack>
                <Stack align="center" gap={1} className="min-w-[58px]">
                    <RotaryKnob
                        value={state.patch.morphY}
                        onChange={(value) => panel.applyMorph(state.patch.morphX, value)}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={0.5}
                        size="sm"
                        tone="mint"
                        aria-label="Morph Y"
                    />
                    <span className="text-micro leading-none text-muted-foreground">Y</span>
                </Stack>
            </Row>
        </Stack>
    );
};

export const MorphDeck = ({ panel }: MorphSectionProps): ReactElement => (
    <Stack gap={2} className="gap-2.5 p-2.5">
        <MorphMacros panel={panel} />
        <MorphOffsets panel={panel} />
    </Stack>
);
