import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { AiProposalInvalidatedError } from '../errors/AiProposalInvalidatedError';
import { getCreativeSelectionSnapshot } from '../models/CreativeInterpretation';
import { buildPresetContext } from '../transformers/promptParser/parsing';

import { getProjectContext } from './getProjectContext';
import { parsePromptToActions } from './parsePromptToActions';
import { type PlannedPromptActions } from './planPromptActions';
import { settledProjectContentMatches } from './settledProjectContentMatches';

type PlanSelectedPresetRequestInput = {
    prompt: string;
    preset: NonNullable<Parameters<typeof parsePromptToActions>[0]['preset']>;
    signal?: AbortSignal;
};

export async function planSelectedPresetRequest(
    input: PlanSelectedPresetRequestInput,
    projectRevision: string
): Promise<PlannedPromptActions> {
    const projectRoot = captureProjectRootIdentity();
    const context = getProjectContext();
    const selection = canonicalJson(getCreativeSelectionSnapshot(context));
    const presetContext = canonicalJson(buildPresetContext(context));
    if (!settledProjectContentMatches(projectRevision)) {
        throw new AiProposalInvalidatedError();
    }
    const result = await parsePromptToActions({
        prompt: input.prompt,
        context,
        projectRevision,
        preset: input.preset,
        signal: input.signal,
        providerPlanning: 'disabled',
    });
    if (!input.signal?.aborted) {
        const currentContext = getProjectContext();
        if (
            captureProjectRootIdentity() !== projectRoot ||
            !settledProjectContentMatches(projectRevision) ||
            canonicalJson(getCreativeSelectionSnapshot(currentContext)) !== selection ||
            canonicalJson(buildPresetContext(currentContext)) !== presetContext
        ) {
            throw new AiProposalInvalidatedError();
        }
    }
    return { context, result, projectRevision };
}
