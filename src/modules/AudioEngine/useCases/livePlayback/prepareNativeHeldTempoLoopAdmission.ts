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

function externalReady(check: (() => boolean) | undefined): check is () => boolean {
    return check !== undefined && check();
}

export function prepareNativeHeldTempoLoopAdmission(input: {
    owner: AudioGraphBackend;
    recordingOwner?: NativeRecordingRootWitness;
    preparedAdmission?: () => 'eligible' | 'notApplicable';
    preparedExternalEligibility?: () => boolean;
}) {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    const previous = session.loopRegion;
    const project = input.recordingOwner;
    const admission = input.preparedAdmission;
    const externalEligibility = input.preparedExternalEligibility;
    const incarnation = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation);
    if (
        !source ||
        !previous ||
        !project ||
        !project.isCurrent() ||
        !admission ||
        !externalReady(externalEligibility) ||
        !incarnation ||
        session.loopFence === null ||
        !canHoldNativeTempoLoopWriters(readLiveStripTracks())
    ) {
        return null;
    }
    const fence = session.loopFence;
    const requiredProject = project;
    const requiredAdmission = admission;
    const requiredEligibility = externalEligibility;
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
            requiredProject.isCurrent()
        );
    }
    function beforeDispatch(): 'eligible' {
        if (!owns() || !canHold()) {
            throw new Error('Held native tempo loop project or writers changed during admission');
        }
        requiredAdmission();
        return 'eligible';
    }
    function disarmOwnedEmptyWriters(): void {
        disarmEmptyTempoLoopWriters(automationEpoch, midiEpoch);
    }
    function canHold(): boolean {
        return requiredEligibility() && canHoldNativeTempoLoopWriters(readLiveStripTracks());
    }
    return {
        previous,
        incarnation,
        fence,
        source,
        project: requiredProject,
        epoch,
        inheritedHold: true,
        sameSession,
        owns,
        beforeDispatch,
        disarmOwnedEmptyWriters,
        wasDowngraded: () => true,
        admission: requiredAdmission,
        canHold,
    };
}
