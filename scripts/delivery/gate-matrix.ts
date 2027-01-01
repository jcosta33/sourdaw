import { isRecord } from '../deliverGithubRest.ts';
import { fail } from '../prContract.ts';

export const EXPRESSION_OPENER = '${{';

type MatrixValue = string | number | boolean;

/** One matrix job as GitHub runs it: every key that job carries, mapped to its value. */
export type MatrixCombination = ReadonlyMap<string, MatrixValue>;

/** Combinations already in the matrix, kept apart from those an `include` entry added to it. */
type MatrixExpansion = { decorated: MatrixCombination[]; added: MatrixCombination[] };

const MATRIX_KEY = 'matrix';
const MATRIX_INCLUDE = 'include';
const MATRIX_EXCLUDE = 'exclude';
const MATRIX_REFERENCE = /\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

/**
 * The combinations GitHub runs a job as, or `undefined` for a job that declares no matrix. A matrix
 * this gate cannot expand exactly refuses: a combination too many derives a name that matches
 * nothing on the head, and one too few leaves a real shard ungated.
 */
export function matrixCombinations(
    jobId: string,
    strategy: unknown,
    workflowPath: string
): MatrixCombination[] | undefined {
    const matrix = declaredMatrix(jobId, strategy, workflowPath);
    if (matrix === undefined) {
        return undefined;
    }
    const axes = matrixAxes(jobId, matrix, workflowPath);
    const axisKeys = new Set(axes.map(([axis]) => axis));
    const remaining = withoutExcluded(baseCombinations(axes), excludeEntries(jobId, matrix, axisKeys, workflowPath));
    const combinations = withIncluded(remaining, matrixEntries(jobId, matrix, MATRIX_INCLUDE, workflowPath), axisKeys);
    if (combinations.length === 0) {
        fail(
            `the ${jobId} job in ${workflowPath} declares a matrix that runs no job, ` +
                `so no check of that job can be proven to gate the merge`
        );
    }
    return combinations;
}

function declaredMatrix(jobId: string, strategy: unknown, workflowPath: string): Record<string, unknown> | undefined {
    if (strategy === undefined || strategy === null) {
        return undefined;
    }
    if (!isRecord(strategy)) {
        fail(
            `the ${jobId} job in ${workflowPath} declares a strategy that is not a mapping, ` +
                `so the names GitHub reports for its jobs cannot be derived from the workflow`
        );
    }
    const matrix = strategy[MATRIX_KEY];
    if (matrix === undefined || matrix === null) {
        return undefined;
    }
    if (!isRecord(matrix)) {
        failUnexpandableMatrix(jobId, matrix, workflowPath);
    }
    return matrix;
}

/**
 * A matrix GitHub builds at run time — `fromJSON` of another job's output is the usual form — runs
 * jobs no reading of the workflow enumerates.
 */
function failUnexpandableMatrix(jobId: string, declared: unknown, workflowPath: string): never {
    const shape =
        typeof declared === 'string' && declared.includes(EXPRESSION_OPENER)
            ? `the expression ${declared}`
            : 'something other than a mapping of variations';
    fail(
        `the ${jobId} job in ${workflowPath} declares its matrix as ${shape}, ` +
            `so the names GitHub reports for its jobs cannot be derived from the workflow`
    );
}

function matrixAxes(
    jobId: string,
    matrix: Record<string, unknown>,
    workflowPath: string
): Array<[string, MatrixValue[]]> {
    return Object.entries(matrix)
        .filter(([key]) => key !== MATRIX_INCLUDE && key !== MATRIX_EXCLUDE)
        .map(([axis, declared]): [string, MatrixValue[]] => [axis, axisValues(jobId, axis, declared, workflowPath)]);
}

function axisValues(jobId: string, axis: string, declared: unknown, workflowPath: string): MatrixValue[] {
    if (!Array.isArray(declared) || declared.length === 0) {
        failUnexpandableAxis(jobId, axis, workflowPath);
    }
    return declared.map((value) => matrixValue(jobId, axis, value, workflowPath));
}

/** GitHub substitutes a matrix value as plain text, which it can only do for a plain scalar. */
function matrixValue(jobId: string, axis: string, value: unknown, workflowPath: string): MatrixValue {
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        return value;
    }
    if (typeof value === 'string' && !value.includes(EXPRESSION_OPENER)) {
        return value;
    }
    return failUnexpandableAxis(jobId, axis, workflowPath);
}

function failUnexpandableAxis(jobId: string, axis: string, workflowPath: string): never {
    fail(
        `the ${jobId} job in ${workflowPath} declares matrix ${axis} as something other than ` +
            `a list of plain values, so the names GitHub reports for its jobs cannot be derived from the workflow`
    );
}

function matrixEntries(
    jobId: string,
    matrix: Record<string, unknown>,
    key: string,
    workflowPath: string
): MatrixCombination[] {
    const declared = matrix[key];
    if (declared === undefined || declared === null) {
        return [];
    }
    if (!Array.isArray(declared)) {
        failUnexpandableAxis(jobId, key, workflowPath);
    }
    return declared.map((entry) => {
        if (!isRecord(entry)) {
            failUnexpandableAxis(jobId, key, workflowPath);
        }
        return new Map(
            Object.entries(entry).map(([name, value]): [string, MatrixValue] => [
                name,
                matrixValue(jobId, key, value, workflowPath),
            ])
        );
    });
}

/**
 * An `exclude` key the matrix never declared removes nothing, so the job runs combinations this
 * gate would still have to name. It refuses rather than deriving a set it cannot stand behind.
 */
function excludeEntries(
    jobId: string,
    matrix: Record<string, unknown>,
    axisKeys: ReadonlySet<string>,
    workflowPath: string
): MatrixCombination[] {
    const entries = matrixEntries(jobId, matrix, MATRIX_EXCLUDE, workflowPath);
    const undeclared = entries.flatMap((entry) => [...entry.keys()]).find((key) => !axisKeys.has(key));
    if (undeclared !== undefined) {
        fail(
            `the ${jobId} job in ${workflowPath} excludes matrix ${undeclared}, ` +
                `which its matrix does not declare, so which jobs GitHub runs cannot be derived from the workflow`
        );
    }
    return entries;
}

/** The cartesian product of the axes, and no combination at all when the matrix declares none. */
function baseCombinations(axes: ReadonlyArray<readonly [string, MatrixValue[]]>): MatrixCombination[] {
    if (axes.length === 0) {
        return [];
    }
    return axes.reduce<MatrixCombination[]>(
        (combinations, [axis, values]) =>
            combinations.flatMap((combination) => values.map((value) => new Map(combination).set(axis, value))),
        [new Map<string, MatrixValue>()]
    );
}

function withoutExcluded(combinations: MatrixCombination[], excludes: MatrixCombination[]): MatrixCombination[] {
    return combinations.filter((combination) => !excludes.some((entry) => matchesCombination(combination, entry)));
}

function matchesCombination(combination: MatrixCombination, entry: MatrixCombination): boolean {
    return [...entry].every(([key, value]) => combination.get(key) === value);
}

/**
 * GitHub adds an `include` entry's keys to every combination whose axis values the entry matches,
 * and makes the entry a combination of its own only when it matches none — so an entry naming an
 * axis value the matrix never declared adds a job, while one naming a declared value only adds keys
 * to jobs already there. Entries match the combinations the axes produced and never one an earlier
 * entry added, which is why two entries naming the same undeclared value stay two jobs.
 */
function withIncluded(
    combinations: MatrixCombination[],
    includes: MatrixCombination[],
    axisKeys: ReadonlySet<string>
): MatrixCombination[] {
    const expansion = includes.reduce<MatrixExpansion>((state, entry) => applyInclude(state, entry, axisKeys), {
        decorated: combinations,
        added: [],
    });
    return [...expansion.decorated, ...expansion.added];
}

function applyInclude(
    state: MatrixExpansion,
    entry: MatrixCombination,
    axisKeys: ReadonlySet<string>
): MatrixExpansion {
    const selector = new Map(Array.from(entry).filter(([key]) => axisKeys.has(key)));
    if (!state.decorated.some((combination) => matchesCombination(combination, selector))) {
        return { decorated: state.decorated, added: [...state.added, entry] };
    }
    return {
        decorated: state.decorated.map((combination) =>
            matchesCombination(combination, selector) ? new Map([...combination, ...entry]) : combination
        ),
        added: state.added,
    };
}

export function substituteMatrixValues(
    jobId: string,
    declared: string,
    combination: MatrixCombination,
    workflowPath: string
): string {
    return declared.replaceAll(MATRIX_REFERENCE, (_reference, key: string) => {
        const value = combination.get(key);
        if (value === undefined) {
            fail(
                `the ${jobId} job in ${workflowPath} names its check with matrix.${key}, ` +
                    `which its matrix does not declare for every job it runs`
            );
        }
        return String(value);
    });
}
