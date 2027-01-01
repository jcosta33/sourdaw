import { type KeyboardEvent, type MouseEvent, type ReactElement, useId } from 'react';

import { Check, Plug, Star } from 'lucide-react';

import { BROWSER_ROW_HOVER_CLASS_NAME } from '#/components/daw/DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type MenuOwnerAttributes, PreviewButton } from '../../../components/Sidebar/PreviewButton';

import { type CrossKindSearchItem, type SongFitInfo } from './buildSearchSections';

const PLAY_PATH = 'M2 .8V9.2L9 5z';
const STOP_PATH = 'M1.5 1.5h7v7h-7z';
const STAR_PATH = 'M5 .7l1.3 2.7 3 .4-2.2 2.1.5 3L5 7.5 2.4 8.9l.5-3L.7 3.8l3-.4z';

const WAVEFORM_ROW_HEIGHT = 14;
const WAVEFORM_MINIMUM_REACH = 0.5;

const HIDDEN_KEY_CLASS_NAME = cn(
    'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100',
    'group-focus-within:pointer-events-auto group-focus-within:opacity-100',
    'group-has-[[aria-expanded=true]]:pointer-events-auto group-has-[[aria-expanded=true]]:opacity-100',
    '[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100'
);
const SHOWN_KEY_CLASS_NAME = 'pointer-events-auto opacity-100';
const COVERED_GLYPH_CLASS_NAME = cn(
    'group-hover:opacity-0 group-focus-within:opacity-0',
    'group-has-[[aria-expanded=true]]:opacity-0 [@media(hover:none)]:opacity-0'
);

export type SearchPresetControl = 'row' | 'preview' | 'favorite';
export type SearchPresetMenuOwner = { control: SearchPresetControl; menuId: string };

export type PresetRowControlsProps = {
    isPlaying: boolean;
    isFavorite: boolean;
    onPlayPreview: () => void;
    onStopPreview: () => void;
    onToggleFavorite: () => void;
};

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

function readResultSubtitle(
    item: StandardSearchItem,
    isActive: boolean,
    selectedTrackName: string | null,
    selectedTrackKind: string | null
): string {
    if (!isActive) {
        return item.subtitle;
    }
    if (item.kind === 'premium-instrument') {
        return 'Enter: create new track';
    }
    if (item.kind === 'instrument-preset' && selectedTrackName && selectedTrackKind !== item.preset.trackKind) {
        return 'Enter: create new track';
    }
    if (selectedTrackName) {
        return `Enter: load onto ${selectedTrackName}`;
    }
    if (item.kind === 'effect-device' || item.kind === 'midi-effect') {
        return 'Select a track to add';
    }
    return 'Enter: create new track';
}

function readMenuOwnerAttributes(
    menuOwner: SearchPresetMenuOwner | undefined,
    control: SearchPresetControl
): MenuOwnerAttributes | undefined {
    if (menuOwner?.control === control) {
        return { 'aria-expanded': true, 'aria-controls': menuOwner.menuId };
    }
    return undefined;
}

function PresetRowControls({
    itemName,
    controls,
    menuOwner,
}: {
    itemName: string;
    controls: PresetRowControlsProps;
    menuOwner?: SearchPresetMenuOwner;
}): ReactElement {
    const { isPlaying, isFavorite, onPlayPreview, onStopPreview, onToggleFavorite } = controls;
    const previewMenu = readMenuOwnerAttributes(menuOwner, 'preview');
    const favoriteMenu = readMenuOwnerAttributes(menuOwner, 'favorite');

    return (
        <>
            <div
                data-preset-control="preview"
                className={cn(
                    'absolute top-2 left-0 z-10 flex size-6 items-center justify-center',
                    'transition-opacity [&>button]:size-6',
                    HIDDEN_KEY_CLASS_NAME,
                    isPlaying && SHOWN_KEY_CLASS_NAME
                )}
            >
                <PreviewButton
                    menuOwner={previewMenu}
                    isPlaying={isPlaying}
                    itemName={itemName}
                    onPlay={onPlayPreview}
                    onStop={onStopPreview}
                />
            </div>
            <Button
                variant="bare"
                size="bare"
                type="button"
                data-preset-control="favorite"
                className={cn(
                    'group/fav absolute top-2 right-[5px] size-6 rounded transition-opacity hover:bg-accent',
                    HIDDEN_KEY_CLASS_NAME,
                    isFavorite && SHOWN_KEY_CLASS_NAME
                )}
                onClick={(event) => {
                    event.stopPropagation();
                    onToggleFavorite();
                }}
                aria-label={isFavorite ? `Remove ${itemName} from favorites` : `Add ${itemName} to favorites`}
                {...favoriteMenu}
            >
                <Star
                    className={cn(
                        'size-3 transition-colors',
                        isFavorite
                            ? 'text-[var(--color-accent-peach)] fill-[var(--color-accent-peach)]'
                            : 'text-muted-foreground group-hover/fav:text-foreground'
                    )}
                />
            </Button>
        </>
    );
}

type SearchResultRowProps = {
    item: StandardSearchItem;
    query: string;
    isActive: boolean;
    selectedTrackName: string | null;
    selectedTrackKind: string | null;
    onActivate: () => void;
    presetControls?: PresetRowControlsProps;
    onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
    onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
    menuOwner?: SearchPresetMenuOwner;
};

function readPresetRowId(item: StandardSearchItem): string | undefined {
    if (item.kind === 'instrument-preset' || item.kind === 'fx-preset') {
        return item.preset.id;
    }
    return undefined;
}

function readGlyphCoverClass(presetControls?: PresetRowControlsProps): string | undefined {
    if (!presetControls) {
        return undefined;
    }
    return cn('transition-opacity', COVERED_GLYPH_CLASS_NAME, presetControls.isPlaying && 'opacity-0');
}

export function SearchResultRow({
    item,
    query,
    isActive,
    selectedTrackName,
    selectedTrackKind,
    onActivate,
    presetControls,
    onContextMenu,
    onKeyDown,
    menuOwner,
}: SearchResultRowProps): ReactElement {
    const optionId = useId();
    const subtitleId = useId();
    const Icon = item.kind === 'external-plugin' ? Plug : item.icon;
    const subtitleText = readResultSubtitle(item, isActive, selectedTrackName, selectedTrackKind);
    const presetRowId = readPresetRowId(item);
    const rowMenu = readMenuOwnerAttributes(menuOwner, 'row');
    const rowHoverFill = cn(BROWSER_ROW_HOVER_CLASS_NAME, 'group-hover:bg-[var(--color-browser-row-hover)]');
    const glyphCoverClass = readGlyphCoverClass(presetControls);

    const rowButton = (
        <button
            type="button"
            id={optionId}
            data-search-result-id={item.id}
            data-preset-row={presetRowId}
            data-active={isActive ? 'true' : undefined}
            aria-current={isActive ? 'true' : undefined}
            aria-label={item.label}
            aria-describedby={subtitleId}
            {...rowMenu}
            onClick={onActivate}
            className={cn(
                'flex h-10 w-full min-w-0 items-center gap-2 rounded-[4px] pl-1 text-left transition-colors',
                presetControls ? undefined : 'group',
                presetControls?.isFavorite ? 'pr-7' : 'pr-2.5',
                isActive ? 'bg-choice-fill daw-forced-on' : rowHoverFill,
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
        >
            <Icon
                className={cn('size-4 shrink-0 text-[var(--color-browser-row-glyph)]', glyphCoverClass)}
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

    if (!presetControls) {
        return rowButton;
    }

    return (
        <Row className="group relative" onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
            {rowButton}
            <PresetRowControls itemName={item.label} controls={presetControls} menuOwner={menuOwner} />
        </Row>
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

function SampleRowMetadata({ bpm, musicalKey, durationText, favorite, songFit }: SampleRowMetadataProps): ReactElement {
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
