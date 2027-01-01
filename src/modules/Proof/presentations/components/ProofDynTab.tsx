import { type ReactElement } from 'react';

import { RotaryKnob, type GestureAuthority } from '#/components/daw/RotaryKnob';
import { cn } from '#/utils/Styles/cn';

import { DEFAULT_PATCH, type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import {
    DYN_BAND_NAMES,
    DYN_CROSSOVER_KEYS,
    DYN_CROSSOVER_LABELS,
    type ProofDynBandField,
    clampCrossoverFreq,
    computeBandMakeupDb,
    formatDynDb,
    formatDynHz,
    getCrossoverKnobBounds,
} from '../helpers/proofDynamicsMath';

import { ProofDynBandCell } from './ProofDynBandCell';
import { ProofDynLevelMap } from './ProofDynLevelMap';

export type ProofDynTabProps = {
    patch: ProofPatch;
    dynGr: readonly number[];
    hasAlert: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

const AUTO_MAKEUP_TOOLTIP = 'Each band is lifted by half the reduction it would get at 0 dB';
const SAVED_MAKEUP_TOOLTIP = 'Saved makeup gain per band';

type MakeupAndCrossoversProps = {
    patch: ProofPatch;
    hasAlert: boolean;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onCrossoverChange: (index: number, value: number, isTransient?: boolean) => void;
};

const MakeupAndCrossovers = ({
    patch,
    hasAlert,
    gestureOwner,
    gestureAuthority,
    onCrossoverChange,
}: MakeupAndCrossoversProps): ReactElement => {
    const allAutoMakeup = patch.dynBands.every((band) => band.autoMakeup);
    const arcColor = patch.dynBypassed ? 'var(--proof-quiet)' : 'var(--proof-dev)';

    return (
        <section className="proof-dyn-side" aria-label="Makeup and crossovers">
            <h2 title={allAutoMakeup ? AUTO_MAKEUP_TOOLTIP : SAVED_MAKEUP_TOOLTIP}>
                {allAutoMakeup ? 'Auto makeup' : 'Makeup'}
            </h2>
            <dl className={cn('proof-dyn-makeup', hasAlert && 'proof-dyn-makeup-low')}>
                {patch.dynBands.map((band, index) => (
                    <div key={DYN_BAND_NAMES[index]} className="proof-dyn-makeup-row">
                        <dt>{DYN_BAND_NAMES[index]}</dt>
                        <dd>{`${formatDynDb(computeBandMakeupDb(band), true)} dB`}</dd>
                    </div>
                ))}
            </dl>
            <div className={cn('proof-hr', hasAlert && 'proof-dyn-hr-low')} aria-hidden="true" />
            <h2>Crossovers</h2>
            <div className="flex-1" />
            <div className="proof-dyn-xovers">
                {patch.dynCrossoverFreqs.map((freq, index) => {
                    const key = DYN_CROSSOVER_KEYS[index] ?? 'low';
                    const label = DYN_CROSSOVER_LABELS[index] ?? 'Low';
                    const { min, max } = getCrossoverKnobBounds(patch.dynCrossoverFreqs, index);
                    const displayValue = formatDynHz(freq);

                    return (
                        <div key={key} className="proof-kn">
                            <RotaryKnob
                                value={freq}
                                onChange={(value, isTransient) => onCrossoverChange(index, value, isTransient)}
                                min={min}
                                max={max}
                                step={1}
                                scale="log"
                                defaultValue={DEFAULT_PATCH.dynCrossoverFreqs[index] ?? 1000}
                                size="panel"
                                arcColor={arcColor}
                                gestureOwner={gestureOwner}
                                gestureAuthority={gestureAuthority}
                                aria-label={`Dynamics ${key} crossover frequency`}
                                aria-valuetext={displayValue}
                            />
                            <span className="proof-kn-cap">{label}</span>
                            <span className="proof-kn-val">{displayValue}</span>
                        </div>
                    );
                })}
            </div>
        </section>
    );
};

type DynBandEdit = {
    bandIndex: number;
    field: ProofDynBandField;
    value: number;
    isTransient?: boolean;
};

function buildBandUpdateEdit(dynBands: ProofPatch['dynBands'], edit: DynBandEdit): ProofPatchEdit {
    const nextBands = dynBands.map((band, index) =>
        index === edit.bandIndex ? { ...band, [edit.field]: edit.value } : band
    );
    return {
        key: 'dynBands',
        value: nextBands,
        changedParams: [{ bandIndex: edit.bandIndex, field: edit.field }],
        isTransient: edit.isTransient ?? false,
    };
}

function buildCrossoverUpdateEdit(
    crossovers: ProofPatch['dynCrossoverFreqs'],
    index: number,
    value: number,
    isTransient = false
): ProofPatchEdit {
    const clamped = clampCrossoverFreq(crossovers, index, value);
    const nextFreqs: [number, number, number] = [...crossovers];
    nextFreqs[index] = clamped;
    return {
        key: 'dynCrossoverFreqs',
        value: nextFreqs,
        changedParams: [{ crossoverIndex: index }],
        isTransient,
    };
}

type DynBandRowProps = {
    leftIndex: number;
    rightIndex: number;
    patch: ProofPatch;
    dynGr: readonly number[];
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onBandChange: (edit: DynBandEdit) => void;
};

const DynBandRow = ({
    leftIndex,
    rightIndex,
    patch,
    dynGr,
    gestureOwner,
    gestureAuthority,
    onBandChange,
}: DynBandRowProps): ReactElement => {
    const leftBand = patch.dynBands[leftIndex];
    const rightBand = patch.dynBands[rightIndex];

    return (
        <div className="proof-dyn-cells">
            {leftBand ? (
                <ProofDynBandCell
                    bandIndex={leftIndex}
                    band={leftBand}
                    grDb={dynGr[leftIndex] ?? 0}
                    bypassed={patch.dynBypassed}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onBandChange={onBandChange}
                />
            ) : null}
            <div className="proof-vr" aria-hidden="true" />
            {rightBand ? (
                <ProofDynBandCell
                    bandIndex={rightIndex}
                    band={rightBand}
                    grDb={dynGr[rightIndex] ?? 0}
                    bypassed={patch.dynBypassed}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onBandChange={onBandChange}
                />
            ) : null}
        </div>
    );
};

/** Proof's redesigned Dynamics tab: 4-band level map, auto-makeup & crossovers, and 4 band cells. */
export const ProofDynTab = ({
    patch,
    dynGr,
    hasAlert,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofDynTabProps): ReactElement => {
    const handleBandChange = (edit: DynBandEdit): void => {
        onPatchChange(buildBandUpdateEdit(patch.dynBands, edit));
    };

    const handleCrossoverChange = (index: number, value: number, isTransient = false): void => {
        onPatchChange(buildCrossoverUpdateEdit(patch.dynCrossoverFreqs, index, value, isTransient));
    };

    return (
        <div className={cn('proof-tab-main', patch.dynBypassed && 'proof-tab-off')}>
            <div className="proof-dyn-top">
                <ProofDynLevelMap patch={patch} dynGr={dynGr} hasAlert={hasAlert} />
                <MakeupAndCrossovers
                    patch={patch}
                    hasAlert={hasAlert}
                    gestureOwner={gestureOwner}
                    gestureAuthority={gestureAuthority}
                    onCrossoverChange={handleCrossoverChange}
                />
            </div>
            <div className="proof-hr" aria-hidden="true" />
            <DynBandRow
                leftIndex={0}
                rightIndex={1}
                patch={patch}
                dynGr={dynGr}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onBandChange={handleBandChange}
            />
            <div className="proof-hr" aria-hidden="true" />
            <DynBandRow
                leftIndex={2}
                rightIndex={3}
                patch={patch}
                dynGr={dynGr}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onBandChange={handleBandChange}
            />
        </div>
    );
};
