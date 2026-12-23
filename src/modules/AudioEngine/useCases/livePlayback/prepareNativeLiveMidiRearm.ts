import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type EngineLoopRegion } from '../../models/EngineTransportPosition';

import { buildNativeLiveMidiPass } from './buildNativeLiveMidiPass';
import { currentStripTracks } from './currentStripTracks';
import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { readAttachedEngineInstanceIds } from './readAttachedEngineInstanceIds';
import { recordAbandonedMidiTargets } from './recordAbandonedMidiTargets';
import { reportNativeLiveMidiExclusions } from './reportNativeLiveMidiExclusions';
import { secondsToFrames } from './secondsToFrames';
import { settleOwedMidiClears } from './settleOwedMidiClears';
import { watchNativeLiveMidiEdits } from './watchNativeLiveMidiEdits';

export type PreparedNativeLiveMidiRearm = Readonly<{
    prevEpoch: number;
    commands: readonly AudioGraphCommand[];
    claimInFlight: () => void;
    releaseInFlight: () => void;
    commit: () => Promise<void>;
}>;

/**
 * Prepare a MIDI writer re-arm against the incoming effective loop region
 * without mutating `nativeLiveMidiWriter.pass` or bumping `epoch` until the
 * caller's fenced engine batch applies (#7741).
 */
export function prepareNativeLiveMidiRearm(
    effectiveLoopRegion: EngineLoopRegion | null
): PreparedNativeLiveMidiRearm | null {
    const outgoingPass = nativeLiveMidiWriter.pass;
    if (!outgoingPass) {
        return null;
    }
    const prevEpoch = nativeLiveMidiWriter.epoch;
    const positionSeconds = nativeEnginePlayheadFeed.reading?.positionSeconds ?? outgoingPass.entrySeconds;
    let loopRegion: EngineLoopRegion | null = null;
    if (
        effectiveLoopRegion &&
        secondsToFrames(positionSeconds, outgoingPass.sampleRate) <
            secondsToFrames(effectiveLoopRegion.endSeconds, outgoingPass.sampleRate)
    ) {
        loopRegion = effectiveLoopRegion;
    }
    const built = buildNativeLiveMidiPass({
        stripTracks: currentStripTracks(outgoingPass.stripTracks),
        attachedInstanceIds: readAttachedEngineInstanceIds(),
        carriedStripIds: outgoingPass.carriedStripIds,
        sampleRate: outgoingPass.sampleRate,
        positionSeconds,
        loopRegion,
        entryLoopWraps: null,
        loopWraps: null,
    });
    const { pass: nextPass, openingBatch, exclusions } = built;
    const outgoingTargets = outgoingPass.targets;

    async function commit(): Promise<void> {
        reportNativeLiveMidiExclusions(exclusions);
        if (nativeLiveMidiWriter.epoch !== prevEpoch) {
            nativeLiveMidiWriter.pendingRearm = true;
            return;
        }
        nativeLiveMidiWriter.epoch += 1;
        const newEpoch = nativeLiveMidiWriter.epoch;
        recordAbandonedMidiTargets(outgoingTargets, nextPass.targets);
        nativeLiveMidiWriter.pass = nextPass;
        watchNativeLiveMidiEdits();
        nextPass.openingPending = false;
        for (const admission of openingBatch.admissions) {
            admission.slot.cursor += admission.admitted;
            admission.slot.held = admission.heldAfter;
            if (admission.heldEventIndicesAfter !== undefined) {
                admission.slot.heldEventIndices = admission.heldEventIndicesAfter;
            }
        }
        if (openingBatch.loopWraps !== undefined) {
            nextPass.lastLoopWraps = openingBatch.loopWraps;
        }
        if (openingBatch.lastClearedBeforeSeconds !== undefined) {
            nextPass.lastClearedBeforeSeconds = openingBatch.lastClearedBeforeSeconds;
        }
        if (nativeLiveMidiWriter.owedClears.size > 0) {
            await settleOwedMidiClears(newEpoch);
        }
    }

    let claimedInFlight = false;

    return {
        prevEpoch,
        commands: openingBatch.commands,
        claimInFlight: () => {
            if (nativeLiveMidiWriter.inFlightEpoch !== prevEpoch) {
                nativeLiveMidiWriter.inFlightEpoch = prevEpoch;
                claimedInFlight = true;
            }
        },
        releaseInFlight: () => {
            if (claimedInFlight && nativeLiveMidiWriter.inFlightEpoch === prevEpoch) {
                nativeLiveMidiWriter.inFlightEpoch = null;
            }
        },
        commit,
    };
}
