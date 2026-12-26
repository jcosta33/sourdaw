import { trackStore } from '#/modules/Arrangement/stores';

import { type AudioGraphBackend } from '../../models/AudioGraphBackend';
import { type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

import { canHoldNativeTempoLoopWriters } from './canHoldNativeTempoLoopWriters';
import { disarmEmptyTempoLoopWriters } from './disarmEmptyTempoLoopWriters';
import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { readLiveStripTracks } from './readLiveStripTracks';

export function prepareNativeHeldTempoLoopAdmission(input: {
    owner: AudioGraphBackend;
    recordingOwner?: NativeRecordingRootWitness;
    preparedAdmission?: () => 'eligible' | 'notApplicable';
}) {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    const previous = session.loopRegion;
    const project = input.recordingOwner;
    const admission = input.preparedAdmission;
    const incarnation = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation);
    if (
        !source ||
        !previous ||
        !project ||
        !project.isCurrent() ||
        !admission ||
        !incarnation ||
        session.loopFence === null ||
        !canHoldNativeTempoLoopWriters(readLiveStripTracks())
    ) {
        return null;
    }
    const fence = session.loopFence;
    const epoch = session.rearmEpoch;
    const trackRows = trackStore.value?.tracks;
    const automationEpoch = nativeLiveAutomationWriter.epoch;
    const midiEpoch = nativeLiveMidiWriter.epoch;
    function sameSession(): boolean {
        return session.backend === input.owner && session.rearmEpoch === epoch;
    }
    function owns(): boolean {
        return (
            sameSession() &&
            session.clipProgrammeSource === source &&
            session.loopRegion === previous &&
            trackStore.value?.tracks === trackRows &&
            project.isCurrent()
        );
    }
    function beforeDispatch(): 'eligible' {
        if (!owns() || !canHoldNativeTempoLoopWriters(readLiveStripTracks())) {
            throw new Error('Held native tempo loop project or writers changed during admission');
        }
        admission();
        return 'eligible';
    }
    function disarmOwnedEmptyWriters(): void {
        disarmEmptyTempoLoopWriters(automationEpoch, midiEpoch);
    }
    return {
        previous,
        incarnation,
        fence,
        source,
        project,
        epoch,
        inheritedHold: true,
        sameSession,
        owns,
        beforeDispatch,
        disarmOwnedEmptyWriters,
        wasDowngraded: () => true,
        admission,
        canHold: () => canHoldNativeTempoLoopWriters(readLiveStripTracks()),
    };
}
