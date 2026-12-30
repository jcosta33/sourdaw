import { type CSSProperties, type ReactElement, useState, useRef } from 'react';

import { Columns3, Save, RotateCcw, Sparkles, Pencil, Plus } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMenuButton } from '#/components/daw/DawMenuParts';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { ScrollArea, ScrollBar } from '#/components/ui/scroll-area';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { mixerSnapshotStore, timelineEditingStore } from '#/modules/Arrangement/stores';
import { getTracksShownInViews } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { cycleChannelStripWidth } from '#/modules/WorkspaceShell/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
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

type MixerSnapshotAction = Extract<AppAction, { type: 'editMixerSnapshot' | 'applyMixerSnapshot' }>;
type SnapshotMenu = { rootIdentity: string; editingId: string | null };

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

    const snapshots = useStoreSelector(mixerSnapshotStore, (state) => state?.snapshots);
    const rootIdentity = captureProjectRootIdentity();
    const [snapshotMenu, setSnapshotMenu] = useState<SnapshotMenu | null>(null);
    const [showMixHealth, setShowMixHealth] = useState(false);
    const snapshotsRef = useRef<HTMLDivElement>(null);
    const activeSnapshotMenu = snapshotMenu?.rootIdentity === rootIdentity ? snapshotMenu : null;
    const isSnapshotListOpen = activeSnapshotMenu !== null && Boolean(snapshots?.length);

    useContextMenuDismiss(snapshotsRef, () => setSnapshotMenu(null));

    const dispatchSnapshotAction = (action: MixerSnapshotAction) => {
        const stillInProject = () => captureProjectRootIdentity() === rootIdentity;
        void executeUserAppAction(action, { shouldExecute: stillInProject, shouldCommit: stillInProject });
    };

    const handleRecallSnapshot = (id: string) => {
        dispatchSnapshotAction({ type: 'applyMixerSnapshot', payload: { kind: 'recall', snapshotId: id } });
        setSnapshotMenu(null);
    };

    const handleDeleteSnapshot = (id: string) => {
        dispatchSnapshotAction({ type: 'editMixerSnapshot', payload: { kind: 'delete', snapshotId: id } });
        if (snapshots?.length === 1) {
            setSnapshotMenu(null);
        }
    };

    const handleRenameCommit = (id: string, name: string) => {
        if (name.trim()) {
            dispatchSnapshotAction({
                type: 'editMixerSnapshot',
                payload: { kind: 'rename', snapshotId: id, name: name.trim() },
            });
        }
        setSnapshotMenu({ rootIdentity, editingId: null });
    };

    return (
        <DawPanelSurface tone="dock" style={style} role="region" aria-label="Mixer panel">
            <DawHeaderBand
                title={`Mixer - ${channelTracks.length} channels`}
                tone="strong"
                className="flex-wrap gap-0.5 px-2 py-px"
                actions={
                    <Row gap={0.5} wrap>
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
                            onClick={() =>
                                dispatchSnapshotAction({ type: 'editMixerSnapshot', payload: { kind: 'save' } })
                            }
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
                                onClick={() =>
                                    setSnapshotMenu(isSnapshotListOpen ? null : { rootIdentity, editingId: null })
                                }
                                disabled={!snapshots?.length}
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
                                    {snapshots?.map((snap) => (
                                        <Row key={snap.id} gap={1}>
                                            {activeSnapshotMenu.editingId === snap.id ? (
                                                <DawCompactInput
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
                                                            setSnapshotMenu(null);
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
                                                onClick={() => setSnapshotMenu({ rootIdentity, editingId: snap.id })}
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
            {/* The viewport content fills the dock; the padding keeps a strip that takes the focus clear of Master,
                which stays at the right edge. */}
            <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]]:scroll-pr-24 [&_[data-slot=scroll-area-viewport]>div]:h-full">
                <Row
                    role="grid"
                    aria-label="Mixer channels"
                    align="stretch"
                    className="h-full min-h-[205px] w-max min-w-full has-[[data-playing-mixer-value]]:h-auto has-[[data-playing-mixer-value]]:min-h-[max(100%,205px)]"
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

                    {channelTracks.length === 0 ? (
                        <EmptyMixer />
                    ) : (
                        <div aria-hidden="true" className="min-w-0 flex-1" />
                    )}

                    <MasterChannelStrip
                        track={masterTrack}
                        isSelected={masterTrack !== undefined && masterTrack.id === selectedTrackId}
                        isTabStop={tabStopIndex === -1}
                    />
                </Row>
                <ScrollBar orientation="horizontal" />
            </ScrollArea>
        </DawPanelSurface>
    );
};
