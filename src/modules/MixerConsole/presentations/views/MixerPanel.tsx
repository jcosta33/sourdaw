import { type CSSProperties, type ReactElement, useState, useRef } from 'react';

import { Columns3, Save, RotateCcw, Sparkles, Pencil, Plus } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMenuButton } from '#/components/daw/DawMenuParts';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { ScrollArea, ScrollBar } from '#/components/ui/scroll-area';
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
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track } from '../../models/TrackViewTypes';
import { useTracks } from '../hooks/useTracks';
import { useWorkspaceState } from '../hooks/useWorkspaceState';

import { getMixerChannelTracks } from './getMixerChannelTracks';
import { ExpandedChannelStrip } from './Mixer/ExpandedChannelStrip';
import { MasterChannelStrip } from './Mixer/MasterChannelStrip';
import { MixHealthDialog } from './Mixer/MixHealthDialog';
import { VcaChannelStrip } from './Mixer/VcaChannelStrip';

// Consumer-local shape (AGENTS.md §95 — model isolation). Only fields used by this view.
type MixerSnapshot = { id: string; name: string };
type ChannelStripWidth = 'narrow' | 'normal' | 'wide';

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

const STRIP_WIDTH_CLASS: Record<ChannelStripWidth, string> = {
    narrow: 'w-20',
    normal: 'w-28',
    wide: 'w-36',
};
export const MixerPanel = ({ style }: MixerPanelProps): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();
    const showHiddenTracks = useStoreSelector(timelineEditingStore, (state) => state?.showHiddenTracks ?? false);
    const channelTracks = getMixerChannelTracks(getTracksShownInViews(tracks, showHiddenTracks));
    const masterTrack = tracks.find((track) => track.kind === 'master');
    const tabStopIndex = getMixerTabStopIndex(channelTracks, masterTrack, selectedTrackId);
    const { channelStripWidth } = useWorkspaceState();
    const widthClass = STRIP_WIDTH_CLASS[channelStripWidth];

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
                                    className={cn(
                                        'daw-floating-surface absolute top-full right-0 z-50 mt-1 min-w-[140px]',
                                        MENU_PANEL_CLASS_NAME
                                    )}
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
                                                <DawMenuButton
                                                    className="w-auto min-w-0 flex-1"
                                                    onClick={() => handleRecallSnapshot(snap.id)}
                                                >
                                                    {snap.name}
                                                </DawMenuButton>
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
            <ScrollArea className="flex-1">
                <Row role="grid" aria-label="Mixer channels" align="stretch" gap={1} className="h-full p-2">
                    {channelTracks.map((track, index) =>
                        track.kind === 'vca' ? (
                            <VcaChannelStrip
                                key={track.id}
                                track={track}
                                isSelected={track.id === selectedTrackId}
                                isTabStop={index === tabStopIndex}
                                widthClass={widthClass}
                            />
                        ) : (
                            <ExpandedChannelStrip
                                key={track.id}
                                track={track}
                                isSelected={track.id === selectedTrackId}
                                isTabStop={index === tabStopIndex}
                                widthClass={widthClass}
                            />
                        )
                    )}

                    <MasterChannelStrip
                        widthClass={widthClass}
                        track={masterTrack}
                        isSelected={masterTrack !== undefined && masterTrack.id === selectedTrackId}
                        isTabStop={tabStopIndex === -1}
                    />

                    {channelTracks.length === 0 ? (
                        <Row grow justify="center">
                            <div className="max-w-64">
                                <DawBlockedState
                                    compact
                                    eyebrow="Mixer"
                                    title="No tracks in the oven yet"
                                    description="Add a few channels to start shaping the mix."
                                    summary="Channel strips, meters, and send levels appear here once the session has tracks."
                                />
                            </div>
                        </Row>
                    ) : null}
                </Row>
                <ScrollBar orientation="horizontal" />
            </ScrollArea>
        </DawPanelSurface>
    );
};
