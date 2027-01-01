import { canonicalJson } from './canonicalRecord.ts';
import { assertPublicationSafeEvidence } from './evidenceSafety.ts';
import { fail } from './prContract.ts';
import { parseJsonWithoutDuplicateMembers } from './uniqueKeyJson.ts';

export type ManualTestReport = {
    head: string;
    tested: { action: string; observed: string; outcome: 'passed' }[];
    untested: { behavior: string; reason: string }[];
};

export const MANUAL_TEST_REPORT_PROMPT =
    'In the manual test report, say what you tested and observed. For anything you did not test, ' +
    'write "Did not test because ..." with the concrete reason it could not be tested. ' +
    'Do not describe automated tests or CI results.';

export type DeliveryReceiptPayload = {
    schemaVersion?: 1 | 2 | 3 | 4;
    manualTestReport?: ManualTestReport;
    pullRequest: number;
    head: string;
    bodySha256: string;
    closingIssue?: number;
    ciAdmissionMode?: 'advisory' | 'required';
    observedCiState?: (typeof OBSERVED_CI_STATES)[number];
};

const OBSERVED_CI_STATES = [
    'successful',
    'failed',
    'pending',
    'absent',
    'skipped',
    'cancelled',
    'unstable',
    'malformed',
    'unavailable',
] as const;

const DELIVERY_RECEIPT_NAMESPACE = 'sourdaw-delivery-receipt:';
const DELIVERY_RECEIPT_MARKER_PREFIX = `<!-- ${DELIVERY_RECEIPT_NAMESPACE}`;
const DELIVERY_RECEIPT_V1_PREFIX = '<!-- sourdaw-delivery-receipt:v1';
const DELIVERY_RECEIPT_V1_PATTERN =
    /^<!-- sourdaw-delivery-receipt:v1\npull-request: ([1-9][0-9]*)\nhead: ([A-Za-z0-9._-]{1,128})\nbody-sha256: ([0-9a-f]{64})\nclosing-issue: (none|[1-9][0-9]*)\n-->$/;
const DELIVERY_RECEIPT_V2_PREFIX = '<!-- sourdaw-delivery-receipt:v2';
const DELIVERY_RECEIPT_V3_PREFIX = '<!-- sourdaw-delivery-receipt:v3';
const DELIVERY_RECEIPT_V4_PREFIX = '<!-- sourdaw-delivery-receipt:v4';
const VISIBLE_DELIVERY_RECEIPT_PATTERN =
    /^<!-- sourdaw-delivery-receipt:v([234])\npull-request: ([1-9][0-9]*)\nhead: ([A-Za-z0-9._-]{1,128})\nbody-sha256: ([0-9a-f]{64})\nclosing-issue: (none|[1-9][0-9]*)(?:\nci-admission-mode: (advisory|required)(?:\nobserved-ci-state: (successful|failed|pending|absent|skipped|cancelled|unstable|malformed|unavailable))?)?(?:\nmanual-test-report: (.+))?\n-->$/;

function deliveryReceiptPrefix(schemaVersion: 2 | 3 | 4): string {
    if (schemaVersion === 2) {
        return DELIVERY_RECEIPT_V2_PREFIX;
    }
    if (schemaVersion === 3) {
        return DELIVERY_RECEIPT_V3_PREFIX;
    }
    return DELIVERY_RECEIPT_V4_PREFIX;
}

export function composeDeliveryReceipt(payload: DeliveryReceiptPayload): string {
    const report = payload.manualTestReport;
    const schemaVersion = payload.schemaVersion ?? (report === undefined ? 2 : 4);
    const reportRequired = schemaVersion === 3 || schemaVersion === 4;
    if (reportRequired !== (report !== undefined)) {
        fail(
            report === undefined
                ? `delivery receipt v${schemaVersion} requires a manual test report`
                : `delivery receipt v${schemaVersion} cannot carry a manual test report`
        );
    }
    if (report !== undefined && report.head !== payload.head) {
        fail('delivery receipt manual test report is for a different head');
    }
    assertSafeIssueNumber(payload.pullRequest, 'delivery receipt pull request');
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(payload.head)) {
        fail('delivery receipt head is invalid');
    }
    if (!/^[0-9a-f]{64}$/.test(payload.bodySha256)) {
        fail('delivery receipt body digest is invalid');
    }
    if (payload.closingIssue !== undefined) {
        assertSafeIssueNumber(payload.closingIssue, 'delivery receipt closing issue');
    }

    if (schemaVersion === 1) {
        if (payload.ciAdmissionMode !== undefined || payload.observedCiState !== undefined) {
            fail('delivery receipt v1 cannot carry CI metadata');
        }
        return [
            DELIVERY_RECEIPT_V1_PREFIX,
            `pull-request: ${payload.pullRequest}`,
            `head: ${payload.head}`,
            `body-sha256: ${payload.bodySha256}`,
            `closing-issue: ${payload.closingIssue === undefined ? 'none' : String(payload.closingIssue)}`,
            '-->',
        ].join('\n');
    }

    const ci = composeReceiptCi(payload);
    const visibleLines = [
        `Delivery receipt for PR #${payload.pullRequest}.`,
        '',
        `- Head: \`${payload.head}\``,
        `- Pull request body SHA-256: \`${payload.bodySha256}\``,
        `- Closing issue: ${payload.closingIssue === undefined ? 'None.' : `#${payload.closingIssue}`}`,
        ...ci.visible,
        '',
    ];
    const hiddenLines = [
        deliveryReceiptPrefix(schemaVersion),
        `pull-request: ${payload.pullRequest}`,
        `head: ${payload.head}`,
        `body-sha256: ${payload.bodySha256}`,
        `closing-issue: ${payload.closingIssue === undefined ? 'none' : String(payload.closingIssue)}`,
        ...ci.hidden,
    ];
    if (report !== undefined) {
        const json = serializeManualTestReport(report);
        visibleLines.push(...renderManualTestReport(parseManualTestReport(json), schemaVersion), '');
        hiddenLines.push(`manual-test-report: ${json}`);
    }
    hiddenLines.push('-->');
    return [...visibleLines, ...hiddenLines].join('\n');
}

function composeReceiptCi(payload: DeliveryReceiptPayload): { visible: string[]; hidden: string[] } {
    const { ciAdmissionMode, observedCiState } = payload;
    if (ciAdmissionMode === 'advisory') {
        if (observedCiState === undefined) {
            fail('delivery receipt advisory mode requires an observed CI state');
        }
        return {
            visible: ['- CI admission: advisory', `- Observed CI state: ${observedCiState}`],
            hidden: ['ci-admission-mode: advisory', `observed-ci-state: ${observedCiState}`],
        };
    }
    if (ciAdmissionMode === 'required') {
        if (observedCiState !== undefined) {
            fail('delivery receipt required mode cannot carry an advisory CI state');
        }
        return { visible: ['- CI admission: required'], hidden: ['ci-admission-mode: required'] };
    }
    if (observedCiState !== undefined) {
        fail('delivery receipt observed CI state requires an admission mode');
    }
    return { visible: [], hidden: [] };
}

function parseLegacyDeliveryReceipt(body: string): DeliveryReceiptPayload {
    const match = DELIVERY_RECEIPT_V1_PATTERN.exec(body);
    if (match === null) {
        fail('invalid delivery receipt');
    }
    const [, rawPullRequest, head = '', bodySha256 = '', rawClosingIssue] = match;
    return {
        schemaVersion: 1,
        pullRequest: Number(rawPullRequest),
        head,
        bodySha256,
        closingIssue: rawClosingIssue === 'none' ? undefined : Number(rawClosingIssue),
    };
}

function parseVisibleDeliveryReceipt(hiddenReceipt: string): DeliveryReceiptPayload {
    if (
        !hiddenReceipt.startsWith(DELIVERY_RECEIPT_V2_PREFIX) &&
        !hiddenReceipt.startsWith(DELIVERY_RECEIPT_V3_PREFIX) &&
        !hiddenReceipt.startsWith(DELIVERY_RECEIPT_V4_PREFIX)
    ) {
        fail('unsupported delivery receipt');
    }
    const match = VISIBLE_DELIVERY_RECEIPT_PATTERN.exec(hiddenReceipt);
    if (match === null) {
        fail('invalid delivery receipt');
    }
    const [, version, rawPullRequest, head = '', bodySha256 = '', rawClosingIssue, rawCiMode, rawCiState, report] =
        match;
    let schemaVersion: 2 | 3 | 4 = 2;
    if (version === '3') {
        schemaVersion = 3;
    }
    if (version === '4') {
        schemaVersion = 4;
    }
    const payload: DeliveryReceiptPayload = {
        schemaVersion,
        pullRequest: Number(rawPullRequest),
        head,
        bodySha256,
        closingIssue: rawClosingIssue === 'none' ? undefined : Number(rawClosingIssue),
    };
    if (rawCiMode === 'advisory' || rawCiMode === 'required') {
        payload.ciAdmissionMode = rawCiMode;
    }
    const observedCiState = OBSERVED_CI_STATES.find((state) => state === rawCiState);
    if (observedCiState !== undefined) {
        payload.observedCiState = observedCiState;
    }
    if (report !== undefined) {
        payload.manualTestReport = parseManualTestReport(report);
    }
    return payload;
}

export function parseDeliveryReceipt(body: string): DeliveryReceiptPayload | undefined {
    let payload: DeliveryReceiptPayload;
    if (body.startsWith(DELIVERY_RECEIPT_V1_PREFIX)) {
        payload = parseLegacyDeliveryReceipt(body);
    } else {
        const reservedNamespaceIndex = body.indexOf(DELIVERY_RECEIPT_NAMESPACE);
        if (reservedNamespaceIndex < 0) {
            return undefined;
        }
        const reservedMarkerIndex = body.indexOf(DELIVERY_RECEIPT_MARKER_PREFIX);
        if (reservedMarkerIndex < 0 || reservedNamespaceIndex !== reservedMarkerIndex + '<!-- '.length) {
            fail('unsupported delivery receipt');
        }
        payload = parseVisibleDeliveryReceipt(body.slice(reservedMarkerIndex));
    }
    if (composeDeliveryReceipt(payload) !== body) {
        fail('non-canonical delivery receipt');
    }
    return payload;
}

function assertSafeIssueNumber(value: number, label: string): void {
    if (!Number.isSafeInteger(value) || value <= 0) {
        fail(`${label} must be a safe positive integer`);
    }
}

const MANUAL_TEST_REPORT_MAX_BYTES = 8_192;

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.hasOwn(value, key))
    );
}

export function parseManualTestReport(source: string): ManualTestReport {
    if (Buffer.byteLength(source, 'utf8') > MANUAL_TEST_REPORT_MAX_BYTES) {
        fail('manual test report exceeds 8192 bytes');
    }
    let value: unknown;
    try {
        value = parseJsonWithoutDuplicateMembers(source);
    } catch {
        fail('manual test report must be valid JSON with unique keys');
    }
    if (
        !hasExactKeys(value, ['head', 'tested', 'untested']) ||
        typeof value.head !== 'string' ||
        !/^[A-Za-z0-9._-]{1,128}$/u.test(value.head) ||
        !Array.isArray(value.tested) ||
        !Array.isArray(value.untested)
    ) {
        fail('manual test report requires head, tested, and untested');
    }
    const tested = value.tested.map((entry: unknown): ManualTestReport['tested'][number] => {
        if (
            !hasExactKeys(entry, ['action', 'observed', 'outcome']) ||
            typeof entry.action !== 'string' ||
            typeof entry.observed !== 'string'
        ) {
            fail('manual test report tested entries require action, observed, and outcome');
        }
        if (entry.outcome !== 'passed') {
            fail('manual test report records a failed or invalid outcome; only passed checks authorize delivery');
        }
        return { action: entry.action, observed: entry.observed, outcome: entry.outcome };
    });
    const untested = value.untested.map((entry: unknown): ManualTestReport['untested'][number] => {
        if (
            !hasExactKeys(entry, ['behavior', 'reason']) ||
            typeof entry.behavior !== 'string' ||
            typeof entry.reason !== 'string'
        ) {
            fail('manual test report untested entries require behavior and reason');
        }
        return { behavior: entry.behavior, reason: entry.reason };
    });
    const fields = [
        ...tested.flatMap(({ action, observed }) => [action, observed]),
        ...untested.flatMap(({ behavior, reason }) => [behavior, reason]),
    ];
    if (fields.length === 0) {
        fail('manual test report requires at least one tested or untested behavior');
    }
    if (fields.some((field) => field.includes(DELIVERY_RECEIPT_NAMESPACE) || /\p{Cs}/u.test(field))) {
        fail('manual test report contains a reserved receipt marker or invalid Unicode');
    }
    assertPublicationSafeEvidence('manual test report', fields);
    return { head: value.head, tested, untested };
}

function serializeManualTestReport(report: ManualTestReport): string {
    const json = canonicalJson(report).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
    if (Buffer.byteLength(json, 'utf8') > MANUAL_TEST_REPORT_MAX_BYTES) {
        fail('manual test report exceeds 8192 bytes after encoding');
    }
    return json;
}

function renderManualTestReport(report: ManualTestReport, schemaVersion: 2 | 3 | 4): string[] {
    const escape = (value: string) => value.replaceAll(/[\\\x60*_[\]{}()<>#!|@:+~]/gu, '\\$&');
    const tested = report.tested.map(({ action, observed }) =>
        schemaVersion === 3
            ? `- Tested ${escape(action)} — Observed ${escape(observed)}`
            : `- ${escape(action)} — ${escape(observed)}`
    );
    const untested = report.untested.map(({ behavior, reason }) =>
        schemaVersion === 3
            ? `- Untested ${escape(behavior)} — ${escape(reason)}`
            : `- ${escape(behavior)} — ${escape(reason)}`
    );
    return ['### Manual test report', '', ...tested, ...untested];
}

export function assertManualTestReportForHead(
    report: ManualTestReport | undefined,
    head: string
): asserts report is ManualTestReport {
    if (report === undefined) {
        fail(`open delivery requires --manual-test-report with the reviewed head. ${MANUAL_TEST_REPORT_PROMPT}`);
    }
    if (report.head !== head) {
        fail('manual test report is for a different head than the live pull request');
    }
    parseManualTestReport(serializeManualTestReport(report));
}

export function sameDeliveryReceiptKey(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    return (
        left.pullRequest === right.pullRequest &&
        left.head === right.head &&
        left.bodySha256 === right.bodySha256 &&
        left.closingIssue === right.closingIssue
    );
}

export function sameExactDeliveryReceipt(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    if (!sameDeliveryReceiptKey(left, right)) {
        return false;
    }
    if (left.schemaVersion === 1 || right.schemaVersion === 1) {
        return left.schemaVersion === 1 && right.schemaVersion === 1;
    }
    if (left.ciAdmissionMode !== right.ciAdmissionMode || !sameManualTestReport(left, right)) {
        return false;
    }
    if (left.ciAdmissionMode !== 'advisory') {
        return true;
    }
    return left.observedCiState === right.observedCiState;
}

export function sameDeliveryReceiptMode(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    if (!sameDeliveryReceiptKey(left, right)) {
        return false;
    }
    if (left.schemaVersion === 1 || right.schemaVersion === 1) {
        return true;
    }
    return left.ciAdmissionMode === right.ciAdmissionMode;
}

export function sameManualTestReport(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    const leftReport = left.manualTestReport;
    const rightReport = right.manualTestReport;
    if (leftReport === undefined || rightReport === undefined) {
        return leftReport === rightReport;
    }
    return canonicalJson(leftReport) === canonicalJson(rightReport);
}

export function sameReceiptModeAndReport(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    return sameDeliveryReceiptMode(left, right) && sameManualTestReport(left, right);
}

export function receiptHasReport(body: string | undefined): boolean {
    return body !== undefined && parseDeliveryReceipt(body)?.manualTestReport !== undefined;
}
