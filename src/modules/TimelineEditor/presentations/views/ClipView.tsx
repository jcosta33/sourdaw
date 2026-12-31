import { type ReactElement, type SetStateAction, useEffect, useState, useRef } from 'react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Grid, Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { clipSelectionStore, defaultClipSelectionState } from '#/modules/Arrangement/stores';
import { selectClip } from '#/modules/Arrangement/useCases';
import { clearPianoRollSelection, setPianoRollSelection } from '#/modules/MIDI/useCases';
import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';

import { AUTOMATION_LANE_OPTIONS } from '../helpers/automationLaneOptions';
import { useTracks } from '../hooks/useTracks';

import { ClipEditorTray } from './ClipEditorTray';
import { AutomationLane } from './ClipView/AutomationLane';
import { ClipToolRow } from './ClipView/ClipToolRow';
import { KneadEditor } from './ClipView/KneadEditor';
import { PianoRoll } from './ClipView/PianoRoll';
import { TrackClipSlot } from './ClipView/TrackClipSlot';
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

/** The lane the first lane shows. A lane that is not on screen opens on Velocity the next time. */
function useFirstLane(clip: { type: string } | null, trayOn: boolean) {
    const [lane, setLane] = useState('velocity');
    if (lane !== 'velocity' && !(clip?.type === 'midi' && trayOn)) {
        setLane('velocity');
    }
    const name = AUTOMATION_LANE_OPTIONS.find((option) => option.value === lane)?.label ?? '';
    return { lane, setLane, name };
}

/**
 * Returns the focus to the clip slot after the keys choose a clip from it. Another editor draws the slot anew, so
 * the menu cannot do it alone. A pointer choice leaves the new slot unfocused, so that Space plays.
 */
function useClipSlotFocus(clip: { id: string } | null) {
    const slotRef = useRef<HTMLButtonElement>(null);
    const pendingRef = useRef(false);
    const clipId = clip?.id;

    useEffect(() => {
        if (pendingRef.current) {
            pendingRef.current = false;
            slotRef.current?.focus();
        }
    }, [clipId]);

    const expectChoice = (chosenClipId: string, byKeyboard: boolean): void => {
        pendingRef.current = byKeyboard && chosenClipId !== clipId;
    };

    return { slotRef, expectChoice };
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

    // Hooks must precede the no-track early return; the selected-clip
    // derivation is pure, so it moves up with them.
    const selectedClip =
        selectedTrack?.clips.find((context) => context.id === clipSelection.selectedClipId) ??
        selectedTrack?.clips[0] ??
        null;

    const firstLane = useFirstLane(selectedClip, showAutomationTray);
    const clipSlot = useClipSlotFocus(selectedClip);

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

    const handleSelectClip = (clipId: string, byKeyboard: boolean): void => {
        clipSlot.expectChoice(clipId, byKeyboard);
        selectClip(clipId);
    };

    const trackClipSlot = (
        <TrackClipSlot
            track={selectedTrack}
            selectedClipId={selectedClip?.id ?? null}
            onSelectClip={handleSelectClip}
            triggerRef={clipSlot.slotRef}
        />
    );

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
            <div className="flex shrink-0">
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
                    editor={{
                        clipSlot: trackClipSlot,
                        firstLane: {
                            shown: showAutomationTray,
                            name: firstLane.name,
                            onToggle: () => setShowAutomationTray((prev) => !prev),
                        },
                    }}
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
            {/* The piano roll draws this row itself, with its tools in it. */}
            {selectedClip?.type === 'midi' ? null : (
                <ClipToolRow slot={trackClipSlot}>{renderAudioEditModeToggle()}</ClipToolRow>
            )}
            <Row align="stretch" grow className="min-h-[108px] overflow-hidden" data-testid="clip-editor-body-row">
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
                        selectedLane={firstLane.lane}
                        onSelectedLaneChange={firstLane.setLane}
                    />
                </ClipEditorTray>
            ) : null}
        </DawPanelSurface>
    );
};
