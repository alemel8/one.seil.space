// Detail e-shopu (views/pages/settings/shop-detail.ejs) vykreslený bez
// serveru a databáze: režim úprav na záložkách s formulářem záznamu, tužka
// jen tam, kde formulář je, a každý sloupec, který POST routy zapisují, má
// ve formuláři pole. Chování proti serveru hlídá test/eshop-nastaveni.test.js.
//
//   node --test test/render-eshop.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vykresliStranku, zkontrolujDetail } from './pomocnici/render.js';
import { DNY_EXPEDICE } from '../src/expedice.js';

const ZALOZKY = [
  ['zakladni',     'Základní informace', 'formZakladni'],
  ['identita',     'Identita e-mailů',   'formIdentita'],
  ['rady',         'Číselné řady',       'formRady'],
  ['napojeni',     'Napojení e-shopu',   null],
  ['expedice',     'Expedice do skladu', 'formExpedice'],
  ['poptavky',     'Poptávky',           'formPoptavky'],
  ['marketing',    'Marketing',          'formMarketing'],
  ['healthchecky', 'Healthchecky',       null],
];

const shop = {
  id: 7, slug: 'dilna', name: 'Dílna <Vlněnka>', url: 'https://dilna.example.invalid', active: true, created_at: new Date('2025-03-05T00:00:00Z'),
  email_from_name: 'Dílna', email_from_address: 'noreply@dilna.example.invalid', email_reply_to: '', support_email: '', support_phone: '', support_phone_link: '',
  tagline: '', claim: '', logo_mark_url: '', logo_wordmark_url: '', color_primary: '#0891b2', color_primary_dark: 'modrá', color_primary_light: '', color_on_primary_soft: '',
  warehouse_email: '', warehouse_email_bcc: '', warehouse_dispatch_since: new Date('2026-03-05T00:00:00Z'),
  marketing_margin_pct: '33.00', marketing_pno_alert_pct: '0', marketing_target_pno_pct: '20.00', marketing_monthly_budget: '15000.00', webhook_secret: null,
  dodavatel_crm_company_id: 'f-vlna', expedice_objednavka: true,
};
const firmyDodavatele = [{ id: 'f-top', name: 'TOP Distribution s.r.o.', ico: '01546449' }, { id: 'f-vlna', name: 'VLNA - HEP <s.r.o.>', ico: '18383254' }];

const nastaveniPoptavek = { vyrobni_kroky: true, pletarky_automaticky: false, uchovani_mesicu: 3, formular_aktivni: true, formular_klic: 'Klic_formulare-0123456789',
  povolene_domeny: ['https://isvana.example.invalid', 'http://isvana.example.invalid'], email_upozorneni: 'info@example.invalid',
  pletarky_odkaz: 'https://web.example.invalid/muj-ucet/zakazky', prirazka_prace: 25, zakazek_bez_ico: 2,
  podminky_odkaz: 'https://web.example.invalid/podminky-spoluprace', nabidka_priloha: 'https://web.example.invalid/dokumenty/podminky.pdf', stitek_v_emailu: true,
  penezenka_odkaz: 'https://web.example.invalid/muj-ucet/penezenka', faktury_email: 'faktury@example.invalid', odmeny_predkontace: '5Od', odmeny_cleneni_dph: 'UN' };

function vykresli(tab, prepis = {}) {
  return vykresliStranku('settings/shop-detail', {
    pageTitle: shop.name, currentPath: '/nastaveni/eshopy', shop, tab, zalozky: ZALOZKY,
    checks: [], channels: [], rules: [], eshopKlice: [], expedice: [], marketingZdroje: [], marketingBehy: [],
    kadence: { dny: [3, 7], cas: '19:00', popis: 've středu a v neděli v 19:00', pristi: 'ne 6. 12. v 19:00', DNY: DNY_EXPEDICE },
    firmyDodavatele, dodavatelZbozi: 'VLNA - HEP s.r.o.', cestaObjednavekZbozi: '/ucetnictvi/vydane-objednavky/zbozi',
    rady: [{ id: 3, name: 'Faktury', entity_type: 'faktura', format: 'YYYYNNNN', current_number: 4, start_number: 1, active: true, poradi: 5, cislo: '20260005' }],
    chybaRad: null,
    poptavkyNastaveni: nastaveniPoptavek,
    adresaFormulare: 'https://one.example.invalid/api/formular/Klic_formulare-0123456789',
    maPacketaHeslo: false, maWebhookSecret: false, tajemstviZProstredi: false, otiskWebhookSecret: '', klicJenKatalog: false,
    novyEshopKlic: null, novyWebhookSecret: null, serviceAccountEmail: '', maGoogleSa: false, maSecretsKey: false, overeni: null,
    saved: false, error: null, rezimUprav: false, ...prepis,
  });
}

// Sloupce z UPDATE v src/routes/settings.js (zakladni, identita, expedice, poptavky, marketing)
const SLOUPCE = {
  zakladni:  ['name', 'url', 'active', 'dodavatel'],
  identita:  ['email_from_name', 'email_from_address', 'email_reply_to', 'support_email', 'support_phone', 'support_phone_link',
              'tagline', 'claim', 'logo_mark_url', 'logo_wordmark_url', 'color_primary', 'color_primary_dark', 'color_primary_light', 'color_on_primary_soft',
              'potvrzeni_platby', 'ma_potvrzeni_platby'],
  expedice:  ['warehouse_email', 'warehouse_email_bcc', 'warehouse_dispatch_since', 'warehouse_dispatch_days', 'warehouse_dispatch_time', 'expedice_objednavka', 'balik_po_zaplaceni'],
  poptavky:  ['vyrizuje', 'vyrobni_kroky', 'pletarky_automaticky', 'pletarky_odkaz', 'prirazka_prace', 'zakazek_bez_ico', 'podminky_odkaz', 'nabidka_priloha', 'stitek_v_emailu',
              'penezenka_odkaz', 'faktury_email', 'odmeny_predkontace', 'odmeny_cleneni_dph', 'uchovani_mesicu', 'formular_aktivni', 'povolene_domeny', 'email_upozorneni'],
  marketing: ['marketing_margin_pct', 'marketing_pno_alert_pct', 'marketing_target_pno_pct', 'marketing_monthly_budget'],
  rady:      ['name_3', 'format_3', 'dalsi_3'],
};

for (const [tab, , formular] of ZALOZKY) {
  test(`záložka ${tab}: ${formular ? 'tužka, formulář a všechny sloupce' : 'bez tužky'} v obou režimech`, async () => {
    const zobrazeni = await vykresli(tab);
    zkontrolujDetail(zobrazeni, { formular, sloupce: SLOUPCE[tab] || [], rezim: 'zobrazeni' });
    const upravy = await vykresli(tab, { rezimUprav: true });
    zkontrolujDetail(upravy, { formular, sloupce: SLOUPCE[tab] || [], rezim: formular ? 'upravy' : 'zobrazeni' });
  });
}

test('základní informace: hodnoty jako text, slug jen pro čtení, vzorek barvy jen u platného hexu', async () => {
  const html = await vykresli('zakladni');
  assert.ok(html.includes('Dílna &lt;Vlněnka&gt;'), 'název se escapuje');
  assert.match(html, /<div class="pole-hodnota">Aktivní<\/div>/, 'stav jako text');
  assert.match(html, /<a href="https:\/\/dilna\.example\.invalid" target="_blank" rel="noopener noreferrer">/, 'URL jako odkaz');
  assert.match(html, /<div class="form-group pole pole-stale">\s*<span class="form-label">Slug \(ID\)<\/span>/, 'slug zůstává vidět i v úpravách');
  assert.ok(html.includes('Založen 5. 3. 2025'), 'datum založení nezávisle na časovém pásmu');
  assert.ok(html.includes('href="/nastaveni/eshopy/7?tab=zakladni&amp;upravit=1"'), 'tužka bez JS otevře úpravy na téže záložce');
  assert.ok(html.includes('href="/nastaveni/eshopy/7?tab=zakladni" class="btn btn-ghost upravit-zrusit"'), 'Zrušit vede zpět bez upravit');
  assert.ok(html.includes('href="/nastaveni/eshopy/7?tab=marketing"'), 'záložky platí i na stránce vykreslené z POSTu na jiné adrese');
  assert.ok(html.includes('VLNA - HEP &lt;s.r.o.&gt; · IČO 18383254'), 'dodavatel zboží jako text, escapovaný');
  const bezDodavatele = await vykresli('zakladni', { shop: { ...shop, dodavatel_crm_company_id: null } });
  assert.match(bezDodavatele, /<div class="pole-hodnota">nevybraný<\/div>/, 'bez dodavatele');
  const vyber = await vykresli('zakladni', { rezimUprav: true });
  assert.match(vyber, /<option value="f-vlna" selected>VLNA - HEP &lt;s\.r\.o\.&gt; · 18383254<\/option>/, 'v úpravách vybraný');

  const identita = await vykresli('identita');
  assert.match(identita, /<span class="barva-vzorek" style="background:#0891b2;"><\/span><code>#0891b2<\/code>/, 'platný hex má vzorek');
  assert.ok(!identita.includes('background:modrá'), 'neplatná hodnota do style nejde');
  assert.ok(identita.includes('>modrá<'), 'ale je vidět jako text');
});

test('identita: potvrzení přijaté platby zapnuté od dne podle Prahy, vypnuté s tím, kdy se zákazník o platbě dozví', async () => {
  const zapnuto = await vykresli('identita', { shop: { ...shop, potvrzeni_platby: true, potvrzeni_platby_od: new Date('2026-12-15T23:30:00Z') } });
  assert.ok(zapnuto.includes('Zapnuto od 16. 12. 2026: po spárování platby převodem nebo QR platbou dostane zákazník e-mail, že objednávku začínáme vyřizovat'));
  assert.match(zapnuto, /<input[^>]*name="potvrzeni_platby"[^>]*checked/, 'přepínač předvyplněný');
  assert.match(zapnuto, /<input type="hidden" name="ma_potvrzeni_platby" value="1">/, 'formulář s přepínačem se pozná');
  const vypnuto = await vykresli('identita');
  assert.ok(vypnuto.includes('Vypnuto: o platbě se zákazník dozví až z e-mailu s fakturou při odeslání zásilky'));
  assert.doesNotMatch(vypnuto, /<input[^>]*name="potvrzeni_platby"[^>]*checked/);
  assert.ok(vypnuto.includes('Po zapnutí jde jen k platbám spárovaným od té chvíle.'), 'nápověda v úpravách');
});

test('Založen: den podle Prahy, sloupec nese čas', async () => {
  const html = await vykresli('zakladni', { shop: { ...shop, created_at: new Date('2026-03-04T23:30:00Z') } });
  assert.ok(html.includes('Založen 5. 3. 2026'), 'půlnoc v Praze je už další den');
});

test('URL e-shopu bez http(s) není odkaz v hlavičce detailu ani v seznamu', async () => {
  const zla = 'javascript:alert(1)';
  const detail = await vykresli('identita', { shop: { ...shop, url: zla } });
  assert.ok(!detail.includes(`href="${zla}"`), 'detail');
  assert.ok(detail.includes(zla), 'hodnota zůstane vidět');
  const radek = { id: 1, slug: 'x', name: 'X', url: 'https://x.example.invalid/"<img src=x>', active: true, key_count: 0 };
  const seznam = await vykresliStranku('settings/shops', { pageTitle: 'Eshopy', currentPath: '/nastaveni/eshopy', shops: [radek, { ...radek, url: zla }, { ...radek, url: '' }],
    eshopSVlastnimApi: 'toneracek', saved: false, error: 'url' });
  assert.ok(!seznam.includes('<img src=x>'), 'URL se v seznamu escapuje');
  assert.ok(!seznam.includes(`href="${zla}"`), 'nebezpečné schéma není odkaz');
  assert.ok(seznam.includes('URL e-shopu musí začínat http'), 'hláška o neplatné URL');
});

test('Toneráček má přepínač stavu zašedlý, hláška Uloženo se v úpravách skryje', async () => {
  const html = await vykresli('zakladni', { tajemstviZProstredi: true, saved: true });
  assert.match(html, /name="active"[^>]*disabled/, 'přepínač je disabled');
  assert.match(html, /<div data-hlaska class="alert alert-success jen-zobrazeni"/, 'banner Uloženo je jen pro režim zobrazení');
  const chyba = await vykresli('identita', { error: 'identita-barva', rezimUprav: true });
  assert.match(chyba, /<div data-hlaska [^>]*>\s*Barva musí být hexadecimální kód/, 'chyba barvy nad otevřeným formulářem');
});

test('marketing: marže a práh PNO v samostatné kartě, platformy mimo dosah tužky', async () => {
  const html = await vykresli('marketing');
  assert.match(html, /<div class="pole-hodnota">33 %<\/div>/, 'marže jako procenta');
  assert.match(html, /<div class="pole-hodnota">Upozornění vypnuté<\/div>/, 'nula má význam, ne pomlčku');
  assert.ok(html.indexOf('Reklamní platformy') > html.indexOf('</form>'), 'formulář marže končí před kartou platforem');
});

test('poptávky: hodnoty jako text, adresa formuláře s ukázkou, klíč mimo formulář záznamu', async () => {
  const html = await vykresli('poptavky');
  assert.match(html, /<div class="pole-hodnota">3 měsíce<\/div>/);
  assert.ok(html.includes('https://isvana.example.invalid, http://isvana.example.invalid'), 'domény v zobrazení za sebou');
  assert.ok(html.includes('https://one.example.invalid/api/formular/Klic_formulare-0123456789'), 'adresa pro action');
  assert.ok(html.includes('&lt;form action=&#34;https://one.example.invalid/api/formular/Klic_formulare-0123456789&#34; method=&#34;post&#34;&gt;')
    || html.includes('&lt;form action=&quot;https://one.example.invalid/api/formular/Klic_formulare-0123456789&quot; method=&quot;post&quot;&gt;'), 'ukázka je escapovaná');
  assert.match(html, /action="\/nastaveni\/eshopy\/7\/poptavky\/klic"[^>]*data-potvrdit="Obnovit klíč\?/, 'obnovení klíče se potvrzuje');
  assert.ok(html.includes('>Obnovit klíč</button>'));

  const bezKlice = await vykresli('poptavky', {
    poptavkyNastaveni: { vyrobni_kroky: false, uchovani_mesicu: 12, formular_aktivni: false, formular_klic: null, povolene_domeny: [], email_upozorneni: '' },
    adresaFormulare: '',
  });
  assert.match(bezKlice, /<div class="pole-hodnota">12 měsíců<\/div>/);
  assert.match(bezKlice, /<div class="pole-hodnota pole-hodnota-blok">Žádná<\/div>/);
  assert.match(bezKlice, /<div class="pole-hodnota">Bez e-mailu<\/div>/);
  assert.ok(bezKlice.includes('>Vygenerovat klíč</button>'));
  assert.ok(!bezKlice.includes('data-potvrdit="Obnovit klíč'), 'první klíč se nepotvrzuje');
});

test('poptávky: automatické rozesílání pletařkám jen u e-shopu s výrobními kroky', async () => {
  const zapnuto = await vykresli('poptavky', { poptavkyNastaveni: { ...nastaveniPoptavek, pletarky_automaticky: true } });
  assert.match(zapnuto, /<div class="pole-hodnota">Automaticky, od 8 do 20 h<\/div>/);
  assert.match(zapnuto, /name="pletarky_automaticky"[^>]*checked/);
  const vypnuto = await vykresli('poptavky', { rezimUprav: true });
  assert.match(vypnuto, /<div class="pole-hodnota">Jen ručně z karty poptávky<\/div>/);
  assert.doesNotMatch(vypnuto, /name="pletarky_automaticky"[^>]*checked/);
  assert.ok(vypnuto.includes('Dostanou jen zadání bez jména a kontaktu zákazníka.'), 'nápověda: komu, kdy a co pletařka dostane');
  assert.ok(vypnuto.includes('jméno v jiném tvaru (třeba Novákové) ale nepozná a pošle'), 'nápověda nezamlčí hranici čištění');
  assert.ok(vypnuto.includes('Rozhoduje stav přepínače při přijetí poptávky i ve chvíli rozeslání: poptávku přijatou s vypnutým přepínačem automatika nepošle ani po zapnutí'),
    'nápověda: přepínač při přijetí i při rozeslání');
  assert.ok(vypnuto.includes('Vypnutí vypne i registraci, slevu a poptávky pletařek a schová odměny, které čekají na schválení.'));
  const bezVyroby = await vykresli('poptavky', { poptavkyNastaveni: { ...nastaveniPoptavek, vyrobni_kroky: false, pletarky_automaticky: true }, rezimUprav: true });
  assert.ok(!bezVyroby.includes('name="pletarky_automaticky"'), 'bez výrobních kroků přepínač není');
});

test('poptávky: kdo je vyřizuje, výběr s vysvětlením a hláška po výměně člověka', async () => {
  const lide = [
    { id: 11, public_id: 'pub-a', first_name: 'Jana', last_name: 'Aktivní', email: 'a@example.invalid', is_active: true, muzeVyrizovat: true },
    { id: 12, public_id: 'pub-n', first_name: 'Petr', last_name: 'Neaktivní', email: 'n@example.invalid', is_active: false, muzeVyrizovat: false },
    { id: 13, public_id: 'pub-b', first_name: 'Eva', last_name: 'Bezprava', email: 'b@example.invalid', is_active: true, muzeVyrizovat: false },
  ];
  const nastaveni = { vyrobni_kroky: false, uchovani_mesicu: 12, formular_aktivni: false, formular_klic: null, povolene_domeny: [], email_upozorneni: '' };
  const s = (vyrizuje, prepis = {}) => vykresli('poptavky', { lidePoptavek: lide, poptavkyNastaveni: { ...nastaveni, vyrizuje }, adresaFormulare: '', ...prepis });

  assert.match(await s(null), /Nikdo: nepřiřazené poptávky systému vidí jen ten, kdo má v Přístupech Všechny systémy/);
  const neaktivni = await s(12, { rezimUprav: true });
  assert.ok(neaktivni.includes('>Petr Neaktivní (neaktivní)</option>'), 'volba ve výběru s vysvětlením');
  // Právo se jmenuje jako položka v matici Přístupů (Přijaté poptávky).
  assert.ok(neaktivni.includes('>Eva Bezprava (bez práva Přijaté poptávky)</option>'));
  assert.ok(neaktivni.includes('Nabízí se, kdo má v Přístupech Přijaté poptávky.'), 'nápověda výběru');
  assert.match(neaktivni, /Petr Neaktivní \(neaktivní\): nové poptávky nedostane, systém je jako bez člověka/);
  assert.match(await s(13), /Eva Bezprava \(bez práva Přijaté poptávky\): nové poptávky nedostane/);
  assert.doesNotMatch(await s(11), /nové poptávky nedostane|Nikdo:/, 'člověk, který vyřizovat může, bez vysvětlení');

  const hlaska = async (vyrizuje, n) => (/<div data-hlaska class="hlaska hlaska-ok jen-zobrazeni"[^>]*>\s*([^<]*?)\s*<\/div>/
    .exec(await s(vyrizuje, { prevedenoPoptavek: n })) || [])[1];
  assert.equal(await hlaska(11, 1), 'Člověk, který poptávky vyřizuje, se změnil: 1 poptávku teď vyřizuje Jana Aktivní.');
  assert.equal(await hlaska(11, 3), 'Člověk, který poptávky vyřizuje, se změnil: 3 poptávky teď vyřizuje Jana Aktivní.');
  assert.equal(await hlaska(11, 5), 'Člověk, který poptávky vyřizuje, se změnil: 5 poptávek teď vyřizuje Jana Aktivní.');
  assert.equal(await hlaska(null, 1),
    'Člověk, který poptávky vyřizuje, se změnil: 1 poptávku teď nikdo nevyřizuje, vidí ji jen ten, kdo má v Přístupech Všechny systémy.');
  assert.equal(await hlaska(null, 4),
    'Člověk, který poptávky vyřizuje, se změnil: 4 poptávky teď nikdo nevyřizuje, vidí je jen ten, kdo má v Přístupech Všechny systémy.');
  assert.equal(await hlaska(11, 0), 'Člověk, který poptávky vyřizuje, se změnil.');
  assert.equal(await hlaska(11, null), undefined, 'bez výměny žádná hláška');
});

test('poptávky: chybová hláška podle kódu a upozornění na nový klíč', async () => {
  const html = await vykresli('poptavky', { error: 'poptavky-formular', rezimUprav: true });
  assert.ok(html.includes('Veřejný formulář jde zapnout jen s aspoň jednou povolenou doménou a e-mailem pro upozornění.'));
  const vyrizuje = await vykresli('poptavky', { error: 'poptavky-vyrizuje', rezimUprav: true });
  assert.ok(vyrizuje.includes('Vybraný člověk poptávky vyřizovat nemůže: není aktivní nebo nemá v Přístupech Přijaté poptávky.'));
  const klic = await vykresli('poptavky', { novyKlicFormulare: true });
  assert.ok(klic.includes('Nový klíč formuláře je platný a starý už ne.'));
});

test('poptávky: záložka nastavení se jmenuje Poptávky, seznam v menu Přijaté poptávky', async () => {
  const html = await vykresli('poptavky');
  assert.ok(html.includes('<div class="card-header">Poptávky</div>'), 'nastavení e-shopu, ne seznam');
  assert.ok(html.includes('chovají v Účetnictví → Poptávky → Přijaté poptávky a jestli'), 'cesta v menu ke seznamu');
  assert.ok(!/Účetnictví → Poptávky(?! → Přijaté poptávky)/.test(html), 'stará cesta v menu nikde');
});

test('Expedice: přepínač objednávky u dodavatele a vydaná objednávka v historii běhů', async () => {
  const beh = { kind: 'auto', status: 'odeslano', order_count: 2, held_count: 0, error: '', started_at: new Date('2026-12-14T05:00:00Z'), email_sent_at: new Date('2026-12-14T05:01:00Z') };
  const expedice = [
    { ...beh, id: 31, s_objednavkou: true, objednavka_id: 'vo1', objednavka_cislo: 'VO26-0007' },
    { ...beh, id: 30, s_objednavkou: true, objednavka_id: null, objednavka_cislo: null },
    { ...beh, id: 29, s_objednavkou: false, objednavka_id: null, objednavka_cislo: null },
  ];
  const html = await vykresli('expedice', { expedice });
  assert.match(html, /Ano, ke každé expedici vznikne vydaná objednávka pro VLNA - HEP s\.r\.o\./);
  assert.match(html, /<td data-objednavka-behu="31">\s*<a href="\/ucetnictvi\/vydane-objednavky\/zbozi\/vo1">VO26-0007<\/a>/);
  assert.match(html, /<td data-objednavka-behu="30">[\s\S]*?action="\/nastaveni\/eshopy\/7\/expedice\/30\/objednavka"/, 'nevzniklá: tlačítko Založit');
  assert.doesNotMatch(html, /expedice\/29\/objednavka/, 'běh bez příznaku tlačítko nemá');
  const bezPrava = await vykresli('expedice', { expedice, cestaObjednavekZbozi: null });
  assert.ok(bezPrava.includes('VO26-0007') && !bezPrava.includes('/ucetnictvi/vydane-objednavky/zbozi/vo1'), 'bez práva jen číslo');
  assert.doesNotMatch(bezPrava, /expedice\/30\/objednavka/, 'bez práva bez tlačítka');
  const bezObjednavek = await vykresli('expedice', { expedice: [expedice[2]] });
  assert.doesNotMatch(bezObjednavek, /Objednávka u dodavatele<\/th>/, 'sloupec jen u běhů s objednávkou');
  const vypnuto = await vykresli('expedice', { shop: { ...shop, expedice_objednavka: false } });
  assert.match(vypnuto, /<div class="pole-hodnota">Ne<\/div>/);
});

test('Expedice: balík po zaplacení převodem, od kdy platí a varování bez tajemství', async () => {
  const vypnuto = await vykresli('expedice');
  assert.match(vypnuto, /<div class="pole-hodnota">Ne, balík vzniká až při expedici nebo vyřízení<\/div>/);
  assert.match(vypnuto, /name="balik_po_zaplaceni"/);
  assert.doesNotMatch(vypnuto, /se balík po zaplacení nepodá/);

  const zapnuto = { ...shop, balik_po_zaplaceni: true, balik_po_zaplaceni_od: new Date('2026-12-16T08:41:00Z') };
  const bezTajemstvi = await vykresli('expedice', { shop: zapnuto });
  assert.match(bezTajemstvi, /<div class="pole-hodnota">Ano, u plateb přijatých od 16\. 12\. 2026 9:41<\/div>/, 'okamžik zapnutí pražským časem');
  assert.match(bezTajemstvi, /Bez tajemství pro volání e-shopu \(<a href="\/nastaveni\/eshopy\/7\?tab=napojeni">Napojení e-shopu<\/a>\) se balík po zaplacení nepodá\./);
  assert.match(bezTajemstvi, /ikonou na detailu objednávky jde balík podat až po doplnění tajemství\./, 'ikona bez tajemství balík taky nepodá');
  const toneracek = await vykresli('expedice', { shop: { ...zapnuto, balik_po_zaplaceni_od: null }, tajemstviZProstredi: true });
  assert.match(toneracek, /<div class="pole-hodnota">Ano<\/div>/);
  assert.match(toneracek, /Bez <code>SHOP_WEBHOOK_SECRET<\/code> se balík po zaplacení nepodá\./);
  const sTajemstvim = await vykresli('expedice', { shop: zapnuto, maWebhookSecret: true });
  assert.doesNotMatch(sTajemstvim, /se balík po zaplacení nepodá/);
});
