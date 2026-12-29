// Vydaná nabídka e-mailem (src/nabidky-odeslani.js, e-mail v src/email.js).
//
// Část A jde bez serveru a databáze: šablona e-mailu CZ/EN v obálce e-shopu
// i jako SEIL, číslo nabídky v předmětu i záhlaví, escapování, součet
// a platnost, u zakázky na míru termín dodání a poučení o odstoupení;
// překážky odeslání; stránka náhledu. Část B s lokální
// databází: za koho nabídka odejde, odeslání (v procesu testu, bez
// RESEND_API_KEY jde jen [DEV EMAIL]) se snímkem v historii, stavem
// poptávky jen dopředu a delší lhůtou; zábor minuty, dvojklik, e-mail po
// uzavření a uvolnění záboru po chybě. Část C proti běžícímu serveru:
// náhled a odeslání přes routy. Přílohu hlídá test/priloha-nabidky.test.js.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:4022 \
//   SESSION_SECRET=<stejný jako server> node --test --test-concurrency=1 test/nabidka-odeslani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { verejna, idZAdresy } from './pomocnici/verejne.js';
import { vykresliStranku } from './pomocnici/render.js';
import { PRACE, zakazkyKTestu } from './pomocnici/na-miru.js';
import { emailNabidky, jazykNabidky } from '../src/email.js';
import { PREKAZKY_ODESLANI, nahledNabidky, prekazkaOdeslani, odesilatelNabidky, odeslatNabidku } from '../src/nabidky-odeslani.js';
import { zalozNabidku } from '../src/nabidky.js';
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
  const n = { cislo: 'Q26-0001', poptavka_cislo: 'POP26-0012', jazyk: 'cs', text: 'Dobrý den,\n<script>x</script>', plati_do: new Date('2026-12-31T00:00:00Z') };

  test('česky v obálce e-shopu: předmět s Q i POP, číslo v záhlaví, escapovaný text, řádky, součet a platnost', () => {
    const { subject, html, jazyk } = emailNabidky({ nabidka: n, polozky: POLOZKY, brand: ZNACKA, issuer: { name: 'SEIL s.r.o.' } });
    assert.equal(jazyk, 'cs');
    assert.equal(subject, 'Nabídka Q26-0001 k poptávce POP26-0012 (Dílna <Vlněnka>)');
    assert.match(html, /Nabídka Q26-0001/, 'číslo nabídky v záhlaví');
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
    const { subject, html, jazyk } = emailNabidky({
      nabidka: { ...n, jazyk: 'en', text: '' }, polozky: POLOZKY, brand: null, issuer: { name: 'SEIL s.r.o.' },
    });
    assert.equal(jazyk, 'en');
    assert.equal(subject, 'Quote Q26-0001 for your inquiry POP26-0012 (SEIL s.r.o.)');
    assert.match(html, /<h1[^>]*>Quote Q26-0001<\/h1>/);
    assert.match(html, /<html lang="en">/);
    assert.match(html, /thank you for your inquiry, please find our quote below\./, 'bez textu nabídky výchozí úvod');
    assert.match(html, /CZK 4,589/);
    assert.match(html, /This quote is valid until 31 December 2026\./);
    assert.match(html, /SEIL s\.r\.o\.<\/p>/);
  });

  test('rozpis ve dvou sloupcích: počet × cena za kus pod názvem jen u víc kusů', () => {
    const { html } = emailNabidky({
      nabidka: { ...n, text: '' }, issuer: { name: 'SEIL s.r.o.' },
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
    const { html } = emailNabidky({ nabidka: { ...n, plati_do: null }, polozky: POLOZKY, issuer: {} });
    assert.doesNotMatch(html, /platí do/);
    assert.deepEqual(['cs', 'sk', 'CS', undefined, '', 'en', 'de'].map(jazykNabidky), ['cs', 'cs', 'cs', 'cs', 'cs', 'en', 'en']);
  });

  /** Znění pro zákazníka podle jazyka, v pořadí, v jakém v e-mailu stojí. */
  const NA_MIRU = {
    cs: {
      platnost: 'Nabídka platí do 31. 12. 2026.',
      dodani: 'Hotový kus vám dodáme nejpozději do 20. 1. 2027.',
      pouceni: 'Kus zhotovíme podle vašich požadavků, proto u něj nejde do 14 dnů odstoupit od smlouvy bez udání důvodu. Práva z vad vám zůstávají.',
      priloha: 'Platí pro něj část 11 přiložených obchodních podmínek. Poučení a formulář k odstoupení v příloze se týkají zboží z e-shopu, ne tohoto kusu.',
      odpoved: 'Na tento e-mail můžete rovnou odpovědět.',
    },
    en: {
      platnost: 'This quote is valid until 31 December 2026.',
      dodani: 'We will deliver the finished piece by 20 January 2027.',
      pouceni: 'The piece is made to your specifications, so you cannot withdraw from the contract for it within 14 days without giving a reason. Your rights in case of defects remain unaffected.',
      priloha: 'Section 11 of the attached terms applies to it. The withdrawal instructions and form in the attachment concern goods from the shop, not this piece.',
      odpoved: 'You can reply directly to this email.',
    },
  };
  /** Odstavce pod rozpisem bez značek, až po poslední větu nabídky. */
  const podRozpisem = (html, { odpoved }) => {
    const odstavce = [...html.slice(html.lastIndexOf('</table>', html.indexOf(odpoved))).matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((x) => x[1].replace(/<[^>]+>/g, '').trim());
    return odstavce.slice(0, odstavce.indexOf(odpoved) + 1);
  };

  test('zakázka na míru: pod platností termín dodání a poučení, s přílohou i kde v ní hledat', () => {
    for (const [jazyk, t] of Object.entries(NA_MIRU)) {
      for (const brand of [ZNACKA, null]) {
        const pod = (prepis, volby) => podRozpisem(emailNabidky({
          nabidka: { ...n, jazyk, dodani_do: new Date('2027-01-20T00:00:00Z'), ...prepis }, polozky: POLOZKY, brand, issuer: { name: 'SEIL s.r.o.' }, ...volby,
        }).html, t);
        assert.deepEqual(pod({}, { naMiru: true }), [t.platnost, t.dodani, t.pouceni, t.odpoved], jazyk);
        assert.deepEqual(pod({}, { naMiru: true, priloha: true }), [t.platnost, t.dodani, `${t.pouceni} ${t.priloha}`, t.odpoved], jazyk);
        assert.deepEqual(pod({ dodani_do: null }, { naMiru: true }), [t.platnost, t.pouceni, t.odpoved], 'bez termínu o něm ani slovo');
        assert.deepEqual(pod({ plati_do: null }, { naMiru: true }), [t.dodani, t.pouceni, t.odpoved]);
        assert.deepEqual(pod({}, {}), [t.platnost, t.odpoved], 'jen zboží');
      }
    }
  });

  test('nabídka jen se zbožím se termínem dodání ani přílohou nezmění', () => {
    for (const jazyk of ['cs', 'en']) {
      for (const brand of [ZNACKA, null]) {
        const zaklad = { polozky: POLOZKY, brand, issuer: { name: 'SEIL s.r.o.' } };
        const bez = emailNabidky({ ...zaklad, nabidka: { ...n, jazyk } });
        assert.deepEqual(emailNabidky({ ...zaklad, nabidka: { ...n, jazyk, dodani_do: '2027-01-20' } }), bez);
        assert.deepEqual(emailNabidky({ ...zaklad, nabidka: { ...n, jazyk, dodani_do: '2027-01-20' }, naMiru: false, priloha: true }), bez);
      }
    }
  });

  test('překážky odeslání podle stavu, e-mailu a řádků', () => {
    assert.equal(prekazkaOdeslani({ stav: 'rozpracovana', email: 'a@b.cz' }, POLOZKY), null);
    assert.equal(prekazkaOdeslani({ stav: 'odeslana', email: 'a@b.cz' }, POLOZKY), null, 'odeslanou jde poslat znovu');
    assert.equal(prekazkaOdeslani({ stav: 'rozpracovana', email: '' }, POLOZKY), 'email');
    assert.equal(prekazkaOdeslani({ stav: 'rozpracovana', email: 'a@b.cz' }, []), 'radky');
    for (const stav of ['schvalena', 'odmitnuta', 'zrusena']) assert.equal(prekazkaOdeslani({ stav, email: 'a@b.cz' }, POLOZKY), 'stav');
    for (const k of ['stav', 'email', 'radky']) assert.equal(typeof PREKAZKY_ODESLANI[k], 'string');
  });
});

describe('stránka náhledu nabídky', () => {
  const zaklad = (prepis = {}) => vykresliStranku('accounting/nabidka-nahled', {
    pageTitle: 'Nabídka', currentPath: '/ucetnictvi/vydane-nabidky',
    nabidka: { id: 'n1', cislo: 'Q26-0001', poptavka_id: 'pop1', poptavka_cislo: 'POP26-0012', email: 'jana@example.invalid', shop_id: 2, odeslana_at: null },
    polozky: POLOZKY, udalosti: [],
    odesilatel: { from: 'Dílna <noreply@dilna.example.invalid>', replyTo: 'ahoj@dilna.example.invalid', bcc: 'ahoj@dilna.example.invalid', jmeno: 'Dílna', duvod: '' },
    subject: 'Nabídka Q26-0001 k poptávce POP26-0012 (Dílna)', html: '<!DOCTYPE html><p>Ahoj "tam"</p><script>alert(1)</script>',
    prekazka: null, PREKAZKY_ODESLANI, ...prepis,
  });

  test('e-mail v iframe bez skriptů, hlavičky zprávy a tlačítko Odeslat', async () => {
    const html = await zaklad();
    assert.match(html, /<iframe class="nahled-emailu" id="nahled-emailu" sandbox="allow-same-origin" srcdoc="&lt;!DOCTYPE html&gt;&lt;p&gt;Ahoj &#34;tam&#34;&lt;\/p&gt;&lt;script&gt;/);
    assert.doesNotMatch(html, /allow-scripts/, 'skripty v e-mailu se nespustí');
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('Dílna &lt;noreply@dilna.example.invalid&gt;'));
    assert.ok(html.includes('action="/ucetnictvi/vydane-nabidky/n1/odeslat"'));
  });

  test('s překážkou bez tlačítka; jako SEIL s vysvětlením', async () => {
    const html = await zaklad({ prekazka: 'radky' });
    assert.ok(!html.includes('/odeslat"'));
    assert.ok(html.includes(PREKAZKY_ODESLANI.radky));
    const seil = await zaklad({ odesilatel: { from: 'SEIL s.r.o. <noreply@seil.cz>', replyTo: 'info@seil.cz', bcc: 'info@seil.cz', jmeno: 'SEIL s.r.o.', duvod: 'e-shop nemá vyplněnou identitu e-mailů' } });
    assert.ok(seil.includes('Odejde jako <strong>SEIL s.r.o.</strong>, protože e-shop nemá vyplněnou identitu e-mailů.'));
  });

  test('drobečky: Vydané nabídky › číslo nabídky › Náhled e-mailu', async () => {
    const html = await zaklad();
    assert.match(html, /<nav aria-label="Drobečková navigace"[^>]*>\s*<a href="\/ucetnictvi\/vydane-nabidky"[^>]*>Vydané nabídky<\/a>/);
    assert.ok(html.includes('href="/ucetnictvi/vydane-nabidky/n1"'));
  });
});

// ── B) s lokální databází, v procesu testu ──────────────────

describe('odeslání nabídky', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const shops = [];
  const poptavky = [];
  let sql; let sIdentitou; let bezIdentity;

  /** Poptávka a k ní rozpracovaná nabídka; vrací { p, n }. */
  async function zaloz(prepis = {}) {
    const { stavNabidky, ...pole } = prepis;
    const p = await zalozPoptavku(sql, {
      shopId: sIdentitou.id, zdroj: 'rucne', typ: 'Upletení', nazev: `Nabídka ${r}`, jmeno: 'Jana Testovací',
      email: `zakaznik-${r}@nabidka-test.cz`, telefon: '', firma: '', ico: '', jazyk: 'cs', zprava: '', udaje: [],
      polozky: [{ sku: '', nazev: 'Svetr', pocet: 1, cenaZaKus: 4500, poznamka: '' }],
      ...pole,
    });
    poptavky.push(p.id);
    const z = await zalozNabidku(sql, p.id);
    if (stavNabidky) await sql`UPDATE nabidky SET stav = ${stavNabidky} WHERE id = ${z.id}`;
    return { p, n: { id: z.id, cislo: z.cislo } };
  }
  const poptavka = async (id) => (await sql`SELECT * FROM poptavky WHERE id = ${id}`)[0];
  const nabidka = async (id) => (await sql`SELECT * FROM nabidky WHERE id = ${id}`)[0];
  const udalostiPoptavky = (id) => sql`SELECT druh, text, detail FROM poptavky_udalosti WHERE poptavka_id = ${id} ORDER BY created_at, id`;
  const udalostiNabidky = (id) => sql`SELECT druh, text, detail FROM nabidky_udalosti WHERE nabidka_id = ${id} ORDER BY created_at, id`;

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
    assert.equal(seil.duvod, 'nabídka nemá e-shop');
    assert.ok(seil.replyTo, 'odpovědi vždy někam');
  });

  test('odeslání: nabídka Odeslaná se snímkem, poptávka dopředu, delší lhůta; hned znovu ne', async () => {
    const { p, n } = await zaloz({ smazatPo: '2026-12-20' });
    assert.deepEqual(await odeslatNabidku(sql, n.id, { uzivatelId: null }), { ok: true });

    const po = await nabidka(n.id);
    assert.equal(po.stav, 'odeslana');
    assert.ok(po.odeslana_at);
    assert.equal(po.odesila_od, null, 'zábor uvolněný');
    const [odeslana] = (await udalostiNabidky(n.id)).filter((x) => x.druh === 'odeslana');
    assert.equal(odeslana.detail.komu, `zakaznik-${r}@nabidka-test.cz`);
    assert.equal(odeslana.detail.od, `Identita ${r} <noreply@identita.example.invalid>`);
    assert.equal(odeslana.detail.predmet, `Nabídka ${n.cislo} k poptávce ${p.cislo} (Identita ${r})`);
    assert.equal(odeslana.detail.soucet, 4500);
    assert.deepEqual(odeslana.detail.radky, [{ sku: '', nazev: 'Svetr', pocet: 1, cena: 4500, poznamka: '' }]);

    const pop = await poptavka(p.id);
    assert.equal(pop.stav, 'nabidka_odeslana');
    assert.equal(pop.smazat_po.toISOString().slice(0, 10), pridejMesice(prazskeDatum(new Date()), 12), 'lhůta od dneška');
    const u = await udalostiPoptavky(p.id);
    assert.ok(u.some((x) => x.druh === 'nabidka' && x.text.startsWith(`Nabídka ${n.cislo} odeslána na `)));
    assert.ok(u.some((x) => x.druh === 'stav' && x.detail.na === 'nabidka_odeslana'));

    assert.deepEqual(await odeslatNabidku(sql, n.id), { chyba: 'brzy' }, 'do minuty podruhé ne');
    assert.equal((await udalostiNabidky(n.id)).filter((x) => x.druh === 'odeslana').length, 1);
  });

  test('dvojklik: dvě souběžná odeslání pošlou nabídku jednou', async () => {
    const { n } = await zaloz();
    const vysledky = await Promise.all([odeslatNabidku(sql, n.id), odeslatNabidku(sql, n.id)]);
    assert.deepEqual(vysledky.map((v) => v.ok ? 'ok' : v.chyba).sort(), ['brzy', 'ok']);
    assert.equal((await udalostiNabidky(n.id)).filter((x) => x.druh === 'odeslana').length, 1);
  });

  test('zábor jiného procesu (mladší než minuta) odeslání odmítne, starší ne', async () => {
    const { n } = await zaloz();
    await sql`UPDATE nabidky SET odesila_od = NOW() WHERE id = ${n.id}`;
    assert.deepEqual(await odeslatNabidku(sql, n.id), { chyba: 'brzy' });
    await sql`UPDATE nabidky SET odesila_od = NOW() - interval '2 minutes' WHERE id = ${n.id}`;
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true }, 'opuštěný zábor nevadí');
  });

  test('zakázka na míru bez termínu dodání: náhled to připomene, dokud ji jde poslat', async () => {
    const z = zakazkyKTestu(sql);
    try {
      const { n } = await z.nabidka(await z.eshop({ vyrobni_kroky: true }), { polozky: [PRACE] });
      const bezTerminu = async (sloupce) => {
        await sql`UPDATE nabidky SET ${sql(sloupce)} WHERE id = ${n.id}`;
        return (await nahledNabidky(sql, n.id)).bezTerminu;
      };
      assert.equal(await bezTerminu({ dodani_do: null }), true);
      assert.equal(await bezTerminu({ dodani_do: '2099-01-20' }), false);
      assert.equal(await bezTerminu({ dodani_do: null, stav: 'odeslana' }), true, 'znovu ji poslat jde');
      assert.equal(await bezTerminu({ stav: 'zrusena' }), false);
    } finally {
      await z.uklid();
    }
  });

  test('poptávka jen dopředu: uzavřenou ani objednanou nevrací', async () => {
    for (const stav of ['hotova', 'objednana']) {
      const { p, n } = await zaloz({ stav });
      assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true }, stav);
      assert.equal((await poptavka(p.id)).stav, stav);
      assert.ok(!(await udalostiPoptavky(p.id)).some((x) => x.druh === 'stav'), `${stav}: bez změny stavu`);
    }
  });

  test('jako SEIL u e-shopu bez identity, delší lhůta nikdy nezkrátí delší', async () => {
    const { p, n } = await zaloz({ shopId: bezIdentity.id, smazatPo: '2030-01-31' });
    assert.deepEqual(await odeslatNabidku(sql, n.id), { ok: true });
    assert.equal((await poptavka(p.id)).smazat_po.toISOString().slice(0, 10), '2030-01-31');
    const [u] = (await udalostiNabidky(n.id)).filter((x) => x.druh === 'odeslana');
    assert.equal(u.detail.kopie, 'poptavky@bez.example.invalid');
    const [firma] = await sql`SELECT name FROM company_settings LIMIT 1`;
    assert.ok(u.text.includes(` za ${firma?.name || 'SEIL'}: `), u.text);
  });

  test('překážky: bez e-mailu, bez řádků, uzavřená', async () => {
    const bezEmailu = await zaloz({ email: '', telefon: '777000111' });
    assert.deepEqual(await odeslatNabidku(sql, bezEmailu.n.id), { chyba: 'email' });
    const bezRadku = await zaloz({ polozky: [] });
    assert.deepEqual(await odeslatNabidku(sql, bezRadku.n.id), { chyba: 'radky' });
    const zrusena = await zaloz({ stavNabidky: 'zrusena' });
    assert.deepEqual(await odeslatNabidku(sql, zrusena.n.id), { chyba: 'stav' });
    assert.deepEqual(await odeslatNabidku(sql, 'neexistuje-0000'), { nenalezena: true });
  });

  test('selhání e-mailu uvolní zábor, stav nechá a zapíše důvod do historie', async () => {
    // Adresu v doméně .invalid deliver() odmítne vždy, i bez Resendu.
    const { p, n } = await zaloz();
    await sql`UPDATE nabidky SET email = ${`zakaznik-${r}@selhani.invalid`} WHERE id = ${n.id}`;
    assert.deepEqual(await odeslatNabidku(sql, n.id), { chyba: 'odeslani' });
    const po = await nabidka(n.id);
    assert.equal(po.odesila_od, null, 'zábor uvolněný, jde to zkusit znovu');
    assert.equal(po.stav, 'rozpracovana');
    assert.equal(po.odeslana_at, null);
    assert.ok((await udalostiNabidky(n.id)).some((x) => x.druh === 'upozorneni' && x.text.startsWith(`Nabídka na zakaznik-${r}@selhani.invalid neodešla`)));
    assert.equal((await poptavka(p.id)).stav, 'nova', 'poptávka se neposunula');
  });

  test('e-mail odešel po uzavření nabídky: stav zůstane, jen událost', async () => {
    // Uzavření během odesílání: routy ho záborem nepustí, tady ho podstrčí
    // přímý zápis mezi záborem a dokončením (pomalý e-mail).
    const { n } = await zaloz();
    let tahy = 0;
    // Proxy zůstane volatelná jako sql`…`, mění jen druhou transakci (dokončení).
    const podvrh = new Proxy(sql, {
      get(cil, klic) {
        if (klic !== 'begin') return Reflect.get(cil, klic);
        return async (fn) => {
          tahy++;
          if (tahy === 2) await cil`UPDATE nabidky SET stav = 'zrusena' WHERE id = ${n.id}`;
          return cil.begin(fn);
        };
      },
    });
    const v = await odeslatNabidku(podvrh, n.id);
    assert.deepEqual(v, { ok: true, poUzavreni: 'zrusena' });
    const po = await nabidka(n.id);
    assert.equal(po.stav, 'zrusena');
    assert.equal(po.odesila_od, null);
    const u = await udalostiNabidky(n.id);
    assert.ok(u.some((x) => x.druh === 'upozorneni' && x.text.includes('až po uzavření nabídky (Zrušená)')));
    assert.ok(!u.some((x) => x.druh === 'odeslana'));
  });
});

// ── C) proti serveru ────────────────────────────────────────

describe('náhled a odeslání přes routy', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql; let admin; let sid; let pid; let nid; let cislo;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin, is_active)
      VALUES (${`nab-${r}@example.invalid`}, 'x', 'Nab', ${r}, TRUE, TRUE) RETURNING id`;
    await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, 'ucetnictvi.poptavky-vse', TRUE)`;
    const s = await prihlas(sql, u.id);
    sid = s.sid;
    admin = { id: u.id, req: pozadavky(s.cookie) };
    pid = `nabr${r}`;
    await sql`INSERT INTO poptavky (id, cislo, zdroj, jmeno, email, prijato_at, smazat_po)
              VALUES (${pid}, ${`NABR-${r}`}, 'rucne', 'Jana', ${`jana-${r}@nabidka-test.cz`}, NOW(), CURRENT_DATE + 30)`;
    await sql`INSERT INTO poptavky_polozky (poptavka_id, poradi, sku, nazev, pocet, cena_za_kus) VALUES (${pid}, 0, '', 'Svetr', 1, 4500)`;
    const res = await admin.req.post(`/ucetnictvi/poptavky/${pid}/vytvorit-nabidku`);
    // Přesměrování po založení vede na adresu s veřejným ID (src/verejne-adresy.js).
    nid = await idZAdresy(sql, res.headers.get('location'));
    [{ cislo }] = await sql`SELECT cislo FROM nabidky WHERE id = ${nid}`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM poptavky WHERE id = ${pid ?? ''}`;
    await sql`DELETE FROM session WHERE sid = ${sid ?? ''}`;
    if (admin) await sql`DELETE FROM users WHERE id = ${admin.id}`;
    await sql.end();
  });

  test('detail ukáže, za koho nabídka odejde, a vede na náhled', async () => {
    const html = await (await admin.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}`))).text();
    assert.ok(html.includes(`href="${await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}/nahled`)}"`));
    assert.match(html, /Odejde za <strong>/);
  });

  test('náhled ukáže odesílatele, adresáta, předmět s Q i POP a e-mail v iframe', async () => {
    const res = await admin.req.get(await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}/nahled`));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`jana-${r}@nabidka-test.cz`));
    assert.ok(html.includes(`Nabídka ${cislo} k poptávce NABR-${r}`));
    assert.ok(html.includes('sandbox="allow-same-origin"'));
    assert.ok(html.includes(`action="${await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}/odeslat`)}"`));
  });

  test('odeslání přes routu: nabídka Odeslaná, hláška na detailu; překážky vrátí kód', async () => {
    const res = await admin.req.post(`/ucetnictvi/vydane-nabidky/${nid}/odeslat`);
    const kam = res.headers.get('location');
    // Server bez RESEND_API_KEY e-mail jen vypíše, odeslání se povede.
    assert.equal(kam, await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?saved=odeslana#odeslani`));
    assert.equal((await sql`SELECT stav FROM nabidky WHERE id = ${nid}`)[0].stav, 'odeslana');
    const html = await (await admin.req.get(kam)).text();
    assert.ok(html.includes('Nabídka odeslána zákazníkovi'));
    assert.equal((await admin.req.post(`/ucetnictvi/vydane-nabidky/${nid}/odeslat`)).headers.get('location'),
      await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?error=brzy#odeslani`), 'hned znovu ne');
    await sql`UPDATE nabidky SET email = '', odeslana_at = NOW() - interval '1 hour' WHERE id = ${nid}`;
    assert.equal((await admin.req.post(`/ucetnictvi/vydane-nabidky/${nid}/odeslat`)).headers.get('location'),
      await verejna(sql, `/ucetnictvi/vydane-nabidky/${nid}?error=bezEmailu#odeslani`));
  });
});
