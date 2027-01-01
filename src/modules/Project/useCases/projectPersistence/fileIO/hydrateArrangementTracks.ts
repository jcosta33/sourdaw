import { copyPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { deduplicateTrackIds } from '#/utils/deduplicateTrackIds';
import { clearInvalidMidiOutputRoutes } from '#/utils/midiOutputRouting';
import { settleFreezingSnapshot } from '#/utils/settleFreezingSnapshot';
import { breakTrackParentCycles } from '#/utils/trackParentCycles';

import {
    type ProjectClip as SerializedProjectClip,
    type ProjectTrackAlternative as SerializedProjectTrackAlternative,
} from '../../../models/ProjectData';
import { type ProjectClip, type ProjectTrack, type ProjectTrackAlternative } from '../../../stores/arrangementStore';
import { type HydratableProjectTrack } from '../helpers/isHydratableProjectData';

function copyDenoiseAudioFields(clip: SerializedProjectClip, target: ProjectClip): void {
    if (clip.originalAudioBufferId !== undefined) {
        target.originalAudioBufferId = clip.originalAudioBufferId;
    }
    if (clip.denoisedAudioBufferId !== undefined) {
        target.denoisedAudioBufferId = clip.denoisedAudioBufferId;
    }
}

function hydrateClip(clip: SerializedProjectClip): ProjectClip {
    const audioTimeFields: Pick<
        ProjectClip,
        | 'audioOffsetSeconds'
        | 'audioUnwrappedOffsetSeconds'
        | 'audioLoopStartSeconds'
        | 'audioLoopPassEntrySeconds'
        | 'audioLoopPassOriginBeat'
    > = {};
    if (clip.type === 'audio') {
        if (clip.audioOffsetSeconds !== undefined) {
            audioTimeFields.audioOffsetSeconds = clip.audioOffsetSeconds;
        }
        if (clip.audioUnwrappedOffsetSeconds !== undefined) {
            audioTimeFields.audioUnwrappedOffsetSeconds = clip.audioUnwrappedOffsetSeconds;
        }
        if (clip.audioLoopStartSeconds !== undefined) {
            audioTimeFields.audioLoopStartSeconds = clip.audioLoopStartSeconds;
        }
        if (clip.audioLoopPassEntrySeconds !== undefined) {
            audioTimeFields.audioLoopPassEntrySeconds = clip.audioLoopPassEntrySeconds;
        }
        if (clip.audioLoopPassOriginBeat !== undefined) {
            audioTimeFields.audioLoopPassOriginBeat = clip.audioLoopPassOriginBeat;
        }
    }
    const hydrated: ProjectClip = {
        id: clip.id,
        trackId: clip.trackId,
        name: clip.name,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        type: clip.type,
        audioBufferId: clip.bufferId ?? clip.audioBufferId,
        fileId: clip.fileId,
        assetHash: clip.assetHash,
        audioOffsetBeats: clip.sampleStartBeat ?? clip.audioOffsetBeats,
        ...audioTimeFields,
        midiOffsetBeats: clip.midiOffsetBeats,
        fadeInBeats: clip.fadeInBeats,
        fadeOutBeats: clip.fadeOutBeats,
        gain: clip.gain,
        color: clip.color,
        locked: clip.locked,
        muted: clip.muted,
        stretchMode: clip.stretchMode,
        stretchRatio: clip.stretchRatio,
        loopEnabled: clip.loopEnabled,
        loopLength: clip.loopLength,
        loopOriginBeat: clip.loopOriginBeat,
        followAction: clip.followAction,
        generating: clip.generating,
        isGhost: clip.isGhost,
        isInlineEditing: clip.isInlineEditing,
        parentClipId: clip.parentClipId,
        isLinkedInstance: clip.isLinkedInstance,
        sourceKeyRoot: clip.sourceKeyRoot,
        sourceScaleName: clip.sourceScaleName,
        overrides: clip.overrides,
        kneadState: clip.kneadState,
    };
    copyDenoiseAudioFields(clip, hydrated);
    if (clip.skipMicroFadeIn === true) {
        hydrated.skipMicroFadeIn = true;
    }
    if (clip.skipMicroFadeOut === true) {
        hydrated.skipMicroFadeOut = true;
    }
    copyPartialFadeEndpoints(clip, hydrated);
    return hydrated;
}

function hydrateAlternative(alternative: SerializedProjectTrackAlternative): ProjectTrackAlternative {
    return {
        id: alternative.id,
        name: alternative.name,
        clips: alternative.clips.map(hydrateClip),
    };
}

/**
 * A project saved mid-render has no render to resume on load, so a saved `freezing` status would
 * show a running freeze that nothing can finish or cancel.
 */
function settleSavedFreeze(
    track: HydratableProjectTrack
): Pick<ProjectTrack, 'frozen' | 'frozenBufferId' | 'freezeState'> {
    return settleFreezingSnapshot({
        frozen: track.frozen ?? false,
        frozenBufferId: track.frozenBufferId,
        freezeState: track.freezeState ?? { status: 'unfrozen' },
    });
}

function finalizeHydratedTrack(hydrated: ProjectTrack, requestedGain: number | undefined): ProjectTrack {
    if (hydrated.kind !== 'vca') {
        return hydrated;
    }
    return {
        ...hydrated,
        armed: false,
        gain: requestedGain ?? 1.0,
        pan: 0,
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        frozenBufferId: undefined,
        freezeState: { status: 'unfrozen' },
        inputId: null,
        outputId: '',
        soloSafe: false,
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        alternatives: hydrated.alternatives.map((alternative) => ({
            id: alternative.id,
            name: alternative.name,
            clips: [],
        })),
    };
}

function hydrateTrack(track: HydratableProjectTrack): ProjectTrack {
    const defaultAlternativeId = `${track.id}-alt-default`;
    const alternatives = track.alternatives?.map(hydrateAlternative) ?? [
        { id: defaultAlternativeId, name: 'Alternative 1', clips: [] },
    ];
    return finalizeHydratedTrack(
        {
            id: track.id,
            name: track.name,
            kind: track.kind,
            muted: track.muted ?? false,
            soloed: track.soloed ?? false,
            armed: track.armed ?? false,
            gain: track.gain ?? 0.8,
            pan: track.pan ?? 0,
            color: track.color ?? '',
            clips: track.clips.map(hydrateClip),
            devices: track.devices ?? [],
            sends: track.sends ?? [],
            midiFx: track.midiFx ?? [],
            ...settleSavedFreeze(track),
            parentId: track.parentId ?? null,
            collapsed: track.collapsed ?? false,
            inputMonitoring: track.inputMonitoring ?? 'auto',
            hidden: track.hidden ?? false,
            disabled: track.disabled ?? false,
            height: track.height || 80,
            outputId: track.outputId ?? (track.kind === 'master' ? 'hw_out' : 'master'),
            automationMode: track.automationMode ?? 'read',
            groupId: track.groupId ?? null,
            soloSafe: track.soloSafe ?? track.kind === 'bus',
            notes: track.notes ?? '',
            inputId: track.inputId ?? null,
            activeAlternativeId: track.activeAlternativeId ?? alternatives[0]?.id ?? defaultAlternativeId,
            alternatives,
            vcaGroupId: track.vcaGroupId ?? null,
            midiOutputTrackId: track.midiOutputTrackId ?? null,
            followChordTrack: track.followChordTrack ?? false,
            showVariationLanes: track.showVariationLanes,
        },
        track.gain
    );
}

export function hydrateArrangementTracks(tracks: readonly HydratableProjectTrack[]): ProjectTrack[] {
    return clearInvalidMidiOutputRoutes(breakTrackParentCycles(deduplicateTrackIds(tracks.map(hydrateTrack))));
}
