import {
    captureDurableDocumentWitness,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { countSettledTakes, isTransportIdle } from '#/modules/Transport/useCases';

import { projectStore } from '../../../stores/projectStore';

import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

import { retainedProjectTransition } from './retainedProjectTransition';

/** Flush local store writes before comparing the content-addressed document heads. */
function captureSettledProjectContent(): string {
    settlePendingProjectWritesAndCaptureRevision();
    return captureDurableDocumentWitness();
}

/**
 * Tell whether the open project is still what the join left after its pre-save,
 * up to the switch itself.
 * `takesAtSave` is the settled-take count read before that save.
 */
export function watchOutgoingProject(takesAtSave: number) {
    let edited = false;

    // Don't Save leaves the project dirty already, so compare against the state
    // at the watch: only a change after this point is a later edit. Settling
    // pending store writes makes an edit still waiting for its frame part of
    // that baseline, and the content-addressed heads ignore a transient store
    // flush that changes no project content.
    const contentAtWatch = captureSettledProjectContent();
    const dirtyAtWatch = projectStore.value?.dirty === true;
    const pendingOutgoingEditAtWatch = retainedProjectTransition.hasPendingOutgoingEdit();
    // A hosted plugin changes its own state outside the project document until the next save.
    const pluginEditsAtWatch = pluginStateEditCount.read();

    function hasLaterTake(): boolean {
        return countSettledTakes() !== takesAtSave;
    }

    function hasLaterEdit(): boolean {
        // A rolling transport refuses the switch by itself, and the take it records is counted.
        if (!isTransportIdle()) {
            return false;
        }
        edited ||=
            (projectStore.value?.dirty === true && !dirtyAtWatch) ||
            (retainedProjectTransition.hasPendingOutgoingEdit() && !pendingOutgoingEditAtWatch) ||
            pluginStateEditCount.read() !== pluginEditsAtWatch ||
            captureSettledProjectContent() !== contentAtWatch;
        return edited;
    }

    return {
        isUnchanged: (): boolean => !hasLaterTake() && !hasLaterEdit(),
        /** Why the join must tell the user it stopped, or null when nothing here stopped it. */
        stopNotice: (): string | null => {
            if (hasLaterTake()) {
                return 'Joining stopped because a recording finished while the shared project was opening. Your project is still open.';
            }
            if (edited) {
                return 'Joining stopped because your project changed while the shared project was opening. Your project is still open.';
            }
            return null;
        },
    };
}
