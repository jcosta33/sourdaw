import { bytesToBase64 } from '#/utils/base64';

import { getPluginState } from '../../repositories/pluginBridge/getPluginState';

import { acceptedExternalPluginStates } from './acceptedExternalPluginStates';
import { externalPluginActivationTasks } from './externalPluginActivationTasks';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import { loadedExternalInstancePortableIds, loadedExternalInstances } from './loadedExternalInstances';
import { preservationReason } from './preservationReason';
import { serializePluginLifecycle } from './serializePluginLifecycle';

/**
 * Read host state together with the exact native-instance generation that produced it.
 * `unreadable` is a loaded, settled instance whose read failed: it may hold edits the
 * stored chunk lacks, so a caller must not treat its stored chunk as current.
 */
export function readExternalPluginStateForCapture(instanceId: string): Promise<
    | Readonly<{
          status: 'captured';
          stateChunk: string;
          /** The accepted baseline chunk for this native generation, when known. */
          acceptedStateChunk?: string;
          /** The portable id of the plugin that produced the state, when its scanned row was known at load. */
          portableId?: string;
          authorityToken: object;
          isCurrent: () => boolean;
      }>
    | Readonly<{
          status: 'preserve';
          reason: 'restore-pending' | 'restore-failed' | 'not-loaded' | 'empty';
      }>
    | Readonly<{ status: 'unreadable'; authorityToken: object }>
    | Readonly<{ status: 'stale'; authorityToken: object }>
> {
    return serializePluginLifecycle(instanceId, async () => {
        const beforeRead = preservationReason(instanceId);
        if (beforeRead) {
            return { status: 'preserve' as const, reason: beforeRead };
        }

        const authorityToken = externalPluginStateCaptureAuthority.current(instanceId);
        let bytes: Uint8Array;
        try {
            bytes = await getPluginState(instanceId);
        } catch {
            if (externalPluginRestoreFailures.has(instanceId)) {
                return { status: 'preserve' as const, reason: 'restore-failed' as const };
            }
            if (externalPluginActivationTasks.has(instanceId)) {
                return { status: 'preserve' as const, reason: 'restore-pending' as const };
            }
            return { status: 'unreadable' as const, authorityToken };
        }

        const afterRead = preservationReason(instanceId);
        if (afterRead === 'restore-failed' || afterRead === 'restore-pending') {
            return { status: 'preserve' as const, reason: afterRead };
        }
        if (afterRead === 'not-loaded' || !externalPluginStateCaptureAuthority.isCurrent(instanceId, authorityToken)) {
            return {
                status: 'stale' as const,
                authorityToken: externalPluginStateCaptureAuthority.current(instanceId),
            };
        }
        if (bytes.length === 0) {
            return { status: 'preserve' as const, reason: 'empty' as const };
        }

        const accepted = acceptedExternalPluginStates.get(instanceId);
        const capturedResult: {
            status: 'captured';
            stateChunk: string;
            acceptedStateChunk?: string;
            portableId?: string;
            authorityToken: object;
            isCurrent: () => boolean;
        } = {
            status: 'captured' as const,
            stateChunk: bytesToBase64(bytes),
            portableId: loadedExternalInstancePortableIds.get(instanceId),
            authorityToken,
            isCurrent: () =>
                loadedExternalInstances.has(instanceId) &&
                !externalPluginActivationTasks.has(instanceId) &&
                !externalPluginRestoreFailures.has(instanceId) &&
                externalPluginStateCaptureAuthority.isCurrent(instanceId, authorityToken),
        };
        if (accepted?.authorityToken === authorityToken) {
            capturedResult.acceptedStateChunk = accepted.stateChunk;
        }
        return capturedResult;
    });
}
