/** The track menu's items that switch something on and off, and how its entries are marked. */

import { Check, ChevronRight } from 'lucide-react';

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
    /** The item replaces the menu's entries with a second view. */
    opensView?: boolean;
};

export function getTickProps(role: 'menuitemcheckbox' | 'menuitemradio', checked: boolean) {
    return {
        role,
        'aria-checked': checked,
        leadingContent: checked ? <Check className="size-3" aria-hidden="true" /> : undefined,
    };
}

export function getItemProps({ checked, opensView }: MenuItem) {
    if (opensView) {
        return { role: 'menuitem', trailingContent: <ChevronRight className="size-3" aria-hidden="true" /> };
    }
    if (checked === undefined) {
        return { role: 'menuitem' };
    }
    return getTickProps('menuitemcheckbox', checked);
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
