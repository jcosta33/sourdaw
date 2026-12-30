import {
    type FocusEvent,
    type ReactElement,
    type ReactNode,
    type SetStateAction,
    useEffect,
    useState,
    useRef,
} from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawControlStrip } from '#/components/daw/DawControlStrip';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Grid, Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { clipSelectionStore, defaultClipSelectionState } from '#/modules/Arrangement/stores';
import { selectClip } from '#/modules/Arrangement/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { clearPianoRollSelection, setPianoRollSelection } from '#/modules/MIDI/useCases';
import { formatMusicalPosition } from '#/modules/Transport/useCases';
import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';
import { cn } from '#/utils/Styles/cn';

import { useMeterInput } from '../hooks/useMeterInput';
import { useTracks } from '../hooks/useTracks';

import { ClipEditorTray } from './ClipEditorTray';
import { AutomationLane } from './ClipView/AutomationLane';
import { KneadEditor } from './ClipView/KneadEditor';
import { PianoRoll } from './ClipView/PianoRoll';
import { WaveformEditor } from './ClipView/WaveformEditor';

function editorSelectionScope(
    tracks: ReturnType<typeof useTracks>['tracks'],
    selectedTrackId: ReturnType<typeof useTracks>['selectedTrackId'],
    selection: NonNullable<typeof clipSelectionStore.value>
) {
    const track = tracks.find((item) => item.id === selectedTrackId);
    const clip = track?.clips.find((item) => item.id === selection.selectedClipId) ?? track?.clips[0] ?? null;
    const midiIds = selection.selectedClipIds.filter((id) =>
        tracks.some((item) => item.clips.some((candidate) => candidate.id === id && candidate.type === 'midi'))
    );
    const openedClipIds = midiIds.length > 1 ? midiIds : undefined;
    return {
        openedClipIds,
        key: JSON.stringify([track?.id, clip?.id, clip?.type, [...new Set(openedClipIds ?? [])].sort()]),
    };
}

// A key that is only partly in view counts as visible to native focus scrolling. Keyboard focus only: moving
// a key on mouse down would take it from under the pointer before the click lands.
function revealFocusedClipKey(event: FocusEvent<HTMLDivElement>): void {
    if (event.target.matches(':focus-visible')) {
        event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
}

type HeaderNameProps = { name: string; className: string; wrapperClassName?: string; children: ReactNode };

// The strip cuts long names short. The wrapper has no overflow of its own, so as a flex item with a width it never
// shrinks below the smaller of that width and its name: a short name stays whole, a long one keeps that much. The
// clip keys give way first, down to their own floor.
function HeaderName({ name, className, wrapperClassName, children }: HeaderNameProps): ReactElement {
    return (
        <div className={cn('w-8 max-w-48 shrink basis-[max-content]', wrapperClassName)}>
            <span className={cn('block truncate text-xs', className)} title={name}>
                {children}
            </span>
        </div>
    );
}

export const ClipView = (): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();
    const selectedTrack = tracks.find((time) => time.id === selectedTrackId);
    const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set());
    const selectedNoteIdsRef = useRef(selectedNoteIds);
    // beatWidth is reported by PianoRoll when its zoom changes
    const [pianoRollBeatWidth, setPianoRollBeatWidth] = useState(40);
    const [pianoRollContentWidth, setPianoRollContentWidth] = useState(0);
    const automationScrollRef = useRef<HTMLDivElement>(null);
    const [audioEditMode, setAudioEditMode] = useState<'waveform' | 'pitch'>('waveform');
    const [showAutomationTray, setShowAutomationTray] = useState(true);

    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);
    const meter = useMeterInput();

    // Hooks must precede the no-track early return; the selected-clip
    // derivation is pure, so it moves up with them.
    const selectedClip =
        selectedTrack?.clips.find((context) => context.id === clipSelection.selectedClipId) ??
        selectedTrack?.clips[0] ??
        null;

    const { key: selectionScope, openedClipIds } = editorSelectionScope(tracks, selectedTrackId, clipSelection);
    const selectionScopeRef = useRef(selectionScope);

    useEffect(() => {
        const resetForScope = (nextScope: string) => {
            if (selectionScopeRef.current === nextScope) {
                return;
            }
            selectionScopeRef.current = nextScope;
            selectedNoteIdsRef.current = new Set();
            setSelectedNoteIds(selectedNoteIdsRef.current);
            clearPianoRollSelection();
        };
        resetForScope(selectionScope);
        return clipSelectionStore.subscribe(() => {
            const next = clipSelectionStore.value ?? defaultClipSelectionState;
            resetForScope(editorSelectionScope(tracks, selectedTrackId, next).key);
        });
    }, [selectionScope, tracks, selectedTrackId]);

    useEffect(() => {
        clearPianoRollSelection();
        return () => clearPianoRollSelection();
    }, []);

    const changeSelectedNoteIds = (
        change: SetStateAction<Set<string>>,
        projections: Parameters<typeof setPianoRollSelection>[3]
    ): void => {
        const next = typeof change === 'function' ? change(selectedNoteIdsRef.current) : change;
        selectedNoteIdsRef.current = next;
        setSelectedNoteIds(next);
        if (selectedClip?.type === 'midi' && next.size <= 512) {
            setPianoRollSelection(selectedClip.id, [...next], openedClipIds, projections);
        } else {
            clearPianoRollSelection();
        }
    };

    const startPosition = selectedClip ? formatMusicalPosition({ ...meter, beat: selectedClip.startBeat }) : '';

    // Live note count for the selected MIDI clip — the dock's only DOM
    // readout of clip content, so recording and editing flows are observable
    // outside the canvas.
    const selectedClipNoteCount = useStoreSelector(midiStore, (state: MidiStoreState | null) =>
        selectedClip?.type === 'midi' ? (state?.notesByClipId[selectedClip.id]?.length ?? 0) : 0
    );

    if (!selectedTrack) {
        return (
            <Grid className="h-full p-4">
                <DawBlockedState
                    eyebrow="Clip Editor"
                    title="Select a track to edit clips"
                    description="Choose a track in the arrangement, then return here to edit notes, audio, and clip automation."
                    summary="The editor follows the currently selected arrange track and opens its clips inline."
                    action={
                        <Button variant="default" size="sm" onClick={() => setWorkspaceMode('arrange')}>
                            Back to Arrange
                        </Button>
                    }
                />
            </Grid>
        );
    }

    const handleSelectClip = (clipId: string): void => {
        selectClip(clipId);
    };

    const contentWidth = pianoRollContentWidth;

    const handlePianoRollScroll = (sl: number) => {
        // Sync automation lane scroll
        if (automationScrollRef.current) {
            automationScrollRef.current.scrollLeft = sl;
        }
    };
    const renderAudioEditModeToggle = (): ReactElement | null => {
        if (selectedClip?.type !== 'audio') {
            return null;
        }
        return (
            <div className="ml-4 shrink-0">
                <DawKeySlot outlined={false}>
                    <Button
                        variant="segment"
                        size="sm"
                        aria-pressed={audioEditMode === 'waveform'}
                        onClick={() => setAudioEditMode('waveform')}
                    >
                        Waveform
                    </Button>
                    <Button
                        variant="segment"
                        size="sm"
                        aria-pressed={audioEditMode === 'pitch'}
                        onClick={() => setAudioEditMode('pitch')}
                    >
                        Knead (Pitch)
                    </Button>
                </DawKeySlot>
            </div>
        );
    };
    const renderEditorBody = (): ReactElement => {
        if (selectedClip?.type === 'midi') {
            return (
                <PianoRoll
                    clipId={selectedClip.id}
                    trackId={selectedTrack.id}
                    openedClipIds={openedClipIds}
                    selectedNoteIds={selectedNoteIds}
                    onSelectedNoteIdsChange={changeSelectedNoteIds}
                    onScrollChange={handlePianoRollScroll}
                    onBeatWidthChange={setPianoRollBeatWidth}
                    onContentWidthChange={setPianoRollContentWidth}
                />
            );
        }
        if (selectedClip && audioEditMode === 'pitch') {
            return <KneadEditor trackId={selectedTrack.id} clipId={selectedClip.id} />;
        }
        if (selectedClip) {
            return <WaveformEditor clipId={selectedClip.id} audioBufferId={selectedClip.audioBufferId} />;
        }
        return (
            <Grid className="min-w-0 flex-1 p-4">
                <DawEmptyState
                    compact
                    title="No clips on this track"
                    description="Add or record a clip in Arrange view, then return here to edit it."
                />
            </Grid>
        );
    };

    return (
        <DawPanelSurface>
            <DawControlStrip className="@container/clip-strip px-3 py-1.5 whitespace-nowrap">
                <HeaderName name={selectedTrack.name} className="font-medium text-foreground">
                    {selectedTrack.name}
                </HeaderName>
                {selectedClip ? (
                    <HeaderName
                        name={selectedClip.name}
                        className="text-muted-foreground"
                        wrapperClassName="@max-[230px]/clip-strip:hidden"
                    >
                        — {selectedClip.name}
                    </HeaderName>
                ) : null}
                {selectedClip ? (
                    <span
                        className="text-[10px] text-muted-foreground/60 @max-[480px]/clip-strip:hidden"
                        data-testid="selected-clip-start-beat"
                        aria-label={`Selected clip starts at bar ${startPosition}`}
                    >
                        @ {startPosition}
                    </span>
                ) : null}
                <span
                    className="text-[10px] text-muted-foreground/60 @max-[480px]/clip-strip:hidden"
                    data-testid="selected-track-clip-count"
                    aria-label={`${selectedTrack.clips.length} clips on ${selectedTrack.name}`}
                >
                    {selectedTrack.clips.length} clip{selectedTrack.clips.length === 1 ? '' : 's'}
                </span>
                {selectedClip?.type === 'midi' ? (
                    <span
                        className="text-[10px] text-muted-foreground/60 @max-[480px]/clip-strip:hidden"
                        data-testid="selected-clip-note-count"
                        aria-label={`${selectedClipNoteCount} note${selectedClipNoteCount === 1 ? '' : 's'} in ${selectedClip.name}`}
                    >
                        {selectedClipNoteCount} note{selectedClipNoteCount === 1 ? '' : 's'}
                    </span>
                ) : null}
                {selectedTrack.clips.length > 1 ? (
                    // As a flex item with a width, this never shrinks below the smaller of that width and its
                    // keys: room for one key stays, even the longest, and short key rows get no blank space. Its shrink
                    // factor is so much larger than the names' that they lose less than a layout unit before it reaches
                    // that floor.
                    <div
                        className="-my-1 -mr-0.75 ml-1 w-36 shrink-[9999] basis-[max-content] @max-[322px]/clip-strip:w-12"
                    >
                        {/* In forced colours a key's focus outline reaches 4px out. The padding keeps it inside the
                        clipping box; the margins take it back. Scroll offsets snap to whole pixels, so the sides that
                        meet a scrolled key get one pixel more. */}
                        <div
                            className="min-w-0 scroll-px-1.25 overflow-x-auto p-1 pr-1.25"
                            onFocus={revealFocusedClipKey}
                        >
                            <div className="flex w-max">
                                <DawKeySlot outlined={false}>
                                    {selectedTrack.clips.map((clip) => (
                                        <Button
                                            key={clip.id}
                                            variant="segment"
                                            size="xs"
                                            aria-pressed={clip.id === selectedClip?.id}
                                            onClick={() => handleSelectClip(clip.id)}
                                        >
                                            {/* A flex box draws no ellipsis on its own text. */}
                                            <span className="max-w-30 truncate" title={clip.name}>
                                                {clip.name}
                                            </span>
                                        </Button>
                                    ))}
                                </DawKeySlot>
                            </div>
                        </div>
                    </div>
                ) : null}
                {renderAudioEditModeToggle()}
                {selectedClip?.type === 'midi' ? (
                    <Button
                        variant={showAutomationTray ? 'default' : 'ghost'}
                        size="xs"
                        className="ml-auto h-5 shrink-0 px-2"
                        onClick={() => setShowAutomationTray((prev) => !prev)}
                        aria-label="Toggle automation lane"
                        aria-pressed={showAutomationTray}
                        data-testid="toggle-automation-tray-button"
                    >
                        Automation
                    </Button>
                ) : null}
            </DawControlStrip>
            <Row align="stretch" grow className="min-h-[102px] overflow-hidden" data-testid="clip-editor-body-row">
                {renderEditorBody()}
            </Row>
            {selectedClip?.type === 'midi' && showAutomationTray ? (
                <ClipEditorTray className="h-28" data-testid="clip-editor-tray">
                    <AutomationLane
                        clipId={selectedClip?.id ?? null}
                        trackId={selectedTrack.id}
                        selectedNoteIds={selectedNoteIds}
                        beatWidth={pianoRollBeatWidth}
                        contentWidth={contentWidth}
                        scrollRef={automationScrollRef}
                    />
                </ClipEditorTray>
            ) : null}
        </DawPanelSurface>
    );
};
