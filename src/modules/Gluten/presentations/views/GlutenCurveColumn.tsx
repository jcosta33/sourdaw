import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { type GlutenControlGate } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenControlReason } from '../components/GlutenControlReason';
import { GlutenCurve } from '../components/GlutenCurve';
import { GlutenLevelDot } from '../components/GlutenLevelDot';
import { formatValue } from '../helpers/formatGlutenValue';
import { clampToRange, type GlutenControlRange, glutenRatioRange } from '../helpers/glutenControlRanges';
import { gateFor } from '../helpers/glutenPanelGates';

type CurveKnobParam = typeof GLUTEN_PARAM_IDS.threshold | typeof GLUTEN_PARAM_IDS.ratio | typeof GLUTEN_PARAM_IDS.knee;

const CurveKnob = ({
    deviceId,
    param,
    name,
    value,
    valueText,
    range,
    step,
    defaultValue,
    gate,
}: {
    deviceId: string;
    param: CurveKnobParam;
    name: string;
    value: number;
    valueText: string;
    range: GlutenControlRange;
    step: number;
    defaultValue: number;
    gate: GlutenControlGate;
}): ReactElement => (
    <GlutenControlReason reason={gate.explanation}>
        {(reasonId) => (
            <DeviceKnob
                size="panel-lg"
                tone="gluten"
                name={name}
                valueText={valueText}
                value={value}
                min={range.min}
                max={range.max}
                step={step}
                defaultValue={defaultValue}
                disabled={gate.isInert}
                aria-describedby={reasonId}
                onChange={(nextValue, isTransient) => setGlutenParamWithAudio(deviceId, param, nextValue, isTransient)}
            />
        )}
    </GlutenControlReason>
);

/** The overview's curve, with the three settings that shape it directly under it. */
export const GlutenCurveColumn = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    const ratioRange = glutenRatioRange(patch.topology);
    const ratio = clampToRange(patch.ratio, ratioRange);
    const ratioGate = gateFor(patch, GLUTEN_PARAM_IDS.ratio, 'Ratio');
    // Opto sets its own ratio from the level, so there is no number of this setting to show.
    const ratioText = ratioGate.isInert ? 'Auto' : formatValue(ratio, ':1');

    return (
        <section aria-label="Curve" className="flex w-full max-w-[362px] shrink-0 flex-col gap-8 @[46rem]:w-[362px]">
            <GlutenCurve
                settings={patch}
                onThresholdChange={(value, isTransient) =>
                    setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.threshold, value, isTransient)
                }
            >
                <GlutenLevelDot deviceId={deviceId} settings={patch} />
            </GlutenCurve>
            <div className="grid grid-cols-3">
                <CurveKnob
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.threshold}
                    name="Threshold"
                    value={patch.threshold}
                    valueText={formatValue(patch.threshold, 'dB')}
                    range={{ min: -60, max: 0 }}
                    step={0.5}
                    defaultValue={-18}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.threshold, 'Threshold')}
                />
                <CurveKnob
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.ratio}
                    name="Ratio"
                    value={ratio}
                    valueText={ratioText}
                    range={ratioRange}
                    step={0.5}
                    defaultValue={clampToRange(4, ratioRange)}
                    gate={ratioGate}
                />
                <CurveKnob
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.knee}
                    name="Knee"
                    value={patch.knee}
                    valueText={formatValue(patch.knee, 'dB-width')}
                    range={{ min: 0, max: 30 }}
                    step={0.5}
                    defaultValue={6}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.knee, 'Knee')}
                />
            </div>
        </section>
    );
};
