import { setWorkspaceMode, showBottomDockEditor } from '#/modules/WorkspaceShell/useCases';

import { trackStore } from '../../stores/trackStore';
import { toggleInlineEditing } from '../../useCases/clipEditing/toggleInlineEditing';
import { selectClip } from '../../useCases/clipSelection/selectClip';
import { hitTestClip } from '../../useCases/timelineInteractions/hitTestClip/hitTestClip';
import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';

/** Opens the clip under a double-click: inline MIDI editing or the full clip view. */
export function activateTimelineClipAt(x: number, y: number): void {
    const hit = hitTestClip(x, y);
    if (!hit) {
        return;
    }
    const track = trackStore.value?.tracks.find((time) => time.id === hit.trackId);
    const clip = track?.clips.find((context) => context.id === hit.clipId);

    if (clip?.type === 'midi') {
        // R-A11: Toggle inline editing on double click
        selectTrack(hit.trackId);
        selectClip(hit.clipId);
        toggleInlineEditing(hit.clipId);
        showBottomDockEditor();
    } else {
        // Fallback for audio: open full editor
        selectTrack(hit.trackId);
        selectClip(hit.clipId);
        setWorkspaceMode('clip');
    }
}
