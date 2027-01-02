import { type ReactElement } from 'react';

import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { DEFAULT_PATCH, PROOF_PATCH_RANGES, type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import {
    EXCITER_HIGH_BAND_TOOLTIP,
    PROOF_EXCITER_BAND_NAMES,
    PROOF_EXCITER_BAND_TOKENS,
    PROOF_EXCITER_SAT_LABELS,
} from '../helpers/proofExciterHarmonicsMath';

import { ProofExciterScreen } from './ProofExciterScreen';

export type ProofExciterTabProps = {
    patch: ProofPatch;
    hasAlert: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

const PROOF_EXCITER_SAT_RANGE = PROOF_PATCH_RANGES.excBand;

const SAT_OPTIONS = PROOF_EXCITER_SAT_LABELS.map((label, index) => ({
    value: String(index),
    label,
}));

type BandField = keyof ProofPatch['excBands'][number];

type ExciterBandRowProps = {
    bandIndex: number;
    band: ProofPatch['excBands'][number];
    bypassed: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onBandChange: <Key extends BandField>(
        bandIndex: number,
        field: Key,
        value: ProofPatch['excBands'][number][Key],
        isTransient?: boolean
    ) => void;
};

type ExciterBandKnobProps = {
    caption: string;
    value: number;
    defaultValue: number;
    range: readonly [number, number];
    arcColor: string;
    ariaLabel: string;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onChange: (value: number, isTransient?: boolean) => void;
};

const ExciterBandKnob = ({
    caption,
    value,
    defaultValue,
    range,
    arcColor,
    ariaLabel,
    gestureOwner,
    gestureAuthority,
    onChange,
}: ExciterBandKnobProps): ReactElement => {
    const valueText = value.toFixed(2);

    return (
        <div className="proof-kn">
            <RotaryKnob
                value={value}
                onChange={onChange}
                min={range[0]}
                max={range[1]}
                step={0.01}
                defaultValue={defaultValue}
                size="panel"
                arcColor={arcColor}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                aria-label={ariaLabel}
                aria-valuetext={valueText}
            />
            <span className="proof-kn-cap">{caption}</span>
            <span className="proof-kn-val">{valueText}</span>
        </div>
    );
};

const ExciterBandRow = ({
    bandIndex,
    band,
    bypassed,
    gestureOwner,
    gestureAuthority,
    onBandChange,
}: ExciterBandRowProps): ReactElement => {
    const name = PROOF_EXCITER_BAND_NAMES[bandIndex] ?? `Band ${bandIndex + 1}`;
    const defaultBand = DEFAULT_PATCH.excBands[bandIndex];
    let arcColor = 'var(--proof-quiet)';
    if (band.enabled && !bypassed) {
        arcColor = PROOF_EXCITER_BAND_TOKENS[bandIndex] ?? 'var(--proof-dev)';
    }

    return (
        <div
            role="group"
            aria-label={`Exciter ${name} band`}
            className={cn('proof-exc-row', !band.enabled && 'proof-exc-row-off')}
            title={bandIndex === 3 ? EXCITER_HIGH_BAND_TOOLTIP : undefined}
        >
            <div className="proof-exc-set">
                <button
                    type="button"
                    className="proof-key proof-exc-band-key"
                    aria-pressed={band.enabled}
                    aria-label={`${name} exciter band`}
                    onClick={() => onBandChange(bandIndex, 'enabled', !band.enabled)}
                >
                    <span className="proof-lamp" aria-hidden="true" />
                    {name}
                </button>
                <DawSegmentGroup
                    label={`Exciter ${name} saturation type`}
                    fit="content"
                    options={SAT_OPTIONS}
                    value={String(band.type)}
                    onChange={(val) => onBandChange(bandIndex, 'type', Number(val))}
                />
            </div>
            <ExciterBandKnob
                caption="Drive"
                value={band.drive}
                defaultValue={defaultBand?.drive ?? 0.2}
                range={PROOF_EXCITER_SAT_RANGE.drive}
                arcColor={arcColor}
                ariaLabel={`Exciter ${name} drive`}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onChange={(value, isTransient) => onBandChange(bandIndex, 'drive', value, isTransient)}
            />
            <ExciterBandKnob
                caption="Blend"
                value={band.blend}
                defaultValue={defaultBand?.blend ?? 0.3}
                range={PROOF_EXCITER_SAT_RANGE.blend}
                arcColor={arcColor}
                ariaLabel={`Exciter ${name} blend`}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onChange={(value, isTransient) => onBandChange(bandIndex, 'blend', value, isTransient)}
            />
        </div>
    );
};

/** Proof's redesigned Exciter tab: 4 band rows (toggle, saturation type, Drive, Blend) + 4-lane SVG screen. */
export const ProofExciterTab = ({
    patch,
    hasAlert,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofExciterTabProps): ReactElement => {
    const updateBand = <Key extends BandField>(
        bandIndex: number,
        field: Key,
        value: ProofPatch['excBands'][number][Key],
        isTransient = false
    ): void => {
        const nextBands = patch.excBands.map((band, index) =>
            index === bandIndex ? { ...band, [field]: value } : band
        );
        onPatchChange({
            key: 'excBands',
            value: nextBands,
            changedParams: [{ bandIndex, field }],
            isTransient,
        });
    };

    return (
        <div className={cn('proof-tab-main', patch.excBypassed && 'proof-tab-off')}>
            <div className={cn('proof-exc', hasAlert && 'proof-exc-alert')}>
                <div className="proof-exr">
                    {PROOF_EXCITER_BAND_NAMES.map((bandName, bandIndex) => {
                        const band = patch.excBands[bandIndex];
                        if (!band) {
                            return null;
                        }
                        return (
                            <ExciterBandRow
                                key={bandName}
                                bandIndex={bandIndex}
                                band={band}
                                bypassed={patch.excBypassed}
                                gestureOwner={gestureOwner}
                                gestureAuthority={gestureAuthority}
                                onBandChange={updateBand}
                            />
                        );
                    })}
                </div>
                <ProofExciterScreen patch={patch} hasAlert={hasAlert} />
            </div>
        </div>
    );
};
