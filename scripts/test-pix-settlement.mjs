import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = path.join(ROOT, '.tmp-pix-tests');

function compileApiForTests() {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  const inputs = [
    'api/_lib/crypto.ts',
    'api/_lib/supabaseAdmin.ts',
    'api/_lib/providers/types.ts',
    'api/_lib/providers/sicrediPix.ts',
    'api/_lib/notifyWhatsApp.ts',
    'api/_lib/settleOrder.ts',
    'api/_lib/reconcilePix.ts',
    'api/pix/webhook.ts',
  ].map((p) => path.join(ROOT, p));

  execFileSync(
    process.execPath,
    [
      tscBin,
      '--outDir',
      TMP_DIR,
      '--rootDir',
      path.join(ROOT, 'api'),
      '--target',
      'es2022',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      '--esModuleInterop',
      '--skipLibCheck',
      '--strict',
      ...inputs,
    ],
    { cwd: ROOT, stdio: 'pipe' }
  );

  // Node ESM precisa de {"type":"module"} se não herdar do pai, mas já herda do package.json raiz.
}

function createInMemorySupabase(seed = {}, hooks = {}) {
  const db = {
    pix_charges: structuredClone(seed.pix_charges || []),
    orders: structuredClone(seed.orders || []),
    financial_transactions: structuredClone(seed.financial_transactions || []),
    payment_gateways: structuredClone(seed.payment_gateways || []),
    clients: structuredClone(seed.clients || []),
  };

  function matchFilters(row, filters) {
    for (const f of filters) {
      const val = row[f.col];
      if (f.op === 'eq' && val !== f.val) return false;
      if (f.op === 'neq' && val === f.val) return false;
      if (f.op === 'in' && !(Array.isArray(f.val) && f.val.includes(val))) return false;
      if (f.op === 'is') {
        if (f.val === null && val !== null && val !== undefined) return false;
        if (f.val !== null && val !== f.val) return false;
      }
      if (f.op === 'gte' && !(String(val || '') >= String(f.val))) return false;
      if (f.op === 'ilike') {
        const needle = String(f.val || '').replace(/%/g, '').toLowerCase();
        if (!String(val || '').toLowerCase().includes(needle)) return false;
      }
    }
    return true;
  }

  function makeBuilder(table) {
    const state = {
      mode: 'select',
      filters: [],
      patch: null,
      insertRows: null,
      orderCol: null,
      orderAsc: true,
      limitN: null,
      expectSingle: null,
    };

    const execute = async () => {
      const rows = db[table];
      if (!rows) {
        return { data: null, error: { message: `Tabela desconhecida: ${table}` } };
      }

      if (state.mode === 'insert') {
        if (hooks.onInsert) {
          const err = hooks.onInsert(table, state.insertRows, db);
          if (err) return { data: null, error: { message: err } };
        }
        const inserted = state.insertRows.map((r) => ({
          id: r.id || crypto.randomUUID(),
          ...structuredClone(r),
        }));
        rows.push(...inserted);
        const out =
          state.expectSingle === 'single'
            ? inserted[0]
            : state.expectSingle === 'maybeSingle'
            ? inserted[0] || null
            : inserted;
        return { data: out, error: null };
      }

      if (state.mode === 'update') {
        const matched = rows.filter((r) => matchFilters(r, state.filters));
        if (hooks.onUpdate) {
          const err = hooks.onUpdate(table, state.patch, matched, db);
          if (err) return { data: null, error: { message: err } };
        }
        for (const r of matched) {
          Object.assign(r, structuredClone(state.patch));
        }
        const cloned = matched.map((r) => structuredClone(r));
        const out =
          state.expectSingle === 'single'
            ? cloned[0]
            : state.expectSingle === 'maybeSingle'
            ? cloned[0] || null
            : cloned;
        return { data: out, error: null };
      }

      let result = rows.filter((r) => matchFilters(r, state.filters)).map((r) => structuredClone(r));
      if (state.orderCol) {
        result.sort((a, b) => {
          const av = String(a[state.orderCol] || '');
          const bv = String(b[state.orderCol] || '');
          return state.orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (typeof state.limitN === 'number') {
        result = result.slice(0, state.limitN);
      }

      if (state.expectSingle === 'maybeSingle') {
        return { data: result[0] || null, error: null };
      }
      if (state.expectSingle === 'single') {
        if (!result[0]) return { data: null, error: { message: 'Row not found' } };
        return { data: result[0], error: null };
      }
      return { data: result, error: null };
    };

    const builder = {
      select() {
        return builder;
      },
      insert(payload) {
        state.mode = 'insert';
        state.insertRows = Array.isArray(payload) ? payload : [payload];
        return builder;
      },
      update(patch) {
        state.mode = 'update';
        state.patch = patch;
        return builder;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return builder;
      },
      neq(col, val) {
        state.filters.push({ op: 'neq', col, val });
        return builder;
      },
      in(col, val) {
        state.filters.push({ op: 'in', col, val });
        return builder;
      },
      is(col, val) {
        state.filters.push({ op: 'is', col, val });
        return builder;
      },
      gte(col, val) {
        state.filters.push({ op: 'gte', col, val });
        return builder;
      },
      ilike(col, val) {
        state.filters.push({ op: 'ilike', col, val });
        return builder;
      },
      order(col, opts = {}) {
        state.orderCol = col;
        state.orderAsc = opts.ascending !== false;
        return builder;
      },
      limit(n) {
        state.limitN = n;
        return builder;
      },
      maybeSingle() {
        state.expectSingle = 'maybeSingle';
        return execute();
      },
      single() {
        state.expectSingle = 'single';
        return execute();
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      },
    };

    return builder;
  }

  return {
    db,
    admin: {
      from(table) {
        return makeBuilder(table);
      },
    },
  };
}

async function runTests() {
  compileApiForTests();

  try {
    const settleMod = await import(pathToFileURL(path.join(TMP_DIR, '_lib', 'settleOrder.js')).href);
    const reconcileMod = await import(pathToFileURL(path.join(TMP_DIR, '_lib', 'reconcilePix.js')).href);
    const webhookMod = await import(pathToFileURL(path.join(TMP_DIR, 'pix', 'webhook.js')).href);
    const adminMod = await import(pathToFileURL(path.join(TMP_DIR, '_lib', 'supabaseAdmin.js')).href);

    const { settleBordaChargeWithDeps, parseOrderMetadata } = settleMod;
    const { reconcilePixChargesCore, ensureBordaWebhookHealthy, resolveDirectBordaWebhookUrl, isDirectBordaWebhookUrl } = reconcileMod;
    const { processWebhookPixList } = webhookMod;
    const { readJsonBody } = adminMod;

    let passed = 0;
    const testCase = async (name, fn) => {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    };

    console.log('\nExecutando suite isolada Pix Sicredi (BORDA-AI):');

    // Teste 1: Pagamento integral de pedido único
    await testCase('1. Pagamento integral de pedido único baixa pedido, lança caixa e notifica 1x', async () => {
      const notifications = [];
      const cancelled = [];
      const { db, admin } = createInMemorySupabase({
        clients: [{ id: 'cli-1', name: 'Pamela', phone: '19999990001' }],
        orders: [
          {
            id: 'ord-1',
            user_id: 'usr-1',
            order_number: 1200,
            total_amount: 54,
            payment_status: 'pending',
            payment_method: 'pix',
            notes: 'Obs do cliente',
            client_id: 'cli-1',
          },
        ],
        pix_charges: [
          {
            id: 'chg-1',
            user_id: 'usr-1',
            gateway_id: 'gw-1',
            order_id: 'ord-1',
            order_ids: ['ord-1'],
            transaction_ids: [],
            client_id: 'cli-1',
            txid: 'BORDA_FULL_1',
            amount: 54,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const res = await settleBordaChargeWithDeps(
        { txid: 'BORDA_FULL_1', e2eid: 'E2E_FULL_1', paidAmount: 54, paidAt: '2026-12-14T15:00:00.000Z' },
        {
          admin,
          notify: async (n) => notifications.push(n),
          cancelCharge: async (_gw, txid) => {
            cancelled.push(txid);
            return true;
          },
        }
      );

      assert.equal(res.settled, true);
      assert.equal(res.alreadySettled, false);
      assert.equal(res.reconciledAlreadyPaid, false);
      assert.equal(res.insertedFinancialTx, true);
      assert.equal(res.notified, true);
      assert.equal(db.orders[0].payment_status, 'paid');
      assert.equal(db.pix_charges[0].status, 'CONCLUIDA');
      assert.ok(db.pix_charges[0].settled_at);
      assert.equal(db.financial_transactions.length, 1);
      assert.equal(db.financial_transactions[0].category, 'Venda de Bordado');
      assert.equal(db.financial_transactions[0].amount, 54);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].isSignal, false);
      assert.equal(cancelled.length, 0);
    });

    // Teste 2: Pagamento parcial / sinal
    await testCase('2. Pagamento parcial (sinal) marca half_paid, grava depositAmount e lança Sinal de Pedido', async () => {
      const notifications = [];
      const { db, admin } = createInMemorySupabase({
        clients: [{ id: 'cli-2', name: 'Janaina', phone: '19999990002' }],
        orders: [
          {
            id: 'ord-2',
            user_id: 'usr-1',
            order_number: 1243,
            total_amount: 200,
            payment_status: 'pending',
            payment_method: 'pix',
            notes: null,
            client_id: 'cli-2',
          },
        ],
        pix_charges: [
          {
            id: 'chg-2',
            user_id: 'usr-1',
            order_id: 'ord-2',
            order_ids: ['ord-2'],
            transaction_ids: [],
            client_id: 'cli-2',
            txid: 'BORDA_SIG_1',
            amount: 80,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const res = await settleBordaChargeWithDeps(
        { txid: 'BORDA_SIG_1', e2eid: 'E2E_SIG_1', paidAmount: 80, paidAt: '2026-12-14T15:05:00.000Z' },
        {
          admin,
          notify: async (n) => notifications.push(n),
          cancelCharge: async () => true,
        }
      );

      assert.equal(res.settled, true);
      assert.equal(db.orders[0].payment_status, 'half_paid');
      const { metadata } = parseOrderMetadata(db.orders[0].notes);
      assert.equal(metadata.depositAmount, 80);
      assert.equal(db.financial_transactions.length, 1);
      assert.equal(db.financial_transactions[0].category, 'Sinal de Pedido');
      assert.equal(db.financial_transactions[0].amount, 80);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].isSignal, true);
      assert.equal(notifications[0].remainingAmount, 120);
    });

    // Teste 3: Segundo pagamento quitando pedido half_paid + cancelando cobrança antiga
    await testCase('3. Segundo pagamento quita pedido half_paid e cancela cobrança ATIVA antiga', async () => {
      const cancelled = [];
      const { db, admin } = createInMemorySupabase({
        orders: [
          {
            id: 'ord-3',
            user_id: 'usr-1',
            order_number: 1250,
            total_amount: 200,
            payment_status: 'half_paid',
            payment_method: 'pix',
            notes: '<!--PAYMENT_METADATA:{"depositAmount":80,"history":[]}-->',
            client_id: 'cli-3',
          },
        ],
        pix_charges: [
          {
            id: 'chg-3-old',
            user_id: 'usr-1',
            order_id: 'ord-3',
            order_ids: ['ord-3'],
            transaction_ids: [],
            txid: 'BORDA_OLD_ATIVA',
            amount: 200,
            status: 'ATIVA',
            settled_at: null,
          },
          {
            id: 'chg-3-new',
            user_id: 'usr-1',
            order_id: 'ord-3',
            order_ids: ['ord-3'],
            transaction_ids: [],
            txid: 'BORDA_REM_120',
            amount: 120,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const res = await settleBordaChargeWithDeps(
        { txid: 'BORDA_REM_120', e2eid: 'E2E_REM_120', paidAmount: 120, paidAt: '2026-12-14T15:10:00.000Z' },
        {
          admin,
          notify: async () => {},
          cancelCharge: async (_gw, txid) => {
            cancelled.push(txid);
            return true;
          },
        }
      );

      assert.equal(res.settled, true);
      assert.equal(db.orders[0].payment_status, 'paid');
      assert.equal(db.financial_transactions.length, 1);
      assert.equal(db.financial_transactions[0].amount, 120);
      assert.deepEqual(cancelled, ['BORDA_OLD_ATIVA']);
      assert.equal(db.pix_charges[0].status, 'REMOVIDA_PELO_USUARIO_RECEBEDOR');
      assert.equal(db.pix_charges[1].status, 'CONCLUIDA');
    });

    // Teste 4: Pedido já baixado manualmente pela GERENTE (cenário crítico 11–14/12)
    await testCase('4. Pedido já baixado manualmente (GERENTE) marca pix_charges CONCLUIDA sem duplicar caixa nem WhatsApp', async () => {
      const notifications = [];
      const { db, admin } = createInMemorySupabase({
        orders: [
          {
            id: 'ord-4',
            user_id: 'usr-1',
            order_number: 1254,
            total_amount: 337.48,
            payment_status: 'paid',
            payment_method: 'pix',
            notes: '<!--PAYMENT_METADATA:{"paidByOperator":"GERENTE","paidAt":"2026-12-11T16:21:00.000Z"}-->',
            client_id: 'cli-4',
          },
        ],
        financial_transactions: [
          {
            id: 'ft-manual-1',
            user_id: 'usr-1',
            order_id: 'ord-4',
            type: 'income',
            amount: 337.48,
            status: 'paid',
            notes: '{"operator":"GERENTE"}',
          },
        ],
        pix_charges: [
          {
            id: 'chg-4',
            user_id: 'usr-1',
            order_id: 'ord-4',
            order_ids: ['ord-4'],
            transaction_ids: [],
            txid: 'BORDAKrMsU4aVRH4IuheCMPKCWnYxf2r',
            amount: 337.48,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const res = await settleBordaChargeWithDeps(
        {
          txid: 'BORDAKrMsU4aVRH4IuheCMPKCWnYxf2r',
          e2eid: 'E2E_GERENTE_1254',
          paidAmount: 337.48,
          paidAt: '2026-12-11T16:20:00.000Z',
        },
        {
          admin,
          notify: async (n) => notifications.push(n),
          cancelCharge: async () => true,
        }
      );

      assert.equal(res.settled, true);
      assert.equal(res.alreadySettled, false);
      assert.equal(res.reconciledAlreadyPaid, true);
      assert.equal(res.insertedFinancialTx, false);
      assert.equal(res.notified, false);
      assert.equal(db.pix_charges[0].status, 'CONCLUIDA');
      assert.equal(db.pix_charges[0].e2eid, 'E2E_GERENTE_1254');
      assert.ok(db.pix_charges[0].settled_at);
      assert.equal(db.financial_transactions.length, 1); // Nenhuma duplicata!
      assert.equal(notifications.length, 0); // Nenhum WhatsApp duplicado!
    });

    // Teste 5: Idempotência em chamada duplicada
    await testCase('5. Idempotência: segunda execução do mesmo txid retorna alreadySettled=true sem efeitos colaterais', async () => {
      const notifications = [];
      const { db, admin } = createInMemorySupabase({
        orders: [
          {
            id: 'ord-5',
            user_id: 'usr-1',
            order_number: 1260,
            total_amount: 100,
            payment_status: 'pending',
            payment_method: 'pix',
            notes: '',
          },
        ],
        pix_charges: [
          {
            id: 'chg-5',
            user_id: 'usr-1',
            order_id: 'ord-5',
            order_ids: ['ord-5'],
            transaction_ids: [],
            txid: 'BORDA_IDEM_1',
            amount: 100,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const deps = {
        admin,
        notify: async (n) => notifications.push(n),
        cancelCharge: async () => true,
      };
      const first = await settleBordaChargeWithDeps({ txid: 'BORDA_IDEM_1', e2eid: 'E2E_IDEM_1', paidAmount: 100 }, deps);
      const second = await settleBordaChargeWithDeps({ txid: 'BORDA_IDEM_1', e2eid: 'E2E_IDEM_1', paidAmount: 100 }, deps);

      assert.equal(first.alreadySettled, false);
      assert.equal(second.settled, true);
      assert.equal(second.alreadySettled, true);
      assert.equal(db.financial_transactions.length, 1);
      assert.equal(notifications.length, 1);
    });

    // Teste 6: Lote multi-pedidos misto (1 já paid + 1 pending)
    await testCase('6. Lote multi-pedidos (1 já pago + 1 pendente) lança no caixa apenas o valor do pendente', async () => {
      const { db, admin } = createInMemorySupabase({
        orders: [
          {
            id: 'ord-6a',
            user_id: 'usr-1',
            order_number: 1261,
            total_amount: 100,
            payment_status: 'paid',
            payment_method: 'pix',
            notes: '',
          },
          {
            id: 'ord-6b',
            user_id: 'usr-1',
            order_number: 1262,
            total_amount: 150,
            payment_status: 'pending',
            payment_method: 'pix',
            notes: '',
          },
        ],
        pix_charges: [
          {
            id: 'chg-6',
            user_id: 'usr-1',
            order_id: 'ord-6a',
            order_ids: ['ord-6a', 'ord-6b'],
            transaction_ids: [],
            txid: 'BORDA_BATCH_MIX',
            amount: 250,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const res = await settleBordaChargeWithDeps(
        { txid: 'BORDA_BATCH_MIX', e2eid: 'E2E_BATCH_MIX', paidAmount: 250 },
        { admin, notify: async () => {}, cancelCharge: async () => true }
      );

      assert.equal(res.reconciledAlreadyPaid, false);
      assert.equal(db.orders[1].payment_status, 'paid');
      assert.equal(db.financial_transactions.length, 1);
      assert.equal(db.financial_transactions[0].amount, 150);
    });

    // Teste 7: Parcela de acordo quitando pedido vinculado
    await testCase('7. Parcela de acordo (transaction_ids) quita parcela e liquida pedido vinculado ao fechar acordo', async () => {
      const notifications = [];
      const { db, admin } = createInMemorySupabase({
        orders: [
          {
            id: 'ord-7',
            user_id: 'usr-1',
            order_number: 1263,
            total_amount: 300,
            payment_status: 'in_agreement',
            payment_method: 'pix',
            notes: '<!--PAYMENT_METADATA:{"agreementId":"agr-77","depositAmount":100}-->',
          },
        ],
        financial_transactions: [
          {
            id: 'tx-7-1',
            user_id: 'usr-1',
            type: 'income',
            amount: 100,
            status: 'paid',
            description: 'Parcela 1/2',
            notes: '{"agreementId":"agr-77"}',
          },
          {
            id: 'tx-7-2',
            user_id: 'usr-1',
            type: 'income',
            amount: 100,
            status: 'pending',
            description: 'Parcela 2/2',
            notes: '{"agreementId":"agr-77","clientName":"Carlos","clientPhone":"19999990007"}',
          },
        ],
        pix_charges: [
          {
            id: 'chg-7',
            user_id: 'usr-1',
            order_id: null,
            order_ids: [],
            transaction_ids: ['tx-7-2'],
            txid: 'BORDA_PARC_2',
            amount: 100,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const res = await settleBordaChargeWithDeps(
        { txid: 'BORDA_PARC_2', e2eid: 'E2E_PARC_2', paidAmount: 100 },
        { admin, notify: async (n) => notifications.push(n), cancelCharge: async () => true }
      );

      assert.equal(res.settled, true);
      assert.equal(db.financial_transactions[1].status, 'paid');
      assert.equal(db.orders[0].payment_status, 'paid');
      const { metadata } = parseOrderMetadata(db.orders[0].notes);
      assert.ok(metadata.agreementSettledAt);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].isInstallment, true);
    });

    // Teste 8: Falha no update de orders mantém status ATIVA e settled_at null até retry
    await testCase('8. Atomicidade: erro ao atualizar pedido mantém pix_charges ATIVA/settled_at=null e retry recupera', async () => {
      let shouldFailOrderUpdate = true;
      const { db, admin } = createInMemorySupabase(
        {
          orders: [
            {
              id: 'ord-8',
              user_id: 'usr-1',
              order_number: 1264,
              total_amount: 90,
              payment_status: 'pending',
              payment_method: 'pix',
              notes: '',
            },
          ],
          pix_charges: [
            {
              id: 'chg-8',
              user_id: 'usr-1',
              order_id: 'ord-8',
              order_ids: ['ord-8'],
              transaction_ids: [],
              txid: 'BORDA_ATOMIC_1',
              amount: 90,
              status: 'ATIVA',
              settled_at: null,
            },
          ],
        },
        {
          onUpdate(table) {
            if (table === 'orders' && shouldFailOrderUpdate) {
              return 'Transient DB timeout on orders';
            }
            return null;
          },
        }
      );

      await assert.rejects(
        () =>
          settleBordaChargeWithDeps(
            { txid: 'BORDA_ATOMIC_1', e2eid: 'E2E_ATOMIC_1', paidAmount: 90 },
            { admin, notify: async () => {}, cancelCharge: async () => true }
          ),
        /Transient DB timeout on orders/
      );

      assert.equal(db.pix_charges[0].status, 'ATIVA');
      assert.equal(db.pix_charges[0].settled_at, null);
      assert.equal(db.pix_charges[0].e2eid, 'E2E_ATOMIC_1');

      shouldFailOrderUpdate = false;
      const retried = await settleBordaChargeWithDeps(
        { txid: 'BORDA_ATOMIC_1', e2eid: 'E2E_ATOMIC_1', paidAmount: 90 },
        { admin, notify: async () => {}, cancelCharge: async () => true }
      );
      assert.equal(retried.settled, true);
      assert.equal(db.pix_charges[0].status, 'CONCLUIDA');
      assert.ok(db.pix_charges[0].settled_at);
      assert.equal(db.orders[0].payment_status, 'paid');
    });

    // Teste 9: Isolamento de lote no webhook (1 item falha, outro item baixa e retorna errors para HTTP 500)
    await testCase('9. Webhook batch isolation: item 1 falha mas item 2 é baixado e erro é reportado para retry', async () => {
      const { db, admin } = createInMemorySupabase({
        orders: [
          { id: 'ord-9a', user_id: 'usr-1', order_number: 1265, total_amount: 50, payment_status: 'pending', notes: '' },
          { id: 'ord-9b', user_id: 'usr-1', order_number: 1266, total_amount: 60, payment_status: 'pending', notes: '' },
        ],
        pix_charges: [
          {
            id: 'chg-9a',
            user_id: 'usr-1',
            order_id: 'ord-9a',
            order_ids: ['ord-9a'],
            transaction_ids: [],
            txid: 'BORDA_WH_ERR',
            amount: 50,
            status: 'ATIVA',
            settled_at: null,
          },
          {
            id: 'chg-9b',
            user_id: 'usr-1',
            order_id: 'ord-9b',
            order_ids: ['ord-9b'],
            transaction_ids: [],
            txid: 'BORDA_WH_OK',
            amount: 60,
            status: 'ATIVA',
            settled_at: null,
          },
        ],
      });

      const result = await processWebhookPixList(
        [
          { endToEndId: 'E2E_9A', txid: 'BORDA_WH_ERR', valor: '50.00', horario: '2026-12-14T15:20:00Z' },
          { endToEndId: 'E2E_9B', txid: 'BORDA_WH_OK', valor: '60.00', horario: '2026-12-14T15:20:05Z' },
        ],
        {
          admin,
          getCharge: async (_gw, txid) => {
            if (txid === 'BORDA_WH_ERR') {
              throw new Error('mTLS socket hang up');
            }
            return {
              txid,
              status: 'CONCLUIDA',
              pixCopiaECola: null,
              location: null,
              paid: true,
              e2eid: 'E2E_9B',
              paidAt: '2026-12-14T15:20:05Z',
              paidAmount: 60,
              payerName: 'Maria',
              payerDocument: null,
              raw: {},
            };
          },
          settle: (inp) =>
            settleBordaChargeWithDeps(inp, {
              admin,
              notify: async () => {},
              cancelCharge: async () => true,
            }),
        }
      );

      assert.equal(result.processed, 1);
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0].txid, 'BORDA_WH_ERR');
      assert.equal(db.pix_charges[0].status, 'ATIVA');
      assert.equal(db.pix_charges[1].status, 'CONCLUIDA');
      assert.equal(db.orders[1].payment_status, 'paid');
    });

    // Teste 10: Deduplicação por chave compartilhada + auto-cura de webhook + Buffer body parsing
    await testCase('10. Reconcile deduplica 2 usuários na mesma chave CNPJ, auto-cura webhook antigo e baixa pendentes', async () => {
      let listReceivedCalls = 0;
      const registeredUrls = [];
      const { db, admin } = createInMemorySupabase({
        payment_gateways: [
          {
            id: 'gw-a',
            user_id: 'usr-a',
            provider: 'sicredi_pix',
            environment: 'production',
            pix_key: '16659675000187',
            is_active: true,
            secrets_encrypted: null,
            webhook_url: 'https://iadirect.com.br/api/pix/webhook?secret=***',
          },
          {
            id: 'gw-b',
            user_id: 'usr-b',
            provider: 'sicredi_pix',
            environment: 'production',
            pix_key: '16659675000187',
            is_active: true,
            secrets_encrypted: null,
            webhook_url: 'https://iadirect.com.br/api/pix/webhook?secret=***',
          },
        ],
        orders: [
          {
            id: 'ord-10',
            user_id: 'usr-b',
            order_number: 1270,
            total_amount: 240,
            payment_status: 'pending',
            notes: '',
          },
        ],
        pix_charges: [
          {
            id: 'chg-10',
            user_id: 'usr-b',
            gateway_id: 'gw-b',
            order_id: 'ord-10',
            order_ids: ['ord-10'],
            transaction_ids: [],
            txid: 'BORDA_REC_10',
            amount: 240,
            status: 'ATIVA',
            settled_at: null,
            created_at: new Date().toISOString(),
          },
        ],
      });

      const report = await reconcilePixChargesCore({
        hoursBack: 168,
        autoHealWebhook: true,
        verifyStaleOpenChargesLimit: 5,
        deps: {
          admin,
          getWebhook: async () => ({
            configured: true,
            webhookUrl: 'https://iadirect.com.br/api/pix/webhook?secret=old',
            status: 200,
          }),
          registerWebhook: async (_gw, url) => {
            registeredUrls.push(url);
            return { ok: true };
          },
          listReceived: async () => {
            listReceivedCalls++;
            return [
              { endToEndId: 'E2E_REC_10', txid: 'BORDA_REC_10', valor: '240.00', horario: '2026-12-14T14:10:00Z' },
            ];
          },
          getCharge: async (_gw, txid) => ({
            txid,
            status: 'ATIVA',
            pixCopiaECola: null,
            location: null,
            paid: false,
            e2eid: null,
            paidAt: null,
            paidAmount: null,
            payerName: null,
            payerDocument: null,
            raw: {},
          }),
          settle: (inp) =>
            settleBordaChargeWithDeps(inp, {
              admin,
              notify: async () => {},
              cancelCharge: async () => true,
            }),
        },
      });

      assert.equal(report.ok, true);
      assert.equal(listReceivedCalls, 1); // Deduplicado para os 2 usuários!
      assert.equal(registeredUrls.length, 1);
      assert.ok(isDirectBordaWebhookUrl(registeredUrls[0]));
      assert.equal(report.webhookHealth[0].healed, true);
      assert.equal(report.settledCount, 1);
      assert.equal(db.orders[0].payment_status, 'paid');
      assert.equal(db.payment_gateways[0].webhook_url, resolveDirectBordaWebhookUrl().maskedUrl);
      assert.equal(db.payment_gateways[1].webhook_url, resolveDirectBordaWebhookUrl().maskedUrl);

      // Validação bônus: readJsonBody aceita Buffer
      const parsedBuf = readJsonBody({ body: Buffer.from('{"pix":[{"txid":"BORDA1"}]}', 'utf8') });
      assert.equal(parsedBuf.pix[0].txid, 'BORDA1');
      assert.equal(ensureBordaWebhookHealthy !== undefined, true);
    });

    console.log(`\nTodas as ${passed}/10 verificacoes isoladas passaram!\n`);
  } finally {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('\nFalha nos testes isolados Pix:', err);
  process.exit(1);
});
