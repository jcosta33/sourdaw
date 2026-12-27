import { AGENT_TRUST_CEILINGS } from '../../models/AgentExecutionMode';
import { MAX_METRIC_GOAL_STATE_BYTES } from '../../models/MetricGoalAdmission';
import { readPerceptualConstraintReading } from '../../validators/readPerceptualConstraintReading';
import { readScheduledVibeRunPlan } from '../../validators/readScheduledVibeRunPlan';

import {
    isRecord,
    MAX_SERIALIZED_BATCH_LENGTH,
    readBlankableText,
    readCollection,
    readNonNegativeInteger,
    readString,
    readStringArray,
} from './readPrimitives';

import type {
    AgentRunBatchSchedule,
    AgentRunBatchScheduleSlice,
    AgentRunBulkSetBatchSchedule,
    AgentRunVibeRunBatchSchedule,
} from '../../models/AgentRun';
import type { BoundRequestProtections, ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import type { UnknownRecord } from './readPrimitives';

export function readSerializedSlice(value: unknown): string | null {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SERIALIZED_BATCH_LENGTH) {
        return null;
    }
    return value;
}

export function readAgentRunBatchScheduleSlice(value: unknown): AgentRunBatchScheduleSlice | null {
    if (!isRecord(value)) {
        return null;
    }
    const position = readNonNegativeInteger(value.position);
    const commandCount = readNonNegativeInteger(value.commandCount);
    const targetIds = readStringArray(value.targetIds);
    const serializedSlice = readSerializedSlice(value.serializedSlice);
    if (
        position === null ||
        position === 0 ||
        commandCount === null ||
        targetIds === null ||
        serializedSlice === null
    ) {
        return null;
    }
    return { position, commandCount, targetIds, serializedSlice };
}

export function readProtectionFacts(value: unknown): ProposalProtectionFacts | null {
    if (!isRecord(value)) {
        return null;
    }
    const protectedUnchanged = readCollection(value.protectedUnchanged, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const id = readString(candidate.id);
        const name = readBlankableText(candidate.name);
        if (id === null || name === null) {
            return null;
        }
        return { id, name };
    });
    const protectedControls = readCollection(value.protectedControls, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const trackId = readString(candidate.trackId);
        const operations = readStringArray(candidate.operations);
        if (trackId === null || operations === null) {
            return null;
        }
        const control: ProposalProtectionFacts['protectedControls'][number] = { trackId, operations };
        if (candidate.exceptOperations !== undefined) {
            const exceptOperations = readStringArray(candidate.exceptOperations);
            if (exceptOperations === null) {
                return null;
            }
            control.exceptOperations = exceptOperations;
        }
        return control;
    });
    if (protectedUnchanged === null || protectedControls === null) {
        return null;
    }
    return { protectedUnchanged, protectedControls };
}

export function readBoundRequestProtections(value: unknown): BoundRequestProtections | null {
    if (!isRecord(value)) {
        return null;
    }
    const request = readString(value.request);
    const facts = readProtectionFacts(value.facts);
    const resolvedTrackClauses = readCollection(value.resolvedTrackClauses, (candidate) => {
        if (!isRecord(candidate) || request === null) {
            return null;
        }
        const start = readNonNegativeInteger(candidate.start);
        const end = readNonNegativeInteger(candidate.end);
        if (start === null || end === null || start >= end || end > request.length) {
            return null;
        }
        return { start, end };
    });
    if (request === null || facts === null || resolvedTrackClauses === null) {
        return null;
    }
    return { request, facts, resolvedTrackClauses };
}

/** A schedule stored before kinds existed held bulk-set slices, the only kind there was; any other kind is unreadable. */
export function readAgentRunBatchScheduleKind(value: unknown): AgentRunBatchSchedule['kind'] | null {
    if (value === undefined || value === 'bulk-set') {
        return 'bulk-set';
    }
    return value === 'vibe-run' ? 'vibe-run' : null;
}

export type AgentRunBatchScheduleBase = Omit<AgentRunBulkSetBatchSchedule, 'kind'>;

/**
 * A vibe run's own fields, read whole: a plan its own reader accepts, planned against the brief
 * revision the schedule names, whose batches are exactly the schedule's slices after the brief, and
 * the request's recorded constraints. Anything else would let a restored run ground a batch nobody
 * planned, or hold it to constraints nobody stated.
 */
function readBatchScheduleInteractionMode(value: unknown): AgentRunBatchScheduleBase['interactionMode'] | null {
    if (value === 'apply' || value === 'macro') {
        return value;
    }
    return null;
}

function readBatchScheduleTrustCeiling(value: unknown): AgentRunBatchScheduleBase['trustCeiling'] | undefined {
    if (value === null) {
        return null;
    }
    return AGENT_TRUST_CEILINGS.find((ceiling) => ceiling === value);
}

function readOptionalNullableSerializedSlice(value: unknown): string | null {
    if (value === null) {
        return null;
    }
    return readSerializedSlice(value);
}

function readBatchScheduleMetricGoalState(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    if (new TextEncoder().encode(value).byteLength > MAX_METRIC_GOAL_STATE_BYTES) {
        return undefined;
    }
    return value;
}

type ScheduledVibeRunPlan = NonNullable<ReturnType<typeof readScheduledVibeRunPlan>>;

function isVibeRunBatchScheduleCompatible(input: {
    plan: ScheduledVibeRunPlan;
    briefRevision: number;
    base: AgentRunBatchScheduleBase;
    brief: AgentRunBatchScheduleSlice | undefined;
    batchSlices: AgentRunBatchScheduleSlice[];
}): boolean {
    const { plan, briefRevision, base, brief, batchSlices } = input;
    if (plan.briefRevision !== briefRevision) {
        return false;
    }
    if (base.serializedProviderProposal !== null) {
        return false;
    }
    if (brief === undefined) {
        return false;
    }
    if (brief.serializedSlice !== 'production-brief') {
        return false;
    }
    if (brief.commandCount !== 1) {
        return false;
    }
    if (batchSlices.length !== plan.batches.length) {
        return false;
    }
    return !batchSlices.some((slice, index) => {
        const batch = plan.batches[index];
        if (batch === undefined) {
            return true;
        }
        return (
            slice.serializedSlice !== batch.id ||
            slice.commandCount !== batch.commandCount ||
            JSON.stringify(slice.targetIds) !== JSON.stringify(batch.targetIds)
        );
    });
}

export function readAgentRunVibeRunBatchSchedule(
    value: UnknownRecord,
    base: AgentRunBatchScheduleBase
): AgentRunVibeRunBatchSchedule | null {
    const serializedPlan = readSerializedSlice(value.serializedPlan);
    if (serializedPlan === null) {
        return null;
    }
    const briefRevision = readNonNegativeInteger(value.briefRevision);
    if (briefRevision === null) {
        return null;
    }
    const recordedConstraints = readPerceptualConstraintReading(value.recordedConstraints);
    if (recordedConstraints === null) {
        return null;
    }
    const plan = readScheduledVibeRunPlan(serializedPlan);
    if (plan === null) {
        return null;
    }
    const [brief, ...batchSlices] = base.slices;
    if (!isVibeRunBatchScheduleCompatible({ plan, briefRevision, base, brief, batchSlices })) {
        return null;
    }
    return { ...base, kind: 'vibe-run', serializedPlan, briefRevision, recordedConstraints };
}

type BatchScheduleFields = {
    kind: AgentRunBatchSchedule['kind'] | null;
    scheduleId: string | null;
    position: number | null;
    total: number | null;
    totalCommands: number | null;
    interactionMode: AgentRunBatchScheduleBase['interactionMode'] | null;
    trustCeiling: AgentRunBatchScheduleBase['trustCeiling'] | undefined;
    serializedProviderProposal: string | null;
    slices: AgentRunBatchScheduleSlice[] | null;
};

type BatchScheduleValidFields = {
    kind: AgentRunBatchSchedule['kind'];
    scheduleId: string;
    position: number;
    total: number;
    totalCommands: number;
    interactionMode: AgentRunBatchScheduleBase['interactionMode'];
    trustCeiling: AgentRunBatchScheduleBase['trustCeiling'];
    serializedProviderProposal: string | null;
    slices: AgentRunBatchScheduleSlice[];
};

function areBatchScheduleFieldsValid(
    value: UnknownRecord,
    fields: BatchScheduleFields
): fields is BatchScheduleFields & BatchScheduleValidFields {
    const invalid = [
        fields.kind === null,
        fields.scheduleId === null,
        fields.position === null || fields.total === null || fields.position < 1 || fields.position > fields.total,
        fields.totalCommands === null,
        fields.interactionMode === null,
        fields.trustCeiling === undefined,
        value.serializedProviderProposal !== null && fields.serializedProviderProposal === null,
        fields.slices === null ||
            fields.slices.length !== fields.total ||
            fields.slices.some((slice, index) => slice.position !== index + 1) ||
            fields.slices.reduce((sum, slice) => sum + slice.commandCount, 0) !== fields.totalCommands,
    ];
    return !invalid.some(Boolean);
}

export function readAgentRunBatchSchedule(value: unknown): AgentRunBatchSchedule | null {
    if (!isRecord(value)) {
        return null;
    }
    if (value.schemaVersion !== 1) {
        return null;
    }
    const fields: BatchScheduleFields = {
        kind: readAgentRunBatchScheduleKind(value.kind),
        scheduleId: readString(value.scheduleId),
        position: readNonNegativeInteger(value.position),
        total: readNonNegativeInteger(value.total),
        totalCommands: readNonNegativeInteger(value.totalCommands),
        interactionMode: readBatchScheduleInteractionMode(value.interactionMode),
        trustCeiling: readBatchScheduleTrustCeiling(value.trustCeiling),
        serializedProviderProposal: readOptionalNullableSerializedSlice(value.serializedProviderProposal),
        slices: readCollection(value.slices, readAgentRunBatchScheduleSlice),
    };
    if (!areBatchScheduleFieldsValid(value, fields)) {
        return null;
    }
    let requestProtections: BoundRequestProtections | null | undefined;
    if (value.requestProtections !== undefined) {
        requestProtections = readBoundRequestProtections(value.requestProtections);
    }
    const schedule: AgentRunBatchScheduleBase = {
        schemaVersion: 1,
        scheduleId: fields.scheduleId,
        position: fields.position,
        total: fields.total,
        totalCommands: fields.totalCommands,
        interactionMode: fields.interactionMode,
        trustCeiling: fields.trustCeiling,
        serializedProviderProposal: fields.serializedProviderProposal,
        slices: fields.slices,
    };
    if (requestProtections !== undefined && requestProtections !== null) {
        schedule.requestProtections = requestProtections;
    }
    const metricGoalState = readBatchScheduleMetricGoalState(value.metricGoalState);
    if (metricGoalState !== undefined) {
        schedule.metricGoalState = metricGoalState;
    }
    if (fields.kind === 'vibe-run') {
        return readAgentRunVibeRunBatchSchedule(value, schedule);
    }
    return { ...schedule, kind: fields.kind };
}
