import { type ReactElement } from 'react';

import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { articulationPartClassName } from '../helpers/levainPartColours';

import { LevainDynamicsScreen } from './LevainDynamicsScreen';
import { LevainPlayingRow } from './LevainPlayingRow';

import type {
    ArticulationType,
    CcCurve,
    ExpressionConfig,
    LegatoConfig,
    ReleaseTriggerConfig,
} from '../../models/LevainPatch';

type LevainDynamicsRowProps = {
    articulation: ArticulationType;
    /** The Dynamics macro, 0 to 1. */
    dynamics: number;
    expression: ExpressionConfig;
    releaseTriggers: ReleaseTriggerConfig;
    legato: LegatoConfig;
    onChangeExpression: (partial: Partial<ExpressionConfig>) => void;
    onChangeReleaseTriggers: (partial: Partial<ReleaseTriggerConfig>) => void;
    onChangeLegato: (partial: Partial<LegatoConfig>) => void;
};

const CURVES: readonly { value: CcCurve; label: string }[] = [
    { value: 'linear', label: 'Linear' },
    { value: 's-curve', label: 'S-curve' },
    { value: 'logarithmic', label: 'Log' },
];

const CrossfadeDial: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Dynamic crossfade" />;

/** A key that has nothing to act on keeps working, with a quieter label. */
const IDLE_KEY_CLASS_NAME = 'text-text-tertiary';

function DynamicsKeys({
    releaseTriggers,
    legato,
    onChangeReleaseTriggers,
    onChangeLegato,
}: LevainDynamicsRowProps): ReactElement {
    return (
        <>
            <div className="grid grid-cols-2 gap-1.5">
                <Button
                    type="button"
                    size="panel"
                    aria-pressed={releaseTriggers.enabled}
                    onClick={() => onChangeReleaseTriggers({ enabled: !releaseTriggers.enabled })}
                >
                    Release tails
                </Button>
                <Button
                    type="button"
                    size="panel"
                    className={releaseTriggers.enabled ? undefined : IDLE_KEY_CLASS_NAME}
                    aria-pressed={releaseTriggers.dynamicScale}
                    onClick={() => onChangeReleaseTriggers({ dynamicScale: !releaseTriggers.dynamicScale })}
                >
                    Dynamic tails
                </Button>
            </div>
            <Button
                type="button"
                size="panel"
                className={legato.enabled ? undefined : IDLE_KEY_CLASS_NAME}
                aria-pressed={legato.adaptiveSpeed}
                onClick={() => onChangeLegato({ adaptiveSpeed: !legato.adaptiveSpeed })}
            >
                Adaptive legato
            </Button>
        </>
    );
}

export function LevainDynamicsRow(props: LevainDynamicsRowProps): ReactElement {
    const { articulation, dynamics, expression, onChangeExpression } = props;
    return (
        <LevainPlayingRow
            name="Dynamics"
            partClassName={articulationPartClassName(articulation)}
            screen={<LevainDynamicsScreen dynamics={dynamics} />}
        >
            <div className="flex w-[100px] justify-center">
                <DeviceKnob
                    size="panel-lg"
                    name="Crossfade"
                    rotaryKnob={CrossfadeDial}
                    valueText={`${Math.round(expression.dynamicCrossfadeTime * 1000)} ms`}
                    value={expression.dynamicCrossfadeTime}
                    onChange={(value) => onChangeExpression({ dynamicCrossfadeTime: value })}
                    min={0.02}
                    max={0.3}
                    step={0.005}
                    defaultValue={0.1}
                />
            </div>
            <div className="ml-4 flex h-[113px] min-w-[240px] flex-1 flex-col gap-2">
                <DawSegmentGroup
                    label="Curve"
                    options={CURVES}
                    value={expression.cc1Curve}
                    onChange={(cc1Curve) => onChangeExpression({ cc1Curve })}
                />
                <DynamicsKeys {...props} />
            </div>
        </LevainPlayingRow>
    );
}
