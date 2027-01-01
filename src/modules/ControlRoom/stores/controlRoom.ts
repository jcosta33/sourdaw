import { createStore } from '#/infra/store/createStore';

export type MonitorOutput = {
    id: string;
    name: string;
    gainDb: number;
    active: boolean;
    calibrationDb: number;
};

export type CueMix = {
    id: string;
    name: string;
    /** Gain per track id, 0-1 */
    trackLevels: Record<string, number>;
    masterLevel: number;
    panOverride: Record<string, number>;
};

export type ControlRoomState = {
    monitors: MonitorOutput[];
    activeMonitorId: string;
    /** In dB */
    monitorVolume: number;
    /** In dB */
    dimLevel: number;
    dimActive: boolean;
    monoActive: boolean;
    /** Bypass all master bus processing */
    referenceActive: boolean;
    talkbackActive: boolean;
    talkbackLevel: number;
    cueMixes: CueMix[];
    activeCueId: string | null;
    muted: boolean;
};

export function getNextMonitorId(): string {
    return `mon-${crypto.randomUUID()}`;
}

export function getNextCueId(): string {
    return `cue-${crypto.randomUUID()}`;
}

function createDefaultState(): ControlRoomState {
    const mainMonitor: MonitorOutput = {
        id: getNextMonitorId(),
        name: 'Main Speakers',
        gainDb: 0,
        active: true,
        calibrationDb: 0,
    };
    const altMonitor: MonitorOutput = {
        id: getNextMonitorId(),
        name: 'Alt Speakers',
        gainDb: 0,
        active: false,
        calibrationDb: 0,
    };

    return {
        monitors: [mainMonitor, altMonitor],
        activeMonitorId: mainMonitor.id,
        monitorVolume: -6,
        dimLevel: -20,
        dimActive: false,
        monoActive: false,
        referenceActive: false,
        talkbackActive: false,
        talkbackLevel: -12,
        cueMixes: [],
        activeCueId: null,
        muted: false,
    };
}

export const controlRoomStore = createStore<ControlRoomState>({
    initialData: createDefaultState(),
});
