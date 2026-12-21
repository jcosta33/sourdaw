import { buildAgentContextValueFunctions, MAX_AVAILABLE_CAPABILITIES_LENGTH } from './contextValues';

import type { WorkflowCapabilityId } from '../../models/WorkflowCapability';
import type { LlmActionCapabilityData } from '../../transformers/llmActionMessages';

const { stableJson } = buildAgentContextValueFunctions;

/**
 * How a capability entry comes to be in the request, which decides its place when the entries do
 * not all fit. A `request` capability exists only because the request asked for its workflow: the
 * sidechain routing scope matches the request's own wording, and the stem import scope exists only
 * after the planner asked to prepare an import. A `project` capability is derived from the project
 * alone whenever its shape fits the workflow, so the request may or may not need it. The
 * `creative` catalog interprets a request no workflow covers. Every key has a kind, so a new
 * capability cannot be added without one.
 */
const LOCAL_CAPABILITY_KIND = {
    sidechainRoutingCapability: 'request',
    stemImportCapability: 'request',
    articulationTransferCapability: 'project',
    backingVocalPlateCapability: 'project',
    bassProcessingCopyCapability: 'project',
    drumRoutingCapability: 'project',
    drumRenderComparisonCapability: 'project',
    drumPreviewBranchesCapability: 'project',
    midiOverlapTransformCapability: 'project',
    sharedVocalFxBusesCapability: 'project',
    syncopatedArpeggioCapability: 'project',
    creativeInterpretationCatalog: 'creative',
} as const satisfies Record<keyof LlmActionCapabilityData, 'request' | 'project' | 'creative'>;

type LocalCapabilityKey = keyof typeof LOCAL_CAPABILITY_KIND;

/**
 * The workflow each capability entry grounds, so the local offer can name the workflows whose
 * capability the local message kept. Every key has an answer, so a new capability cannot be
 * added without saying which workflow, if any, it grounds.
 */
const LOCAL_CAPABILITY_WORKFLOW = {
    sidechainRoutingCapability: 'sidechain-routing',
    stemImportCapability: 'stem-import-starting-mix',
    articulationTransferCapability: 'articulation-transfer',
    backingVocalPlateCapability: 'backing-vocal-plate',
    bassProcessingCopyCapability: 'bass-processing-copy',
    drumRoutingCapability: 'drum-routing',
    drumRenderComparisonCapability: 'drum-render-comparison',
    drumPreviewBranchesCapability: 'drum-preview-branches',
    midiOverlapTransformCapability: 'midi-overlap-shortening',
    sharedVocalFxBusesCapability: 'shared-vocal-fx-buses',
    syncopatedArpeggioCapability: 'syncopated-arpeggio',
    creativeInterpretationCatalog: null,
} as const satisfies Record<keyof LlmActionCapabilityData, WorkflowCapabilityId | null>;

function isLocalCapabilityKey(key: string): key is LocalCapabilityKey {
    return Object.hasOwn(LOCAL_CAPABILITY_KIND, key);
}

/**
 * Where an entry stands: workflow capabilities the request asked for, then the workflow
 * capabilities the project offers, then the creative catalog, which a workflow covering the
 * request makes the wrong tool. With no workflow capability present the catalog stands alone.
 */
function capabilityTier(key: LocalCapabilityKey): number {
    const kind = LOCAL_CAPABILITY_KIND[key];
    if (kind === 'request') {
        return 0;
    }
    if (kind === 'project') {
        return 1;
    }
    return 2;
}

/**
 * The capability data a local message carries: whole entries, by tier and then cheapest first
 * within a tier, while the serialized object stays within the capability budget. An entry's cost
 * is what it adds to the serialized object, its key included, so cheapest first means a workflow
 * capability is never left out while a costlier one of its tier is kept. An entry that does not
 * fit the budget left after the entries kept before it is left out whole and named, never cut
 * mid-value, and the entries after it are still tried.
 */
function selectLocalCapabilities(capabilityData: LlmActionCapabilityData | undefined): {
    serialized: string;
    omitted: string[];
    workflowCapabilityIds: WorkflowCapabilityId[];
} {
    const capabilityKeys = Object.keys(LOCAL_CAPABILITY_KIND).filter(isLocalCapabilityKey);
    const present = capabilityKeys
        .flatMap((key) => {
            const value = capabilityData?.[key];
            return value === undefined ? [] : [{ key, value, cost: stableJson({ [key]: value }).length }];
        })
        .sort(
            (left, right) =>
                capabilityTier(left.key) - capabilityTier(right.key) ||
                left.cost - right.cost ||
                left.key.localeCompare(right.key)
        );
    const { kept, omitted } = fitWholeCapabilityEntries(present.map(({ key, value }) => [key, value] as const));
    const workflowCapabilityIds = Object.keys(kept)
        .filter(isLocalCapabilityKey)
        .flatMap((key) => {
            const capabilityId = LOCAL_CAPABILITY_WORKFLOW[key];
            return capabilityId === null ? [] : [capabilityId];
        });
    return { serialized: stableJson(capabilityData === undefined ? null : kept), omitted, workflowCapabilityIds };
}

function describeOmittedCapabilities(omitted: readonly string[]): string {
    return `capability_schemas.availableCapabilities leaves out ${omitted.join(', ')}, which did not fit what the ${String(MAX_AVAILABLE_CAPABILITIES_LENGTH)}-character capability budget had left after the entries it keeps; no tool returns capability data, so plan without ${omitted.length === 1 ? 'it' : 'them'} or ask for a hosted model.`;
}

/**
 * Keeps whole capability entries, in the order given, while the serialized object stays within
 * the capability budget. An entry that does not fit what the entries kept before it left is
 * named and left out whole, and the entries after it are still tried. Each copy of the
 * capability data passes its own order.
 */
function fitWholeCapabilityEntries(entries: ReadonlyArray<readonly [string, unknown]>): {
    kept: Record<string, unknown>;
    omitted: string[];
} {
    let kept: Record<string, unknown> = {};
    const omitted: string[] = [];
    for (const [key, value] of entries) {
        if (stableJson({ ...kept, [key]: value }).length > MAX_AVAILABLE_CAPABILITIES_LENGTH) {
            omitted.push(key);
            continue;
        }
        kept = { ...kept, [key]: value };
    }
    return { kept, omitted };
}

/**
 * Selects whole capability entries for the hosted copy: under budget the data serializes
 * exactly as before, over budget each entry is kept whole only while the running total fits
 * the budget, in the data's own entry order, and every dropped entry is named. An entry
 * larger than the whole budget is omitted whole, so the result parses even when it is empty.
 */
function isPresentEntry(entry: unknown): boolean {
    return entry !== undefined;
}

function buildAvailableCapabilities(capabilityData: LlmActionCapabilityData | undefined): {
    value: string;
    omittedCapabilityNames: string[];
} {
    const full = stableJson(capabilityData ?? null);
    if (full.length <= MAX_AVAILABLE_CAPABILITIES_LENGTH) {
        return { value: full, omittedCapabilityNames: [] };
    }
    const presentEntries = Object.entries(capabilityData ?? {}).filter(([, entry]) => isPresentEntry(entry));
    const { kept, omitted } = fitWholeCapabilityEntries(presentEntries);
    return { value: stableJson(kept), omittedCapabilityNames: omitted };
}

export const buildAgentContextCapabilityFunctions = {
    selectLocalCapabilities,
    describeOmittedCapabilities,
    buildAvailableCapabilities,
} as const;
