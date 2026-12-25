import { describeLsofInspection, lsofInspectionMatch } from './resourceGuardLsofDiagnostics.ts';

function parseLsofFile(
    fields: string[],
    knownTypes: Set<string>,
    pid: number,
    report: (reason: string, detail?: string, pid?: number) => void
): { path?: string; missingType: boolean; inspectionRefusal?: boolean } | undefined {
    const unavailable = (reason: string) => {
        report(reason);
        return undefined;
    };
    // macOS lsof prints descriptors numbered 10000 and above as `*` plus the last three digits,
    // and a refused descriptor table as the `err` pseudo-descriptor.
    if (!/^f(?:\d+|\*\d{3}|cwd|twd|txt|mem|rtd|pd|fp\.|err)$/.test(fields[0] ?? '')) {
        return unavailable('invalid-descriptor');
    }
    const type = fields.find((field) => field.startsWith('t'))?.slice(1);
    const name = fields.find((field) => field.startsWith('n'))?.slice(1);
    if (type !== undefined && !knownTypes.has(type)) {
        return unavailable('unknown-file-type');
    }
    if (
        fields.some((field) => !/^[ftn]/.test(field)) ||
        new Set(fields.map((field) => field[0])).size !== fields.length
    ) {
        return unavailable('invalid-file-fields');
    }
    const inspectionMatch = lsofInspectionMatch(name, type);
    if (inspectionMatch !== undefined) {
        report('file-inspection-diagnostic', describeLsofInspection(pid, fields[0], type, name, inspectionMatch), pid);
        return { missingType: false, inspectionRefusal: true };
    }
    if (fields[0] === 'ferr') {
        return unavailable('invalid-descriptor');
    }
    if (type === undefined && (fields.length !== 2 || name === undefined || name === '')) {
        return unavailable('invalid-file-fields');
    }
    if (type === 'REG' || type === 'DIR' || type === 'LINK') {
        if (name === undefined || !name.startsWith('/')) {
            return unavailable('missing-file-path');
        }
        return { path: name, missingType: false };
    }
    if (type !== undefined && name !== undefined && name.startsWith('/')) {
        return { path: name, missingType: false };
    }
    return { missingType: type === undefined };
}

export function parseLsofCensus(
    output: string,
    report: (reason: string, detail?: string, pid?: number) => void = () => {}
): { pids: Set<number>; files: { pid: number; path: string }[] } | undefined {
    const unavailable = (reason: string) => {
        report(reason);
        return undefined;
    };
    if (!output.endsWith('\0\n')) {
        return unavailable('truncated-record');
    }
    const pids = new Set<number>();
    const files: { pid: number; path: string }[] = [];
    let fileCount = 0;
    let missingType = false;
    let inspectionRefusal = false;
    let currentPid = 0;
    const reportedInspectionPids = new Set<number>();
    const knownTypes = new Set([
        'REG',
        'DIR',
        'LINK',
        'CHR',
        'BLK',
        'FIFO',
        'IPv4',
        'IPv6',
        'unix',
        'PIPE',
        'KQUEUE',
        'NPOLICY',
        'systm',
        'NEXUS',
        'CHAN',
        'PSXSEM',
        'PSXSHM',
    ]);
    for (const set of output.slice(0, -2).split('\0\n')) {
        const fields = set.split('\0');
        const first = fields[0] ?? '';
        if (first.startsWith('p')) {
            if (pids.size > 0 && fileCount === 0) {
                return unavailable('process-without-files');
            }
            const pid = Number(first.slice(1));
            if (!/^p[1-9]\d*$/.test(first) || !Number.isSafeInteger(pid) || fields.length !== 1 || pids.has(pid)) {
                return unavailable('invalid-process-record');
            }
            pids.add(pid);
            currentPid = pid;
            fileCount = 0;
            continue;
        }
        if (pids.size === 0) {
            return unavailable('invalid-descriptor');
        }
        const file = parseLsofFile(fields, knownTypes, currentPid, (reason, detail, pid) => {
            if (reason === 'file-inspection-diagnostic' && pid !== undefined) {
                if (reportedInspectionPids.has(pid)) {
                    return;
                }
                reportedInspectionPids.add(pid);
            }
            report(reason, detail, pid);
        });
        if (file === undefined) {
            return undefined;
        }
        inspectionRefusal ||= file.inspectionRefusal === true;
        missingType ||= file.missingType;
        if (file.path !== undefined) {
            files.push({ pid: currentPid, path: file.path });
        }
        fileCount += 1;
    }
    if (fileCount === 0) {
        return unavailable('process-without-files');
    }
    if (inspectionRefusal) {
        return undefined;
    }
    return missingType ? unavailable('descriptor-type-missing') : { pids, files };
}
