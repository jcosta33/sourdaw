import { type ReactElement, type ReactNode } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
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

type Setter = <TKey extends keyof CrustPatch>(key: TKey, value: CrustPatch[TKey]) => void;

type ViewProps = { patch: CrustPatch; setParam: Setter };

const STYLE_OPTIONS = [
    { value: 'transparent', label: 'Transparent', description: 'Preserves dynamics for any mix' },
    { value: 'punchy', label: 'Punchy', description: 'Snap & punch for rhythmic mixes' },
    { value: 'loud', label: 'Loud', description: 'Maximum loudness' },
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

const isCrustDither = (value: string): value is CrustDither => DITHER_OPTIONS.some((option) => option.id === value);

/** A printed name in its own column, above its control where the panel is narrow. */
const RoutingRow = ({ label, children }: { label: string; children: ReactNode }): ReactElement => (
    <div className="grid gap-1 @sm:grid-cols-[96px_minmax(0,1fr)] @sm:items-start @sm:gap-0">
        <span className="text-[11px] leading-[14px] text-text-tertiary @sm:leading-7">{label}</span>
        <div className="min-w-0">{children}</div>
    </div>
);

const RoutingPickOne = <Value extends string>({
    name,
    options,
    chosen,
    onChoose,
    minKeyWidth,
}: {
    name: string;
    options: readonly { value: Value; label: string }[];
    chosen: Value;
    onChoose: (value: Value) => void;
    minKeyWidth: number;
}): ReactElement => (
    <DawKeySlot size="panel" columns={{ most: options.length, minWidth: minKeyWidth }} role="group" aria-label={name}>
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

/** What the limiter does to the signal's shape on its way through: style, bands, stereo and dither. */
export const CrustRoutingView = ({ patch, setParam }: ViewProps): ReactElement => {
    const style = STYLE_OPTIONS.find((option) => option.value === patch.style);

    return (
        <div className="flex flex-col gap-3 p-2">
            <RoutingRow label="Style">
                <div className="max-w-72">
                    <RoutingPickOne
                        name="Limiter style"
                        options={STYLE_OPTIONS}
                        chosen={patch.style}
                        onChoose={(value) => setParam(CRUST_PARAM_IDS.style, value)}
                        minKeyWidth={84}
                    />
                </div>
                <p className="mt-1 text-[11px] leading-[14px] text-muted-foreground">{style?.description}</p>
            </RoutingRow>
            <RoutingRow label="Bands">
                <div className="max-w-72">
                    <RoutingPickOne
                        name="Bands"
                        options={BAND_OPTIONS}
                        chosen={patch.multiBand}
                        onChoose={(value) => setParam(CRUST_PARAM_IDS.multiBand, value)}
                        minKeyWidth={76}
                    />
                </div>
            </RoutingRow>
            <RoutingRow label="Stereo">
                <div className="max-w-48">
                    <RoutingPickOne
                        name="Stereo mode"
                        options={STEREO_OPTIONS}
                        chosen={patch.stereoMode}
                        onChoose={(value) => setParam(CRUST_PARAM_IDS.stereoMode, value)}
                        minKeyWidth={76}
                    />
                </div>
            </RoutingRow>
            <RoutingRow label="Dither">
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
            </RoutingRow>
            {patch.dither === 'off' ? null : (
                <RoutingRow label="Bit depth">
                    <BitDepthKeys patch={patch} setParam={setParam} />
                </RoutingRow>
            )}
        </div>
    );
};
