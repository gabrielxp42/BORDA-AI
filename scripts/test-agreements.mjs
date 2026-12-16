import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = path.join(ROOT, '.tmp-agreement-tests');

async function bundleServicesForTests() {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const entryPath = path.join(TMP_DIR, 'entry.ts');
  fs.writeFileSync(
    entryPath,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'utils', 'paymentHelper.ts'))};\n` +
      `export * from ${JSON.stringify(path.join(ROOT, 'src', 'services', 'installmentService.ts'))};\n`,
    'utf8'
  );

  const outFile = path.join(TMP_DIR, 'bundle.mjs');
  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    plugins: [
      {
        name: 'alias-and-supabase-stub',
        setup(build) {
          build.onResolve({ filter: /^@\/integrations\/supabase\/client$/ }, () => ({
            path: 'supabase-stub',
            namespace: 'supabase-stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'supabase-stub' }, () => ({
            contents: `export const supabase = { from() { throw new Error('Direct supabase stub called in isolated test'); }, rpc() { throw new Error('Direct rpc stub called'); } };`,
            loader: 'js',
          }));
          build.onResolve({ filter: /^@\// }, (args) => {
            const rel = args.path.slice(2);
            const candidates = [
              path.join(ROOT, 'src', `${rel}.ts`),
              path.join(ROOT, 'src', `${rel}.tsx`),
              path.join(ROOT, 'src', rel, 'index.ts'),
            ];
            const found = candidates.find((c) => fs.existsSync(c));
            return found ? { path: found } : undefined;
          });
        },
      },
    ],
  });

  return import(pathToFileURL(outFile).href);
}

function createInMemoryClient(seed = {}) {
  const db = {
    orders: structuredClone(seed.orders || []),
    financial_transactions: structuredClone(seed.financial_transactions || []),
  };

  function matchFilters(row, filters) {
    for (const f of filters) {
      const val = row[f.col];
      if (f.op === 'eq' && val !== f.val) return false;
      if (f.op === 'in' && !(Array.isArray(f.val) && f.val.includes(val))) return false;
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
      limitN: null,
      expectSingle: null,
    };

    const execute = async () => {
      const rows = db[table];
      if (!rows) {
        return { data: null, error: { message: `Tabela desconhecida: ${table}` } };
      }

      if (state.mode === 'delete') {
        const toDelete = new Set(rows.filter((r) => matchFilters(r, state.filters)).map((r) => r.id));
        db[table] = rows.filter((r) => !toDelete.has(r.id));
        return { data: null, error: null };
      }

      if (state.mode === 'update') {
        const matched = rows.filter((r) => matchFilters(r, state.filters));
        for (const r of matched) {
          Object.assign(r, structuredClone(state.patch));
        }
        return { data: matched.map((r) => structuredClone(r)), error: null };
      }

      let result = rows.filter((r) => matchFilters(r, state.filters)).map((r) => structuredClone(r));
      if (typeof state.limitN === 'number') {
        result = result.slice(0, state.limitN);
      }
      if (state.expectSingle === 'maybeSingle') {
        return { data: result[0] || null, error: null };
      }
      return { data: result, error: null };
    };

    const builder = {
      select() {
        return builder;
      },
      update(patch) {
        state.mode = 'update';
        state.patch = patch;
        return builder;
      },
      delete() {
        state.mode = 'delete';
        return builder;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return builder;
      },
      in(col, val) {
        state.filters.push({ op: 'in', col, val });
        return builder;
      },
      ilike(col, val) {
        state.filters.push({ op: 'ilike', col, val });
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
      then(resolve, reject) {
        return execute().then(resolve, reject);
      },
    };

    return builder;
  }

  return {
    db,
    client: {
      from(table) {
        return makeBuilder(table);
      },
    },
  };
}

async function runTests() {
  try {
    const mod = await bundleServicesForTests();
    const {
      isOrderInAgreement,
      buildRestoredOrderFromAgreement,
      parsePaymentMetadata,
      deleteInstallmentTransactionWithClient,
      deleteAgreementWithClient,
      releaseOrderFromAgreementWithClient,
    } = mod;

    let passed = 0;
    const testCase = async (name, fn) => {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    };

    console.log('\nExecutando suite isolada de Acordos (BORDA-AI):');

    await testCase('1. isOrderInAgreement retorna false para pedido paid mesmo com agreementId legado sem agreementSettledAt', async () => {
      const result = isOrderInAgreement({
        payment_status: 'paid',
        notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-MWNVQ589-FK8RXCK1","paidAt":"2026-11-27T10:00:00Z"}-->',
      });
      assert.equal(result, false);
    });

    await testCase('2. isOrderInAgreement retorna true para in_agreement ou pending com agreementId', async () => {
      assert.equal(
        isOrderInAgreement({
          payment_status: 'in_agreement',
          notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-1"}-->',
        }),
        true
      );
      assert.equal(
        isOrderInAgreement({
          payment_status: 'pending',
          notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-1"}-->',
        }),
        true
      );
    });

    await testCase('3. buildRestoredOrderFromAgreement limpa tags e metadata de acordo preservando deliveredAt/history e sinal', async () => {
      const pendingCase = buildRestoredOrderFromAgreement({
        payment_status: 'in_agreement',
        notes:
          'Obs cliente [ACORDO_ATIVO: ACD-123]\n\n<!--PAYMENT_METADATA:{"paymentMethod":"pix","deliveredAt":"2026-12-14T12:49:51.401Z","depositAmount":0,"agreementId":"ACD-123","agreementCreatedAt":"2026-12-15T18:32:14.125Z","agreementOriginalDeposit":0,"history":[{"status":"pending","amount":0,"method":"pix","timestamp":"2026-12-10T18:00:00Z"}]}-->',
      });
      assert.equal(pendingCase.payment_status, 'pending');
      const parsedPending = parsePaymentMetadata(pendingCase.notes);
      assert.equal(parsedPending.cleanNotes, 'Obs cliente');
      assert.equal(parsedPending.metadata.agreementId, undefined);
      assert.equal(parsedPending.metadata.agreementCreatedAt, undefined);
      assert.equal(parsedPending.metadata.deliveredAt, '2026-12-14T12:49:51.401Z');
      assert.equal(parsedPending.metadata.history?.length, 1);

      const halfPaidCase = buildRestoredOrderFromAgreement({
        payment_status: 'in_agreement',
        notes:
          '<!--PAYMENT_METADATA:{"depositAmount":0,"agreementId":"ACD-456","agreementOriginalDeposit":100}-->',
      });
      assert.equal(halfPaidCase.payment_status, 'half_paid');
      assert.equal(parsePaymentMetadata(halfPaidCase.notes).metadata.depositAmount, 100);
    });

    await testCase('4. deleteInstallmentTransactionWithClient restaura pedidos ao excluir a ultima parcela do acordo', async () => {
      const { db, client } = createInMemoryClient({
        orders: [
          {
            id: 'ord-a',
            payment_status: 'in_agreement',
            notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-LAST-1","depositAmount":0}-->',
          },
          {
            id: 'ord-b',
            payment_status: 'in_agreement',
            notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-LAST-1","depositAmount":0}-->',
          },
        ],
        financial_transactions: [
          {
            id: 'tx-last-1',
            order_id: null,
            category: 'Parcela de Acordo',
            status: 'pending',
            notes: JSON.stringify({
              agreementId: 'ACD-LAST-1',
              associatedOrderIds: ['ord-a', 'ord-b'],
            }),
          },
        ],
      });

      const res = await deleteInstallmentTransactionWithClient(client, 'tx-last-1');
      assert.equal(res.restoredOrders, 2);
      assert.equal(db.financial_transactions.length, 0);
      assert.equal(db.orders[0].payment_status, 'pending');
      assert.equal(db.orders[1].payment_status, 'pending');
      assert.equal(parsePaymentMetadata(db.orders[0].notes).metadata.agreementId, undefined);
    });

    await testCase('5. deleteInstallmentTransactionWithClient mantem pedidos em acordo enquanto houver outra parcela', async () => {
      const { db, client } = createInMemoryClient({
        orders: [
          {
            id: 'ord-2p',
            payment_status: 'in_agreement',
            notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-TWO-1","depositAmount":0}-->',
          },
        ],
        financial_transactions: [
          {
            id: 'tx-p1',
            category: 'Parcela de Acordo',
            status: 'pending',
            notes: JSON.stringify({ agreementId: 'ACD-TWO-1', associatedOrderIds: ['ord-2p'] }),
          },
          {
            id: 'tx-p2',
            category: 'Parcela de Acordo',
            status: 'pending',
            notes: JSON.stringify({ agreementId: 'ACD-TWO-1', associatedOrderIds: ['ord-2p'] }),
          },
        ],
      });

      const first = await deleteInstallmentTransactionWithClient(client, 'tx-p1');
      assert.equal(first.restoredOrders, 0);
      assert.equal(db.orders[0].payment_status, 'in_agreement');

      const second = await deleteInstallmentTransactionWithClient(client, 'tx-p2');
      assert.equal(second.restoredOrders, 1);
      assert.equal(db.orders[0].payment_status, 'pending');
    });

    await testCase('6. deleteAgreementWithClient cancela acordo nao pago mesmo sem associatedOrderIds e bloqueia acordo com parcela paga', async () => {
      const { db, client } = createInMemoryClient({
        orders: [
          {
            id: 'ord-c1',
            payment_status: 'in_agreement',
            notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-CANCEL-1","depositAmount":0}-->',
          },
          {
            id: 'ord-c2',
            payment_status: 'in_agreement',
            notes: '<!--PAYMENT_METADATA:{"agreementId":"ACD-PAID-1","depositAmount":0}-->',
          },
        ],
        financial_transactions: [
          {
            id: 'tx-c1',
            category: 'Parcela de Acordo',
            status: 'pending',
            notes: JSON.stringify({ agreementId: 'ACD-CANCEL-1' }), // sem associatedOrderIds!
          },
          {
            id: 'tx-c2',
            category: 'Parcela de Acordo',
            status: 'paid',
            notes: JSON.stringify({ agreementId: 'ACD-PAID-1', associatedOrderIds: ['ord-c2'] }),
          },
        ],
      });

      const cancelled = await deleteAgreementWithClient(client, 'ACD-CANCEL-1', ['tx-c1']);
      assert.equal(cancelled.restoredOrders, 1);
      assert.equal(db.orders[0].payment_status, 'pending');
      assert.equal(db.financial_transactions.length, 1);

      await assert.rejects(
        () => deleteAgreementWithClient(client, 'ACD-PAID-1', ['tx-c2']),
        /já possui parcela paga/
      );
      assert.equal(db.orders[1].payment_status, 'in_agreement');

      // Tambem testa releaseOrderFromAgreementWithClient direto
      const released = await releaseOrderFromAgreementWithClient(client, 'ord-c2');
      assert.equal(released, true);
      assert.equal(db.orders[1].payment_status, 'pending');
    });

    console.log(`\nTodas as ${passed}/6 verificacoes de acordos passaram!\n`);
  } finally {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('\nFalha nos testes de acordos:', err);
  process.exit(1);
});
