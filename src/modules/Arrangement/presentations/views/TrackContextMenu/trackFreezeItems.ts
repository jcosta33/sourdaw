/** The track menu's items that freeze and bounce it. */

import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Track } from '../../../models/Track';
import { getTrackEligibility } from '../../../stores/trackEligibility';
import { cancelFreezeTrack } from '../../../useCases/freezeBounce/cancelFreezeTrack';

import { type MenuItem } from './trackSwitchItems';

function getFreezeLabel(track: Track): string {
    if (track.freezeState.status === 'freezing') {
        return 'Cancel Freeze';
    }
    if (track.freezeState.status === 'stale' && getTrackEligibility(track.kind).acceptsFreeze) {
        return 'Update Freeze';
    }
    return track.frozen ? 'Unfreeze' : 'Freeze';
}

export function getFreezeAndBounceItems(
    track: Track,
    close: () => void,
    onFlatten: () => void,
    onOpenBounce: () => void
): MenuItem[] {
    if (track.kind === 'vca') {
        return [];
    }
    const isFreezing = track.freezeState.status === 'freezing';
    const acceptsFreeze = getTrackEligibility(track.kind).acceptsFreeze;
    const items: MenuItem[] = [];
    if (acceptsFreeze || track.frozen || isFreezing) {
        items.push({
            label: getFreezeLabel(track),
            action: () => {
                if (isFreezing) {
                    // A refresh keeps the old render frozen while it runs; unfreezing would not stop it.
                    cancelFreezeTrack(track.id);
                } else if (track.frozen && (track.freezeState.status !== 'stale' || !acceptsFreeze)) {
                    void executeUserAppAction({
                        type: 'unfreezeTrack',
                        payload: { trackId: track.id },
                    });
                } else {
                    void executeUserAppAction({
                        type: 'freezeTrack',
                        payload: { trackId: track.id },
                    });
                }
                close();
            },
            testId: 'track-freeze-item',
        });
    }
    if (track.frozen) {
        items.push({
            label: 'Flatten Track',
            action: onFlatten,
            testId: 'track-flatten-item',
        });
    }
    items.push({
        label: 'Bounce…',
        action: () => {
            onOpenBounce();
            close();
        },
    });
    return items;
}
