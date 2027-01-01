import { memberExpressionGeneration } from './memberExpressionGeneration';
import { admittedMemberExpression, memberExpressionState } from './memberExpressionState';
import { pendingMemberAdmission } from './pendingMemberAdmission';

export function resetMemberExpressionState(): void {
    memberExpressionGeneration.current += 1;
    memberExpressionState.clear();
    admittedMemberExpression.clear();
    pendingMemberAdmission.clear();
}
