import { type getAudioDeviceRuntimeSink } from './audioDeviceRuntimeSink';
import { createWideTelemetrySlot, CRUMBS_IDX, TELEMETRY_SEQ_IDX } from './telemetryAllocator';

type TelemetryLease = ReturnType<ReturnType<typeof getAudioDeviceRuntimeSink>['acquireCrumbsTelemetry']>;

function readVoices(slot: NonNullable<ReturnType<typeof createWideTelemetrySlot>>, generation: number): number | null {
    if ((generation & 1) !== 0 || generation === 0) {
        return null;
    }
    const voices = slot.view[CRUMBS_IDX.activeVoices] ?? 0;
    if (Atomics.load(slot.seqView, TELEMETRY_SEQ_IDX) !== generation || voices === 0) {
        return null;
    }
    return voices - 1;
}

export function createCrumbsTelemetryPoll(port: MessagePort, lease: TelemetryLease): () => void {
    const slot = createWideTelemetrySlot({ floats: 32, deviceName: 'Crumbs' });
    if (!slot) {
        return () => lease.release();
    }
    port.postMessage({ type: 'init-sab', sab: slot.sab, byteOffset: slot.byteOffset });
    let frame: number | null = null;
    let generation = 0;
    let native = false;
    let stopped = false;

    function poll(): void {
        if (!slot || stopped) {
            return;
        }
        if (!lease.isCurrent()) {
            stopped = true;
            return;
        }
        const before = Atomics.load(slot.seqView, TELEMETRY_SEQ_IDX);
        if (lease.isNativeOwned()) {
            if (!native) {
                lease.clear();
            }
            native = true;
            generation = before;
        } else if (native) {
            native = false;
            generation = before;
        } else if ((before & 1) === 0 && before !== 0 && before !== generation) {
            const voices = readVoices(slot, before);
            if (voices !== null) {
                generation = before;
                lease.publish({ activeVoices: voices });
            }
        }
        schedulePoll();
    }

    function schedulePoll(): void {
        if (!stopped) {
            frame = requestAnimationFrame(poll);
        }
    }

    schedulePoll();
    return () => {
        stopped = true;
        if (frame !== null) {
            cancelAnimationFrame(frame);
        }
        lease.release();
    };
}
