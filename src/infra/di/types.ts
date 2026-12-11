import type { DependencyToken } from './DependencyToken';

export type DependencyKey<TValue> =
    (abstract new (...args: never[]) => TValue) | DependencyToken<TValue> | symbol | string;

export type ContainerApi = {
    register<TValue>(token: DependencyKey<TValue>, value: TValue): void;
    set<TValue>(token: DependencyKey<TValue>, value: TValue): void;
    get<TValue>(token: DependencyKey<TValue>): TValue;
    clear(): void;
};
