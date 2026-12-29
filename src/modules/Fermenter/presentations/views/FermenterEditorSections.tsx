import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { Slider } from '#/components/ui/slider';
import { MidiLearnRotaryKnob } from '#/modules/ControlSurface/presentations/views';

import { type FermenterPatch } from '../../models/FermenterPatch';
import { EffectsSection } from '../components/EffectsSection';
import { EnvelopeSection } from '../components/EnvelopeSection';
import { FilterSection } from '../components/FilterSection';
import { LayerStack } from '../components/LayerStack';
import { LfoSection } from '../components/LfoSection';
import { ModulationSection } from '../components/ModulationSection';
import { NoiseSection } from '../components/NoiseSection';
import { OscillatorSection } from '../components/OscillatorSection';
import { type FermenterSection } from '../components/SectionNav';
import { SignalFlowView } from '../components/SignalFlowView';
import { SpectrumAnalyzer } from '../components/SpectrumAnalyzer';
import { WarpSection } from '../components/WarpSection';

import { FermenterEngineControls } from './FermenterEngineControls';

type EditorSectionProps = {
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
};

function FermenterLayersSection({ patch, onParam }: EditorSectionProps): ReactElement {
    return (
        <LayerStack
            numLayers={patch.numLayers}
            activeLayer={patch.activeLayer}
            layerLevel={patch.layerLevel}
            layerPan={patch.layerPan}
            currentEngine={patch.oscEngine}
            onActiveLayerChange={(value) => onParam('activeLayer', value)}
            onNumLayersChange={(value) => onParam('numLayers', value)}
            onLevelChange={(value) => onParam('layerLevel', value)}
            onPanChange={(value) => onParam('layerPan', value)}
        />
    );
}

function FermenterFlowSection({
    patch,
    onSelectFlowSection,
}: {
    patch: FermenterPatch;
    onSelectFlowSection: (section: Extract<FermenterSection, 'osc' | 'filter' | 'fx'>) => void;
}): ReactElement {
    return (
        <SignalFlowView
            patch={patch}
            numLayers={patch.numLayers}
            activeLayer={patch.activeLayer}
            onSelectSection={onSelectFlowSection}
        />
    );
}

function FermenterSpectrumSection({ deviceId }: { deviceId: string }): ReactElement {
    return (
        <Stack gap={2} shrink={false} className="fermenter-window min-w-0 p-3">
            <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Spectrum</div>
            <div className="[&>canvas]:max-w-full">
                <SpectrumAnalyzer deviceId={deviceId} width={210} height={62} />
            </div>
        </Stack>
    );
}

function FermenterOscillatorSection({ patch, onParam }: EditorSectionProps): ReactElement {
    return (
        <div className="grid min-w-0 grid-cols-1 gap-3 @min-[32rem]/inspector:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <OscillatorSection
                rotaryKnob={MidiLearnRotaryKnob}
                activeLayer={patch.activeLayer}
                numLayers={patch.numLayers}
                engine={patch.oscEngine}
                waveform={patch.oscWaveform}
                level={patch.oscLevel}
                coarse={patch.oscCoarse}
                fine={patch.oscFine}
                pulseWidth={patch.pulseWidth}
                onEngineChange={(value) => onParam('oscEngine', value)}
                onWaveformChange={(value) => onParam('oscWaveform', value)}
                onLevelChange={(value) => onParam('oscLevel', value)}
                onCoarseChange={(value) => onParam('oscCoarse', value)}
                onFineChange={(value) => onParam('oscFine', value)}
                onPulseWidthChange={(value) => onParam('pulseWidth', value)}
            />
            <Stack gap={2} className="min-w-0 border-t border-border/15 pt-2">
                <FermenterEngineControls patch={patch} onParam={onParam} />
                <NoiseSection
                    rotaryKnob={MidiLearnRotaryKnob}
                    noiseLevel={patch.noiseLevel}
                    noiseColor={patch.noiseColor}
                    onNoiseLevelChange={(value) => onParam('noiseLevel', value)}
                    onNoiseColorChange={(value) => onParam('noiseColor', value)}
                />
            </Stack>
            <div className="min-w-0 border-t border-border/15 pt-2 @min-[32rem]/inspector:col-span-2">
                <WarpSection
                    warpMode={patch.warpMode}
                    warpAmount={patch.warpAmount}
                    audioModRate={patch.audioModRate}
                    audioModDepth={patch.audioModDepth}
                    audioModTarget={patch.audioModTarget}
                    onParam={onParam}
                />
            </div>
        </div>
    );
}

function FermenterFilterSection({ patch, onParam }: EditorSectionProps): ReactElement {
    return (
        <FilterSection
            rotaryKnob={MidiLearnRotaryKnob}
            model={patch.filterModel}
            cutoff={patch.filterCutoff}
            resonance={patch.filterResonance}
            mode={patch.filterMode}
            envAmount={patch.filterEnvAmount}
            drive={patch.filterDrive}
            keytrack={patch.filterKeytrack}
            onModelChange={(value) => onParam('filterModel', value)}
            onCutoffChange={(value) => onParam('filterCutoff', value)}
            onResonanceChange={(value) => onParam('filterResonance', value)}
            onModeChange={(value) => onParam('filterMode', value)}
            onEnvAmountChange={(value) => onParam('filterEnvAmount', value)}
            onDriveChange={(value) => onParam('filterDrive', value)}
            onKeytrackChange={(value) => onParam('filterKeytrack', value)}
        />
    );
}

function FermenterEnvelopeSection({ patch, onParam }: EditorSectionProps): ReactElement {
    return (
        <Row align="start" wrap gap={4}>
            <EnvelopeSection
                rotaryKnob={MidiLearnRotaryKnob}
                ampA={patch.ampAttack}
                ampD={patch.ampDecay}
                ampS={patch.ampSustain}
                ampR={patch.ampRelease}
                filterA={patch.filterAttack}
                filterD={patch.filterDecay}
                filterS={patch.filterSustain}
                filterR={patch.filterRelease}
                onAmpChange={(key, value) => onParam(key, value)}
                onFilterChange={(key, value) => onParam(key, value)}
            />
            <div className="border-l border-border/15 pl-4">
                <LfoSection
                    rotaryKnob={MidiLearnRotaryKnob}
                    rate={patch.lfoRate}
                    shape={patch.lfoShape}
                    pitchAmount={patch.lfoPitchAmount}
                    filterAmount={patch.lfoFilterAmount}
                    onRateChange={(value) => onParam('lfoRate', value)}
                    onShapeChange={(value) => onParam('lfoShape', value)}
                    onPitchAmountChange={(value) => onParam('lfoPitchAmount', value)}
                    onFilterAmountChange={(value) => onParam('lfoFilterAmount', value)}
                />
            </div>
        </Row>
    );
}

function FermenterModulationSection({ patch, onParam }: EditorSectionProps): ReactElement {
    return (
        <Row align="start" wrap gap={6}>
            <ModulationSection
                msegToFilter={patch.msegToFilter}
                seqRate={patch.seqRate}
                seqToPitch={patch.seqToPitch}
                onParam={onParam}
            />
            <Stack gap={2} className="border-l border-border/20 pl-4">
                <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Glide</div>
                <Row gap={3} className="fermenter-window px-3 py-2">
                    <Stack gap={1}>
                        <div className="text-[8px] uppercase tracking-[0.22em] text-muted-foreground/55">Time</div>
                        <div className="font-mono text-[12px] text-foreground">
                            {patch.portamentoTime === 0 ? 'Off' : `${(patch.portamentoTime * 1000).toFixed(0)} ms`}
                        </div>
                    </Stack>
                    <Slider
                        value={[patch.portamentoTime]}
                        min={0}
                        max={2}
                        step={0.01}
                        className="flex-1"
                        aria-label="Portamento time"
                        onValueChange={(values) => {
                            const nextValue = values[0];
                            if (nextValue !== undefined) {
                                onParam('portamentoTime', nextValue);
                            }
                        }}
                    />
                </Row>
            </Stack>
        </Row>
    );
}

function FermenterEffectsSection({ patch, onParam }: EditorSectionProps): ReactElement {
    return (
        <EffectsSection
            rotaryKnob={MidiLearnRotaryKnob}
            reverbType={patch.reverbType}
            reverbMix={patch.reverbMix}
            reverbDecay={patch.reverbDecay}
            delayTime={patch.delayTime}
            delayFeedback={patch.delayFeedback}
            delayMix={patch.delayMix}
            chorusRate={patch.chorusRate}
            chorusDepth={patch.chorusDepth}
            chorusMix={patch.chorusMix}
            phaserRate={patch.phaserRate}
            phaserDepth={patch.phaserDepth}
            phaserMix={patch.phaserMix}
            distDrive={patch.distDrive}
            distTone={patch.distTone}
            distMix={patch.distMix}
            compThreshold={patch.compThreshold}
            compRatio={patch.compRatio}
            compAttack={patch.compAttack}
            compRelease={patch.compRelease}
            compMix={patch.compMix}
            stereoWidth={patch.stereoWidth}
            masterGain={patch.masterGain}
            eqLowFreq={patch.eqLowFreq}
            eqLowGain={patch.eqLowGain}
            eqLowQ={patch.eqLowQ}
            eqMidFreq={patch.eqMidFreq}
            eqMidGain={patch.eqMidGain}
            eqMidQ={patch.eqMidQ}
            eqHighFreq={patch.eqHighFreq}
            eqHighGain={patch.eqHighGain}
            eqHighQ={patch.eqHighQ}
            onParam={onParam}
        />
    );
}

export function FermenterSectionContent({
    section,
    deviceId,
    patch,
    onParam,
    onSelectFlowSection,
}: {
    section: FermenterSection;
    deviceId: string;
    patch: FermenterPatch;
    onParam: (key: string, value: number) => void;
    onSelectFlowSection: (section: Extract<FermenterSection, 'osc' | 'filter' | 'fx'>) => void;
}): ReactElement | null {
    if (section === 'layers') {
        return <FermenterLayersSection patch={patch} onParam={onParam} />;
    }
    if (section === 'flow') {
        return <FermenterFlowSection patch={patch} onSelectFlowSection={onSelectFlowSection} />;
    }
    if (section === 'spectrum') {
        return <FermenterSpectrumSection deviceId={deviceId} />;
    }
    if (section === 'scene') {
        return null;
    }
    if (section === 'osc') {
        return <FermenterOscillatorSection patch={patch} onParam={onParam} />;
    }
    if (section === 'filter') {
        return <FermenterFilterSection patch={patch} onParam={onParam} />;
    }
    if (section === 'env') {
        return <FermenterEnvelopeSection patch={patch} onParam={onParam} />;
    }
    if (section === 'mod') {
        return <FermenterModulationSection patch={patch} onParam={onParam} />;
    }
    return <FermenterEffectsSection patch={patch} onParam={onParam} />;
}
