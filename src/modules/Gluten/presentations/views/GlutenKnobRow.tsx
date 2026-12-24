import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { type GlutenPatch } from '../../models/GlutenPatch';
import { type GlutenControlGate } from '../../models/GlutenTopologyGating';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenControlReason } from '../components/GlutenControlReason';
import { formatSpokenMilliseconds, formatValue } from '../helpers/formatGlutenValue';
import { clampToRange, glutenAttackRange, glutenAttackStep } from '../helpers/glutenControlRanges';
import { gateFor } from '../helpers/glutenPanelGates';

import { GlutenKnob } from './GlutenKnob';

/** An on/off key that stays focusable while dimmed, so its reason can be read, and then does nothing. */
const AutoKey = ({
    label,
    isOn,
    gate,
    onToggle,
}: {
    label: string;
    isOn: boolean;
    gate: GlutenControlGate;
    onToggle: () => void;
}): ReactElement => (
    <GlutenControlReason reason={gate.explanation}>
        {(reasonId) => (
            <Button
                type="button"
                size="panel"
                // As a block: inline, the key would sit on a text line and stand its wrapper 2px taller than itself.
                className="flex w-[118px] aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                aria-pressed={isOn}
                aria-disabled={gate.isInert || undefined}
                aria-describedby={reasonId}
                onClick={() => {
                    if (gate.isInert) {
                        return;
                    }
                    onToggle();
                }}
            >
                {label}
            </Button>
        )}
    </GlutenControlReason>
);

const Divider = ({ className }: { className: string }): ReactElement => (
    <div aria-hidden="true" className={cn('daw-groove-y hidden w-0.5 shrink-0', className)} />
);

/**
 * The times, the four amounts and the two automatic settings, on one bottom edge. A narrower column gives the
 * two keys a row of their own, and then the four amounts one under the times.
 */
export const GlutenKnobRow = ({ deviceId, patch }: { deviceId: string; patch: GlutenPatch }): ReactElement => {
    const attackRange = glutenAttackRange(patch.topology);
    const attack = clampToRange(patch.attack, attackRange);

    return (
        <section
            aria-label="Compressor controls"
            className="flex flex-col gap-3.5 @[40rem]:h-[132px] @[40rem]:flex-row @[40rem]:gap-[18px]"
        >
            <div className="flex min-w-0 flex-col gap-3.5 @[31rem]:flex-row @[31rem]:gap-[18px] @[40rem]:flex-1">
                <div className="grid shrink-0 grid-cols-[96px_96px] items-end justify-center gap-x-3">
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.attack}
                        size="panel-lg"
                        name="Attack"
                        value={attack}
                        valueText={formatValue(attack, 'ms')}
                        spokenText={formatSpokenMilliseconds(attack)}
                        min={0.02}
                        max={250}
                        activeRange={attackRange}
                        step={glutenAttackStep(attackRange)}
                        defaultValue={clampToRange(10, attackRange)}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.attack, 'Attack')}
                        scale="log"
                    />
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.release}
                        size="panel-lg"
                        name="Release"
                        value={patch.release}
                        valueText={formatValue(patch.release, 'ms')}
                        spokenText={formatSpokenMilliseconds(patch.release)}
                        min={25}
                        max={5000}
                        step={1}
                        defaultValue={300}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.release, 'Release')}
                        scale="log"
                    />
                </div>
                <Divider className="@[31rem]:block" />
                <div className="grid min-w-0 grid-cols-4 items-end @[31rem]:flex-1">
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.amount}
                        size="panel"
                        name="Amount"
                        value={patch.amount}
                        valueText={formatValue(patch.amount / 100, 'mix')}
                        min={0}
                        max={100}
                        step={1}
                        defaultValue={50}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.amount, 'Amount')}
                    />
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.range}
                        size="panel"
                        name="Range"
                        value={patch.range}
                        valueText={formatValue(patch.range, 'dB-width')}
                        min={0}
                        max={60}
                        step={1}
                        defaultValue={15}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.range, 'Range')}
                    />
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.makeup}
                        size="panel"
                        name="Makeup"
                        value={patch.makeup}
                        valueText={formatValue(patch.makeup, 'dB')}
                        min={-12}
                        max={24}
                        step={0.5}
                        defaultValue={0}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.makeup, 'Makeup')}
                    />
                    <GlutenKnob
                        deviceId={deviceId}
                        param={GLUTEN_PARAM_IDS.mix}
                        size="panel"
                        name="Mix"
                        value={patch.mix}
                        valueText={formatValue(patch.mix, 'mix')}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={1}
                        gate={gateFor(patch, GLUTEN_PARAM_IDS.mix, 'Mix')}
                    />
                </div>
            </div>
            <Divider className="@[40rem]:block" />
            <div className="flex shrink-0 justify-center gap-2 @[40rem]:flex-col @[40rem]:items-center">
                <AutoKey
                    label="Auto release"
                    isOn={patch.autoRelease}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.autoRelease, 'Auto release')}
                    onToggle={() => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.autoRelease, !patch.autoRelease)}
                />
                <AutoKey
                    label="Auto gain"
                    isOn={patch.autoMakeup}
                    gate={gateFor(patch, GLUTEN_PARAM_IDS.autoMakeup, 'Auto gain')}
                    onToggle={() => setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.autoMakeup, !patch.autoMakeup)}
                />
            </div>
        </section>
    );
};
