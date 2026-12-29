import { memberExpressionGeneration } from './memberExpressionGeneration';
import { clearAdmittedMemberExpression, memberExpressionState } from './memberExpressionState';
import { pendingMemberAdmission } from './pendingMemberAdmission';

export function resetMemberExpressionState(): void {
    memberExpressionGeneration.current += 1;
    memberExpressionState.clear();
    clearAdmittedMemberExpression();
    pendingMemberAdmission.clear();
}
