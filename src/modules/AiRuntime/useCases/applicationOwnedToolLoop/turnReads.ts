import { ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME } from '../../models/AgentToolCatalogNames';
import { type RetainedCompilation } from '../../models/RetainedCompilation';
import { failureReceipt } from '../../services/applicationToolReceiptBudget';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { executeSafeRead } from '../executeApplicationReadTools';

import { type ExecutedRead, type IdentifiedToolCall, type RunApplicationOwnedToolLoopInput } from './contracts';

export type SingleTurnReadContext = {
    input: RunApplicationOwnedToolLoopInput;
    turn: number;
    firstMeasurementIndex: number;
    measurementToolNames: readonly string[];
    retainedCompilations: readonly RetainedCompilation[];
    nextRecipeOrdinal: () => number;
};

type ReadFailure = { safeMessage: string; retryable: boolean };

function failedRead(callId: string, call: ToolCallResult, turn: number, failure: ReadFailure): ExecutedRead {
    return {
        commands: null,
        receipt: failureReceipt({
            callId,
            toolName: call.name,
            turn,
            code: 'tool-execution-failed',
            safeMessage: failure.safeMessage,
            retryable: failure.retryable,
        }),
    };
}

async function executeTransientOnsetRead(
    identified: IdentifiedToolCall,
    transientOnsetRead: NonNullable<RunApplicationOwnedToolLoopInput['transientOnsetRead']>,
    turn: number
): Promise<ExecutedRead> {
    const { call, callId } = identified;
    try {
        const receipt = await transientOnsetRead.execute({ call, callId, turn });
        return { commands: null, receipt };
    } catch {
        return failedRead(callId, call, turn, {
            safeMessage: 'Transient source read failed inside the application authority.',
            retryable: true,
        });
    }
}

function executeTransformRead(
    identified: IdentifiedToolCall,
    transform: NonNullable<RunApplicationOwnedToolLoopInput['transform']>,
    context: SingleTurnReadContext
): ExecutedRead {
    const { call, callId } = identified;
    try {
        return transform.execute(call, {
            callId,
            turn: context.turn,
            loopId: context.input.loopId,
            signal: context.input.signal,
        });
    } catch {
        return failedRead(callId, call, context.turn, {
            safeMessage: 'Transform compilation failed inside the application authority.',
            retryable: false,
        });
    }
}

function executeRecipeRead(
    identified: IdentifiedToolCall,
    recipe: NonNullable<RunApplicationOwnedToolLoopInput['recipe']>,
    context: SingleTurnReadContext
): ExecutedRead {
    const { call, callId } = identified;
    try {
        return recipe.execute(call, { callId, turn: context.turn, ordinal: context.nextRecipeOrdinal() });
    } catch {
        return failedRead(callId, call, context.turn, {
            safeMessage: 'Recipe expansion failed inside the application authority.',
            retryable: false,
        });
    }
}

function executeBriefRead(
    identified: IdentifiedToolCall,
    brief: NonNullable<RunApplicationOwnedToolLoopInput['brief']>,
    context: SingleTurnReadContext
): ExecutedRead {
    const { call, callId } = identified;
    try {
        return brief.execute(call, { callId, turn: context.turn });
    } catch {
        return failedRead(callId, call, context.turn, {
            safeMessage: 'Brief compilation failed inside the application authority.',
            retryable: false,
        });
    }
}

function executeOwnedRead(
    identified: IdentifiedToolCall,
    context: SingleTurnReadContext
): ExecutedRead | Promise<ExecutedRead> | undefined {
    const { call } = identified;
    const { input } = context;
    if (input.transientOnsetRead !== undefined && call.name === ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME) {
        return executeTransientOnsetRead(identified, input.transientOnsetRead, context.turn);
    }
    if (input.transform !== undefined && call.name === input.transform.toolName) {
        return executeTransformRead(identified, input.transform, context);
    }
    if (input.recipe !== undefined && call.name === input.recipe.toolName) {
        return executeRecipeRead(identified, input.recipe, context);
    }
    if (input.brief !== undefined && call.name === input.brief.toolName) {
        return executeBriefRead(identified, input.brief, context);
    }
    return undefined;
}

async function executeMeasurement(
    measurement: NonNullable<RunApplicationOwnedToolLoopInput['measurement']>,
    call: ToolCallResult,
    context: {
        callId: string;
        turn: number;
        loopId: string;
        signal?: AbortSignal;
        retainedCompilations: readonly RetainedCompilation[];
    }
): Promise<ExecutedRead> {
    try {
        return await measurement.execute(call, context);
    } catch {
        return {
            commands: null,
            receipt: failureReceipt({
                callId: context.callId,
                toolName: call.name,
                turn: context.turn,
                code: 'tool-execution-failed',
                safeMessage: 'Measurement failed inside the application authority.',
                retryable: true,
            }),
        };
    }
}

export async function executeSingleTurnRead(
    identified: IdentifiedToolCall,
    index: number,
    context: SingleTurnReadContext
): Promise<ExecutedRead> {
    const ownedRead = executeOwnedRead(identified, context);
    if (ownedRead !== undefined) {
        return ownedRead;
    }
    const { call, callId } = identified;
    const measurement = context.input.measurement;
    if (measurement === undefined || !context.measurementToolNames.includes(call.name)) {
        return {
            receipt: executeSafeRead(call, callId, context.turn, context.input.musicalContentBinding),
            commands: null,
        };
    }
    if (index !== context.firstMeasurementIndex) {
        return {
            commands: null,
            receipt: failureReceipt({
                callId,
                toolName: call.name,
                turn: context.turn,
                code: 'measure-per-turn-limit',
                safeMessage: 'Only one measurement runs per turn; request it again in a later turn.',
                retryable: true,
            }),
        };
    }
    return executeMeasurement(measurement, call, {
        callId,
        turn: context.turn,
        loopId: context.input.loopId,
        signal: context.input.signal,
        retainedCompilations: context.retainedCompilations,
    });
}
