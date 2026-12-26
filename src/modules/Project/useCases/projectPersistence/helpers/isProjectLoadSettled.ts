import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';

/** A failed load can leave the prior project name in the store after its session is gone.
 * Treating it as open could overwrite the recovery copy when the user leaves. */
export function isProjectLoadSettled(): boolean {
    return projectStore.value?.loading === false && projectLoadFailureStore.value === null;
}
