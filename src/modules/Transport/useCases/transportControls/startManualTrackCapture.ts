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
    startFrame?: number;
    allowLateStart?: true;
    allowLateObserver?: boolean;
    stopsAtAdmission?: number;
};

function createCaptureClockObserver(input: {
    captureClock: CaptureClockLike;
    startToken: number;
    hasBrowserStopClock: () => boolean;
    recoveryMetadata: RecoveryMetadata;
    startFrame?: number;
    allowLateStart?: true;
    allowLateObserver?: boolean;
    stopsAtAdmission?: number;
}): CaptureObserver {
    const {
        captureClock,
        startToken,
        hasBrowserStopClock,
        recoveryMetadata,
        startFrame,
        allowLateStart,
        allowLateObserver,
        stopsAtAdmission,
    } = input;
    const observerMetadata: {
        hasBrowserStopClock: () => boolean;
        recoveryMetadata: RecoveryMetadata;
        startFrame?: number;
        allowLateStart?: true;
    } = {
        hasBrowserStopClock,
        recoveryMetadata,
    };
    if (startFrame !== undefined) {
        observerMetadata.startFrame = startFrame;
        observerMetadata.allowLateStart = allowLateStart ?? true;
    }
    return Object.assign(
        (readStart: ReadStartFn) => {
            const canObserve =
                recordingLifecycle.ownsPendingRecordingStart(startToken) ||
                (allowLateObserver === true &&
                    recordingLifecycle.isLatestRecordingStart(startToken) &&
                    recordingLifecycle.recordingStopCount === stopsAtAdmission);
            if (canObserve) {
                captureClock.setReader(readStart);
            }
        },
        observerMetadata
    );
}

export function startManualTrackCapture(input: ManualTrackCaptureInput): Promise<boolean> {
    const {
        owner,
        startToken,
        anchorBeat,
        isBrowserCarrier,
        stillOwnsCaptureRoot,
        onTerminal,
        startFrame,
        allowLateStart,
        allowLateObserver,
        stopsAtAdmission,
    } = input;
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
        createCaptureClockObserver({
            captureClock,
            startToken,
            hasBrowserStopClock,
            recoveryMetadata,
            startFrame,
            allowLateStart,
            allowLateObserver,
            stopsAtAdmission,
        })
    );
}
