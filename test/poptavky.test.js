// Přijaté poptávky (Účetnictví → Poptávky → Přijaté poptávky): jádro src/poptavky.js
// a sekce v administraci.
//
// Část A jde bez serveru i databáze: čištění vstupu, stavy, lhůty, řádky
// nabídky a šablony seznamu a detailu (dva režimy úprav vedle sebe, každý
// zapisovaný sloupec má pole, text od zákazníka je escapovaný). Část B jede
// proti běžícímu serveru a lokální databázi: ruční založení s fotkou,
// opakované založení se stejným klíčem, Uložit beze změny, nabídka a její
// zámek po objednávce, CRM, přílohy s právem a bez něj, hledání a smazání
// i se soubory na disku; rozeslanou poptávku, na kterou pletařka čeká nebo
// ji plete, jde smazat až po zrušení (oslovení se zruší v témže uložení).
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/poptavky.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { vykresliStranku, zkontrolujDetail, hodnotyFormulare } from './pomocnici/render.js';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, verejne, idZAdresy as idZVerejneAdresy } from './pomocnici/verejne.js';
import { bezOdmen } from './pomocnici/odmeny.js';
import {
  STAVY_POPTAVEK, VYROBNI_STAVY, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, KATEGORIE_PRILOH_POPTAVKY, KATEGORIE_FOTEK_KUSU, LIMITY,
  stavyProEshop, posunStavu, pridejMesice, smazatPoPoZprave, normalizujPoptavku, typSouboru, bezpecnaUrl,
  zalozPoptavku,
} from '../src/poptavky.js';
import { eshopLzeMenit, ridiSeNabidkou, JAZYKY } from '../src/routes/poptavky.js';
import { CESTA_NABIDEK, PREKAZKY_ZALOZENI } from '../src/nabidky.js';
import { sestavRetez } from '../src/navazane-doklady.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { registrujUcetEshopu, zalozPletarku, nastavStav, smazatPletarku } from '../src/pletarky.js';
import { STAVY_OSLOVENI } from '../src/pletarky-rozeslani.js';
import { sVzhledem } from '../src/eshop-vzhled.js';
import { strankovani } from '../src/strankovani.js';
import { jenDatum, prazskeDatum } from '../src/prazsky-cas.js';

const CESTA = '/ucetnictvi/poptavky';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const naDisku = (soubor) => existsSync(path.join(MEDIA_DIR, path.basename(soubor)));

// ── A) bez serveru ──────────────────────────────────────────

// Průchod stránkami shodu v klíči řazení odhalí jen náhodou, proto kontrola zdroje.
test('stránkovaný seznam poptávek řadí až po jednoznačný sloupec', () => {
  const zdroj = readFileSync(new URL('../src/poptavky.js', import.meta.url), 'utf8');
  const nalezy = [...zdroj.matchAll(/ORDER BY ([^`]*?)\s+LIMIT \$\{[^}]+\} OFFSET/g)];
  assert.equal(nalezy.length, 1, 'jeden stránkovaný dotaz');
  for (const [, razeni] of nalezy) assert.match(razeni, /\.id( DESC)?$/, razeni);
});

describe('stavy a lhůty', () => {
  test('automatická změna stavu jde jen dopředu a uzavřenou poptávku nechá', () => {
    assert.equal(posunStavu('nova', 'nabidka_odeslana'), 'nabidka_odeslana');
    assert.equal(posunStavu('objednana', 'nabidka_odeslana'), 'objednana', 'zpátky ne');
    assert.equal(posunStavu('prize_odeslana', 'objednana'), 'prize_odeslana');
    assert.equal(posunStavu('hotova', 'objednana'), 'hotova');
    assert.equal(posunStavu('zrusena', 'objednana'), 'zrusena', 'zrušenou neoživí ani objednávka');
    assert.equal(posunStavu('nova', 'neznamy'), 'nova');
  });

  test('výrobní kroky nabízí jen e-shop, který je má', () => {
    const bez = stavyProEshop({ vyrobni_kroky: false }).map(s => s[0]);
    assert.ok(![...VYROBNI_STAVY].some(k => bez.includes(k)));
    assert.equal(stavyProEshop({ vyrobni_kroky: true }).length, STAVY_POPTAVEK.length);
    assert.deepEqual(stavyProEshop(null).map(s => s[0]), bez);
  });

  test('přičtení měsíců drží konec měsíce a bere i hodnotu sloupce DATE', () => {
    assert.equal(pridejMesice('2026-12-04', 12), '2027-12-04');
    assert.equal(pridejMesice('2026-01-31', 1), '2026-02-28');
    assert.equal(pridejMesice('2028-01-31', 1), '2028-02-29');
    assert.equal(pridejMesice(new Date('2026-12-04T00:00:00Z'), 1), '2027-01-04');
    assert.equal(pridejMesice('nesmysl', 1), null);
  });

  test('odeslaná nabídka lhůtu prodlouží, nikdy nezkrátí, poptávku s objednávkou nechá', () => {
    assert.equal(smazatPoPoZprave(new Date('2027-01-10T00:00:00Z'), '2026-12-04', 12), '2027-12-04');
    assert.equal(smazatPoPoZprave('2030-01-01', '2026-12-04', 12), '2030-01-01');
    assert.equal(smazatPoPoZprave(null, '2026-12-04', 12), null);
  });
});

describe('čištění poptávky', () => {
  test('přísný režim: jméno nebo firma, e-mail nebo telefon, platný e-mail a IČO', () => {
    assert.deepEqual(normalizujPoptavku({}).chyby, { kontakt: 'kontakt', jmeno: 'jmeno' });
    assert.deepEqual(normalizujPoptavku({ firma: 'Alfa', telefon: '777' }).chyby, {});
    assert.equal(normalizujPoptavku({ jmeno: 'A', email: 'bez-zavinace' }).chyby.email, 'email');
    assert.equal(normalizujPoptavku({ jmeno: 'A', email: 'a@b.cz', ico: '12345678' }).chyby.ico, 'ico');
    assert.equal(normalizujPoptavku({ jmeno: 'A'.repeat(LIMITY.jmeno + 1), email: 'a@b.cz' }).chyby.jmeno, 'dlouhe');
    assert.equal(normalizujPoptavku({ jmeno: 'A', email: 'a@b.cz', polozky: [{ nazev: 'X', pocet: 0 }] }).chyby.polozky, 'polozky');
  });

  test('mírný režim nic neodmítne kvůli maličkosti a řekne, co upravil', () => {
    const { data, chyby, upozorneni } = normalizujPoptavku({
      jmeno: 'Jana\nNováková', email: 'spatny e-mail', telefon: '777 123 456', ico: '12345678',
      zprava: 'x'.repeat(LIMITY.zprava + 5), zdrojUrl: 'javascript:alert(1)', jazyk: 'EN',
      polozky: [{ nazev: 'Dobrá', pocet: 2, cenaZaKus: 149.4 }, { nazev: '', pocet: 1 }, { nazev: 'Zlá', pocet: 1.5 }],
    }, { mirne: true });
    assert.deepEqual(chyby, {});
    assert.equal(data.jmeno, 'Jana Nováková', 'zalomení v jednořádkovém poli je mezera');
    assert.equal(data.email, '');
    assert.ok(data.udaje.some(u => u.klic === 'email_neplatny' && u.hodnota === 'spatny e-mail'), 'vadný e-mail zůstal v údajích');
    assert.ok(data.udaje.some(u => u.klic === 'ico_neplatne'));
    assert.equal(data.ico, '');
    assert.equal(data.zprava.length, LIMITY.zprava);
    assert.equal(data.zdrojUrl, '');
    assert.equal(data.jazyk, 'en');
    assert.deepEqual(data.polozky, [{ sku: '', nazev: 'Dobrá', pocet: 2, cenaZaKus: 149, poznamka: '' }]);
    assert.ok(upozorneni.length >= 5, upozorneni.join(' | '));
  });

  test('mírný režim odmítne jen poptávku, na kterou nejde odpovědět', () => {
    assert.deepEqual(normalizujPoptavku({ jmeno: 'Jana' }, { mirne: true }).chyby, { kontakt: 'kontakt' });
    assert.deepEqual(normalizujPoptavku({ email: 'a@b.cz' }, { mirne: true }).chyby, {}, 'bez jména projde');
  });

  test('řídicí znaky a obrácení směru textu zmizí, uvozovky zůstanou', () => {
    const { data } = normalizujPoptavku({ jmeno: 'Ja\u0007na‮ „Nová“', email: 'a@b.cz', zprava: 'řádek 1\r\nřádek 2\u0000' });
    assert.equal(data.jmeno, 'Jana „Nová“');
    assert.equal(data.zprava, 'řádek 1\nřádek 2');
  });

  test('pole z formuláře (?a=1&a=2) se bere první a název se složí sám', () => {
    const { data } = normalizujPoptavku({ jmeno: ['Petr', 'Pavel'], email: 'p@b.cz', typ: 'Konzultace' });
    assert.equal(data.jmeno, 'Petr');
    assert.equal(data.nazev, 'Konzultace: Petr');
    assert.equal(normalizujPoptavku({ firma: 'Alfa a.s.', telefon: '1' }).data.nazev, 'Poptávka: Alfa a.s.');
  });

  test('nad limit řádků a údajů se nic neztratí', () => {
    const polozky = Array.from({ length: LIMITY.polozek + 3 }, (_, i) => ({ nazev: `Řádek ${i}`, pocet: 1, cenaZaKus: 1 }));
    const udaje = Array.from({ length: LIMITY.udaju + 4 }, (_, i) => ({ klic: `k${i}`, popisek: `Údaj ${i}`, hodnota: `h${i}` }));
    const { data, upozorneni } = normalizujPoptavku({ email: 'a@b.cz', polozky, udaje }, { mirne: true });
    assert.equal(data.polozky.length, LIMITY.polozek);
    assert.ok(data.udaje.find(u => u.klic === 'dalsi_polozky').hodnota.includes(`Řádek ${LIMITY.polozek + 2}`));
    assert.ok(data.udaje.find(u => u.klic === 'dalsi_udaje').hodnota.includes(`Údaj ${LIMITY.udaju + 3}: h${LIMITY.udaju + 3}`));
    assert.equal(upozorneni.length, 2);
  });

  test('typ přílohy podle prvních bajtů, adresa jen http(s)', () => {
    assert.equal(typSouboru(PNG), 'image/png');
    assert.equal(typSouboru(Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(12)])), 'image/jpeg');
    assert.equal(typSouboru(Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ', 'latin1')), 'image/webp');
    assert.equal(typSouboru(Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1')), 'application/pdf');
    assert.equal(typSouboru(Buffer.from('<html><script>alert(1)</script>')), null);
    assert.equal(typSouboru(Buffer.from('krátký')), null);
    assert.equal(bezpecnaUrl('https://www.dilnavlnenka.cz/upleteme-za-vas?x=1'), 'https://www.dilnavlnenka.cz/upleteme-za-vas?x=1');
    assert.equal(bezpecnaUrl('javascript:alert(1)'), '');
    assert.equal(bezpecnaUrl('ftp://example.com/'), '');
  });
});

// Parser řádků nabídky je v src/nabidky.js, testuje ho test/nabidky.test.js.
describe('e-shop poptávky', () => {
  test('e-shop jde změnit jen u ruční poptávky nebo poptávky bez e-shopu, a jen bez objednávky', () => {
    assert.equal(eshopLzeMenit({ zdroj: 'rucne', shop_id: 2, shop_order_id: null }), true);
    assert.equal(eshopLzeMenit({ zdroj: 'eshop', shop_id: 2, shop_order_id: null }), false);
    assert.equal(eshopLzeMenit({ zdroj: 'formular', shop_id: null, shop_order_id: null }), true);
    assert.equal(eshopLzeMenit({ zdroj: 'rucne', shop_id: 2, shop_order_id: 'o1' }), false);
    assert.equal(eshopLzeMenit({ zdroj: 'rucne', shop_id: 2, shop_order_id: null }, [{ stav: 'odeslana' }]), false,
      'zákazník dostal nabídku za dosavadní e-shop');
  });
});

// ── Šablony bez serveru ─────────────────────────────────────

const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });
const DILNA = sVzhledem({ id: 2, slug: 'dilnavlnenka', name: 'Dílna Vlněnka', active: true, color_primary: '#B5536B', logo_mark_url: '' });

// name= polí, která POST /ucetnictvi/poptavky/:id zapisuje. E-shop jen u ruční
// poptávky nebo poptávky bez e-shopu, zprávu jen u ruční, lhůtu jen bez objednávky.
const SLOUPCE = ['jmeno', 'firma', 'ico', 'jazyk', 'email', 'telefon', 'typ', 'nazev', 'stav', 'vyrizuje', 'zhotovitel', 'smazat_po', 'poznamka_obsluhy'];
const CHYBA_CENY = 'Cena za práci musí být celé číslo v korunách od 1 do 100 000.';

function poptavka(prepis = {}) {
  return {
    id: 'pop1', cislo: 'POP26-0007', shop_id: 2, zdroj: 'eshop', typ: 'Upletení', nazev: 'Svetr: <b>Jana</b>', stav: 'nova',
    jmeno: 'Jana <i>N</i>', email: 'jana@example.invalid', telefon: '+420 777 000 111', firma: '', ico: '', jazyk: 'cs',
    zprava: 'Dobrý den <script>alert(1)</script>', udaje: [{ klic: 'druh', popisek: 'Co <u>uplést</u>', hodnota: 'Svetr <img src=x onerror=alert(1)>' }],
    zdroj_url: 'javascript:alert(1)', souhlas_text: 'Souhlasím <b>', souhlas_at: new Date('2026-12-01T10:00:00Z'),
    crm_contact_id: null, crm_company_id: null, vyrizuje: null, zhotovitel: '', nabidka_text: 'Text <b>nabídky</b>',
    nabidka_plati_do: null, nabidka_odeslana_at: null, poznamka_obsluhy: 'Zavolat\n', smazat_po: new Date('2027-12-01T00:00:00Z'),
    shop_order_id: null, prijato_at: new Date('2026-12-01T10:00:00Z'),
    eshop_nazev: 'Dílna Vlněnka', eshop_slug: 'dilnavlnenka', eshop_aktivni: true, vyrobni_kroky: true, uchovani_mesicu: 12,
    kontakt_jmeno: null, kontakt_prijmeni: null, kontakt_email: null, crm_firma: null,
    objednavka_cislo: null, objednavka_stav: null, vyrizuje_jmeno: null, vyrizuje_prijmeni: null, vyrizuje_public_id: null,
    ...prepis,
  };
}

function detail({ poptavka: p = {}, nabidky = [], ...prepis } = {}) {
  const radek = poptavka(p);
  const smiNabidky = prepis.smiNabidky ?? true;
  // Karta Navázané doklady jako z routy (retezDokladu), jen bez databáze.
  const order = radek.shop_order_id ? {
    id: radek.shop_order_id, order_number: radek.objednavka_cislo, status: radek.objednavka_stav,
    payment_method: 'Bankovní převod', total_price: 378, created_at: new Date('2026-12-03T10:00:00Z'),
  } : null;
  const retez = sestavRetez({ poptavka: radek, nabidky: [...nabidky].reverse(), order }, {
    prava: { poptavka: true, nabidky: smiNabidky, objednavka: true, faktury: true }, kotva: { poptavkaId: radek.id },
  });
  return vykresliStranku('accounting/poptavka', {
    poptavka: radek,
    polozky: [{ id: 1, poradi: 0, sku: 'MER-1', nazev: 'Příze <b>', pocet: 2, cena_za_kus: 189, poznamka: '' }],
    soubory: [{ id: 41, path: 'poptavka-0123456789abcdef_1.png', original_name: 'predloha <x>.png', mime: 'image/png', size: 91130, category: 'predloha' }],
    udalosti: [{ id: 1, druh: 'prijata', text: 'Poptávka přijata', detail: {}, created_at: new Date('2026-12-01T10:00:00Z') }],
    eshop: radek.shop_id ? DILNA : null, vsechny: [DILNA], SEIL,
    lide: [{ public_id: 'eva123456789', first_name: 'Eva', last_name: 'Pletařka', is_active: true }],
    JAZYKY, KATEGORIE_PRILOH_POPTAVKY, KATEGORIE_FOTEK_KUSU, ZDROJE_POPTAVEK, STAVY_POPISKY: STAVY_POPTAVEK,
    stavy: stavyProEshop({ vyrobni_kroky: radek.vyrobni_kroky }), soucet: 378, eshopLzeMenit: eshopLzeMenit(radek, nabidky),
    smiCrm: true, hledatKontakt: '', nalezeneKontakty: [],
    nelzeSmazat: radek.shop_order_id ? 'objednávka' : null, chybaSmazani: null, ulozeno: null, error: null,
    rezimUprav: false, kartaHlasky: null,
    nabidky, retez, ridiSeNabidkou: ridiSeNabidkou(radek, nabidky),
    smiNabidky, prekazkaNabidky: radek.shop_order_id ? 'objednavka' : null, PREKAZKY_ZALOZENI,
    nabidkaPostaru: Boolean(radek.nabidka_odeslana_at) && !nabidky.length,
    ...prepis,
  });
}

/** Kde končí <div>, který začíná na indexu `od` (počítá vnořené <div>). */
function konecDivu(html, od) {
  const re = /<div\b|<\/div>/g;
  re.lastIndex = od;
  let hloubka = 0;
  for (let m; (m = re.exec(html));) {
    hloubka += m[0] === '</div>' ? -1 : 1;
    if (hloubka === 0) return m.index;
  }
  return -1;
}

describe('šablona detailu', () => {
  test('záznam má režim úprav a každý zapisovaný sloupec má pole', async () => {
    zkontrolujDetail(await detail(), { formular: 'formPoptavka', sloupce: SLOUPCE, rezim: 'zobrazeni' });
    zkontrolujDetail(await detail({ rezimUprav: true }), { formular: 'formPoptavka', sloupce: SLOUPCE, rezim: 'upravy' });
    const rucni = await detail({ poptavka: { zdroj: 'rucne' } });
    zkontrolujDetail(rucni, { formular: 'formPoptavka', sloupce: [...SLOUPCE, 'eshop', 'zprava'] });
  });

  test('text od zákazníka z webu ve formuláři není, e-shop z API taky ne', async () => {
    const pole = hodnotyFormulare(await detail({ rezimUprav: true }), 'formPoptavka');
    assert.ok(!('zprava' in pole), 'zprávu zákazníka obsluha nepřepisuje');
    assert.ok(!('eshop' in pole), 'e-shop poptávky z API se nemění');
    assert.equal(pole.poznamka_obsluhy, 'Zavolat\n', 'víceřádkový text se vrací doslova');
    assert.equal(pole.smazat_po, '2027-12-01');
    assert.equal(pole.nazev, 'Svetr: <b>Jana</b>', 'hodnota se po dekódování vrátí, jak byla');
  });

  test('jediný obal režimu úprav; nabídky jsou v kartě Navázané doklady, ne ve formuláři', async () => {
    const html = await detail({ nabidky: [
      { id: 'n2', cislo: 'Q26-0002', stav: 'odeslana', plati_do: null, created_at: new Date('2026-12-03T10:00:00Z'), soucet: '4589' },
      { id: 'n1', cislo: 'Q26-0001', stav: 'zrusena', plati_do: null, created_at: new Date('2026-12-02T10:00:00Z'), soucet: '378' },
    ] });
    assert.equal((html.match(/data-rezim="/g) || []).length, 1);
    assert.ok(!html.includes('id="formNabidka"'), 'formulář nabídky na poptávce zanikl');
    assert.ok(!html.includes('id="objednavka"'), 'karta Objednávka zanikla');
    assert.ok(html.includes(`<a href="${CESTA_NABIDEK}/n2" class="mono retez-cislo">Q26-0002</a>`));
    assert.ok(html.includes('data-krok="poptavka" aria-current="true"'), 'poptávka je aktuální doklad karty');
    assert.match(html, /4[\s\u00a0]589 Kč/);
    assert.ok(html.includes('badge-info">Odeslaná<'));
    assert.ok(html.includes(`action="${CESTA}/pop1/vytvorit-nabidku"`), 'další nabídku jde vytvořit');
    // Košík ze webu jen ke čtení v kartě Co poslal zákazník, bez polí formuláře.
    assert.ok(html.includes('data-kosik'));
    assert.ok(!html.includes('name="polozka_0_nazev"'));
    // Bez práva Vydané nabídky jen druh a stav, bez čísla, odkazu a tlačítka.
    const bez = await detail({ smiNabidky: false, nabidky: [{ id: 'n2', cislo: 'Q26-0002', stav: 'odeslana', created_at: new Date(), soucet: 1 }] });
    assert.ok(!bez.includes('vytvorit-nabidku'));
    assert.ok(!bez.includes(`${CESTA_NABIDEK}/n2`));
    assert.ok(!bez.includes('Q26-0002'));
    assert.match(bez, /Vydaná nabídka<\/span>\s*<span class="retez-hlavni">\s*<span class="badge badge-info">Odeslaná</);
  });

  test('schválená nabídka: lhůta se řídí nabídkou, pole Smazat nejpozději není', async () => {
    const html = await detail({ rezimUprav: true, poptavka: { smazat_po: null, shop_id: null, zdroj: 'rucne' },
      nabidky: [{ id: 'n1', cislo: 'Q26-0001', stav: 'schvalena', created_at: new Date(), soucet: 378 }] });
    assert.ok(html.includes('řídí se schválenou nabídkou'));
    assert.ok(!('smazat_po' in hodnotyFormulare(html, 'formPoptavka')));
    assert.ok(!('eshop' in hodnotyFormulare(html, 'formPoptavka')), 'e-shop se po schválení nemění');
  });

  test('po objednávce nabídku nejde upravit ani smazat poptávku', async () => {
    const html = await detail({ poptavka: { shop_order_id: 'o1', objednavka_cislo: '2026123', objednavka_stav: 'Přijata', smazat_po: null } });
    assert.ok(!html.includes('vytvorit-nabidku'), 'bez nové nabídky');
    assert.ok(html.includes('Z poptávky už vznikla objednávka.') || html.includes('Poptávka se teď řídí objednávkou'));
    assert.ok(!html.includes(`action="${CESTA}/pop1/smazat"`), 'bez tlačítka Smazat');
    assert.ok(html.includes('/ucetnictvi/objednavky/o1'), 'odkaz na objednávku');
    const pole = hodnotyFormulare(html, 'formPoptavka');
    assert.ok(!('smazat_po' in pole), 'lhůta se řídí objednávkou');
  });

  test('text od zákazníka je escapovaný a odkaz jen http(s)', async () => {
    const html = await detail();
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('<img src=x'), 'údaj z formuláře se nevykreslí jako HTML');
    assert.ok(!html.includes('<b>nabídky</b>') && !html.includes('Příze <b>'));
    assert.ok(!/href="javascript:/i.test(html), 'adresa odkud jen jako http(s) odkaz');
    assert.ok(html.includes('/doklady/priloha/41'), 'náhled jen přes /doklady/priloha (kontrola práva)');
    assert.ok(!html.includes('/media/'), 'nikdy přímo /media');
  });

  test('výrobní stavy jen u e-shopu s výrobou, stav mimo nabídku zůstane s popiskem', async () => {
    assert.ok((await detail()).includes('Příze odeslaná'));
    const bez = await detail({ poptavka: { vyrobni_kroky: false, shop_id: null, zdroj: 'rucne' } });
    assert.ok(!bez.includes('Příze odeslaná'));
    const vyrobni = await detail({ poptavka: { vyrobni_kroky: false, stav: 'prize_odeslana' }, rezimUprav: true });
    assert.match(vyrobni, /<option value="prize_odeslana" selected>Příze odeslaná<\/option>/);
  });

  test('nabídka odeslaná postaru: karta jen ke čtení s textem a řádky, košík se neopakuje', async () => {
    const html = await detail({ poptavka: { nabidka_odeslana_at: new Date('2026-11-20T10:00:00Z'), nabidka_plati_do: new Date('2026-12-31T00:00:00Z') } });
    assert.ok(html.includes('data-nabidka-postaru'));
    assert.ok(html.includes('platná do 31. 12. 2026'));
    assert.ok(html.includes('Text &lt;b&gt;nabídky&lt;/b&gt;'));
    assert.ok(!html.includes('data-kosik'), 'řádky postaru jsou řádky nabídky');
    const sNovou = await detail({ poptavka: { nabidka_odeslana_at: new Date() },
      nabidky: [{ id: 'n1', cislo: 'Q26-0001', stav: 'rozpracovana', created_at: new Date(), soucet: 378 }] });
    assert.ok(!sNovou.includes('data-nabidka-postaru'));
  });

  test('hledání kontaktu v CRM jen s právem', async () => {
    assert.ok((await detail()).includes('name="hledatKontakt"'));
    assert.ok(!(await detail({ smiCrm: false })).includes('name="hledatKontakt"'));
  });

  test('seznam se jmenuje Přijaté poptávky: Zpět, poptávky kontaktu i právo ve výběru Vyřizuje', async () => {
    const html = await detail({ poptavka: { crm_contact_id: 'k1', kontakt_jmeno: 'Jana' } });
    assert.ok(html.includes(`<a href="${CESTA}" class="btn btn-outline" data-zpet>← Na přijaté poptávky</a>`));
    assert.ok(html.includes(`<a href="${CESTA}?kontakt=k1&tab=vse" class="btn btn-ghost btn-sm">Přijaté poptávky kontaktu</a>`));
    // Právo se jmenuje jako položka v matici Přístupů.
    const bezPrava = await detail({ rezimUprav: true,
      lide: [{ public_id: 'bez123456789', first_name: 'Eva', last_name: 'Bezprava', is_active: true, muzeVyrizovat: false }] });
    assert.ok(bezPrava.includes('>Eva Bezprava (bez práva Přijaté poptávky)</option>'));
  });
});

describe('karta Pletařky', () => {
  // Oslovení jako z osloveniPoptavky() (src/pletarky-rozeslani.js), jména smyšlená.
  const osl = (id, stav, prepis = {}) => ({
    id, pletarka_id: `pl${id}`, stav, cena_prace: null, termin: null, zprava: '', predloha_odeslana: false,
    odeslano_at: new Date('2026-12-02T09:00:00Z'), odpoved_at: null, rozhodnuto_at: null, zapsal: null, chyba: '',
    created_at: new Date('2026-12-02T09:00:00Z'), profil_smazan_at: null, pletarka_stav: 'spolupracuje', jmeno: `Pletařka ${id}`,
    ...prepis,
  });
  const OSLOVENI = [
    osl(11, 'nabidla', { cena_prace: 1500, termin: new Date('2027-01-20T00:00:00Z'), zprava: 'Upletu <b>do</b> týdne',
      odpoved_at: new Date('2026-12-03T09:00:00Z'), zapsal: 1, jmeno: 'Anna <i>Pletařka</i>' }),
    osl(12, 'odeslano'),
    osl(13, 'chyba', { odeslano_at: null, chyba: 'Resend error: adresa odmítnuta' }),
    osl(14, 'odmitla', {
      odpoved_at: new Date('2026-12-03T10:00:00Z'), profil_smazan_at: new Date('2026-12-05T10:00:00Z'), pletarka_stav: 'nespolupracuje', jmeno: null,
    }),
  ];
  const karta = ({ poptavka: pp = {}, ...prepis } = {}) => detail({
    poptavka: pp,
    osloveni: OSLOVENI, rozeslani: { rozeslat: false, predloha_pletarkam: false, rozeslano_at: new Date('2026-12-02T09:00:00Z') },
    kandidatu: 2, znackaPletarek: null, automatikaPletarek: false, predlohaPletarek: { pocet: 1, rucne: 0 },
    STAVY_OSLOVENI, STARI_DNI: 7, smiPletarky: true,
    ...prepis,
  });
  // Karta Pletařky končí, kde začíná Historie (karta Objednávka s Vydanými nabídkami zanikla).
  const vKarte = (html) => html.slice(html.indexOf('id="pletarky"'), html.indexOf('>Historie</h2>', html.indexOf('id="pletarky"')));

  test('jen u e-shopu s výrobními kroky, pod Navázanými doklady, bez režimu úprav a vnořených formulářů', async () => {
    const html = await karta();
    const [navazane, pletarky, historie] = ['id="navazane"', 'id="pletarky"', '>Historie</h2>'].map(x => html.indexOf(x));
    assert.ok(navazane > 0 && navazane < pletarky && pletarky < historie, 'karta leží mezi Navázanými doklady a Historií');
    assert.equal((html.match(/data-rezim="/g) || []).length, 1, 'karta nemá vlastní obal data-rezim');
    zkontrolujDetail(html, { formular: 'formPoptavka', sloupce: SLOUPCE, rezim: 'zobrazeni' });
    zkontrolujDetail(await karta({ rezimUprav: true }), { formular: 'formPoptavka', sloupce: SLOUPCE, rezim: 'upravy' });
    assert.ok(!vKarte(html).includes('form="formPoptavka"'), 'karta nemá pole formuláře formPoptavka');

    assert.ok(!(await detail({ poptavka: { vyrobni_kroky: false } })).includes('id="pletarky"'), 'e-shop bez výrobních kroků');
    assert.ok(!(await detail({ poptavka: { shop_id: null, vyrobni_kroky: false, zdroj: 'rucne' } })).includes('id="pletarky"'), 'SEIL bez e-shopu');
    // Bez nových proměnných (detail() bez locals karty) karta jen řekne, že nic neodešlo.
    const prazdna = vKarte(await detail());
    assert.ok(prazdna.includes('Zatím nerozesláno.'));
    assert.ok(!prazdna.includes('<form'));
  });

  test('oslovení: stav, cena, termín, zpráva, časy a předloha; texty escapované', async () => {
    const k = vKarte(await karta());
    assert.ok(k.includes('Anna &lt;i&gt;Pletařka&lt;/i&gt;') && !k.includes('<i>Pletařka'));
    assert.match(k, /<strong class="mono">1\s500 Kč<\/strong> za práci/);
    assert.ok(k.includes('termín <strong>20. 1. 2027</strong>'));
    assert.ok(k.includes('Upletu &lt;b&gt;do&lt;/b&gt; týdne'));
    assert.ok(k.includes('(zapsala obsluha)'));
    assert.ok(k.includes('E-mail neodešel: Resend error: adresa odmítnuta'));
    assert.ok(k.includes('pletařka zrušila registraci'));
    for (const [stav, popis] of STAVY_OSLOVENI.filter(([x]) => ['odeslano', 'chyba', 'nabidla', 'odmitla'].includes(x))) {
      assert.match(k, new RegExp(`badge badge-[a-z]+">${popis}<`), stav);
    }
    assert.ok(k.includes('předloha až po výběru'));
    assert.ok(k.includes('Rozesláno 2. 12. 2026') && k.includes('oslovených 4'));
    assert.ok(k.includes('E-mail neodešel 1 pletařce'));
    assert.ok(k.includes('4 oslovené'));
  });

  test('věty u pletařky (cena pod nejnižší, slíbené dodání) jen u té, které se týkají, a escapované', async () => {
    const bez = await karta();
    assert.ok(!bez.includes('data-veta-pletarky'));
    assert.equal(await karta({ vetyPletarek: {} }), bez);
    const k = vKarte(await karta({ vetyPletarek: { 12: ['Zákazníkovi jsme slíbili 20. 1. 2027, napište mu.', 'Druhá <b>věta</b>'] } }));
    assert.deepEqual([...k.matchAll(/data-veta-pletarky>([^<]*)<\/div>/g)].map((m) => m[1]),
      ['Zákazníkovi jsme slíbili 20. 1. 2027, napište mu.', 'Druhá &lt;b&gt;věta&lt;/b&gt;']);
    const [prvni, druha, treti] = ['Anna &lt;i&gt;', 'Pletařka 12', 'Pletařka 13'].map((x) => k.indexOf(x));
    assert.ok(prvni < druha && druha < k.indexOf('data-veta-pletarky') && k.lastIndexOf('data-veta-pletarky') < treti, 'v řádku pletařky 12');
  });

  test('odkaz do CRM jen s právem crm.pletarky, smazaná pletařka bez odkazu', async () => {
    const k = vKarte(await karta());
    assert.ok(k.includes('href="/crm/pletarky/pl11"') && k.includes('href="/crm/pletarky/pl12"'));
    assert.ok(!k.includes('href="/crm/pletarky/pl14"'), 'smazaný profil bez odkazu');
    assert.ok(!(await karta({ smiPletarky: false })).includes('/crm/pletarky/'), 'bez práva prostý text');
    assert.ok(vKarte(await karta({ smiPletarky: false })).includes('Pletařka 12'));
  });

  test('Ukázky prací: zavřené u pletařky, kterou jde vybrat, s názvem práce a odkazem na její kartu', async () => {
    // Jako z ukazkyPletarek(): práce s názvem, ukázky práce bez něj, náhledů může být míň než obrázků.
    const ukazky = (pocet, ...obrazky) => ({ pocet, obrazky: obrazky.map(([id, nazev = '']) => ({ id, nazev })) });
    const ukazkyOslovenych = new Map([
      ['pl11', ukazky(14, [51, 'Svetr <i>s "copánky"</i>'], [52, 'Čepice'], [53])], ['pl12', ukazky(1, [61])],
      ['pl13', ukazky(1, [71])], ['pl14', ukazky(1, [81])],
    ]);
    const k = vKarte(await karta({ ukazkyOslovenych }));
    const bloky = [...k.matchAll(/<details class="pop-odpoved">\s*<summary class="btn btn-ghost btn-sm">Ukázky prací \((\d+)\)<\/summary>([\s\S]*?)<\/details>/g)];
    assert.deepEqual(bloky.map((m) => m[1]), ['14', '1'], 'zavřené, u Neodešlo a Odmítla nejsou');
    assert.equal((k.match(/Ukázky prací/g) || []).length, 2);

    const nazev = 'Svetr &lt;i&gt;s &#34;copánky&#34;&lt;/i&gt;';
    const obrazky = [...bloky[0][2].matchAll(/<a href="([^"]+)" target="_blank" rel="noopener" title="([^"]+)">\s*<img src="([^"]+)" alt="([^"]*)" loading="lazy"[^>]*>([\s\S]*?)<\/a>/g)];
    assert.deepEqual(obrazky.map((m) => [m[1], m[2], m[3], m[4], m[5].trim()]), [
      ['/doklady/priloha/51', nazev, '/crm/pletarky/pl11/prilohy/51/nahled', '', `<span>${nazev}</span>`],
      ['/doklady/priloha/52', 'Čepice', '/crm/pletarky/pl11/prilohy/52/nahled', '', '<span>Čepice</span>'],
      ['/doklady/priloha/53', 'Ukázka práce', '/crm/pletarky/pl11/prilohy/53/nahled', 'Ukázka práce', ''],
    ]);
    assert.ok(bloky[0][2].includes('<a href="/crm/pletarky/pl11">Karta pletařky →</a>') && bloky[1][2].includes('<a href="/crm/pletarky/pl12">'));

    const vybrana = osl(11, 'vybrana');
    for (const [popis, prepis] of [
      ['starší data', {}],
      ['bez práva k Pletařkám', { ukazkyOslovenych: null }],
      ['žádný obrázek', { ukazkyOslovenych: new Map() }],
      ['po výběru', { ukazkyOslovenych, osloveni: [vybrana, osl(12, 'nevybrana')], vybranaPletarka: vybrana }],
      ['hotová poptávka', { ukazkyOslovenych, poptavka: { stav: 'hotova' } }],
      ['e-shop bez identity e-mailů', { ukazkyOslovenych, znackaPletarek: { chybi: ['email_reply_to'] } }],
      ['už nespolupracuje', { ukazkyOslovenych, osloveni: [osl(11, 'nabidla', { pletarka_stav: 'nespolupracuje' })] }],
    ]) assert.ok(!(await karta(prepis)).includes('Ukázky prací'), popis);
  });

  test('akce podle stavu: Vybrat, Poslat znovu, Zapsat odpověď a Rozeslat s počtem', async () => {
    const k = vKarte(await karta());
    const akce = (id, co) => k.includes(`action="${CESTA}/pop1/pletarky/${id}/${co}"`);
    assert.ok(akce(11, 'vybrat'), 'vybrat jde ta, která nabídla cenu a termín');
    assert.ok(!akce(12, 'vybrat') && !akce(13, 'vybrat') && !akce(14, 'vybrat'));
    // U té, která ještě neodpověděla, karta řekne, co je potřeba nejdřív. Jinde ne.
    assert.equal(k.split('Vybrat jde až po zapsání ceny a termínu.').length, 2);
    assert.ok(k.indexOf('Vybrat jde až po') > k.indexOf('/pletarky/12/odpoved"') && k.indexOf('Vybrat jde až po') < k.indexOf('/pletarky/13/znovu"'));
    assert.ok(akce(13, 'znovu') && !akce(11, 'znovu'), 'Poslat znovu jen u chyby');
    for (const id of [11, 12]) assert.ok(akce(id, 'odpoved'), `odpověď ${id}`);
    assert.ok(!akce(13, 'odpoved'), 'pletařce, které e-mail neodešel, odpověď nezapisujeme');
    assert.ok(!k.includes('/pletarky/14/'), 'pletařce, která zrušila registraci, karta nic nenabízí');

    // Pletařka, která už nespolupracuje: jen údaje a poznámka, žádná akce.
    const nesp = vKarte(await karta({ osloveni: [
      osl(11, 'nabidla'), osl(15, 'odmitla', { pletarka_stav: 'nespolupracuje', jmeno: 'Bývalá Pletařka' }),
      osl(16, 'nabidla', { pletarka_stav: 'nespolupracuje' }), osl(17, 'chyba', { pletarka_stav: 'nespolupracuje', odeslano_at: null }),
    ] }));
    assert.ok(nesp.includes('Bývalá Pletařka</a></span>') && nesp.includes('už nespolupracuje'));
    for (const id of [15, 16, 17]) assert.ok(!nesp.includes(`/pletarky/${id}/`), `bez akcí ${id}`);
    assert.ok(nesp.includes('/pletarky/11/vybrat"') && nesp.includes('/pletarky/11/odpoved"'));
    assert.equal((nesp.match(/už nespolupracuje/g) || []).length, 3);
    assert.match(k, /pletarky\/11\/vybrat" data-potvrdit="Vybrat pletařku Anna &lt;i&gt;Pletařka&lt;\/i&gt;\? Cena za práci 1\s500 Kč, termín 20\. 1\. 2027\. Ostatní, které čekají \(1\), dostanou e-mail „Zakázku jsme zadali jinde“\.">/);
    assert.match(k, new RegExp(`action="${CESTA}/pop1/pletarky/rozeslat"\\s+data-potvrdit="Rozeslat poptávku POP26-0007 pletařkám, které ji ještě nedostaly \\(2\\)\\?`));
    assert.ok(k.includes('Rozeslat pletařkám (2)'));
    // Potvrzení nezamlčí hranici čištění poznámky (obsluha ji má zkontrolovat).
    assert.ok(k.includes('(2)? E-mail se zadáním odejde hned. Z poznámky zákazníka odstraníme e-maily, telefony a jeho údaje napsané jako v poptávce; jméno v jiném tvaru (třeba Novákové) nepoznáme, poznámku proto nejdřív zkontrolujte."'));
    assert.ok(!k.includes('byla jim zrušena') && k.includes('Jen těm, které poptávku ještě nedostaly. Rozesílá se'));
    // Poptávka vrácená do práce nebo vrácený výběr: tlačítko osloví i pletařky, kterým jsme řekli, že o zakázku přišly.
    const znovu = vKarte(await karta({ kandidatu: 3, kandidatuZrusenych: 2 }));
    assert.match(znovu, /data-potvrdit="Rozeslat poptávku POP26-0007 pletařkám, které ji ještě nedostaly, byla jim zrušena nebo jsme ji zadali jinde \(3\)\? E-mail se zadáním odejde hned\./);
    assert.ok(znovu.includes('Jen těm, které poptávku ještě nedostaly, byla jim zrušena nebo jsme ji zadali jinde. Rozesílá se'));

    const bez = vKarte(await karta({ kandidatu: 0 }));
    assert.ok(!bez.includes('/pletarky/rozeslat'));
    assert.ok(bez.includes('Rozeslat není komu: pletařky, které spolupracují a mají potvrzený e-mail, poptávku už dostaly.'));
    assert.ok(vKarte(await karta({ kandidatu: 0, osloveni: [] })).includes('Rozeslat není komu: žádná pletařka nespolupracuje'));
  });

  test('bez předlohy nebo s předlohou, kterou nejde poslat automaticky, Vybrat upozorní', async () => {
    const bez = vKarte(await karta({ predlohaPletarek: { pocet: 0, rucne: 0 } }));
    assert.ok(bez.includes('Poptávka nemá předlohu, pletařky dostanou jen zadání.'));
    assert.match(bez, /pletarky\/11\/vybrat" data-potvrdit="[^"]*Poptávka nemá předlohu, pletařka dostane jen zadání\./);
    const pdf = vKarte(await karta({ predlohaPletarek: { pocet: 3, rucne: 2, chybi: 0 } }));
    assert.ok(pdf.includes('2 z 3 souborů předlohy automaticky nepůjdou (posílají se jen obrázky JPEG, PNG a WebP), pošlete je ručně.'));
    assert.match(pdf, /pletarky\/11\/vybrat" data-potvrdit="[^"]*Předlohu nejde poslat celou automaticky, zbytek jí pošlete ručně\./);
    assert.ok(!pdf.includes('chybí na disku'));
    // Tvary pro 1 a 5 souborů jiného typu.
    assert.ok(vKarte(await karta({ predlohaPletarek: { pocet: 2, rucne: 1 } }))
      .includes('1 z 2 souborů předlohy automaticky nepůjde (posílají se jen obrázky JPEG, PNG a WebP), pošlete ho ručně.'));
    assert.ok(vKarte(await karta({ predlohaPletarek: { pocet: 6, rucne: 5, chybi: 0 } }))
      .includes('5 z 6 souborů předlohy automaticky nepůjde (posílají se jen obrázky JPEG, PNG a WebP), pošlete je ručně.'));
    // Soubor chybí na disku: vlastní věta, ne důvod o typech, a Vybrat to řekne věcně.
    const chybi = vKarte(await karta({ predlohaPletarek: { pocet: 1, rucne: 1, chybi: 1 } }));
    assert.ok(chybi.includes('1 z 1 souboru předlohy chybí na disku, nahrajte ho znovu.'));
    assert.ok(!chybi.includes('posílají se jen obrázky'), 'chybějící soubor nemá důvod o typech');
    assert.match(chybi, /pletarky\/11\/vybrat" data-potvrdit="[^"]*Část předlohy chybí na disku: nahrajte ji znovu, jinak ji pletařka nedostane\./);
    assert.doesNotMatch(chybi, /data-potvrdit="[^"]*zbytek jí pošlete ručně/);
    // Obojí najednou: 2 PDF a 2 chybějící z 5.
    assert.ok(vKarte(await karta({ predlohaPletarek: { pocet: 5, rucne: 4, chybi: 2 } })).includes(
      '2 z 5 souborů předlohy automaticky nepůjdou (posílají se jen obrázky JPEG, PNG a WebP), pošlete je ručně. 2 z 5 souborů předlohy chybějí na disku, nahrajte je znovu.'));
    const vsem = vKarte(await karta({ rozeslani: { rozeslat: true, predloha_pletarkam: true, rozeslano_at: new Date() } }));
    assert.ok(vsem.includes('Předlohu dostanou všechny oslovené pletařky v příloze e-mailu se zadáním.'));
    assert.ok(vsem.includes('předlohu pošlete ručně'), 'čekající bez celé předlohy');
  });

  test('neúplná značka, vybraná pletařka a uzavřená poptávka: co karta nenabídne a proč', async () => {
    const znacka = vKarte(await karta({ znackaPletarek: { chybi: ['email_reply_to'] }, smiNastaveniEshopu: true }));
    assert.ok(znacka.includes('Pletařkám teď nic neodejde: e-shop nemá vyplněnou identitu e-mailů (chybí adresa pro odpovědi).'));
    assert.ok(znacka.includes('href="/nastaveni/eshopy/2?tab=identita"'));
    assert.ok(!znacka.includes('/vybrat"') && !znacka.includes('/znovu"') && !znacka.includes('/rozeslat"'));
    assert.ok(znacka.includes('/pletarky/11/odpoved"'), 'odpověď jde zapsat i bez značky (nic se neposílá)');

    const vybrana = osl(11, 'vybrana', { cena_prace: 1500, rozhodnuto_at: new Date('2026-12-04T09:00:00Z'), jmeno: 'Anna Pletařka' });
    const vybrano = vKarte(await karta({ osloveni: [vybrana, osl(12, 'nevybrana'), osl(14, 'odmitla')], vybranaPletarka: vybrana }));
    assert.ok(!vybrano.includes('<form'), 'po výběru karta nic nenabízí');
    assert.ok(vybrano.includes('Vybraná je <strong>Anna Pletařka</strong>, další pletařky se už neobesílají.'));
    assert.ok(vybrano.includes('předlohu pošlete ručně'), 'vybraná předlohu celou nemá');
    assert.ok(vybrano.includes('rozhodnuto 4. 12. 2026'));

    const hotova = vKarte(await karta({ poptavka: { stav: 'hotova' } }));
    assert.ok(!hotova.includes('<form'));
    assert.ok(hotova.includes('Poptávka je hotová nebo zrušená, pletařky se už neobesílají.'));
    const smazat = vKarte(await karta({ nelzeSmazat: 'Poptávka byla rozeslána pletařkám.' }));
    assert.ok(smazat.includes('Smazat teď nejde. Poptávka byla rozeslána pletařkám.'));
  });

  test('rozeslání: čeká na automatiku, automatika vypnutá, poptávka na automatiku stará', async () => {
    const cekajici = { rozeslat: true, predloha_pletarkam: false, rozeslano_at: null };
    const s = (prepis) => karta({ osloveni: [], rozeslani: cekajici, ...prepis }).then(vKarte);
    assert.ok((await s({ automatikaPletarek: true, poptavka: { prijato_at: new Date() } })).includes('Čeká na automatické rozeslání, to běží od 8 do 20 h.'));
    assert.ok((await s({ automatikaPletarek: false, poptavka: { prijato_at: new Date() } }))
      .includes('Automatické rozesílání je v nastavení e-shopu vypnuté, rozešlete poptávku tlačítkem.'));
    assert.ok((await s({ automatikaPletarek: true, poptavka: { prijato_at: new Date(Date.now() - 10 * 86_400_000) } }))
      .includes('Poptávku starší 7 dní automatika nerozešle, rozešlete ji tlačítkem.'));
  });

  test('formulář odpovědi: v details, předvyplněný, po chybě otevřený s hláškou v kartě', async () => {
    const html = await karta({ otevritOsloveni: 11, error: CHYBA_CENY, kartaHlasky: 'pletarky' });
    const k = vKarte(html);
    assert.ok(k.includes(`⚠ ${CHYBA_CENY}`), 'hláška v kartě');
    assert.ok(!html.slice(0, html.indexOf('id="pletarky"')).includes(CHYBA_CENY), 'nahoře ne');
    assert.match(k, /<details class="pop-odpoved" open>\s*<summary class="btn btn-ghost btn-sm">Změnit odpověď…<\/summary>\s*<form method="post" action="\/ucetnictvi\/poptavky\/pop1\/pletarky\/11\/odpoved"/);
    assert.match(k, /<details class="pop-odpoved" >\s*<summary class="btn btn-ghost btn-sm">Zapsat odpověď…<\/summary>\s*<form method="post" action="\/ucetnictvi\/poptavky\/pop1\/pletarky\/12\/odpoved"/);
    assert.match(k, /name="zajem" value="ano" required checked>/);
    assert.match(k, /name="cena" id="odpCena11"[^>]*value="1500"/);
    assert.match(k, /name="termin" id="odpTermin11"[^>]*value="2027-01-20"/);
    assert.ok(k.includes('Upletu &lt;b&gt;do&lt;/b&gt; týdne</textarea>'));
    assert.match(k, /id="odpTermin12"[^>]*value=""/);
    const ok = vKarte(await karta({ ulozeno: 'Odpověď pletařky zapsána', kartaHlasky: 'pletarky' }));
    assert.ok(ok.includes('✓ Odpověď pletařky zapsána'));
  });

  test('zhotovitel s vybranou pletařkou jen ke čtení, s právem odkaz do CRM', async () => {
    const vybrana = osl(11, 'vybrana', { jmeno: 'Anna Pletařka' });
    const s = (prepis) => karta({ osloveni: [vybrana], vybranaPletarka: vybrana, poptavka: { zhotovitel: 'Anna <b>Pletařka</b>' }, rezimUprav: true, ...prepis });
    const html = await s();
    assert.ok(!('zhotovitel' in hodnotyFormulare(html, 'formPoptavka')), 'pole zhotovitel ve formuláři záznamu není');
    zkontrolujDetail(html, { formular: 'formPoptavka', sloupce: SLOUPCE.filter(x => x !== 'zhotovitel'), rezim: 'upravy' });
    assert.match(html, /<span class="form-label">Zhotovitel<\/span>\s*<div class="pole-hodnota"><a href="\/crm\/pletarky\/pl11">Anna &lt;b&gt;Pletařka&lt;\/b&gt;<\/a><\/div>/);
    assert.ok(html.includes('Vybraná pletařka: jméno zapsal výběr na kartě Pletařky, tady se nemění.'));
    assert.match(await s({ smiPletarky: false }), /<span class="form-label">Zhotovitel<\/span>\s*<div class="pole-hodnota">Anna &lt;b&gt;Pletařka&lt;\/b&gt;<\/div>/);
    // Bez vybrané (i s oslovením) se zhotovitel píše jako dřív.
    assert.ok('zhotovitel' in hodnotyFormulare(await karta({ rezimUprav: true }), 'formPoptavka'));
  });

  test('historie: ikona a popis Pletařek, jména doplněná z id, smazaná pletařka', async () => {
    const html = await detail({
      udalosti: [
        { id: 2, druh: 'pletarky', text: 'Rozesláno 2 pletařkám', detail: { pletarka_ids: ['plA', 'plX'], odeslano: 2, chyby: 0 },
          created_at: new Date('2026-12-02T09:00:00Z'), kdo_jmeno: 'Eva', kdo_prijmeni: 'Obsluha' },
        { id: 1, druh: 'prijata', text: 'Poptávka přijata', detail: {}, created_at: new Date('2026-12-01T10:00:00Z') },
      ],
      jmenaPletarek: { plA: 'Anna <i>Pletařka</i>' },
    });
    assert.ok(html.includes('<span class="pop-historie-ikona" title="Pletařky"><span aria-hidden="true">🧶</span><span class="sr-only">Pletařky:</span></span>'));
    assert.ok(html.includes('Rozesláno 2 pletařkám <span class="pop-historie-jmena">– Anna &lt;i&gt;Pletařka&lt;/i&gt;, pletařka zrušila registraci</span> <span class="sekundarni">· Eva Obsluha</span>'));
    assert.ok(html.includes('title="Přijetí"><span aria-hidden="true">📥</span>'));
    const mnoho = await detail({
      udalosti: [{ id: 3, druh: 'pletarky', text: 'Rozesláno 10 pletařkám', detail: { pletarka_ids: Array.from({ length: 10 }, (_, i) => `p${i}`) }, created_at: new Date() }],
      jmenaPletarek: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, `P${i}`])),
    });
    assert.ok(mnoho.includes('– P0, P1, P2, P3, P4, P5, P6, P7, a další 2</span>'));
  });
});

describe('šablona seznamu', () => {
  const locals = (prepis = {}) => ({
    poptavky: [
      { id: 'a1', cislo: 'POP26-0002', shop_id: null, zdroj: 'rucne', typ: 'Konzultace', nazev: 'Konzultace <b>', stav: 'nova',
        jmeno: '', email: '', telefon: '777', firma: 'Alfa', prijato_at: new Date('2026-12-02T10:00:00Z'), smazat_po: '2026-12-01', priloh: 0 },
      { id: 'a2', cislo: 'POP26-0001', shop_id: 2, zdroj: 'eshop', typ: 'Upletení', nazev: 'Svetr', stav: 'nabidka_odeslana',
        jmeno: 'Jana', email: 'j@example.invalid', telefon: '', firma: '', prijato_at: new Date('2026-12-01T10:00:00Z'), smazat_po: '2027-12-01', priloh: 2 },
    ],
    total: 2, strany: strankovani({ cesta: CESTA, query: {}, celkem: 2 }),
    filtry: { q: '', shopId: null, zdroj: '', kontakt: '', firma: '' }, tab: 'vse',
    pocty: { nove: 1, rozpracovane: 1, uzavrene: 0, 'ke-smazani': 1, vse: 2 },
    STAVY_POPISKY: STAVY_POPTAVEK, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, JAZYKY,
    shop: null, eshopy: [DILNA], vsechny: [DILNA], SEIL,
    souhrny: { celkem: { celkem: 2, nove: 1 }, 2: { celkem: 1, nove: 0 } }, eshopPodleId: { 2: DILNA },
    kontaktFiltr: null, firmaFiltr: null, typy: ['Upletení'], dnes: '2026-12-04', smazano: false, error: null,
    ...prepis,
  });

  test('řádky, logo SEIL u poptávky bez e-shopu, dlaždice a záložky', async () => {
    const html = await vykresliStranku('accounting/poptavky', locals());
    assert.ok(html.includes(`href="${CESTA}/a1"`) && html.includes(`href="${CESTA}/a2"`));
    assert.ok(html.includes('Konzultace &lt;b&gt;'));
    assert.match(html, /eshop-logo-iniciala" aria-hidden="true">S</, 'značka SEIL');
    assert.ok(html.includes('eshop-dlazdice-nazev">Dílna Vlněnka'));
    for (const [klic] of ZALOZKY_POPTAVEK) assert.ok(html.includes(klic === 'nove' ? `href="${CESTA}"` : `tab=${klic}`), klic);
    assert.ok(!html.includes('<th>Smazat po</th>'));
    assert.ok(html.includes('id="formNovaPoptavka"'));
  });

  test('na záložce Ke smazání je sloupec s lhůtou', async () => {
    const html = await vykresliStranku('accounting/poptavky', locals({ tab: 'ke-smazani' }));
    assert.ok(html.includes('<th>Smazat po</th>'));
    assert.ok(html.includes('1. 12. 2026'));
  });

  test('nadpis a pruh záložek se jmenují Přijaté poptávky, u e-shopu i s jeho jménem', async () => {
    const html = await vykresliStranku('accounting/poptavky', locals());
    assert.ok(html.includes('<h1>Přijaté poptávky</h1>'));
    assert.ok(html.includes('<nav class="tabs" aria-label="Přijaté poptávky podle stavu">'));
    const dilna = await vykresliStranku('accounting/poptavky', locals({ shop: DILNA }));
    assert.ok(dilna.includes('<h1>Přijaté poptávky Dílna Vlněnka</h1>'));
  });
});

// ── B) proti serveru a lokální databázi ─────────────────────

describe('poptávky proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql;
  const uklid = { users: [], sids: [], shops: [], kontakty: [], firmy: [], objednavky: [] };
  const ctx = {};

  const multipart = (cookie, p, pole, soubory = []) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(pole)) fd.set(k, v);
    for (const s of soubory) fd.append('soubory', new Blob([s.buf], { type: s.mime }), s.nazev);
    return fetch(BASE + p, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' });
  };
  // Po založení vede přesměrování na adresu s veřejným ID (src/verejne-adresy.js).
  const idZAdresy = (res) => idZVerejneAdresy(sql, res.headers.get('location'));
  const poptavkaZDb = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];

  // Správce dostane Všechny systémy jako současní správci při nasazení (migrace 061);
  // bez nich by viděl jen poptávky systémů, ke kterým je přiřazený.
  async function uzivatel(jmeno, { admin = false, zakazat = [], vse = admin } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`pop-${jmeno}-${r}@example.invalid`}, 'x', 'Test', ${jmeno}, ${admin}) RETURNING id, public_id`;
    uklid.users.push(u.id);
    for (const klic of zakazat) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    if (vse) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { ...u, cookie, req: pozadavky(cookie) };
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    const shops = await sql`
      INSERT INTO shops (slug, name, url, active) VALUES
        (${`pop-vyroba-${r}`}, ${`Výroba ${r}`}, 'https://vyroba.example.invalid', TRUE),
        (${`pop-web-${r}`}, ${`Web ${r}`}, 'https://web.example.invalid', FALSE)
      RETURNING id`;
    uklid.shops.push(...shops.map(s => s.id));
    ctx.vyroba = shops[0].id;
    ctx.web = shops[1].id;
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky) VALUES (${ctx.vyroba}, TRUE)`;
    ctx.admin = await uzivatel('Spravce', { admin: true });
    ctx.bezPrava = await uzivatel('BezPrava', { zakazat: ['ucetnictvi.poptavky'] });
    ctx.bezCrm = await uzivatel('BezCrm', { zakazat: ['crm.kontakty'] });
  });

  after(async () => {
    if (!sql) return;
    const poptavky = await sql`
      SELECT id FROM poptavky
       WHERE shop_id = ANY(${uklid.shops}) OR jmeno LIKE ${`%${r}%`} OR email LIKE ${`%${r}%`} OR firma LIKE ${`%${r}%`}`;
    const ids = poptavky.map(p => p.id);
    const soubory = ids.length ? await sql`SELECT path FROM attachments WHERE poptavka_id = ANY(${ids})` : [];
    if (ids.length) await sql`DELETE FROM poptavky WHERE id = ANY(${ids})`;
    for (const s of soubory) await deleteAttachment(s.path).catch(() => {});
    if (uklid.objednavky.length) await sql`DELETE FROM shop_orders WHERE id = ANY(${uklid.objednavky})`;
    if (uklid.kontakty.length) await sql`DELETE FROM crm_contacts WHERE id = ANY(${uklid.kontakty})`;
    if (uklid.firmy.length) await sql`DELETE FROM crm_companies WHERE id = ANY(${uklid.firmy})`;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    await sql`DELETE FROM pletarky_odmeny WHERE shop_id = ANY(${uklid.shops})`;
    if (uklid.shops.length) await sql`DELETE FROM shops WHERE id = ANY(${uklid.shops})`;
    await sql.end();
  });

  async function rucniPoptavka(pole = {}, soubory = []) {
    const res = await multipart(ctx.admin.cookie, `${CESTA}/vytvorit`, {
      eshop: String(ctx.vyroba), typ: 'Upletení', kanal: 'telefon', jmeno: `Jana ${r}`,
      email: `jana-${r}@example.invalid`, telefon: '+420 777 123 456', zprava: 'Svetr\nvelikost M', jazyk: 'cs', ...pole,
    }, soubory);
    assert.equal(res.status, 302, await res.text());
    assert.match(res.headers.get('location'), /\?saved=zalozeno$/);
    return idZAdresy(res);
  }

  test('ruční založení s fotkou: číslo, lhůta, příloha s náhodným jménem, historie', async () => {
    const id = await rucniPoptavka({}, [{ buf: PNG, mime: 'image/png', nazev: 'predloha.png' }]);
    const p = await poptavkaZDb(id);
    assert.match(p.cislo, /^POP\d{2}-\d{4}$/);
    assert.equal(p.zdroj, 'rucne');
    assert.equal(p.shop_id, ctx.vyroba);
    assert.equal(p.stav, 'nova');
    assert.equal(p.nazev, `Upletení: Jana ${r}`);
    assert.ok(p.smazat_po, 'lhůta uchování z nastavení e-shopu');
    assert.deepEqual(p.udaje, [{ klic: 'kanal', popisek: 'Kanál', hodnota: 'Telefon' }]);
    const [priloha] = await sql`SELECT id, path, mime, category, original_name FROM attachments WHERE poptavka_id = ${id}`;
    assert.equal(priloha.mime, 'image/png');
    assert.equal(priloha.category, 'predloha');
    assert.equal(priloha.original_name, 'predloha.png');
    assert.match(priloha.path, /^poptavka-[0-9a-f]{16}_\d+\.png$/, 'jméno souboru nejde uhodnout');
    assert.ok(naDisku(priloha.path));
    const [udalost] = await sql`SELECT druh, text, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id}`;
    assert.equal(udalost.druh, 'prijata');
    assert.match(udalost.text, /telefon/);
    assert.equal(udalost.created_by, ctx.admin.id);

    const html = await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?saved=zalozeno`))).text();
    assert.ok(html.includes(p.cislo) && html.includes('Poptávka založena'));
    assert.ok(html.includes(await verejna(sql, `/doklady/priloha/${priloha.id}`)));
    ctx.sFotkou = { id, priloha };
  });

  test('bez práva na Přijaté poptávky není vidět seznam, detail ani příloha', async () => {
    const { id, priloha } = ctx.sFotkou;
    const seznam = await ctx.bezPrava.req.get(CESTA);
    assert.equal(seznam.status, 403);
    assert.ok((await seznam.text()).includes('Účetnictví → Přijaté poptávky'), 'stránka 403 nese popisek z katalogu');
    assert.equal((await ctx.bezPrava.req.get(`${CESTA}/${id}`)).status, 403);
    assert.equal((await ctx.bezPrava.req.get(`/doklady/priloha/${priloha.id}`)).status, 403, 'příloha poptávky jen s právem');
    const s = await ctx.admin.req.get(await verejna(sql, `/doklady/priloha/${priloha.id}`));
    assert.equal(s.status, 200);
    assert.equal(s.headers.get('content-type'), 'image/png');
  });

  test('ruční založení bez e-mailu i telefonu nic nezaloží', async () => {
    const res = await multipart(ctx.admin.cookie, `${CESTA}/vytvorit`, { jmeno: `Bez kontaktu ${r}`, zpet: `${CESTA}?tab=vse` });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${CESTA}?tab=vse&error=kontakt`);
    // Jen vlastní jméno: v téže databázi zakládají poptávky i souběžné soubory testů.
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE jmeno = ${`Bez kontaktu ${r}`}`;
    assert.equal(n, 0);
    const zpet = await multipart(ctx.admin.cookie, `${CESTA}/vytvorit`, { jmeno: 'X', email: 'x@example.invalid', zpet: 'https://zly.example/' + CESTA, prijato: '2999-01-01' });
    assert.equal(zpet.headers.get('location'), `${CESTA}?error=budoucnost`, 'návrat jen na seznam poptávek');
  });

  test('opakované založení se stejným klíčem vrátí tutéž poptávku a nenechá soubory navíc', async () => {
    const data = { ...normalizujPoptavku({ jmeno: `Souběh ${r}`, email: `soubeh-${r}@example.invalid` }).data,
      shopId: ctx.web, zdroj: 'eshop', externiId: `ext-${r}` };
    const priloha = () => [{ buf: PNG, mime: 'image/png', originalName: 'a.png' }];
    const [a, b] = await Promise.all([
      zalozPoptavku(sql, data, { prilohy: priloha() }),
      zalozPoptavku(sql, data, { prilohy: priloha() }),
    ]);
    assert.equal(a.id, b.id);
    assert.equal([a.nova, b.nova].filter(Boolean).length, 1, 'jen jeden pokus poptávku založil');
    const c = await zalozPoptavku(sql, data, { prilohy: priloha() });
    assert.equal(c.id, a.id);
    assert.equal(c.nova, false);
    const prilohy = await sql`SELECT path FROM attachments WHERE poptavka_id = ${a.id}`;
    assert.equal(prilohy.length, 1);
    assert.ok(naDisku(prilohy[0].path));
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky WHERE shop_id = ${ctx.web} AND externi_id = ${`ext-${r}`}`;
    assert.equal(n, 1);
  });

  test('Uložit beze změny nechá řádek být, změna stavu se zapíše do historie', async () => {
    const id = await rucniPoptavka({ jmeno: `Beze změny ${r}`, ico: '27074358', firma: 'Firma a.s.' });
    const pred = await poptavkaZDb(id);
    const html = await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text();
    const pole = hodnotyFormulare(html, 'formPoptavka');
    let res = await ctx.admin.req.post(`${CESTA}/${id}`, pole);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    const po = await poptavkaZDb(id);
    for (const sloupec of ['shop_id', 'typ', 'nazev', 'stav', 'jmeno', 'email', 'telefon', 'firma', 'ico', 'jazyk', 'zprava', 'vyrizuje', 'zhotovitel', 'poznamka_obsluhy', 'crm_contact_id']) {
      assert.deepEqual(po[sloupec], pred[sloupec], sloupec);
    }
    assert.equal(String(po.smazat_po), String(pred.smazat_po));

    res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, stav: 'domlouva_se', vyrizuje: ctx.admin.public_id, poznamka_obsluhy: 'Řádek 1\r\nŘádek 2\r\n' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    const zmena = await poptavkaZDb(id);
    assert.equal(zmena.stav, 'domlouva_se');
    assert.equal(zmena.vyrizuje, ctx.admin.id);
    assert.equal(zmena.poznamka_obsluhy, 'Řádek 1\nŘádek 2\n', 'víceřádkový text bez ořezu');
    const [u] = await sql`SELECT text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'stav'`;
    assert.equal(u.text, 'Stav: Nová → Domlouvá se');
    assert.deepEqual(u.detail, { z: 'nova', na: 'domlouva_se' });
  });

  test('chybné uložení nic nezmění a vrátí úpravy s hláškou', async () => {
    const id = ctx.sFotkou.id;
    const pred = await poptavkaZDb(id);
    const html = await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text();
    const pole = hodnotyFormulare(html, 'formPoptavka');
    for (const [zmena, kod] of [
      [{ email: '', telefon: '' }, 'kontakt'], [{ email: 'spatne' }, 'email'], [{ ico: '12345678' }, 'ico'],
      [{ smazat_po: '' }, 'smazatPo'], [{ smazat_po: '2026-02-30' }, 'datum'], [{ stav: 'neznamy' }, 'stav'],
      [{ eshop: '999999' }, 'eshop'], [{ vyrizuje: 'neexistuje' }, 'vyrizuje'],
    ]) {
      const res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, ...zmena });
      assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=${kod}&upravit=1`), JSON.stringify(zmena));
    }
    const res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, jmeno: '', firma: '' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`), 'jméno při úpravě povinné není (web ho nevyžaduje)');
    const po = await poptavkaZDb(id);
    assert.equal(po.email, pred.email);
    assert.equal(po.jmeno, '');
  });

  test('nový e-mail přiřadí poptávku ke kontaktu v CRM, ručně jde vazba změnit jen s právem', async () => {
    const id = await rucniPoptavka({ jmeno: `CRM ${r}` });
    const [firma] = await sql`INSERT INTO crm_companies (id, name) VALUES (${`f-${r}`}, ${`Firma ${r}`}) RETURNING id`;
    uklid.firmy.push(firma.id);
    const [kontakt] = await sql`
      INSERT INTO crm_contacts (id, first_name, last_name, email, company_id)
      VALUES (${`k-${r}`}, 'Karel', ${`Kontakt ${r}`}, ${`Kontakt-${r}@Example.invalid`}, ${firma.id}) RETURNING id`;
    uklid.kontakty.push(kontakt.id);

    const pole = hodnotyFormulare(await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formPoptavka');
    await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, email: `kontakt-${r}@example.invalid` });
    let p = await poptavkaZDb(id);
    assert.equal(p.crm_contact_id, kontakt.id, 'e-mail se porovnává bez ohledu na velikost písmen');
    assert.equal(p.crm_company_id, firma.id);

    const html = await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?hledatKontakt=${encodeURIComponent(`Kontakt ${r}`)}`))).text();
    assert.ok(html.includes('přiřazený'), 'hledání najde i přiřazený kontakt');
    // Bez CRM, ale poptávku vidí: vyřizuje ji (jinak by dostal 404 dřív než 403).
    await sql`UPDATE poptavky SET vyrizuje = ${ctx.bezCrm.id} WHERE id = ${id}`;
    assert.equal((await ctx.bezCrm.req.post(`${CESTA}/${id}/kontakt`, { kontakt: '' })).status, 403);
    const bezCrmHtml = await (await ctx.bezCrm.req.get(await verejna(sql, `${CESTA}/${id}?hledatKontakt=Karel`))).text();
    assert.ok(!bezCrmHtml.includes('name="hledatKontakt"') && !bezCrmHtml.includes(`Kontakt-${r}@`), 'bez práva na CRM nevidí hledání ani kontakty');

    let res = await ctx.admin.req.post(`${CESTA}/${id}/kontakt`, { kontakt: '' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=kontakt`));
    p = await poptavkaZDb(id);
    assert.equal(p.crm_contact_id, null);
    assert.equal(p.crm_company_id, null);
    res = await ctx.admin.req.post(`${CESTA}/${id}/kontakt`, { kontakt: 'neexistuje' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=kontaktCrm`));
    await ctx.admin.req.post(`${CESTA}/${id}/kontakt`, { kontakt: kontakt.id });
    assert.equal((await poptavkaZDb(id)).crm_contact_id, kontakt.id);
    const udalosti = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'kontakt' ORDER BY id`;
    assert.equal(udalosti.length, 3);

    const seznam = await (await ctx.admin.req.get(`${CESTA}?kontakt=${encodeURIComponent(kontakt.id)}&tab=vse`)).text();
    assert.ok(seznam.includes(p.cislo) && seznam.includes(`Kontakt ${r}`), 'seznam poptávek kontaktu');
  });

  test('CRM: záložka Přijaté poptávky u kontaktu a firmy jen s právem, s počtem a odkazem na filtrovaný seznam', async () => {
    const [firma] = await sql`INSERT INTO crm_companies (id, name) VALUES (${`f2-${r}`}, ${`Záložková firma ${r}`}) RETURNING id`;
    uklid.firmy.push(firma.id);
    const [kontakt] = await sql`
      INSERT INTO crm_contacts (id, first_name, last_name, email, company_id)
      VALUES (${`k2-${r}`}, 'Zuzana', ${`Záložka ${r}`}, ${`zalozka-${r}@example.invalid`}, ${firma.id}) RETURNING id`;
    uklid.kontakty.push(kontakt.id);
    const ids = [
      await rucniPoptavka({ jmeno: `Záložka A ${r}`, email: `zalozka-${r}@example.invalid` }),
      await rucniPoptavka({ jmeno: `Záložka B ${r}`, email: `Zalozka-${r}@Example.invalid` }),
    ];
    const cisla = [];
    for (const id of ids) {
      const p = await poptavkaZDb(id);
      assert.deepEqual([p.crm_contact_id, p.crm_company_id], [kontakt.id, firma.id], 'poptávka se přiřadí podle e-mailu');
      cisla.push(p.cislo);
    }
    await sql`UPDATE poptavky SET stav = 'domlouva_se' WHERE id = ${ids[1]}`;
    // Detail kontaktu i firmy má v adrese veřejné ID (src/verejne-adresy.js).
    const [kontaktAdr, firmaAdr] = await verejne(sql, [`/crm/kontakty/${kontakt.id}`, `/crm/firmy/${firma.id}`]);

    const kontaktHtml = await (await ctx.admin.req.get(`${kontaktAdr}?tab=poptavky`)).text();
    assert.match(kontaktHtml, new RegExp(`href="${kontaktAdr}\\?tab=poptavky" class="tab active" aria-current="page">Přijaté poptávky <span class="tab-pocet">2</span>`));
    for (const [i, id] of ids.entries()) {
      assert.ok(kontaktHtml.includes(`<tr data-href="${await verejna(sql, `/ucetnictvi/poptavky/${id}`)}">`) && kontaktHtml.includes(`>${cisla[i]}</a>`), `řádek ${cisla[i]}`);
    }
    assert.ok(kontaktHtml.includes('>Nová</span>') && kontaktHtml.includes('>Domlouvá se</span>'), 'stav popiskem, ne klíčem');
    assert.ok(!kontaktHtml.includes('<th class="hide-mobile">Zákazník</th>'), 'u kontaktu bez sloupce Zákazník');
    assert.ok(kontaktHtml.includes(`href="/ucetnictvi/poptavky?tab=vse&amp;kontakt=${kontakt.id}" style="color:var(--link);text-decoration:none;">Otevřít v Přijatých poptávkách →</a>`),
      'odkaz na seznam s filtrem kontaktu');
    assert.match(await (await ctx.admin.req.get(kontaktAdr)).text(), />Přijaté poptávky <span class="tab-pocet">2<\/span>/, 'počet i na přehledu');

    const firmaHtml = await (await ctx.admin.req.get(`${firmaAdr}?tab=poptavky`)).text();
    assert.match(firmaHtml, new RegExp(`href="${firmaAdr}\\?tab=poptavky" class="tab active" aria-current="page">Přijaté poptávky <span class="tab-pocet">2</span>`));
    assert.ok(cisla.every(c => firmaHtml.includes(`>${c}</a>`)) && firmaHtml.includes(`Záložka A ${r}`), 'řádky se zákazníkem');
    const vse = `/ucetnictvi/poptavky?tab=vse&firma=${firma.id}`;
    assert.ok(firmaHtml.includes(`href="${vse.replace('&', '&amp;')}"`), 'odkaz na seznam s filtrem firmy');
    const seznam = await (await ctx.admin.req.get(vse)).text();
    assert.ok(cisla.every(c => seznam.includes(c)), 'filtr firmy v seznamu najde obě');

    // Bez práva k Přijatým poptávkám záložka není a ?tab=poptavky otevře výchozí bez řádků.
    for (const [adresa, vychozi] of [[kontaktAdr, 'prehled'], [firmaAdr, 'zakladni']]) {
      const res = await ctx.bezPrava.req.get(`${adresa}?tab=poptavky`);
      assert.equal(res.status, 200, adresa);
      const html = await res.text();
      assert.ok(!html.includes('?tab=poptavky') && !html.includes('>Přijaté poptávky <'), `${adresa}: bez záložky`);
      assert.ok(!html.includes('Otevřít v Přijatých poptávkách'), `${adresa}: bez odkazu na seznam`);
      assert.match(html, new RegExp(`href="${adresa}\\?tab=${vychozi}" class="tab active"`), `${adresa}: výchozí záložka`);
      assert.ok(!cisla.some(c => html.includes(c)) && !html.includes(`Záložka A ${r}`), `${adresa}: žádná poptávka`);
    }
  });

  // Řádky, platnost a text nabídky se upravují ve Vydaných nabídkách (test/vydane-nabidky.test.js).
  test('po objednávce poptávka nejde smazat a uložení lhůtu nepíše', async () => {
    const id = await rucniPoptavka({ jmeno: `Objednaná ${r}` });
    const [o] = await sql`INSERT INTO shop_orders (id, shop_id, order_number) VALUES (${`o-${r}`}, ${ctx.vyroba}, ${`T${r}`}) RETURNING id`;
    uklid.objednavky.push(o.id);
    await sql`UPDATE poptavky SET shop_order_id = ${o.id}, smazat_po = NULL WHERE id = ${id}`;
    const res = await ctx.admin.req.post(`${CESTA}/${id}/smazat`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?smazatError=objednavka`));
    assert.ok(await poptavkaZDb(id), 'poptávka s objednávkou zůstala');

    // Uložení záznamu s objednávkou lhůtu nepíše (pole ve formuláři není).
    const zaznam = hodnotyFormulare(await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formPoptavka');
    assert.ok(!('smazat_po' in zaznam));
    await ctx.admin.req.post(`${CESTA}/${id}`, zaznam);
    assert.equal((await poptavkaZDb(id)).smazat_po, null);
  });

  test('přílohy: nahrání a smazání jen vlastní přílohy', async () => {
    const id = await rucniPoptavka({ jmeno: `Přílohy ${r}` });
    let res = await multipart(ctx.admin.cookie, `${CESTA}/${id}/prilohy`, { category: 'podklad' },
      [{ buf: Buffer.from('%PDF-1.4\n%test\n'), mime: 'application/pdf', nazev: 'podklad.pdf' }]);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=prilohy`));
    const [priloha] = await sql`SELECT id, path, category FROM attachments WHERE poptavka_id = ${id}`;
    assert.equal(priloha.category, 'podklad');
    assert.match(priloha.path, /^poptavka-[0-9a-f]{16}_/);

    res = await multipart(ctx.admin.cookie, `${CESTA}/${id}/prilohy`, { category: 'podklad' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?error=soubor`));

    res = await ctx.admin.req.post(`${CESTA}/${ctx.sFotkou.id}/prilohy/${priloha.id}/smazat`);
    assert.equal(res.status, 404, 'přes cizí poptávku příloha smazat nejde');
    res = await ctx.admin.req.post(`${CESTA}/${id}/prilohy/${priloha.id}/smazat`);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=priloha`));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM attachments WHERE id = ${priloha.id}`)[0].n, 0);
    assert.ok(!naDisku(priloha.path), 'soubor je pryč i z disku');
  });

  test('seznam: e-shop, záložky, filtr zdroje a hledání podle telefonu bez mezer', async () => {
    const id = await rucniPoptavka({ jmeno: `Seznam ${r}`, telefon: `+420 601 ${r.slice(0, 3).replace(/\D/g, '1')} 999` });
    const p = await poptavkaZDb(id);
    const cislice = p.telefon.replace(/\D/g, '').slice(-6);
    let html = await (await ctx.admin.req.get(`${CESTA}?eshop=pop-vyroba-${r}&tab=vse&q=${cislice}`)).text();
    assert.ok(html.includes(p.cislo), 'seznam najde telefon bez mezer');
    html = await (await ctx.admin.req.get(`${CESTA}?eshop=pop-vyroba-${r}&tab=vse&zdroj=formular`)).text();
    assert.ok(!html.includes(p.cislo), 'filtr zdroje');
    html = await (await ctx.admin.req.get(`${CESTA}?eshop=pop-vyroba-${r}`)).text();
    assert.ok(html.includes(p.cislo), 'nová je na první záložce');
    assert.match(html, /aria-current="page"[^>]*>|eshop-dlazdice/, 'dlaždice e-shopů');
    assert.ok(html.includes('<title>Přijaté poptávky – One SEIL</title>'), 'titulek');
    assert.ok(html.includes(`<h1>Přijaté poptávky Výroba ${r}</h1>`), 'nadpis s e-shopem');
    assert.match(html, /<a href="\/ucetnictvi\/poptavky" class="nav-sub-link active" aria-current="page">Přijaté poptávky<\/a>/,
      'v menu svítí Přijaté poptávky');
    assert.equal((await ctx.admin.req.get(`${CESTA}?eshop=neexistuje-${r}`)).status, 404);

    html = await (await ctx.admin.req.get(`/hledat?q=${cislice}`)).text();
    assert.ok(html.includes(p.cislo), 'globální hledání najde poptávku');
    html = await (await ctx.bezPrava.req.get(`/hledat?q=${cislice}`)).text();
    assert.ok(!html.includes(p.cislo), 'bez práva ji hledání neukáže');
  });

  test('smazání smaže poptávku i soubory příloh', async () => {
    const id = await rucniPoptavka({ jmeno: `Smazat ${r}` }, [{ buf: PNG, mime: 'image/png', nazev: 'a.png' }]);
    const [priloha] = await sql`SELECT path FROM attachments WHERE poptavka_id = ${id}`;
    assert.ok(naDisku(priloha.path));
    await ctx.admin.req.post(`${CESTA}/${id}/nabidka`, { polozka_0_nazev: 'Řádek', polozka_0_cena: '1' });
    const res = await ctx.admin.req.post(`${CESTA}/${id}/smazat`);
    assert.equal(res.headers.get('location'), `${CESTA}?smazano=1`);
    assert.equal(await poptavkaZDb(id), undefined);
    assert.ok(!naDisku(priloha.path), 'soubor zmizel z disku');
    for (const tabulka of ['poptavky_polozky', 'poptavky_udalosti', 'attachments']) {
      const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM ${sql(tabulka)} WHERE poptavka_id = ${id}`;
      assert.equal(n, 0, tabulka);
    }
    assert.equal((await ctx.admin.req.post(`${CESTA}/${id}/smazat`)).status, 404);
  });

  test('rozeslaná poptávka, na kterou pletařka čeká nebo ji plete, nejde smazat; zrušení oslovení uzavře a pak smazat jde', async () => {
    const pletarka = await sql.begin(async (tx) => {
      const ucet = await registrujUcetEshopu(tx, { id: ctx.vyroba, name: `Výroba ${r}` }, {
        email: `pletarka-pop-${r}@pletarky-test.cz`, jmeno: 'Testovací', prijmeni: 'Pletařka', telefon: '',
      });
      uklid.kontakty.push(ucet.contactId);
      return zalozPletarku(tx, {
        contactId: ucet.contactId, shopId: ctx.vyroba, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(),
        profil: { dovednosti: ['svetry'], kapacita: '1' },
      });
    });
    // Oslovení přímo v tabulce (rozeslání testuje test/pletarky-rozeslani.test.js).
    const oslov = async (id, stav) => (await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at)
      VALUES (${id}, ${pletarka.id}, ${stav}, NOW()) RETURNING id`)[0].id;
    const smazat = (id) => ctx.admin.req.post(`${CESTA}/${id}/smazat`);
    const maSmazat = async (id) => (await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}`))).text())
      .includes(`action="${await verejna(sql, `${CESTA}/${id}/smazat`)}"`);
    const PROC = 'Poptávka byla rozeslána pletařkám a některá z nich na ni čeká nebo ji plete. Nejdřív ji zrušte (stav Zrušená), pletařky dostanou zprávu.';

    const id = await rucniPoptavka({ jmeno: `Pletařky ${r}` });
    assert.equal(await maSmazat(id), true, 'bez oslovení smazat jde');
    const o = await oslov(id, 'nabidla');
    assert.equal(await maSmazat(id), false, 'detail Smazat nenabídne');
    let res = await smazat(id);
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?smazatError=pletarky`));
    const html = await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?smazatError=pletarky`))).text();
    assert.ok(html.includes(`Poptávka se nesmazala: ${PROC}`));
    assert.ok(await poptavkaZDb(id), 'poptávka zůstala');

    // Stav Zrušená: oslovení se uzavře v transakci uložení, událost s id; pak smazat jde.
    const pole = hodnotyFormulare(await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formPoptavka');
    res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, stav: 'zrusena' });
    assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    assert.equal((await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${o}`)[0].stav, 'zrusena');
    const [u] = await sql`
      SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' ORDER BY id LIMIT 1`;
    assert.deepEqual([u.text, u.detail.akce, u.detail.pletarka_ids, u.created_by],
      ['Poptávka zrušena, oslovení pletařek uzavřeno (1)', 'zruseni', [pletarka.id], ctx.admin.id]);
    // Po commitu routa volá poZruseniPoptavky: Výroba nemá identitu e-mailů, nic neodejde a zapíše se proč.
    const [poZruseni] = await sql`
      SELECT text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' AND detail->>'akce' = 'email'`;
    assert.deepEqual([poZruseni?.text, poZruseni?.detail.duvod, poZruseni?.detail.pletarka_ids],
      ['Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů', 'znacka', [pletarka.id]]);
    assert.equal(await maSmazat(id), true);
    res = await smazat(id);
    assert.equal(res.headers.get('location'), `${CESTA}?smazano=1`);
    assert.equal(await poptavkaZDb(id), undefined);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE id = ${o}`)[0].n, 0);

    // Vybraná pletařka: smazat nejde, dokud poptávka není hotová (zakázka skončila) a její odměna vyřízená.
    const hotova = await rucniPoptavka({ jmeno: `Hotová ${r}` });
    await oslov(hotova, 'vybrana');
    assert.equal((await smazat(hotova)).headers.get('location'), await verejna(sql, `${CESTA}/${hotova}?smazatError=pletarky`));
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${hotova}`;
    assert.equal(await maSmazat(hotova), false);
    assert.equal((await smazat(hotova)).headers.get('location'), await verejna(sql, `${CESTA}/${hotova}?smazatError=odmena`));
    await bezOdmen(sql, pletarka.id);
    assert.equal(await maSmazat(hotova), true);
    assert.equal((await smazat(hotova)).headers.get('location'), `${CESTA}?smazano=1`);
  });

  test('karta Pletařky: rozeslání, odpověď za pletařku, Poslat znovu a výběr se zhotovitelem; práva a viditelnost', async () => {
    // E-shop s identitou e-mailů (bez ní pletařkám nic neodejde), výrobními kroky a bez automatiky.
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`pop-karta-${r}`}, ${`Karta ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${`Dílna ${r}`}, ${`dilna-${r}@pletarky-test.cz`}, ${`obchod-${r}@pletarky-test.cz`})
      RETURNING id, name`;
    uklid.shops.push(shop.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${shop.id}, TRUE, FALSE)`;
    const pl = {};
    for (const k of ['a', 'b', 'c']) {
      pl[k] = await sql.begin(async (tx) => {
        const ucet = await registrujUcetEshopu(tx, shop, {
          email: `karta-${k}-${r}@pletarky-test.cz`, jmeno: 'Karta', prijmeni: `Pletařka ${k}`, telefon: '',
        });
        uklid.kontakty.push(ucet.contactId);
        return zalozPletarku(tx, {
          contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(),
          profil: { dovednosti: ['svetry'], kapacita: '1' },
        });
      });
    }
    // Pletařce C e-mail neodejde: adresa, která nemůže existovat, email.js odmítne i bez Resendu.
    const adresaC = (domena) => sql`UPDATE crm_contacts SET email = ${`karta-c-${r}@${domena}`} WHERE id = ${pl.c.contact_id}`;
    await adresaC('pletarky-test.invalid');

    const re = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const id = await rucniPoptavka({ eshop: String(shop.id), jmeno: `Karta ${r}` }, [{ buf: PNG, mime: 'image/png', nazev: 'predloha.png' }]);
    const url = await verejna(sql, `${CESTA}/${encodeURIComponent(id)}`);
    const na = (dotaz) => `${url}?${dotaz}#pletarky`;
    const stranka = async (u = ctx.admin, dotaz = '') => (await u.req.get(`${url}${dotaz}`)).text();
    const karta = (html) => {
      const od = html.indexOf('id="pletarky"');
      return od < 0 ? '' : html.slice(od, html.indexOf('>Historie</h2>', od));
    };
    const osloveni = async () => Object.fromEntries((await sql`
      SELECT id, pletarka_id, stav, cena_prace, termin, zapsal, chyba, predloha_odeslana
        FROM poptavky_pletarky WHERE poptavka_id = ${id}`)
      .map((o) => [Object.keys(pl).find((k) => pl[k].id === o.pletarka_id), o]));
    const posledni = async () => (await sql`
      SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' ORDER BY id DESC LIMIT 1`)[0];

    let k = karta(await stranka());
    assert.ok(k.includes('Zatím nerozesláno.'));
    assert.ok(k.includes('Předlohu dostane až vybraná pletařka.'));
    assert.ok(k.includes('Rozeslat pletařkám (3)'));

    // Bez práva 403 (strážce matice), mimo rozsah 404 (preHandler), i pro akce karty.
    const cizi = await uzivatel('CiziKarta');
    for (const cesta of ['rozeslat', '1/vybrat', '1/odpoved', '1/znovu'].map((a) => `${url}/pletarky/${a}`)) {
      assert.equal((await ctx.bezPrava.req.post(cesta, { zajem: 'ne' })).status, 403, cesta);
      assert.equal((await cizi.req.post(cesta, { zajem: 'ne' })).status, 404, cesta);
    }
    assert.equal((await cizi.req.get(url)).status, 404);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE poptavka_id = ${id}`)[0].n, 0, 'nic neodešlo');

    // Rozeslat: na pozadí, výsledek po obnovení stránky.
    let res = await ctx.admin.req.post(`${url}/pletarky/rozeslat`);
    assert.equal(res.headers.get('location'), na('saved=pletarky-rozesila'));
    assert.ok(karta(await stranka(ctx.admin, '?saved=pletarky-rozesila')).includes('Rozesílání pletařkám běží na pozadí.'));
    let hotovo = null;
    for (let i = 0; i < 80 && !hotovo; i++) {
      [hotovo] = await sql`SELECT rozeslano_at FROM poptavky_rozeslani WHERE poptavka_id = ${id} AND rozeslano_at IS NOT NULL`;
      if (!hotovo) await new Promise((r2) => setTimeout(r2, 250));
    }
    assert.ok(hotovo, 'rozeslání doběhlo');
    let o = await osloveni();
    assert.deepEqual([o.a.stav, o.b.stav, o.c.stav], ['odeslano', 'odeslano', 'chyba']);
    assert.match(o.c.chyba, /^Adresa nemůže existovat/);
    assert.ok(!o.c.chyba.includes('@'), 'v chybě není adresa');
    let u = await posledni();
    assert.deepEqual([u.text, u.detail.pletarka_ids, u.created_by],
      ['Rozesláno 2 pletařkám, 1 e-mail neodešel', [pl.a.id, pl.b.id, pl.c.id], ctx.admin.id]);
    assert.ok(!JSON.stringify(u.detail).includes('Karta'), 'v historii jen id');

    let html = await stranka();
    k = karta(html);
    assert.ok(k.includes('oslovených 3') && k.includes('E-mail neodešel 1 pletařce'));
    assert.ok(k.includes('Rozeslat není komu: pletařky, které spolupracují a mají potvrzený e-mail, poptávku už dostaly.'));
    assert.ok(k.includes(`action="${url}/pletarky/${o.c.id}/znovu"`));
    // Odkaz do CRM nese veřejné ID pletařky (src/verejne-adresy.js).
    const pletarkaA = await verejna(sql, `/crm/pletarky/${encodeURIComponent(pl.a.id)}`);
    assert.ok(k.includes(`href="${pletarkaA}">Karta Pletařka a</a>`), 'odkaz do CRM s právem');
    assert.ok(html.includes('Rozesláno 2 pletařkám, 1 e-mail neodešel <span class="pop-historie-jmena">– Karta Pletařka a, Karta Pletařka b, Karta Pletařka c</span>'),
      'jména v historii z id při vykreslení');
    const bezPletarek = await uzivatel('BezPletarekKarta', { admin: true, zakazat: ['crm.pletarky'] });
    const jejich = karta(await stranka(bezPletarek));
    assert.ok(jejich.includes('Karta Pletařka a') && !jejich.includes('/crm/pletarky/'), 'bez práva k Pletařkám jméno bez odkazu');

    // Odpověď za pletařku: chyba vrátí otevřený formulář s hláškou v kartě.
    const termin = pridejMesice(prazskeDatum(new Date()), 1);
    res = await ctx.admin.req.post(`${url}/pletarky/${o.a.id}/odpoved`, { zajem: 'ano', cena: '0', termin });
    assert.equal(res.headers.get('location'), na(`error=pletarky-odpoved-cena&osloveni=${o.a.id}`));
    k = karta(await stranka(ctx.admin, `?error=pletarky-odpoved-cena&osloveni=${o.a.id}`));
    assert.ok(k.includes(`⚠ ${CHYBA_CENY}`));
    assert.match(k, new RegExp(`<details class="pop-odpoved" open>\\s*<summary[^>]*>Zapsat odpověď…</summary>\\s*<form method="post" action="${re(url)}/pletarky/${o.a.id}/odpoved"`));
    assert.equal((await osloveni()).a.stav, 'odeslano', 'chybná odpověď nic nezměnila');
    res = await ctx.admin.req.post(`${url}/pletarky/${o.a.id}/odpoved`, { zajem: 'ano', cena: '1 500', termin, zprava: 'Zvládnu' });
    assert.equal(res.headers.get('location'), na('saved=pletarky-odpoved'));
    res = await ctx.admin.req.post(`${url}/pletarky/${o.a.id}/odpoved`, { zajem: 'ano', cena: '1500', termin, zprava: 'Zvládnu' });
    assert.equal(res.headers.get('location'), na('saved=pletarky-odpoved-stejna'));
    res = await ctx.admin.req.post(`${url}/pletarky/${o.b.id}/odpoved`, { zajem: 'ne' });
    assert.equal(res.headers.get('location'), na('saved=pletarky-odpoved'));
    o = await osloveni();
    assert.deepEqual([o.a.stav, o.a.cena_prace, jenDatum(o.a.termin), o.a.zapsal], ['nabidla', 1500, termin, ctx.admin.id]);
    assert.equal(o.b.stav, 'odmitla');
    u = await posledni();
    assert.deepEqual([u.text, u.detail.zapsala_obsluha, u.created_by], ['Odpověď pletařky: zakázku nechce', true, ctx.admin.id]);

    // Pletařka, která už nespolupracuje: karta jí nic nenabídne, odpověď ani výběr routa nezapíše.
    await sql`UPDATE pletarky SET stav = 'nespolupracuje' WHERE id = ${pl.b.id}`;
    k = karta(await stranka());
    assert.ok(k.includes('už nespolupracuje') && !k.includes(`/pletarky/${o.b.id}/`));
    for (const akce of ['odpoved', 'vybrat']) {
      res = await ctx.admin.req.post(`${url}/pletarky/${o.b.id}/${akce}`, { zajem: 'ano', cena: '900', termin });
      assert.equal(res.headers.get('location'), na('error=pletarky-nespolupracuje'), akce);
    }
    assert.ok(karta(await stranka(ctx.admin, '?error=pletarky-nespolupracuje')).includes('⚠ Pletařka už nespolupracuje nebo zrušila registraci'));
    assert.deepEqual([(await osloveni()).b.stav, (await osloveni()).b.cena_prace], ['odmitla', null], 'nic se nezměnilo');
    await sql`UPDATE pletarky SET stav = 'spolupracuje' WHERE id = ${pl.b.id}`;

    res = await ctx.admin.req.post(`${url}/pletarky/${o.c.id}/odpoved`, { zajem: 'ne' });
    assert.equal(res.headers.get('location'), na('error=pletarky-zakazka-stav'), 'pletařce, které e-mail neodešel, odpověď nezapíšeme');

    // Poslat znovu: adresa pořád nejde, pak po opravě odejde; podruhé už není co.
    res = await ctx.admin.req.post(`${url}/pletarky/${o.c.id}/znovu`);
    assert.equal(res.headers.get('location'), na('error=pletarky-znovu-chyba'));
    assert.equal((await osloveni()).c.stav, 'chyba');
    await adresaC('pletarky-test.cz');
    res = await ctx.admin.req.post(`${url}/pletarky/${o.c.id}/znovu`);
    assert.equal(res.headers.get('location'), na('saved=pletarky-znovu'));
    assert.deepEqual([(await osloveni()).c.stav, (await osloveni()).c.chyba], ['odeslano', '']);
    res = await ctx.admin.req.post(`${url}/pletarky/${o.c.id}/znovu`);
    assert.equal(res.headers.get('location'), na('error=pletarky-neni-chyba'));

    // Oslovení jiné poptávky a nečíselné id: 404, nic se nezmění.
    const jina = await rucniPoptavka({ eshop: String(shop.id), jmeno: `Jiná karta ${r}` });
    for (const akce of ['vybrat', 'odpoved', 'znovu']) {
      assert.equal((await ctx.admin.req.post(`${CESTA}/${encodeURIComponent(jina)}/pletarky/${o.a.id}/${akce}`, { zajem: 'ne' })).status, 404, akce);
      assert.equal((await ctx.admin.req.post(`${url}/pletarky/abc/${akce}`, { zajem: 'ne' })).status, 404, akce);
    }
    assert.equal((await osloveni()).a.stav, 'nabidla');

    // Před výběrem jde zhotovitel psát ručně.
    let pole = hodnotyFormulare(await stranka(ctx.admin, '?upravit=1'), 'formPoptavka');
    assert.ok('zhotovitel' in pole);

    // Bez ceny a termínu vybrat nejde: B odmítla, C ještě neodpověděla.
    for (const kdo of ['b', 'c']) {
      res = await ctx.admin.req.post(`${url}/pletarky/${o[kdo].id}/vybrat`);
      assert.equal(res.headers.get('location'), na('error=pletarky-zakazka-bez-nabidky'), kdo);
    }
    assert.ok(karta(await stranka(ctx.admin, '?error=pletarky-zakazka-bez-nabidky')).includes('⚠ Nejdřív zapište její cenu a termín.'));

    // Výběr: vybraná, nevybraná (C odešlo znovu), odmítnutá zůstane; zhotovitel = jméno vybrané.
    res = await ctx.admin.req.post(`${url}/pletarky/${o.a.id}/vybrat`);
    assert.match(res.headers.get('location'), new RegExp(`^${re(url)}\\?saved=pletarky-vyber(-predloha)?#pletarky$`));
    o = await osloveni();
    assert.deepEqual([o.a.stav, o.b.stav, o.c.stav], ['vybrana', 'odmitla', 'nevybrana']);
    assert.equal((await poptavkaZDb(id)).zhotovitel, 'Karta Pletařka a');
    u = await posledni();
    assert.deepEqual([u.text, u.detail.pletarka_ids], ['Pletařka vybrána, nevybraných 1', [pl.a.id]]);

    // Formulář záznamu po výběru zhotovitele nemá a ani podvržené pole ho nepřepíše.
    html = await stranka(ctx.admin, '?upravit=1');
    pole = hodnotyFormulare(html, 'formPoptavka');
    assert.ok(!('zhotovitel' in pole), 'pole zhotovitel ve formuláři není');
    assert.match(html, new RegExp(`<span class="form-label">Zhotovitel</span>\\s*<div class="pole-hodnota"><a href="${re(pletarkaA)}">Karta Pletařka a</a></div>`));
    res = await ctx.admin.req.post(url, { ...pole, zhotovitel: 'Někdo jiný', poznamka_obsluhy: 'Po výběru' });
    assert.equal(res.headers.get('location'), `${url}?saved=1`);
    const po = await poptavkaZDb(id);
    assert.deepEqual([po.zhotovitel, po.poznamka_obsluhy], ['Karta Pletařka a', 'Po výběru']);

    // Po výběru: odpověď, další výběr ani rozeslání neprojdou.
    res = await ctx.admin.req.post(`${url}/pletarky/${o.b.id}/odpoved`, { zajem: 'ano', cena: '900', termin });
    assert.equal(res.headers.get('location'), na('error=pletarky-zakazka-vybrana'));
    res = await ctx.admin.req.post(`${url}/pletarky/rozeslat`);
    assert.equal(res.headers.get('location'), na('error=pletarky-vybrana'));
    res = await ctx.admin.req.post(`${url}/pletarky/${o.b.id}/vybrat`);
    assert.equal(res.headers.get('location'), na('error=pletarky-zakazka-vybrana'));
    k = karta(await stranka(ctx.admin, '?error=pletarky-vybrana'));
    assert.ok(k.includes('⚠ Pletařka už je vybraná.'));
    // Ostatním už nic: vybrané jde výběr vrátit a změnit cenu nebo termín, a zapsat její dotaz.
    assert.deepEqual([...k.matchAll(/<form method="post" action="([^"]+)"/g)].map((m) => m[1]),
      [`${url}/pletarky/${o.a.id}/vratit`, `${url}/pletarky/${o.a.id}/dohoda#pletarky`, `${url}/pletarky/otazka#pletarky`], 'po výběru jde jen o vybranou');
    assert.ok(k.includes('Vybraná je <strong>Karta Pletařka a</strong>, další pletařky se už neobesílají.'));

    // E-shop bez výrobních kroků: karta není a akce vrátí hlášku nahoru.
    const web = await rucniPoptavka({ eshop: String(ctx.web), jmeno: `Bez kroků ${r}` });
    const urlWeb = await verejna(sql, `${CESTA}/${encodeURIComponent(web)}`);
    assert.ok(!(await (await ctx.admin.req.get(urlWeb)).text()).includes('id="pletarky"'));
    res = await ctx.admin.req.post(`${urlWeb}/pletarky/rozeslat`);
    assert.equal(res.headers.get('location'), `${urlWeb}?error=pletarky-bez-pletarek`);
    const nahore = await (await ctx.admin.req.get(`${urlWeb}?error=pletarky-bez-pletarek`)).text();
    assert.ok(nahore.includes('⚠ E-shop poptávky nemá výrobní kroky, pletařky se mu neobesílají.'));

    // Zrušení registrace vyřazené pletařky (záznam): historie ani karta jméno neukážou.
    await nastavStav(sql, pl.b.id, 'nespolupracuje');
    assert.equal((await smazatPletarku(sql, pl.b.id)).zachovanZaznam, true);
    html = await stranka();
    assert.ok(html.includes('– Karta Pletařka a, pletařka zrušila registraci, Karta Pletařka c</span>'), 'v historii místo jména záznamu');
    assert.ok(!html.includes('Karta Pletařka b'), 'jméno záznamu nikde na stránce');
  });

  test('Hotová bez vybrané pletařky uzavře čekající oslovení; zrušená a vrácená do práce: tlačítko osloví zrušené znovu', async () => {
    const pletarky = async (shop, klice, predpona) => {
      const pl = {};
      for (const k of klice) {
        pl[k] = await sql.begin(async (tx) => {
          const ucet = await registrujUcetEshopu(tx, shop, {
            email: `${predpona}-${k}-${r}@pletarky-test.cz`, jmeno: 'Hotová', prijmeni: `Pletařka ${k}`, telefon: '',
          });
          uklid.kontakty.push(ucet.contactId);
          return zalozPletarku(tx, {
            contactId: ucet.contactId, shopId: shop.id, zdroj: 'obsluha', stav: 'spolupracuje', emailOverenAt: new Date(),
            profil: { dovednosti: ['svetry'], kapacita: '1' },
          });
        });
      }
      return pl;
    };
    const oslov = async (id, pletarka, stav) => Number((await sql`
      INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, odeslano_at, cena_prace, odpoved_at)
      VALUES (${id}, ${pletarka.id}, ${stav}, ${stav === 'chyba' ? null : new Date()}, ${stav === 'nabidla' ? 1500 : null},
              ${['nabidla', 'odmitla'].includes(stav) ? new Date() : null})
      RETURNING id`)[0].id);
    const ulozStav = async (id, stav) => {
      const pole = hodnotyFormulare(await (await ctx.admin.req.get(await verejna(sql, `${CESTA}/${id}?upravit=1`))).text(), 'formPoptavka');
      const res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, stav });
      assert.equal(res.headers.get('location'), await verejna(sql, `${CESTA}/${id}?saved=1`));
    };
    const stav = async (oid) => (await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${oid}`)[0].stav;
    const udalosti = (id) => sql`
      SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' ORDER BY id`;

    // Hotová bez výběru (Výroba nemá identitu e-mailů: e-maily se jen zapíšou, proč neodešly).
    const pv = await pletarky({ id: ctx.vyroba, name: `Výroba ${r}` }, ['a', 'b', 'c', 'd'], 'hotova');
    const h = await rucniPoptavka({ jmeno: `Hotová bez výběru ${r}` });
    const oh = { a: await oslov(h, pv.a, 'odeslano'), b: await oslov(h, pv.b, 'nabidla'), c: await oslov(h, pv.c, 'chyba'), d: await oslov(h, pv.d, 'odmitla') };
    await ulozStav(h, 'hotova');
    assert.deepEqual([await stav(oh.a), await stav(oh.b), await stav(oh.c), await stav(oh.d)], ['zrusena', 'zrusena', 'zrusena', 'odmitla']);
    assert.deepEqual((await udalosti(h)).map((u) => [u.text, u.detail.akce, u.detail.duvod, u.detail.pletarka_ids, u.created_by]), [
      ['Poptávka hotová bez vybrané pletařky, oslovení uzavřeno (3)', 'hotova', undefined, [pv.a.id, pv.b.id, pv.c.id], ctx.admin.id],
      ['Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů', 'email', 'znacka', [pv.a.id, pv.b.id], ctx.admin.id],
    ]);

    // S vybranou pletařkou Hotová nic neuzavře.
    const hv = await rucniPoptavka({ jmeno: `Hotová s výběrem ${r}` });
    const ov = { a: await oslov(hv, pv.a, 'vybrana'), b: await oslov(hv, pv.b, 'nevybrana') };
    await ulozStav(hv, 'hotova');
    assert.deepEqual([await stav(ov.a), await stav(ov.b)], ['vybrana', 'nevybrana']);
    assert.equal((await udalosti(hv)).length, 0);

    // Zrušená a vrácená do práce (e-shop s identitou, ať tlačítko projde): osloví jen zrušené.
    const [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`pop-znovu-${r}`}, ${`Znovu ${r}`}, 'https://www.pletarky-test.cz', TRUE,
              ${`Dílna ${r}`}, ${`dilna-z-${r}@pletarky-test.cz`}, ${`obchod-z-${r}@pletarky-test.cz`})
      RETURNING id, name`;
    uklid.shops.push(shop.id);
    await sql`INSERT INTO shop_poptavky (shop_id, vyrobni_kroky, pletarky_automaticky) VALUES (${shop.id}, TRUE, FALSE)`;
    const pz = await pletarky(shop, ['a', 'b'], 'znovu');
    const z = await rucniPoptavka({ eshop: String(shop.id), jmeno: `Znovu ${r}` });
    const oz = { a: await oslov(z, pz.a, 'nabidla'), b: await oslov(z, pz.b, 'odmitla') };
    // Poptávka už jednou rozeslaná (oslovení výš jsou z toho rozeslání).
    await sql`INSERT INTO poptavky_rozeslani (poptavka_id, rozeslano_at) VALUES (${z}, NOW())`;
    await ulozStav(z, 'zrusena');
    assert.deepEqual([await stav(oz.a), await stav(oz.b)], ['zrusena', 'odmitla']);
    await ulozStav(z, 'nova');
    const url = await verejna(sql, `${CESTA}/${encodeURIComponent(z)}`);
    const karta = async (dotaz = '') => {
      const html = await (await ctx.admin.req.get(`${url}${dotaz}`)).text();
      const od = html.indexOf('id="pletarky"');
      return html.slice(od, html.indexOf('>Historie</h2>', od));
    };
    let k = await karta();
    assert.ok(k.includes('Rozeslat pletařkám (1)'), 'počet na kartě: zrušená, ne odmítnutá');
    assert.ok(k.includes('pletařkám, které ji ještě nedostaly, byla jim zrušena nebo jsme ji zadali jinde (1)?'));
    let res = await ctx.admin.req.post(`${url}/pletarky/rozeslat`);
    assert.equal(res.headers.get('location'), `${url}?saved=pletarky-rozesila#pletarky`);
    let odeslano = false;
    for (let i = 0; i < 80 && !odeslano; i++) {
      odeslano = (await stav(oz.a)) === 'odeslano';
      if (!odeslano) await new Promise((r2) => setTimeout(r2, 250));
    }
    assert.ok(odeslano, 'zrušená znovu oslovená, stejné id');
    assert.equal(await stav(oz.b), 'odmitla');
    let posledni = (await udalosti(z)).at(-1);
    for (let i = 0; i < 40 && !posledni.text.startsWith('Rozesláno'); i++) {
      await new Promise((r2) => setTimeout(r2, 250));
      posledni = (await udalosti(z)).at(-1);
    }
    assert.deepEqual([posledni.text, posledni.detail.znovu, posledni.detail.pletarka_ids],
      ['Rozesláno 1 pletařce (znovu po zrušení: 1)', 1, [pz.a.id]]);
    // Druhé stisknutí: stráž routy už nikoho nenajde.
    res = await ctx.admin.req.post(`${url}/pletarky/rozeslat`);
    assert.equal(res.headers.get('location'), `${url}?error=pletarky-nikdo#pletarky`);
    k = await karta();
    assert.ok(!k.includes('/pletarky/rozeslat"'), 'tlačítko už není');
  });
});
