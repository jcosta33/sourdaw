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

type BandFieldEdit<Key extends keyof ProofPatch['eqBands'][number]> = {
    field: Key;
    value: ProofPatch['eqBands'][number][Key];
    isTransient?: boolean;
};

type InspectorKnobsProps = {
    band: ProofPatch['eqBands'][number];
    selectedBandIndex: number;
    bandName: string;
    bypassed: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onFieldChange: <Key extends keyof ProofPatch['eqBands'][number]>(edit: BandFieldEdit<Key>) => void;
};

type EqInspectorKnobProps = {
    caption: string;
    displayValue: string;
    value: number;
    min: number;
    max: number;
    step: number;
    defaultValue: number;
    scale?: 'linear' | 'log';
    size: 'panel' | 'panel-lg';
    bipolar?: boolean;
    arcOrigin?: number;
    arcColor: string;
    title?: string;
    ariaLabel: string;
    dead?: boolean;
    big?: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onChange: (value: number, isTransient?: boolean) => void;
};

const EqInspectorKnob = ({
    caption,
    displayValue,
    value,
    min,
    max,
    step,
    defaultValue,
    scale = 'linear',
    size,
    bipolar = false,
    arcOrigin,
    arcColor,
    title,
    ariaLabel,
    dead = false,
    big = false,
    gestureOwner,
    gestureAuthority,
    onChange,
}: EqInspectorKnobProps): ReactElement => (
    <div className={cn('proof-kn', big && 'proof-kn-big', dead && 'proof-kn-dead')}>
        <RotaryKnob
            value={value}
            onChange={onChange}
            min={min}
            max={max}
            step={step}
            defaultValue={defaultValue}
            scale={scale}
            size={size}
            bipolar={bipolar}
            arcOrigin={arcOrigin}
            arcColor={arcColor}
            title={title}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            aria-label={ariaLabel}
            aria-valuetext={displayValue}
        />
        <span className="proof-kn-cap">{caption}</span>
        <span className="proof-kn-val">{displayValue}</span>
    </div>
);

const EqInspectorKnobs = ({
    band,
    selectedBandIndex,
    bandName,
    bypassed,
    gestureOwner,
    gestureAuthority,
    onFieldChange,
}: InspectorKnobsProps): ReactElement => {
    const usesGain = eqBandUsesGain(band.type);
    let bandArcColor = 'var(--proof-quiet)';
    if (band.enabled && !bypassed) {
        bandArcColor = EQ_BAND_TOKENS[selectedBandIndex] ?? 'var(--proof-dev)';
    }
    const gainArcColor = usesGain ? bandArcColor : 'var(--proof-quiet)';
    const defaultBand = DEFAULT_PATCH.eqBands[selectedBandIndex];

    return (
        <div className="proof-eq-knobs">
            <EqInspectorKnob
                caption="Frequency"
                displayValue={formatEqHz(band.freq)}
                value={band.freq}
                min={PROOF_PATCH_RANGES.eqBand.freq[0]}
                max={PROOF_PATCH_RANGES.eqBand.freq[1]}
                step={1}
                defaultValue={defaultBand?.freq ?? 1000}
                scale="log"
                size="panel-lg"
                big
                arcColor={bandArcColor}
                ariaLabel={`EQ ${bandName} frequency`}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onChange={(value, isTransient) => onFieldChange({ field: 'freq', value, isTransient })}
            />
            <EqInspectorKnob
                caption="Gain"
                displayValue={`${formatEqGain(band.gain, true)} dB`}
                value={band.gain}
                min={PROOF_PATCH_RANGES.eqBand.gain[0]}
                max={PROOF_PATCH_RANGES.eqBand.gain[1]}
                step={0.5}
                defaultValue={0}
                bipolar
                arcOrigin={0}
                size="panel"
                dead={!usesGain}
                arcColor={gainArcColor}
                title={usesGain ? undefined : 'High-pass and low-pass have no gain'}
                ariaLabel={`EQ ${bandName} gain`}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onChange={(value, isTransient) => onFieldChange({ field: 'gain', value, isTransient })}
            />
            <EqInspectorKnob
                caption="Q"
                displayValue={band.q.toFixed(1)}
                value={band.q}
                min={PROOF_PATCH_RANGES.eqBand.q[0]}
                max={PROOF_PATCH_RANGES.eqBand.q[1]}
                step={0.1}
                defaultValue={defaultBand?.q ?? 1}
                scale="log"
                size="panel"
                arcColor={bandArcColor}
                ariaLabel={`EQ ${bandName} Q`}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onChange={(value, isTransient) => onFieldChange({ field: 'q', value, isTransient })}
            />
        </div>
    );
};

type EqTypeRadioListProps = {
    selectedType: number;
    onSelectType: (typeIndex: number) => void;
};

const EqTypeRadioList = ({ selectedType, onSelectType }: EqTypeRadioListProps): ReactElement => {
    const typeButtonListRef = useRef<Array<HTMLButtonElement | null>>([]);

    const handleTypeKeyDown = (typeIndex: number, event: KeyboardEvent<HTMLButtonElement>): void => {
        const nextIndex = getNextTypeIndex(event.key, typeIndex, EQ_TYPE_LABELS.length);
        if (nextIndex === null) {
            return;
        }
        event.preventDefault();
        typeButtonListRef.current[nextIndex]?.focus();
        onSelectType(nextIndex);
    };

    return (
        <div role="radiogroup" aria-label="Type" className="proof-eq-type-list">
            {EQ_TYPE_LABELS.map((label, typeIndex) => (
                <button
                    key={label}
                    ref={(node) => {
                        typeButtonListRef.current[typeIndex] = node;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={selectedType === typeIndex ? 0 : -1}
                    aria-checked={selectedType === typeIndex}
                    className="proof-pickrow"
                    onClick={() => onSelectType(typeIndex)}
                    onKeyDown={(event) => handleTypeKeyDown(typeIndex, event)}
                >
                    <svg width="36" height="18" viewBox="0 0 28 14" aria-hidden="true">
                        <path d={FILTER_SHAPE_PATHS[typeIndex]} />
                    </svg>
                    <span>{label}</span>
                </button>
            ))}
        </div>
    );
};

/** Right-hand EQ band inspector: Frequency/Gain/Q knobs, 5-row Type picker, and 3-way Channel selector. */
export const ProofEqTabInspector = ({
    patch,
    selectedBandIndex,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofEqTabInspectorProps): ReactElement | null => {
    const band = patch.eqBands[selectedBandIndex];
    if (!band) {
        return null;
    }

    const bandName = EQ_BAND_NAMES[selectedBandIndex] ?? `Band ${selectedBandIndex + 1}`;
    const updateBandField = <Key extends keyof ProofPatch['eqBands'][number]>({
        field,
        value,
        isTransient = false,
    }: BandFieldEdit<Key>): void => {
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

    return (
        <section className="proof-eq-col" aria-label={`${bandName} band`}>
            <h2>{`${selectedBandIndex + 1} ${bandName}`}</h2>
            <EqInspectorKnobs
                band={band}
                selectedBandIndex={selectedBandIndex}
                bandName={bandName}
                bypassed={patch.eqBypassed}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onFieldChange={updateBandField}
            />
            <div className="proof-hr" aria-hidden="true" />
            <h2 className="proof-eq-type-heading">Type</h2>
            <EqTypeRadioList
                selectedType={band.type}
                onSelectType={(typeIndex) => updateBandField({ field: 'type', value: typeIndex })}
            />
            <div className="proof-hr" aria-hidden="true" />
            <h2 className="proof-eq-channel-heading">Channel</h2>
            <DawSegmentGroup
                label="Channel"
                fit="share"
                options={CHANNEL_OPTIONS}
                value={String(band.channel)}
                onChange={(val) => updateBandField({ field: 'channel', value: Number(val) })}
            />
        </section>
    );
};
