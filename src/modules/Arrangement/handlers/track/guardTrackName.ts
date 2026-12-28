import { getObjectId } from '@automerge/automerge';

import { runOutsideAutomergeStoragePublisherScope } from '#/infra/store/storage/createAutomergeStorage';
import { captureProjectIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { projectTransitionEpoch } from '#/modules/Project/stores';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';

function readTrack(
    document: Readonly<Record<string, unknown>>,
    trackId: string
): Record<string, unknown> | null | undefined {
    if (!isRecord(document.tracks) || !Array.isArray(document.tracks.tracks)) {
        return undefined;
    }
    const matches = document.tracks.tracks.filter((track: unknown) => isRecord(track) && track.id === trackId);
    if (matches.length === 0) {
        return null;
    }
    if (matches.length !== 1 || !isRecord(matches[0]) || typeof matches[0].name !== 'string') {
        return undefined;
    }
    return matches[0];
}

function readGuardedTrackName(trackId: string, document: Readonly<Record<string, unknown>>) {
    const rawTrack = readTrack(document, trackId);
    const rawName = rawTrack?.name ?? null;
    const projectedName = getTrackStoreState()?.tracks.find((track) => track.id === trackId)?.name ?? null;
    if (rawTrack === undefined || rawName !== projectedName) {
        return null;
    }
    const identity = rawTrack ? getObjectId(rawTrack) : null;
    if (rawTrack && typeof identity !== 'string') {
        return null;
    }
    return { rawName, identity };
}

export function captureTrackNameGuard(trackId: string): HandlerCommitValidation | null {
    return runOutsideAutomergeStoragePublisherScope(() => {
        const editAuthority = projectTransitionEpoch.captureEditAuthority({ allowIdle: true });
        if (!editAuthority.isCurrent()) {
            return null;
        }
        const document = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
        if (!document) {
            return null;
        }
        const subject = readGuardedTrackName(trackId, document);
        if (!subject) {
            return null;
        }
        const identityAtAdmission = captureProjectIdentity();
        const reason = 'Track name changed before publication';
        const matches = (candidate: Readonly<Record<string, unknown>>) => {
            const track = readTrack(candidate, trackId);
            return (
                editAuthority.isCurrent() &&
                captureProjectIdentity() === identityAtAdmission &&
                track !== undefined &&
                (track?.name ?? null) === subject.rawName &&
                (track ? getObjectId(track) : null) === subject.identity
            );
        };
        return {
            documentId: DOC_PREFIX_ROOT,
            beforeCommit: () =>
                runOutsideAutomergeStoragePublisherScope(() => {
                    const current = getCrdtDoc<Readonly<Record<string, unknown>>>(DOC_PREFIX_ROOT);
                    return current && matches(current) ? null : reason;
                }),
            beforeMutation: (candidate) => (matches(candidate) ? null : reason),
            // Later actions in the same batch may rename or remove this track.
            validateDocument: () => null,
            release: () => {},
        };
    });
}
