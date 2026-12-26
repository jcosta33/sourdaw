import { type CommandBatchDecline } from '../models/CommandBatchDecline';
import { type ProjectContext } from '../models/ProjectContext';

export type PerceptualGoalDeclineAdmission = { status: 'admitted' } | { status: 'refused'; reason: string };

const ADMITTED: PerceptualGoalDeclineAdmission = { status: 'admitted' };

/**
 * Admits provider declines without hand-rolled English prose parsing (ADR 0076).
 */
export function admitPerceptualGoalDecline(_input: {
    decline: CommandBatchDecline;
    prompt: string;
    context: ProjectContext;
    unresolvedExplicitReferences: readonly string[];
}): PerceptualGoalDeclineAdmission {
    return ADMITTED;
}
