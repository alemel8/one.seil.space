// Ikona balíku na detailu objednávky proti běžícímu serveru: POST
// /ucetnictvi/objednavky/:id/podat-balik (podejBalik v
// src/balik-po-zaplaceni.js, migrace 095), štítek GET …/stitek, přepínač
// Balík po zaplacení převodem v Nastavení → Eshopy → Expedice a PATCH čísla
// zásilky z /api/eshop (odpověď beze změny, přepis se jen zaloguje). Po
// nejistém výsledku vyřízení (POST …/stav) web nevolá a hláška řekne proč,
// detail i seznam ukážou důvod zadržení expedice. Rada po nejistém výsledku
// je všude stejná, i u vyřízené nebo vyfakturované objednávky: když zásilka
// nevznikla, podat balík ikonou, když vznikla, zrušit ji v Zásilkovně a pak
// podat balík ikonou (radaPoNejistem v src/expedice.js). Než ranní expedice
// takovou objednávku zadrží, řádek Sklad, sloupec Sklad v seznamu ani
// tlačítko Odeslat do skladu neslibují, že balík podá expedice. Zrušené
// párování pohybu vrací zálohovku objednávky na Nezaplacena, takže ji automat
// po zaplacení nevezme (rozhodnutí majitele 16. 12. 2026), i z detailu
// zálohovky, kam se zrušení vrátí; zpětná likvidace takový pohyb nabídne jen
// nezaškrtnutý. Zpětná likvidace na e-shopu s přepínačem podá balík na
// pozadí (odpověď na web e-shopu nečeká) a jen platbě za posledních 14 dní.
// Pohyb přiřazený k ručně zaplacené zálohovce automat bere jako platbu
// zapsanou teď: zpětná likvidace, okno Zlikvidovat bankou i Spárovat v Bance
// to u nedávné úhrady řeknou a neslibují, že se přiřadí jen pohyb.
// Zakázka na míru: ikona čeká na hotový kus a s balíkem přepne i poptávku,
// storno objednávky připomene poptávku, podle které pletařka plete dál.
//
// Falešný web e-shopu běží v procesu testu na 127.0.0.1 a server ho volá
// podle shops.url s tajemstvím z shops.webhook_secret; číslo zásilky zapíše
// do databáze jako skutečný web (PATCH). Zásilkovna se nevolá: server testů
// nemá PACKETA_API_PASSWORD, platné číslo tak u štítku skončí 502. Test si
// zakládá vlastní e-shop (přepínač vypnutý, automat po zaplacení ho nebere),
// pro Přijmout nižší platbu druhý se zapnutým přepínačem, lidi a objednávky
// a po sobě je uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/balik-po-zaplaceni-routy.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, pozadavky, prihlas, serverBezi } from './pomocnici/server.js';
import { zakazkyKTestu } from './pomocnici/na-miru.js';
import { dejPodprojekty, projektSEshopy } from './pomocnici/podprojekty.js';
import { verejna } from './pomocnici/verejne.js';
import { hashKlice } from '../src/eshop-klice.js';
import { zalozNabidku } from '../src/nabidky.js';
import { zalozPoptavku } from '../src/poptavky.js';
import { DUVODY_POZASTAVENI, duvodyNaDetailu, prazskyCas } from '../src/expedice.js';
import { OKNO_DNI, UPOZORNENI_STORNO_NEJISTE, podejBalikyPoZaplaceni } from '../src/balik-po-zaplaceni.js';
import { sparujNezlikvidovane } from '../src/banka.js';
import { prazskeDatum, pridejDny } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Z procesu testu nic nesmí dojít do Resendu ani na web Toneráčku.
delete process.env.RESEND_API_KEY;
delete process.env.SHOP_WEBHOOK_SECRET;

/** Odpověď 502 webu e-shopu, když po pokusu o zásilku číslo v One SEIL nevidí (kód 'nejiste'). */
const NEJISTA = 'Balík se nepodařilo podat, podrobnosti jsou v alertu administrátorovi';
/** Text do regulárního výrazu doslova. */
const doslova = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Otázka okna Vyřízena po nejistém výsledku (src/stav-objednavky.js): vyřízení balík nepodá
 * a rada je táž jako na řádku Balík (radaPoNejistem), jen nejdřív Zpět.
 */
const VYRIZENI_PO_NEJISTEM = 'Balík se nepodá: web e-shopu ho minule nepotvrdil a zásilka mohla v Zásilkovně vzniknout.'
  + ' Vystaví se faktura a zákazník ji dostane e-mailem bez sledovacího čísla zásilky.'
  + ' Nejdřív zvolte Zpět a zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví;'
  + ' když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.';
/** Otázka okna Stornována po nejistém výsledku: z rady jen zrušení vzniklé zásilky. */
const STORNO_PO_NEJISTEM = 'Zásilka mohla v Zásilkovně vzniknout (poslední podání balíku nemá jistý výsledek) a storno v One SEIL ji nezruší:'
  + ' zkontrolujte Zásilkovnu a vzniklou zásilku zrušte.';
/** Věta o skladu po nejistém výsledku: expedice balík nepodá a objednávku zadrží. */
const SKLAD_PO_NEJISTEM = 'Do skladu nepůjde, dokud balík nepodáte ikonou v záhlaví: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží.';
/** Otázka volby výběru stavu v záhlaví detailu (data-potvrdit), bez volby undefined. */
const otazkaVolby = (t, hodnota) => t.match(new RegExp(`<option value="${doslova(hodnota)}" data-potvrdit="([^"]*)"`))?.[1];
/** Pořadí nejistého pokusu ve formuláři ikony (skryté pole nejisty_pokus), '' když tam není. */
const nejistyPokus = (html) => html.match(/<input type="hidden" name="nejisty_pokus" value="(\d+)">/)?.[1] ?? '';
/** Řádek Balík po nejistém výsledku doslova, pro každý stav objednávky stejný. */
const RADEK_PO_NEJISTEM = 'Web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. '
  + 'Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.';
/** Konec okna ikony po nejistém výsledku doslova (za „… skončil chybou: …“). */
const OKNO_PO_NEJISTEM = 'Zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. '
  + 'Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík; když vznikla, zrušte ji v Zásilkovně a pak podejte balík.';
/** Úryvky staré rady (odeslat ze Zásilkovny, vyřídit, slib e-mailu), které po nejistém výsledku na stránce být nesmí. */
const STARA_RADA = ['odešlete', 'vyřiďte', 'nový nezakládejte', 'e-mail s fakturou odejde', 'e-mail nepošle'];
// Řádek Sklad a hláška Odeslat do skladu na detailu zadržené po nejistém
// výsledku (opravy fáze 2 po kontrole, V6): radu nese řádek Balík, ikona je
// v záhlaví. Seznam a push dál celé DUVODY_POZASTAVENI.
const SKLAD_ZADRZENA_NA_DETAILU = 'web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout – balík podá jen ikona v záhlaví, postup je v řádku Balík';
/** Karta Základní údaje od řádku Balík po konec seznamu s řádkem Sklad, bez značek. */
const kartaBalikSklad = (t) => t.slice(t.indexOf('<dt>Balík</dt>'), t.indexOf('</dl>', t.indexOf('<dt>Sklad</dt>')))
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('ikona balíku a štítek proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const TAJEMSTVI = `tajemstvi-routy-${r}`;
  const FIRMA = `tst-bpr-pf-${r}`;
  const uklid = { users: [], sids: [], orders: [], shops: [], poptavky: [], ucty: [], faktury: [] };
  let sql; let web; let shop; let ucet; let zk; let dilna;
  let spravce; let omezeny; let sEshopem;
  let poradi = 0;
  /** E-shopy testu, kterým falešný web zapisuje číslo zásilky. */
  const eshopyWebu = [];

  /** Falešný web e-shopu: POST /api/orders/podat-balik, číslo zásilky zapíše do databáze před odpovědí. */
  function zalozWeb() {
    const volani = [];
    const chovani = new Map();
    const server = http.createServer(async (req, res) => {
      let telo = '';
      for await (const kus of req) telo += kus;
      let data = {};
      try { data = JSON.parse(telo || '{}'); } catch { /* prázdné */ }
      volani.push({ cesta: req.url, tajemstvi: req.headers['x-webhook-secret'], ...data });
      const odpovez = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (req.url !== '/api/orders/podat-balik' || req.method !== 'POST') return odpovez(404, { error: 'Nenalezeno' });
      if (req.headers['x-webhook-secret'] !== TAJEMSTVI) return odpovez(401, { error: 'Unauthorized' });
      const c = chovani.get(String(data.orderNumber)) ?? { status: 200 };
      // Pomalý web: číslo zásilky zapíše až po `zdrzeni` ms.
      if (c.zdrzeni) await new Promise((hotovo) => setTimeout(hotovo, c.zdrzeni));
      if (c.status !== 200) return odpovez(c.status, { error: c.chyba ?? `Zásilkovna vrátila ${c.status}` });
      const tracking = `Z${crypto.randomInt(1e9, 9e9)}`;
      await sql`UPDATE shop_orders SET tracking_number = ${tracking}, modified_at = NOW()
                WHERE order_number = ${String(data.orderNumber)} AND shop_id = ANY(${eshopyWebu}) AND tracking_number = ''`;
      return odpovez(200, { ok: true, tracking, uzPodano: false });
    });
    return new Promise((hotovo) => server.listen(0, '127.0.0.1', () => hotovo({
      server, volani, chovani, url: `http://127.0.0.1:${server.address().port}`,
      kolik: (order) => volani.filter((v) => v.orderNumber === order.order_number).length,
    })));
  }

  async function clovek(prefix, { admin = false, eshopy = null, podprojekty = [], pristupy = [], zakazy = [] } = {}) {
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active, jen_vybrane_eshopy)
      VALUES (${`bpr-${prefix}-${r}@example.invalid`}, 'x', 'Test', ${prefix}, ${admin}, TRUE, ${eshopy !== null})
      RETURNING id`;
    uklid.users.push(u.id);
    await dejPodprojekty(sql, u.id, podprojekty);
    for (const klic of pristupy) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, TRUE)`;
    for (const klic of zakazy) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    const { sid, cookie } = await prihlas(sql, u.id);
    uklid.sids.push(sid);
    return { id: u.id, ...pozadavky(cookie) };
  }

  /** Objednávka se zbožím a výdejním místem; zálohovka ve stavu `zaloha` (null = bez zálohovky). */
  async function objednavka({ platba = 'Bankovní převod', stav = 'Přijata', tracking = '', zaloha = 'Zaplacena', eshop = shop } = {}) {
    poradi += 1;
    const id = `bpr${r}${poradi}`;
    const [o] = await sql`
      INSERT INTO shop_orders (id, shop_id, order_number, status, payment_method, email, pickup_point_id, pickup_point_name,
                               tracking_number, total_price, first_name, last_name)
      VALUES (${id}, ${eshop.id}, ${`bpr-${r}-${poradi}`}, ${stav}, ${platba}, ${`jana-${r}@example.invalid`}, '12345',
              'Brno, trafika U Lípy', ${tracking}, 1000, 'Jana', 'Balíková')
      RETURNING *`;
    uklid.orders.push(id);
    await sql`INSERT INTO shop_order_items (order_id, sku, name, quantity, price) VALUES (${id}, 'C123', 'Toner', 1, 1000)`;
    if (zaloha) {
      await sql`
        INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id, amount, total_amount, currency, issue_date, paid_date, source)
        VALUES (${`${id}zf`}, 'proforma', ${`ZFR${r}${poradi}`}, ${zaloha}, ${eshop.id}, ${id}, 1000, 1000, 'CZK', CURRENT_DATE,
                ${zaloha === 'Zaplacena' ? sql`CURRENT_DATE` : null}, 'eshop')`;
    }
    return o;
  }

  /** Zaplacená objednávka zakázky na míru, kterou plete vybraná pletařka: objednavka() a k ní `poptavka` a `osloveni`. */
  async function zakazka({ stavPoptavky = 'prize_odeslana', upleteno = true, ...volby } = {}) {
    const o = await objednavka({ eshop: dilna, platba: 'Platba kartou', stav: 'Zaplaceno', zaloha: null, ...volby });
    const { p, n, o: osloveni } = await zk.nabidka(dilna, { osloveni: { cena_prace: 1500, upleteno_at: upleteno ? new Date() : null } });
    await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), zaplaceno_at = NOW(), shop_order_id = ${o.id}, na_miru = TRUE WHERE id = ${n.id}`;
    await sql`UPDATE poptavky SET stav = ${stavPoptavky} WHERE id = ${p.id}`;
    return { ...o, poptavka: p, osloveni };
  }

  const zaznam = async (o) => (await sql`SELECT * FROM podani_baliku WHERE order_id = ${o.id}`)[0];
  const cislo = async (o) => (await sql`SELECT tracking_number FROM shop_orders WHERE id = ${o.id}`)[0].tracking_number;
  /** Formulář ikony míří na veřejnou adresu (prepisOdpovedi), stará adresa POSTem projde taky. */
  const podat = async (kdo, o, telo = {}) => kdo.post(await verejna(sql, `/ucetnictvi/objednavky/${o.id}/podat-balik`), telo);
  const kam = (o, dotaz) => verejna(sql, `/ucetnictvi/objednavky/${o.id}?${dotaz}`);
  const nastaveniEshopu = async () => (await sql`SELECT balik_po_zaplaceni, balik_po_zaplaceni_od FROM shops WHERE id = ${shop.id}`)[0];

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 3, onnotice: () => {} });
    await serverBezi();
    web = await zalozWeb();
    [shop] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni)
      VALUES (${`bpr-${r}`}, ${`Balík routy ${r}`}, ${web.url}, TRUE, 'Balík routy', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', FALSE)
      RETURNING *`;
    eshopyWebu.push(shop.id);
    zk = zakazkyKTestu(sql);
    dilna = await zk.eshop({ vyrobni_kroky: true }, { url: web.url, webhook_secret: TAJEMSTVI });
    eshopyWebu.push(dilna.id);
    const { podprojekt } = await projektSEshopy(sql, { firmaId: FIRMA, nazev: `Balík routy ${r}`, eshopy: [shop.id] });
    spravce = await clovek('spravce', { admin: true });
    omezeny = await clovek('omezeny', { eshopy: [] });
    sEshopem = await clovek('s-eshopem', { eshopy: [shop.id], podprojekty: [podprojekt.get(shop.id)] });
  });

  after(async () => {
    if (!sql) return;
    if (uklid.sids.length) await sql`DELETE FROM session WHERE sid = ANY(${uklid.sids})`;
    if (uklid.poptavky.length) await sql`DELETE FROM poptavky WHERE id = ANY(${uklid.poptavky})`;
    const ucty = [...(ucet ? [ucet.id] : []), ...uklid.ucty];
    if (ucty.length) {
      await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ANY(${ucty})`;
      await sql`DELETE FROM accounting_bank_accounts WHERE id = ANY(${ucty})`;
    }
    if (uklid.faktury.length) await sql`DELETE FROM accounting_invoices WHERE id = ANY(${uklid.faktury})`;
    await zk?.uklid();
    if (uklid.orders.length) {
      await sql`DELETE FROM notification_log WHERE event_type IN ('balik_po_zaplaceni', 'nabidka_po_zaplaceni')
                  AND event_key LIKE ANY(${uklid.orders.map((i) => `${i}:%`)})`;
      await sql`UPDATE accounting_invoices SET proforma_invoice_id = NULL WHERE order_id = ANY(${uklid.orders})`;
      await sql`DELETE FROM accounting_invoices WHERE order_id = ANY(${uklid.orders})`;
      await sql`DELETE FROM shop_orders WHERE id = ANY(${uklid.orders})`;
    }
    await sql`DELETE FROM crm_companies WHERE id = ${FIRMA}`;
    if (uklid.users.length) await sql`DELETE FROM users WHERE id = ANY(${uklid.users})`;
    const eshopy = [...(shop ? [shop.id] : []), ...uklid.shops];
    if (eshopy.length) {
      await sql`DELETE FROM warehouse_dispatches WHERE shop_id = ANY(${eshopy})`;
      await sql`DELETE FROM invoice_number_series WHERE shop_id = ANY(${eshopy})`;
      await sql`DELETE FROM shops WHERE id = ANY(${eshopy})`;
    }
    await sql.end();
    await closeAll();
    await new Promise((hotovo) => web.server.close(hotovo));
  });

  test('nezaplacený převod: zpět s ?balik=nezaplaceno, web se nevolá, záznam nevznikne', async () => {
    for (const zaloha of ['Nezaplacena', null]) {
      const o = await objednavka({ zaloha });
      const res = await podat(spravce, o);
      assert.equal(res.status, 302, `zálohovka ${zaloha}`);
      assert.equal(res.headers.get('location'), await kam(o, 'balik=nezaplaceno'));
      assert.equal(web.kolik(o), 0, 'web e-shopu nic nedostal');
      assert.equal(await zaznam(o), undefined);
      assert.equal(await cislo(o), '');
    }
    const karta = await objednavka({ platba: 'Platba kartou', stav: 'Čeká na platbu', zaloha: null });
    assert.equal((await podat(spravce, karta)).headers.get('location'), await kam(karta, 'balik=nezaplaceno'));
    const storno = await objednavka({ stav: 'Stornována' });
    assert.equal((await podat(spravce, storno)).headers.get('location'), await kam(storno, 'balik=storno'));
    assert.equal(web.kolik(karta) + web.kolik(storno), 0);
  });

  test('zaplacený převod ze záložky Doklady: balík podaný, záznam s člověkem, podruhé uz-ma bez volání', async () => {
    const o = await objednavka();
    const res = await podat(spravce, o, { tab: 'doklady' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await kam(o, 'tab=doklady&balik=podano'));
    assert.equal(web.kolik(o), 1);
    const [volani] = web.volani.filter((v) => v.orderNumber === o.order_number);
    assert.deepEqual([volani.tajemstvi, volani.email], [TAJEMSTVI, o.email]);
    assert.match(await cislo(o), /^Z\d{10}$/);
    const z = await zaznam(o);
    assert.deepEqual([z.zdroj, z.uzivatel_id, z.pokusu, z.kod, z.chyba, z.podano_at instanceof Date], ['rucne', spravce.id, 1, '', '', true]);

    const detail = await spravce.get(res.headers.get('location'));
    assert.equal(detail.status, 200, 'detail po podání se otevře');

    const znovu = await podat(spravce, o, { tab: '<script>' });
    assert.equal(znovu.headers.get('location'), await kam(o, 'balik=uz-ma'), 'neznámá záložka do adresy nejde');
    assert.equal(web.kolik(o), 1, 'podruhé web nevolá');
  });

  test('záložka z formuláře podle práva: bez práva k vydaným objednávkám zboží zpět bez Ekonomiky', async () => {
    const bezEkonomiky = await clovek('bez-ekonomiky', { admin: true, zakazy: ['ucetnictvi.vydane-objednavky-zbozi'] });
    const o = await objednavka({ zaloha: 'Nezaplacena' });
    let res = await podat(bezEkonomiky, o, { tab: 'ekonomika' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await kam(o, 'balik=nezaplaceno'), 'Ekonomiku nevidí, do adresy nejde');
    res = await podat(bezEkonomiky, o, { tab: 'doklady' });
    assert.equal(res.headers.get('location'), await kam(o, 'tab=doklady&balik=nezaplaceno'), 'jiná záložka zůstane');
    res = await podat(spravce, o, { tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await kam(o, 'tab=ekonomika&balik=nezaplaceno'), 's právem zpět na Ekonomiku');
    assert.equal(web.kolik(o), 0, 'nezaplacené web nevolá');
  });

  test('chyba webu: ?balik=chyba-webu a ruční pokus znovu projde, odmítnutí ?balik=odmitnuto', async () => {
    const o = await objednavka();
    web.chovani.set(o.order_number, { status: 502 });
    const res = await podat(spravce, o, { tab: 'ekonomika' });
    assert.equal(res.headers.get('location'), await kam(o, 'tab=ekonomika&balik=chyba-webu'));
    let z = await zaznam(o);
    assert.deepEqual([z.kod, z.chyba, z.pokusu, z.podano_at], ['chyba-webu', 'Zásilkovna vrátila 502', 1, null]);
    assert.equal(await cislo(o), '');

    web.chovani.delete(o.order_number);
    assert.equal((await podat(spravce, o)).headers.get('location'), await kam(o, 'balik=podano'), 'ikona nečeká na odstup automatu');
    z = await zaznam(o);
    assert.deepEqual([z.kod, z.pokusu], ['', 2]);
    assert.equal(web.kolik(o), 2);

    const odmitnuta = await objednavka();
    web.chovani.set(odmitnuta.order_number, { status: 422, chyba: 'Objednávka nemá výdejní místo.' });
    assert.equal((await podat(spravce, odmitnuta)).headers.get('location'), await kam(odmitnuta, 'balik=odmitnuto'));
    assert.equal((await zaznam(odmitnuta)).kod, 'odmitnuto');
  });

  test('nejistý výsledek (502 „Balík se nepodařilo podat“): hláška, řádek Balík i okno ikony varují před druhou zásilkou, ikona pak podá', async () => {
    const o = await objednavka();
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA });
    const res = await podat(spravce, o);
    web.chovani.delete(o.order_number);
    assert.equal(res.headers.get('location'), await kam(o, 'balik=nejiste'));
    const z = await zaznam(o);
    assert.deepEqual([z.kod, z.chyba], ['nejiste', NEJISTA]);
    const t = await (await spravce.get(res.headers.get('location'))).text();
    assert.match(t, new RegExp(`data-balik-hlaska>\\s*⚠ ${doslova(`Web e-shopu balík nepotvrdil: ${NEJISTA}. Zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`)}`));
    assert.match(t, new RegExp(`data-balik-stav="podat">\\s*${doslova(RADEK_PO_NEJISTEM)}`));
    assert.match(t, /data-balik-chyba>Poslední pokus [^<]*\(ikonou na detailu\): Balík se nepodařilo podat, podrobnosti jsou v alertu administrátorovi<\/span>/);
    assert.match(t, new RegExp(`data-potvrdit="[^"]*${doslova(`skončil chybou: ${NEJISTA}. ${OKNO_PO_NEJISTEM}`)}"`));
    for (const stare of STARA_RADA) assert.ok(!t.includes(stare), `stará rada: ${stare}`);
    assert.equal(web.kolik(o), 1, 'otevření detailu web nevolá');
    assert.equal(nejistyPokus(t), '1', 'formulář nese pořadí pokusu, před kterým okno varuje');

    // Formulář bez pořadí (stránka otevřená před nejistým výsledkem, třeba
    // druhá karta) web nezavolá: hláška řekne proč a okno pak varuje.
    const stara = await podat(spravce, o);
    assert.equal(stara.headers.get('location'), await kam(o, 'balik=nejiste-mezitim'));
    assert.equal((await podat(spravce, o, { nejisty_pokus: '2' })).headers.get('location'), await kam(o, 'balik=nejiste-mezitim'));
    assert.equal(web.kolik(o), 1, 'bez varování ikona web nevolá');
    const poStare = await (await spravce.get(stara.headers.get('location'))).text();
    assert.match(poStare, new RegExp(`data-balik-hlaska>\\s*⚠ ${doslova(`Balík se nepodal, web e-shopu se nevolal: mezitím jiný pokus skončil nejistým výsledkem (${NEJISTA}) a zásilka mohla v Zásilkovně vzniknout. Automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`)}`));
    for (const stare of STARA_RADA) assert.ok(!poStare.includes(stare), `stará rada: ${stare}`);

    // Po otázce v okně ikona web zavolá: rozhoduje obsluha.
    assert.equal((await podat(spravce, o, { nejisty_pokus: nejistyPokus(poStare) })).headers.get('location'), await kam(o, 'balik=podano'));
    assert.equal(web.kolik(o), 2);
  });

  test('stránka otevřená před nejistým výsledkem: ikona web nezavolá, po obnovení s varováním ano', async () => {
    const o = await objednavka();
    const pred = await (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}`))).text();
    assert.match(pred, /data-balik="podat"/);
    assert.equal(nejistyPokus(pred), '', 'bez nejistého výsledku formulář pořadí nenese');
    // Mezitím jiný pokus (automat, druhá karta) skončil nejistým výsledkem.
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${o.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'automat')`;
    const res = await podat(spravce, o, { tab: 'doklady' });
    assert.equal(res.headers.get('location'), await kam(o, 'tab=doklady&balik=nejiste-mezitim'));
    assert.equal(web.kolik(o), 0, 'okno nevarovalo, web se nevolal');
    assert.deepEqual([(await zaznam(o)).pokusu, (await zaznam(o)).kod, (await zaznam(o)).zdroj], [1, 'nejiste', 'automat'], 'záznam beze změny');
    const po = await (await spravce.get(res.headers.get('location'))).text();
    assert.equal(nejistyPokus(po), '1');
    assert.match(po, new RegExp(`data-potvrdit="[^"]*${doslova(`skončil chybou: ${NEJISTA}. ${OKNO_PO_NEJISTEM}`)}"`));
    assert.equal((await podat(spravce, o, { nejisty_pokus: nejistyPokus(po) })).headers.get('location'), await kam(o, 'balik=podano'));
    assert.equal(web.kolik(o), 1);
  });

  test('vyřízení po nejistém výsledku: web se nevolá, objednávka vyřízená s fakturou, hláška řekne proč bez čísla zásilky', async () => {
    const o = await objednavka();
    web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA });
    assert.equal((await podat(spravce, o)).headers.get('location'), await kam(o, 'balik=nejiste'));
    web.chovani.delete(o.order_number);

    // Okno Vyřízena to řekne předem (priVyrizeni ze stavBalikuProDetail), storno varuje před zásilkou bez čísla.
    const pred = await (await spravce.get(await kam(o, 'tab=zakladni'))).text();
    assert.equal(otazkaVolby(pred, 'Vyřízena'), VYRIZENI_PO_NEJISTEM);
    // Zaplacená karta bez faktury: storno navíc nabídne doklad k přijaté platbě a dobropis.
    assert.equal(otazkaVolby(pred, 'Stornována'), `Objednávka je zaplacená a nemá fakturu. Zaškrtnutá volba vystaví daňový doklad k přijaté platbě a hned dobropis, DPH se tak vyrovná. Peníze pak vraťte zákazníkovi, postup se otevře po uložení. ${STORNO_PO_NEJISTEM}`);

    const res = await spravce.post(`/ucetnictvi/objednavky/${o.id}/stav`, { status: 'Vyřízena' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), await kam(o, 'balik=vyrizena-nejiste'));
    assert.equal(web.kolik(o), 1, 'vyřízení web nevolalo');
    const [stav] = await sql`SELECT status, tracking_number FROM shop_orders WHERE id = ${o.id}`;
    assert.deepEqual([stav.status, stav.tracking_number], ['Vyřízena', '']);
    assert.equal((await sql`SELECT id FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'issued'`).length, 1, 'faktura vznikla');
    assert.deepEqual([(await zaznam(o)).kod, (await zaznam(o)).zdroj], ['nejiste', 'rucne'], 'záznam beze změny');

    const t = await (await spravce.get(res.headers.get('location'))).text();
    assert.match(t, new RegExp(`data-balik-hlaska>\\s*⚠ ${doslova(`Objednávka je vyřízená bez čísla zásilky, e-mail s fakturou ho nenese. Web e-shopu balík nepotvrdil (${NEJISTA}) a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají. Zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou v záhlaví; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou.`)}`));
    // Ikona jde dál: okno řekne stejnou radu jako u nevyřízené a hned za ní,
    // že objednávka je už vyřízená (věta šablony pro každou vyřízenou bez čísla zásilky).
    assert.match(t, new RegExp(`data-potvrdit="[^"]*${doslova(`skončil chybou: ${NEJISTA}. ${OKNO_PO_NEJISTEM} Objednávka je už vyřízená: balík podejte, jen když opravdu odchází Zásilkovnou.`)}"`));
    // Řádek Balík radí totéž co u nevyřízené: zrušit vzniklou zásilku a podat ikonou.
    assert.match(t, new RegExp(`data-balik-stav="podat">\\s*${doslova(RADEK_PO_NEJISTEM)}`));
    for (const stare of STARA_RADA) assert.ok(!t.includes(stare), `stará rada u vyřízené: ${stare}`);
    assert.equal((await podat(spravce, o, { nejisty_pokus: nejistyPokus(t) })).headers.get('location'), await kam(o, 'balik=podano'));
    assert.equal(web.kolik(o), 2);

    // Vyřízení ze záložky: hláška na téže záložce (adresaObjednavky).
    const naDokladech = await objednavka();
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${naDokladech.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'automat')`;
    const zDokladu = await spravce.post(`/ucetnictvi/objednavky/${naDokladech.id}/stav`, { status: 'Vyřízena', tab: 'doklady' });
    assert.equal(zDokladu.headers.get('location'), await kam(naDokladech, 'tab=doklady&balik=vyrizena-nejiste'));
    assert.equal(web.kolik(naDokladech), 0, 'vyřízení web nevolalo');
    assert.match(await (await spravce.get(zDokladu.headers.get('location'))).text(), /data-balik-hlaska>\s*⚠ Objednávka je vyřízená bez čísla zásilky/);

    // Vyřízení bez nejistého výsledku dál bez hlášky o balíku; okno řeklo, že balík podá.
    const bezna = await objednavka();
    assert.match(otazkaVolby(await (await spravce.get(await kam(bezna, 'tab=zakladni'))).text(), 'Vyřízena'), /^Nejdřív se přes web e-shopu podá balík do Zásilkovny/);
    const vyrizena = await spravce.post(`/ucetnictvi/objednavky/${bezna.id}/stav`, { status: 'Vyřízena' });
    assert.equal(vyrizena.headers.get('location'), await verejna(sql, `/ucetnictvi/objednavky/${bezna.id}`));
    assert.equal(web.kolik(bezna), 1, 'vyřízení balík podalo');
  });

  // Okno Stornována i řádek Balík po stornu varují při téže podmínce (2. kolo
  // oprav fáze 2, F2O-Q-1): žádost bez odpovědi i po 5 minutách (cekaDo),
  // stornované objednávce se balík znovu nepodá a nejistotu nic nevyřeší.
  test('storno po nejistém výsledku nebo žádosti bez odpovědi (i po 5 minutách): řádek Balík krátce varuje jako okno Stornována, ikonou podat neradí', async () => {
    const nejista = await objednavka();
    const bezOdpovedi = await objednavka();
    const starsi = await objednavka();
    const stara = await objednavka();
    const chybou = await objednavka();
    const bezPokusu = await objednavka();
    await sql`
      INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
      VALUES (${nejista.id}, 1, 'nejiste', ${NEJISTA}, NOW() - INTERVAL '2 hours', 'automat'),
             (${bezOdpovedi.id}, 1, 'bez-odpovedi', 'fetch failed', NOW() - INTERVAL '1 minute', 'automat'),
             (${starsi.id}, 1, 'bez-odpovedi', 'Čeká se na odpověď webu e-shopu', NOW() - INTERVAL '9 minutes', 'automat'),
             (${stara.id}, 2, 'bez-odpovedi', 'fetch failed', NOW() - INTERVAL '3 days', 'rucne'),
             (${chybou.id}, 1, 'chyba-webu', 'HTTP 502', NOW() - INTERVAL '2 hours', 'automat')`;
    const vsechny = [nejista, bezOdpovedi, starsi, stara, chybou, bezPokusu];
    const varuji = [nejista, bezOdpovedi, starsi, stara];
    // Okno Stornována před stornem: varuje právě u nejistého výsledku a žádosti bez odpovědi.
    for (const o of vsechny) {
      const okno = otazkaVolby(await (await spravce.get(await kam(o, 'tab=zakladni'))).text(), 'Stornována') ?? '';
      assert.equal(okno.includes(STORNO_PO_NEJISTEM), varuji.includes(o), `okno storna ${o.id}: ${okno}`);
    }
    await sql`UPDATE shop_orders SET status = 'Stornována' WHERE id = ANY(${vsechny.map((o) => o.id)})`;
    const radek = async (o) => {
      const m = (await (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}`))).text())
        .match(/<dd data-balik-stav="([^"]*)">([\s\S]*?)<\/dd>/);
      assert.ok(m, `řádek Balík ${o.id}`);
      return [m[1], m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()];
    };
    assert.equal(UPOZORNENI_STORNO_NEJISTE, 'Zásilka mohla v Zásilkovně vzniknout (poslední podání balíku nemá jistý výsledek): když vznikla, zrušte ji tam.');
    for (const o of varuji) {
      const [stav, text] = await radek(o);
      assert.equal(stav, 'nelze', o.id);
      assert.ok(text.startsWith(`Objednávka je stornovaná, balík se nepodává. ${UPOZORNENI_STORNO_NEJISTE}`), text);
      // „(ikonou na detailu)“ u posledního pokusu je jen zdroj žádosti ('rucne'), ne rada.
      assert.ok(!/podejte/.test(text) && !/ikon/.test(text.replace(/Poslední pokus[\s\S]*$/, '')), `bez rady podat ikonou: ${text}`);
    }
    assert.match((await radek(stara))[1], /Poslední pokus .*\(ikonou na detailu\): fetch failed/);
    for (const o of [chybou, bezPokusu]) {
      const [stav, text] = await radek(o);
      assert.equal(stav, 'nelze', o.id);
      assert.ok(text.startsWith('Objednávka je stornovaná, balík se nepodává.'), text);
      assert.ok(!text.includes('mohla v Zásilkovně vzniknout'), `bez varování: ${text}`);
    }
    // Varování nezmizí s časem: každý pozdější návrat na detail ho ukáže (žádost před 9 minutami i před 3 dny).
    assert.match((await radek(starsi))[1], /Poslední pokus .*Čeká se na odpověď webu e-shopu/);
    assert.equal(vsechny.reduce((n, o) => n + web.kolik(o), 0), 0, 'detail web nevolá');
  });

  test('karta bez potvrzené platby: ikona šedá, okno Vyřízena řekne, že balík podá, a vyřízení ho podá', async () => {
    const karta = await objednavka({ platba: 'Platba kartou', stav: 'Čeká na platbu', zaloha: null });
    const t = await (await spravce.get(await kam(karta, 'tab=zakladni'))).text();
    assert.match(t, /<div class="obj-balik" data-balik="nelze">/, 'ikona nezaplacenou kartu nepodá');
    assert.equal(otazkaVolby(t, 'Vyřízena'), 'Nejdřív se přes web e-shopu podá balík do Zásilkovny, pak se vystaví faktura'
      + ' a zákazník ji dostane e-mailem se sledovacím číslem. Když se balík nepodá, e-mail odejde bez něj.'
      + ' Platba kartou zatím není potvrzená, balík se přesto podá a faktura se vystaví jako zaplacená.');
    const res = await spravce.post(`/ucetnictvi/objednavky/${karta.id}/stav`, { status: 'Vyřízena' });
    assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/objednavky/${karta.id}`));
    assert.equal(web.kolik(karta), 1, 'vyřízení balík podalo');
    assert.match(await cislo(karta), /^Z\d{10}$/);
    assert.equal((await zaznam(karta)).zdroj, 'vyrizeni');
  });

  test('žádost o balík bez odpovědi: okno Vyřízena řekne do kdy ho vyřízení nepodá, vyřízení web nevolá', async () => {
    const o = await objednavka();
    await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
              VALUES (${o.id}, 1, 'bez-odpovedi', 'fetch failed', NOW() - INTERVAL '1 minute', 'automat')`;
    const [{ konec }] = await sql`
      SELECT to_char((posledni_pokus_at + INTERVAL '5 minutes') AT TIME ZONE 'Europe/Prague', 'FMHH24:MI') AS konec
        FROM podani_baliku WHERE order_id = ${o.id}`;
    const t = await (await spravce.get(await kam(o, 'tab=zakladni'))).text();
    assert.match(t, /<div class="obj-balik" data-balik="probiha">/);
    assert.equal(otazkaVolby(t, 'Vyřízena'), 'Vystaví se faktura a zákazník ji dostane e-mailem. Předchozí žádost o balík ještě nemá odpověď'
      + ` a vyřízení ho do ${konec} znovu nepodá: když číslo zásilky mezitím nedorazí, e-mail odejde bez něj.`);
    const res = await spravce.post(`/ucetnictvi/objednavky/${o.id}/stav`, { status: 'Vyřízena' });
    assert.equal(res.headers.get('location'), await verejna(sql, `/ucetnictvi/objednavky/${o.id}`));
    assert.equal(web.kolik(o), 0, 'vyřízení v okně web nevolalo');
    assert.deepEqual([(await sql`SELECT status FROM shop_orders WHERE id = ${o.id}`)[0].status, await cislo(o)], ['Vyřízena', '']);
  });

  test('po nejistém výsledku u e-shopu se skladem: okno Vyřízena, řádek Sklad a seznam nic neslibují, Odeslat do skladu chybí', async () => {
    // Bez dnů expedice ji automat běžícího serveru nepošle.
    const [sklad] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni)
      VALUES (${`bpr-sn-${r}`}, ${`Balík sklad nejisté ${r}`}, ${web.url}, TRUE, 'Balík sklad', 'noreply@example.invalid', ${TAJEMSTVI},
              ${`sklad-n-${r}@example.invalid`}, '{}', FALSE)
      RETURNING *`;
    uklid.shops.push(sklad.id);
    const ceka = await objednavka({ eshop: sklad });
    const zadrzena = await objednavka({ eshop: sklad });
    const bezna = await objednavka({ eshop: sklad });
    await sql`UPDATE shop_orders SET warehouse_hold_reason = 'balik-nepodan' WHERE id = ${zadrzena.id}`;
    await sql`
      INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
      VALUES (${ceka.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'automat'),
             (${zadrzena.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'expedice')`;
    const html = async (o) => (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}`))).text();
    const ODESLAT = 'data-potvrdit="Odešle skladu hned e-mail s touto objednávkou a štítkem Zásilkovny. Pokračovat?"';

    let t = await html(ceka);
    assert.match(t, /data-sklad-stav="ceka"/);
    assert.ok(t.includes(SKLAD_PO_NEJISTEM), 'řádek Sklad jako okno Vyřízena');
    assert.ok(!t.includes('zásilka se podá až při expedici'));
    assert.ok(!t.includes(ODESLAT), 'bez tlačítka Odeslat do skladu');
    assert.equal(otazkaVolby(t, 'Vyřízena'), `${VYRIZENI_PO_NEJISTEM} ${SKLAD_PO_NEJISTEM}`);

    t = await html(zadrzena);
    assert.match(t, /data-sklad-stav="blokovano"/);
    assert.ok(t.includes(`Nešlo do skladu: ${SKLAD_ZADRZENA_NA_DETAILU}`));
    assert.ok(!t.includes('na detailu objednávky'), 'detail neodkazuje sám na sebe');
    assert.ok(!t.includes(ODESLAT), 'zadržená po nejistém výsledku bez tlačítka');
    assert.ok(otazkaVolby(t, 'Vyřízena').endsWith(` ${SKLAD_PO_NEJISTEM}`), otazkaVolby(t, 'Vyřízena'));

    // Bez nejistého výsledku beze změny: tlačítko i slib expedice.
    t = await html(bezna);
    assert.ok(t.includes('Čeká na ruční odeslání – automat neposílá – zásilka se podá až při expedici'));
    assert.ok(t.includes(ODESLAT), 'běžná čekající s tlačítkem');
    assert.ok(otazkaVolby(t, 'Vyřízena').endsWith(' Vyřízení ji z expedice do skladu nevyřadí.'), otazkaVolby(t, 'Vyřízena'));

    // Seznam: tooltip čekající po nejistém výsledku nic neslibuje.
    const seznam = await (await spravce.get(`/ucetnictvi/objednavky?eshop=${encodeURIComponent(sklad.slug)}&sklad=ceka`)).text();
    const radek = async (o) => {
      const adresa = await verejna(sql, `/ucetnictvi/objednavky/${o.id}`);
      const m = seznam.match(new RegExp(`<tr data-href="${doslova(adresa)}"[\\s\\S]*?</tr>`));
      assert.ok(m, `řádek ${o.id} v seznamu`);
      return m[0];
    };
    assert.ok((await radek(ceka)).includes('title="Zaplaceno – do skladu nepůjde, dokud balík nepodáte ikonou na detailu: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží"'));
    assert.ok((await radek(bezna)).includes('title="Zaplaceno – automat neposílá, do skladu jde jen ručně, zásilka se podá při expedici"'));
    assert.equal(web.kolik(ceka) + web.kolik(zadrzena) + web.kolik(bezna), 0, 'detail ani seznam web nevolají');
  });

  test('zadržení expedicí po nejistém výsledku: detail i seznam řeknou, co dělat; jiný nepodaný balík beze změny', async () => {
    const nepotvrzen = DUVODY_POZASTAVENI['balik-nepotvrzen'];
    assert.ok(nepotvrzen, 'text důvodu po nejistém výsledku');
    // Nešlo do skladu jen u e-shopu se skladem: bez adresy skladu je zaplacená
    // objednávka K objednání u dodavatele (src/stav-skladu.js). Bez dnů
    // expedice ji automat běžícího serveru nepošle.
    const [sklad] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni)
      VALUES (${`bpr-sk-${r}`}, ${`Balík sklad ${r}`}, ${web.url}, TRUE, 'Balík sklad', 'noreply@example.invalid', ${TAJEMSTVI},
              ${`sklad-${r}@example.invalid`}, '{}', FALSE)
      RETURNING *`;
    uklid.shops.push(sklad.id);
    const nejista = await objednavka({ eshop: sklad });
    const jina = await objednavka({ eshop: sklad });
    await sql`UPDATE shop_orders SET warehouse_hold_reason = 'balik-nepodan' WHERE id = ANY(${[nejista.id, jina.id]})`;
    await sql`
      INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
      VALUES (${nejista.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'expedice'),
             (${jina.id}, 1, 'chyba-webu', 'Zásilkovna vrátila 502', NOW(), 'expedice')`;
    const detail = async (o, dotaz = '') => (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}${dotaz}`))).text();
    const poNejistem = await detail(nejista);
    assert.match(poNejistem, /data-sklad-stav="blokovano"/);
    // Detail (V6): řádek Sklad radu neopakuje a mluví o ikoně v záhlaví, radu řekne jednou řádek Balík.
    assert.equal(duvodyNaDetailu({ radaVBaliku: true })['balik-nepotvrzen'], SKLAD_ZADRZENA_NA_DETAILU);
    assert.ok(poNejistem.includes(`Nešlo do skladu: ${SKLAD_ZADRZENA_NA_DETAILU}`), 'řádek Sklad po nejistém výsledku');
    assert.match(poNejistem, new RegExp(`data-balik-stav="podat">\\s*${doslova(RADEK_PO_NEJISTEM)}`), 'radu nese řádek Balík');
    const karta = kartaBalikSklad(poNejistem);
    assert.equal(karta.split('zrušte ji v Zásilkovně').length - 1, 1, `rada jednou: ${karta}`);
    assert.ok(!poNejistem.includes('na detailu objednávky'), 'detail neodkazuje sám na sebe');
    // Hláška ručního odeslání (?expedice=) bere týž text jako řádek Sklad.
    const [beh] = await sql`
      INSERT INTO warehouse_dispatches (shop_id, kind, run_date, status, held_count, order_id, finished_at)
      VALUES (${sklad.id}, 'rucni', CURRENT_DATE, 'chyba', 1, ${nejista.id}, NOW()) RETURNING id`;
    assert.ok((await detail(nejista, `?expedice=${beh.id}`)).includes(`Do skladu nic neodešlo: ${SKLAD_ZADRZENA_NA_DETAILU}`), 'hláška expedice po nejistém výsledku');
    const t = await detail(jina);
    assert.ok(t.includes(`Nešlo do skladu: ${DUVODY_POZASTAVENI['balik-nepodan']}`), 'jiný nepodaný balík jako dřív');
    assert.ok(!t.includes(nepotvrzen));

    const res = await spravce.get(`/ucetnictvi/objednavky?eshop=${encodeURIComponent(sklad.slug)}&sklad=blokovano`);
    assert.equal(res.status, 200);
    const seznam = await res.text();
    const radek = async (o) => {
      const adresa = await verejna(sql, `/ucetnictvi/objednavky/${o.id}`);
      const m = seznam.match(new RegExp(`<tr data-href="${doslova(adresa)}"[\\s\\S]*?</tr>`));
      assert.ok(m, `řádek ${o.id} v seznamu`);
      return m[0];
    };
    assert.ok((await radek(nejista)).includes(`title="Nešlo do skladu: ${nepotvrzen}"`), 'seznam po nejistém výsledku');
    assert.ok((await radek(jina)).includes(`title="Nešlo do skladu: ${DUVODY_POZASTAVENI['balik-nepodan']}"`));

    // Rada je pro každý stav objednávky stejná: s vydanou fakturou i vyřízená
    // ukážou tentýž důvod jako objednávka bez faktury. Zase u e-shopu se
    // skladem: vyřízená objednávka e-shopu bez skladu je Vyřízeno.
    const sFakturou = await objednavka({ eshop: sklad });
    const vyrizena = await objednavka({ eshop: sklad, stav: 'Vyřízena' });
    for (const o of [sFakturou, vyrizena]) {
      await sql`UPDATE shop_orders SET warehouse_hold_reason = 'balik-nepodan' WHERE id = ${o.id}`;
      await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
                VALUES (${o.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'expedice')`;
      await sql`
        INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id, amount, total_amount, currency, issue_date, source)
        VALUES (${`${o.id}fv`}, 'issued', ${`FVR-${o.id}`}, 'Zaplacena', ${sklad.id}, ${o.id}, 1000, 1000, 'CZK', CURRENT_DATE, 'eshop')`;
    }
    assert.equal(nepotvrzen, 'web e-shopu balík nepotvrdil a zásilka mohla v Zásilkovně vzniknout: automat, vyřízení ani ranní expedice balík samy znovu nepodají – '
      + 'zkontrolujte Zásilkovnu: když zásilka nevznikla, podejte balík ikonou na detailu objednávky; když vznikla, zrušte ji v Zásilkovně a pak podejte balík ikonou');
    assert.deepEqual(Object.keys(DUVODY_POZASTAVENI).filter(k => k.startsWith('balik-nepotvrzen')), ['balik-nepotvrzen'], 'bez variant podle stavu');
    for (const o of [sFakturou, vyrizena]) {
      const t = await detail(o);
      assert.ok(t.includes(`Nešlo do skladu: ${SKLAD_ZADRZENA_NA_DETAILU}`), `detail ${o.id}`);
      for (const stare of STARA_RADA) assert.ok(!t.includes(stare), `stará rada na detailu ${o.id}: ${stare}`);
    }
    const sRadou = await (await spravce.get(`/ucetnictvi/objednavky?eshop=${encodeURIComponent(sklad.slug)}&sklad=blokovano`)).text();
    for (const o of [sFakturou, vyrizena]) {
      const adresa = await verejna(sql, `/ucetnictvi/objednavky/${o.id}`);
      assert.ok(sRadou.match(new RegExp(`<tr data-href="${doslova(adresa)}"[\\s\\S]*?</tr>`))?.[0].includes(`title="Nešlo do skladu: ${nepotvrzen}"`), `seznam ${o.id}`);
    }

    // S číslem zásilky (podala ji ikona) starý kód neplatí, ať řekne detail i seznam totéž.
    await sql`UPDATE shop_orders SET tracking_number = 'Z1234567895' WHERE id = ${nejista.id}`;
    assert.ok((await detail(nejista)).includes(`Nešlo do skladu: ${DUVODY_POZASTAVENI['balik-nepodan']}`));
    const poIkone = await (await spravce.get(`/ucetnictvi/objednavky?eshop=${encodeURIComponent(sklad.slug)}&sklad=blokovano`)).text();
    const adresa = await verejna(sql, `/ucetnictvi/objednavky/${nejista.id}`);
    assert.ok(poIkone.match(new RegExp(`<tr data-href="${doslova(adresa)}"[\\s\\S]*?</tr>`))?.[0].includes(`title="Nešlo do skladu: ${DUVODY_POZASTAVENI['balik-nepodan']}"`));
    assert.equal(web.kolik(nejista) + web.kolik(jina) + web.kolik(sFakturou) + web.kolik(vyrizena), 0, 'detail ani seznam web nevolají');
  });

  test('nejistý výsledek před ranní expedicí: řádek Sklad ani seznam neslibují, že balík podá expedice, Odeslat do skladu chybí', async () => {
    // E-shop se skladem a kadencí jako Toneráček. Den expedice za tři dny, ať
    // tik expedice na serveru objednávky testu mezitím nezadrží.
    const den = ((prazskyCas().den + 2) % 7) + 1;
    const [sSkladem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, warehouse_dispatch_time, balik_po_zaplaceni)
      VALUES (${`bpr-sr-${r}`}, ${`Balík sklad ranní ${r}`}, ${web.url}, TRUE, 'Balík sklad', 'noreply@example.invalid', ${TAJEMSTVI},
              'sklad@example.invalid', ${`{${den}}`}, '06:00', FALSE)
      RETURNING *`;
    uklid.shops.push(sSkladem.id);
    eshopyWebu.push(sSkladem.id);

    // Věta o skladu po nejistém výsledku je jedna (skladPoNejistem v src/stav-skladu.js):
    // řádek Sklad jako okno Vyřízena, seznam s ikonou na detailu.
    const SEZNAM_PO_NEJISTEM = 'Zaplaceno – do skladu nepůjde, dokud balík nepodáte ikonou na detailu: expedice ho po nejistém výsledku sama nepodá a objednávku zadrží';
    const OKNO_SKLADU = 'Odešle skladu hned e-mail s touto objednávkou a štítkem Zásilkovny. Pokračovat?';
    const TLACITKO_SKLADU = 'Pošle skladu hned e-mail s touto objednávkou a štítkem na sklad@example.invalid, stejně jako automatická expedice (';
    const detail = async (o) => (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}`))).text();
    /** Text řádku Sklad na detailu (za ikonou stavu). */
    const sklad = (t) => t.match(/<dt>Sklad<\/dt>[\s\S]*?<\/svg>\s*([^<]*?)\s*<\/span>/)?.[1];
    /** Tooltip sloupce Sklad u objednávky v seznamu e-shopu. */
    const vSeznamu = async (eshop, o) => {
      const seznam = await (await spravce.get(`/ucetnictvi/objednavky?eshop=${encodeURIComponent(eshop.slug)}`)).text();
      const adresa = await verejna(sql, `/ucetnictvi/objednavky/${o.id}`);
      const radek = seznam.match(new RegExp(`<tr data-href="${doslova(adresa)}"[\\s\\S]*?</tr>`))?.[0];
      assert.ok(radek, `řádek ${o.id} v seznamu`);
      return radek.match(/<span title="([^"]*)" aria-label/)?.[1];
    };
    const nejisty = (o) => sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
                               VALUES (${o.id}, 1, 'nejiste', ${NEJISTA}, NOW(), 'automat')`;

    // Automat po zaplacení dostal 502 „Balík se nepodařilo podat“, ranní expedice ještě neběžela.
    // Tlačítko Odeslat do skladu po nejistém výsledku chybí (ruční běh by objednávku jen zadržel).
    const prijata = await objednavka({ eshop: sSkladem });
    const vyrizena = await objednavka({ eshop: sSkladem, stav: 'Vyřízena' });
    for (const o of [prijata, vyrizena]) {
      await nejisty(o);
      const t = await detail(o);
      assert.equal(sklad(t), SKLAD_PO_NEJISTEM, `${o.status}: řádek Sklad`);
      assert.ok(!t.includes(`data-potvrdit="${OKNO_SKLADU}"`), `${o.status}: bez tlačítka Odeslat do skladu`);
      assert.ok(!t.includes(TLACITKO_SKLADU), `${o.status}: titulek neslibuje e-mail skladu`);
      assert.ok(!t.includes('zásilka se podá'), `${o.status}: bez slibu podání při expedici`);
      assert.match(t, new RegExp(`data-balik-stav="podat">\\s*${doslova(RADEK_PO_NEJISTEM)}`), `${o.status}: řádek Balík radí totéž`);
      assert.equal(await vSeznamu(sSkladem, o), SEZNAM_PO_NEJISTEM, `${o.status}: seznam`);
    }

    // Bez nejistého výsledku jako dřív: balík podá expedice.
    const bezna = await objednavka({ eshop: sSkladem });
    const t = await detail(bezna);
    assert.match(sklad(t), /^Čeká na příští expedici \([^)]+\) – zásilka se podá až při expedici$/);
    assert.ok(t.includes(`data-potvrdit="${OKNO_SKLADU}"`));
    assert.ok(t.includes(`title="${TLACITKO_SKLADU}`));
    assert.match(await vSeznamu(sSkladem, bezna), /^Zaplaceno – půjde do skladu v příští expedici \([^)]+\), zásilka se podá při expedici$/);

    // E-shop bez skladu (expedice není, src/stav-skladu.js): zboží je potřeba
    // objednat u dodavatele, o expedici ani podání balíku sloupec Sklad nic neříká.
    const bezSkladu = await objednavka();
    await nejisty(bezSkladu);
    assert.equal(await vSeznamu(shop, bezSkladu), 'Zaplaceno – zboží je potřeba objednat u dodavatele');
    assert.equal(sklad(await detail(bezSkladu)),
      'Zaplaceno – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.');

    // Ruční odeslání (POST bez tlačítka) ji jen zadrží: web se nevolá, sklad nic nedostane.
    const res = await spravce.post(`/ucetnictvi/objednavky/${prijata.id}/expedice`, {});
    assert.equal(res.status, 302);
    const zadrzena = await (await spravce.get(res.headers.get('location'))).text();
    assert.ok(zadrzena.includes(`Do skladu nic neodešlo: ${SKLAD_ZADRZENA_NA_DETAILU}`), 'hláška ručního běhu');
    assert.equal(sklad(zadrzena), `Nešlo do skladu: ${SKLAD_ZADRZENA_NA_DETAILU}`);
    assert.equal(await vSeznamu(sSkladem, prijata), `Nešlo do skladu: ${DUVODY_POZASTAVENI['balik-nepotvrzen']}`, 'seznam beze změny');
    assert.ok(!zadrzena.includes(`data-potvrdit="${OKNO_SKLADU}"`), 'zadržená po nejistém výsledku: tlačítko dál chybí');
    const [d] = await sql`SELECT warehouse_hold_reason, warehouse_sent_at FROM shop_orders WHERE id = ${prijata.id}`;
    assert.deepEqual([d.warehouse_hold_reason, d.warehouse_sent_at], ['balik-nepodan', null]);

    // Po podání ikonou má vyřízená číslo zásilky: do skladu půjde v příští expedici se štítkem.
    assert.equal((await podat(spravce, vyrizena, { nejisty_pokus: nejistyPokus(await detail(vyrizena)) })).headers.get('location'),
      await kam(vyrizena, 'balik=podano'));
    const poIkone = await detail(vyrizena);
    assert.match(sklad(poIkone), /^Čeká na příští expedici \([^)]+\)$/);
    assert.ok(poIkone.includes(`data-potvrdit="${OKNO_SKLADU}"`));
    assert.ok(poIkone.includes(`title="${TLACITKO_SKLADU}`));
    assert.match(await vSeznamu(sSkladem, vyrizena), /^Zaplaceno – půjde do skladu v příští expedici \([^)]+\)$/);
    assert.deepEqual([web.kolik(prijata), web.kolik(vyrizena), web.kolik(bezna), web.kolik(bezSkladu)], [0, 1, 0, 0], 'web zavolala jen ikona');
  });

  test('zrušené párování se po stažení z Fio samo nevrátí: dodatečné párování pohyb přeskočí, automat balík nepodá, ručně spárovat jde', async () => {
    // E-shop s přepínačem: zaplacenou zálohovku by automat po zaplacení vzal a balík podal.
    const [sPrepinacem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-zf-${r}`}, ${`Balík znovu ${r}`}, ${web.url}, TRUE, 'Balík znovu', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW() - INTERVAL '1 hour')
      RETURNING *`;
    uklid.shops.push(sPrepinacem.id);
    eshopyWebu.push(sPrepinacem.id);
    const [ucetFio] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr Fio ${r}`}, ${`bprfio${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetFio.id);
    const log = { info() {}, warn() {}, error() {} };
    try {
      const o = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const zf = `${o.id}zf`;
      const vs = String(crypto.randomInt(1_000_000_000, 9_999_999_999));
      await sql`UPDATE accounting_invoices SET number = ${`ZF${vs}`} WHERE id = ${zf}`;
      // Pohyb jako ze stažení z Fio (external_id, bez importu CSV) s VS zálohovky.
      const [t] = await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, variable_symbol)
        VALUES (${ucetFio.id}, ${`bpr-fio-${r}`}, 'credit', 1000, 'CZK', CURRENT_DATE, ${vs}) RETURNING id`;
      const pohyb = async () => (await sql`SELECT matched_invoice_id, matched_by FROM accounting_bank_transactions WHERE id = ${t.id}`)[0];
      const zalohovka = async () => (await sql`SELECT status, bank_transaction_id FROM accounting_invoices WHERE id = ${zf}`)[0];

      await sparujNezlikvidovane(sql);
      assert.deepEqual(await pohyb(), { matched_invoice_id: zf, matched_by: null }, 'dodatečné párování podle VS');
      assert.deepEqual(await zalohovka(), { status: 'Zaplacena', bank_transaction_id: t.id });

      // Obsluha párování zruší: zálohovka zase nezaplacená, pohyb si pamatuje kdo.
      assert.equal((await spravce.post(`/ucetnictvi/banka/${t.id}/zrusit-parovani`, {})).status, 302);
      assert.deepEqual(await pohyb(), { matched_invoice_id: null, matched_by: spravce.id });
      assert.deepEqual(await zalohovka(), { status: 'Nezaplacena', bank_transaction_id: null });

      // Další stažení z Fio pohyb přeskočí: zálohovka zůstane nezaplacená a automat nic nepodá.
      await sparujNezlikvidovane(sql);
      assert.deepEqual(await pohyb(), { matched_invoice_id: null, matched_by: spravce.id }, 'zrušení se samo nevrátí');
      assert.equal((await zalohovka()).status, 'Nezaplacena');
      assert.deepEqual(await podejBalikyPoZaplaceni(sql, log, { orderId: o.id, notify: async () => {} }), []);
      assert.equal(web.kolik(o), 0, 'web e-shopu nic nedostal');
      assert.equal(await cislo(o), '');

      // Ručně spárovat jde dál: zálohovka zaplacená, značku přepíše párující, automat po zaplacení balík podá.
      const rucne = await spravce.post(`/ucetnictvi/banka/${t.id}/parovat`, { document_type: 'invoice', document_id: zf });
      assert.equal(rucne.status, 302);
      assert.deepEqual(await pohyb(), { matched_invoice_id: zf, matched_by: spravce.id });
      assert.deepEqual(await zalohovka(), { status: 'Zaplacena', bank_transaction_id: t.id });
      assert.equal(web.kolik(o), 1, 'po ručním párování balík po zaplacení');
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${sPrepinacem.id}`;
    }
  });

  test('zrušené párování běžné objednávky: zálohovka zase nezaplacená a automat balík nepodá; jiná platba, faktura i B2B beze změny', async () => {
    // E-shop s přepínačem: zaplacenou zálohovku bez pohybu by automat vzal jako ruční úhradu a balík podal.
    const [sPrepinacem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-zp-${r}`}, ${`Balík zrušení ${r}`}, ${web.url}, TRUE, 'Balík zrušení', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW() - INTERVAL '1 hour')
      RETURNING *`;
    uklid.shops.push(sPrepinacem.id);
    eshopyWebu.push(sPrepinacem.id);
    const [ucetZruseni] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr zrušení ${r}`}, ${`bprzr${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetZruseni.id);
    let pohybu = 0;
    /** Spárovaný příjem k dokladu jako po párování v bance (doklad Zaplacena s odkazem na pohyb). */
    const sparuj = async (dokladId, castka = 1000) => {
      pohybu += 1;
      const [t] = await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, matched_invoice_id, matched_at)
        VALUES (${ucetZruseni.id}, ${`bpr-zr-${r}-${pohybu}`}, 'credit', ${castka}, 'CZK', CURRENT_DATE, ${dokladId}, NOW())
        RETURNING id`;
      await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = CURRENT_DATE, bank_transaction_id = ${t.id} WHERE id = ${dokladId}`;
      return t.id;
    };
    const zrus = async (txId) => assert.equal((await spravce.post(`/ucetnictvi/banka/${txId}/zrusit-parovani`, {})).status, 302);
    const stavDokladu = async (id) => (await sql`SELECT status, paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${id}`)[0];
    const log = { info() {}, warn() {}, error() {} };
    try {
      // Jediná platba: zálohovka se vrací na Nezaplacena, automat ji nevezme a web nic nedostane.
      const o = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      await zrus(await sparuj(`${o.id}zf`));
      assert.deepEqual(await stavDokladu(`${o.id}zf`), { status: 'Nezaplacena', paid_date: null, bank_transaction_id: null });
      assert.deepEqual(await podejBalikyPoZaplaceni(sql, log, { orderId: o.id, notify: async () => {} }), []);
      assert.equal(web.kolik(o), 0, 'web e-shopu nic nedostal');
      assert.equal(await cislo(o), '');
      assert.equal(await zaznam(o), undefined);

      // Zůstala jiná spárovaná platba: zálohovka zůstává zaplacená, po zrušení i té se vrací.
      const dve = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const prvni = await sparuj(`${dve.id}zf`, 600);
      const druha = await sparuj(`${dve.id}zf`, 400);
      await zrus(prvni);
      assert.equal((await stavDokladu(`${dve.id}zf`)).status, 'Zaplacena', 'jiná platba zůstala');
      await zrus(druha);
      assert.equal((await stavDokladu(`${dve.id}zf`)).status, 'Nezaplacena');

      // Konečná faktura už je (zaplacená i nezaplacená): zálohovka zůstává; stornovaná faktura nebrání.
      for (const [stavFaktury, ocekavany] of [['Zaplacena', 'Zaplacena'], ['Nezaplacena', 'Zaplacena'], ['Storno', 'Nezaplacena']]) {
        const sFakturou = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
        const pohyb = await sparuj(`${sFakturou.id}zf`);
        await sql`
          INSERT INTO accounting_invoices (id, type, number, status, shop_id, order_id, amount, total_amount, currency, issue_date, source)
          VALUES (${`${sFakturou.id}fv`}, 'issued', ${`FVR-${sFakturou.id}`}, ${stavFaktury}, ${sPrepinacem.id}, ${sFakturou.id},
                  1000, 1000, 'CZK', CURRENT_DATE, 'eshop')`;
        await zrus(pohyb);
        assert.equal((await stavDokladu(`${sFakturou.id}zf`)).status, ocekavany, `konečná faktura ${stavFaktury}`);
      }

      // Potvrzení platby odešlo, párování se pak zrušilo: řádek na detailu nesmí vypadat, že je zaplaceno.
      const potvrzena = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const platbaPotvrzene = await sparuj(`${potvrzena.id}zf`);
      await sql`INSERT INTO potvrzeni_plateb (order_id, shop_id, proforma_id, email, stav, odeslano_at)
                VALUES (${potvrzena.id}, ${sPrepinacem.id}, ${`${potvrzena.id}zf`}, ${potvrzena.email}, 'odeslano', '2026-12-16T09:00:00Z')`;
      const radekPotvrzeni = async () => {
        const t = await (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${potvrzena.id}`))).text();
        return t.match(/color:var\(--ton-([a-z]+)-text\);margin:8px 0 0;" data-potvrzeni-platby>([^<]*)<\/p>/)?.slice(1);
      };
      assert.deepEqual(await radekPotvrzeni(), ['ok', `Potvrzení platby odesláno 16. 12. 2026 na ${potvrzena.email}.`]);
      await zrus(platbaPotvrzene);
      assert.equal((await stavDokladu(`${potvrzena.id}zf`)).status, 'Nezaplacena');
      assert.deepEqual(await radekPotvrzeni(),
        ['varovani', `Potvrzení platby odesláno 16. 12. 2026 na ${potvrzena.email}, zálohová faktura ale teď zaplacená není.`]);

      // Zálohovka bez objednávky (B2B): zrušení párování stav nemění jako dřív.
      const b2b = `bpr-b2b-${r}`;
      await sql`
        INSERT INTO accounting_invoices (id, type, number, status, amount, total_amount, currency, issue_date, source)
        VALUES (${b2b}, 'proforma', ${`ZFB${r}`}, 'Nezaplacena', 1000, 1000, 'CZK', CURRENT_DATE, 'rucne')`;
      uklid.faktury.push(b2b);
      await zrus(await sparuj(b2b));
      assert.equal((await stavDokladu(b2b)).status, 'Zaplacena', 'zálohovka bez objednávky beze změny');
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${sPrepinacem.id}`;
    }
  });

  test('zrušení párování z detailu zálohovky: okno jako v Bance, zálohovka zase nezaplacená, zpět na detail, zpětná likvidace pár nezaškrtne', async () => {
    const OKNO = 'data-potvrdit="Zrušit párování? Platba se pak sama znovu nespáruje, spárujete ji ručně."';
    const [ucetDetail] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr detail ${r}`}, ${`bprdt${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetDetail.id);
    const o = await objednavka({ zaloha: 'Nezaplacena' });
    const zf = `${o.id}zf`;
    const vs = String(crypto.randomInt(1_000_000_000, 9_999_999_999));
    await sql`UPDATE accounting_invoices SET number = ${`ZF${vs}`} WHERE id = ${zf}`;
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date, variable_symbol)
      VALUES (${ucetDetail.id}, 'credit', 1000, 'CZK', ${prazskeDatum(new Date())}, ${vs}) RETURNING id`;
    const detail = `/ucetnictvi/vydane-faktury/${zf}`;
    const verejnyDetail = await verejna(sql, detail);
    assert.equal((await spravce.post(`/ucetnictvi/banka/${t.id}/parovat`, { document_type: 'invoice', document_id: zf, redirect_to: detail })).status, 302);
    assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${zf}`)[0].status, 'Zaplacena');

    // Okno na detailu zálohovky stejné jako v Bance, formulář vrací na detail.
    const html = await (await spravce.get(verejnyDetail)).text();
    const karta = html.slice(html.indexOf('data-sparovany-pohyb'));
    assert.ok(karta.includes(OKNO), 'okno na detailu zálohovky');
    assert.ok([detail, verejnyDetail].includes(karta.match(/name="redirect_to" value="([^"]+)"/)?.[1]), 'redirect_to na detail');
    assert.ok((await (await spravce.get(`/ucetnictvi/banka?ucet=${ucetDetail.id}`)).text()).includes(OKNO), 'okno v Bance');

    const zrus = await spravce.post(`/ucetnictvi/banka/${t.id}/zrusit-parovani`, { redirect_to: verejnyDetail });
    assert.equal(zrus.status, 302);
    assert.equal(zrus.headers.get('location'), verejnyDetail, 'zpět na detail zálohovky');
    const [z] = await sql`SELECT status, paid_date, bank_transaction_id FROM accounting_invoices WHERE id = ${zf}`;
    assert.deepEqual(z, { status: 'Nezaplacena', paid_date: null, bank_transaction_id: null });
    const [pohyb] = await sql`SELECT matched_invoice_id, matched_by FROM accounting_bank_transactions WHERE id = ${t.id}`;
    assert.deepEqual(pohyb, { matched_invoice_id: null, matched_by: spravce.id }, 'značka: kdo párování zrušil');

    // Zpětná likvidace pár navrhne, ale nezaškrtnutý a s důvodem.
    const navrh = await (await spravce.get('/ucetnictvi/banka/zpetna-likvidace?od=2026-01-01')).text();
    assert.ok(navrh.includes(`value="${t.id}:${zf}"`), 'pár je v návrhu');
    assert.ok(!navrh.includes(`value="${t.id}:${zf}" checked`), 'nezaškrtnutý');
    assert.ok(navrh.includes('Párování této platby někdo ručně zrušil.'));
  });

  test('Zrušit párování na detailu přijaté faktury: stejné okno a návrat na detail', async () => {
    const [ucetPrijate] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr přijaté ${r}`}, ${`bprpf${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetPrijate.id);
    const pf = `bpr-pf-${r}`;
    await sql`
      INSERT INTO accounting_invoices (id, type, number, supplier_number, status, supplier, amount, total_amount, currency, issue_date, source)
      VALUES (${pf}, 'received', ${`PF${r}`}, ${`D${r}`}, 'Nezaplacena', 'Dodavatel', 500, 500, 'CZK', CURRENT_DATE, 'rucne')`;
    uklid.faktury.push(pf);
    const [t] = await sql`
      INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date)
      VALUES (${ucetPrijate.id}, 'debit', 500, 'CZK', ${prazskeDatum(new Date())}) RETURNING id`;
    const detail = `/ucetnictvi/prijate-faktury/${pf}`;
    const verejnyDetail = await verejna(sql, detail);
    assert.equal((await spravce.post(`/ucetnictvi/banka/${t.id}/parovat`, { document_type: 'invoice', document_id: pf, redirect_to: detail })).status, 302);
    const html = await (await spravce.get(verejnyDetail)).text();
    const karta = html.slice(html.indexOf(`/ucetnictvi/banka/${t.id}/zrusit-parovani`));
    assert.ok(karta.startsWith(`/ucetnictvi/banka/${t.id}/zrusit-parovani" data-potvrdit="Zrušit párování? Platba se pak sama znovu nespáruje, spárujete ji ručně."`), 'okno na detailu přijaté');
    assert.ok([detail, verejnyDetail].includes(karta.match(/name="redirect_to" value="([^"]+)"/)?.[1]), 'redirect_to na detail');
    const zrus = await spravce.post(`/ucetnictvi/banka/${t.id}/zrusit-parovani`, { redirect_to: verejnyDetail });
    assert.equal(zrus.headers.get('location'), verejnyDetail);
    await sql`UPDATE accounting_invoices SET bank_transaction_id = NULL WHERE id = ${pf}`;
  });

  test('zpětná likvidace na e-shopu s přepínačem: balík na pozadí jen u nedávné platby, odpověď na web nečeká', async () => {
    const [sPrepinacem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-zl-${r}`}, ${`Balík zpětně ${r}`}, ${web.url}, TRUE, 'Balík zpětně', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW() - INTERVAL '1 hour')
      RETURNING *`;
    uklid.shops.push(sPrepinacem.id);
    eshopyWebu.push(sPrepinacem.id);
    const [ucetZl] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr zpětně ${r}`}, ${`bprzl${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetZl.id);
    const dnes = prazskeDatum(new Date());
    const platba = async (den) => {
      const o = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const zf = `${o.id}zf`;
      const vs = String(crypto.randomInt(1_000_000_000, 9_999_999_999));
      await sql`UPDATE accounting_invoices SET number = ${`ZF${vs}`} WHERE id = ${zf}`;
      const [t] = await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date, variable_symbol)
        VALUES (${ucetZl.id}, 'credit', 1000, 'CZK', ${den}, ${vs}) RETURNING id`;
      return { o, zf, par: `${t.id}:${zf}` };
    };
    try {
      const nedavna = await platba(pridejDny(dnes, -2));
      const stara = await platba(pridejDny(dnes, -(OKNO_DNI + 6)));
      // Pomalý web e-shopu: odpověď zpětné likvidace na něj čekat nesmí.
      web.chovani.set(nedavna.o.order_number, { status: 200, zdrzeni: 2500 });

      const navrh = await (await spravce.get('/ucetnictvi/banka/zpetna-likvidace?od=2026-01-01')).text();
      assert.ok(navrh.includes(`value="${nedavna.par}"`) && !navrh.includes(`value="${nedavna.par}" checked`), 'nedávná platba nezaškrtnutá');
      assert.ok(navrh.includes(`Objednávka #${nedavna.o.order_number} ještě nemá balík Zásilkovny: po zaplacení se může hned podat.`));
      assert.ok(navrh.includes(`value="${stara.par}" checked`), 'starou platbu automat nevezme: bez varování');

      const zacatek = Date.now();
      const res = await spravce.post('/ucetnictvi/banka/zpetna-likvidace', new URLSearchParams([
        ['od', '2026-01-01'], ['pary', nedavna.par], ['pary', stara.par],
      ]));
      const trvani = Date.now() - zacatek;
      assert.equal(res.status, 302);
      assert.match(res.headers.get('location'), /hotovo=1&zaplaceno=2&pripojeno=0&preskoceno=0/);
      assert.ok(trvani < 2500, `odpověď za ${trvani} ms nečekala na web e-shopu`);
      assert.equal(await cislo(nedavna.o), '', 'balík se teprve podává na pozadí');

      for (let i = 0; i < 150 && !(await cislo(nedavna.o)); i += 1) await new Promise((hotovo) => setTimeout(hotovo, 100));
      assert.match(await cislo(nedavna.o), /^Z\d+$/, 'nedávné platbě běh na pozadí balík podal');
      assert.equal(web.kolik(nedavna.o), 1);
      assert.equal(web.kolik(stara.o), 0, `platba starší ${OKNO_DNI} dní balík nepodá`);
      assert.equal(await cislo(stara.o), '');
      for (const x of [nedavna, stara]) assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${x.zf}`)[0].status, 'Zaplacena');
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${sPrepinacem.id}`;
    }
  });

  test('pohyb přiřazený k ručně zaplacené zálohovce: zpětná likvidace, Zlikvidovat bankou i Spárovat řeknou, že se může podat balík', async () => {
    const VAROVANI = 'Objednávka ještě nemá balík Zásilkovny: po přiřazení platby se může hned podat.';
    const [sPrepinacem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-pp-${r}`}, ${`Balík přiřazení ${r}`}, ${web.url}, TRUE, 'Balík přiřazení', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW() - INTERVAL '1 hour')
      RETURNING *`;
    uklid.shops.push(sPrepinacem.id);
    eshopyWebu.push(sPrepinacem.id);
    const [ucetPp] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr přiřazení ${r}`}, ${`bprpp${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetPp.id);
    const dnes = prazskeDatum(new Date());
    // Zálohovka zaplacená ručně před dnem zapnutí přepínače (automat ji nebere),
    // příjem s jejím VS a přesnou částkou dorazil až teď a sám se nespároval.
    const rucne = async (den) => {
      const o = await objednavka({ eshop: sPrepinacem, zaloha: 'Zaplacena' });
      const zf = `${o.id}zf`;
      const vs = String(crypto.randomInt(1_000_000_000, 9_999_999_999));
      await sql`UPDATE accounting_invoices SET number = ${`ZF${vs}`}, paid_date = ${den}, modified_at = NOW() - INTERVAL '3 days' WHERE id = ${zf}`;
      const [t] = await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, currency, transaction_date, variable_symbol)
        VALUES (${ucetPp.id}, 'credit', 1000, 'CZK', ${den}, ${vs}) RETURNING id`;
      return { o, zf, tx: t.id, cisloZf: `ZF${vs}`, par: `${t.id}:${zf}` };
    };
    const radek = (html, par) => {
      const i = html.indexOf(`<tr data-par="${par}">`);
      return i < 0 ? '' : html.slice(i, html.indexOf('</tr>', i));
    };
    const coSeStane = (html, par) => radek(html, par).match(/<div data-co-se-stane>([^<]*)<\/div>/)?.[1];
    const doklady = async (x) => (await (await spravce.get(`/api/banka/doklady?type=issued&q=${x.cisloZf}`)).json()).find((d) => d.id === x.zf);
    try {
      const nedavna = await rucne(pridejDny(dnes, -3));
      const okno = await rucne(pridejDny(dnes, -3));
      const stara = await rucne(pridejDny(dnes, -(OKNO_DNI + 6)));

      // Zpětná likvidace: nedávná úhrada nezaškrtnutá s varováním, stará beze změny.
      const navrh = await (await spravce.get('/ucetnictvi/banka/zpetna-likvidace?od=2026-01-01')).text();
      assert.ok(radek(navrh, nedavna.par).includes(`value="${nedavna.par}"`) && !navrh.includes(`value="${nedavna.par}" checked`), 'nedávná úhrada nezaškrtnutá');
      assert.ok(radek(navrh, nedavna.par).includes(`Objednávka #${nedavna.o.order_number} ještě nemá balík Zásilkovny: po přiřazení platby se může hned podat.`));
      assert.equal(coSeStane(navrh, nedavna.par), 'Už zaplacený: přiřadí pohyb a může se podat balík');
      assert.ok(navrh.includes(`value="${stara.par}" checked`), `úhrada starší ${OKNO_DNI} dní: bez varování`);
      assert.equal(coSeStane(navrh, stara.par), 'Už zaplacený: jen přiřadí pohyb');

      // Okno Zlikvidovat bankou na detailu zálohovky a Spárovat v Bance.
      const detail = async (x) => (await spravce.get(await verejna(sql, `/ucetnictvi/vydane-faktury/${x.zf}`))).text();
      const sBalikem = await detail(okno);
      assert.ok(sBalikem.includes('(faktura je zaplacená, přiřadí se pohyb a den úhrady zůstane)'));
      assert.ok(sBalikem.includes('data-balik-po-pripojeni') && sBalikem.includes(VAROVANI));
      const bezBaliku = await detail(stara);
      assert.ok(bezBaliku.includes('(faktura je zaplacená, přiřadí se jen pohyb a den úhrady zůstane)'));
      assert.ok(!bezBaliku.includes('data-balik-po-pripojeni'));
      assert.deepEqual([(await doklady(okno))?.balik, (await doklady(stara))?.balik], [true, false], '/api/banka/doklady');

      // Schválení v zpětné likvidaci: balík na pozadí, staré úhradě ne.
      const res = await spravce.post('/ucetnictvi/banka/zpetna-likvidace', new URLSearchParams([
        ['od', '2026-01-01'], ['pary', nedavna.par], ['pary', stara.par],
      ]));
      assert.match(res.headers.get('location'), /hotovo=1&zaplaceno=0&pripojeno=2&preskoceno=0/);
      for (let i = 0; i < 150 && !(await cislo(nedavna.o)); i += 1) await new Promise((hotovo) => setTimeout(hotovo, 100));
      assert.match(await cislo(nedavna.o), /^Z\d+$/, 'po přiřazení balík podal běh na pozadí');
      assert.equal(web.kolik(nedavna.o), 1);

      // Okno Zlikvidovat bankou (ruční párování): balík ještě v požadavku.
      const navrat = `/ucetnictvi/vydane-faktury/${okno.zf}`;
      assert.equal((await spravce.post(`/ucetnictvi/banka/${okno.tx}/parovat`, { document_type: 'invoice', document_id: okno.zf, redirect_to: navrat })).status, 302);
      assert.match(await cislo(okno.o), /^Z\d+$/, 'ruční párování podá balík hned');
      assert.equal(web.kolik(okno.o), 1);
      assert.deepEqual((await sql`SELECT status, paid_date::text AS den FROM accounting_invoices WHERE id = ${okno.zf}`)[0],
        { status: 'Zaplacena', den: pridejDny(dnes, -3) }, 'den úhrady zůstane');

      await new Promise((hotovo) => setTimeout(hotovo, 500));
      assert.equal(web.kolik(stara.o), 0, `úhrada starší ${OKNO_DNI} dní balík nepodá ani po přiřazení`);
      assert.equal(await cislo(stara.o), '');
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${sPrepinacem.id}`;
    }
  });

  test('detail: ikona v záhlaví podle stavu balíku, řádek Balík a hláška po podání', async () => {
    const html = async (o, dotaz = '') => {
      const res = await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}${dotaz}`));
      assert.equal(res.status, 200, `detail ${dotaz}`);
      return res.text();
    };
    // Ikona balíku má v záhlaví vlastní obal vedle výběru stavu (otázky výběru sem nepatří).
    const zahlavi = (t) => {
      const z = t.match(/<div class="page-header-akce">\s*<div class="obj-balik" data-balik="([a-z]+)">([\s\S]*?)\n {4}<\/div>/);
      assert.ok(z, 'ikona balíku v záhlaví');
      return { stav: z[1], html: z[2] };
    };

    // Zaplacený převod bez čísla: formulář podání, potvrzení oknem One SEIL.
    const o = await objednavka();
    let t = await html(o);
    let z = zahlavi(t);
    assert.equal(z.stav, 'podat');
    assert.ok(z.html.includes(`action="${await verejna(sql, `/ucetnictvi/objednavky/${o.id}/podat-balik`)}"`), 'formulář na veřejnou adresu');
    assert.match(z.html, /data-potvrdit="Web e-shopu založí zásilku na výdejní místo Brno, trafika U Lípy\. Štítek pak otevřete touto ikonou\."/);
    assert.match(z.html, /data-potvrdit-nadpis="Podat balík do Zásilkovny\?" data-potvrdit-ano="Podat balík"/);
    assert.match(z.html, /<button type="submit" class="btn btn-outline btn-ikona" title="Podat balík a připravit štítek" aria-label="Podat balík a připravit štítek">/);
    assert.match(t, /data-balik-stav="podat">\s*Zatím nepodaný\. Podáte ho ikonou balíku v záhlaví\.\s*<\/dd>/);
    // E-shop bez adresy skladu nic do skladu neposílá: zaplacenou objednávku je potřeba objednat u dodavatele (src/stav-skladu.js).
    assert.match(t, /data-sklad-stav="k_objednani"/, 'zaplacená objednávka e-shopu bez skladu');
    assert.ok(t.includes('Zaplaceno – zboží je potřeba objednat u dodavatele. Vydanou objednávku založíte v seznamu objednávek akcí Objednat u dodavatele.'));
    assert.doesNotMatch(t, /zásilka se podá až při expedici/, 'e-shop bez e-mailu skladu expedici nemá');
    assert.doesNotMatch(t, /data-balik-hlaska/);
    assert.doesNotMatch(t, /\bconfirm\(/, 'žádný systémový confirm()');

    // Po podání: hláška s číslem a odkazem na štítek, v záhlaví tiskárna bez otázky, řádek Balík zmizí.
    const res = await podat(spravce, o);
    t = await (await spravce.get(res.headers.get('location'))).text();
    z = zahlavi(t);
    const stitek = await verejna(sql, `/ucetnictvi/objednavky/${o.id}/stitek`);
    assert.equal(z.stav, 'stitek');
    assert.ok(z.html.includes(`<a href="${stitek}" target="_blank" rel="noopener" class="btn btn-outline btn-ikona"`), z.html);
    assert.match(z.html, /aria-label="Štítek Zásilkovny Z \d{3} \d{3} \d{4}"/);
    assert.doesNotMatch(z.html, /data-potvrdit/, 'zaplacená objednávka: štítek bez otázky');
    assert.match(t, /data-balik-hlaska>\s*✓ Balík je podaný, číslo zásilky Z \d{3} \d{3} \d{4}\./);
    assert.ok(t.includes(`<a href="${stitek}" target="_blank" rel="noopener">Otevřít štítek</a>`), 'odkaz na štítek v hlášce');
    assert.doesNotMatch(t, /data-balik-stav=/, 's číslem zásilky řádek Balík není');
    // Štítek jen ikonou v záhlaví (a odkazem v hlášce po podání), karta Platba a doprava jen sleduje zásilku.
    assert.doesNotMatch(t, /Štítek PDF/);
    assert.equal(t.split('/stitek"').length - 1, 2, 'na štítek vede jen ikona a odkaz v hlášce');
    assert.ok(t.includes(`<a href="https://tracking.packeta.com/cs/${await cislo(o)}" target="_blank"`), 'sledování zásilky zůstává');
    assert.doesNotMatch(await html(o, '?balik=chyba-webu'), /data-balik-hlaska/, 'chybová hláška vedle hotového štítku neplatí');

    // Chyba posledního pokusu: hláška, řádek Balík s časem a zdrojem, otázka ikony ji zmíní.
    const chybna = await objednavka();
    web.chovani.set(chybna.order_number, { status: 502 });
    const poChybe = await podat(spravce, chybna);
    web.chovani.delete(chybna.order_number);
    t = await (await spravce.get(poChybe.headers.get('location'))).text();
    assert.match(t, /data-balik-hlaska>\s*⚠ Balík se nepodal: Zásilkovna vrátila 502\. Zkuste to za chvíli znovu\./);
    assert.match(t, /data-balik-chyba>Poslední pokus \d{1,2}\.\s\d{1,2}\.\s\d{1,2}:\d{2} \(ikonou na detailu\): Zásilkovna vrátila 502<\/span>/);
    z = zahlavi(t);
    assert.equal(z.stav, 'podat', 'ikona jde zkusit znovu');
    assert.match(z.html, /Předchozí pokus \([^)]*\) skončil chybou: Zásilkovna vrátila 502\./);

    // Nezaplacený převod: šedá ikona s důvodem, bez formuláře; e-shop bez přepínače nic neslibuje.
    const nezaplacena = await objednavka({ zaloha: 'Nezaplacena' });
    t = await html(nezaplacena);
    z = zahlavi(t);
    assert.equal(z.stav, 'nelze');
    assert.match(z.html, /role="img" aria-disabled="true" title="Štítek až po zaplacení: zálohová faktura není zaplacená\."/);
    assert.doesNotMatch(t, /podat-balik/);
    assert.match(t, /data-balik-stav="nelze">\s*Štítek až po zaplacení: zálohová faktura není zaplacená\.\s*<\/dd>/);

    // Vyřízená bez čísla zásilky: potvrzení se zeptá, jestli balík opravdu odchází Zásilkovnou.
    const vyrizena = await objednavka({ stav: 'Vyřízena' });
    t = await html(vyrizena, '?balik=%3Cscript%3E');
    assert.match(zahlavi(t).html, /Objednávka je už vyřízená: balík podejte, jen když opravdu odchází Zásilkovnou\./);
    assert.doesNotMatch(t, /data-balik-hlaska/, 'neznámý kód z adresy se nevykreslí');
    assert.equal(web.kolik(nezaplacena) + web.kolik(vyrizena), 0, 'otevření detailu web nevolá');
  });

  test('detail: e-shop s přepínačem slíbí balík po zaplacení u nezaplaceného převodu', async () => {
    const [sPrepinacem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-dt-${r}`}, ${`Balík detail ${r}`}, ${web.url}, TRUE, 'Balík detail', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW())
      RETURNING *`;
    uklid.shops.push(sPrepinacem.id);
    try {
      const o = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const t = await (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}`))).text();
      assert.match(t, /data-balik-stav="nelze">\s*Štítek až po zaplacení: zálohová faktura není zaplacená\. Balík se podá sám, jakmile platba dorazí\./);
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${sPrepinacem.id}`;
    }
  });

  test('detail: po nejistém pokusu a zrušeném párování balík po zaplacení neslíbí, radí jako po nejistém výsledku; automat ho po nové platbě nepodá', async () => {
    const [sPrepinacem] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-nj-${r}`}, ${`Balík nejistý ${r}`}, ${web.url}, TRUE, 'Balík nejistý', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW() - INTERVAL '1 hour')
      RETURNING *`;
    uklid.shops.push(sPrepinacem.id);
    eshopyWebu.push(sPrepinacem.id);
    const [ucetNejiste] = await sql`
      INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr nejistý ${r}`}, ${`bprnj${r}`}, 'CZK') RETURNING id`;
    uklid.ucty.push(ucetNejiste.id);
    const log = { info() {}, warn() {}, error() {} };
    let pohybu = 0;
    const zaplat = async (o) => {
      pohybu += 1;
      const [t] = await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, matched_invoice_id, matched_at)
        VALUES (${ucetNejiste.id}, ${`bpr-nj-${r}-${pohybu}`}, 'credit', 1000, 'CZK', CURRENT_DATE, ${`${o.id}zf`}, NOW())
        RETURNING id`;
      await sql`UPDATE accounting_invoices SET status = 'Zaplacena', paid_date = CURRENT_DATE, bank_transaction_id = ${t.id} WHERE id = ${`${o.id}zf`}`;
      return t.id;
    };
    /** Řádek Balík na detailu: [stav, text bez řádku s chybou posledního pokusu]. */
    const radek = async (o) => (await (await spravce.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}`))).text())
      .match(/data-balik-stav="([a-z]+)">\s*([^<]*?)\s*(?:<br>|<\/dd>)/)?.slice(1);
    const NEZAPLACENO = 'Štítek až po zaplacení: zálohová faktura není zaplacená.';
    try {
      // Zaplaceno pohybem, automat dostal od webu nejistý výsledek, pak se párování zrušilo.
      const o = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const pohyb = await zaplat(o);
      web.chovani.set(o.order_number, { status: 502, chyba: NEJISTA });
      assert.deepEqual((await podejBalikyPoZaplaceni(sql, log, { orderId: o.id, notify: async () => {} })).map((x) => x.kod), ['nejiste']);
      web.chovani.delete(o.order_number);
      assert.equal((await spravce.post(`/ucetnictvi/banka/${pohyb}/zrusit-parovani`, {})).status, 302);
      assert.equal((await sql`SELECT status FROM accounting_invoices WHERE id = ${`${o.id}zf`}`)[0].status, 'Nezaplacena');
      assert.deepEqual(await radek(o), ['nelze', `${NEZAPLACENO} ${RADEK_PO_NEJISTEM}`], 'bez slibu, s radou po nejistém výsledku');

      // Odmítnutí webem a vyčerpané pokusy automatu: bez slibu i bez rady po nejistém výsledku.
      const odmitnuta = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      const vycerpana = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      await sql`INSERT INTO podani_baliku (order_id, pokusu, kod, chyba, posledni_pokus_at, zdroj)
                VALUES (${odmitnuta.id}, 1, 'odmitnuto', 'Web e-shopu podání odmítl', NOW() - INTERVAL '2 hours', 'automat'),
                       (${vycerpana.id}, 3, 'chyba-webu', 'Zásilkovna vrátila 502', NOW() - INTERVAL '2 hours', 'automat')`;
      for (const x of [odmitnuta, vycerpana]) assert.deepEqual(await radek(x), ['nelze', NEZAPLACENO], x.id);
      // Kontrola: bez pokusu automat po zaplacení balík podá, detail to slíbí.
      const bezPokusu = await objednavka({ eshop: sPrepinacem, zaloha: 'Nezaplacena' });
      assert.deepEqual(await radek(bezPokusu), ['nelze', `${NEZAPLACENO} Balík se podá sám, jakmile platba dorazí.`]);

      // Nová platba: automat nejistou ani ostatní nevezme, kontrolní podá.
      for (const x of [o, odmitnuta, vycerpana, bezPokusu]) await zaplat(x);
      for (const x of [o, odmitnuta, vycerpana]) {
        assert.deepEqual(await podejBalikyPoZaplaceni(sql, log, { orderId: x.id, notify: async () => {} }), [], x.id);
      }
      assert.equal((await podejBalikyPoZaplaceni(sql, log, { orderId: bezPokusu.id, notify: async () => {} }))[0]?.vysledek, 'podano');
      assert.deepEqual([web.kolik(o), web.kolik(odmitnuta), web.kolik(vycerpana), web.kolik(bezPokusu)], [1, 0, 0, 1]);
      assert.deepEqual(await radek(o), ['podat', RADEK_PO_NEJISTEM], 'po zaplacení podá jen ikona');
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${sPrepinacem.id}`;
    }
  });

  test('zakázka na míru: ikona čeká na hotový kus, pak podá balík a přepne i poptávku', async () => {
    const CEKA = 'Balík se podá, až poptávku přepnete na Poslat zákazníkovi.';
    const stavPoptavky = async (o) => (await sql`SELECT stav FROM poptavky WHERE id = ${o.poptavka.id}`)[0].stav;
    const detail = async (o) => (await spravce.get(await kam(o, 'tab=zakladni'))).text();
    const radekBaliku = (t) => t.match(/data-balik-stav="([a-z]+)">([\s\S]*?)<\/dd>/).slice(1).map((x) => x.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim());

    const nehotova = await zakazka({ upleteno: false });
    let t = await detail(nehotova);
    assert.deepEqual(radekBaliku(t), ['nelze', CEKA], 'řádek Balík ani neslibuje balík po zaplacení, ani neposílá na ikonu');
    assert.match(t, /<div class="obj-balik" data-balik="nelze">/);
    assert.ok(!t.includes('/podat-balik'), 'ikona nic neodešle');
    assert.equal(otazkaVolby(t, 'Vyřízena'), 'Vystaví se faktura a zákazník ji dostane e-mailem, bez sledovacího čísla zásilky.', 'okno Vyřízena balík neslibuje');
    // Stránka, která ikonu ještě měla (vrácený kus, starší verze): nic se nestane.
    assert.equal((await podat(spravce, nehotova)).headers.get('location'), await kam(nehotova, 'balik=ceka-na-kus'));
    await spravce.post(`/ucetnictvi/objednavky/${nehotova.id}/stav`, { status: 'Vyřízena' });
    assert.deepEqual([web.kolik(nehotova), await cislo(nehotova), await stavPoptavky(nehotova), await zaznam(nehotova)], [0, '', 'prize_odeslana', undefined]);

    const hotova = await zakazka();
    t = await detail(hotova);
    assert.deepEqual(radekBaliku(t), ['podat', `Zatím nepodaný. ${CEKA}`]);
    assert.ok(t.includes('data-potvrdit="Založí se zásilka na jméno zákazníka, poptávka se přepne na Poslat zákazníkovi a pletařka hned dostane číslo zásilky. Je kus upletený a zkontrolovaný?"'));
    web.chovani.set(hotova.order_number, { status: 502, chyba: NEJISTA });
    assert.equal((await podat(spravce, hotova)).headers.get('location'), await kam(hotova, 'balik=nejiste'));
    web.chovani.delete(hotova.order_number);
    assert.deepEqual([await stavPoptavky(hotova), web.kolik(hotova)], ['poslat_zakaznikovi', 1], 'chyba balíku stav nevrací');
    // Podruhé jen ze stránky, která před druhou zásilkou varovala.
    t = await detail(hotova);
    assert.match(t, /data-potvrdit="Založí se zásilka na jméno zákazníka\. Je kus upletený\? Předchozí pokus \([^)]*\) skončil chybou: /);
    assert.ok(t.includes(OKNO_PO_NEJISTEM));
    assert.equal((await podat(spravce, hotova)).headers.get('location'), await kam(hotova, 'balik=nejiste-mezitim'));
    assert.equal((await podat(spravce, hotova, { nejisty_pokus: nejistyPokus(t) })).headers.get('location'), await kam(hotova, 'balik=podano'));
    assert.match(await cislo(hotova), /^Z\d{10}$/);
    assert.deepEqual([web.kolik(hotova), (await zaznam(hotova)).zdroj, (await zaznam(hotova)).uzivatel_id], [2, 'rucne', spravce.id]);
    const udalosti = await sql`SELECT detail, created_by FROM poptavky_udalosti WHERE poptavka_id = ${hotova.poptavka.id} AND druh = 'stav'`;
    assert.deepEqual(udalosti.map((u) => [u.detail, u.created_by]), [[{ z: 'prize_odeslana', na: 'poslat_zakaznikovi' }, spravce.id]]);
    // Co balíku brání i bez toho, je vidět dál. Že se podá sám, jakmile platba dorazí, tu neplatí.
    const bezMista = await zakazka();
    await sql`UPDATE shop_orders SET pickup_point_id = '' WHERE id = ${bezMista.id}`;
    assert.deepEqual(radekBaliku(await detail(bezMista)), ['nelze', `Objednávka nemá výdejní místo Zásilkovny, balík nejde podat. ${CEKA}`]);
    const nezaplacena = await zakazka({ platba: 'Bankovní převod', stav: 'Přijata', zaloha: 'Nezaplacena' });
    assert.deepEqual(radekBaliku(await detail(nezaplacena)), ['nelze', `Štítek až po zaplacení: zálohová faktura není zaplacená. ${CEKA}`]);
    // Hotový kus odeslaný bez oznámení pletařky: přepnutá poptávka stačí.
    const prepnuta = await zakazka({ upleteno: false, stavPoptavky: 'poslat_zakaznikovi' });
    assert.deepEqual(radekBaliku(await detail(prepnuta)), ['podat', 'Zatím nepodaný. Podáte ho ikonou balíku v záhlaví.']);
    assert.equal((await podat(spravce, prepnuta)).headers.get('location'), await kam(prepnuta, 'balik=podano'));
  });

  test('příze na jméno pletařky: ikona ji po výpadku webu podá a poptávku nepřepne', async () => {
    const o = await zakazka({ stavPoptavky: 'objednana', upleteno: false });
    await sql`
      UPDATE nabidky SET doruceni = 'prijemce', prijemce_jmeno = 'M', prijemce_prijmeni = 'S', prijemce_telefon = '+420608000111',
             prijemce_pletarka_id = (SELECT pletarka_id FROM poptavky_pletarky WHERE id = ${o.osloveni})
       WHERE shop_order_id = ${o.id}`;
    web.chovani.set(o.order_number, { status: 502 });
    assert.equal((await podat(spravce, o)).headers.get('location'), await kam(o, 'balik=chyba-webu'));
    web.chovani.delete(o.order_number);
    assert.equal((await podat(spravce, o)).headers.get('location'), await kam(o, 'balik=podano'));
    assert.match(await cislo(o), /^Z\d{10}$/);
    assert.equal(web.kolik(o), 2);
    assert.equal((await sql`SELECT stav FROM poptavky WHERE id = ${o.poptavka.id}`)[0].stav, 'objednana', 'kus se teprve uplete');
  });

  test('dvojklik na ikonu běžné objednávky: web se zavolá jednou, druhé klepnutí počká na výsledek', async () => {
    const o = await objednavka();
    web.chovani.set(o.order_number, { status: 200, zdrzeni: 300 });
    const adresy = (await Promise.all([podat(spravce, o), podat(spravce, o)])).map((res) => res.headers.get('location'));
    assert.deepEqual(adresy.sort(), [await kam(o, 'balik=podano'), await kam(o, 'balik=uz-ma')]);
    assert.equal(web.kolik(o), 1);
  });

  test('storno zakázky, kterou plete pletařka: okno i detail připomenou poptávku, její číslo a odkaz jen tomu, kdo ji vidí', async () => {
    const jednatel = await clovek('jednatel', { admin: true, pristupy: ['ucetnictvi.poptavky-vse'] });
    const bezPoptavek = await clovek('bez-poptavek', { admin: true, zakazy: ['ucetnictvi.poptavky'], pristupy: ['ucetnictvi.poptavky-vse'] });
    const detail = async (kdo, o) => (await kdo.get(await kam(o, 'tab=zakladni'))).text();
    const hlaska = (t) => t.match(/data-zrusit-poptavku>([\s\S]*?)<\/div>/)?.[1].replace(/\s+/g, ' ').trim();
    const BEZ_CISLA = 'Zrušte i poptávku, jinak pletařka plete dál.';
    const o = await zakazka({ upleteno: false });
    const veta = `Zrušte i poptávku ${o.poptavka.cislo}, jinak pletařka plete dál.`;
    const t = await detail(jednatel, o);
    assert.ok(otazkaVolby(t, 'Stornována').includes(veta));
    assert.equal(hlaska(t), undefined, 'před stornem jen v okně');
    // Bez práva k poptávkám, nebo s právem, ale poptávku vyřizuje někdo jiný (správce testu).
    for (const kdo of [bezPoptavek, spravce]) assert.ok(otazkaVolby(await detail(kdo, o), 'Stornována').includes(BEZ_CISLA));

    await spravce.post(`/ucetnictvi/objednavky/${o.id}/stav`, { status: 'Stornována' });
    assert.equal((await sql`SELECT stav FROM poptavky WHERE id = ${o.poptavka.id}`)[0].stav, 'prize_odeslana', 'storno poptávku nezruší');
    const adresa = await verejna(sql, `/ucetnictvi/poptavky/${o.poptavka.id}`);
    assert.equal(hlaska(await detail(jednatel, o)), `⚠ ${veta} <a href="${adresa}#pletarky">Otevřít poptávku</a>`);
    for (const kdo of [bezPoptavek, spravce]) assert.equal(hlaska(await detail(kdo, o)), `⚠ ${BEZ_CISLA}`);
    // Kus je hotový: poptávku je potřeba zrušit, ale nikdo už neplete.
    const hotova = await zakazka();
    assert.ok(otazkaVolby(await detail(jednatel, hotova), 'Stornována').endsWith(`Zrušte i poptávku ${hotova.poptavka.cislo}.`));
    await spravce.post(`/ucetnictvi/objednavky/${hotova.id}/stav`, { status: 'Stornována' });
    assert.ok(hlaska(await detail(jednatel, hotova)).startsWith(`⚠ Zrušte i poptávku ${hotova.poptavka.cislo}. <a `));
    assert.equal(hlaska(await detail(spravce, hotova)), '⚠ Zrušte i poptávku.');

    // Uzavřená poptávka, zakázka bez vybrané pletařky a běžná objednávka nic nepřipomínají.
    await sql`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${o.poptavka.id}`;
    const bezPletarky = await zakazka();
    await sql`UPDATE poptavky_pletarky SET stav = 'zrusena' WHERE id = ${bezPletarky.osloveni}`;
    for (const jina of [o, bezPletarky, await objednavka()]) {
      if (jina !== o) assert.ok(!otazkaVolby(await detail(jednatel, jina), 'Stornována').includes('pletařka'));
      await spravce.post(`/ucetnictvi/objednavky/${jina.id}/stav`, { status: 'Stornována' });
      assert.equal(hlaska(await detail(jednatel, jina)), undefined);
    }
  });

  test('rozsah e-shopů: omezený bez e-shopu 404 a web se nevolá, s podprojektem e-shopu podá', async () => {
    const o = await objednavka();
    assert.equal((await podat(omezeny, o)).status, 404, 'veřejná adresa');
    assert.equal((await omezeny.post(`/ucetnictvi/objednavky/${o.id}/podat-balik`)).status, 404, 'stará adresa');
    assert.equal(web.kolik(o), 0);
    assert.equal(await zaznam(o), undefined);

    const res = await podat(sEshopem, o);
    assert.equal(res.headers.get('location'), await kam(o, 'balik=podano'));
    assert.equal((await zaznam(o)).uzivatel_id, sEshopem.id);
  });

  test('neexistující objednávka 404, nepřihlášený na přihlášení', async () => {
    assert.equal((await spravce.post(`/ucetnictvi/objednavky/bpr-neni-${r}/podat-balik`)).status, 404);
    assert.equal((await spravce.post('/ucetnictvi/objednavky/0123456789abcdef0123456789abcdef/podat-balik')).status, 404, 'neznámé veřejné ID');
    const o = await objednavka();
    const res = await fetch(`${BASE}/ucetnictvi/objednavky/${o.id}/podat-balik`, { method: 'POST', redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/prihlasit');
    assert.equal(web.kolik(o), 0);
  });

  test('štítek: bez čísla 404, neplatné číslo 404 s textem, platné 502 bez hesla Zásilkovny', async () => {
    const stitek = async (kdo, o) => {
      const res = await kdo.get(await verejna(sql, `/ucetnictvi/objednavky/${o.id}/stitek`));
      return { status: res.status, text: await res.text() };
    };
    assert.deepEqual(await stitek(spravce, await objednavka()), { status: 404, text: 'Zásilka nenalezena' });
    assert.deepEqual(await stitek(spravce, await objednavka({ tracking: '   ' })), { status: 404, text: 'Zásilka nenalezena' }, 'jen mezery');
    assert.deepEqual(await stitek(spravce, await objednavka({ tracking: ' viz poznámka ' })),
      { status: 404, text: 'Číslo zásilky „viz poznámka“ není číslo Zásilkovny, štítek nejde stáhnout.' });
    const sCislem = await objednavka({ tracking: 'Z 123 456 7890' });
    const platne = await stitek(spravce, sCislem);
    assert.equal(platne.status, 502);
    assert.match(platne.text, /^Nepodařilo se stáhnout štítek: PACKETA_API_PASSWORD není nastaveno/);
    assert.equal((await stitek(omezeny, sCislem)).status, 404, 'cizí e-shop');
  });

  test('přijmout nižší platbu na e-shopu s přepínačem: faktura a hned balík', async () => {
    // Druhý e-shop se zapnutým přepínačem jen pro tenhle test.
    const [poZaplaceni] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, webhook_secret,
                         warehouse_email, warehouse_dispatch_days, balik_po_zaplaceni, balik_po_zaplaceni_od)
      VALUES (${`bpr-pz-${r}`}, ${`Balík po zaplacení ${r}`}, ${web.url}, TRUE, 'Balík po zaplacení', 'noreply@example.invalid', ${TAJEMSTVI},
              '', '{}', TRUE, NOW() - INTERVAL '1 hour')
      RETURNING *`;
    uklid.shops.push(poZaplaceni.id);
    eshopyWebu.push(poZaplaceni.id);
    try {
      const ucetni = await clovek('ucetni', { admin: true, pristupy: ['ucetnictvi.poptavky-vse'] });
      const o = await objednavka({ eshop: poZaplaceni });
      // Zákazník poslal 400 Kč z 1 000 Kč: faktura ani balík samy nevzniknou.
      [ucet] = await sql`INSERT INTO accounting_bank_accounts (name, account_number, currency) VALUES (${`Bpr ${r}`}, ${`bpr${r}`}, 'CZK') RETURNING id`;
      await sql`
        INSERT INTO accounting_bank_transactions (bank_account_id, external_id, type, amount, currency, transaction_date, matched_invoice_id, matched_at)
        VALUES (${ucet.id}, ${`bpr-${r}-nizsi`}, 'credit', 400, 'CZK', CURRENT_DATE, ${`${o.id}zf`}, NOW())`;
      const p = await zalozPoptavku(sql, {
        shopId: poZaplaceni.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Balík routy ${r}`, jmeno: 'Jana Balíková',
        email: o.email, telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
        polozky: [{ sku: 'C123', nazev: 'Toner', pocet: 1, cenaZaKus: 1000, poznamka: '' }],
      });
      uklid.poptavky.push(p.id);
      const n = await zalozNabidku(sql, p.id);
      await sql`UPDATE nabidky SET stav = 'schvalena', rozhodnuto_at = NOW(), shop_order_id = ${o.id} WHERE id = ${n.id}`;

      const res = await ucetni.post(`/ucetnictvi/vydane-nabidky/${n.id}/prijmout-nizsi`);
      assert.equal(res.status, 302);
      const nabidka = await verejna(sql, `/ucetnictvi/vydane-nabidky/${n.id}`);
      assert.ok([`${nabidka}?saved=faktura#navazane`, `${nabidka}?saved=fakturaBezEmailu#navazane`].includes(res.headers.get('location')),
        res.headers.get('location'));
      assert.equal((await sql`SELECT id FROM accounting_invoices WHERE order_id = ${o.id} AND type = 'issued'`).length, 1, 'faktura vznikla');
      assert.equal(web.kolik(o), 1, 'balík hned po přijetí nižší platby');
      assert.match(await cislo(o), /^Z\d{10}$/);
      const z = await zaznam(o);
      assert.deepEqual([z.zdroj, z.kod, z.pokusu], ['automat', '', 1]);
    } finally {
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${poZaplaceni.id}`;
    }
  });

  test('PATCH čísla zásilky z /api/eshop: odpověď beze změny i při přepisu jiným číslem', async () => {
    const klic = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${shop.id}, ${hashKlice(klic)}, 'test balíku')`;
    const o = await objednavka();
    const patch = (trackingNumber) => fetch(`${BASE}/api/eshop/orders/${o.id}/tracking`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${klic}`, 'content-type': 'application/json' },
      body: JSON.stringify({ trackingNumber }),
    });
    for (const nove of ['Z1111111111', 'Z2222222222']) {
      const res = await patch(nove);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(await cislo(o), nove);
    }
    const cizi = await fetch(`${BASE}/api/eshop/orders/bpr-neni-${r}/tracking`, {
      method: 'PATCH', headers: { authorization: `Bearer ${klic}`, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(cizi.status, 404);
  });

  test('Nastavení → Expedice: zapnutí zapíše okamžik, další uložení ho nemění, vypnutí a starý formulář', async () => {
    const adresa = `/nastaveni/eshopy/${shop.id}/expedice`;
    const uloz = (telo) => spravce.post(adresa, { warehouse_email: '', warehouse_dispatch_time: '19:00', ...telo });
    try {
      const res = await uloz({ kadence: '1', balik_po_zaplaceni: '1' });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), await verejna(sql, `/nastaveni/eshopy/${shop.id}?tab=expedice&saved=1`));
      const zapnuto = await nastaveniEshopu();
      assert.equal(zapnuto.balik_po_zaplaceni, true);
      assert.ok(zapnuto.balik_po_zaplaceni_od instanceof Date && Date.now() - zapnuto.balik_po_zaplaceni_od.getTime() < 60_000, 'od teď');

      await uloz({ kadence: '1', balik_po_zaplaceni: 'on' });
      assert.deepEqual(await nastaveniEshopu(), zapnuto, 'druhé uložení okamžik nemění');

      const detail = await spravce.get(await verejna(sql, `/nastaveni/eshopy/${shop.id}?tab=expedice`));
      assert.equal(detail.status, 200);
      assert.match(await detail.text(), /Ano, u plateb přijatých od \d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/);

      await uloz({ balik_po_zaplaceni: '' });
      assert.deepEqual(await nastaveniEshopu(), zapnuto, 'formulář bez kadence přepínač nechá');

      await uloz({ kadence: '1' });
      const vypnuto = await nastaveniEshopu();
      assert.equal(vypnuto.balik_po_zaplaceni, false, 'nezaškrtnutý přepínač vypne');
      assert.deepEqual(vypnuto.balik_po_zaplaceni_od, zapnuto.balik_po_zaplaceni_od, 'okamžik zůstane');

      await new Promise((hotovo) => setTimeout(hotovo, 20));
      await uloz({ kadence: '1', balik_po_zaplaceni: '1' });
      const znovu = await nastaveniEshopu();
      assert.equal(znovu.balik_po_zaplaceni, true);
      assert.ok(znovu.balik_po_zaplaceni_od > zapnuto.balik_po_zaplaceni_od, 'nové zapnutí = nový okamžik');
    } finally {
      // Zapnutý přepínač by test e-shopu pustil automatu po zaplacení.
      await sql`UPDATE shops SET balik_po_zaplaceni = FALSE WHERE id = ${shop.id}`;
    }
  });
});
