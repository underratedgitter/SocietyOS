export type PollAudience = 'SOCIETY' | 'BUILDING' | 'OWNERS';
export type PollMode = 'SINGLE' | 'MULTIPLE';

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PollView {
  id: string;
  question: string;
  options: string[];
  mode: PollMode;
  audience: PollAudience;
  buildingId: string | null;
  opensAt: string;
  closesAt: string;
  closedAt: string | null;
  liveResults: boolean;
  status: 'SCHEDULED' | 'OPEN' | 'CLOSED';
  myChoices: number[];
  results: number[] | null;
}

export interface ExpenseView {
  id: string;
  category: string;
  amountMinor: number;
  expenseDate: string;
  vendor: string;
  notes: string | null;
  receiptReference: string | null;
}

export interface ExpenseSummary {
  month: string;
  incomeMinor: number;
  expenseMinor: number;
  balanceMinor: number;
  categories: { category: string; amountMinor: number }[];
}
