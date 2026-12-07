// Poptávky (Účetnictví → Poptávky): jádro src/poptavky.js a sekce v administraci.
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
import {
  STAVY_POPTAVEK, VYROBNI_STAVY, ZALOZKY_POPTAVEK, ZDROJE_POPTAVEK, KANALY, KATEGORIE_PRILOH_POPTAVKY, LIMITY,
  stavyProEshop, posunStavu, pridejMesice, smazatPoPoZprave, normalizujPoptavku, typSouboru, bezpecnaUrl,
  zalozPoptavku,
} from '../src/poptavky.js';
import { radkyNabidky, eshopLzeMenit, JAZYKY } from '../src/routes/poptavky.js';
import { PLATBY_OBJEDNAVKY, PREKAZKY_OBJEDNAVKY, vychoziUdajeObjednavky } from '../src/poptavky-objednavka.js';
import { MEDIA_DIR, deleteAttachment } from '../src/attachments.js';
import { registrujUcetEshopu, zalozPletarku } from '../src/pletarky.js';
import { sVzhledem } from '../src/eshop-vzhled.js';
import { strankovani } from '../src/strankovani.js';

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

describe('řádky nabídky z formuláře', () => {
  test('řádek bez názvu se neuloží, počet a cena mají výchozí hodnotu', () => {
    const r = radkyNabidky({
      polozka_0_nazev: 'Upletení', polozka_0_pocet: '', polozka_0_cena: '2 500',
      polozka_1_nazev: '', polozka_1_pocet: '1', polozka_1_cena: '999',
      polozka_10_nazev: 'Sleva', polozka_10_cena: '-100', polozka_10_sku: 'SLEVA',
      polozka_2_nazev: 'Doprava', polozka_2_sku: 'DOPRAVA', polozka_2_pocet: '1', polozka_2_cena: '',
    });
    assert.deepEqual(r.polozky.map(p => [p.nazev, p.pocet, p.cenaZaKus, p.sku]), [
      ['Upletení', 1, 2500, ''], ['Doprava', 1, 0, 'DOPRAVA'], ['Sleva', 1, -100, 'SLEVA'],
    ], 'pořadí podle čísla řádku, ne podle textu');
  });

  test('desetinná cena, nulový počet, záporný součet a přes limit jsou chyba', () => {
    assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_cena: '12.5' }).chyba, 'polozky');
    assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_pocet: '0' }).chyba, 'polozky');
    assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_cena: '20000000' }).chyba, 'polozky');
    assert.equal(radkyNabidky({ polozka_0_nazev: 'A', polozka_0_cena: '-1' }).chyba, 'soucet');
    assert.equal(radkyNabidky({ polozka_0_nazev: 'A'.repeat(LIMITY.polozkaNazev + 1) }).chyba, 'dlouhe');
    const mnoho = Object.fromEntries(Array.from({ length: LIMITY.polozek + 1 }, (_, i) => [`polozka_${i}_nazev`, `R${i}`]));
    assert.equal(radkyNabidky(mnoho).chyba, 'polozek');
    assert.deepEqual(radkyNabidky({}).polozky, []);
  });

  test('e-shop jde změnit jen u ruční poptávky nebo poptávky bez e-shopu, a jen bez objednávky', () => {
    assert.equal(eshopLzeMenit({ zdroj: 'rucne', shop_id: 2, shop_order_id: null }), true);
    assert.equal(eshopLzeMenit({ zdroj: 'eshop', shop_id: 2, shop_order_id: null }), false);
    assert.equal(eshopLzeMenit({ zdroj: 'formular', shop_id: null, shop_order_id: null }), true);
    assert.equal(eshopLzeMenit({ zdroj: 'rucne', shop_id: 2, shop_order_id: 'o1' }), false);
  });
});

// ── Šablony bez serveru ─────────────────────────────────────

const SEIL = sVzhledem({ id: null, slug: '', name: 'SEIL', color_primary: null, logo_mark_url: null });
const DILNA = sVzhledem({ id: 2, slug: 'dilnavlnenka', name: 'Dílna Vlněnka', active: true, color_primary: '#B5536B', logo_mark_url: '' });

// name= polí, která POST /ucetnictvi/poptavky/:id zapisuje. E-shop jen u ruční
// poptávky nebo poptávky bez e-shopu, zprávu jen u ruční, lhůtu jen bez objednávky.
const SLOUPCE = ['jmeno', 'firma', 'ico', 'jazyk', 'email', 'telefon', 'typ', 'nazev', 'stav', 'vyrizuje', 'zhotovitel', 'smazat_po', 'poznamka_obsluhy'];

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

function detail({ poptavka: p = {}, ...prepis } = {}) {
  const radek = poptavka(p);
  return vykresliStranku('accounting/poptavka', {
    poptavka: radek,
    polozky: [{ id: 1, poradi: 0, sku: 'MER-1', nazev: 'Příze <b>', pocet: 2, cena_za_kus: 189, poznamka: '' }],
    soubory: [{ id: 41, path: 'poptavka-0123456789abcdef_1.png', original_name: 'predloha <x>.png', mime: 'image/png', size: 91130, category: 'predloha' }],
    udalosti: [{ id: 1, druh: 'prijata', text: 'Poptávka přijata', detail: {}, created_at: new Date('2026-12-01T10:00:00Z') }],
    eshop: radek.shop_id ? DILNA : null, vsechny: [DILNA], SEIL,
    lide: [{ public_id: 'eva123456789', first_name: 'Eva', last_name: 'Pletařka', is_active: true }],
    JAZYKY, KATEGORIE_PRILOH_POPTAVKY, ZDROJE_POPTAVEK, STAVY_POPISKY: STAVY_POPTAVEK,
    stavy: stavyProEshop({ vyrobni_kroky: radek.vyrobni_kroky }), soucet: 378, eshopLzeMenit: eshopLzeMenit(radek),
    smiCrm: true, hledatKontakt: '', nalezeneKontakty: [],
    nelzeSmazat: radek.shop_order_id ? 'objednávka' : null, chybaSmazani: null, ulozeno: null, error: null,
    rezimUprav: false, rezimNabidky: false,
    odesilatel: radek.shop_order_id ? null : { jmeno: 'Dílna Vlněnka', from: 'Dílna Vlněnka <noreply@dilna.example.invalid>', duvod: '' },
    prekazkaNabidky: null, kartaHlasky: null,
    smiObjednavku: true, PREKAZKY_OBJEDNAVKY, PLATBY_OBJEDNAVKY, prekazkaObjednavky: null,
    objednavkaVychozi: vychoziUdajeObjednavky(radek),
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

  test('nabídka má vlastní formulář a vlastní režim, obaly se nevnořují', async () => {
    const html = await detail({ rezimNabidky: true });
    assert.equal((html.match(/data-rezim="/g) || []).length, 2);
    const zaznam = html.indexOf('<div class="detail" data-rezim="zobrazeni">');
    const nabidka = html.indexOf('id="nabidka" data-rezim="upravy"');
    assert.ok(zaznam >= 0 && nabidka > 0, 'oba obaly jsou na stránce');
    assert.ok(konecDivu(html, zaznam) < nabidka, 'karta Nabídka leží až za obalem záznamu – vnořené data-rezim by CSS rozbilo');
    const pole = hodnotyFormulare(html, 'formNabidka');
    for (const n of ['polozka_0_nazev', 'polozka_0_sku', 'polozka_0_pocet', 'polozka_0_cena', 'polozka_0_poznamka', 'polozka_3_nazev', 'nabidka_plati_do', 'nabidka_text']) {
      assert.ok(n in pole, `${n} patří formuláři nabídky`);
    }
    assert.ok(!('polozka_4_nazev' in pole), 'stávající řádek a tři prázdné');
    assert.equal(pole.polozka_0_cena, '189');
    assert.ok(html.includes('form="formNabidka" class="btn btn-primary upravit-ulozit"'));
  });

  test('po objednávce nabídku nejde upravit ani smazat poptávku', async () => {
    const html = await detail({ poptavka: { shop_order_id: 'o1', objednavka_cislo: '2026123', objednavka_stav: 'Přijata', smazat_po: null } });
    assert.ok(!html.includes('?upravit=nabidka'), 'bez tužky nabídky');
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

  test('nabídka: náhled a odeslání s tím, za koho odejde; po objednávce ne', async () => {
    const html = await detail();
    assert.ok(html.includes(`href="${CESTA}/pop1/nabidka/nahled"`));
    assert.match(html, /Odejde za <strong>Dílna Vlněnka<\/strong> z noreply@dilna\.example\.invalid\./);
    const seil = await detail({ odesilatel: { jmeno: 'SEIL s.r.o.', from: 'SEIL s.r.o. <noreply@seil.cz>', duvod: 'e-shop nemá vyplněnou identitu e-mailů' } });
    assert.ok(seil.includes('Odejde za <strong>SEIL s.r.o.</strong> z noreply@seil.cz (e-shop nemá vyplněnou identitu e-mailů).'));
    const bezEmailu = await detail({ prekazkaNabidky: 'email' });
    assert.ok(bezEmailu.includes('Odeslat teď nejde: poptávka nemá e-mail zákazníka.'));
    const poObjednavce = await detail({ poptavka: { shop_order_id: 'o1', objednavka_cislo: '2026123', objednavka_stav: 'Přijata', smazat_po: null } });
    assert.ok(!poObjednavce.includes('/nabidka/nahled'));
    assert.ok(!(await detail({ polozky: [] })).includes('/nabidka/nahled'), 'bez řádků není co posílat');
  });

  test('hledání kontaktu v CRM jen s právem', async () => {
    assert.ok((await detail()).includes('name="hledatKontakt"'));
    assert.ok(!(await detail({ smiCrm: false })).includes('name="hledatKontakt"'));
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
  const idZAdresy = (res) => decodeURIComponent((res.headers.get('location') || '').split('?')[0].split('/').pop());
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

    const html = await (await ctx.admin.req.get(`${CESTA}/${id}?saved=zalozeno`)).text();
    assert.ok(html.includes(p.cislo) && html.includes('Poptávka založena'));
    assert.ok(html.includes(`/doklady/priloha/${priloha.id}`));
    ctx.sFotkou = { id, priloha };
  });

  test('bez práva na Poptávky není vidět seznam, detail ani příloha', async () => {
    const { id, priloha } = ctx.sFotkou;
    assert.equal((await ctx.bezPrava.req.get(CESTA)).status, 403);
    assert.equal((await ctx.bezPrava.req.get(`${CESTA}/${id}`)).status, 403);
    assert.equal((await ctx.bezPrava.req.get(`/doklady/priloha/${priloha.id}`)).status, 403, 'příloha poptávky jen s právem');
    const s = await ctx.admin.req.get(`/doklady/priloha/${priloha.id}`);
    assert.equal(s.status, 200);
    assert.equal(s.headers.get('content-type'), 'image/png');
  });

  test('ruční založení bez e-mailu i telefonu nic nezaloží', async () => {
    const [{ n: pred }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky`;
    const res = await multipart(ctx.admin.cookie, `${CESTA}/vytvorit`, { jmeno: `Bez kontaktu ${r}`, zpet: `${CESTA}?tab=vse` });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${CESTA}?tab=vse&error=kontakt`);
    const [{ n: po }] = await sql`SELECT COUNT(*)::int AS n FROM poptavky`;
    assert.equal(po, pred);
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
    const html = await (await ctx.admin.req.get(`${CESTA}/${id}?upravit=1`)).text();
    const pole = hodnotyFormulare(html, 'formPoptavka');
    let res = await ctx.admin.req.post(`${CESTA}/${id}`, pole);
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=1`);
    const po = await poptavkaZDb(id);
    for (const sloupec of ['shop_id', 'typ', 'nazev', 'stav', 'jmeno', 'email', 'telefon', 'firma', 'ico', 'jazyk', 'zprava', 'vyrizuje', 'zhotovitel', 'poznamka_obsluhy', 'crm_contact_id']) {
      assert.deepEqual(po[sloupec], pred[sloupec], sloupec);
    }
    assert.equal(String(po.smazat_po), String(pred.smazat_po));

    res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, stav: 'domlouva_se', vyrizuje: ctx.admin.public_id, poznamka_obsluhy: 'Řádek 1\r\nŘádek 2\r\n' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=1`);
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
    const html = await (await ctx.admin.req.get(`${CESTA}/${id}?upravit=1`)).text();
    const pole = hodnotyFormulare(html, 'formPoptavka');
    for (const [zmena, kod] of [
      [{ email: '', telefon: '' }, 'kontakt'], [{ email: 'spatne' }, 'email'], [{ ico: '12345678' }, 'ico'],
      [{ smazat_po: '' }, 'smazatPo'], [{ smazat_po: '2026-02-30' }, 'datum'], [{ stav: 'neznamy' }, 'stav'],
      [{ eshop: '999999' }, 'eshop'], [{ vyrizuje: 'neexistuje' }, 'vyrizuje'],
    ]) {
      const res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, ...zmena });
      assert.equal(res.headers.get('location'), `${CESTA}/${id}?error=${kod}&upravit=1`, JSON.stringify(zmena));
    }
    const res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, jmeno: '', firma: '' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=1`, 'jméno při úpravě povinné není (web ho nevyžaduje)');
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

    const pole = hodnotyFormulare(await (await ctx.admin.req.get(`${CESTA}/${id}?upravit=1`)).text(), 'formPoptavka');
    await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, email: `kontakt-${r}@example.invalid` });
    let p = await poptavkaZDb(id);
    assert.equal(p.crm_contact_id, kontakt.id, 'e-mail se porovnává bez ohledu na velikost písmen');
    assert.equal(p.crm_company_id, firma.id);

    const html = await (await ctx.admin.req.get(`${CESTA}/${id}?hledatKontakt=${encodeURIComponent(`Kontakt ${r}`)}`)).text();
    assert.ok(html.includes('přiřazený'), 'hledání najde i přiřazený kontakt');
    // Bez CRM, ale poptávku vidí: vyřizuje ji (jinak by dostal 404 dřív než 403).
    await sql`UPDATE poptavky SET vyrizuje = ${ctx.bezCrm.id} WHERE id = ${id}`;
    assert.equal((await ctx.bezCrm.req.post(`${CESTA}/${id}/kontakt`, { kontakt: '' })).status, 403);
    const bezCrmHtml = await (await ctx.bezCrm.req.get(`${CESTA}/${id}?hledatKontakt=Karel`)).text();
    assert.ok(!bezCrmHtml.includes('name="hledatKontakt"') && !bezCrmHtml.includes(`Kontakt-${r}@`), 'bez práva na CRM nevidí hledání ani kontakty');

    let res = await ctx.admin.req.post(`${CESTA}/${id}/kontakt`, { kontakt: '' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=kontakt`);
    p = await poptavkaZDb(id);
    assert.equal(p.crm_contact_id, null);
    assert.equal(p.crm_company_id, null);
    res = await ctx.admin.req.post(`${CESTA}/${id}/kontakt`, { kontakt: 'neexistuje' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?error=kontaktCrm`);
    await ctx.admin.req.post(`${CESTA}/${id}/kontakt`, { kontakt: kontakt.id });
    assert.equal((await poptavkaZDb(id)).crm_contact_id, kontakt.id);
    const udalosti = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'kontakt' ORDER BY id`;
    assert.equal(udalosti.length, 3);

    const seznam = await (await ctx.admin.req.get(`${CESTA}?kontakt=${encodeURIComponent(kontakt.id)}&tab=vse`)).text();
    assert.ok(seznam.includes(p.cislo) && seznam.includes(`Kontakt ${r}`), 'seznam poptávek kontaktu');
  });

  test('CRM: záložka Poptávky u kontaktu a firmy jen s právem, s počtem a odkazem na filtrovaný seznam', async () => {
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

    const kontaktHtml = await (await ctx.admin.req.get(`/crm/kontakty/${kontakt.id}?tab=poptavky`)).text();
    assert.match(kontaktHtml, new RegExp(`href="/crm/kontakty/${kontakt.id}\\?tab=poptavky" class="tab active" aria-current="page">Poptávky <span class="tab-pocet">2</span>`));
    for (const [i, id] of ids.entries()) {
      assert.ok(kontaktHtml.includes(`<tr data-href="/ucetnictvi/poptavky/${id}">`) && kontaktHtml.includes(`>${cisla[i]}</a>`), `řádek ${cisla[i]}`);
    }
    assert.ok(kontaktHtml.includes('>Nová</span>') && kontaktHtml.includes('>Domlouvá se</span>'), 'stav popiskem, ne klíčem');
    assert.ok(!kontaktHtml.includes('<th class="hide-mobile">Zákazník</th>'), 'u kontaktu bez sloupce Zákazník');
    assert.ok(kontaktHtml.includes(`href="/ucetnictvi/poptavky?tab=vse&amp;kontakt=${kontakt.id}"`), 'odkaz na seznam s filtrem kontaktu');
    assert.match(await (await ctx.admin.req.get(`/crm/kontakty/${kontakt.id}`)).text(), />Poptávky <span class="tab-pocet">2<\/span>/, 'počet i na přehledu');

    const firmaHtml = await (await ctx.admin.req.get(`/crm/firmy/${firma.id}?tab=poptavky`)).text();
    assert.match(firmaHtml, new RegExp(`href="/crm/firmy/${firma.id}\\?tab=poptavky" class="tab active" aria-current="page">Poptávky <span class="tab-pocet">2</span>`));
    assert.ok(cisla.every(c => firmaHtml.includes(`>${c}</a>`)) && firmaHtml.includes(`Záložka A ${r}`), 'řádky se zákazníkem');
    const vse = `/ucetnictvi/poptavky?tab=vse&firma=${firma.id}`;
    assert.ok(firmaHtml.includes(`href="${vse.replace('&', '&amp;')}"`), 'odkaz na seznam s filtrem firmy');
    const seznam = await (await ctx.admin.req.get(vse)).text();
    assert.ok(cisla.every(c => seznam.includes(c)), 'filtr firmy v seznamu najde obě');

    // Bez práva k Poptávkám záložka není a ?tab=poptavky otevře výchozí bez řádků.
    for (const [adresa, vychozi] of [[`/crm/kontakty/${kontakt.id}`, 'prehled'], [`/crm/firmy/${firma.id}`, 'zakladni']]) {
      const res = await ctx.bezPrava.req.get(`${adresa}?tab=poptavky`);
      assert.equal(res.status, 200, adresa);
      const html = await res.text();
      assert.ok(!html.includes('?tab=poptavky') && !html.includes('>Poptávky <'), `${adresa}: bez záložky`);
      assert.match(html, new RegExp(`href="${adresa}\\?tab=${vychozi}" class="tab active"`), `${adresa}: výchozí záložka`);
      assert.ok(!cisla.some(c => html.includes(c)) && !html.includes(`Záložka A ${r}`), `${adresa}: žádná poptávka`);
    }
  });

  test('nabídka: řádky, chyba nechá uložené, po objednávce je zamčená a poptávka nejde smazat', async () => {
    const id = await rucniPoptavka({ jmeno: `Nabídka ${r}` });
    let res = await ctx.admin.req.post(`${CESTA}/${id}/nabidka`, {
      polozka_0_nazev: 'Upletení svetru', polozka_0_sku: '', polozka_0_pocet: '1', polozka_0_cena: '2500', polozka_0_poznamka: 'z merina',
      polozka_1_nazev: 'Doprava', polozka_1_sku: 'DOPRAVA', polozka_1_pocet: '1', polozka_1_cena: '89', polozka_1_poznamka: '',
      polozka_2_nazev: '', polozka_2_sku: '', polozka_2_pocet: '1', polozka_2_cena: '', polozka_2_poznamka: '',
      nabidka_plati_do: '2026-12-31', nabidka_text: 'Dobrý den,\r\nposíláme nabídku.',
    });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=nabidka`);
    const radky = await sql`SELECT nazev, sku, pocet, cena_za_kus, poznamka FROM poptavky_polozky WHERE poptavka_id = ${id} ORDER BY poradi`;
    assert.deepEqual(radky.map(x => [x.nazev, x.sku, x.pocet, x.cena_za_kus, x.poznamka]),
      [['Upletení svetru', '', 1, 2500, 'z merina'], ['Doprava', 'DOPRAVA', 1, 89, '']]);
    let p = await poptavkaZDb(id);
    assert.equal(p.nabidka_text, 'Dobrý den,\nposíláme nabídku.');

    // Uložit beze změny vrátí tytéž řádky (formulář vykreslený serverem).
    const pole = hodnotyFormulare(await (await ctx.admin.req.get(`${CESTA}/${id}?upravit=nabidka`)).text(), 'formNabidka');
    await ctx.admin.req.post(`${CESTA}/${id}/nabidka`, pole);
    const znovu = await sql`SELECT nazev, sku, pocet, cena_za_kus, poznamka FROM poptavky_polozky WHERE poptavka_id = ${id} ORDER BY poradi`;
    assert.deepEqual(znovu, radky);

    res = await ctx.admin.req.post(`${CESTA}/${id}/nabidka`, { ...pole, polozka_0_cena: '12.5' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?error=polozky&upravit=nabidka`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky_polozky WHERE poptavka_id = ${id}`)[0].n, 2);

    const [o] = await sql`INSERT INTO shop_orders (id, shop_id, order_number) VALUES (${`o-${r}`}, ${ctx.vyroba}, ${`T${r}`}) RETURNING id`;
    uklid.objednavky.push(o.id);
    await sql`UPDATE poptavky SET shop_order_id = ${o.id}, smazat_po = NULL WHERE id = ${id}`;
    res = await ctx.admin.req.post(`${CESTA}/${id}/nabidka`, { ...pole, polozka_0_nazev: 'Jiný' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?error=nabidkaZamcena`);
    assert.equal((await sql`SELECT nazev FROM poptavky_polozky WHERE poptavka_id = ${id} ORDER BY poradi LIMIT 1`)[0].nazev, 'Upletení svetru');
    res = await ctx.admin.req.post(`${CESTA}/${id}/smazat`);
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?smazatError=objednavka`);
    assert.ok(await poptavkaZDb(id), 'poptávka s objednávkou zůstala');

    // Uložení záznamu s objednávkou lhůtu nepíše (pole ve formuláři není).
    const zaznam = hodnotyFormulare(await (await ctx.admin.req.get(`${CESTA}/${id}?upravit=1`)).text(), 'formPoptavka');
    assert.ok(!('smazat_po' in zaznam));
    await ctx.admin.req.post(`${CESTA}/${id}`, zaznam);
    p = await poptavkaZDb(id);
    assert.equal(p.smazat_po, null);
  });

  test('přílohy: nahrání a smazání jen vlastní přílohy', async () => {
    const id = await rucniPoptavka({ jmeno: `Přílohy ${r}` });
    let res = await multipart(ctx.admin.cookie, `${CESTA}/${id}/prilohy`, { category: 'podklad' },
      [{ buf: Buffer.from('%PDF-1.4\n%test\n'), mime: 'application/pdf', nazev: 'podklad.pdf' }]);
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=prilohy`);
    const [priloha] = await sql`SELECT id, path, category FROM attachments WHERE poptavka_id = ${id}`;
    assert.equal(priloha.category, 'podklad');
    assert.match(priloha.path, /^poptavka-[0-9a-f]{16}_/);

    res = await multipart(ctx.admin.cookie, `${CESTA}/${id}/prilohy`, { category: 'podklad' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?error=soubor`);

    res = await ctx.admin.req.post(`${CESTA}/${ctx.sFotkou.id}/prilohy/${priloha.id}/smazat`);
    assert.equal(res.status, 404, 'přes cizí poptávku příloha smazat nejde');
    res = await ctx.admin.req.post(`${CESTA}/${id}/prilohy/${priloha.id}/smazat`);
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=priloha`);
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
    const maSmazat = async (id) => (await (await ctx.admin.req.get(`${CESTA}/${id}`)).text()).includes(`action="${CESTA}/${id}/smazat"`);
    const PROC = 'Poptávka byla rozeslána pletařkám a některá z nich na ni čeká nebo ji plete. Nejdřív ji zrušte (stav Zrušená), pletařky dostanou zprávu.';

    const id = await rucniPoptavka({ jmeno: `Pletařky ${r}` });
    assert.equal(await maSmazat(id), true, 'bez oslovení smazat jde');
    const o = await oslov(id, 'nabidla');
    assert.equal(await maSmazat(id), false, 'detail Smazat nenabídne');
    let res = await smazat(id);
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?smazatError=pletarky`);
    const html = await (await ctx.admin.req.get(`${CESTA}/${id}?smazatError=pletarky`)).text();
    assert.ok(html.includes(`Poptávka se nesmazala: ${PROC}`));
    assert.ok(await poptavkaZDb(id), 'poptávka zůstala');

    // Stav Zrušená: oslovení se uzavře v transakci uložení, událost s id; pak smazat jde.
    const pole = hodnotyFormulare(await (await ctx.admin.req.get(`${CESTA}/${id}?upravit=1`)).text(), 'formPoptavka');
    res = await ctx.admin.req.post(`${CESTA}/${id}`, { ...pole, stav: 'zrusena' });
    assert.equal(res.headers.get('location'), `${CESTA}/${id}?saved=1`);
    assert.equal((await sql`SELECT stav FROM poptavky_pletarky WHERE id = ${o}`)[0].stav, 'zrusena');
    const [u] = await sql`
      SELECT text, detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${id} AND druh = 'pletarky' ORDER BY id LIMIT 1`;
    assert.deepEqual([u.text, u.detail.akce, u.detail.pletarka_ids, u.created_by],
      ['Poptávka zrušena, oslovení pletařek uzavřeno (1)', 'zruseni', [pletarka.id], ctx.admin.id]);
    assert.equal(await maSmazat(id), true);
    res = await smazat(id);
    assert.equal(res.headers.get('location'), `${CESTA}?smazano=1`);
    assert.equal(await poptavkaZDb(id), undefined);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM poptavky_pletarky WHERE id = ${o}`)[0].n, 0);

    // Vybraná pletařka: smazat nejde, dokud poptávka není hotová (zakázka skončila).
    const hotova = await rucniPoptavka({ jmeno: `Hotová ${r}` });
    await oslov(hotova, 'vybrana');
    assert.equal((await smazat(hotova)).headers.get('location'), `${CESTA}/${hotova}?smazatError=pletarky`);
    await sql`UPDATE poptavky SET stav = 'hotova' WHERE id = ${hotova}`;
    assert.equal(await maSmazat(hotova), true);
    assert.equal((await smazat(hotova)).headers.get('location'), `${CESTA}?smazano=1`);
  });
});
