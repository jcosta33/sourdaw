import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { type FeedAuthority } from './nativeGlutenRecoveryState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function authorityIsCurrent(authority: FeedAuthority): boolean {
    return (
        authority.backend === nativeLiveGraphSession.backend &&
        authority.sessionEpoch === nativeLiveGraphSession.rearmEpoch &&
        authority.root === captureProjectRootIdentity()
    );
}
