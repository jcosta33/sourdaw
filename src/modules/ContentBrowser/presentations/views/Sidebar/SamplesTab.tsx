import { type ReactElement } from 'react';

import { Folder, Star, Upload } from 'lucide-react';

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
import { type SampleItem } from '../../components/Sidebar/sidebarConstants';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

type SamplesTabProps = {
    samples: SampleItem[];
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    onImport: () => void;
    preview: PreviewHandle;
};

/** The category every imported sample gets; alone, it needs no heading. */
const DEFAULT_IMPORT_CATEGORY = 'Imported';

export const SamplesTab = ({
    samples,
    favorites,
    onToggleFavorite,
    onImport,
    preview,
}: SamplesTabProps): ReactElement => {
    const categories = [...new Set(samples.map((state) => state.category))];
    const onlyDefaultCategory = categories.length === 1 && categories[0] === DEFAULT_IMPORT_CATEGORY;

    return (
        <Stack gap={2} grow>
            <Row justify="between" className="h-6 px-1">
                <span className="text-[11px] text-muted-foreground">
                    {samples.length} {samples.length === 1 ? 'sample' : 'samples'}
                </span>
                <LatchButton size="sm" className="h-5 gap-1 text-[10px]" onClick={onImport}>
                    Import
                </LatchButton>
            </Row>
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
            {categories.map((cat) => (
                <div key={cat}>
                    {onlyDefaultCategory ? null : (
                        <Row gap={1} className="h-6 px-1">
                            <Folder className="size-3 text-muted-foreground" />
                            <span className="text-[10px] font-medium text-muted-foreground uppercase">{cat}</span>
                        </Row>
                    )}
                    {samples
                        .filter((state) => state.category === cat)
                        .map((sample) => (
                            <div
                                key={sample.id}
                                draggable
                                className={cn('group rounded-sm hover:bg-choice-fill-hover', FORCED_EDGE_CLASS_NAME)}
                                onDragStart={(event) => {
                                    const data = {
                                        name: sample.name,
                                        id: sample.id,
                                        duration: sample.duration,
                                        audioBufferId: sample.audioBufferId,
                                        durationSeconds: sample.durationSeconds,
                                    };
                                    event.dataTransfer.setData(SAMPLE_DRAG_MIME_TYPE, JSON.stringify(data));
                                    event.dataTransfer.effectAllowed = 'copy';
                                }}
                                title="Drag to timeline or click to add"
                            >
                                <Row gap={2} className="h-7 cursor-grab px-1 active:cursor-grabbing">
                                    <PreviewButton
                                        isPlaying={preview.playingId === sample.id}
                                        itemName={sample.name}
                                        onPlay={() => {
                                            const buffer = sample.audioBufferId
                                                ? getCachedAudioBuffer({ bufferId: sample.audioBufferId })
                                                : undefined;
                                            if (buffer) {
                                                preview.play(sample.id, buffer);
                                            } else {
                                                preview.playTone(sample.id, 261.63, 0.5);
                                            }
                                        }}
                                        onStop={preview.stop}
                                    />
                                    <Button
                                        variant="bare"
                                        size="sm"
                                        type="button"
                                        className={cn(
                                            'min-w-0 flex-1 justify-start truncate text-left text-caption focus-visible:ring-inset',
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
                                        {sample.name}
                                    </Button>
                                    <span className="shrink-0 font-mono tabular-nums text-[10px] text-muted-foreground">
                                        {sample.duration}
                                    </span>
                                    <Button
                                        variant="bare"
                                        size="bare"
                                        type="button"
                                        className={cn(
                                            'size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100',
                                            favorites.has(sample.id) && 'opacity-100'
                                        )}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onToggleFavorite(sample.id);
                                        }}
                                        aria-label={
                                            favorites.has(sample.id)
                                                ? `Remove ${sample.name} from favorites`
                                                : `Add ${sample.name} to favorites`
                                        }
                                    >
                                        <Star
                                            className={cn(
                                                'size-3',
                                                favorites.has(sample.id)
                                                    ? 'text-[var(--color-accent-peach)] fill-[var(--color-accent-peach)]'
                                                    : 'text-muted-foreground'
                                            )}
                                        />
                                    </Button>
                                </Row>
                            </div>
                        ))}
                </div>
            ))}
            <p className="mt-auto px-1 text-[11px] text-muted-foreground">Drop audio files here, or use Import.</p>
        </Stack>
    );
};
