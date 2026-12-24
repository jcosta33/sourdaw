import { type ReactElement } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { glutenBlendStage, type GlutenControlGate } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenControlReason } from '../components/GlutenControlReason';
import { GlutenCurve } from '../components/GlutenCurve';
import { GlutenLevelDot } from '../components/GlutenLevelDot';
import { formatRatio, formatValue } from '../helpers/formatGlutenValue';
import { clampToRange, type GlutenControlRange, glutenRatioRange } from '../helpers/glutenControlRanges';
import { gateFor } from '../helpers/glutenPanelGates';
import { TOPOLOGY_META } from '../helpers/glutenTypeAndStyle';

type CurveKnobParam = typeof GLUTEN_PARAM_IDS.threshold | typeof GLUTEN_PARAM_IDS.ratio | typeof GLUTEN_PARAM_IDS.knee;

const CurveKnob = ({
    deviceId,
    param,
    name,
    value,
    valueText,
    min,
    max,
    activeRange,
    step,
    defaultValue,
    gate,
}: {
    deviceId: string;
    param: CurveKnobParam;
    name: string;
    value: number;
    valueText: string;
    /**
     * The widest travel of any compressor type, written as numbers at the call site: the census of knob travel
     * against the declared parameter range reads them from the source.
     */
    min: number;
    max: number;
    /** The narrower travel of the current type, where it has one. */
    activeRange?: GlutenControlRange;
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
                min={activeRange?.min ?? min}
                max={activeRange?.max ?? max}
                step={step}
                defaultValue={defaultValue}
                disabled={gate.isInert}
                aria-describedby={reasonId}
                onChange={(nextValue, isTransient) => setGlutenParamWithAudio(deviceId, param, nextValue, isTransient)}
            />
        )}
    </GlutenControlReason>
);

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
            className="grid w-full max-w-[362px] shrink-0 grid-cols-1 gap-8 @[34.5rem]:max-w-none @[34.5rem]:grid-cols-[minmax(0,362px)_minmax(max-content,1fr)] @[34.5rem]:gap-0 @[46rem]:w-[362px] @[46rem]:max-w-[362px] @[46rem]:grid-cols-1 @[46rem]:gap-8"
        >
            <GlutenCurve
                settings={patch}
                onlyType={glutenBlendStage(patch) === null ? null : TOPOLOGY_META[patch.topology].label}
                onThresholdChange={(value, isTransient) =>
                    setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.threshold, value, isTransient)
                }
            >
                <GlutenLevelDot deviceId={deviceId} settings={patch} />
            </GlutenCurve>
            <div className="grid grid-cols-3 @[34.5rem]:grid-cols-1 @[34.5rem]:content-between @[34.5rem]:px-6 @[46rem]:grid-cols-3 @[46rem]:content-normal @[46rem]:px-0">
                <CurveKnob
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.threshold}
                    name="Threshold"
                    value={patch.threshold}
                    valueText={formatValue(patch.threshold, 'dB')}
                    min={-60}
                    max={0}
                    step={0.5}
                    defaultValue={-18}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.threshold, 'Threshold')}
                />
                <CurveKnob
                    deviceId={deviceId}
                    param={GLUTEN_PARAM_IDS.ratio}
                    name="Ratio"
                    value={ratio}
                    valueText={formatRatio(patch)}
                    min={1}
                    max={20}
                    activeRange={ratioRange}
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
