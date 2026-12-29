// Nastavení odměn pletařkám v Nastavení → Eshopy → Poptávky (migrace 117):
// odkaz do Peněženky, e-mail pro faktury a zkratky pro POHODU. Hlídá se:
//
//  - pole má formulář jen s výrobními kroky a prázdná hodnota řekne, co znamená;
//  - odkaz projde stejnou kontrolou jako ostatní adresy na webu e-shopu, e-mail
//    je jedna platná adresa. Chybná hodnota neuloží nic, ani ostatní pole;
//  - pole, které v těle chybí (stránka otevřená přes nasazení, vypnuté
//    výrobní kroky), nechá uložené. Vymazané se uloží prázdné;
//  - zkratky pro POHODU se zkrátí na 20 znaků jako u dokladů.
//
// Jede proti místnímu serveru a databázi, smyšlené údaje po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4173 \
//   SESSION_SECRET=<stejný jako server> node --test test/eshop-nastaveni-odmen.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { hodnotyFormulare } from './pomocnici/render.js';
import { verejna } from './pomocnici/verejne.js';
import { nastaveniPoptavek } from '../src/poptavky.js';

const r = crypto.randomBytes(4).toString('hex');
const WEB = 'https://www.pletarky-test.cz';
const POLE = ['penezenka_odkaz', 'faktury_email', 'odmeny_predkontace', 'odmeny_cleneni_dph'];
const PRAZDNE = { penezenka_odkaz: '', faktury_email: '', odmeny_predkontace: '', odmeny_cleneni_dph: '' };

describe('nastavení odměn pletařkám u e-shopu', { skip: PRESKOCIT }, () => {
  let sql; let u; let shop; let adr; let userId; let sid;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    const [spravce] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin) VALUES (${`odmeny-nast-${r}@pletarky-test.cz`}, 'x', 'Olga', 'Obsluhová', TRUE) RETURNING id`;
    userId = spravce.id;
    const s = await prihlas(sql, userId);
    sid = s.sid;
    u = pozadavky(s.cookie);
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`odmeny-nast-${r}`}, ${`Odměny nastavení ${r}`}, ${WEB}, FALSE, 'Dílna', 'info@pletarky-test.cz') RETURNING id`;
    adr = await verejna(sql, `/nastaveni/eshopy/${shop.id}`);
  });

  after(async () => {
    if (!sql) return;
    if (shop) await sql`DELETE FROM shops WHERE id = ${shop.id}`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  const nastaveni = async () => {
    const n = await nastaveniPoptavek(sql, shop.id);
    return Object.fromEntries([...POLE, 'uchovani_mesicu'].map((p) => [p, n[p]]));
  };
  const stranka = async (dotaz = '') => (await u.get(`${adr}?tab=poptavky${dotaz}`)).text();
  /** Uloží formulář; `pole` přidá nebo přepíše, bez výrobních kroků je pošle prázdné. */
  const uloz = async (pole) => {
    const res = await u.post(`${adr}/poptavky`, { uchovani_mesicu: '12', povolene_domeny: '', email_upozorneni: '', vyrizuje: '', vyrobni_kroky: '1', ...pole });
    assert.equal(res.status, 302);
    return res.headers.get('location');
  };
  const ulozeno = () => `${adr}?tab=poptavky&saved=1`;

  test('prázdné hodnoty řeknou, co znamenají, a formulář je pošle prázdné', async () => {
    await uloz({});
    assert.deepEqual(await nastaveni(), { ...PRAZDNE, uchovani_mesicu: 12 });
    const html = await stranka();
    for (const text of [
      'Nevyplněný: e-maily pletařkám o Peněžence nemluví a připomínky odměn neodcházejí', 'Nevyplněný: faktury chodí na adresu pro odpovědi e-shopu',
      'Nevyplněná: jako ostatní doklady', 'Nevyplněné: jako ostatní doklady',
    ]) assert.ok(html.includes(text), text);
    const upravy = await stranka('&upravit=1');
    assert.ok(upravy.includes(`placeholder="${WEB}/muj-ucet/penezenka"`), 'ukázka z adresy e-shopu');
    const h = hodnotyFormulare(upravy, 'formPoptavky');
    assert.deepEqual(Object.fromEntries(POLE.map((p) => [p, h[p]])), PRAZDNE);
  });

  test('uloží se upravené: odkaz bez lomítka, e-mail malými písmeny, zkratky na 20 znaků', async () => {
    assert.equal(await uloz({
      penezenka_odkaz: ` ${WEB}/muj-ucet/penezenka/ `, faktury_email: ' Faktury@Pletarky-Test.cz ', odmeny_predkontace: ' 5Od ', odmeny_cleneni_dph: 'x'.repeat(25),
    }), ulozeno());
    const dobre = { penezenka_odkaz: `${WEB}/muj-ucet/penezenka`, faktury_email: 'faktury@pletarky-test.cz', odmeny_predkontace: '5Od', odmeny_cleneni_dph: 'x'.repeat(20) };
    assert.deepEqual(await nastaveni(), { ...dobre, uchovani_mesicu: 12 });
    const html = await stranka();
    for (const text of Object.values(dobre)) assert.ok(html.includes(text), text);
    const h = hodnotyFormulare(await stranka('&upravit=1'), 'formPoptavky');
    assert.deepEqual(Object.fromEntries(POLE.map((p) => [p, h[p]])), dobre, 'Uložit beze změny nic nepřepíše');
  });

  test('chybný odkaz nebo e-mail neuloží nic, ani ostatní pole', async () => {
    const pred = await nastaveni();
    for (const [pole, kod, spatne, text] of [
      ['penezenka_odkaz', 'poptavky-penezenka',
        ['http://www.pletarky-test.cz/x', `${WEB}/x?a=1`, `${WEB}/x#y`, 'https://a:b@www.pletarky-test.cz/x', 'https://www.pletarky-tset.cz/x', WEB, 'penezenka', `${WEB}/${'a'.repeat(300)}`],
        'Odkaz do Peněženky musí začínat https:// a vést na stránku na webu e-shopu'],
      ['faktury_email', 'poptavky-faktury',
        ['faktury', 'faktury@', 'a@pletarky-test.cz, b@pletarky-test.cz', 'a@pletarky-test.cz;b@pletarky-test.cz', 'Dílna <a@pletarky-test.cz>'],
        'E-mail pro faktury pletařek musí být jedna platná adresa. Nic se neuložilo.'],
    ]) {
      for (const hodnota of spatne) {
        assert.equal(await uloz({ [pole]: hodnota, odmeny_predkontace: 'JINA', uchovani_mesicu: '24' }), `${adr}?tab=poptavky&error=${kod}&upravit=1`, `${pole}: ${hodnota.slice(0, 60)}`);
      }
      assert.ok((await stranka(`&error=${kod}&upravit=1`)).includes(text), kod);
    }
    assert.deepEqual(await nastaveni(), pred);
  });

  test('chybějící pole nechá uložené, bez výrobních kroků je formulář nemá, vymazané se uloží prázdné', async () => {
    const pred = await nastaveni();
    assert.notDeepEqual(pred, { ...PRAZDNE, uchovani_mesicu: 12 });
    assert.equal(await uloz({ uchovani_mesicu: '18' }), ulozeno());
    assert.deepEqual(await nastaveni(), { ...pred, uchovani_mesicu: 18 });
    assert.equal(await uloz({ uchovani_mesicu: '18', vyrobni_kroky: '' }), ulozeno());
    assert.deepEqual(await nastaveni(), { ...pred, uchovani_mesicu: 18 });
    const html = await stranka('&upravit=1');
    for (const pole of POLE) assert.ok(!html.includes(`name="${pole}"`), `bez výrobních kroků ${pole} není`);
    // Jen jedno pole v těle: ostatní tři zůstanou.
    assert.equal(await uloz({ faktury_email: '' }), ulozeno());
    assert.deepEqual(await nastaveni(), { ...pred, faktury_email: '' });
    assert.equal(await uloz(PRAZDNE), ulozeno());
    assert.deepEqual(await nastaveni(), { ...PRAZDNE, uchovani_mesicu: 12 });
  });
});
