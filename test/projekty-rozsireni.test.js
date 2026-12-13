// Projekt jako obálka klienta (migrace 053): šablony faktur u projektu,
// aplikace na VPS, interakce s klientem, záložky detailu projektu a firmy.
// První část jsou čisté funkce a vykreslení šablon bez serveru, druhá jede
// proti běžícímu serveru a lokální databázi (bez DATABASE_URL se přeskočí).
//
//   node --test test/projekty-rozsireni.test.js
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   SESSION_SECRET=<stejný jako server> node --test test/projekty-rozsireni.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import {
  dalsiTermin, terminPoVystaveni, polozkySablony, castkySablony, mesicniZaklad, adresaFirmy,
  vystavitZeSablony, spustitPlan, odberatel, jeCasVystavovat, tikPlanu, HODINA_VYSTAVENI,
} from '../src/recurring.js';
import { najdiKontejner, certifikatProUrl, stavAplikace, souhrnAplikaci, stavVps, jeAplikace, procenta } from '../src/aplikace.js';
import { interakceZFormulare, okamzikZFormulare, casovaOsa, dalsiKrok } from '../src/interakce.js';
import {
  sablonaZFormulare, PROJECT_TYPES, PROJECT_STATUSES, ITEM_STATUSES, MENY, ZALOZKY_PROJEKTU,
} from '../src/routes/projects.js';
import { FREKVENCE, popisFrekvence } from '../src/recurring.js';
import { DRUHY_INTERAKCI, popisDruhu } from '../src/interakce.js';
import { TASK_STAVY, hodinyMinuty } from '../src/prace.js';
import { ACCESS_KEYS, matchAccessItem } from '../src/access.js';
import { STAVY_SMLUV, TYPY_SMLUV, stavSmlouvy } from '../src/smlouvy.js';
import { POPIS_STAVU, TON_STAVU } from '../src/nasazeni.js';
import { ZDROJE_FAKTURACNIHO_EMAILU } from '../src/fakturacni-email.js';
import { vykresliStranku, zkontrolujDetail } from './pomocnici/render.js';
import { PRESKOCIT, lokalniDatabaze, serverBezi, prihlas, pozadavky } from './pomocnici/server.js';
import { idZAdresy, verejna } from './pomocnici/verejne.js';

// ── Plán šablon ──────────────────────────────────────────────────

test('dalsiTermin: konec měsíce, čtvrtletí, rok a změna času bez posunu dne', () => {
  assert.equal(dalsiTermin('2026-01-31', 'monthly', 31), '2026-02-28');
  assert.equal(dalsiTermin('2028-01-31', 'monthly', 31), '2028-02-29', 'přestupný rok');
  assert.equal(dalsiTermin('2026-02-28', 'monthly', 31), '2026-03-31', 'den 31 se po únoru vrátí na konec měsíce');
  assert.equal(dalsiTermin('2026-03-01', 'monthly', 1), '2026-04-01', 'přes změnu času na letní');
  assert.equal(dalsiTermin('2026-10-01', 'monthly', 1), '2026-11-01', 'přes změnu času na zimní');
  assert.equal(dalsiTermin('2026-11-15', 'quarterly', 15), '2027-02-15');
  assert.equal(dalsiTermin('2026-12-01', 'yearly', 1), '2027-12-01');
  assert.equal(dalsiTermin(new Date('2026-05-10T00:00:00Z'), 'monthly', 10), '2026-06-10', 'DATE z postgres.js');
  assert.equal(dalsiTermin('2026-05-10', 'neznama', 10), '2026-06-10', 'neznámá frekvence = měsíčně');
  assert.throws(() => dalsiTermin('2026-02-30', 'monthly', 1));
});

test('šablony se vystavují až od 9:00 pražského času, v zimě i v létě', async () => {
  assert.equal(HODINA_VYSTAVENI, 9);
  assert.equal(jeCasVystavovat(new Date('2026-12-04T22:59:00Z')), true, '23:59 předchozího dne (pro ten den už je po devíti)');
  assert.equal(jeCasVystavovat(new Date('2026-12-04T23:00:00Z')), false, 'půlnoc 5. 12. SEČ');
  assert.equal(jeCasVystavovat(new Date('2026-12-05T07:59:00Z')), false, '8:59 SEČ');
  assert.equal(jeCasVystavovat(new Date('2026-12-05T08:00:00Z')), true, '9:00 SEČ');
  assert.equal(jeCasVystavovat(new Date('2026-07-05T06:59:00Z')), false, '8:59 SELČ');
  assert.equal(jeCasVystavovat(new Date('2026-07-05T07:00:00Z')), true, '9:00 SELČ');
  // Před devátou tik na databázi vůbec nesáhne.
  const sql = () => { throw new Error('před 9:00 se nemá číst'); };
  assert.deepEqual(await tikPlanu({ sql, now: new Date('2026-12-05T05:00:00Z') }), []);
});

test('terminPoVystaveni: po dlouhé pauze první budoucí termín, ne dávka faktur', () => {
  assert.equal(terminPoVystaveni('2026-01-01', 'monthly', 1, '2026-11-29'), '2026-12-01');
  assert.equal(terminPoVystaveni('2026-11-29', 'monthly', 29, '2026-11-29'), '2026-12-29');
  assert.equal(terminPoVystaveni('2025-12-01', 'yearly', 1, '2026-11-29'), '2026-12-01');
});

test('položky a částky šablony se počítají znovu, ne z uložených součtů', () => {
  const items = [
    { name: 'Hosting', quantity: 1, price: 1000, vat_rate: 21, amount: 999999 },
    { name: 'Správa', quantity: 2.5, price_per_unit: 800, vat_rate: 21 },
    { name: '   ', quantity: 1, price: 50 },
    { name: 'Doména', price: 300, vat_rate: 0 },
  ];
  const p = polozkySablony(items);
  assert.equal(p.length, 3, 'prázdný název vypadne');
  assert.deepEqual(p[1], { name: 'Správa', quantity: 2.5, unit: 'ks', price: 800, vatRate: 21, amount: 2000, vatAmount: 420, total: 2420 });
  assert.deepEqual(castkySablony(items), { amount: 3300, vatAmount: 630, total: 3930 });
  assert.equal(mesicniZaklad({ frequency: 'quarterly', items }), 1100);
  assert.equal(mesicniZaklad({ frequency: 'yearly', items: [{ name: 'x', price: 1200 }] }), 100);
  assert.deepEqual(castkySablony(null), { amount: 0, vatAmount: 0, total: 0 });
});

test('adresaFirmy skládá ulici, PSČ a město jako faktury', () => {
  assert.equal(adresaFirmy({ address: 'Dlouhá 5', zip: '110 00', city: 'Praha' }), 'Dlouhá 5, 110 00 Praha');
  assert.equal(adresaFirmy({ address: '', zip: '', city: 'Brno' }), 'Brno');
  assert.equal(adresaFirmy({}), '');
});

test('sablonaZFormulare: povinné údaje, meze a položky z editoru faktury', () => {
  const zaklad = { name: ' Hosting ', item_name: ['Hosting', ''], item_qty: ['1', '1'], item_unit: ['měs', 'ks'], item_price: ['1500', '9'], item_vat: ['21', '21'] };
  const d = sablonaZFormulare({ ...zaklad, day_of_month: '45', due_days: '-3', frequency: 'hack', currency: 'USD', send_email: '1', client_email: ' A@B.CZ ' }, '2026-11-29');
  assert.equal(d.name, 'Hosting');
  assert.deepEqual(d.items, [{ name: 'Hosting', quantity: 1, unit: 'měs', price: 1500, vat_rate: 21 }]);
  assert.equal(d.day_of_month, 31);
  assert.equal(d.due_days, 0);
  assert.equal(d.frequency, 'monthly');
  assert.equal(d.currency, 'CZK');
  assert.equal(d.send_email, true);
  assert.equal(d.client_email, 'a@b.cz');
  assert.equal(d.next_run_date, '2026-11-29', 'bez data dnešek');
  assert.equal(sablonaZFormulare({ ...zaklad, name: '  ' }).chyba, 'sablona-nazev');
  assert.equal(sablonaZFormulare({ name: 'X' }).chyba, 'sablona-polozky');
  assert.equal(sablonaZFormulare({ ...zaklad, item_price: '0', item_name: 'Hosting' }).chyba, 'sablona-castka');
  assert.equal(sablonaZFormulare({ ...zaklad, next_run_date: '2026-02-30' }).chyba, 'sablona-datum');
  assert.equal(sablonaZFormulare({ ...zaklad, send_email: undefined }).send_email, false, 'nezaškrtnutý checkbox nechodí');
});

// ── Aplikace na VPS ──────────────────────────────────────────────

const KONTEJNERY = [
  { name: 'coolify-proxy', image: 'traefik:v3', status: 'Up 3 days', healthy: true },
  { name: 'ns4wo0gg8c4kccsgsko8kc0g-101530842716', image: 'ns4wo0gg8c4kccsgsko8kc0g:3eaa8cf', status: 'Up 2 hours (healthy)', healthy: true },
  { name: 'vlnenka-web-1', image: 'vlnenka-web', status: 'Up 1 day (unhealthy)', healthy: false },
];

test('najdiKontejner: přesné jméno, UUID z Coolify, předpona compose, image', () => {
  assert.equal(najdiKontejner(KONTEJNERY, 'coolify-proxy')?.name, 'coolify-proxy');
  assert.equal(najdiKontejner(KONTEJNERY, 'ns4wo0gg8c4kccsgsko8kc0g')?.name, 'ns4wo0gg8c4kccsgsko8kc0g-101530842716', 'sufix nasazení se ignoruje');
  assert.equal(najdiKontejner(KONTEJNERY, ' vlnenka-web ')?.name, 'vlnenka-web-1');
  assert.equal(najdiKontejner(KONTEJNERY, 'vlnenka'), KONTEJNERY[2], 'předpona po pomlčku');
  assert.equal(najdiKontejner(KONTEJNERY, 'vlnenka-w'), null, 'ne půlka slova');
  assert.equal(najdiKontejner(KONTEJNERY, ''), null);
  assert.equal(najdiKontejner(undefined, 'x'), null);
});

test('certifikatProUrl páruje doménu s www i bez', () => {
  const certy = [{ domain: 'one.seil.space', days_left: 40 }, { domain: 'www.dilnavlnenka.cz', days_left: 5 }];
  assert.equal(certifikatProUrl(certy, 'https://one.seil.space/prihlasit')?.days_left, 40);
  assert.equal(certifikatProUrl(certy, 'https://dilnavlnenka.cz')?.days_left, 5);
  assert.equal(certifikatProUrl(certy, 'nesmysl'), null);
  assert.equal(certifikatProUrl(null, 'https://one.seil.space'), null);
});

test('stavAplikace: výpadek, chybějící kontejner jen s čerstvými daty, SSL, bez monitoringu', () => {
  const vps = { docker: { containers: KONTEJNERY }, stale: false };
  const item = { vps_container: 'abc', healthcheck_id: 3, production_url: 'https://x.cz' };
  assert.equal(stavAplikace({ item, health: { ok: false, status_code: 502, active: true }, vps }).ton, 'chyba');
  assert.match(stavAplikace({ item, health: { ok: false, status_code: 502, active: true }, vps }).problemy[0].text, /HTTP 502/);
  assert.equal(stavAplikace({ item, kontejner: null, health: { ok: true, active: true }, vps }).ton, 'chyba', 'kontejner chybí v čerstvých datech');
  assert.equal(stavAplikace({ item, kontejner: null, health: { ok: true, active: true }, vps: { ...vps, stale: true } }).ton, 'ok', 'ze starých dat poplach ne');
  assert.equal(stavAplikace({ item, kontejner: KONTEJNERY[2], health: { ok: true, active: true }, vps }).ton, 'varovani', 'nezdravý kontejner');
  assert.equal(stavAplikace({ item, kontejner: KONTEJNERY[1], health: { ok: true, active: true }, ssl: { days_left: 3 }, vps }).ton, 'varovani');
  assert.equal(stavAplikace({ item, kontejner: KONTEJNERY[1], health: { ok: true, active: true }, ssl: { days_left: -1 }, vps }).ton, 'chyba');
  assert.equal(stavAplikace({ item, kontejner: KONTEJNERY[1], health: { ok: true, active: true }, vps }).text, 'Běží');
  assert.equal(stavAplikace({ item: { production_url: 'https://x.cz' }, vps }).text, 'Bez monitoringu');
  assert.equal(stavAplikace({ item: { healthcheck_id: 3 }, health: { ok: null, active: true }, vps }).text, 'Zatím bez dat');
  assert.equal(jeAplikace({ type: 'konzultace', vps_container: '', production_url: '' }), false);
  assert.equal(jeAplikace({ vps_container: 'x' }), true);
});

test('souhrnAplikaci: nejhorší stav, bez aplikací varování', () => {
  assert.deepEqual(souhrnAplikaci([]), { ton: 'varovani', text: 'Bez aplikace na VPS', pocet: 0 });
  const s = souhrnAplikaci([{ stav: { ton: 'ok' } }, { stav: { ton: 'chyba' } }, { stav: { ton: 'varovani' } }]);
  assert.equal(s.ton, 'chyba');
  assert.equal(s.text, 'Výpadek aplikace');
  assert.equal(s.pocet, 3);
  assert.equal(procenta(0.9985), '99,9 %');
  assert.equal(procenta(null), '–');
});

test('stavVps: chybějící, starý a poškozený snímek', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vps-'));
  try {
    assert.equal(stavVps({ soubor: path.join(dir, 'nic.json') }).stale, true);
    const soubor = path.join(dir, 'latest.json');
    const now = Date.parse('2026-11-29T12:00:00Z');
    writeFileSync(soubor, JSON.stringify({ collected_at: '2026-11-29T11:30:00Z', docker: { containers: [] } }));
    assert.deepEqual([stavVps({ soubor, now }).stale, stavVps({ soubor, now }).age_minutes], [false, 30]);
    writeFileSync(soubor, JSON.stringify({ collected_at: '2026-11-29T08:00:00Z' }));
    assert.equal(stavVps({ soubor, now }).stale, true);
    writeFileSync(soubor, JSON.stringify({ collected_at: 'nesmysl' }));
    assert.equal(stavVps({ soubor, now }).stale, true, 'neplatné datum je staré, ne čerstvé');
    writeFileSync(soubor, '{');
    assert.match(stavVps({ soubor, now }).error, /Chyba čtení/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Interakce ────────────────────────────────────────────────────

test('interakceZFormulare: prázdná odmítnuta, neznámý druh je poznámka, datum v Praze', () => {
  assert.deepEqual(interakceZFormulare({ subject: ' ', body: '' }), { chyba: 'prazdna' });
  const d = interakceZFormulare({ kind: 'hack', subject: 'Hovor', occurred_at: '2026-11-29T14:30', follow_up_date: '2026-12-01', contact_id: ' ' });
  assert.equal(d.kind, 'poznamka');
  assert.equal(d.occurredAt, '2026-11-29T14:30:00');
  assert.equal(d.followUp, '2026-12-01');
  assert.equal(d.contactId, null);
  assert.equal(okamzikZFormulare('2026-02-30T10:00'), null);
  assert.equal(okamzikZFormulare('dnes'), null);
});

// ── Přístupy a menu ──────────────────────────────────────────────

test('šablony faktur nejsou v Účetnictví, přehled šablon hlídá klíč projektů', () => {
  assert.ok(!ACCESS_KEYS.includes('ucetnictvi.sablony-faktur'));
  assert.equal(matchAccessItem('/projekty/sablony')?.key, 'projekty.seznam');
  assert.equal(matchAccessItem('/projekty/sablony/5')?.key, 'projekty.seznam');
  assert.equal(matchAccessItem('/ucetnictvi/sablony-faktur'), null, 'stará adresa jen přesměruje');
});

// ── Vykreslení detailu projektu ──────────────────────────────────

const DATUM = new Date('2026-01-10T00:00:00Z');
const projekt = {
  id: 'proj1', company_id: 'firma1', company_name: 'Vlněnka', name: 'Web Vlněnka', status: 'Aktivní',
  primary_contact_id: 'kont1', start_date: DATUM, brand_primary_color: '', brand_secondary_color: '', brand_fonts: '',
  brand_assets_url: '', brand_notes: '', billing_payment_terms_days: 14, billing_currency: 'CZK', billing_hourly_rate: '1200.00',
  billing_notes: 'Fakturovat do 5.', notes: '', created_at: DATUM, modified_at: DATUM,
};
const firma = { id: 'firma1', name: 'Vlněnka s.r.o.', ico: '12345678', dic: 'CZ12345678', address: 'Dlouhá 5', zip: '110 00', city: 'Praha', email: 'info@vlnenka.example', phone: '', website: 'https://vlnenka.example' };
const kontakt = { id: 'kont1', first_name: 'Jana', last_name: 'Nováková', email: 'jana@vlnenka.example', phone: '777 111 222', title: 'jednatelka' };
const item = { id: 'item1', type: 'web', name: 'E-shop <b>', status: 'Aktivní', vps_container: 'ns4wo0gg8c4kccsgsko8kc0g', healthcheck_id: 3,
  production_url: 'https://dilnavlnenka.cz', staging_url: '', repo_url: 'https://github.com/x/y', hosting_provider: 'Coolify', tech_stack: 'Node.js' };
const aplikace = [{ item, kontejner: KONTEJNERY[1], health: { ok: true, active: true, latency_ms: 120, uptime_24h: 1, uptime_7d: 0.998, checked_at: DATUM }, ssl: null,
  stav: { ton: 'ok', text: 'Běží', problemy: [] } }];
const sablona = { id: 7, name: 'Hosting', currency: 'CZK', frequency: 'monthly', day_of_month: 1, next_run_date: DATUM, last_run_date: null,
  active: true, send_email: true, castky: { amount: 1500, vatAmount: 315, total: 1815 }, mesicne: 1500 };

function vykresliProjekt(tab, prepis = {}) {
  return vykresliStranku('projects/detail', {
    fakturacni: { email: 'jana@vlnenka.example', zdroj: 'kontakt' }, fakturacniBezProjektu: { email: 'jana@vlnenka.example', zdroj: 'kontakt' },
    ZDROJE_FAKTURACNIHO_EMAILU,
    pageTitle: projekt.name, currentPath: '/projekty', project: projekt, firma, kontakt, contacts: [kontakt],
    items: [item], healthchecks: [{ id: 3, name: 'Web' }], shops: [], aplikace, stavPodprojektu: new Map([[item.id, aplikace[0].stav]]),
    souhrn: souhrnAplikaci(aplikace), vps: { age_minutes: 5, stale: false, docker: { containers: KONTEJNERY } }, kontejnery: KONTEJNERY,
    finance: { celkem: { CZK: 36300, EUR: 120 }, letos: { CZK: 18150 }, neuhrazeno: { CZK: 1815 }, poSplatnosti: 1 },
    sablony: [sablona], mesicne: { CZK: 1500 }, rady: [{ id: 1, name: 'SEIL 25' }],
    faktury: [{ id: 'f1', type: 'issued', number: '250012', status: 'Nezaplacena', issue_date: DATUM, due_date: DATUM, total_amount: 1815, currency: 'CZK', recurring_id: 7, source: 'sablona' }],
    fakturyFirmy: [{ id: 'f2', type: 'issued', number: '250001', status: 'Zaplacena', issue_date: DATUM, total_amount: 500, currency: 'CZK' }], fakturyFirmyCelkem: 1,
    strany: null, hodiny: { sekund: 7200, fakturovatelnych: 3600, mesic: 1800 },
    ukoly: [{ id: 't1', code: 'GUK-1', summary: 'Nasadit', status: 'in_progress', due_date: DATUM, first_name: 'Aleš', last_name: '', sekund: 3600 }],
    mesice: [{ mesic: '2026-11', sekund: 7200, fakturovatelnych: 3600 }], lide: [{ first_name: 'Aleš', last_name: '', sekund: 1800 }],
    osa: [
      { zdroj: 'interakce', id: 'i1', kind: 'telefonat', kdy: DATUM, subject: 'Hovor <o> cenách', body: 'Domluveno', follow_up_date: '2026-12-01', follow_up_done: false, project_id: 'proj1' },
      { zdroj: 'email', id: '5', kind: 'faktura', kdy: DATUM, subject: 'Faktura', body: '', faktura_id: 'f1', faktura_cislo: '250012', email: 'jana@vlnenka.example', stav: 'odeslano' },
    ],
    krok: { id: 'i1', kind: 'telefonat', subject: 'Poslat nabídku', follow_up_date: '2026-12-01' },
    smlouvy: [{ id: 's1', title: 'SLA', status: 'Aktivní', end_date: '2027-01-01', project_id: 'proj1', sla_uptime: '99.50', notice_days: 30, auto_renew: true, renew_months: 12,
      stav: stavSmlouvy({ status: 'Aktivní', end_date: '2027-01-01', notice_days: 30, auto_renew: true }, '2026-11-30') }],
    smlouvyFirmy: [], naklady: [], prijateKPrirazeni: [],
    ziskovost: { platce: true, trzby: { czk: 0, pocet: 0, bezKurzu: 0 }, faktury: { czk: 0, pocet: 0, bezKurzu: 0 }, prace: { czk: 0, sekund: 0, sekundBezSazby: 0 }, naklady: 0, zisk: 0, marze: null },
    ziskovostCelkem: { platce: true, trzby: { czk: 0, pocet: 0, bezKurzu: 0 }, faktury: { czk: 0, pocet: 0, bezKurzu: 0 }, prace: { czk: 0, sekund: 0, sekundBezSazby: 0 }, naklady: 0, zisk: 0, marze: null },
    odpovedny: null, dnes: '2026-11-30', STAVY_SMLUV, TYPY_SMLUV, POPIS_STAVU, TON_STAVU, wedos: false, coolifyApi: false,
    uptime7d: 0.998, uzivatele: [{ id: 1, first_name: 'Test', last_name: 'Správce' }],
    tym: [{ id: 1, public_id: '0123456789ab', first_name: 'Test', last_name: 'Správce', is_active: true }], kontaktTym: null,
    nasazeni: new Map([['item1', [{ id: 1, status: 'chyba', occurred_at: DATUM, commit_sha: 'abcdef1234567', commit_message: 'Oprava <košíku>', url: 'https://coolify.example/x' }]]]),
    domeny: [{ id: 1, name: 'dilnavlnenka.cz', project_id: 'proj1', registrar: 'wedos', expires_on: '2026-12-20', stav: { ton: 'varovani', text: 'Expiruje za 20 dní' } }],
    PROJECT_TYPES, PROJECT_STATUSES, ITEM_STATUSES, MENY, FREKVENCE, TASK_STAVY, DRUHY_INTERAKCI,
    popisFrekvence, popisDruhu, hodinyMinuty, procenta, adresaFirmy,
    tab, zalozky: ZALOZKY_PROJEKTU.map(([klic, popisek]) => ({ klic, popisek })), pocty: { faktur: 1, sablon: 1, ukolu: 1, interakci: 1 },
    chyba: null, saved: false, rezimUprav: false, isAdmin: true, ...prepis,
  });
}

const SLOUPCE_FAKTURACE = ['billing_payment_terms_days', 'billing_currency', 'billing_hourly_rate', 'billing_email', 'billing_notes'];

test('detail projektu: každá záložka se vykreslí, tužka jen na Přehledu a Fakturaci', async () => {
  for (const [tab] of ZALOZKY_PROJEKTU) {
    const formular = { prehled: 'formProjekt', fakturace: 'formFakturace' }[tab] ?? null;
    for (const rezimUprav of [false, true]) {
      const html = await vykresliProjekt(tab, { rezimUprav });
      zkontrolujDetail(html, { formular, sloupce: tab === 'fakturace' ? SLOUPCE_FAKTURACE : [], rezim: formular && rezimUprav ? 'upravy' : 'zobrazeni' });
    }
  }
});

test('detail projektu: Přehled nenese fakturační pole, Fakturace má vlastní formulář', async () => {
  const prehled = await vykresliProjekt('prehled');
  for (const name of SLOUPCE_FAKTURACE) assert.ok(!prehled.includes(`name="${name}"`), `${name} není na Přehledu`);
  assert.ok(prehled.includes('Vlněnka s.r.o.') && prehled.includes('IČO <span class="pole-mono">12345678</span>'), 'karta klienta z CRM');
  assert.ok(prehled.includes('Dlouhá 5, 110 00 Praha'));
  assert.ok(prehled.includes('jana@vlnenka.example'), 'kontaktní osoba s e-mailem');
  assert.ok(prehled.includes('Další krok 1. 12. 2026'));
  assert.ok(prehled.includes('Hovor &lt;o&gt; cenách'), 'předmět interakce se escapuje');
  assert.match(prehled, /36[\s ]300 Kč \+ 120 EUR/, 'součty po měnách');
  const fakturace = await vykresliProjekt('fakturace');
  assert.ok(fakturace.includes('action="/projekty/proj1/fakturace"'));
  assert.ok(fakturace.includes('href="/projekty/sablony/7"'), 'šablona vede na svůj detail');
  assert.ok(fakturace.includes('action="/projekty/proj1/sablony/vytvorit"'), 'nová šablona se zakládá u projektu');
  assert.ok(fakturace.includes('action="/projekty/proj1/faktury/f2/priradit"'), 'faktury firmy bez projektu jde přiřadit');
  assert.ok(fakturace.includes('id="itemRows"'), 'editor položek z vydané faktury');
});

test('detail projektu: Podprojekty ukazují u aplikací kontejner, dostupnost a stav, ostatní stručně', async () => {
  const konzultace = { id: 'item2', type: 'konzultace', name: 'SEO <konzultace>', status: 'Aktivní', description: 'Měsíční audit', go_live_date: null };
  const html = await vykresliProjekt('podprojekty', { items: [konzultace, item] });
  assert.ok(html.includes('ns4wo0gg8c4kccsgsko8kc0g-101530842716'));
  assert.ok(html.includes('dostupnost 24 h 100 % · 7 dní 99,8 %'));
  assert.ok(html.includes('E-shop &lt;b&gt;') && html.includes('SEO &lt;konzultace&gt;'), 'názvy se escapují');
  assert.ok(html.indexOf('E-shop &lt;b&gt;') < html.indexOf('SEO &lt;konzultace&gt;'), 'aplikace jsou nahoře');
  assert.match(html, /title="Stav aplikace na VPS">Běží</, 'u aplikace stav na VPS');
  assert.ok(html.includes('Měsíční audit') && html.includes('href="/projekty/podprojekty/item2"'), 'podprojekt bez provozu jen s popisem');
  assert.ok(html.includes('<strong>Domény</strong>') && html.includes('id="modalAddItem"'), 'domény a přidání podprojektu na téže záložce');
  assert.match(html, /<a href="\?tab=podprojekty" class="badge badge-ok"[^>]*title="Stav aplikací na VPS">Aplikace běží</, 'odznak v hlavičce vede na Podprojekty');
  assert.ok(!html.includes('?tab=aplikace'), 'na zrušenou záložku nic neodkazuje');
  const prazdna = await vykresliProjekt('podprojekty', { items: [], aplikace: [], souhrn: souhrnAplikaci([]) });
  assert.ok(prazdna.includes('Zatím žádné podprojekty'));
  assert.match(prazdna, /badge-varovani[^>]*>Bez aplikace na VPS</);
});

test('detail projektu: Interakce a Práce', async () => {
  const interakce = await vykresliProjekt('interakce');
  assert.ok(interakce.includes('action="/projekty/proj1/interakce"'));
  assert.ok(interakce.includes('action="/projekty/proj1/interakce/i1/splneno"'));
  assert.ok(interakce.includes('Faktura 250012 odeslána na jana@vlnenka.example'), 'odeslaná faktura je v historii');
  const prace = await vykresliProjekt('prace');
  assert.ok(prace.includes('name="project_id" value="proj1"'), 'nový úkol patří projektu');
  assert.ok(prace.includes('name="returnTo" value="/projekty/proj1?tab=prace"'));
  assert.match(prace, /1[\s ]200 Kč/, 'hodnota práce podle sazby');
});

test('detail šablony: tužka, formulář a pole plánu v obou režimech', async () => {
  const s = { id: 7, name: 'Hosting <x>', project_id: 'proj1', project_name: 'Web', company_id: 'firma1', company_name: 'Vlněnka', series_id: 1, series_name: 'SEIL 25',
    frequency: 'quarterly', day_of_month: 31, due_days: 14, next_run_date: DATUM, last_run_date: null, currency: 'EUR', client_email: '', send_email: false, active: true,
    items: [{ name: 'Hosting', quantity: 1, price: 100, vat_rate: 21 }] };
  const locals = { pageTitle: s.name, currentPath: '/projekty', sablona: s, castky: castkySablony(s.items), rady: [{ id: 1, name: 'SEIL 25' }], faktury: [],
    FREKVENCE, MENY, popisFrekvence, chyba: null, saved: false,
    prijemce: { email: 'jana@vlnenka.example', zdroj: 'kontakt' }, prijemceBezSablony: { email: 'jana@vlnenka.example', zdroj: 'kontakt' },
    ZDROJE_FAKTURACNIHO_EMAILU, skrytaKopie: 'invoice@seil.cz' };
  const sloupce = ['name', 'frequency', 'day_of_month', 'next_run_date', 'due_days', 'series_id', 'currency', 'client_email', 'send_email'];
  zkontrolujDetail(await vykresliStranku('projects/sablona-detail', { ...locals, rezimUprav: false }), { formular: 'formSablona', sloupce, rezim: 'zobrazeni' });
  const html = await vykresliStranku('projects/sablona-detail', { ...locals, rezimUprav: true });
  zkontrolujDetail(html, { formular: 'formSablona', sloupce, rezim: 'upravy' });
  assert.ok(html.includes('Hosting &lt;x&gt;'));
  assert.ok(html.includes('121,00 EUR'), 'součet s DPH v měně šablony');
});

// ── Migrace: napojení stávajících dat ────────────────────────────

const MIGRACE = readFileSync(new URL('../migrations/053_projekty_sablony_aplikace_interakce.sql', import.meta.url), 'utf8');
const ZRUSIT = new Error('rollback');

test('migrace 053 napojí jen jednoznačné šablony a faktury', { skip: PRESKOCIT }, async () => {
  const sql = postgres(lokalniDatabaze(), { max: 1, onnotice: () => {} });
  const r = crypto.randomBytes(4).toString('hex');
  const ico = `9${r.replace(/\D/g, '').padEnd(7, '1').slice(0, 7)}`;
  try {
    await sql.begin(async (tx) => {
      // Firma A: jeden projekt. Firma B: dva projekty. Firma C: stejné IČO dvakrát.
      await tx`INSERT INTO crm_companies (id, name, ico) VALUES (${`ma${r}`}, ${`Migr A ${r}`}, ${ico}), (${`mb${r}`}, ${`Migr B ${r}`}, ''),
                                                              (${`mc1${r}`}, ${`Migr C ${r}`}, ${`8${ico.slice(1)}`}), (${`mc2${r}`}, ${`Migr C2 ${r}`}, ${`8${ico.slice(1)}`})`;
      await tx`INSERT INTO projects (id, company_id, name) VALUES (${`pa${r}`}, ${`ma${r}`}, 'A'), (${`pb1${r}`}, ${`mb${r}`}, 'B1'), (${`pb2${r}`}, ${`mb${r}`}, 'B2')`;
      const [ta] = await tx`INSERT INTO recurring_invoices (name, client_name, client_ico, next_run_date) VALUES ('A', 'x', ${ico}, '2027-01-01') RETURNING id`;
      const [tb] = await tx`INSERT INTO recurring_invoices (name, client_name, next_run_date) VALUES ('B', ${`migr b ${r}`}, '2027-01-01') RETURNING id`;
      const [tc] = await tx`INSERT INTO recurring_invoices (name, client_name, client_ico, next_run_date) VALUES ('C', 'x', ${`8${ico.slice(1)}`}, '2027-01-01') RETURNING id`;
      await tx`INSERT INTO accounting_invoices (id, type, number, crm_company_id) VALUES (${`fa${r}`}, 'issued', ${`M${r}1`}, ${`ma${r}`}), (${`fb${r}`}, 'issued', ${`M${r}2`}, ${`mb${r}`})`;
      await tx.unsafe(MIGRACE.slice(MIGRACE.indexOf('-- ── Napojení stávajících dat')));
      const sablony = new Map((await tx`SELECT id, company_id, project_id FROM recurring_invoices WHERE id IN (${ta.id}, ${tb.id}, ${tc.id})`).map(x => [x.id, x]));
      assert.deepEqual([sablony.get(ta.id).company_id, sablony.get(ta.id).project_id], [`ma${r}`, `pa${r}`], 'IČO → firma → jediný projekt');
      assert.deepEqual([sablony.get(tb.id).company_id, sablony.get(tb.id).project_id], [`mb${r}`, null], 'název bez ohledu na velikost, dva projekty = bez projektu');
      assert.equal(sablony.get(tc.id).company_id, null, 'dvě firmy se stejným IČO = bez firmy');
      const faktury = Object.fromEntries((await tx`SELECT id, project_id FROM accounting_invoices WHERE id IN (${`fa${r}`}, ${`fb${r}`})`).map(x => [x.id, x.project_id]));
      assert.deepEqual(faktury, { [`fa${r}`]: `pa${r}`, [`fb${r}`]: null });
      throw ZRUSIT;
    });
  } catch (e) {
    if (e !== ZRUSIT) throw e;
  } finally {
    await sql.end();
  }
});

// ── Proti serveru a lokální databázi ─────────────────────────────

describe('proti serveru', { skip: PRESKOCIT }, () => {
  const r = crypto.randomBytes(4).toString('hex');
  const ids = { firma: `tpxf${r}`, kontakt: `tpxk${r}`, projekt: `tpxp${r}`, projekt2: `tpxq${r}`, item: `tpxi${r}`, cizi: `tpxc${r}` };
  let sql, http, sid, userId, radaId;
  // Projekt a podprojekt mají v adrese veřejné ID (src/verejne-adresy.js):
  // adresy, jak je vrací server, skládané z public_id z databáze.
  let projektAdr, itemAdr;
  // Je v HTML adresa se starým id? Za id nesmí pokračovat další znak id
  // (číselné id šablony může být začátkem veřejného ID z hex znaků).
  const maStarou = (html, adresa) => {
    const vzor = adresa.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${vzor}(?![A-Za-z0-9_-])`).test(html);
  };

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 2, onnotice: () => {} });
    await serverBezi();
    const [u] = await sql`
      INSERT INTO users (email, password_hash, first_name, last_name, is_admin)
      VALUES (${`projekty-${r}@example.invalid`}, 'x', 'Test', 'Projekty', TRUE) RETURNING id`;
    userId = u.id;
    const session = await prihlas(sql, userId);
    sid = session.sid;
    http = pozadavky(session.cookie);
    await sql`INSERT INTO crm_companies (id, name, ico, dic, address, zip, city, email)
              VALUES (${ids.firma}, ${`Klient ${r}`}, ${`IC${r}`}, ${`CZ${r}`}, 'Dlouhá 5', '110 00', 'Praha', ${`firma-${r}@example.invalid`}),
                     (${ids.cizi}, ${`Cizí ${r}`}, '', '', '', '', '', '')`;
    await sql`INSERT INTO crm_contacts (id, first_name, last_name, email, company_id) VALUES (${ids.kontakt}, 'Jana', ${`Test ${r}`}, ${`jana-${r}@example.invalid`}, ${ids.firma})`;
    const [p] = await sql`INSERT INTO projects (id, company_id, name, primary_contact_id) VALUES (${ids.projekt}, ${ids.firma}, ${`Projekt ${r}`}, ${ids.kontakt}) RETURNING public_id`;
    const [it] = await sql`INSERT INTO project_items (id, project_id, type, name, status, production_url, vps_container)
              VALUES (${ids.item}, ${ids.projekt}, 'web', ${`Web ${r}`}, 'Aktivní', 'https://web.example.invalid', ${`kontejner-${r}`}) RETURNING public_id`;
    projektAdr = `/projekty/${p.public_id}`;
    itemAdr = `/projekty/podprojekty/${it.public_id}`;
    const [rada] = await sql`
      INSERT INTO invoice_number_series (name, prefix, format, current_number, start_number, entity_type, active)
      VALUES (${`Test ${r}`}, ${`T${r.slice(0, 3)}`}, ${`T${r.slice(0, 3)}NNNN`}, 0, 1, 'faktura', TRUE) RETURNING id`;
    radaId = rada.id;
  });

  after(async () => {
    if (!sql) return;
    const sablony = await sql`SELECT id FROM recurring_invoices WHERE project_id IN (${ids.projekt}, ${ids.projekt2}) OR company_id IN (${ids.firma}, ${ids.cizi}) OR name LIKE ${`%${r}%`}`;
    const sids = sablony.map(s => s.id);
    await sql`DELETE FROM invoice_emails WHERE invoice_id IN (SELECT id FROM accounting_invoices WHERE crm_company_id IN (${ids.firma}, ${ids.cizi}) OR recurring_id = ANY(${sids}))`;
    await sql`DELETE FROM accounting_invoices WHERE crm_company_id IN (${ids.firma}, ${ids.cizi}) OR recurring_id = ANY(${sids}) OR number LIKE ${`%${r}%`}`;
    await sql`DELETE FROM recurring_invoices WHERE id = ANY(${sids})`;
    await sql`DELETE FROM tasks WHERE project_id IN (${ids.projekt}, ${ids.projekt2})`;
    const hc = await sql`SELECT healthcheck_id FROM project_items WHERE id = ${ids.item}`;
    await sql`DELETE FROM project_items WHERE project_id IN (${ids.projekt}, ${ids.projekt2})`;
    if (hc[0]?.healthcheck_id) await sql`DELETE FROM healthchecks WHERE id = ${hc[0].healthcheck_id}`;
    await sql`DELETE FROM crm_interactions WHERE company_id IN (${ids.firma}, ${ids.cizi})`;
    await sql`DELETE FROM projects WHERE company_id IN (${ids.firma}, ${ids.cizi})`;
    await sql`DELETE FROM crm_contacts WHERE id = ${ids.kontakt}`;
    await sql`DELETE FROM crm_companies WHERE id IN (${ids.firma}, ${ids.cizi})`;
    if (radaId) await sql`DELETE FROM invoice_number_series WHERE id = ${radaId}`;
    if (sid) await sql`DELETE FROM session WHERE sid = ${sid}`;
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;
    await sql.end();
  });

  test('každá záložka projektu a firmy odpoví 200', async () => {
    assert.match(projektAdr, /^\/projekty\/[0-9a-f]{32}$/);
    assert.match(itemAdr, /^\/projekty\/podprojekty\/[0-9a-f]{32}$/);
    for (const [tab] of ZALOZKY_PROJEKTU) {
      const res = await http.get(`${projektAdr}?tab=${tab}`);
      assert.equal(res.status, 200, `projekt ?tab=${tab}`);
      const html = await res.text();
      assert.ok(!maStarou(html, `/projekty/${ids.projekt}`), `projekt ?tab=${tab}: žádná adresa se starým id`);
      if (tab === 'podprojekty') {
        assert.ok(html.includes(`href="${itemAdr}"`), 'podprojekt vede na svůj detail');
        assert.ok(!maStarou(html, `/projekty/podprojekty/${ids.item}`), 'odkaz na podprojekt bez starého id');
      }
      // Stará adresa (e-maily, upozornění, záložky) přesměruje i se záložkou.
      const stara = await http.get(`/projekty/${ids.projekt}?tab=${tab}`);
      assert.equal(stara.status, 302, `stará adresa ?tab=${tab}`);
      assert.equal(stara.headers.get('location'), `${projektAdr}?tab=${tab}`);
    }
    for (const tab of ['projekty', 'interakce']) {
      // Firma má v adrese veřejné ID (src/verejne-adresy.js).
      const res = await http.get(await verejna(sql, `/crm/firmy/${ids.firma}?tab=${tab}`));
      assert.equal(res.status, 200, `firma ?tab=${tab}`);
      if (tab === 'projekty') {
        const html = await res.text();
        assert.ok(html.includes(`href="${projektAdr}"`), 'firma vede na svůj projekt');
        assert.ok(!maStarou(html, `/projekty/${ids.projekt}`), 'odkaz na projekt bez starého id');
      }
    }
    const podprojekt = await http.get(`/projekty/podprojekty/${ids.item}`);
    assert.equal(podprojekt.status, 302);
    assert.equal(podprojekt.headers.get('location'), itemAdr);
    assert.equal((await http.get(itemAdr)).status, 200);
    const seznam = await http.get(`/projekty?q=${encodeURIComponent(`Projekt ${r}`)}`);
    assert.equal(seznam.status, 200);
    const seznamHtml = await seznam.text();
    assert.ok(seznamHtml.includes(`href="${projektAdr}"`), 'seznam vede na detail projektu');
    assert.ok(!maStarou(seznamHtml, `/projekty/${ids.projekt}`), 'seznam bez starého id');
  });

  test('stará adresa šablon přesměruje, menu Účetnictví je nemá', async () => {
    const res = await http.get('/ucetnictvi/sablony-faktur');
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), '/projekty/sablony');
    const prehled = await http.get('/projekty/sablony');
    assert.equal(prehled.status, 200);
    assert.ok(!(await prehled.text()).includes('href="/ucetnictvi/sablony-faktur"'));
  });

  test('šablona u projektu: založení, úprava, vystavení s údaji z CRM, pozastavení', async () => {
    const dnes = new Date().toISOString().slice(0, 10);
    // Formulář na detailu projektu posílá na adresu s veřejným ID.
    let res = await http.post(`${projektAdr}/sablony/vytvorit`, {
      name: `Hosting ${r}`, series_id: String(radaId), frequency: 'monthly', day_of_month: '1', due_days: '10',
      next_run_date: '2030-01-01', currency: 'CZK', item_name: 'Hosting', item_qty: '1', item_unit: 'měs', item_price: '1000', item_vat: '21',
    });
    assert.equal(res.status, 302);
    // Přesměrování na detail šablony nese veřejné ID.
    const sablonaAdr = res.headers.get('location');
    assert.match(sablonaAdr, /^\/projekty\/sablony\/[0-9a-f]{32}$/, 'nová šablona vede na detail s veřejným ID');
    const sid2 = await idZAdresy(sql, sablonaAdr);
    assert.ok(sid2, `šablona z adresy ${sablonaAdr}`);
    let [t] = await sql`SELECT * FROM recurring_invoices WHERE id = ${sid2}`;
    assert.equal(sablonaAdr, `/projekty/sablony/${t.public_id}`);
    assert.equal(t.project_id, ids.projekt);
    assert.equal(t.company_id, ids.firma);
    assert.equal(t.client_name, `Klient ${r}`, 'záloha údajů z CRM');
    assert.deepEqual(t.items, [{ name: 'Hosting', quantity: 1, unit: 'měs', price: 1000, vat_rate: 21 }], 'položky jako pole, ne řetězec');

    // POST na starou adresu (dřív otevřená stránka) dál projde, zpět jde na veřejnou.
    res = await http.post(`/projekty/${ids.projekt}/sablony/vytvorit`, { name: 'Bez položek' });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=fakturace&error=sablona-polozky`);

    const staraSablona = await http.get(`/projekty/sablony/${sid2}`);
    assert.equal(staraSablona.status, 302, 'stará adresa šablony přesměruje');
    assert.equal(staraSablona.headers.get('location'), sablonaAdr);
    const sablonaHtml = await (await http.get(sablonaAdr)).text();
    assert.ok(sablonaHtml.includes(`action="${sablonaAdr}"`), 'formulář šablony posílá na veřejnou adresu');
    assert.ok(!maStarou(sablonaHtml, `/projekty/sablony/${sid2}`), 'detail šablony bez starého id');
    // Víc řádků položek chodí jako opakovaný klíč (URLSearchParams z objektu by pole slepil čárkou).
    res = await http.post(sablonaAdr, new URLSearchParams([
      ['name', `Hosting ${r} v2`], ['series_id', String(radaId)], ['frequency', 'quarterly'], ['day_of_month', '15'], ['due_days', '14'],
      ['next_run_date', '2030-02-15'], ['currency', 'CZK'], ['client_email', ''],
      ['item_name', 'Hosting'], ['item_qty', '1'], ['item_unit', 'měs'], ['item_price', '1000'], ['item_vat', '21'],
      ['item_name', 'Správa'], ['item_qty', '2'], ['item_unit', 'h'], ['item_price', '500'], ['item_vat', '21'],
    ]));
    assert.equal(res.headers.get('location'), `${sablonaAdr}?saved=1`);
    [t] = await sql`SELECT * FROM recurring_invoices WHERE id = ${sid2}`;
    assert.equal(t.frequency, 'quarterly');
    assert.equal(t.items.length, 2);
    assert.equal(t.send_email, false);

    // Firma mezitím změní adresu – faktura ji musí vzít z CRM, ne ze šablony.
    await sql`UPDATE crm_companies SET address = 'Nová 1' WHERE id = ${ids.firma}`;
    res = await http.post(`${sablonaAdr}/vystavit`, {});
    assert.equal(res.status, 302);
    // Přesměrování na detail faktury nese veřejné ID (src/verejne-adresy.js).
    const fid = await idZAdresy(sql, res.headers.get('location'));
    assert.ok(fid, `faktura z adresy ${res.headers.get('location')}`);
    const [f] = await sql`SELECT * FROM accounting_invoices WHERE id = ${fid}`;
    assert.equal(f.project_id, ids.projekt);
    assert.equal(f.recurring_id, sid2);
    assert.equal(f.crm_company_id, ids.firma);
    assert.equal(f.client_address, 'Nová 1, 110 00 Praha');
    assert.equal(f.client_ico, `IC${r}`);
    assert.equal(f.client_email, `jana-${r}@example.invalid`, 'bez e-mailu v šabloně kontaktní osoba projektu');
    assert.equal(f.source, 'sablona');
    assert.equal(f.series_id, radaId);
    assert.equal(Number(f.total_amount), 2420);
    assert.equal(f.number, `T${r.slice(0, 3)}0001`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM accounting_invoice_items WHERE invoice_id = ${fid}`)[0].n, 2);
    [t] = await sql`SELECT next_run_date, last_run_date FROM recurring_invoices WHERE id = ${sid2}`;
    assert.equal(t.last_run_date, null, 'vystavení mimo plán termín nemění');

    // Pozastavit a zapnout se starým termínem: posune se do budoucna.
    await sql`UPDATE recurring_invoices SET active = FALSE, next_run_date = '2020-01-15' WHERE id = ${sid2}`;
    res = await http.post(`${sablonaAdr}/prepnout`, { returnTo: `${projektAdr}?tab=fakturace` });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=fakturace`);
    [t] = await sql`SELECT active, next_run_date FROM recurring_invoices WHERE id = ${sid2}`;
    assert.equal(t.active, true);
    assert.ok(t.next_run_date.toISOString().slice(0, 10) > dnes, 'termín je v budoucnu');

    const html = await (await http.get(`${projektAdr}?tab=fakturace`)).text();
    assert.ok(html.includes(`Hosting ${r} v2`) && html.includes(`T${r.slice(0, 3)}0001`), 'šablona i faktura na záložce Fakturace');
    assert.ok(html.includes(`href="${sablonaAdr}"`) && !maStarou(html, `/projekty/sablony/${sid2}`), 'šablona vede na detail s veřejným ID');
    assert.ok(html.includes(`action="${sablonaAdr}/prepnout"`), 'pozastavení šablony na veřejnou adresu');
    assert.ok(html.includes(`name="returnTo" value="${projektAdr}?tab=fakturace"`), 'návrat na projekt s veřejným ID');
  });

  test('plánovač vystaví splatnou šablonu a posune termín v téže transakci', async () => {
    const [t] = await sql`
      INSERT INTO recurring_invoices (name, series_id, project_id, company_id, items, frequency, day_of_month, due_days, next_run_date, active, send_email)
      VALUES (${`Plán ${r}`}, ${radaId}, ${ids.projekt}, ${ids.firma}, ${sql.json([{ name: 'Paušál', quantity: 1, price: 2000, vat_rate: 21 }])},
              'monthly', 10, 14, '2026-10-10', TRUE, FALSE) RETURNING *`;
    const now = new Date('2026-11-29T10:00:00Z');
    const [v] = await spustitPlan({ sql, now, jen: [t.id] });
    assert.equal(v.dalsi, '2026-12-10');
    const [po] = await sql`SELECT next_run_date, last_run_date FROM recurring_invoices WHERE id = ${t.id}`;
    assert.equal(po.next_run_date.toISOString().slice(0, 10), '2026-12-10');
    assert.equal(po.last_run_date.toISOString().slice(0, 10), '2026-11-29');
    const [f] = await sql`SELECT * FROM accounting_invoices WHERE id = ${v.faktura}`;
    assert.equal(f.issue_date.toISOString().slice(0, 10), '2026-11-29');
    assert.equal(f.due_date.toISOString().slice(0, 10), '2026-12-13');
    assert.deepEqual(await spustitPlan({ sql, now, jen: [t.id] }), [], 'podruhé už nic');

    // Dva běhy naráz (starý a nový kontejner při nasazení): faktura vznikne jen jednou.
    const [soubeh] = await sql`
      INSERT INTO recurring_invoices (name, series_id, project_id, company_id, items, frequency, day_of_month, due_days, next_run_date, active, send_email)
      VALUES (${`Souběh ${r}`}, ${radaId}, ${ids.projekt}, ${ids.firma}, ${sql.json([{ name: 'Paušál', quantity: 1, price: 100, vat_rate: 21 }])},
              'monthly', 5, 14, '2026-11-05', TRUE, FALSE) RETURNING *`;
    const behy = await Promise.all([spustitPlan({ sql, now, jen: [soubeh.id] }), spustitPlan({ sql, now, jen: [soubeh.id] })]);
    assert.equal(behy.flat().length, 1, 'jeden běh vystavil, druhý přeskočil');
    assert.equal(behy.flat()[0].chyba, undefined);
    const [{ pocet }] = await sql`SELECT count(*)::int AS pocet FROM accounting_invoices WHERE recurring_id = ${soubeh.id}`;
    assert.equal(pocet, 1, 'jedna faktura ze šablony');

    // Šablona bez řady a bez firmy (stará z Účetnictví): údaje ze šablony.
    const [stara] = await sql`
      INSERT INTO recurring_invoices (name, client_name, client_ico, items, next_run_date)
      VALUES (${`Stará ${r}`}, ${`Starý klient ${r}`}, '999', ${sql.json([{ name: 'X', quantity: 1, price: 10, vat_rate: 21 }])}, '2026-11-01') RETURNING *`;
    const f2 = await vystavitZeSablony(sql, stara, { now });
    assert.equal(f2.client_name, `Starý klient ${r}`);
    assert.equal(f2.project_id, null);
    assert.ok(f2.number, 'číslo i bez řady');
  });

  test('fakturační e-mail: šablona → projekt → firma → kontakt → e-mail firmy', async () => {
    const [t] = await sql`
      INSERT INTO recurring_invoices (name, project_id, company_id, items, next_run_date, active)
      VALUES (${`E-mail ${r}`}, ${ids.projekt}, ${ids.firma}, ${sql.json([{ name: 'X', quantity: 1, price: 10, vat_rate: 21 }])}, '2030-01-01', FALSE)
      RETURNING *`;
    const kam = async (sablona = t) => (await odberatel(sql, sablona)).email;
    assert.equal(await kam(), `jana-${r}@example.invalid`, 'bez fakturačních adres kontaktní osoba projektu');

    // Fakturační e-mail firmy z formuláře CRM přebije kontakt; jiný formulář ho nesmaže.
    const [firma] = await sql`SELECT * FROM crm_companies WHERE id = ${ids.firma}`;
    const formFirmy = Object.fromEntries(['name', 'company_type', 'ico', 'dic', 'country', 'city', 'zip', 'address', 'email', 'phone', 'website', 'notes']
      .map(k => [k, firma[k] ?? '']));
    let res = await http.post(`/crm/firmy/${ids.firma}`, { ...formFirmy, billing_email: 'Jana <a@b.cz>' });
    assert.equal(res.headers.get('location'), await verejna(sql, `/crm/firmy/${ids.firma}?upravit=1&error=fakturacni-email`), 'adresu se jménem firma nepřijme');
    res = await http.post(`/crm/firmy/${ids.firma}`, { ...formFirmy, billing_email: `Prvni-${r}@example.invalid; druha-${r}@example.invalid` });
    assert.equal((await sql`SELECT billing_email FROM crm_companies WHERE id = ${ids.firma}`)[0].billing_email,
      `prvni-${r}@example.invalid, druha-${r}@example.invalid`, 'víc adres se uloží oddělených čárkou');
    res = await http.post(`/crm/firmy/${ids.firma}`, { ...formFirmy, billing_email: ` Ucetni-${r}@Example.invalid ` });
    assert.equal(res.status, 302);
    assert.equal((await sql`SELECT billing_email FROM crm_companies WHERE id = ${ids.firma}`)[0].billing_email, `ucetni-${r}@example.invalid`);
    assert.equal(await kam(), `ucetni-${r}@example.invalid`, 'fakturační e-mail firmy');
    await http.post(`/crm/firmy/${ids.firma}`, formFirmy);
    assert.equal((await sql`SELECT billing_email FROM crm_companies WHERE id = ${ids.firma}`)[0].billing_email, `ucetni-${r}@example.invalid`,
      'formulář bez pole billing_email adresu nemaže');

    // Projekt: neplatná adresa se neuloží, platná přebije firmu.
    const fakturace = { billing_payment_terms_days: '14', billing_currency: 'CZK', billing_hourly_rate: '', billing_notes: '' };
    res = await http.post(`${projektAdr}/fakturace`, { ...fakturace, billing_email: 'a@b.cz c@d.cz' });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=fakturace&upravit=1&error=fakturacni-email`);
    res = await http.post(`${projektAdr}/fakturace`, { ...fakturace, billing_email: `Projekt-${r}@example.invalid` });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=fakturace&saved=1`);
    assert.equal(await kam(), `projekt-${r}@example.invalid`, 'fakturační e-mail projektu');
    const html = await (await http.get(`${projektAdr}?tab=fakturace`)).text();
    assert.ok(html.includes(`projekt-${r}@example.invalid`) && html.includes(`ucetni-${r}@example.invalid`), 'formulář ukazuje adresu projektu i náhradu z firmy');
    assert.ok(html.includes(`action="${projektAdr}/fakturace"`), 'fakturační formulář posílá na veřejnou adresu');
    const detail = await (await http.get(await verejna(sql, `/projekty/sablony/${t.id}`))).text();
    assert.ok(detail.includes('fakturační e-mail projektu') && /Skrytá kopie[\s\S]{0,300}obchod@seil\.cz/.test(detail), 'detail šablony říká, kam faktura půjde a s jakou kopií');

    // E-mail přímo v šabloně má přednost před vším.
    assert.equal(await kam({ ...t, client_email: `Sablona-${r}@example.invalid` }), `sablona-${r}@example.invalid`);

    // Vrátit: prázdné pole projektu = podle firmy.
    await http.post(`${projektAdr}/fakturace`, { ...fakturace, billing_email: '' });
    assert.equal(await kam(), `ucetni-${r}@example.invalid`);
    await sql`UPDATE crm_companies SET billing_email = '' WHERE id = ${ids.firma}`;
    await sql`DELETE FROM recurring_invoices WHERE id = ${t.id}`;
  });

  test('šablona bez projektu se přiřadí z přehledu', async () => {
    const [t] = await sql`INSERT INTO recurring_invoices (name, client_name, next_run_date) VALUES (${`Sirotek ${r}`}, 'x', '2030-01-01') RETURNING id, public_id`;
    const sablonaAdr = `/projekty/sablony/${t.public_id}`;
    let prehled = await (await http.get('/projekty/sablony')).text();
    assert.ok(prehled.includes(`Sirotek ${r}`));
    assert.ok(prehled.includes(`href="${sablonaAdr}"`) && prehled.includes(`action="${sablonaAdr}/projekt"`), 'přehled vede na šablonu s veřejným ID');
    assert.ok(!maStarou(prehled, `/projekty/sablony/${t.id}`), 'přehled bez starého id šablony');
    const res = await http.post(`${sablonaAdr}/projekt`, { project_id: ids.projekt });
    assert.equal(res.headers.get('location'), '/projekty/sablony?prirazeno=1');
    const [po] = await sql`SELECT project_id, company_id FROM recurring_invoices WHERE id = ${t.id}`;
    assert.deepEqual(po, { project_id: ids.projekt, company_id: ids.firma });
    prehled = await (await http.get('/projekty/sablony')).text();
    assert.ok(prehled.includes(`href="${projektAdr}?tab=fakturace"`), 'přiřazená šablona vede na projekt s veřejným ID');
  });

  test('faktura firmy se přiřadí k projektu a zase odebere, cizí ne', async () => {
    await sql`INSERT INTO accounting_invoices (id, type, number, crm_company_id, total_amount) VALUES (${`tpxv${r}`}, 'issued', ${`V${r}`}, ${ids.firma}, 100),
                                                                                                   (${`tpxw${r}`}, 'issued', ${`W${r}`}, ${ids.cizi}, 100)`;
    assert.ok((await (await http.get(`${projektAdr}?tab=fakturace`)).text()).includes(`action="${projektAdr}/faktury/tpxv${r}/priradit"`));
    await http.post(`${projektAdr}/faktury/tpxv${r}/priradit`);
    await http.post(`${projektAdr}/faktury/tpxw${r}/priradit`);
    const stav = async () => Object.fromEntries((await sql`SELECT id, project_id FROM accounting_invoices WHERE id IN (${`tpxv${r}`}, ${`tpxw${r}`})`).map(x => [x.id, x.project_id]));
    assert.deepEqual(await stav(), { [`tpxv${r}`]: ids.projekt, [`tpxw${r}`]: null });
    await http.post(`${projektAdr}/faktury/tpxv${r}/odebrat`);
    assert.deepEqual(await stav(), { [`tpxv${r}`]: null, [`tpxw${r}`]: null });
  });

  test('ručně vystavená faktura dostane projekt, jen když ho firma má jediný', async () => {
    const vytvor = (cislo) => http.post('/ucetnictvi/vydane-faktury/vytvorit', {
      client_name: `Klient ${r}`, client_ico: `IC${r}`, number: cislo, item_name: 'Konzultace', item_qty: '1', item_unit: 'h', item_price: '100', item_vat: '21',
    });
    await vytvor(`R${r}1`);
    await sql`INSERT INTO projects (id, company_id, name) VALUES (${ids.projekt2}, ${ids.firma}, 'Druhý')`;
    await vytvor(`R${r}2`);
    const radky = Object.fromEntries((await sql`SELECT number, project_id FROM accounting_invoices WHERE number IN (${`R${r}1`}, ${`R${r}2`})`).map(x => [x.number, x.project_id]));
    assert.deepEqual(radky, { [`R${r}1`]: ids.projekt, [`R${r}2`]: null });
    await sql`DELETE FROM projects WHERE id = ${ids.projekt2}`;
  });

  test('interakce: zápis na projektu i firmě, časová osa, další krok, splnění a smazání', async () => {
    let res = await http.post(`${projektAdr}/interakce`, { kind: 'telefonat', subject: `Hovor ${r}`, body: 'Domluveno', occurred_at: '2026-11-20T09:15', contact_id: ids.kontakt, follow_up_date: '2026-12-01' });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=interakce&saved=1`);
    res = await http.post(`${projektAdr}/interakce`, { subject: '', body: ' ' });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=interakce&error=interakce-prazdna`);
    // Na firmě: k cizímu projektu se nepřiřadí.
    await sql`INSERT INTO projects (id, company_id, name) VALUES (${`tpxz${r}`}, ${ids.cizi}, 'Cizí')`;
    await http.post(`/crm/firmy/${ids.firma}/interakce`, { kind: 'schuzka', subject: `Schůzka ${r}`, project_id: `tpxz${r}` });
    await http.post(`/crm/firmy/${ids.firma}/interakce`, { kind: 'email', subject: `E-mail ${r}`, project_id: ids.projekt });

    const radky = await sql`SELECT subject, project_id, contact_id, occurred_at FROM crm_interactions WHERE company_id = ${ids.firma} ORDER BY subject`;
    assert.deepEqual(radky.map(x => [x.subject, x.project_id]), [[`E-mail ${r}`, ids.projekt], [`Hovor ${r}`, ids.projekt], [`Schůzka ${r}`, null]]);
    assert.equal(radky[1].contact_id, ids.kontakt);
    assert.equal(radky[1].occurred_at.toISOString(), '2026-11-20T08:15:00.000Z', 'čas z formuláře je pražský');

    const osa = await casovaOsa(sql, { firmaId: ids.firma, projektId: ids.projekt });
    assert.ok(osa.some(z => z.subject === `Schůzka ${r}`), 'interakce celé firmy je vidět i na projektu');
    assert.ok(osa.some(z => z.zdroj === 'interakce'));
    const krok = await dalsiKrok(sql, { firmaId: ids.firma, projektId: ids.projekt });
    assert.equal(krok.subject, `Hovor ${r}`);

    const html = await (await http.get(`${projektAdr}?tab=interakce`)).text();
    assert.ok(html.includes(`Hovor ${r}`) && html.includes(`Schůzka ${r}`));
    assert.ok(html.includes(`action="${projektAdr}/interakce/${krok.id}/splneno"`), 'splnění na veřejnou adresu projektu');
    // Cizí firma interakci nesplní ani nesmaže (stará i veřejná adresa cizího projektu).
    await http.post(`/projekty/tpxz${r}/interakce/${krok.id}/splneno`);
    await http.post(`${await verejna(sql, `/projekty/tpxz${r}`)}/interakce/${krok.id}/splneno`);
    assert.equal((await dalsiKrok(sql, { firmaId: ids.firma }))?.id, krok.id);
    await http.post(`${projektAdr}/interakce/${krok.id}/splneno`);
    assert.equal(await dalsiKrok(sql, { firmaId: ids.firma }), null);
    await http.post(`/crm/firmy/${ids.cizi}/interakce/${krok.id}/smazat`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_interactions WHERE id = ${krok.id}`)[0].n, 1);
    await http.post(`/crm/firmy/${ids.firma}/interakce/${krok.id}/smazat`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM crm_interactions WHERE id = ${krok.id}`)[0].n, 0);
  });

  test('úkol z projektu patří projektu i firmě a vrací se na projekt', async () => {
    // Formulář na záložce Práce má návrat s veřejným ID, starý návrat se přepíše.
    for (const returnTo of [`${projektAdr}?tab=prace`, `/projekty/${ids.projekt}?tab=prace`]) {
      const res = await http.post('/prace/ukoly/vytvorit', { summary: `Úkol ${r}`, project_id: ids.projekt, returnTo });
      assert.equal(res.headers.get('location'), `${projektAdr}?tab=prace`, returnTo);
    }
    const ukoly = await sql`SELECT project_id, company_id FROM tasks WHERE summary = ${`Úkol ${r}`}`;
    assert.deepEqual(ukoly.map(u => ({ ...u })), [{ project_id: ids.projekt, company_id: ids.firma }, { project_id: ids.projekt, company_id: ids.firma }]);
    const html = await (await http.get(`${projektAdr}?tab=prace`)).text();
    assert.ok(html.includes(`Úkol ${r}`));
    assert.ok(html.includes(`name="returnTo" value="${projektAdr}?tab=prace"`), 'nový úkol se vrací na veřejnou adresu');
  });

  test('podprojekt: kontejner se uloží, healthcheck z produkční URL', async () => {
    const res = await http.post(`${itemAdr}/healthcheck`, { returnTo: `${projektAdr}?tab=podprojekty` });
    assert.equal(res.headers.get('location'), `${projektAdr}?tab=podprojekty`);
    const [i] = await sql`SELECT pi.healthcheck_id, h.url FROM project_items pi JOIN healthchecks h ON h.id = pi.healthcheck_id WHERE pi.id = ${ids.item}`;
    assert.equal(i.url, 'https://web.example.invalid');
    // Stará adresa záložky Aplikace (odkazy v dřívějších upozorněních) otevře Podprojekty.
    const stara = await http.get(`/projekty/${ids.projekt}?tab=aplikace`);
    assert.equal(stara.status, 302);
    assert.equal(stara.headers.get('location'), `${projektAdr}?tab=aplikace`);
    const html = await (await http.get(`${projektAdr}?tab=aplikace`)).text();
    assert.match(html, /class="tab active" aria-current="page">Podprojekty/);
    assert.ok(html.includes(`kontejner-${r}`));
    assert.ok(html.includes('Zatím bez dat') || html.includes('Odpovídá') || html.includes('Neodpovídá'));
  });
});
