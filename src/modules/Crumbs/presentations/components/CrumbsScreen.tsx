import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { CrumbsScreenStatus, type CrumbsStatus } from './CrumbsScreenStatus';
import { SliceOverlay } from './SliceOverlay';
import { WaveformDisplay } from './WaveformDisplay';

import type { SliceMarker } from '../../models/CrumbsTypes';

const WAVEFORM_HEIGHT = 224;
const MARKER_HEIGHT = 246;
const EMPTY_MESSAGE_CLASS_NAME =
    'absolute inset-x-0 top-[157px] text-center text-[18px] leading-6 font-light text-text-primary';
const MISSING_WAVEFORM_MESSAGE = "The waveform can't be shown";

export type CrumbsScreenSlices = {
    markers: SliceMarker[];
    activeSliceIndex: number;
    onMarkerDrag: (id: string, framePosition: number) => void;
    onSelectSlice: (index: number) => void;
};

type CrumbsScreenProps = {
    instanceId: string;
    peaks: number[];
    /** Null while no sample is loaded. */
    totalFrames: number | null;
    onPositionSubscribe: (instanceId: string, callback: (pos: number) => void) => () => void;
    /** Null outside Slice mode. */
    slices: CrumbsScreenSlices | null;
    status: CrumbsStatus | null;
    /** A sample is loaded and there is nothing to draw for it. */
    waveformMissing: boolean;
    activeVoices: number;
    recorderFailure: string | null;
    emptyMessageId: string;
};

/** The keys cut the sample into 16 equal pieces, wherever the markers sit. */
function describeSlices(markerCount: number): string {
    if (markerCount === 0) {
        return 'Each key plays one slice';
    }
    if (markerCount === 1) {
        return '1 marker, keys play 16 equal slices';
    }
    return `${markerCount} markers, keys play 16 equal slices`;
}

export const CrumbsScreen = ({
    instanceId,
    peaks,
    totalFrames,
    onPositionSubscribe,
    slices,
    status,
    waveformMissing,
    activeVoices,
    recorderFailure,
    emptyMessageId,
}: CrumbsScreenProps): ReactElement => (
    <div className="daw-screen relative h-[373px] shrink-0 overflow-hidden rounded-sm font-medium tabular-nums">
        {totalFrames === null ? (
            <p id={emptyMessageId} className={EMPTY_MESSAGE_CLASS_NAME}>
                Drop a sample to begin
            </p>
        ) : (
            <div className="absolute inset-x-0 top-16">
                <WaveformDisplay
                    instanceId={instanceId}
                    peaks={peaks}
                    totalFrames={totalFrames}
                    onPositionSubscribe={onPositionSubscribe}
                    height={WAVEFORM_HEIGHT}
                    className="block text-screen-crumbs"
                />
            </div>
        )}
        {/* Mounted while empty: a screen reader announces a change only in a region it already watches. */}
        <p aria-live="polite" className={cn(EMPTY_MESSAGE_CLASS_NAME, 'pointer-events-none')}>
            {waveformMissing ? MISSING_WAVEFORM_MESSAGE : null}
        </p>
        {slices && totalFrames !== null ? (
            <>
                <p className="absolute top-[10px] left-3 right-[232px] bg-screen text-[11px] leading-[14px] text-screen-label">
                    {describeSlices(slices.markers.length)}
                </p>
                <div className="absolute inset-x-0 top-[62px]" style={{ height: MARKER_HEIGHT }}>
                    <SliceOverlay
                        markers={slices.markers}
                        totalFrames={totalFrames}
                        activeSliceIndex={slices.activeSliceIndex}
                        height={MARKER_HEIGHT}
                        onMarkerDrag={slices.onMarkerDrag}
                        onSelectSlice={slices.onSelectSlice}
                    />
                </div>
            </>
        ) : null}
        <CrumbsScreenStatus status={status} activeVoices={activeVoices} />
        {recorderFailure ? (
            <p
                role="alert"
                className={cn(
                    'absolute top-[10px] left-3 right-[232px] break-words bg-screen',
                    'text-[11px] leading-[14px] text-state-record'
                )}
            >
                {recorderFailure}
            </p>
        ) : null}
    </div>
);
