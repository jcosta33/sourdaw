import { toLevelDb } from '#/utils/audioLevelLaw';
import { digest } from '#/utils/canonicalDigest';

import { PROJECT_CONTEXT_LEVEL_LAW } from '../../models/ProjectContext';

import {
    buildAgentContextValueFunctions,
    MAX_CONTEXT_TARGETS,
    MAX_IMPORTED_STRING_LENGTH,
    MAX_SELECTED_CLIPS,
} from './contextValues';

import type { ProjectContext } from '../../models/ProjectContext';

const { boundedString, optionalFields } = buildAgentContextValueFunctions;

function boundedCanonicalRole(role: ProjectContext['tracks'][number]['canonicalRole']) {
    if (!role) {
        return null;
    }
    return {
        role: boundedString(role.role).value,
        source: boundedString(role.source).value,
        evidence: boundedString(role.evidence).value,
        contentRevision: role.contentRevision?.slice(0, MAX_IMPORTED_STRING_LENGTH),
    };
}

function buildProviderClip(clip: ProjectContext['tracks'][number]['clips'][number]) {
    const base = {
        id: clip.id,
        name: { trust: 'untrusted_imported_string' as const, ...boundedString(clip.name) },
        type: clip.type,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
    };
    const tail = {
        locked: clip.locked ?? false,
        muted: clip.muted ?? false,
    };
    if (clip.gain === undefined) {
        return { ...base, ...tail };
    }
    return {
        ...base,
        gain: clip.gain,
        gainDb: clip.gainDb ?? toLevelDb(clip.gain),
        ...tail,
    };
}

function buildProviderTrack(track: ProjectContext['tracks'][number]) {
    const clips = track.clips.slice(0, MAX_SELECTED_CLIPS).map(buildProviderClip);
    const sends = (track.sends ?? []).slice(0, MAX_CONTEXT_TARGETS).map((send) => ({
        busId: send.busId,
        level: send.level,
        levelDb: send.levelDb ?? toLevelDb(send.level),
        preFader: send.preFader,
    }));
    return {
        id: track.id,
        name: { trust: 'untrusted_imported_string' as const, ...boundedString(track.name) },
        kind: track.kind,
        canonicalRole: boundedCanonicalRole(track.canonicalRole),
        frozen: track.frozen ?? false,
        gain: track.gain,
        gainDb: track.gainDb ?? toLevelDb(track.gain),
        clips,
        omittedClipCount: Math.max(0, track.clips.length - clips.length),
        sends,
        omittedSendCount: Math.max(0, (track.sends?.length ?? 0) - sends.length),
    };
}

function buildProviderAutomationLane(lane: NonNullable<ProjectContext['automationLanes']>[number]) {
    return {
        id: lane.id,
        trackId: lane.trackId,
        ...optionalFields(lane.clipId !== undefined, { clipId: lane.clipId }),
        parameterId: lane.parameterId,
        name: { trust: 'untrusted_imported_string' as const, ...boundedString(lane.name) },
        enabled: lane.enabled,
        minValue: lane.minValue,
        maxValue: lane.maxValue,
        ...optionalFields(lane.minValueDb !== undefined, { minValueDb: lane.minValueDb }),
        ...optionalFields(lane.maxValueDb !== undefined, { maxValueDb: lane.maxValueDb }),
    };
}

function buildProviderSection(section: NonNullable<ProjectContext['sections']>[number]) {
    return {
        id: section.id,
        name: { trust: 'untrusted_imported_string' as const, ...boundedString(section.name) },
        startBeat: section.startBeat,
        endBeat: section.endBeat,
    };
}

function buildProviderVcaGroup(group: NonNullable<ProjectContext['vcaGroups']>[number]) {
    return {
        id: group.id,
        name: { trust: 'untrusted_imported_string' as const, ...boundedString(group.name) },
        gain: group.gain,
        gainDb: toLevelDb(group.gain),
        muted: group.muted,
        trackIds: group.trackIds.slice(0, MAX_CONTEXT_TARGETS),
        omittedTrackCount: Math.max(0, group.trackIds.length - MAX_CONTEXT_TARGETS),
    };
}

function buildProjectVcaGroups(context: ProjectContext) {
    return (context.vcaGroups ?? []).slice(0, MAX_CONTEXT_TARGETS).map(buildProviderVcaGroup);
}

function buildProjectAutomationLanes(context: ProjectContext) {
    return (context.automationLanes ?? []).slice(0, MAX_CONTEXT_TARGETS).map(buildProviderAutomationLane);
}

function buildProjectSections(context: ProjectContext) {
    return (context.sections ?? []).slice(0, MAX_CONTEXT_TARGETS).map(buildProviderSection);
}

function isProviderTargetTruncated(target: { omittedClipCount: number; omittedSendCount: number }): boolean {
    return target.omittedClipCount > 0 || target.omittedSendCount > 0;
}

function areProjectVcaGroupsTruncated(context: ProjectContext): boolean {
    const vcaGroups = context.vcaGroups ?? [];
    if (vcaGroups.length > MAX_CONTEXT_TARGETS) {
        return true;
    }
    return vcaGroups.some((group) => group.trackIds.length > MAX_CONTEXT_TARGETS);
}

function isProjectDataTruncated(input: {
    context: ProjectContext;
    selectedTrack: ReturnType<typeof buildProviderTrack> | null;
    selectableTargets: ReturnType<typeof buildProviderTrack>[];
    sections: ReturnType<typeof buildProjectSections>;
    automationLanes: ReturnType<typeof buildProjectAutomationLanes>;
}): boolean {
    const { context, selectedTrack, selectableTargets, sections, automationLanes } = input;
    if (context.tracks.length > selectableTargets.length) {
        return true;
    }
    if (areProjectVcaGroupsTruncated(context)) {
        return true;
    }
    if (sections.length < (context.sections?.length ?? 0)) {
        return true;
    }
    if (automationLanes.length < (context.automationLanes?.length ?? 0)) {
        return true;
    }
    if (selectableTargets.some(isProviderTargetTruncated)) {
        return true;
    }
    return selectedTrack !== null && isProviderTargetTruncated(selectedTrack);
}

function buildProjectData(context: ProjectContext) {
    const selectedSource = context.tracks.find((track) => track.id === context.selectedTrackId) ?? null;
    const selectedTrack = selectedSource === null ? null : buildProviderTrack(selectedSource);
    const selectableTargets = context.tracks.slice(0, MAX_CONTEXT_TARGETS).map(buildProviderTrack);
    const automationLanes = buildProjectAutomationLanes(context);
    const sections = buildProjectSections(context);
    const vcaGroups = buildProjectVcaGroups(context);
    return {
        tempo: context.tempo,
        timeSignature: context.timeSignature,
        // Stated once for the whole payload: every decibel figure below is read
        // against this window, and a reader that cannot see the window cannot
        // tell a level near the ceiling from one with room left.
        levelLaw: PROJECT_CONTEXT_LEVEL_LAW,
        masterGain: context.masterGain,
        masterGainDb: context.masterGainDb ?? toLevelDb(context.masterGain),
        metronomeVolume: context.metronomeVolume,
        metronomeVolumeDb: toLevelDb(context.metronomeVolume),
        vcaGroups,
        selectedTrack,
        selectableTargets,
        automationLanes,
        omittedAutomationLaneCount: Math.max(0, (context.automationLanes?.length ?? 0) - automationLanes.length),
        sections,
        targetCount: context.tracks.length,
        truncated: isProjectDataTruncated({
            context,
            selectedTrack,
            selectableTargets,
            sections,
            automationLanes,
        }),
    };
}

function snapshotSelectedTrack(selectedTrack: ReturnType<typeof buildProjectData>['selectedTrack']): {
    id: string;
    digest: string;
} | null {
    if (selectedTrack === null) {
        return null;
    }
    return { id: selectedTrack.id, digest: digest(selectedTrack) };
}

function snapshotProjectData(projectData: ReturnType<typeof buildProjectData>) {
    const selectedTrack = snapshotSelectedTrack(projectData.selectedTrack);
    const selectableTargets = projectData.selectableTargets.map((target) => ({
        id: target.id,
        digest: digest(target),
    }));
    const sections = projectData.sections.map((section) => ({
        id: section.id,
        digest: digest(section),
    }));
    const automationLanes = projectData.automationLanes.map((lane) => ({ id: lane.id, digest: digest(lane) }));
    return {
        identity: digest({
            tempo: projectData.tempo,
            timeSignature: projectData.timeSignature,
            levelLaw: projectData.levelLaw,
            masterGain: projectData.masterGain,
            masterGainDb: projectData.masterGainDb,
            metronomeVolume: projectData.metronomeVolume,
            vcaGroups: projectData.vcaGroups,
            selectedTrack,
            selectableTargets,
            automationLanes,
            sections,
            targetCount: projectData.targetCount,
            truncated: projectData.truncated,
        }),
        tempo: projectData.tempo,
        timeSignature: projectData.timeSignature,
        masterGain: projectData.masterGain,
        masterGainDb: projectData.masterGainDb,
        selectedTrack,
        selectableTargets,
        automationLanes,
        sections,
        targetCount: projectData.targetCount,
        truncated: projectData.truncated,
    };
}

export type ProjectData = ReturnType<typeof buildProjectData>;

export const buildAgentContextProjectDataFunctions = {
    buildProjectData,
    snapshotProjectData,
} as const;
