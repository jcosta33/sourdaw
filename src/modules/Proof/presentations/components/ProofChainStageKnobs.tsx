import { type ReactElement } from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';

import { getLinkedBandValues } from '../../models/LinkedBandValues';
import { PROOF_PATCH_RANGES, type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import { formatPercentWidth, formatSignedDb } from '../helpers/proofChainStageMath';

import { ProofChainKnob } from './ProofChainKnob';

export type ProofStageKnobGroupProps = {
    patch: ProofPatch;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

const ProofEqStageKnobs = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofStageKnobGroupProps): ReactElement => {
    const lowBand = patch.eqBands[1];
    const highBand = patch.eqBands[6];
    const lowGain = lowBand ? lowBand.gain : 0;
    const highGain = highBand ? highBand.gain : 0;
    const lowInactive = lowBand ? !lowBand.enabled : false;
    const highInactive = highBand ? !highBand.enabled : false;

    const updateBandGain = (bandIndex: number, gain: number, isTransient?: boolean) => {
        const nextBands = patch.eqBands.map((band, index) => (index === bandIndex ? { ...band, gain } : band));
        onPatchChange({
            key: 'eqBands',
            value: nextBands,
            changedParams: [{ bandIndex, field: 'gain' }],
            isTransient,
        });
    };

    return (
        <>
            <ProofChainKnob
                caption="Low shelf"
                displayValue={`${formatSignedDb(lowGain, { showPlus: true })} dB`}
                value={lowGain}
                onChange={(value, isTransient) => updateBandGain(1, value, isTransient)}
                min={PROOF_PATCH_RANGES.eqBand.gain[0]}
                max={PROOF_PATCH_RANGES.eqBand.gain[1]}
                step={0.5}
                defaultValue={0}
                bipolar
                arcColor="var(--proof-b0)"
                bypassed={patch.eqBypassed}
                inactive={lowInactive}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
            />
            <ProofChainKnob
                caption="High shelf"
                displayValue={`${formatSignedDb(highGain, { showPlus: true })} dB`}
                value={highGain}
                onChange={(value, isTransient) => updateBandGain(6, value, isTransient)}
                min={PROOF_PATCH_RANGES.eqBand.gain[0]}
                max={PROOF_PATCH_RANGES.eqBand.gain[1]}
                step={0.5}
                defaultValue={0}
                bipolar
                arcColor="var(--proof-b3)"
                bypassed={patch.eqBypassed}
                inactive={highInactive}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
            />
        </>
    );
};

const ProofDynStageKnobs = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofStageKnobGroupProps): ReactElement => {
    const threshold = patch.dynBands[0]?.threshold ?? -20;

    return (
        <ProofChainKnob
            caption="Threshold"
            ariaLabel="Dynamics Threshold"
            displayValue={`${formatSignedDb(threshold)} dB`}
            value={threshold}
            onChange={(value, isTransient) => {
                const thresholds = getLinkedBandValues({
                    values: patch.dynBands.map((band) => band.threshold),
                    representativeIndex: 0,
                    requestedValue: value,
                    min: PROOF_PATCH_RANGES.dynBand.threshold[0],
                    max: PROOF_PATCH_RANGES.dynBand.threshold[1],
                });
                const bands = patch.dynBands.map((band, bandIndex) => ({
                    ...band,
                    threshold: thresholds[bandIndex] ?? band.threshold,
                }));
                onPatchChange({
                    key: 'dynBands',
                    value: bands,
                    changedParams: bands.flatMap((band, bandIndex) =>
                        patch.dynBands[bandIndex]?.threshold === band.threshold
                            ? []
                            : [{ bandIndex, field: 'threshold' as const }]
                    ),
                    isTransient,
                });
            }}
            min={PROOF_PATCH_RANGES.dynBand.threshold[0]}
            max={PROOF_PATCH_RANGES.dynBand.threshold[1]}
            step={0.5}
            defaultValue={-20}
            bypassed={patch.dynBypassed}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
        />
    );
};

const ProofImagerStageKnobs = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofStageKnobGroupProps): ReactElement => {
    const width = patch.imgBandWidth[2];
    const monoHz = patch.imgMonoBassFreq;
    const monoOff = !patch.imgAutoMonoBass;

    return (
        <>
            <ProofChainKnob
                caption="Width"
                ariaLabel="Imager Width"
                displayValue={formatPercentWidth(width)}
                value={width}
                onChange={(value, isTransient) => {
                    const linked = getLinkedBandValues({
                        values: [patch.imgBandWidth[2], patch.imgBandWidth[3]],
                        representativeIndex: 0,
                        requestedValue: value,
                        min: PROOF_PATCH_RANGES.imgBandWidth[0],
                        max: PROOF_PATCH_RANGES.imgBandWidth[1],
                    });
                    const widths: [number, number, number, number] = [...patch.imgBandWidth];
                    widths[2] = linked[0] ?? widths[2];
                    widths[3] = linked[1] ?? widths[3];
                    onPatchChange({
                        key: 'imgBandWidth',
                        value: widths,
                        changedParams: [2, 3].flatMap((bandIndex) =>
                            patch.imgBandWidth[bandIndex] === widths[bandIndex] ? [] : [{ bandIndex }]
                        ),
                        isTransient,
                    });
                }}
                min={PROOF_PATCH_RANGES.imgBandWidth[0]}
                max={PROOF_PATCH_RANGES.imgBandWidth[1]}
                step={0.01}
                defaultValue={1}
                bypassed={patch.imgBypassed}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
            />
            <ProofChainKnob
                caption="Mono below"
                displayValue={`${Math.round(monoHz)} Hz`}
                value={monoHz}
                onChange={(value, isTransient) => onPatchChange({ key: 'imgMonoBassFreq', value, isTransient })}
                min={PROOF_PATCH_RANGES.imgMonoBassFreq[0]}
                max={PROOF_PATCH_RANGES.imgMonoBassFreq[1]}
                step={1}
                defaultValue={80}
                arcColor="var(--proof-b0)"
                bypassed={patch.imgBypassed}
                inactive={monoOff}
                title={monoOff ? 'Auto mono bass is off — turn it on in Imager to apply this frequency' : undefined}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
            />
        </>
    );
};

const ProofExciterStageKnobs = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofStageKnobGroupProps): ReactElement => {
    const drive = patch.excBands[1]?.drive ?? 0.2;

    return (
        <ProofChainKnob
            caption="Drive"
            ariaLabel="Exciter Drive"
            displayValue={drive.toFixed(2)}
            value={drive}
            onChange={(value, isTransient) => {
                const drives = getLinkedBandValues({
                    values: patch.excBands.map((band) => band.drive),
                    representativeIndex: 1,
                    requestedValue: value,
                    min: PROOF_PATCH_RANGES.excBand.drive[0],
                    max: PROOF_PATCH_RANGES.excBand.drive[1],
                });
                const anyBandEnabled = patch.excBands.some((band) => band.enabled);
                const bands = patch.excBands.map((band, bandIndex) => {
                    const nextDrive = drives[bandIndex] ?? band.drive;
                    const enabledByDrive = nextDrive > 0.01;
                    const nextEnabled = anyBandEnabled ? band.enabled : enabledByDrive;
                    return {
                        ...band,
                        drive: nextDrive,
                        enabled: nextEnabled,
                    };
                });
                onPatchChange({
                    key: 'excBands',
                    value: bands,
                    changedParams: bands.flatMap((band, bandIndex) => {
                        const previousBand = patch.excBands[bandIndex];
                        const changedParams: Array<{ bandIndex: number; field: 'drive' | 'enabled' }> = [];
                        if (previousBand?.drive !== band.drive) {
                            changedParams.push({ bandIndex, field: 'drive' as const });
                        }
                        if (previousBand?.enabled !== band.enabled) {
                            changedParams.push({ bandIndex, field: 'enabled' as const });
                        }
                        return changedParams;
                    }),
                    isTransient,
                });
            }}
            min={PROOF_PATCH_RANGES.excBand.drive[0]}
            max={PROOF_PATCH_RANGES.excBand.drive[1]}
            step={0.01}
            defaultValue={0}
            bypassed={patch.excBypassed}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
        />
    );
};

const ProofLimiterStageKnobs = ({
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofStageKnobGroupProps): ReactElement => (
    <>
        <ProofChainKnob
            caption="Ceiling"
            ariaLabel="Master limiter ceiling"
            displayValue={`${formatSignedDb(patch.limCeiling)} dBTP`}
            value={patch.limCeiling}
            onChange={(value, isTransient) => onPatchChange({ key: 'limCeiling', value, isTransient })}
            min={PROOF_PATCH_RANGES.limCeiling[0]}
            max={PROOF_PATCH_RANGES.limCeiling[1]}
            step={0.1}
            defaultValue={-1}
            bypassed={patch.limBypassed}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
        />
        <ProofChainKnob
            caption="Release"
            ariaLabel="Limiter Release"
            displayValue={`${Math.round(patch.limRelease)} ms`}
            value={patch.limRelease}
            onChange={(value, isTransient) => onPatchChange({ key: 'limRelease', value, isTransient })}
            min={PROOF_PATCH_RANGES.limRelease[0]}
            max={PROOF_PATCH_RANGES.limRelease[1]}
            step={1}
            defaultValue={100}
            bypassed={patch.limBypassed}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
        />
    </>
);

/** Renders the knob group for one module in Proof's Chain row. */
export const ProofChainStageKnobs = ({
    moduleIdx,
    patch,
    gestureOwner,
    gestureAuthority,
    onPatchChange,
}: ProofStageKnobGroupProps & { moduleIdx: number }): ReactElement => {
    if (moduleIdx === 0) {
        return (
            <ProofEqStageKnobs
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (moduleIdx === 1) {
        return (
            <ProofDynStageKnobs
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (moduleIdx === 2) {
        return (
            <ProofImagerStageKnobs
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    if (moduleIdx === 3) {
        return (
            <ProofExciterStageKnobs
                patch={patch}
                gestureOwner={gestureOwner}
                gestureAuthority={gestureAuthority}
                onPatchChange={onPatchChange}
            />
        );
    }
    return (
        <ProofLimiterStageKnobs
            patch={patch}
            gestureOwner={gestureOwner}
            gestureAuthority={gestureAuthority}
            onPatchChange={onPatchChange}
        />
    );
};
