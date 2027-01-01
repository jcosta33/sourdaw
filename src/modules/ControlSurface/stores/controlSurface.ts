import { createStore } from '#/infra/store/createStore';

export type ControlSurfaceProtocol = 'mcu' | 'osc' | 'hui';

export type McuFaderState = {
    /** 10-bit fader position (0-1023) */
    position: number;
    trackIndex: number;
};

export type McuState = {
    /** 8 channel faders plus master */
    faders: McuFaderState[];
    /** Which set of 8 channels is visible */
    bankOffset: number;
    /** V-Pot ring positions (0-11) */
    vpots: number[];
    mode: 'pan' | 'send' | 'plugin';
    timecodeDisplay: string;
    assignmentDisplay: string;
};

export type OscEndpoint = {
    id: string;
    host: string;
    sendPort: number;
    receivePort: number;
    active: boolean;
};

export type OscMapping = {
    oscAddress: string;
    actionType: string;
    /** e.g. 'track.0.gain' */
    parameterPath: string;
    min: number;
    max: number;
};

export type ControlSurfaceState = {
    protocol: ControlSurfaceProtocol | null;
    mcu: McuState;
    oscEndpoints: OscEndpoint[];
    oscMappings: OscMapping[];
    connected: boolean;
};

export const controlSurfaceStore = createStore<ControlSurfaceState>({
    initialData: {
        protocol: null,
        mcu: {
            faders: Array.from({ length: 9 }, (_, index) => ({ position: 0, trackIndex: index })),
            bankOffset: 0,
            vpots: Array.from({ length: 8 }, () => 0),
            mode: 'pan',
            timecodeDisplay: '00:00:00:00',
            assignmentDisplay: 'PAN',
        },
        oscEndpoints: [],
        oscMappings: [],
        connected: false,
    },
});

export function getNextOscEndpointId(): string {
    return `osc-${crypto.randomUUID()}`;
}
