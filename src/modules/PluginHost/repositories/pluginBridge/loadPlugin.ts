import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { logger } from '#/infra/logger/appLogger';
import { base64ToBytes } from '#/utils/base64';
import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { type PluginInstance } from './types';
import { withoutInvokePrefix } from './withoutInvokePrefix';

type ReloadIdentity = {
    projectId: string;
    deviceId: string;
    stateChunk?: string;
};

function savedStateDigest(stateChunk: string | undefined): string | undefined {
    if (!stateChunk) {
        return undefined;
    }
    try {
        return bytesToHex(sha256(base64ToBytes(stateChunk)));
    } catch {
        // An invalid chunk still goes through the normal restore failure path.
        logger.warn('Hosted plugin recovery could not read the saved state digest.');
        return undefined;
    }
}

/**
 * Instantiate a native plugin instance.
 *
 * The native engine activates it at its own negotiated rate and converts its
 * latency against that — never a rate this call supplies. Sends no rate.
 */
export async function loadPlugin(
    pluginId: string,
    instanceId: string,
    identity?: ReloadIdentity
): Promise<PluginInstance> {
    if (!isDesktopRuntime()) {
        return {
            disposition: 'loaded',
            instance_id: instanceId,
            plugin_id: pluginId,
            name: 'Unavailable',
            parameters: [],
            is_active: false,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: null,
        };
    }
    const reload = identity && {
        projectId: identity.projectId,
        deviceId: identity.deviceId,
        savedStateSha256: savedStateDigest(identity.stateChunk),
    };
    try {
        return (await desktopInvoke(
            'load_plugin',
            reload ? { pluginId, instanceId, reload } : { pluginId, instanceId }
        )) as PluginInstance;
    } catch (error) {
        throw withoutInvokePrefix(error);
    }
}
