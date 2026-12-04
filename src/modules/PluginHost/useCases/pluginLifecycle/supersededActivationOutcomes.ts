import { type ExternalPluginActivationResult } from './externalPluginActivationTasks';

export const SUPERSEDED_RESTORE: ExternalPluginActivationResult = {
    status: 'failed',
    stage: 'restore',
    reason: 'External plugin activation was superseded by a runtime teardown',
};

export const SUPERSEDED_LOAD: ExternalPluginActivationResult = {
    status: 'failed',
    stage: 'attach',
    reason: 'External plugin activation was superseded by a runtime teardown',
};

export function isSupersededActivation(outcome: ExternalPluginActivationResult): boolean {
    return outcome === SUPERSEDED_RESTORE || outcome === SUPERSEDED_LOAD;
}
