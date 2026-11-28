export type ChangeStatus = 'pending' | 'approved' | 'rejected' | 'failed';

export interface Changeset {
  id: string;
  name: string;
  description?: string;
  status: ChangeStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface ChangesetSummary extends Changeset {
  changesCount: number;
  pendingCount: number;
  approvedCount: number;
  rejectedCount: number;
  failedCount: number;
  methodCounts: Record<string, number>;
  totalAmount: number | null;
  hasUnbalanced: boolean;
}

export interface PendingChange {
  id: string;
  changesetId?: string;
  method: string;
  path: string;
  originalUrl: string;
  headers: Record<string, string>;
  body: string | null;
  query: Record<string, string>;
  status: ChangeStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  response: string | null;
  error: string | null;
  rejectionReason?: string | null;
  apiBaseUrl?: string | null;
}

export interface JournalEntry {
  id: number;
  no: string;
  effective_date: string;
  description: string;
  type: 'MANUAL' | 'OTHER';
  status: 'REGISTERED' | 'INVALID' | 'PENDING';
  transactions: TransactionLine[];
}

export interface TransactionLine {
  id: number;
  debit_account: string;
  credit_account: string;
  amount: string;
  description: string;
  client_id: number | null;
}

// Account balance carried into e-arveldaja when bookkeeping was started there.
// The e-Financials API does not expose these, so the proxy stores them locally
// and adds them on top of journal-derived balances. Positive = debit balance
// (assets), negative = credit balance (liabilities/equity).
export interface OpeningBalance {
  account: string;
  amount: number;
  updatedAt: string;
}

export interface ApiCredentials {
  apiKeyId: string;
  apiKeyPublic: string;
  apiKeyPassword: string;
  baseUrl: string;
}
