import { type KeyboardEvent, type ReactElement, useRef } from 'react';

import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { DEFAULT_PATCH, PROOF_PATCH_RANGES, type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import {
    EQ_BAND_NAMES,
    EQ_BAND_TOKENS,
    EQ_CHANNEL_LABELS,
    EQ_TYPE_LABELS,
    eqBandUsesGain,
    formatEqGain,
    formatEqHz,
} from '../helpers/proofEqResponseMath';

const FILTER_SHAPE_PATHS = [
    'M0 10h7c4 0 4-8 7-8s3 8 7 8h7',
    'M0 3h8c6 0 6 7 12 7h8',
    'M0 10h8c6 0 6-7 12-7h8',
    'M2 13c2-8 4-10 9-10h17',
    'M0 3h17c5 0 7 2 9 10',
] as const;

const CHANNEL_OPTIONS = EQ_CHANNEL_LABELS.map((label, index) => ({
    value: String(index),
    label,
}));

export type ProofEqTabInspectorProps = {
    patch: ProofPatch;
    selectedBandIndex: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

function getNextTypeIndex(key: string, currentIndex: number, count: number): number | null {
    if (key === 'ArrowDown' || key === 'ArrowRight') {
        return (currentIndex + 1) % count;
    }
    if (key === 'ArrowUp' || key === 'ArrowLeft') {
        return (currentIndex - 1 + count) % count;
    }
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return count - 1;
    }
    return null;
}

/** Right-hand EQ band inspector: Frequency/Gain/Q knobs, 5-row Type picker, and 3-way Channel selector. */
export const ProofEqTabInspector = ({
    patch,
    selectedBandIndex,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofEqTabInspectorProps): ReactElement | null => {
    const typeButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const band = patch.eqBands[selectedBandIndex];
    if (!band) {
        return null;
    }

    const bandName = EQ_BAND_NAMES[selectedBandIndex] ?? `Band ${selectedBandIndex + 1}`;
    const usesGain = eqBandUsesGain(band.type);
    const bandArcColor =
        band.enabled && !patch.eqBypassed
            ? (EQ_BAND_TOKENS[selectedBandIndex] ?? 'var(--proof-dev)')
            : 'var(--proof-quiet)';
    const gainArcColor = usesGain ? bandArcColor : 'var(--proof-quiet)';
    const defaultBand = DEFAULT_PATCH.eqBands[selectedBandIndex];
    const freqDisplay = formatEqHz(band.freq);
    const gainDisplay = `${formatEqGain(band.gain, true)} dB`;
    const qDisplay = band.q.toFixed(1);

    const updateBandField = <Key extends keyof ProofPatch['eqBands'][number]>(
        field: Key,
        value: ProofPatch['eqBands'][number][Key],
        isTransient = false
    ): void => {
        const nextBands = patch.eqBands.map((entry, idx) =>
            idx === selectedBandIndex ? { ...entry, [field]: value } : entry
        );
        onPatchChange({
            key: 'eqBands',
            value: nextBands,
            changedParams: [{ bandIndex: selectedBandIndex, field }],
            isTransient,
        });
    };

    const handleTypeKeyDown = (typeIndex: number, event: KeyboardEvent<HTMLButtonElement>): void => {
        const nextIndex = getNextTypeIndex(event.key, typeIndex, EQ_TYPE_LABELS.length);
        if (nextIndex === null) {
            return;
        }
        event.preventDefault();
        typeButtonRefs.current[nextIndex]?.focus();
        updateBandField('type', nextIndex);
    };

    return (
        <section className="proof-eq-col" aria-label={`${bandName} band`}>
            <h2>{`${selectedBandIndex + 1} ${bandName}`}</h2>
            <div className="proof-eq-knobs">
                <div className="proof-kn proof-kn-big">
                    <RotaryKnob
                        value={band.freq}
                        onChange={(value, isTransient) => updateBandField('freq', value, isTransient)}
                        min={PROOF_PATCH_RANGES.eqBand.freq[0]}
                        max={PROOF_PATCH_RANGES.eqBand.freq[1]}
                        step={1}
                        defaultValue={defaultBand?.freq ?? 1000}
                        scale="log"
                        size="panel-lg"
                        arcColor={bandArcColor}
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                        aria-label={`EQ ${bandName} frequency`}
                        aria-valuetext={freqDisplay}
                    />
                    <span className="proof-kn-cap">Frequency</span>
                    <span className="proof-kn-val">{freqDisplay}</span>
                </div>
                <div className={cn('proof-kn', !usesGain && 'proof-kn-dead')}>
                    <RotaryKnob
                        value={band.gain}
                        onChange={(value, isTransient) => updateBandField('gain', value, isTransient)}
                        min={PROOF_PATCH_RANGES.eqBand.gain[0]}
                        max={PROOF_PATCH_RANGES.eqBand.gain[1]}
                        step={0.5}
                        defaultValue={0}
                        bipolar
                        arcOrigin={0}
                        size="panel"
                        arcColor={gainArcColor}
                        title={usesGain ? undefined : 'High-pass and low-pass have no gain'}
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                        aria-label={`EQ ${bandName} gain`}
                        aria-valuetext={gainDisplay}
                    />
                    <span className="proof-kn-cap">Gain</span>
                    <span className="proof-kn-val">{gainDisplay}</span>
                </div>
                <div className="proof-kn">
                    <RotaryKnob
                        value={band.q}
                        onChange={(value, isTransient) => updateBandField('q', value, isTransient)}
                        min={PROOF_PATCH_RANGES.eqBand.q[0]}
                        max={PROOF_PATCH_RANGES.eqBand.q[1]}
                        step={0.1}
                        defaultValue={defaultBand?.q ?? 1}
                        scale="log"
                        size="panel"
                        arcColor={bandArcColor}
                        gestureOwner={gestureOwner}
                        gestureAuthority={gestureAuthority}
                        aria-label={`EQ ${bandName} Q`}
                        aria-valuetext={qDisplay}
                    />
                    <span className="proof-kn-cap">Q</span>
                    <span className="proof-kn-val">{qDisplay}</span>
                </div>
            </div>
            <div className="proof-hr" aria-hidden="true" />
            <h2 className="proof-eq-type-heading">Type</h2>
            <div role="radiogroup" aria-label="Type" className="proof-eq-type-list">
                {EQ_TYPE_LABELS.map((label, typeIndex) => (
                    <button
                        key={label}
                        ref={(node) => {
                            typeButtonRefs.current[typeIndex] = node;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={band.type === typeIndex}
                        className="proof-pickrow"
                        onClick={() => updateBandField('type', typeIndex)}
                        onKeyDown={(event) => handleTypeKeyDown(typeIndex, event)}
                    >
                        <svg width="36" height="18" viewBox="0 0 28 14" aria-hidden="true">
                            <path d={FILTER_SHAPE_PATHS[typeIndex]} />
                        </svg>
                        <span>{label}</span>
                    </button>
                ))}
            </div>
            <div className="proof-hr" aria-hidden="true" />
            <h2 className="proof-eq-channel-heading">Channel</h2>
            <DawSegmentGroup
                label="Channel"
                fit="share"
                options={CHANNEL_OPTIONS}
                value={String(band.channel)}
                onChange={(val) => updateBandField('channel', Number(val))}
            />
        </section>
    );
};
