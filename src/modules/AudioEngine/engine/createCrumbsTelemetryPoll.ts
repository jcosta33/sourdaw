import { type getAudioDeviceRuntimeSink } from './audioDeviceRuntimeSink';
import { createWideTelemetrySlot, CRUMBS_IDX, TELEMETRY_SEQ_IDX } from './telemetryAllocator';

type TelemetryLease = ReturnType<ReturnType<typeof getAudioDeviceRuntimeSink>['acquireCrumbsTelemetry']>;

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
            const voices = slot.view[CRUMBS_IDX.activeVoices] ?? 0;
            const peakLeft = slot.view[CRUMBS_IDX.peakLeft] ?? 0;
            const peakRight = slot.view[CRUMBS_IDX.peakRight] ?? 0;
            const after = Atomics.load(slot.seqView, TELEMETRY_SEQ_IDX);
            if (before === after && voices > 0) {
                generation = before;
                lease.publish({ activeVoices: voices - 1, peakLeft, peakRight });
            }
        }
        if (!stopped) {
            frame = requestAnimationFrame(poll);
        }
    }

    frame = requestAnimationFrame(poll);
    return () => {
        stopped = true;
        if (frame !== null) {
            cancelAnimationFrame(frame);
        }
        lease.release();
    };
}
