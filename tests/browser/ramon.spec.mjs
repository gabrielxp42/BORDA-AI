import { test, expect } from '@playwright/test';
import path from 'node:path';

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
});

test('unequal installments save their exact amounts and independent due dates', async ({ page }) => {
  await page.goto('/?agreement');
  const save = page.getByRole('button', { name: 'Confirmar & Programar Parcelas' });
  await page.getByLabel('Valor da parcela 1').fill('110,25');
  await expect(save).toBeDisabled();
  await page.getByLabel('Valor da parcela 2').fill('189,75');
  await page.getByLabel('Vencimento da parcela 1').fill('2026-12-17');
  await page.getByLabel('Vencimento da parcela 2').fill('2027-01-03');
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => page.evaluate(() => window.__writes.find(w => w.table === 'create_installment_agreement')
    ?.payload.p_transactions.map(row => [row.amount, row.due_date]))).toEqual([[110.25, '2026-12-17'], [189.75, '2027-01-03']]);
});

test('a matrix after row 1000 appears in search and opens for editing', async ({ page }) => {
  await page.addInitScript(() => {
    window.__matrixRows = Array.from({ length: 1462 }, (_, i) => ({
      id: `id-${i}`, name: i === 1400 ? 'Frente Véstido' : `Matriz ${i}`, client_id: 'test-client',
      client: { name: 'Cliente de teste' }, matrix_versions: [],
    }));
  });
  await page.goto('/');
  await page.getByPlaceholder('Buscar por nome, código ou cliente...').fill(' frente vestido ');
  await expect(page.getByText('Frente Véstido', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  await expect(page.locator('form')).toBeVisible();
});

test('blank unit price accepts a decimal comma and updates the quantity subtotal', async ({ page }) => {
  await page.goto('/?order');
  await page.getByRole('button', { name: '🧮 Orçamento Completo' }).click();
  await page.getByLabel('Cliente de teste').selectOption('test-client');
  await page.getByLabel('Selecionar matriz DST ou EMB').setInputFiles(path.resolve('tests/fixtures/embroidery/LIDER 007.DST'));
  const row = page.locator('tbody tr').first();
  await row.locator('input[type=number]').fill('4');
  const price = row.getByTitle('Editar Valor Unitário');
  const initialPrice = Number((await price.inputValue()).replace(',', '.'));
  await page.getByRole('button', { name: /prensa térmica/i }).click();
  await expect.poll(async () => Number((await price.inputValue()).replace(',', '.'))).toBeCloseTo(initialPrice + 0.5, 2);
  await price.fill('');
  await expect(price).toHaveValue('');
  await price.pressSequentially('12,35');
  await price.blur();
  await expect(price).toHaveValue('12,35');
  await expect(row).toContainText(/49,40/);
});
