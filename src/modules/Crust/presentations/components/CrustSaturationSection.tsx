import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { CRUST_OVERSAMPLE_FACTORS, type CrustPatch, type CrustSatAlgorithm } from '../../models/CrustPatch';
import { CRUST_SATURATION_LABELS } from '../helpers/crustSaturationCurve';

import { CrustKnob, type CrustKnobGestures, type CrustSetParam } from './CrustKnob';
import { CrustPickOne } from './CrustPickOne';

type SaturationProps = { patch: CrustPatch; setParam: CrustSetParam; gestures: CrustKnobGestures };

const SATURATION_OFF = 'Turn Saturation on first';

const SATURATION_TYPES: readonly CrustSatAlgorithm[] = ['soft', 'hard', 'tape', 'tube', 'fold'];
const TYPE_OPTIONS = SATURATION_TYPES.map((value) => ({ value, label: CRUST_SATURATION_LABELS[value] }));

const OVERSAMPLING_OPTIONS = CRUST_OVERSAMPLE_FACTORS.map((factor) => ({
    value: factor,
    label: factor === 1 ? 'Off' : `${factor}×`,
}));

/**
 * The engine oversamples the saturator alone, and skips it while the stage is off or mixed out. Automation can
 * turn the stage on against the stored values, so the factor stays choosable.
 */
function oversamplingNoEffectReason({ satEnabled, satMix }: CrustPatch): string | null {
    if (!satEnabled) {
        return 'No effect while Saturation is off.';
    }
    return satMix > 0 ? null : 'No effect while Mix is 0%.';
}

const SaturationHead = ({ patch, setParam }: Omit<SaturationProps, 'gestures'>): ReactElement => (
    <div className="grid grid-cols-[96px_minmax(0,1fr)] items-center gap-2.5">
        <Button
            type="button"
            size="panel"
            className="w-24 px-0"
            aria-pressed={patch.satEnabled}
            onClick={() => setParam(CRUST_PARAM_IDS.satEnabled, !patch.satEnabled)}
        >
            Saturation
        </Button>
        <CrustPickOne
            name="Saturation type"
            options={TYPE_OPTIONS}
            chosen={patch.satAlgorithm}
            onChoose={(value) => setParam(CRUST_PARAM_IDS.satAlgorithm, value)}
            deadReason={patch.satEnabled ? null : SATURATION_OFF}
        />
    </div>
);

const Oversampling = ({ patch, setParam }: Omit<SaturationProps, 'gestures'>): ReactElement => (
    <div className="ml-2 flex min-w-0 flex-col @[364px]:ml-7">
        <div className="flex h-14 items-center">
            <CrustPickOne
                name="Oversampling"
                options={OVERSAMPLING_OPTIONS}
                chosen={patch.oversampling}
                onChoose={(value) => setParam(CRUST_PARAM_IDS.oversampling, value)}
                noEffectReason={oversamplingNoEffectReason(patch)}
            />
        </div>
        {/* The group carries this name itself, so the printed copy is hidden from a screen reader. */}
        <span aria-hidden="true" className="mt-[7px] text-center text-[11px] leading-[13px] text-text-tertiary">
            Oversampling
        </span>
    </div>
);

const SaturationControls = ({ patch, setParam, gestures }: SaturationProps): ReactElement => (
    <div className="row-start-3 grid grid-cols-[56px_72px_minmax(0,1fr)] @[364px]:grid-cols-[56px_100px_minmax(0,208px)]">
        <div className="justify-self-center">
            <CrustKnob
                param={CRUST_PARAM_IDS.satDrive}
                name="Drive"
                value={patch.satDrive}
                valueText={`${patch.satDrive.toFixed(1)} dB`}
                spokenText={`${Number(patch.satDrive.toFixed(2))} dB`}
                min={0}
                max={18}
                step={0.1}
                defaultValue={0}
                deadReason={patch.satEnabled ? null : SATURATION_OFF}
                setParam={setParam}
                gestures={gestures}
            />
        </div>
        <div className="justify-self-center">
            <CrustKnob
                param={CRUST_PARAM_IDS.satMix}
                name="Mix"
                value={patch.satMix}
                valueText={`${Math.round(patch.satMix)}%`}
                spokenText={`${Number(patch.satMix.toFixed(1))}%`}
                min={0}
                max={100}
                step={1}
                defaultValue={0}
                deadReason={patch.satEnabled ? null : SATURATION_OFF}
                setParam={setParam}
                gestures={gestures}
            />
        </div>
        <Oversampling patch={patch} setParam={setParam} />
    </div>
);

/** The stage ahead of the limiter: its type, how hard it is driven, how much of it, and how finely it runs. */
export const CrustSaturationSection = ({ patch, setParam, gestures }: SaturationProps): ReactElement => (
    <div
        role="group"
        aria-label="Saturation"
        className="grid min-w-0 grid-rows-[28px_25px_91px] [--part-color:var(--color-part-coral)]"
    >
        <SaturationHead patch={patch} setParam={setParam} />
        <SaturationControls patch={patch} setParam={setParam} gestures={gestures} />
    </div>
);
