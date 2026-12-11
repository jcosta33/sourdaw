import { DependencyToken } from './DependencyToken';
import { registrations, resetContainerState } from './internal/containerState';

import type { ContainerApi, DependencyKey } from './types';

function describeToken(token: DependencyKey<unknown>): string {
    if (typeof token === 'string' || typeof token === 'symbol') {
        return String(token);
    }
    return token.name;
}

function describeUnregisteredToken(token: DependencyKey<unknown>): string {
    if (token instanceof DependencyToken) {
        return `Token not registered: ${token.name}; ${token.registrar} fills it`;
    }
    return `Token not registered: ${describeToken(token)}`;
}

export const Container: ContainerApi = {
    register<TValue>(token: DependencyKey<TValue>, value: TValue): void {
        if (registrations.has(token)) {
            throw new Error(`Token already registered: ${describeToken(token)}`);
        }
        registrations.set(token, value);
    },
    set<TValue>(token: DependencyKey<TValue>, value: TValue): void {
        registrations.set(token, value);
    },
    get<TValue>(token: DependencyKey<TValue>): TValue {
        if (!registrations.has(token)) {
            throw new Error(describeUnregisteredToken(token));
        }
        return registrations.get(token) as TValue;
    },
    clear(): void {
        resetContainerState();
    },
};
