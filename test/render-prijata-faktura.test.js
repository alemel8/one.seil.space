// Detail přijaté faktury (views/pages/invoices/received-detail.ejs) vykreslený
// bez serveru a databáze: formulář záznamu je naschvál prázdný a pole na kartách
// obou sloupců se k němu hlásí přes form= – mezi kartami leží formuláře příloh,
// párování a exportu, takže je obalit nejde (formulář ve formuláři). Serverová
// část (jen s DATABASE_URL) ověří GET v obou režimech a že POST uloží a vrátí
// na ?saved=1.
//
//   node --test test/render-prijata-faktura.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/render-prijata-faktura.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { vykresliStranku, zkontrolujDetail } from './pomocnici/render.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna } from './pomocnici/verejne.js';

// Stejné pole jako v src/routes/invoices.js – není exportované a routa tahá PDF, e-mail i Claude SDK.
const STATUSES_RECEIVED = ['Nezaplacena', 'Zaplacena', 'Po splatnosti', 'Storno'];
const FORMULAR = 'formFaktura';

// Řádek accounting_invoices, jak ho vrací postgres: DECIMAL jako řetězec, DATE jako Date.
const invoice = {
  id: 'inv_test_1', type: 'received', number: 'PF-2026-001', status: 'Nezaplacena',
  supplier: 'Papírnictví <b>Tužka</b>', supplier_ico: '12345678', supplier_dic: 'CZ12345678',
  supplier_address: 'Nádražní 1', supplier_city: 'Brno', supplier_zip: '602 00', supplier_country: 'Česká republika',
  amount: '1000.00', vat_amount: '210.00', total_amount: '1210.00', currency: 'CZK',
  issue_date: new Date('2026-02-02T00:00:00Z'), due_date: new Date('2026-02-16T00:00:00Z'), paid_date: null,
  notes: 'Kancelářské potřeby', account_debit: '518', account_credit: '321', vat_deductible: true,
  pohoda_predkontace: '', pohoda_cleneni_dph: '',
  attachment_path: null, attachment_mime: null, attachment_size: null, attachment_missing: false,
  bank_transaction_id: null, pohoda_exported_at: null,
  created_at: new Date('2026-02-03T10:00:00Z'), modified_at: new Date('2026-02-03T10:00:00Z'),
};

function vykresli(prepis = {}) {
  return vykresliStranku('invoices/received-detail', {
    pageTitle: `Přijatá ${invoice.number}`, currentPath: '/ucetnictvi/prijate-faktury',
    invoice, bankTx: null, STATUSES_RECEIVED, saved: false, rezimUprav: false, ...prepis,
  });
}

test('pletařka, která už odměnu má: otázka s číslem i bez něj, jinak nic', async () => {
  const odm = { public_id: '7f0c', cislo: '2027-0801', poptavka_cislo: 'POP-12' };
  const veta = async (odmenaDodavatele) => (await vykresli({ odmenaDodavatele })).match(/<div class="hlaska hlaska-varovani" data-odmena-dodavatele>(.*?)<\/div>/)?.[1];
  const odkaz = '<a href="/ucetnictvi/odmeny-pletarek/7f0c">Otevřít odměnu</a>';
  assert.equal(await veta(odm), `Tahle pletařka už má odměnu 2027-0801 za zakázku POP-12. Nejde o tutéž práci? ${odkaz}`);
  assert.equal(await veta({ ...odm, cislo: null }), `Tahle pletařka už má odměnu za zakázku POP-12. Nejde o tutéž práci? ${odkaz}`);
  assert.equal(await veta(null), undefined);
  assert.ok(!(await vykresli()).includes('odmeny-pletarek'));
});

// Sloupce z UPDATE v POST /ucetnictvi/prijate-faktury/:id/upravit (src/routes/invoices.js)
const SLOUPCE = ['number', 'supplier', 'supplier_ico', 'supplier_dic', 'supplier_address', 'supplier_city', 'supplier_zip', 'supplier_country',
  'amount', 'vat_amount', 'total_amount', 'currency', 'issue_date', 'due_date', 'notes', 'account_debit', 'account_credit', 'vat_deductible',
  'pohoda_predkontace', 'pohoda_cleneni_dph', 'project_id'];

test('tužka, formulář záznamu a všechny sloupce v obou režimech, bez vnořeného formuláře', async () => {
  const zobrazeni = await vykresli();
  zkontrolujDetail(zobrazeni, { formular: FORMULAR, sloupce: SLOUPCE, rezim: 'zobrazeni' });
  const upravy = await vykresli({ rezimUprav: true });
  zkontrolujDetail(upravy, { formular: FORMULAR, sloupce: SLOUPCE, rezim: 'upravy' });
});

test('formulář je prázdný hned za hlavičkou a každé pole se k němu hlásí přes form=', async () => {
  const html = await vykresli();
  assert.ok(html.includes(`<form method="post" action="/ucetnictvi/prijate-faktury/${invoice.id}/upravit" id="${FORMULAR}" class="upravitelne" autocomplete="off"></form>`), 'prázdný formulář záznamu');
  assert.ok(html.indexOf(`id="${FORMULAR}"`) < html.indexOf('<!-- Údaje faktury -->'), 'leží před kartami');
  for (const name of SLOUPCE) {
    assert.match(html, new RegExp(`<(?:input|select|textarea)\\b[^>]*name="${name}"[^>]*form="${FORMULAR}"`), `pole ${name} má form="${FORMULAR}"`);
  }
  assert.equal((html.match(new RegExp(`form="${FORMULAR}" class="btn btn-primary upravit-ulozit"`, 'g')) || []).length, 2, 'Uložit v hlavičce i v patičce míří přes form=');
  assert.ok(html.includes('class="upravit-paticka jen-upravy"'), 'patička Zrušit/Uložit pod kartami údajů');
  // CSS přepíná každé .pole podle data-rezim obalu, pomocná třída na mřížce není potřeba.
  assert.ok(!html.includes('<div class="upravitelne" style="display:grid'), 'mřížka karet nenese pomocnou třídu upravitelne');

  // Ostatní formuláře (příloha, POHODA XML, stav) zůstávají vlastní a mimo dosah tužky.
  assert.ok(html.includes(`action="/ucetnictvi/prijate-faktury/${invoice.id}/priloha"`), 'formulář přílohy zůstal');
  assert.ok(html.includes('action="/ucetnictvi/prijate-faktury/pohoda-xml"'), 'export do POHODY zůstal');
  assert.ok(html.includes('id="modalStatus"'), 'modal změny stavu zůstal');
  assert.ok(!html.includes('modalEdit'), 'modal úprav je pryč');
  assert.equal((html.match(/data-modal-open="modalStatus"/g) || []).length, 2, 'Stav v hlavičce i v Akcích otevírá modal');
  assert.ok(!html.includes("document.querySelectorAll('[data-modal-open]')"), 'duplicitní obsluhu modalů dělá app.js');
  assert.ok(html.includes('window.prilohaSubmit = async function'), 'nahrání přílohy zůstalo');
});

test('hodnoty jako escapovaný text, odkazy tužky a Zrušit, Upravit fakturu v Akcích otevírá úpravy', async () => {
  const html = await vykresli({ invoice: { ...invoice, attachment_path: 'inv_recv_test.pdf', attachment_mime: 'application/pdf', attachment_size: 2048 } });
  assert.ok(html.includes('Papírnictví &lt;b&gt;Tužka&lt;/b&gt;'), 'dodavatel se escapuje');
  assert.ok(!html.includes('<b>Tužka</b>'), 'surové HTML z hodnoty v stránce není');
  assert.match(html, /<div class="pole-hodnota">2\. 2\. 2026<\/div>/, 'datum přijetí nezávisle na časovém pásmu');
  assert.match(html, /<div class="pole-hodnota pole-varovani">16\. 2\. 2026 ⚠<\/div>/, 'splatnost po termínu s varováním a varovnou barvou');
  assert.match(html, /<div class="pole-hodnota">Uplatněn<\/div>/, 'odpočet DPH jako text');
  assert.match(html, /<div class="pole-hodnota">CZK<\/div>/, 'měna jako popisek vybrané možnosti');
  assert.ok(html.includes('href="?upravit=1" class="btn btn-outline btn-ikona upravit-otevrit"'), 'tužka bez JS otevře ?upravit=1');
  assert.ok(html.includes(`href="/ucetnictvi/prijate-faktury/${invoice.id}" class="btn btn-ghost upravit-zrusit"`), 'Zrušit vede na detail bez upravit');
  assert.match(html, /<a href="\?upravit=1" class="btn btn-outline jen-zobrazeni" data-upravit-otevrit[^>]*>✏️ Upravit fakturu<\/a>/, 'Upravit fakturu v Akcích je odkaz, který JS zachytí jako tužku');

  const hlavicka = html.slice(html.indexOf('<div class="page-header-akce">'), html.indexOf(`id="${FORMULAR}"`));
  assert.ok(hlavicka.includes('📄 Zobrazit přílohu') && hlavicka.includes('🔄 Stav'), 'dosavadní akce v hlavičce zůstaly');
  assert.ok(!hlavicka.includes('btn-sm'), 'akce v hlavičce mají plnou velikost jako tužka');
  assert.ok(!hlavicka.includes('✏️ Upravit</button>'), 'tlačítko modalu úprav je pryč');
});

test('rekapitulace zůstává v zobrazení, v úpravách ji nahradí vstupy částek; číslo faktury jen v úpravách', async () => {
  const html = await vykresli();
  const rekapitulace = html.slice(html.indexOf('<!-- Rekapitulace -->'), html.indexOf('<!-- Akce -->'));
  assert.ok(rekapitulace.includes('<div class="jen-zobrazeni">'), 'řádky rekapitulace jen v zobrazení');
  assert.match(rekapitulace, /K úhradě<\/span>\s*<span>1\s210,00 CZK<\/span>/, 'K úhradě s dosavadním formátem');
  assert.match(rekapitulace, /<div class="jen-upravy">\s*<div style="display:grid;gap:14px;">\s*<div class="form-group pole">/, 'vstupy částek v bloku jen-upravy bez inline display, aby ho CSS mohlo skrýt');
  assert.match(rekapitulace, /<input type="number" class="form-control" value="1000\.00" id="pole-amount" name="amount" form="formFaktura" max="9999999999\.99" step="0\.01">/, 'základ jako číselný vstup');
  assert.match(html, /<div class="form-group pole jen-upravy" style="grid-column:1\/-1">\s*<label class="form-label required" for="pole-number">Číslo faktury<\/label>/, 'číslo faktury je v zobrazení v nadpisu, pole jen v úpravách');
  assert.ok(html.includes('<h1>Přijatá faktura PF-2026-001</h1>'), 'nadpis s číslem zůstal');
});

test('bez nároku na odpočet: žlutý box jen v zobrazení; zaplaceno jen pro čtení; Uloženo se v úpravách skryje', async () => {
  const html = await vykresli({ invoice: { ...invoice, vat_deductible: false, paid_date: new Date('2026-02-20T00:00:00Z'), status: 'Zaplacena' }, saved: true });
  assert.match(html, /<div class="jen-zobrazeni" style="background:#fef3c7[^"]*">\s*<strong>Bez nároku na odpočet DPH\.<\/strong>/, 'žlutý box má jen-zobrazeni');
  assert.match(html, /<div class="pole-hodnota">Bez nároku<\/div>/, 'odpočet jako text');
  assert.match(html, /<input type="checkbox" value="on" id="pole-vat_deductible" name="vat_deductible" form="formFaktura">/, 'checkbox nezaškrtnutý, hodnota on jako v routě');
  assert.match(html, /<div class="form-group pole pole-stale">\s*<span class="form-label">Zaplaceno<\/span>\s*<div class="pole-hodnota pole-uspech">20\. 2\. 2026<\/div>/, 'zaplaceno zůstává vidět i v úpravách, není to pole formuláře');
  assert.ok(!/name="paid_date"/.test(html), 'paid_date formulář neposílá');
  assert.match(html, /<div data-hlaska class="jen-zobrazeni" style="background:#dcfce7[^"]*">✓ Uloženo<\/div>/, 'banner Uloženo jen pro zobrazení');
  assert.ok(!html.includes('⚠'), 'zaplacená faktura není po splatnosti');

  const bez = await vykresli({ invoice: { ...invoice, notes: '', account_debit: '', account_credit: '', supplier_dic: '' } });
  assert.ok(bez.includes('Účtování (předkontace)') && bez.includes('Poznámka / předmět plnění'), 'karty se vykreslí i prázdné, jinak nejde hodnotu poprvé vyplnit');
  assert.ok((bez.match(/<span class="pole-prazdne">–/g) || []).length >= 4, 'prázdná pole ukážou pomlčku');
});

test('předkontace z POHODY: vlastní zkratka, jinak vzor z předchozí faktury dodavatele', async () => {
  const vzorPohody = { predkontace: '11Fp', cleneni: 'bez', cislo: 'PF26-0121' };
  let html = await vykresli({ vzorPohody });
  assert.match(html, /<div class="pole-hodnota pole-mono">11Fp \(jako PF26-0121\)<\/div>/, 'předkontace ze vzoru i s dokladem, odkud je');
  assert.match(html, /<div class="pole-hodnota pole-mono">bez \(jako PF26-0121\)<\/div>/, 'členění ze vzoru');
  assert.match(html, /name="pohoda_predkontace" form="formFaktura" placeholder="11Fp" maxlength="20"/, 'vstup zůstane prázdný, vzor jen jako placeholder');

  html = await vykresli({ invoice: { ...invoice, pohoda_predkontace: '13Fp', pohoda_cleneni_dph: 'PD' }, vzorPohody: null });
  assert.match(html, /<div class="pole-hodnota pole-mono">13Fp<\/div>/);
  assert.match(html, /<input type="text" class="form-control" value="PD" id="pole-pohoda_cleneni_dph"/);

  html = await vykresli({ invoice: { ...invoice, vat_deductible: false }, vzorPohody });
  assert.ok(!html.includes('bez (jako'), 'reprezentace jde jako nezahrnovat do DPH, členění ze vzoru neukazuje');

  html = await vykresli();
  assert.ok(html.includes('placeholder="např. 11Fp"'), 'bez vzoru jen příklad');
});

test('Google Disk: karta přílohy řekne, jestli tam faktura je, nebo na co čeká', async () => {
  const veta = async (naDisk, prepis = {}) => (await vykresli({ naDisk, invoice: { ...invoice, ...prepis } })).match(/☁[^<]*/)?.[0].trim() ?? null;
  assert.equal(await veta(null), null, 'na Disk nepatří');
  assert.equal(await veta('nahrano', { gdrive_file_id: 'soubor' }), '☁ Na Google Disku');
  assert.equal(await veta('ceka'), '☁ Čeká na nahrání na Google Disk');
  assert.equal(await veta('po-zaplaceni'), '☁ Na Google Disk se nahraje po zaplacení', 'vyúčtování odměny pletařky');
  assert.equal(await veta('chyba', { gdrive_nahravani_chyba: 'plný Disk' }), '☁ Na Google Disk se nenahrála: plný Disk');
});

// ── Proti běžícímu serveru a lokální databázi ──────────────────
// Detail má v adrese veřejné ID (src/verejne-adresy.js): GET se starým id jen
// přesměruje a přesměrování po uložení míří na veřejnou adresu, proto verejna().

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const id = `test-pf-${r}`;
  let sql, req, sid, userId;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`pf-${r}@example.invalid`}, 'x', 'Test', 'Správce', TRUE) RETURNING id`;
    userId = u.id;
    const prihlaseni = await prihlas(sql, userId);
    sid = prihlaseni.sid;
    req = pozadavky(prihlaseni.cookie);
    // accounting_invoices: jen id a type jsou bez výchozí hodnoty (migrations/001, 013).
    await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier, supplier_ico, amount, vat_amount, total_amount, currency, issue_date, due_date, status)
      VALUES (${id}, 'received', ${`PF-${r}`}, ${`Dodavatel ${r}`}, '12345678', 1000, 210, 1210, 'CZK', '2026-02-02', '2026-02-16', 'Nezaplacena')`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_invoices WHERE id = ${id}`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  test('GET detail: zobrazení, ?upravit=1 otevře úpravy i bez JavaScriptu', async () => {
    const res = await req.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${id}`));
    assert.equal(res.status, 200);
    let html = await res.text();
    assert.ok(html.includes('data-rezim="zobrazeni"'), 'výchozí je zobrazení');
    assert.ok(html.includes(`id="${FORMULAR}" class="upravitelne" autocomplete="off"></form>`), 'prázdný formulář záznamu');
    assert.ok(html.includes('href="?upravit=1" class="btn btn-outline btn-ikona upravit-otevrit"'), 'tužka vede bez JS na ?upravit=1');
    assert.ok(html.includes(`form="${FORMULAR}" class="btn btn-primary upravit-ulozit"`), 'Uložit míří na formulář záznamu');
    assert.ok(html.includes(`<div class="pole-hodnota">Dodavatel ${r}</div>`), 'dodavatel jako text pole');
    assert.ok(!/<form\b[^>]*>(?:(?!<\/form>)[\s\S])*<form\b/.test(html), 'žádný vnořený formulář ani s layoutem');

    html = await (await req.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?upravit=1`))).text();
    assert.ok(html.includes('data-rezim="upravy"'), '?upravit=1 otevře úpravy');
    assert.ok(!html.includes('data-rezim="zobrazeni"'));
  });

  test('POST upravit uloží dodavatele a vrátí na ?saved=1 bez upravit', async () => {
    const telo = {
      number: `PF-${r}`, supplier: `Nový dodavatel ${r}`, supplier_ico: '87654321', supplier_dic: 'CZ87654321',
      supplier_address: 'Nádražní 1', supplier_city: 'Brno', supplier_zip: '602 00', supplier_country: 'Česká republika',
      amount: '1000', vat_amount: '210', total_amount: '1210', currency: 'CZK', issue_date: '2026-02-02', due_date: '2026-02-16',
      notes: 'Kancelářské potřeby', account_debit: '518', account_credit: '321', vat_deductible: 'on',
      pohoda_predkontace: ' 11Fp ', pohoda_cleneni_dph: 'bez',
    };
    const res = await req.post(`/ucetnictvi/prijate-faktury/${id}/upravit`, telo);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?saved=1`), 'úspěch vrací do zobrazení bez upravit');
    const [po] = await sql`SELECT supplier, supplier_ico, notes, account_debit, vat_deductible, pohoda_predkontace, pohoda_cleneni_dph FROM accounting_invoices WHERE id = ${id}`;
    assert.equal(po.supplier, `Nový dodavatel ${r}`);
    assert.deepEqual([po.supplier_ico, po.notes, po.account_debit, po.vat_deductible], ['87654321', 'Kancelářské potřeby', '518', true]);
    assert.deepEqual([po.pohoda_predkontace, po.pohoda_cleneni_dph], ['11Fp', 'bez'], 'zkratky z POHODY se uloží oříznuté');

    // Formulář bez polí zkratek (starší stránka v prohlížeči) je nesmaže.
    const { pohoda_predkontace, pohoda_cleneni_dph, ...bezZkratek } = telo;
    await req.post(`/ucetnictvi/prijate-faktury/${id}/upravit`, bezZkratek);
    const [stale] = await sql`SELECT pohoda_predkontace, pohoda_cleneni_dph FROM accounting_invoices WHERE id = ${id}`;
    assert.deepEqual([stale.pohoda_predkontace, stale.pohoda_cleneni_dph], ['11Fp', 'bez']);

    const html = await (await req.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?saved=1`))).text();
    assert.ok(html.includes('data-rezim="zobrazeni"'), 'po uložení je zpět zobrazení');
    assert.match(html, /<div data-hlaska class="jen-zobrazeni" style="background:#dcfce7[^"]*">✓ Uloženo<\/div>/, 'hláška Uloženo nad zobrazením');
    assert.ok(html.includes(`<div class="pole-hodnota">Nový dodavatel ${r}</div>`), 'nový dodavatel jako text pole');
  });

  test('duplicitní číslo a neplatné datum: návrat do otevřeného formuláře s hláškou, řádek beze změny', async () => {
    const druha = `tpf2${r}`;
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, amount, vat_amount, total_amount, currency, issue_date, status)
      VALUES (${druha}, 'received', ${`PF2-${r}`}, 'Stejny dodavatel', 1, 0, 1, 'CZK', '2026-02-02', 'Nezaplacena')`;
    try {
      const [pred] = await sql`SELECT number, notes, issue_date::text AS d FROM accounting_invoices WHERE id = ${id}`;
      let res = await req.post(`/ucetnictvi/prijate-faktury/${id}/upravit`, { number: `PF2-${r}`, supplier: ' STEJNY dodavatel ', issue_date: '2026-02-02', notes: 'jiné' });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?error=duplicita&upravit=1`));
      for (const zmena of [{ issue_date: '' }, { issue_date: '20266-02-02' }, { issue_date: '2026-02-02', due_date: '2026-02-30' }]) {
        res = await req.post(`/ucetnictvi/prijate-faktury/${id}/upravit`, { number: `PF-${r}`, supplier: 'X', notes: 'jiné', ...zmena });
        assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?error=datum&upravit=1`), JSON.stringify(zmena));
      }
      const [po] = await sql`SELECT number, notes, issue_date::text AS d FROM accounting_invoices WHERE id = ${id}`;
      assert.deepEqual(po, pred);
      const html = await (await req.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?error=duplicita&upravit=1`))).text();
      assert.ok(html.includes('data-rezim="upravy"') && html.includes('s tímto číslem už v systému je'));
      assert.ok(!(await (await req.get(await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?error=vymysleno`))).text()).includes('<div data-hlaska style="background:var(--danger-bg)'), 'neznámý kód hlášku neukáže');
    } finally {
      await sql`DELETE FROM accounting_invoices WHERE id = ${druha}`;
    }
  });

  test('dvojice vzniklá dřív neblokuje uložení, změna na obsazený klíč ano', async () => {
    const druha = `tpf4${r}`;
    const cislo = `PF4-${r}`;
    await sql`UPDATE accounting_invoices SET number = ${cislo}, supplier = 'Dvojice s.r.o.', supplier_ico = '55555555' WHERE id = ${id}`;
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, supplier_ico, amount, vat_amount, total_amount, currency, issue_date, status)
      VALUES (${druha}, 'received', ${cislo}, 'Dvojice s.r.o.', NULL, 1, 0, 1, 'CZK', '2026-02-02', 'Nezaplacena')`;
    try {
      const uloz = (radek, telo) => req.post(`/ucetnictvi/prijate-faktury/${radek}/upravit`, { number: cislo, supplier: 'Dvojice s.r.o.', issue_date: '2026-02-02', ...telo });
      let res = await uloz(id, { supplier_ico: '55555555', notes: 'jen poznámka' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?saved=1`), 'řádek s IČO');
      res = await uloz(druha, { notes: 'jen poznámka' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${druha}?saved=1`), 'řádek bez IČO');
      res = await uloz(druha, { supplier: ' DVOJICE s.r.o. ' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${druha}?error=duplicita&upravit=1`), 'změna klíče se hlídá');
      res = await uloz(druha, { supplier_ico: 'cz 55555555' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${druha}?error=duplicita&upravit=1`), 'předpona CZ je totéž IČO');
    } finally {
      await sql`UPDATE accounting_invoices SET number = ${`PF-${r}`} WHERE id = ${id}`;
      await sql`DELETE FROM accounting_invoices WHERE id = ${druha}`;
    }
  });

  test('stejné číslo od jiného dodavatele uložit jde, zpět na stejného ne', async () => {
    const druha = `tpf3${r}`;
    const cislo = `PF3-${r}`;
    await sql`INSERT INTO accounting_invoices (id, type, number, supplier, supplier_ico, amount, vat_amount, total_amount, currency, issue_date, status)
      VALUES (${druha}, 'received', ${cislo}, 'Prvni s.r.o.', '11111111', 1, 0, 1, 'CZK', '2026-02-02', 'Nezaplacena')`;
    try {
      const uloz = (telo) => req.post(`/ucetnictvi/prijate-faktury/${id}/upravit`, { number: cislo, issue_date: '2026-02-02', ...telo });
      let res = await uloz({ supplier: 'Druhy s.r.o.', supplier_ico: '22222222' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?saved=1`), 'různá IČO');
      res = await uloz({ supplier: 'Prvni s.r.o.', supplier_ico: '22222222' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?saved=1`), 'stejný název, různá IČO: různí dodavatelé');
      res = await uloz({ supplier: 'Kdokoli', supplier_ico: ' 111 111 11 ' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?error=duplicita&upravit=1`), 'stejné IČO');
      res = await uloz({ supplier: 'prvni S.R.O.', supplier_ico: '' });
      assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/prijate-faktury/${id}?error=duplicita&upravit=1`), 'stejný název, jedna kopie bez IČO');
    } finally {
      await sql`UPDATE accounting_invoices SET number = ${`PF-${r}`} WHERE id = ${id}`;
      await sql`DELETE FROM accounting_invoices WHERE id = ${druha}`;
    }
  });
});
