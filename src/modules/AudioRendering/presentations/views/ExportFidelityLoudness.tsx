import { type ReactElement } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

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
            <Input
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
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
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
    <div className="col-span-2 rounded-lg border border-border-hairline bg-surface-well/50 p-3">
        <DawEyebrowLabel size="sm" className="mb-2 block font-bold tracking-widest text-muted-foreground/70">
            Loudness
        </DawEyebrowLabel>
        <Row align="stretch" wrap gap={1}>
            {(
                [
                    { value: 'off', label: 'As mixed' },
                    { value: 'r128', label: `${targetLufs} LUFS` },
                ] as const
            ).map((option) => (
                <Button
                    key={option.value}
                    variant="ghost"
                    size="sm"
                    className={`h-6 rounded-md px-2 text-[10px] ${
                        normalization === option.value
                            ? 'bg-surface-raised daw-forced-on text-foreground shadow-sm'
                            : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                    }`}
                    onClick={() => onNormalizationChange(option.value)}
                    disabled={exporting}
                >
                    {option.label}
                </Button>
            ))}
        </Row>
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
