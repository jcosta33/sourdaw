/**
 * SampleRow — single sample file entry with preview, favorite, drag-to-timeline.
 */
import { type ReactElement, useId } from 'react';

import { Star, SearchCode, AlertTriangle, Plus } from 'lucide-react';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type SampleRecord, isBrowserDecodeRisky } from '../../models/LibraryTypes';

import { sourceBpmMessage, type SourceBpmStatus } from './LibraryAuditionControls';

type SampleRowProps = {
    sample: SampleRecord;
    isPlaying: boolean;
    sourceBpmStatus?: SourceBpmStatus;
    onFocus?: () => void;
    actionTabIndex?: number;
    showBrowserDecodeWarnings: boolean;
    onPlay: () => void;
    onStop: () => void;
    onToggleFavorite: () => void;
    onFindSimilar: () => void;
    onDragStart: (e: React.DragEvent) => void;
    onClick: () => void;
    /**
     * Keyboard/non-pointer alternative to drag-to-timeline. When provided, an
     * "Add to track" button is rendered so the sample can be placed without a
     * pointer drag.
     */
    onAddToTrack?: () => void;
    /** Roving tabindex within the listbox: 0 for the active option, -1 otherwise. */
    tabIndex?: number;
    /** Listbox keyboard handler (arrow navigation) forwarded from the parent. */
    onKeyDown?: (e: React.KeyboardEvent) => void;
};

function formatDuration(sec?: number): string {
    if (!sec) {
        return '';
    }
    const totalSeconds = Math.round(sec);
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatSize(bytes?: number): string {
    if (!bytes) {
        return '';
    }
    if (bytes < 1024) {
        return `${bytes}B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(0)}KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

type SampleRowPreviewButtonProps = {
    displayName: string;
    isPlaying: boolean;
    descriptionId?: string;
    actionTabIndex?: number;
    onPlay: () => void;
    onStop: () => void;
};

const SampleRowPreviewButton = ({
    displayName,
    isPlaying,
    descriptionId,
    actionTabIndex,
    onPlay,
    onStop,
}: SampleRowPreviewButtonProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        tabIndex={actionTabIndex}
        aria-label={isPlaying ? `Stop ${displayName}` : `Play ${displayName}`}
        aria-describedby={!isPlaying ? descriptionId : undefined}
        className={cn(
            'size-3.5 mr-1 rounded flex items-center justify-start shrink-0 transition-colors',
            isPlaying ? 'text-[var(--color-accent-peach)]' : 'text-muted-foreground/40 hover:text-foreground'
        )}
        onClick={(e) => {
            e.stopPropagation();
            if (isPlaying) {
                onStop();
            } else {
                onPlay();
            }
        }}
    >
        {isPlaying ? <span className="text-[8px] font-bold">■</span> : <span className="text-[8px]">▶</span>}
    </Button>
);

type SampleRowMetadataProps = {
    sample: SampleRecord;
    showBrowserDecodeWarnings: boolean;
};

/**
 * Two right-aligned lines: tempo and key over the duration. They take a fixed width, so they show in the
 * narrowest sidebar; extension and size are the optional items a narrow row drops. The decode warning always
 * shows. On hover/focus the cluster gives way to the action overlay so the actions never reserve row width.
 */
const SampleRowMetadata = ({ sample, showBrowserDecodeWarnings }: SampleRowMetadataProps): ReactElement => (
    <span className="flex shrink-0 flex-col items-end leading-tight group-hover:invisible group-has-[button:focus-visible]:invisible group-has-[[data-sample-row-action]:focus]:invisible">
        <span className="flex items-center gap-1">
            <span className="hidden @[14.5rem]:inline text-[8px] text-muted-foreground/30 uppercase shrink-0">
                {sample.ext}
            </span>

            {sample.sync.sizeBytes ? (
                <span className="hidden @[19.5rem]:inline text-[11px] font-sans tabular-nums text-text-tertiary shrink-0">
                    {formatSize(sample.sync.sizeBytes)}
                </span>
            ) : null}

            {/* Format-unsupported badge: in the browser, flag extensions the platform
            commonly cannot decode (AIFF/FLAC/AAC/M4A) so a failed preview is
            explained up front. The native build decodes these, so it is hidden there. */}
            {showBrowserDecodeWarnings && isBrowserDecodeRisky(sample.ext) ? (
                <span title={`${sample.ext.toUpperCase()} may not preview in your browser`} className="shrink-0">
                    <AlertTriangle className="size-2.5 text-amber-500/70" />
                </span>
            ) : null}

            {/* BPM & Key metadata (G1) */}
            {sample.analysis?.bpm ? (
                <span className="text-[11px] font-sans tabular-nums text-foreground shrink-0">
                    {Math.round(sample.analysis.bpm)}
                </span>
            ) : null}
            {sample.analysis?.key ? (
                <span className="text-[11px] font-sans tabular-nums text-foreground shrink-0">
                    {sample.analysis.key}
                </span>
            ) : null}
        </span>

        {sample.format.durationSec ? (
            <span className="text-[11px] font-sans tabular-nums text-text-tertiary shrink-0">
                {formatDuration(sample.format.durationSec)}
            </span>
        ) : null}
    </span>
);

export const SampleRow = ({
    sample,
    isPlaying,
    sourceBpmStatus,
    onFocus,
    actionTabIndex,
    showBrowserDecodeWarnings,
    onPlay,
    onStop,
    onToggleFavorite,
    onFindSimilar,
    onDragStart,
    onClick,
    onAddToTrack,
    tabIndex = -1,
    onKeyDown,
}: SampleRowProps): ReactElement => {
    const descriptionId = useId();
    const description = sourceBpmMessage(sourceBpmStatus);
    return (
        <Row
            gap={1}
            className={cn(
                'h-7 rounded px-1 hover:bg-choice-fill-hover relative cursor-grab active:cursor-grabbing group',
                isPlaying && 'bg-choice-fill',
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
            role="option"
            aria-selected={tabIndex === 0}
            aria-describedby={description ? descriptionId : undefined}
            onFocus={onFocus}
            aria-label={`Sample ${sample.displayName}${sample.favorite ? ', favorite' : ''}`}
            tabIndex={tabIndex}
            draggable
            onDragStart={onDragStart}
            onClick={onClick}
            onKeyDown={(e) => {
                // Arrow navigation is delegated to the parent listbox handler and
                // applies wherever focus sits in the row.
                if (e.key !== 'Enter' && e.key !== ' ') {
                    onKeyDown?.(e);
                    return;
                }
                // Enter/Space activate the row's primary action (preview) — but only
                // when the option itself holds focus. When a nested button (play,
                // favorite, …) is focused, let it handle its own activation so we
                // don't double-fire.
                if (e.target === e.currentTarget) {
                    e.preventDefault();
                    onClick();
                }
            }}
            title={sample.relativePath}
        >
            {description ? (
                <span id={descriptionId} className="sr-only">
                    {description}
                </span>
            ) : null}
            <SampleRowPreviewButton
                displayName={sample.displayName}
                isPlaying={isPlaying}
                descriptionId={description ? descriptionId : undefined}
                actionTabIndex={actionTabIndex}
                onPlay={onPlay}
                onStop={onStop}
            />

            <span className="min-w-16 flex-1 text-xs text-foreground truncate">{sample.displayName}</span>
            <SampleRowMetadata sample={sample} showBrowserDecodeWarnings={showBrowserDecodeWarnings} />

            {/* Hover/focus actions float over the metadata at the row's right edge instead
            of reserving width. Hidden, they take no pointer hits (so the metadata beneath keeps
            its clicks) but stay Tab-focusable; keyboard focus on any row button, or any focus on an action itself, reveals them (a Play click must not). */}
            <span className="pointer-events-none absolute inset-y-0 right-5.5 flex items-center gap-1 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[button:focus-visible]:pointer-events-auto group-has-[button:focus-visible]:opacity-100 group-has-[[data-sample-row-action]:focus]:pointer-events-auto group-has-[[data-sample-row-action]:focus]:opacity-100 transition-opacity">
                {/* Add to track — keyboard/non-pointer alternative to drag-to-timeline */}
                {onAddToTrack ? (
                    <Button
                        variant="bare"
                        size="bare"
                        type="button"
                        tabIndex={actionTabIndex}
                        data-sample-row-action
                        aria-label={`Add ${sample.displayName} to track`}
                        className="size-3 shrink-0 text-muted-foreground hover:text-accent-cyan"
                        onClick={(e) => {
                            e.stopPropagation();
                            onAddToTrack();
                        }}
                        title="Add to track"
                    >
                        <Plus className="size-3" />
                    </Button>
                ) : null}

                {/* Find Similar (G2) */}
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    tabIndex={actionTabIndex}
                    data-sample-row-action
                    aria-label={`Find samples similar to ${sample.displayName}`}
                    className="size-3 shrink-0 text-muted-foreground hover:text-accent-cyan"
                    onClick={(e) => {
                        e.stopPropagation();
                        onFindSimilar();
                    }}
                    title="Find similar samples"
                >
                    <SearchCode className="size-3" />
                </Button>
            </span>

            {/* Favorite */}
            <Button
                variant="bare"
                size="bare"
                type="button"
                tabIndex={actionTabIndex}
                data-sample-row-action
                aria-pressed={sample.favorite}
                aria-label={
                    sample.favorite
                        ? `Remove ${sample.displayName} from favorites`
                        : `Add ${sample.displayName} to favorites`
                }
                className={cn(
                    'size-3 shrink-0 opacity-0 group-hover:opacity-100 group-has-[button:focus-visible]:opacity-100 group-has-[[data-sample-row-action]:focus]:opacity-100 focus:opacity-100 transition-opacity',
                    sample.favorite && 'opacity-100'
                )}
                onClick={(e) => {
                    e.stopPropagation();
                    onToggleFavorite();
                }}
            >
                <Star
                    className={cn(
                        'size-3',
                        sample.favorite ? 'text-amber-400 fill-amber-400' : 'text-muted-foreground'
                    )}
                />
            </Button>
        </Row>
    );
};
