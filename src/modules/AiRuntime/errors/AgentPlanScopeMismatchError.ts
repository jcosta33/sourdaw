/** The plan's stated scope did not match its commands, so nothing was changed. */
export class AgentPlanScopeMismatchError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'AgentPlanScopeMismatchError';
    }
}
