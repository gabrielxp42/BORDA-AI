// Regra de adicional AUSENTE nao pode virar cobranca.
//
// Michele (Guacu) pediu duas vezes para a tabela ficar so com "Base Milheiro"
// e "Margem Operacional". Ela zerava os adicionais porque apagar fazia a engine
// cair num padrao fixo (20/30/40%, 50%, 30%, R$0,50) e o preco SUBIA — o
// oposto do esperado. Agora regra ausente = adicional nao se aplica.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const raiz = fileURLToPath(new URL('..', import.meta.url));
const base = join(raiz, 'node_modules', '.cache');
mkdirSync(base, { recursive: true });
const saida = mkdtempSync(join(base, 'pricing-'));

// O engine so importa tipos; um stub vazio basta para compilar isolado.
writeFileSync(join(saida, 'borda.ts'), 'export type PricingRule = any; export type MatrixVersion = any;\n');
const fonte = join(saida, 'pricingEngine.ts');
writeFileSync(
  fonte,
  execFileSync('node', ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(join(raiz, 'src/services/pricingEngine.ts'))}, 'utf8'))`])
    .toString()
    .replace("from '@/types/borda'", "from './borda'")
);
try {
  execFileSync('npx', ['tsc', fonte, '--outDir', saida, '--module', 'esnext', '--target', 'es2020', '--skipLibCheck'],
    { stdio: 'pipe', shell: process.platform === 'win32' });
} catch { /* emite mesmo com aviso */ }
if (!existsSync(join(saida, 'pricingEngine.js'))) throw new Error('tsc nao emitiu pricingEngine.js');
const { calculateEmbroideryPrice } = await import(pathToFileURL(join(saida, 'pricingEngine.js')).href);

// Exatamente o que a Michele quer que sobre na tela.
const soBaseEMargem = [
  { id: '1', name: 'Base Milheiro de Pontos', rule_type: 'thousand_stitches', value: 0.65 },
  { id: '2', name: 'Margem Operacional Padrao', rule_type: 'percent_addon', value: 20 },
];

const opcoes = {
  stitchCount: 10000, colorCount: 4, quantity: 1,
  chargeColorAddon: true, isBigHoop: true, isReadyPiece: true,
  isFringe: true, hasLaser: true, hasPress: true,
};

let n = 0;
const checa = (real, esperado, msg) => { assert.equal(real, esperado, msg); n++; };

// Com so as duas regras, NENHUM adicional pode ser cobrado, mesmo com todos
// os marcadores ligados.
const r = calculateEmbroideryPrice(opcoes, soBaseEMargem);
checa(r.colorAddonAmount, 0, 'adicional de cor ausente nao cobra');
checa(r.bigHoopAddonAmount, 0, 'bastidor ausente nao cobra');
checa(r.readyPieceAddonAmount, 0, 'peca pronta ausente nao cobra');
checa(r.fringeAddonAmount, 0, 'fringe ausente nao cobra');
checa(r.laserAddonAmount, 0, 'laser ausente nao cobra');
checa(r.pressAddonAmount, 0, 'prensa ausente nao cobra');

// Base e margem continuam valendo: 10.000 pontos x 0,65/milheiro = 6,50 (+20%)
checa(Number(r.baseStitchCost.toFixed(2)), 6.50, 'base milheiro aplicada');
checa(Number(r.operationalMarginAmount.toFixed(2)), 1.30, 'margem de 20% aplicada');
checa(Number(r.unitPrice.toFixed(2)), 7.80, 'preco unitario sem adicionais');

// Regra presente continua sendo respeitada (nao quebrei quem usa adicionais).
const comCor = [...soBaseEMargem,
  { id: '3', name: 'Adicional 1 a 6 Cores', rule_type: 'color_percent', min_value: 1, max_value: 6, value: 10 }];
const r2 = calculateEmbroideryPrice(opcoes, comCor);
checa(Number(r2.colorAddonAmount.toFixed(2)), 0.78, 'regra de cor cadastrada e aplicada (10% de 7,80)');

// Regra presente valendo zero segue cobrando zero (o jeito que ela usava).
const comCorZero = [...soBaseEMargem,
  { id: '3', name: 'Adicional 1 a 6 Cores', rule_type: 'color_percent', min_value: 1, max_value: 6, value: 0 }];
checa(calculateEmbroideryPrice(opcoes, comCorZero).colorAddonAmount, 0, 'regra zerada cobra zero');

console.log(`pricing-adicionais: ${n}/${n} casos OK`);
