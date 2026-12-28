type Creation =
    | { type: 'addMarker'; name: string; beat: number }
    | { type: 'addSection'; name: string; startBeat: number; endBeat: number }
    | { type: 'addTrack'; name: string; kind: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPendingCreation(type: string, args: unknown): Creation | null {
    if (!isRecord(args)) {
        return null;
    }
    if (typeof args.name !== 'string' || args.name.length === 0) {
        return null;
    }
    if (type === 'addMarker' && typeof args.beat === 'number') {
        return { type, name: args.name, beat: args.beat };
    }
    if (type === 'addSection' && typeof args.startBeat === 'number' && typeof args.endBeat === 'number') {
        return { type, name: args.name, startBeat: args.startBeat, endBeat: args.endBeat };
    }
    if (type === 'addTrack' && typeof args.kind === 'string') {
        return { type, name: args.name, kind: args.kind };
    }
    return null;
}
