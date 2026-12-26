import { type CSSProperties, type ReactElement, useState, useRef } from 'react';

import { Columns3, Save, RotateCcw, Sparkles, Pencil, Plus } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { timelineEditingStore } from '#/modules/Arrangement/stores';
import {
    getTracksShownInViews,
    saveMixerSnapshot,
    recallMixerSnapshot,
    getMixerSnapshots,
    deleteMixerSnapshot,
    renameMixerSnapshot,
    restoreMixerChannels,
} from '#/modules/Arrangement/useCases';
import { executeUserAppAction, pushUndoEntry } from '#/modules/Command/useCases';
import { cycleChannelStripWidth } from '#/modules/WorkspaceShell/useCases';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track } from '../../models/TrackViewTypes';
import { useTracks } from '../hooks/useTracks';
import { useWorkspaceState } from '../hooks/useWorkspaceState';

import { getMixerChannelTracks } from './getMixerChannelTracks';
import { ExpandedChannelStrip } from './Mixer/ExpandedChannelStrip';
import { MasterChannelStrip } from './Mixer/MasterChannelStrip';
import { MixerSectionSwitches } from './Mixer/MixerSectionSwitches';
import { MixHealthDialog } from './Mixer/MixHealthDialog';
import { VcaChannelStrip } from './Mixer/VcaChannelStrip';

// Consumer-local shape (AGENTS.md §95 — model isolation). Only fields used by this view.
type MixerSnapshot = { id: string; name: string };

type MixerPanelProps = {
    style?: CSSProperties;
};

/**
 * The mixer grid has one Tab stop: the selected channel strip, else the first
 * channel. The master strip, index -1, holds it when selected or alone.
 */
const getMixerTabStopIndex = (
    channelTracks: readonly Track[],
    masterTrack: Track | undefined,
    selectedTrackId: string | null
): number => {
    const selectedChannelIndex = channelTracks.findIndex((track) => track.id === selectedTrackId);
    if (selectedChannelIndex >= 0) {
        return selectedChannelIndex;
    }
    if (channelTracks.length === 0 || (masterTrack !== undefined && masterTrack.id === selectedTrackId)) {
        return -1;
    }
    return 0;
};

const EmptyMixer = (): ReactElement => (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 px-4 text-center">
        <p className="text-xs text-text-primary">No tracks in the oven yet</p>
        <p className="text-[11px] text-text-secondary">Add a few channels to start shaping the mix.</p>
    </div>
);

export const MixerPanel = ({ style }: MixerPanelProps): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const channelTracks = getMixerChannelTracks(getTracksShownInViews(tracks, showHiddenTracks));
    const masterTrack = tracks.find((track) => track.kind === 'master');
    const tabStopIndex = getMixerTabStopIndex(channelTracks, masterTrack, selectedTrackId);
    const { channelStripWidth } = useWorkspaceState();

    const [snapshots, setSnapshots] = useState<MixerSnapshot[]>(getMixerSnapshots);
    const [showSnapshots, setShowSnapshots] = useState(false);
    const [showMixHealth, setShowMixHealth] = useState(false);
    const [editingSnapshotId, setEditingSnapshotId] = useState<string | null>(null);
    const renameInputRef = useRef<HTMLInputElement>(null);
    const snapshotsRef = useRef<HTMLDivElement>(null);
    const isSnapshotListOpen = showSnapshots && snapshots.length > 0;

    useContextMenuDismiss(snapshotsRef, () => {
        setShowSnapshots(false);
        setEditingSnapshotId(null);
    });

    const handleSaveSnapshot = () => {
        const name = `Snapshot ${snapshots.length + 1}`;
        saveMixerSnapshot(name);
        setSnapshots(getMixerSnapshots());
    };

    const handleRecallSnapshot = (id: string) => {
        const previous = recallMixerSnapshot(id);
        if (previous) {
            pushUndoEntry(
                'Recall mixer snapshot',
                () => restoreMixerChannels(previous),
                () => recallMixerSnapshot(id)
            );
        }
        setShowSnapshots(false);
    };

    const handleDeleteSnapshot = (id: string) => {
        deleteMixerSnapshot(id);
        setSnapshots(getMixerSnapshots());
    };

    const handleRenameCommit = (id: string, name: string) => {
        if (name.trim()) {
            renameMixerSnapshot(id, name.trim());
            setSnapshots(getMixerSnapshots());
        }
        setEditingSnapshotId(null);
    };

    return (
        <DawPanelSurface tone="dock" style={style} role="region" aria-label="Mixer panel">
            <DawHeaderBand
                title={`Mixer - ${channelTracks.length} channels`}
                tone="strong"
                actions={
                    <Row gap={1}>
                        <MixerSectionSwitches />

                        <div className="h-4 w-px daw-seam" />

                        <Button
                            variant="ghost"
                            size="xs"
                            aria-label="Add VCA track"
                            data-testid="mixer-add-vca"
                            title="Add VCA track"
                            onClick={() => {
                                void executeUserAppAction({ type: 'addTrack', payload: { kind: 'vca' } });
                            }}
                        >
                            <Plus className="size-3" />
                            <span>VCA</span>
                        </Button>

                        <div className="h-4 w-px daw-seam" />

                        <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Channel width: ${channelStripWidth}`}
                            data-testid="mixer-channel-width"
                            title={`Channel width: ${channelStripWidth} (click to cycle)`}
                            onClick={cycleChannelStripWidth}
                        >
                            <Columns3 className="size-3" />
                        </Button>

                        <div className="h-4 w-px daw-seam" />

                        <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Save mixer snapshot"
                            data-testid="mixer-save-snapshot"
                            title="Save mixer snapshot"
                            onClick={handleSaveSnapshot}
                        >
                            <Save className="size-3" />
                        </Button>

                        <Button
                            variant="ghost"
                            size="icon-xs"
                            className="text-[var(--color-accent-lavender)] hover:bg-[var(--color-accent-lavender)]/10 hover:text-[var(--color-accent-lavender)]"
                            aria-label="AI Mix Health Analysis"
                            data-testid="mixer-ai-health"
                            title="AI Mix Health Analysis"
                            onClick={() => setShowMixHealth(true)}
                        >
                            <Sparkles className="size-3" />
                        </Button>

                        <div className="relative">
                            <Button
                                variant={isSnapshotListOpen ? 'default' : 'ghost'}
                                aria-expanded={isSnapshotListOpen}
                                size="icon-xs"
                                aria-label="Recall mixer snapshot"
                                data-testid="mixer-recall-snapshot"
                                title="Recall mixer snapshot"
                                onClick={() => setShowSnapshots((prev) => !prev)}
                                disabled={snapshots.length === 0}
                            >
                                <RotateCcw className="size-3" />
                            </Button>

                            {isSnapshotListOpen ? (
                                <div
                                    ref={snapshotsRef}
                                    className="daw-floating-surface absolute top-full right-0 z-50 mt-1 min-w-[140px] rounded-lg p-1"
                                    role="menu"
                                >
                                    {snapshots.map((snap) => (
                                        <Row key={snap.id} gap={1}>
                                            {editingSnapshotId === snap.id ? (
                                                <DawCompactInput
                                                    ref={renameInputRef}
                                                    autoFocus
                                                    defaultValue={snap.name}
                                                    size="micro"
                                                    className="flex-1 text-[10px]"
                                                    onBlur={(event) =>
                                                        handleRenameCommit(snap.id, event.currentTarget.value)
                                                    }
                                                    onKeyDown={(event) => {
                                                        if (event.nativeEvent.isComposing) {
                                                            return;
                                                        }
                                                        if (event.key === 'Enter') {
                                                            handleRenameCommit(snap.id, event.currentTarget.value);
                                                        } else if (event.key === 'Escape') {
                                                            setEditingSnapshotId(null);
                                                        }
                                                    }}
                                                />
                                            ) : (
                                                <Button
                                                    variant="row"
                                                    size="sm"
                                                    type="button"
                                                    grow
                                                    onClick={() => handleRecallSnapshot(snap.id)}
                                                >
                                                    {snap.name}
                                                </Button>
                                            )}
                                            <Button
                                                variant="bare"
                                                size="bare"
                                                type="button"
                                                className="rounded px-1 py-0.5 text-[9px] text-muted-foreground hover:bg-accent hover:text-foreground"
                                                onClick={() => setEditingSnapshotId(snap.id)}
                                                aria-label={`Rename ${snap.name}`}
                                            >
                                                <Pencil className="size-2.5" />
                                            </Button>
                                            <Button
                                                variant="bare"
                                                size="bare"
                                                type="button"
                                                className="rounded px-1 py-0.5 text-[9px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                                onClick={() => handleDeleteSnapshot(snap.id)}
                                                aria-label={`Delete ${snap.name}`}
                                            >
                                                ×
                                            </Button>
                                        </Row>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    </Row>
                }
            />
            <MixHealthDialog open={showMixHealth} onOpenChange={setShowMixHealth} />
            {/* The padding keeps a strip that takes the focus clear of Master, which stays at the right edge. */}
            <div className="min-h-0 flex-1 scroll-pr-24 overflow-auto">
                <Row
                    role="grid"
                    aria-label="Mixer channels"
                    align="stretch"
                    className="h-full min-h-[205px] w-max min-w-full"
                >
                    {channelTracks.map((track, index) =>
                        track.kind === 'vca' ? (
                            <VcaChannelStrip
                                key={track.id}
                                track={track}
                                isSelected={track.id === selectedTrackId}
                                isTabStop={index === tabStopIndex}
                                width={channelStripWidth}
                            />
                        ) : (
                            <ExpandedChannelStrip
                                key={track.id}
                                track={track}
                                isSelected={track.id === selectedTrackId}
                                isTabStop={index === tabStopIndex}
                                width={channelStripWidth}
                            />
                        )
                    )}

                    {channelTracks.length === 0 ? <EmptyMixer /> : null}

                    <MasterChannelStrip
                        track={masterTrack}
                        isSelected={masterTrack !== undefined && masterTrack.id === selectedTrackId}
                        isTabStop={tabStopIndex === -1}
                    />
                </Row>
            </div>
        </DawPanelSurface>
    );
};
