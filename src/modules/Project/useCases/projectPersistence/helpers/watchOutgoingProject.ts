import { countSettledTakes, isTransportIdle } from '#/modules/Transport/useCases';

import { projectStore } from '../../../stores/projectStore';

import { hasOtherBranches } from './hasOtherBranches';
import { type OutgoingProjectDisposition } from './replaceCrdtProjectWithTransportStopped';
import { retainedProjectTransition } from './retainedProjectTransition';

export function otherBranchesNotice(): string {
    const name = projectStore.value?.name ?? 'this project';
    return `Joining would delete the other branches of "${name}". Switch to Main, merge what you want to keep, then delete the other branches, or join from another project.`;
}

/**
 * Tell whether the open project is still what the join saved, up to the switch itself.
 * `takesAtSave` is the settled-take count read before that save.
 */
export function watchOutgoingProject(takesAtSave: number, outgoingProject: OutgoingProjectDisposition) {
    let edited = false;

    function hasLaterTake(): boolean {
        return countSettledTakes() !== takesAtSave;
    }

    function hasLaterEdit(): boolean {
        // A rolling transport refuses the switch by itself, and the take it records is counted.
        if (outgoingProject === 'discard' || !isTransportIdle()) {
            return false;
        }
        edited ||= projectStore.value?.dirty === true || retainedProjectTransition.hasPendingOutgoingEdit();
        return edited;
    }

    return {
        isUnchanged: (): boolean => !hasLaterTake() && !hasOtherBranches() && !hasLaterEdit(),
        /** Why the join must tell the user it stopped, or null when nothing here stopped it. */
        stopNotice: (): string | null => {
            if (hasLaterTake()) {
                return 'Joining stopped because a recording finished while the shared project was opening. Your project is still open.';
            }
            if (hasOtherBranches()) {
                return otherBranchesNotice();
            }
            if (edited) {
                return 'Joining stopped because your project changed while the shared project was opening. Your project is still open.';
            }
            return null;
        },
    };
}
