// Doklady ze schránky invoice@seil.cz: příloha e-mailu → vytěžení Claudem →
// přijatá faktura v One SEIL → (src/gdrive-nahravani.js) soubor na Google Disku.
//
// Sem patří faktury, které dodavatelé posílají e-mailem, včetně Mety a Skliku, když
// mají fakturační e-mail nastavený na invoice@. Google Ads u automatických plateb
// fakturu e-mailem neposílá, ta zůstává ruční (stáhnout a nahrát do One SEIL).
//
// Schránka se jen čte: složka INBOX v režimu jen pro čtení, přílohy přes BODY.PEEK,
// takže One SEIL nic nepřesouvá, nemaže ani neoznačuje jako přečtené.
//
// První kontrola jen zapíše, kde schránka je (UIDVALIDITY a poslední UID), a nic
// nenačte: starší faktury v One SEIL už jsou. Pak se zpracuje každý nový e-mail.
//
// Co se založí: faktura (daňový doklad) a doklad o platbě s údaji o DPH (potvrzení
// platby kartou od Mety). Zálohová faktura, dobropis a ostatní PDF (smlouvy, ceníky)
// se jen zapíšou se stavem neni_doklad. Doklad, který v One SEIL už je (přišel
// z Disku nebo ho někdo zadal), nic nového nezaloží: řádek na něj odkáže a doplní mu
// přílohu, když chybí. Nezaloží nic ani kopie Dokladu o odměně pletařky, ten je
// v účtenkách. Faktura pletařky s jiným číslem je nový doklad, i když je ze stejného
// dne a na stejnou částku (jinaFakturaPletarkySql()).
//
// Nastavení: INVOICE_IMAP_PASSWORD (bez něj se schránka nekontroluje), volitelně
// INVOICE_IMAP_USER (invoice@seil.cz), INVOICE_IMAP_HOST (wes1-imap.wedos.net),
// INVOICE_IMAP_PORT (993).

import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { ImapFlow } from 'imapflow';
import { getDb, generateId } from './db.js';
import { saveAttachment, deleteAttachment, attachmentMissing, isSupportedMime } from './attachments.js';
import { sendPushToAll } from './push.js';
import { jenDatum } from './prazsky-cas.js';
import { nahratBrzy } from './gdrive-nahravani.js';
import { cilPrijateFaktury } from './cil-prijate-faktury.js';
import { doplnDodavateleTise } from './dodavatel-faktury.js';
import { jeDokladOOdmene, vazbaFaktury } from './doklad-odmeny.js';
import { jinaFakturaPletarkySql } from './prijata-faktura.js';

/** Po tolika neúspěšných pokusech se příloha nechá být, dál jen tlačítkem na stránce. */
export const MAX_POKUSU = 5;
const PAUZA_MEZI_POKUSY_MS = 60 * 60_000;
/** Příloh vytěžených za jednu kontrolu, zbytek příště. */
const ZA_KONTROLU = 10;
/** Větší příloha není faktura a Claude by ji stejně nevzal. */
const MAX_VELIKOST = 20 * 1024 * 1024;

export function nastaveni() {
  return {
    host: String(process.env.INVOICE_IMAP_HOST || 'wes1-imap.wedos.net').trim(),
    port: Number(process.env.INVOICE_IMAP_PORT || 993),
    user: String(process.env.INVOICE_IMAP_USER || 'invoice@seil.cz').trim(),
    pass: String(process.env.INVOICE_IMAP_PASSWORD || ''),
  };
}

export function isConfigured() {
  return Boolean(nastaveni().pass);
}

// ── Vytěžení ──────────────────────────────────────────────────

const PROMPT = (odberatel) => `Toto je příloha e-mailu, který přišel do schránky pro přijaté faktury firmy ${odberatel}. Urči, o jaký doklad jde, a vytěž z něj údaje.

druh:
- "faktura": faktura, která je daňovým dokladem (i měsíční faktura za reklamu nebo služby)
- "doklad_o_platbe": potvrzení o zaplacení (například platba kartou za reklamu), které uvádí dodavatele, částku a datum a slouží jako daňový doklad
- "zalohova_faktura": zálohová faktura nebo výzva k platbě, která není daňovým dokladem
- "dobropis": opravný daňový doklad nebo dobropis
- "jine": cokoli jiného (smlouva, ceník, objednávka, upomínka bez dokladu, reklamní leták)

popis: jednou krátkou větou česky, co je to za dokument.

Údaje dodavatele, ne odběratele: ${odberatel} je odběratel. Částky jako čísla s desetinnou tečkou: amount je základ bez DPH, vat_amount DPH, total_amount celkem k úhradě. U dokladu bez DPH (reverse charge, neplátce) je vat_amount 0 a total_amount stejný jako amount. currency je třípísmenný kód měny (CZK, EUR, USD). Data ve tvaru RRRR-MM-DD: issue_date datum vystavení, taxable_date datum uskutečnění zdanitelného plnění (DUZP), due_date splatnost. notes je předmět plnění nebo zúčtovací období. Co v dokladu není, vrať jako null.`;

const textNeboNull = { anyOf: [{ type: 'string' }, { type: 'null' }] };
const cisloNeboNull = { anyOf: [{ type: 'number' }, { type: 'null' }] };

const SCHEMA = {
  type: 'object',
  properties: {
    druh: { type: 'string', enum: ['faktura', 'doklad_o_platbe', 'zalohova_faktura', 'dobropis', 'jine'] },
    popis: { type: 'string' },
    number: textNeboNull,
    supplier: textNeboNull,
    supplier_ico: textNeboNull,
    supplier_dic: textNeboNull,
    amount: cisloNeboNull,
    vat_amount: cisloNeboNull,
    total_amount: cisloNeboNull,
    currency: textNeboNull,
    issue_date: textNeboNull,
    taxable_date: textNeboNull,
    due_date: textNeboNull,
    notes: textNeboNull,
  },
  required: ['druh', 'popis', 'number', 'supplier', 'supplier_ico', 'supplier_dic', 'amount', 'vat_amount',
    'total_amount', 'currency', 'issue_date', 'taxable_date', 'due_date', 'notes'],
  additionalProperties: false,
};

/**
 * Příloha → údaje dokladu podle SCHEMA. `odberatel` je název a IČO firmy z Nastavení
 * firmy, ať Claude nevezme její údaje za dodavatele. Chyba API se vyhodí, příloha se
 * zkusí znovu.
 */
export async function vytezDoklad(buf, mime, { odberatel = 'odběratele' } = {}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey.length < 20 || apiKey.includes('XXX')) {
    throw new Error('ANTHROPIC_API_KEY není nastavena na serveru. Nastavte ji v prostředí (Coolify env vars).');
  }
  const data = buf.toString('base64');
  const blok = mime.startsWith('image/')
    ? { type: 'image', source: { type: 'base64', media_type: mime, data } }
    : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };

  const odpoved = await new Anthropic({ apiKey }).beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    // Při odmítnutí doklad zkusí jiný model místo prázdné odpovědi.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: [blok, { type: 'text', text: PROMPT(odberatel) }] }],
  });

  if (odpoved.stop_reason === 'refusal') throw new Error('Claude odmítl doklad zpracovat.');
  if (odpoved.stop_reason === 'max_tokens') throw new Error('Vytěžení dokladu se nevešlo do odpovědi.');
  const text = odpoved.content.find(b => b.type === 'text')?.text ?? '';
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Claude vrátil nečitelnou odpověď.');
  }
}

// ── Přílohy zprávy ────────────────────────────────────────────

/**
 * Přílohy z BODYSTRUCTURE, které můžou být doklad: PDF (i jako octet-stream
 * s příponou .pdf) a obrázek přiložený jako příloha. Obrázky vložené do textu
 * (loga v patičce) se vynechávají.
 */
export function prilohyZpravy(struktura) {
  const out = [];
  const projdi = (uzel, koren) => {
    if (!uzel) return;
    if (uzel.childNodes?.length) {
      for (const dite of uzel.childNodes) projdi(dite, false);
      return;
    }
    const typ = String(uzel.type || '').toLowerCase();
    const nazev = String(uzel.dispositionParameters?.filename || uzel.parameters?.name || '').trim();
    const pdf = typ === 'application/pdf'
      || (/\.pdf$/i.test(nazev) && /^application\/(octet-stream|x-pdf|download|force-download)$/.test(typ));
    const obrazek = typ.startsWith('image/') && String(uzel.disposition || '').toLowerCase() === 'attachment';
    if (!pdf && !obrazek) return;
    out.push({
      cast: uzel.part || (koren ? '1' : ''),
      nazev: nazev || (pdf ? 'priloha.pdf' : 'priloha'),
      mime: pdf ? 'application/pdf' : typ,
      velikost: Number(uzel.size) || null,
    });
  };
  projdi(struktura, true);
  return out.filter(p => p.cast);
}

const adresa = (a) => (a ? [a.name, a.address ? `<${a.address}>` : ''].filter(Boolean).join(' ') : '');

// ── Založení faktury ──────────────────────────────────────────

const cislo = (hodnota) => {
  const n = typeof hodnota === 'number' ? hodnota : parseFloat(hodnota);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

const NENI_DOKLAD = {
  zalohova_faktura: 'Zálohová faktura není daňový doklad. Fakturu založte až z daňového dokladu.',
  dobropis: 'Opravný daňový doklad (dobropis) zadejte ručně.',
  jine: 'Nevypadá jako faktura ani doklad o platbě.',
};

/** Faktura v One SEIL, která je tímtéž dokladem (z Disku, ručně, z POHODY). */
async function najdiVSystemu(sql, { cisloDokladu, ico, dodavatel, datum, celkem }) {
  const klic = String(cisloDokladu || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const icoNeboNull = ico || null;
  return sql`
    SELECT id, attachment_path FROM accounting_invoices
    WHERE type = 'received' AND (
      (ico_klic(supplier_ico) = ico_klic(${icoNeboNull}) AND (
        (${klic} <> '' AND (
          regexp_replace(upper(number), '[^0-9A-Z]', '', 'g') = ${klic}
          OR regexp_replace(upper(coalesce(supplier_number, '')), '[^0-9A-Z]', '', 'g') = ${klic}))
        OR (issue_date = ${datum}::date AND total_amount = ${celkem}::numeric
          AND NOT ${jinaFakturaPletarkySql(sql, cisloDokladu)})
      ))
      OR (${klic} <> '' AND regexp_replace(upper(number), '[^0-9A-Z]', '', 'g') = ${klic}
        AND issue_date = ${datum}::date AND total_amount = ${celkem}::numeric)
      OR (${klic} <> '' AND regexp_replace(upper(number), '[^0-9A-Z]', '', 'g') = ${klic}
        AND (ico_klic(supplier_ico) IS NULL OR ico_klic(${icoNeboNull}) IS NULL)
        AND lower(btrim(supplier)) = lower(btrim(${dodavatel})))
    )
    ORDER BY created_at
    LIMIT 2
  `;
}

async function zapisStav(sql, id, stav, { duvod = '', invoiceId = null, sha256 = null } = {}) {
  await sql`
    UPDATE email_doklady SET stav = ${stav}, duvod = ${duvod}, invoice_id = ${invoiceId},
      sha256 = COALESCE(${sha256}, sha256), posledni_pokus = NOW(), updated_at = NOW()
    WHERE id = ${id}
  `;
}

/**
 * Zpracuje jednu stáhnutou přílohu (řádek email_doklady). Vrací nový stav:
 * 'naimportovano', 'v_systemu', 'duplicitni' nebo 'neni_doklad'. Selhání vyhodí,
 * stav chyba a pokusy zapíše volající.
 */
export async function zpracujPrilohu(sql, log, radek, buf, { extract = vytezDoklad, odberatel, dodavatel = doplnDodavateleTise } = {}) {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const [driv] = await sql`
    SELECT invoice_id FROM email_doklady
    WHERE sha256 = ${sha256} AND id <> ${radek.id} AND stav IN ('naimportovano', 'v_systemu', 'duplicitni')
    ORDER BY id LIMIT 1
  `;
  if (driv) {
    await zapisStav(sql, radek.id, 'duplicitni', { duvod: 'Stejný soubor přišel už dřív.', invoiceId: driv.invoice_id, sha256 });
    return 'duplicitni';
  }

  const mime = isSupportedMime(radek.mime) ? radek.mime : 'application/pdf';
  const d = await extract(buf, mime, { odberatel, log });

  if (!['faktura', 'doklad_o_platbe'].includes(d?.druh)) {
    const popis = String(d?.popis || '').trim().slice(0, 200);
    const duvod = (NENI_DOKLAD[d?.druh] || NENI_DOKLAD.jine) + (popis ? ` (${popis})` : '');
    await zapisStav(sql, radek.id, 'neni_doklad', { duvod, sha256 });
    return 'neni_doklad';
  }

  const supplier = String(d.supplier || '').trim().slice(0, 200);
  const amount = cislo(d.amount);
  const vatAmount = cislo(d.vat_amount);
  const totalAmount = d.total_amount != null ? cislo(d.total_amount) : cislo(amount + vatAmount);
  if (!supplier || !totalAmount) throw new Error('Z dokladu se nepodařilo vytěžit dodavatele a částku.');

  // Jiný tvar by postgres.js přes JS Date tiše posunul.
  const datum = jenDatum(d.issue_date);
  if (!datum) throw new Error(`Z dokladu se nepodařilo vytěžit datum vystavení (${String(d.issue_date ?? 'chybí').slice(0, 30)}).`);
  const duzp = jenDatum(d.taxable_date);
  const ico = String(d.supplier_ico || '').replace(/\s+/g, '').slice(0, 20);
  const cisloDokladu = String(d.number || '').trim().slice(0, 60);
  const mena = /^[A-Z]{3}$/.test(String(d.currency || '').toUpperCase()) ? String(d.currency).toUpperCase() : 'CZK';

  const pripojit = async (stejne) => {
    const [stejna] = stejne;
    // Příloha se doplní, jen když faktura žádnou nemá nebo její soubor chybí. Vyúčtování k odměně
    // pletařky ne: vystavil ho One SEIL a jeho PDF má i ona.
    if ((!stejna.attachment_path || attachmentMissing(stejna.attachment_path)) && await vazbaFaktury(sql, stejna.id) !== 'nas') {
      const saved = await saveAttachment(buf, mime, 'inv_recv_mail', { log });
      const [puvodni] = await sql`
        UPDATE accounting_invoices SET attachment_path = ${saved.filename}, attachment_mime = ${saved.mime},
          attachment_size = ${saved.size}, modified_at = NOW()
        WHERE id = ${stejna.id} AND (attachment_path IS NULL OR attachment_path = ${stejna.attachment_path ?? null})
        RETURNING id
      `;
      if (!puvodni) await deleteAttachment(saved.filename);
    }
    const duvod = stejne.length > 1 ? 'Podobných faktur je v One SEIL víc, odkaz vede na první z nich.' : '';
    await zapisStav(sql, radek.id, 'v_systemu', { duvod, invoiceId: stejna.id, sha256 });
    return 'v_systemu';
  };

  const stejne = await najdiVSystemu(sql, { cisloDokladu, ico, dodavatel: supplier, datum, celkem: totalAmount });
  if (stejne.length) return pripojit(stejne);
  if (await jeDokladOOdmene(sql, cisloDokladu)) {
    await zapisStav(sql, radek.id, 'v_systemu', { duvod: `Doklad ${cisloDokladu} je v účtenkách u odměny pletařky.`, sha256 });
    return 'v_systemu';
  }

  const saved = await saveAttachment(buf, mime, 'inv_recv_mail', { log });
  const id = generateId();
  const dic = String(d.supplier_dic || '').replace(/\s+/g, '').slice(0, 20);
  // Cíl podle dodavatele (src/cil-prijate-faktury.js), jinak SEIL.
  const eshop = await cilPrijateFaktury(sql, { ico, dic, dodavatel: supplier, text: d.notes });
  try {
    await sql`
      INSERT INTO accounting_invoices
        (id, type, shop_id, number, supplier, supplier_ico, supplier_dic, amount, vat_amount, total_amount,
         currency, status, issue_date, taxable_date, due_date, notes,
         attachment_path, attachment_mime, attachment_size, source)
      VALUES (
        ${id}, 'received', ${eshop}, ${cisloDokladu || String(radek.nazev || '').slice(0, 60)}, ${supplier},
        ${ico || null}, ${dic},
        ${amount}, ${vatAmount}, ${totalAmount}, ${mena}, 'Nezaplacena',
        ${datum}, ${duzp}, ${jenDatum(d.due_date)},
        ${String(d.notes || '').trim().slice(0, 500) || `E-mail: ${radek.predmet}`.slice(0, 500)},
        ${saved.filename}, ${saved.mime}, ${saved.size}, 'email'
      )
    `;
  } catch (err) {
    await deleteAttachment(saved.filename);
    // Stejné číslo od stejného dodavatele (index migrace 045): doklad v systému je.
    if (err.code === '23505') {
      const shoda = await sql`
        SELECT id, attachment_path FROM accounting_invoices
        WHERE type = 'received' AND number = ${cisloDokladu} AND ico_klic(supplier_ico) IS NOT DISTINCT FROM ico_klic(${ico || null})
        LIMIT 1
      `;
      if (shoda.length) return pripojit(shoda);
    }
    throw err;
  }
  await zapisStav(sql, radek.id, 'naimportovano', { invoiceId: id, sha256 });
  // Údaje dodavatele z ARES a firma v CRM (src/dodavatel-faktury.js), selhání nevadí.
  await dodavatel(sql, id, { log });
  return 'naimportovano';
}

// ── Kontrola schránky ─────────────────────────────────────────

function vytvorKlienta() {
  const { host, port, user, pass } = nastaveni();
  return new ImapFlow({ host, port, secure: port === 993, auth: { user, pass }, logger: false, disableAutoIdle: true });
}

async function doBufferu(stream, maxBytes) {
  const casti = [];
  let velikost = 0;
  for await (const kus of stream) {
    velikost += kus.length;
    if (velikost > maxBytes) throw Object.assign(new Error('Příloha je větší než 20 MB.'), { trvala: true });
    casti.push(kus);
  }
  return Buffer.concat(casti);
}

/** Zapíše nové zprávy jako řádky email_doklady. Vrací nejvyšší viděné UID. */
async function zapisZpravy(sql, klient, { uidvalidity, od, nejvyssi }) {
  for await (const zprava of klient.fetch(`${od}:*`, { uid: true, envelope: true, bodyStructure: true, internalDate: true }, { uid: true })) {
    // „N:*“ vrátí vždy aspoň poslední zprávu, i když má menší UID.
    if (zprava.uid < od) continue;
    nejvyssi = Math.max(nejvyssi, zprava.uid);
    const obalka = zprava.envelope || {};
    const spolecne = {
      uidvalidity, uid: zprava.uid,
      message_id: String(obalka.messageId || '').slice(0, 300),
      odesilatel: adresa(obalka.from?.[0]).slice(0, 300),
      predmet: String(obalka.subject || '').slice(0, 300),
      prijato: zprava.internalDate ? new Date(zprava.internalDate) : null,
    };
    const prilohy = prilohyZpravy(zprava.bodyStructure);
    const radky = prilohy.length
      ? prilohy.map(p => ({
        ...spolecne, cast_zpravy: p.cast, nazev: p.nazev.slice(0, 300), mime: p.mime, velikost: p.velikost,
        stav: p.velikost && p.velikost > MAX_VELIKOST * 1.4 ? 'neni_doklad' : 'cekajici',
        duvod: p.velikost && p.velikost > MAX_VELIKOST * 1.4 ? 'Příloha je větší než 20 MB.' : '',
      }))
      : [{ ...spolecne, cast_zpravy: '', nazev: '', mime: '', velikost: null, stav: 'bez_prilohy', duvod: 'E-mail nemá PDF ani přiložený obrázek.' }];
    for (const r of radky) {
      await sql`
        INSERT INTO email_doklady ${sql(r, 'uidvalidity', 'uid', 'cast_zpravy', 'message_id', 'odesilatel', 'predmet', 'prijato', 'nazev', 'mime', 'velikost', 'stav', 'duvod')}
        ON CONFLICT (uidvalidity, uid, cast_zpravy) DO NOTHING
      `;
    }
  }
  return nejvyssi;
}

let bezi = false;

/**
 * Jedna kontrola schránky. Vrací počty pro test a log, null když neběžela (bez
 * hesla, předchozí kontrola ještě běží). `imap` vytváří klienta (v testu náhrada).
 */
export async function tikSchranky(log, {
  sql = getDb(), now = new Date(), extract = vytezDoklad, notify = sendPushToAll, imap = vytvorKlienta,
} = {}) {
  if (bezi || !isConfigured()) return null;
  bezi = true;
  let klient;
  try {
    const [firma] = await sql`SELECT id, name, ico, schranka_uidvalidity, schranka_posledni_uid FROM company_settings LIMIT 1`;
    if (!firma) return null;
    const odberatel = [String(firma.name || '').trim(), firma.ico ? `(IČO ${String(firma.ico).trim()})` : ''].filter(Boolean).join(' ') || 'odběratele';

    let vysledek = { vychozi: false, novych: 0, naimportovano: 0, vSystemu: 0, chyby: 0 };
    try {
      klient = imap();
      await klient.connect();
      const zamek = await klient.getMailboxLock('INBOX', { readOnly: true });
      try {
        const uidvalidity = Number(klient.mailbox.uidValidity);
        const uidNext = Number(klient.mailbox.uidNext);

        if (firma.schranka_uidvalidity == null || Number(firma.schranka_uidvalidity) !== uidvalidity) {
          if (firma.schranka_uidvalidity != null) log?.warn?.({ uidvalidity }, 'Schránka invoice@: změnila se UIDVALIDITY, kontrola začíná znovu od teď');
          await sql`
            UPDATE company_settings SET schranka_uidvalidity = ${uidvalidity}, schranka_posledni_uid = ${Math.max(0, uidNext - 1)},
              schranka_posledni_kontrola = ${now}, schranka_posledni_chyba = ''
            WHERE id = ${firma.id}
          `;
          return { ...vysledek, vychozi: true };
        }

        const posledni = Number(firma.schranka_posledni_uid) || 0;
        if (uidNext > posledni + 1) {
          const nejvyssi = await zapisZpravy(sql, klient, { uidvalidity, od: posledni + 1, nejvyssi: posledni });
          vysledek.novych = nejvyssi - posledni;
          if (nejvyssi > posledni) {
            await sql`UPDATE company_settings SET schranka_posledni_uid = ${nejvyssi} WHERE id = ${firma.id}`;
          }
        }

        const fronta = await sql`
          SELECT * FROM email_doklady
          WHERE uidvalidity = ${uidvalidity} AND (stav = 'cekajici' OR (
            stav = 'chyba' AND pokusy < ${MAX_POKUSU}
            AND posledni_pokus < ${new Date(now.getTime() - PAUZA_MEZI_POKUSY_MS)}
          ))
          ORDER BY id
          LIMIT ${ZA_KONTROLU}
        `;
        for (const radek of fronta) {
          try {
            const stazeno = await klient.download(String(radek.uid), radek.cast_zpravy, { uid: true });
            if (!stazeno?.content) throw Object.assign(new Error('E-mail už ve schránce není.'), { trvala: true });
            const buf = await doBufferu(stazeno.content, MAX_VELIKOST);
            const stav = await zpracujPrilohu(sql, log, radek, buf, { extract, odberatel });
            if (stav === 'naimportovano') vysledek.naimportovano++;
            if (stav === 'v_systemu') vysledek.vSystemu++;
          } catch (err) {
            vysledek.chyby++;
            log?.error?.({ err, uid: radek.uid, cast: radek.cast_zpravy }, 'Doklad ze schránky invoice@ se nepodařilo zpracovat');
            await sql`
              UPDATE email_doklady SET stav = 'chyba', duvod = ${err.message || 'Neznámá chyba'},
                pokusy = ${err.trvala ? MAX_POKUSU : radek.pokusy + 1}, posledni_pokus = NOW(), updated_at = NOW()
              WHERE id = ${radek.id}
            `;
          }
        }
      } finally {
        zamek.release();
      }
      await klient.logout().catch(() => {});

      await sql`
        UPDATE company_settings SET schranka_posledni_kontrola = ${now}, schranka_posledni_chyba = ''
        WHERE id = ${firma.id}
      `;
    } catch (err) {
      log?.error?.({ err }, 'Schránka invoice@: kontrola selhala');
      const text = err.authenticationFailed
        ? 'Schránka odmítla přihlášení. Zkontrolujte INVOICE_IMAP_USER a INVOICE_IMAP_PASSWORD.'
        : `Schránku se nepodařilo zkontrolovat: ${err.message || 'neznámá chyba'}`;
      await sql`
        UPDATE company_settings SET schranka_posledni_kontrola = ${now}, schranka_posledni_chyba = ${text.slice(0, 500)}
        WHERE id = ${firma.id}
      `;
      return null;
    }

    if (vysledek.naimportovano) {
      nahratBrzy(log);
      await notify({ title: 'Nové přijaté faktury', body: `Ze schránky invoice@ přibylo dokladů: ${vysledek.naimportovano}`, url: '/ucetnictvi/prijate-faktury/schranka' }, 'gdrive_import');
    }
    return vysledek;
  } finally {
    try { klient?.close(); } catch { /* spojení už je zavřené */ }
    bezi = false;
  }
}

/** Ruční „Zkusit znovu“ ze stránky: příloha se zpracuje při příští kontrole. */
export async function zkusitZnovu(sql, id) {
  const [radek] = await sql`
    UPDATE email_doklady SET stav = 'cekajici', pokusy = 0, duvod = '', updated_at = NOW()
    WHERE id = ${id} AND stav IN ('chyba', 'neni_doklad') AND cast_zpravy <> ''
    RETURNING id
  `;
  return Boolean(radek);
}

export function startSchrankaScheduler(log) {
  const tik = () => tikSchranky(log).catch(err => log?.error?.({ err }, 'schranka tick error'));
  setTimeout(tik, 150_000);
  setInterval(tik, 5 * 60_000);
}
