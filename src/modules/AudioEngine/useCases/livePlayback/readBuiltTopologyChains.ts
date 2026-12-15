import { type AudioGraphCommand, type AudioGraphStripReport } from '../../models/AudioGraphBackend';

/**
 * The chains the batch as built will create, as strip reports shaped for the
 * chain record (#4785).
 *
 * `applyTopologyBatch` records the engine's reports only once the apply has
 * landed, and a stop cleared the record before it, so the whole start window
 * read as strips with no chains and `isDeviceCarriedByNativeSession` answered
 * false to the write doors — an edit made while the start was in flight was
 * sent nowhere, and the engine rolled on with what the pre-edit projection had
 * carried. Reading the chains off the same commands the claim is read from
 * closes that window: the session's own writes queue behind the start on the
 * session chain and reach the engine right after the batch that builds the
 * devices they address. The first applied batch's reports replace this record
 * with engine truth; a device the mapper degrades between the two costs at
 * worst one write the engine refuses, never one it misapplies.
 */
export function readBuiltTopologyChains(commands: readonly AudioGraphCommand[]): readonly AudioGraphStripReport[] {
    const chains = new Map<string, { kind: 'track' | 'bus'; deviceIds: string[] }>();
    for (const command of commands) {
        if (command.kind === 'create-track-strip') {
            chains.set(command.trackId, {
                kind: 'track',
                deviceIds: command.devices.map((device) => device.id),
            });
        } else if (command.kind === 'create-bus-strip') {
            chains.set(command.busId, {
                kind: 'bus',
                deviceIds: command.devices.map((device) => device.id),
            });
        }
    }
    const reports: AudioGraphStripReport[] = [];
    for (const [id, chain] of chains) {
        reports.push({ id, kind: chain.kind, deviceIds: chain.deviceIds });
    }
    return reports;
}
