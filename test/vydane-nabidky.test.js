// Vydané nabídky proti serveru (src/routes/vydane-nabidky.js a karta
// Navázané doklady na poptávce v src/routes/poptavky.js): založení z poptávky,
// seznam, záložky a hledání, úpravy tužkou a zamčené konečné stavy, rozsah
// a právo, staré adresy karty Nabídka, smazání poptávky a lhůta uchování.
//
// Postavy: P správce se Všemi systémy, R člen týmu přiřazený k systému A,
// S člen bez systému, N bez práva Vydané nabídky. Systémy A (člověk R) a B.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/vydane-nabidky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, idZAdresy as idZVerejneAdresy } from './pomocnici/verejne.js';

const CESTA = '/ucetnictvi/vydane-nabidky';
const POPTAVKY = '/ucetnictvi/poptavky';

describe('vydané nabídky proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [] };
  const u = {};
  const sys = {};
  const pop = {};
  let sql;

  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];
  const radky = async (id) => sql`SELECT sku, nazev, pocet, cena_za_kus, poznamka FROM nabidky_polozky WHERE nabidka_id = ${id} ORDER BY poradi, id`;
  const udalosti = async (id) => sql`SELECT druh, text FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY id`;
  // Přesměrování po založení vede na adresu s veřejným ID (src/verejne-adresy.js).
  const idZAdresy = (res) => idZVerejneAdresy(sql, res.headers.get('location'));

  async function uzivatel(klic, { admin = false, vse = false, zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`vn-${klic}-${r}@example.invalid`}, 'x', 'Vn', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id, public_id`;
    uklid.users.push(x.id);
    if (vse) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, cookie, req: pozadavky(cookie) };
  }

  let poradi = 0;
  async function vloz(pripona, { shop = null, vyrizuje = null, zdroj = 'eshop', stav = 'nova', telefon = '', postaru = false, kosik = [] } = {}) {
    const id = `vn${r}${pripona}`;
    poradi++;
    await sql`
      INSERT INTO poptavky (id, cislo, shop_id, zdroj, typ, nazev, jmeno, email, telefon, stav, vyrizuje, jazyk,
                            prijato_at, smazat_po, nabidka_text, nabidka_plati_do, nabidka_odeslana_at)
      VALUES (${id}, ${`VN${r}-${pripona}`}, ${shop}, ${zdroj}, 'Svetr', ${`Svetr ${pripona} ${r}`}, ${`Zákazník ${r} ${pripona}`},
              ${`vn-${pripona}-${r}@example.invalid`}, ${telefon}, ${stav}, ${vyrizuje}, 'cs',
              NOW() - ${`${poradi} minutes`}::interval, CURRENT_DATE + 365,
              ${postaru ? 'Dobrý den, posíláme nabídku postaru.' : ''}, ${postaru ? sql`CURRENT_DATE + 30` : null},
              ${postaru ? sql`NOW() - interval '2 days'` : null})`;
    for (const [i, k] of kosik.entries()) {
      await sql`INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus, poznamka)
                VALUES (${id}, ${i}, ${k.sku}, ${k.nazev}, ${k.pocet}, ${k.cena}, '')`;
    }
    return { id, cislo: `VN${r}-${pripona}` };
  }

  const KOSIK = [
    { sku: 'PRIZE-1', nazev: 'Příze Merino', pocet: 3, cena: 350 },
    { sku: 'DOPRAVA', nazev: 'Doprava', pocet: 1, cena: 89 },
  ];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();

    u.P = await uzivatel('P', { admin: true, vse: true });
    u.R = await uzivatel('R');
    u.S = await uzivatel('S');
    u.N = await uzivatel('N', { zakazat: ['ucetnictvi.vydane-nabidky'] });

    for (const k of ['A', 'B']) {
      const [s] = await sql`
        INSERT INTO shops (slug, name, url, active) VALUES (${`vn${k.toLowerCase()}-${r}`}, ${`Systém ${k} ${r}`}, 'https://vn.example.invalid', TRUE)
        RETURNING id, slug, name`;
      uklid.shops.push(s.id);
      sys[k] = s;
    }
    await sql`INSERT INTO shop_poptavky (shop_id, vyrizuje) VALUES (${sys.A.id}, ${u.R.id})`;

    pop.a = await vloz('a', { shop: sys.A.id, vyrizuje: u.R.id, telefon: '+420 777 123 456', kosik: KOSIK });
    pop.b = await vloz('b', { shop: sys.B.id, kosik: KOSIK });
    pop.postaru = await vloz('postaru', { zdroj: 'rucne', postaru: true, kosik: [{ sku: '', nazev: 'Upletení svetru', pocet: 1, cena: 4500 }] });
    pop.zrusena = await vloz('zrusena', { shop: sys.A.id, vyrizuje: u.R.id, stav: 'zrusena' });
    pop.smaz = await vloz('smaz', { zdroj: 'rucne', shop: sys.A.id, vyrizuje: u.R.id, kosik: KOSIK });
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE id LIKE ${`vn${r}%`}`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  test('Vytvořit nabídku: číslo Q, snímek zákazníka a řádky košíku, události na obou', async () => {
    const res = await u.R.req.post(`${POPTAVKY}/${pop.a.id}/vytvorit-nabidku`);
    assert.equal(res.status, 303);
    assert.match(res.headers.get('location'), /\?upravit=1&saved=zalozena$/);
    const id = await idZAdresy(res);
    const n = await nabidka(id);
    pop.a.nabidka = n;
    assert.match(n.cislo, /^Q\d{2}-\d{4}$/);
    assert.equal(n.stav, 'rozpracovana');
    assert.equal(n.poptavka_id, pop.a.id);
    assert.equal(n.jmeno, `Zákazník ${r} a`);
    assert.equal(n.email, `vn-a-${r}@example.invalid`);
    assert.equal(n.created_by, u.R.id);
    assert.deepEqual((await radky(id)).map(x => [x.sku, x.nazev, x.pocet, x.cena_za_kus]),
      [['PRIZE-1', 'Příze Merino', 3, 350], ['DOPRAVA', 'Doprava', 1, 89]]);
    assert.deepEqual((await udalosti(id)).map(x => x.druh), ['zalozena']);
    const [ud] = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${pop.a.id} AND druh = 'nabidka'`;
    assert.equal(ud.text, `Vytvořena nabídka ${n.cislo}`);

    const html = await (await u.R.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1&saved=zalozena`))).text();
    assert.match(html, /data-rezim="upravy"/);
    assert.ok(html.includes('Nabídka založena.'), 'hláška po založení');
    assert.ok(html.includes('name="polozka_0_nazev" value="Příze Merino"'), 'řádky v editoru');
    assert.ok(html.includes('name="polozka_4_nazev" value=""'), 'tři prázdné řádky navíc');
    assert.match(html, /data-soucet>1[\s\u00a0]139 Kč/, 'součet 3 × 350 + 89');
  });

  test('bez práva Vydané nabídky: tlačítko chybí, založení 403, seznam 403', async () => {
    const res = await u.N.req.post(`${POPTAVKY}/${pop.a.id}/vytvorit-nabidku`);
    // N není přiřazený k systému A a poptávku nevyřizuje: preHandler poptávek ji nenajde.
    assert.equal(res.status, 404);
    const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM nabidky WHERE poptavka_id = ${pop.a.id}`;
    assert.equal(count, 1);
    await sql`UPDATE poptavky SET vyrizuje = ${u.N.id} WHERE id = ${pop.b.id}`;
    try {
      assert.equal((await u.N.req.post(`${POPTAVKY}/${pop.b.id}/vytvorit-nabidku`)).status, 403);
      const html = await (await u.N.req.get(await verejna(sql, `${POPTAVKY}/${pop.b.id}`))).text();
      assert.ok(!html.includes('data-vytvorit-nabidku'), 'bez práva tlačítko není');
      assert.ok(html.includes('Nabídku vytvoří ten, kdo má přístup k Vydaným nabídkám.'));
      assert.equal((await u.N.req.get(CESTA)).status, 403);
    } finally {
      await sql`UPDATE poptavky SET vyrizuje = NULL WHERE id = ${pop.b.id}`;
    }
  });

  test('rozsah: nabídku cizího systému člen nevidí v seznamu, detailu ani akcích', async () => {
    const res = await u.P.req.post(`${POPTAVKY}/${pop.b.id}/vytvorit-nabidku`);
    pop.b.nabidka = await nabidka(await idZAdresy(res));
    const id = pop.b.nabidka.id;
    const detail = await verejna(sql, `${CESTA}/${id}`);
    for (const [x, ok] of [[u.R, false], [u.S, false], [u.P, true]]) {
      assert.equal((await x.req.get(detail)).status, ok ? 200 : 404);
      const seznam = await (await x.req.get(`${CESTA}?tab=vse&q=${encodeURIComponent(pop.b.nabidka.cislo)}`)).text();
      assert.equal(seznam.includes(`>${pop.b.nabidka.cislo}<`), ok);
    }
    assert.equal((await u.R.req.post(`${CESTA}/${id}/zrusit`)).status, 404);
    assert.equal((await u.S.req.post(`${CESTA}/${id}`, { nazev: 'Cizí' })).status, 404);
    assert.equal((await nabidka(id)).stav, 'rozpracovana');
    assert.equal((await u.R.req.get(`${CESTA}/neexistuje-${r}`)).status, 404);

    const html = await (await u.R.req.get(`${CESTA}?tab=vse&q=${r}`)).text();
    assert.match(html, /data-rozsah>Vidíte nabídky k poptávkám systémů/);
    assert.ok(html.includes(pop.a.nabidka.cislo));
    assert.ok(!html.includes(pop.b.nabidka.cislo));

    // Stará adresa cizí nabídky taky nenalezena: přesměrování na veřejnou adresu
    // by prozradilo veřejné ID nabídky, kterou nevidí (src/verejne-adresy.js, bod 2).
    for (const x of [u.R, u.S]) assert.equal((await x.req.get(`${CESTA}/${id}`)).status, 404, 'stará adresa');
  });

  test('seznam: záložky, dlaždice a hledání podle Q, POP a číslic telefonu', async () => {
    const n = pop.a.nabidka;
    for (const q of [n.cislo, pop.a.cislo, '777123456', `vn-a-${r}`]) {
      const html = await (await u.R.req.get(`${CESTA}?tab=vse&q=${encodeURIComponent(q)}`)).text();
      assert.ok(html.includes(`>${n.cislo}<`), `hledání „${q}“`);
    }
    const otevrene = await (await u.R.req.get(`${CESTA}?q=${encodeURIComponent(n.cislo)}`)).text();
    assert.ok(otevrene.includes(`>${n.cislo}<`), 'rozpracovaná je na záložce Otevřené');
    assert.match(otevrene, /Otevřené <span class="tab-pocet">1<\/span>/);
    const schvalene = await (await u.R.req.get(`${CESTA}?tab=schvalene&q=${encodeURIComponent(n.cislo)}`)).text();
    assert.ok(!schvalene.includes(`>${n.cislo}<`));
    const eshop = await (await u.R.req.get(`${CESTA}?eshop=${sys.A.slug}&tab=vse&q=${r}`)).text();
    assert.ok(eshop.includes(`Vydané nabídky ${sys.A.name}`));
    assert.ok(eshop.includes(`>${n.cislo}<`));
    assert.equal((await u.R.req.get(`${CESTA}?eshop=${sys.B.slug}`)).status, 404, 'cizí e-shop bez nabídek uživatele');
    // Po platnosti: odeslaná s prošlou platností.
    await sql`UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW(), plati_do = CURRENT_DATE - 1 WHERE id = ${n.id}`;
    try {
      const po = await (await u.R.req.get(`${CESTA}?tab=po-platnosti&q=${encodeURIComponent(n.cislo)}`)).text();
      assert.ok(po.includes(`>${n.cislo}<`));
      assert.ok(po.includes('badge-varovani">Po platnosti<'));
      const detail = await (await u.R.req.get(await verejna(sql, `${CESTA}/${n.id}`))).text();
      assert.ok(detail.includes('data-po-platnosti'));
    } finally {
      await sql`UPDATE nabidky SET stav = 'rozpracovana', odeslana_at = NULL, plati_do = NULL WHERE id = ${n.id}`;
    }
  });

  test('hledání v hlavičce: skupina Vydané nabídky jen v rozsahu', async () => {
    const q = encodeURIComponent(pop.a.nabidka.cislo);
    const r1 = await (await u.R.req.get(`/hledat?q=${q}`)).text();
    assert.ok(r1.includes('Vydané nabídky'));
    const odkaz = await verejna(sql, `${CESTA}/${pop.a.nabidka.id}`);
    assert.ok(r1.includes(odkaz));
    const s1 = await (await u.S.req.get(`/hledat?q=${q}`)).text();
    assert.ok(!s1.includes(odkaz) && !s1.includes(`${CESTA}/${pop.a.nabidka.id}`));
  });

  test('tužka → Uložit: zákazník, platnost, text a řádky; úprava odeslané jde do historie', async () => {
    const id = pop.a.nabidka.id;
    const formular = {
      jmeno: 'Jana Nováková', firma: '', ico: '', jazyk: 'cs', email: `vn-a-${r}@example.invalid`, telefon: '777 123 456',
      nazev: `Svetr pro Janu ${r}`, plati_do: '2099-01-31', text: 'Dobrý den,\r\nposíláme nabídku.', poznamka_obsluhy: 'interní',
      polozka_0_nazev: 'Příze Merino', polozka_0_sku: 'PRIZE-1', polozka_0_pocet: '4', polozka_0_cena: '350',
      polozka_1_nazev: 'Doprava', polozka_1_sku: 'DOPRAVA', polozka_1_pocet: '1', polozka_1_cena: '89',
      polozka_2_nazev: 'Práce pletařky', polozka_2_sku: '', polozka_2_pocet: '1', polozka_2_cena: '2500',
    };
    const res = await u.R.req.post(`${CESTA}/${id}`, formular);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    const n = await nabidka(id);
    assert.equal(n.jmeno, 'Jana Nováková');
    assert.equal(n.nazev, `Svetr pro Janu ${r}`);
    assert.equal(n.text, 'Dobrý den,\nposíláme nabídku.');
    assert.equal(n.poznamka_obsluhy, 'interní');
    assert.equal(n.modified_by, u.R.id);
    assert.equal((await radky(id)).length, 3);
    assert.deepEqual((await udalosti(id)).map(x => x.druh), ['zalozena'], 'rozpracovaná úpravu do historie nepíše');
    // Poptávka zůstává, jak byla: nabídka je snímek.
    const [p] = await sql`SELECT jmeno FROM poptavky WHERE id = ${pop.a.id}`;
    assert.equal(p.jmeno, `Zákazník ${r} a`);

    // Chyby se vrací do režimu úprav.
    assert.equal((await u.R.req.post(`${CESTA}/${id}`, { ...formular, polozka_0_cena: '1,5' })).headers.get('location'),
      await verejna(sql, `${CESTA}/${id}?error=polozky&upravit=1`));
    assert.equal((await u.R.req.post(`${CESTA}/${id}`, { ...formular, email: '', telefon: '' })).headers.get('location'),
      await verejna(sql, `${CESTA}/${id}?error=kontakt&upravit=1`));
    assert.equal((await u.R.req.post(`${CESTA}/${id}`, { ...formular, plati_do: '2026-02-30' })).headers.get('location'),
      await verejna(sql, `${CESTA}/${id}?error=datum&upravit=1`));

    // Odeslaná: změna řádků se zapíše, beze změny ne.
    await sql`UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW() WHERE id = ${id}`;
    await u.R.req.post(`${CESTA}/${id}`, formular);
    assert.deepEqual((await udalosti(id)).map(x => x.druh), ['zalozena'], 'Uložit beze změny řádků');
    await u.R.req.post(`${CESTA}/${id}`, { ...formular, polozka_2_cena: '2700' });
    const posledni = (await udalosti(id)).at(-1);
    assert.equal(posledni.druh, 'uprava');
    assert.match(posledni.text, /součet 3[\s\u00a0]989 → 4[\s\u00a0]189 Kč/);

    // Aktivní zábor odesílání úpravu odmítne.
    await sql`UPDATE nabidky SET odesila_od = NOW() WHERE id = ${id}`;
    assert.equal((await u.R.req.post(`${CESTA}/${id}`, formular)).headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=odesilaSe`));
    await sql`UPDATE nabidky SET odesila_od = NOW() - interval '2 minutes' WHERE id = ${id}`;
    assert.equal((await u.R.req.post(`${CESTA}/${id}`, formular)).headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`), 'starý zábor nevadí');
  });

  test('odmítnutí a zrušení podle tabulky stavů; konečný stav je zamčený', async () => {
    const id = pop.a.nabidka.id;
    // Odeslaná (předchozí test): odmítnutí s důvodem. Lhůta uchování poptávky
    // se prodlouží (zákazník odpověděl), jako po odeslání.
    await sql`UPDATE poptavky SET smazat_po = CURRENT_DATE + 10 WHERE id = ${pop.a.id}`;
    const res = await u.R.req.post(`${CESTA}/${id}/odmitnout`, { duvod: 'Moc drahé' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=odmitnuta`));
    const n = await nabidka(id);
    assert.equal(n.stav, 'odmitnuta');
    assert.equal(n.duvod_odmitnuti, 'Moc drahé');
    assert.ok(n.rozhodnuto_at);
    assert.match((await udalosti(id)).at(-1).text, /Odeslaná → Odmítnutá\. Zákazník nabídku odmítl: Moc drahé/);
    // Poptávka zůstává otevřená, s delší lhůtou a událostí.
    const [p] = await sql`SELECT stav, smazat_po >= CURRENT_DATE + 300 AS delsi FROM poptavky WHERE id = ${pop.a.id}`;
    assert.equal(p.stav, 'nova');
    assert.equal(p.delsi, true, 'lhůta uchování prodloužená o uchování e-shopu');
    const [up] = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${pop.a.id} AND druh = 'nabidka' ORDER BY id DESC LIMIT 1`;
    assert.equal(up.text, `Zákazník odmítl nabídku ${pop.a.nabidka.cislo}: Moc drahé`);

    assert.equal((await u.R.req.post(`${CESTA}/${id}`, { nazev: 'X', email: 'a@b.cz' })).headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=uzavrena`));
    assert.equal((await u.R.req.post(`${CESTA}/${id}/zrusit`)).headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=uzavrena#rozhodnuti`));
    const html = await (await u.R.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text();
    assert.ok(!html.includes('data-upravit-otevrit'), 'konečný stav nemá tužku');
    assert.match(html, /data-rezim="zobrazeni"/, '?upravit=1 konečný stav neotevře');
    assert.ok(html.includes('data-rozhodnuti="odmitnuta"'));

    // Rozpracovanou nejde odmítnout (zákazník ji neviděl), jen zrušit.
    const druha = await idZAdresy(await u.R.req.post(`${POPTAVKY}/${pop.a.id}/vytvorit-nabidku`));
    assert.equal((await u.R.req.post(`${CESTA}/${druha}/odmitnout`)).headers.get('location'), await verejna(sql, `${CESTA}/${druha}?error=akce#rozhodnuti`));
    assert.equal((await u.R.req.post(`${CESTA}/${druha}/zrusit`)).headers.get('location'), await verejna(sql, `${CESTA}/${druha}?saved=zrusena`));
    assert.equal((await nabidka(druha)).stav, 'zrusena');
    assert.equal((await u.R.req.post(`${CESTA}/${id}/odmitnout`, { duvod: 'x'.repeat(1001) })).headers.get('location'),
      await verejna(sql, `${CESTA}/${id}?error=duvod#rozhodnuti`));
  });

  test('další nabídka převezme řádky a text poslední nabídky', async () => {
    const res = await u.R.req.post(`${POPTAVKY}/${pop.a.id}/vytvorit-nabidku`);
    const n = await nabidka(await idZAdresy(res));
    // Poslední je zrušená druhá nabídka, ta je kopií první (text i řádky).
    assert.equal(n.text, 'Dobrý den,\nposíláme nabídku.');
    assert.deepEqual((await radky(n.id)).map(x => x.nazev), ['Příze Merino', 'Doprava', 'Práce pletařky']);
    assert.match((await udalosti(n.id))[0].text, /řádky podle nabídky Q/);
    pop.a.treti = n;
    // Detail poptávky: karta Navázané doklady vypíše všechny nabídky.
    const html = await (await u.R.req.get(await verejna(sql, `${POPTAVKY}/${pop.a.id}`))).text();
    assert.ok(html.includes('data-retez'));
    assert.ok(html.includes(`>${pop.a.nabidka.cislo}</a>`));
    assert.ok(html.includes(`>${n.cislo}</a>`));
    assert.ok(html.includes('data-kosik'), 'košík jen ke čtení v kartě Co poslal zákazník');
    assert.ok(!html.includes('id="formNabidka"'), 'starý formulář nabídky na poptávce není');
    assert.ok(!html.includes('id="objednavka"'), 'karta Objednávka na poptávce není');
  });

  test('nabídka odeslaná postaru: karta jen ke čtení a první nabídka převezme text, řádky a platnost', async () => {
    const pred = await (await u.P.req.get(await verejna(sql, `${POPTAVKY}/${pop.postaru.id}`))).text();
    assert.ok(pred.includes('data-nabidka-postaru'));
    assert.ok(pred.includes('Dobrý den, posíláme nabídku postaru.'));
    assert.ok(!pred.includes('data-kosik'), 'řádky postaru jsou řádky nabídky, ne košík');
    const n = await nabidka(await idZAdresy(await u.P.req.post(`${POPTAVKY}/${pop.postaru.id}/vytvorit-nabidku`)));
    assert.equal(n.text, 'Dobrý den, posíláme nabídku postaru.');
    assert.ok(n.plati_do, 'budoucí platnost se převezme');
    assert.deepEqual((await radky(n.id)).map(x => [x.nazev, x.cena_za_kus]), [['Upletení svetru', 4500]]);
    assert.match((await udalosti(n.id))[0].text, /z nabídky odeslané postaru/);
    const po = await (await u.P.req.get(await verejna(sql, `${POPTAVKY}/${pop.postaru.id}`))).text();
    assert.ok(!po.includes('data-nabidka-postaru'), 'po založení nové nabídky karta zmizí');
    // Nabídka bez e-shopu: detail se značkou SEIL.
    const detail = await (await u.P.req.get(await verejna(sql, `${CESTA}/${n.id}`))).text();
    assert.ok(detail.includes(' · SEIL · '));
  });

  test('zrušená poptávka nabídku nedostane', async () => {
    const res = await u.R.req.post(`${POPTAVKY}/${pop.zrusena.id}/vytvorit-nabidku`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${POPTAVKY}/${pop.zrusena.id}?error=nabidka-zrusena#navazane`));
    const html = await (await u.R.req.get(res.headers.get('location'))).text();
    assert.ok(html.includes('Poptávka je zrušená.'));
    assert.ok(!html.includes('data-vytvorit-nabidku'));
  });

  test('staré adresy karty Nabídka a Objednávka nic nezapíšou', async () => {
    const pred = await sql`SELECT sku, nazev, pocet, cena_za_kus FROM poptavky_polozky WHERE poptavka_id = ${pop.a.id} ORDER BY poradi`;
    for (const stara of ['nabidka', 'nabidka/odeslat', 'objednavka']) {
      const res = await u.P.req.post(`${POPTAVKY}/${pop.a.id}/${stara}`, {
        polozka_0_nazev: 'Přepsáno', polozka_0_cena: '1', nabidka_text: 'x',
        jmeno: 'A', prijmeni: 'B', email: 'a@b.cz', vydejni_misto_id: '1', vydejni_misto_nazev: 'X', platba: 'transfer',
      });
      assert.equal(res.headers.get('location'), await verejna(sql, `${POPTAVKY}/${pop.a.id}?error=presunuto#navazane`), stara);
    }
    const po = await sql`SELECT sku, nazev, pocet, cena_za_kus FROM poptavky_polozky WHERE poptavka_id = ${pop.a.id} ORDER BY poradi`;
    assert.deepEqual(po, pred);
    const [p] = await sql`SELECT nabidka_text, shop_order_id FROM poptavky WHERE id = ${pop.a.id}`;
    assert.equal(p.nabidka_text, '');
    assert.equal(p.shop_order_id, null);
    const html = await (await u.P.req.get(await verejna(sql, `${POPTAVKY}/${pop.a.id}?error=presunuto`))).text();
    assert.ok(html.includes('Nabídky se teď dělají ve Vydaných nabídkách.'));

    const nahled = await u.P.req.get(await verejna(sql, `${POPTAVKY}/${pop.a.id}/nabidka/nahled`));
    assert.equal(nahled.status, 302);
    assert.equal(nahled.headers.get('location'), await verejna(sql, `${CESTA}/${pop.a.treti.id}/nahled`), 'náhled nejnovější nabídky');
    const bez = await u.P.req.get(await verejna(sql, `${POPTAVKY}/${pop.zrusena.id}/nabidka/nahled`));
    assert.equal(bez.headers.get('location'), await verejna(sql, `${POPTAVKY}/${pop.zrusena.id}`));
  });

  test('smazání poptávky: odeslaná i schválená nabídka ho zablokují, rozpracovaná jde s poptávkou', async () => {
    const id = pop.smaz.id;
    const nid = await idZAdresy(await u.R.req.post(`${POPTAVKY}/${id}/vytvorit-nabidku`));
    await sql`UPDATE nabidky SET stav = 'odeslana', odeslana_at = NOW() WHERE id = ${nid}`;
    let res = await u.R.req.post(`${POPTAVKY}/${id}/smazat`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${POPTAVKY}/${id}?smazatError=nabidkaOdeslana`));
    let html = await (await u.R.req.get(res.headers.get('location'))).text();
    assert.ok(!html.includes(`action="${await verejna(sql, `${POPTAVKY}/${id}/smazat`)}"`), 'bez tlačítka Smazat');
    assert.ok(html.includes('Poptávka se nesmazala: Poptávka má odeslanou nabídku.'));

    // Lhůta uplynula: upozornění řekne, kterou nabídku uzavřít.
    await sql`UPDATE poptavky SET smazat_po = CURRENT_DATE - 1 WHERE id = ${id}`;
    html = await (await u.R.req.get(await verejna(sql, `${POPTAVKY}/${id}`))).text();
    const n = await nabidka(nid);
    assert.match(html, new RegExp(`nejdřív uzavřete nabídku <span class="mono">${n.cislo}</span>`));

    // E-shop ruční poptávky s odeslanou nabídkou se nemění (pole se ignoruje).
    const ulozit = {
      jmeno: `Zákazník ${r} smaz`, email: `vn-smaz-${r}@example.invalid`, telefon: '', firma: '', ico: '', jazyk: 'cs',
      typ: 'Svetr', nazev: '', stav: 'nova', vyrizuje: u.R.public_id, zhotovitel: '', poznamka_obsluhy: '',
      eshop: '', smazat_po: '2099-01-01',
    };
    res = await u.R.req.post(`${POPTAVKY}/${id}?pred_vyrizuje=${u.R.public_id}`, ulozit);
    assert.equal(res.headers.get('location'), await verejna(sql, `${POPTAVKY}/${id}?saved=1`));
    let [p] = await sql`SELECT shop_id, smazat_po FROM poptavky WHERE id = ${id}`;
    assert.equal(p.shop_id, sys.A.id, 'e-shop zůstal');

    // Schválená (SEIL bez objednávky): smazat nejde, lhůta se neukazuje a uložení ji nevyžaduje.
    await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW() WHERE id = ${nid}`;
    await sql`UPDATE poptavky SET smazat_po = NULL WHERE id = ${id}`;
    res = await u.R.req.post(`${POPTAVKY}/${id}/smazat`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${POPTAVKY}/${id}?smazatError=nabidkaSchvalena`));
    html = await (await u.R.req.get(await verejna(sql, `${POPTAVKY}/${id}?upravit=1`))).text();
    assert.ok(html.includes('řídí se schválenou nabídkou'));
    assert.ok(!html.includes('name="smazat_po"'));
    const { smazat_po: _, ...bezLhuty } = ulozit;
    res = await u.R.req.post(`${POPTAVKY}/${id}?pred_vyrizuje=${u.R.public_id}`, bezLhuty);
    assert.equal(res.headers.get('location'), await verejna(sql, `${POPTAVKY}/${id}?saved=1`));
    [p] = await sql`SELECT smazat_po FROM poptavky WHERE id = ${id}`;
    assert.equal(p.smazat_po, null, 'lhůta zůstává prázdná');

    // Zrušená nabídka smazání nebrání a jde s poptávkou.
    await sql`UPDATE nabidky SET stav = 'zrusena' WHERE id = ${nid}`;
    await sql`UPDATE poptavky SET smazat_po = CURRENT_DATE + 30 WHERE id = ${id}`;
    res = await u.R.req.post(`${POPTAVKY}/${id}/smazat`);
    assert.equal(res.headers.get('location'), `${POPTAVKY}?smazano=1`);
    assert.equal(await nabidka(nid), undefined, 'nabídka odešla kaskádou');
  });

  test('termín dodání: pole jen s výrobními kroky, bez pole se nemění, změna po odeslání jde do historie i ke schválení', async () => {
    const [kroky] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`vnk-${r}`}, ${`Kroky ${r}`}, 'https://vn.example.invalid', TRUE, 'Kroky', 'noreply@vn.example.invalid') RETURNING id`;
    uklid.shops.push(kroky.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${kroky.id}, TRUE)`;
    const PRACE = { sku: 'PRACE', nazev: 'Práce pletařky', pocet: 1, cena: 968 };

    /** Nabídka k nové poptávce: její stránka, uložení (vrátí konec adresy), uložený termín a poslední událost. */
    const zaloz = async (pripona, shop) => {
      const p = await vloz(pripona, { shop, kosik: [...KOSIK, PRACE] });
      const id = await idZAdresy(await u.P.req.post(`${POPTAVKY}/${p.id}/vytvorit-nabidku`));
      const adresa = await verejna(sql, `${CESTA}/${id}`);
      const formular = {
        jmeno: 'Jana Nováková', firma: '', ico: '', jazyk: 'cs', email: `vn-${pripona}-${r}@nabidka-test.cz`, telefon: '',
        nazev: `Svetr ${r}`, plati_do: '', text: '', poznamka_obsluhy: '',
        ...Object.fromEntries([...KOSIK, PRACE].flatMap((x, i) => [
          [`polozka_${i}_nazev`, x.nazev], [`polozka_${i}_sku`, x.sku], [`polozka_${i}_pocet`, String(x.pocet)], [`polozka_${i}_cena`, String(x.cena)],
        ])),
      };
      return {
        id,
        stranka: async (dotaz = '') => (await u.P.req.get(adresa + dotaz)).text(),
        uloz: async (zmena = {}) => (await u.P.req.post(`${CESTA}/${id}`, { ...formular, ...zmena })).headers.get('location').replace(adresa, ''),
        posli: async (akce, telo) => (await u.P.req.post(`${CESTA}/${id}/${akce}`, telo)).headers.get('location').replace(adresa, ''),
        termin: async () => (await sql`SELECT dodani_do::text AS den FROM nabidky WHERE id = ${id}`)[0].den,
        udalost: async () => (await sql`SELECT druh, text, detail FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY id DESC LIMIT 1`)[0],
      };
    };

    // E-shop bez výrobních kroků: pole není a poslaná hodnota se nezapíše.
    const bez = await zaloz('bezkroku', sys.A.id);
    assert.ok(!(await bez.stranka('?upravit=1')).includes('dodani_do'));
    assert.equal(await bez.uloz({ dodani_do: '2099-02-15' }), '?saved=1');
    assert.equal(await bez.termin(), null);

    const n = await zaloz('kroky', kroky.id);
    const html = await n.stranka('?upravit=1');
    assert.ok(html.includes('Dodáme nejpozději do') && /<input[^>]* name="dodani_do"/.test(html), 'pole ve formuláři');
    assert.equal(await n.uloz({ dodani_do: '2099-02-15' }), '?saved=1');
    assert.equal(await n.termin(), '2099-02-15');
    assert.ok((await n.stranka()).includes('15. 2. 2099'), 'datum v zobrazení');
    assert.equal(await n.uloz({ dodani_do: '2099-02-30', text: 'Nemá se uložit' }), '?error=datum&upravit=1');
    assert.deepEqual([await n.termin(), (await nabidka(n.id)).text], ['2099-02-15', ''], 'neplatné datum neuloží nic');
    assert.equal(await n.uloz(), '?saved=1');
    assert.equal(await n.termin(), '2099-02-15', 'stránka otevřená bez pole ho nesmaže');
    assert.equal(await n.uloz({ dodani_do: '' }), '?saved=1');
    assert.equal(await n.termin(), null, 'prázdné pole ho smaže');
    assert.equal((await n.udalost()).druh, 'zalozena', 'rozpracovaná úpravu do historie nepíše');

    // Server bez RESEND_API_KEY e-mail jen vypíše, odeslání se povede.
    await n.uloz({ dodani_do: '2099-02-15' });
    assert.equal(await n.posli('odeslat'), '?saved=odeslana#odeslani');
    const ZMENA = 'data-zmena-po-odeslani';
    assert.equal(await n.uloz({ dodani_do: '2099-02-15' }), '?saved=1');
    assert.equal((await n.udalost()).druh, 'odeslana', 'stejný termín do historie nejde');
    assert.ok(!(await n.stranka()).includes(ZMENA));

    // Jen termín, řádky i termín, jen řádky.
    const uprava = async (zmena) => {
      await n.uloz(zmena);
      const x = await n.udalost();
      assert.equal(x.druh, 'uprava');
      return [x.text.replace(/\u00a0/g, ' '), x.detail];
    };
    assert.deepEqual(await uprava({ dodani_do: '2099-02-20' }), [
      'Termín dodání upravený po odeslání (dodání 15. 2. 2099 → 20. 2. 2099). Zákazník má v poště předchozí verzi.',
      { soucetPred: 2107, soucetPo: 2107, dodaniPred: '2099-02-15', dodaniPo: '2099-02-20' },
    ]);
    const zmenena = await n.stranka();
    assert.ok(zmenena.includes('Řádky, součet nebo termín dodání se od posledního odeslání změnily, zákazník má v poště předchozí verzi.'), 'hláška nad nabídkou');
    assert.ok(zmenena.includes('potvrďte, že zákazník souhlasí s aktuálními položkami, cenou a termínem dodání.'));
    assert.equal(zmenena.split('Zákazník souhlasí s aktuálními položkami, cenou a termínem dodání').length, 2, 'zaškrtnutí ve schválení');
    assert.equal(await n.posli('schvalit', {
      jmeno: 'Jana', prijmeni: 'Nováková', email: `vn-kroky-${r}@nabidka-test.cz`, telefon: '777000111',
      adresa: 'Lipová 1', mesto: 'Brno', psc: '60200', vydejni_misto_id: '1234', vydejni_misto_nazev: 'Brno, trafika', platba: 'transfer',
    }), '?error=schvaleni-potvrzeni-termin#rozhodnuti');
    assert.ok((await n.stranka('?error=schvaleni-potvrzeni-termin')).includes(
      'Řádky, cena nebo termín dodání se od odeslání změnily. Zaškrtněte, že zákazník souhlasí s aktuálními položkami, cenou a termínem dodání.'));
    assert.equal((await nabidka(n.id)).stav, 'odeslana');

    assert.deepEqual(await uprava({ dodani_do: '', polozka_0_pocet: '4' }), [
      'Řádky i termín dodání upravené po odeslání (součet 2 107 → 2 457 Kč, dodání 20. 2. 2099 → bez termínu). Zákazník má v poště předchozí verzi.',
      { soucetPred: 2107, soucetPo: 2457, dodaniPred: '2099-02-20', dodaniPo: null },
    ]);
    assert.deepEqual(await uprava({ dodani_do: '' }), [
      'Řádky upravené po odeslání (součet 2 457 → 2 107 Kč). Zákazník má v poště předchozí verzi.', { soucetPred: 2457, soucetPo: 2107 },
    ]);
  });
});
