import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { maskGlueClipPairConjunction } from './maskGlueClipPairConjunction';
import { maskMoveClipsListSeparators } from './maskMoveClipsListSeparators';
import { maskProjectReferences } from './maskProjectReferences';
import { maskQuotedLabels } from './maskQuotedLabels';
import { replaceWordedLevelFigures } from './replaceWordedLevelFigures';
import { restoreClipRenameIntentCarrier } from './restoreClipRenameIntentCarrier';
import { restoreGlueCommandIntents } from './restoreGlueCommandIntents';

type MaskActionPromptInput = {
    actionName: string;
    prompt: string;
    context: ProjectContext;
    /** Whether the action names a target, so the project's references are masked out of its reading. */
    masksProjectReferences: boolean;
};

function maskActionProjectReferences({
    actionName,
    prompt,
    context,
    masksProjectReferences,
}: MaskActionPromptInput): string {
    if (!masksProjectReferences) {
        return restoreCommandWords(actionName, prompt, prompt);
    }
    const projectMasked = maskProjectReferences(prompt, context, {
        includeQualifiedBusNames: actionName === 'setTrackGain',
    });
    return restoreCommandWords(actionName, prompt, projectMasked);
}

/** A rename or glue request's command word may sit inside a masked reference; it is put back. */
function restoreCommandWords(actionName: string, prompt: string, projectMasked: string): string {
    if (actionName === 'renameClip') {
        return restoreClipRenameIntentCarrier(prompt, projectMasked);
    }
    if (actionName === 'glueClips') {
        return restoreGlueCommandIntents(prompt, projectMasked);
    }
    return projectMasked;
}

function hasLevelValueRule(actionName: string): boolean {
    const rules = getExecutableAppActionGroundingRules(actionName);
    return rules?.valueRules.some((rule) => rule.kind === 'number-if-present' && rule.levelForm !== undefined) ?? false;
}

/**
 * The request as one action reads it: project references and quoted labels masked, with the command
 * words a rename or glue request carries inside a masked reference put back, and plain worded level
 * figures normalized to digits (length-preserving) for level actions.
 */
export function maskActionPrompt(input: MaskActionPromptInput): string {
    const maskedPrompt = maskQuotedLabels(maskActionProjectReferences(input));
    if (input.actionName === 'glueClips') {
        return maskGlueClipPairConjunction(maskedPrompt);
    }
    if (input.actionName === 'moveClips') {
        return maskMoveClipsListSeparators(maskedPrompt);
    }
    return hasLevelValueRule(input.actionName) ? replaceWordedLevelFigures(maskedPrompt) : maskedPrompt;
}
