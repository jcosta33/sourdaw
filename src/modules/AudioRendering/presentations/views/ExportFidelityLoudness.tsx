import { type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';

import { type ExportNormalization, MAX_EXPORT_TARGET_LUFS, MIN_EXPORT_TARGET_LUFS } from '../../models/ExportSettings';

import { ExportSegments, ExportSettingRow } from './ExportDialogSettingRow';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

const LOUDNESS_HELP_ID = 'export-loudness-help';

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
    <ExportSettingRow column="right" name={<label htmlFor={id}>{label}</label>}>
        <div className="flex items-center gap-2">
            <DawCompactInput
                id={id}
                className="min-w-0 flex-1"
                type="number"
                min={min}
                max={max}
                step={0.1}
                value={value}
                disabled={disabled}
                aria-describedby={`${id}-unit ${LOUDNESS_HELP_ID}`}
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
    </ExportSettingRow>
);

type LoudnessProps = {
    draft: ExportDialogDraftModel;
    exporting: boolean;
};

export const ExportLoudnessChoice = ({ draft, exporting }: LoudnessProps): ReactElement => (
    <ExportSettingRow column="right" name="Loudness">
        <ExportSegments<ExportNormalization>
            name="Loudness"
            value={draft.normalization}
            segments={[
                { value: 'off', label: 'As mixed' },
                { value: 'r128', label: `${draft.targetLufs} LUFS` },
            ]}
            disabled={exporting}
            fill
            describedBy={LOUDNESS_HELP_ID}
            onChoose={draft.updateNormalization}
        />
    </ExportSettingRow>
);

export const ExportTargetLoudnessField = ({ draft, exporting }: LoudnessProps): ReactElement => (
    <LoudnessField
        id="export-target-loudness"
        label="Target loudness"
        unit="LUFS"
        min={MIN_EXPORT_TARGET_LUFS}
        max={MAX_EXPORT_TARGET_LUFS}
        value={draft.targetLufs}
        disabled={exporting}
        onValueChange={draft.updateTargetLufs}
    />
);

export const ExportCeilingField = ({ draft, exporting }: LoudnessProps): ReactElement => (
    <LoudnessField
        id="export-true-peak-ceiling"
        label="True peak ceiling"
        unit="dBTP"
        min={-20}
        max={0}
        value={draft.ceilingDbTp}
        disabled={exporting}
        onValueChange={draft.updateCeilingDbTp}
    />
);

/** The one explanatory line that stays on screen. */
export const ExportLoudnessHelp = ({ draft }: { draft: ExportDialogDraftModel }): ReactElement => (
    <p id={LOUDNESS_HELP_ID} className="text-caption leading-[15px] text-balance text-text-tertiary">
        {draft.normalization === 'r128'
            ? `Measures programme loudness and inter-sample peaks, then applies one gain to reach ${draft.targetLufs} LUFS without exceeding ${draft.ceilingDbTp} dBTP.`
            : 'No loudness gain is applied in As mixed. The true peak ceiling applies only when loudness normalization is selected.'}
    </p>
);
