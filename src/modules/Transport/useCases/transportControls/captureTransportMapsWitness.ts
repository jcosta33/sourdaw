import { readTransportMapsSnapshot } from './readTransportMapsSnapshot';

export function captureTransportMapsWitness(): () => boolean {
    const snapshot = readTransportMapsSnapshot();
    return () => {
        const current = readTransportMapsSnapshot();
        return snapshot !== null && current !== null && snapshot.matches(current);
    };
}
