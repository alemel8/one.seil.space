// Detail projektu (views/pages/projects/detail.ejs) a podprojektu
// (views/pages/projects/item-detail.ejs) v režimu úprav „tužka → Uložit“.
// První část vykresluje šablony bez serveru a databáze: tužka jen na záložce
// s formulářem záznamu, žádný vnořený formulář a každý sloupec, který POST
// routy v src/routes/projects.js přepisují, má ve formuláři pole. Druhá část
// jede proti běžícímu serveru a lokální databázi (bez DATABASE_URL se přeskočí).
// Server vrací detaily s veřejným ID v adrese (src/verejne-adresy.js), šablona
// vykreslená tady bez serveru má v odkazech dál id záznamu.
//
//   node --test test/render-projekt.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/render-projekt.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { ZDROJE_FAKTURACNIHO_EMAILU } from '../src/fakturacni-email.js';
import { vykresliStranku, zkontrolujDetail, hodnotyFormulare, uzivatel } from './pomocnici/render.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { PROJECT_TYPES, PROJECT_STATUSES, ITEM_STATUSES, MENY, ZALOZKY_PROJEKTU } from '../src/routes/projects.js';
import { FREKVENCE, popisFrekvence, adresaFirmy } from '../src/recurring.js';
import { DRUHY_INTERAKCI, popisDruhu } from '../src/interakce.js';
import { TASK_STAVY, hodinyMinuty } from '../src/prace.js';
import { procenta, souhrnAplikaci } from '../src/aplikace.js';
import { STAVY_SMLUV, TYPY_SMLUV } from '../src/smlouvy.js';
import { POPIS_STAVU, TON_STAVU } from '../src/nasazeni.js';
import { verejna } from './pomocnici/verejne.js';

// Sloupce z UPDATE v src/routes/projects.js (+ hidden tab, podle kterého POST přesměruje).
// Fakturace má vlastní formulář na své záložce (POST /projekty/:id/fakturace).
const SLOUPCE_PROJEKTU = ['name', 'status', 'primary_contact_id', 'start_date', 'brand_primary_color', 'brand_secondary_color',
  'brand_fonts', 'brand_assets_url', 'brand_notes', 'notes', 'owner_id', 'tab'];
const SLOUPCE_FAKTURACE = ['billing_payment_terms_days', 'billing_currency', 'billing_hourly_rate', 'billing_email', 'billing_notes'];
const SLOUPCE_PODPROJEKTU = ['name', 'status', 'description', 'hosting_provider', 'production_url', 'staging_url', 'repo_url',
  'tech_stack', 'vps_container', 'shop_id', 'healthcheck_id', 'go_live_date', 'notes'];

const DATUM = new Date('2026-01-10T00:00:00Z');
const project = {
  id: 'proj1', company_id: 'firma1', company_name: 'Vlněnka <b>s.r.o.</b>', name: 'Web <Vlněnka>', status: 'Aktivní',
  primary_contact_id: 'kont1', start_date: DATUM,
  brand_primary_color: '#14E6E6', brand_secondary_color: 'tmavě modrá', brand_fonts: '', brand_assets_url: 'https://drive.example.invalid/brand', brand_notes: '',
  billing_payment_terms_days: 14, billing_currency: 'CZK', billing_hourly_rate: '1500.00', billing_notes: '',
  notes: 'Poznámka <b>tučně</b>', created_at: DATUM, modified_at: DATUM,
};
const contacts = [{ id: 'kont1', first_name: 'Jana', last_name: 'Nováková' }, { id: 'kont2', first_name: 'Petr', last_name: '' }];
const healthchecks = [{ id: 3, name: 'Web Vlněnka' }];
const shops = [{ id: 7, name: 'Dílna' }];
const item = {
  id: 'item1', project_id: 'proj1', project_name: project.name, company_id: 'firma1', company_name: project.company_name,
  type: 'web', name: 'Prezentace <b>webu</b>', status: 'Aktivní', description: '', hosting_provider: 'Coolify – VPS #1',
  production_url: 'https://dilnavlnenka.cz', staging_url: '', repo_url: '', tech_stack: '', vps_container: '', shop_id: 7, healthcheck_id: null,
  go_live_date: DATUM, notes: '', created_at: DATUM, modified_at: DATUM,
};

function vykresliProjekt(tab, prepis = {}) {
  const kontakt = contacts.find(c => c.id === (prepis.project ?? project).primary_contact_id) ?? null;
  return vykresliStranku('projects/detail', {
    fakturacni: { email: 'jana@vlnenka.example', zdroj: 'kontakt' }, fakturacniBezProjektu: { email: 'jana@vlnenka.example', zdroj: 'kontakt' },
    ZDROJE_FAKTURACNIHO_EMAILU,
    pageTitle: project.name, currentPath: '/projekty', project, firma: { id: 'firma1', name: 'Vlněnka s.r.o.' }, kontakt, contacts,
    items: [], healthchecks, shops, aplikace: [], stavPodprojektu: new Map(), souhrn: souhrnAplikaci([]), vps: { stale: true, error: 'x' }, kontejnery: [],
    finance: { celkem: {}, letos: {}, neuhrazeno: {}, poSplatnosti: 0 }, sablony: [], mesicne: {}, rady: [], faktury: [], fakturyFirmy: [], fakturyFirmyCelkem: 0,
    strany: null, hodiny: { sekund: 0, fakturovatelnych: 0, mesic: 0 }, ukoly: [], mesice: [], lide: [], uzivatele: [{ id: 1, first_name: 'Test', last_name: 'Správce' }], osa: [], krok: null, smlouvy: [],
    tym: [{ id: 1, public_id: '0123456789ab', first_name: 'Test', last_name: 'Správce', is_active: true }], kontaktTym: null,
    smlouvyFirmy: [], uptime7d: null, domeny: [], nasazeni: new Map(), naklady: [], prijateKPrirazeni: [],
    ziskovost: { platce: true, trzby: { czk: 0, pocet: 0, bezKurzu: 0 }, faktury: { czk: 0, pocet: 0, bezKurzu: 0 }, prace: { czk: 0, sekund: 0, sekundBezSazby: 0 }, naklady: 0, zisk: 0, marze: null },
    ziskovostCelkem: { platce: true, trzby: { czk: 0, pocet: 0, bezKurzu: 0 }, faktury: { czk: 0, pocet: 0, bezKurzu: 0 }, prace: { czk: 0, sekund: 0, sekundBezSazby: 0 }, naklady: 0, zisk: 0, marze: null },
    odpovedny: null, dnes: '2026-11-30', STAVY_SMLUV, TYPY_SMLUV, POPIS_STAVU, TON_STAVU, wedos: false, coolifyApi: false,
    PROJECT_TYPES, PROJECT_STATUSES, ITEM_STATUSES, MENY, FREKVENCE, TASK_STAVY, DRUHY_INTERAKCI,
    popisFrekvence, popisDruhu, hodinyMinuty, procenta, adresaFirmy,
    zalozky: ZALOZKY_PROJEKTU.map(([klic, popisek]) => ({ klic, popisek })), pocty: { faktur: 0, sablon: 0, ukolu: 0, interakci: 0 },
    tab, chyba: null, saved: false, rezimUprav: false, isAdmin: true, ...prepis,
  });
}
function vykresliPodprojekt(prepis = {}) {
  return vykresliStranku('projects/item-detail', {
    pageTitle: item.name, currentPath: '/projekty', item, health: null, shop: null, healthchecks, shops,
    kontejner: null, ssl: null, vps: { stale: true }, stav: { ton: 'neutral', text: 'Bez monitoringu', problemy: [] }, procenta, kontejnery: [],
    nasazeni: [], POPIS_STAVU, TON_STAVU, coolifyApi: false, ukoly: [], uzivatele: [], TASK_STAVY, hodinyMinuty,
    PROJECT_TYPES, ITEM_STATUSES, chyba: null, saved: false, rezimUprav: false, isAdmin: true, ...prepis,
  });
}

test('projekt, záložka prehled: tužka, formulář a všechny sloupce v obou režimech', async () => {
  const zobrazeni = await vykresliProjekt('prehled');
  zkontrolujDetail(zobrazeni, { formular: 'formProjekt', sloupce: SLOUPCE_PROJEKTU, rezim: 'zobrazeni' });
  const upravy = await vykresliProjekt('prehled', { rezimUprav: true });
  zkontrolujDetail(upravy, { formular: 'formProjekt', sloupce: SLOUPCE_PROJEKTU, rezim: 'upravy' });
});

test('projekt, záložka fakturace: vlastní formulář s fakturačními sloupci v obou režimech', async () => {
  zkontrolujDetail(await vykresliProjekt('fakturace'), { formular: 'formFakturace', sloupce: SLOUPCE_FAKTURACE, rezim: 'zobrazeni' });
  const upravy = await vykresliProjekt('fakturace', { rezimUprav: true });
  zkontrolujDetail(upravy, { formular: 'formFakturace', sloupce: SLOUPCE_FAKTURACE, rezim: 'upravy' });
  assert.match(upravy, /<div class="pole-hodnota">14 dní<\/div>/, 'splatnost s jednotkou');
  assert.match(upravy, /<div class="pole-hodnota">1 500 CZK\/h<\/div>/, 'sazba česky s měnou');
  assert.ok(upravy.includes('href="?tab=fakturace&amp;upravit=1"'), 'tužka bez JS otevře úpravy na Fakturaci');
  assert.match(upravy, /<input type="email"[^>]*name="billing_email"[^>]*multiple/, 'fakturační e-mail přijme víc adres oddělených čárkou');
});

test('projekt, záložka podprojekty: bez tužky a ?upravit=1 úpravy neotevře', async () => {
  const zobrazeni = await vykresliProjekt('podprojekty');
  zkontrolujDetail(zobrazeni, { formular: null, rezim: 'zobrazeni' });
  const upravy = await vykresliProjekt('podprojekty', { rezimUprav: true });
  zkontrolujDetail(upravy, { formular: null, rezim: 'zobrazeni' });
  assert.ok(upravy.includes('id="modalAddItem"'), 'modal pro přidání podprojektu zůstává');
});

test('projekt: neznámá záložka nemá tužku a kontakt mimo firmu se neukáže jako surové id', async () => {
  zkontrolujDetail(await vykresliProjekt('constructor', { rezimUprav: true }), { formular: null, rezim: 'zobrazeni' });

  const html = await vykresliProjekt('prehled', { project: { ...project, primary_contact_id: 'cizi-kontakt' } });
  assert.match(html, /<label class="form-label" for="pole-primary_contact_id">Kontaktní osoba<\/label>\s*<div class="pole-hodnota"><span class="pole-prazdne">/, 'v zobrazení pomlčka, ne id');
  assert.match(html, /<option value="cizi-kontakt" selected>/, 'v úpravách zůstane vybraný, uložení ho nesmaže');
});

test('projekt: kontaktní osoba z týmu SEIL ve výběru, v zobrazení i v kartě', async () => {
  const clen = { id: 5, public_id: 'a1b2c3d4e5f6', first_name: 'Eva', last_name: 'Týmová', email: 'eva@example.invalid',
    phone: '+420 777 000 111', position: 'Projektová <b>manažerka</b>', is_active: true };
  const byvaly = { id: 6, public_id: 'f6e5d4c3b2a1', first_name: 'Bývalý', last_name: 'Kolega', is_active: false };
  const p = { ...project, primary_contact_id: null, primary_contact_user_id: 5 };
  const html = await vykresliProjekt('prehled', { project: p, tym: [clen, byvaly], kontaktTym: clen, rezimUprav: true });

  assert.match(html, /<optgroup label="Kontakty klienta">\s*<option value="kont1">Jana Nováková<\/option>/, 'kontakty firmy ve vlastní skupině');
  assert.match(html, /<optgroup label="Tým SEIL">\s*<option value="tym:5" selected>Eva Týmová<\/option>\s*<option value="tym:6">Bývalý Kolega \(neaktivní\)<\/option>/,
    'tým ve druhé skupině, vybraný člen předvybraný');
  assert.equal(hodnotyFormulare(html, 'formProjekt').primary_contact_id, 'tym:5', 'uložení beze změny člena týmu neztratí');
  assert.match(html, /<div class="pole-hodnota">Eva Týmová \(tým SEIL\)<\/div>/, 'v zobrazení jméno s označením týmu');
  assert.ok(html.includes('<a href="/lide/tym/a1b2c3d4e5f6" style="font-weight:600;color:inherit;">Eva Týmová</a>'), 'karta odkazuje na Tým');
  assert.ok(html.includes('Tým SEIL · Projektová &lt;b&gt;manažerka&lt;/b&gt;'), 'pozice escapovaná');
  assert.ok(html.includes('href="mailto:eva@example.invalid"') && html.includes('href="tel:+420777000111"'), 'e-mail a telefon jako odkazy');
  assert.ok(!html.includes('Nevybraná. Vyberte ji tužkou nahoře.'));

  const bezPrava = await vykresliProjekt('prehled', { project: p, tym: [clen], kontaktTym: clen,
    user: uzivatel({ can: (k) => k !== 'lide.tym' }) });
  assert.ok(!bezPrava.includes('href="/lide/tym/') && bezPrava.includes('<span style="font-weight:600;">Eva Týmová</span>'),
    'bez přístupu k Týmu jméno bez odkazu');

  const bezKontaktu = await vykresliProjekt('prehled', { contacts: [], project: { ...project, primary_contact_id: null } });
  assert.ok(!bezKontaktu.includes('<optgroup label="Kontakty klienta">'), 'prázdná skupina se nevykreslí');
});

test('projekt: hodnoty jako text, vzorek barvy jen u platného hexu, modal úprav je pryč', async () => {
  const html = await vykresliProjekt('prehled', { saved: true });
  assert.ok(html.includes('Web &lt;Vlněnka&gt;'), 'název se escapuje');
  assert.ok(html.includes('Poznámka &lt;b&gt;tučně&lt;/b&gt;'), 'poznámka se escapuje');
  assert.match(html, /<div class="pole-hodnota">Jana Nováková<\/div>/, 'kontaktní osoba jako jméno, ne id');
  assert.ok(!html.includes('name="billing_hourly_rate"'), 'fakturace je na své záložce');
  assert.ok(html.includes('10. 1. 2026'), 'datum zahájení česky nezávisle na časovém pásmu');
  assert.match(html, /<span class="barva-vzorek" style="background:#14E6E6;"><\/span><code>#14E6E6<\/code>/, 'platný hex má vzorek');
  assert.ok(!html.includes('background:tmavě'), 'neplatná barva do style nejde');
  assert.ok(html.includes('>tmavě modrá<'), 'ale je vidět jako text');
  assert.match(html, /<a href="https:\/\/drive\.example\.invalid\/brand" target="_blank" rel="noopener noreferrer">/, 'brand manuál jako odkaz');
  assert.match(html, /<div class="form-group pole jen-upravy">\s*<label class="form-label required" for="pole-name">/, 'název je v kartě jen při úpravách (v zobrazení je v hlavičce)');
  assert.match(html, /<input type="hidden" name="tab" value="prehled">/, 'hidden tab zůstává – POST podle něj přesměruje');
  assert.ok(html.includes('href="?tab=prehled&amp;upravit=1"'), 'tužka bez JS otevře úpravy na téže záložce');
  assert.ok(html.includes('href="?tab=prehled" class="btn btn-ghost upravit-zrusit"'), 'Zrušit vede zpět bez upravit');
  assert.match(html, /class="jen-zobrazeni"[^>]*>✓ Uloženo</, 'banner Uloženo je jen pro režim zobrazení');
  assert.ok(!html.includes('modalEditProject') && !html.includes('✏️ Upravit'), 'modal úprav i tlačítko, které ho otevíralo, jsou pryč');
  assert.ok(!html.includes('tlačítkem Upravit'), 'věta o tlačítku Upravit je pryč');
  assert.ok(html.includes('<strong>Poznámky</strong>') && html.includes('<strong>Brand identita</strong>'), 'karty se vykreslují vždy');
});

test('podprojekt: tužka, formulář a všechny sloupce v obou režimech', async () => {
  const zobrazeni = await vykresliPodprojekt();
  zkontrolujDetail(zobrazeni, { formular: 'formPodprojekt', sloupce: SLOUPCE_PODPROJEKTU, rezim: 'zobrazeni' });
  const upravy = await vykresliPodprojekt({ rezimUprav: true });
  zkontrolujDetail(upravy, { formular: 'formPodprojekt', sloupce: SLOUPCE_PODPROJEKTU, rezim: 'upravy' });
});

test('podprojekt: odkazy, prázdné karty, napojení jen v úpravách, modal úprav je pryč', async () => {
  const html = await vykresliPodprojekt();
  assert.ok(html.includes('Prezentace &lt;b&gt;webu&lt;/b&gt;'), 'název se escapuje');
  assert.match(html, /<a href="https:\/\/dilnavlnenka\.cz" target="_blank" rel="noopener noreferrer">https:\/\/dilnavlnenka\.cz<\/a>/, 'produkční URL jako odkaz');
  assert.ok(html.includes('<strong>Popis</strong>') && html.includes('<strong>Poznámky</strong>'), 'karty Popis a Poznámky i bez hodnoty');
  assert.match(html, /<div class="form-group pole jen-upravy">\s*<label class="form-label" for="pole-shop_id">/, 'napojený eshop je v kartě jen při úpravách (v zobrazení ho ukazuje karta vpravo)');
  assert.match(html, /<select class="form-select" id="pole-shop_id" name="shop_id">\s*<option value="">– žádný –<\/option>\s*<option value="7" selected>Dílna<\/option>/, 'eshop je ve výběru předvybraný');
  assert.match(html, /<select class="form-select" id="pole-healthcheck_id" name="healthcheck_id">\s*<option value="" selected>– žádný –<\/option>/, 'bez healthchecku je vybraná prázdná volba');
  assert.ok(html.includes('Přidejte ho tužkou nahoře.'), 'text o healthchecku neodkazuje na tlačítko Upravit');
  assert.ok(html.includes('href="?upravit=1" class="btn btn-outline btn-ikona upravit-otevrit"'), 'tužka bez JS');
  assert.ok(html.includes(`href="/projekty/podprojekty/${item.id}" class="btn btn-ghost upravit-zrusit"`), 'Zrušit vede na kanonickou cestu stránky');
  assert.ok(!html.includes('modalEditItem') && !html.includes('✏️ Upravit'), 'modal úprav i tlačítko, které ho otevíralo, jsou pryč');
});

// ── Proti serveru a lokální databázi ─────────────────────────────

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ids = { firma: `tprojf${r}`, projekt: `tprojp${r}`, item: `tproji${r}` };
  // Adresy detailů s veřejným ID (src/verejne-adresy.js) a se starým id.
  const adr = {};
  const stara = { projekt: `/projekty/${ids.projekt}`, item: `/projekty/podprojekty/${ids.item}` };
  let sql, http, sid, userId;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`projekt-${r}@example.invalid`}, 'x', 'Test', 'Správce', TRUE) RETURNING id`;
    userId = u.id;
    const session = await prihlas(sql, userId);
    sid = session.sid;
    http = pozadavky(session.cookie);
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${ids.firma}, ${`Firma ${r}`}, 'Zákazník')`;
    await sql`INSERT INTO projects (id, company_id, name, status, start_date) VALUES (${ids.projekt}, ${ids.firma}, ${`Projekt ${r}`}, 'Aktivní', '2026-01-10')`;
    await sql`INSERT INTO project_items (id, project_id, type, name, status, production_url)
              VALUES (${ids.item}, ${ids.projekt}, 'web', ${`Web ${r}`}, 'Aktivní', 'https://web.example.invalid')`;
    adr.projekt = await verejna(sql, stara.projekt);
    adr.item = await verejna(sql, stara.item);
    assert.match(adr.projekt, /^\/projekty\/[0-9a-f]{32}$/);
    assert.match(adr.item, /^\/projekty\/podprojekty\/[0-9a-f]{32}$/);
  });

  after(async () => {
    if (!sql) return;
    // Pořadí podle cizích klíčů: podprojekt → projekt → firma.
    await sql`DELETE FROM project_items WHERE id = ${ids.item}`;
    await sql`DELETE FROM projects WHERE id = ${ids.projekt}`;
    await sql`DELETE FROM crm_companies WHERE id = ${ids.firma}`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  test('detail projektu: zobrazení, ?upravit=1 otevře úpravy, záložka podprojekty bez tužky', async () => {
    // Stará adresa (e-maily, záložky) přesměruje na veřejnou i s dotazem.
    for (const q of ['', '?tab=podprojekty&upravit=1']) {
      const presmerovani = await http.get(`${stara.projekt}${q}`);
      assert.equal(presmerovani.status, 302, q);
      assert.equal(presmerovani.headers.get('location'), `${adr.projekt}${q}`, q);
    }

    const res = await http.get(adr.projekt);
    assert.equal(res.status, 200);
    let html = await res.text();
    assert.ok(html.includes('data-rezim="zobrazeni"'), 'výchozí je zobrazení');
    assert.ok(html.includes('href="?tab=prehled&amp;upravit=1" class="btn btn-outline btn-ikona upravit-otevrit"'), 'tužka vede bez JS na ?upravit=1');
    assert.ok(html.includes(`action="${adr.projekt}" id="formProjekt" class="upravitelne"`), 'formulář záznamu je označený a míří na veřejnou adresu');
    assert.ok(html.includes(`Projekt ${r}`), 'projekt z fixture');

    html = await (await http.get(`${adr.projekt}?tab=prehled&upravit=1`)).text();
    assert.ok(html.includes('data-rezim="upravy"'), '?upravit=1 otevře úpravy i bez JavaScriptu');

    html = await (await http.get(`${adr.projekt}?tab=podprojekty&upravit=1`)).text();
    assert.ok(html.includes('data-rezim="zobrazeni"') && !html.includes('upravit-otevrit') && !html.includes('upravit-ulozit'), 'bez formuláře záznamu není tužka ani úpravy');
  });

  test('detail podprojektu: oba režimy', async () => {
    const presmerovani = await http.get(`${stara.item}?upravit=1`);
    assert.equal(presmerovani.status, 302, 'stará adresa přesměruje');
    assert.equal(presmerovani.headers.get('location'), `${adr.item}?upravit=1`);

    const res = await http.get(adr.item);
    assert.equal(res.status, 200);
    let html = await res.text();
    assert.ok(html.includes('data-rezim="zobrazeni"'));
    assert.ok(html.includes(`action="${adr.item}" id="formPodprojekt" class="upravitelne"`));
    assert.ok(html.includes('href="?upravit=1" class="btn btn-outline btn-ikona upravit-otevrit"'));
    assert.ok(html.includes(`href="${adr.item}" class="btn btn-ghost upravit-zrusit"`), 'Zrušit vede na veřejnou adresu stránky');
    assert.ok(html.includes(`href="${adr.projekt}?tab=podprojekty"`), 'návrat na projekt přes veřejnou adresu');
    html = await (await http.get(`${adr.item}?upravit=1`)).text();
    assert.ok(html.includes('data-rezim="upravy"'));
  });

  test('kontakt, který přešel k jiné firmě, je ve výběru se jménem, ne s interním id', async () => {
    const firma2 = `tprojg${r}`, kontakt = `tprojk${r}`;
    await sql`INSERT INTO crm_companies (id, name, company_type) VALUES (${firma2}, ${`Jiná ${r}`}, 'Zákazník')`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, company_id) VALUES (${kontakt}, 'Cizí', 'Kontakt', ${firma2})`;
    await sql`UPDATE projects SET primary_contact_id = ${kontakt} WHERE id = ${ids.projekt}`;
    try {
      const html = await (await http.get(`${adr.projekt}?upravit=1`)).text();
      assert.match(html, /<option value="[^"]+" selected>Cizí Kontakt \(jiná firma\)<\/option>/);
      assert.match(html, /<div class="pole-hodnota">Cizí Kontakt \(jiná firma\)<\/div>/);
    } finally {
      await sql`UPDATE projects SET primary_contact_id = NULL WHERE id = ${ids.projekt}`;
      await sql`DELETE FROM crm_contacts WHERE id = ${kontakt}`;
      await sql`DELETE FROM crm_companies WHERE id = ${firma2}`;
    }
  });

  test('kontaktní osoba z týmu: uloží se místo kontaktu z CRM a zpět, neaktivní zůstane ve výběru', async () => {
    const kontakt = `tprojc${r}`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, company_id) VALUES (${kontakt}, 'Klientský', 'Kontakt', ${ids.firma})`;
    const [clen] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_active)
      VALUES (${`clen-${r}@example.invalid`}, 'x', 'Člen', ${`Týmu ${r}`}, FALSE) RETURNING id, public_id`;
    const zaklad = { tab: 'prehled', name: `Projekt ${r}`, status: 'Aktivní' };
    const ulozeno = async () => {
      const [p] = await sql`SELECT primary_contact_id, primary_contact_user_id FROM projects WHERE id = ${ids.projekt}`;
      return [p.primary_contact_id, p.primary_contact_user_id];
    };
    try {
      await http.post(adr.projekt, { ...zaklad, primary_contact_id: kontakt });
      assert.deepEqual(await ulozeno(), [kontakt, null]);

      const res = await http.post(adr.projekt, { ...zaklad, primary_contact_id: `tym:${clen.id}` });
      assert.equal(res.status, 302);
      assert.deepEqual(await ulozeno(), [null, clen.id], 'člen týmu nahradí kontakt z CRM');

      const html = await (await http.get(`${adr.projekt}?upravit=1`)).text();
      assert.ok(html.includes(`<option value="tym:${clen.id}" selected>Člen Týmu ${r} (neaktivní)</option>`), 'vybraný neaktivní člen zůstane ve výběru');
      assert.match(html, /<option value="[^"]+">Klientský Kontakt<\/option>/, 'kontakty klienta dál v nabídce');
      assert.ok(html.includes(`<div class="pole-hodnota">Člen Týmu ${r} (tým SEIL)</div>`));
      assert.ok(html.includes(`href="/lide/tym/${clen.public_id}"`), 'karta odkazuje na člena týmu');

      await http.post(adr.projekt, { ...zaklad, primary_contact_id: 'tym:999999999' });
      assert.deepEqual(await ulozeno(), [null, null], 'neexistující člen nic nevybere a neshodí uložení');

      await http.post(adr.projekt, { ...zaklad, primary_contact_id: `tym:${clen.id}` });
      await http.post(adr.projekt, { ...zaklad, primary_contact_id: kontakt });
      assert.deepEqual(await ulozeno(), [kontakt, null], 'kontakt z CRM nahradí člena týmu');

      await assert.rejects(sql`UPDATE projects SET primary_contact_user_id = ${clen.id} WHERE id = ${ids.projekt}`,
        /projects_jedna_kontaktni_osoba/, 'databáze nepustí obě kontaktní osoby naráz');
    } finally {
      await sql`UPDATE projects SET primary_contact_id = NULL, primary_contact_user_id = NULL WHERE id = ${ids.projekt}`;
      await sql`DELETE FROM crm_contacts WHERE id = ${kontakt}`;
      await sql`DELETE FROM users WHERE id = ${clen.id}`;
    }
  });

  test('POST projektu uloží a vrátí na záložku bez upravit, fakturace se ukládá zvlášť', async () => {
    await sql`UPDATE projects SET billing_payment_terms_days = 21, billing_currency = 'CZK' WHERE id = ${ids.projekt}`;
    let res = await http.post(adr.projekt, {
      tab: 'prehled', name: `Projekt ${r} nový`, status: 'Pozastaveno', primary_contact_id: '', start_date: '2026-02-01',
      billing_payment_terms_days: '30', billing_currency: 'EUR', notes: 'pozn.',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${adr.projekt}?tab=prehled&saved=1`);
    let [p] = await sql`SELECT name, status, billing_payment_terms_days, billing_currency, billing_hourly_rate, notes FROM projects WHERE id = ${ids.projekt}`;
    assert.equal(p.name, `Projekt ${r} nový`);
    assert.equal(p.status, 'Pozastaveno');
    assert.equal(p.notes, 'pozn.');
    assert.deepEqual([p.billing_payment_terms_days, p.billing_currency], [21, 'CZK'], 'Přehled fakturaci nepřepíše');

    let html = await (await http.get(`${adr.projekt}?tab=prehled&saved=1`)).text();
    assert.ok(html.includes('data-rezim="zobrazeni"') && html.includes('✓ Uloženo'), 'po uložení zpět v zobrazení s hláškou');

    res = await http.post(`${adr.projekt}/fakturace`, {
      billing_payment_terms_days: '30', billing_currency: 'EUR', billing_hourly_rate: '1500,5', billing_notes: 'do 5.',
    });
    assert.equal(res.headers.get('location'), `${adr.projekt}?tab=fakturace&saved=1`);
    [p] = await sql`SELECT name, billing_payment_terms_days, billing_currency, billing_hourly_rate, billing_notes FROM projects WHERE id = ${ids.projekt}`;
    assert.deepEqual([p.name, p.billing_payment_terms_days, p.billing_currency, Number(p.billing_hourly_rate), p.billing_notes],
      [`Projekt ${r} nový`, 30, 'EUR', 1500.5, 'do 5.'], 'desetinná čárka v sazbě projde, název zůstane');
    html = await (await http.get(`${adr.projekt}?tab=fakturace&saved=1`)).text();
    assert.match(html, /<div class="pole-hodnota">1 500,5 EUR\/h<\/div>/, 'sazba se ukáže s novou měnou');
  });

  test('POST podprojektu uloží název a vrátí na detail bez upravit', async () => {
    const telo = { name: `Web ${r} nový`, status: 'Dokončeno', production_url: 'https://web.example.invalid', shop_id: '', healthcheck_id: '' };
    const res = await http.post(adr.item, telo);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${adr.item}?saved=1`);
    const [i] = await sql`SELECT name, status, shop_id FROM project_items WHERE id = ${ids.item}`;
    assert.equal(i.name, `Web ${r} nový`);
    assert.equal(i.status, 'Dokončeno');
    assert.equal(i.shop_id, null);

    // Formulář otevřený před přechodem posílá na starou adresu: projde a vrátí na veřejnou.
    const stary = await http.post(stara.item, { ...telo, name: `Web ${r} starý formulář` });
    assert.equal(stary.status, 302);
    assert.equal(stary.headers.get('location'), `${adr.item}?saved=1`);
    assert.equal((await sql`SELECT name FROM project_items WHERE id = ${ids.item}`)[0].name, `Web ${r} starý formulář`);
  });
});

test('podprojekt: karta Úkoly mimo formulář, nový úkol jen bez omezení, prázdný stav', async () => {
  const ukoly = [
    { id: 'u1', code: 'GUK-1', summary: 'Sepsat <dohodu>', status: 'in_progress', due_date: '2020-01-31', priority_label: '9 | Kritická', first_name: 'Aleš', last_name: 'M', sekund: 3600 },
    { id: 'u2', code: 'GUK-2', summary: 'Hotový', status: 'done', due_date: '2020-01-31', priority_label: '', first_name: null, last_name: null, sekund: 0 },
  ];
  const uzivatele = [{ id: 1, first_name: 'Aleš', last_name: 'M' }, { id: 6, first_name: 'Ondřej', last_name: 'Š' }];
  const html = await vykresliPodprojekt({ ukoly, uzivatele, user: uzivatel({ id: 6 }) });
  zkontrolujDetail(html, { formular: 'formPodprojekt', sloupce: SLOUPCE_PODPROJEKTU, rezim: 'zobrazeni' });
  assert.ok(html.includes('Sepsat &lt;dohodu&gt;'), 'souhrn se escapuje');
  assert.match(html, /1 otevřených z 2/);
  assert.ok(html.includes('<a href="#ukoly" style="color:var(--link);">Úkoly: 1 otevřených</a>'), 'odkaz na úkoly v hlavičce');
  assert.match(html, /31\. 1\. 2020 ⚠/, 'nehotový po termínu');
  assert.ok(!/GUK-2[\s\S]*?31\. 1\. 2020 ⚠/.test(html), 'hotový bez varování');
  assert.ok(html.indexOf('id="modalNovyUkolPodprojektu"') > html.lastIndexOf('</form>', html.indexOf('id="modalNovyUkolPodprojektu"')), 'modal za formulářem podprojektu');
  assert.match(html, /<option value="6" selected>Ondřej Š<\/option>/, 'řeší předvybraný přihlášený');
  assert.ok(html.includes(`name="project_item_id" value="${item.id}"`));
  const omezeny = await vykresliPodprojekt({ ukoly, omezeny: true });
  assert.ok(omezeny.includes('Sepsat &lt;dohodu&gt;') && !omezeny.includes('modalNovyUkolPodprojektu'), 'omezený jen čte');
  const prazdny = await vykresliPodprojekt();
  assert.ok(prazdny.includes('Podprojekt zatím nemá úkoly'));
  assert.ok(!prazdny.includes('href="#ukoly"'), 'bez úkolů bez odkazu v hlavičce');
});
