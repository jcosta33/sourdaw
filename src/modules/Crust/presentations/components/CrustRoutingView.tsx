import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { keepFocusInDeviceWindow } from '#/utils/UI/keepFocusInDeviceWindow';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import {
    type CrustAlgorithm,
    type CrustDither,
    type CrustPatch,
    effectiveCrustOutputBitDepth,
    impliedCrustDitherBitDepth,
} from '../../models/CrustPatch';
import { algorithmFromStyle } from '../../useCases/crustParamBridge/algorithmFromStyle';
import { crustReleaseCurve } from '../helpers/crustReleaseCurve';

import { CrustBandsDisplay } from './CrustBandsDisplay';
import { CrustCurveRows } from './CrustCurveRows';

type Setter = <TKey extends keyof CrustPatch>(key: TKey, value: CrustPatch[TKey]) => void;

type ViewProps = { patch: CrustPatch; setParam: Setter };

const STYLE_OPTIONS = [
    { value: 'transparent', label: 'Transparent', description: 'Preserves dynamics' },
    { value: 'punchy', label: 'Punchy', description: 'Snap for rhythmic mixes' },
    { value: 'loud', label: 'Loud', description: 'Maximum loudness' },
] as const;

/** The algorithm a style runs. Every style option is a known style, so a missing mapping is a broken table. */
const algorithmOfStyle = (style: string): CrustAlgorithm => {
    const algorithm = algorithmFromStyle(style);
    if (algorithm === null) {
        throw new Error(`No limiter algorithm for style ${style}`);
    }

    return algorithm;
};

const BAND_OPTIONS = [
    { value: 'wideband', label: 'Wideband' },
    { value: '3band', label: '3 bands' },
    { value: '5band', label: '5 bands' },
] as const;

const STEREO_OPTIONS = [
    { value: 'stereo', label: 'Stereo' },
    { value: 'ms', label: 'Mid/Side' },
] as const;

const DITHER_OPTIONS: readonly { id: CrustDither; label: string }[] = [
    { id: 'off', label: 'Off' },
    { id: 'tpdf16', label: 'TPDF 16-bit' },
    { id: 'tpdf24', label: 'TPDF 24-bit' },
    { id: 'powr1', label: 'POW-R 1' },
    { id: 'powr2', label: 'POW-R 2' },
    { id: 'powr3', label: 'POW-R 3' },
];

const BIT_DEPTHS = [16, 24, 32] as const;

const HEADING_CLASS_NAME = 'text-xs leading-7 font-medium whitespace-nowrap text-text-tertiary';

const isCrustDither = (value: string): value is CrustDither => DITHER_OPTIONS.some((option) => option.id === value);

const RoutingPickOne = <Value extends string>({
    name,
    options,
    chosen,
    onChoose,
}: {
    name: string;
    options: readonly { value: Value; label: string }[];
    chosen: Value;
    onChoose: (value: Value) => void;
}): ReactElement => (
    <DawKeySlot size="panel" role="group" aria-label={name}>
        {options.map((option) => (
            <Button
                key={option.value}
                type="button"
                variant="segment"
                size="panel-segment"
                aria-pressed={chosen === option.value}
                onClick={() => onChoose(option.value)}
            >
                {option.label}
            </Button>
        ))}
    </DawKeySlot>
);

/** The output bit depth. A dither type that fixes it leaves the keys focusable and says why. */
const BitDepthKeys = ({ patch, setParam }: ViewProps): ReactElement => {
    const impliedBitDepth = impliedCrustDitherBitDepth(patch.dither);
    const effectiveBitDepth = effectiveCrustOutputBitDepth(patch.dither, patch.outputBitDepth);
    const isFixed = impliedBitDepth !== null;
    const ditherLabel = DITHER_OPTIONS.find((option) => option.id === patch.dither)?.label ?? patch.dither;
    const reason = isFixed ? `Fixed at ${impliedBitDepth}-bit by ${ditherLabel}.` : null;

    return (
        <div ref={keepFocusInDeviceWindow} className="flex w-36 *:flex-1">
            <DeviceControlReason reason={reason}>
                {(reasonId) => (
                    <DawKeySlot size="panel" role="group" aria-label="Output bit depth">
                        {BIT_DEPTHS.map((depth) => (
                            <Button
                                key={depth}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                                aria-label={`${depth}-bit`}
                                aria-pressed={effectiveBitDepth === depth}
                                aria-disabled={isFixed || undefined}
                                aria-describedby={reasonId}
                                onClick={() => {
                                    if (!isFixed) {
                                        setParam(CRUST_PARAM_IDS.outputBitDepth, depth);
                                    }
                                }}
                            >
                                {depth}
                            </Button>
                        ))}
                    </DawKeySlot>
                )}
            </DeviceControlReason>
        </div>
    );
};

// A section is a box of its own where the panel is narrow. Where it is wide the box goes, so that each part
// takes its own place in the panel's grid.
const SECTION_CLASS_NAME = 'flex flex-col gap-2 @[720px]:contents';

const StyleSection = ({ patch, setParam }: ViewProps): ReactElement => {
    const rows = STYLE_OPTIONS.map((option) => {
        const algorithm = algorithmOfStyle(option.value);

        return {
            value: option.value,
            label: option.label,
            description: option.description,
            algorithm,
            gainsDb: crustReleaseCurve({
                algorithm,
                lookahead: patch.lookahead,
                attack: patch.attack,
                attackAuto: patch.attackAuto,
                release: patch.release,
                releaseAuto: patch.releaseAuto,
                truePeak: patch.truePeak,
            }),
        };
    });

    // The engine runs the algorithm, so the row that is lit is the one whose algorithm the patch runs.
    const chosen = rows.find((row) => row.algorithm === patch.algorithm)?.value ?? null;

    return (
        <div className={SECTION_CLASS_NAME}>
            <h2 className={cn(HEADING_CLASS_NAME, '@[720px]:col-start-1 @[720px]:row-start-1')}>Style</h2>
            <div className="@[720px]:col-start-1 @[720px]:row-start-3 @[720px]:self-start">
                <CrustCurveRows
                    name="Limiter style"
                    rows={rows}
                    chosen={chosen}
                    onChoose={(value) => setParam(CRUST_PARAM_IDS.style, value)}
                />
            </div>
        </div>
    );
};

const BandsSection = ({ patch, setParam }: ViewProps): ReactElement => (
    <div className={SECTION_CLASS_NAME}>
        <div className="flex items-center justify-between gap-2 @[720px]:col-start-3 @[720px]:row-start-1">
            <h2 className={HEADING_CLASS_NAME}>Bands</h2>
            <RoutingPickOne
                name="Bands"
                options={BAND_OPTIONS}
                chosen={patch.multiBand}
                onChoose={(value) => setParam(CRUST_PARAM_IDS.multiBand, value)}
            />
        </div>
        <div className="h-44 @[720px]:col-start-3 @[720px]:row-start-3 @[720px]:h-auto">
            <CrustBandsDisplay
                multiBand={patch.multiBand}
                crossover1={patch.crossover1}
                crossover2={patch.crossover2}
            />
        </div>
    </div>
);

const StereoSection = ({ patch, setParam }: ViewProps): ReactElement => (
    <div className="flex items-center justify-between gap-2 @[720px]:col-start-1 @[720px]:row-start-5">
        <h2 className={HEADING_CLASS_NAME}>Stereo</h2>
        <RoutingPickOne
            name="Stereo mode"
            options={STEREO_OPTIONS}
            chosen={patch.stereoMode}
            onChoose={(value) => setParam(CRUST_PARAM_IDS.stereoMode, value)}
        />
    </div>
);

const DitherSection = ({ patch, setParam }: ViewProps): ReactElement => (
    <div className="flex flex-wrap items-center gap-2.5 @[720px]:col-start-3 @[720px]:row-start-5">
        <h2 className={HEADING_CLASS_NAME}>Dither</h2>
        <DawCompactSelect
            size="panel"
            className="min-w-32"
            aria-label="Dither mode"
            value={patch.dither}
            onChange={(event) => {
                if (isCrustDither(event.target.value)) {
                    setParam(CRUST_PARAM_IDS.dither, event.target.value);
                }
            }}
        >
            {DITHER_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                    {option.label}
                </option>
            ))}
        </DawCompactSelect>
        {patch.dither === 'off' ? null : <BitDepthKeys patch={patch} setParam={setParam} />}
    </div>
);

/** What the limiter does to the signal's shape on its way through: style, bands, stereo and dither. */
export const CrustRoutingView = ({ patch, setParam }: ViewProps): ReactElement => (
    // On the right, the gutter the scroll region reserves counts toward the margin, whatever its width.
    <div className="grid grid-cols-1 gap-y-3.5 pt-1.5 pr-[max(0px,calc(100%+1.5rem-100cqw))] pl-2 @[720px]:grid-cols-[280px_38px_minmax(0,1fr)] @[720px]:grid-rows-[28px_12px_380px_18px_28px_25px_91px] @[720px]:gap-y-0">
        <div
            aria-hidden="true"
            className="hidden border-l border-shadow-edge shadow-[1px_0_0_var(--color-edge-sheet)] @[720px]:col-start-2 @[720px]:row-span-full @[720px]:block @[720px]:justify-self-center"
        />
        <StyleSection patch={patch} setParam={setParam} />
        <BandsSection patch={patch} setParam={setParam} />
        <StereoSection patch={patch} setParam={setParam} />
        <DitherSection patch={patch} setParam={setParam} />
    </div>
);
