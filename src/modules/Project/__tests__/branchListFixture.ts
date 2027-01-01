function branchRecordFixture(branchId: string, name: string, rootDocId: string, sourceBranchId: string | null) {
    return { branchId, name, rootDocId, sourceBranchId, createdAt: 100, createdFromHeads: [], note: '' };
}

/** A branch list with Main open, followed by one unopened branch for each name. */
export function branchListFixture(...names: string[]) {
    const others = names.map((name) => {
        const branchId = name.toLowerCase().replaceAll(' ', '-');
        return branchRecordFixture(branchId, name, `branch_${branchId}`, 'main');
    });
    return { activeBranchId: 'main', branches: [branchRecordFixture('main', 'Main', 'root', null), ...others] };
}
