// Vydané objednávky v Účetnictví (dřív Fakturační podklady v Lidé & Kultura).
//
// První část vykreslí šablony bez serveru: detail má režim úprav na jednom
// formuláři záznamu a každý sloupec, který POST zapisuje, má pole. Druhá část
// jede proti běžícímu serveru a lokální databázi: založení i s přílohami,
// uložení beze změny nechá řádek být, vazba na vydanou fakturu podle čísla,
// staré adresy přesměrují a uživatel bez role správce se nedostane dovnitř.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/vydane-objednavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { vykresliStranku, zkontrolujDetail, hodnotyFormulare } from './pomocnici/render.js';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { PODKLAD_STAVY, KATEGORIE_PRILOH } from '../src/hr.js';
import {
  MENY, KATEGORIE_OBJEDNAVKY, rozdelKody, rozdelLokality, lokalityDoPole,
} from '../src/routes/vydane-objednavky.js';
import { removeAttachment, deleteAttachment, MEDIA_DIR } from '../src/attachments.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { strankovani } from '../src/strankovani.js';
import { idZAdresy, verejna } from './pomocnici/verejne.js';

// name= polí, která POST /ucetnictvi/vydane-objednavky/:id čte z těla
const SLOUPCE = ['osoba', 'report_date', 'title', 'firma', 'nabidka', 'kody', 'lokality', 'breakdown',
  'total_amount', 'currency', 'status', 'invoice_number', 'notes'];

describe('čtení polí formuláře', () => {
  test('čísla zakázek: čárka, středník i řádek, bez prázdných a duplicit', () => {
    assert.deepEqual(rozdelKody(' 24-1031, 24-1032;24-1031\n\n , A '), ['24-1031', '24-1032', 'A']);
    assert.deepEqual(rozdelKody(''), []);
  });

  test('lokality: řádek na lokalitu, země za poslední čárkou, tam a zpět beze změny', () => {
    const l = rozdelLokality('Hamburg, Německo\r\n\nSingapore, Singapore\nPraha\nHamburg, Německo');
    assert.deepEqual(l, [
      { city: 'Hamburg', country: 'Německo' }, { city: 'Singapore', country: 'Singapore' }, { city: 'Praha', country: '' },
    ]);
    assert.deepEqual(rozdelLokality(lokalityDoPole(l)), l);
    assert.deepEqual(rozdelLokality('Frankfurt am Main, Hesensko, Německo'), [{ city: 'Frankfurt am Main, Hesensko', country: 'Německo' }]);
  });
});

describe('šablony bez serveru', () => {
  const podklad = {
    id: 'vo1', user_id: 7, public_id: 'jana12345678', first_name: 'Jana', last_name: 'Nováková',
    report_date: new Date('2026-03-15T00:00:00Z'), title: 'Servis <b>linky</b>', breakdown: 'Práce 10 h × 300 = 3 000,–\n',
    total_amount: 3000, currency: 'EUR', status: 'k_fakturaci', notes: 'Pozn <i>1</i>',
    invoice_id: 'f1', invoice_number: '2026001', faktura_cislo: '2026001-A', faktura_stav: 'Zaplacena',
    faktura_castka: 3500, faktura_datum: new Date('2026-03-20T00:00:00Z'), kody: ['24-1031', '24-1032'], airtable_id: null,
    crm_company_id: 'firma2', firma: 'Beta <s.r.o.>', nabidka_id: 'q1', nabidka_cislo: 'Q26-0007',
  };
  const firmy = [{ id: 'firma1', name: 'Alfa a.s.' }, { id: 'firma2', name: 'Beta <s.r.o.>' }];
  const lokality = [{ city: 'Hamburg', country: 'Německo' }, { city: 'Brno', country: '' }];
  const kVyberu = [
    { public_id: 'petr12345678', first_name: 'Petr', last_name: 'Aktivní', is_active: true },
    { public_id: 'jana12345678', first_name: 'Jana', last_name: 'Nováková', is_active: false },
  ];
  const detail = (prepis = {}) => vykresliStranku('accounting/vydana-objednavka', {
    pageTitle: 'Vydaná objednávka', currentPath: '/ucetnictvi/vydane-objednavky',
    podklad, lokality, soubory: [], kVyberu, firmy, MENY, KATEGORIE_PRILOH, KATEGORIE_OBJEDNAVKY, PODKLAD_STAVY,
    lokalityPole: lokalityDoPole(lokality), saved: false, error: null, rezimUprav: false,
    nelzeSmazat: null, chybaSmazani: null, nabidkaUrl: '/ucetnictvi/vydane-nabidky/q1', ...prepis,
  });

  test('detail: zobrazení i úpravy nad jedním formulářem záznamu se všemi sloupci', async () => {
    zkontrolujDetail(await detail(), { formular: 'formObjednavka', sloupce: SLOUPCE, rezim: 'zobrazeni' });
    zkontrolujDetail(await detail({ rezimUprav: true }), { formular: 'formObjednavka', sloupce: SLOUPCE, rezim: 'upravy' });
  });

  test('detail: formulář odešle ke každému sloupci jeho hodnotu', async () => {
    const h = hodnotyFormulare(await detail({ rezimUprav: true }), 'formObjednavka');
    assert.deepEqual(h, {
      breakdown: podklad.breakdown, notes: podklad.notes, osoba: 'jana12345678', title: podklad.title, firma: 'firma2', nabidka: 'Q26-0007',
      kody: '24-1031, 24-1032', lokality: 'Hamburg, Německo\nBrno', report_date: '2026-03-15', status: 'k_fakturaci',
      total_amount: '3000', currency: 'EUR',
      // navázaná faktura se ukazuje svým číslem, routa podle shody pozná, že se vazba nemění
      invoice_number: '2026001-A',
    });
  });

  test('detail: escapuje text, neaktivní člověk zůstane ve výběru, přílohy jsou vlastní formulář', async () => {
    const html = await detail();
    assert.ok(!html.includes('<b>linky</b>') && html.includes('Servis &lt;b&gt;linky&lt;/b&gt;'));
    assert.ok(html.includes('Jana Nováková (neaktivní)'));
    assert.match(html, /<form method="post" action="\/ucetnictvi\/vydane-objednavky\/vo1\/prilohy" enctype="multipart\/form-data"/);
    assert.match(html, /<a href="\/ucetnictvi\/vydane-objednavky" class="btn btn-outline" data-zpet>/);
    assert.ok(html.includes('>K fakturaci</span>'), 'stav česky');
    for (const k of KATEGORIE_OBJEDNAVKY) assert.ok(html.includes(`<option value="${k}"`), k);
    assert.ok(!html.includes('value="vyplatni_paska"'), 'mzdové kategorie pod objednávku nepatří');
    assert.ok(html.includes('<a href="/crm/firmy/firma2" style="color:var(--link);text-decoration:none;">Beta &lt;s.r.o.&gt;</a>'), 'firma v hlavičce odkazuje do CRM');
    assert.ok(html.includes('href="/ucetnictvi/vydane-nabidky/q1"') && html.includes('data-nabidka'), 'odkaz na vydanou nabídku');
    const bezPrava = await detail({ nabidkaUrl: null });
    assert.ok(bezPrava.includes('Q26-0007') && !bezPrava.includes('data-nabidka'), 'bez práva na nabídky jen číslo');
  });

  test('detail: Smazat jen bez překážky, jinak důvod; v úpravách se tlačítko schová', async () => {
    const volne = await detail();
    assert.match(volne, /<form method="post" action="\/ucetnictvi\/vydane-objednavky\/vo1\/smazat" class="jen-zobrazeni" data-potvrdit="Smazat objednávku 24-1031, 24-1032\? Akce nejde vrátit\."/);
    assert.ok(!volne.includes('Smazat nejde.'));
    const sDoklady = await detail({ soubory: [{ id: 1, original_name: 'a.pdf', mime: 'application/pdf', size: 1, category: 'rozpis_prace' }] });
    assert.ok(sDoklady.includes('data-potvrdit="Smazat objednávku 24-1031, 24-1032 i s doklady (1)? Akce nejde vrátit."'));
    const blok = await detail({ nelzeSmazat: 'Důvod <x>.', chybaSmazani: 'Důvod <x>.' });
    assert.ok(!blok.includes('/smazat"'), 'bez tlačítka');
    assert.ok(blok.includes('Smazat nejde. Důvod &lt;x&gt;.'));
    assert.ok(blok.includes('Objednávka se nesmazala: Důvod &lt;x&gt;.'));
  });

  test('seznam: tlačítko Nová objednávka otevře formulář, který posílá všechna pole založení', async () => {
    const html = await vykresliStranku('accounting/vydane-objednavky', {
      pageTitle: 'Vydané objednávky', currentPath: '/ucetnictvi/vydane-objednavky',
      podklady: [], total: 0, celkem: 0, lide: [], firmyFiltru: [], filtry: { q: '', stav: '', osoba: '', firma: '' }, PODKLAD_STAVY,
      strany: strankovani({ cesta: '/ucetnictvi/vydane-objednavky', celkem: 0 }),
      kVyberu, firmy, MENY, dnes: '2026-11-29', error: null, smazano: false, pravoZbozi: false,
    });
    assert.ok(html.includes('<h1>Vydané objednávky</h1>'));
    assert.ok(!html.includes('data-druh-objednavek'), 'bez práva na zboží bez přepínače');
    assert.ok(html.includes('data-modal-open="modalNovaObjednavka"'));
    assert.match(html, /<form method="post" action="\/ucetnictvi\/vydane-objednavky\/vytvorit" enctype="multipart\/form-data"/);
    for (const name of ['osoba', 'report_date', 'title', 'firma', 'kody', 'lokality', 'total_amount', 'currency', 'status', 'breakdown', 'rozpis', 'doklady']) {
      assert.ok(html.includes(`name="${name}"`), name);
    }
    assert.ok(html.includes('value="2026-11-29" required'), 'datum je dnešní');
    assert.ok(html.includes('Zatím žádné vydané objednávky'));
    assert.ok(html.includes('<option value="firma2">Beta &lt;s.r.o.&gt;</option>'), 'firmy z CRM ve výběru');
    assert.ok(!html.includes('aria-label="Firma"'), 'bez objednávek s firmou není filtr firem');
  });

  test('seznam: kdo vidí i zboží, má přepínač Práce / Zboží s Prací vybranou', async () => {
    const html = await vykresliStranku('accounting/vydane-objednavky', {
      pageTitle: 'Vydané objednávky', currentPath: '/ucetnictvi/vydane-objednavky',
      podklady: [], total: 0, celkem: 0, lide: [], firmyFiltru: [], filtry: { q: '', stav: '', osoba: '', firma: '' }, PODKLAD_STAVY,
      strany: strankovani({ cesta: '/ucetnictvi/vydane-objednavky', celkem: 0 }),
      kVyberu, firmy, MENY, dnes: '2026-11-29', error: null, smazano: false, pravoZbozi: true,
    });
    assert.ok(html.includes('data-druh-objednavek'));
    assert.ok(html.includes('<a href="/ucetnictvi/vydane-objednavky">Vše</a>'));
    assert.ok(html.includes('<a href="/ucetnictvi/vydane-objednavky?druh=prace" class="aktivni" aria-current="page">Práce</a>'));
    assert.ok(html.includes('<a href="/ucetnictvi/vydane-objednavky/zbozi">Zboží</a>'));
    // Filtr i Zrušit filtr drží seznam práce, jinak by spadly do přehledu Vše.
    assert.ok(html.includes('<input type="hidden" name="druh" value="prace">'));
  });
});

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(3).toString('hex');
  let sql; let req; let cookie; let admin; let clen; let jana; let neaktivni;
  const sids = []; const faktury = [];
  const CESTA = '/ucetnictvi/vydane-objednavky';
  const firma = `vofirma${r}`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const novy = async (jmeno, is_admin, is_active = true) => (await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`vo-${jmeno}-${r}@example.invalid`}, 'x', ${jmeno}, ${`VO ${r}`}, ${is_admin}, ${is_active})
      RETURNING id, public_id`)[0];
    admin = await novy('admin', true);
    clen = await novy('clen', false);
    jana = await novy('jana', false);
    neaktivni = await novy('stary', false, false);
    const p = await prihlas(sql, admin.id);
    sids.push(p.sid); cookie = p.cookie; req = pozadavky(cookie);
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${firma}, ${`Klientská firma ${r}`}, 'Zákazník')`;
    for (const cislo of [`VO-${r}-1`, `VO-${r}-2`]) {
      const id = `vof-${r}-${faktury.length}`;
      await sql`INSERT INTO accounting_invoices ${sql({ id, type: 'issued', number: cislo, client_name: `Klient ${r}`, issue_date: new Date(), total_amount: 121 })}`;
      faktury.push(id);
    }
  });

  after(async () => {
    if (!sql) return;
    const lide = [admin, clen, jana, neaktivni].filter(Boolean).map(u => u.id);
    const prilohy = await sql`SELECT a.id FROM attachments a JOIN hr_work_reports w ON w.id = a.work_report_id WHERE w.user_id = ANY(${lide})`;
    for (const a of prilohy) await removeAttachment(sql, a.id);
    await sql`DELETE FROM hr_work_reports WHERE user_id = ANY(${lide})`;
    await sql`DELETE FROM accounting_invoices WHERE id = ANY(${faktury})`;
    await sql`DELETE FROM crm_companies WHERE id = ${firma}`;
    await sql`DELETE FROM session WHERE sid = ANY(${sids})`;
    await sql`DELETE FROM users WHERE id = ANY(${lide})`;
    await sql.end();
  });

  const zaloz = async (pole, soubory = [], c = cookie) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(pole)) fd.append(k, v);
    for (const [name, obsah, nazev] of soubory) fd.append(name, new Blob([obsah], { type: 'application/pdf' }), nazev);
    return fetch(BASE + `${CESTA}/vytvorit`, { method: 'POST', headers: { cookie: c }, body: fd, redirect: 'manual' });
  };
  const radek = async (id) => (await sql`SELECT * FROM hr_work_reports WHERE id = ${id}`)[0];
  const vazby = async (id) => ({
    kody: (await sql`SELECT project_code FROM hr_work_report_projects WHERE report_id = ${id} ORDER BY project_code`).map(x => x.project_code),
    lokality: (await sql`SELECT city, country FROM hr_work_report_locations WHERE report_id = ${id} ORDER BY city`).map(x => `${x.city}|${x.country}`),
  });

  let id;

  test('založení i s rozpisem a dvěma výdajovými doklady vede na detail', async () => {
    const res = await zaloz({
      osoba: jana.public_id, report_date: '2026-11-03', title: `Servis ${r}`, kody: `K-${r}-1, K-${r}-2`,
      lokality: 'Hamburg, Německo\nBrno', total_amount: '43200.5', currency: 'EUR', status: 'k_fakturaci',
      breakdown: 'Práce 135 h × 320\nUbytování', firma,
    }, [['rozpis', '%PDF-1.4 rozpis', 'rozpis.pdf'], ['doklady', '%PDF-1.4 a', 'a.pdf'], ['doklady', '%PDF-1.4 b', 'b.pdf']]);
    assert.equal(res.status, 302);
    // V adrese je veřejné ID (src/verejne-adresy.js), testy dál pracují s id záznamu.
    const m = new RegExp(`^${CESTA}/([0-9a-f]{32})\\?saved=1$`).exec(res.headers.get('location'));
    assert.ok(m, res.headers.get('location'));
    id = await idZAdresy(sql, res.headers.get('location'));

    const w = await radek(id);
    assert.equal(w.user_id, jana.id);
    assert.equal(w.title, `Servis ${r}`);
    assert.equal(Number(w.total_amount), 43200.5);
    assert.equal(w.currency, 'EUR');
    assert.equal(w.status, 'k_fakturaci');
    assert.equal(w.breakdown, 'Práce 135 h × 320\nUbytování');
    assert.equal(w.created_by, admin.id);
    assert.equal(w.crm_company_id, firma);
    assert.equal(w.invoice_id, null);
    assert.deepEqual(await vazby(id), { kody: [`K-${r}-1`, `K-${r}-2`], lokality: ['Brno|', 'Hamburg|Německo'] });
    const kat = (await sql`SELECT category FROM attachments WHERE work_report_id = ${id} ORDER BY sort_order`).map(x => x.category);
    assert.deepEqual(kat, ['rozpis_prace', 'vydajovy_doklad', 'vydajovy_doklad']);

    const html = await (await req.get(await verejna(sql, `${CESTA}/${id}?saved=1`))).text();
    assert.ok(html.includes('✓ Uloženo'));
    assert.ok(html.includes(`K-${r}-1, K-${r}-2`));
    assert.ok(html.includes('rozpis.pdf') && html.includes('b.pdf'));
  });

  test('nová objednávka je v seznamu a najde se podle čísla zakázky', async () => {
    const html = await (await req.get(`${CESTA}?q=K-${r}-2`)).text();
    assert.ok(html.includes(`${await verejna(sql, `${CESTA}/${id}`)}"`));
    assert.ok(html.includes('1 objednávka odpovídá filtru'));
  });

  test('filtr i hledání podle firmy, firma v řádku seznamu', async () => {
    let html = await (await req.get(`${CESTA}?druh=prace&firma=${firma}`)).text();
    assert.ok(html.includes(`${await verejna(sql, `${CESTA}/${id}`)}"`));
    assert.ok(html.includes('1 objednávka odpovídá filtru'));
    assert.ok(html.includes(`<option value="${firma}" selected>Klientská firma ${r}</option>`), 'filtr firem nabízí firmu s objednávkou');
    assert.ok(html.includes(`title="Klientská firma ${r}">Klientská firma ${r}</span>`), 'sloupec Firma');
    assert.ok(html.includes('data-logo-seil'), 'objednávka práce má na začátku řádku favicon SEILu');
    html = await (await req.get(`${CESTA}?q=${encodeURIComponent(`Klientská firma ${r}`)}`)).text();
    assert.ok(html.includes('1 objednávka odpovídá filtru'));
    const detail = await (await req.get(await verejna(sql, `${CESTA}/${id}`))).text();
    // Firma v CRM má v adrese také veřejné ID.
    const adresaFirmy = await verejna(sql, `/crm/firmy/${firma}`);
    assert.notEqual(adresaFirmy, `/crm/firmy/${firma}`);
    assert.ok(detail.includes(`<a href="${adresaFirmy}"`), 'detail odkazuje na firmu');
  });

  test('globální hledání najde objednávku podle zakázky i firmy, jen správce', async () => {
    const adresa = await verejna(sql, `${CESTA}/${id}`);
    for (const q of [`K-${r}-1`, `Klientská firma ${r}`]) {
      const res = await req.get(`/api/hledat?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      const skupina = (data.skupiny ?? data).find?.(g => g.klic === 'vydane-objednavky');
      assert.ok(skupina, `skupina pro ${q}: ${JSON.stringify(data).slice(0, 300)}`);
      assert.ok(skupina.polozky.some(p => p.url === adresa), q);
      assert.equal(skupina.odkazSeznam, `${CESTA}?q=${encodeURIComponent(q)}`);
    }
    const p = await prihlas(sql, clen.id); sids.push(p.sid);
    const cizi = await (await pozadavky(p.cookie).get(`/hledat?q=${encodeURIComponent(`K-${r}-1`)}`)).text();
    assert.ok(!cizi.includes(adresa) && !cizi.includes(`${CESTA}/${id}`), 'běžný uživatel objednávky nenajde');
  });

  test('chybné údaje se neuloží a vrátí kód chyby', async () => {
    const pred = (await sql`SELECT COUNT(*)::int AS n FROM hr_work_reports WHERE user_id = ${jana.id}`)[0].n;
    for (const [pole, kod] of [
      [{ osoba: 'neexistuje', report_date: '2026-11-03' }, 'osoba'],
      [{ osoba: jana.public_id, report_date: '2026-02-30' }, 'datum'],
      [{ osoba: jana.public_id, report_date: '2026-11-03', total_amount: '-5' }, 'castka'],
      [{ osoba: jana.public_id, report_date: '2026-11-03', total_amount: 'abc' }, 'castka'],
      [{ osoba: jana.public_id, report_date: '2026-11-03', firma: `neni-${r}` }, 'firma'],
    ]) {
      const res = await zaloz(pole);
      assert.equal(res.headers.get('location'), `${CESTA}?druh=prace&error=${kod}`, kod);
    }
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM hr_work_reports WHERE user_id = ${jana.id}`)[0].n, pred);
    assert.ok((await (await req.get(`${CESTA}?druh=prace&error=castka`)).text()).includes('Částka musí být číslo'));
  });

  test('Uložit beze změny nechá řádek, čísla zakázek i lokality být', async () => {
    await sql`UPDATE hr_work_reports SET notes = ${'Pozn\nřádek 2\n'}, breakdown = ${'Rozpis s koncem\n'} WHERE id = ${id}`;
    const pred = await radek(id); const vazbyPred = await vazby(id);
    const html = await (await req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text();
    const res = await req.post(`${CESTA}/${id}`, hodnotyFormulare(html, 'formObjednavka'));
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    const po = await radek(id);
    for (const k of Object.keys(pred)) {
      if (['modified_at', 'modified_by'].includes(k)) continue;
      assert.deepEqual(po[k], pred[k], k);
    }
    assert.deepEqual(await vazby(id), vazbyPred);
  });

  test('číslo vydané faktury objednávku naváže, neznámé zůstane jen jako číslo', async () => {
    const html = await (await req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text();
    const zaklad = hodnotyFormulare(html, 'formObjednavka');
    await req.post(`${CESTA}/${id}`, { ...zaklad, invoice_number: `VO-${r}-1`, status: 'fakturovano', kody: `K-${r}-3` });
    let w = await radek(id);
    assert.equal(w.invoice_id, faktury[0]);
    assert.equal(w.invoice_number, `VO-${r}-1`);
    assert.equal(w.status, 'fakturovano');
    assert.equal(w.modified_by, admin.id);
    assert.deepEqual((await vazby(id)).kody, [`K-${r}-3`]);

    // Faktura ukáže navázanou objednávku práce (karta Vydaná objednávka), jen správci.
    const adresaFaktury = await verejna(sql, `/ucetnictvi/vydane-faktury/${faktury[0]}`);
    const fa = await (await req.get(adresaFaktury)).text();
    const karta = fa.slice(fa.indexOf('data-objednavky-prace'), fa.indexOf('</table>', fa.indexOf('data-objednavky-prace')));
    assert.ok(fa.includes('data-objednavky-prace'), 'karta na faktuře');
    assert.ok(karta.includes(`href="${await verejna(sql, `${CESTA}/${id}`)}"`), 'odkaz na objednávku');
    assert.ok(karta.includes(`K-${r}-3`) && karta.includes('>Vyfakturováno</span>'), 'zakázka a stav česky');
    const pClen = await prihlas(sql, clen.id); sids.push(pClen.sid);
    const faClen = await pozadavky(pClen.cookie).get(adresaFaktury);
    assert.equal(faClen.status, 200);
    assert.ok(!(await faClen.text()).includes('data-objednavky-prace'), 'běžný uživatel výdělky lidí nevidí');

    // Přečíslovaná faktura: pole ukáže nové číslo a Uložit beze změny vazbu drží.
    await sql`UPDATE accounting_invoices SET number = ${`VO-${r}-1b`} WHERE id = ${faktury[0]}`;
    const znovu = hodnotyFormulare(await (await req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formObjednavka');
    assert.equal(znovu.invoice_number, `VO-${r}-1b`);
    await req.post(`${CESTA}/${id}`, znovu);
    w = await radek(id);
    assert.equal(w.invoice_id, faktury[0]);
    assert.equal(w.invoice_number, `VO-${r}-1`, 'uložené číslo se beze změny pole nepřepisuje');

    await req.post(`${CESTA}/${id}`, { ...znovu, invoice_number: `NENI-${r}` });
    w = await radek(id);
    assert.equal(w.invoice_id, null);
    assert.equal(w.invoice_number, `NENI-${r}`);
    assert.ok((await (await req.get(await verejna(sql, `${CESTA}/${id}`))).text()).includes(`Faktura <strong>NENI-${r}</strong> není v systému.`));

    await req.post(`${CESTA}/${id}`, { ...znovu, invoice_number: '' });
    w = await radek(id);
    assert.equal(w.invoice_id, null);
    assert.equal(w.invoice_number, '');
  });

  test('chyba při uložení vrátí do úprav a nic nezmění', async () => {
    const pred = await radek(id);
    const zaklad = hodnotyFormulare(await (await req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formObjednavka');
    const res = await req.post(`${CESTA}/${id}`, { ...zaklad, total_amount: '99999999999', title: 'jiný' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=castka&upravit=1`));
    assert.equal((await radek(id)).title, pred.title);
  });

  test('neaktivní člověk se nabídne jen u objednávky, která mu patří', async () => {
    await sql`UPDATE hr_work_reports SET user_id = ${neaktivni.id} WHERE id = ${id}`;
    const detail = await (await req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text();
    assert.ok(detail.includes(`value="${neaktivni.public_id}" selected`), 'vybraný zůstává');
    const seznam = await (await req.get(`${CESTA}?druh=prace`)).text();
    assert.ok(!seznam.includes(`<option value="${neaktivni.public_id}">`), 'k založení se nenabízí');
    assert.ok(seznam.includes(`<option value="${jana.public_id}">`));
    await sql`UPDATE hr_work_reports SET user_id = ${jana.id} WHERE id = ${id}`;
  });

  test('doklad nahraný na detailu dostane zvolený druh, bez souboru se nic nestane', async () => {
    const fd = new FormData();
    fd.append('category', 'vystavena_faktura');
    fd.append('soubory', new Blob(['%PDF-1.4 f'], { type: 'application/pdf' }), 'faktura.pdf');
    let res = await fetch(BASE + `${CESTA}/${id}/prilohy`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    const [posledni] = await sql`SELECT category, original_name FROM attachments WHERE work_report_id = ${id} ORDER BY sort_order DESC LIMIT 1`;
    assert.deepEqual({ ...posledni }, { category: 'vystavena_faktura', original_name: 'faktura.pdf' });

    const podvrh = new FormData();
    podvrh.append('category', 'vyplatni_paska');
    podvrh.append('soubory', new Blob(['%PDF-1.4 p'], { type: 'application/pdf' }), 'p.pdf');
    await fetch(BASE + `${CESTA}/${id}/prilohy`, { method: 'POST', headers: { cookie }, body: podvrh, redirect: 'manual' });
    const [druh] = await sql`SELECT category FROM attachments WHERE work_report_id = ${id} ORDER BY sort_order DESC LIMIT 1`;
    assert.equal(druh.category, 'vydajovy_doklad', 'mzdová kategorie se pod objednávku nedostane');

    const prazdny = new FormData();
    prazdny.append('category', 'rozpis_prace');
    res = await fetch(BASE + `${CESTA}/${id}/prilohy`, { method: 'POST', headers: { cookie }, body: prazdny, redirect: 'manual' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=soubor`));
  });

  test('staré adresy z Lidé & Kultura přesměrují i s filtrem', async () => {
    let res = await req.get(`/lide/podklady?osoba=${jana.public_id}&stav=storno`);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), `${CESTA}?druh=prace&osoba=${jana.public_id}&stav=storno`);
    res = await req.get('/lide/podklady');
    assert.equal(res.headers.get('location'), `${CESTA}?druh=prace`);
    res = await req.get(`/lide/podklady/${id}`);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}`));
  });

  test('neznámá objednávka je 404', async () => {
    assert.equal((await req.get(`${CESTA}/neni-${r}`)).status, 404);
    assert.equal((await req.post(`${CESTA}/neni-${r}`, { osoba: jana.public_id })).status, 404);
  });

  test('menu: Přijaté a Vydané objednávky ve skupině Objednávky v Účetnictví, v Lidé & Kultura podklady nejsou', async () => {
    const html = await (await req.get(CESTA)).text();
    assert.match(html, /<li class="nav-item nav-podskupina open">\s*<div class="nav-skupina">\s*<a href="\/ucetnictvi\/objednavky" class="nav-sub-link">Objednávky<\/a>/,
      'skupina Objednávky je otevřená a vede na Přijaté objednávky');
    assert.match(html, /href="\/ucetnictvi\/objednavky" class="nav-sub-link[^"]*">\s*Přijaté objednávky\s*</);
    assert.match(html, /href="\/ucetnictvi\/vydane-objednavky" class="nav-sub-link active" aria-current="page">\s*Vydané objednávky\s*</);
    assert.ok(!html.includes('Fakturační podklady'));
    assert.ok(!html.includes('href="/lide/podklady"'));
  });

  test('uživatel bez role správce nemá do vydaných objednávek přístup ani přes zaškrtnutí', async () => {
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${clen.id}, 'ucetnictvi.vydane-objednavky', TRUE)`;
    const p = await prihlas(sql, clen.id); sids.push(p.sid);
    const jeho = pozadavky(p.cookie);
    assert.equal((await jeho.get(CESTA)).status, 403);
    assert.equal((await jeho.get(`${CESTA}/${id}`)).status, 403);
    const res = await zaloz({ osoba: clen.public_id, report_date: '2026-11-03' }, [], p.cookie);
    assert.equal(res.status, 403);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM hr_work_reports WHERE user_id = ${clen.id}`)[0].n, 0);
    const prehled = await (await jeho.get('/ucetnictvi/objednavky')).text();
    assert.ok(!prehled.includes('href="/ucetnictvi/vydane-objednavky"'), 'v menu ji nevidí');
    await sql`DELETE FROM user_access WHERE user_id = ${clen.id}`;
  });

  test('správce s odebraným právem dostane 403 a přílohu objednávky nestáhne', async () => {
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${admin.id}, 'ucetnictvi.vydane-objednavky', FALSE)`;
    try {
      assert.equal((await req.get(CESTA)).status, 403);
      const [a] = await sql`SELECT id FROM attachments WHERE work_report_id = ${id} LIMIT 1`;
      assert.equal((await req.get(`/doklady/priloha/${a.id}`)).status, 403);
    } finally {
      await sql`DELETE FROM user_access WHERE user_id = ${admin.id}`;
    }
  });

  describe('smazání', () => {
    const nova = async (pole = {}, soubory = []) => {
      const res = await zaloz({ osoba: jana.public_id, report_date: '2026-11-04', title: `Smazat ${r}`, ...pole }, soubory);
      return idZAdresy(sql, res.headers.get('location'));
    };

    test('objednávka bez faktury zmizí i s doklady a jejich soubory', async () => {
      const sid = await nova({ kody: `S-${r}`, lokality: 'Brno' }, [['rozpis', '%PDF-1.4 s', 's.pdf'], ['doklady', '%PDF-1.4 t', 't.pdf']]);
      const soubory = (await sql`SELECT path FROM attachments WHERE work_report_id = ${sid}`).map(x => x.path);
      assert.equal(soubory.length, 2);
      for (const f of soubory) assert.ok(existsSync(path.join(MEDIA_DIR, f)), f);
      const adresa = await verejna(sql, `${CESTA}/${sid}`);
      assert.ok((await (await req.get(adresa)).text()).includes(`action="${adresa}/smazat"`), 'tlačítko Smazat míří na veřejné ID');

      const res = await req.post(`${CESTA}/${sid}/smazat`);
      assert.equal(res.headers.get('location'), `${CESTA}?druh=prace&smazano=1`);
      assert.equal(await radek(sid), undefined);
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE work_report_id = ${sid}`)[0].n, 0);
      assert.deepEqual(await vazby(sid), { kody: [], lokality: [] });
      for (const f of soubory) assert.ok(!existsSync(path.join(MEDIA_DIR, f)), `soubor ${f} je pryč`);
      assert.ok((await (await req.get(`${CESTA}?druh=prace&smazano=1`)).text()).includes('Objednávka byla smazána.'));
      assert.equal((await req.post(`${CESTA}/${sid}/smazat`)).status, 404, 'podruhé už není co mazat');
    });

    test('navázanou na fakturu ani vyfakturovanou smazat nejde, detail řekne proč', async () => {
      const sNavazanou = await nova({ status: 'k_fakturaci' });
      await sql`UPDATE hr_work_reports SET invoice_id = ${faktury[1]}, invoice_number = ${`VO-${r}-2`} WHERE id = ${sNavazanou}`;
      const vyfakturovana = await nova({ status: 'fakturovano' });
      for (const [sid, kod, text] of [[sNavazanou, 'faktura', 'navázaná na vydanou fakturu'], [vyfakturovana, 'fakturovano', 'patří do osobního účtu']]) {
        const adresa = await verejna(sql, `${CESTA}/${sid}`);
        const detail = await (await req.get(adresa)).text();
        assert.ok(!detail.includes(`${sid}/smazat"`) && !detail.includes(`${adresa}/smazat"`), `${kod}: bez tlačítka`);
        assert.ok(detail.includes(text), kod);
        const res = await req.post(`${CESTA}/${sid}/smazat`);
        assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${sid}?smazatError=${kod}`));
        assert.ok(await radek(sid), `${kod}: řádek zůstal`);
        assert.ok((await (await req.get(await verejna(sql, `${CESTA}/${sid}?smazatError=${kod}`))).text()).includes('Objednávka se nesmazala:'));
      }
    });

    test('soubor, na který ukazuje ještě účtenka, se nesmaže', async () => {
      const sid = await nova({}, [['doklady', '%PDF-1.4 sdil', 'sdil.pdf']]);
      const [a] = await sql`SELECT path FROM attachments WHERE work_report_id = ${sid}`;
      const [u] = await sql`INSERT INTO receipts (vendor, amount, vat_amount, total_amount, currency, receipt_date, category, status, payment_method, attachment_path)
        VALUES (${`Sdílený ${r}`}, 0, 0, 0, 'CZK', '2026-11-04', 'Ostatní', 'Nezaúčtována', 'Hotovost', ${a.path}) RETURNING id`;
      try {
        await req.post(`${CESTA}/${sid}/smazat`);
        assert.equal(await radek(sid), undefined);
        assert.ok(existsSync(path.join(MEDIA_DIR, a.path)), 'soubor účtenky zůstal');
      } finally {
        await sql`DELETE FROM receipts WHERE id = ${u.id}`;
        await deleteAttachment(a.path);
      }
    });

    test('běžný uživatel mazat nemůže', async () => {
      const sid = await nova();
      const p = await prihlas(sql, clen.id); sids.push(p.sid);
      assert.equal((await pozadavky(p.cookie).post(`${CESTA}/${sid}/smazat`)).status, 403);
      assert.ok(await radek(sid));
    });
  });
});
