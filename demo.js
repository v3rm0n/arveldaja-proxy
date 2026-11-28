#!/usr/bin/env node

/**
 * Demo script to test the e-arveldaja Proxy
 *
 * Demonstrates how clients interact with the proxy:
 * - GET requests pass through (signed by the proxy using .env credentials)
 * - Write requests (POST/PUT/PATCH/DELETE) are captured for human approval
 *
 * If PROXY_AUTH_TOKEN is set on the server, pass it via PROXY_AUTH_TOKEN env var.
 */

const BASE_URL = process.env.PROXY_BASE_URL || 'http://localhost:3000';
const AUTH_TOKEN = process.env.PROXY_AUTH_TOKEN || '';

function authHeaders(extra = {}) {
  return {
    ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
    ...extra,
  };
}

async function demo() {
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║           e-arveldaja Proxy Demo                         ║');
  console.log('╚══════════════════════════════════════════════════════════╝\n');

  // 1. Test reading (passes through to e-Financials)
  console.log('1. Testing READ operation (accounts)...');
  try {
    const readRes = await fetch(`${BASE_URL}/proxy/v1/accounts`, {
      headers: authHeaders(),
    });

    if (readRes.status === 401 || readRes.status === 403) {
      console.log(`   ✓ Read request forwarded to API (returned ${readRes.status} - check .env API credentials)\n`);
    } else if (!readRes.ok) {
      const errData = await readRes.text();
      console.log(`   ⚠ Read returned HTTP ${readRes.status}: ${errData.slice(0, 120)}\n`);
    } else {
      const data = await readRes.json();
      console.log('   ✓ Read successful:', JSON.stringify(data).slice(0, 100) + '...\n');
    }
  } catch (err) {
    console.log('   ✗ Error:', err.message, '\n');
  }

  // 2. Test writing (captured for approval)
  console.log('2. Testing WRITE operation (create journal)...');
  try {
    const writeRes = await fetch(`${BASE_URL}/proxy/v1/journals`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        no: 'DEMO-001',
        effective_date: '2024-01-15',
        description: 'Demo journal entry',
        type: 'MANUAL',
        transactions: [
          {
            debit_account: '6000',
            credit_account: '2030',
            amount: '1000.00',
            description: 'Demo transaction',
          },
        ],
      }),
    });

    const writeData = await writeRes.json();
    if (!writeRes.ok) {
      console.log(`   ✗ Write failed (${writeRes.status}):`, writeData.error || writeData, '\n');
      return;
    }

    console.log('   ✓ Write captured:', writeData.message);
    console.log('   → Change ID:', writeData.changeId);
    console.log('   → Review at:', `${BASE_URL}${writeData.reviewUrl}\n`);

    // 3. Check pending changes
    console.log('3. Checking pending changes...');
    const changesRes = await fetch(`${BASE_URL}/api/changes?status=pending`, {
      headers: authHeaders(),
    });
    const changesData = await changesRes.json();

    if (changesData.success && changesData.changes.length > 0) {
      console.log(`   ✓ Found ${changesData.changes.length} pending change(s)\n`);

      // 4. Show stats
      console.log('4. Getting statistics...');
      const statsRes = await fetch(`${BASE_URL}/api/stats`, {
        headers: authHeaders(),
      });
      const statsData = await statsRes.json();

      if (statsData.success) {
        console.log('   Stats:');
        console.log(`   - Pending:  ${statsData.stats.pending}`);
        console.log(`   - Approved: ${statsData.stats.approved}`);
        console.log(`   - Rejected: ${statsData.stats.rejected}`);
        console.log(`   - Failed:   ${statsData.stats.failed ?? 0}`);
        console.log(`   - Total:    ${statsData.stats.total}\n`);
      }

      console.log('╔══════════════════════════════════════════════════════════╗');
      console.log('║  Open your browser to review the change:                 ║');
      console.log(`║  ${BASE_URL}/review                                       ║`);
      console.log('╚══════════════════════════════════════════════════════════╝\n');
    } else {
      console.log('   ✗ No pending changes found\n');
    }
  } catch (err) {
    console.log('   ✗ Error:', err.message, '\n');
  }
}

demo().catch(console.error);
