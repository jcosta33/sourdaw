import { Float64, getObjectId } from '@automerge/automerge/slim';

type MutableContainer = { [key: string]: unknown };

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAutomergeContainer(container: unknown): boolean {
    // Automerge declares `getObjectId` as `ObjID | null` but returns `undefined` at runtime on plain objects.
    return typeof getObjectId(container) === 'string';
}

function isFiniteFractional(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value);
}

function needsFloat64Scalar(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (value >= Number.MAX_SAFE_INTEGER || value < Number.MIN_SAFE_INTEGER)
    );
}

function scalarLeafToReemit(value: unknown, isAutomerge: boolean): number | Float64 | undefined {
    if (isFiniteFractional(value)) {
        return value;
    }
    if (isAutomerge && needsFloat64Scalar(value)) {
        return new Float64(value);
    }
    return undefined;
}

function assignNumericLeaf(
    written: MutableContainer | unknown[],
    key: string | number,
    value: unknown,
    isAutomerge: boolean
): void {
    const leaf = scalarLeafToReemit(value, isAutomerge);
    if (Array.isArray(written) && typeof key === 'number') {
        if (leaf === undefined) {
            writeAssignedFloat64Leaves(written[key], value);
            return;
        }
        written[key] = leaf;
        return;
    }
    if (!Array.isArray(written) && typeof key === 'string') {
        if (leaf === undefined) {
            writeAssignedFloat64Leaves(written[key], value);
            return;
        }
        written[key] = leaf;
    }
}

/**
 * Wraps finite out-of-safe-range numbers in `Float64` when written directly to
 * a live Automerge container so Automerge stores `ScalarValue::F64` instead of
 * `ScalarValue::Int(i64)` (which reads back as `bigint` and clamps outside
 * `i64` range to `i64::MAX`/`i64::MIN`). Plain containers keep the raw number.
 */
export function scalarValueForAutomerge(container: unknown, value: unknown): unknown {
    if (needsFloat64Scalar(value) && isAutomergeContainer(container)) {
        return new Float64(value);
    }
    return value;
}

/**
 * Automerge 3.5 bulk hydration can import `nextDown(1)` as integer zero and
 * encodes finite numbers `>= Number.MAX_SAFE_INTEGER` as `ScalarValue::Int(i64)`
 * (reading back as `bigint`, clamping `>= 2^63` to `i64::MAX`). Direct scalar
 * proxy writes also encode finite numbers `< Number.MIN_SAFE_INTEGER` as
 * `ScalarValue::Int(i64)` (reading back as `bigint`, clamping `< -2^63` to
 * `i64::MIN`). Only composites just accepted by reconciliation come here:
 * re-emit those leaves through the exact scalar proxy path in this same change.
 * Safe integer leaves stay bulk-imported, including signed zero.
 */
export function writeAssignedFloat64Leaves(written: unknown, intended: unknown): void {
    if (written === intended) {
        return;
    }
    if (Array.isArray(written) && Array.isArray(intended)) {
        const isAutomerge = isAutomergeContainer(written);
        for (const [index, value] of intended.entries()) {
            assignNumericLeaf(written, index, value, isAutomerge);
        }
        return;
    }
    if (!isUnknownRecord(written) || !isUnknownRecord(intended)) {
        return;
    }
    const isAutomerge = isAutomergeContainer(written);
    for (const [field, value] of Object.entries(intended)) {
        // Re-emission only owns fields installed by the accepted composite assignment.
        if (!Object.hasOwn(written, field)) {
            continue;
        }
        assignNumericLeaf(written, field, value, isAutomerge);
    }
}
