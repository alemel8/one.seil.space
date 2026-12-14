// Rozesílky nad databází (src/rozesilky.js) – potřebuje databázi, běžící
// server ne:
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… node --test test/rozesilky-db.test.js
//
// Odeslání je podstrčené, nikam se nic neposílá. Zakládá si vlastní
// e-shopy, kontakty a pletařky s náhodnou částí a po sobě uklidí.
//
// Hlídá hlavně, komu rozesílka jde (jen spolupracující pletařky s aktivním
// účtem, každá adresa jednou, nikdy odhlášená), že se nepošle dvakrát a že
// odkaz na odhlášení funguje a platí napořád.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  SEGMENTY, ChybaRozesilky, dorucCekajici, dorucJednomu, odhlasitAdresu, odhlasitTokenem, poctyPrijemcu,
  prehledPrijemcu, prihlasitAdresu, spustRozeslani, stavTokenu, tokenAdresy, uzavriHotove, zkusitZnovu,
} from '../src/rozesilky.js';
import { BrandIncompleteError } from '../src/brand.js';
import { closeAll } from '../src/db.js';

const url = process.env.DATABASE_URL ?? '';
const PRESKOCIT = !url && 'bez DATABASE_URL';
if (url && !/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  throw new Error('Test zakládá a maže e-shopy a pletařky – pusť ho jen proti lokální databázi');
}

const r = crypto.randomBytes(4).toString('hex');
const NYNI = new Date('2026-12-13T10:00:00Z');
let sql;
const uklid = { shops: [], kontakty: [] };
let poradi = 0;

async function eshop({ identita = true } = {}) {
  const [s] = await sql`
    INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to, odhlaseni_na_webu)
    VALUES (${`rz-${r}-${uklid.shops.length}`}, ${`Rozesílky ${r}`}, 'https://dilna.example.invalid', TRUE,
            ${identita ? 'Dílna test' : ''}, ${identita ? 'noreply@example.invalid' : ''}, 'info@example.invalid', TRUE)
    RETURNING id`;
  uklid.shops.push(s.id);
  return s.id;
}

/** Pletařka s kontaktem a účtem; `over` přepíše stav, účet, ověření a lhůtu. */
async function pletarka(shopId, email, over = {}) {
  poradi += 1;
  const o = { stav: 'spolupracuje', registrovana: true, aktivni: true, overena: true, smazatPo: '2027-12-31', smazana: false, ...over };
  const kontakt = `tst-rz-c-${r}-${poradi}`;
  await sql`INSERT INTO crm_contacts (id, email, first_name, last_name) VALUES (${kontakt}, ${email}, 'Pletařka', ${String(poradi)})`;
  uklid.kontakty.push(kontakt);
  await sql`INSERT INTO crm_contact_shops (contact_id, shop_id, is_registered, active) VALUES (${kontakt}, ${shopId}, ${o.registrovana}, ${o.aktivni})`;
  await sql`
    INSERT INTO pletarky (id, contact_id, shop_id, smazat_po, zdroj, stav, email_overen_at, profil_smazan_at)
    VALUES (${`tst-rz-p-${r}-${poradi}`}, ${kontakt}, ${shopId}, ${o.smazatPo}, 'obsluha', ${o.stav},
            ${o.overena ? NYNI : null}, ${o.smazana ? NYNI : null})`;
}

async function rozesilka(shopId, over = {}) {
  const [x] = await sql`
    INSERT INTO rozesilky (shop_id, segment, predmet, nadtitulek, nadpis, text)
    VALUES (${shopId}, 'pletarky', ${over.predmet ?? 'Chcete u nás prodávat?'}, 'Pro pletařky', ${over.nadpis ?? 'Chystáme sekci'},
            ${over.text ?? 'Dobrý den,\n\n[[Odpovědět|mailto:{email}]]'})
    RETURNING id`;
  return x.id;
}

/** Podstrčené odeslání: zapíše zprávu, `chyba` pro adresu vyhodí. */
function posta({ chyba = null } = {}) {
  const odeslane = [];
  const odeslat = async (zprava) => {
    if (chyba && zprava.to === chyba) throw new Error('Resend 422: neplatná adresa');
    odeslane.push(zprava);
    return { id: `re_${odeslane.length}`, subject: zprava.subject };
  };
  return { odeslane, odeslat };
}

const ISSUER = { name: 'SEIL s.r.o.', ico: '1' };

describe('rozesílky nad databází', { skip: PRESKOCIT }, () => {
  before(() => {
    sql = postgres(url, { max: 3, onnotice: () => {} });
  });

  after(async () => {
    if (!sql) return;
    if (uklid.shops.length) {
      await sql`DELETE FROM rozesilky WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM pletarky WHERE shop_id = ANY(${uklid.shops})`;
      await sql`DELETE FROM crm_contact_shops WHERE shop_id = ANY(${uklid.shops})`;
    }
    if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
    await closeAll();
  });

  test('segment pletařky: jen spolupracující s aktivním účtem, každá adresa jednou', async () => {
    const shopId = await eshop();
    const cizi = await eshop();
    await pletarka(shopId, `ano-${r}@example.invalid`);
    await pletarka(shopId, `  Velka-${r}@Example.invalid `, { overena: false });
    await pletarka(shopId, `velka-${r}@example.invalid`);                          // stejná adresa podruhé
    await pletarka(shopId, `nespolupracuje-${r}@example.invalid`, { stav: 'nespolupracuje' });
    await pletarka(shopId, `neaktivni-${r}@example.invalid`, { aktivni: false });
    await pletarka(shopId, `bez-uctu-${r}@example.invalid`, { registrovana: false });
    await pletarka(shopId, `po-lhute-${r}@example.invalid`, { smazatPo: '2026-12-12' });
    await pletarka(shopId, `smazana-${r}@example.invalid`, { smazana: true });
    await pletarka(shopId, 'bez-zavinace');
    await pletarka(cizi, `cizi-${r}@example.invalid`);

    const prijemci = await SEGMENTY.pletarky.prijemci(sql, shopId, NYNI);
    assert.deepEqual(prijemci.map((p) => p.email).sort(), [`ano-${r}@example.invalid`, `velka-${r}@example.invalid`]);
    assert.equal(prijemci.find((p) => p.email.startsWith('velka')).overeno, true, 'z duplicit vyhraje ověřená');

    await odhlasitAdresu(sql, shopId, `ANO-${r}@example.invalid`, 'rucne');
    assert.deepEqual(await prehledPrijemcu(sql, shopId, 'pletarky', NYNI), { celkem: 2, odhlaseno: 1, neovereno: 0, nahrano: 0, budou: 1 });
    assert.deepEqual(await prehledPrijemcu(sql, shopId, 'neznamy', NYNI), { celkem: 0, odhlaseno: 0, neovereno: 0, nahrano: 0, budou: 0 });
  });

  test('spuštění zapíše příjemce bez odhlášených, podruhé neprojde', async () => {
    const shopId = await eshop();
    await pletarka(shopId, `a-${r}@example.invalid`);
    await pletarka(shopId, `b-${r}@example.invalid`);
    await pletarka(shopId, `odhlasena-${r}@example.invalid`);
    await odhlasitAdresu(sql, shopId, `odhlasena-${r}@example.invalid`, 'odkaz');
    const id = await rozesilka(shopId);

    // Tlačítko Rozeslat chce test uložené verze; uložení po testu chce nový.
    await assert.rejects(spustRozeslani(sql, id, { now: NYNI, jenPoTestu: true }), (e) => e.kod === 'bez-testu');
    await sql`UPDATE rozesilky SET posledni_test_at = NOW() - INTERVAL '1 minute', upraveno_at = NOW() WHERE id = ${id}`;
    await assert.rejects(spustRozeslani(sql, id, { now: NYNI, jenPoTestu: true }), (e) => e.kod === 'bez-testu');
    await sql`UPDATE rozesilky SET posledni_test_at = NOW() WHERE id = ${id}`;

    assert.deepEqual(await spustRozeslani(sql, id, { now: NYNI, jenPoTestu: true }), { pocet: 2 });
    const [x] = await sql`SELECT stav, rozeslano_at FROM rozesilky WHERE id = ${id}`;
    assert.equal(x.stav, 'odesila_se');
    assert.equal(x.rozeslano_at.toISOString(), NYNI.toISOString());
    const prijemci = await sql`SELECT email, stav FROM rozesilky_prijemci WHERE rozesilka_id = ${id} ORDER BY email`;
    assert.deepEqual(prijemci.map((p) => [p.email, p.stav]), [[`a-${r}@example.invalid`, 'ceka'], [`b-${r}@example.invalid`, 'ceka']]);

    await assert.rejects(spustRozeslani(sql, id, { now: NYNI }), (e) => e instanceof ChybaRozesilky && e.kod === 'uz-spustena');
  });

  test('spuštění bez příjemců, s neúplným obsahem nebo značkou nic nezapíše', async () => {
    const prazdny = await eshop();
    const bez = await rozesilka(prazdny);
    await assert.rejects(spustRozeslani(sql, bez, { now: NYNI }), (e) => e.kod === 'bez-prijemcu');

    const shopId = await eshop();
    await pletarka(shopId, `c-${r}@example.invalid`);
    const neuplna = await rozesilka(shopId, { nadpis: '' });
    await assert.rejects(spustRozeslani(sql, neuplna, { now: NYNI }), (e) => e.kod === 'obsah');

    const bezZnacky = await eshop({ identita: false });
    await pletarka(bezZnacky, `d-${r}@example.invalid`);
    const bz = await rozesilka(bezZnacky);
    await assert.rejects(spustRozeslani(sql, bz, { now: NYNI }), BrandIncompleteError);

    // Web bez stránky /odhlaseni (migrace 089): odkaz na odhlášení by nikam
    // nevedl, rozesílka neodejde ani s příjemci a úplným obsahem.
    const bezOdhlaseni = await eshop();
    await sql`UPDATE shops SET odhlaseni_na_webu = FALSE WHERE id = ${bezOdhlaseni}`;
    await pletarka(bezOdhlaseni, `e-${r}@example.invalid`);
    const bo = await rozesilka(bezOdhlaseni);
    await assert.rejects(spustRozeslani(sql, bo, { now: NYNI }), (e) => e instanceof ChybaRozesilky && e.kod === 'bez-odhlaseni');

    for (const id of [bez, neuplna, bz, bo]) {
      const [{ stav }] = await sql`SELECT stav FROM rozesilky WHERE id = ${id}`;
      assert.equal(stav, 'koncept');
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM rozesilky_prijemci WHERE rozesilka_id = ${id}`;
      assert.equal(n, 0);
    }
  });

  test('doručení: každý příjemce jednou, s odkazem na odhlášení; odhlášený mezitím vynechán; chyba jde zkusit znovu', async () => {
    const shopId = await eshop();
    for (const k of ['e1', 'e2', 'e3', 'spatna']) await pletarka(shopId, `${k}-${r}@example.invalid`);
    const id = await rozesilka(shopId);
    await spustRozeslani(sql, id, { now: NYNI });
    await odhlasitAdresu(sql, shopId, `e3-${r}@example.invalid`, 'odkaz');   // po spuštění, před odesláním

    const p = posta({ chyba: `spatna-${r}@example.invalid` });
    const vysledky = [];
    for (;;) {
      const v = await dorucJednomu(sql, { odeslat: p.odeslat, issuer: ISSUER, rozesilkaId: id });
      if (!v) break;
      vysledky.push(v.vysledek);
    }
    assert.deepEqual(vysledky.sort(), ['chyba', 'odeslano', 'odeslano', 'vynechano']);
    assert.deepEqual(p.odeslane.map((z) => z.to).sort(), [`e1-${r}@example.invalid`, `e2-${r}@example.invalid`]);

    const z = p.odeslane[0];
    assert.equal(z.subject, 'Chcete u nás prodávat?');
    const [{ token }] = await sql`SELECT token FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${z.to}`;
    assert.equal(z.odhlasitUrl, `https://dilna.example.invalid/odhlaseni?t=${token}`);
    assert.equal(z.odhlasitPost, `https://dilna.example.invalid/api/odhlaseni?t=${token}`);
    assert.ok(z.html.includes(`odhlaseni?t=${token}`));
    assert.match(z.html, /href="mailto:info@example\.invalid"/, '{email} je adresa pro odpovědi');
    assert.match(z.text, /Odhlásit se z těchto e-mailů: https:\/\/dilna\.example\.invalid\/odhlaseni\?t=/);
    assert.match(z.html, /SEIL s\.r\.o\./);

    const radky = await sql`SELECT email, stav, chyba, resend_id FROM rozesilky_prijemci WHERE rozesilka_id = ${id} ORDER BY email`;
    const podle = Object.fromEntries(radky.map((x) => [x.email.split('-')[0], x]));
    assert.equal(podle.e3.stav, 'vynechano');
    assert.equal(podle.spatna.stav, 'chyba');
    assert.match(podle.spatna.chyba, /Resend 422/);
    assert.match(podle.e1.resend_id, /^re_\d$/);

    // Všichni jsou vyřízení: rozesílka se uzavře, Zkusit znovu ji otevře jen pro chybné.
    const hotove = (await uzavriHotove(sql)).map((x) => x.id);
    assert.ok(hotove.includes(id));
    assert.deepEqual(await poctyPrijemcu(sql, id), { ceka: 0, odeslano: 2, chyba: 1, vynechano: 1, celkem: 4 });
    assert.equal(await zkusitZnovu(sql, id), 1);
    const [{ stav }] = await sql`SELECT stav FROM rozesilky WHERE id = ${id}`;
    assert.equal(stav, 'odesila_se');

    const znovu = posta();
    assert.deepEqual(await dorucCekajici(null, { sql, odeslat: znovu.odeslat, pauzaMs: 0, rozesilkaId: id }), { odeslano: 1, chyb: 0, vynechano: 0 });
    assert.deepEqual(znovu.odeslane.map((x) => x.to), [`spatna-${r}@example.invalid`]);
    const [{ stav: konec, dokonceno_at }] = await sql`SELECT stav, dokonceno_at FROM rozesilky WHERE id = ${id}`;
    assert.equal(konec, 'odeslana');
    assert.ok(dokonceno_at);
    assert.equal(await zkusitZnovu(sql, id), 0, 'bez chyb nic');
  });

  test('dva doručovatelé najednou nepošlou nikomu dvakrát', async () => {
    const shopId = await eshop();
    for (let i = 0; i < 6; i++) await pletarka(shopId, `soubeh${i}-${r}@example.invalid`);
    const id = await rozesilka(shopId);
    await spustRozeslani(sql, id, { now: NYNI });
    const p = posta();
    const pomale = async (z) => { await new Promise((res) => setTimeout(res, 15)); return p.odeslat(z); };
    const jeden = async () => {
      for (;;) {
        const v = await dorucJednomu(sql, { odeslat: pomale, issuer: ISSUER, rozesilkaId: id });
        if (!v) return;
      }
    };
    await Promise.all([jeden(), jeden()]);
    const adresy = p.odeslane.map((z) => z.to);
    assert.equal(adresy.length, 6);
    assert.equal(new Set(adresy).size, 6);
  });

  test('koncept ani rozeslaná rozesílka se nedoručuje, koncept nejde zkusit znovu', async () => {
    const shopId = await eshop();
    await pletarka(shopId, `k-${r}@example.invalid`);
    const id = await rozesilka(shopId);
    await sql`INSERT INTO rozesilky_prijemci (rozesilka_id, email) VALUES (${id}, ${`k-${r}@example.invalid`})`;
    assert.equal(await dorucJednomu(sql, { odeslat: posta().odeslat, issuer: ISSUER, rozesilkaId: id }), null);
    assert.equal(await zkusitZnovu(sql, id), 0);
  });

  test('odhlášení tokenem: maskovaná adresa, opakovaně bez chyby, token stejný napořád', async () => {
    const shopId = await eshop();
    const jiny = await eshop();
    const adresa = `odhlas-${r}@example.invalid`;
    const token = await tokenAdresy(sql, shopId, adresa.toUpperCase());
    assert.equal(await tokenAdresy(sql, shopId, adresa), token, 'druhý e-mail má stejný odkaz');
    assert.match(token, /^[A-Za-z0-9_-]{32}$/);

    assert.deepEqual(await stavTokenu(sql, shopId, token), { email: 'o***@example.invalid', odhlaseno: false });
    assert.equal(await stavTokenu(sql, jiny, token), null, 'token jiného e-shopu neplatí');
    assert.equal(await odhlasitTokenem(sql, jiny, token), null);
    assert.equal(await stavTokenu(sql, shopId, 'x'.repeat(32)), null);
    assert.equal(await stavTokenu(sql, shopId, "' OR 1=1 --"), null);

    assert.deepEqual(await odhlasitTokenem(sql, shopId, token), { email: 'o***@example.invalid', uzOdhlaseno: false });
    assert.deepEqual(await odhlasitTokenem(sql, shopId, token), { email: 'o***@example.invalid', uzOdhlaseno: true });
    const [a] = await sql`SELECT odhlaseno_at, zdroj FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${adresa}`;
    assert.ok(a.odhlaseno_at);
    assert.equal(a.zdroj, 'odkaz');
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM rozesilky_adresy WHERE shop_id = ${jiny}`;
    assert.equal(n, 0, 'u jiného e-shopu adresa odhlášená není');
  });

  test('odhlášení z pokladny a ručně, zrušení odhlášení', async () => {
    const shopId = await eshop();
    const adresa = `pokladna-${r}@example.invalid`;
    assert.equal(await odhlasitAdresu(sql, shopId, 'neni-adresa', 'pokladna'), false);
    assert.equal(await odhlasitAdresu(sql, shopId, ` ${adresa.toUpperCase()} `, 'pokladna'), true);
    const [a] = await sql`SELECT odhlaseno_at, zdroj, token FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${adresa}`;
    assert.equal(a.zdroj, 'pokladna');

    await odhlasitAdresu(sql, shopId, adresa, 'rucne');
    const [b] = await sql`SELECT odhlaseno_at, zdroj, token FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${adresa}`;
    assert.equal(b.zdroj, 'pokladna', 'už odhlášenou nechá být');
    assert.equal(b.odhlaseno_at.getTime(), a.odhlaseno_at.getTime());
    assert.equal(b.token, a.token);

    assert.equal(await prihlasitAdresu(sql, shopId, adresa.toUpperCase()), true);
    assert.equal(await prihlasitAdresu(sql, shopId, adresa), false, 'už přihlášená');
    const [c] = await sql`SELECT odhlaseno_at, zdroj FROM rozesilky_adresy WHERE shop_id = ${shopId} AND email = ${adresa}`;
    assert.equal(c.odhlaseno_at, null);
    assert.equal(c.zdroj, '');
  });
});
