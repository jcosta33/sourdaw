import { ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME } from '../../models/AgentToolCatalogNames';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type HostedTurnRecord } from '../../models/HostedTurnHistory';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import {
    AGENT_CAPABILITIES_TOOL_NAME,
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    COMMAND_HISTORY_TOOL_NAME,
    PROJECT_DISCOVERY_TOOL_NAME,
    PROJECT_QUERY_TOOL_NAME,
    PROJECT_RESOLVE_TOOL_NAME,
    RECIPE_DISCOVERY_TOOL_NAME,
} from '../agentToolCatalog';
import { createPassiveMusicalReadTracker } from '../createMusicalReadPrerequisite';

import { APPLICATION_OWNED_TOOL_LOOP_LIMITS, type RunApplicationOwnedToolLoopInput } from './contracts';

export type ResolvedApplicationOwnedToolLoopLimits = {
    [Key in keyof typeof APPLICATION_OWNED_TOOL_LOOP_LIMITS]: number;
};

export type ApplicationOwnedToolLoopState = {
    readonly input: RunApplicationOwnedToolLoopInput;
    readonly limits: ResolvedApplicationOwnedToolLoopLimits;
    readonly receipts: ApplicationToolReceipt[];
    readonly seenCallIds: Set<string>;
    readonly retainedCompilations: Map<string, RetainedCompilation>;
    readonly searchedIntents: string[];
    readonly history: HostedTurnRecord[];
    readonly safeReadToolNames: Set<string>;
    readonly measurementToolNames: readonly string[];
    readonly musicalTracker: ReturnType<typeof createPassiveMusicalReadTracker> | null;
    readonly compilationRevisions: Readonly<Record<RetainedCompilation['kind'], string | undefined>>;
    totalCalls: number;
    totalReceiptBytes: number;
    receiptContext: string | null;
    transientOnsetsDiscovered: boolean;
    recipeExpansionCount: number;
};

function measurementToolNamesFor(input: RunApplicationOwnedToolLoopInput): readonly string[] {
    const measurement = input.measurement;
    if (measurement === undefined) {
        return [];
    }
    const names = [measurement.toolName];
    if (measurement.companionToolNames !== undefined) {
        names.push(...measurement.companionToolNames);
    }
    return names;
}

function buildSafeReadToolNames(
    input: RunApplicationOwnedToolLoopInput,
    measurementToolNames: readonly string[]
): Set<string> {
    const names = new Set([
        PROJECT_QUERY_TOOL_NAME,
        PROJECT_DISCOVERY_TOOL_NAME,
        PROJECT_RESOLVE_TOOL_NAME,
        AGENT_CAPABILITIES_TOOL_NAME,
        AGENT_DEVICE_MANIFEST_TOOL_NAME,
        AGENT_CATALOG_DISCOVERY_TOOL_NAME,
        AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
        COMMAND_HISTORY_TOOL_NAME,
        RECIPE_DISCOVERY_TOOL_NAME,
        ...measurementToolNames,
    ]);
    if (input.transientOnsetRead !== undefined) {
        names.add(ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME);
    }
    if (input.transform !== undefined) {
        names.add(input.transform.toolName);
    }
    if (input.recipe !== undefined) {
        names.add(input.recipe.toolName);
    }
    if (input.brief !== undefined) {
        names.add(input.brief.toolName);
    }
    return names;
}

export function createApplicationOwnedToolLoopState(
    input: RunApplicationOwnedToolLoopInput
): ApplicationOwnedToolLoopState {
    const limits: ResolvedApplicationOwnedToolLoopLimits = {
        ...APPLICATION_OWNED_TOOL_LOOP_LIMITS,
        ...input.limits,
    };
    const measurementToolNames = measurementToolNamesFor(input);
    let musicalTracker: ReturnType<typeof createPassiveMusicalReadTracker> | null = null;
    if (input.musicalContentBinding !== undefined) {
        musicalTracker = createPassiveMusicalReadTracker(input.musicalContentBinding);
    }
    const compilationRevisions: Readonly<Record<RetainedCompilation['kind'], string | undefined>> = {
        transform: input.transform?.revision,
        recipe: input.recipe?.revision,
        preview: input.measurement?.revision,
        brief: input.brief?.revision,
    };
    return {
        input,
        limits,
        receipts: [],
        seenCallIds: new Set<string>(),
        retainedCompilations: new Map<string, RetainedCompilation>(),
        searchedIntents: [],
        history: [],
        safeReadToolNames: buildSafeReadToolNames(input, measurementToolNames),
        measurementToolNames,
        musicalTracker,
        compilationRevisions,
        totalCalls: 0,
        totalReceiptBytes: 0,
        receiptContext: null,
        transientOnsetsDiscovered: false,
        recipeExpansionCount: 0,
    };
}
