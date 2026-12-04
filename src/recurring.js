// Opakované faktury: šablony patří k projektu (záložka Fakturace na detailu
// projektu, src/routes/projects.js) a jednou denně z nich vznikají vydané
// faktury. Spouštění: tik každých 5 minut, vystavuje se až od 9:00 pražského
// času (HODINA_VYSTAVENI), ať e-maily s fakturou chodí klientům ráno.
//
// Fakturační údaje klienta se berou z firmy v CRM v okamžiku vystavení, ne ze
// šablony: změna adresy nebo DIČ v CRM se tak propíše do další faktury.
// Údaje uložené v šabloně zůstávají jen jako záloha pro šablony bez firmy.

import { getDb, generateId } from './db.js';
import { dalsiCisloRady, nahledRady } from './series-format.js';
import { jenDatum, prazskeDatum, prazskyCas, pridejDny } from './prazsky-cas.js';
import { nactiPodklady, vyberFakturacniEmail } from './fakturacni-email.js';

export const FREKVENCE = [
  ['monthly',   'Měsíčně',    1],
  ['quarterly', 'Čtvrtletně', 3],
  ['yearly',    'Ročně',      12],
];
const MESICU = Object.fromEntries(FREKVENCE.map(([k, , m]) => [k, m]));

export const popisFrekvence = (f) => FREKVENCE.find(([k]) => k === f)?.[1] ?? 'Měsíčně';
export const platnaFrekvence = (f) => (MESICU[f] ? f : 'monthly');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * Další termín po `datum` („YYYY-MM-DD“) podle frekvence, v den `denVMesici`
 * (oříznutý na konec kratšího měsíce). Čistě kalendářně v UTC – změna času
 * ani pásmo procesu termín neposunou.
 */
export function dalsiTermin(datum, frekvence, denVMesici) {
  const d = jenDatum(datum);
  if (!d) throw new Error(`Neplatné datum šablony: ${datum}`);
  const [rok, mesic] = d.split('-').map(Number);
  const cil = new Date(Date.UTC(rok, mesic - 1 + (MESICU[frekvence] ?? 1), 1));
  const posledni = new Date(Date.UTC(cil.getUTCFullYear(), cil.getUTCMonth() + 1, 0)).getUTCDate();
  cil.setUTCDate(Math.min(Math.max(1, Number(denVMesici) || 1), posledni));
  return cil.toISOString().slice(0, 10);
}

/**
 * Termín po vystavení: první, který je až po dnešku. Šablona pozastavená na
 * půl roku tak po zapnutí nevyrobí šest faktur za sebou, jednu den co den.
 */
export function terminPoVystaveni(datum, frekvence, denVMesici, dnes) {
  let dalsi = dalsiTermin(datum, frekvence, denVMesici);
  for (let i = 0; dalsi <= dnes && i < 1000; i++) dalsi = dalsiTermin(dalsi, frekvence, denVMesici);
  return dalsi;
}

/** Položky šablony s dopočtenými částkami. Uložené částky se nepoužívají – počítá se znovu. */
export function polozkySablony(items) {
  return (Array.isArray(items) ? items : [])
    .filter(it => String(it?.name ?? '').trim())
    .map(it => {
      const quantity = Number(it.quantity ?? 1) || 0;
      const price = Number(it.price ?? it.price_per_unit ?? 0) || 0;
      const vatRate = Number(it.vat_rate ?? 21);
      const amount = round2(quantity * price);
      const vatAmount = round2(amount * vatRate / 100);
      return { name: String(it.name).trim(), quantity, unit: it.unit || 'ks', price, vatRate, amount, vatAmount, total: round2(amount + vatAmount) };
    });
}

/** Součty šablony: základ, DPH, celkem. */
export function castkySablony(items) {
  const polozky = polozkySablony(items);
  const amount = round2(polozky.reduce((s, it) => s + it.amount, 0));
  const vatAmount = round2(polozky.reduce((s, it) => s + it.vatAmount, 0));
  return { amount, vatAmount, total: round2(amount + vatAmount) };
}

/** Základ šablony přepočtený na měsíc (čtvrtletní / 3, roční / 12) – pravidelný měsíční příjem. */
export function mesicniZaklad(sablona) {
  return round2(castkySablony(sablona.items).amount / (MESICU[sablona.frequency] ?? 1));
}

/** Adresa firmy z CRM na jeden řádek, jak ji tisknou faktury. */
export function adresaFirmy(firma) {
  const mesto = [firma.zip, firma.city].map(s => String(s ?? '').trim()).filter(Boolean).join(' ');
  return [String(firma.address ?? '').trim(), mesto].filter(Boolean).join(', ');
}

/**
 * Odběratel faktury ze šablony: firma z CRM, jinak text uložený v šabloně.
 * E-mail vybírá vyberFakturacniEmail() (src/fakturacni-email.js): šablona →
 * fakturační e-mail projektu → firmy → kontaktní osoba → e-mail firmy.
 */
export async function odberatel(sql, sablona) {
  const zalozni = {
    name: sablona.client_name, ico: sablona.client_ico, dic: sablona.client_dic,
    address: sablona.client_address, email: sablona.client_email,
  };
  if (!sablona.company_id) return zalozni;
  const [firma] = await sql`SELECT * FROM crm_companies WHERE id = ${sablona.company_id}`;
  if (!firma) return zalozni;
  const { projekt, kontakt } = sablona.project_id
    ? await nactiPodklady(sql, { projektId: sablona.project_id, firmaId: firma.id })
    : { projekt: null, kontakt: null };
  return {
    name: firma.name, ico: firma.ico, dic: firma.dic, address: adresaFirmy(firma),
    email: vyberFakturacniEmail({ sablona, projekt, firma, kontakt }).email,
  };
}

/** Řada šablony; bez ní první aktivní řada faktur SEIL (bez e-shopu). */
async function radaSablony(sql, sablona) {
  if (sablona.series_id) {
    const [r] = await sql`SELECT id, shop_id FROM invoice_number_series WHERE id = ${sablona.series_id}`;
    if (r) return r;
  }
  const [r] = await sql`
    SELECT id, shop_id FROM invoice_number_series
     WHERE shop_id IS NULL AND entity_type = 'faktura' AND active = TRUE
     ORDER BY id LIMIT 1`;
  return r ?? null;
}

/** Co faktura ze šablony ponese – společné pro vystavení a náhled. */
async function podkladyFaktury(sql, sablona, now) {
  const polozky = polozkySablony(sablona.items);
  if (!polozky.length) throw new Error('Šablona nemá žádnou položku');
  const { amount, vatAmount, total } = castkySablony(sablona.items);
  const issueDate = prazskeDatum(now);
  const dueDate = pridejDny(issueDate, Math.max(0, Number(sablona.due_days) || 0));
  const klient = await odberatel(sql, sablona);
  const rada = await radaSablony(sql, sablona);
  return { polozky, amount, vatAmount, total, issueDate, dueDate, klient, rada };
}

/**
 * Náhled faktury, kterou by šablona vystavila v den `now`: řádek faktury
 * a položky ve tvaru tabulek, číslo jen nahlédnuté (nahledRady), nic se
 * nezapisuje a z řady se nic nespotřebuje. Pro scripts/nahled-faktury-emailem.js.
 */
export async function nahledZeSablony(sql, sablona, { now = new Date() } = {}) {
  const { polozky, amount, vatAmount, total, issueDate, dueDate, klient, rada } = await podkladyFaktury(sql, sablona, now);
  const [radaCela] = rada ? await sql`SELECT * FROM invoice_number_series WHERE id = ${rada.id}` : [];
  const datum = (d) => new Date(`${d}T00:00:00Z`);
  const invoice = {
    id: `nahled-${sablona.id}`, type: 'issued', series_id: rada?.id ?? null, shop_id: rada?.shop_id ?? null,
    number: radaCela ? nahledRady(radaCela, now).cislo : `FV-${issueDate.slice(0, 4)}-nahled`, status: 'Nezaplacena',
    client_name: klient.name || '', client_ico: klient.ico || '', client_dic: klient.dic || '', client_address: klient.address || '',
    client_email: String(klient.email || '').trim().toLowerCase(),
    crm_company_id: sablona.company_id ?? null, project_id: sablona.project_id ?? null, recurring_id: sablona.id, order_id: null,
    amount, vat_amount: vatAmount, total_amount: total, currency: sablona.currency || 'CZK',
    issue_date: datum(issueDate), due_date: datum(dueDate), taxable_date: null, paid_date: null, source: 'sablona', notes: null,
  };
  const items = polozky.map((it, i) => ({
    id: i + 1, invoice_id: invoice.id, name: it.name, quantity: it.quantity, unit: it.unit, price_per_unit: it.price,
    vat_rate: it.vatRate, amount: it.amount, vat_amount: it.vatAmount, total: it.total,
  }));
  return { invoice, items };
}

/**
 * Vystaví vydanou fakturu ze šablony a vrátí ji. Číslo, hlavička i položky
 * vznikají v jedné transakci – nepovedené vystavení číslo z řady nespotřebuje.
 * Termíny šablony neposouvá; plánovač (spustitPlan) je posune přes
 * `vTransakci(tx)` v téže transakci, ať po pádu nevznikne faktura dvakrát.
 */
export async function vystavitZeSablony(sql, sablona, { now = new Date(), userId = null, vTransakci = null } = {}) {
  const { polozky, amount, vatAmount, total, issueDate, dueDate, klient, rada } = await podkladyFaktury(sql, sablona, now);
  const id = generateId();

  await sql.begin(async tx => {
    const number = rada ? await dalsiCisloRady(tx, rada.id, now) : `FV-${issueDate.slice(0, 4)}-${Date.now()}`;
    await tx`
      INSERT INTO accounting_invoices
        (id, type, series_id, shop_id, number, status,
         client_name, client_ico, client_dic, client_address, client_email,
         crm_company_id, project_id, recurring_id,
         amount, vat_amount, total_amount, currency, issue_date, due_date, source, created_by)
      VALUES (
        ${id}, 'issued', ${rada?.id ?? null}, ${rada?.shop_id ?? null}, ${number}, 'Nezaplacena',
        ${klient.name || ''}, ${klient.ico || ''}, ${klient.dic || ''}, ${klient.address || ''},
        ${String(klient.email || '').trim().toLowerCase()},
        ${sablona.company_id ?? null}, ${sablona.project_id ?? null}, ${sablona.id},
        ${amount}, ${vatAmount}, ${total}, ${sablona.currency || 'CZK'}, ${issueDate}, ${dueDate},
        'sablona', ${userId ?? sablona.created_by ?? null}
      )
    `;
    for (const it of polozky) {
      await tx`
        INSERT INTO accounting_invoice_items
          (invoice_id, name, quantity, unit, price_per_unit, vat_rate, amount, vat_amount, total)
        VALUES (${id}, ${it.name}, ${it.quantity}, ${it.unit}, ${it.price}, ${it.vatRate}, ${it.amount}, ${it.vatAmount}, ${it.total})
      `;
    }
    if (vTransakci) await vTransakci(tx);
  });

  const [faktura] = await sql`SELECT * FROM accounting_invoices WHERE id = ${id}`;
  return faktura;
}

/**
 * Pošle fakturu ze šablony e-mailem, když to šablona chce a odběratel má
 * e-mail. Stejná cesta jako tlačítko na detailu faktury, včetně záznamu
 * v invoice_emails.
 */
export async function odeslatZeSablony(sql, sablona, faktura, { log, userId = null } = {}) {
  if (!sablona.send_email || !faktura.client_email) return { ok: false, preskoceno: true };
  const { odeslatFakturu } = await import('./routes/invoices.js');
  return odeslatFakturu(sql, faktura, faktura.client_email, { userId, log });
}

/**
 * Projde šablony, kterým nastal termín, vystaví faktury a posune termíny.
 * `jen` omezí běh na vybrané šablony (testy nad sdílenou databází).
 */
export async function spustitPlan({ sql = getDb(), now = new Date(), log, jen = null } = {}) {
  const dnes = prazskeDatum(now);
  const sablony = await sql`
    SELECT * FROM recurring_invoices
     WHERE active = TRUE AND next_run_date <= ${dnes}
       ${jen ? sql`AND id = ANY(${jen})` : sql``}
     ORDER BY id
  `;
  if (!sablony.length) return [];
  log?.info(`[recurring] Spouštím ${sablony.length} šablon(y)`);

  const vysledky = [];
  for (const sablona of sablony) {
    try {
      const dalsi = terminPoVystaveni(sablona.next_run_date, sablona.frequency, sablona.day_of_month, dnes);
      const faktura = await vystavitZeSablony(sql, sablona, {
        now,
        vTransakci: async tx => {
          // Jen když termín je pořád ten načtený: souběžný běh (při nasazení chvíli
          // běží starý i nový kontejner) by jinak vystavil tutéž fakturu podruhé.
          const posun = await tx`
            UPDATE recurring_invoices SET last_run_date = ${dnes}, next_run_date = ${dalsi}
             WHERE id = ${sablona.id} AND next_run_date = ${jenDatum(sablona.next_run_date)}`;
          if (posun.count !== 1) throw new JizVystaveno();
        },
      });
      const email = await odeslatZeSablony(sql, sablona, faktura, { log });
      if (email.ok === false && !email.preskoceno) log?.warn(`[recurring] Šablona ${sablona.id}: e-mail neodešel (${email.error})`);
      log?.info(`[recurring] Šablona ${sablona.id} → faktura ${faktura.number}, příští ${dalsi}`);
      vysledky.push({ sablona: sablona.id, faktura: faktura.id, dalsi });
    } catch (err) {
      if (err instanceof JizVystaveno) {
        // Transakce se vrátila i s číslem z řady, faktura vznikla v druhém běhu.
        log?.info(`[recurring] Šablona ${sablona.id}: mezitím vystavil jiný běh, přeskakuji`);
        continue;
      }
      log?.error({ err }, `[recurring] Šablona ${sablona.id} selhala`);
      vysledky.push({ sablona: sablona.id, chyba: err.message });
    }
  }
  return vysledky;
}

class JizVystaveno extends Error {}

/**
 * Od kolika hodin (pražský čas) se ze šablon vystavuje a posílá – rozhodnutí
 * majitele 4. 12. 2026: e-maily s měsíční fakturou odcházejí v 9 ráno.
 */
export const HODINA_VYSTAVENI = 9;

/**
 * Smí plánovač teď vystavovat? Od 9:00 do půlnoci pražského času. Restart
 * v noci tak nic nepošle; když server v devět neběžel, dožene to po startu.
 */
export function jeCasVystavovat(now = new Date()) {
  return prazskyCas(now).hodina >= HODINA_VYSTAVENI;
}

let bezi = false;

/** Jeden tik plánovače: mimo čas nic, a nikdy dva běhy v jednom procesu naráz. */
export async function tikPlanu({ log, now = new Date(), ...volby } = {}) {
  if (bezi || !jeCasVystavovat(now)) return [];
  bezi = true;
  try {
    return await spustitPlan({ ...volby, now, log });
  } finally {
    bezi = false;
  }
}

/**
 * Plánovač: tik každých 5 minut, jako expedice (src/expedice.js). Šablona se
 * po vystavení posune na další termín, takže další tiky téhož dne nic nenajdou.
 * `log` je logger Fastify (pino), ať chyby skončí v docker logs se zbytkem.
 */
export function startRecurringScheduler(log) {
  const tik = () => tikPlanu({ log }).catch(err => log?.error({ err }, '[recurring] Chyba plánovače'));
  setTimeout(tik, 30_000);
  setInterval(tik, 5 * 60_000);
}
