import { type ReactElement, useId } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { EXPORT_HEADING_CLASS_NAME } from './ExportDialogDeliverySections';
import { FidelitySettings } from './ExportDialogFidelitySection';
import { FORMAT_OPTIONS, withMinusSignedNumbers } from './exportDialogText';
import { ExportLoudnessHelp } from './ExportFidelityLoudness';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

type IngredientsProps = {
    draft: ExportDialogDraftModel;
    exporting: boolean;
};

/** One row of formats; the draft keeps the last chosen one from being cleared. */
const FormatChoices = ({ draft, exporting }: IngredientsProps): ReactElement => {
    const id = useId();
    return (
        <div role="group" aria-label="Formats" className="flex flex-wrap justify-between gap-y-2">
            {FORMAT_OPTIONS.map((format) => {
                const active = draft.formats.has(format.value);
                const boxId = `${id}-${format.value}`;
                const nameId = `${boxId}-name`;
                const detailId = `${boxId}-detail`;
                return (
                    <label
                        key={format.value}
                        htmlFor={boxId}
                        className={cn(
                            'grid grid-cols-[14px_auto] items-center gap-x-2 gap-y-0.5',
                            active ? 'text-choice' : 'text-choice-idle',
                            exporting && 'text-label-unavailable'
                        )}
                    >
                        <DawCompactCheckbox
                            id={boxId}
                            data-testid={`export-format-${format.value}`}
                            aria-labelledby={`${nameId} ${detailId}`}
                            checked={active}
                            disabled={exporting}
                            onChange={() => draft.toggleFormat(format.value)}
                        />
                        <span id={nameId} className="text-[13px] leading-[18px]">
                            {format.label}
                        </span>
                        <span id={detailId} className="col-start-2 text-caption leading-[15px] text-text-tertiary">
                            {format.desc}
                        </span>
                    </label>
                );
            })}
        </div>
    );
};

const PodcastMetadataFields = ({ draft, exporting }: IngredientsProps): ReactElement => (
    <div className="grid grid-cols-1 gap-2.5 @min-[560px]:grid-cols-3">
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
    </div>
);

export const IngredientsSection = ({ draft, exporting }: IngredientsProps): ReactElement => {
    const headingId = useId();
    const podcast = draft.deliveryPreset === 'podcast-rss-mp3';
    return (
        // Its own container: beside the targets it is narrower than the dialog body by their column.
        <section aria-labelledby={headingId} className="@container flex min-w-0 flex-col">
            <Row justify="between" align="start" gap={3} className="h-[26px]">
                <h2 id={headingId} className={EXPORT_HEADING_CLASS_NAME}>
                    Ingredients
                </h2>
                {draft.activeFactory ? (
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={exporting}
                        onClick={draft.resetDeliveryTarget}
                    >
                        Reset this target
                    </Button>
                ) : null}
            </Row>
            <div className="flex flex-col gap-4">
                <FormatChoices draft={draft} exporting={exporting} />
                <FidelitySettings draft={draft} exporting={exporting} />
            </div>
            <div className="mt-3 flex flex-col gap-3">
                {podcast ? <PodcastMetadataFields draft={draft} exporting={exporting} /> : null}
                <ExportLoudnessHelp draft={draft} />
                {draft.activeFactory ? (
                    <p className="text-caption leading-[15px] text-text-tertiary">
                        {withMinusSignedNumbers(draft.activeFactory.description)}
                    </p>
                ) : null}
                {podcast ? (
                    <p className="text-caption leading-[15px] text-text-tertiary">
                        Loudness and peak targets apply before encoding. MP3 encoding can alter peaks.
                    </p>
                ) : null}
            </div>
        </section>
    );
};
