import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type ChamberControlGate } from '../../models/ProofChamberAlgorithmGating';
import { decodeImpulseResponse } from '../../useCases/proofChamber/decodeImpulseResponse';
import { formatDecaySeconds, measuredDecaySeconds } from '../components/decayScreenGeometry';
import { FirstReflectionsPicture } from '../components/FirstReflectionsPicture';
import { IrBrowser } from '../components/IrBrowser';
import { SignalFlowDiagram } from '../components/SignalFlowDiagram';

import { ChamberGroup, ChamberKnob, ChamberLampKey, ChamberPickOne } from './ProofChamberControls';
import {
    ALGORITHMS,
    SATURATION_CURVES,
    SHIMMER_PITCHES,
    VINTAGE_MODES,
    formatDecayReadout,
    formatValue,
} from './proofChamberPanelModel';
import { type ProofChamberPanelModel } from './useProofChamberPanel';

type SectionProps = { panel: ProofChamberPanelModel };

export const ProofChamberAlgorithmKeys = ({ panel }: SectionProps): ReactElement => (
    <div className="w-96 max-w-full">
        <DawKeySlot size="panel" columns={{ most: 5, minWidth: 64 }} role="group" aria-label="Reverb algorithm">
            {ALGORITHMS.map((algorithm) => (
                <Button
                    key={algorithm.id}
                    type="button"
                    variant="segment"
                    size="panel-segment"
                    aria-pressed={panel.params.algorithm === algorithm.id}
                    onClick={() => panel.selectAlgorithm(algorithm.id)}
                >
                    {algorithm.label}
                </Button>
            ))}
        </DawKeySlot>
    </div>
);

/** A control behind a switch asks for the switch while it is off; the algorithm's own reason wins. */
function switchedReason(gate: ChamberControlGate, isOn: boolean, switchName: 'Shimmer' | 'Saturation'): string | null {
    if (gate.explanation !== null) {
        return gate.explanation;
    }
    return isOn ? null : `Turn ${switchName} on first`;
}

const ProofChamberFirstReflections = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="First reflections">
        <FirstReflectionsPicture
            algorithm={panel.params.algorithm}
            predelay={panel.params.predelay}
            size={panel.params.size}
            earlyLateBalance={panel.params.earlyLateBalance}
            decay={panel.effectiveDecay}
            mix={panel.params.mix}
            hasEarlyReflections={!panel.gateFor('earlyLateBalance', 'Early/Late').isInert}
            tailDecay1kHzSeconds={measuredDecaySeconds(panel.tail, 1000)}
            isFrozen={panel.tail.kind === 'freeze'}
        />
        <div className="mt-[18px] grid grid-cols-3">
            <ChamberKnob
                size="panel"
                name="Pre-delay"
                valueText={formatValue(panel.params.predelay, 'ms')}
                reason={panel.gateFor('predelay', 'Pre-delay').explanation}
                value={panel.params.predelay}
                onChange={(value) => panel.setParam('predelay', value)}
                min={0}
                max={500}
                step={1}
                defaultValue={15}
            />
            <ChamberKnob
                size="panel"
                name="Size"
                valueText={formatValue(panel.params.size, '%')}
                reason={panel.gateFor('size', 'Size').explanation}
                value={panel.params.size}
                onChange={(value) => panel.setParam('size', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.75}
            />
            <ChamberKnob
                size="panel"
                name="Early/Late"
                valueText={formatValue(panel.params.earlyLateBalance, '%')}
                reason={panel.gateFor('earlyLateBalance', 'Early/Late').explanation}
                value={panel.params.earlyLateBalance}
                onChange={(value) => panel.setParam('earlyLateBalance', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.4}
            />
        </div>
    </ChamberGroup>
);

/** The measured 1 kHz time once there is one, and the knob's own law until then. */
function decayKnobReadout(panel: ProofChamberPanelModel): string {
    const measured = measuredDecaySeconds(panel.tail, 1000);
    if (measured === null) {
        return formatDecayReadout(panel.effectiveDecay, panel.params.algorithm);
    }
    return formatDecaySeconds(measured);
}

const ProofChamberTailLoopKnobs = ({ panel }: SectionProps): ReactElement => (
    <div className="mt-2.5 grid h-[113px] grid-cols-3">
        <ChamberKnob
            size="panel-lg"
            name="Decay"
            valueText={decayKnobReadout(panel)}
            reason={panel.gateFor('decay', 'Decay').explanation}
            value={panel.effectiveDecay}
            onChange={(value) => panel.setParam('decay', value)}
            min={0}
            max={0.999}
            step={0.001}
            defaultValue={0.5}
            activeRange={panel.decayRange}
        />
        <ChamberKnob
            size="panel-lg"
            name="Damping"
            valueText={formatValue(panel.effectiveDamping, '%')}
            reason={panel.gateFor('damping', 'Damping').explanation}
            value={panel.effectiveDamping}
            onChange={(value) => panel.setParam('damping', value)}
            min={0}
            max={0.999}
            step={0.001}
            defaultValue={0.3}
            activeRange={panel.dampingRange}
        />
        <ChamberKnob
            size="panel-lg"
            name="Diffusion"
            valueText={formatValue(panel.params.diffusion, '%')}
            reason={panel.gateFor('diffusion', 'Diffusion').explanation}
            value={panel.params.diffusion}
            onChange={(value) => panel.setParam('diffusion', value)}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0.75}
        />
    </div>
);

const ProofChamberTail = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="Tail">
        <ProofChamberTailLoopKnobs panel={panel} />
        <div className="mt-[18px] grid grid-cols-3">
            <div className="flex h-14 flex-col justify-center">
                <ChamberLampKey
                    name="Freeze"
                    isOn={panel.params.freeze}
                    reason={panel.gateFor('freeze', 'Freeze').explanation}
                    onToggle={() => panel.setParam('freeze', !panel.params.freeze)}
                />
            </div>
            <ChamberKnob
                size="panel"
                name="Density"
                valueText={formatValue(panel.params.density, '%')}
                reason={panel.gateFor('density', 'Density').explanation}
                value={panel.params.density}
                onChange={(value) => panel.setParam('density', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={1}
            />
            <ChamberKnob
                size="panel"
                name="Gravity"
                valueText={formatValue(panel.params.gravity, 'bipolar')}
                reason={panel.gateFor('gravity', 'Gravity').explanation}
                value={panel.params.gravity}
                onChange={(value) => panel.setParam('gravity', value)}
                min={-1}
                max={1}
                step={0.01}
                defaultValue={0.5}
                bipolar
            />
        </div>
    </ChamberGroup>
);

const ProofChamberCharacterKeys = ({ panel }: SectionProps): ReactElement => (
    <div className="mt-2.5 grid h-[113px] grid-cols-[minmax(0,114fr)_minmax(0,198fr)] grid-rows-[28px_28px_37px] items-end gap-x-3.5 gap-y-2.5">
        <ChamberLampKey
            name="Saturation"
            isOn={panel.params.saturation}
            reason={panel.gateFor('saturation', 'Saturation').explanation}
            onToggle={() => panel.setParam('saturation', !panel.params.saturation)}
        />
        <ChamberPickOne
            name="Saturation curve"
            options={SATURATION_CURVES}
            chosen={panel.params.saturationType}
            reason={switchedReason(
                panel.gateFor('saturationType', 'Saturation curve'),
                panel.params.saturation,
                'Saturation'
            )}
            onChoose={(id) => panel.setParam('saturationType', id)}
        />
        <span className="self-center text-[11px] text-text-tertiary">Vintage</span>
        <ChamberPickOne
            name="Vintage mode"
            options={VINTAGE_MODES}
            chosen={Math.round(panel.params.vintage)}
            reason={panel.gateFor('vintage', 'Vintage mode').explanation}
            onChoose={(id) => panel.setParam('vintage', id)}
        />
        <ChamberLampKey
            name="Shimmer"
            isOn={panel.params.shimmer}
            reason={panel.gateFor('shimmer', 'Shimmer').explanation}
            onToggle={() => panel.setParam('shimmer', !panel.params.shimmer)}
        />
        <ChamberPickOne
            name="Shimmer pitch"
            options={SHIMMER_PITCHES}
            chosen={panel.params.shimmerPitch < 0.5 ? 0 : 1}
            reason={switchedReason(panel.gateFor('shimmerPitch', 'Shimmer pitch'), panel.params.shimmer, 'Shimmer')}
            onChoose={(id) => panel.setParam('shimmerPitch', id)}
        />
    </div>
);

const ProofChamberCharacter = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="Character">
        <ProofChamberCharacterKeys panel={panel} />
        <div className="mt-[18px] grid grid-cols-[minmax(0,128fr)_minmax(0,99fr)_minmax(0,99fr)] [&>:first-child]:pr-3.5">
            <ChamberKnob
                size="panel"
                name="Amount"
                valueText={formatValue(panel.params.shimmerAmount, '%')}
                reason={switchedReason(panel.gateFor('shimmerAmount', 'Amount'), panel.params.shimmer, 'Shimmer')}
                value={panel.params.shimmerAmount}
                onChange={(value) => panel.setParam('shimmerAmount', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.2}
            />
            <ChamberKnob
                size="panel"
                name="Mod rate"
                valueText={`${panel.params.modRate.toFixed(1)} Hz`}
                reason={panel.gateFor('modRate', 'Mod rate').explanation}
                value={panel.params.modRate}
                onChange={(value) => panel.setParam('modRate', value)}
                min={0.1}
                max={5}
                step={0.1}
                defaultValue={1}
            />
            <ChamberKnob
                size="panel"
                name="Mod depth"
                valueText={formatValue(panel.params.modDepth, '%')}
                reason={panel.gateFor('modDepth', 'Mod depth').explanation}
                value={panel.params.modDepth}
                onChange={(value) => panel.setParam('modDepth', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
            />
        </div>
    </ChamberGroup>
);

const ProofChamberOutput = ({ panel }: SectionProps): ReactElement => (
    <ChamberGroup name="Output">
        <div className="mt-2.5 grid h-[113px] grid-cols-2">
            <ChamberKnob
                size="panel-lg"
                name="Mix"
                valueText={formatValue(panel.params.mix, '%')}
                reason={panel.gateFor('mix', 'Mix').explanation}
                value={panel.params.mix}
                onChange={(value) => panel.setParam('mix', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.3}
            />
            <ChamberKnob
                size="panel-lg"
                name="Width"
                valueText={formatValue(panel.params.width / 2, '%')}
                reason={panel.gateFor('width', 'Width').explanation}
                value={panel.params.width}
                onChange={(value) => panel.setParam('width', value)}
                min={0}
                max={2}
                step={0.01}
                defaultValue={1}
            />
        </div>
        <div className="mt-[18px] grid grid-cols-2">
            <ChamberKnob
                size="panel"
                name="Low cut"
                valueText={formatValue(panel.params.lowCut, 'Hz')}
                reason={panel.gateFor('lowCut', 'Low cut').explanation}
                value={panel.params.lowCut}
                onChange={(value) => panel.setParam('lowCut', value)}
                min={20}
                max={1000}
                step={5}
                defaultValue={80}
            />
            <ChamberKnob
                size="panel"
                name="High cut"
                valueText={formatValue(panel.params.highCut, 'Hz')}
                reason={panel.gateFor('highCut', 'High cut').explanation}
                value={panel.params.highCut}
                onChange={(value) => panel.setParam('highCut', value)}
                min={1000}
                max={MAX_AUDIBLE_FREQ_HZ}
                step={100}
                defaultValue={12000}
            />
        </div>
    </ChamberGroup>
);

const GroupDivider = (): ReactElement => (
    <div aria-hidden="true" className="daw-groove-y hidden w-0.5 justify-self-center @[1120px]:block" />
);

/**
 * The four groups in one line at the window's full width, and in two or one column below it. Both thresholds
 * are in px because the styles are ordered by unit before value, so a rem rule would override a px one. The
 * full width allows for a scrollbar, and the gutters shrink before any group does.
 */
export const ProofChamberControlGroups = ({ panel }: SectionProps): ReactElement => (
    <div className="@container mt-[18px]">
        <div className="grid grid-cols-[minmax(0,326px)] justify-center gap-x-6 gap-y-[18px] @[608px]:grid-cols-[repeat(2,minmax(0,326px))] @[1120px]:grid-cols-[264px_minmax(0,38px)_282px_minmax(0,38px)_326px_minmax(0,38px)_182px] @[1120px]:gap-x-0">
            <ProofChamberFirstReflections panel={panel} />
            <GroupDivider />
            <ProofChamberTail panel={panel} />
            <GroupDivider />
            <ProofChamberCharacter panel={panel} />
            <GroupDivider />
            <ProofChamberOutput panel={panel} />
        </div>
    </div>
);

export const ProofChamberSignalFlow = ({ panel }: SectionProps): ReactElement => (
    <Stack gap={3} className="min-w-0">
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
    </Stack>
);
