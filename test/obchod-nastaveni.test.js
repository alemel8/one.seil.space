// Obchod → Nastavení (src/routes/obchod-nastaveni.js): pomocné funkce bez
// databáze, pak proti serveru práva (jen správce s uloženým právem),
// zapnutí katalogu s identitou a řadou, mantinely, zastavení prodeje a
// režim skladu s předpoklady (vazby, řady, doklady, potvrzení).
//
// Postavy: A správce s obchod.nastaveni, B správce bez něj (defaultDeny),
// K člen týmu s uloženým obchod.nastaveni (adminOnly ho přesto nepustí).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/obchod-nastaveni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import * as S from '../src/sklad.js';
import { datumFaktur, formularMantinelu, formularSkladu } from '../src/routes/obchod-nastaveni.js';

const C = '/obchod/nastaveni';

describe('formuláře nastavení bez databáze', () => {
  test('mantinely', () => {
    const ok = { doprava_max_kc: '150', dobirka_max_kc: '49', sleva_max_pct: '10', max_kusu_polozky: '3', max_kusu_objednavky: '5' };
    assert.deepEqual(formularMantinelu(ok), { doprava_max_kc: 150, dobirka_max_kc: 49, sleva_max_pct: 10, max_kusu_polozky: 3, max_kusu_objednavky: 5 });
    assert.equal(formularMantinelu({ ...ok, doprava_max_kc: '1 000' }).doprava_max_kc, 1000);
    for (const [k, v] of [['doprava_max_kc', '10001'], ['sleva_max_pct', '101'], ['max_kusu_polozky', '0'], ['max_kusu_objednavky', '100'],
      ['dobirka_max_kc', '-1'], ['dobirka_max_kc', '4,5'], ['doprava_max_kc', '']]) {
      assert.deepEqual(formularMantinelu({ ...ok, [k]: v }), { chyba: 'mantinely' }, `${k}=${v}`);
    }
    assert.deepEqual(formularMantinelu({ ...ok, max_kusu_polozky: '6' }), { chyba: 'mantinely' }, 'jedné sady víc než celé objednávky');
  });

  test('sklad', () => {
    const ok = { rezim: 'soubeh', lhuta_karty_min: '120', max_drzeni_karty_h: '24', lhuta_prevodu_dni: '7' };
    assert.deepEqual(formularSkladu(ok), {
      rezim: 'soubeh', lhuta_karty_min: 120, max_drzeni_karty_h: 24, lhuta_prevodu_dni: 7, faktury_od: null, potvrzeni: '', webPotvrzen: false,
    });
    assert.equal(formularSkladu({ ...ok, lhuta_prevodu_dni: '' }).lhuta_prevodu_dni, null, 'prázdná = do zaplacení');
    assert.equal(formularSkladu({ ...ok, potvrzeni: ' ostrý ' }).potvrzeni, 'OSTRÝ');
    assert.deepEqual(formularSkladu({ ...ok, rezim: 'ostre' }), { chyba: 'sklad-rezim' });
    for (const [k, v] of [['lhuta_karty_min', '89'], ['lhuta_karty_min', '1441'], ['max_drzeni_karty_h', '1'], ['max_drzeni_karty_h', '73'],
      ['lhuta_prevodu_dni', '2'], ['lhuta_prevodu_dni', '61'], ['lhuta_karty_min', 'abc']]) {
      assert.deepEqual(formularSkladu({ ...ok, [k]: v }), { chyba: 'sklad-lhuty' }, `${k}=${v}`);
    }
    assert.deepEqual(formularSkladu({ ...ok, lhuta_karty_min: '180', max_drzeni_karty_h: '2' }), { chyba: 'sklad-lhuty' }, 'lhůta nad strop');
    assert.equal(formularSkladu({ ...ok, faktury_od: '2026-12-01' }).faktury_od, '2026-12-01', 'Souběh smí mít datum faktur');
  });

  test('sklad: Evidence chce datum faktur, lhůty nechce', () => {
    const dnes = new Date('2026-12-10T12:00:00Z');
    const ev = { rezim: 'evidence', faktury_od: '2026-12-10' };
    assert.deepEqual(formularSkladu(ev, { dnes }), {
      rezim: 'evidence', lhuta_karty_min: 120, max_drzeni_karty_h: 24, lhuta_prevodu_dni: 7, faktury_od: '2026-12-10', potvrzeni: '', webPotvrzen: false,
    });
    assert.deepEqual(formularSkladu({ rezim: 'evidence' }, { dnes }), { chyba: 'sklad-faktury-od' });
    for (const d of ['2026-02-30', '2019-12-31', '2027-02-01', '10.12.2026', 'x']) {
      assert.deepEqual(formularSkladu({ ...ev, faktury_od: d }, { dnes }), { chyba: 'sklad-faktury-od' }, d);
    }
    assert.equal(datumFaktur('2027-01-10', dnes), '2027-01-10', 'měsíc dopředu ještě jde');
    assert.equal(datumFaktur('2020-01-01', dnes), '2020-01-01');
  });
});

describe('Obchod → Nastavení proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  const R = r.toUpperCase();
  const uklid = { users: [], sids: [], shops: [], karty: [] };
  const u = {};
  const f = {};
  let sql;

  const misto = (res) => new URL(res.headers.get('location') || '/', 'http://x');
  const chyba = (res) => misto(res).searchParams.get('error');
  const ulozeno = (res) => misto(res).searchParams.get('saved');
  const katalog = async () => (await sql`SELECT * FROM shop_katalog WHERE shop_id = ${f.shop}`)[0];
  const sklad = async () => (await sql`SELECT * FROM shop_sklad WHERE shop_id = ${f.shop}`)[0];
  const udalosti = async () => (await sql`SELECT count(*)::int AS n FROM katalog_udalosti WHERE shop_id = ${f.shop} AND druh = 'nastaveni'`)[0].n;

  async function uzivatel(klic, { admin = false, povolit = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`na-${klic}-${r}@example.invalid`}, 'x', 'Na', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, req: pozadavky(cookie) };
  }

  const rada = (shopId, druh) => sql`
    INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, padding, shop_id, entity_type, active)
    VALUES (${`${druh} ${r} ${shopId}`}, '', 'YYMMXXXX', 0, 1, 4, ${shopId}, ${druh}, TRUE)`;

  const skladForm = (zmeny = {}) => ({
    eshop: String(f.shop), rezim: 'soubeh', lhuta_karty_min: '120', max_drzeni_karty_h: '24', lhuta_prevodu_dni: '7', ...zmeny,
  });

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    u.A = await uzivatel('A', { admin: true, povolit: ['obchod.nastaveni', 'obchod.katalog'] });
    u.B = await uzivatel('B', { admin: true, povolit: ['obchod.katalog'] });
    u.K = await uzivatel('K', { povolit: ['obchod.nastaveni', 'obchod.katalog'] });
    // E-shop s katalogem, zatím bez identity e-mailů a bez řad.
    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`nast-${r}`}, ${`Nastavení ${r}`}, 'https://nast.example.invalid', TRUE) RETURNING id, slug`;
    uklid.shops.push(s.id);
    f.shop = s.id;
    f.slug = s.slug;
    await sql`INSERT INTO shop_katalog (shop_id) VALUES (${s.id})`;
    const [bez] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`nast-bez-${r}`}, ${`Bez katalogu ${r}`}, 'https://bez.example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(bez.id);
    f.bez = bez.id;
  });

  after(async () => {
    if (!sql) return;
    const doklady = (await sql`
      SELECT doklad_id FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty}) AND doklad_id IS NOT NULL
      UNION SELECT doklad_id FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${uklid.karty})`).map((x) => x.doklad_id);
    await sql`DELETE FROM sklad_inventury_radky WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_pohyby WHERE sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM sklad_doklady WHERE id = ANY(${doklady})`;
    await sql`DELETE FROM obchod_problemy WHERE shop_id = ANY(${uklid.shops}) OR sklad_polozka_id = ANY(${uklid.karty})`;
    await sql`DELETE FROM shop_sklad WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM shop_katalog WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${uklid.shops})`;
    await sql`DELETE FROM sklad_polozky WHERE id = ANY(${uklid.karty})`;
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM user_access WHERE user_id = ANY(${uklid.users})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('práva: jen správce s uloženým obchod.nastaveni', async () => {
    for (const x of [u.B, u.K]) {
      assert.equal((await x.req.get(C)).status, 403);
      assert.equal((await x.req.post(`${C}/prodej`, { eshop: String(f.shop), akce: 'zastavit' })).status, 403);
      assert.equal((await x.req.post(`${C}/sklad`, skladForm())).status, 403);
    }
    assert.equal((await katalog()).prodej_zastaven, false, 'bez práva se nic nezapsalo');
    assert.equal(await sklad(), undefined);
    const res = await u.A.req.get(`${C}?eshop=${f.slug}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Nastavení obchodu/);
    assert.match(html, /data-katalog-zapnout/);
    assert.match(html, /data-rezim-skladu="vypnuto"/);
    assert.match(html, /data-nastaveni-skladu/);
  });

  test('katalog: zapnout chce identitu a řadu objednávek, vypnutí drží aktivni_od', async () => {
    const zapnout = () => u.A.req.post(`${C}/katalog`, { eshop: String(f.shop), akce: 'zapnout' });
    assert.equal(chyba(await zapnout()), 'identita');
    await sql`UPDATE shops SET email_from_name = 'Nastavení', email_from_address = 'nast@example.invalid' WHERE id = ${f.shop}`;
    assert.equal(chyba(await zapnout()), 'rada-objednavka');
    assert.equal((await katalog()).aktivni, false);
    await rada(f.shop, 'objednavka');
    const verze0 = Number((await katalog()).verze);
    const u0 = await udalosti();
    assert.equal(ulozeno(await zapnout()), 'katalog-zapnut');
    const k1 = await katalog();
    assert.equal(k1.aktivni, true);
    assert.ok(k1.aktivni_od);
    assert.equal(Number(k1.verze), verze0 + 1);
    assert.equal(await udalosti(), u0 + 1);
    await zapnout();
    assert.equal(Number((await katalog()).verze), verze0 + 1, 'znovu zapnout nic nemění');

    assert.equal(ulozeno(await u.A.req.post(`${C}/katalog`, { eshop: String(f.shop), akce: 'vypnout' })), 'katalog-vypnut');
    const k2 = await katalog();
    assert.equal(k2.aktivni, false);
    assert.equal(+k2.aktivni_od, +k1.aktivni_od, 'první zapnutí se neposouvá');
    await zapnout();
    assert.equal(+(await katalog()).aktivni_od, +k1.aktivni_od);

    assert.equal(chyba(await u.A.req.post(`${C}/katalog`, { eshop: String(f.bez), akce: 'zapnout' })), 'eshop', 'e-shop bez katalogu');
    assert.equal(chyba(await u.A.req.post(`${C}/katalog`, { eshop: 'abc', akce: 'zapnout' })), 'eshop');
  });

  test('mantinely a zastavení prodeje', async () => {
    const m = { eshop: String(f.shop), doprava_max_kc: '150', dobirka_max_kc: '49', sleva_max_pct: '15', max_kusu_polozky: '2', max_kusu_objednavky: '4' };
    assert.equal(chyba(await u.A.req.post(`${C}/mantinely`, { ...m, max_kusu_polozky: '5' })), 'mantinely');
    assert.equal((await katalog()).max_kusu_polozky, 3, 'chybný formulář nic nezměnil');
    assert.equal(ulozeno(await u.A.req.post(`${C}/mantinely`, m)), 'mantinely');
    const k = await katalog();
    assert.deepEqual([k.doprava_max_kc, k.dobirka_max_kc, Number(k.sleva_max_pct), k.max_kusu_polozky, k.max_kusu_objednavky], [150, 49, 15, 2, 4]);

    assert.equal(ulozeno(await u.A.req.post(`${C}/prodej`, { eshop: String(f.shop), akce: 'zastavit' })), 'prodej-zastaven');
    assert.equal((await katalog()).prodej_zastaven, true);
    assert.match(await (await u.A.req.get(`${C}?eshop=${f.slug}`)).text(), /data-prodej-obnovit/);
    assert.equal(ulozeno(await u.A.req.post(`${C}/prodej`, { eshop: String(f.shop), akce: 'obnovit' })), 'prodej-obnoven');
    assert.equal((await katalog()).prodej_zastaven, false);
  });

  test('sklad: souběh chce vazby u všech zveřejněných produktů', async () => {
    const post = (zmeny) => u.A.req.post(`${C}/sklad`, skladForm(zmeny));
    assert.equal(chyba(await post({ lhuta_karty_min: '60' })), 'sklad-lhuty');
    assert.equal(chyba(await post()), 'sklad-bez-vazeb');
    assert.equal(chyba(await u.A.req.post(`${C}/sklad`, { ...skladForm(), eshop: String(f.bez) })), 'sklad-jen-s-katalogem');
    assert.equal((await sql`SELECT count(*)::int AS n FROM shop_sklad WHERE shop_id = ${f.bez}`)[0].n, 0);

    await sql`INSERT INTO shop_sklad (shop_id) VALUES (${f.shop})`;
    const [k] = await sql`INSERT INTO sklad_polozky (kod, nazev) VALUES (${`NAST${R}`}, ${`Sada ${r}`}) RETURNING id`;
    uklid.karty.push(k.id);
    f.karta = k.id;
    await sql`INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id) VALUES (${f.shop}, 'NA-AKA', ${k.id})`;
    await sql`
      INSERT INTO katalog_produkty (shop_id, sku, slug, nazev, cena, zverejneno, poprve_zverejneno_at)
      VALUES (${f.shop}, 'NA-AKA', 'na-aka', 'Aka', 4990, TRUE, now()), (${f.shop}, 'NA-MID', 'na-mid', 'Midori', 3990, TRUE, now())`;
    assert.equal(chyba(await post()), 'sklad-zverejnene-bez-vazby');
    await sql`UPDATE katalog_produkty SET zverejneno = FALSE WHERE shop_id = ${f.shop} AND sku = 'NA-MID'`;

    assert.equal(ulozeno(await post({ lhuta_prevodu_dni: '' })), 'sklad');
    const s = await sklad();
    assert.equal(s.rezim, 'soubeh');
    assert.ok(s.sledovat_od);
    assert.equal(s.lhuta_prevodu_dni, null);
    f.sledovatOd = s.sledovat_od;
  });

  test('sklad: ostrý chce řady, doklad u každé karty, OSTRÝ a potvrzení webu', async () => {
    const post = (zmeny) => u.A.req.post(`${C}/sklad`, skladForm({ rezim: 'ostry', ...zmeny }));
    assert.equal(chyba(await post({ potvrzeni: 'OSTRÝ', web: '1' })), 'rady');
    await rada(f.shop, 'zalohova_faktura');
    await rada(f.shop, 'faktura');
    assert.equal(chyba(await post({ potvrzeni: 'OSTRÝ', web: '1' })), 'sklad-bez-dokladu');
    const znacka = (await S.znackyKaret(sql, [f.karta])).get(f.karta);
    await S.transakceSkladu(sql, (tx) => S.inventura(tx, { radky: [{ kartaId: f.karta, napocitano: 0, znacka }] }));
    assert.equal(chyba(await post({ web: '1' })), 'sklad-potvrzeni-ostry');
    assert.equal(chyba(await post({ potvrzeni: 'OSTRÝ' })), 'sklad-web');
    assert.equal((await sklad()).rezim, 'soubeh', 'nic se nepřepnulo');
    assert.equal(ulozeno(await post({ potvrzeni: 'ostrý', web: '1' })), 'sklad');
    const s = await sklad();
    assert.equal(s.rezim, 'ostry');
    assert.equal(+s.sledovat_od, +f.sledovatOd, 'sledovat_od se neposouvá');
    // Lhůty jdou v ostrém měnit bez potvrzení.
    assert.equal(ulozeno(await post({ lhuta_karty_min: '180' })), 'sklad');
    assert.equal((await sklad()).lhuta_karty_min, 180);
  });

  test('sklad: vypnutí chce VYPNOUT, sledovat_od zůstane', async () => {
    const post = (zmeny) => u.A.req.post(`${C}/sklad`, skladForm({ rezim: 'vypnuto', ...zmeny }));
    assert.equal(chyba(await post()), 'sklad-potvrzeni-vypnout');
    assert.equal((await sklad()).rezim, 'ostry');
    assert.equal(ulozeno(await post({ potvrzeni: 'vypnout' })), 'sklad');
    const s = await sklad();
    assert.equal(s.rezim, 'vypnuto');
    assert.ok(s.vypnuto_od);
    assert.equal(+s.sledovat_od, +f.sledovatOd);
    const html = await (await u.A.req.get(`${C}?eshop=${f.slug}`)).text();
    assert.match(html, /data-rezim-skladu="vypnuto"/);
    assert.match(html, /Vypnuto od/);
    const [ud] = await sql`SELECT text FROM katalog_udalosti WHERE shop_id = ${f.shop} AND druh = 'nastaveni' ORDER BY id DESC LIMIT 1`;
    assert.equal(ud.text, 'Sklad: Ostrý → Vypnuto');
  });

  test('sklad: Evidence i bez katalogu, chce vazby a datum; ze Souběhu ne přímo', async () => {
    const [b] = await sql`SELECT slug FROM shops WHERE id = ${f.bez}`;
    const ev = (zmeny = {}) => u.A.req.post(`${C}/sklad`, {
      eshop: String(f.bez), rezim: 'evidence', faktury_od: '2026-12-01',
      lhuta_karty_min: '120', max_drzeni_karty_h: '24', lhuta_prevodu_dni: '7', ...zmeny,
    });
    let html = await (await u.A.req.get(`${C}?eshop=${b.slug}`)).text();
    assert.match(html, /<option value="evidence"/);
    assert.doesNotMatch(html, /<option value="soubeh"/, 'bez katalogu jen Vypnuto a Evidence');
    assert.doesNotMatch(html, /data-katalog-zapnout|data-mantinely/, 'karty katalogu jen s katalogem');
    assert.match(html, /name="faktury_od"/);

    assert.equal(chyba(await ev({ faktury_od: '' })), 'sklad-faktury-od');
    assert.equal(chyba(await ev()), 'evidence-bez-vazeb');
    assert.equal(chyba(await ev({ rezim: 'soubeh' })), 'sklad-jen-s-katalogem');

    const karta = await S.transakceSkladu(sql, async (tx) => {
      const k = await S.zalozKartu(tx, { kod: `EV-${R}`, nazev: `Evidence ${r}`, kodDodavatele: `D-${R}` });
      await S.pridejVazbu(tx, { shopId: f.bez, sku: ` ev-${r} `, kartaId: k.id });
      return k;
    });
    uklid.karty.push(karta.id);
    assert.equal(ulozeno(await ev()), 'sklad');
    const [s] = await sql`SELECT rezim, to_char(faktury_od, 'YYYY-MM-DD') AS od, sledovat_od FROM shop_sklad WHERE shop_id = ${f.bez}`;
    assert.equal(s.rezim, 'evidence');
    assert.equal(s.od, '2026-12-01');
    assert.ok(s.sledovat_od);
    html = await (await u.A.req.get(`${C}?eshop=${b.slug}`)).text();
    assert.match(html, /data-rezim-skladu="evidence"/);
    assert.match(html, /Faktury se počítají od 1\.\s12\.\s2026/);
    assert.equal(chyba(await ev({ rezim: 'vypnuto' })), 'sklad-potvrzeni-vypnout');

    // Ze Souběhu do Evidence ne přímo (rezervace by visely).
    await sql`UPDATE shop_sklad SET rezim = 'soubeh' WHERE shop_id = ${f.shop}`;
    assert.equal(chyba(await u.A.req.post(`${C}/sklad`, skladForm({ rezim: 'evidence', faktury_od: '2026-12-01' }))), 'evidence-z-rezervaci');
    await sql`UPDATE shop_sklad SET rezim = 'vypnuto' WHERE shop_id = ${f.shop}`;
  });
});
