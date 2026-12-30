import { type CSSProperties, type ReactElement } from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row, Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { parseCssColor } from '#/utils/UI/signalInk';

import { loopStationStore, type LoopSlot, type LoopStationState } from '../../stores/loopStationStore';
import { getLoopStationTracks } from '../../useCases/getLoopStationTracks';

import { LoopSlotCell } from './LoopSlotCell';
import { LoopStationToolbar } from './LoopStationToolbar';
import { OrphanLoopSlots } from './OrphanLoopSlots';

const emptyLoopState: LoopStationState = {
    slots: [],
    sceneCount: 8,
    activeScene: 0,
    armed: false,
    syncToTransport: true,
    recordQuantization: 'bar',
    fixedLoopLengthBars: 0,
};

type ColumnTrack = {
    id: string;
    name: string;
    color: string;
    canStartCapture: boolean;
};

type LoopStationColumnProps = {
    track: ColumnTrack;
    rowCount: number;
    slots: LoopSlot[];
    numerator: number;
    beatsPerBar: number;
    discretePlayheadPosition: number;
};

function trackColorStyle(color: string): CSSProperties & { '--track-color'?: string } {
    return parseCssColor(color) === null ? {} : { '--track-color': color };
}

function LoopStationColumn({
    track,
    rowCount,
    slots,
    numerator,
    beatsPerBar,
    discretePlayheadPosition,
}: LoopStationColumnProps): ReactElement {
    return (
        <Stack className="loop-station-column min-w-0 flex-[1_0_226px]" style={trackColorStyle(track.color)}>
            <Row
                className="sticky top-0 z-10 h-[23px] shrink-0 gap-[7px] border-b border-border-hairline bg-surface-base pr-2 pb-[3px] pl-4"
                title={track.name}
            >
                <span aria-hidden="true" className="track-row-strip h-3 w-0.5 shrink-0" />
                <span className="truncate text-dense leading-4 text-text-primary">{track.name}</span>
            </Row>
            {Array.from({ length: rowCount }, (_, row) => (
                <LoopSlotCell
                    key={row}
                    trackId={track.id}
                    trackName={track.name}
                    canStartCapture={track.canStartCapture}
                    row={row}
                    slot={slots.find((slot) => slot.trackId === track.id && slot.row === row)}
                    numerator={numerator}
                    beatsPerBar={beatsPerBar}
                    discretePlayheadPosition={discretePlayheadPosition}
                />
            ))}
        </Stack>
    );
}

function SlotNumberColumn({ rowCount }: { rowCount: number }): ReactElement {
    return (
        <Stack shrink={false} className="w-[26px]">
            <div className="sticky top-0 z-10 h-[23px] shrink-0 border-b border-border-hairline bg-surface-base" />
            {Array.from({ length: rowCount }, (_, row) => (
                <Row
                    justify="center"
                    shrink={false}
                    className="h-[67px] border-b border-border-hairline text-dense text-text-tertiary"
                    key={row}
                >
                    {row + 1}
                </Row>
            ))}
        </Stack>
    );
}

export const LoopStationPanel = (): ReactElement => {
    const loopState = useStore(loopStationStore, emptyLoopState);
    const trackState = useStore(trackStore, defaultTrackState);
    const transport = useStore(transportStore, defaultTransportState);
    const tracks = getLoopStationTracks(trackState.tracks, loopState.slots).map((track) => ({
        id: track.id,
        name: track.name,
        color: track.color,
        canStartCapture: track.kind === 'audio' && track.armed,
    }));
    const rowCount = Math.max(8, loopState.sceneCount);
    const beatsPerBar = transport.timeSignatureNumerator * (4 / transport.timeSignatureDenominator);

    return (
        <DawPanelSurface role="region" aria-label="Loop station">
            <LoopStationToolbar
                syncToTransport={loopState.syncToTransport}
                armed={loopState.armed}
                fixedLoopLengthBars={loopState.fixedLoopLengthBars}
                isTicking={loopState.syncToTransport && transport.isPlaying}
                numerator={transport.timeSignatureNumerator}
                discretePlayheadPosition={transport.playheadPosition}
            />

            <OrphanLoopSlots />

            {tracks.length > 0 ? (
                <div className="flex-1 overflow-auto">
                    <Row align="stretch" role="grid" aria-label="Loop slots">
                        <SlotNumberColumn rowCount={rowCount} />
                        {tracks.map((track) => (
                            <LoopStationColumn
                                key={track.id}
                                track={track}
                                rowCount={rowCount}
                                slots={loopState.slots}
                                numerator={transport.timeSignatureNumerator}
                                beatsPerBar={beatsPerBar}
                                discretePlayheadPosition={transport.playheadPosition}
                            />
                        ))}
                    </Row>
                </div>
            ) : (
                <Row justify="center" grow className="p-6">
                    <div className="max-w-sm">
                        <DawEmptyState
                            plain
                            title="No tracks to loop"
                            description="Add an audio track to start recording loops."
                        />
                    </div>
                </Row>
            )}
        </DawPanelSurface>
    );
};
