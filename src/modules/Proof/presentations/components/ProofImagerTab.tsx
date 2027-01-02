import { type ReactElement, useState } from 'react';

import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { DEFAULT_PATCH, PROOF_PATCH_RANGES, type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import {
    IMAGER_BAND_NAMES,
    IMAGER_BAND_TOKENS,
    IMAGER_CORR_HEIGHT,
    IMAGER_CORR_WIDTH,
    IMAGER_DEFAULT_LOW_XOVER_HZ,
    IMAGER_MONO_BASS_TOOLTIP,
    IMAGER_MONO_BELOW_OFF_TOOLTIP,
    clampImagerCorrelation,
    formatImagerCorrelation,
    formatImagerWidth,
    resolveEffectiveImagerWidths,
    resolveImagerCrossovers,
} from '../helpers/proofImagerMath';

import { ProofImagerScreen } from './ProofImagerScreen';

export type ProofImagerTabProps = {
    deviceId: string;
    patch: ProofPatch;
    correlation: number;
    hasAlert: boolean;
    lastActiveMonoBassFreq?: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

const CORRELATION_TICK_INDICES = Array.from({ length: 21 }, (_, index) => index);

type BassSectionProps = {
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

const ImagerBassSection = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: BassSectionProps): ReactElement => {
    const monoFreq = Math.round(patch.imgMonoBassFreq);
    const monoDisplay = `${monoFreq} Hz`;
    let monoArcColor = 'var(--proof-b0)';
    if (patch.imgBypassed || !patch.imgAutoMonoBass) {
        monoArcColor = 'var(--proof-quiet)';
    }

    return (
        <section className="proof-img-bass" aria-label="Bass">
            <h2>Bass</h2>
            <div className="flex-1" />
            <div className="proof-img-line">
                <button
                    type="button"
                    className="proof-key proof-img-mono-btn"
                    aria-pressed={patch.imgAutoMonoBass}
                    aria-label="Imager auto mono bass"
                    onClick={() =>
                        onPatchChange({
                            key: 'imgAutoMonoBass',
                            value: !patch.imgAutoMonoBass,
                            isTransient: false,
                        })
                    }
                >
                    <span className="proof-lamp" aria-hidden="true" />
                    Auto mono bass
                </button>
                <div className={cn('proof-kn', !patch.imgAutoMonoBass && 'proof-kn-dead')}>
                    <RotaryKnob
                        value={patch.imgMonoBassFreq}
                        onChange={(value, isTransient) => onPatchChange({ key: 'imgMonoBassFreq', value, isTransient })}
                        min={PROOF_PATCH_RANGES.imgMonoBassFreq[0]}
                        max={PROOF_PATCH_RANGES.imgMonoBassFreq[1]}
                        step={1}
                        defaultValue={DEFAULT_PATCH.imgMonoBassFreq}
                        size="panel"
                        arcColor={monoArcColor}
                        title={patch.imgAutoMonoBass ? undefined : IMAGER_MONO_BELOW_OFF_TOOLTIP}
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                        aria-label="Imager auto mono bass frequency"
                        aria-valuetext={monoDisplay}
                    />
                    <span className="proof-kn-cap">Mono below</span>
                    <span className="proof-kn-val">{monoDisplay}</span>
                </div>
            </div>
        </section>
    );
};

type WidthSectionProps = {
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onWidthChange: (bandIndex: number, value: number, isTransient?: boolean) => void;
};

const ImagerWidthSection = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onWidthChange,
}: WidthSectionProps): ReactElement => (
    <section className="proof-img-width" aria-label="Width">
        <h2>Width</h2>
        <div className="flex-1" />
        <div className="proof-img-line">
            {IMAGER_BAND_NAMES.map((name, index) => {
                const width = patch.imgBandWidth[index] ?? 1;
                const isMonoOverride = index === 0 && patch.imgAutoMonoBass;
                let displayValue = 'Mono';
                if (!isMonoOverride) {
                    displayValue = formatImagerWidth(width);
                }
                let arcColor = IMAGER_BAND_TOKENS[index] ?? 'var(--proof-dev)';
                if (patch.imgBypassed || isMonoOverride) {
                    arcColor = 'var(--proof-quiet)';
                }

                return (
                    <div key={name} className={cn('proof-kn', 'proof-kn-big', isMonoOverride && 'proof-kn-dead')}>
                        <RotaryKnob
                            value={width}
                            onChange={(value, isTransient) => onWidthChange(index, value, isTransient)}
                            min={PROOF_PATCH_RANGES.imgBandWidth[0]}
                            max={PROOF_PATCH_RANGES.imgBandWidth[1]}
                            step={0.01}
                            arcOrigin={1}
                            defaultValue={DEFAULT_PATCH.imgBandWidth[index] ?? 1}
                            size="panel-lg"
                            arcColor={arcColor}
                            title={isMonoOverride ? IMAGER_MONO_BASS_TOOLTIP : undefined}
                            gestureOwner={gestureOwner}
                            gestureAuthority={gestureAuthority}
                            aria-label={`Imager ${name} width`}
                            aria-valuetext={displayValue}
                        />
                        <span className="proof-kn-cap">{name}</span>
                        <span className="proof-kn-val">{displayValue}</span>
                    </div>
                );
            })}
        </div>
    </section>
);

const ImagerCorrelationSection = ({ correlation }: { correlation: number }): ReactElement => {
    const clamped = clampImagerCorrelation(correlation);
    const center = IMAGER_CORR_WIDTH / 2;
    const xTarget = center + (center - 14) * clamped;
    const ticksPath = CORRELATION_TICK_INDICES.map((index) => {
        const x = 14 + (index * (IMAGER_CORR_WIDTH - 28)) / 20;
        const top = index % 5 !== 0 ? 15 : 11;
        return `M${x} ${top}V20`;
    }).join('');

    return (
        <section className="proof-img-corr" aria-label="Correlation">
            <h2>Correlation</h2>
            <div className="flex-1" />
            <div className="proof-big56 proof-img-corr-value">{formatImagerCorrelation(correlation)}</div>
            <div className="proof-img-corr-screen">
                <svg
                    width={IMAGER_CORR_WIDTH}
                    height={IMAGER_CORR_HEIGHT}
                    role="img"
                    aria-label="Correlation from −1 to +1"
                >
                    <path d={ticksPath} stroke="var(--proof-axis)" />
                    <path d={`M14 20.5H${IMAGER_CORR_WIDTH - 14}`} stroke="var(--proof-axis)" />
                    <g className="proof-img-ink">
                        <path d={`M${center} 13H${xTarget}v7H${center}z`} fill="var(--proof-dev)" opacity="0.5" />
                        <path d={`M${xTarget - 1} 8h2v12h-2z`} fill="var(--proof-dev)" />
                    </g>
                    <text x={10} y={38}>
                        −1
                    </text>
                    <text x={center} y={38} textAnchor="middle">
                        0
                    </text>
                    <text x={IMAGER_CORR_WIDTH - 10} y={38} textAnchor="end">
                        +1
                    </text>
                </svg>
            </div>
        </section>
    );
};

/** Proof's redesigned Imager tab: 29-line stereo width screen, Bass controls, 4 Width knobs, and Correlation. */
export const ProofImagerTab = ({
    deviceId,
    patch,
    correlation,
    hasAlert,
    lastActiveMonoBassFreq,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofImagerTabProps): ReactElement => {
    const initialMonoFreq = patch.imgAutoMonoBass ? patch.imgMonoBassFreq : IMAGER_DEFAULT_LOW_XOVER_HZ;
    const [lastActiveMonoBass, setLastActiveMonoBass] = useState<{ deviceId: string; freq: number }>({
        deviceId,
        freq: initialMonoFreq,
    });

    let trackedMonoFreq = lastActiveMonoBass.freq;
    if (lastActiveMonoBassFreq !== undefined) {
        trackedMonoFreq = lastActiveMonoBassFreq;
    } else if (lastActiveMonoBass.deviceId !== deviceId) {
        trackedMonoFreq = initialMonoFreq;
        setLastActiveMonoBass({ deviceId, freq: initialMonoFreq });
    } else if (patch.imgAutoMonoBass && lastActiveMonoBass.freq !== patch.imgMonoBassFreq) {
        trackedMonoFreq = patch.imgMonoBassFreq;
        setLastActiveMonoBass({ deviceId, freq: patch.imgMonoBassFreq });
    }

    const crossovers = resolveImagerCrossovers({
        autoMonoBass: patch.imgAutoMonoBass,
        monoBassFreq: patch.imgMonoBassFreq,
        lastActiveMonoBassFreq: trackedMonoFreq,
    });
    const effectiveWidths = resolveEffectiveImagerWidths({
        bandWidth: patch.imgBandWidth,
        autoMonoBass: patch.imgAutoMonoBass,
    });

    const updateWidth = (bandIndex: number, value: number, isTransient = false): void => {
        const nextWidths: [number, number, number, number] = [...patch.imgBandWidth];
        nextWidths[bandIndex] = value;
        onPatchChange({
            key: 'imgBandWidth',
            value: nextWidths,
            changedParams: [{ bandIndex }],
            isTransient,
        });
    };

    return (
        <div className={cn('proof-tab-main', patch.imgBypassed && 'proof-tab-off')}>
            <ProofImagerScreen
                patch={patch}
                crossovers={crossovers}
                effectiveWidths={effectiveWidths}
                hasAlert={hasAlert}
            />
            <div className="proof-hr" aria-hidden="true" />
            <div className="proof-img-bottom">
                <ImagerBassSection
                    patch={patch}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onPatchChange={onPatchChange}
                />
                <div className="proof-vr proof-img-vr" aria-hidden="true" />
                <ImagerWidthSection
                    patch={patch}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onWidthChange={updateWidth}
                />
                <div className="proof-vr proof-img-vr" aria-hidden="true" />
                <ImagerCorrelationSection correlation={correlation} />
            </div>
        </div>
    );
};
