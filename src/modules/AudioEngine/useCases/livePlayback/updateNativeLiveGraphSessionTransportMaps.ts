/**
 * Replace the transport maps a live native session is following (#3105,
 * D3.c.4a).
 *
 * The loop region is why this exists, and it is not addressable on its own from
 * here. The graph batch's `set-transport` owns playing and position and nothing
 * else — the transport ownership law in
 * `crates/sourdaw-native/src/commands/graph.rs` — so the region has no command
 * in that batch at all. Its only route is `engine_transport_set_maps`, which
 * emits `InstallTransportMaps` in one
 * `send_graph_batch` (`crates/sourdaw-native/src/commands/engine_transport.rs`).
 * A loop edit therefore re-installs the whole pair, and the tempo and meter
 * halves of it are simply re-stated at the values they already held.
 *
 * That is affordable exactly where it has to be. Both maps are built on the
 * control thread, and the audio thread only swaps the box in: the one it
 * displaces leaves over the retirement channel rather than being freed there
 * (`GraphCommand::InstallTransportMaps` in `crates/daw-engine/src/scheduler.rs`). Nothing about re-installing
 * allocates or frees on the audio thread.
 *
 * ── It carries no playing state ───────────────────────────────────────────
 *
 * Nothing here asserts whether the engine is rolling, and that is what makes it
 * safe to send to a session `startNativeLiveGraphSession` deliberately parked
 * because its maps declined. That park exists to keep the *previous* take's
 * tempo map and loop seam unreachable, and this write is precisely what
 * replaces that stale pair — so a parked engine gains correct maps and stays
 * parked, while a rolling one keeps rolling under the region the musician just
 * set. An eligible prepared same-beat loop shortening can preserve musical
 * phase with its clip replacement; locating remains a different gesture.
 *
 * ── Ordering ──────────────────────────────────────────────────────────────
 *
 * Queued on the session chain, like every other command that shares this
 * engine. The chain is what orders a maps write against a start's own install
 * and against the next loop edit: a burst of edits must leave the engine
 * holding the last one *issued*, not the last one whose round trip happened to
 * resolve.
 */

import { takeLaneStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { punchRecordingStore } from '#/modules/PunchRecording/stores';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type EngineLoopRegion, type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { setEngineTransportMaps } from '../../repositories/engineTransport/setEngineTransportMaps';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { isOfflineInstrumentDevice } from '../offlineRender/isOfflineInstrumentDevice';
import { applyPreparedNativeLoop } from '../../repositories/nativeGraph/applyPreparedNativeLoop';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';

import { disarmNativeLiveAutomationWriter } from './disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { nativeEnginePlayheadFeed } from './nativeEnginePlayheadFeedState';
import { loopSeamFrames } from './loopSeamFrames';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';
import { pendingLiveHoldMasks } from './pendingLiveHoldReleaseState';
import { readLiveStripTracks } from './readLiveStripTracks';
import { receivesLiveInput } from './receivesLiveInput';
import { stripIdsHoldingLiveClips } from './stripIdsHoldingLiveClips';
import { waitForNativeFence } from './waitForNativeFence';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';
import { rearmNativeLiveMidiWriterInPlace } from './rearmNativeLiveMidiWriterInPlace';
import { prepareNativeTempoLoopProgramme } from './prepareNativeTempoLoopProgramme';
import { replaceNativeLiveClipProgramme } from './replaceNativeLiveClipProgramme';

export type UpdateNativeLiveGraphSessionTransportMapsInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    preparedAdmission?: () => 'eligible' | 'notApplicable';
    /**
     * The arrangement's tempo map, meter map and loop region, already projected
     * into engine coordinates — the same shape a session start carries, and
     * produced by the same projection, so the two cannot disagree about where a
     * beat falls.
     */
    transportMaps: EngineTransportMaps;
}>;

export type UpdateNativeLiveGraphSessionTransportMapsResult =
    Readonly<{ outcome: 'updated'; admittedBatch?: number }> | Readonly<{ outcome: 'declined'; reason: string }>;

function sameLoopRegion(left: EngineLoopRegion | null, right: EngineLoopRegion | null): boolean {
    if (!left || !right) {
        return left === right;
    }
    return (
        left.enabled === right.enabled &&
        left.startSeconds === right.startSeconds &&
        left.endSeconds === right.endSeconds
    );
}

function invalidateFlatClock(owner: object): void {
    const session = nativeLiveGraphSession;
    const source = session.clipProgrammeSource;
    if (session.backend === owner && source && source.flatTempoBpm !== null) {
        session.clipProgrammeSource = { ...source, flatTempoBpm: null };
    }
}

function matchesFlatClock(maps: EngineTransportMaps, tempo: number): boolean {
    return maps.tempo.length === 1 && maps.tempo[0]?.startSeconds === 0 && maps.tempo[0].beatsPerMinute === tempo;
}

function prepareClockForMaps(owner: object, maps: EngineTransportMaps): boolean {
    const source = nativeLiveGraphSession.clipProgrammeSource;
    const loopChanged = !sameLoopRegion(maps.loopRegion, nativeLiveGraphSession.loopRegion);
    // A failed IPC may still have changed the engine clock; a differing
    // attempt therefore ends this play's flat-clock proof before the await.
    if (source && source.flatTempoBpm !== null && !matchesFlatClock(maps, source.flatTempoBpm)) {
        invalidateFlatClock(owner);
    }
    return loopChanged;
}

function invalidateChangedLoop(owner: object, changed: boolean): void {
    if (changed) {
        invalidateFlatClock(owner);
    }
}

async function rearmChangedLoop(input: {
    owner: object;
    region: EngineLoopRegion | null;
    loopEnabled: boolean;
    admittedBatch: number;
}): Promise<void> {
    try {
        rearmNativeLiveAutomationWriterInPlace({
            provenAfterBatch: input.admittedBatch,
            positionSeconds: nativeEnginePlayheadFeed.reading?.positionSeconds,
        });
        await rearmNativeLiveMidiWriterInPlace({ positionSeconds: nativeEnginePlayheadFeed.reading?.positionSeconds });
        const replaced = await replaceNativeLiveClipProgramme(input.loopEnabled ? input.region : null);
        if (!replaced) {
            invalidateFlatClock(input.owner);
        }
    } catch (error) {
        invalidateFlatClock(input.owner);
        throw error;
    }
}

// Mirrors `MIN_LOOP_FRAMES` in daw-engine: a shorter region is held inert.
const MIN_NATIVE_LOOP_FRAMES = 512;

function hasPendingAutomationWork(): boolean {
    const pass = nativeLiveAutomationWriter.pass;
    if (!pass) {
        return false;
    }
    if (hasAutomationTargets(pass)) {
        return true;
    }
    const pending = pass.inputs.pending;
    if (!pending) {
        return false;
    }
    if (hasPendingAutomationTargets(pass.inputs, pending)) {
        return true;
    }
    return pendingAutomationChanged(pass.inputs, pending);
}

function hasAutomationTargets(pass: NonNullable<typeof nativeLiveAutomationWriter.pass>): boolean {
    return (
        pass.targets.length > 0 ||
        (pass.loopTargets?.length ?? 0) > 0 ||
        pass.inputs.inheritedHolds.length > 0 ||
        (pass.inputs.inheritedStripControls?.length ?? 0) > 0
    );
}

function hasPendingAutomationTargets(
    inputs: NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs'],
    pending: NonNullable<NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs']['pending']>
): boolean {
    return (
        pending.reference.length > 0 ||
        (pending.loop?.length ?? 0) > 0 ||
        pending.strips.size !== inputs.strips.size ||
        pending.sendLevels.size !== inputs.sendLevels.size
    );
}

function pendingAutomationChanged(
    inputs: NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs'],
    pending: NonNullable<NonNullable<typeof nativeLiveAutomationWriter.pass>['inputs']['pending']>
): boolean {
    for (const [id, value] of pending.strips) {
        const previous = inputs.strips.get(id);
        if (
            !previous ||
            previous.multiplier !== value.multiplier ||
            previous.gain !== value.gain ||
            previous.muted !== value.muted ||
            previous.soloGated !== value.soloGated
        ) {
            return true;
        }
    }
    for (const [send, level] of pending.sendLevels) {
        if (inputs.sendLevels.get(send) !== level) {
            return true;
        }
    }
    return false;
}

function canHoldLoopWriters(tracks: readonly Track[]): boolean {
    const session = nativeLiveGraphSession;
    const loopStation = loopStationStore.value;
    const activeLoopStation = loopStation?.slots.some((slot) =>
        ['waiting', 'queuedRecord', 'recording', 'queuedFinish', 'finishing', 'playing', 'overdubbing'].includes(
            slot.state
        )
    );
    const audibleInput = tracks.some(receivesLiveInput);
    const hasComp = takeLaneStore.value?.lanes.some(
        (lane) =>
            session.clipProgrammeSource?.scheduledStripIds.has(lane.trackId) &&
            (lane.activeCompRegions.length > 0 || (lane.baseGapAudioSources?.length ?? 0) > 0)
    );
    const noteSource = tracks.some((track) =>
        track.devices.some(
            (device) =>
                isOfflineInstrumentDevice(device.type) ||
                isMidiTransformDevice(device.type) ||
                (track.kind === 'midi' && device.externalInstanceId !== undefined)
        )
    );
    return (
        hasNativeAudioCarrier(session, tracks) &&
        !audibleInput &&
        !noteSource &&
        !hasComp &&
        hasNoActiveLoopWork(loopStation, activeLoopStation)
    );
}

function hasNativeAudioCarrier(session: typeof nativeLiveGraphSession, tracks: readonly Track[]): boolean {
    return (
        session.rolling &&
        session.startsPending === 0 &&
        transportStore.value?.isPlaying === true &&
        session.audibleCarrier &&
        stripIdsHoldingLiveClips(tracks.filter((track) => !session.carriedStripIds.has(track.id))).size === 0 &&
        session.inputMonitorTrackIds.length === 0
    );
}

function hasNoActiveLoopWork(
    loopStation: typeof loopStationStore.value,
    activeLoopStation: boolean | undefined
): boolean {
    return (
        !readRecordingEngaged() &&
        !punchRecordingStore.value?.enabled &&
        !transportStore.value?.metronomeEnabled &&
        !(loopStation?.armed && loopStation.syncToTransport) &&
        !activeLoopStation &&
        !automationStore.value?.lanes.some((lane) => lane.enabled) &&
        hasNoPendingWriterWork()
    );
}

function hasNoPendingWriterWork(): boolean {
    return (
        !hasPendingAutomationWork() &&
        pendingLiveHoldMasks.every((mask) => mask === 0) &&
        nativeLiveMidiWriter.owedClears.size === 0 &&
        (nativeLiveMidiWriter.pass?.targets.length ?? 0) === 0
    );
}

function canPrepareTempoLoop(tracks: readonly Track[]): boolean {
    return (
        nativeLiveGraphSession.loopEnabled &&
        nativeLiveGraphSession.loopProjection === 'exact' &&
        canHoldLoopWriters(tracks)
    );
}

function currentLoopFence(): number | null {
    return nativeLiveGraphSession.loopFence;
}

function disarmEmptyRearms(automationEpoch: number, midiEpoch: number): void {
    disarmEmptyAutomationRearm(automationEpoch);
    disarmEmptyMidiRearm(midiEpoch);
}

function disarmEmptyAutomationRearm(automationEpoch: number): void {
    if (
        nativeLiveAutomationWriter.epoch === automationEpoch &&
        (nativeLiveAutomationWriter.pass?.targets.length ?? 0) === 0 &&
        (nativeLiveAutomationWriter.pass?.loopTargets?.length ?? 0) === 0
    ) {
        disarmNativeLiveAutomationWriter();
    }
}

function disarmEmptyMidiRearm(midiEpoch: number): void {
    if (
        nativeLiveMidiWriter.epoch === midiEpoch &&
        (nativeLiveMidiWriter.pass?.targets.length ?? 0) === 0 &&
        nativeLiveMidiWriter.owedClears.size === 0
    ) {
        disarmNativeLiveMidiWriter();
    }
}

type PreparedAttempt = 'notApplicable' | UpdateNativeLiveGraphSessionTransportMapsResult;

function sameAuthoredLoop(previous: EngineLoopRegion, next: EngineLoopRegion): boolean {
    const oldBounds = previous.authoredBounds;
    const newBounds = next.authoredBounds;
    return (
        !!oldBounds &&
        !!newBounds &&
        oldBounds.startBeat === newBounds.startBeat &&
        oldBounds.endBeat === newBounds.endBeat &&
        next.enabled
    );
}

function readPreparedLoopBase(input: UpdateNativeLiveGraphSessionTransportMapsInput) {
    const session = nativeLiveGraphSession;
    const admission = input.preparedAdmission;
    if (admission && admission() === 'notApplicable') {
        return null;
    }
    const owner = session.backend;
    const source = session.clipProgrammeSource;
    const previous = session.loopRegion;
    const next = input.transportMaps.loopRegion;
    if (
        !input.preparedAdmission ||
        !input.recordingOwner ||
        !owner ||
        !source ||
        !previous ||
        !next ||
        !sameAuthoredLoop(previous, next) ||
        source.scheduledStripIds.size === 0
    ) {
        return null;
    }
    return { session, admission, owner, source, previous, next, projectOwner: input.recordingOwner };
}

function readPreparedLoopPlan(base: NonNullable<ReturnType<typeof readPreparedLoopBase>>) {
    const { source, next, projectOwner, session, owner, admission } = base;
    try {
        return prepareNativeTempoLoopProgramme(source, next);
    } catch (error) {
        if (projectOwner.isCurrent() && session.backend === owner && admission?.() === 'eligible') {
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        throw error;
    }
}

function prepareTempoLoop(input: UpdateNativeLiveGraphSessionTransportMapsInput) {
    const base = readPreparedLoopBase(input);
    if (!base) {
        return null;
    }
    const { session, admission, owner, source, previous, next, projectOwner } = base;
    const oldFrames = loopSeamFrames(previous, 0, source.sampleRate);
    const newFrames = loopSeamFrames(next, 0, source.sampleRate);
    if (newFrames.lengthFrames < MIN_NATIVE_LOOP_FRAMES || newFrames.endFrame >= oldFrames.endFrame) {
        return null;
    }
    const incarnation = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation);
    const fence = session.loopFence;
    if (!incarnation || fence === null) {
        return null;
    }
    const trackRows = trackStore.value?.tracks;
    const epoch = session.rearmEpoch;
    const inheritedHold = session.preparedLoopHold;
    const currentTracks = readLiveStripTracks();
    if (!canPrepareTempoLoop(currentTracks)) {
        return null;
    }
    const plan = readPreparedLoopPlan(base);
    if (!plan) {
        return null;
    }
    return {
        session,
        admission,
        owner,
        source,
        previous,
        next,
        incarnation,
        fence,
        trackRows,
        projectOwner,
        epoch,
        inheritedHold,
        currentTracks,
        plan,
    };
}

type PreparedLoopContext = NonNullable<ReturnType<typeof prepareTempoLoop>>;

async function tryPreparedTempoLoop(input: UpdateNativeLiveGraphSessionTransportMapsInput): Promise<PreparedAttempt> {
    const context = prepareTempoLoop(input);
    if (!context) {
        return 'notApplicable';
    }
    return dispatchPreparedLoop(input, context);
}

function createPreparedWitness(context: PreparedLoopContext) {
    const { session, owner, source, previous, trackRows, projectOwner, epoch } = context;
    function sameSession() {
        return session.backend === owner && session.rearmEpoch === epoch;
    }
    function owns() {
        return (
            sameSession() &&
            session.clipProgrammeSource === source &&
            session.loopRegion === previous &&
            trackStore.value?.tracks === trackRows &&
            projectOwner.isCurrent()
        );
    }
    function invalidate() {
        if (sameSession()) {
            session.loopProjection = 'unknown';
            session.clipProgrammeSource = null;
        }
    }
    function validate() {
        if (!owns()) {
            throw new Error('Native tempo loop project or material changed during admission');
        }
    }
    return { sameSession, owns, invalidate, validate };
}

async function dispatchPreparedLoop(
    input: UpdateNativeLiveGraphSessionTransportMapsInput,
    context: PreparedLoopContext
): Promise<PreparedAttempt> {
    const { session, admission, owner, source, previous, incarnation, fence, currentTracks, plan } = context;
    const { sameSession, owns, invalidate, validate } = createPreparedWitness(context);
    if (!(await waitForNativeFence({ fence, incarnation, ownsInput: owns, isReady: () => true }))) {
        if (owns()) {
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        return { outcome: 'declined', reason: 'the previous native loop fence was not observed' };
    }
    const captureMutation = nativeRecordingCaptureClockState.beginMutation('maps', input.recordingOwner);
    let automationEpoch: number | null = null;
    let midiEpoch: number | null = null;
    function disarmOwnedEmptyWriters() {
        if (automationEpoch !== null && midiEpoch !== null) {
            disarmEmptyRearms(automationEpoch, midiEpoch);
        }
    }
    const result = await applyPreparedNativeLoop(owner, {
        maps: input.transportMaps,
        previousLoopRegion: previous,
        engineIncarnation: incarnation,
        sampleRate: source.sampleRate,
        batch: { schemaVersion: 1, commands: plan.commands, nativeLiveClipMoveAdmission: validate },
        beforeDispatch: () => {
            validate();
            const allowed = admission?.() ?? 'notApplicable';
            if (allowed === 'eligible' && canPrepareTempoLoop(currentTracks)) {
                automationEpoch = nativeLiveAutomationWriter.epoch;
                midiEpoch = nativeLiveMidiWriter.epoch;
                session.preparedLoopHold = true;
                return 'eligible';
            }
            return 'notApplicable';
        },
    });
    return settlePreparedLoop({
        input,
        context,
        result,
        captureMutation,
        sameSession,
        owns,
        invalidate,
        disarmOwnedEmptyWriters,
    });
}

type PreparedLoopOutcome = Readonly<{
    input: UpdateNativeLiveGraphSessionTransportMapsInput;
    context: PreparedLoopContext;
    result: Awaited<ReturnType<typeof applyPreparedNativeLoop>>;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
    sameSession: () => boolean;
    owns: () => boolean;
    invalidate: () => void;
    disarmOwnedEmptyWriters: () => void;
}>;

function preparedFreshness(admission: PreparedLoopContext['admission']): 'current' | 'superseded' {
    try {
        if (admission?.() === 'eligible') {
            return 'current';
        }
        return 'superseded';
    } catch {
        return 'superseded';
    }
}

type FailedPreparedLoop = Omit<PreparedLoopOutcome, 'result'> &
    Readonly<{
        result: Extract<PreparedLoopOutcome['result'], { outcome: 'failed' }>;
    }>;

function settleFailedPreparedLoop({
    context,
    result,
    captureMutation,
    sameSession,
    owns,
    invalidate,
    disarmOwnedEmptyWriters,
}: FailedPreparedLoop): PreparedAttempt {
    const { session, inheritedHold, admission } = context;
    const unknown =
        result.graph.application === 'needs-reconcile' ||
        (result.graph.application === 'not-applied' && result.graph.admissionUnknown === true);
    if (unknown) {
        invalidate();
        if (sameSession()) {
            disarmOwnedEmptyWriters();
        }
    } else if (sameSession()) {
        session.preparedLoopHold = inheritedHold;
    }
    nativeRecordingCaptureClockState.settleMutation(captureMutation, unknown ? 'unknown' : 'rejected');
    const current = owns() && preparedFreshness(admission) === 'current';
    if (sameSession() && (unknown || current)) {
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
    }
    return {
        outcome: 'declined',
        reason: result.graph.application === 'applied' ? 'unexpected prepared result' : result.graph.reason,
    };
}

async function settlePreparedLoop({
    input,
    context,
    result,
    captureMutation,
    sameSession,
    owns,
    invalidate,
    disarmOwnedEmptyWriters,
}: PreparedLoopOutcome): Promise<PreparedAttempt> {
    const { session, inheritedHold } = context;
    if (result.outcome === 'notApplicable') {
        if (sameSession()) {
            session.preparedLoopHold = inheritedHold;
        }
        nativeRecordingCaptureClockState.settleMutation(captureMutation, 'rejected');
        if (!owns()) {
            return { outcome: 'declined', reason: 'native tempo loop project or material changed during admission' };
        }
        return 'notApplicable';
    }
    if (result.outcome === 'failed') {
        return settleFailedPreparedLoop({
            input,
            context,
            result,
            captureMutation,
            sameSession,
            owns,
            invalidate,
            disarmOwnedEmptyWriters,
        });
    }
    return settleAcceptedLoop({ input, context, result, captureMutation, sameSession, disarmOwnedEmptyWriters });
}

type AcceptedPreparedLoop = Readonly<{
    input: UpdateNativeLiveGraphSessionTransportMapsInput;
    context: PreparedLoopContext;
    result: Extract<Awaited<ReturnType<typeof applyPreparedNativeLoop>>, { outcome: 'applied' }>;
    captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
    sameSession: () => boolean;
    disarmOwnedEmptyWriters: () => void;
}>;

async function observeAcceptedLoop(result: AcceptedPreparedLoop['result'], sameSession: () => boolean) {
    try {
        const position = await waitForNativeMonitorFence(result.graph, sameSession, () => true);
        if (position) {
            return { outcome: 'observed' as const, position };
        }
        return { outcome: 'unobserved' as const };
    } catch {
        return { outcome: 'unobserved' as const };
    }
}

async function settleAcceptedLoop({
    input,
    context,
    result,
    captureMutation,
    sameSession,
    disarmOwnedEmptyWriters,
}: AcceptedPreparedLoop): Promise<PreparedAttempt> {
    const { session, next, plan, projectOwner, admission } = context;
    if (!sameSession()) {
        nativeRecordingCaptureClockState.settleMutation(captureMutation, 'applied');
        return { outcome: 'declined', reason: 'the prepared native session was replaced' };
    }
    session.loopRegion = next;
    session.loopEnabled = true;
    session.loopProjection = 'exact';
    session.loopFence = result.maps.admittedBatch;
    session.clipProgrammeSource = plan.nextSource;
    if (nativeRecordingCaptureClockState.settleMutation(captureMutation, 'applied')) {
        nativeRecordingCaptureClockState.retainAdmission(
            input.recordingGeometry && { ...input.recordingGeometry, isLooping: true },
            result.maps.admittedBatch,
            false,
            captureMutation
        );
    }
    const observed = await observeAcceptedLoop(result, sameSession);
    if (!sameSession()) {
        return { outcome: 'declined', reason: 'the prepared native session was replaced' };
    }
    if (observed.outcome === 'unobserved') {
        session.loopProjection = 'acceptedPending';
        disarmOwnedEmptyWriters();
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { outcome: 'updated', admittedBatch: result.maps.admittedBatch };
    }
    if (!projectOwner.isCurrent()) {
        session.loopProjection = 'acceptedPending';
        disarmOwnedEmptyWriters();
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { outcome: 'updated', admittedBatch: result.maps.admittedBatch };
    }
    try {
        admission?.();
    } catch {
        // A newer map is queued. Keep the accepted source and hold the writers
        // until that map owns their next clock.
        return { outcome: 'updated', admittedBatch: result.maps.admittedBatch };
    }
    if (!canPrepareTempoLoop(readLiveStripTracks())) {
        session.loopProjection = 'acceptedPending';
        disarmOwnedEmptyWriters();
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { outcome: 'updated', admittedBatch: result.maps.admittedBatch };
    }
    return rearmPreparedLoop({
        input,
        context,
        result,
        captureMutation,
        sameSession,
        disarmOwnedEmptyWriters,
        positionSeconds: observed.position.positionSeconds,
    });
}

type PreparedRearm = AcceptedPreparedLoop & Readonly<{ positionSeconds: number }>;

async function rearmPreparedLoop({
    context,
    result,
    sameSession,
    positionSeconds,
}: PreparedRearm): Promise<PreparedAttempt> {
    const { session, projectOwner } = context;
    try {
        rearmNativeLiveAutomationWriterInPlace({
            provenAfterBatch: result.maps.admittedBatch,
            positionSeconds,
        });
        const midiRearm = rearmNativeLiveMidiWriterInPlace({ positionSeconds });
        const rearmedAutomation = nativeLiveAutomationWriter.epoch;
        const rearmedMidi = nativeLiveMidiWriter.epoch;
        await midiRearm;
        if (sameSession() && projectOwner.isCurrent()) {
            session.preparedLoopHold = false;
        } else if (sameSession()) {
            disarmEmptyRearms(rearmedAutomation, rearmedMidi);
            session.loopProjection = 'acceptedPending';
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
    } catch (error) {
        if (sameSession()) {
            session.loopProjection = 'acceptedPending';
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        throw error;
    }
    return { outcome: 'updated', admittedBatch: result.maps.admittedBatch };
}

type HeldContinuation = Readonly<{
    input: UpdateNativeLiveGraphSessionTransportMapsInput;
    region: EngineLoopRegion | null;
    applied: Extract<Awaited<ReturnType<typeof setEngineTransportMaps>>, { outcome: 'applied' }>['applied'];
    ownsHeldSession: () => boolean;
    ownsHeldProject: () => boolean;
}>;

async function continueHeldLoop({
    input,
    region,
    applied,
    ownsHeldSession,
    ownsHeldProject,
}: HeldContinuation): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    function current() {
        if (!ownsHeldProject()) {
            if (ownsHeldSession()) {
                nativeLiveGraphSession.loopProjection = 'acceptedPending';
                notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
            }
            return false;
        }
        try {
            input.preparedAdmission?.();
            return true;
        } catch {
            return false;
        }
    }
    if (!current()) {
        return { outcome: 'updated', admittedBatch: applied.admittedBatch };
    }
    const replaced = await replaceNativeLiveClipProgramme(applied.loopEnabled ? region : null);
    if (!ownsHeldSession()) {
        return { outcome: 'declined', reason: 'the native session was replaced' };
    }
    if (!replaced) {
        nativeLiveGraphSession.loopProjection = nativeLiveGraphSession.clipProgrammeSource
            ? 'acceptedPending'
            : 'unknown';
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { outcome: 'declined', reason: 'native loop clip replacement was not confirmed' };
    }
    return finishHeldLoop({ input, region, applied, ownsHeldSession, ownsHeldProject, current });
}

type HeldFenceInput = HeldContinuation & Readonly<{ current: () => boolean }>;

async function finishHeldLoop({
    input,
    region,
    applied,
    ownsHeldSession,
    ownsHeldProject,
    current,
}: HeldFenceInput): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    if (!current()) {
        return { outcome: 'updated', admittedBatch: applied.admittedBatch };
    }
    const incarnation = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation);
    const fence = currentLoopFence();
    const owns = ownsHeldProject;
    let position: Awaited<ReturnType<typeof waitForNativeFence>> = null;
    if (incarnation && fence !== null) {
        position = await waitForNativeFence({ fence, incarnation, ownsInput: owns, isReady: () => true });
    }
    if (!position || fence === null || !owns()) {
        if (ownsHeldSession()) {
            nativeLiveGraphSession.loopProjection = 'acceptedPending';
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        return { outcome: 'declined', reason: 'native loop callback was not observed' };
    }
    if (!current()) {
        return { outcome: 'updated', admittedBatch: applied.admittedBatch };
    }
    return rearmHeldLoop({
        input,
        region,
        applied,
        ownsHeldSession,
        ownsHeldProject,
        fence,
        positionSeconds: position.positionSeconds,
    });
}

type HeldRearm = HeldContinuation & Readonly<{ fence: number; positionSeconds: number }>;

async function rearmHeldLoop({
    input,
    applied,
    ownsHeldSession,
    ownsHeldProject,
    fence,
    positionSeconds,
}: HeldRearm): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    if (!canHoldLoopWriters(readLiveStripTracks())) {
        nativeLiveGraphSession.loopProjection = 'acceptedPending';
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { outcome: 'declined', reason: 'native loop writers need a refreshed playback clock' };
    }
    try {
        rearmNativeLiveAutomationWriterInPlace({
            provenAfterBatch: fence,
            positionSeconds,
        });
        const midiRearm = rearmNativeLiveMidiWriterInPlace({ positionSeconds });
        const rearmedAutomation = nativeLiveAutomationWriter.epoch;
        const rearmedMidi = nativeLiveMidiWriter.epoch;
        await midiRearm;
        if (ownsHeldSession() && !ownsHeldProject()) {
            disarmEmptyRearms(rearmedAutomation, rearmedMidi);
            nativeLiveGraphSession.loopProjection = 'acceptedPending';
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
    } catch (error) {
        if (ownsHeldSession()) {
            nativeLiveGraphSession.loopProjection = 'acceptedPending';
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        throw error;
    }
    if (ownsHeldProject()) {
        nativeLiveGraphSession.preparedLoopHold = false;
    }

    if (input.recordingGeometry) {
        return { outcome: 'updated', admittedBatch: applied.admittedBatch };
    }
    return { outcome: 'updated' };
}

type OrdinaryLoopInput = Readonly<{
    input: UpdateNativeLiveGraphSessionTransportMapsInput;
    owner: NonNullable<typeof nativeLiveGraphSession.backend>;
}>;

async function updateOrdinaryLoop({
    input,
    owner,
}: OrdinaryLoopInput): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    const held = nativeLiveGraphSession.preparedLoopHold;
    const heldEpoch = nativeLiveGraphSession.rearmEpoch;
    const heldOwner = input.recordingOwner;
    function ownsHeldSession() {
        return nativeLiveGraphSession.backend === owner && nativeLiveGraphSession.rearmEpoch === heldEpoch;
    }
    function ownsHeldProject() {
        return ownsHeldSession() && heldOwner?.isCurrent() === true;
    }
    if (
        held &&
        (!input.preparedAdmission || !heldOwner || !ownsHeldProject() || !canHoldLoopWriters(readLiveStripTracks()))
    ) {
        nativeLiveGraphSession.loopProjection = 'acceptedPending';
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        return { outcome: 'declined', reason: 'native loop writers need a refreshed playback clock' };
    }
    input.preparedAdmission?.();
    const loopChanged = prepareClockForMaps(owner, input.transportMaps);
    const captureMutation = nativeRecordingCaptureClockState.beginMutation('maps', input.recordingOwner);
    let maps: Awaited<ReturnType<typeof setEngineTransportMaps>>;
    try {
        maps = await setEngineTransportMaps(input.transportMaps);
    } catch (error) {
        invalidateChangedLoop(owner, loopChanged);
        nativeRecordingCaptureClockState.settleMutation(captureMutation, 'unknown');
        if (held && ownsHeldSession()) {
            nativeLiveGraphSession.loopProjection = 'unknown';
            notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
        }
        throw error;
    }
    return settleOrdinaryLoop({
        input,
        owner,
        held,
        ownsHeldSession,
        ownsHeldProject,
        loopChanged,
        captureMutation,
        maps,
    });
}

type OrdinaryLoopOutcome = OrdinaryLoopInput &
    Readonly<{
        held: boolean;
        ownsHeldSession: () => boolean;
        ownsHeldProject: () => boolean;
        loopChanged: boolean;
        captureMutation: ReturnType<typeof nativeRecordingCaptureClockState.beginMutation>;
        maps: Awaited<ReturnType<typeof setEngineTransportMaps>>;
    }>;

type DeclinedOrdinaryLoop = Omit<OrdinaryLoopOutcome, 'maps'> &
    Readonly<{
        maps: Extract<OrdinaryLoopOutcome['maps'], { outcome: 'declined' }>;
    }>;

function settleDeclinedOrdinaryLoop({
    owner,
    held,
    ownsHeldSession,
    loopChanged,
    captureMutation,
    maps,
}: DeclinedOrdinaryLoop): UpdateNativeLiveGraphSessionTransportMapsResult {
    if (held && !ownsHeldSession()) {
        return { outcome: 'declined', reason: 'the native session was replaced' };
    }
    nativeLiveGraphSession.loopProjection = held ? 'unknown' : 'unqualified';
    invalidateChangedLoop(owner, loopChanged);
    nativeRecordingCaptureClockState.settleMutation(captureMutation, held ? 'unknown' : 'rejected');
    if (held) {
        notifyUser('Stop and play again to refresh native playback for this tempo edit.', 'warning');
    }
    // A declined result leaves the topology and handle untouched;
    // the clock witness is conservative when IPC was ambiguous.
    return { outcome: 'declined', reason: maps.reason };
}

async function settleOrdinaryLoop({
    input,
    owner,
    held,
    ownsHeldSession,
    ownsHeldProject,
    loopChanged,
    captureMutation,
    maps,
}: OrdinaryLoopOutcome): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    if (maps.outcome === 'declined') {
        return settleDeclinedOrdinaryLoop({
            input,
            owner,
            held,
            ownsHeldSession,
            ownsHeldProject,
            loopChanged,
            captureMutation,
            maps,
        });
    }
    if (held && !ownsHeldSession()) {
        nativeRecordingCaptureClockState.settleMutation(captureMutation, 'applied');
        return { outcome: 'declined', reason: 'the native session was replaced' };
    }
    const region = input.transportMaps.loopRegion;
    const regionChanged =
        maps.applied.loopEnabled !== nativeLiveGraphSession.loopEnabled ||
        !sameLoopRegion(region, nativeLiveGraphSession.loopRegion);
    nativeLiveGraphSession.loopRegion = region;
    nativeLiveGraphSession.loopEnabled = maps.applied.loopEnabled;
    nativeLiveGraphSession.loopProjection = maps.applied.authoredLoopFramesMatch === true ? 'exact' : 'unqualified';
    nativeLiveGraphSession.loopFence = maps.applied.admittedBatch;
    if (nativeRecordingCaptureClockState.settleMutation(captureMutation, 'applied')) {
        nativeRecordingCaptureClockState.retainAdmission(
            input.recordingGeometry && { ...input.recordingGeometry, isLooping: maps.applied.loopEnabled },
            maps.applied.admittedBatch,
            false,
            captureMutation
        );
    }

    if (held) {
        return continueHeldLoop({ input, region, applied: maps.applied, ownsHeldSession, ownsHeldProject });
    }
    if (regionChanged) {
        await rearmChangedLoop({
            owner,
            region,
            loopEnabled: maps.applied.loopEnabled,
            admittedBatch: maps.applied.admittedBatch,
        });
    }
    if (input.recordingGeometry) {
        return { outcome: 'updated', admittedBatch: maps.applied.admittedBatch };
    }
    return { outcome: 'updated' };
}

async function updateTransportMapsNow(
    input: UpdateNativeLiveGraphSessionTransportMapsInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    if (!nativeLiveGraphSession.backend) {
        return { outcome: 'declined', reason: 'no live native graph session' };
    }
    const owner = nativeLiveGraphSession.backend;
    if (input.recordingOwner && !input.recordingOwner.isCurrent()) {
        return { outcome: 'declined', reason: 'the native project owner was replaced' };
    }
    if (nativeLiveGraphSession.loopProjection === 'unknown') {
        return { outcome: 'declined', reason: 'native loop admission is unknown; stop and play again' };
    }
    if (nativeLiveGraphSession.loopProjection === 'acceptedPending') {
        return {
            outcome: 'declined',
            reason: 'native playback needs a refreshed clock; stop and play again',
        };
    }
    const prepared = await tryPreparedTempoLoop(input);
    if (prepared !== 'notApplicable') {
        return prepared;
    }
    return updateOrdinaryLoop({ input, owner });
}

export function updateNativeLiveGraphSessionTransportMaps(
    input: UpdateNativeLiveGraphSessionTransportMapsInput
): Promise<UpdateNativeLiveGraphSessionTransportMapsResult> {
    return queueOnNativeLiveGraphSession(() => updateTransportMapsNow(input));
}
