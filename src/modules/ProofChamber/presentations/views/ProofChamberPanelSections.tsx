import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { logger } from '#/infra/logger/appLogger';
import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { PROOF_CHAMBER_DECAY_EQ_BANDS } from '../../models/ProofChamberState';
import { decodeImpulseResponse } from '../../useCases/proofChamber/decodeImpulseResponse';
import { DECAY_EQ_BAND_LABELS, MAX_MULT, MIN_MULT } from '../components/DecayEqOverlay';
import { IrBrowser } from '../components/IrBrowser';
import { SignalFlowDiagram } from '../components/SignalFlowDiagram';

import {
    ALGORITHMS,
    CHAMBER_SECTIONS,
    SATURATION_CURVES,
    SPACES,
    VINTAGE_MODES,
    formatDecayReadout,
    formatValue,
} from './proofChamberPanelModel';
import { ChamberChip, GatedChip, KnobCell, SectionCard } from './ProofChamberPanelParts';
import { type ProofChamberPanelModel } from './useProofChamberPanel';

type SectionProps = { panel: ProofChamberPanelModel };

export const ProofChamberAlgorithmSection = ({ panel }: SectionProps): ReactElement => (
    <div className="grid min-w-0 gap-2 @[48rem]:grid-cols-2">
        <SectionCard title="Algorithm">
            <Row role="group" aria-label="Reverb algorithm" wrap gap={1}>
                {ALGORITHMS.map((algorithm) => (
                    <ChamberChip
                        key={algorithm.id}
                        size="xs"
                        choice
                        active={panel.params.algorithm === algorithm.id}
                        onClick={() => panel.selectAlgorithm(algorithm.id)}
                    >
                        {algorithm.label}
                    </ChamberChip>
                ))}
            </Row>
        </SectionCard>

        <SectionCard title="Load space preset">
            <Row role="group" aria-label="Space presets" wrap gap={1}>
                {SPACES.map((space) => (
                    <ChamberChip
                        key={space.id}
                        size="xs"
                        title={space.mood}
                        aria-label={`${space.label} ${space.mood}`}
                        choice
                        active={panel.params.space === space.id}
                        onClick={() => panel.selectSpace(space.id)}
                    >
                        {space.label}
                    </ChamberChip>
                ))}
            </Row>
        </SectionCard>
    </div>
);

export const ProofChamberCoreSection = ({ panel }: SectionProps): ReactElement => (
    <SectionCard title="Core">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
            <KnobCell
                compact
                label="Size"
                gate={panel.gateFor('size', 'Size')}
                value={panel.params.size}
                onChange={(value) => panel.setParam('size', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.75}
                size="md"
                readout={formatValue(panel.params.size, '%')}
            />
            <KnobCell
                compact
                label="Decay"
                gate={panel.gateFor('decay', 'Decay')}
                value={panel.effectiveDecay}
                onChange={(value) => panel.setParam('decay', value)}
                min={0}
                max={0.999}
                step={0.001}
                defaultValue={0.5}
                size="md"
                readout={formatDecayReadout(panel.effectiveDecay, panel.params.algorithm)}
                readoutClassName="text-[var(--color-accent-cyan)]"
                activeRange={panel.decayRange}
            />
            <KnobCell
                compact
                label="Mix"
                gate={panel.gateFor('mix', 'Mix')}
                value={panel.params.mix}
                onChange={(value) => panel.setParam('mix', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
                size="md"
                readout={formatValue(panel.params.mix, '%')}
                readoutClassName="text-[var(--color-accent-amber)]"
            />
            <KnobCell
                compact
                label="Pre"
                gate={panel.gateFor('predelay', 'Pre')}
                value={panel.params.predelay}
                onChange={(value) => panel.setParam('predelay', value)}
                min={0}
                max={500}
                step={1}
                defaultValue={15}
                size="md"
                readout={formatValue(panel.params.predelay, 'ms')}
                readoutClassName="text-[var(--color-accent-peach)]"
            />
            <KnobCell
                compact
                label="Width"
                gate={panel.gateFor('width', 'Width')}
                value={panel.params.width}
                onChange={(value) => panel.setParam('width', value)}
                min={0}
                max={2}
                step={0.01}
                defaultValue={1}
                size="md"
                readout={formatValue(panel.params.width / 2, '%')}
                readoutClassName="text-[var(--color-accent-lavender)]"
            />
        </div>
    </SectionCard>
);

export const ProofChamberSectionsNav = ({ panel }: SectionProps): ReactElement => (
    <Row as="nav" aria-label="Dutch Oven sections" wrap gap={1}>
        {CHAMBER_SECTIONS.map((name) => (
            <ChamberChip
                key={name}
                size="xs"
                active={panel.section === name}
                aria-controls={panel.sectionId}
                onClick={() => panel.setSection(name)}
            >
                {name}
            </ChamberChip>
        ))}
    </Row>
);

export const ProofChamberToneSection = ({ panel }: SectionProps): ReactElement | null => {
    if (panel.section !== 'Tone') {
        return null;
    }
    return (
        <SectionCard title="Tone">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
                <KnobCell
                    compact
                    label="Hi Cut"
                    gate={panel.gateFor('highCut', 'Hi Cut')}
                    value={panel.params.highCut}
                    onChange={(value) => panel.setParam('highCut', value)}
                    min={1000}
                    max={MAX_AUDIBLE_FREQ_HZ}
                    step={100}
                    defaultValue={12000}
                    size="md"
                    readout={formatValue(panel.params.highCut, 'Hz')}
                />
                <KnobCell
                    compact
                    label="Lo Cut"
                    gate={panel.gateFor('lowCut', 'Lo Cut')}
                    value={panel.params.lowCut}
                    onChange={(value) => panel.setParam('lowCut', value)}
                    min={20}
                    max={1000}
                    step={5}
                    defaultValue={80}
                    size="md"
                    readout={formatValue(panel.params.lowCut, 'Hz')}
                />
                <KnobCell
                    compact
                    label="Damp"
                    gate={panel.gateFor('damping', 'Damp')}
                    value={panel.effectiveDamping}
                    onChange={(value) => panel.setParam('damping', value)}
                    min={0}
                    max={0.999}
                    step={0.001}
                    defaultValue={0.3}
                    size="md"
                    readout={formatValue(panel.effectiveDamping, '%')}
                    activeRange={panel.dampingRange}
                />
                <KnobCell
                    compact
                    label="Diffuse"
                    gate={panel.gateFor('diffusion', 'Diffuse')}
                    value={panel.params.diffusion}
                    onChange={(value) => panel.setParam('diffusion', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.75}
                    size="md"
                    readout={formatValue(panel.params.diffusion, '%')}
                />
            </div>
        </SectionCard>
    );
};

export const ProofChamberDecayEqSection = ({ panel }: SectionProps): ReactElement | null => {
    if (!panel.decayEqVisible) {
        return null;
    }
    return (
        <SectionCard title="Decay EQ">
            <Row wrap gap={1}>
                <GatedChip
                    gate={panel.gateFor('freeze', 'Freeze')}
                    active={panel.params.freeze}
                    onClick={() => panel.setParam('freeze', !panel.params.freeze)}
                >
                    Freeze
                </GatedChip>
            </Row>
            {panel.decayEqGate.explanation ? (
                <p id={panel.eqExplanationId} className="text-xs leading-normal text-text-secondary">
                    {panel.decayEqGate.explanation}
                </p>
            ) : null}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
                {PROOF_CHAMBER_DECAY_EQ_BANDS.map((band, index) => {
                    const label = DECAY_EQ_BAND_LABELS[index];
                    if (label === undefined) {
                        return null;
                    }
                    return (
                        <label key={band} className="flex min-w-0 flex-col gap-1 text-xs text-text-secondary">
                            <span>
                                {label}: {panel.params[band].toFixed(2)}×
                            </span>
                            <input
                                type="range"
                                aria-label={`Decay EQ ${label}`}
                                aria-describedby={panel.decayEqGate.explanation ? panel.eqExplanationId : undefined}
                                min={MIN_MULT}
                                max={MAX_MULT}
                                step={0.01}
                                value={panel.params[band]}
                                disabled={panel.decayEqGate.isInert}
                                className="w-full accent-[var(--color-accent-cyan)] disabled:opacity-45"
                                onChange={(event) => panel.changeDecayEqBand(index, event.currentTarget.valueAsNumber)}
                            />
                        </label>
                    );
                })}
            </div>
        </SectionCard>
    );
};

function ProofChamberShimmerKnobs({ panel }: SectionProps): ReactElement {
    return (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
            <KnobCell
                label="Amount"
                gate={panel.gateFor('shimmerAmount', 'Amount')}
                value={panel.params.shimmerAmount}
                onChange={(value) => panel.setParam('shimmerAmount', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.2}
                size="sm"
                readout={formatValue(panel.params.shimmerAmount, '%')}
            />
            <KnobCell
                label="Pitch"
                gate={panel.gateFor('shimmerPitch', 'Pitch')}
                value={panel.params.shimmerPitch}
                onChange={(value) => panel.setParam('shimmerPitch', Math.round(value))}
                min={0}
                max={1}
                step={1}
                defaultValue={1}
                size="sm"
                readout={panel.params.shimmerPitch < 0.5 ? 'Fifth' : 'Octave'}
            />
        </div>
    );
}

export const ProofChamberShimmerSection = ({ panel }: SectionProps): ReactElement | null => {
    if (panel.section !== 'Shimmer') {
        return null;
    }
    return (
        <SectionCard title="Shimmer">
            <Row wrap gap={1}>
                <GatedChip
                    gate={panel.shimmerGate}
                    active={panel.params.shimmer}
                    onClick={() => panel.setParam('shimmer', !panel.params.shimmer)}
                >
                    Shimmer
                </GatedChip>
            </Row>
            {panel.params.shimmer ? <ProofChamberShimmerKnobs panel={panel} /> : null}
        </SectionCard>
    );
};

export const ProofChamberRoutingSection = ({ panel }: SectionProps): ReactElement => (
    <div hidden={!panel.routingVisible}>
        <SectionCard title="Routing">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
                <KnobCell
                    label="E/L"
                    gate={panel.gateFor('earlyLateBalance', 'E/L')}
                    value={panel.params.earlyLateBalance}
                    onChange={(value) => panel.setParam('earlyLateBalance', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.4}
                    size="md"
                    readout={formatValue(panel.params.earlyLateBalance, '%')}
                />
            </div>
            <SignalFlowDiagram
                algorithm={panel.params.algorithm}
                shimmerEnabled={panel.params.shimmer}
                freezeEnabled={panel.params.freeze}
            />
            <IrBrowser
                onFileDrop={decodeImpulseResponse}
                onIrLoaded={(data, channels) => {
                    logger.info(`[ProofChamber] IR loaded: ${data.length} samples, ${channels}ch`);
                }}
            />
        </SectionCard>
    </div>
);

export const ProofChamberMotionSection = ({ panel }: SectionProps): ReactElement | null => {
    if (panel.section !== 'Motion') {
        return null;
    }
    return (
        <SectionCard title="Motion">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
                <KnobCell
                    label="Rate"
                    gate={panel.gateFor('modRate', 'Rate')}
                    value={panel.params.modRate}
                    onChange={(value) => panel.setParam('modRate', value)}
                    min={0.1}
                    max={5}
                    step={0.1}
                    defaultValue={1}
                    size="md"
                    readout={`${panel.params.modRate.toFixed(1)}Hz`}
                />
                <KnobCell
                    label="Depth"
                    gate={panel.gateFor('modDepth', 'Depth')}
                    value={panel.params.modDepth}
                    onChange={(value) => panel.setParam('modDepth', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.3}
                    size="md"
                    readout={formatValue(panel.params.modDepth, '%')}
                />
            </div>
        </SectionCard>
    );
};

function ProofChamberSaturationControls({ panel }: SectionProps): ReactElement {
    return (
        <Row wrap gap={1}>
            <GatedChip
                gate={panel.gateFor('saturation', 'Saturation')}
                active={panel.params.saturation}
                onClick={() => panel.setParam('saturation', !panel.params.saturation)}
            >
                Saturation
            </GatedChip>
            {panel.params.saturation ? (
                <Row role="group" aria-label="Saturation curve" wrap gap={1}>
                    {SATURATION_CURVES.map((curve) => (
                        <GatedChip
                            key={curve.id}
                            gate={panel.gateFor('saturationType', 'The saturation curve')}
                            choice
                            active={panel.params.saturationType === curve.id}
                            onClick={() => panel.setParam('saturationType', curve.id)}
                        >
                            {curve.label}
                        </GatedChip>
                    ))}
                </Row>
            ) : null}
        </Row>
    );
}

export const ProofChamberAdvancedSection = ({ panel }: SectionProps): ReactElement | null => {
    if (panel.section !== 'Advanced') {
        return null;
    }
    return (
        <SectionCard title="Character">
            <div className="grid grid-cols-[repeat(auto-fit,minmax(68px,1fr))] gap-1.5">
                <KnobCell
                    label="Gravity"
                    gate={panel.gateFor('gravity', 'Gravity')}
                    value={panel.params.gravity}
                    onChange={(value) => panel.setParam('gravity', value)}
                    min={-1}
                    max={1}
                    step={0.01}
                    defaultValue={0.5}
                    size="md"
                    bipolar
                    readout={formatValue(panel.params.gravity, 'bipolar')}
                />
                <KnobCell
                    label="Vintage"
                    gate={panel.gateFor('vintage', 'Vintage')}
                    value={panel.params.vintage}
                    onChange={(value) => panel.setParam('vintage', Math.round(value))}
                    min={0}
                    max={2}
                    step={1}
                    defaultValue={0}
                    size="md"
                    readout={VINTAGE_MODES[Math.round(panel.params.vintage)]?.label ?? 'Modern'}
                />
                <KnobCell
                    label="Density"
                    gate={panel.gateFor('density', 'Density')}
                    value={panel.params.density}
                    onChange={(value) => panel.setParam('density', value)}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={1}
                    size="md"
                    readout={formatValue(panel.params.density, '%')}
                />
            </div>
            <Row role="group" aria-label="Vintage mode" wrap gap={1}>
                {VINTAGE_MODES.map((mode) => (
                    <ChamberChip
                        key={mode.id}
                        size="xs"
                        choice
                        active={panel.params.vintage === mode.id}
                        onClick={() => panel.setParam('vintage', mode.id)}
                    >
                        {mode.label}
                    </ChamberChip>
                ))}
            </Row>
            <ProofChamberSaturationControls panel={panel} />
        </SectionCard>
    );
};
