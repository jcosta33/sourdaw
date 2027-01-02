import { type ReactElement, useState } from 'react';

import { DawValueReadout } from '#/components/daw/DawValueReadout';
import { Slider } from '#/components/ui/slider';
import { logger } from '#/infra/logger/appLogger';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';
import { setTrackGain, setTrackPan } from '#/modules/Arrangement/useCases';
import { isRecordingIntoPlayingLane, releaseTouchAutomation } from '#/modules/Automation/useCases';
import { executeAppAction } from '#/modules/Command/useCases';
import { MidiLearnContextMenu } from '#/modules/ControlSurface/presentations/views';
import { PlayingMixerValue } from '#/modules/Transport/presentations/views';
import { formatGainDb, PAN_SCALE_MAX } from '#/utils/audioLevelLaw';

import { type Track } from '../../../models/TrackViewTypes';
import {
    formatPan,
    GAIN_POSITION_MAX,
    gainToPosition,
    gainToSliderPosition,
    parseGainEntry,
    parsePanEntry,
    positionToGain,
    UNITY_GAIN_POSITION,
} from '../../helpers/trackLevelReadout';

import { claimRemoveKey } from './claimRemoveKey';

type TrackLevelSectionProps = {
    track: Track;
};

type LevelParameter = 'gain' | 'pan';

const EMPTY_TRACKS: readonly Track[] = [];

const VcaMemberCount = ({ trackId }: { trackId: string }): ReactElement => {
    const count = useStoreSelector(
        trackStore,
        (state) => (state?.tracks ?? EMPTY_TRACKS).filter((candidate) => candidate.vcaGroupId === trackId).length
    );

    return (
        <div className="flex flex-col items-end gap-1 text-right">
            <span className="text-[11px] leading-[14px] text-text-tertiary">Tracks</span>
            <span className="text-[19px] leading-6 [font-weight:var(--weight-large)] tabular-nums text-text-primary">
                {count}
            </span>
        </div>
    );
};

const writeEngine = (trackId: string, parameterId: LevelParameter, value: number): void => {
    if (parameterId === 'gain') {
        setTrackGain(trackId, value, true);
        return;
    }
    setTrackPan(trackId, value, true);
};

const releaseTouch = (track: Track, parameterId: LevelParameter): void => {
    if (track.automationMode === 'touch') {
        releaseTouchAutomation(track.id, parameterId);
    }
};

/** Ends a ride that will not be saved, without adding the saved value to the lane it was written into. */
const restoreEngineFromProjectTruth = (track: Track, parameterId: LevelParameter): void => {
    releaseTouch(track, parameterId);

    // The lane will play the ridden value once the pass commits, so the engine keeps it.
    if (isRecordingIntoPlayingLane(track.id, parameterId)) {
        return;
    }

    const committed = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
    const saved = committed?.[parameterId] ?? track[parameterId];
    const notAGesture = { automationRecordingPolicy: 'suppressed' } as const;
    if (parameterId === 'gain') {
        setTrackGain(track.id, saved, true, notAGesture);
        return;
    }
    setTrackPan(track.id, saved, true, notAGesture);
};

const levelAction = (
    track: Track,
    parameterId: LevelParameter,
    value: number
): Parameters<typeof executeAppAction>[0] => {
    if (parameterId === 'gain') {
        return { type: 'setTrackGain', payload: { trackId: track.id, gain: value, expectedGain: track.gain } };
    }
    return { type: 'setTrackPan', payload: { trackId: track.id, pan: value, expectedPan: track.pan } };
};

const commitLevelGesture = (
    action: Parameters<typeof executeAppAction>[0],
    track: Track,
    parameterId: LevelParameter,
    clearGesture: () => void
): void => {
    void (async () => {
        try {
            await executeAppAction(action);
        } catch (error) {
            logger.error(new Error(`Inspector level commit failed for action: ${action.type}`, { cause: error }));
            restoreEngineFromProjectTruth(track, parameterId);
        } finally {
            clearGesture();
            releaseTouch(track, parameterId);
        }
    })();
};

/** The value one level control shows, and the preview, write and abandonment of its gestures. */
function useLevelGesture(track: Track, parameterId: LevelParameter) {
    const [localValue, setLocalValue] = useState<number | null>(null);

    const preview = (value: number): void => {
        setLocalValue(value);
        writeEngine(track.id, parameterId, value);
    };
    const abandon = (): void => {
        setLocalValue(null);
        restoreEngineFromProjectTruth(track, parameterId);
    };
    const commit = (value: number): void => {
        // The saved value is never written back: the writer would clamp one above its range.
        if (value === track[parameterId]) {
            abandon();
            return;
        }
        setLocalValue(value);
        commitLevelGesture(levelAction(track, parameterId, value), track, parameterId, () => setLocalValue(null));
    };

    return {
        value: localValue ?? track[parameterId],
        preview,
        commit,
        abandon,
        release: (): void => releaseTouch(track, parameterId),
    };
}

/** The gain gesture, and how the fader travel its controls work in reads as a level. */
function useGainTravel(track: Track) {
    const gesture = useLevelGesture(track, 'gain');
    const position = gainToPosition(gesture.value);
    const savedPosition = gainToPosition(track.gain);

    // A gesture that ends where the saved level sits means that level, even one above the travel.
    const gainAt = (at: number): number => {
        if (at === savedPosition) {
            return track.gain;
        }
        return positionToGain(at);
    };
    const printPosition = (at: number) => {
        let gain = positionToGain(at);
        if (at === position) {
            gain = gesture.value;
        }
        return { text: formatGainDb(gain), unit: 'dB' };
    };

    return { gesture, position, gainAt, printPosition };
}

type VcaLevelSliderProps = {
    label: string;
    describedBy: string;
    gain: number;
    gainAt: (position: number) => number;
    onPreview: (gain: number) => void;
    onCommit: (gain: number) => void;
    onRelease: () => void;
};

const VcaLevelSlider = ({
    label,
    describedBy,
    gain,
    gainAt,
    onPreview,
    onCommit,
    onRelease,
}: VcaLevelSliderProps): ReactElement => (
    // The slider's own typed entry reads its raw travel, so it stays shut; the readout takes typed decibels.
    <div
        role="presentation"
        onPointerUp={onRelease}
        onKeyDown={claimRemoveKey}
        onKeyUp={onRelease}
        onDoubleClickCapture={(event) => event.stopPropagation()}
    >
        <Slider
            value={[gainToSliderPosition(gain)]}
            defaultValue={[UNITY_GAIN_POSITION]}
            max={GAIN_POSITION_MAX}
            step={0.5}
            onValueChange={([position]) => {
                if (position !== undefined) {
                    onPreview(gainAt(position));
                }
            }}
            onValueCommit={([position]) => {
                if (position !== undefined) {
                    onCommit(gainAt(position));
                }
            }}
            aria-label={label}
            aria-describedby={describedBy}
            aria-valuetext={`${formatGainDb(gain)} dB`}
        />
    </div>
);

const GainControl = ({ track }: TrackLevelSectionProps): ReactElement => {
    const { gesture, position, gainAt, printPosition } = useGainTravel(track);
    const isVca = track.kind === 'vca';
    const caption = isVca ? 'Level' : 'Volume';
    const accessibleName = `${track.name} ${caption.toLowerCase()}`;

    return (
        <div className="flex min-w-0 flex-1 flex-col gap-2">
            <MidiLearnContextMenu
                targetType="trackGain"
                trackId={track.id}
                label={accessibleName}
                className="flex flex-col gap-2"
            >
                {({ describedBy, mappingStatus }) => (
                    <>
                        <div className={isVca ? 'flex items-end justify-between gap-3' : undefined}>
                            <div
                                role="presentation"
                                className="w-fit"
                                data-testid="inspector-track-gain-release"
                                onPointerUp={gesture.release}
                                onKeyUp={gesture.release}
                            >
                                <div data-testid="inspector-track-gain">
                                    <DawValueReadout
                                        label={caption}
                                        ariaLabel={accessibleName}
                                        aria-describedby={describedBy}
                                        value={position}
                                        min={0}
                                        max={GAIN_POSITION_MAX}
                                        step={1}
                                        format={printPosition}
                                        parse={parseGainEntry}
                                        onChange={(at) => gesture.commit(gainAt(at))}
                                        onPreview={(at) => gesture.preview(gainAt(at))}
                                        onPreviewCancel={gesture.abandon}
                                        dragBasis={`${track.id}:${track.gain}`}
                                        resetValue={UNITY_GAIN_POSITION}
                                    />
                                </div>
                            </div>
                            {isVca ? <VcaMemberCount trackId={track.id} /> : null}
                        </div>
                        {mappingStatus}
                        {isVca ? (
                            <VcaLevelSlider
                                label={accessibleName}
                                describedBy={describedBy}
                                gain={gesture.value}
                                gainAt={gainAt}
                                onPreview={gesture.preview}
                                onCommit={gesture.commit}
                                onRelease={gesture.release}
                            />
                        ) : null}
                    </>
                )}
            </MidiLearnContextMenu>
            <PlayingMixerValue
                trackId={track.id}
                automationMode={track.automationMode}
                parameter="gain"
                baseValue={`${formatGainDb(gesture.value)} dB`}
            />
        </div>
    );
};

const PanControl = ({ track }: TrackLevelSectionProps): ReactElement => {
    const gesture = useLevelGesture(track, 'pan');
    const accessibleName = `${track.name} pan`;

    return (
        <div className="flex min-w-0 flex-col items-end gap-2">
            <MidiLearnContextMenu
                targetType="trackPan"
                trackId={track.id}
                label={accessibleName}
                className="flex flex-col items-end gap-2"
            >
                {({ describedBy, mappingStatus }) => (
                    <>
                        <div
                            role="presentation"
                            data-testid="inspector-track-pan"
                            onPointerUp={gesture.release}
                            onKeyUp={gesture.release}
                        >
                            <DawValueReadout
                                label="Pan"
                                ariaLabel={accessibleName}
                                aria-describedby={describedBy}
                                align="right"
                                value={gesture.value}
                                min={-PAN_SCALE_MAX}
                                max={PAN_SCALE_MAX}
                                step={1}
                                format={(pan) => ({ text: formatPan(pan) })}
                                parse={parsePanEntry}
                                onChange={gesture.commit}
                                onPreview={gesture.preview}
                                onPreviewCancel={gesture.abandon}
                                dragBasis={`${track.id}:${track.pan}`}
                                resetValue={0}
                            />
                        </div>
                        {mappingStatus}
                    </>
                )}
            </MidiLearnContextMenu>
            <PlayingMixerValue
                trackId={track.id}
                automationMode={track.automationMode}
                parameter="pan"
                baseValue={formatPan(gesture.value)}
            />
        </div>
    );
};

export const TrackLevelSection = ({ track }: TrackLevelSectionProps): ReactElement => (
    <div className="flex items-start gap-3">
        <GainControl track={track} />
        {track.kind === 'vca' ? null : <PanControl track={track} />}
    </div>
);
