import { type CSSProperties, type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { ScrollArea, ScrollBar } from '#/components/ui/scroll-area';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { timelineEditingStore } from '#/modules/Arrangement/stores';
import { getTracksShownInViews } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../models/TrackViewTypes';
import { useTracks } from '../hooks/useTracks';
import { useWorkspaceState } from '../hooks/useWorkspaceState';

import { getMixerChannelTracks } from './getMixerChannelTracks';
import { ExpandedChannelStrip } from './Mixer/ExpandedChannelStrip';
import { containRemoveKey } from './Mixer/expandedChannelStrip/menuKeyboard';
import { MasterChannelStrip } from './Mixer/MasterChannelStrip';
import { VcaChannelStrip } from './Mixer/VcaChannelStrip';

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

    return (
        <Stack shrink={false} style={style} role="region" aria-label="Mixer panel">
            {/* The viewport content fills the dock; the padding keeps a strip that takes the focus clear of Master,
                which stays at the right edge. */}
            <ScrollArea
                className={cn(
                    'mixer-strips min-h-0 flex-1',
                    '[&_[data-slot=scroll-area-viewport]]:scroll-pr-24 [&_[data-slot=scroll-area-viewport]>div]:h-full'
                )}
            >
                {/* Delete removes nothing on a strip. Only an insert row does, and it takes the key first. */}
                <Row
                    role="grid"
                    aria-label={`Mixer channels, ${channelTracks.length} channels`}
                    align="stretch"
                    className="h-full min-h-[205px] w-max min-w-full"
                    onKeyDown={containRemoveKey}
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
                        narrow={channelStripWidth === 'narrow'}
                    />
                </Row>
                <ScrollBar orientation="horizontal" />
            </ScrollArea>
        </Stack>
    );
};
