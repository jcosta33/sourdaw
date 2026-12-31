import { type ReactElement, type ReactNode } from 'react';

import { type CrustPatch } from '../../models/CrustPatch';

import { CrustAlgorithmList } from './CrustAlgorithmList';
import { CrustDetectorSection } from './CrustDetectorSection';
import { type CrustKnobGestures, type CrustSetParam } from './CrustKnob';
import { CrustSaturationCurve } from './CrustSaturationCurve';
import { CrustSaturationSection } from './CrustSaturationSection';
import { CrustTimingSection } from './CrustTimingSection';

type LimiterViewProps = {
    sampleRate?: number;
    patch: CrustPatch;
    setParam: CrustSetParam;
    gestures: CrustKnobGestures;
};

/**
 * The detector, the saturator and its curve under the level readings. They stand in the drawn columns where
 * the right side is wide enough for them, and wrap onto further lines where it is not.
 */
const LowerRight = ({ patch, setParam, gestures }: LimiterViewProps): ReactElement => (
    <div className="@container min-w-0 @[720px]:col-start-3 @[720px]:row-span-3 @[720px]:row-start-5">
        <div className="flex flex-wrap items-start gap-x-4 gap-y-3.5 @[830px]:grid @[830px]:grid-cols-[288px_38px_minmax(0,364px)_16px_144px] @[830px]:gap-0">
            <CrustDetectorSection patch={patch} setParam={setParam} gestures={gestures} />
            <div
                aria-hidden="true"
                className="hidden border-l border-shadow-edge shadow-[1px_0_0_var(--color-edge-sheet)] @[830px]:block @[830px]:self-stretch @[830px]:justify-self-center"
            />
            <div className="@container w-[364px] max-w-full min-w-0 @[830px]:w-auto">
                <CrustSaturationSection patch={patch} setParam={setParam} gestures={gestures} />
            </div>
            <div className="@[830px]:col-start-5">
                <CrustSaturationCurve
                    satEnabled={patch.satEnabled}
                    satAlgorithm={patch.satAlgorithm}
                    satDrive={patch.satDrive}
                    satMix={patch.satMix}
                />
            </div>
        </div>
    </div>
);

/**
 * The limiter's controls on the panel's sheet: the algorithm and its timing on the left, the detector and
 * the saturator under the level readings on the right. The readings arrive as children.
 */
export const CrustLimiterView = ({
    patch,
    setParam,
    gestures,
    sampleRate,
    children,
}: LimiterViewProps & { children: ReactNode }): ReactElement => (
    // On the right, the gutter the scroll region reserves counts toward the margin, whatever its width.
    <div className="grid grid-cols-1 gap-y-3.5 pt-1.5 pr-[max(0px,calc(100%+1.5rem-100cqw))] pl-2 @[720px]:grid-cols-[280px_38px_minmax(0,1fr)] @[720px]:grid-rows-[28px_12px_minmax(380px,auto)_18px_28px_25px_minmax(91px,auto)] @[720px]:gap-y-0">
        <div
            aria-hidden="true"
            className="hidden border-l border-shadow-edge shadow-[1px_0_0_var(--color-edge-sheet)] @[720px]:col-start-2 @[720px]:row-span-full @[720px]:block @[720px]:justify-self-center"
        />
        <CrustAlgorithmList patch={patch} setParam={setParam} />
        <CrustTimingSection patch={patch} setParam={setParam} gestures={gestures} sampleRate={sampleRate} />
        {/* A container of its own, so that the readings lay themselves out to this column and not the panel. */}
        <div className="@container flex min-w-0 flex-col gap-3 @[720px]:col-start-3 @[720px]:row-span-3 @[720px]:row-start-1">
            {children}
        </div>
        <LowerRight patch={patch} setParam={setParam} gestures={gestures} />
    </div>
);
