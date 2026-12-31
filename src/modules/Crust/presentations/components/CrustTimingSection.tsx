import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';
import { getCrustPatchEffectiveAttackMs } from '../../models/getCrustEffectiveAttackMs';
import { CRUST_HEADING_CLASS_NAME } from '../helpers/crustHeadingClassName';

import { CrustKnob, type CrustKnobGestures, type CrustSetParam } from './CrustKnob';

type TimingProps = { sampleRate?: number; patch: CrustPatch; setParam: CrustSetParam; gestures: CrustKnobGestures };

const SET_BY_ALGORITHM = 'Set by the algorithm. Turn Auto off to use it';

const COLUMNS_CLASS_NAME = 'grid grid-cols-[66px_138px_76px]';

const PRINTED_DECIMALS = 1;
const SPOKEN_DECIMALS = 2;

const millisecondsText = (value: number, decimals: number): string => `${Number(value.toFixed(decimals))} ms`;

const attackText = (patch: CrustPatch, decimals: number, sampleRate?: number): string => {
    if (patch.attackAuto) {
        return 'Auto';
    }

    const requested = millisecondsText(patch.attack, decimals);
    const effective = getCrustPatchEffectiveAttackMs(patch, sampleRate);
    if (effective === undefined || millisecondsText(effective, decimals) === requested) {
        return requested;
    }

    return `${requested} · Effective ${millisecondsText(effective, decimals)}`;
};

const releaseText = ({ release, releaseAuto }: CrustPatch, decimals: number): string => {
    if (releaseAuto) {
        return 'Auto';
    }
    if (release === 0) {
        return 'Auto (0 ms)';
    }
    return millisecondsText(release, decimals);
};

const AutoKey = ({ name, isOn, onToggle }: { name: string; isOn: boolean; onToggle: () => void }): ReactElement => (
    <Button
        type="button"
        size="panel"
        className="w-[76px] justify-self-center"
        aria-label={name}
        aria-pressed={isOn}
        onClick={onToggle}
    >
        Auto
    </Button>
);

const TimingHead = ({ patch, setParam }: Omit<TimingProps, 'gestures'>): ReactElement => (
    <div className={`${COLUMNS_CLASS_NAME} items-center @[720px]:col-start-1 @[720px]:row-start-5`}>
        <h2 className={CRUST_HEADING_CLASS_NAME}>Timing</h2>
        <AutoKey
            name="Attack auto"
            isOn={patch.attackAuto}
            onToggle={() => setParam(CRUST_PARAM_IDS.attackAuto, !patch.attackAuto)}
        />
        <AutoKey
            name="Release auto"
            isOn={patch.releaseAuto}
            onToggle={() => setParam(CRUST_PARAM_IDS.releaseAuto, !patch.releaseAuto)}
        />
    </div>
);

const TimingKnobs = ({ patch, setParam, gestures, sampleRate }: TimingProps): ReactElement => (
    <div className={`${COLUMNS_CLASS_NAME} @[720px]:col-start-1 @[720px]:row-start-7`}>
        <div className="justify-self-start">
            <CrustKnob
                param={CRUST_PARAM_IDS.lookahead}
                name="Lookahead"
                value={patch.lookahead}
                valueText={millisecondsText(patch.lookahead, PRINTED_DECIMALS)}
                spokenText={millisecondsText(patch.lookahead, SPOKEN_DECIMALS)}
                min={0}
                max={10}
                step={0.1}
                defaultValue={2}
                setParam={setParam}
                gestures={gestures}
            />
        </div>
        <div className="justify-self-center">
            <CrustKnob
                param={CRUST_PARAM_IDS.attack}
                name="Attack"
                value={patch.attack}
                valueText={attackText(patch, PRINTED_DECIMALS, sampleRate)}
                spokenText={attackText(patch, SPOKEN_DECIMALS, sampleRate)}
                min={0}
                max={100}
                step={0.5}
                defaultValue={0}
                deadReason={patch.attackAuto ? SET_BY_ALGORITHM : null}
                setParam={setParam}
                gestures={gestures}
            />
        </div>
        <div className="justify-self-center">
            <CrustKnob
                param={CRUST_PARAM_IDS.release}
                name="Release"
                value={patch.release}
                valueText={releaseText(patch, PRINTED_DECIMALS)}
                spokenText={releaseText(patch, SPOKEN_DECIMALS)}
                min={0}
                max={1000}
                step={5}
                defaultValue={0}
                deadReason={patch.releaseAuto ? SET_BY_ALGORITHM : null}
                setParam={setParam}
                gestures={gestures}
            />
        </div>
    </div>
);

/** How far ahead the limiter looks, and how fast it catches and lets go. */
export const CrustTimingSection = ({ patch, setParam, gestures, sampleRate }: TimingProps): ReactElement => (
    <div className="flex flex-col gap-2 [--part-color:var(--color-part-lavender)] @[720px]:contents">
        <TimingHead patch={patch} setParam={setParam} />
        <TimingKnobs patch={patch} setParam={setParam} gestures={gestures} sampleRate={sampleRate} />
    </div>
);
