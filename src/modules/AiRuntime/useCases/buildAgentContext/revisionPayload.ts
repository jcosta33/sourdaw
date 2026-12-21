import { digest } from '#/utils/canonicalDigest';

import { AGENT_CONTEXT_SCHEMA_VERSION, type AgentContextEvidence } from '../../models/AgentContext';

import { buildAgentContextValueFunctions } from './contextValues';

import type { PlanningContextBinding } from '../../models/PlanningContextBinding';
import type { ProjectData } from './projectData';

const { stableJson, optionalFields } = buildAgentContextValueFunctions;

function toProviderBoundSection(section: ProjectData['sections'][number]) {
    return { name: section.name, startBeat: section.startBeat, endBeat: section.endBeat };
}

export type RevisionPayload = ReturnType<typeof buildRevisionPayload>;

function buildFullRevisionPayload(projectData: ProjectData, revision: string | null) {
    const {
        metronomeVolume: _metronomeVolume,
        metronomeVolumeDb: _metronomeVolumeDb,
        vcaGroups: _vcaGroups,
        ...fullProjectData
    } = projectData;
    return {
        candidateSections: projectData.sections,
        delta: { mode: 'full' as const, baseRevision: null, currentRevision: revision },
        projectPayload: { ...fullProjectData, sections: projectData.sections.map(toProviderBoundSection) },
    };
}

function isCompatiblePriorRevision(input: {
    priorEvidence: AgentContextEvidence;
    priorSnapshot: AgentContextEvidence['snapshot'];
    snapshot: AgentContextEvidence['snapshot'];
    revision: string | null;
}): boolean {
    const priorSchemaVersion: number = input.priorEvidence.schemaVersion;
    if (priorSchemaVersion !== AGENT_CONTEXT_SCHEMA_VERSION) {
        return false;
    }
    if (input.priorEvidence.revision === null || input.priorEvidence.revision === input.revision) {
        return false;
    }
    if (input.priorSnapshot.truncated || input.snapshot.truncated) {
        return false;
    }
    return (input.priorSnapshot.sections ?? []).every((section) =>
        (input.snapshot.sections ?? []).some((current) => current.id === section.id)
    );
}

function targetDelta(
    projectData: ProjectData,
    priorSnapshot: AgentContextEvidence['snapshot'],
    snapshot: AgentContextEvidence['snapshot']
) {
    const priorTargets = new Map(priorSnapshot.selectableTargets.map((target) => [target.id, target.digest]));
    const changedTargets = projectData.selectableTargets.filter(
        (target) => priorTargets.get(target.id) !== digest(target)
    );
    const currentTargetIds = new Set(snapshot.selectableTargets.map((target) => target.id));
    const removedTargetIds = priorSnapshot.selectableTargets
        .filter((target) => !currentTargetIds.has(target.id))
        .map((target) => target.id);
    return { changedTargets, removedTargetIds };
}

function automationLaneDelta(
    projectData: ProjectData,
    priorSnapshot: AgentContextEvidence['snapshot'],
    snapshot: AgentContextEvidence['snapshot']
) {
    const priorLanes = new Map(priorSnapshot.automationLanes.map((lane) => [lane.id, lane.digest]));
    const changedAutomationLanes = projectData.automationLanes.filter(
        (lane) => priorLanes.get(lane.id) !== digest(lane)
    );
    const currentLaneIds = new Set(snapshot.automationLanes.map((lane) => lane.id));
    const removedAutomationLaneIds = priorSnapshot.automationLanes
        .filter((lane) => !currentLaneIds.has(lane.id))
        .map((lane) => lane.id);
    return { changedAutomationLanes, removedAutomationLaneIds };
}

function sectionDelta(
    projectData: ProjectData,
    priorSnapshot: AgentContextEvidence['snapshot'],
    snapshot: AgentContextEvidence['snapshot']
) {
    const priorSections = new Map((priorSnapshot.sections ?? []).map((section) => [section.id, section.digest]));
    const changedSections = projectData.sections.filter((section) => priorSections.get(section.id) !== digest(section));
    const currentSectionIds = new Set((snapshot.sections ?? []).map((section) => section.id));
    const removedSectionIds = (priorSnapshot.sections ?? [])
        .filter((section) => !currentSectionIds.has(section.id))
        .map((section) => section.id);
    return { changedSections, removedSectionIds };
}

function buildDeltaRevisionPayload(input: {
    projectData: ProjectData;
    snapshot: AgentContextEvidence['snapshot'];
    priorSnapshot: AgentContextEvidence['snapshot'];
    baseRevision: string;
    revision: string | null;
}) {
    const { projectData, snapshot, priorSnapshot, baseRevision, revision } = input;
    const targets = targetDelta(projectData, priorSnapshot, snapshot);
    const automationLanes = automationLaneDelta(projectData, priorSnapshot, snapshot);
    const sections = sectionDelta(projectData, priorSnapshot, snapshot);
    return {
        candidateSections: sections.changedSections,
        delta: {
            mode: 'delta' as const,
            baseRevision,
            currentRevision: revision,
        },
        projectPayload: {
            // The law is a constant, not project state: a delta that omitted it
            // would leave a correction round reading levels with no window.
            levelLaw: projectData.levelLaw,
            masterGain: projectData.masterGain,
            masterGainDb: projectData.masterGainDb,
            metronomeVolume: projectData.metronomeVolume,
            metronomeVolumeDb: projectData.metronomeVolumeDb,
            vcaGroups: projectData.vcaGroups,
            ...optionalFields(priorSnapshot.tempo !== snapshot.tempo, { tempo: projectData.tempo }),
            ...optionalFields(stableJson(priorSnapshot.timeSignature) !== stableJson(snapshot.timeSignature), {
                timeSignature: projectData.timeSignature,
            }),
            ...optionalFields(priorSnapshot.selectedTrack?.digest !== snapshot.selectedTrack?.digest, {
                selectedTrack: projectData.selectedTrack,
            }),
            ...optionalFields(targets.changedTargets.length > 0, {
                selectableTargets: targets.changedTargets,
            }),
            ...optionalFields(targets.removedTargetIds.length > 0, {
                removedTargetIds: targets.removedTargetIds,
            }),
            ...optionalFields(automationLanes.changedAutomationLanes.length > 0, {
                automationLanes: automationLanes.changedAutomationLanes,
            }),
            ...optionalFields(automationLanes.removedAutomationLaneIds.length > 0, {
                removedAutomationLaneIds: automationLanes.removedAutomationLaneIds,
            }),
            ...optionalFields(sections.changedSections.length > 0, {
                sections: sections.changedSections.map(toProviderBoundSection),
            }),
            ...optionalFields(sections.removedSectionIds.length > 0, {
                removedSectionIds: sections.removedSectionIds,
            }),
        },
    };
}

function buildRevisionPayload(input: {
    projectData: ProjectData;
    snapshot: AgentContextEvidence['snapshot'];
    priorEvidence?: AgentContextEvidence | null;
    revision: string | null;
}) {
    const priorEvidence = input.priorEvidence ?? null;
    const priorSnapshot = priorEvidence?.snapshot;
    const priorRevision = priorEvidence?.revision ?? null;
    if (priorEvidence === null || priorSnapshot === undefined || priorRevision === null) {
        return buildFullRevisionPayload(input.projectData, input.revision);
    }
    if (
        !isCompatiblePriorRevision({
            priorEvidence,
            priorSnapshot,
            snapshot: input.snapshot,
            revision: input.revision,
        })
    ) {
        return buildFullRevisionPayload(input.projectData, input.revision);
    }
    return buildDeltaRevisionPayload({
        projectData: input.projectData,
        snapshot: input.snapshot,
        priorSnapshot,
        baseRevision: priorRevision,
        revision: input.revision,
    });
}

/** Only complete rows in the actual outbound payload may supply candidate references. */
function buildPlanningContextBinding(input: {
    payload: RevisionPayload;
    snapshotIdentity: string;
    revision: string | null;
    selection: PlanningContextBinding['selection'];
    authorityComplete: boolean;
}): PlanningContextBinding {
    const { payload, snapshotIdentity, revision, selection, authorityComplete } = input;
    const targets = payload.projectPayload.selectableTargets ?? [];
    const objects: PlanningContextBinding['objects'] = [];
    for (const [index, target] of targets.entries()) {
        const reference = `t${String(index)}`;
        if (!target.name.truncated) {
            objects.push({
                reference,
                id: target.id,
                label: target.name.value,
                kind: target.kind,
                parentId: null,
                startBeat: null,
                endBeat: null,
            });
        }
        for (const [clipIndex, clip] of target.clips.entries()) {
            if (!target.name.truncated && !clip.name.truncated) {
                objects.push({
                    reference: `c${String(index)}.${String(clipIndex)}`,
                    id: clip.id,
                    label: clip.name.value,
                    kind: clip.type,
                    parentId: target.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                });
            }
        }
    }
    const sections: PlanningContextBinding['sections'][number][] = [];
    for (const [index, section] of payload.candidateSections.entries()) {
        if (section.name.truncated) {
            continue;
        }
        sections.push({
            reference: `r${String(index)}`,
            id: section.id,
            label: section.name.value,
            startBeat: section.startBeat,
            endBeat: section.endBeat,
        });
    }
    return {
        authorityComplete,
        snapshotIdentity,
        mode: payload.delta.mode,
        revision,
        selection: structuredClone(selection),
        objects,
        sections,
    };
}

export const buildAgentContextRevisionFunctions = {
    buildRevisionPayload,
    buildPlanningContextBinding,
} as const;
