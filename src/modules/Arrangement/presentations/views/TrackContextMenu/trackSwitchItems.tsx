/** The track menu's items that switch something on and off. */

import { Check } from 'lucide-react';

import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';

import { type Track } from '../../../models/Track';
import { getTrackEligibility, shouldCreateLiveTrackStrip } from '../../../stores/trackEligibility';
import { soloTrack } from '../../../useCases/toggleTrackState/soloTrack';
import { toggleVariationLanes } from '../../../useCases/toggleTrackState/toggleVariationLanes';

/** An item with `checked` switches something on and off, and keeps one name while it does. */
export type MenuItem = {
    label: string;
    action: () => void;
    destructive?: boolean;
    testId?: string;
    checked?: boolean;
};

export function getSwitchProps({ checked }: MenuItem) {
    if (checked === undefined) {
        return { role: 'menuitem' };
    }
    return {
        role: 'menuitemcheckbox',
        'aria-checked': checked,
        trailingContent: checked ? <Check className="size-3" aria-hidden="true" /> : undefined,
    };
}

export function getVariationLanesItems(track: Track, close: () => void): MenuItem[] {
    // A variation lane holds clips, so a VCA, which takes none, has none. A folder's row draws no lanes.
    if (track.kind === 'folder' || !getTrackEligibility(track.kind).acceptsClipAdd) {
        return [];
    }
    return [
        {
            label: 'Variation Lanes',
            checked: track.showVariationLanes === true,
            action: () => {
                toggleVariationLanes(track.id);
                close();
            },
        },
    ];
}

/** A folder with no live strip has nothing to mute, but one already muted can still be unmuted. */
export function getMuteItems(track: Track, toggleMute: () => Promise<void>, close: () => void): MenuItem[] {
    if (track.kind === 'folder' && !track.muted && !shouldCreateLiveTrackStrip(track, hostsPadOutputs)) {
        return [];
    }
    return [
        {
            label: 'Mute',
            checked: track.muted,
            action: () => {
                void toggleMute();
                close();
            },
        },
    ];
}

/** A folder's row has no Solo. */
export function getSoloItems(track: Track, close: () => void): MenuItem[] {
    if (track.kind === 'folder') {
        return [];
    }
    return [
        {
            label: 'Solo',
            checked: track.soloed,
            action: () => {
                soloTrack(track.id, !track.soloed);
                close();
            },
        },
    ];
}
