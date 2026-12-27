import { branchStateAuthority } from '../../repositories/branchStateAuthority';

import { findDisagreeingList } from './findDisagreeingList';

/**
 * A disagreement worth waiting out under the transition lock. While another
 * instance's session or a pending reset holds the list, or the list cannot be
 * read, this tab's switches are refused and its load names the owner in memory
 * without storing it, so it does not wait, although a session's owner can
 * still switch.
 */
export function isRootOwnerDisputed(rootLineage: string): boolean {
    return findDisagreeingList(rootLineage) !== null && !branchStateAuthority.isListOwnedElsewhere();
}
