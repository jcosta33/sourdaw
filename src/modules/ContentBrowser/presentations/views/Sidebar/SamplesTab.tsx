import { type DragEvent, type ReactElement } from 'react';

import { Star, Upload } from 'lucide-react';

import {
    BROWSER_ROW_EDGE_CLASS_NAME,
    BROWSER_ROW_HEIGHT_CLASS_NAME,
    BROWSER_ROW_HOVER_CLASS_NAME,
} from '#/components/daw/DawBrowserRow';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { LatchButton } from '#/components/daw/LatchButton';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { SAMPLE_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { addBrowserSample } from '../../../useCases/addBrowserSample';
import { PreviewButton } from '../../components/Sidebar/PreviewButton';
import { RouteGroup } from '../../components/Sidebar/RouteGroup';
import { type SampleItem } from '../../components/Sidebar/sidebarConstants';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

type SamplesTabProps = {
    samples: SampleItem[];
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    onImport: () => void;
    preview: PreviewHandle;
};

type SampleRowProps = {
    sample: SampleItem;
    isFavorite: boolean;
    onToggleFavorite: (id: string) => void;
    preview: PreviewHandle;
};

/** The category every imported sample gets; alone, it needs no heading. */
const DEFAULT_IMPORT_CATEGORY = 'Imported';

const playSamplePreview = (sample: SampleItem, preview: PreviewHandle): void => {
    const buffer = sample.audioBufferId ? getCachedAudioBuffer({ bufferId: sample.audioBufferId }) : undefined;
    if (buffer) {
        preview.play(sample.id, buffer);
    } else {
        preview.playTone(sample.id, 261.63, 0.5);
    }
};

const writeSampleDragData = (event: DragEvent<HTMLDivElement>, sample: SampleItem): void => {
    const data = {
        name: sample.name,
        id: sample.id,
        duration: sample.duration,
        audioBufferId: sample.audioBufferId,
        durationSeconds: sample.durationSeconds,
    };
    event.dataTransfer.setData(SAMPLE_DRAG_MIME_TYPE, JSON.stringify(data));
    event.dataTransfer.effectAllowed = 'copy';
};

const SampleRow = ({ sample, isFavorite, onToggleFavorite, preview }: SampleRowProps): ReactElement => (
    <div
        draggable
        className={cn('group', BROWSER_ROW_EDGE_CLASS_NAME, BROWSER_ROW_HOVER_CLASS_NAME, FORCED_EDGE_CLASS_NAME)}
        onDragStart={(event) => writeSampleDragData(event, sample)}
        title="Drag to timeline or click to add"
    >
        <Row gap={2} className={cn(BROWSER_ROW_HEIGHT_CLASS_NAME, 'cursor-grab active:cursor-grabbing')}>
            <PreviewButton
                isPlaying={preview.playingId === sample.id}
                itemName={sample.name}
                onPlay={() => playSamplePreview(sample, preview)}
                onStop={preview.stop}
            />
            <Button
                variant="bare"
                size="sm"
                type="button"
                className={cn(
                    'min-w-0 flex-1 justify-start pl-1 text-left text-caption focus-visible:ring-inset',
                    'text-text-name group-hover:text-text-primary',
                    FOCUS_ROW_CLASS_NAME
                )}
                aria-label={`Add ${sample.name} to timeline`}
                onClick={() =>
                    void addBrowserSample({
                        id: sample.id,
                        name: sample.name,
                        audioBufferId: sample.audioBufferId,
                        durationSeconds: sample.durationSeconds,
                    })
                }
            >
                <span className="truncate">{sample.name}</span>
            </Button>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(
                    'size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100',
                    isFavorite && 'opacity-100'
                )}
                onClick={(event) => {
                    event.stopPropagation();
                    onToggleFavorite(sample.id);
                }}
                aria-label={isFavorite ? `Remove ${sample.name} from favorites` : `Add ${sample.name} to favorites`}
            >
                <Star
                    className={cn(
                        'size-3',
                        isFavorite
                            ? 'text-[var(--color-accent-peach)] fill-[var(--color-accent-peach)]'
                            : 'text-muted-foreground'
                    )}
                />
            </Button>
            <span className="shrink-0 font-sans tabular-nums text-[11px] text-text-tertiary">{sample.duration}</span>
        </Row>
    </div>
);

export const SamplesTab = ({
    samples,
    favorites,
    onToggleFavorite,
    onImport,
    preview,
}: SamplesTabProps): ReactElement => {
    const categories = [...new Set(samples.map((state) => state.category))];
    const onlyDefaultCategory = categories.length === 1 && categories[0] === DEFAULT_IMPORT_CATEGORY;

    const renderCategoryRows = (category: string): ReactElement[] =>
        samples
            .filter((state) => state.category === category)
            .map((sample) => (
                <SampleRow
                    key={sample.id}
                    sample={sample}
                    isFavorite={favorites.has(sample.id)}
                    onToggleFavorite={onToggleFavorite}
                    preview={preview}
                />
            ));

    return (
        <Stack gap={2} grow>
            <Row justify="between" className="h-6 pl-1">
                <span className="text-[11px] text-muted-foreground">
                    {samples.length} {samples.length === 1 ? 'sample' : 'samples'}
                </span>
                <LatchButton size="sm" className="h-7 gap-1" onClick={onImport}>
                    Import
                </LatchButton>
            </Row>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                {samples.length === 0 ? (
                    <div className="px-3 py-4">
                        <DawEmptyState
                            compact
                            icon={<Upload className="size-4" />}
                            title="No samples yet"
                            description="Click Import above or drag audio files here."
                        />
                    </div>
                ) : null}
                {categories.map((category) => {
                    const rows = renderCategoryRows(category);
                    if (onlyDefaultCategory) {
                        return <div key={category}>{rows}</div>;
                    }
                    return (
                        <RouteGroup key={category} heading={category} tone="plain" className="pt-[11px]">
                            {rows}
                        </RouteGroup>
                    );
                })}
            </div>
            <p className="px-1 pt-1 text-[11px] text-muted-foreground">Drop audio files here, or use Import.</p>
        </Stack>
    );
};
