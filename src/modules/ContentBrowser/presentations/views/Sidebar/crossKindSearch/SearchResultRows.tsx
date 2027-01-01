import { type KeyboardEvent, type MouseEvent, type ReactElement, useId } from 'react';

import { Check, Plug } from 'lucide-react';

import { BROWSER_ROW_HOVER_CLASS_NAME } from '#/components/daw/DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type CrossKindSearchItem, type SongFitInfo } from './buildSearchSections';

const PLAY_PATH = 'M2 .8V9.2L9 5z';
const STOP_PATH = 'M1.5 1.5h7v7h-7z';
const STAR_PATH = 'M5 .7l1.3 2.7 3 .4-2.2 2.1.5 3L5 7.5 2.4 8.9l.5-3L.7 3.8l3-.4z';

const WAVEFORM_ROW_HEIGHT = 14;
const WAVEFORM_MINIMUM_REACH = 0.5;

function buildWaveformPath(peaks: readonly number[]): string {
    const middle = WAVEFORM_ROW_HEIGHT / 2;
    const reaches = peaks.map((peak) => Math.max(WAVEFORM_MINIMUM_REACH, Math.min(1, peak) * middle));
    const upper = reaches.map((reach, column) => `L${column + 0.5} ${middle - reach}`);
    const lower = reaches.map((reach, column) => `L${column + 0.5} ${middle + reach}`);
    return `M0 ${middle}${upper.join('')}L${peaks.length} ${middle}${lower.reverse().join('')}Z`;
}

export function HighlightMatch({ text, query }: { text: string; query: string }): ReactElement {
    const needle = query.trim();
    if (needle.length === 0) {
        return <>{text}</>;
    }
    const index = text.toLowerCase().indexOf(needle.toLowerCase());
    if (index === -1) {
        return <>{text}</>;
    }
    return (
        <>
            {text.slice(0, index)}
            <span className="text-text-primary">{text.slice(index, index + needle.length)}</span>
            {text.slice(index + needle.length)}
        </>
    );
}

type StandardSearchItem = Exclude<CrossKindSearchItem, { kind: 'library-sample' | 'user-sample' }>;
type SampleSearchItem = Extract<CrossKindSearchItem, { kind: 'library-sample' | 'user-sample' }>;

function readResultSubtitle(item: StandardSearchItem, isActive: boolean, selectedTrackName: string | null): string {
    if (!isActive) {
        return item.subtitle;
    }
    if (selectedTrackName) {
        return `Enter: load onto ${selectedTrackName}`;
    }
    if (item.kind === 'effect-device' || item.kind === 'midi-effect') {
        return 'Select a track to add';
    }
    return 'Enter: create new track';
}

type SearchResultRowProps = {
    item: StandardSearchItem;
    query: string;
    isActive: boolean;
    selectedTrackName: string | null;
    onActivate: () => void;
    onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
    onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
    menuControlsId?: string;
    isMenuExpanded?: boolean;
};

export function SearchResultRow({
    item,
    query,
    isActive,
    selectedTrackName,
    onActivate,
    onContextMenu,
    onKeyDown,
    menuControlsId,
    isMenuExpanded,
}: SearchResultRowProps): ReactElement {
    const optionId = useId();
    const subtitleId = useId();
    const Icon = item.kind === 'external-plugin' ? Plug : item.icon;
    const subtitleText = readResultSubtitle(item, isActive, selectedTrackName);
    const presetRowId = item.kind === 'instrument-preset' && !item.preset.isFactory ? item.preset.id : undefined;

    return (
        <button
            type="button"
            id={optionId}
            data-search-result-id={item.id}
            data-preset-row={presetRowId}
            data-active={isActive ? 'true' : undefined}
            aria-current={isActive ? 'true' : undefined}
            aria-label={item.label}
            aria-describedby={subtitleId}
            aria-expanded={isMenuExpanded ? true : undefined}
            aria-controls={menuControlsId}
            onClick={onActivate}
            onContextMenu={onContextMenu}
            onKeyDown={onKeyDown}
            className={cn(
                'group flex h-10 w-full min-w-0 items-center gap-2 rounded-[4px]',
                'pl-1 pr-2.5 text-left transition-colors',
                isActive ? 'bg-choice-fill daw-forced-on' : BROWSER_ROW_HOVER_CLASS_NAME,
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <Icon
                className="size-4 shrink-0 text-[var(--color-browser-row-glyph)]"
                strokeWidth={1.2}
                aria-hidden="true"
            />
            <span className="grid min-w-0 flex-1">
                <span
                    className={cn(
                        'truncate text-xs leading-[16px]',
                        isActive ? 'text-text-primary' : 'text-text-name group-hover:text-text-primary'
                    )}
                >
                    <HighlightMatch text={item.label} query={query} />
                </span>
                <span
                    id={subtitleId}
                    className="truncate text-[11px] leading-[14px] text-[var(--color-browser-row-meta)]"
                >
                    {subtitleText}
                </span>
            </span>
        </button>
    );
}

function SampleRowWaveform({ peaks, isPlaying }: { peaks: readonly number[]; isPlaying: boolean }): ReactElement {
    return (
        <svg
            viewBox={`0 0 ${peaks.length} ${WAVEFORM_ROW_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden="true"
            className={cn(
                'mt-[3px] block h-3.5 w-full forced-colors:text-[CanvasText]',
                isPlaying ? 'text-lit' : 'text-text-tertiary'
            )}
        >
            <path d={buildWaveformPath(peaks)} fill="currentColor" />
        </svg>
    );
}

type SampleRowMetadataProps = {
    bpm?: number;
    musicalKey?: string;
    durationText?: string;
    favorite: boolean;
    songFit?: SongFitInfo;
};

function SampleFitTopLine({
    bpm,
    musicalKey,
    tempoFits,
    keyFits,
}: {
    bpm?: number;
    musicalKey?: string;
    tempoFits: boolean;
    keyFits: boolean;
}): ReactElement {
    return (
        <span className="flex h-3.5 items-center gap-[3px] whitespace-nowrap">
            {tempoFits && keyFits ? (
                <Check aria-hidden="true" className="mr-px size-[11px] text-text-secondary" />
            ) : null}
            {bpm !== undefined ? (
                <span className={tempoFits ? 'text-foreground' : 'text-text-tertiary'}>{Math.round(bpm)}</span>
            ) : null}
            {musicalKey !== undefined ? (
                <span className={keyFits ? 'text-foreground' : 'text-text-tertiary'}>{musicalKey}</span>
            ) : null}
        </span>
    );
}

function SampleRowMetadata({
    bpm,
    musicalKey,
    durationText,
    favorite,
    songFit,
}: SampleRowMetadataProps): ReactElement {
    const hasTopLine = bpm !== undefined || musicalKey !== undefined;
    const tempoFits = songFit?.tempoFits ?? false;
    const keyFits = songFit?.keyFits ?? false;

    return (
        <span className="flex w-[58px] shrink-0 flex-col items-end gap-[3px] text-[11px] leading-[14px] tabular-nums">
            {hasTopLine ? (
                <SampleFitTopLine bpm={bpm} musicalKey={musicalKey} tempoFits={tempoFits} keyFits={keyFits} />
            ) : null}
            <span className="flex h-3.5 items-center gap-1.5">
                {favorite ? (
                    <svg
                        viewBox="0 0 10 10"
                        width="9"
                        height="9"
                        fill="currentColor"
                        aria-hidden="true"
                        className="text-lit"
                    >
                        <path d={STAR_PATH} />
                    </svg>
                ) : null}
                {durationText ? <span className="text-text-tertiary">{durationText}</span> : null}
            </span>
        </span>
    );
}

type SearchSampleRowProps = {
    item: SampleSearchItem;
    query: string;
    isActive: boolean;
    isPlaying: boolean;
    peaks?: readonly number[];
    onActivate: () => void;
    onTogglePreview: () => void;
};

export function SearchSampleRow({
    item,
    query,
    isActive,
    isPlaying,
    peaks,
    onActivate,
    onTogglePreview,
}: SearchSampleRowProps): ReactElement {
    const optionId = useId();
    const isHighlighted = isActive || isPlaying;
    const hasPeaks = peaks !== undefined && peaks.length > 0;

    return (
        <div
            className={cn(
                'group relative flex h-11 w-full min-w-0 items-center gap-2',
                'rounded-[4px] pl-1 pr-2.5 transition-colors',
                isHighlighted ? 'bg-choice-fill daw-forced-on' : BROWSER_ROW_HOVER_CLASS_NAME
            )}
        >
            <button
                type="button"
                aria-label={isPlaying ? `Stop ${item.label}` : `Play ${item.label}`}
                onClick={(event) => {
                    event.stopPropagation();
                    onTogglePreview();
                }}
                className={cn(
                    'flex w-4 shrink-0 items-center justify-start transition-colors',
                    FOCUS_ROW_CLASS_NAME,
                    isPlaying ? 'text-lit' : 'text-text-tertiary hover:text-foreground'
                )}
            >
                <svg viewBox="0 0 10 10" width="9" height="9" fill="currentColor" aria-hidden="true">
                    <path d={isPlaying ? STOP_PATH : PLAY_PATH} />
                </svg>
            </button>
            <button
                type="button"
                id={optionId}
                data-search-result-id={item.id}
                data-active={isActive ? 'true' : undefined}
                aria-current={isActive ? 'true' : undefined}
                aria-label={item.label}
                onClick={onActivate}
                className={cn(
                    'flex min-w-0 flex-1 items-center gap-2 text-left',
                    FOCUS_ROW_CLASS_NAME,
                    FORCED_EDGE_CLASS_NAME
                )}
            >
                <span className="min-w-0 flex-1 text-left">
                    <span
                        className={cn(
                            'block truncate text-xs leading-[16px]',
                            isHighlighted ? 'text-text-primary' : 'text-text-name group-hover:text-text-primary'
                        )}
                    >
                        <HighlightMatch text={item.label} query={query} />
                    </span>
                    {hasPeaks ? <SampleRowWaveform peaks={peaks} isPlaying={isPlaying} /> : null}
                </span>
                {item.kind === 'library-sample' ? (
                    <SampleRowMetadata
                        bpm={item.bpm}
                        musicalKey={item.musicalKey}
                        durationText={item.durationText}
                        favorite={item.favorite}
                        songFit={item.songFit}
                    />
                ) : (
                    <SampleRowMetadata durationText={item.durationText} favorite={item.favorite} />
                )}
            </button>
        </div>
    );
}

export function ShowAllButton({ count, onClick }: { count: number; onClick: () => void }): ReactElement {
    return (
        <button
            type="button"
            onClick={onClick}
            className={cn(
                'flex h-7 w-full items-center rounded-[4px] pl-7 pr-2.5 text-left',
                'text-xs leading-[16px] text-text-secondary transition-colors',
                BROWSER_ROW_HOVER_CLASS_NAME,
                'hover:text-text-primary',
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
        >
            Show all {count}
        </button>
    );
}
