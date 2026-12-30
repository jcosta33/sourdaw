import { type ReactElement, useState } from 'react';

import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import {
    defaultTrackState,
    defaultWarpStateStoreState,
    getWarpState,
    trackStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';

import { useWarpMarkerDragPreview } from '../../hooks/useWarpMarkerDragPreview';

import { useWaveformAudioDrop } from './waveform/useWaveformAudioDrop';
import { WaveformContextMenu, useWaveformContextMenu } from './waveform/WaveformContextMenu';
import { WaveformEditorToolbar } from './waveform/WaveformEditorToolbar';
import { type WaveformEditorProps, type WaveformWarpState } from './waveform/waveformModel';
import { WaveformSurface } from './waveform/WaveformSurface';

// Read through the subscribed snapshot so the compiler's memoization can see
// which store write invalidates the overlay; getWarpState would hide that input.
const readWaveformWarpState = (clipId: string, snapshot: typeof defaultWarpStateStoreState): WaveformWarpState =>
    snapshot.states[clipId] ?? getWarpState(clipId);

export const WaveformEditor = ({ clipId, audioBufferId }: WaveformEditorProps): ReactElement => {
    // Reactive subscriptions: trackStore for the stale-safe track lookup, warpStateStore
    // so undo, collab sync and external warp writes re-render the open clip.
    const trackState = useStore(trackStore, defaultTrackState);
    const warpStateSnapshot = useStore(warpStateStore, defaultWarpStateStoreState);
    const [zoom, setZoom] = useState(1);
    const drop = useWaveformAudioDrop({ clipId, audioBufferId });
    const preview = useWarpMarkerDragPreview(clipId);
    const warpState = preview.overlay(readWaveformWarpState(clipId, warpStateSnapshot));
    const contextMenu = useWaveformContextMenu();

    return (
        <Stack grow className="overflow-hidden">
            <WaveformEditorToolbar clipId={clipId} zoom={zoom} onZoomChange={setZoom} warpState={warpState} />
            <WaveformSurface
                clipId={clipId}
                bufferId={audioBufferId ?? clipId}
                zoom={zoom}
                warpState={warpState}
                preview={preview}
                drop={drop}
                onContextMenu={contextMenu.openContextMenu}
            />
            {contextMenu.menu ? (
                <WaveformContextMenu
                    menu={contextMenu.menu}
                    menuRef={contextMenu.menuRef}
                    clipId={clipId}
                    audioBufferId={audioBufferId}
                    warpEnabled={warpState.enabled}
                    tracks={trackState.tracks}
                    onClose={contextMenu.closeContextMenu}
                />
            ) : null}
        </Stack>
    );
};
