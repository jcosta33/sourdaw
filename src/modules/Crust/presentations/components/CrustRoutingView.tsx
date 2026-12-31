import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { keepFocusInDeviceWindow } from '#/utils/UI/keepFocusInDeviceWindow';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import {
    type CrustDither,
    type CrustPatch,
    effectiveCrustOutputBitDepth,
    impliedCrustDitherBitDepth,
} from '../../models/CrustPatch';
import { STYLE_TO_ALGORITHM } from '../../useCases/crustParamBridge/helpers';
import { styleFromAlgorithm } from '../../useCases/crustParamBridge/styleFromAlgorithm';
import { crustReleaseCurve } from '../helpers/crustReleaseCurve';

import { CrustBandsDisplay } from './CrustBandsDisplay';
import { CrustCurveRows } from './CrustCurveRows';

type Setter = <TKey extends keyof CrustPatch>(key: TKey, value: CrustPatch[TKey]) => void;

type ViewProps = { patch: CrustPatch; setParam: Setter };

const STYLE_OPTIONS = [
    { value: 'transparent', label: 'Transparent' },
    { value: 'punchy', label: 'Punchy' },
    { value: 'loud', label: 'Loud' },
] as const;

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

    // The label and its keys are one box, so a narrow row wraps them together.
    return (
        <div className="flex items-center gap-2.5">
            <span className={HEADING_CLASS_NAME}>Bit depth</span>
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
        </div>
    );
};

/** A heading row over what it names, with the same space under the heading in both columns. */
const SECTION_CLASS_NAME = 'flex flex-col gap-2 @[720px]:gap-3';

const COLUMN_CLASS_NAME = 'flex min-w-0 flex-col gap-3.5';

const StyleSection = ({ patch, setParam }: ViewProps): ReactElement => {
    const rows = STYLE_OPTIONS.map((option) => ({
        value: option.value,
        label: option.label,
        gainsDb: crustReleaseCurve({
            algorithm: STYLE_TO_ALGORITHM[option.value],
            lookahead: patch.lookahead,
            attack: patch.attack,
            attackAuto: patch.attackAuto,
            release: patch.release,
            releaseAuto: patch.releaseAuto,
            truePeak: patch.truePeak,
        }),
    }));

    return (
        <div className={SECTION_CLASS_NAME}>
            <h2 className={HEADING_CLASS_NAME}>Style</h2>
            {/* The engine runs the algorithm, so the lit row follows it rather than the style field. */}
            <CrustCurveRows
                name="Limiter style"
                rows={rows}
                chosen={styleFromAlgorithm(patch.algorithm)}
                rowHeight="list"
                onChoose={(value) => setParam(CRUST_PARAM_IDS.style, value)}
            />
        </div>
    );
};

const BandsSection = ({ patch, setParam }: ViewProps): ReactElement => (
    <div className={cn(SECTION_CLASS_NAME, 'grow')}>
        <div className="flex items-center justify-between gap-2">
            <h2 className={HEADING_CLASS_NAME}>Bands</h2>
            <RoutingPickOne
                name="Bands"
                options={BAND_OPTIONS}
                chosen={patch.multiBand}
                onChoose={(value) => setParam(CRUST_PARAM_IDS.multiBand, value)}
            />
        </div>
        <div className="relative min-h-28 flex-1 @[720px]:min-h-18">
            <div className="absolute inset-0">
                <CrustBandsDisplay
                    multiBand={patch.multiBand}
                    crossover1={patch.crossover1}
                    crossover2={patch.crossover2}
                />
            </div>
        </div>
    </div>
);

const StereoSection = ({ patch, setParam }: ViewProps): ReactElement => (
    <div className="flex items-center justify-between gap-2">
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
    <div className="flex flex-wrap items-center gap-2.5">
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

/** What the limiter does to the signal's shape on its way through: style, stereo, bands and dither. */
export const CrustRoutingView = ({ patch, setParam }: ViewProps): ReactElement => (
    // On the right, the gutter the scroll region reserves counts toward the margin, whatever its width.
    <div className="grid grow grid-cols-1 grid-rows-[auto_1fr] gap-y-3.5 pt-1.5 pr-[max(0px,calc(100%+1.5rem-100cqw))] pb-2 pl-2 @[720px]:grid-cols-[280px_38px_minmax(0,1fr)] @[720px]:grid-rows-[1fr]">
        <div className={COLUMN_CLASS_NAME}>
            <StyleSection patch={patch} setParam={setParam} />
            <StereoSection patch={patch} setParam={setParam} />
        </div>
        <div
            aria-hidden="true"
            className="hidden border-l border-shadow-edge shadow-[1px_0_0_var(--color-edge-sheet)] @[720px]:block @[720px]:justify-self-center"
        />
        <div className={COLUMN_CLASS_NAME}>
            <BandsSection patch={patch} setParam={setParam} />
            <DitherSection patch={patch} setParam={setParam} />
        </div>
    </div>
);
