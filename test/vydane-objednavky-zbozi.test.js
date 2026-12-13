// Vydané objednávky zboží proti serveru (migrace 080, src/routes/nakupni-doklady.js):
// založení s číslem VO a dodavatelem zboží e-shopu, přepínač Práce / Zboží,
// uložení s vydanou nabídkou zákazníkovi (Q), „Vytvořit vydanou objednávku“
// z přijaté nabídky a řetěz VP → PN → VO, pravidla mazání, práva (vlastní
// klíč, práce jen správce), rozsah e-shopů a dodavatel zboží v Nastavení →
// Eshopy.
//
// Postavy: A správce se Všemi systémy poptávek, U člen týmu bez uložených
// práv (výchozí „vidí“ zboží, práci ne), Z správce se zakázaným zbožím,
// O člověk omezený na první e-shop.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4031 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/vydane-objednavky-zbozi.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { projektSEshopy, dejPodprojekty } from './pomocnici/podprojekty.js';
import { deleteAttachment } from '../src/attachments.js';
import { verejna, idZAdresy } from './pomocnici/verejne.js';

const VO = '/ucetnictvi/vydane-objednavky/zbozi';
const PRACE = '/ucetnictvi/vydane-objednavky';
const PN = '/ucetnictvi/prijate-nabidky';
const VP = '/ucetnictvi/vydane-poptavky';
const PDF = Buffer.from('%PDF-1.4\n% vydana objednavka test\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

describe('vydané objednávky zboží proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const uklid = { users: [], sids: [], shops: [], firmy: [], poptavky: [] };
  const u = {};
  const f = {};
  let sql;

  const doklad = async (id) => (await sql`SELECT * FROM nakupni_doklady WHERE id = ${id}`)[0];
  const radky = async (id) => sql`
    SELECT nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${id} ORDER BY poradi, id`;
  const udalosti = async (id) => sql`SELECT druh, text FROM nakupni_doklady_udalosti WHERE doklad_id = ${id} ORDER BY id`;
  // Location má veřejné ID (src/verejne-adresy.js), id záznamu se dohledá.
  const idZ = (res, cesta) => {
    const kam = res.headers.get('location') || '';
    return kam.startsWith(`${cesta}/`) ? idZAdresy(sql, kam) : undefined;
  };
  const adr = (url) => verejna(sql, url);
  const den = (v) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);

  async function uzivatel(klic, { admin = false, povolit = [], zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`vz-${klic}-${r}@example.invalid`}, 'x', 'Vz', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id`;
    uklid.users.push(x.id);
    for (const k of povolit) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, TRUE)`;
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, cookie, req: pozadavky(cookie) };
  }

  async function zaloz(cesta, telo, kdo = u.A) {
    const res = await kdo.req.post(`${cesta}/vytvorit`, telo);
    assert.equal(res.status, 302, `založení ${cesta}`);
    const id = await idZ(res, cesta);
    assert.ok(id, res.headers.get('location'));
    return id;
  }

  /** Celý formulář úprav jako z prohlížeče (vzor test/nakupni-doklady.test.js). */
  async function uloz(cesta, id, zmeny = {}, polozky = null, kdo = u.A) {
    const d = await doklad(id);
    const [q] = d.nabidka_id ? await sql`SELECT cislo FROM nabidky WHERE id = ${d.nabidka_id}` : [null];
    polozky ??= (await radky(id)).map(x => ({
      nazev: x.nazev, kod: x.kod, pocet: x.pocet, jednotka: x.jednotka, cena: x.cena_za_jednotku ?? '', poznamka: x.poznamka,
    }));
    const telo = {
      nazev: d.nazev, datum: den(d.datum), mena: d.mena, text: d.text, poznamka: d.poznamka,
      firma: d.crm_company_id ?? '', kontakt: d.crm_contact_id ?? '', system: d.shop_id ?? '', stav: d.stav,
      cislo_dodavatele: d.cislo_dodavatele, nabidka: q?.cislo ?? '', ceny_s_dph: d.ceny_s_dph ? '1' : '',
      ...Object.fromEntries(['odpoved_do', 'plati_do', 'dodat_do'].map(k => [k, d[k] ? den(d[k]) : ''])),
      ...zmeny,
    };
    polozky.forEach((p, i) => { for (const [k, v] of Object.entries(p)) telo[`polozka_${i}_${k}`] = v; });
    return kdo.req.post(`${cesta}/${id}`, telo);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();

    const shopy = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES
        (${`vz-${r}`}, ${`Dílna ${r}`}, 'https://vz.example.invalid', TRUE),
        (${`vz2-${r}`}, ${`Druhý ${r}`}, 'https://vz2.example.invalid', TRUE)
      RETURNING id`;
    uklid.shops.push(...shopy.map(s => s.id));
    [f.shop, f.shop2] = shopy.map(s => s.id);
    f.dodavatel = `vzd${r}`; f.jiny = `vzj${r}`;
    await sql`INSERT INTO crm_companies (id, name, ico) VALUES (${f.dodavatel}, ${`VLNA ${r} s.r.o.`}, '18383254'), (${f.jiny}, ${`Jiný ${r}`}, '')`;
    uklid.firmy.push(f.dodavatel, f.jiny);
    await sql`UPDATE shops SET dodavatel_crm_company_id = ${f.dodavatel} WHERE id = ${f.shop}`;

    u.A = await uzivatel('A', { admin: true, povolit: ['ucetnictvi.poptavky-vse'] });
    u.U = await uzivatel('U');
    u.Z = await uzivatel('Z', { admin: true, zakazat: ['ucetnictvi.vydane-objednavky-zbozi'] });
    u.O = await uzivatel('O');
    f.projektFirma = `vzp${r}`;
    uklid.firmy.push(f.projektFirma);
    const { podprojekt } = await projektSEshopy(sql, { firmaId: f.projektFirma, nazev: `Projekt ${r}`, eshopy: [f.shop] });
    await dejPodprojekty(sql, u.O.id, [podprojekt.get(f.shop)]);
    await sql`UPDATE users SET jen_vybrane_eshopy = TRUE WHERE id = ${u.O.id}`;

    // Vydaná nabídka zákazníkovi k poptávce prvního e-shopu.
    f.poptavka = `vzq${r}`; f.q = `vzn${r}`; f.qCislo = `Q${r.toUpperCase()}-0001`;
    await sql`INSERT INTO poptavky (id, cislo, shop_id) VALUES (${f.poptavka}, ${`POP${r}`}, ${f.shop})`;
    await sql`INSERT INTO nabidky (id, cislo, poptavka_id) VALUES (${f.q}, ${f.qCislo}, ${f.poptavka})`;
    uklid.poptavky.push(f.poptavka);
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`SELECT a.path FROM attachments a JOIN nakupni_doklady d ON d.id = a.nakupni_doklad_id WHERE d.created_by = ANY(${uklid.users})`;
    // Následníci první: předchůdce drží ON DELETE RESTRICT.
    for (const druh of ['vydana_objednavka', 'prijata_nabidka', 'vydana_poptavka']) {
      await sql`DELETE FROM nakupni_doklady WHERE druh = ${druh} AND created_by = ANY(${uklid.users})`;
    }
    for (const { path } of soubory) await deleteAttachment(path).catch(() => {});
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    await sql`UPDATE shops SET dodavatel_crm_company_id = NULL WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM crm_companies WHERE id = ANY(${uklid.firmy})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('založení: číslo VO, rozpracovaná, dodavatel zboží e-shopu, když firma nepřišla', async () => {
    const res = await u.A.req.post(`${VO}/vytvorit`, { nazev: ` Příze na zakázky ${r} `, firma: '', system: String(f.shop), termin: '2027-01-20', mena: 'CZK' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?upravit=1&saved=zalozen$/);
    const d = await doklad(await idZ(res, VO));
    assert.match(d.cislo, /^VO\d{2}-\d{4}$/);
    assert.equal(d.druh, 'vydana_objednavka');
    assert.equal(d.stav, 'rozpracovana');
    assert.equal(d.crm_company_id, f.dodavatel, 'dodavatel zboží e-shopu');
    assert.equal(den(d.dodat_do), '2027-01-20');
    f.vo = d.id; f.voCislo = d.cislo;

    const vybrana = await zaloz(VO, { nazev: `Vybraná firma ${r}`, firma: f.jiny, system: String(f.shop) });
    assert.equal((await doklad(vybrana)).crm_company_id, f.jiny, 'vybraná firma má přednost');
    const bezSystemu = await zaloz(VO, { nazev: `Bez systému ${r}` });
    assert.equal((await doklad(bezSystemu)).crm_company_id, null);
    f.voBezSystemu = bezSystemu;

    const html = await (await u.A.req.get(await adr(`${VO}/${d.id}?upravit=1&saved=zalozen`))).text();
    assert.ok(html.includes(d.cislo) && html.includes('Vydaná objednávka'));
    assert.ok(html.includes('name="nabidka"'), 'pole vydané nabídky');
    assert.ok(html.includes('Číslo u dodavatele'));
    assert.ok(html.includes('← Na vydané objednávky'));
  });

  test('seznam: přepínač Práce / Zboží jen pro toho, kdo vidí obojí; menu jednou', async () => {
    const uA = await (await u.A.req.get(VO)).text();
    assert.ok(uA.includes('data-druh-objednavek'), 'správce má přepínač');
    assert.ok(uA.includes(`<a href="${VO}" class="aktivni" aria-current="page">Zboží</a>`));
    assert.ok(uA.includes(f.voCislo));
    assert.ok(uA.includes('Nová objednávka'));
    const prace = await (await u.A.req.get(PRACE)).text();
    assert.ok(prace.includes(`<a href="${PRACE}" class="aktivni" aria-current="page">Práce</a>`), 'přepínač i na práci');

    const uU = await u.U.req.get(VO);
    assert.equal(uU.status, 200, 'člen s výchozím „vidí“');
    const htmlU = await uU.text();
    assert.ok(!htmlU.includes('data-druh-objednavek'), 'člen práci nevidí, přepínač nemá');
    assert.ok(htmlU.includes(`href="${VO}"`), 'v menu má zboží');
    assert.equal((await u.U.req.get(PRACE)).status, 403, 'práce zůstává jen správci');

    assert.equal((await u.Z.req.get(VO)).status, 403, 'správce se zakázaným zbožím');
    assert.equal((await u.Z.req.get(await adr(`${VO}/${f.vo}`))).status, 403);
    const praceZ = await (await u.Z.req.get(PRACE)).text();
    assert.ok(!praceZ.includes('data-druh-objednavek'), 'bez zboží bez přepínače');
  });

  test('uložení: řádky s cenami, termín, číslo u dodavatele, stavy a vydaná nabídka zákazníkovi', async () => {
    const res = await uloz(VO, f.vo, {
      cislo_dodavatele: 'OBJ-778', dodat_do: '2027-02-01', stav: 'objednana', nabidka: f.qCislo.toLowerCase(),
    }, [
      { nazev: 'Merino 50 g, odstín 12', kod: '1234', pocet: '5', jednotka: 'ks', cena: '89,90', poznamka: '' },
      { nazev: 'Alpaka', kod: '2001', pocet: '10', jednotka: 'ks', cena: '45', poznamka: 'po 5' },
    ]);
    assert.equal(res.headers.get('location'), await adr(`${VO}/${f.vo}?saved=1`));
    const d = await doklad(f.vo);
    assert.equal(d.stav, 'objednana');
    assert.equal(d.cislo_dodavatele, 'OBJ-778');
    assert.equal(den(d.dodat_do), '2027-02-01');
    assert.equal(d.nabidka_id, f.q, 'číslo nabídky bez ohledu na velikost písmen');
    assert.deepEqual((await radky(f.vo)).map(x => [x.kod, x.pocet, x.cena_za_jednotku]), [['1234', '5.000', '89.90'], ['2001', '10.000', '45.00']]);
    const ud = await udalosti(f.vo);
    assert.ok(ud.some(x => x.druh === 'stav' && x.text === 'Rozpracovaná → Objednaná'));
    assert.ok(ud.some(x => x.druh === 'navazani' && x.text.includes(f.qCislo)));

    const html = await (await u.A.req.get(await adr(`${VO}/${f.vo}`))).text();
    assert.ok(/899,50\s/.test(html) || html.includes('899,50'), 'součet 5 × 89,90 + 10 × 45');
    assert.ok(html.includes(`href="${await adr(`/ucetnictvi/vydane-nabidky/${f.q}`)}"`), 'řetěz začíná vydanou nabídkou');
    assert.ok(html.includes('data-krok="nabidka"') && html.includes('data-krok="vydana_objednavka"'));

    // Neznámé číslo neuloží nic, prázdné vazbu zruší.
    const spatne = await uloz(VO, f.vo, { nabidka: 'Q99-9999', stav: 'dodana' });
    assert.equal(spatne.headers.get('location'), await adr(`${VO}/${f.vo}?error=nabidka&upravit=1`));
    assert.equal((await doklad(f.vo)).stav, 'objednana', 'chyba nic neuložila');
    await uloz(VO, f.vo, { nabidka: '' });
    assert.equal((await doklad(f.vo)).nabidka_id, null);
    await uloz(VO, f.vo, { nabidka: f.qCislo });
    assert.equal((await doklad(f.vo)).nabidka_id, f.q);
  });

  test('Vytvořit vydanou objednávku z přijaté nabídky: kopie s cenami, Schválená, opakovaný POST vrátí tutéž', async () => {
    const vp = await zaloz(VP, { nazev: `Poptávka ${r}`, firma: f.dodavatel, system: String(f.shop) });
    const pnRes = await u.A.req.post(`${PN}/z-poptavky/${vp}`);
    const pn = await idZ(pnRes, PN);
    await uloz(PN, pn, { cislo_dodavatele: 'NAB-1', ceny_s_dph: '1' }, [{ nazev: 'Merino', kod: 'M1', pocet: '2,5', jednotka: 'kg', cena: '1234,5', poznamka: '' }]);
    f.vp = vp; f.pn = pn;

    const naNabidce = await (await u.A.req.get(await adr(`${PN}/${pn}`))).text();
    assert.ok(naNabidce.includes('data-akce="vytvorit-objednavku"'));
    assert.ok(!(await (await u.Z.req.get(await adr(`${PN}/${pn}`))).text()).includes('data-akce="vytvorit-objednavku"'), 'bez práva na zboží tlačítko není');
    assert.equal((await u.Z.req.post(`${VO}/z-nabidky/${pn}`)).status, 403);
    assert.equal((await u.A.req.post(`${VO}/z-nabidky/${vp}`)).status, 404, 'z-nabidky chce id přijaté nabídky');

    const res = await u.A.req.post(`${VO}/z-nabidky/${pn}`);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?upravit=1&saved=objednavka$/);
    const vo = await doklad(await idZ(res, VO));
    assert.match(vo.cislo, /^VO\d{2}-\d{4}$/);
    assert.equal(vo.predchozi_id, pn);
    assert.equal(vo.stav, 'rozpracovana');
    assert.equal(vo.crm_company_id, f.dodavatel);
    assert.equal(vo.shop_id, f.shop);
    assert.equal(vo.ceny_s_dph, true);
    assert.deepEqual((await radky(vo.id)).map(x => [x.nazev, x.pocet, x.cena_za_jednotku]), [['Merino', '2.500', '1234.50']]);
    assert.equal((await doklad(pn)).stav, 'schvalena');
    assert.ok((await udalosti(pn)).some(x => x.druh === 'navazani' && x.text.includes(vo.cislo) && x.text.includes('Nová → Schválená')));
    f.voZNabidky = vo.id; f.voZNabidkyCislo = vo.cislo;

    const znovu = await u.A.req.post(`${VO}/z-nabidky/${pn}`);
    assert.equal(znovu.headers.get('location'), await adr(`${VO}/${vo.id}?saved=objednavkaUz`));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE predchozi_id = ${pn}`)[0].n, 1);

    // Celý řetěz VP → PN → VO z každého článku.
    for (const [cesta, id] of [[VP, vp], [PN, pn], [VO, vo.id]]) {
      const html = await (await u.A.req.get(await adr(`${cesta}/${id}`))).text();
      const kroky = [...html.matchAll(/data-krok="([a-z_]+)"/g)].map(m => m[1]);
      assert.deepEqual(kroky, ['vydana_poptavka', 'prijata_nabidka', 'vydana_objednavka'], `${cesta}`);
      assert.ok(!html.includes('data-dalsi='), `${cesta}: řetěz je celý`);
    }
    // V seznamu objednávek je nabídka ve sloupci navázaného dokladu.
    const seznam = await (await u.A.req.get(`${VO}?q=${encodeURIComponent(vo.cislo)}`)).text();
    assert.ok(seznam.includes(vo.cislo) && seznam.includes((await doklad(pn)).cislo));
    // Hledání podle čísla nabídky najde objednávku.
    const hledani = await (await u.A.req.get(`${VO}?q=${encodeURIComponent((await doklad(pn)).cislo)}&tab=vse`)).text();
    assert.ok(hledani.includes(vo.cislo));
  });

  test('odmítnutá nabídka objednávku nevytvoří', async () => {
    const pn = await zaloz(PN, { nazev: `Odmítnutá ${r}` });
    await uloz(PN, pn, { stav: 'odmitnuta' });
    const res = await u.A.req.post(`${VO}/z-nabidky/${pn}`);
    assert.equal(res.headers.get('location'), await adr(`${PN}/${pn}?error=odmitnuta#navazane`));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE predchozi_id = ${pn}`)[0].n, 0);
  });

  test('mazání: nabídka s objednávkou ne, objednávka jen rozpracovaná a nabídce zůstane stav', async () => {
    const naNabidku = await u.A.req.post(`${PN}/${f.pn}/smazat`);
    assert.equal(naNabidku.headers.get('location'), await adr(`${PN}/${f.pn}?smazatError=objednavka#smazani`));

    const objednana = await u.A.req.post(`${VO}/${f.vo}/smazat`);
    assert.equal(objednana.headers.get('location'), await adr(`${VO}/${f.vo}?smazatError=stavObjednavky#smazani`));
    assert.ok(await doklad(f.vo));

    const res = await u.A.req.post(`${VO}/${f.voZNabidky}/smazat`);
    assert.equal(res.headers.get('location'), `${VO}?smazano=1`);
    assert.equal(await doklad(f.voZNabidky), undefined);
    assert.equal((await doklad(f.pn)).stav, 'schvalena', 'stav nabídky zůstává');
    assert.ok((await udalosti(f.pn)).some(x => x.text === `Vydaná objednávka ${f.voZNabidkyCislo} smazána`));
    const naNabidce = await (await u.A.req.get(await adr(`${PN}/${f.pn}`))).text();
    assert.ok(naNabidce.includes('data-akce="vytvorit-objednavku"'), 'nabídka zase nabízí objednávku');
  });

  test('rozsah e-shopů: omezený vidí jen objednávky svého e-shopu a bez e-shopu nezaloží', async () => {
    const cizi = await zaloz(VO, { nazev: `Cizí ${r}`, system: String(f.shop2) });
    const seznam = await (await u.O.req.get(`${VO}?tab=vse`)).text();
    assert.ok(seznam.includes(f.voCislo), 'objednávka svého e-shopu');
    assert.ok(!seznam.includes((await doklad(cizi)).cislo), 'cizí e-shop ne');
    assert.equal((await u.O.req.get(`${VO}/${cizi}`)).status, 404, 'stará adresa cizí objednávky bez přesměrování');
    assert.equal((await u.O.req.get(await adr(`${VO}/${cizi}`))).status, 404);
    assert.equal((await u.O.req.get(await adr(`${VO}/${f.voBezSystemu}`))).status, 404, 'SEIL bez e-shopu ne');
    assert.equal((await u.O.req.get(await adr(`${VO}/${f.vo}`))).status, 200);
    assert.equal((await u.O.req.get(PRACE)).status, 403, 'práce je bez dat e-shopu');

    const bez = await u.O.req.post(`${VO}/vytvorit`, { nazev: 'Bez e-shopu' });
    assert.match(bez.headers.get('location'), /\?error=system$/);
    const svuj = await zaloz(VO, { nazev: `Svůj ${r}`, system: String(f.shop) }, u.O);
    assert.equal((await doklad(svuj)).crm_company_id, f.dodavatel, 'dodavatel zboží jeho e-shopu, i když firmu k výběru nemá');
  });

  test('přílohy: stažení s právem zboží a jen v rozsahu e-shopu', async () => {
    const nahraj = async (id, jmeno) => {
      const fd = new FormData();
      fd.append('soubory', new Blob([PDF], { type: 'application/pdf' }), jmeno);
      const res = await fetch(`${BASE}${VO}/${id}/prilohy`, { method: 'POST', body: fd, headers: { cookie: u.A.cookie }, redirect: 'manual' });
      assert.equal(res.headers.get('location'), await adr(`${VO}/${id}?saved=prilohy#prilohy`));
      return (await sql`SELECT id FROM attachments WHERE nakupni_doklad_id = ${id}`)[0].id;
    };
    const svoje = await nahraj(f.vo, `potvrzeni-${r}.pdf`);
    const cizi = await nahraj(f.voBezSystemu, `seil-${r}.pdf`);
    assert.equal((await u.A.req.get(await verejna(sql, `/doklady/priloha/${svoje}`))).status, 200);
    assert.equal((await u.U.req.get(await verejna(sql, `/doklady/priloha/${svoje}`))).status, 200, 'člen s výchozím právem');
    assert.equal((await u.Z.req.get(`/doklady/priloha/${svoje}`)).status, 403, 'správce bez zboží');
    assert.equal((await u.O.req.get(await verejna(sql, `/doklady/priloha/${svoje}`))).status, 200, 'omezený, svůj e-shop');
    // Rozsah hlídá strážce (src/rozsah-eshopu.js, pravidlo /doklady/priloha/:id).
    assert.equal((await u.O.req.get(`/doklady/priloha/${cizi}`)).status, 404, 'omezený, SEIL bez e-shopu');
    const html = await (await u.A.req.get(await adr(`${VO}/${f.vo}`))).text();
    assert.ok(html.includes(`potvrzeni-${r}.pdf`));
  });

  test('Nastavení → Eshopy: dodavatel zboží se uloží, neznámá firma ne, starý formulář ho nechá', async () => {
    const zakladni = { name: `Druhý ${r}`, url: 'https://vz2.example.invalid', active: '1' };
    const html = await (await u.A.req.get(await adr(`/nastaveni/eshopy/${f.shop2}?tab=zakladni`))).text();
    assert.ok(html.includes('name="dodavatel"') && html.includes('Dodavatel zboží'));

    const ok = await u.A.req.post(`/nastaveni/eshopy/${f.shop2}/zakladni`, { ...zakladni, dodavatel: f.jiny });
    assert.equal(ok.headers.get('location'), await adr(`/nastaveni/eshopy/${f.shop2}?tab=zakladni&saved=1`));
    assert.equal((await sql`SELECT dodavatel_crm_company_id AS d FROM shops WHERE id = ${f.shop2}`)[0].d, f.jiny);

    const spatne = await u.A.req.post(`/nastaveni/eshopy/${f.shop2}/zakladni`, { ...zakladni, dodavatel: `neni${r}` });
    assert.match(spatne.headers.get('location'), /error=zakladni-dodavatel/);
    await u.A.req.post(`/nastaveni/eshopy/${f.shop2}/zakladni`, zakladni);
    assert.equal((await sql`SELECT dodavatel_crm_company_id AS d FROM shops WHERE id = ${f.shop2}`)[0].d, f.jiny, 'bez pole beze změny');
    await u.A.req.post(`/nastaveni/eshopy/${f.shop2}/zakladni`, { ...zakladni, dodavatel: '' });
    assert.equal((await sql`SELECT dodavatel_crm_company_id AS d FROM shops WHERE id = ${f.shop2}`)[0].d, null, 'prázdné = bez dodavatele');
  });
});
