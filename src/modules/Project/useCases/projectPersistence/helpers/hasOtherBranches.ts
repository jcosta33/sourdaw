import { branchStore } from '#/modules/CrdtDocument/stores';

/**
 * Opening another project deletes the open project's other branches (#9040), so a join refuses
 * while it has any. The question #9040 adds to `saveProjectBeforeReplacement` replaces this.
 */
export function hasOtherBranches(): boolean {
    return (branchStore.value?.branches.length ?? 0) > 1;
}
