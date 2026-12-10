// Routy API e-shopů smí vznikat jen tam, kde je hook s ověřením klíče.
//
// `/api/eshop` a `/api/toneracek` jsou ve VEREJNE_CESTY (src/server.js):
// strážce přihlášení je pustí bez session a klíč si ověřuje každý plugin
// sám svým hookem onRequest. Hook platí jen pro routy svého pluginu
// (Fastify zapouzdřuje), takže routa /api/eshop… definovaná v jiném souboru
// by byla veřejná bez klíče i bez přihlášení. Tenhle test to nedovolí.
//
//   node --test test/routy-api-eshopu.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KOREN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function souboryJs(adresar) {
  const vystup = [];
  for (const jmeno of readdirSync(adresar)) {
    const cesta = path.join(adresar, jmeno);
    if (statSync(cesta).isDirectory()) vystup.push(...souboryJs(cesta));
    else if (jmeno.endsWith('.js')) vystup.push(cesta);
  }
  return vystup;
}

const POVOLENE = {
  '/api/eshop': ['src/routes/eshop-api.js', 'src/routes/eshop-obchod-api.js'],
  '/api/toneracek': ['src/routes/toneracek.js'],
};

// Definice routy: `.get('/api/…'`, `.route({ url: '/api/…'`, `url: '/api/…'`, i s prefixem.
const DEFINICE = /(?:\.(?:get|post|put|patch|delete|head|options|all|route)\(\s*|\burl\s*:\s*|\bprefix\s*:\s*)['"`](\/api\/(?:eshop|toneracek))\b/g;

test('routy /api/eshop jen v eshop-api.js a eshop-obchod-api.js, /api/toneracek jen v toneracek.js', () => {
  const nalezy = [];
  for (const soubor of souboryJs(path.join(KOREN, 'src'))) {
    const relativni = path.relative(KOREN, soubor).split(path.sep).join('/');
    const obsah = readFileSync(soubor, 'utf8');
    for (const m of obsah.matchAll(DEFINICE)) nalezy.push({ soubor: relativni, predpona: m[1] });
  }
  assert.ok(nalezy.some((n) => n.soubor === 'src/routes/eshop-obchod-api.js'), 'test nenašel routy nového pluginu – vzor je zastaralý');
  for (const n of nalezy) {
    assert.ok(POVOLENE[n.predpona].includes(n.soubor), `routa ${n.predpona}… v ${n.soubor} by byla bez ověření klíče`);
  }
});

test('první příkaz pluginu obchodu je hook onRequest s ověřením klíče', () => {
  const obsah = readFileSync(path.join(KOREN, 'src/routes/eshop-obchod-api.js'), 'utf8');
  const telo = obsah.slice(obsah.indexOf('export default async function eshopObchodApiRoutes(fastify) {'));
  assert.ok(telo.length > 0, 'plugin nenalezen');
  const prikazy = telo.split('\n').slice(1).map((r) => r.trim()).filter((r) => r && !r.startsWith('//'));
  assert.equal(prikazy[0], 'const sql = getDb();');
  assert.equal(prikazy[1], "fastify.addHook('onRequest', async (request, reply) => {");
  assert.match(prikazy[2], /^const shop = await eshopPodleKlice\(sql, request\.headers\['authorization'\]\);$/);
  assert.match(prikazy[3], /^if \(!shop\) return reply\.code\(401\)/);
});

test('administrace obchodu nemá routy pod /api', () => {
  for (const soubor of souboryJs(path.join(KOREN, 'src/routes')).filter((s) => /obchod-(katalog|sklad|nastaveni|slevy)\.js$/.test(s))) {
    assert.doesNotMatch(readFileSync(soubor, 'utf8'), /['"`]\/api\//, `${soubor}: administrace jen pod /obchod/*`);
  }
});
