import {
    LOCAL_CONTEXT_WINDOW_EXCEEDED_FAILURE_CODE,
    LOCAL_PLANNER_REQUIRED_FAILURE_CODE,
    LOCAL_PLANNING_REPLY_RESERVE_TOKENS,
} from '../../../models/LocalPlanningBudget';
import { type MachineMemoryReading } from '../../../models/MachineMemoryReading';
import { WEBLLM_CONTEXT_WINDOW_TOKENS, WEBLLM_MODELS, WEBLLM_PLANNING_MODEL_IDS } from '../../../models/ModelInfo';
import { type ToolSchema } from '../../../models/ToolDefinitions';
import { getWebLlmContextWindowSize } from '../../../repositories/webLlm/getWebLlmContextWindowSize';
import { initWebLlmEngine } from '../../../repositories/webLlm/initWebLlmEngine';
import { isWebLlmLoaded } from '../../../repositories/webLlm/isWebLlmLoaded';
import { generateWebLlmToolCalls } from '../../../repositories/webLlm/toolCalling';
import { type AnsweringTurn, answeringStatus } from '../../../stores/answeringStatus';
import { machineMemoryStore } from '../../../stores/machineMemoryStore';
import { budgetLocalPlanningRequest } from '../../../transformers/budgetLocalPlanningRequest';
import {
    describeLocalContextWindowShortfall,
    describeLocalPlannerRequired,
    describeNoLocalModelOffered,
    type LocalContextWindowShortfall,
    readEngineContextWindowShortfall,
} from '../../../transformers/localContextWindowRefusal';
import { offeredLocalModels } from '../../../transformers/offeredLocalModels';
import { serializeWebLlmToolPlanningPrompt } from '../../../transformers/serializeWebLlmToolPlanningPrompt';
import { resolveLocalModelToAutoLoad } from '../../aiRuntimeQueries/resolveLocalModelToAutoLoad';
import { readAnsweringStatus } from '../readAnsweringStatus';

import { type WaitForInference } from './toolPlanningTypes';

type LocalToolPlanningAttempt =
    { status: 'generated'; outcome: unknown } | { status: 'refused'; code: string; reason: string };

/** A missing reading is an unread one, as in the picker. */
function readMachineMemoryOrUnread(): MachineMemoryReading {
    return machineMemoryStore.value ?? { state: 'unread' };
}

/** The local models the picker offers this machine, filtered to planners unless answering in Explain. */
function readOfferedLocalModelsForRole(readonlyAnswer: boolean): typeof WEBLLM_MODELS {
    const offered = offeredLocalModels(WEBLLM_MODELS, readMachineMemoryOrUnread());
    if (readonlyAnswer) {
        return offered;
    }
    return offered.filter((model) => WEBLLM_PLANNING_MODEL_IDS.has(model.id));
}

/** The display name of a local model whose larger window would hold a refused request, if one exists. */
function findLocalModelHolding(shortfall: LocalContextWindowShortfall, readonlyAnswer: boolean): string | undefined {
    return readOfferedLocalModelsForRole(readonlyAnswer).find((model) => {
        const windowTokens = WEBLLM_CONTEXT_WINDOW_TOKENS[model.id] ?? 0;
        return windowTokens > shortfall.windowTokens && windowTokens >= shortfall.neededTokens;
    })?.displayName;
}

function refusedLocalPlanningAttempt(code: string, reason: string): LocalToolPlanningAttempt {
    return { status: 'refused', code, reason };
}

function exceededLocalPlanningAttempt(
    shortfall: LocalContextWindowShortfall,
    readonlyAnswer: boolean
): LocalToolPlanningAttempt {
    return refusedLocalPlanningAttempt(
        LOCAL_CONTEXT_WINDOW_EXCEEDED_FAILURE_CODE,
        describeLocalContextWindowShortfall(shortfall, findLocalModelHolding(shortfall, readonlyAnswer))
    );
}

/**
 * Plans only on a planning-capable local model (or any offered local model for a read-only Explain
 * answer), and then only when the whole request fits its window: the serialized system prompt, the
 * user message and the template, plus a reserve for the reply. The engine is never called over
 * budget, and an overflow its own tokenizer finds is the same refusal.
 */
export async function generateLocalToolPlanningOutcome(input: {
    systemPrompt: string;
    userMessage: string;
    tools: readonly ToolSchema[];
    configuredMaxOutputTokens: number;
    answeringTurn: AnsweringTurn;
    signal?: AbortSignal;
    waitForInference: WaitForInference;
    readonlyAnswer?: boolean;
}): Promise<LocalToolPlanningAttempt> {
    const readonlyAnswer = input.readonlyAnswer === true;
    const modelId = resolveLocalModelToAutoLoad();
    if (modelId === null) {
        return refusedLocalPlanningAttempt(LOCAL_PLANNER_REQUIRED_FAILURE_CODE, describeNoLocalModelOffered());
    }
    if (!readonlyAnswer && !WEBLLM_PLANNING_MODEL_IDS.has(modelId)) {
        return refusedLocalPlanningAttempt(
            LOCAL_PLANNER_REQUIRED_FAILURE_CODE,
            describeLocalPlannerRequired(
                modelId,
                readOfferedLocalModelsForRole(false).map((model) => model.displayName)
            )
        );
    }
    const windowTokens = getWebLlmContextWindowSize(modelId);
    const budget = budgetLocalPlanningRequest({
        systemPrompt: serializeWebLlmToolPlanningPrompt(input.systemPrompt, input.tools),
        userMessage: input.userMessage,
        windowTokens,
        configuredMaxOutputTokens: input.configuredMaxOutputTokens,
    });
    if (budget.status === 'exceeded') {
        return exceededLocalPlanningAttempt(budget, readonlyAnswer);
    }
    if (!isWebLlmLoaded()) {
        await input.waitForInference(initWebLlmEngine(modelId, { signal: input.signal }), input.signal);
        // Loading publishes its progress and then `ready`; the local model now answers the turn.
        answeringStatus.publish(input.answeringTurn, readAnsweringStatus('webllm'));
    }
    const generatedInference = Promise.resolve<unknown>(
        Reflect.apply(generateWebLlmToolCalls, undefined, [
            input.systemPrompt,
            input.userMessage,
            input.tools,
            budget.maxOutputTokens,
            input.signal,
            budget.promptTokens,
        ])
    );
    try {
        return { status: 'generated', outcome: await input.waitForInference(generatedInference, input.signal) };
    } catch (error) {
        const shortfall = readEngineContextWindowShortfall(error, {
            neededTokens: budget.promptTokens + LOCAL_PLANNING_REPLY_RESERVE_TOKENS,
            windowTokens,
        });
        if (shortfall === null) {
            throw error;
        }
        return exceededLocalPlanningAttempt(shortfall, readonlyAnswer);
    }
}
