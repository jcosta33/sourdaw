import { type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { type ExportNormalization, MAX_EXPORT_TARGET_LUFS, MIN_EXPORT_TARGET_LUFS } from '../../models/ExportSettings';

type LoudnessFieldProps = {
    id: string;
    label: string;
    unit: string;
    min: number;
    max: number;
    value: number;
    disabled: boolean;
    onValueChange: (value: number) => void;
};

const LoudnessField = ({
    id,
    label,
    unit,
    min,
    max,
    value,
    disabled,
    onValueChange,
}: LoudnessFieldProps): ReactElement => (
    <div className="min-w-0">
        <label htmlFor={id} className="mb-1 block text-dense text-muted-foreground">
            {label}
        </label>
        <div className="flex items-center gap-2">
            <DawCompactInput
                id={id}
                className="flex-1"
                type="number"
                min={min}
                max={max}
                step={0.1}
                value={value}
                disabled={disabled}
                aria-describedby={`${id}-unit export-loudness-help`}
                onChange={(event) => {
                    if (event.target.value === '') {
                        return;
                    }
                    onValueChange(Number(event.target.value));
                }}
            />
            <span id={`${id}-unit`} className="shrink-0 text-dense text-muted-foreground">
                {unit}
            </span>
        </div>
    </div>
);

type ExportLoudnessFieldsProps = {
    normalization: ExportNormalization;
    targetLufs: number;
    ceilingDbTp: number;
    exporting: boolean;
    onTargetLufsChange: (value: number) => void;
    onCeilingDbTpChange: (value: number) => void;
};

const ExportLoudnessFields = ({
    normalization,
    targetLufs,
    ceilingDbTp,
    exporting,
    onTargetLufsChange,
    onCeilingDbTpChange,
}: ExportLoudnessFieldsProps): ReactElement => (
    <>
        <div className="mt-3 grid gap-x-4 gap-y-3 sm:grid-cols-2">
            {normalization === 'r128' ? (
                <LoudnessField
                    id="export-target-loudness"
                    label="Target loudness"
                    unit="LUFS"
                    min={MIN_EXPORT_TARGET_LUFS}
                    max={MAX_EXPORT_TARGET_LUFS}
                    value={targetLufs}
                    disabled={exporting}
                    onValueChange={onTargetLufsChange}
                />
            ) : null}
            <LoudnessField
                id="export-true-peak-ceiling"
                label="True peak ceiling"
                unit="dBTP"
                min={-20}
                max={0}
                value={ceilingDbTp}
                disabled={exporting}
                onValueChange={onCeilingDbTpChange}
            />
        </div>
        <p id="export-loudness-help" className="mt-2 text-dense text-muted-foreground/70">
            {normalization === 'r128'
                ? `Measures programme loudness and inter-sample peaks, then applies one gain to reach ${targetLufs} LUFS without exceeding ${ceilingDbTp} dBTP.`
                : 'No loudness gain is applied in As mixed. The true peak ceiling applies only when loudness normalization is selected.'}
        </p>
    </>
);

type ExportFidelityLoudnessProps = {
    normalization: ExportNormalization;
    targetLufs: number;
    ceilingDbTp: number;
    exporting: boolean;
    onNormalizationChange: (value: ExportNormalization) => void;
    onTargetLufsChange: (value: number) => void;
    onCeilingDbTpChange: (value: number) => void;
};

export const ExportFidelityLoudness = ({
    normalization,
    targetLufs,
    ceilingDbTp,
    exporting,
    onNormalizationChange,
    onTargetLufsChange,
    onCeilingDbTpChange,
}: ExportFidelityLoudnessProps): ReactElement => (
    <div className="col-span-2">
        <DawEyebrowLabel size="sm" className="mb-2 block text-foreground">
            Loudness
        </DawEyebrowLabel>
        <DawKeySlot>
            {(
                [
                    { value: 'off', label: 'As mixed' },
                    { value: 'r128', label: `${targetLufs} LUFS` },
                ] as const
            ).map((option) => (
                <Button
                    key={option.value}
                    variant="segment"
                    size="sm"
                    aria-pressed={normalization === option.value}
                    onClick={() => onNormalizationChange(option.value)}
                    disabled={exporting}
                >
                    {option.label}
                </Button>
            ))}
        </DawKeySlot>
        <ExportLoudnessFields
            normalization={normalization}
            targetLufs={targetLufs}
            ceilingDbTp={ceilingDbTp}
            exporting={exporting}
            onTargetLufsChange={onTargetLufsChange}
            onCeilingDbTpChange={onCeilingDbTpChange}
        />
    </div>
);
