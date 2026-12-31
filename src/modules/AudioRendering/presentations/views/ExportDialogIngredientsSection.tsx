import { type ReactElement, useId } from 'react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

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
        <div
            role="group"
            aria-label="Format"
            className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-x-4 gap-y-2 @min-[540px]:grid-cols-[repeat(5,auto)] @min-[540px]:justify-between"
        >
            {FORMAT_OPTIONS.map((format) => {
                const active = draft.formats.has(format.value);
                const boxId = `${id}-${format.value}`;
                return (
                    <div key={format.value} className="flex items-center gap-1 justify-self-start">
                        <label
                            htmlFor={boxId}
                            className={cn(
                                'flex items-center gap-2',
                                active ? 'text-choice' : 'text-choice-idle',
                                exporting && 'text-label-unavailable'
                            )}
                        >
                            <DawCompactCheckbox
                                id={boxId}
                                data-testid={`export-format-${format.value}`}
                                checked={active}
                                disabled={exporting}
                                onChange={() => draft.toggleFormat(format.value)}
                            />
                            <span className="text-[13px] leading-[18px] whitespace-nowrap">{format.label}</span>
                        </label>
                        {format.info ? <DawInfoTip about={format.label}>{format.info}</DawInfoTip> : null}
                    </div>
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
    const podcast = draft.deliveryPreset === 'podcast-rss-mp3';
    return (
        // Its own container: beside the targets it is narrower than the dialog body by their column.
        <section className="@container flex min-w-0 flex-col">
            <div className="flex flex-col gap-4">
                <FormatChoices draft={draft} exporting={exporting} />
                <FidelitySettings draft={draft} exporting={exporting} />
            </div>
            <div className="mt-3 flex flex-col gap-3 empty:hidden">
                {podcast ? <PodcastMetadataFields draft={draft} exporting={exporting} /> : null}
                <ExportLoudnessHelp draft={draft} />
                {draft.activeFactory ? (
                    <Row justify="between" align="start" gap={3}>
                        <p className="text-caption leading-[15px] text-text-tertiary">
                            {withMinusSignedNumbers(draft.activeFactory.description)}
                        </p>
                        <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={exporting}
                            onClick={draft.resetDeliveryTarget}
                        >
                            Reset this target
                        </Button>
                    </Row>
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
