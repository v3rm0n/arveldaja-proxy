import { forwardReadRequest } from './executor';
import { fetchAllJournals } from './journals';
import { getOpeningBalances } from '../db';

interface Posting {
  id: number;
  accounts_id: number;
  accounts_dimensions_id?: number;
  type: 'D' | 'C' | string;
  amount: number;
  is_deleted?: boolean;
}

interface AccountDimension {
  id: number;
  accounts_id: number;
  title_est: string;
  title_eng: string;
}

interface BalanceTracker {
  openingBalance: number;
  debitChange: number;
  creditChange: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

async function fetchAccountDimensions(): Promise<Map<string, AccountDimension>> {
  const dimensions = await forwardReadRequest('GET', '/account_dimensions', {}, {});
  const dimensionMap = new Map<string, AccountDimension>();

  if (Array.isArray(dimensions)) {
    dimensions.forEach((dim: AccountDimension) => {
      dimensionMap.set(String(dim.id), dim);
    });
  }

  return dimensionMap;
}

function getDimensionName(dimId: number, dimensionMap: Map<string, AccountDimension>): string {
  const dimInfo = dimensionMap.get(String(dimId));
  return dimInfo?.title_est || dimInfo?.title_eng || `Dimension ${dimId}`;
}

export function updateBalance(
  tracker: BalanceTracker,
  posting: Pick<Posting, 'type' | 'amount'>,
  journalDate: Date,
  start: Date,
  end: Date
): void {
  const amount = posting.amount;
  const type = String(posting.type || '').toUpperCase();
  if (type !== 'D' && type !== 'C') return;

  if (journalDate < start) {
    tracker.openingBalance += type === 'D' ? amount : -amount;
  } else if (journalDate <= end) {
    if (type === 'D') {
      tracker.debitChange += amount;
    } else {
      tracker.creditChange += amount;
    }
  }
}

export function calculateBalanceResult(tracker: BalanceTracker) {
  const totalChange = tracker.debitChange - tracker.creditChange;
  return {
    openingBalance: round2(tracker.openingBalance),
    debitChange: round2(tracker.debitChange),
    creditChange: round2(tracker.creditChange),
    totalChange: round2(totalChange),
    closingBalance: round2(tracker.openingBalance + totalChange),
  };
}

export async function getCompanyInfo() {
  const [vatInfo, invoiceInfo, bankAccounts] = await Promise.all([
    forwardReadRequest('GET', '/vat_info', {}, {}),
    forwardReadRequest('GET', '/invoice_info', {}, {}),
    forwardReadRequest('GET', '/bank_accounts', {}, {}),
  ]);

  return {
    name: invoiceInfo?.invoice_company_name || 'Unknown',
    address: invoiceInfo?.address || null,
    email: invoiceInfo?.email || null,
    phone: invoiceInfo?.phone || null,
    fax: invoiceInfo?.fax || null,
    website: invoiceInfo?.webpage || null,
    vatNumber: vatInfo?.vat_number || null,
    taxNumber: vatInfo?.tax_refnumber || null,
    bankAccounts: bankAccounts || [],
    invoiceSettings: {
      emailSubject: invoiceInfo?.invoice_email_subject || null,
      emailBody: invoiceInfo?.invoice_email_body || null,
    },
  };
}

export async function getAccountDimensionsReport(accountId: string) {
  const [dimensionMap, journals] = await Promise.all([
    fetchAccountDimensions(),
    fetchAllJournals(),
  ]);

  const dimensions = new Map<
    number,
    {
      dimensionId: number;
      name: string;
      firstSeenDate: string;
      lastSeenDate: string;
      transactionCount: number;
      totalDebit: number;
      totalCredit: number;
    }
  >();

  for (const journal of journals) {
    if (journal.is_deleted || journal.registered === false) continue;
    const journalDate = journal.effective_date;
    const postings: Posting[] = journal.postings || [];

    for (const posting of postings) {
      if (posting.is_deleted) continue;
      if (String(posting.accounts_id) !== accountId || !posting.accounts_dimensions_id) continue;

      const type = String(posting.type || '').toUpperCase();
      if (type !== 'D' && type !== 'C') continue;

      const dimId = posting.accounts_dimensions_id;
      const amount = parseFloat(String(posting.amount)) || 0;

      if (!dimensions.has(dimId)) {
        dimensions.set(dimId, {
          dimensionId: dimId,
          name: getDimensionName(dimId, dimensionMap),
          firstSeenDate: journalDate,
          lastSeenDate: journalDate,
          transactionCount: 0,
          totalDebit: 0,
          totalCredit: 0,
        });
      }

      const dim = dimensions.get(dimId)!;
      dim.transactionCount++;
      dim.firstSeenDate = journalDate < dim.firstSeenDate ? journalDate : dim.firstSeenDate;
      dim.lastSeenDate = journalDate > dim.lastSeenDate ? journalDate : dim.lastSeenDate;

      if (type === 'D') {
        dim.totalDebit += amount;
      } else {
        dim.totalCredit += amount;
      }
    }
  }

  const result = Array.from(dimensions.values())
    .map((d) => ({
      ...d,
      totalDebit: round2(d.totalDebit),
      totalCredit: round2(d.totalCredit),
      netBalance: round2(d.totalDebit - d.totalCredit),
    }))
    .sort((a, b) => a.dimensionId - b.dimensionId);

  return {
    account: accountId,
    totalDimensions: result.length,
    dimensions: result,
  };
}

export async function getAccountBalancesReport(opts: {
  startDate: string;
  endDate: string;
  accounts?: string[];
  includeDimensions?: boolean;
}) {
  const start = new Date(`${opts.startDate.slice(0, 10)}T00:00:00.000Z`);
  const end = new Date(`${opts.endDate.slice(0, 10)}T23:59:59.999Z`);

  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    throw new Error('Invalid startDate or endDate; expected YYYY-MM-DD');
  }

  const shouldIncludeDimensions = Boolean(opts.includeDimensions);
  const accountNumbers = (opts.accounts || []).map((a) => a.trim()).filter(Boolean);

  const [accountsData, dimensionMap, journals, openingBalanceRows] = await Promise.all([
    forwardReadRequest('GET', '/accounts', {}, {}),
    fetchAccountDimensions(),
    fetchAllJournals(),
    getOpeningBalances(),
  ]);

  const accountMap = new Map<string, any>();
  if (Array.isArray(accountsData)) {
    accountsData.forEach((acc: any) => accountMap.set(String(acc.id), acc));
  }

  const targetAccountNumbers =
    accountNumbers.length > 0 ? accountNumbers : Array.from(accountMap.keys());

  const accountBalances = new Map<string, BalanceTracker>();
  const dimensionBalances = new Map<string, Map<number, BalanceTracker>>();

  targetAccountNumbers.forEach((accNum) => {
    accountBalances.set(accNum, { openingBalance: 0, debitChange: 0, creditChange: 0 });
    if (shouldIncludeDimensions) {
      dimensionBalances.set(accNum, new Map());
    }
  });

  let skippedJournals = 0;
  for (const journal of journals) {
    if (journal.is_deleted || journal.registered === false) continue;
    const journalDate = new Date(journal.effective_date);
    if (isNaN(journalDate.getTime())) {
      skippedJournals++;
      continue;
    }
    const postings: Posting[] = journal.postings || [];

    for (const posting of postings) {
      if (posting.is_deleted) continue;
      const accNum = String(posting.accounts_id);
      if (!accountBalances.has(accNum)) continue;

      const amount = parseFloat(String(posting.amount)) || 0;
      const postingWithAmount = { ...posting, amount };

      updateBalance(accountBalances.get(accNum)!, postingWithAmount, journalDate, start, end);

      if (shouldIncludeDimensions && posting.accounts_dimensions_id) {
        const dimsForAccount = dimensionBalances.get(accNum)!;
        const dimId = posting.accounts_dimensions_id;

        if (!dimsForAccount.has(dimId)) {
          dimsForAccount.set(dimId, { openingBalance: 0, debitChange: 0, creditChange: 0 });
        }

        updateBalance(dimsForAccount.get(dimId)!, postingWithAmount, journalDate, start, end);
      }
    }
  }

  for (const ob of openingBalanceRows) {
    const tracker = accountBalances.get(ob.account);
    if (tracker) {
      tracker.openingBalance += ob.amount;
    }
  }

  const result = targetAccountNumbers.map((accNum) => {
    const acc = accountMap.get(accNum);
    const accountResult: any = {
      accountNumber: accNum,
      accountName: acc?.name_est || acc?.name_eng || 'Unknown',
      ...calculateBalanceResult(accountBalances.get(accNum)!),
    };

    if (shouldIncludeDimensions) {
      const dims = dimensionBalances.get(accNum)!;
      accountResult.dimensions = Array.from(dims.entries())
        .map(([dimId, tracker]) => ({
          dimensionId: dimId,
          name: getDimensionName(dimId, dimensionMap),
          ...calculateBalanceResult(tracker),
        }))
        .sort((a, b) => a.dimensionId - b.dimensionId);
    }

    return accountResult;
  });

  return {
    period: { startDate: opts.startDate, endDate: opts.endDate },
    totalJournalsProcessed: journals.length,
    skippedJournals,
    openingBalancesConfigured: openingBalanceRows.length > 0,
    includeDimensions: shouldIncludeDimensions,
    balances: result,
  };
}
