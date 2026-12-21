import { expect } from 'vitest';

import { AiProposalInvalidatedError } from '../../errors/AiProposalInvalidatedError';

export function assertSameValue(actual: unknown, expected: unknown, message?: string): void {
    expect(actual, message).toBe(expected);
}

export function assertEqualValue(actual: unknown, expected: unknown, message?: string): void {
    expect(actual, message).toEqual(expected);
}

export function assertMatchesObject(actual: unknown, expected: object | unknown[], message?: string): void {
    expect(actual, message).toMatchObject(expected);
}

export function assertLength(actual: unknown, expected: number, message?: string): void {
    expect(actual, message).toHaveLength(expected);
}

export function assertLessThanValue(actual: unknown, expected: number): void {
    expect(actual).toBeLessThan(expected);
}

export function assertLessThanOrEqualValue(actual: unknown, expected: number): void {
    expect(actual).toBeLessThanOrEqual(expected);
}

export function assertNullValue(actual: unknown): void {
    expect(actual).toBeNull();
}

export function assertUndefinedValue(actual: unknown): void {
    expect(actual).toBeUndefined();
}

export function assertNotSameValue(actual: unknown, expected: unknown, message?: string): void {
    expect(actual, message).not.toBe(expected);
}

export function assertNotCalled(actual: unknown, message?: string): void {
    expect(actual, message).not.toHaveBeenCalled();
}

export async function assertRejectsAsInvalidatedProposal(actual: Promise<unknown>, message?: string): Promise<void> {
    await expect(actual, message).rejects.toThrow(AiProposalInvalidatedError);
}

export function arrayContainingValue(items: readonly unknown[]) {
    return expect.arrayContaining([...items]);
}

export function objectContainingValue(value: object) {
    return expect.objectContaining(value);
}

export function stringMatchingValue(pattern: string | RegExp) {
    return expect.stringMatching(pattern);
}
