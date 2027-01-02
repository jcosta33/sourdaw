import { type DragEvent, type ReactElement } from 'react';

import { Star, Trash2 } from 'lucide-react';

import {
    BROWSER_ROW_EDGE_CLASS_NAME,
    BROWSER_ROW_HEIGHT_CLASS_NAME,
    BROWSER_ROW_HOVER_CLASS_NAME,
} from '#/components/daw/DawBrowserRow';
import { LatchButton } from '#/components/daw/LatchButton';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { SAMPLE_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { addBrowserSample } from '../../../useCases/addBrowserSample';
import { EmptyState } from '../../components/Sidebar/EmptyState';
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
    onPreviewImported: (sample: SampleItem) => boolean;
    onRemove?: (sample: SampleItem) => void;
    status?: 'loading' | 'ready' | 'failed';
    unreadableCount?: number;
};

type SampleRowProps = {
    sample: SampleItem;
    isFavorite: boolean;
    onToggleFavorite: (id: string) => void;
    preview: SamplesTabProps['preview'];
    onRemove?: (sample: SampleItem) => void;
    onPreviewImported: (sample: SampleItem) => boolean;
};

/** The category every imported sample gets; alone, it needs no heading. */
const DEFAULT_IMPORT_CATEGORY = 'Imported';

const playSamplePreview = (
    sample: SampleItem,
    preview: PreviewHandle,
    onPreviewImported: SamplesTabProps['onPreviewImported']
): void => {
    if (onPreviewImported(sample)) {
        return;
    }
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

function SampleFavorite({
    sample,
    isFavorite,
    onToggleFavorite,
}: Pick<SampleRowProps, 'sample' | 'isFavorite' | 'onToggleFavorite'>): ReactElement {
    return (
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
    );
}

const SampleRow = ({
    sample,
    isFavorite,
    onToggleFavorite,
    preview,
    onRemove,
    onPreviewImported,
}: SampleRowProps): ReactElement => (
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
                onPlay={() => playSamplePreview(sample, preview, onPreviewImported)}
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
            <SampleFavorite sample={sample} isFavorite={isFavorite} onToggleFavorite={onToggleFavorite} />
            {onRemove ? (
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`Remove ${sample.name} from Imported`}
                    onClick={() => onRemove(sample)}
                    className="size-4 shrink-0"
                >
                    <Trash2 className="size-3" />
                </Button>
            ) : null}
            <span className="shrink-0 font-sans tabular-nums text-[11px] text-text-tertiary">{sample.duration}</span>
        </Row>
    </div>
);

function ImportedStatus({
    status,
    unreadableCount,
    hasSamples,
}: {
    status: NonNullable<SamplesTabProps['status']>;
    unreadableCount: number;
    hasSamples: boolean;
}): ReactElement {
    return (
        <>
            {unreadableCount > 0 ? (
                <p role="status" className="px-1 text-[11px] text-muted-foreground">
                    Some imported samples could not be read.
                </p>
            ) : null}
            {status === 'loading' ? <EmptyState message="Loading imported samples…" /> : null}
            {status === 'failed' ? (
                <EmptyState message="Could not read imported samples. Reload to try again." />
            ) : null}
            {status === 'ready' && !hasSamples && unreadableCount === 0 ? (
                <EmptyState message="No samples yet" />
            ) : null}
        </>
    );
}

export const SamplesTab = ({
    samples,
    favorites,
    onToggleFavorite,
    onImport,
    preview,
    onRemove,
    status = 'ready',
    unreadableCount = 0,
    onPreviewImported,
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
                    onRemove={onRemove}
                    onPreviewImported={onPreviewImported}
                />
            ));

    const hasSamples = samples.length > 0;

    return (
        <Stack gap={2} grow>
            <Row justify={hasSamples ? 'between' : 'end'} className="h-6 pl-1">
                {hasSamples ? (
                    <span className="text-[11px] text-muted-foreground">
                        {samples.length} {samples.length === 1 ? 'sample' : 'samples'}
                    </span>
                ) : null}
                <LatchButton size="sm" className="h-7 gap-1" onClick={onImport} disabled={status !== 'ready'}>
                    Import
                </LatchButton>
            </Row>
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                <ImportedStatus status={status} unreadableCount={unreadableCount} hasSamples={hasSamples} />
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
            <p className="px-1 pt-1 text-[11px] text-muted-foreground">
                Saved in this app profile. Clearing local data removes copies. Drop files here, or use Import.
            </p>
        </Stack>
    );
};
