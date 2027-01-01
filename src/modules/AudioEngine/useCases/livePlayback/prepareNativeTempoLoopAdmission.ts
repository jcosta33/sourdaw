import { trackStore } from '#/modules/Arrangement/stores';

import { type AudioGraphBackend } from '../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

import { canHoldNativeTempoLoopWriters } from './canHoldNativeTempoLoopWriters';
import { disarmEmptyTempoLoopWriters } from './disarmEmptyTempoLoopWriters';
import { loopSeamFrames } from './loopSeamFrames';
import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { type PreparedNativeLiveClipReplacement } from './prepareNativeLiveClipReplacement';
import { readLiveStripTracks } from './readLiveStripTracks';

function sameAuthoredLoop(previous: EngineLoopRegion, next: EngineLoopRegion): boolean {
    return (
        !!previous.authoredBounds &&
        !!next.authoredBounds &&
        previous.authoredBounds.startBeat === next.authoredBounds.startBeat &&
        previous.authoredBounds.endBeat === next.authoredBounds.endBeat &&
        next.enabled
    );
}

type PhaseInput = Readonly<{
    owner: AudioGraphBackend;
    maps: EngineTransportMaps;
    recordingOwner?: NativeRecordingRootWitness;
    preparedAdmission?: () => 'eligible' | 'notApplicable';
    preparedExternalEligibility?: () => boolean;
    clipPlan: PreparedNativeLiveClipReplacement;
    hasMidiCommands: boolean;
}>;

function clipPlanMatches(input: PhaseInput, source: NativeClipProgrammeSource): boolean {
    return (
        input.clipPlan.kind === 'ready' &&
        input.clipPlan.tempoReprojectionSafe &&
        !input.hasMidiCommands &&
        input.clipPlan.source === source
    );
}

function phaseSessionReady(previous: EngineLoopRegion, next: EngineLoopRegion): boolean {
    return (
        sameAuthoredLoop(previous, next) &&
        nativeLiveGraphSession.loopEnabled &&
        nativeLiveGraphSession.loopProjection === 'exact' &&
        canHoldNativeTempoLoopWriters(readLiveStripTracks())
    );
}

function ensureCurrentProject(project: NativeRecordingRootWitness | undefined): void {
    if (project && !project.isCurrent()) {
        throw new Error('Native tempo loop project changed during preparation');
    }
}

function readPhaseBase(input: PhaseInput) {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    const previous = session.loopRegion;
    const next = input.maps.loopRegion;
    const project = input.recordingOwner;
    const admission = input.preparedAdmission;
    ensureCurrentProject(project);
    if (!admission || admission() !== 'eligible' || !project || !source || !previous || !next) {
        return null;
    }
    const externalEligibility = input.preparedExternalEligibility;
    if (!externalEligibility || !externalEligibility()) {
        return null;
    }
    if (!clipPlanMatches(input, source)) {
        return null;
    }
    if (!phaseSessionReady(previous, next)) {
        return null;
    }
    return { session, source, previous, next, project, admission, externalEligibility, owner: input.owner };
}

type PhaseBase = NonNullable<ReturnType<typeof readPhaseBase>>;

function createPhaseWitness(base: PhaseBase, incarnation: string, fence: number) {
    const { session, source, previous, project, admission, externalEligibility, owner } = base;
    const epoch = session.rearmEpoch;
    const trackRows = trackStore.value?.tracks;
    const inheritedHold = session.preparedLoopHold;
    function sameSession(): boolean {
        return session.backend === owner && session.rearmEpoch === epoch;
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
    let downgraded = false;
    let automationEpoch: number | null = null;
    let midiEpoch: number | null = null;
    function beforeDispatch(): 'eligible' | 'notApplicable' {
        if (!owns()) {
            throw new Error('Native tempo loop project or material changed during admission');
        }
        if (admission() !== 'eligible' || !canHold()) {
            downgraded = true;
            return 'notApplicable';
        }
        automationEpoch = nativeLiveAutomationWriter.epoch;
        midiEpoch = nativeLiveMidiWriter.epoch;
        session.preparedLoopHold = true;
        return 'eligible';
    }
    function disarmOwnedEmptyWriters(): void {
        disarmEmptyTempoLoopWriters(automationEpoch, midiEpoch);
    }
    function canHold(): boolean {
        return externalEligibility() && canHoldNativeTempoLoopWriters(readLiveStripTracks());
    }
    return {
        previous,
        incarnation,
        fence,
        source,
        project,
        epoch,
        inheritedHold,
        sameSession,
        owns,
        beforeDispatch,
        disarmOwnedEmptyWriters,
        wasDowngraded: () => downgraded,
        admission,
        canHold,
    };
}

export function prepareNativeTempoLoopAdmission(input: PhaseInput) {
    const base = readPhaseBase(input);
    if (!base) {
        return null;
    }
    const oldFrames = loopSeamFrames(base.previous, 0, base.source.sampleRate);
    const newFrames = loopSeamFrames(base.next, 0, base.source.sampleRate);
    if (newFrames.endFrame >= oldFrames.endFrame) {
        return null;
    }
    const incarnation = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation);
    if (!incarnation || base.session.loopFence === null) {
        return null;
    }
    return createPhaseWitness(base, incarnation, base.session.loopFence);
}
