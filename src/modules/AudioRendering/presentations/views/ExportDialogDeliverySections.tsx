import { type ReactElement, useId, useState } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { WAV_LOUDNESS_REPORT_REFUSAL } from '../../useCases/audioExport/validateWavLoudnessReportPlan';

import { readExportAudioContext } from './exportDialogDraft';
import { allowsWavLoudnessReports } from './exportDialogTargets';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

type DeliveryProps = {
    draft: ExportDialogDraftModel;
    exporting: boolean;
};

export const EXPORT_HEADING_CLASS_NAME = 'text-[13px] leading-[18px] text-foreground';

/** One delivery target: the box says whether it is exported, the name picks the one being edited. */
const DeliveryTargetRow = ({
    name,
    chosen,
    edited,
    exporting,
    onToggle,
    onEdit,
}: {
    name: string;
    chosen: boolean;
    edited: boolean;
    exporting: boolean;
    onToggle: () => void;
    onEdit: () => void;
}): ReactElement => {
    // The edited target is the chosen entry, a current value, so an export does not quiet its name.
    const exportingNameClassName = edited
        ? 'text-text-secondary forced-colors:text-[CanvasText]'
        : 'text-label-unavailable';
    return (
        <li
            className={cn(
                'flex min-h-[26px] items-center gap-2 rounded-sm pr-1 pl-2',
                edited
                    ? 'bg-choice-fill text-choice forced-colors:outline forced-colors:outline-1'
                    : 'text-choice-idle hover:bg-choice-fill-hover hover:text-choice'
            )}
        >
            <DawCompactCheckbox
                aria-label={`Export ${name}`}
                checked={chosen}
                disabled={exporting}
                onChange={onToggle}
            />
            <Button
                type="button"
                variant="bare"
                size="bare"
                className="min-h-[26px] min-w-0 flex-1 justify-start text-left text-xs whitespace-normal disabled:opacity-100"
                aria-current={edited ? 'true' : undefined}
                disabled={exporting}
                onClick={onEdit}
            >
                <span className={cn('leading-4', exporting && exportingNameClassName)}>{name}</span>
            </Button>
        </li>
    );
};

const LoudnessReportsChoice = ({ draft, exporting }: DeliveryProps): ReactElement => {
    const helpId = useId();
    const allowed = allowsWavLoudnessReports({
        selectedTargetIds: draft.selectedTargetIds,
        customDraft: draft.customDraft,
        targetDrafts: draft.targetDrafts,
        podcastMetadata: draft.podcastMetadata,
        deliveryPresets: draft.deliveryPresets,
        sourceSampleRate: readExportAudioContext()?.sampleRate,
    });
    // A tick the chosen formats no longer fit stays operable, so that it can be cleared.
    const refused = !allowed && !draft.includeWavLoudnessReports;
    const locked = exporting || refused;
    // Disabling a focused box drops the keyboard's place, so a box cleared in focus waits until focus leaves.
    const [clearedInFocus, setClearedInFocus] = useState(false);
    const help = allowed
        ? 'Stems, WAV only: a .loudness.json beside each stem measures the exact file written.'
        : WAV_LOUDNESS_REPORT_REFUSAL;
    return (
        <div className="relative mt-2.5 px-2" title={help}>
            <Row as="label" gap={2} className="h-[26px] text-xs text-foreground">
                <DawCompactCheckbox
                    aria-label="WAV loudness reports"
                    aria-describedby={helpId}
                    checked={draft.includeWavLoudnessReports}
                    disabled={exporting || (refused && !clearedInFocus)}
                    aria-disabled={locked}
                    onBlur={() => setClearedInFocus(false)}
                    onChange={(event) => {
                        const ticked = event.target.checked;
                        if (ticked && !allowed) {
                            return;
                        }
                        setClearedInFocus(!allowed && document.activeElement === event.target);
                        draft.setIncludeWavLoudnessReports(ticked);
                    }}
                />
                <span className={cn(locked && 'text-label-unavailable')}>WAV loudness reports</span>
            </Row>
            <p id={allowed ? undefined : helpId} className="pl-[22px] text-caption leading-[15px] text-text-tertiary">
                {allowed ? 'A .loudness.json beside each WAV stem.' : WAV_LOUDNESS_REPORT_REFUSAL}
            </p>
            {allowed ? (
                <span id={helpId} className="sr-only">
                    {help}
                </span>
            ) : null}
        </div>
    );
};

export const DeliveryTargetsSection = ({ draft, exporting }: DeliveryProps): ReactElement => {
    const headingId = useId();
    return (
        <section aria-labelledby={headingId}>
            <h2 id={headingId} className={cn('h-[26px]', EXPORT_HEADING_CLASS_NAME)}>
                Delivery targets
            </h2>
            <ul aria-labelledby={headingId}>
                {/* Custom is what gets exported while no other box is ticked, so its box ticks itself. */}
                <DeliveryTargetRow
                    name="Custom"
                    chosen={draft.selectedTargetIds.length === 0}
                    edited={draft.deliveryPreset === 'custom'}
                    exporting={exporting}
                    onToggle={() => draft.selectDeliveryPreset('custom')}
                    onEdit={() => draft.selectDeliveryPreset('custom')}
                />
                {draft.deliveryPresets.map((preset) => (
                    <DeliveryTargetRow
                        key={preset.id}
                        name={preset.name}
                        chosen={draft.selectedTargetIds.includes(preset.id)}
                        edited={draft.deliveryPreset === preset.id}
                        exporting={exporting}
                        onToggle={() => draft.toggleDeliveryTarget(preset.id)}
                        onEdit={() => draft.selectDeliveryPreset(preset.id)}
                    />
                ))}
            </ul>
            {draft.mode === 'stems' ? <LoudnessReportsChoice draft={draft} exporting={exporting} /> : null}
        </section>
    );
};
