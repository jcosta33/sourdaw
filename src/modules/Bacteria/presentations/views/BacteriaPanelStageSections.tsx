import { type ReactElement } from 'react';

import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { Grid, Row, Stack } from '#/components/layout';

import { BezierLfoEditor } from '../components/BezierLfoEditor';
import { CrossoverDisplay } from '../components/CrossoverDisplay';
import { FitRendererWidth } from '../components/FitRendererWidth';
import { ModulationDock } from '../components/ModulationDock';
import { NodeGraphEditor } from '../components/NodeGraphEditor';
import { SpectralBinEditor } from '../components/SpectralBinEditor';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { StepSequencerEditor } from '../components/StepSequencerEditor';
import { WaveshaperEditor } from '../components/WaveshaperEditor';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BandStrips, BChip, K, ROUTING_MODES, SectionHeader } from './BacteriaPanelParts';

type StageSectionProps = { panel: BacteriaPanelModel };

const SplitTray = ({ panel }: StageSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Band broth"
                title="Crossover tray"
                description="Split the signal, retune the boundaries, and keep the lanes readable."
                detail={`${state.patch.bandCount} bands`}
            />
            <FitRendererWidth maxWidth={560}>
                {(width) => (
                    <SpectrumAnalyzer
                        width={width}
                        height={94}
                        crossoverFreqs={[
                            state.patch.crossoverFreq1,
                            state.patch.crossoverFreq2,
                            state.patch.crossoverFreq3,
                            state.patch.crossoverFreq4,
                            state.patch.crossoverFreq5,
                        ]}
                        bandCount={state.patch.bandCount}
                        showHeatmap
                    />
                )}
            </FitRendererWidth>
            <CrossoverDisplay
                bandCount={state.patch.bandCount}
                crossoverFreqs={[
                    state.patch.crossoverFreq1,
                    state.patch.crossoverFreq2,
                    state.patch.crossoverFreq3,
                    state.patch.crossoverFreq4,
                    state.patch.crossoverFreq5,
                ]}
                crossoverMode={state.patch.crossoverMode}
                activeBand={state.activeBand}
                onBandSelect={panel.setActiveBand}
                onCrossoverChange={panel.setCrossoverFreq}
            />
        </Stack>
    );
};

const SplitBandCards = ({ panel }: StageSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack grow gap={3} className="bacteria-window min-h-0 p-3">
            <Row justify="between" gap={2}>
                <Stack gap={1}>
                    <div className="text-micro uppercase tracking-[0.24em] text-muted-foreground">Band cards</div>
                    <div className="text-[12px] font-medium text-foreground">The organism split open</div>
                </Stack>
                <DawPluginLed tone="mint">{state.patch.crossoverMode}</DawPluginLed>
            </Row>
            <BandStrips state={state} onSelectBand={panel.setActiveBand} onParamChange={panel.setBandParamFromStrip} />
        </Stack>
    );
};

export const SplitHero = ({ panel }: StageSectionProps): ReactElement => (
    <Stack gap={2} className="gap-2.5 p-2.5">
        <SplitTray panel={panel} />
        <SplitBandCards panel={panel} />
    </Stack>
);

const SplitCrossoverControls = ({ panel }: StageSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="Split"
                title="Crossover controls"
                description="Keep the lane count and slope close at hand."
            />
            <Row wrap gap={2}>
                {[1, 2, 3, 4, 5, 6].map((count) => (
                    <BChip
                        key={count}
                        choice
                        active={state.patch.bandCount === count}
                        onClick={() => {
                            panel.setGlobalParam('bandCount', count);
                            if (state.activeBand >= count) {
                                panel.setActiveBand(count - 1);
                            }
                        }}
                    >
                        {count} band{count === 1 ? '' : 's'}
                    </BChip>
                ))}
            </Row>
            <Row wrap gap={2}>
                {['12', '24', '36', '48'].map((slope, index) => (
                    <BChip
                        key={slope}
                        choice
                        active={state.patch.crossoverSlope === index}
                        onClick={() => panel.setGlobalParam('crossoverSlope', index)}
                    >
                        {slope} dB
                    </BChip>
                ))}
            </Row>
            <Row wrap gap={2}>
                {(['lr4', 'linear-phase'] as const).map((mode) => (
                    <BChip
                        key={mode}
                        choice
                        active={state.patch.crossoverMode === mode}
                        onClick={() => panel.setParam('crossoverMode', mode)}
                    >
                        {mode === 'lr4' ? 'LR4' : 'Linear'}
                    </BChip>
                ))}
            </Row>
        </Stack>
    );
};

const SplitModulationDock = ({ panel }: StageSectionProps): ReactElement => (
    <Stack grow gap={2} className="bacteria-window min-w-0 p-3">
        <SectionHeader
            eyebrow="Modulation"
            title="Source dock"
            description="Still compact, still visible, and less stranded than before."
        />
        <ModulationDock
            patch={panel.state.patch}
            modValues={[]}
            onAssignmentAdd={panel.addModAssignment}
            onAssignmentRemove={panel.removeModAssignment}
        />
    </Stack>
);

export const SplitDeck = ({ panel }: StageSectionProps): ReactElement => (
    <Stack gap={2.5} className="p-2.5">
        <SplitCrossoverControls panel={panel} />
        <SplitModulationDock panel={panel} />
    </Stack>
);

export const RouteHero = ({ panel }: StageSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={2} className="gap-2.5 p-2.5">
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Dish map"
                    title="Signal petri"
                    description="The signal path for the selected global routing mode."
                    detail={state.patch.globalRouting.replace('-', ' ')}
                />
                <Stack grow align="center" justify="center">
                    <FitRendererWidth maxWidth={620}>
                        {(width) => (
                            <NodeGraphEditor
                                width={width}
                                height={248}
                                bandCount={state.patch.bandCount}
                                bands={state.patch.bands}
                                globalRouting={state.patch.globalRouting}
                                crossoverFreqs={[
                                    state.patch.crossoverFreq1,
                                    state.patch.crossoverFreq2,
                                    state.patch.crossoverFreq3,
                                    state.patch.crossoverFreq4,
                                    state.patch.crossoverFreq5,
                                ]}
                            />
                        )}
                    </FitRendererWidth>
                </Stack>
            </Stack>
        </Stack>
    );
};

export const RouteDeck = ({ panel }: StageSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={2.5} className="p-2.5">
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader eyebrow="Global" title="Routing mode" description="Choose how the bands combine." />
                <Row wrap gap={2}>
                    {ROUTING_MODES.map((mode) => {
                        let modeLabel = 'Mid/side';
                        if (mode === 'serial') {
                            modeLabel = 'Serial';
                        } else if (mode === 'parallel') {
                            modeLabel = 'Parallel';
                        }

                        return (
                            <BChip
                                key={mode}
                                choice
                                active={state.patch.globalRouting === mode}
                                onClick={() => panel.setParam('globalRouting', mode)}
                            >
                                {modeLabel}
                            </BChip>
                        );
                    })}
                </Row>
            </Stack>
            <Stack gap={3} className="bacteria-window p-3">
                <SectionHeader
                    eyebrow="Per band"
                    title="Lane overrides"
                    description="These settings are stored but do not change the signal path."
                    detail="Stored only"
                />
                <Stack gap={2}>
                    {Array.from({ length: state.patch.bandCount }, (_, index) => (
                        <Row key={index} justify="between" wrap gap={3} className="bacteria-window px-3 py-2">
                            <span className="text-compact font-medium text-foreground">Band {index + 1}</span>
                            <Row wrap gap={1}>
                                {ROUTING_MODES.map((mode) => (
                                    <BChip
                                        key={mode}
                                        choice
                                        active={state.patch.bands[index]?.routingMode === mode}
                                        onClick={() => panel.setBandRoutingMode(index, mode)}
                                    >
                                        {mode === 'mid-side' ? 'M/S' : mode}
                                    </BChip>
                                ))}
                            </Row>
                        </Row>
                    ))}
                </Stack>
            </Stack>
        </Stack>
    );
};

const ShaperBenchSection = (): ReactElement => (
    <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
        <SectionHeader
            eyebrow="Curve"
            title="Shaper bench"
            description="For when the default clipping law is too polite."
        />
        <Stack grow align="center" justify="center">
            <FitRendererWidth maxWidth={300}>
                {(width) => <WaveshaperEditor width={width} height={176} segments={[]} onSegmentsChange={() => {}} />}
            </FitRendererWidth>
        </Stack>
    </Stack>
);

const BezierDriftSection = (): ReactElement => (
    <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
        <SectionHeader
            eyebrow="Motion"
            title="Bezier drift"
            description="Draw a wobble instead of babysitting a rate knob."
        />
        <Stack grow align="center" justify="center">
            <FitRendererWidth maxWidth={300}>
                {(width) => (
                    <BezierLfoEditor
                        width={width}
                        height={176}
                        points={[]}
                        onPointsChange={() => {}}
                        gridDivisions={8}
                    />
                )}
            </FitRendererWidth>
        </Stack>
    </Stack>
);

const SequencerSection = ({ panel }: StageSectionProps): ReactElement => (
    <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
        <SectionHeader
            eyebrow="Steps"
            title="Sequencer"
            description="Fast lane for rhythmic stabs and gated mutations."
            detail={`${panel.state.patch.stepSeqSteps} steps`}
        />
        <Stack grow align="center" justify="center">
            <FitRendererWidth maxWidth={300}>
                {(width) => (
                    <StepSequencerEditor
                        width={width}
                        height={96}
                        steps={[]}
                        numSteps={panel.state.patch.stepSeqSteps}
                        onStepsChange={() => {}}
                    />
                )}
            </FitRendererWidth>
        </Stack>
    </Stack>
);

const SpectralGateSection = (): ReactElement => (
    <Stack gap={2} className="bacteria-window min-h-0 gap-2.5 p-3">
        <SectionHeader
            eyebrow="Bins"
            title="Spectral gate"
            description="Carve holes in the top end without leaving the panel."
        />
        <Stack grow align="center" justify="center">
            <FitRendererWidth maxWidth={300}>
                {(width) => (
                    <SpectralBinEditor
                        width={width}
                        height={96}
                        binValues={[]}
                        onBinValuesChange={() => {}}
                        mode="gate"
                    />
                )}
            </FitRendererWidth>
        </Stack>
    </Stack>
);

export const ModHero = ({ panel }: StageSectionProps): ReactElement => (
    <Grid gap={2.5} className="grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] p-2.5">
        <ShaperBenchSection />
        <BezierDriftSection />
        <SequencerSection panel={panel} />
        <SpectralGateSection />
    </Grid>
);

const ModLfoKnobs = ({ panel }: StageSectionProps): ReactElement => (
    <Row wrap gap={4}>
        <K
            k="lfo1Rate"
            v={panel.state.patch.lfo1Rate}
            label="LFO 1"
            min={0.01}
            max={40}
            step={0.01}
            def={2}
            unit="Hz"
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="lfo1Amount"
            v={panel.state.patch.lfo1Amount}
            label="Amt 1"
            min={0}
            max={1}
            step={0.01}
            def={0.5}
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="lfo2Rate"
            v={panel.state.patch.lfo2Rate}
            label="LFO 2"
            min={0.01}
            max={40}
            step={0.01}
            def={0.5}
            unit="Hz"
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="lfo2Amount"
            v={panel.state.patch.lfo2Amount}
            label="Amt 2"
            min={0}
            max={1}
            step={0.01}
            def={0.5}
            onGlobalChange={panel.setGlobalParam}
        />
    </Row>
);

const ModLfoSection = ({ panel }: StageSectionProps): ReactElement => {
    const { state } = panel;
    return (
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader
                eyebrow="LFOs"
                title="Motion core"
                description="Rates and shapes for the built-in wigglers."
            />
            <ModLfoKnobs panel={panel} />
            <Row wrap gap={2}>
                {['Sin', 'Tri', 'Saw', 'Sq', 'S&H'].map((shape, index) => (
                    <BChip
                        key={`lfo1-${shape}`}
                        choice
                        active={state.patch.lfo1Shape === index}
                        onClick={() => panel.setGlobalParam('lfo1Shape', index)}
                    >
                        LFO1 {shape}
                    </BChip>
                ))}
            </Row>
            <Row wrap gap={2}>
                {['Sin', 'Tri', 'Saw', 'Sq', 'S&H'].map((shape, index) => (
                    <BChip
                        key={`lfo2-${shape}`}
                        choice
                        active={state.patch.lfo2Shape === index}
                        onClick={() => panel.setGlobalParam('lfo2Shape', index)}
                    >
                        LFO2 {shape}
                    </BChip>
                ))}
            </Row>
        </Stack>
    );
};

const ModFollowerKnobs = ({ panel }: StageSectionProps): ReactElement => (
    <>
        <K
            k="envFollowerAttack"
            v={panel.state.patch.envFollowerAttack}
            label="Env Atk"
            min={0.1}
            max={100}
            step={0.1}
            def={5}
            unit="ms"
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="envFollowerRelease"
            v={panel.state.patch.envFollowerRelease}
            label="Env Rel"
            min={1}
            max={2000}
            step={1}
            def={200}
            unit="ms"
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="stepSeqSteps"
            v={panel.state.patch.stepSeqSteps}
            label="Steps"
            min={1}
            max={32}
            step={1}
            def={16}
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="stepSeqRate"
            v={panel.state.patch.stepSeqRate}
            label="Step Hz"
            min={0.5}
            max={32}
            step={0.5}
            def={4}
            unit="Hz"
            onGlobalChange={panel.setGlobalParam}
        />
    </>
);

const ModLorenzKnobs = ({ panel }: StageSectionProps): ReactElement => (
    <>
        <K
            k="lorenzSigma"
            v={panel.state.patch.lorenzSigma}
            label="Sigma"
            min={1}
            max={30}
            step={0.1}
            def={10}
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="lorenzRho"
            v={panel.state.patch.lorenzRho}
            label="Rho"
            min={1}
            max={50}
            step={0.1}
            def={28}
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="lorenzBeta"
            v={panel.state.patch.lorenzBeta}
            label="Beta"
            min={0.1}
            max={10}
            step={0.01}
            def={2.667}
            onGlobalChange={panel.setGlobalParam}
        />
        <K
            k="lorenzSpeed"
            v={panel.state.patch.lorenzSpeed}
            label="Speed"
            min={0.01}
            max={10}
            step={0.01}
            def={1}
            onGlobalChange={panel.setGlobalParam}
        />
    </>
);

const ModBenchSection = ({ panel }: StageSectionProps): ReactElement => (
    <Stack gap={3} className="bacteria-window p-3">
        <SectionHeader
            eyebrow="Followers"
            title="Bench controls"
            description="Envelope, Lorenz, and steps in one place."
        />
        <Row wrap gap={4}>
            <ModFollowerKnobs panel={panel} />
            <ModLorenzKnobs panel={panel} />
        </Row>
    </Stack>
);

export const ModDeck = ({ panel }: StageSectionProps): ReactElement => (
    <Stack gap={2.5} className="p-2.5">
        <ModLfoSection panel={panel} />
        <ModBenchSection panel={panel} />
    </Stack>
);
