// Odměny pletařkám mimo svoje obrazovky, proti běžícímu serveru:
//
//  - karta Údaje k výplatě na detailu pletařky v CRM (src/routes/pletarky.js):
//    kdo ji vidí, zápis za pletařku, stará stránka, dvojí odeslání a e-mail
//    o změně čísla účtu;
//  - Banka: u platby za Doklad o odměně je jeho číslo, odkaz jen s právem na
//    Odměny, ostatní účtenky a faktury zůstaly, jak byly.
//
// Jen smyšlené údaje, po sobě uklidí. E-maily z procesu bez RESEND_API_KEY skončí
// v [DEV EMAIL], na adresu @….invalid se nepošlou.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/odmeny-jinde.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { dekoduj, formular } from './pomocnici/karta-pletarek.js';
import { behem } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { IBAN, ICO, JINY_IBAN, JINY_UCET, UCET, UDAJE, odmenyKTestu } from './pomocnici/odmeny.js';
import { ulozUdaje, udajeKVyplate, uzVyplaceno } from '../src/pletarky-odmeny.js';

const PRAVO = 'ucetnictvi.odmeny-pletarek';
const PRAZDNE = { jmeno: '', ulice: '', mesto: '', psc: '', narozeni: '', ucet: '' };
/** Údaje, jak je obsluha napíše do formuláře. */
const NAPSANO = { jmeno: 'Drahomíra Smyšlená', ulice: 'Vymyšlená 12', mesto: 'Tajnov', psc: '198 76', narozeni: '1979-11-23', ucet: '19-2000145399/0800' };

const text = (html) => dekoduj(html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1').trim();
/** Karta na stránce pletařky, null, když tam není. */
const karta = (html) => { const od = html.indexOf('id="vyplata"'); return od < 0 ? null : html.slice(od, html.indexOf('</form>', od) + 7); };

describe('Odměny pletařkám v CRM a v Bance proti serveru', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let ucetni; let bez; let jenOdmeny;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop();
    ucetni = await od.clovek({ is_admin: true }, { [PRAVO]: true });
    bez = await od.clovek({ is_admin: true });
    jenOdmeny = await od.clovek({}, { [PRAVO]: true, 'crm.pletarky': false });
  });
  after(async () => {
    if (!sql) return;
    try {
      await od?.uklid();
    } finally {
      await sql.end();
    }
  });

  const adresa = (pl) => verejna(sql, `/crm/pletarky/${pl.id}`);
  async function detail(pl, dotaz = '', kdo = ucetni) {
    const res = await kdo.get(await adresa(pl) + dotaz);
    assert.equal(res.status, 200);
    return { html: await res.text(), cache: res.headers.get('cache-control') };
  }
  const ulozene = async (pl) => { const { jmeno, ulice, mesto, psc, narozeni, ucet, iban } = await udajeKVyplate(sql, pl.id); return { jmeno, ulice, mesto, psc, narozeni, ucet, iban }; };
  const formularKarty = async (pl) => { const f = formular((await detail(pl)).html, '/vyplata'); assert.ok(f, 'na stránce je formulář'); return f; };
  const odesli = (f, prepis = {}, kdo = ucetni) => kdo.post(f.akce, { ...f.hodnoty, ...prepis });
  const kam = (res) => { assert.equal(res.status, 302, `čekalo se přesměrování, přišlo ${res.status}`); return res.headers.get('location'); };

  // ── Karta pletařky ────────────────────────────────────────────

  test('s právem jsou údaje na kartě celé, bez práva po nich na stránce není stopa a zapsat nejdou', async () => {
    const pl = await od.pletarka(shop);
    const { html, cache } = await detail(pl);
    assert.equal(cache, 'no-store');
    const t = text(karta(html));
    for (const co of [
      'Jméno na doklad Drahomíra Smyšlená', 'Bydliště Vymyšlená 12, 198 76 Tajnov', 'Datum narození 23. 11. 1979', `Číslo účtu ${UCET}`,
      'Doklad k odměně Doklad o odměně, vystaví ho One SEIL',
      'Jiné číslo účtu zapište až po zavolání na číslo, které máte z dřívějška. E-mail, ze kterého údaje opisujete, potom smažte.',
    ]) assert.ok(t.includes(co), `${co}\n${t}`);
    assert.ok(!html.includes(IBAN));
    assert.equal(formular(html, '/vyplata').otevreny, false, 'zápis je sbalený');
    assert.ok(t.includes('Pletařka je vyplní v účtu na webu. Když je pošle e-mailem nebo řekne do telefonu, zapište je tady.'));
    assert.equal(dekoduj(/data-potvrdit="([^"]*)"/.exec(formular(html, '/vyplata').html)[1]),
      'Uložit údaje k výplatě? Odměny pro pletařku Marie Smyšlená půjdou na zapsané číslo účtu. Když ho měníte, odejde jí o tom e-mail. Už vystavené doklady se nezmění.');

    const cizi = await detail(pl, '', bez);
    for (const co of ['vyplata', 'Údaje k výplatě', UCET, '2000145399', UDAJE.narozeni, '23. 11. 1979', UDAJE.ulice, UDAJE.psc, 'Drahomíra']) assert.ok(!cizi.html.includes(co), co);
    const f = await formularKarty(pl);
    const pred = await ulozene(pl);
    for (const kdo of [bez, jenOdmeny]) {
      const res = await odesli(f, { ucet: JINY_UCET }, kdo);
      assert.equal(res.status, 403);
      const telo = await res.text();
      for (const co of [UCET, JINY_UCET, UDAJE.ulice, UDAJE.jmeno]) assert.ok(!telo.includes(co), co);
    }
    assert.equal((await jenOdmeny.get(await adresa(pl))).status, 403, 'samo právo na Odměny kartu pletařky neotevře');
    assert.deepEqual(await ulozene(pl), pred);
  });

  test('první vyplnění: uloží se jednou, podruhé nic a e-mail o změně účtu neodejde', async () => {
    const pl = await od.pletarka(shop, { udaje: null });
    const { html } = await detail(pl);
    assert.ok(text(karta(html)).includes('Zatím je nevyplnila, odměnu není kam poslat.') && karta(html).includes('Zapsat údaje za ni…'));
    const f = await formularKarty(pl);
    assert.deepEqual(f.hodnoty, { zmeneno: '', ...PRAZDNE });
    assert.equal(kam(await odesli(f, NAPSANO)), `${await adresa(pl)}?vyplata=ulozeno#vyplata`);
    assert.deepEqual(await ulozene(pl), { ...UDAJE, ucet: UCET, iban: IBAN });
    const { zmeneno } = await udajeKVyplate(sql, pl.id);
    assert.equal(kam(await odesli(f, NAPSANO)), `${await adresa(pl)}?vyplata=ulozeno#vyplata`, 'dvojklik nebo návrat zpět');
    assert.equal((await udajeKVyplate(sql, pl.id)).zmeneno, zmeneno, 'podruhé se nic nezapsalo');
    const po = await detail(pl, '?vyplata=ulozeno');
    assert.ok(text(karta(po.html)).includes('Údaje k výplatě jsou uložené.') && karta(po.html).includes('Změnit údaje…'));
  });

  test('řádek jen se souhlasem s vyúčtováním není vyplněný', async () => {
    const pl = await od.pletarka(shop, { profil: { ico: ICO }, udaje: { ...PRAZDNE, narozeni: null, iban: '', vyuctovani_at: new Date('2027-01-05T10:00:00Z'), vyuctovani_zneni: '2026-12-28' } });
    const t = text(karta((await detail(pl)).html));
    assert.ok(t.includes('Zatím je nevyplnila, odměnu není kam poslat.') && t.includes('Vyúčtování, vystaví ho One SEIL. Souhlasí s tím od 5. 1. 2027'));
  });

  test('změna čísla účtu: pletařce odejde e-mail jednou, a když neodejde, stránka to řekne', async () => {
    const pl = await od.pletarka(shop);
    const f = await formularKarty(pl);
    const res = await odesli(f, { ucet: JINY_UCET });
    assert.equal(kam(res), `${await adresa(pl)}?vyplata=email#vyplata`);
    assert.deepEqual(await ulozene(pl), { ...UDAJE, ucet: JINY_UCET, iban: JINY_IBAN });
    assert.ok(text(karta((await detail(pl, '?vyplata=email')).html)).includes('Údaje k výplatě jsou uložené. Pletařce odešel e-mail, že se změnilo číslo účtu.'));
    assert.equal(kam(await odesli(f, { ucet: JINY_UCET })), `${await adresa(pl)}?vyplata=ulozeno#vyplata`, 'podruhé se nic nezměnilo, neposílá se nic');

    await sql`UPDATE crm_contacts SET email = ${`${od.r}-ucet@neexistuje.invalid`} WHERE id = ${pl.contact_id}`;
    assert.equal(kam(await odesli(await formularKarty(pl), { ucet: UCET })), `${await adresa(pl)}?vyplata=bez-emailu#vyplata`);
    assert.ok(text(karta((await detail(pl, '?vyplata=bez-emailu')).html)).includes('Údaje k výplatě jsou uložené, ale e-mail o změně čísla účtu pletařce neodešel. Dejte jí o změně vědět sami.'));
  });

  test('co nejde uložit: řekne u pole proč, napsané nechá a neuloží nic', async () => {
    const pl = await od.pletarka(shop);
    const f = await formularKarty(pl);
    const pred = await ulozene(pl);
    const PRIPADY = [
      [{ ucet: '19-2000145398/0800' }, 'ucet', 'Tohle číslo účtu neexistuje, je v něm překlep. Opište ho znovu i s kódem banky, třeba 19-2000145399/0800.'],
      [{ ucet: 'CZ0000' }, 'ucet', 'Tohle číslo účtu neexistuje, je v něm překlep. Opište ho znovu i s kódem banky, třeba 19-2000145399/0800.'],
      [{ ucet: '' }, 'ucet', 'Napište číslo účtu.'], [{ jmeno: '  ' }, 'jmeno', 'Napište jméno a příjmení.'], [{ ulice: '' }, 'ulice', 'Napište ulici a číslo.'],
      [{ mesto: '' }, 'mesto', 'Napište obec.'], [{ psc: '' }, 'psc', 'Napište PSČ.'], [{ psc: '1234' }, 'psc', 'PSČ má pět číslic.'],
      [{ narozeni: '' }, 'narozeni', 'Vyplňte datum narození.'], [{ narozeni: '2999-01-01' }, 'narozeni', 'Vyplňte skutečné datum narození.'], [{ narozeni: '1979-02-31' }, 'narozeni', 'Vyplňte skutečné datum narození.'],
      [{ jmeno: 'x'.repeat(300) }, 'jmeno', 'Je to moc dlouhé, zkraťte to.'],
    ];
    for (const [prepis, pole, veta] of PRIPADY) {
      const res = await odesli(f, { mesto: 'Jiný Tajnov', ...prepis });
      assert.equal(res.status, 400, JSON.stringify(prepis));
      const html = await res.text();
      const k = karta(html);
      assert.ok(text(k).includes('Nic se neuložilo. Opravte označená pole.'));
      assert.equal(dekoduj(new RegExp(`data-chyba-pole="${pole}">([^<]*)<`).exec(k)?.[1] ?? ''), veta, JSON.stringify(prepis));
      const znovu = formular(html, '/vyplata');
      assert.ok(znovu.otevreny);
      assert.equal(znovu.hodnoty[pole], prepis[pole].trim());
      if (!('mesto' in prepis)) assert.equal(znovu.hodnoty.mesto, 'Jiný Tajnov', 'co bylo správně, zůstalo napsané');
      assert.deepEqual(await ulozene(pl), pred);
    }
  });

  test('stará stránka: změnu od pletařky ani od kolegy nepřepíše, ukáže dnešní údaje', async () => {
    const pl = await od.pletarka(shop);
    const f = await formularKarty(pl);
    await ulozUdaje(sql, pl.id, { ucet: JINY_UCET });
    const res = await odesli(f, { mesto: 'Starý Tajnov' });
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.ok(text(karta(html)).includes('Nic se neuložilo. Údaje se mezitím změnily. Zkontrolujte je prosím znovu.'));
    const znovu = formular(html, '/vyplata');
    assert.deepEqual([znovu.otevreny, znovu.hodnoty.ucet, znovu.hodnoty.mesto], [true, JINY_UCET, UDAJE.mesto], 've formuláři jsou dnešní údaje');
    assert.deepEqual(await ulozene(pl), { ...UDAJE, ucet: JINY_UCET, iban: JINY_IBAN });
    assert.match(kam(await odesli(znovu, { mesto: 'Nový Tajnov' })), /\?vyplata=ulozeno#vyplata$/);

    // Dvě různá uložení naráz: projde jedno, druhé se dozví, že se údaje změnily.
    const g = await formularKarty(pl);
    const stavy = (await behem(sql, (tx) => tx`SELECT 1 FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${pl.id} FOR UPDATE`,
      [() => odesli(g, { mesto: 'První' }), () => odesli(g, { mesto: 'Druhý' })])).map((r) => r.status).sort();
    assert.deepEqual(stavy, [302, 400]);
  });

  test('s IČO se datum narození nechce; u vlastní faktury stačí číslo účtu', async () => {
    const pl = await od.pletarka(shop, { profil: { ico: ICO }, udaje: { ...PRAZDNE, narozeni: null, iban: '' } });
    const { html } = await detail(pl);
    const f = formular(html, '/vyplata');
    assert.ok(!('narozeni' in f.hodnoty) && !karta(html).includes('Datum narození'));
    assert.ok(text(karta(html)).includes('Doklad k odměně Fakturu vystaví sama'));
    const povinna = [...f.html.matchAll(/<input[^>]*\bname="(\w+)"[^>]*\brequired\b/g)].map((m) => m[1]);
    assert.deepEqual(povinna, ['ucet']);
    assert.match(kam(await odesli(f, { ucet: UCET })), /\?vyplata=ulozeno#vyplata$/);
    assert.equal((await ulozene(pl)).ucet, UCET);
    assert.ok(text(karta((await detail(pl)).html)).includes('Sídlo'));
  });

  test('e-shop bez výrobních kroků, smazaný profil a neznámá pletařka: karta není a nic se nezapíše', async () => {
    const jiny = await od.eshop({ vyrobni_kroky: false });
    const pl = await od.pletarka(jiny);
    const s = await detail(pl);
    assert.equal(karta(s.html), null);
    assert.notEqual(s.cache, 'no-store', 'stránka bez karty se chová jako dřív');
    assert.ok(!s.html.includes(UCET));
    assert.equal(kam(await ucetni.post(`${await adresa(pl)}/vyplata`, { ...NAPSANO, ucet: JINY_UCET })), `${await adresa(pl)}?error=bez-pletarek`);
    assert.equal((await ulozene(pl)).ucet, UCET);

    const smazana = await od.pletarka(shop);
    const f = await formularKarty(smazana);
    await sql`UPDATE pletarky SET profil_smazan_at = NOW() WHERE id = ${smazana.id}`;
    assert.equal(karta((await detail(smazana)).html), null);
    assert.equal(kam(await odesli(f, { ucet: JINY_UCET })), `${await adresa(smazana)}?error=profil-smazan`);
    assert.equal((await ulozene(smazana)).ucet, UCET);
    for (const id of ['neni', '0'.repeat(32), "1'--"]) assert.equal((await ucetni.post(`/crm/pletarky/${encodeURIComponent(id)}/vyplata`, NAPSANO)).status, 404, id);
  });

  test('hláška jen podle známého kódu', async () => {
    const pl = await od.pletarka(shop);
    const bezHlasky = text(karta((await detail(pl)).html));
    for (const kod of ['__proto__', 'constructor', 'cokoli', '<b>x</b>']) assert.equal(text(karta((await detail(pl, `?vyplata=${encodeURIComponent(kod)}`)).html)), bezHlasky, kod);
  });

  // ── Banka ─────────────────────────────────────────────────────

  describe('Banka', () => {
    let poradi = 0;
    /** Řádky Banky s daným symbolem: [{ popisek, odkaz }] ze sloupce Zlikvidováno. */
    async function radky(vs, kdo) {
      const { id } = await od.ucetVBance();
      const res = await kdo.get(`/ucetnictvi/banka?ucet=${id}&q=${vs}`);
      assert.equal(res.status, 200);
      const telo = /<table class="data-table"[\s\S]*?<\/table>/.exec(await res.text())[0];
      return telo.split('<tr>').slice(2).map((tr) => {
        const m = /<td class="hide-mobile">\s*(?:<a href="([^"]*)" class="badge[^>]*>|<span class="badge[^>]*>)([^<]*)<\/(?:a|span)>\s*<\/td>\s*<td class="mobil">/.exec(tr);
        return { popisek: m?.[2] ?? null, odkaz: m?.[1] ?? null };
      });
    }
    /** Zaplatí doklad z banky a vrátí symbol platby, podle kterého ji najde hledání. */
    async function platba(cil) {
      const vs = `88${String(Date.now()).slice(-6)}${++poradi}`;
      await sql`UPDATE accounting_bank_transactions SET variable_symbol = ${vs} WHERE id = ${await od.zaplat(cil)}`;
      return vs;
    }

    test('u platby za odměnu je číslo dokladu, odkaz na odměnu jen s právem', async () => {
      const x = await od.zakazka(shop);
      const o = await od.odmena((await od.schval(x)).id);
      const vs = await platba({ receipt_id: o.receipt_id });
      assert.deepEqual(await radky(vs, ucetni), [{ popisek: o.cislo, odkaz: `/ucetnictvi/odmeny-pletarek/${o.public_id}` }]);
      assert.equal((await ucetni.get(`/ucetnictvi/odmeny-pletarek/${o.public_id}`)).status, 200, 'odkaz někam vede');
      assert.deepEqual(await radky(vs, bez), [{ popisek: o.cislo, odkaz: null }]);
    });

    test('vyúčtování je faktura a vede na ni jako dřív', async () => {
      const x = await od.zakazka(shop, { profil: { ico: ICO }, udaje: { narozeni: null, vyuctovani_at: new Date('2027-01-05T10:00:00Z'), vyuctovani_zneni: '2026-12-28' } });
      const o = await od.odmena((await od.schval(x)).id);
      const vs = await platba({ invoice_id: o.invoice_id });
      const { public_id: publicId } = await od.fakturaPodleId(o.invoice_id);
      for (const kdo of [ucetni, bez]) assert.deepEqual(await radky(vs, kdo), [{ popisek: o.cislo, odkaz: `/ucetnictvi/prijate-faktury/${publicId}` }]);
    });

    test('obyčejná účtenka a účtenka z Už vyplaceno za dvě zakázky: „Účtenka #…“ jako dřív a jen jednou', async () => {
      const obycejna = await od.uctenka();
      const spolecna = await od.uctenka({ amount: 1600, total_amount: 1600 });
      for (let i = 0; i < 2; i++) {
        const x = await od.zakazka(shop);
        assert.equal((await uzVyplaceno(sql, { osloveniId: x.o, receiptId: spolecna.id, castka: 800, kVyplate: 800, vyplacenoDne: '2027-03-05', now: new Date('2027-03-10T10:00:00Z') })).ok, true);
      }
      for (const u of [obycejna, spolecna]) {
        const vs = await platba({ receipt_id: u.id });
        for (const kdo of [ucetni, bez]) assert.deepEqual(await radky(vs, kdo), [{ popisek: `Účtenka #${u.id}`, odkaz: null }]);
      }
    });
  });
});
