import { startAudioRecording } from '#/modules/AudioEngine/useCases';

import { buildManualRecoveryMetadata } from './buildManualRecoveryMetadata';
import { recordingLifecycle } from './recordingLifecycle';

type CaptureObserver = NonNullable<Parameters<typeof startAudioRecording>[3]>;
type CaptureResult = Parameters<Parameters<typeof startAudioRecording>[1]>[0];
type ReadStartFn = Parameters<CaptureObserver>[0];
type RecoveryMetadata = NonNullable<CaptureObserver['recoveryMetadata']>;

type CaptureClockLike = {
    readStart: ReadStartFn | null;
    setReader: (readStart: ReadStartFn) => void;
    nativeOwned: boolean;
};

type ManualTrackCaptureInput = {
    owner: {
        track: {
            id: string;
            name: string;
            inputId: Parameters<typeof startAudioRecording>[2];
        };
        totalLatencySec: number;
        captureClock: CaptureClockLike;
    };
    startToken: number;
    anchorBeat: number | undefined;
    isBrowserCarrier: () => boolean;
    stillOwnsCaptureRoot: () => boolean;
    onTerminal: (result: CaptureResult) => void;
};

function createCaptureClockObserver(
    captureClock: CaptureClockLike,
    startToken: number,
    hasBrowserStopClock: () => boolean,
    recoveryMetadata: RecoveryMetadata
): CaptureObserver {
    return Object.assign(
        (readStart: ReadStartFn) => {
            if (recordingLifecycle.ownsPendingRecordingStart(startToken)) {
                captureClock.setReader(readStart);
            }
        },
        { hasBrowserStopClock, recoveryMetadata }
    );
}

export function startManualTrackCapture(input: ManualTrackCaptureInput): Promise<boolean> {
    const { owner, startToken, anchorBeat, isBrowserCarrier, stillOwnsCaptureRoot, onTerminal } = input;
    const { track, captureClock, totalLatencySec } = owner;
    function hasBrowserStopClock(): boolean {
        return stillOwnsCaptureRoot() && !captureClock.nativeOwned && isBrowserCarrier();
    }

    const recoveryMetadata = buildManualRecoveryMetadata(anchorBeat, track.name, totalLatencySec);

    return startAudioRecording(
        track.id,
        (result) => {
            captureClock.readStart = null;
            onTerminal(result);
        },
        track.inputId,
        createCaptureClockObserver(captureClock, startToken, hasBrowserStopClock, recoveryMetadata)
    );
}
