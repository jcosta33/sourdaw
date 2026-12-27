import { getCanonicalTrackRoleOptions } from '#/modules/Project/useCases';

import { RECIPE_DISCOVERY_TOOL_NAME } from '../models/AgentToolCatalogNames';
import {
    ANSWER_RESPOND_MAX_RECEIPT_IDS,
    type AnswerRespondArguments,
    type AnswerRespondSuggestionInput,
    type PlanningAnswer,
} from '../models/AnswerRespond';
import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { type AnswerEvidenceEntry, type AnswerSuggestion } from '../models/PlanningOutcome';
import { type ProjectContext, type ProjectContextTrack } from '../models/ProjectContext';

import { CANONICAL_ROLE_TO_RECIPE_ROLE } from './canonicalRoleFamilies';
import { type RecipeDiscoveryReceiptData } from './discoverMixRecipes';
import { getProjectContext } from './getProjectContext';

type ResolvedAnswer = { status: 'accepted'; answer: PlanningAnswer } | { status: 'rejected'; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecipeDiscoveryReceiptData(value: unknown): value is RecipeDiscoveryReceiptData {
    return (
        isRecord(value) &&
        value.schema === 'sourdaw.recipe-discovery' &&
        value.schemaVersion === 1 &&
        Array.isArray(value.candidates) &&
        isRecord(value.role)
    );
}

function servesTrackRole(
    role: RecipeDiscoveryReceiptData['role'],
    track: ProjectContextTrack
): role is RecipeDiscoveryReceiptData['role'] & { source: AnswerSuggestion['roleSource'] } {
    if (role.source !== 'argument') {
        return role.source === 'target';
    }
    const canonicalRole = getCanonicalTrackRoleOptions().find((option) => option === track.canonicalRole?.role);
    const ownRole = canonicalRole === undefined ? null : CANONICAL_ROLE_TO_RECIPE_ROLE[canonicalRole];
    return ownRole === null || ownRole === role.recipeRole;
}

function resolveSuggestion(
    suggestion: AnswerRespondSuggestionInput,
    receipts: readonly ApplicationToolReceipt[],
    projectContext?: ProjectContext
): { status: 'accepted'; suggestion: AnswerSuggestion } | { status: 'rejected'; reason: string } {
    const receipt = receipts.find(
        (entry) =>
            entry.callId === suggestion.callId &&
            entry.toolName === RECIPE_DISCOVERY_TOOL_NAME &&
            entry.status === 'success'
    );
    if (receipt === undefined || !isRecipeDiscoveryReceiptData(receipt.data)) {
        return {
            status: 'rejected',
            reason: 'Provider answer suggestion must reference a successful recipe.discover receipt from this run.',
        };
    }

    const discovery = receipt.data;
    const candidate = discovery.candidates.find((entry) => entry.id === suggestion.recipeId);
    if (candidate === undefined) {
        return {
            status: 'rejected',
            reason: 'Provider answer suggestion referenced a recipeId not present in the recipe.discover receipt.',
        };
    }

    if (discovery.target?.id !== suggestion.targetId) {
        return {
            status: 'rejected',
            reason: 'Provider answer suggestion targetId must match the recipe.discover receipt target.',
        };
    }

    const track = (projectContext ?? getProjectContext()).tracks.find(
        (entry) => entry.id === suggestion.targetId && (entry.kind === 'audio' || entry.kind === 'midi')
    );
    const { role } = discovery;
    if (
        track === undefined ||
        role.recipeRole === null ||
        !servesTrackRole(role, track) ||
        !candidate.roles.includes(role.recipeRole)
    ) {
        return {
            status: 'rejected',
            reason: 'Provider answer suggestion target does not support the discovered recipe role.',
        };
    }

    return {
        status: 'accepted',
        suggestion: {
            recipeId: candidate.id,
            recipeTitle: candidate.title,
            targetId: track.id,
            targetName: track.name,
            recipeRole: role.recipeRole,
            roleSource: role.source,
        },
    };
}

function toEvidenceEntry(receipt: ApplicationToolReceipt): AnswerEvidenceEntry {
    return { callId: receipt.callId, toolName: receipt.toolName, summary: receipt.summary };
}

/**
 * Resolves a parsed `answer.respond` call against this run's receipts.
 * Validates cited `receiptIds` against successful receipts, auto-attaches successful receipts
 * when `receiptIds` is omitted, and deterministically validates any recipe `suggestion`.
 */
export function resolveAnswerRespond(
    parsed: AnswerRespondArguments,
    receipts: readonly ApplicationToolReceipt[],
    projectContext?: ProjectContext
): ResolvedAnswer {
    let evidence: AnswerEvidenceEntry[];
    if (parsed.receiptIds !== undefined) {
        const successfulById = new Map(
            receipts.filter((receipt) => receipt.status === 'success').map((receipt) => [receipt.callId, receipt])
        );
        evidence = [];
        for (const receiptId of parsed.receiptIds) {
            const matched = successfulById.get(receiptId);
            if (matched === undefined) {
                return {
                    status: 'rejected',
                    reason: `Provider answer cited an unknown or failed receipt id "${receiptId}".`,
                };
            }
            evidence.push(toEvidenceEntry(matched));
        }
    } else {
        evidence = receipts
            .filter((receipt) => receipt.status === 'success')
            .slice(0, ANSWER_RESPOND_MAX_RECEIPT_IDS)
            .map(toEvidenceEntry);
    }

    if (parsed.suggestion === undefined) {
        return { status: 'accepted', answer: { text: parsed.answer, evidence } };
    }

    const resolvedSuggestion = resolveSuggestion(parsed.suggestion, receipts, projectContext);
    if (resolvedSuggestion.status === 'rejected') {
        return resolvedSuggestion;
    }
    return {
        status: 'accepted',
        answer: { text: parsed.answer, evidence, suggestion: resolvedSuggestion.suggestion },
    };
}
