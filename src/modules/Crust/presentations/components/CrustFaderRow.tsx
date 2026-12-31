import { type CSSProperties, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';
import { formatSignedDb } from '../helpers/crustReadouts';
import { wallPlace, wallSpan } from '../helpers/crustWallScale';

import { CrustCeilingField, type CrustCeilingEntry } from './CrustCeilingField';
import { CrustFader } from './CrustFader';
import { type CrustKnobGestures, type CrustSetParam } from './CrustKnob';

/** Half the shared fader's 28px thumb box, so that a cap's centre lies on its level. */
const HALF_THUMB = 14;

// Where the row is as wide as the wall needs, each part is placed on the wall's own ruler: a pixel of a cap's
// travel is a pixel of level.
const RULER_STYLE: CSSProperties & Record<`--crust-${string}`, string> = {
    '--crust-push-left': wallPlace(-30, -HALF_THUMB),
    '--crust-push-width': wallSpan(-30, -12, 2 * HALF_THUMB),
    '--crust-ceiling-end': wallPlace(-6, -18),
    '--crust-ceiling-left': wallPlace(-6, -HALF_THUMB),
    '--crust-ceiling-width': wallSpan(-6, 0, 2 * HALF_THUMB),
    '--crust-peak-left': wallPlace(0, 30),
};

/** Push and Ceiling over the wall, the True peak key and the key that clears the readings. */
export const CrustFaderRow = ({
    patch,
    setParam,
    gestures,
    ceilingEntry,
    onResetPeak,
}: {
    patch: CrustPatch;
    setParam: CrustSetParam;
    gestures: CrustKnobGestures;
    ceilingEntry: CrustCeilingEntry;
    onResetPeak: () => void;
}): ReactElement => {
    const pushText = `${formatSignedDb(patch.gain)} dB`;

    return (
        <div
            style={RULER_STYLE}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-[14px] font-medium @[780px]:relative @[780px]:block @[780px]:h-7"
        >
            {/* Each figure and its fader wrap as one; on the ruler the two are placed apart. */}
            <div className="flex flex-1 items-center gap-x-3 @[780px]:contents">
                <div className="flex w-14 flex-col whitespace-nowrap tabular-nums @[780px]:absolute @[780px]:top-0 @[780px]:left-0">
                    <span className="text-muted-foreground">Push</span>
                    <span className="text-foreground">{pushText}</span>
                </div>
                <CrustFader
                    param="gain"
                    name="Push, input gain"
                    value={patch.gain}
                    valueText={pushText}
                    min={0}
                    max={18}
                    setParam={setParam}
                    gestures={gestures}
                    className="min-w-40 flex-1 @[780px]:absolute @[780px]:top-0 @[780px]:left-(--crust-push-left) @[780px]:w-(--crust-push-width) @[780px]:min-w-0"
                />
            </div>
            <div className="flex items-center gap-x-3 @[780px]:contents">
                <div className="@[780px]:absolute @[780px]:top-0 @[780px]:right-[calc(100%-var(--crust-ceiling-end))]">
                    <CrustCeilingField ceiling={patch.ceiling} entry={ceilingEntry} />
                </div>
                <CrustFader
                    param="ceiling"
                    name="Ceiling, output level"
                    value={patch.ceiling}
                    valueText={`${formatSignedDb(patch.ceiling)} dBTP`}
                    min={-6}
                    max={0}
                    setParam={setParam}
                    gestures={gestures}
                    className="w-32 @[780px]:absolute @[780px]:top-0 @[780px]:left-(--crust-ceiling-left) @[780px]:w-(--crust-ceiling-width)"
                />
            </div>
            <Button
                type="button"
                size="panel"
                aria-pressed={patch.truePeak}
                className="@[780px]:absolute @[780px]:top-0 @[780px]:left-(--crust-peak-left) @[780px]:w-23"
                onClick={() => setParam(CRUST_PARAM_IDS.truePeak, !patch.truePeak)}
            >
                True peak
            </Button>
            <Button
                type="button"
                size="panel"
                className="ml-auto @[780px]:absolute @[780px]:top-0 @[780px]:right-0"
                onClick={onResetPeak}
            >
                Reset peak
            </Button>
        </div>
    );
};
