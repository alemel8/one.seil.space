// Nákupní doklady proti serveru (src/routes/nakupni-doklady.js): založení
// s číslem VP/PN, uložení hlavičky a řádků, „Vytvořit přijatou nabídku“,
// pravidla mazání, cizí druh a práva, přílohy s právem podle druhu, seznam
// a hledání podle IČO a čísla dodavatele.
//
// Postavy: A správce, U člen týmu bez uložených práv (výchozí „vidí“),
// N správce se zakázanými Vydanými poptávkami, M člen se zakázanými
// Přijatými nabídkami.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4023 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/nakupni-doklady.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, idZAdresy } from './pomocnici/verejne.js';
import { deleteAttachment } from '../src/attachments.js';

const VP = '/ucetnictvi/vydane-poptavky';
const PN = '/ucetnictvi/prijate-nabidky';
const PDF = Buffer.from('%PDF-1.4\n% nakupni doklad test\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

describe('nákupní doklady proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ico = String(10_000_000 + crypto.randomInt(89_999_999));
  const uklid = { users: [], sids: [], shops: [], firmy: [], kontakty: [], soubory: [] };
  const u = {};
  const f = {};
  let sql;

  const doklad = async (id) => (await sql`SELECT * FROM nakupni_doklady WHERE id = ${id}`)[0];
  const radky = async (id) => sql`
    SELECT nazev, kod, pocet, jednotka, cena_za_jednotku, poznamka FROM nakupni_doklady_polozky WHERE doklad_id = ${id} ORDER BY poradi, id`;
  const udalosti = async (id) => sql`SELECT druh, text FROM nakupni_doklady_udalosti WHERE doklad_id = ${id} ORDER BY id`;
  // Přesměrování po založení vede na adresu s veřejným ID (src/verejne-adresy.js).
  const idZ = async (res, cesta) => {
    const kam = res.headers.get('location') || '';
    return kam.startsWith(`${cesta}/`) ? idZAdresy(sql, kam) : undefined;
  };

  async function uzivatel(klic, { admin = false, zakazat = [] } = {}) {
    const [x] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`nd-${klic}-${r}@example.invalid`}, 'x', 'Nd', ${`${klic} ${r}`}, ${admin}, TRUE)
      RETURNING id`;
    uklid.users.push(x.id);
    for (const k of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${x.id}, ${k}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, x.id);
    uklid.sids.push(sid);
    return { ...x, cookie, req: pozadavky(cookie) };
  }

  /** Založí doklad přes modál a vrátí jeho id. */
  async function zaloz(cesta, telo) {
    const res = await u.A.req.post(`${cesta}/vytvorit`, telo);
    assert.equal(res.status, 302, `založení ${cesta}`);
    const id = await idZ(res, cesta);
    assert.ok(id, res.headers.get('location'));
    return id;
  }

  /**
   * Celý formulář úprav jako z prohlížeče: hlavička z dokladu, přepsané
   * hodnoty a řádky (bez `polozky` ty uložené, editor je vždycky pošle).
   */
  async function uloz(cesta, id, zmeny = {}, polozky = null, kdo = u.A) {
    const d = await doklad(id);
    polozky ??= (await radky(id)).map(x => ({
      nazev: x.nazev, kod: x.kod, pocet: x.pocet, jednotka: x.jednotka, cena: x.cena_za_jednotku ?? '', poznamka: x.poznamka,
    }));
    const telo = {
      nazev: d.nazev, datum: d.datum instanceof Date ? d.datum.toISOString().slice(0, 10) : String(d.datum).slice(0, 10),
      mena: d.mena, text: d.text, poznamka: d.poznamka, firma: d.crm_company_id ?? '', kontakt: d.crm_contact_id ?? '',
      system: d.shop_id ?? '', stav: d.stav, ...zmeny,
    };
    polozky.forEach((p, i) => { for (const [k, v] of Object.entries(p)) telo[`polozka_${i}_${k}`] = v; });
    return kdo.req.post(`${cesta}/${id}`, telo);
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    u.A = await uzivatel('A', { admin: true });
    u.U = await uzivatel('U');
    u.N = await uzivatel('N', { admin: true, zakazat: ['ucetnictvi.vydane-poptavky'] });
    u.M = await uzivatel('M', { zakazat: ['ucetnictvi.prijate-nabidky'] });

    const [s] = await sql`INSERT INTO shops (slug, name, url, active) VALUES (${`nd-${r}`}, ${`Dílna ${r}`}, 'https://nd.example.invalid', TRUE) RETURNING id`;
    uklid.shops.push(s.id);
    f.shop = s.id;
    f.firma = `ndf${r}`; f.firma2 = `ndg${r}`; f.kontakt = `ndk${r}`; f.kontakt2 = `ndl${r}`;
    await sql`INSERT INTO crm_companies (id, name, ico, email) VALUES (${f.firma}, ${`Přízová ${r} s.r.o.`}, ${ico}, 'prodej@nd.example.invalid'),
                                                                   (${f.firma2}, ${`Jiný dodavatel ${r}`}, '', '')`;
    uklid.firmy.push(f.firma, f.firma2);
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, company_id) VALUES (${f.kontakt}, 'Jana', ${`Prodejní ${r}`}, ${f.firma}),
                                                                               (${f.kontakt2}, 'Cizí', ${`Kontakt ${r}`}, ${f.firma2})`;
    uklid.kontakty.push(f.kontakt, f.kontakt2);
  });

  after(async () => {
    if (!sql) return;
    const soubory = await sql`SELECT a.path FROM attachments a JOIN nakupni_doklady d ON d.id = a.nakupni_doklad_id WHERE d.created_by = ANY(${uklid.users})`;
    // Nabídky první: poptávku drží ON DELETE RESTRICT.
    await sql`DELETE FROM nakupni_doklady WHERE druh = 'prijata_nabidka' AND (created_by = ANY(${uklid.users}) OR predchozi_id IN (SELECT id FROM nakupni_doklady WHERE created_by = ANY(${uklid.users})))`;
    await sql`DELETE FROM nakupni_doklady WHERE created_by = ANY(${uklid.users})`;
    for (const { path } of soubory) await deleteAttachment(path).catch(() => {});
    await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    await sql`DELETE FROM crm_companies WHERE id = ANY(${uklid.firmy})`;
    await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql.end();
  });

  test('založení vydané poptávky: číslo VP, výchozí stav, detail v úpravách', async () => {
    const res = await u.A.req.post(`${VP}/vytvorit`, { nazev: ` Příze Merino ${r} `, firma: f.firma, system: String(f.shop), termin: '2027-01-15', mena: 'EUR' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?upravit=1&saved=zalozen$/);
    const d = await doklad(await idZ(res, VP));
    assert.match(d.cislo, /^VP\d{2}-\d{4}$/);
    assert.equal(d.druh, 'vydana_poptavka');
    assert.equal(d.stav, 'rozpracovana');
    assert.equal(d.nazev, `Příze Merino ${r}`);
    assert.equal(d.crm_company_id, f.firma);
    assert.equal(d.shop_id, f.shop);
    assert.equal(d.mena, 'EUR');
    assert.equal(String(d.odpoved_do instanceof Date ? d.odpoved_do.toISOString() : d.odpoved_do).slice(0, 10), '2027-01-15');
    assert.deepEqual((await udalosti(d.id)).map(x => x.druh), ['zalozen']);
    f.vp = d.id; f.vpCislo = d.cislo;

    const html = await (await u.A.req.get(await verejna(sql, `${VP}/${d.id}?upravit=1&saved=zalozen`))).text();
    assert.ok(html.includes(d.cislo), 'detail ukazuje číslo');
    assert.ok(html.includes('data-rezim="upravy"'), 'otevřený v úpravách');
    assert.ok(html.includes('Založeno.'), 'hláška je vidět i v úpravách');
  });

  test('založení odmítne prázdný předmět, neznámou firmu, systém a měnu', async () => {
    const chyba = async (telo) => (await u.A.req.post(`${VP}/vytvorit`, { nazev: 'X', ...telo })).headers.get('location');
    assert.equal(await chyba({ nazev: '   ' }), `${VP}?error=nazev`);
    assert.equal(await chyba({ firma: `neni${r}` }), `${VP}?error=firma`);
    assert.equal(await chyba({ system: '999999999' }), `${VP}?error=system`);
    assert.equal(await chyba({ mena: 'GBP' }), `${VP}?error=mena`);
    assert.equal(await chyba({ termin: '2027-02-30' }), `${VP}?error=datum`);
    const html = await (await u.A.req.get(`${VP}?error=mena`)).text();
    assert.ok(html.includes('Vyberte měnu ze seznamu.'));
  });

  test('uložení poptávky: hlavička, řádky bez cen, stav do historie, kontakt jen vybrané firmy', async () => {
    const res = await uloz(VP, f.vp, { stav: 'odeslana', text: 'Řádek 1\r\nŘádek 2', kontakt: f.kontakt, odpoved_do: '' }, [
      { nazev: ' Merino 50 g ', kod: 'MER-50', pocet: '2,5', jednotka: 'kg', cena: '999', poznamka: 'bílá' },
      { nazev: '', kod: 'nic', pocet: '1' },
      { nazev: 'Alpaka', pocet: '' },
    ]);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await verejna(sql, `${VP}/${f.vp}?saved=1`));
    const d = await doklad(f.vp);
    assert.equal(d.stav, 'odeslana');
    assert.equal(d.text, 'Řádek 1\nŘádek 2');
    assert.equal(d.crm_contact_id, f.kontakt);
    assert.equal(d.odpoved_do, null);
    assert.deepEqual((await radky(f.vp)).map(x => [x.nazev, x.kod, x.pocet, x.jednotka, x.cena_za_jednotku, x.poznamka]), [
      ['Merino 50 g', 'MER-50', '2.500', 'kg', null, 'bílá'],
      ['Alpaka', '', '1.000', '', null, ''],
    ]);
    assert.deepEqual((await udalosti(f.vp)).map(x => [x.druh, x.text]).at(-1), ['stav', 'Rozpracovaná → Odeslaná']);

    // Nový kontakt z jiné firmy se neuloží.
    await uloz(VP, f.vp, { kontakt: f.kontakt2 });
    assert.equal((await doklad(f.vp)).crm_contact_id, null);
    await uloz(VP, f.vp, { kontakt: f.kontakt });

    // Zodpovězenou ručně nastavit nejde.
    const zod = await uloz(VP, f.vp, { stav: 'zodpovezena' });
    assert.equal(zod.headers.get('location'), await verejna(sql, `${VP}/${f.vp}?error=stav&upravit=1`));
    const spatnyPocet = await uloz(VP, f.vp, {}, [{ nazev: 'X', pocet: '0' }]);
    assert.equal(spatnyPocet.headers.get('location'), await verejna(sql, `${VP}/${f.vp}?error=polozky&upravit=1`));
    assert.equal((await radky(f.vp)).length, 2, 'chybné uložení řádky nemění');
  });

  test('cizí druh je nenalezený, bez práva agendy 403', async () => {
    const pn = await zaloz(PN, { nazev: `Samostatná nabídka ${r}` });
    f.pnSama = pn;
    assert.equal((await u.A.req.get(await verejna(sql, `${VP}/${pn}`))).status, 404);
    assert.equal((await u.A.req.get(await verejna(sql, `${PN}/${f.vp}`))).status, 404);
    assert.equal((await u.A.req.post(`${PN}/${f.vp}`, { nazev: 'X', datum: '2026-12-07' })).status, 404);
    assert.equal((await u.A.req.post(`${VP}/${pn}/smazat`)).status, 404);
    assert.equal((await u.A.req.post(`${PN}/z-poptavky/${pn}`)).status, 404, 'z-poptavky chce id vydané poptávky');
    assert.equal((await u.A.req.get(`${VP}/neexistuje${r}`)).status, 404);

    assert.equal((await u.N.req.get(VP)).status, 403, 'správce se zakázanými Vydanými poptávkami');
    assert.equal((await u.N.req.get(`${VP}/${f.vp}`)).status, 403);
    assert.equal((await u.M.req.get(PN)).status, 403);
    assert.equal((await u.M.req.get(`${PN}/${pn}`)).status, 403);
    assert.equal((await u.U.req.get(VP)).status, 200, 'výchozí „vidí“');
  });

  test('Vytvořit přijatou nabídku: kopie bez cen, Zodpovězená, opakovaný POST vrátí tutéž', async () => {
    // Bez práva Přijaté nabídky tlačítko není, bez práva Vydané poptávky 403.
    const bezTlacitka = await (await u.M.req.get(await verejna(sql, `${VP}/${f.vp}`))).text();
    assert.ok(!bezTlacitka.includes('data-akce="vytvorit-nabidku"'));
    assert.ok((await (await u.A.req.get(await verejna(sql, `${VP}/${f.vp}`))).text()).includes('data-akce="vytvorit-nabidku"'));
    assert.equal((await u.N.req.post(`${PN}/z-poptavky/${f.vp}`)).status, 403);
    assert.equal((await u.N.req.post(`${PN}/z-poptavky/neexistuje${r}`)).status, 403, 'bez práva ani 404: id poptávek se nedají zkoušet');
    assert.equal((await u.M.req.post(`${PN}/z-poptavky/${f.vp}`)).status, 403, 'strážce: bez Přijatých nabídek');

    const res = await u.A.req.post(`${PN}/z-poptavky/${f.vp}`);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\?upravit=1&saved=nabidka$/);
    const pn = await doklad(await idZ(res, PN));
    assert.match(pn.cislo, /^PN\d{2}-\d{4}$/);
    assert.equal(pn.predchozi_id, f.vp);
    assert.equal(pn.stav, 'nova');
    assert.equal(pn.crm_company_id, f.firma);
    assert.equal(pn.crm_contact_id, f.kontakt);
    assert.equal(pn.shop_id, f.shop);
    assert.equal(pn.mena, 'EUR');
    assert.equal(pn.nazev, `Příze Merino ${r}`);
    assert.deepEqual((await radky(pn.id)).map(x => [x.nazev, x.pocet, x.cena_za_jednotku]), [['Merino 50 g', '2.500', null], ['Alpaka', '1.000', null]]);
    assert.equal((await doklad(f.vp)).stav, 'zodpovezena');
    assert.ok((await udalosti(f.vp)).some(x => x.druh === 'navazani' && x.text.includes(pn.cislo)));
    f.pn = pn.id; f.pnCislo = pn.cislo;

    const znovu = await u.A.req.post(`${PN}/z-poptavky/${f.vp}`);
    assert.equal(znovu.headers.get('location'), await verejna(sql, `${PN}/${pn.id}?saved=nabidkaUz`));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE predchozi_id = ${f.vp}`)[0].n, 1);

    // Karta Navázané doklady na obou stranách.
    const naPoptavce = await (await u.A.req.get(await verejna(sql, `${VP}/${f.vp}`))).text();
    const [odkazPn, odkazVp] = [await verejna(sql, `${PN}/${pn.id}`), await verejna(sql, `${VP}/${f.vp}`)];
    assert.ok(naPoptavce.includes(`href="${odkazPn}"`), 'odkaz na nabídku');
    assert.ok(!naPoptavce.includes('data-akce="vytvorit-nabidku"'));
    const uM = await (await u.M.req.get(await verejna(sql, `${VP}/${f.vp}`))).text();
    assert.ok(uM.includes(pn.cislo) && !uM.includes(`href="${odkazPn}"`) && !uM.includes(`href="${PN}/${pn.id}"`), 'bez práva jen číslo textem');
    const naNabidce = await (await u.A.req.get(await verejna(sql, `${PN}/${pn.id}`))).text();
    assert.ok(naNabidce.includes(`href="${odkazVp}"`));
  });

  test('zrušená poptávka nabídku nevytvoří', async () => {
    const id = await zaloz(VP, { nazev: `Zrušená ${r}` });
    await uloz(VP, id, { stav: 'zrusena' });
    const res = await u.A.req.post(`${PN}/z-poptavky/${id}`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${VP}/${id}?error=zrusena#navazane`));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM nakupni_doklady WHERE predchozi_id = ${id}`)[0].n, 0);
  });

  test('uložení nabídky: desetinné ceny, ceny s DPH, číslo dodavatele; poptávka s nabídkou zůstává Zodpovězená', async () => {
    const res = await uloz(PN, f.pn, { cislo_dodavatele: `NAB-${r}`, ceny_s_dph: '1', plati_do: '2027-02-01', stav: 'nova' }, [
      { nazev: 'Merino 50 g', pocet: '2,5', jednotka: 'kg', cena: '1 234,50' },
      { nazev: 'Alpaka', pocet: '1', cena: '' },
    ]);
    assert.equal(res.headers.get('location'), await verejna(sql, `${PN}/${f.pn}?saved=1`));
    const d = await doklad(f.pn);
    assert.equal(d.cislo_dodavatele, `NAB-${r}`);
    assert.equal(d.ceny_s_dph, true);
    assert.deepEqual((await radky(f.pn)).map(x => x.cena_za_jednotku), ['1234.50', null]);
    const html = await (await u.A.req.get(await verejna(sql, `${PN}/${f.pn}`))).text();
    assert.ok(html.includes('Celkem s DPH'), 'popisek součtu podle přepínače');
    assert.ok(/3\s086,25\s€/.test(html), 'součet 2,5 × 1 234,50 v eurech');

    const spatna = await uloz(PN, f.pn, {}, [{ nazev: 'X', cena: '12,345' }]);
    assert.equal(spatna.headers.get('location'), await verejna(sql, `${PN}/${f.pn}?error=polozky&upravit=1`));
    // Vypnutý přepínač formulář nepošle.
    await uloz(PN, f.pn, { cislo_dodavatele: `NAB-${r}`, plati_do: '2027-02-01' }, [{ nazev: 'Merino 50 g', pocet: '2,5', cena: '1234.5' }]);
    assert.equal((await doklad(f.pn)).ceny_s_dph, false);

    await uloz(VP, f.vp, { stav: 'rozpracovana' });
    assert.equal((await doklad(f.vp)).stav, 'zodpovezena', 'stav poptávky s nabídkou se ručně nemění');
  });

  test('mazání: poptávka s nabídkou ne, nabídka jen Nová a poptávka se vrátí na Odeslanou', async () => {
    const sNabidkou = await u.A.req.post(`${VP}/${f.vp}/smazat`);
    assert.equal(sNabidkou.headers.get('location'), await verejna(sql, `${VP}/${f.vp}?tab=historie&smazatError=nabidka#smazani`));
    assert.ok(await doklad(f.vp));
    const detail = await (await u.A.req.get(await verejna(sql, `${VP}/${f.vp}?tab=historie`))).text();
    assert.ok(detail.includes('data-nelze-smazat') && !detail.includes('data-smazat'), 'tlačítko Smazat není');

    await uloz(PN, f.pn, { stav: 'schvalena', cislo_dodavatele: `NAB-${r}` }, [{ nazev: 'Merino 50 g', pocet: '2,5', cena: '1234.5' }]);
    const schvalena = await u.A.req.post(`${PN}/${f.pn}/smazat`);
    assert.equal(schvalena.headers.get('location'), await verejna(sql, `${PN}/${f.pn}?tab=historie&smazatError=stav#smazani`));
    await uloz(PN, f.pn, { stav: 'nova', cislo_dodavatele: `NAB-${r}` }, [{ nazev: 'Merino 50 g', pocet: '2,5', cena: '1234.5' }]);

    const ok = await u.A.req.post(`${PN}/${f.pn}/smazat`);
    assert.equal(ok.headers.get('location'), `${PN}?smazano=1`);
    assert.equal(await doklad(f.pn), undefined);
    assert.equal((await doklad(f.vp)).stav, 'odeslana');
    assert.ok((await udalosti(f.vp)).some(x => x.text.includes(`${f.pnCislo} smazána`)));

    const vp = await u.A.req.post(`${VP}/${f.vp}/smazat`);
    assert.equal(vp.headers.get('location'), `${VP}?smazano=1`);
    assert.equal(await doklad(f.vp), undefined);
  });

  test('přílohy: náhodné jméno, stažení s právem druhu (i správce bez práva 403), smazání', async () => {
    const id = await zaloz(VP, { nazev: `S přílohou ${r}` });
    const fd = new FormData();
    fd.append('soubory', new Blob([PDF], { type: 'application/pdf' }), `cenik-${r}.pdf`);
    const res = await fetch(`${BASE}${VP}/${id}/prilohy`, { method: 'POST', body: fd, headers: { cookie: u.A.cookie }, redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await verejna(sql, `${VP}/${id}?tab=prilohy&saved=prilohy`));
    const [a] = await sql`SELECT id, path, original_name, mime FROM attachments WHERE nakupni_doklad_id = ${id}`;
    assert.ok(a, 'řádek přílohy');
    assert.match(a.path, /^nakup-[0-9a-f]{16}/, 'soubor pod náhodným jménem');
    assert.equal(a.original_name, `cenik-${r}.pdf`);
    assert.equal(a.mime, 'application/pdf');

    assert.equal((await u.A.req.get(await verejna(sql, `/doklady/priloha/${a.id}`))).status, 200);
    assert.equal((await u.U.req.get(await verejna(sql, `/doklady/priloha/${a.id}`))).status, 200, 'člen s výchozím právem');
    assert.equal((await u.N.req.get(`/doklady/priloha/${a.id}`)).status, 403, 'správce bez Vydaných poptávek');

    // Nabídka: právo Přijaté nabídky, ne Vydané poptávky.
    const fd2 = new FormData();
    fd2.append('soubory', new Blob([PDF], { type: 'application/pdf' }), 'nabidka.pdf');
    await fetch(`${BASE}${PN}/${f.pnSama}/prilohy`, { method: 'POST', body: fd2, headers: { cookie: u.A.cookie }, redirect: 'manual' });
    const [b] = await sql`SELECT id FROM attachments WHERE nakupni_doklad_id = ${f.pnSama}`;
    assert.equal((await u.N.req.get(await verejna(sql, `/doklady/priloha/${b.id}`))).status, 200);
    assert.equal((await u.M.req.get(`/doklady/priloha/${b.id}`)).status, 403);

    const bezSouboru = await fetch(`${BASE}${VP}/${id}/prilohy`, { method: 'POST', body: new FormData(), headers: { cookie: u.A.cookie }, redirect: 'manual' });
    assert.equal(bezSouboru.headers.get('location'), await verejna(sql, `${VP}/${id}?tab=prilohy&error=soubor`));
    // Příloha jiného dokladu přes cizí adresu: 404.
    assert.equal((await u.A.req.post(`${VP}/${id}/prilohy/${b.id}/smazat`)).status, 404);
    const smaz = await u.A.req.post(`${VP}/${id}/prilohy/${a.id}/smazat`);
    assert.equal(smaz.headers.get('location'), await verejna(sql, `${VP}/${id}?tab=prilohy&saved=priloha`));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE id = ${a.id}`)[0].n, 0);
    assert.deepEqual((await udalosti(id)).map(x => x.druh), ['zalozen', 'priloha', 'priloha']);
  });

  test('seznam a hledání: IČO, číslo dodavatele, filtr systému a záložky', async () => {
    const vp = await zaloz(VP, { nazev: `Hledaná poptávka ${r}`, firma: f.firma, system: String(f.shop) });
    const { cislo } = await doklad(vp);
    const seznam = await (await u.A.req.get(`${VP}?q=${ico}&tab=vse`)).text();
    assert.ok(seznam.includes(cislo), 'podle IČO dodavatele');
    const jinySystem = await (await u.A.req.get(`${VP}?q=${ico}&tab=vse&system=seil`)).text();
    assert.ok(!jinySystem.includes(cislo), 'filtr SEIL ji schová');
    const zodpovezene = await (await u.A.req.get(`${VP}?q=${ico}&tab=zodpovezene`)).text();
    assert.ok(!zodpovezene.includes(cislo), 'rozpracovaná není v Zodpovězených');

    await uloz(PN, f.pnSama, { cislo_dodavatele: `DOD-${r}-77` });
    const { cislo: pnCislo } = await doklad(f.pnSama);
    const nabidky = await (await u.A.req.get(`${PN}?q=${encodeURIComponent(`DOD-${r}-77`)}`)).text();
    assert.ok(nabidky.includes(pnCislo), 'podle čísla nabídky dodavatele');

    // Globální hledání: skupina pod klíčem agendy, bez práva se neptá.
    const api = await (await u.A.req.get(`/api/hledat?q=${ico}`)).json();
    const skupina = api.skupiny.find(g => g.klic === 'vydane-poptavky');
    const odkazVp = await verejna(sql, `${VP}/${vp}`);
    assert.ok(skupina?.polozky.some(p => p.url === odkazVp), 'hledání najde poptávku podle IČO');
    const odkazPn = await verejna(sql, `${PN}/${f.pnSama}`);
    const apiPn = await (await u.A.req.get(`/api/hledat?q=${encodeURIComponent(`DOD-${r}-77`)}`)).json();
    assert.ok(apiPn.skupiny.find(g => g.klic === 'prijate-nabidky')?.polozky.some(p => p.url === odkazPn));
    const bez = await (await u.N.req.get(`/api/hledat?q=${ico}`)).json();
    assert.ok(!bez.skupiny.some(g => g.klic === 'vydane-poptavky'));
  });
});
