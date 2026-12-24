import { type ReactElement } from 'react';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { glutenBlendStage } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenCurve } from '../components/GlutenCurve';
import { GlutenLevelDot } from '../components/GlutenLevelDot';
import { formatRatio, formatSpokenStep, formatValue } from '../helpers/formatGlutenValue';
import { clampToRange, glutenRatioRange } from '../helpers/glutenControlRanges';
import { gateFor } from '../helpers/glutenPanelGates';
import { TOPOLOGY_META } from '../helpers/glutenTypeAndStyle';

import { GlutenKnob } from './GlutenKnob';

/** The overview's curve, with the three settings that shape it under it or beside it. */
export const GlutenCurveColumn = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    const ratioRange = glutenRatioRange(patch.topology);
    const ratio = clampToRange(patch.ratio, ratioRange);
    const ratioGate = gateFor(patch, GLUTEN_PARAM_IDS.ratio, 'Ratio');

    return (
        // Between one and two panel columns the knobs take the room beside the screen. The screen's track takes its
        // share first, so it can later be given more without moving anything else.
        <section
            aria-label="Curve"
            className="grid w-full max-w-[362px] shrink-0 grid-cols-1 gap-8 @[34.5rem]:max-w-none @[34.5rem]:grid-cols-[minmax(0,362px)_minmax(max-content,1fr)] @[34.5rem]:gap-0 @[46rem]:w-[362px] @[46rem]:max-w-[362px] @[46rem]:grid-cols-1 @[46rem]:gap-[33px]"
        >
            <GlutenCurve
                settings={patch}
                onlyType={glutenBlendStage(patch) === null ? null : TOPOLOGY_META[patch.topology].label}
                onThresholdChange={(value, isTransient) =>
                    setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.threshold, value, isTransient)
                }
            >
                {/* With Ext SC on, the detector hears an outside signal whose level the panel does not get. */}
                {patch.extSidechain ? null : <GlutenLevelDot deviceId={deviceId} settings={patch} />}
            </GlutenCurve>
            <div className="grid grid-cols-3 @[34.5rem]:grid-cols-1 @[34.5rem]:content-between @[34.5rem]:px-6 @[46rem]:grid-cols-3 @[46rem]:content-normal @[46rem]:px-0">
                <GlutenKnob
                    size="panel-lg"
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.threshold}
                    name="Threshold"
                    value={patch.threshold}
                    valueText={formatValue(patch.threshold, 'dB')}
                    spokenText={formatSpokenStep(patch.threshold, 0.05, 'dB')}
                    min={-60}
                    max={0}
                    step={0.5}
                    defaultValue={-18}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.threshold, 'Threshold')}
                />
                <GlutenKnob
                    size="panel-lg"
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.ratio}
                    name="Ratio"
                    value={ratio}
                    valueText={formatRatio(patch)}
                    // A refused Ratio reads Auto, which has no step to hide.
                    spokenText={ratioGate.isInert ? undefined : formatSpokenStep(ratio, 0.05, ':1')}
                    min={1}
                    max={20}
                    activeRange={ratioRange}
                    step={0.5}
                    defaultValue={clampToRange(4, ratioRange)}
                    gate={ratioGate}
                />
                <GlutenKnob
                    size="panel-lg"
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.knee}
                    name="Knee"
                    value={patch.knee}
                    valueText={formatValue(patch.knee, 'dB-width')}
                    spokenText={formatSpokenStep(patch.knee, 0.05, 'dB-width')}
                    min={0}
                    max={30}
                    step={0.5}
                    defaultValue={6}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.knee, 'Knee')}
                />
            </div>
        </section>
    );
};
