import { type ReactElement, useState } from 'react';

import { DawValueReadout } from '#/components/daw/DawValueReadout';
import { Slider } from '#/components/ui/slider';
import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { setTrackGain, setTrackPan } from '#/modules/Arrangement/useCases';
import { isRecordingAutomation, releaseTouchAutomation } from '#/modules/Automation/useCases';
import { executeAppAction } from '#/modules/Command/useCases';
import { MidiLearnButton } from '#/modules/ControlSurface/presentations/views';
import { PlayingMixerValue } from '#/modules/Transport/presentations/views';
import { formatGainDb, PAN_SCALE_MAX } from '#/utils/audioLevelLaw';

import { type Track } from '../../../models/TrackViewTypes';
import {
    formatPan,
    GAIN_POSITION_MAX,
    gainToPosition,
    parseGainEntry,
    parsePanEntry,
    positionToGain,
    UNITY_GAIN_POSITION,
} from '../../helpers/trackLevelReadout';

type TrackLevelSectionProps = {
    track: Track;
};

type LevelParameter = 'gain' | 'pan';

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

    // A latch or write pass still holds the ridden value, so the engine stays with what that pass writes.
    if (isRecordingAutomation(track.id, parameterId)) {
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

type VcaLevelSliderProps = {
    label: string;
    gain: number;
    gainAt: (position: number) => number;
    onPreview: (gain: number) => void;
    onCommit: (gain: number) => void;
    onRelease: () => void;
};

const VcaLevelSlider = ({
    label,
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
        onKeyUp={onRelease}
        onDoubleClickCapture={(event) => event.stopPropagation()}
    >
        <Slider
            value={[gainToPosition(gain)]}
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
            aria-valuetext={`${formatGainDb(gain)} dB`}
        />
    </div>
);

const GainControl = ({ track }: TrackLevelSectionProps): ReactElement => {
    const gesture = useLevelGesture(track, 'gain');
    const position = gainToPosition(gesture.value);
    const savedPosition = gainToPosition(track.gain);
    const isVca = track.kind === 'vca';
    const caption = isVca ? 'Level' : 'Volume';
    const accessibleName = `${track.name} ${caption.toLowerCase()}`;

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

    return (
        <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex items-start gap-1">
                <div
                    role="presentation"
                    data-testid="inspector-track-gain-release"
                    onPointerUp={gesture.release}
                    onKeyUp={gesture.release}
                >
                    <div data-testid="inspector-track-gain">
                        <DawValueReadout
                            label={caption}
                            ariaLabel={accessibleName}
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
                <div className="-mt-1">
                    <MidiLearnButton targetType="trackGain" trackId={track.id} />
                </div>
            </div>
            {isVca ? (
                <VcaLevelSlider
                    label={accessibleName}
                    gain={gesture.value}
                    gainAt={gainAt}
                    onPreview={gesture.preview}
                    onCommit={gesture.commit}
                    onRelease={gesture.release}
                />
            ) : null}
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

    return (
        <div className="flex min-w-0 flex-col items-end gap-2">
            <div className="flex items-start gap-1">
                <div className="-mt-1">
                    <MidiLearnButton targetType="trackPan" trackId={track.id} />
                </div>
                <div
                    role="presentation"
                    data-testid="inspector-track-pan"
                    onPointerUp={gesture.release}
                    onKeyUp={gesture.release}
                >
                    <DawValueReadout
                        label="Pan"
                        ariaLabel={`${track.name} pan`}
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
            </div>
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
