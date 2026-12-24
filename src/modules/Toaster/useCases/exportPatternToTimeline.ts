import { getAllTracks } from '#/modules/Arrangement/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { getSettledProjectIdentity } from '#/modules/Project/stores';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { getTrackStepCount } from '../models/getTrackStepCount';
import { type Pattern } from '../models/ToasterKit';
import { toasterStore } from '../stores/toasterStore';

import { getEffectiveToasterPattern } from './getEffectiveToasterPattern';
import { projectToasterPatternGroove } from './projectToasterPatternGroove';
import { projectToasterStepEvents } from './projectToasterStepEvents';

type ExportPatternToTimelineResult = { ok: true; warning?: string } | { ok: false; message: string };

type CommittedWarning = Extract<
    Awaited<ReturnType<typeof executeAppActionBatch>>,
    { status: 'committed-with-warning' }
>;

function describeCommittedWarning(result: CommittedWarning): string {
    const details = result.warningDetails;
    if (!details?.some((detail) => detail.kind === 'history')) {
        return `The pattern was added to the timeline, but a warning occurred: ${result.warning}`;
    }
    const otherWarnings = details.filter((detail) => detail.kind !== 'history').map((detail) => detail.message);
    const historyWarning = 'The pattern was added to the timeline, but Undo history is unavailable.';
    if (otherWarnings.length > 0) {
        return `${historyWarning} ${otherWarnings.join('; ')}`;
    }
    return historyWarning;
}

type BakeAction = Parameters<typeof executeAppActionBatch>[0][number];

type PrepareBakeInput = {
    deviceId: string;
    sourcePattern: Pattern;
    pattern: Pattern;
    childTracksByPad: Map<number, ReturnType<typeof getAllTracks>[number]>;
    totalSteps: number;
    stepDurationBeats: number;
    insertAt: number;
    swing: number;
};

function prepareBakeActions({
    deviceId,
    sourcePattern,
    pattern,
    childTracksByPad,
    totalSteps,
    stepDurationBeats,
    insertAt,
    swing,
}: PrepareBakeInput): { ok: true; actions: BakeAction[] } | { ok: false; message: string } {
    const stepsPerBar = pattern.stepsPerBar;
    const actions: BakeAction[] = [];

    for (const track of pattern.tracks) {
        const childTrack = childTracksByPad.get(track.padIndex);
        if (!childTrack) {
            continue;
        }

        // Polymetric tracks use their own step count; the clip spans the pad's
        // full loop length in beats derived from that grid (meter-aware — no
        // hard-coded 4 beats/bar).
        const numSteps = getTrackStepCount(track, totalSteps);
        const hasActiveSteps = track.steps.slice(0, numSteps).some((step) => step.active);
        if (!hasActiveSteps) {
            continue;
        }

        const clipLength = numSteps * stepDurationBeats;
        const projectedHits: Array<{
            startBeat: number;
            durationBeats: number;
            velocity: number;
        }> = [];
        for (let stepIdx = 0; stepIdx < numSteps; stepIdx++) {
            const step = track.steps[stepIdx];
            if (!step?.active) {
                continue;
            }
            const projection = projectToasterStepEvents({
                deviceId,
                patternId: sourcePattern.id,
                stepsPerBar,
                loopLengthBeats: clipLength,
                padIndex: track.padIndex,
                stepIndex: stepIdx,
                step,
                swing,
            });
            if (!projection.ok) {
                return { ok: false, message: `The groove cannot be baked: ${projection.status.status}.` };
            }
            for (const hit of projection.hits) {
                projectedHits.push({
                    startBeat: hit.startBeat + hit.loopOffsetBeats,
                    durationBeats: hit.durationBeats,
                    velocity: hit.velocity,
                });
            }
        }

        let exportedLength = clipLength;
        for (const hit of projectedHits) {
            exportedLength = Math.max(exportedLength, hit.startBeat + hit.durationBeats);
        }
        const clipId = `clip-${crypto.randomUUID()}`;
        const midiNote = 36 + track.padIndex;

        actions.push(
            {
                type: 'addClip',
                payload: {
                    id: clipId,
                    trackId: childTrack.id,
                    startBeat: insertAt,
                    endBeat: insertAt + exportedLength,
                    name: childTrack.name,
                    type: 'midi',
                },
            },
            {
                type: 'addNotes',
                payload: {
                    clipId,
                    notes: projectedHits.map((hit) => ({
                        pitch: midiNote,
                        startBeat: hit.startBeat,
                        duration: hit.durationBeats,
                        velocity: hit.velocity,
                    })),
                },
            }
        );
    }
    return { ok: true, actions };
}

/**
 * Export the active pattern to the timeline as MIDI clips, one per pad lane.
 *
 * Fidelity decision (resolving the prior "lossy vs full-fidelity" Unknown):
 * the exporter is faithful to every musical dimension a plain MIDI note routed
 * to a pad can carry, baked at export time so the clip plays the same groove
 * the live sequencer plays:
 *   - microTiming  → baked into note start (matches `sequencerPlayback.tick`)
 *   - swing        → baked into odd-step note start (matches the player's
 *                    `swing * stepDuration * 0.5` push on odd steps)
 *   - retrigger    → emitted as extra notes with the player's decay-velocity
 *                    model (`vel * (1 - r * 0.12)`, floored)
 *   - meter        → clip length derived from the pattern's own step grid, not
 *                    a hard-coded 4 beats/bar
 * Dimensions a MIDI note cannot represent are intentionally NOT exported and
 * remain part of the live instrument only: per-step sound locks and param
 * locks (no per-note engine/param override exists on a MIDI note), per-step
 * `probability` and runtime `condition`s (`fill`/`first`/…), which depend on
 * play-time loop state and cannot be frozen into a static clip. (`addMidiNote`
 * also takes no probability argument, so a faithful export would have to widen
 * that surface; out of scope here.)
 */
export async function exportPatternToTimeline(deviceId: string): Promise<ExportPatternToTimelineResult> {
    const state = toasterStore.value?.[deviceId];
    if (!state) {
        return { ok: false, message: 'The Toaster is not ready.' };
    }

    const kit = state.kit;
    const effective = getEffectiveToasterPattern(kit);
    const projectId = getSettledProjectIdentity()?.projectId;
    const projectIdentity = captureProjectIdentity();
    if (!effective || !projectId) {
        return { ok: false, message: 'The pattern or project is not ready.' };
    }
    const { sourcePattern, pattern } = effective;

    const grooveCapability = projectToasterPatternGroove({
        deviceId,
        patternId: sourcePattern.id,
        stepsPerBar: pattern.stepsPerBar,
        events: [],
    });
    if (!grooveCapability.ok) {
        return { ok: false, message: `The groove cannot be baked: ${grooveCapability.status.status}.` };
    }

    const tracks = getAllTracks();
    const parentTrack = tracks.find((t) => t.devices.some((d) => d.id === deviceId));
    if (!parentTrack) {
        return { ok: false, message: 'The Toaster track is no longer present.' };
    }

    // Child tracks in the parent's creation order. createDrumTrackStack pushes
    // one child per pad in pad order, so the Nth child IS pad N — map by that
    // pad identity, not by a raw filtered array index that would silently
    // misalign if the child set were ever sparse.
    const childTracksByPad = new Map<number, (typeof tracks)[number]>();
    let padOrdinal = 0;
    for (const track of tracks) {
        if (track.parentId === parentTrack.id) {
            childTracksByPad.set(padOrdinal, track);
            padOrdinal += 1;
        }
    }

    const stepsPerBar = pattern.stepsPerBar;
    const totalSteps = stepsPerBar * pattern.bars;
    const stepDurationBeats = 4 / stepsPerBar;
    const insertAt = playheadPositionRef.current; // beats — place pattern at playhead
    const swing = state.kit.swing;
    if (!Number.isFinite(insertAt) || insertAt < 0) {
        return { ok: false, message: 'The playhead position is invalid.' };
    }
    const prepared = prepareBakeActions({
        deviceId,
        sourcePattern,
        pattern,
        childTracksByPad,
        totalSteps,
        stepDurationBeats,
        insertAt,
        swing,
    });
    if (!prepared.ok) {
        return prepared;
    }
    const { actions } = prepared;
    if (actions.length === 0) {
        return { ok: false, message: 'This pattern has no active steps on available pad tracks.' };
    }
    const stillCurrent = (): boolean => {
        if (
            getSettledProjectIdentity()?.projectId !== projectId ||
            captureProjectIdentity() !== projectIdentity ||
            toasterStore.value?.[deviceId]?.kit !== kit
        ) {
            return false;
        }
        const currentTracks = getAllTracks();
        const currentParent = currentTracks.find((track) => track.id === parentTrack.id);
        if (!currentParent?.devices.some((device) => device.id === deviceId)) {
            return false;
        }
        const currentChildren = currentTracks.filter((track) => track.parentId === parentTrack.id);
        return [...childTracksByPad].every(([ordinal, child]) => currentChildren[ordinal]?.id === child.id);
    };
    let result: Awaited<ReturnType<typeof executeAppActionBatch>>;
    try {
        result = await executeAppActionBatch(actions, {
            groupId: `toaster-pattern-bake-${crypto.randomUUID()}`,
            groupLabel: `Bake Toaster pattern: ${sourcePattern.name}`,
            source: 'manual',
            requireCompensation: true,
            preExecutionValidation: () => (stillCurrent() ? null : 'Toaster pattern or project changed before bake'),
            shouldExecute: stillCurrent,
        });
    } catch {
        return { ok: false, message: 'Could not bake the pattern.' };
    }
    if (result.status === 'committed') {
        return { ok: true };
    }
    if (result.status === 'committed-with-warning') {
        return { ok: true, warning: describeCommittedWarning(result) };
    }
    return { ok: false, message: 'reason' in result ? result.reason : 'The pattern bake did not commit.' };
}
