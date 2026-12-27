import { type ReactElement } from 'react';

import { DawChooserCard } from '#/components/daw/DawChooserCard';
import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { FORMAT_OPTIONS } from './exportDialogText';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

const PodcastMetadataFields = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => (
    <Stack gap={2}>
        <p className="text-dense text-text-tertiary">
            Loudness and peak targets apply before encoding. MP3 encoding can alter peaks.
        </p>
        <DawCompactInput
            aria-label="Episode title"
            placeholder="Episode title"
            disabled={exporting}
            value={draft.podcastMetadata.title}
            onChange={(event) => draft.setPodcastMetadata({ ...draft.podcastMetadata, title: event.target.value })}
        />
        <DawCompactInput
            aria-label="Artist"
            placeholder="Artist"
            disabled={exporting}
            value={draft.podcastMetadata.artist}
            onChange={(event) => draft.setPodcastMetadata({ ...draft.podcastMetadata, artist: event.target.value })}
        />
        <DawCompactInput
            aria-label="Description"
            placeholder="Description"
            disabled={exporting}
            value={draft.podcastMetadata.description}
            onChange={(event) =>
                draft.setPodcastMetadata({ ...draft.podcastMetadata, description: event.target.value })
            }
        />
    </Stack>
);

export const DeliveryTargetsSection = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => {
    const optionNameClassName = exporting ? 'text-label-unavailable' : undefined;
    return (
        <DawDialogSection title="Delivery targets">
            <DawCompactSelect
                aria-label="Delivery preset"
                size="md"
                value={draft.deliveryPreset}
                disabled={exporting}
                onChange={(event) => draft.selectDeliveryPreset(event.target.value)}
            >
                <option value="custom">Custom</option>
                {draft.deliveryPresets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                        {preset.name}
                    </option>
                ))}
            </DawCompactSelect>
            <Stack gap={2} className="mt-2">
                {draft.deliveryPresets.map((preset) => (
                    <Row as="label" key={preset.id} gap={2} className="text-dense">
                        <DawCompactCheckbox
                            aria-label={`Export ${preset.name}`}
                            checked={draft.selectedTargetIds.includes(preset.id)}
                            disabled={exporting}
                            onChange={() => draft.toggleDeliveryTarget(preset.id)}
                        />
                        <span className={optionNameClassName}>{preset.name}</span>
                    </Row>
                ))}
            </Stack>
            {draft.activeFactory ? (
                <>
                    <p className="mt-2 text-dense text-text-tertiary">{draft.activeFactory.description}</p>
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={exporting}
                        onClick={draft.resetDeliveryTarget}
                    >
                        Reset this target
                    </Button>
                </>
            ) : null}
            <p className="mt-2 text-dense text-text-tertiary">
                {draft.channels === 2 ? 'Stereo (2 channels)' : 'Mono (1 channel)'}
            </p>
            {draft.deliveryPreset === 'podcast-rss-mp3' ? (
                <PodcastMetadataFields draft={draft} exporting={exporting} />
            ) : null}
        </DawDialogSection>
    );
};

export const LoudnessReportsSection = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => {
    const optionNameClassName = exporting ? 'text-label-unavailable' : undefined;
    return (
        <DawDialogSection
            title="Loudness reports"
            detail="Stems, WAV only: a .loudness.json beside each stem measures the exact file written."
        >
            <Row as="label" gap={2} className="text-dense">
                <DawCompactCheckbox
                    aria-label="WAV loudness reports"
                    checked={draft.includeWavLoudnessReports}
                    disabled={exporting}
                    onChange={(event) => draft.setIncludeWavLoudnessReports(event.target.checked)}
                />
                <span className={optionNameClassName}>WAV loudness reports</span>
            </Row>
        </DawDialogSection>
    );
};

export const FormatsSection = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => (
    <DawDialogSection title="Ingredients">
        <Grid cols={3} gap={2}>
            {FORMAT_OPTIONS.map((freq) => {
                const active = draft.formats.has(freq.value);
                return (
                    <DawChooserCard
                        type="button"
                        key={freq.value}
                        data-testid={`export-format-${freq.value}`}
                        title={freq.label}
                        description={freq.desc}
                        compact
                        active={active}
                        selection="multi-select"
                        onClick={() => draft.toggleFormat(freq.value)}
                        role="checkbox"
                        aria-checked={active}
                        disabled={exporting}
                    />
                );
            })}
        </Grid>
    </DawDialogSection>
);
