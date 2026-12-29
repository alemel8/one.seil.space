// CRM → Pletařky vykreslené bez serveru a databáze: detail v režimu tužka →
// pole → Uložit (formulář píše jen SLOUPCE_FORMULARE, ostatní jsou jen ke
// čtení), ukázky práce a práce z účtu (celé jen přes /doklady/priloha, na
// stránce zmenšené), Podmínky spolupráce a souhlas z e-mailu, akce na detailu
// a seznam se záložkami, filtry a modalem ručního založení.
// Routy, práva a zápisy proti databázi: test/pletarky-ui.test.js.
//
//   node --test test/render-pletarky.test.js

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { vykresliStranku, zkontrolujDetail, hodnotyFormulare, uzivatel } from './pomocnici/render.js';
import { alert, dekoduj, formular } from './pomocnici/karta-pletarek.js';
import { strankovani } from '../src/strankovani.js';
import { LIMITY_STITKU, STAVY_STITKU } from '../src/stitky-pletarek.js';
import {
  DOVEDNOSTI, KAPACITY, STAVY_PLETAREK, ZALOZKY_PLETAREK, ZDROJE_PLETAREK, KATEGORIE_PRILOH_PLETARKY,
  LIMITY_PLETARKY, LHUTA_MESICU, NOVE_DNI, NAKUPY_DNI, SLOUPCE_FORMULARE, STALE_SLOUPCE,
} from '../src/pletarky.js';

const F = 'formPletarka';

// Jen smyšlené údaje (doména pletarky-test.cz).
const plna = {
  id: 'pletarka01', contact_id: 'kontakt01', shop_id: 7, stav: 'nespolupracuje',
  email_overen_at: new Date('2026-11-02T09:15:00Z'),
  dovednosti: ['svetry', 'cepice', 'detske'], kapacita: '2-3', region: 'Jihomoravský kraj', zkusenost: 'Pokročilá',
  o_sobe: 'Pletu od dětství.\nNejradši svetry <b>s copánky</b>.', ico: '12345679', firma_ares: 'Testovací Pletařka s.r.o.', platce_dph: true,
  vydejni_misto_id: '12345', vydejni_misto: 'Z-BOX Brno, Testovací 1',
  souhlas_text: 'Souhlasím se zpracováním údajů pro spolupráci.', souhlas_at: new Date('2026-11-01T10:00:00Z'),
  registrovana_at: new Date('2026-11-01T10:00:00Z'), smazat_po: new Date('2028-11-01T00:00:00Z'), profil_smazan_at: null,
  poznamka_obsluhy: 'Volat odpoledne.\nDruhý řádek', pozvanka_odeslana_at: new Date('2026-11-03T08:00:00Z'),
  zdroj: 'import', externi_id: 'reg-0001-abcdefgh', airtable_ids: ['recTest00000001', 'recTest00000002'], novy_ucet: false,
  email: 'testovaci.pletarka@pletarky-test.cz', jmeno: 'Testovací', prijmeni: 'Pletařka <i>X</i>', telefon: '+420 777 000 111',
  ucet_registrovany: true, ucet_aktivni: true, ma_heslo: true, ucet_od: new Date('2026-11-01T10:00:00Z'),
  eshop_nazev: 'Dílna Vlněnka (test)', eshop_slug: 'dilna-test',
};
const prazdna = {
  ...plna, id: 'pletarka02', stav: 'spolupracuje', email_overen_at: null, dovednosti: [], kapacita: '', region: '', zkusenost: '',
  o_sobe: '', ico: '', firma_ares: '', platce_dph: false, vydejni_misto_id: '', vydejni_misto: '', souhlas_text: '', souhlas_at: null,
  poznamka_obsluhy: '', pozvanka_odeslana_at: null, zdroj: 'obsluha', externi_id: null, airtable_ids: [], ma_heslo: false,
};
const zaznamPoOdvolani = {
  ...prazdna, id: 'pletarka03', stav: 'nespolupracuje', profil_smazan_at: new Date('2026-12-01T10:00:00Z'),
};
const ukazky = [
  { id: 41, path: 'pletarka-0123456789abcdef.jpg', original_name: 'svetr <b>.jpg', mime: 'image/jpeg', size: 120_000, category: 'ukazka', sort_order: 0, missing: false },
  { id: 42, path: 'pletarka-fedcba9876543210.png', original_name: 'cepice.png', mime: 'image/png', size: 80_000, category: 'ukazka', sort_order: 1, missing: true },
];
/** Práce z účtu jako z praceProObsluhu(): id práce je veřejné, id fotky číslo přílohy. */
const PRACE_1 = 'a'.repeat(32);
const PRACE_2 = 'b'.repeat(32);
const prace = [
  { id: PRACE_1, nazev: 'Svetr <i>s "copánky"</i>', druh: 'Svetr na zip nebo cardigan', rok: 2025, popis: 'Merino, 400 g.\nVelikost <b>M</b>.',
    fotky: [{ id: 51, missing: false }, { id: 52, missing: true }, { id: 53, missing: false }] },
  { id: PRACE_2, nazev: 'Čepice? Spíš čelenka', druh: 'Čepice', rok: null, popis: '', fotky: [] },
];

function detail(pletarka, prepis = {}) {
  return vykresliStranku('crm/pletarka-detail', {
    pageTitle: 'Pletařka', currentPath: '/crm/pletarky',
    pletarka, ukazky: [], zaznam: Boolean(pletarka.profil_smazan_at), dnes: '2026-12-07', poLhute: false,
    DOVEDNOSTI, KAPACITY, STAVY_PLETAREK, ZDROJE_PLETAREK, LHUTA_MESICU, LIMITY_PLETARKY,
    KATEGORIE_PRILOH: KATEGORIE_PRILOH_PLETARKY, prekazkaPozvanky: null,
    rezimUprav: false, ulozeno: null, error: null, pozvanka: null,
    stitky: [], stitekZakazky: [], stitekFormular: { hodnoty: { hmotnost: 1 }, klic: '00000000-0000-4000-8000-000000000000' },
    STAVY_STITKU, LIMITY_STITKU,
    ...prepis,
  });
}

describe('detail pletařky', () => {
  for (const [nazev, p] of [['plná', plna], ['prázdná', prazdna]]) {
    for (const rezim of ['zobrazeni', 'upravy']) {
      test(`${nazev}, ${rezim}: tužka na formulář záznamu, všechny zapisované sloupce, nic navíc`, async () => {
        const html = await detail(p, { rezimUprav: rezim === 'upravy', ukazky, prace });
        zkontrolujDetail(html, { formular: F, sloupce: SLOUPCE_FORMULARE, rezim });
        const pole = Object.keys(hodnotyFormulare(html, F));
        assert.deepEqual(pole.sort(), [...SLOUPCE_FORMULARE].sort(), 'formulář posílá právě sloupce z plánu A4');
        for (const sloupec of STALE_SLOUPCE) assert.ok(!pole.includes(sloupec), `${sloupec} je jen ke čtení`);
        assert.ok(!/name="(?:email_overen_at|souhlas_text|souhlas_at|registrovana_at|zdroj|externi_id|airtable_ids|pozvanka_odeslana_at)"/.test(html),
          'stale sloupce nemají žádný vstup');
      });
    }
  }

  test('plná: formulář nese uložené hodnoty, dovednosti jako zaškrtávátka se skrytým prázdným polem', async () => {
    const html = await detail(plna, { rezimUprav: true });
    const h = hodnotyFormulare(html, F);
    assert.equal(h.kapacita, '2-3');
    assert.equal(h.region, 'Jihomoravský kraj');
    assert.equal(h.zkusenost, 'Pokročilá');
    assert.equal(h.o_sobe, plna.o_sobe);
    assert.equal(h.ico, '12345679');
    assert.equal(h.firma_ares, 'Testovací Pletařka s.r.o.');
    assert.equal(h.platce_dph, '1');
    assert.equal(h.vydejni_misto_id, '12345');
    assert.equal(h.vydejni_misto, 'Z-BOX Brno, Testovací 1');
    assert.equal(h.stav, 'nespolupracuje');
    assert.equal(h.smazat_po, '2028-11-01');
    assert.equal(h.poznamka_obsluhy, plna.poznamka_obsluhy);
    assert.match(html, new RegExp(`<input type="hidden" name="dovednosti" value="" form="${F}">`), 'prázdný výběr jde uložit');
    const zaskrtnute = [...html.matchAll(/<input type="checkbox" name="dovednosti" value="([^"]+)" form="formPletarka" checked>/g)].map(m => m[1]);
    assert.deepEqual(zaskrtnute, ['svetry', 'cepice', 'detske']);
    assert.equal((html.match(/name="dovednosti" value="[a-z]+"/g) || []).length, DOVEDNOSTI.length, 'nabídka celého číselníku');
  });

  test('prázdná: kapacita má prázdnou volbu, prázdné dovednosti a hodnoty jako pomlčka', async () => {
    const html = await detail(prazdna);
    const h = hodnotyFormulare(html, F);
    assert.equal(h.kapacita, '', 'prázdná kapacita se Uložit beze změny nepřepíše první volbou');
    assert.equal(h.dovednosti, '', 'jen skryté prázdné pole');
    assert.equal(h.platce_dph, '', 'nezaškrtnuté se pošle jako prázdné, ne že chybí');
    assert.match(html, /<option value="" selected>Neuvedeno<\/option>/);
    assert.ok(html.includes('pole-prazdne'));
  });

  test('zobrazení: hodnoty a stale údaje, escapování, žádný /media/', async () => {
    const html = await detail(plna, { ukazky });
    assert.ok(html.includes('Svetry, Čepice, Dětské oblečení'), 'dovednosti popisky');
    assert.ok(html.includes('2-3 kusy'), 'kapacita popiskem');
    assert.ok(html.includes('Pletařka &lt;i&gt;X&lt;/i&gt;') && !html.includes('<i>X</i>'), 'jméno se escapuje');
    assert.ok(html.includes('s copánky') && !html.includes('<b>s copánky</b>'), 'o sobě se escapuje');
    assert.ok(html.includes('Ano, 2. 11. 2026 10:15'), 'e-mail potvrzen v pražském čase');
    assert.ok(html.includes('Import z Airtable'), 'zdroj popiskem');
    assert.ok(html.includes('recTest00000001, recTest00000002'));
    assert.ok(html.includes('reg-0001-abcdefgh'));
    assert.ok(html.includes('3. 11. 2026 09:00'), 'pozvánka odeslána');
    assert.ok(html.includes('Souhlasím se zpracováním údajů pro spolupráci.'));
    assert.ok(html.includes('Nastavené'), 'heslo podle zálohy');
    assert.ok(!html.includes('/media/'), 'ukázky nikdy přes /media/');
    assert.match(html, /<a href="\/doklady\/priloha\/41" target="_blank" rel="noopener"[^>]*>\s*<img src="\/crm\/pletarky\/pletarka01\/prilohy\/41\/nahled"/,
      'zmenšený náhled, klik otevře celou ukázku');
    assert.ok(!html.includes('/prilohy/42/nahled'), 'chybějící soubor bez náhledu');
    assert.ok(!html.includes('<img src="/doklady/priloha/'), 'celá fotka se do náhledu nestahuje');
    assert.ok(html.includes('chybí soubor'));
    assert.ok(html.includes('svetr &lt;b&gt;.jpg') && !html.includes('svetr <b>.jpg'), 'název souboru se escapuje');
    assert.ok(html.includes('action="/crm/pletarky/pletarka01/prilohy/41/smazat"'), 'smazání ukázky vlastní routou');
    assert.match(html, /<form method="post" action="\/crm\/pletarky\/pletarka01\/prilohy" enctype="multipart\/form-data" class="jen-zobrazeni plet-nahrat">/);
    assert.ok(html.includes('accept="image/jpeg,image/png,image/webp"'));
    assert.ok(html.includes('href="/crm/kontakty/kontakt01"'), 'odkaz na kontakt s právem ke kontaktům');
  });

  /** Karta Práce z účtu: od jejího id po další kartu. */
  const kartaPraci = (html) => {
    const od = html.indexOf('id="prace"');
    return od < 0 ? '' : html.slice(od, html.indexOf('<div class="card"', od));
  };

  test('práce z účtu: název, druh, rok, popis a náhledy pod Ukázkami práce, text pletařky se escapuje', async () => {
    const html = await detail(plna, { ukazky, prace });
    const karta = kartaPraci(html);
    assert.match(karta, /<h2 class="plet-nadpis">Práce z účtu<\/h2>\s*<span class="sekundarni"[^>]*>2<\/span>/);
    assert.ok(html.indexOf('>Ukázky práce</h2>') < html.indexOf('id="prace"') && html.indexOf('id="prace"') < html.indexOf('id="stitky"'), 'hned pod ukázkami');
    assert.match(html, /Ukázky práce<\/h2>\s*<span class="sekundarni"[^>]*>2 obrázky<\/span>/, 'počet ukázek je bez fotek prací');

    assert.ok(karta.includes('<strong>Svetr &lt;i&gt;s &#34;copánky&#34;&lt;/i&gt;</strong>') && !html.includes('<i>s '), 'název se escapuje');
    assert.ok(karta.includes('Merino, 400 g.\nVelikost &lt;b&gt;M&lt;/b&gt;.</p>') && !html.includes('<b>M</b>'), 'popis se escapuje a drží řádky');
    assert.ok(karta.includes('>Svetr na zip nebo cardigan · 2025</div>'));
    assert.ok(karta.includes('>Čepice</div>'), 'bez roku jen druh');
    assert.equal((karta.match(/class="plet-prace-popis"/g) || []).length, 1, 'prázdný popis se nekreslí');

    assert.deepEqual([...karta.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1]),
      ['/crm/pletarky/pletarka01/prilohy/51/nahled', '/crm/pletarky/pletarka01/prilohy/53/nahled'], 'fotka, která na disku chybí, se nekreslí');
    assert.match(karta, /<a href="\/doklady\/priloha\/51" target="_blank" rel="noopener">\s*<img src="[^"]+" alt="Svetr &lt;i&gt;[^"]*, fotka 1" loading="lazy"/);
    assert.ok(!karta.includes('/prilohy/52/') && !karta.includes('/priloha/52'));
    assert.ok(!html.includes('/media/'));
  });

  test('práce z účtu: obsluha jen maže, s potvrzením, že to zmizí i pletařce, a mimo režim úprav', async () => {
    const karta = kartaPraci(await detail(plna, { prace }));
    const nazev = 'Svetr &lt;i&gt;s &#34;copánky&#34;&lt;/i&gt;';
    // Nadpis okna je zvlášť: z jedné otázky by ho okno uťalo už za otazníkem v názvu.
    const formulare = [...karta.matchAll(/<form method="post" action="([^"]+)" class="jen-zobrazeni"\s+data-potvrdit-nadpis="([^"]+)"\s+data-potvrdit="([^"]+)">/g)]
      .map((m) => m.slice(1));
    const url = '/crm/pletarky/pletarka01';
    const zmizi = 'Zmizí i pletařce v účtu. Akce nejde vrátit.';
    assert.deepEqual(formulare, [
      [`${url}/reference/${PRACE_1}/smazat`, `Smazat práci „${nazev}“ i s fotkami?`, zmizi],
      [`${url}/prilohy/51/smazat`, `Smazat fotku práce „${nazev}“?`, zmizi],
      [`${url}/prilohy/53/smazat`, `Smazat fotku práce „${nazev}“?`, zmizi],
      [`${url}/reference/${PRACE_2}/smazat`, 'Smazat práci „Čepice? Spíš čelenka“?', zmizi],
    ]);
    assert.equal((karta.match(/<form\b/g) || []).length, formulare.length, 'jiný formulář karta nemá');
    assert.ok(!/<(?:input|textarea|select)\b/.test(karta), 'práce obsluha neupravuje');
    assert.equal((karta.match(/>Smazat práci<\/button>/g) || []).length, 2);
    assert.ok(karta.includes(`aria-label="Smazat fotku 2 práce ${nazev}">Smazat</button>`), 'tlačítko fotky říká, kterou');
  });

  test('práce z účtu: bez prací karta není, u záznamu vyřazené pletařky také ne', async () => {
    for (const [popis, html] of [
      ['bez údaje', await detail(plna, { ukazky })],
      ['žádná práce', await detail(plna, { ukazky, prace: [] })],
      ['záznam po odvolání', await detail(zaznamPoOdvolani, { prace })],
    ]) {
      assert.ok(!html.includes('id="prace"') && !html.includes('Práce z účtu'), popis);
    }
  });

  test('potvrzení smazání profilu jmenuje právě to, co pletařka má: ukázky, práce, obojí, nebo nic', async () => {
    const pripady = [
      ['spolupracuje', prazdna, {}, (s) => `Smazat profil pletařky${s}? Jestli má u sebe naši přízi, počkejte, až ji vrátí: s profilem zmizí i záznam o ní. Zákaznický účet v e-shopu zůstane.`],
      ['vyřazená', plna, {}, (s) => `Smazat profil${s}? Pletařka je vyřazená`],
      ['po lhůtě', plna, { poLhute: true }, (s) => `Lhůta uchování uplynula. Smazat profil celý${s}, bez záznamu?`],
    ];
    for (const [popis, p, stav, text] of pripady) {
      for (const [ma, cim] of [
        [{}, ''],
        [{ ukazky }, ' i s ukázkami práce (2)'],
        [{ prace }, ' i s pracemi z účtu (2)'],
        [{ ukazky, prace }, ' i s ukázkami práce (2) a pracemi z účtu (2)'],
      ]) {
        const html = await detail(p, { ...stav, ...ma });
        assert.ok(html.includes(`action="/crm/pletarky/${p.id}/smazat" class="jen-zobrazeni" data-potvrdit="${text(cim)}`), `${popis}:${cim || ' bez ničeho'}`);
      }
    }
  });

  test('bez práva ke kontaktům odkaz na kontakt není', async () => {
    const html = await detail(plna, { user: uzivatel({ can: k => k !== 'crm.kontakty' }) });
    assert.ok(!html.includes('/crm/kontakty/kontakt01'));
  });

  test('akce: potvrzení e-mailu jen nepotvrzené, pozvánka s potvrzením, smazání s potvrzením', async () => {
    const potvrzena = await detail(plna);
    assert.ok(!potvrzena.includes('/potvrdit-email'), 'potvrzený e-mail už tlačítko nemá (vypnout nejde)');
    const nepotvrzena = await detail(prazdna);
    assert.match(nepotvrzena, /<form method="post" action="\/crm\/pletarky\/pletarka02\/potvrdit-email"[\s\S]*?data-potvrdit="[^"]*">\s*<button type="submit" class="btn btn-outline btn-sm">Potvrdit e-mail ručně<\/button>/);
    // Slevu zapíná jen potvrzení adresy v e-shopu, ruční potvrzení v One SEIL ne.
    assert.ok(!nepotvrzena.includes('zapne slevu'), 'ruční potvrzení neslibuje slevu');
    assert.ok(nepotvrzena.includes('Slevu v e-shopu to nezapne, tu zapíná jen potvrzení adresy v e-shopu.'));
    assert.ok(nepotvrzena.includes('Slevu 8 % zapíná jen potvrzení adresy v e-shopu'));

    // Pozvánka jen spolupracující pletařce (plna je Nespolupracuje).
    const spolupracujici = await detail({ ...plna, stav: 'spolupracuje' });
    assert.match(spolupracujici, /<form method="post" action="\/crm\/pletarky\/pletarka01\/pozvanka" data-potvrdit="Poslat na testovaci\.pletarka@pletarky-test\.cz e-mail s odkazem k nastavení hesla\?[^"]*">/);
    assert.ok(spolupracujici.includes('Poslat pozvánku k heslu'));

    assert.match(potvrzena, /<form method="post" action="\/crm\/pletarky\/pletarka01\/smazat" class="jen-zobrazeni" data-potvrdit="Smazat profil[^"]*Pletařka je vyřazená[^"]*">/);
    assert.ok(potvrzena.includes('>Smazat profil</button>'));
    const spolupracuje = await detail(prazdna);
    assert.match(spolupracuje, /data-potvrdit="Smazat profil pletařky\? Jestli má u sebe naši přízi, počkejte, až ji vrátí: s profilem zmizí i záznam o ní\. Zákaznický účet v e-shopu zůstane\. Akce nejde vrátit\."/);
    const poLhute = await detail(plna, { poLhute: true, ukazky });
    assert.match(poLhute, /data-potvrdit="Lhůta uchování uplynula\. Smazat profil celý i s ukázkami práce \(2\), bez záznamu\?/);
    assert.ok(poLhute.includes('badge badge-varovani">Po lhůtě'));
    // Po lhůtě jen smazání, posunout lhůtu nejde.
    assert.ok(poLhute.includes('Lhůta uchování uplynula 1. 11. 2028. Smažte profil (tlačítko Smazat profil), pletařka se pak může z účtu znovu registrovat.'));
    assert.ok(!poLhute.includes('posuňte'));
  });

  test('pozvánka: bez adresy, tajemství, spolupráce nebo aktivního účtu tlačítko řekne, proč nejde', async () => {
    const spolupracujici = { ...plna, stav: 'spolupracuje' };
    const html = await detail(spolupracujici, { prekazkaPozvanky: 'E-shop nemá tajemství pro volání e-shopu.' });
    assert.ok(!html.includes('/pozvanka"'), 'formulář pozvánky není');
    assert.ok(html.includes('Pozvánku k heslu teď poslat nejde.') && html.includes('E-shop nemá tajemství pro volání e-shopu.'));
    const vyrazena = await detail(plna);
    assert.ok(!vyrazena.includes('/pozvanka"'), 'Nespolupracuje: formulář pozvánky není');
    assert.ok(vyrazena.includes('Pozvánku k heslu teď poslat nejde.</strong> Pletařka nespolupracuje, pozvánka pro pletařky se jí neposílá. K zákaznickému účtu se dostane přes Zapomenuté heslo.'));
    const neaktivni = await detail({ ...spolupracujici, ucet_aktivni: false });
    assert.ok(!neaktivni.includes('/pozvanka"'));
    assert.ok(neaktivni.includes('Účet v e-shopu není registrovaný a aktivní.'));
  });

  test('hlášky: uloženo, výsledek pozvánky podle tónu, chyba', async () => {
    const html = await detail(plna, {
      ulozeno: 'Uloženo', error: 'IČO neprošlo kontrolou.', pozvanka: { ton: 'info', text: 'Heslo už má, pozvánka neodešla.' },
    });
    assert.match(html, /<div class="hlaska hlaska-ok jen-zobrazeni" role="status" data-hlaska>✓ Uloženo<\/div>/);
    assert.match(html, /<div class="hlaska hlaska-info jen-zobrazeni" role="status" data-hlaska>Heslo už má, pozvánka neodešla\.<\/div>/);
    assert.match(html, /<div class="hlaska hlaska-chyba" role="alert" data-hlaska>⚠ IČO neprošlo kontrolou\.<\/div>/);
    const chyba = await detail(plna, { pozvanka: { ton: 'chyba', text: 'E-shop neodpověděl včas.' } });
    assert.match(chyba, /class="hlaska hlaska-chyba jen-zobrazeni" role="alert" data-hlaska>E-shop neodpověděl včas\./);
  });

  test('záznam po odvolání souhlasu: bez formuláře a tužky, smazat jde až po lhůtě', async () => {
    const html = await detail(zaznamPoOdvolani);
    zkontrolujDetail(html, { formular: null });
    assert.ok(!html.includes('id="formPletarka"') && !html.includes('upravitelne'));
    assert.ok(!html.includes('/smazat"'), 'před lhůtou smazat nejde');
    assert.ok(!html.includes('/pozvanka"') && !html.includes('/potvrdit-email"') && !html.includes('/prilohy"'));
    assert.ok(html.includes('Profil smazán') && html.includes('Smazat ho půjde od 1. 11. 2028.'));
    const poLhute = await detail(zaznamPoOdvolani, { poLhute: true });
    assert.ok(poLhute.includes('>Smazat záznam</button>'));
    assert.match(poLhute, /data-potvrdit="Smazat záznam vyřazené pletařky\?/);
  });

  test('Nespolupracuje s rozpracovanou zakázkou: hláška, že ji dokončí; jinak žádná', async () => {
    const jedna = await detail(plna, { aktivniZakazky: 1 });
    assert.ok(jedna.includes('<div class="hlaska hlaska-info jen-zobrazeni">'));
    assert.ok(jedna.includes('Pletařka už nespolupracuje, ale má rozpracovanou zakázku.'));
    assert.ok(jedna.includes('Tu dokončí, nové poptávky ani slevu už nedostane. Profil půjde smazat, až bude poptávka hotová nebo zrušená.'));
    const dve = await detail(plna, { aktivniZakazky: 2 });
    assert.ok(dve.includes('Pletařka už nespolupracuje, ale má rozpracované zakázky (2).'));
    assert.ok(dve.includes('Ty dokončí, nové poptávky ani slevu už nedostane. Profil půjde smazat, až budou poptávky hotové nebo zrušené.'));
    for (const [popis, html] of [
      ['bez zakázky', await detail(plna, { aktivniZakazky: 0 })],
      ['bez údaje', await detail(plna)],
      ['spolupracuje', await detail(prazdna, { aktivniZakazky: 1 })],
      ['záznam po odvolání', await detail(zaznamPoOdvolani, { aktivniZakazky: 1 })],
    ]) {
      assert.ok(!html.includes('už nespolupracuje, ale má'), popis);
    }
  });

  // Historie oslovení: routa posílá `osloveni` jen s právem k Poptávkám (jinak
  // null) a jen poptávky v rozsahu uživatele (test/pletarky-ui.test.js).
  const osloveni = [
    { id: 21, stav: 'vybrana', cena_prace: 1500, termin: new Date('2027-01-20T00:00:00Z'), odeslano_at: new Date('2026-12-02T09:00:00Z'),
      created_at: new Date('2026-12-02T09:00:00Z'), poptavka_id: 'pop<1>', cislo: 'POP26-0007' },
    { id: 20, stav: 'chyba', cena_prace: null, termin: null, odeslano_at: null,
      created_at: new Date('2026-11-20T09:00:00Z'), poptavka_id: 'pop2', cislo: 'POP26-0003' },
  ];

  test('historie oslovení: bez práva k Poptávkám (null) karta není', async () => {
    for (const html of [await detail(plna), await detail(plna, { osloveni: null })]) {
      assert.ok(!html.includes('id="osloveni"') && !html.includes('Oslovení poptávkami'));
    }
  });

  test('historie oslovení: poptávka jako odkaz na kartu Pletařky, stav, cena, termín a kdy', async () => {
    const { STAVY_OSLOVENI } = await import('../src/pletarky-rozeslani.js');
    const html = await detail(plna, { osloveni, STAVY_OSLOVENI });
    const karta = html.slice(html.indexOf('id="osloveni"'));
    assert.ok(karta.includes('Oslovení poptávkami'));
    assert.ok(karta.includes('href="/ucetnictvi/poptavky/pop%3C1%3E#pletarky" class="mono">POP26-0007</a>'));
    assert.ok(karta.includes('href="/ucetnictvi/poptavky/pop2#pletarky"'));
    assert.match(karta, /badge badge-ok">Vybraná</);
    assert.match(karta, /badge badge-chyba">Neodešlo</);
    assert.match(karta, /<td class="num">\s*1\s500 Kč\s*<div class="sekundarni">termín <span class="plet-datum">20\. 1\. 2027<\/span><\/div>/);
    assert.ok(karta.includes('osloveno <span class="plet-datum">2. 12. 2026</span>'), 'kdy odešlo');
    assert.ok(karta.includes('osloveno <span class="plet-datum">20. 11. 2026</span>'), 'neodeslané: kdy vzniklo');
    assert.match(karta, /<td class="num">\s*–\s*<\/td>/, 'bez ceny a termínu pomlčka');
    assert.ok(karta.indexOf('POP26-0007') < karta.indexOf('POP26-0003'), 'pořadí od routy (nejnovější první)');
    // Záznam vyřazené pletařky historii oslovení neukazuje (jako historie poptávky).
    assert.ok(!(await detail(zaznamPoOdvolani, { osloveni, STAVY_OSLOVENI })).includes('id="osloveni"'), 'i když routa pošle oslovení');
  });

  test('historie oslovení: prázdná podle rozsahu uživatele', async () => {
    const jen = await detail(plna, { osloveni: [], user: uzivatel({ can: (k) => k !== 'ucetnictvi.poptavky-vse' }) });
    assert.ok(jen.includes('Zatím ji žádná poptávka neoslovila (z poptávek, které vidíte).'));
    const vse = await detail(plna, { osloveni: [] });
    assert.ok(vse.includes('Zatím ji žádná poptávka neoslovila.'));
  });

  test('ruční potvrzení e-mailu: nápověda řekne, že bez potvrzení poptávky nechodí', async () => {
    const html = await detail(prazdna);
    assert.ok(html.includes('Bez potvrzení tady nedostane poptávky.'));
  });
});

// Podmínky spolupráce: `podminky` posílá routa z podminkyVCrm() (src/pletarky-karta.js).
describe('podmínky spolupráce na detailu pletařky', () => {
  const SOUHLAS = { verze: '2027-01-10', potvrzeno: new Date('2027-01-14T23:30:00Z'), prohlaseni: true, prohlaseniDo: '2028-01-15' };
  const podminky = (prepis = {}) => ({ souhlas: null, chybi: true, odkaz: 'https://dilna.pletarky-test.cz/podminky-pletarek', zneni: [], poSouhlasu: false, bezPotvrzeni: {}, ...prepis });
  const FORMULAR = '/podminky';
  /** Text karty Podmínky spolupráce bez značek, formulář zvlášť. */
  const karta = (html) => dekoduj(html.slice(html.indexOf('id="podminky"'), html.indexOf('id="souhlas-z-emailu"')).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  const pole = (f) => [...f.html.matchAll(/<(?:input|select)\b[^>]*\bname="(\w+)"/g)].map((m) => m[1]);
  const potvrzeni = (f) => dekoduj(/data-potvrdit="([^"]*)"/.exec(f.html)[1]);

  test('karta jen u e-shopu s pletařkami; záznam vyřazené pletařky ji nemá', async () => {
    for (const html of [await detail(plna), await detail(plna, { podminky: null })]) {
      assert.ok(!html.includes('id="podminky"') && !html.includes('souhlas-z-emailu'));
    }
    assert.ok((await detail(plna, { podminky: podminky() })).includes('id="podminky"'));
  });

  test('poslední souhlas a jeho znění; prohlášení o práci bez IČO jen u pletařky bez IČO', async () => {
    assert.match(karta(await detail(plna, { podminky: podminky() })), /Poslední souhlas Zatím neodsouhlasila/);

    // 23.30 UTC je v Praze už další den.
    const sIco = karta(await detail(plna, { podminky: podminky({ souhlas: SOUHLAS, chybi: false }) }));
    assert.match(sIco, /Poslední souhlas 15\. 1\. 2027/);
    assert.match(sIco, /Znění podmínek ze dne 10\. 1\. 2027/);
    assert.ok(!sIco.includes('Prohlášení'), 'živnostnice prohlášení nedává');

    const bezIco = async (souhlas, chybi) => detail(prazdna, { podminky: podminky({ souhlas: { ...SOUHLAS, ...souhlas }, chybi }) });
    const plati = await bezIco({}, false);
    assert.match(karta(plati), /Prohlášení o práci bez IČO Platí do 15\. 1\. 2028/);
    assert.ok(!plati.slice(plati.indexOf('id="podminky"')).includes('pole-varovani'));
    const proslo = await bezIco({ prohlaseniDo: '2026-12-01' }, true);
    assert.match(karta(proslo), /Prohlášení o práci bez IČO Platilo do 1\. 12\. 2026/);
    assert.ok(proslo.slice(proslo.indexOf('id="podminky"')).includes('pole-varovani'), 'prošlé prohlášení je vidět na první pohled');
    assert.match(karta(await bezIco({ prohlaseni: false, prohlaseniDo: null }, true)), /Prohlášení o práci bez IČO Chybí/);
  });

  test('souhlas z e-mailu: sbalený, mimo režim úprav, nic není předem vyplněné ani zaškrtnuté', async () => {
    const html = await detail(plna, { podminky: podminky({ souhlas: SOUHLAS, chybi: false }), rezimUprav: true });
    const f = formular(html, FORMULAR);
    assert.equal(f.akce, '/crm/pletarky/pletarka01/podminky');
    assert.equal(f.otevreny, false);
    assert.deepEqual(f.hodnoty, { verze_den: '', kdy: '' });
    assert.ok(!f.html.includes('checked') && !f.html.includes(' form="'), 'formulář záznamu se s ním neplete');
    assert.match(html, /<div class="plet-cela jen-zobrazeni">\s*<p class="form-hint plet-prekazka">Podmínky odsouhlasí pletařka v účtu, než pošle nabídku\. Když souhlas pošle e-mailem, zapište ho tady\.<\/p>\s*<details class="pop-prevod plet-novy-stitek" id="souhlas-z-emailu" >/);
    assert.ok(html.includes('<summary class="btn btn-outline btn-sm">Zapsat souhlas z e-mailu…</summary>'));
    // Se zaškrtnutím všeho projde, bez některého ho prohlížeč nepustí.
    assert.deepEqual(pole(f), ['verze_den', 'kdy', 'podminky', 'vlastnictvi']);
    for (const m of f.html.matchAll(/<input\b[^>]*>/g)) assert.match(m[0], /\brequired\b/, m[0]);
    assert.equal((f.html.match(/max="2026-12-07"/g) || []).length, 2, 'znění ani e-mail nejsou z budoucnosti');
  });

  test('pletařka bez IČO potvrzuje i prohlášení z bodu 13.2', async () => {
    const f = formular(await detail(prazdna, { podminky: podminky() }), FORMULAR);
    assert.deepEqual(pole(f), ['verze_den', 'kdy', 'podminky', 'vlastnictvi', 'prohlaseni']);
    assert.ok(f.html.includes('potvrzuje prohlášení z bodu 13.2 (práce bez IČO)'));
    assert.match(f.html, /<input type="checkbox" name="prohlaseni" value="1" required>/);
  });

  test('znění na výběr z těch, která už někdo odsouhlasil v účtu, nebo jiné datum; odkaz na stránku podmínek', async () => {
    const html = await detail(plna, { podminky: podminky({ zneni: ['2027-02-01', '2027-01-10'] }) });
    const f = formular(html, FORMULAR);
    assert.deepEqual(pole(f).slice(0, 3), ['verze', 'verze_den', 'kdy']);
    const volby = [...f.html.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)</g)].map((m) => [m[1], m[2], m[3].trim()]);
    assert.deepEqual(volby, [['', '', 'Vyberte'], ['2027-02-01', '', 'ze dne 1. 2. 2027'], ['2027-01-10', '', 'ze dne 10. 1. 2027'], ['jine', '', 'jiné datum']]);
    assert.match(f.html, /<select name="verze"[^>]* required>/);
    assert.ok(!/name="verze_den"[^>]*required/.test(f.html), 'datum ručně je povinné, jen když není z čeho vybrat');
    const bezVyberu = formular(await detail(plna, { podminky: podminky() }), FORMULAR).html;
    assert.ok(f.html.includes('plet-jine-zneni') && !bezVyberu.includes('plet-jine-zneni'), 'pole pro jiné datum se skrývá, jen když je co vybrat');
    assert.ok(f.html.includes('<a href="https://dilna.pletarky-test.cz/podminky-pletarek" target="_blank" rel="noopener">Otevřít podmínky na webu</a>'));
    assert.ok(!formular(await detail(plna, { podminky: podminky({ odkaz: '' }) }), FORMULAR).html.includes('Otevřít podmínky na webu'));
    assert.ok(formular(await detail(plna, { podminky: podminky({ odkaz: 'https://dilna.pletarky-test.cz/"><b>x' }) }), FORMULAR).html.includes('&#34;&gt;&lt;b&gt;x'), 'adresa z nastavení se escapuje');
  });

  test('potvrzení řekne následek: kopie e-mailem a závazné potvrzení zakázky, která na souhlas čeká', async () => {
    const DATUM = 'Zapsat souhlas? Zkontrolujte datum znění: musí být stejné jako na stránce podmínek, není to den jejího e-mailu. ';
    const bez = potvrzeni(formular(await detail(plna, { podminky: podminky() }), FORMULAR));
    assert.equal(bez, `${DATUM}Pletařce odejde e-mail s kopií, co a kdy odsouhlasila. Zapsaný souhlas nejde smazat.`);
    const ceka = potvrzeni(formular(await detail(plna, { podminky: podminky({ poSouhlasu: true }) }), FORMULAR));
    assert.equal(ceka, `${DATUM}Pletařce odejde e-mail s kopií, co a kdy odsouhlasila. `
      + 'Hned potom jí odejde i závazné potvrzení zakázky, která na souhlas čeká, a vznikne smlouva. Zapsaný souhlas nejde smazat.');
  });

  test('co neprošlo, je otevřené s hláškou a vyplněnými údaji', async () => {
    const hodnoty = { verze: 'jine', verze_den: '2026-12-05', kdy: '"><b>x', podminky: '1', vlastnictvi: '', prohlaseni: '1' };
    const html = await detail(prazdna, { podminky: podminky({ zneni: ['2027-01-10'] }), souhlasFormular: { hodnoty, chyba: 'Vyplňte den <b>e-mailu</b>.' } });
    const f = formular(html, FORMULAR);
    assert.equal(f.otevreny, true);
    assert.equal(alert(html.slice(html.indexOf('id="souhlas-z-emailu"'))), '⚠ Vyplňte den <b>e-mailu</b>.');
    assert.deepEqual(f.hodnoty, { verze: 'jine', verze_den: '2026-12-05', kdy: '"><b>x', podminky: '1', prohlaseni: '1' });
    assert.ok(!html.includes('"><b>x'), 'vyplněné se escapuje');
    const vybrane = formular(await detail(prazdna, { podminky: podminky({ zneni: ['2027-02-01', '2027-01-10'] }), souhlasFormular: { hodnoty: { ...hodnoty, verze: '2027-01-10', verze_den: '' }, chyba: 'x' } }), FORMULAR);
    assert.equal(vybrane.hodnoty.verze, '2027-01-10', 'vybrané znění zůstane');
  });

  test('formulář štítku: zakázka zaplacená bez závazného potvrzení řekne předem proč, nic nezakáže', async () => {
    const stitekZakazky = [{ id: 'p1', cislo: 'POP26-0007' }, { id: 'p2', cislo: 'POP26-0009' }];
    const stitekZaklad = { stitekZakazky, stitekPrekazka: null };
    const veta = 'Závazné potvrzení ještě neodešlo: chybí souhlas s podmínkami.';
    const formularStitku = (html) => formular(html, '/stitky');
    const s = formularStitku(await detail(prazdna, { ...stitekZaklad, podminky: podminky({ bezPotvrzeni: { p2: veta } }) }));
    assert.ok(s.html.includes(`<small class="form-hint plet-varovani">POP26-0009: ${veta}</small>`));
    assert.equal((s.html.match(/plet-varovani/g) || []).length, 1);
    assert.match(s.html, /<button type="submit"(?![^>]*disabled)/, 'štítek vytvořit jde');
    for (const jine of [null, podminky()]) {
      assert.ok(!formularStitku(await detail(prazdna, { ...stitekZaklad, podminky: jine })).html.includes('plet-varovani'));
    }
  });
});

// ── Seznam ─────────────────────────────────────────────────────

const radky = [
  { id: 'pletarka01', contact_id: 'kontakt01', shop_id: 7, stav: 'spolupracuje', email_overen_at: new Date('2026-11-02T09:15:00Z'),
    dovednosti: ['svetry', 'saly'], kapacita: '4+', region: 'Vysočina', registrovana_at: new Date('2026-11-30T23:30:00Z'),
    smazat_po: new Date('2028-11-30T00:00:00Z'), profil_smazan_at: null, zdroj: 'formular-novy',
    email: 'prvni@pletarky-test.cz', jmeno: 'První', prijmeni: '<b>Pletařka</b>', telefon: '', ma_heslo: true, ucet_aktivni: true,
    eshop_nazev: 'Dílna Vlněnka (test)', nakupy_objednavek: 2, nakupy_sleva: 340 },
  { id: 'pletarka 02', contact_id: 'kontakt02', shop_id: 7, stav: 'nespolupracuje', email_overen_at: null,
    dovednosti: [], kapacita: '', region: '', registrovana_at: new Date('2024-11-01T10:00:00Z'),
    smazat_po: new Date('2026-11-01T00:00:00Z'), profil_smazan_at: new Date('2026-11-05T10:00:00Z'), zdroj: 'import',
    email: 'druha@pletarky-test.cz', jmeno: '', prijmeni: '', telefon: '', ma_heslo: false, ucet_aktivni: true,
    eshop_nazev: 'Dílna Vlněnka (test)', nakupy_objednavek: 0, nakupy_sleva: 0 },
];
const POCTY = { nove: 1, spolupracuje: 1, nespolupracuje: 1, 'ke-smazani': 1, vse: 2 };
const FILTRY = { dovednost: '', kapacita: '', region: '', nakupy: false, hledani: '' };

function seznam(prepis = {}) {
  const tab = prepis.tab ?? 'vse';
  return vykresliStranku('crm/pletarky', {
    pageTitle: 'Pletařky', currentPath: '/crm/pletarky',
    pletarky: radky, pocty: POCTY, tab, filtry: FILTRY, total: POCTY[tab],
    strany: strankovani({ cesta: '/crm/pletarky', query: { tab }, celkem: POCTY[tab], zachovat: ['tab'] }),
    eshopy: [{ id: 7, name: 'Dílna Vlněnka (test)', slug: 'dilna-test', active: true }], dnes: '2026-12-07',
    DOVEDNOSTI, KAPACITY, STAVY_PLETAREK, ZALOZKY_PLETAREK, NOVE_DNI, NAKUPY_DNI, LIMITY_PLETARKY,
    smazano: false, novaPletarka: null,
    ...prepis,
  });
}

describe('seznam pletařek', () => {
  test('záložky s počty, sloupce z plánu a řádek jako odkaz', async () => {
    const html = await seznam();
    assert.match(html, /<nav class="tabs" aria-label="Pletařky podle stavu">/);
    for (const [klic, popisek] of ZALOZKY_PLETAREK) {
      assert.ok(html.includes(`${popisek} <span class="tab-pocet">${POCTY[klic]}</span>`), `záložka ${klic} s počtem`);
    }
    assert.ok(html.includes('href="/crm/pletarky"'), 'výchozí záložka bez parametru');
    assert.ok(html.includes('href="/crm/pletarky?tab=ke-smazani"'));
    const hlavicky = [...html.matchAll(/<th\b[^>]*>(?:<span[^>]*>)?([^<]+)/g)].map(m => m[1].trim());
    assert.deepEqual(hlavicky, ['Jméno', 'Region', 'Dovednosti', 'Kapacita', 'Stav', 'Heslo', 'E-mail potvrzen', 'Registrace', 'Nákupy se slevou']);
    assert.ok(html.includes('<tr data-href="/crm/pletarky/pletarka01">'));
    assert.ok(html.includes('<a href="/crm/pletarky/pletarka01" class="radek-odkaz">První &lt;b&gt;Pletařka&lt;/b&gt;</a>'), 'jméno se escapuje');
    assert.ok(html.includes('/crm/pletarky/pletarka%2002'), 'id se v adrese kóduje');
    assert.ok(html.includes('Svetry, Šály a nákrčníky'));
    assert.ok(html.includes('4 a více'));
    assert.ok(html.includes('badge badge-ok">Spolupracuje'));
    assert.ok(html.includes('340 Kč<br><span class="plet-pocet">2 objednávky</span>'), 'nákupy se slevou: součet slevy a počet objednávek');
    assert.ok(html.includes('1. 12. 2026'), 'registrace podle pražského dne');
    assert.ok(html.includes('>Profil smazán</span>'), 'záznam po odvolání má vlastní odznak');
    assert.ok(html.includes('Po lhůtě'), 'po lhůtě uchování');
    assert.ok(html.includes('druha@pletarky-test.cz'), 'bez jména e-mail');
  });

  test('filtry: dovednost, kapacita, region, nové s nákupem a hledání drží hodnoty', async () => {
    const html = await seznam({ filtry: { dovednost: 'cepice', kapacita: '1', region: 'Brno', nakupy: true, hledani: 'Test "x"' } });
    assert.match(html, /<option value="cepice" selected>Čepice<\/option>/);
    assert.match(html, /<option value="1" selected>1 kus měsíčně<\/option>/);
    assert.ok(html.includes('name="region" value="Brno"'));
    assert.match(html, /name="nakupy" value="1" checked/);
    assert.ok(html.includes(`Nové (${NOVE_DNI} dní) s nákupem`));
    assert.ok(html.includes('value="Test &#34;x&#34;"') || html.includes('value="Test &quot;x&quot;"'), 'hledání se escapuje');
    assert.ok(html.includes('Zrušit filtr'));
    assert.ok(html.includes('odpovídá filtru') || html.includes('odpovídají filtru'));
  });

  test('prázdné stavy podle záložky a filtru', async () => {
    const nove = await seznam({ tab: 'nove', pletarky: [] });
    assert.ok(nove.includes(`Za posledních ${NOVE_DNI} dní se žádná pletařka neregistrovala`));
    assert.ok(nove.includes('<td colspan="9">'));
    const smazat = await seznam({ tab: 'ke-smazani', pletarky: [] });
    assert.ok(smazat.includes('Nic ke smazání'));
    const filtr = await seznam({ pletarky: [], filtry: { ...FILTRY, region: 'Nikde' } });
    assert.ok(filtr.includes('Filtru neodpovídá žádná pletařka'));
  });

  test('modal ručního založení: povinný e-mail, jméno a „Jak a kdy dala souhlas“, e-shop skrytě', async () => {
    const html = await seznam();
    assert.ok(html.includes('data-modal-open="modalNovaPletarka"'));
    assert.match(html, /<div class="modal-backdrop" id="modalNovaPletarka">/, 'bez chyby zavřený');
    assert.match(html, /<form method="post" action="\/crm\/pletarky\/vytvorit" autocomplete="off" id="formNovaPletarka">/);
    assert.ok(html.includes('<input type="hidden" name="eshop" value="7">'), 'jediný e-shop s pletařkami se nevybírá');
    assert.match(html, /<label class="form-label required" for="npSouhlas">Jak a kdy dala souhlas<\/label>\s*<textarea name="souhlas_text" id="npSouhlas"[^>]*required/);
    assert.match(html, /<input type="date" name="souhlas_den" id="npSouhlasDen" class="form-control" max="2026-12-07" required value="2026-12-07">/);
    assert.match(html, /<input type="email" name="email" id="npEmail"[^>]*required/);
    assert.match(html, /<input type="text" name="jmeno" id="npJmeno"[^>]*required/);
    for (const name of ['prijmeni', 'telefon', 'kapacita', 'region', 'zkusenost', 'o_sobe', 'ico', 'firma_ares', 'vydejni_misto_id', 'vydejni_misto', 'poznamka_obsluhy']) {
      assert.match(html, new RegExp(`name="${name}"`), `pole ${name}`);
    }
    assert.equal((html.match(/<input type="checkbox" name="dovednosti"/g) || []).length, DOVEDNOSTI.length);
    assert.ok(!/<form\b[^>]*>(?:(?!<\/form>)[\s\S])*<form\b/.test(html), 'formuláře se nevnořují');
  });

  test('modal po chybě: otevřený, s hláškou a vyplněnými údaji', async () => {
    const html = await seznam({
      novaPletarka: {
        chyba: 'IČO neprošlo kontrolou.',
        hodnoty: { eshop: '7', email: 'nova@pletarky-test.cz', jmeno: 'Nová "Pletařka"', prijmeni: '', telefon: '', kapacita: '2-3',
          region: 'Praha', zkusenost: '', o_sobe: 'A\nB', ico: '11111111', firma_ares: '', vydejni_misto_id: '', vydejni_misto: '',
          souhlas_text: 'telefonicky 7. 12. 2026', souhlas_den: '2026-12-05', poznamka_obsluhy: '', dovednosti: ['ponozky'] },
      },
    });
    assert.match(html, /<div class="modal-backdrop open" id="modalNovaPletarka">/);
    assert.ok(html.includes('Pletařka se nezaložila: IČO neprošlo kontrolou.'));
    assert.ok(html.includes('value="nova@pletarky-test.cz"'));
    assert.ok(html.includes('value="Nová &#34;Pletařka&#34;"') || html.includes('value="Nová &quot;Pletařka&quot;"'));
    assert.match(html, /<option value="2-3" selected>2-3 kusy<\/option>/);
    assert.ok(html.includes('>telefonicky 7. 12. 2026</textarea>'));
    assert.ok(html.includes('value="2026-12-05"'));
    assert.match(html, /name="dovednosti" value="ponozky" checked/);
    assert.ok(html.includes("document.body.style.overflow = 'hidden'"));
  });

  test('bez e-shopu s pletařkami modal vysvětlí proč a formulář nemá', async () => {
    const html = await seznam({ eshopy: [] });
    assert.ok(!html.includes('action="/crm/pletarky/vytvorit"'));
    assert.ok(html.includes('výrobními kroky poptávek'));
  });

  test('smazaný profil: hláška na seznamu', async () => {
    const html = await seznam({ smazano: true });
    assert.ok(html.includes('Profil pletařky byl smazán i s ukázkami práce a pracemi z účtu. Zákaznický účet v e-shopu zůstal.'));
  });
});
