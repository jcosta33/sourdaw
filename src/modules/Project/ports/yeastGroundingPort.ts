import { type AppAction } from '#/utils/handlerContract';

type Snapshot = Extract<AppAction, { type: 'removeYeastProcessor' }>['payload']['expectedProcessor'];
type Steps = Extract<AppAction, { type: 'setYeastArpPattern' }>['payload']['steps'];
type Rack = { deviceId: string; processors: readonly { snapshot: Snapshot; arpSteps: Steps | null }[] };
type Provider = {
    read(deviceId: string): Rack | null;
    parsePattern(value: unknown): Steps | null;
    sameSnapshot(left: unknown, right: unknown): boolean;
    validateScalar(type: string, id: string, value: number, params?: Readonly<Record<string, number>>): boolean;
};
let provider: Provider | null = null;

function registered(): Provider {
    if (!provider) {
        throw new Error(
            'yeastGroundingPort: call registerSupportingServicePorts() from #/app/registerSupportingServicePorts before reading'
        );
    }
    return provider;
}

export const yeastGroundingPort = {
    configure(next: Provider): void {
        provider = next;
    },
    read(deviceId: string): Rack | null {
        return registered().read(deviceId);
    },
    sameSnapshot(left: unknown, right: unknown): boolean {
        return registered().sameSnapshot(left, right);
    },
    parsePattern(value: unknown): Steps | null {
        return registered().parsePattern(value);
    },
    validateScalar(type: string, id: string, value: number, params?: Readonly<Record<string, number>>): boolean {
        return registered().validateScalar(type, id, value, params);
    },
};
