import type {
  AiQuerySummary,
  AiResolutionView,
  AiTargetBinding,
} from './ai-query.types';
export type AiCell = string | number | null;
export interface AiColumn {
  key: string;
  label: string;
}
export interface AiPreview {
  title: string;
  description: string;
  columns: AiColumn[];
  rows: Record<string, AiCell>[];
  total: number;
  changes?: { field: string; before: string | null; after: string | null }[];
  notices?: string[];
}
export type AiActionStatus =
  | 'pending'
  | 'succeeded'
  | 'cancelled'
  | 'expired'
  | 'stale'
  | 'failed';
export interface AiActionView {
  id: string;
  conversationId: string;
  operation: string;
  status: AiActionStatus;
  expiresAt: string;
  createdAt: string;
  preview: AiPreview;
  result?: { message: string; affected?: number };
  page: number;
  pageSize: number;
}
export interface AiMessageView {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'processing' | 'completed' | 'failed';
  requestId: string;
  createdAt: string;
  queryResults?: AiQuerySummary[];
  resolution?: AiResolutionView;
  actionId?: string;
  exportColumns?: AiColumn[];
  importId?: string;
  importName?: string;
  importTotal?: number;
}
export const AI_EXPORT_COLUMNS = [
  { key: 'phone', label: 'Số điện thoại' },
  { key: 'imsi', label: 'IMSI' },
  { key: 'internalImsi', label: 'IMSI nội bộ' },
  { key: 'simCode', label: 'Mã SIM' },
  { key: 'groupName', label: 'Nhóm thuê bao' },
  { key: 'simGroups', label: 'Nhóm nội bộ' },
  { key: 'contract', label: 'Mã hợp đồng' },
  { key: 'ratingPlan', label: 'Gói cước' },
  { key: 'usedMB', label: 'Dung lượng đã dùng (MB)' },
  { key: 'activated', label: 'Ngày sử dụng đầu tiên' },
  { key: 'vinaphoneActivatedAt', label: 'Ngày kích hoạt Vinaphone' },
  { key: 'vinaphoneStatus', label: 'Trạng thái Vinaphone' },
  { key: 'status', label: 'Trạng thái nội bộ' },
  { key: 'sogMembership', label: 'Loại gói cước' },
  { key: 'sogMembers', label: 'Thuê bao thành viên' },
  { key: 'note', label: 'Ghi chú' },
] as const;
export type AiExportColumnKey = (typeof AI_EXPORT_COLUMNS)[number]['key'];
export interface AiSimFilters {
  status?: number;
  vinaphoneStatus?: number;
  productCode?: string;
  contractCode?: string;
  ratingPlanId?: number;
  simType?: 0 | 1;
  systemStatus?: string;
  sogIsOwner?: boolean;
}
export type AiExportScope =
  | { type: 'all' }
  | { type: 'group'; target: string }
  | { type: 'simCode'; target: string }
  | { type: 'identifiers'; identifiers: string[] }
  | { type: 'filters'; filters: AiSimFilters }
  | { type: 'import'; importId: string };
export type AiSelection =
  | { type: 'group'; target: string }
  | { type: 'import'; importId: string };
export interface AiTurnContext {
  /** Server-only continuation evidence; never used to authorize a command. */
  queryUserText?: string;
  monthSourceMessageId?: string;
  userText?: string;
  bindings?: AiTargetBinding[];
  conversationId: string;
  importId?: string;
  importName?: string;
  importTotal?: number;
}
export type AiCommand =
  | {
      operation: 'create_group' | 'create_sim_code';
      name: string;
      description?: string;
      identifiers?: string[];
      selection?: AiSelection;
    }
  | {
      operation: 'update_group' | 'update_sim_code';
      target: string;
      name?: string;
      description?: string;
    }
  | { operation: 'delete_group' | 'delete_sim_code'; target: string }
  | {
      operation:
        | 'add_group_sims'
        | 'remove_group_sims'
        | 'assign_sim_code'
        | 'unassign_sim_code';
      target: string;
      identifiers?: string[];
      selection?: AiSelection;
    }
  | {
      operation: 'set_sim_status';
      identifiers?: string[];
      selection?: AiSelection;
      status: number;
    }
  | {
      operation: 'export_sims';
      columns: AiExportColumnKey[];
      scope: AiExportScope;
    };
export type AiOperation = AiCommand['operation'];
/** Server-resolved immutable target scope, stored with the action. No account input. */
export interface ResolvedAiCommand {
  operation: AiOperation;
  targetId?: string;
  simIds: string[];
  inputCount: number;
  name?: string;
  description?: string;
  status?: number;
  columns?: AiExportColumnKey[];
  scopeDescription?: string;
  sourceGroupId?: string;
  sourceImportId?: string;
}
export interface PreparedAction {
  command: ResolvedAiCommand;
  preview: AiPreview;
  snapshot: string;
}
export interface ExportPayload {
  columns: AiColumn[];
  rows: Record<string, AiCell>[];
  total: number;
  exportedAt: string;
}
