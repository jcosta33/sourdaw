import { type ReactElement } from 'react';

import { Loader2 } from 'lucide-react';

import { useStore } from '#/infra/store/useStore';
import { defaultLevainState, levainStore } from '#/modules/Levain/stores';
import { findLevainDevice } from '#/modules/Levain/useCases';

import { type Track } from '../../../models/Track';

type Props = {
    track: Track;
};

export const LevainLoadingSpinner = ({ track }: Props): ReactElement | null => {
    // Only bother checking if this track actually has a levain device
    const levainDevice = findLevainDevice(track.devices);
    const isLevainTrack = !!levainDevice;

    // We only subscribe if it's a levain track to avoid unnecessary re-renders on pure audio tracks
    const levainInstances = useStore(levainStore, {});
    const levainState =
        isLevainTrack && levainDevice ? (levainInstances[levainDevice.id] ?? defaultLevainState) : defaultLevainState;
    const progress = levainState.sampleLoadProgress;
    const isLoading = isLevainTrack && progress !== null && progress !== undefined;

    if (!isLoading) {
        return null;
    }

    return (
        <span role="img" aria-label="Loading Orchestral Samples" title="Loading Orchestral Samples" className="flex">
            <Loader2 className="size-3 shrink-0 text-[var(--color-accent-amber)] animate-spin" aria-hidden="true" />
        </span>
    );
};
