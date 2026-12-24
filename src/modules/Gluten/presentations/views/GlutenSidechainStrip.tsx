import { type ReactElement } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenDividedGroup, GlutenDividedRow } from '../components/GlutenDividedRow';
import { GlutenKeyPlace, GlutenKnobCell } from '../components/GlutenKnobCell';
import { GlutenLampKey } from '../components/GlutenLampKey';
import { GlutenReadout } from '../components/GlutenReadout';
import { formatSpokenHertz, formatSpokenStep, formatValue } from '../helpers/formatGlutenValue';
import { gateFor } from '../helpers/glutenPanelGates';

import { GlutenKnob } from './GlutenKnob';

// The height of a small knob with its name and value, so that every group ends on one edge.
const GROUP_CLASS_NAME = 'flex h-[73px] items-start gap-2.5';

/** What the detector listens to: its two filters, its bell and an outside key. */
export const GlutenSidechainStrip = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    // The engine runs an unlinked detector where Link is refused, whatever the patch holds.
    const runningLink = gateFor(patch, GLUTEN_PARAM_IDS.stereoLink, 'Link').isInert ? 0 : patch.stereoLink;

    return (
        <GlutenDividedRow>
            <GlutenDividedGroup name="High-pass" className={GROUP_CLASS_NAME}>
                <GlutenKeyPlace>
                    <GlutenLampKey
                        label="HPF"
                        isOn={patch.scHpfEnabled}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.scHpfEnabled, 'HPF')}
                        onToggle={() =>
                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.scHpfEnabled, !patch.scHpfEnabled)
                        }
                    />
                </GlutenKeyPlace>
                <GlutenKnobCell>
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.scHpfFreq}
                        size="panel-sm"
                        name="SC HPF"
                        value={patch.scHpfFreq}
                        valueText={formatValue(patch.scHpfFreq, 'Hz')}
                        spokenText={formatSpokenHertz(patch.scHpfFreq)}
                        min={20}
                        max={500}
                        step={1}
                        defaultValue={80}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.scHpfFreq, 'SC HPF')}
                        scale="log"
                    />
                </GlutenKnobCell>
            </GlutenDividedGroup>
            <GlutenDividedGroup name="Low-pass" className={GROUP_CLASS_NAME}>
                <GlutenKeyPlace>
                    <GlutenLampKey
                        label="LPF"
                        isOn={patch.scLpfEnabled}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.scLpfEnabled, 'LPF')}
                        onToggle={() =>
                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.scLpfEnabled, !patch.scLpfEnabled)
                        }
                    />
                </GlutenKeyPlace>
                <GlutenKnobCell>
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.scLpfFreq}
                        size="panel-sm"
                        name="SC LPF"
                        value={patch.scLpfFreq}
                        valueText={formatValue(patch.scLpfFreq, 'Hz')}
                        spokenText={formatSpokenHertz(patch.scLpfFreq)}
                        min={1000}
                        max={MAX_AUDIBLE_FREQ_HZ}
                        step={100}
                        defaultValue={MAX_AUDIBLE_FREQ_HZ}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.scLpfFreq, 'SC LPF')}
                        scale="log"
                    />
                </GlutenKnobCell>
            </GlutenDividedGroup>
            <GlutenDividedGroup name="Sidechain EQ" className={GROUP_CLASS_NAME}>
                <GlutenKeyPlace>
                    <GlutenLampKey
                        label="SC EQ"
                        isOn={patch.scEqEnabled}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.scEqEnabled, 'SC EQ')}
                        onToggle={() =>
                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.scEqEnabled, !patch.scEqEnabled)
                        }
                    />
                </GlutenKeyPlace>
                <div className="flex gap-2">
                    <GlutenKnobCell>
                        <GlutenKnob
                            deviceId={deviceId}
                            param={GLUTEN_PARAM_IDS.scEqFreq}
                            size="panel-sm"
                            name="SC EQ"
                            value={patch.scEqFreq}
                            valueText={formatValue(patch.scEqFreq, 'Hz')}
                            spokenText={formatSpokenHertz(patch.scEqFreq)}
                            min={MIN_AUDIBLE_FREQ_HZ}
                            max={MAX_AUDIBLE_FREQ_HZ}
                            step={10}
                            defaultValue={1000}
                            gate={gateFor(patch, GLUTEN_PARAM_IDS.scEqFreq, 'SC EQ')}
                            scale="log"
                        />
                    </GlutenKnobCell>
                    <GlutenKnobCell>
                        <GlutenKnob
                            deviceId={deviceId}
                            param={GLUTEN_PARAM_IDS.scEqGain}
                            size="panel-sm"
                            name="EQ Gain"
                            value={patch.scEqGain}
                            valueText={formatValue(patch.scEqGain, 'dB')}
                            min={-18}
                            max={18}
                            step={0.5}
                            spokenText={formatSpokenStep(patch.scEqGain, 0.05, 'dB')}
                            defaultValue={0}
                            gate={gateFor(patch, GLUTEN_PARAM_IDS.scEqGain, 'EQ Gain')}
                        />
                    </GlutenKnobCell>
                    <GlutenKnobCell>
                        <GlutenKnob
                            deviceId={deviceId}
                            param={GLUTEN_PARAM_IDS.scEqQ}
                            size="panel-sm"
                            name="EQ Q"
                            value={patch.scEqQ}
                            valueText={formatValue(patch.scEqQ)}
                            min={0.1}
                            max={10}
                            step={0.1}
                            defaultValue={1}
                            gate={gateFor(patch, GLUTEN_PARAM_IDS.scEqQ, 'EQ Q')}
                        />
                    </GlutenKnobCell>
                </div>
            </GlutenDividedGroup>
            {/* As high as its line, so its divider matches the others'; on a line of its own, only as high as the key. */}
            <GlutenDividedGroup name="Source" className="self-stretch">
                <GlutenKeyPlace className="flex items-center gap-3.5">
                    <GlutenLampKey
                        label="Ext SC"
                        isOn={patch.extSidechain}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.extSidechain, 'Ext SC')}
                        onToggle={() =>
                            setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.extSidechain, !patch.extSidechain)
                        }
                    />
                    {/* Its knob is in Routing. */}
                    <GlutenReadout name="Link" value={formatValue(runningLink, 'link')} valueClassName="w-[4ch]" />
                </GlutenKeyPlace>
            </GlutenDividedGroup>
        </GlutenDividedRow>
    );
};
