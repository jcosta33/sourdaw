import { type ReactElement } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { Row } from '#/components/layout';
import { TooltipProvider } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { CrumbsKeyboard } from './CrumbsKeyboard';
import { CrumbsScreenStatus, type CrumbsStatus } from './CrumbsScreenStatus';
import { CrumbsSlicePicture } from './CrumbsSlicePicture';
import { SliceOverlay } from './SliceOverlay';
import { WaveformDisplay } from './WaveformDisplay';

import type { EnvelopeParams, SliceMarker } from '../../models/CrumbsTypes';

const WAVEFORM_HEIGHT = 224;
/** From under the slice numbers to just above the keys. */
const MARKER_HEIGHT = 229;
const EMPTY_MESSAGE_CLASS_NAME =
    'absolute inset-x-0 top-[157px] text-center text-[18px] leading-6 font-light text-text-primary';
const MISSING_WAVEFORM_MESSAGE = "The waveform can't be shown";

export type CrumbsScreenSlices = {
    markers: SliceMarker[];
    activeSliceIndex: number;
    onMarkerDrag: (id: string, framePosition: number) => void;
    onSelectSlice: (index: number) => void;
    /** What shapes each slice's picture: the loaded sample's rate and the knobs heard in it. */
    sampleRate: number;
    envelope: EnvelopeParams;
    tune: number;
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

function describeSlices(markerCount: number): string {
    if (markerCount === 0) {
        return 'Each key plays one slice';
    }
    if (markerCount === 1) {
        return '1 marker';
    }
    return `${markerCount} markers`;
}

/** The line over the picture. Placed markers don't move what the keys play, which its info icon says. */
const SliceNote = ({ markerCount }: { markerCount: number }): ReactElement => (
    <Row
        align="center"
        gap={1}
        className="absolute top-[10px] left-3 right-[232px] text-[11px] leading-[14px] text-screen-label"
    >
        <span>{describeSlices(markerCount)}</span>
        {markerCount > 0 ? (
            <TooltipProvider>
                <DawInfoTip about="slice markers">The keys play 16 equal slices, wherever the markers sit.</DawInfoTip>
            </TooltipProvider>
        ) : null}
    </Row>
);

type PictureProps = Pick<CrumbsScreenProps, 'instanceId' | 'peaks' | 'totalFrames' | 'onPositionSubscribe' | 'slices'>;

/** The sample: cut into slices over their keys in Slice mode, whole in the other modes. */
const Picture = ({
    instanceId,
    peaks,
    totalFrames,
    onPositionSubscribe,
    slices,
}: PictureProps): ReactElement | null => {
    if (slices && totalFrames !== null) {
        const { sampleRate, envelope, tune } = slices;
        return (
            <CrumbsSlicePicture
                instanceId={instanceId}
                sample={{ peaks, frameCount: totalFrames, sampleRate, envelope, tune }}
                onPositionSubscribe={onPositionSubscribe}
            />
        );
    }
    if (slices) {
        return <CrumbsKeyboard litKey={null} />;
    }
    if (totalFrames === null) {
        return null;
    }
    return (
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
    );
};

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
    <div className="daw-screen @container/crumbs-screen relative h-[373px] shrink-0 overflow-hidden rounded-sm font-medium tabular-nums">
        <Picture
            instanceId={instanceId}
            peaks={peaks}
            totalFrames={totalFrames}
            onPositionSubscribe={onPositionSubscribe}
            slices={slices}
        />
        {totalFrames === null ? (
            <p id={emptyMessageId} className={EMPTY_MESSAGE_CLASS_NAME}>
                Drop a sample to begin
            </p>
        ) : null}
        {/* Mounted while empty: a screen reader announces a change only in a region it already watches. */}
        <p aria-live="polite" className={cn(EMPTY_MESSAGE_CLASS_NAME, 'pointer-events-none')}>
            {waveformMissing ? MISSING_WAVEFORM_MESSAGE : null}
        </p>
        {slices && totalFrames !== null ? (
            <>
                <SliceNote markerCount={slices.markers.length} />
                <div className="pointer-events-none absolute inset-x-0 top-[62px]" style={{ height: MARKER_HEIGHT }}>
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
