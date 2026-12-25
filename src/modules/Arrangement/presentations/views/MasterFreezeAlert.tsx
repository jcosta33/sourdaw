import { type ReactElement } from 'react';

import { AlertCircle } from 'lucide-react';

import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';
import { useTracks } from '../hooks/useTracks';

import { claimPressKeys } from './claimPressKeys';
import { TrackListBandKey } from './TrackListBandKey';

/** Stands in the band only while the master's freeze has failed; it says why and selects the master. */
export const MasterFreezeAlert = (): ReactElement | null => {
    const { tracks } = useTracks();
    const masterTrack = tracks.find((track) => track.kind === 'master');
    if (masterTrack?.freezeState.status !== 'error') {
        return null;
    }
    const message = masterTrack.freezeState.errorMessage || 'Freeze failed. Try again.';

    return (
        <TrackListBandKey
            variant="danger"
            aria-label="Master track freeze failed"
            data-testid="master-freeze-error-marker"
            tooltip={message}
            onClick={() => selectTrack(masterTrack.id)}
            onKeyDown={claimPressKeys}
        >
            <AlertCircle className="size-4" aria-hidden="true" />
        </TrackListBandKey>
    );
};
