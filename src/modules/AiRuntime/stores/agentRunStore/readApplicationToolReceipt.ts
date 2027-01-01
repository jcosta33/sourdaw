import {
    APPLICATION_TOOL_RECEIPT_MAX_BYTES,
    measureApplicationToolReceiptBytes,
} from '../../models/ApplicationOwnedTool';

import { isRecord, readNonNegativeInteger, readNullableString, readString, readStringArray } from './readPrimitives';

import type { ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import type { UnknownRecord } from './readPrimitives';

/** A stored receipt reads back only within the per-call bound it was created under. */
export function readApplicationToolReceipt(value: unknown): ApplicationToolReceipt | null {
    const receipt = readApplicationToolReceiptFields(value);
    return receipt !== null && measureApplicationToolReceiptBytes(receipt) <= APPLICATION_TOOL_RECEIPT_MAX_BYTES
        ? receipt
        : null;
}

function readApplicationToolReceiptStatus(value: UnknownRecord): 'success' | 'failure' | null {
    const status = value.status;
    if (status === 'success' || status === 'failure') {
        return status;
    }
    return null;
}

function readApplicationToolReceiptText(value: UnknownRecord): {
    callId: string;
    toolName: string;
    revision: string | null;
    summary: string;
    warnings: string[];
} | null {
    const callId = readString(value.callId);
    const toolName = readString(value.toolName);
    const revision = readNullableString(value.revision);
    const summary = readString(value.summary);
    const warnings = readStringArray(value.warnings);
    if (callId === null) {
        return null;
    }
    if (toolName === null) {
        return null;
    }
    if (revision === undefined) {
        return null;
    }
    if (summary === null) {
        return null;
    }
    if (warnings === null) {
        return null;
    }
    return { callId, toolName, revision, summary, warnings };
}

function readApplicationToolReceiptOrigin(
    value: UnknownRecord
): { origin: 'application-verification' | undefined } | null {
    const origin = value.origin;
    if (origin === undefined) {
        return { origin: undefined };
    }
    if (origin === 'application-verification') {
        return { origin };
    }
    return null;
}

function isApplicationToolReceiptOriginAllowed(
    origin: 'application-verification' | undefined,
    toolName: string
): boolean {
    if (origin === undefined) {
        return true;
    }
    return toolName === 'analysis.measure';
}

function readApplicationToolReceiptTurn(
    value: UnknownRecord,
    origin: 'application-verification' | undefined,
    toolName: string
): { turn: number } | null {
    const turn = readNonNegativeInteger(value.turn);
    if (turn === null) {
        return null;
    }
    if (turn >= 1) {
        return { turn };
    }
    if (turn === 0 && origin === 'application-verification' && toolName === 'analysis.measure') {
        return { turn };
    }
    return null;
}

function readApplicationToolReceiptError(value: unknown): { error: ApplicationToolReceipt['error'] } | null {
    if (value === null) {
        return { error: null };
    }
    if (!isRecord(value)) {
        return null;
    }
    const code = readString(value.code);
    const safeMessage = readString(value.safeMessage);
    if (code === null) {
        return null;
    }
    if (safeMessage === null) {
        return null;
    }
    if (typeof value.retryable !== 'boolean') {
        return null;
    }
    return { error: { code, safeMessage, retryable: value.retryable } };
}

function isApplicationToolReceiptErrorConsistent(
    status: 'success' | 'failure',
    error: ApplicationToolReceipt['error']
): boolean {
    if (status === 'success') {
        return error === null;
    }
    return error !== null;
}

export function readApplicationToolReceiptFields(value: unknown): ApplicationToolReceipt | null {
    if (!isRecord(value)) {
        return null;
    }
    if (value.schema !== 'sourdaw.application-tool-receipt') {
        return null;
    }
    if (value.schemaVersion !== 1) {
        return null;
    }
    const status = readApplicationToolReceiptStatus(value);
    if (status === null) {
        return null;
    }
    const originResult = readApplicationToolReceiptOrigin(value);
    if (originResult === null) {
        return null;
    }
    const origin = originResult.origin;
    const text = readApplicationToolReceiptText(value);
    if (text === null) {
        return null;
    }
    if (!isApplicationToolReceiptOriginAllowed(origin, text.toolName)) {
        return null;
    }
    const turnResult = readApplicationToolReceiptTurn(value, origin, text.toolName);
    if (turnResult === null) {
        return null;
    }
    const errorResult = readApplicationToolReceiptError(value.error);
    if (errorResult === null) {
        return null;
    }
    if (!isApplicationToolReceiptErrorConsistent(status, errorResult.error)) {
        return null;
    }
    const receipt: ApplicationToolReceipt = {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId: text.callId,
        toolName: text.toolName,
        turn: turnResult.turn,
        status,
        revision: text.revision,
        data: structuredClone(value.data),
        summary: text.summary,
        warnings: text.warnings,
        error: errorResult.error,
    };
    if (origin !== undefined) {
        return { ...receipt, origin };
    }
    return receipt;
}
