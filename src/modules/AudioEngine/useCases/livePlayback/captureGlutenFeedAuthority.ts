import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import { type FeedAuthority } from './nativeGlutenRecoveryState';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function captureGlutenFeedAuthority(): FeedAuthority {
    return {
        backend: nativeLiveGraphSession.backend,
        sessionEpoch: nativeLiveGraphSession.rearmEpoch,
        root: captureProjectRootIdentity(),
    };
}
