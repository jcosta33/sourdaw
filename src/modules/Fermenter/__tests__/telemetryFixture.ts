import { acquireFermenterTelemetry } from '../stores/fermenterTelemetryStore';

const owners = new Map<string, ReturnType<typeof acquireFermenterTelemetry>>();

export function setFermenterTelemetry(deviceId: string, peakL: number, peakR: number, scopeBuffer: Float32Array): void {
    let owner = owners.get(deviceId);
    if (!owner) {
        owner = acquireFermenterTelemetry(deviceId);
        owners.set(deviceId, owner);
    }
    owner.publish({ peakL, peakR, scopeBuffer });
}
