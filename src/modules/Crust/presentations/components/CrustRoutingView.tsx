import { type ReactElement, useDeferredValue } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { Button } from '#/components/ui/button';
import { keepFocusInDeviceWindow } from '#/utils/UI/keepFocusInDeviceWindow';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import {
    type CrustDither,
    type CrustPatch,
    effectiveCrustOutputBitDepth,
    impliedCrustDitherBitDepth,
} from '../../models/CrustPatch';
import { styleFromAlgorithm } from '../../models/CrustStyle';
import { crustCrossoverFrequencies } from '../helpers/crustCrossoverFrequencies';
import { CRUST_BIT_DEPTHS } from '../helpers/crustDitherFade';
import { type CrustHit } from '../helpers/crustHitRun';
import { crustStyleRuns, type CrustStyleRuns } from '../helpers/crustStyleRuns';

import { CrustDitherScreen } from './CrustDitherScreen';
import { CrustFieldScreen } from './CrustFieldScreen';
import { CrustLandScreen } from './CrustLandScreen';
import { CrustStyleScreen } from './CrustStyleScreen';

type Setter = <TKey extends keyof CrustPatch>(key: TKey, value: CrustPatch[TKey]) => void;

type ViewProps = { patch: CrustPatch; setParam: Setter };

type RoutingViewProps = ViewProps & {
    /** The rate the engine runs at, which every picture is computed at. */
    sampleRate: number;
    /** The hit the pictures follow. It is no setting of the device. */
    hit: CrustHit;
    onMoveHit: (hit: CrustHit) => void;
};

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

const NOISE_SHAPED_TITLE = 'The same noise as TPDF at the chosen bit depth';

const DITHER_OPTIONS: readonly { value: CrustDither; label: string; title?: string }[] = [
    { value: 'off', label: 'Off' },
    { value: 'tpdf16', label: 'TPDF 16-bit' },
    { value: 'tpdf24', label: 'TPDF 24-bit' },
    { value: 'powr1', label: 'POW-R 1', title: NOISE_SHAPED_TITLE },
    { value: 'powr2', label: 'POW-R 2', title: NOISE_SHAPED_TITLE },
    { value: 'powr3', label: 'POW-R 3', title: NOISE_SHAPED_TITLE },
];

const HEADING_CLASS_NAME = 'text-xs leading-7 font-medium whitespace-nowrap text-text-tertiary';

/** A row of keys over the screen it changes. */
const COLUMN_CLASS_NAME = 'flex min-w-0 flex-col gap-2.5';

const DIVIDER_CLASS_NAME =
    'hidden justify-self-center border-l border-shadow-edge shadow-[1px_0_0_var(--color-edge-sheet)]';

const RoutingPickOne = <Value extends string>({
    name,
    options,
    chosen,
    onChoose,
    columns,
}: {
    name: string;
    options: readonly { value: Value; label: string; title?: string }[];
    chosen: Value | null;
    onChoose: (value: Value) => void;
    /** Equal columns. Without them each key keeps its own width, with narrow sides, and grows. */
    columns?: { most: number; minWidth: number };
}): ReactElement => {
    const keys = options.map((option) => (
        <Button
            key={option.value}
            type="button"
            variant="segment"
            size="panel-segment"
            aria-pressed={chosen === option.value}
            title={option.title}
            onClick={() => onChoose(option.value)}
        >
            {option.label}
        </Button>
    ));

    if (columns === undefined) {
        return (
            <DawKeySlot size="panel" role="group" aria-label={name} narrowKeys>
                {keys}
            </DawKeySlot>
        );
    }
    return (
        <DawKeySlot size="panel" role="group" aria-label={name} columns={columns}>
            {keys}
        </DawKeySlot>
    );
};

function bitDepthReason(dither: CrustDither): string | null {
    if (dither === 'off') {
        return 'Choose a dither first.';
    }
    const fixed = impliedCrustDitherBitDepth(dither);
    if (fixed === null) {
        return null;
    }
    const ditherLabel = DITHER_OPTIONS.find((option) => option.value === dither)?.label ?? dither;

    return `Fixed at ${fixed}-bit by ${ditherLabel}.`;
}

/** The output bit depth. Where it cannot be chosen the keys stay focusable and say why. */
const BitDepthKeys = ({ patch, setParam }: ViewProps): ReactElement => {
    const effectiveBitDepth = effectiveCrustOutputBitDepth(patch.dither, patch.outputBitDepth);
    const reason = bitDepthReason(patch.dither);
    const isLocked = reason !== null;

    // The label and its keys are one box, so a narrow row wraps them together.
    return (
        <div className="flex items-center gap-2.5">
            <span className={HEADING_CLASS_NAME}>Bit depth</span>
            <div className="flex w-[132px] *:flex-1">
                <DeviceControlReason reason={reason}>
                    {(reasonId) => (
                        <DawKeySlot
                            size="panel"
                            role="group"
                            aria-label="Output bit depth"
                            columns={{ most: 3, minWidth: 32 }}
                        >
                            {CRUST_BIT_DEPTHS.map((depth) => (
                                <Button
                                    key={depth}
                                    type="button"
                                    variant="segment"
                                    size="panel-segment"
                                    className="aria-disabled:cursor-not-allowed aria-disabled:opacity-45"
                                    aria-label={`${depth}-bit`}
                                    aria-pressed={effectiveBitDepth === depth}
                                    aria-disabled={isLocked || undefined}
                                    aria-describedby={reasonId}
                                    onClick={() => {
                                        if (!isLocked) {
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

type HitSectionProps = ViewProps & {
    hit: CrustHit;
    onMoveHit: (hit: CrustHit) => void;
    runs: CrustStyleRuns;
};

/** The band keys over the large screen they split. */
const BandsSection = ({
    patch,
    setParam,
    hit,
    onMoveHit,
    runs,
    sampleRate,
}: HitSectionProps & { sampleRate: number }): ReactElement => (
    <div className="flex grow flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-x-4">
            <div className="flex w-[366px] max-w-full items-center gap-4">
                <h2 className={HEADING_CLASS_NAME}>Bands</h2>
                <div className="min-w-0 flex-1">
                    <RoutingPickOne
                        name="Bands"
                        options={BAND_OPTIONS}
                        chosen={patch.multiBand}
                        onChoose={(value) => setParam(CRUST_PARAM_IDS.multiBand, value)}
                        columns={{ most: 3, minWidth: 78 }}
                    />
                </div>
            </div>
            <div className="flex items-center gap-1.5">
                <p className="text-[11px] leading-7 text-text-tertiary">After one 100 ms hit, 6 dB over the ceiling</p>
                {patch.satEnabled ? (
                    <div ref={keepFocusInDeviceWindow} className="contents">
                        <DawInfoTip about="these pictures">These pictures leave Saturation out.</DawInfoTip>
                    </div>
                ) : null}
            </div>
        </div>
        <CrustLandScreen
            run={runs.chosen.run}
            multiBand={patch.multiBand}
            splitsHz={crustCrossoverFrequencies(patch, sampleRate)}
            hitHz={hit.frequencyHz}
            onMoveHit={(frequencyHz) => onMoveHit({ ...hit, frequencyHz })}
        />
    </div>
);

const StyleSection = ({ patch, setParam, runs }: HitSectionProps): ReactElement => (
    <div className={COLUMN_CLASS_NAME}>
        <div className="flex items-center gap-4">
            <h2 className={HEADING_CLASS_NAME}>Style</h2>
            <div className="min-w-0 flex-1">
                {/* The engine runs the algorithm, so the lit key follows it rather than the style field. */}
                <RoutingPickOne
                    name="Limiter style"
                    options={STYLE_OPTIONS}
                    chosen={styleFromAlgorithm(patch.algorithm)}
                    onChoose={(value) => setParam(CRUST_PARAM_IDS.style, value)}
                    columns={{ most: 3, minWidth: 72 }}
                />
            </div>
        </div>
        <CrustStyleScreen styles={runs} />
    </div>
);

const StereoSection = ({ patch, setParam, hit, onMoveHit, runs }: HitSectionProps): ReactElement => (
    <div className={COLUMN_CLASS_NAME}>
        <div className="flex items-center gap-4">
            <h2 className={HEADING_CLASS_NAME}>Stereo</h2>
            <div className="min-w-0 flex-1">
                <RoutingPickOne
                    name="Stereo mode"
                    options={STEREO_OPTIONS}
                    chosen={patch.stereoMode}
                    onChoose={(value) => setParam(CRUST_PARAM_IDS.stereoMode, value)}
                    columns={{ most: 2, minWidth: 72 }}
                />
            </div>
        </div>
        <CrustFieldScreen run={runs.chosen.run} pan={hit.pan} onMoveHit={(pan) => onMoveHit({ ...hit, pan })} />
    </div>
);

const DitherSection = ({ patch, setParam, sampleRate }: ViewProps & { sampleRate: number }): ReactElement => (
    <div className={`${COLUMN_CLASS_NAME} @[640px]:col-span-3 @[960px]:col-span-1`}>
        <div className="flex flex-wrap items-center justify-between gap-x-2.5">
            <h2 className={HEADING_CLASS_NAME}>Dither</h2>
            <BitDepthKeys patch={patch} setParam={setParam} />
        </div>
        <RoutingPickOne
            name="Dither mode"
            options={DITHER_OPTIONS}
            chosen={patch.dither}
            onChoose={(value) => setParam(CRUST_PARAM_IDS.dither, value)}
        />
        <CrustDitherScreen dither={patch.dither} outputBitDepth={patch.outputBitDepth} sampleRate={sampleRate} />
    </div>
);

/** What the limiter does to one hit on its way through: its bands, its style, its stereo field and its output. */
export const CrustRoutingView = ({ patch, setParam, sampleRate, hit, onMoveHit }: RoutingViewProps): ReactElement => {
    // A hit is followed again for each algorithm drawn, so a drag lets its handle run ahead of the pictures.
    const followed = useDeferredValue(hit);
    const runs = crustStyleRuns(patch, followed, sampleRate);
    const shared = { patch, setParam, hit, onMoveHit, runs };

    return (
        // On the right, the gutter the scroll region reserves counts toward the margin, whatever its width.
        <div className="flex grow flex-col gap-[18px] pt-1.5 pr-[max(0px,calc(100%+1.5rem-100cqw))] pb-2 pl-2">
            <BandsSection {...shared} sampleRate={sampleRate} />
            <div className="grid grid-cols-1 gap-y-[18px] @[640px]:grid-cols-[minmax(0,1fr)_38px_minmax(0,1fr)] @[960px]:grid-cols-[minmax(0,366fr)_38px_minmax(0,300fr)_38px_minmax(0,426fr)]">
                <StyleSection {...shared} />
                <div aria-hidden="true" className={`${DIVIDER_CLASS_NAME} @[640px]:block`} />
                <StereoSection {...shared} />
                <div aria-hidden="true" className={`${DIVIDER_CLASS_NAME} @[960px]:block`} />
                <DitherSection patch={patch} setParam={setParam} sampleRate={sampleRate} />
            </div>
        </div>
    );
};
