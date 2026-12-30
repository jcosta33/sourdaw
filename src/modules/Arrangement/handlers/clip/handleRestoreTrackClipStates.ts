import { midiStore } from '#/modules/MIDI/stores';
import { removeMidiClipData, restoreMidiClipData } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { areMidiOutputRoutesStructurallyValid } from '#/utils/midiOutputRouting';

import {
    type ClipSatelliteEntrySnapshot,
    type ClipStateSnapshot,
    type RetiredTakeLaneSnapshot,
} from '../../events/arrangementClipStateSnapshots';
import { type DeviceStateChunkSnapshot } from '../../events/arrangementDeviceStateSnapshots';
import {
    type TrackClipStateSnapshot,
    type TrackCollectionAlternativeSnapshot,
    type TrackCollectionFieldsSnapshot,
} from '../../events/arrangementTrackSnapshots';
import { type DeviceSnapshot } from '../../models/DeviceSnapshot';
import { withSaveWrittenDeviceFieldsFrom } from '../../models/SaveWrittenDeviceFields';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import {
    normalizeClipSatelliteEntry,
    readClipSatelliteEntry,
    writeClipSatelliteEntry,
} from '../../stores/clipSatelliteState';
import { type Clip, type Device, type Track, type TrackAlternative } from '../../stores/trackStore';
import { applyClipAutomationLaneTransition } from '../../useCases/clip/applyClipAutomationLaneTransition';
import { applyTrackMixerAutomationLaneTransition } from '../../useCases/clip/applyTrackMixerAutomationLaneTransition';
import { removeTakesForClips } from '../../useCases/comping/removeTakesForClips';
import { restoreTakesForClip } from '../../useCases/comping/restoreTakesForClip';
import { freezeStateSnapshotMatches } from '../../useCases/freezeBounce/freezeStateSnapshotMatches';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { hasExpectedRoutingState } from '../../useCases/hasExpectedRoutingState';
import { restoredRoutingFromPatch } from '../../useCases/restoredRoutingFromPatch';
import { updateTrack } from '../../useCases/updateTrack';

import { clipsMatch, notCompared, structuralValueMatches } from './clipSnapshotMatches';
import { pairedInverseForRedo } from './takeRetirementRedo';

type RestoreTrackClipStatesAction = Extract<AppAction, { type: 'restoreTrackClipStates' }>;
type RoutingPatch = NonNullable<RestoreTrackClipStatesAction['payload']['routingPatches']>[number];

function applyRoutingPatch(track: Track, patch: RoutingPatch): Track {
    return { ...track, ...restoredRoutingFromPatch(patch) };
}

function applyRoutingPatches(routingPatches: readonly RoutingPatch[]): void {
    for (const patch of routingPatches) {
        updateTrack(patch.trackId, (track) => applyRoutingPatch(track, patch));
    }
}

function routingReplacementsMatchLive(action: RestoreTrackClipStatesAction, tracks: readonly Track[]): boolean {
    const routingPatches = action.payload.routingPatches ?? [];
    return routingPatches.every((patch) => {
        const track = tracks.find((candidate) => candidate.id === patch.trackId);
        return track !== undefined && hasExpectedRoutingState(track, patch.replacement);
    });
}

function routingPatchesAreApplicable(action: RestoreTrackClipStatesAction, tracks: readonly Track[]): boolean {
    const routingPatches = action.payload.routingPatches ?? [];
    if (routingPatches.length === 0) {
        return true;
    }
    const patchesByTrackId = new Map(routingPatches.map((patch) => [patch.trackId, patch]));
    for (const patch of routingPatches) {
        const track = tracks.find((candidate) => candidate.id === patch.trackId);
        if (track === undefined || !hasExpectedRoutingState(track, patch.expected)) {
            return false;
        }
    }
    const kindByTrackId = new Map(action.payload.replacement.map((entry) => [entry.trackId, entry.trackFields.kind]));
    const restoredTracks = tracks.map((track) => {
        const kind = kindByTrackId.get(track.id);
        const trackWithKind = kind === undefined ? track : { ...track, kind };
        const patch = patchesByTrackId.get(track.id);
        return patch ? applyRoutingPatch(trackWithKind, patch) : trackWithKind;
    });
    return areMidiOutputRoutesStructurallyValid(restoredTracks);
}

/**
 * `undefined` is admitted on both sides defensively rather than because a live device
 * is expected to lack the map — `normalizeTrack`'s device normalization always writes
 * one. Throwing inside a guard would turn a divergence check into a crash in the
 * middle of undo, and treating an absent map as empty still conflicts against a
 * populated one because the key count is compared first.
 */
function parameterValuesMatch(
    live: Readonly<Record<string, number>> | undefined,
    expected: Readonly<Record<string, number>> | undefined
): boolean {
    const liveValues = live ?? {};
    const expectedValues = expected ?? {};
    const liveKeys = Object.keys(liveValues);
    if (liveKeys.length !== Object.keys(expectedValues).length) {
        return false;
    }
    return liveKeys.every((key) => Object.is(liveValues[key], expectedValues[key]));
}

function deviceStateMatches(
    live: DeviceStateChunkSnapshot | undefined,
    expected: DeviceStateChunkSnapshot | undefined
): boolean {
    if (live === undefined || expected === undefined) {
        return live === expected;
    }
    return live.version === expected.version && structuralValueMatches(live.data, expected.data);
}

/**
 * Identity comparison for one device, in the shape `freezeStateSnapshotMatches` uses:
 * compare what the user authored and this restore replaces, and skip only what a
 * later save recomputes anyway.
 *
 * `deviceState` is compared, and is the reason this is not a shorter list. It is
 * authored project truth — the built-in state a device serialises for itself when
 * `parameterValues` cannot express it — written only by the `setDeviceState` action
 * behind the device commits, and recomputed by nothing. That action is
 * `undoable: false`, so such an edit leaves no undo entry to protect it; if this
 * guard skipped the field, undoing an unrelated clip edit would silently reinstate
 * the previous payload and the loss would only surface the next time the project was
 * opened and rehydrated from it.
 *
 * `externalPluginId` and `externalInstanceId` are compared for the same reason as the
 * rest: they are a device's plugin-host identity, minted once by `addExternalDevice`
 * when the musician loads the plugin and never rewritten in place afterwards — the
 * only other writers mint a whole new device (preset load, template load, track
 * duplicate). Nothing recomputes them on a tick, so comparing them cannot trip on
 * churn, and restoring a stale pair would point a live device at the wrong plugin
 * instance.
 *
 * `externalStateChunk` and `externalPluginPortableId`, which Save writes, are the
 * exclusions, and they are preserved rather than restored: `restoredDevices` keeps the
 * live values on the written device, so this guard is not being asked about a value the
 * write replaces. Comparing the chunk instead would refuse
 * undos against churn no user authored — a plugin's opaque chunk can change with no
 * gesture behind it — and that trade is never worth making, because a refused undo is
 * silent and costs the whole stack.
 *
 * Skipping the comparison is only sound *because* the write skips the fields too. It
 * cannot be made sound by the save path: `captureExternalPluginStates` commits nothing
 * over a differing stored chunk when `capturedNativePluginStateCache` — this peer's own
 * last read — already holds the host's answer, so a chunk rolled back in the store
 * alone is never re-committed and reaches disk stale.
 */
function deviceMatches(live: Device, expected: DeviceSnapshot): boolean {
    return (
        live.id === expected.id &&
        live.name === expected.name &&
        live.type === expected.type &&
        live.bypassed === expected.bypassed &&
        live.externalPluginId === expected.externalPluginId &&
        live.externalInstanceId === expected.externalInstanceId &&
        parameterValuesMatch(live.parameterValues, expected.parameterValues) &&
        deviceStateMatches(live.deviceState, expected.deviceState)
    );
}

function devicesMatch(live: readonly Device[], expected: readonly DeviceSnapshot[]): boolean {
    if (live.length !== expected.length) {
        return false;
    }
    // Positional, so a reorder of the same devices conflicts: chain order is the
    // signal path, and restoring a stale order is as destructive as dropping a device.
    return live.every((device, index) => {
        const expectedDevice = expected[index];
        return expectedDevice !== undefined && deviceMatches(device, expectedDevice);
    });
}

/**
 * One comparator per field of a take lane, keyed by `TrackAlternative`'s own keys with
 * `-?`, for exactly the reason the clip, track and snapshot tables above and below are
 * tables: the restore replaces the whole `alternatives` array, so every field on a lane
 * is a field it overwrites, and one added later must not become writable before
 * somebody decides how the guard sees it.
 *
 * This element was the one hop in the chain without that gate — hand-written over a
 * subset while its three neighbours were mapped — and `name` is what fell through it.
 */
type AlternativeFieldComparators = {
    readonly [Key in keyof TrackAlternative]-?: (
        live: TrackAlternative,
        expected: TrackCollectionAlternativeSnapshot
    ) => boolean;
};

const ALTERNATIVE_FIELD_COMPARATORS: AlternativeFieldComparators = {
    id: (live, expected) => live.id === expected.id,
    // `renameTrackAlternative` is an ordinary `undoable: true` user action that writes
    // this and nothing else, and the restore puts the captured name back with the rest
    // of the cloned lane. Uncompared, undoing a cut silently reverts a take lane a
    // collaborator renamed in between, reports the restore as written, and propagates
    // the revert back through the CRDT.
    name: (live, expected) => live.name === expected.name,
    // The lane's clips go through `clipsMatch` — the same comparator, at the same depth,
    // as the live clip sequence one guard up — not a shallower id-sequence check. A
    // non-active lane is not the live editing surface: clip edits land on `track.clips`
    // of the active lane, and a lane diverges by being edited while active and then
    // switched away, which leaves `track.clips` matching the snapshot with the edit
    // living on only inside the lane. Variation-lane rendering does map a non-active
    // lane's clips into the timeline (`buildTimelineRenderModel`'s `variationLanes`),
    // but read-only — nothing writes back and nothing re-checks them — so this
    // comparator is the only guard over their contents. The restore replaces the whole
    // lane, clips included, so id-sequence-only would report `written` over a moved,
    // trimmed or edited take. Reusing the helper rather than writing a second depth
    // also carries its deliberate exclusions (`isInlineEditing`, a snapshot-absent
    // `kneadState`), keeping the hidden lane exactly as tolerant of unauthored churn as
    // the visible one.
    clips: (live, expected) => clipsMatch(live.clips, expected.clips),
};

function alternativesMatch(
    live: readonly TrackAlternative[],
    expected: readonly TrackCollectionAlternativeSnapshot[]
): boolean {
    if (live.length !== expected.length) {
        return false;
    }
    return live.every((alternative, index) => {
        const expectedAlternative = expected[index];
        return (
            expectedAlternative !== undefined &&
            Object.values(ALTERNATIVE_FIELD_COMPARATORS).every((matches) => matches(alternative, expectedAlternative))
        );
    });
}

function freezeAggregateMatches(track: Track, expected: TrackCollectionFieldsSnapshot): boolean {
    if (expected.frozenBufferId !== undefined) {
        return freezeStateSnapshotMatches(track, {
            frozen: expected.frozen,
            frozenBufferId: expected.frozenBufferId,
            freezeState: expected.freezeState,
        });
    }
    return freezeStateSnapshotMatches(track, {
        frozen: expected.frozen,
        freezeState: expected.freezeState,
    });
}

/**
 * One comparator per field `writeTrackClipState` overwrites, keyed by
 * `TrackCollectionFieldsSnapshot`'s own keys with `-?` so every optional one is
 * required here too. This mapping is the point: a field added to the snapshot — and
 * therefore to the write — does not compile until it is compared, which is what stops
 * the guard from silently falling behind what it authorises. `frozen`,
 * `frozenBufferId` and `freezeState` share one comparator because the freeze state is
 * only meaningful as an aggregate.
 */
type TrackFieldComparators = {
    readonly [Key in keyof TrackCollectionFieldsSnapshot]-?: (
        track: Track,
        expected: TrackCollectionFieldsSnapshot
    ) => boolean;
};

const TRACK_FIELD_COMPARATORS: TrackFieldComparators = {
    kind: (track, expected) => track.kind === expected.kind,
    devices: (track, expected) => devicesMatch(track.devices, expected.devices),
    gain: (track, expected) => expected.gain === undefined || Object.is(track.gain, expected.gain),
    pan: (track, expected) => expected.pan === undefined || Object.is(track.pan, expected.pan),
    frozen: freezeAggregateMatches,
    frozenBufferId: freezeAggregateMatches,
    freezeState: freezeAggregateMatches,
    activeAlternativeId: (track, expected) => track.activeAlternativeId === expected.activeAlternativeId,
    alternatives: (track, expected) => alternativesMatch(track.alternatives, expected.alternatives),
};

/**
 * One clip's MIDI lane, compared against the live store.
 *
 * Keyed by what the snapshot carries rather than by what the track holds, so a clip
 * whose lane was empty at capture has no key here and is not compared — notes recorded
 * onto it since survive the restore untouched and must not refuse it.
 *
 * That reasoning is exact for this guard and deliberately incomplete for the handler,
 * and the gap is accepted rather than unnoticed. This and the three satellite guards
 * beside it read the *`expected`* entry's keys, while `writeTrackClipState` writes the
 * *`replacement`* entry's keys, and the two are independent captures taken at different
 * moments — so a key the replacement carries and `expected` does not is written without
 * this guard ever having looked at it. It is accepted because both entries come from
 * one `captureTrackClipStates` call over the same track ids and the same clip ids, so
 * their key sets diverge only where the forward operation itself added or removed a
 * lane, and no reachable loss was constructible from that. It is written down because
 * the containment is a property of the callers, not of this function, and a new caller
 * that captures the two sides over different clip sets breaks it silently.
 */
function midiLanesMatch(
    live: Readonly<Record<string, readonly unknown[]>> | undefined,
    expected: Readonly<Record<string, readonly { readonly id: string }[]>>
): boolean {
    return Object.keys(expected).every((clipId) => structuralValueMatches(live?.[clipId], expected[clipId]));
}

/**
 * Each captured satellite record against the live one for the same clip, both
 * sides projected onto the shape `writeClipSatelliteEntry` stores: the live
 * read is normalized on read, and the recorded side is normalized through
 * {@link normalizeClipSatelliteEntry} — the same decode the write applies. A
 * recorded envelope carrying a pre-ADR legacy stretch mode (which the widened
 * wire union admits) therefore replays as written instead of conflicting on an
 * id the write itself would have decoded away.
 */
function clipSatellitesMatch(expected: readonly ClipSatelliteEntrySnapshot[]): boolean {
    return expected.every((satellite) =>
        structuralValueMatches(readClipSatelliteEntry(satellite.clipId), normalizeClipSatelliteEntry(satellite))
    );
}

/**
 * One guard per key of the snapshot, keyed by `TrackClipStateSnapshot`'s own keys with
 * `-?`. Same gate as the two comparator tables below it, one level up: a key added to
 * the snapshot is a key `writeTrackClipState` will write, and it does not compile
 * until this table says how the guard sees it.
 *
 * The table exists because the four MIDI and satellite keys were being written with no
 * comparator at all. `captureTrackClipStates` snapshots MIDI and satellites for *every*
 * clip id on the track — clips the operation never touched, and clips inside hidden
 * alternatives — and the restore writes all of them back. A note edited on a clip that
 * merely shares a track with the cut clip was therefore reverted by that cut's undo,
 * and reported as `written`.
 */
type SnapshotEntryGuards = {
    readonly [Key in keyof TrackClipStateSnapshot]-?: (track: Track, entry: TrackClipStateSnapshot) => boolean;
};

const SNAPSHOT_ENTRY_GUARDS: SnapshotEntryGuards = {
    trackId: (track, entry) => track.id === entry.trackId,
    clips: (track, entry) => clipsMatch(track.clips, entry.clips),
    // `cutClip` and `pasteClip` touch only clips, so their snapshots carry track fields
    // the forward path never rewrote — guarding on clips alone would let undo silently
    // hand back a stale device chain, freeze take or alternative set that a collaborator
    // changed in between.
    trackFields: (track, entry) =>
        Object.values(TRACK_FIELD_COMPARATORS).every((matches) => matches(track, entry.trackFields)),
    midiNotesByClipId: (_track, entry) => midiLanesMatch(midiStore.value?.notesByClipId, entry.midiNotesByClipId),
    midiCcByClipId: (_track, entry) => midiLanesMatch(midiStore.value?.ccByClipId, entry.midiCcByClipId),
    midiPitchBendByClipId: (_track, entry) =>
        midiLanesMatch(midiStore.value?.pitchBendByClipId, entry.midiPitchBendByClipId),
    clipSatellites: (_track, entry) => clipSatellitesMatch(entry.clipSatellites),
    // Excluded here because it is guarded elsewhere, not because it is unguarded:
    // `applyClipAutomationLaneTransition` compares live lanes against `expected` before
    // writing anything, and `execute` runs it ahead of every track write so a refusal
    // there has written nothing. Comparing it a second time here would only duplicate
    // that check against the same live state.
    clipAutomationLanes: notCompared,
    // Guarded ahead of track writes by `applyTrackMixerAutomationLaneTransition` in
    // `execute`, matching `clipAutomationLanes`.
    mixerAutomationLanes: notCompared,
    // Excluded because the transition it describes reads no part of it: the redo
    // leg's only take-lane effect is `removeTakesForClips(retiringClipIds)`, a pure
    // removal derived from the clip-set difference between `expected` and
    // `replacement`. A lane or take a projection removed since the capture leaves
    // that removal with less to do, never with something unsafe to do — so refusing
    // on it would pin the entry at the head of the redo stack over state the redo
    // cannot touch. What still protects a genuine clobber is the `clips` and
    // `trackFields` guard above, which authorises the collection write itself.
    retiredTakeLanes: notCompared,
};

/**
 * The live track still holds everything this snapshot is about to overwrite. The four
 * callers all capture `expected` as the post-write state, so on an undivergent undo
 * every one of these already agrees and the strict comparison costs them nothing.
 */
function entryMatchesLiveState(entry: TrackClipStateSnapshot): boolean {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === entry.trackId);
    if (!track) {
        return false;
    }
    return Object.values(SNAPSHOT_ENTRY_GUARDS).every((matches) => matches(track, entry));
}

/**
 * Nothing this snapshot names has diverged from live state. `Array.every` is
 * vacuously true on `[]`, so a `true` here never means "live state was verified" —
 * only "no named track disagrees". That is why it is never the whole guard: `execute`
 * additionally requires every track it writes to be named by `expected`, which is what
 * stops an empty or partial `expected` from authorising anything.
 */
function everyEntryMatchesLiveState(entries: readonly TrackClipStateSnapshot[]): boolean {
    return entries.every((entry) => entryMatchesLiveState(entry));
}

function clipIdsOf(entry: TrackClipStateSnapshot): string[] {
    const ids = new Set(entry.clips.map((clip) => clip.id));
    for (const lane of entry.clipAutomationLanes) {
        if (lane.clipId !== undefined) {
            ids.add(lane.clipId);
        }
    }
    for (const satellite of entry.clipSatellites) {
        ids.add(satellite.clipId);
    }
    return [...ids];
}

/**
 * Every live clip the track owns, keyed by id — the active collection and the take
 * lanes together, because `restoredClips` reconciles both and a clip moves between the
 * two when an alternative is switched.
 */
function liveClipsById(track: Track): Map<string, Clip> {
    const byId = new Map<string, Clip>();
    for (const clip of track.clips) {
        byId.set(clip.id, clip);
    }
    for (const alternative of track.alternatives) {
        for (const clip of alternative.clips) {
            byId.set(clip.id, clip);
        }
    }
    return byId;
}

/**
 * The clips to write, which is the snapshot's clips except for `kneadState`.
 *
 * That one field is not a wholesale replacement, and the asymmetry is the exact
 * counterpart of the one in `CLIP_FIELD_COMPARATORS.kneadState`: the guard declines to
 * compare a `kneadState` the snapshot does not carry, so this write must not put that
 * absence over a live value the guard was never asked about. Refusing to compare *and*
 * refusing to write is sound precisely because the snapshot has nothing there to lose —
 * leaving the live value alone restores exactly as much as writing `undefined` would,
 * and destroys nothing.
 *
 * No other *clip* field may be handled this way, and the reason is the same one read
 * backwards: every other one is compared, so writing it back is authorised by the guard
 * that just ran. Skipping a comparison without also skipping the write is a silent
 * overwrite; skipping a write for a field the guard did compare is a silent failure to
 * restore. The two halves are one rule — a field this write replaces must be a field the
 * guard compared — and `restoredDevices` is that rule applied to the only other
 * uncompared fields the write touches, `Device.externalStateChunk` and
 * `Device.externalPluginPortableId`. It differs only in which value survives: this one
 * leaves live state alone because the snapshot has nothing there to restore, while that
 * one leaves live state alone because the snapshot's values have no authority over fields
 * nothing checked.
 */
function restoredClips(
    clips: readonly ClipStateSnapshot[],
    liveByClipId: ReadonlyMap<string, Clip>
): ClipStateSnapshot[] {
    return clips.map((clip) => {
        if (clip.kneadState !== undefined) {
            return clip;
        }
        const liveKneadState = liveByClipId.get(clip.id)?.kneadState;
        return liveKneadState === undefined ? clip : { ...clip, kneadState: liveKneadState };
    });
}

/**
 * Every live device the track owns, keyed by id. Devices hang off the track itself —
 * a take lane carries clips only — so this is the whole set the write can preserve
 * from.
 */
function liveDevicesById(track: Track): Map<string, Device> {
    const byId = new Map<string, Device>();
    for (const device of track.devices) {
        byId.set(device.id, device);
    }
    return byId;
}

/**
 * The devices to write, which is the snapshot's devices except for the save-written
 * fields (`SaveWrittenDeviceFields`).
 *
 * Same asymmetry as `restoredClips`, reached from the other direction and for the same
 * rule: `deviceMatches` does not compare these fields, so the write must not replace
 * them. The live values win outright, including a live device that has none.
 *
 * A snapshot device with no live counterpart is a device this restore is reinstating.
 * There is no live value to preserve, and the snapshot's is the only one in existence,
 * so it is written as captured.
 *
 * Copied from the whole snapshot device rather than a rebuilt literal, deliberately: the
 * snapshot's elements are whole cloned `Device` objects that merely satisfy
 * `DeviceSnapshot`, and naming the fields here would silently drop any field added to
 * `Device` later, the exact loss the comparator tables above are shaped to make
 * impossible.
 */
function restoredDevices(
    devices: readonly DeviceSnapshot[],
    liveByDeviceId: ReadonlyMap<string, Device>
): DeviceSnapshot[] {
    return devices.map((device) => {
        const liveDevice = liveByDeviceId.get(device.id);
        return liveDevice === undefined ? device : withSaveWrittenDeviceFieldsFrom(device, liveDevice);
    });
}

/**
 * Restore one track. Writes `clips` together with every track-level field a
 * collection rewrite overwrites: restoring clips alone would hand back the right
 * clips on a track that had lost its kind, its device chain, its frozen take and
 * its alternative lanes.
 */
function writeTrackClipState(entry: TrackClipStateSnapshot): void {
    updateTrack(entry.trackId, (track) => {
        const liveByClipId = liveClipsById(track);
        const liveByDeviceId = liveDevicesById(track);
        const nextTrack: Track = {
            ...track,
            clips: restoredClips(entry.clips, liveByClipId),
            kind: entry.trackFields.kind,
            devices: restoredDevices(entry.trackFields.devices, liveByDeviceId),
            frozen: entry.trackFields.frozen,
            frozenBufferId: entry.trackFields.frozenBufferId,
            freezeState: entry.trackFields.freezeState,
            activeAlternativeId: entry.trackFields.activeAlternativeId,
            // A take lane's clips go through the same reconciliation: `clipsMatch` is
            // what guards them, so the comparator's exclusion reaches here too.
            alternatives: entry.trackFields.alternatives.map((alternative) => ({
                ...alternative,
                clips: restoredClips(alternative.clips, liveByClipId),
            })),
        };
        if (entry.trackFields.gain !== undefined) {
            nextTrack.gain = entry.trackFields.gain;
        }
        if (entry.trackFields.pan !== undefined) {
            nextTrack.pan = entry.trackFields.pan;
        }
        return nextTrack;
    });

    const midiClipIds = new Set([
        ...Object.keys(entry.midiNotesByClipId),
        ...Object.keys(entry.midiCcByClipId),
        ...Object.keys(entry.midiPitchBendByClipId),
    ]);
    for (const clipId of midiClipIds) {
        restoreMidiClipData({
            clipId,
            notesSnapshot: entry.midiNotesByClipId[clipId] ?? null,
            controlChangeSnapshot: entry.midiCcByClipId[clipId] ?? null,
            pitchBendSnapshot: entry.midiPitchBendByClipId[clipId] ?? null,
        });
    }

    for (const satellite of entry.clipSatellites) {
        writeClipSatelliteEntry(satellite);
    }
}

function retireExpectedTakeClipIds(
    retiredTakeLanes: readonly RetiredTakeLaneSnapshot[],
    entry: TrackClipStateSnapshot,
    retiringClipIds: Set<string>
): void {
    const replacementActiveClipIds = new Set(entry.clips.map((clip) => clip.id));
    for (const lane of retiredTakeLanes) {
        const retiredIds = lane.retiredTakeIds ?? [];
        for (const take of lane.lane.takes) {
            if (retiredIds.includes(take.id) && !replacementActiveClipIds.has(take.clipId)) {
                retiringClipIds.add(take.clipId);
            }
        }
    }
}

/**
 * Undo and redo of the take lanes a removal retired, in one atomic take-lane write.
 *
 * The pre-removal snapshot carries the affected lanes, so restoring it as the
 * `replacement` reconciles them back onto live state — re-adding only what the
 * removal dropped and keeping takes that arrived since. The post-removal
 * snapshot's capture is empty, so restoring it as the `replacement` re-retires
 * the clips it dropped — derived from the clips `expected` had and `replacement`
 * does not — through the same `removeTakesForClips` rule the removal itself uses.
 * Neither direction touches a lane the removal did not affect.
 *
 * The re-retire runs for any replacement whose `expected` carries the key at all,
 * even an empty capture: a take-retiring route that happened to capture no
 * take still removes its clip again, so a take that landed on it since must not
 * survive as an orphan. A snapshot with no key belongs to a route that never
 * retires takes (paste), and its redo must not start.
 *
 * A redo retires what the restored clip holds *now*, which is not what the first
 * removal retired: a take that landed between the undo and the redo is in no
 * capture yet, and a take or comp a projection removed or moved since is in a
 * capture that no longer describes live. The undo that follows reads the entry's
 * own pre-removal snapshot, so this leg overwrites it with the fresh capture —
 * the same overwrite, empty captures included, the single-clip removal route's
 * redo already performs.
 */
function transitionRetiredTakeLanes(
    action: RestoreTrackClipStatesAction,
    expectedEntries: readonly TrackClipStateSnapshot[],
    replacementEntries: readonly TrackClipStateSnapshot[]
): void {
    const lanesToRestore = replacementEntries.flatMap((entry) => entry.retiredTakeLanes ?? []);
    if (lanesToRestore.length > 0) {
        restoreTakesForClip(lanesToRestore);
        return;
    }

    const expectedByTrackId = new Map(expectedEntries.map((entry) => [entry.trackId, entry]));
    const retiringClipIds = new Set<string>();
    for (const entry of replacementEntries) {
        const expectedEntry = expectedByTrackId.get(entry.trackId);
        if (!expectedEntry || expectedEntry.retiredTakeLanes === undefined) {
            continue;
        }
        // The clip universe spans the active collection AND every hidden
        // alternative: a redo that drops a hidden clip must re-retire its takes
        // just as the forward did, or the take survives naming a clip no track
        // holds (#4518).
        const replacementClipIds = new Set(snapshotClipIds(entry));
        for (const clipId of snapshotClipIds(expectedEntry)) {
            if (!replacementClipIds.has(clipId)) {
                retiringClipIds.add(clipId);
            }
        }
        // The universe diff alone misses a removal that leaves `alternatives`
        // untouched: the active alternative still mirrors the removed ids, so
        // the post-removal universe never loses them and a consolidate redo
        // would re-retire nothing. The forward retired those takes by an
        // explicit replaced-id list, so the redo re-retires every captured id
        // whose clip is absent from the replacement's ACTIVE collection —
        // identical to the universe diff for flatten, the only signal for
        // consolidate (#4518).
        retireExpectedTakeClipIds(expectedEntry.retiredTakeLanes, entry, retiringClipIds);
    }
    if (retiringClipIds.size === 0) {
        return;
    }
    recordRedoTakeRetirement(action, removeTakesForClips([...retiringClipIds]));
}

/**
 * Every clip a snapshot entry holds: the active collection plus each inactive
 * alternative's. The active alternative's stored copy is stale between switches
 * and can name a clip since moved to another track, whose takes a redo must not
 * re-retire.
 */
function snapshotClipIds(entry: TrackClipStateSnapshot): string[] {
    return getHeldClips({
        clips: entry.clips,
        activeAlternativeId: entry.trackFields.activeAlternativeId,
        alternatives: entry.trackFields.alternatives,
    }).map((clip) => clip.id);
}

/**
 * Overwrite the pre-removal snapshot the entry's inverse restores from with what
 * this redo actually re-retired.
 *
 * Replacement is the point, not a detail: the entry must claim exactly the takes
 * and comps this replay removed. A union would keep a claim on material a
 * projection deleted — resurrected by the next undo, against the rule that a take
 * missing from live for a reason this removal never recorded stays absent — and
 * on a region the removal superseded, which the lane store's non-overlap retention
 * would then prefer over the region that replaced it. An empty fresh capture is the
 * same statement and clears the claim, so there is no early return for it.
 *
 * The whole capture rides on the first pre-removal entry rather than being spread
 * by track. A lane is keyed by the track it was captured on while moving a clip
 * re-keys the clip rather than its lane, so the two disagree exactly where this
 * write matters most — and the redo retires that lane anyway, because the
 * retiring-clip scan follows the clip. Nothing reads the carrier: the restore
 * flattens every entry's lanes, so which entry names a lane is not part of the
 * contract. What is: each lane appears exactly once, which one carrier gives by
 * construction and a per-track spread cannot.
 *
 * The redo runs with `skipUndo`, so its own `describe()` capture is discarded and
 * nothing else carries it; the entry is still on the `future` stack while its redo
 * replays, which is the only moment the pairing is readable. Writing to the inverse
 * payload rather than to a shared array is what lets the capture survive the session
 * mirror, which parses an entry's halves into independent objects.
 */
function recordRedoTakeRetirement(
    action: RestoreTrackClipStatesAction,
    retired: readonly RetiredTakeLaneSnapshot[]
): void {
    const inverse = pairedInverseForRedo(action);
    if (inverse?.type !== 'restoreTrackClipStates') {
        return;
    }
    inverse.payload.replacement = inverse.payload.replacement.map((entry, index) => {
        if (index === 0) {
            return { ...entry, retiredTakeLanes: [...retired] };
        }
        return { ...entry, retiredTakeLanes: [] };
    });
}

/**
 * Satellite records the restore drops must go with the clips that carry them.
 *
 * A forward operation can mint or leave behind clips whose satellites exist in
 * the `expected` capture but not in the `replacement` one — undoing a paste is
 * the canonical case: the paste cloned the source's gain envelope and warp
 * state onto ids it minted, and the pre-paste replacement has no record for
 * them. Writing the replacement's satellites back (which restores every
 * pre-existing record) is then not enough: the minted ids' records would
 * survive the undo keyed to clips no track holds, the same leftovers a
 * `removeClip` forward sweeps. Every record named by `expected` whose id the
 * replacement does not itself restore is therefore cleared; for routes that
 * only remove clips (cut, flatten, consolidate) the diff is empty and this
 * writes nothing.
 */
function clearSatelliteRecordsDroppedByRestore(
    expectedEntries: readonly TrackClipStateSnapshot[],
    replacementEntries: readonly TrackClipStateSnapshot[]
): void {
    const restoredIds = new Set(
        replacementEntries.flatMap((entry) => entry.clipSatellites.map((satellite) => satellite.clipId))
    );
    for (const entry of expectedEntries) {
        for (const satellite of entry.clipSatellites) {
            if (!restoredIds.has(satellite.clipId)) {
                writeClipSatelliteEntry({ clipId: satellite.clipId, gainEnvelope: null, warpState: null });
            }
        }
    }
}

/**
 * MIDI rows the restore drops must go with the clips that carry them — the
 * same dropped-record rule as {@link clearSatelliteRecordsDroppedByRestore},
 * for the clip-id-keyed note, controller-change and pitch-bend rows.
 *
 * Undoing a paste is the canonical case: the paste clones the source's notes
 * and controller streams onto ids it minted, and the pre-paste replacement has
 * no rows for those ids, so writing the replacement's midi maps back restores
 * every pre-existing clip's rows but leaves the minted ids' rows behind —
 * orphaned data keyed to clips no track holds. Every clip id any `expected`
 * midi map names that no `replacement` midi map restores is therefore retired
 * through `removeMidiClipData`, the same retirement a `removeClip` forward
 * runs; for routes that only remove clips (cut, flatten, consolidate) the
 * diff is empty and this writes nothing.
 *
 * Clip-level granularity is exact here: the capture reads every clip the named
 * tracks hold, so a clip the replacement leaves out had no rows before the
 * forward ran (or did not exist), and any rows live under its id are the
 * forward's own mint.
 */
function clearMidiClipDataDroppedByRestore(
    expectedEntries: readonly TrackClipStateSnapshot[],
    replacementEntries: readonly TrackClipStateSnapshot[]
): void {
    const restoredIds = new Set(
        replacementEntries.flatMap((entry) => [
            ...Object.keys(entry.midiNotesByClipId),
            ...Object.keys(entry.midiCcByClipId),
            ...Object.keys(entry.midiPitchBendByClipId),
        ])
    );
    const droppedIds = new Set<string>();
    for (const entry of expectedEntries) {
        for (const clipId of [
            ...Object.keys(entry.midiNotesByClipId),
            ...Object.keys(entry.midiCcByClipId),
            ...Object.keys(entry.midiPitchBendByClipId),
        ]) {
            if (!restoredIds.has(clipId)) {
                droppedIds.add(clipId);
            }
        }
    }
    if (droppedIds.size > 0) {
        removeMidiClipData([...droppedIds]);
    }
}

function applyReplacementEntryAutomation(
    expectedEntry: TrackClipStateSnapshot | undefined,
    entry: TrackClipStateSnapshot
): boolean {
    if (!expectedEntry) {
        // A replacement track with no expected counterpart was never guarded,
        // so nothing proved its live automation is what the snapshot assumes.
        return false;
    }
    if (
        (expectedEntry.trackFields.gain === undefined) !== (entry.trackFields.gain === undefined) ||
        (expectedEntry.trackFields.pan === undefined) !== (entry.trackFields.pan === undefined) ||
        (expectedEntry.mixerAutomationLanes === undefined) !== (entry.mixerAutomationLanes === undefined)
    ) {
        return false;
    }
    const affectedClipIds = [...new Set([...clipIdsOf(expectedEntry), ...clipIdsOf(entry)])];
    if (
        !applyClipAutomationLaneTransition(
            affectedClipIds,
            expectedEntry.clipAutomationLanes,
            entry.clipAutomationLanes
        )
    ) {
        return false;
    }
    if (
        expectedEntry.mixerAutomationLanes !== undefined &&
        entry.mixerAutomationLanes !== undefined &&
        !applyTrackMixerAutomationLaneTransition(
            entry.trackId,
            expectedEntry.mixerAutomationLanes,
            entry.mixerAutomationLanes
        )
    ) {
        return false;
    }
    return true;
}

/**
 * General guarded restore for whole-track clip-collection rewrites (cut, paste,
 * flatten, consolidate). Every named track must still match `expected` on
 * everything `everyEntryMatchesLiveState` compares, down to the contents of each
 * clip, before any track write lands. `SNAPSHOT_ENTRY_GUARDS` is where that
 * comparison is enforced rather than asserted — except for `clipAutomationLanes`,
 * which it deliberately leaves `notCompared` because that key has its own guard
 * below, and `retiredTakeLanes`, also `notCompared` because the redo's take-lane
 * effect derives everything it needs from the two clip sets and so cannot be made
 * unsafe by divergence this snapshot describes.
 *
 * The guard is two halves and needs both: every `expected` entry matches live state,
 * and every `replacement` entry is named by `expected`. The second is what makes an
 * empty or short `expected` unable to authorise anything — `Array.every` alone is
 * vacuously true on `[]`, and a `replacement` track nobody checked is an unguarded
 * overwrite of whatever is live there now.
 *
 * Clip-scoped and track-level mixer automation lanes are the second guard,
 * applied per replacement entry in one pass with
 * `applyClipAutomationLaneTransition` and `applyTrackMixerAutomationLaneTransition`,
 * which both validate and write each entry's lanes before moving to the next.
 * With two or more replacement entries — `consolidateAllTracks` is multi-track
 * by construction — an earlier entry's automation writes can already be live when
 * a later entry refuses, returning `conflict` after this loop has mutated the
 * store. That is not a defect in this loop: `executeAppAction` runs `execute`
 * inside an ambient storage transaction and calls `storage_transaction.abort()`
 * on a `conflict` result before throwing, which walks back every pending write
 * this synchronous call made, including the earlier entries' automation. The
 * all-or-nothing guarantee is real but inherited from the caller, not produced
 * locally by this loop's ordering — reordering the loop, adding an early return,
 * or introducing an `await` would silently remove it while leaving this
 * comment's claim intact. If this handler ever needs the guarantee to hold
 * locally instead, `restoreStripSilenceState` and `restoreClipGlueState` show
 * the route: pre-flight every entry with
 * `clipAutomationLaneTransitionMatchesStore` before applying any of them.
 *
 * `undoable: false` — invoked only by undo/redo machinery; must not itself
 * create a new undo entry.
 */
export const handleRestoreTrackClipStates = createHandler<'restoreTrackClipStates'>({
    canReportConflict: true,
    execute: (action) => {
        if (!everyEntryMatchesLiveState(action.payload.expected)) {
            return { status: 'conflict' };
        }
        const routingPatches = action.payload.routingPatches ?? [];
        if (!routingPatchesAreApplicable(action, getTrackStoreState()?.tracks ?? [])) {
            return { status: 'conflict' };
        }

        const expectedByTrackId = new Map(action.payload.expected.map((entry) => [entry.trackId, entry]));
        for (const entry of action.payload.replacement) {
            const expectedEntry = expectedByTrackId.get(entry.trackId);
            if (!applyReplacementEntryAutomation(expectedEntry, entry)) {
                return { status: 'conflict' };
            }
        }

        for (const entry of action.payload.replacement) {
            writeTrackClipState(entry);
        }
        applyRoutingPatches(routingPatches);
        clearSatelliteRecordsDroppedByRestore(action.payload.expected, action.payload.replacement);
        clearMidiClipDataDroppedByRestore(action.payload.expected, action.payload.replacement);
        transitionRetiredTakeLanes(action, action.payload.expected, action.payload.replacement);
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore clip state', inverseAction: null }),
    // Vacuous truth is the wanted answer on this side: an action naming no track to
    // restore has nothing to do, and reporting that keeps it off `execute`, which would
    // refuse it as unguarded and leave a conflicted entry sitting at the top of the undo
    // stack refusing every later press.
    isNoop: (action) =>
        everyEntryMatchesLiveState(action.payload.replacement) &&
        routingReplacementsMatchLive(action, getTrackStoreState()?.tracks ?? []),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
