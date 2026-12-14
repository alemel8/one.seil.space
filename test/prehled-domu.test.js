// Domovská stránka: období, srovnání, kroky grafu, rozpad financí po zdrojích
// a přístup k datům přehledu.
//
// Čisté funkce běží vždy. Databázová a serverová část jen proti lokální
// databázi a běžícímu serveru (test/pomocnici/server.js):
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/prehled-domu.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  aplikaceVOkne, bankaVObdobi, historieServeru, krokyObdobi, nazevObdobi, neuhrazeneFaktury,
  obdobiPrehledu, oknoMonitoringu, predchoziObdobi, radaPodleKroku, stavServeru,
} from '../src/prehled-domu.js';
import { financePoZdrojich, naklady, trzby } from '../src/finance.js';
import { PRESKOCIT, lokalniDatabaze, prihlas, pozadavky, serverBezi } from './pomocnici/server.js';

const DNES = '2026-11-29';

describe('období přehledu', () => {
  test('bez parametru je to celý tento měsíc', () => {
    const o = obdobiPrehledu({}, DNES);
    assert.deepEqual([o.obdobi, o.od, o.do, o.nazev], ['tento-mesic', '2026-11-01', '2026-11-30', 'Listopad 2026']);
  });

  test('předvolby a měsíc YYYY-MM', () => {
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: 'minuly-mesic' }, DNES)), ['2026-10-01', '2026-10-31', 'Říjen 2026']);
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: 'tento-rok' }, DNES)), ['2026-01-01', '2026-12-31', 'Rok 2026']);
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: '30-dni' }, DNES)), ['2026-10-31', '2026-11-29', 'Posledních 30 dní']);
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: '2026-02' }, DNES)), ['2026-02-01', '2026-02-28', 'Únor 2026']);
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: '12-mesicu' }, DNES)), ['2025-12-01', '2026-11-30', 'Posledních 12 měsíců']);
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: '12-mesicu' }, '2026-01-15')), ['2025-02-01', '2026-01-31', 'Posledních 12 měsíců'], 'přes přelom roku');
  });

  test('vlastní období: prohozené meze se srovnají, příliš dlouhé a nesmysl padnou na tento měsíc', () => {
    assert.deepEqual(pick(obdobiPrehledu({ obdobi: 'vlastni', od: '2026-03-10', do: '2026-03-01' }, DNES)),
      ['2026-03-01', '2026-03-10', '1. 3. – 10. 3. 2026']);
    assert.equal(obdobiPrehledu({ obdobi: 'vlastni', od: '2010-01-01', do: '2026-01-01' }, DNES).obdobi, 'tento-mesic');
    assert.equal(obdobiPrehledu({ obdobi: 'vlastni', od: '2026-02-30', do: '2026-03-01' }, DNES).obdobi, 'tento-mesic');
    assert.equal(obdobiPrehledu({ obdobi: '<script>' }, DNES).obdobi, 'tento-mesic');
    assert.equal(obdobiPrehledu({ obdobi: ['2026-01', '2026-02'] }, DNES).obdobi, 'tento-mesic');
  });

  test('název celého měsíce a roku i u vlastního rozsahu', () => {
    assert.equal(nazevObdobi('vlastni', '2025-01-01', '2025-12-31'), 'Rok 2025');
    assert.equal(nazevObdobi('vlastni', '2025-07-01', '2025-07-31'), 'Červenec 2025');
  });
});

describe('srovnání s předchozím obdobím', () => {
  test('běžící měsíc proti stejně dlouhému kusu minulého', () => {
    assert.deepEqual(rozsah(predchoziObdobi('2026-11-01', '2026-11-30', DNES)), ['2026-10-01', '2026-10-29']);
  });

  test('uzavřený měsíc proti celému předchozímu, i když je kratší', () => {
    assert.deepEqual(rozsah(predchoziObdobi('2026-03-01', '2026-03-31', DNES)), ['2026-02-01', '2026-02-28']);
    assert.deepEqual(rozsah(predchoziObdobi('2026-01-01', '2026-01-31', DNES)), ['2025-12-01', '2025-12-31']);
    assert.deepEqual(rozsah(predchoziObdobi('2026-02-01', '2026-02-28', DNES)), ['2026-01-01', '2026-01-31'], 'kratší únor proti celému lednu');
  });

  test('31. den běžícího měsíce se useká na konec kratšího předchozího', () => {
    assert.deepEqual(rozsah(predchoziObdobi('2026-03-01', '2026-03-31', '2026-03-30')), ['2026-02-01', '2026-02-28']);
  });

  test('rok a obecný rozsah', () => {
    assert.deepEqual(rozsah(predchoziObdobi('2026-01-01', '2026-12-31', DNES)), ['2025-01-01', '2025-11-29']);
    assert.deepEqual(rozsah(predchoziObdobi('2025-01-01', '2025-12-31', DNES)), ['2024-01-01', '2024-12-31']);
    assert.deepEqual(rozsah(predchoziObdobi('2026-10-31', '2026-11-29', DNES)), ['2026-10-01', '2026-10-30']);
  });

  test('běžící obecný rozsah proti stejnému kusu stejně dlouhého období před ním', () => {
    // 12 měsíců 1. 12. 2025 – 30. 11. 2026, dnes 20. 11.: začátky si odpovídají
    assert.deepEqual(rozsah(predchoziObdobi('2025-12-01', '2026-11-30', '2026-11-20')), ['2024-12-01', '2025-11-20']);
  });
});

describe('kroky grafu', () => {
  test('měsíc po dnech, budoucí dny označené', () => {
    const { krok, kroky } = krokyObdobi('2026-11-01', '2026-11-30', DNES);
    assert.equal(krok, 'day');
    assert.equal(kroky.length, 30);
    assert.deepEqual(kroky[0], { klic: '2026-11-01', popis: '1. 11.', budouci: false });
    assert.equal(kroky[29].budouci, true);
    assert.equal(kroky[28].budouci, false);
  });

  test('čtvrtletí po týdnech od pondělí, rok po měsících', () => {
    const t = krokyObdobi('2026-09-01', '2026-11-29', DNES);
    assert.equal(t.krok, 'week');
    assert.equal(t.kroky[0].klic, '2026-08-31', 'týden 1. 9. 2026 začíná pondělím 31. 8.');
    assert.equal(t.kroky[0].popis, '1. 9.', 'popisek ale od začátku období');
    const r = krokyObdobi('2026-01-01', '2026-12-31', DNES);
    assert.equal(r.krok, 'month');
    assert.deepEqual(r.kroky.map(k => k.popis).slice(0, 3), ['led', 'úno', 'bře']);
    assert.equal(r.kroky[11].budouci, true);
  });

  test('řada podle kroků doplní chybějící nulou', () => {
    const { kroky } = krokyObdobi('2026-11-01', '2026-11-03', DNES);
    assert.deepEqual(radaPodleKroku({ '2026-11-02': 10.005 }, kroky), [0, 10.01, 0]);
  });
});

describe('monitoring bez databáze', () => {
  test('okno jen z povolených hodnot', () => {
    assert.equal(oknoMonitoringu('72'), 72);
    assert.equal(oknoMonitoringu('9999'), 24);
    assert.equal(oknoMonitoringu(undefined), 24);
  });

  test('stav serveru z latest.json', () => {
    assert.equal(stavServeru({ error: 'nic' }), null);
    const s = stavServeru({
      collected_at: '2026-11-29T10:00:00Z', age_minutes: 5, stale: false, hostname: 'vps',
      memory: { used_mb: 2048, total_mb: 8192 }, cpu: { load_1m: 0.5, load_pct_1m: 12, cpu_count: 4 },
      disk: { used_gb: 40, total_gb: 80, used_pct: 50 },
      docker: { running: 3, total: 4, containers: [{ name: 'a', healthy: false }] },
      ssl_certs: [{ domain: 'b', days_left: 40 }, { domain: 'a', days_left: 9 }, { domain: 'x', error: 'unreadable' }],
    });
    assert.equal(s.ram.pct, 25);
    assert.deepEqual(s.docker.nezdrave, ['a']);
    assert.deepEqual(s.ssl, { domena: 'a', dni: 9, pocet: 2 });
  });

  test('historie: čas v UTC i z formátu bez zóny, CPU z load_pct', () => {
    const h = historieServeru([{ collected_at: '2026-11-29 10:00:00', ram_used_mb: 1, ram_total_mb: 4, cpu_load_pct: 33.33, disk_used_gb: 1, disk_total_gb: 2 }]);
    assert.deepEqual(h, { cas: ['2026-11-29T10:00:00Z'], ram: [25], cpu: [33.3], disk: [50] });
  });
});

// ── Databáze ──────────────────────────────────────────────────────

describe('finance po zdrojích', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const OD = '2033-05-01';
  const DO = '2033-05-31';
  let sql;
  let shopId;
  let userId;
  let uctId;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [{ id: userId }] = await sql`INSERT INTO users (email, password_hash) VALUES (${`pd-${r}@example.invalid`}, 'x') RETURNING id`;
    [{ id: shopId }] = await sql`INSERT INTO shops (slug, name) VALUES (${`pd-${r}`}, 'Test e-shop') RETURNING id`;
    await sql`INSERT INTO shop_orders (id, shop_id, order_number, total_price, status, created_at)
              VALUES (${`pd-o1-${r}`}, ${shopId}, '1', 1210, 'Přijata', '2033-05-09 12:00+02'),
                     (${`pd-o2-${r}`}, ${shopId}, '2', 500, 'Stornována', '2033-05-10 12:00+02')`;
    await sql`INSERT INTO accounting_invoices (id, type, number, issue_date, total_amount, vat_amount, order_id, status)
              VALUES (${`pd-e-${r}`}, 'issued', ${`PDE${r}`}, '2033-05-09', 1210, 210, ${`pd-o1-${r}`}, 'Zaplacena'),
                     (${`pd-v-${r}`}, 'issued', ${`PDV${r}`}, '2033-05-20', 5000, 0, NULL, 'Po splatnosti'),
                     (${`pd-p-${r}`}, 'received', ${`PDP${r}`}, '2033-05-05', 800, 120, NULL, 'Zaplacena')`;
    [{ id: uctId }] = await sql`INSERT INTO accounting_bank_accounts (name) VALUES (${`PD ${r}`}) RETURNING id`;
    await sql`INSERT INTO accounting_bank_transactions (bank_account_id, type, amount, counterparty_name, transaction_date) VALUES
      (${uctId}, 'credit', 1000, 'Klient A', '2033-05-02'), (${uctId}, 'credit', 3000, 'Klient B', '2033-05-12'),
      (${uctId}, 'debit', 700, 'Dodavatel', '2033-05-13'), (${uctId}, 'credit', 999, 'Mimo', '2033-04-30')`;
    await sql`INSERT INTO receipts (vendor, total_amount, receipt_date) VALUES (${`PD ${r}`}, 120, '2033-05-06')`;
    await sql`INSERT INTO hr_payroll_runs (id, user_id, period, company_cost) VALUES (${`pd-m-${r}`}, ${userId}, '2033-05-01', 900)`;
    await sql`INSERT INTO hr_payroll_items (id, user_id, kind, paid_on, amount, description)
              VALUES (${`pd-z-${r}`}, ${userId}, 'zaloha', '2033-05-15', 50000, 'Záloha'),
                     (${`pd-n-${r}`}, ${userId}, 'odmena', '2033-05-15', 300, 'Odměna')`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM accounting_invoices WHERE id LIKE ${`pd-%-${r}`}`;
    if (uctId) {
      await sql`DELETE FROM accounting_bank_transactions WHERE bank_account_id = ${uctId}`;
      await sql`DELETE FROM accounting_bank_accounts WHERE id = ${uctId}`;
    }
    await sql`DELETE FROM shop_orders WHERE shop_id = ${shopId}`;
    await sql`DELETE FROM shops WHERE id = ${shopId}`;
    await sql`DELETE FROM receipts WHERE vendor = ${`PD ${r}`}`;
    await sql`DELETE FROM hr_payroll_items WHERE user_id = ${userId}`;
    await sql`DELETE FROM hr_payroll_runs WHERE user_id = ${userId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  test('součet zdrojů se rovná tržbám a nákladům z finance.js', async () => {
    const [zdroje, t, n] = await Promise.all([financePoZdrojich(sql, OD, DO, 'day'), trzby(sql, OD, DO), naklady(sql, OD, DO)]);
    const soucet = (druh) => zdroje.filter(z => z.druh === druh).reduce((s, z) => s + z.celkem, 0);
    assert.equal(soucet('prijem'), t.celkem);
    assert.equal(soucet('naklad'), n.celkem);
  });

  test('příjmy po e-shopech, náklady po druzích, záloha mimo', async () => {
    const zdroje = await financePoZdrojich(sql, OD, DO, 'week');
    const podle = Object.fromEntries(zdroje.map(z => [z.id, z]));
    assert.ok(podle[`eshop:pd-${r}`], 'e-shop má vlastní zdroj');
    assert.equal(podle[`eshop:pd-${r}`].celkem, 1210);
    assert.ok(podle.fakturace.celkem === 5000);
    assert.equal(podle.mzdy.celkem, 1200, 'mzda + odměna, bez zálohy');
    assert.deepEqual(Object.keys(podle[`eshop:pd-${r}`].rada), ['2033-05-09'], 'týden od pondělí 9. 5. 2033');
  });

  test('DPH po zdrojích sedí s dosavadním součtem DPH faktur', async () => {
    const zdroje = await financePoZdrojich(sql, OD, DO, 'month');
    const [{ vystup, vstup }] = await sql`
      SELECT COALESCE(SUM(castka_czk(vat_amount, currency, COALESCE(taxable_date, issue_date))) FILTER (WHERE type = 'issued'), 0)::float8 AS vystup,
             COALESCE(SUM(castka_czk(vat_amount, currency, COALESCE(taxable_date, issue_date))) FILTER (WHERE type = 'received'), 0)::float8 AS vstup
        FROM accounting_invoices WHERE issue_date BETWEEN ${OD} AND ${DO}`;
    const dph = (druh) => zdroje.filter(z => z.druh === druh).reduce((s, z) => s + z.dph, 0);
    assert.equal(dph('prijem'), vystup);
    assert.equal(dph('naklad'), vstup);
    assert.equal(zdroje.find(z => z.id === `eshop:pd-${r}`).dph, 210);
  });

  test('banka: příjmy a výdaje v období po krocích, největší pohyby', async () => {
    const { krok, kroky } = krokyObdobi(OD, DO, '2033-06-15');
    const b = await bankaVObdobi(sql, OD, DO, krok, kroky, { od: '2033-04-01', do: '2033-04-30' });
    // Jiné testy v květnu 2033 pohyby nezakládají; dubnový pohyb do období nepatří.
    assert.equal(b.prijmy, 4000);
    assert.equal(b.vydaje, 700);
    assert.equal(b.pocetPrijmu, 2);
    assert.ok(b.predchoziPrijmy >= 999);
    assert.equal(b.radaPrijmu.length, 31);
    assert.equal(b.radaPrijmu[11], 3000, '12. 5. je dvanáctý den');
    assert.deepEqual(b.nejvetsiPrijmy.map(p => p.nazev), ['Klient B', 'Klient A']);
  });

  test('neuhrazené faktury: celkem a z toho po splatnosti', async () => {
    const n = await neuhrazeneFaktury(sql);
    assert.ok(n.pohledavky.pocet >= n.pohledavky.poSplatnosti.pocet);
    assert.ok(n.pohledavky.poSplatnosti.pocet >= 1, 'testovací faktura po splatnosti');
    assert.ok(n.pohledavky.castka >= 5000);
  });
});

describe('přístup k datům přehledu', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql;
  const uzivatele = [];
  const sid = [];
  let admin; let bezFinanci; let bezMonitoringu; let jenPoptavky; let ucetni;

  const zaloz = async (jmeno, zakazane = [], povolene = []) => {
    const [u] = await sql`INSERT INTO users (email, password_hash, is_active, is_admin, first_name)
                          VALUES (${`${jmeno}-${r}@example.invalid`}, 'x', TRUE, TRUE, ${jmeno}) RETURNING id`;
    uzivatele.push(u.id);
    for (const klic of zakazane) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, FALSE)`;
    for (const klic of povolene) await sql`INSERT INTO user_access (user_id, access_key, allowed) VALUES (${u.id}, ${klic}, TRUE)`;
    const p = await prihlas(sql, u.id);
    sid.push(p.sid);
    return pozadavky(p.cookie);
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const { ACCESS_SECTIONS, FINANCNI_KLICE } = await import('../src/access.js');
    const ucetnictvi = ACCESS_SECTIONS.find(s => s.key === 'ucetnictvi').items.map(i => i.key);
    admin = await zaloz('admin');
    bezFinanci = await zaloz('bezfin', ucetnictvi);
    bezMonitoringu = await zaloz('bezmon', ['monitoring.vps']);
    // Koordinátorka poptávek: výslovný zákaz všech finančních klíčů (které to
    // jsou, hlídá test/access.test.js), Poptávky výslovně povolené (osobní
    // údaje zákazníků, ne čísla firmy).
    jenPoptavky = await zaloz('jenpop', FINANCNI_KLICE, ['ucetnictvi.poptavky']);
    // Účetní s jedinou finanční položkou (Účtenky), zbytek Účetnictví zakázaný.
    ucetni = await zaloz('ucetni', ucetnictvi.filter(k => k !== 'ucetnictvi.uctenky'), ['ucetnictvi.uctenky']);
  });

  after(async () => {
    if (!sql) return;
    for (const s of sid) await sql`DELETE FROM session WHERE sid = ${s}`;
    for (const id of uzivatele) {
      await sql`DELETE FROM user_access WHERE user_id = ${id}`;
      await sql`DELETE FROM users WHERE id = ${id}`;
    }
    await sql.end();
  });

  test('domovská stránka: Finance a Monitoring, bez oslovení a mapy', async () => {
    const res = await admin.get('/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /domov-sekce-nazev">Finance</);
    assert.match(html, /id="strana-monitoring"/);
    assert.doesNotMatch(html, /Dobrý den/);
    assert.doesNotMatch(html, /czMap|cz-mapa/);
    assert.match(html, /id="domovData"/);
  });

  test('data se dají vložit do stránky bezpečně', async () => {
    const html = await (await admin.get('/?obdobi=%3C/script%3E')).text();
    const json = html.split('id="domovData">')[1].split('</script>')[0];
    assert.doesNotMatch(json, /</, 'v JSON nesmí zůstat znak <');
    assert.equal(JSON.parse(json).finance.obdobi.obdobi, 'tento-mesic');
  });

  test('API financí vrací zdroje, kroky a srovnání', async () => {
    const res = await admin.get('/api/prehled/finance?obdobi=2026-10');
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.obdobi.od, '2026-10-01');
    assert.equal(d.krok, 'day');
    assert.equal(d.kroky.length, 31);
    for (const id of ['fakturace', 'faktury', 'uctenky', 'mzdy']) assert.ok(d.zdroje.some(z => z.id === id), id);
    assert.ok(d.zdroje.every(z => z.rada.length === 31));
    assert.equal(d.predchozi.od, '2026-09-01');
  });

  test('bez účetnictví ani Finance, ani jejich data', async () => {
    const html = await (await bezFinanci.get('/')).text();
    assert.doesNotMatch(html, /data-kpi="trzby"/);
    assert.match(html, /"finance":null/);
    assert.equal((await bezFinanci.get('/api/prehled/finance')).status, 403);
    assert.equal((await bezFinanci.get('/api/prehled/monitoring')).status, 200);
  });

  test('koordinátorka bez finančních klíčů, jen s Poptávkami: ani Finance, ani jejich data', async () => {
    const html = await (await jenPoptavky.get('/')).text();
    assert.doesNotMatch(html, /data-kpi="trzby"/);
    assert.doesNotMatch(html, /domov-sekce-nazev">Finance</);
    assert.match(html, /"finance":null/);
    assert.equal((await jenPoptavky.get('/api/prehled/finance')).status, 403);
    assert.equal((await jenPoptavky.get('/ucetnictvi/poptavky')).status, 200);
  });

  test('účetní s jediným finančním klíčem Finance i jejich data vidí', async () => {
    const res = await ucetni.get('/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /domov-sekce-nazev">Finance</);
    assert.match(html, /data-kpi="trzby"/);
    assert.doesNotMatch(html, /"finance":null/);
    const api = await ucetni.get('/api/prehled/finance?obdobi=2026-10');
    assert.equal(api.status, 200);
    assert.equal((await api.json()).obdobi.od, '2026-10-01');
    // Finance na domovské stránce neotevírají další stránky Účetnictví, ty dál hlídá matice.
    assert.equal((await ucetni.get('/ucetnictvi/prehled')).status, 403);
  });

  test('bez monitoringu ani jeho stránka, ani data', async () => {
    const html = await (await bezMonitoringu.get('/')).text();
    assert.doesNotMatch(html, /id="strana-monitoring"/);
    assert.match(html, /domov-sekce-nazev">Naposledy otevřené</);
    assert.equal((await bezMonitoringu.get('/api/prehled/monitoring')).status, 403);
    assert.equal((await bezMonitoringu.get('/api/prehled/finance')).status, 200);
  });

  test('Finanční přehled: tři stránky v rámci přehledu, data s rokem, bankou a neuhrazenými', async () => {
    const res = await admin.get('/ucetnictvi/prehled?strana=cashflow');
    assert.equal(res.status, 200);
    const html = await res.text();
    for (const s of ['prehled', 'cashflow', 'splatnost']) assert.match(html, new RegExp(`id="strana-${s}"`));
    assert.match(html, /data-api="\/api\/ucetnictvi\/prehled"/);
    assert.match(html, /id="tab-cashflow"[^>]*aria-selected="true"/);
    const d = JSON.parse(html.split('id="domovData">')[1].split('</script>')[0]).finance;
    for (const klic of ['rok', 'banka', 'neuhrazeno', 'zdroje']) assert.ok(d[klic], klic);
  });

  test('Finanční přehled: starý odkaz ?rok=&mesic= otevře týž měsíc', async () => {
    const html = await (await admin.get('/ucetnictvi/prehled?rok=2026&mesic=9')).text();
    const d = JSON.parse(html.split('id="domovData">')[1].split('</script>')[0]).finance;
    assert.equal(d.obdobi.obdobi, '2026-09');
    assert.equal(d.obdobi.od, '2026-09-01');
  });

  test('API Finančního přehledu jen s právem k Finančnímu přehledu', async () => {
    const res = await admin.get('/api/ucetnictvi/prehled?obdobi=2026-10');
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.obdobi.od, '2026-10-01');
    assert.equal(d.banka.radaPrijmu.length, 31);
    assert.equal((await bezFinanci.get('/api/ucetnictvi/prehled')).status, 403);
  });

  test('monitoring: aplikace se stavovým pruhem po 48 úsecích', async () => {
    const d = await (await admin.get('/api/prehled/monitoring?okno=168')).json();
    assert.equal(d.okno, 168);
    for (const a of d.aplikace) assert.equal(a.pruh.length, 48);
  });
});

describe('aplikace v okně', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  let sql;
  let checkId;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    [{ id: checkId }] = await sql`INSERT INTO healthchecks (name, url, active) VALUES (${`pd-${r}`}, 'http://127.0.0.1:1/', TRUE) RETURNING id`;
    // Poslední hodina: tři v pořádku a jedna chyba; nejnovější je chyba.
    await sql`INSERT INTO healthcheck_results (check_id, checked_at, ok, latency_ms, status_code, error) VALUES
      (${checkId}, now() - interval '50 minutes', TRUE, 100, 200, NULL),
      (${checkId}, now() - interval '40 minutes', TRUE, 200, 200, NULL),
      (${checkId}, now() - interval '35 minutes', TRUE, 300, 200, NULL),
      (${checkId}, now() - interval '1 minute', FALSE, 5, 503, NULL)`;
  });

  after(async () => {
    if (!sql) return;
    await sql`DELETE FROM healthchecks WHERE id = ${checkId}`;
    await sql.end();
  });

  test('dostupnost, průměrná odezva jen z úspěšných a odezva chyby se neukazuje', async () => {
    const a = (await aplikaceVOkne(sql, 24)).find(x => x.id === checkId);
    assert.equal(a.ok, false);
    assert.equal(a.odezva, null, 'čas neúspěšného pokusu není odezva aplikace');
    assert.equal(a.chyba, 'HTTP 503');
    assert.equal(a.dostupnost, 75);
    assert.equal(a.prumerOdezvy, 200);
    assert.equal(a.pruh.length, 48);
    assert.equal(a.pruh[47], 0, 'poslední úsek má jen chybu');
  });
});

function pick(o) { return [o.od, o.do, o.nazev]; }
function rozsah(o) { return [o.od, o.do]; }
