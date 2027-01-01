/**
 * SampleRow — single sample file entry with preview, favorite, drag-to-timeline.
 */
import { type ReactElement, useId } from 'react';

import { Star, SearchCode, AlertTriangle, Plus, Check } from 'lucide-react';

import { BROWSER_ROW_EDGE_CLASS_NAME, BROWSER_ROW_HOVER_CLASS_NAME } from '#/components/daw/DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type SampleRecord, isBrowserDecodeRisky } from '../../models/LibraryTypes';
import { sampleKeyLabel } from '../../models/SampleKeyLabel';
import { formatSampleLength } from '../../models/SamplePlayerText';
import { fitsSong, type SampleSongFit } from '../../models/SampleSongFit';
import { useVisibleRequest, type VisibleRequest } from '../hooks/useVisibleRequest';

import { SampleWaveform } from './SampleWaveform';
import { sourceBpmMessage, type SourceBpmStatus } from './sourceBpmStatus';

/** The preview glyphs: a play triangle and a stop square on the same 10-unit box. */
const PLAY_PATH = 'M2 .8V9.2L9 5z';
const STOP_PATH = 'M1.5 1.5h7v7h-7z';

const FIT_TEXT_CLASS_NAME = 'text-foreground';
const NO_FIT_TEXT_CLASS_NAME = 'text-text-tertiary';

/** With no tempo, key or fit mark beside it, the name runs on to the row's right edge. */
const SAMPLE_NAME_CLASS_NAME = cn(
    'block truncate text-xs',
    // The right column and the space before it.
    'group-has-[[data-sample-marks]:empty]:-mr-[66px]',
    // The decode warning and its gap on top of that.
    'group-has-[[data-sample-marks]:empty]:group-has-[[data-sample-warning]]:-mr-[80px]',
    // A name with no waveform under it keeps that room, so it stays clear of the length.
    'group-has-[[data-sample-marks]:empty]:only:mb-[17px]',
    // Room for the row actions, on the same three conditions that show them.
    'group-has-[[data-sample-marks]:empty]:group-hover:pr-8',
    'group-has-[[data-sample-marks]:empty]:group-has-[button:focus-visible]:pr-8',
    'group-has-[[data-sample-marks]:empty]:group-has-[[data-sample-row-action]:focus]:pr-8'
);

type SampleRowProps = {
    sample: SampleRecord;
    /** How this sample's tempo and key compare with the song. */
    songFit: SampleSongFit;
    /** `expected` holds room for them. Without either the name is drawn alone. */
    peaks?: readonly number[] | 'expected';
    /** Asks for the peaks while the row is in view. */
    peaksRequest?: VisibleRequest;
    isPlaying: boolean;
    /** The player under the list shows this sample's figures. */
    isShownInPlayer: boolean;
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
            // As wide as a browser row's glyph, with the same space to the name.
            'size-4 mr-2 rounded flex items-center justify-start shrink-0 transition-colors',
            isPlaying ? 'text-[var(--color-accent-peach)]' : 'text-text-tertiary hover:text-foreground'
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
        <svg viewBox="0 0 10 10" width="9" height="9" fill="currentColor" aria-hidden="true">
            <path d={isPlaying ? STOP_PATH : PLAY_PATH} />
        </svg>
    </Button>
);

type SampleRowFavoriteButtonProps = {
    displayName: string;
    favorite: boolean;
    actionTabIndex?: number;
    onToggleFavorite: () => void;
};

const SampleRowFavoriteButton = ({
    displayName,
    favorite,
    actionTabIndex,
    onToggleFavorite,
}: SampleRowFavoriteButtonProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        tabIndex={actionTabIndex}
        data-sample-row-action
        aria-pressed={favorite}
        aria-label={favorite ? `Remove ${displayName} from favorites` : `Add ${displayName} to favorites`}
        className={cn(
            'size-3 shrink-0 opacity-0 group-hover:opacity-100 group-has-[button:focus-visible]:opacity-100 group-has-[[data-sample-row-action]:focus]:opacity-100 focus:opacity-100 transition-opacity',
            favorite && 'opacity-100'
        )}
        onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite();
        }}
    >
        <Star className={cn('size-3', favorite ? 'text-lit fill-lit' : 'text-muted-foreground')} />
    </Button>
);

type SampleRowMetadataProps = {
    sample: SampleRecord;
    songFit: SampleSongFit;
    actionTabIndex?: number;
    onToggleFavorite: () => void;
};

/**
 * Tempo and key over the length, with the favorite star beside the length. On hover/focus the first line
 * gives way to the action overlay, so this column never widens for the actions.
 */
const SampleRowMetadata = ({
    sample,
    songFit,
    actionTabIndex,
    onToggleFavorite,
}: SampleRowMetadataProps): ReactElement => {
    const bpm = sample.analysis?.bpm;
    const storedKey = sample.analysis?.key;
    const tempoClassName = songFit.tempoFits ? FIT_TEXT_CLASS_NAME : NO_FIT_TEXT_CLASS_NAME;
    const keyClassName = songFit.keyFits ? FIT_TEXT_CLASS_NAME : NO_FIT_TEXT_CLASS_NAME;
    const { durationSec } = sample.format;
    let lengthText: string | undefined;
    if (durationSec) {
        lengthText = formatSampleLength(durationSec);
    }
    return (
        <span className="flex w-[58px] shrink-0 flex-col items-end gap-[3px] text-[11px] leading-[14px] tabular-nums">
            <span
                data-sample-marks
                className="flex h-3.5 items-center gap-[3px] whitespace-nowrap group-hover:invisible group-has-[button:focus-visible]:invisible group-has-[[data-sample-row-action]:focus]:invisible"
            >
                {fitsSong(songFit) ? (
                    <span
                        role="img"
                        aria-label="Fits the song's tempo and key"
                        className="mr-px flex text-text-secondary"
                    >
                        <Check aria-hidden="true" className="size-[11px]" />
                    </span>
                ) : null}
                {bpm ? <span className={tempoClassName}>{Math.round(bpm)}</span> : null}
                {storedKey ? <span className={keyClassName}>{sampleKeyLabel(storedKey).symbol}</span> : null}
            </span>
            <span className="flex h-3.5 items-center gap-1.5 text-text-tertiary">
                <SampleRowFavoriteButton
                    displayName={sample.displayName}
                    favorite={sample.favorite}
                    actionTabIndex={actionTabIndex}
                    onToggleFavorite={onToggleFavorite}
                />
                {lengthText ? <span>{lengthText}</span> : null}
            </span>
        </span>
    );
};

type SampleRowActionsProps = {
    displayName: string;
    actionTabIndex?: number;
    onAddToTrack?: () => void;
    onFindSimilar: () => void;
};

/**
 * Actions that float over the tempo and key instead of reserving width. Hidden, they take no pointer hits
 * (so what is beneath keeps its clicks) but stay Tab-focusable; keyboard focus on any row button, or any
 * focus on an action itself, reveals them (a Play click must not).
 */
const SampleRowActions = ({
    displayName,
    actionTabIndex,
    onAddToTrack,
    onFindSimilar,
}: SampleRowActionsProps): ReactElement => (
    <span className="pointer-events-none absolute right-2.5 top-1.5 flex h-3.5 items-center gap-1 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[button:focus-visible]:pointer-events-auto group-has-[button:focus-visible]:opacity-100 group-has-[[data-sample-row-action]:focus]:pointer-events-auto group-has-[[data-sample-row-action]:focus]:opacity-100 transition-opacity">
        {/* Add to track — keyboard/non-pointer alternative to drag-to-timeline */}
        {onAddToTrack ? (
            <Button
                variant="bare"
                size="bare"
                type="button"
                tabIndex={actionTabIndex}
                data-sample-row-action
                aria-label={`Add ${displayName} to track`}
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
            aria-label={`Find samples similar to ${displayName}`}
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
);

/**
 * Flags the formats the browser commonly cannot decode, so a failed preview is explained up front; the
 * desktop build decodes them.
 */
const SampleRowDecodeWarning = ({ ext }: { ext: string }): ReactElement => (
    <span
        data-sample-warning
        title={`${ext.toUpperCase()} may not preview in your browser`}
        // Beside the length when the name runs through the line above.
        className="shrink-0 group-has-[[data-sample-marks]:empty]:mb-2 group-has-[[data-sample-marks]:empty]:self-end"
    >
        <AlertTriangle className="size-2.5 text-state-warning" />
    </span>
);

type SampleRowKeyHandlers = {
    onClick: () => void;
    onKeyDown?: (e: React.KeyboardEvent) => void;
};

/**
 * Arrow navigation belongs to the parent listbox and applies wherever focus sits in the row. Enter and Space
 * preview only from the option itself: a focused button inside it handles its own activation, so acting here
 * too would fire twice.
 */
function handleRowKeyDown(e: React.KeyboardEvent, { onClick, onKeyDown }: SampleRowKeyHandlers): void {
    if (e.key !== 'Enter' && e.key !== ' ') {
        onKeyDown?.(e);
        return;
    }
    if (e.target === e.currentTarget) {
        e.preventDefault();
        onClick();
    }
}

/** The tooltip carries the extension and size, which the row does not draw. */
function sampleRowTooltip(sample: SampleRecord): string {
    const details = [sample.ext.toUpperCase(), formatSize(sample.sync.sizeBytes)].filter(Boolean).join(', ');
    return details ? `${sample.relativePath}\n${details}` : sample.relativePath;
}

function songFitPhrase(songFit: SampleSongFit): string | undefined {
    if (fitsSong(songFit)) {
        return "fits the song's tempo and key";
    }
    if (songFit.tempoFits) {
        return "fits the song's tempo";
    }
    if (songFit.keyFits) {
        return "fits the song's key";
    }
    return undefined;
}

/** The row's accessible name. An option hides its content from screen readers, so the marks are named here. */
function sampleRowName(sample: SampleRecord, songFit: SampleSongFit): string {
    const bpm = sample.analysis?.bpm;
    const storedKey = sample.analysis?.key;
    const parts = [
        `Sample ${sample.displayName}`,
        bpm ? `${Math.round(bpm)} BPM` : undefined,
        storedKey ? sampleKeyLabel(storedKey).spoken : undefined,
        songFitPhrase(songFit),
        sample.favorite ? 'favorite' : undefined,
    ];
    return parts.filter(Boolean).join(', ');
}

/** The row's ground and its name's colour, which the name inherits: every other text in the row sets its own. */
function rowFillClassName(isOn: boolean): string {
    if (isOn) {
        return 'bg-choice-fill daw-forced-on text-text-primary';
    }
    return cn(BROWSER_ROW_HOVER_CLASS_NAME, 'text-text-name hover:text-text-primary');
}

type SampleRowNameProps = {
    name: string;
    peaks: SampleRowProps['peaks'];
    peaksRequest: VisibleRequest | undefined;
    playing: boolean;
};

function SampleRowName({ name, peaks, peaksRequest, playing }: SampleRowNameProps): ReactElement {
    const ref = useVisibleRequest<HTMLSpanElement>(peaksRequest);
    return (
        <span ref={ref} className="mr-1 min-w-0 flex-1">
            <span className={SAMPLE_NAME_CLASS_NAME}>{name}</span>
            {peaks ? <SampleWaveform size="row" peaks={peaks} playing={playing} /> : null}
        </span>
    );
}

export const SampleRow = ({
    sample,
    songFit,
    peaks,
    peaksRequest,
    isPlaying,
    isShownInPlayer,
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
    const isCursor = tabIndex === 0;
    const fillClassName = rowFillClassName(isPlaying || isShownInPlayer);

    return (
        <Row
            gap={1}
            className={cn(
                'h-11 relative cursor-grab active:cursor-grabbing group',
                BROWSER_ROW_EDGE_CLASS_NAME,
                fillClassName,
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
            role="option"
            aria-selected={isCursor}
            aria-describedby={description ? descriptionId : undefined}
            onFocus={onFocus}
            aria-label={sampleRowName(sample, songFit)}
            tabIndex={tabIndex}
            draggable
            onDragStart={onDragStart}
            onClick={onClick}
            onKeyDown={(e) => handleRowKeyDown(e, { onClick, onKeyDown })}
            title={sampleRowTooltip(sample)}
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

            <SampleRowName name={sample.displayName} peaks={peaks} peaksRequest={peaksRequest} playing={isPlaying} />

            {showBrowserDecodeWarnings && isBrowserDecodeRisky(sample.ext) ? (
                <SampleRowDecodeWarning ext={sample.ext} />
            ) : null}

            {/* Before the metadata so Tab reaches these actions ahead of the favorite star. */}
            <SampleRowActions
                displayName={sample.displayName}
                actionTabIndex={actionTabIndex}
                onAddToTrack={onAddToTrack}
                onFindSimilar={onFindSimilar}
            />
            <SampleRowMetadata
                sample={sample}
                songFit={songFit}
                actionTabIndex={actionTabIndex}
                onToggleFavorite={onToggleFavorite}
            />
        </Row>
    );
};
