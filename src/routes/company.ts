import { Router } from 'express';
import { forwardReadRequest } from '../utils/executor';
import { discoverAndStoreOpeningBalances } from '../utils/openingBalances';
import {
  getCompanyInfo,
  getAccountDimensionsReport,
  getAccountBalancesReport,
} from '../utils/reporting';
import { getOpeningBalances, setOpeningBalance, deleteOpeningBalance } from '../db';

const router = Router();
const round2 = (n: number): number => Math.round(n * 100) / 100;

router.get('/company', async (_req, res) => {
  try {
    const company = await getCompanyInfo();
    res.json({ success: true, company });
  } catch (error) {
    console.error('Error fetching company info:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch company information',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

router.get('/accounts', async (_req, res) => {
  try {
    const accounts = await forwardReadRequest('GET', '/accounts', {}, {});
    res.json({ success: true, accounts });
  } catch (error) {
    console.error('Error fetching accounts:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch accounts',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// GET /api/account-dimensions?account=1750
router.get('/account-dimensions', async (req, res) => {
  try {
    const { account } = req.query;

    if (!account) {
      return res.status(400).json({
        success: false,
        error: 'Missing required parameter: account is required',
      });
    }

    const report = await getAccountDimensionsReport(String(account));
    res.json({ success: true, ...report });
  } catch (error) {
    console.error('Error fetching account dimensions:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch account dimensions',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// GET /api/opening-balances
router.get('/opening-balances', async (_req, res) => {
  try {
    const balances = await getOpeningBalances();
    res.json({
      success: true,
      balances,
      total: round2(balances.reduce((sum, b) => sum + b.amount, 0)),
    });
  } catch (error) {
    console.error('Error fetching opening balances:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch opening balances',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// PUT /api/opening-balances/:account  body: { "amount": 2500 }
router.put('/opening-balances/:account', async (req, res) => {
  try {
    const account = String(req.params.account).trim();
    const amount = Number(req.body?.amount);

    if (!account) {
      return res.status(400).json({ success: false, error: 'Account is required' });
    }
    if (!Number.isFinite(amount)) {
      return res.status(400).json({ success: false, error: 'amount must be a finite number' });
    }

    const rounded = round2(amount);
    if (rounded === 0) {
      await deleteOpeningBalance(account);
      return res.json({ success: true, account, amount: 0, removed: true });
    }

    await setOpeningBalance(account, rounded);
    res.json({ success: true, account, amount: rounded });
  } catch (error) {
    console.error('Error saving opening balance:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to save opening balance',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// POST /api/opening-balances/discover  body: { journalId?: number, maxProbes?: number }
router.post('/opening-balances/discover', async (req, res) => {
  try {
    const journalId = req.body?.journalId !== undefined && req.body.journalId !== ''
      ? Number(req.body.journalId)
      : undefined;
    const maxProbes = req.body?.maxProbes !== undefined ? Number(req.body.maxProbes) : undefined;

    if (journalId !== undefined && (!Number.isInteger(journalId) || journalId <= 0)) {
      return res.status(400).json({ success: false, error: 'journalId must be a positive integer' });
    }
    if (maxProbes !== undefined && (!Number.isInteger(maxProbes) || maxProbes <= 0)) {
      return res.status(400).json({ success: false, error: 'maxProbes must be a positive integer' });
    }

    const result = await discoverAndStoreOpeningBalances({ journalId, maxProbes });
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Error discovering opening balances:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to discover opening balances',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// DELETE /api/opening-balances/:account
router.delete('/opening-balances/:account', async (req, res) => {
  try {
    const account = String(req.params.account).trim();
    const removed = await deleteOpeningBalance(account);

    if (!removed) {
      return res.status(404).json({ success: false, error: `No opening balance for account ${account}` });
    }

    res.json({ success: true, account });
  } catch (error) {
    console.error('Error deleting opening balance:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete opening balance',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// GET /api/account-balances?startDate=2024-01-01&endDate=2024-12-31&accounts=1750&includeDimensions=true
router.get('/account-balances', async (req, res) => {
  try {
    const { startDate, endDate, accounts, includeDimensions } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        error: 'Missing required parameters: startDate and endDate are required',
      });
    }

    const accountNumbers = accounts
      ? String(accounts).split(',').map((a) => a.trim()).filter(Boolean)
      : [];

    const report = await getAccountBalancesReport({
      startDate: String(startDate),
      endDate: String(endDate),
      accounts: accountNumbers,
      includeDimensions: includeDimensions === 'true' || includeDimensions === '1',
    });

    res.json({ success: true, ...report });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Invalid startDate')) {
      return res.status(400).json({ success: false, error: error.message });
    }
    console.error('Error calculating account balances:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to calculate account balances',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

export default router;
