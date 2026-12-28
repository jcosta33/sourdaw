import { type ReactElement } from 'react';

import { AlertCircle } from 'lucide-react';

import { useItemFocusRecovery } from '#/components/useItemFocusRecovery';

import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../hooks/useTracks';

import { TrackListBandKey } from './TrackListBandKey';

type MasterFreezeAlertProps = {
    /** The alert went while it had the focus. */
    onFocusLost?: () => void;
};

/** Stands in the band only while the master's freeze has failed; it says why and selects the master. */
export const MasterFreezeAlert = ({ onFocusLost }: MasterFreezeAlertProps): ReactElement | null => {
    const { tracks } = useTracks();
    const masterTrack = tracks.find((track) => track.kind === 'master');
    const { ownFocus, releaseFocusOnBlur } = useItemFocusRecovery({
        orderedIds: masterTrack?.freezeState.status === 'error' ? [masterTrack.id] : [],
        // The one item here has no neighbour to take the focus.
        focusItem: () => undefined,
        focusAfterLast: () => onFocusLost?.(),
    });
    if (masterTrack?.freezeState.status !== 'error') {
        return null;
    }
    const message = masterTrack.freezeState.errorMessage || 'Freeze failed. Try again.';

    return (
        <TrackListBandKey
            variant="destructive"
            aria-label="Master track freeze failed"
            data-testid="master-freeze-error-marker"
            tooltip={message}
            onClick={() => selectTrack(masterTrack.id)}
            onFocus={() => ownFocus(masterTrack.id)}
            onBlur={releaseFocusOnBlur}
        >
            <AlertCircle className="size-4" aria-hidden="true" />
        </TrackListBandKey>
    );
};
