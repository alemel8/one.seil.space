// Nabídka k poptávce e-mailem (src/poptavky-nabidka.js, e-mail v src/email.js).
//
// Část A jde bez serveru a databáze: šablona e-mailu CZ/EN v obálce e-shopu
// i jako SEIL, escapování, součet a platnost; překážky odeslání; stránka
// náhledu. Část B s lokální databází: za koho nabídka odejde, úspěšné
// odeslání (v procesu testu, bez RESEND_API_KEY jde jen [DEV EMAIL]) se
// stavem jen dopředu, prodloužením lhůty a historií, dvojklik a souběh.
// Část C proti běžícímu serveru: náhled a odeslání přes routy, nedoručitelná
// adresa skončí v historii.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/poptavka-nabidka.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { BASE, PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { vykresliStranku } from './pomocnici/render.js';
import { emailNabidkyPoptavky, jazykNabidky } from '../src/email.js';
import { PREKAZKY_NABIDKY, prekazkaNabidky, odesilatelNabidky, odeslatNabidku } from '../src/poptavky-nabidka.js';
import { zalozPoptavku, pridejMesice } from '../src/poptavky.js';
import { prazskeDatum } from '../src/prazsky-cas.js';
import { closeAll } from '../src/db.js';

// Odeslání v procesu testu nesmí nikdy dojít do Resendu.
delete process.env.RESEND_API_KEY;

const ZNACKA = {
  id: 2, name: 'Dílna <Vlněnka>', url: 'https://dilna.example.invalid', color_primary: '#B5536B',
  color_primary_dark: '#7a2e42', color_primary_light: '#d68196', color_on_primary_soft: '#f5d0da',
  tagline: '', claim: '', logo_mark_url: '', logo_wordmark_url: '', support_email: '', support_phone: '',
};
const POLOZKY = [
  { nazev: 'Svetr na míru <b>', pocet: 1, cena_za_kus: 4500, poznamka: 'merino <i>šedá</i>' },
  { nazev: 'Doprava', pocet: 1, cena_za_kus: 89, poznamka: '' },
];

// ── A) bez serveru ──────────────────────────────────────────

describe('e-mail s nabídkou', () => {
  const p = { cislo: 'POP26-0012', jazyk: 'cs', nabidka_text: 'Dobrý den,\n<script>x</script>', nabidka_plati_do: new Date('2026-12-31T00:00:00Z') };

  test('česky v obálce e-shopu: předmět, escapovaný text, řádky, součet a platnost', () => {
    const { subject, html, jazyk } = emailNabidkyPoptavky({ poptavka: p, polozky: POLOZKY, brand: ZNACKA, issuer: { name: 'SEIL s.r.o.' } });
    assert.equal(jazyk, 'cs');
    assert.equal(subject, 'Nabídka k poptávce POP26-0012 (Dílna <Vlněnka>)');
    assert.doesNotMatch(html, /<script>|<b>|<i>|Dílna <Vlněnka>/);
    assert.match(html, /Dobrý den,<br>&lt;script&gt;x&lt;\/script&gt;/);
    assert.equal((html.match(/Dobrý den,/g) || []).length, 1, 'vlastní text nahrazuje i oslovení');
    assert.match(html, /Svetr na míru &lt;b&gt;/);
    assert.match(html, /merino &lt;i&gt;šedá&lt;\/i&gt;/);
    assert.match(html, /4\s589 Kč/, 'součet s DPH v celých korunách');
    assert.match(html, /Nabídka platí do 31\. 12\. 2026\./);
    assert.match(html, /<html lang="cs">/);
  });

  test('anglicky jako SEIL: vlastní obálka, podpis vystavovatele, datum a částky po anglicku', () => {
    const { subject, html, jazyk } = emailNabidkyPoptavky({
      poptavka: { ...p, jazyk: 'en', nabidka_text: '' }, polozky: POLOZKY, brand: null, issuer: { name: 'SEIL s.r.o.' },
    });
    assert.equal(jazyk, 'en');
    assert.equal(subject, 'Quote for your inquiry POP26-0012 (SEIL s.r.o.)');
    assert.match(html, /<html lang="en">/);
    assert.match(html, /thank you for your inquiry, please find our quote below\./, 'bez textu nabídky výchozí úvod');
    assert.match(html, /CZK 4,589/);
    assert.match(html, /This quote is valid until 31 December 2026\./);
    assert.match(html, /SEIL s\.r\.o\.<\/p>/);
  });

  test('rozpis ve dvou sloupcích: počet × cena za kus pod názvem jen u víc kusů', () => {
    const { html } = emailNabidkyPoptavky({
      poptavka: { ...p, nabidka_text: '' }, issuer: { name: 'SEIL s.r.o.' },
      polozky: [{ nazev: 'Ponožky', pocet: 3, cena_za_kus: 1250, poznamka: '' }, { nazev: 'Doprava', pocet: 1, cena_za_kus: 89, poznamka: '' }],
    });
    assert.match(html, /3 × 1\s250 Kč/);
    assert.doesNotMatch(html, /1 × 89 Kč/);
    assert.match(html, /3\s750 Kč/);
    assert.match(html, /3\s839 Kč/, 'součet');
    assert.equal((html.match(/<th /g) || []).length, 2);
    assert.equal((html.match(/Dobrý den,/g) || []).length, 1, 'bez textu nabídky výchozí oslovení jednou');
  });

  test('bez platnosti věta o platnosti chybí; jazyk jen čeština (i slovenština) nebo angličtina', () => {
    const { html } = emailNabidkyPoptavky({ poptavka: { ...p, nabidka_plati_do: null }, polozky: POLOZKY, issuer: {} });
    assert.doesNotMatch(html, /platí do/);
    assert.deepEqual(['cs', 'sk', 'CS', undefined, '', 'en', 'de'].map(jazykNabidky), ['cs', 'cs', 'cs', 'cs', 'cs', 'en', 'en']);
  });

  test('překážky odeslání', () => {
    assert.equal(prekazkaNabidky({ email: 'a@b.cz' }, POLOZKY), null);
    assert.equal(prekazkaNabidky({ email: '' }, POLOZKY), 'email');
    assert.equal(prekazkaNabidky({ email: 'a@b.cz' }, []), 'radky');
    assert.equal(prekazkaNabidky({ email: 'a@b.cz', shop_order_id: 'o1' }, POLOZKY), 'objednavka');
    for (const k of ['email', 'radky', 'objednavka']) assert.equal(typeof PREKAZKY_NABIDKY[k], 'string');
  });
});

describe('stránka náhledu nabídky', () => {
  const zaklad = (prepis = {}) => vykresliStranku('accounting/poptavka-nabidka', {
    pageTitle: 'Nabídka', currentPath: '/ucetnictvi/poptavky',
    poptavka: { id: 'pop1', cislo: 'POP26-0012', email: 'jana@example.invalid', shop_id: 2, nabidka_odeslana_at: null },
    polozky: POLOZKY, soubory: [], udalosti: [],
    odesilatel: { from: 'Dílna <noreply@dilna.example.invalid>', replyTo: 'ahoj@dilna.example.invalid', bcc: 'ahoj@dilna.example.invalid', jmeno: 'Dílna', duvod: '' },
    subject: 'Nabídka k poptávce POP26-0012 (Dílna)', html: '<!DOCTYPE html><p>Ahoj "tam"</p><script>alert(1)</script>',
    prekazka: null, PREKAZKY_NABIDKY, ...prepis,
  });

  test('e-mail v iframe bez skriptů, hlavičky zprávy a tlačítko Odeslat', async () => {
    const html = await zaklad();
    assert.match(html, /<iframe class="nahled-emailu" id="nahled-emailu" sandbox="allow-same-origin" srcdoc="&lt;!DOCTYPE html&gt;&lt;p&gt;Ahoj &#34;tam&#34;&lt;\/p&gt;&lt;script&gt;/);
    assert.doesNotMatch(html, /allow-scripts/, 'skripty v e-mailu se nespustí');
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('Dílna &lt;noreply@dilna.example.invalid&gt;'));
    assert.ok(html.includes('action="/ucetnictvi/poptavky/pop1/nabidka/odeslat"'));
  });

  test('s překážkou bez tlačítka; jako SEIL s vysvětlením', async () => {
    const html = await zaklad({ prekazka: 'radky' });
    assert.ok(!html.includes('/nabidka/odeslat'));
    assert.ok(html.includes(PREKAZKY_NABIDKY.radky));
    const seil = await zaklad({ odesilatel: { from: 'SEIL s.r.o. <noreply@seil.cz>', replyTo: 'info@seil.cz', bcc: 'info@seil.cz', jmeno: 'SEIL s.r.o.', duvod: 'e-shop nemá vyplněnou identitu e-mailů' } });
    assert.ok(seil.includes('Odejde jako <strong>SEIL s.r.o.</strong>, protože e-shop nemá vyplněnou identitu e-mailů.'));
  });

  test('drobečky začínají seznamem Přijaté poptávky', async () => {
    const html = await zaklad();
    assert.match(html, /<nav aria-label="Drobečková navigace"[^>]*>\s*<a href="\/ucetnictvi\/poptavky"[^>]*>Přijaté poptávky<\/a>/);
  });
});

// ── B) s lokální databází, v procesu testu ──────────────────

describe('odeslání nabídky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const shops = [];
  const poptavky = [];
  let sql; let sIdentitou; let bezIdentity;

  async function zaloz(prepis = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: sIdentitou.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Nabídka ${r}`, jmeno: 'Jana Testovací',
      email: `zakaznik-${r}@nabidka-test.cz`, telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: '', nazev: 'Svetr', pocet: 1, cenaZaKus: 4500, poznamka: '' }],
      ...prepis,
    });
    poptavky.push(p.id);
    return p;
  }
  const radek = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];
  const udalosti = (id) => sql`SELECT druh, text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} ORDER BY created_at, id`;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 4, onnotice: () => {} });
    [sIdentitou] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address, email_reply_to)
      VALUES (${`test-nab-${r}`}, ${`Identita ${r}`}, 'https://identita.example.invalid', TRUE, ${`Identita ${r}`}, 'noreply@identita.example.invalid', 'odpovedi@identita.example.invalid')
      RETURNING *`;
    [bezIdentity] = await sql`
      INSERT INTO shops (slug, name, url, active, email_from_name, email_from_address)
      VALUES (${`test-nab2-${r}`}, ${`Bez identity ${r}`}, 'https://bez.example.invalid', FALSE, '', '')
      RETURNING *`;
    shops.push(sIdentitou.id, bezIdentity.id);
    await sql`INSERT INTO shop_poptavky (shop_id, uchovani_mesicu, email_upozorneni) VALUES (${bezIdentity.id}, 6, 'poptavky@bez.example.invalid')`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE id = ANY(${poptavky}) OR shop_id = ANY(${shops})`;
    await sql`DELETE FROM shops WHERE id = ANY(${shops})`;
    await sql.end();
    await closeAll();
  });

  test('za koho: e-shop s identitou svým jménem, bez identity nebo bez e-shopu jako SEIL', async () => {
    const eshop = await odesilatelNabidky(sql, { shop_id: sIdentitou.id });
    assert.equal(eshop.audience, 'customer');
    assert.equal(eshop.from, `Identita ${r} <noreply@identita.example.invalid>`);
    assert.equal(eshop.replyTo, 'odpovedi@identita.example.invalid');
    assert.equal(eshop.bcc, 'odpovedi@identita.example.invalid', 'kopie do schránky pro odpovědi');
    assert.equal(eshop.duvod, '');

    const bez = await odesilatelNabidky(sql, { shop_id: bezIdentity.id });
    assert.equal(bez.audience, 'company');
    assert.equal(bez.brand, null);
    assert.equal(bez.replyTo, 'poptavky@bez.example.invalid', 'odpovědi do schránky poptávek e-shopu');
    assert.equal(bez.bcc, 'poptavky@bez.example.invalid');
    assert.equal(bez.duvod, 'e-shop nemá vyplněnou identitu e-mailů');

    const seil = await odesilatelNabidky(sql, { shop_id: null });
    assert.equal(seil.audience, 'company');
    assert.equal(seil.duvod, 'poptávka nemá e-shop');
    assert.ok(seil.replyTo, 'odpovědi vždy někam');
  });

  test('odeslání: stav dopředu, čas, delší lhůta a historie; hned znovu ne', async () => {
    const p = await zaloz({ smazatPo: '2026-12-20' });
    assert.deepEqual(await odeslatNabidku(sql, p.id, { uzivatelId: null }), { ok: true });

    const po = await radek(p.id);
    assert.equal(po.stav, 'nabidka_odeslana');
    assert.ok(po.nabidka_odeslana_at);
    assert.equal(po.smazat_po.toISOString().slice(0, 10), pridejMesice(prazskeDatum(new Date()), 12), 'lhůta od dneška');
    const u = await udalosti(p.id);
    const nabidka = u.find((x) => x.druh === 'nabidka');
    assert.ok(nabidka, 'zápis o odeslání');
    assert.equal(nabidka.detail.komu, `zakaznik-${r}@nabidka-test.cz`);
    assert.equal(nabidka.detail.od, `Identita ${r} <noreply@identita.example.invalid>`);
    assert.equal(nabidka.detail.predmet, `Nabídka k poptávce ${p.cislo} (Identita ${r})`);
    assert.equal(nabidka.detail.soucet, 4500);
    assert.ok(u.some((x) => x.druh === 'stav' && x.detail.na === 'nabidka_odeslana'));

    assert.deepEqual(await odeslatNabidku(sql, p.id), { chyba: 'brzy' }, 'do minuty podruhé ne');
    assert.equal((await udalosti(p.id)).filter((x) => x.druh === 'nabidka').length, 1);
  });

  test('dvojklik: dvě souběžná odeslání pošlou nabídku jednou', async () => {
    const p = await zaloz();
    const vysledky = await Promise.all([odeslatNabidku(sql, p.id), odeslatNabidku(sql, p.id)]);
    assert.deepEqual(vysledky.map((v) => v.ok ? 'ok' : v.chyba).sort(), ['brzy', 'ok']);
    assert.equal((await udalosti(p.id)).filter((x) => x.druh === 'nabidka').length, 1);
  });

  test('stav jen dopředu: uzavřenou ani objednanou poptávku nevrací', async () => {
    for (const stav of ['hotova', 'zrusena', 'objednana']) {
      const p = await zaloz({ stav });
      assert.deepEqual(await odeslatNabidku(sql, p.id), { ok: true }, stav);
      assert.equal((await radek(p.id)).stav, stav);
      assert.ok(!(await udalosti(p.id)).some((x) => x.druh === 'stav'), `${stav}: bez změny stavu`);
    }
  });

  test('jako SEIL u e-shopu bez identity, delší lhůta nikdy nezkrátí delší', async () => {
    const p = await zaloz({ shopId: bezIdentity.id, smazatPo: '2030-01-31' });
    assert.deepEqual(await odeslatNabidku(sql, p.id), { ok: true });
    const po = await radek(p.id);
    assert.equal(po.smazat_po.toISOString().slice(0, 10), '2030-01-31');
    const [u] = (await udalosti(p.id)).filter((x) => x.druh === 'nabidka');
    assert.equal(u.detail.kopie, 'poptavky@bez.example.invalid');
    const [firma] = await sql`SELECT name FROM company_settings LIMIT 1`;
    assert.ok(u.text.includes(` za ${firma?.name || 'SEIL'}: `), u.text);
  });

  test('překážky: bez e-mailu, bez řádků', async () => {
    const bezEmailu = await zaloz({ email: '', telefon: '777000111' });
    assert.deepEqual(await odeslatNabidku(sql, bezEmailu.id), { chyba: 'email' });
    const bezRadku = await zaloz({ polozky: [] });
    assert.deepEqual(await odeslatNabidku(sql, bezRadku.id), { chyba: 'radky' });
    assert.deepEqual(await odeslatNabidku(sql, 'neexistuje-0000'), { nenalezena: true });
  });
});

// ── C) proti serveru ────────────────────────────────────────

describe('náhled a odeslání přes routy', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const poptavky = [];
  let sql; let admin; let session; let http;

  async function zaloz(prepis = {}) {
    const p = await zalozPoptavku(sql, {
      shopId: null, zdroj: 'rucne', typ: 'Poptávka', nazev: `Routy ${r}`, jmeno: 'Petr Testovací',
      email: `petr-${r}@example.invalid`, telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: '', nazev: 'Ledová vana', pocet: 1, cenaZaKus: 39_900, poznamka: '' }],
      ...prepis,
    });
    poptavky.push(p.id);
    return p;
  }

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    [admin] = await sql`INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`nab-admin-${r}@example.invalid`}, 'x', 'Nab', 'Správce', TRUE) RETURNING id`;
    // Všechny systémy jako současní správci při nasazení (migrace 061).
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${admin.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    session = await prihlas(sql, admin.id);
    http = pozadavky(session.cookie);
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE id = ANY(${poptavky})`;
    await sql`DELETE FROM session WHERE sid = ${session?.sid ?? ''}`;
    await sql`DELETE FROM users WHERE id = ${admin?.id ?? 0}`;
    await sql.end();
  });

  test('náhled ukáže odesílatele, adresáta, předmět a e-mail v iframe', async () => {
    const p = await zaloz();
    const res = await http.get(`/ucetnictvi/poptavky/${p.id}/nabidka/nahled`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`petr-${r}@example.invalid`));
    assert.ok(html.includes(`Nabídka k poptávce ${p.cislo}`));
    assert.ok(html.includes('sandbox="allow-same-origin"') && !html.includes('allow-scripts'));
    assert.ok(html.includes('poptávka nemá e-shop'), 'proč jako SEIL');
    assert.ok(html.includes(`action="/ucetnictvi/poptavky/${p.id}/nabidka/odeslat"`));
    assert.equal((await http.get('/ucetnictvi/poptavky/neexistuje-0000/nabidka/nahled')).status, 404);
  });

  test('nedoručitelná adresa: chyba s důvodem v historii, stav ani čas odeslání se nemění', async () => {
    const p = await zaloz();
    const res = await http.post(`/ucetnictvi/poptavky/${p.id}/nabidka/odeslat`);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /error=nabidkaOdeslani#nabidka$/);
    const [po] = await sql`SELECT stav, nabidka_odeslana_at FROM poptavky WHERE id = ${p.id}`;
    assert.equal(po.stav, 'nova');
    assert.equal(po.nabidka_odeslana_at, null);
    const [u] = await sql`SELECT text FROM poptavky_udalosti WHERE poptavka_id = ${p.id} AND druh = 'upozorneni'`;
    assert.match(u.text, /neodešla: Adresa nemůže existovat/);
    const detail = await (await http.get(`/ucetnictvi/poptavky/${p.id}?error=nabidkaOdeslani`)).text();
    assert.ok(detail.includes('Nabídka neodešla, důvod je v historii poptávky.'));
  });

  test('překážky přes routu: bez řádků a bez e-mailu vrátí hlášku', async () => {
    const bezRadku = await zaloz({ polozky: [] });
    let res = await http.post(`/ucetnictvi/poptavky/${bezRadku.id}/nabidka/odeslat`);
    assert.match(res.headers.get('location'), /error=nabidkaRadky#nabidka$/);
    const bezEmailu = await zaloz({ email: '', telefon: '777000111' });
    res = await http.post(`/ucetnictvi/poptavky/${bezEmailu.id}/nabidka/odeslat`);
    assert.match(res.headers.get('location'), /error=nabidkaEmail#nabidka$/);
    assert.equal((await http.post('/ucetnictvi/poptavky/neexistuje-0000/nabidka/odeslat')).status, 404);
  });
});
