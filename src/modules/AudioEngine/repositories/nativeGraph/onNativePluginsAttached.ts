import { logger } from '#/infra/logger/appLogger';
import { desktopListen, isDesktopRuntime } from '#/utils/desktopBridge';

import { type AudioGraphAttachedPlugin } from '../../models/AudioGraphBackend';

/** The `plugins-attached` wire payload, snake_case like the other plugin events. */
type PluginsAttachedPayload = Readonly<{ instance_ids: readonly string[] }>;

/**
 * One re-attach takes at most the session's hosted-plugin ceiling, the engine's
 * `HOSTED_PLUGIN_RESERVE` (`crates/daw-engine/src/scheduler/effects/table.rs`), so a payload
 * naming more is not one the native host sent.
 */
const MAX_ATTACHED_INSTANCES = 128;

/** Instance ids are app-minted identifiers far shorter than this; a longer one is malformed, and native refuses to load one. */
const MAX_INSTANCE_ID_LENGTH = 256;

function isInstanceId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_INSTANCE_ID_LENGTH;
}

function readInstanceIds(value: unknown): readonly unknown[] | undefined {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const instanceIds: unknown = (value as Partial<PluginsAttachedPayload>).instance_ids;
    if (!Array.isArray(instanceIds) || instanceIds.length > MAX_ATTACHED_INSTANCES) {
        return undefined;
    }
    const entries: readonly unknown[] = instanceIds;
    return entries;
}

/**
 * The valid ids of a well-formed list, in order, first occurrence winning. One
 * malformed id costs only its own slot: its siblings left the native dormant
 * map when the host attached them, so no later report would name them.
 */
function validInstanceIds(instanceIds: readonly unknown[]): readonly string[] {
    const valid = new Set<string>();
    for (const instanceId of instanceIds) {
        if (isInstanceId(instanceId)) {
            valid.add(instanceId);
        }
    }
    return [...valid];
}

/**
 * Subscribe to `plugins-attached`, pushed by the native host when it hands the
 * engine plugin instances that no graph batch reported (#7368).
 *
 * A batch's attach can be refused for a moment — an editor close or a call
 * still inside the instance, or an unload of everything — and the native host
 * attaches the instance once that hold is released, with no batch to carry the
 * report. This event is that report. Browser dev mode has no native host, so it
 * subscribes to nothing and the unlisten is a no-op.
 */
export async function onNativePluginsAttached(
    handler: (attached: readonly AudioGraphAttachedPlugin[]) => void
): Promise<() => void> {
    if (!isDesktopRuntime()) {
        return () => {};
    }
    return desktopListen('plugins-attached', (envelope: unknown) => {
        const { payload } = envelope as { payload?: unknown };
        const instanceIds = readInstanceIds(payload);
        if (!instanceIds) {
            return;
        }
        const valid = validInstanceIds(instanceIds);
        const skipped = instanceIds.length - valid.length;
        if (skipped > 0) {
            logger.warn(`plugins-attached named ${skipped} malformed or repeated instance ids; they were skipped`);
        }
        if (valid.length === 0) {
            return;
        }
        handler(valid.map((instanceId) => ({ instanceId })));
    });
}
