/**
 * Rozesílky e-shopů (Marketing → Rozesílky, migrace 088).
 *
 * Obsluha napíše předmět, nadpis a text, pošle si test (výchozí na adresu
 * pro odpovědi e-shopu, u Dílny info@) a pak rozesílku spustí pro segment
 * příjemců. Dnes je segment jeden: pletařky e-shopu ve stavu Spolupracuje.
 * Další (zákazníci) přibude do SEGMENTY.
 *
 * ## Text
 *
 * Zjednodušený formát, ať jde psát bez HTML a nic z textu se nedostane do
 * e-mailu jako značka (všechno se escapuje):
 *
 *   prázdný řádek        nový odstavec (jednoduchý konec řádku = <br>)
 *   **tučně**            zvýraznění
 *   [text](https://…)    odkaz, jen https://, http:// a mailto:
 *   - položka            odrážky; „1. položka“ číslovaný seznam
 *   > text               šalvějový box s informací (víc řádků za sebou)
 *   !> text              zvýrazněný box v barvě e-shopu
 *   [[Text|https://…]]   tlačítko (samostatný řádek)
 *   {web} {email} {eshop} adresa webu, adresa pro odpovědi a název e-shopu
 *
 * ## Odhlášení
 *
 * Každý marketingový e-mail nese odkaz na stránku e-shopu /odhlaseni
 * s tokenem adresy (rozesilky_adresy) a hlavičky List-Unsubscribe. Odhlášená
 * adresa nedostane rozesílku ani e-mail po objednávce
 * (src/email-po-objednavce.js), transakční pošta chodí dál.
 *
 * ## Odeslání
 *
 * Spuštění zapíše příjemce najednou (snímek segmentu bez odhlášených) a stav
 * přepne na odesila_se. Plánovač pak posílá po jednom: řádek ve stavu ceka
 * zamkne (FOR UPDATE SKIP LOCKED, při nasazení tikají dva kontejnery),
 * pošle a ve stejné transakci zapíše výsledek. Pád mezi odesláním a commitem
 * zopakuje nejvýš jeden e-mail. Chyba se sama znovu nezkouší, tlačítko
 * „Zkusit znovu“ vrátí chybné řádky do fronty.
 */

import crypto from 'node:crypto';
import { getDb } from './db.js';
import { shopBrand } from './brand.js';
import { sendEmailRozesilky } from './email.js';
import { prazskeDatum } from './prazsky-cas.js';

// ── Formát textu ───────────────────────────────────────────────

/** Teplé neutrální barvy obálky; akcent (tlačítko, odkazy, zvýraznění) je z barev e-shopu. */
const PALETA = {
  podklad: '#F7F2EA',
  karta: '#FFFFFF',
  text: '#2E2A26',
  textMekky: '#4A443E',
  tlumeny: '#6F665D',
  salvej: '#F2F4EC',
  salvejText: '#5F6B52',
};
const PISMO = "Figtree,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const PISMO_NADPISU = "'EB Garamond',Georgia,'Times New Roman',serif";

export const LIMITY = { predmet: 200, nadtitulek: 80, nadpis: 200, text: 20_000 };

export function esc(hodnota) {
  return String(hodnota ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const BEZPECNA_ADRESA = /^(https?:\/\/|mailto:)/i;

/** Barvy akcentu ze značky; hex jen když projde kontrolou, jinak tlumená výchozí. */
function barvy(brand) {
  const hex = (h, nahradni) => (/^#[0-9a-f]{6}$/i.test(String(h ?? '').trim()) ? String(h).trim() : nahradni);
  return {
    akcent: hex(brand?.color_primary, '#334155'),
    akcentText: hex(brand?.color_primary_dark, '#1e293b'),
    akcentSvetly: hex(brand?.color_on_primary_soft, '#F1F5F9'),
  };
}

/** {web}, {email} a {eshop} v textu: adresa webu, adresa pro odpovědi a název e-shopu. */
export function dosad(text, brand) {
  const web = String(brand?.url ?? '').replace(/\/$/, '');
  const email = String(brand?.email_reply_to || brand?.support_email || '');
  return String(text ?? '').replace(/\{web\}/g, web).replace(/\{email\}/g, email).replace(/\{eshop\}/g, String(brand?.name ?? ''));
}

/**
 * Rozdělí text na bloky: odstavec, seznam, box, tlačítko. Box má uvnitř
 * zase bloky (jen jedna úroveň, box v boxu se bere jako text).
 */
export function bloky(text, { vBoxu = false } = {}) {
  const radky = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const vysledek = [];
  let odstavec = [];
  const uzavri = () => {
    if (odstavec.length) vysledek.push({ druh: 'odstavec', radky: odstavec });
    odstavec = [];
  };
  for (let i = 0; i < radky.length; i++) {
    const radek = radky[i].replace(/\s+$/, '');
    if (!radek.trim()) { uzavri(); continue; }

    const tlacitko = radek.trim().match(/^\[\[([^|\]]+)\|([^\]\s]+)\]\]$/);
    if (tlacitko) {
      uzavri();
      vysledek.push({ druh: 'tlacitko', text: tlacitko[1].trim(), adresa: tlacitko[2].trim() });
      continue;
    }

    const box = !vBoxu && radek.match(/^(!?)>\s?/);
    if (box) {
      uzavri();
      const zvyrazneny = box[1] === '!';
      const vzor = zvyrazneny ? /^!>\s?/ : /^>\s?/;
      const vnitrek = [];
      while (i < radky.length && vzor.test(radky[i]) && (zvyrazneny || !/^!>/.test(radky[i]))) {
        vnitrek.push(radky[i].replace(vzor, ''));
        i++;
      }
      i--;
      vysledek.push({ druh: 'box', ton: zvyrazneny ? 'zvyrazneny' : 'info', bloky: bloky(vnitrek.join('\n'), { vBoxu: true }) });
      continue;
    }

    const odrazka = /^\s*[-*]\s+/;
    const cislo = /^\s*\d+[.)]\s+/;
    if (odrazka.test(radek) || cislo.test(radek)) {
      uzavri();
      const vzor = odrazka.test(radek) ? odrazka : cislo;
      const polozky = [];
      while (i < radky.length && vzor.test(radky[i])) {
        polozky.push(radky[i].replace(vzor, '').trim());
        i++;
      }
      i--;
      vysledek.push({ druh: vzor === odrazka ? 'odrazky' : 'cisla', polozky });
      continue;
    }

    odstavec.push(radek.trim());
  }
  uzavri();
  return vysledek;
}

/** Řádek textu do HTML: escapování, odkazy (jen bezpečné adresy) a tučné písmo. */
export function radekNaHtml(radek, { odkaz = '#334155', tucne = PALETA.text } = {}) {
  let h = esc(radek);
  h = h.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (cele, text, adresa) => (
    BEZPECNA_ADRESA.test(adresa)
      ? `<a href="${adresa}" style="color:${odkaz}">${text}</a>`
      : cele
  ));
  h = h.replace(/\*\*(.+?)\*\*/g, `<strong style="color:${tucne}">$1</strong>`);
  return h;
}

/** Řádek textu bez formátování, odkaz jako „text (adresa)“. */
function radekNaText(radek) {
  return String(radek)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (cele, text, adresa) => (BEZPECNA_ADRESA.test(adresa) ? `${text} (${adresa.replace(/^mailto:/i, '').split('?')[0]})` : cele))
    .replace(/\*\*(.+?)\*\*/g, '$1');
}

/** Bloky do HTML s inline styly (pošta CSS třídy nezná). */
function blokyNaHtml(seznam, brand, { vBoxu = null } = {}) {
  const b = barvy(brand);
  const barvaTextu = vBoxu === 'zvyrazneny' ? b.akcentText : vBoxu === 'info' ? PALETA.salvejText : PALETA.textMekky;
  const tucne = vBoxu ? 'inherit' : PALETA.text;
  const odkaz = vBoxu === 'info' ? PALETA.salvejText : b.akcentText;
  const pismo = `font-family:${PISMO};font-size:${vBoxu ? '14.5px' : '15px'};line-height:1.6;color:${barvaTextu}`;
  const mezera = vBoxu ? '8px' : '14px';
  const r = (radek) => radekNaHtml(radek, { odkaz, tucne });

  return seznam.map((blok, i) => {
    const posledni = i === seznam.length - 1;
    const dole = posledni && vBoxu ? '0' : mezera;
    if (blok.druh === 'odstavec') {
      return `<p style="margin:0 0 ${dole};${pismo}">${blok.radky.map(r).join('<br>')}</p>`;
    }
    if (blok.druh === 'odrazky' || blok.druh === 'cisla') {
      const tag = blok.druh === 'odrazky' ? 'ul' : 'ol';
      const polozky = blok.polozky.map((p, j) => `<li style="margin:0 0 ${j === blok.polozky.length - 1 ? '0' : '6px'}">${r(p)}</li>`).join('');
      return `<${tag} style="margin:0 0 ${dole};padding-left:22px;${pismo}">${polozky}</${tag}>`;
    }
    if (blok.druh === 'box') {
      const styl = blok.ton === 'zvyrazneny'
        ? `background:${b.akcentSvetly};border:1px solid ${b.akcentSvetly};color:${b.akcentText}`
        : `background:${PALETA.salvej};color:${PALETA.salvejText}`;
      return `<div style="margin:18px 0 ${posledni ? '0' : '18px'};padding:16px 20px;border-radius:16px;${styl}">${blokyNaHtml(blok.bloky, brand, { vBoxu: blok.ton })}</div>`;
    }
    if (blok.druh === 'tlacitko') {
      const adresa = BEZPECNA_ADRESA.test(blok.adresa) ? esc(blok.adresa) : '#';
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 ${posledni ? '0' : '18px'}"><tr>
          <td bgcolor="${b.akcent}" style="border-radius:999px;background:${b.akcent}">
            <a href="${adresa}" style="display:inline-block;padding:14px 30px;font-family:${PISMO_NADPISU};font-size:16px;color:#ffffff;text-decoration:none;border-radius:999px">${esc(blok.text)}</a>
          </td>
        </tr></table>`;
    }
    return '';
  }).join('\n      ');
}

/** Text rozesílky (zjednodušený formát) do HTML obsahu karty. */
export function textNaHtml(text, brand) {
  return blokyNaHtml(bloky(dosad(text, brand)), brand);
}

/** Textová verze téhož (multipart/alternative). */
export function textNaProstyText(text, brand) {
  const ven = (seznam) => seznam.map((blok) => {
    if (blok.druh === 'odstavec') return blok.radky.map(radekNaText).join('\n');
    if (blok.druh === 'odrazky') return blok.polozky.map((p) => `- ${radekNaText(p)}`).join('\n');
    if (blok.druh === 'cisla') return blok.polozky.map((p, i) => `${i + 1}. ${radekNaText(p)}`).join('\n');
    if (blok.druh === 'box') return ven(blok.bloky);
    if (blok.druh === 'tlacitko') return BEZPECNA_ADRESA.test(blok.adresa) ? `${blok.text}: ${blok.adresa}` : blok.text;
    return '';
  }).join('\n\n');
  return ven(bloky(dosad(text, brand)));
}

/** Hostitel webu e-shopu do patičky (dilnavlnenka.cz). */
function hostitel(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return String(url ?? '');
  }
}

/** Řádka o odesílateli: e-shop, firma, IČO, sídlo (obchodní sdělení musí odesílatele uvést). */
export function radkaOdesilatele(brand, issuer = {}) {
  const sidlo = [issuer.address, [issuer.zip, issuer.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [brand?.name, issuer.name, issuer.ico ? `IČO ${issuer.ico}` : '', sidlo].filter(Boolean).join(' · ');
}

/**
 * Celý e-mail: logo na teplém podkladu, bílá karta s nadtitulkem, nadpisem
 * a textem, drobná věta proč e-mail přišel s odkazem na odhlášení a patička
 * s kontakty a odesílatelem. Vzhled odpovídá e-mailům webu Dílny
 * (src/lib/email.ts e-shopu), barvy akcentu i logo jsou ze značky.
 */
export function obalkaRozesilky({ brand, issuer = {}, obsah, proc = '', odhlasitUrl = '#' }) {
  const b = barvy(brand);
  const web = String(brand.url ?? '').replace(/\/$/, '');
  const logo = brand.logo_wordmark_url
    ? `<img src="${esc(brand.logo_wordmark_url)}" alt="${esc(brand.name)}" width="230" style="display:block;width:230px;max-width:100%;height:auto;border:0;outline:none">`
    : `<span style="font-family:${PISMO_NADPISU};font-size:24px;color:${PALETA.text}">${esc(brand.name)}</span>`;
  const kontakty = [
    brand.support_email ? `<a href="mailto:${esc(brand.support_email)}" style="color:${b.akcentText};text-decoration:none">${esc(brand.support_email)}</a>` : '',
    brand.support_phone ? `<a href="tel:${esc(brand.support_phone_link || brand.support_phone)}" style="color:${b.akcentText};text-decoration:none">${esc(brand.support_phone)}</a>` : '',
    web ? `<a href="${esc(web)}" style="color:${b.akcentText};text-decoration:none">${esc(hostitel(web))}</a>` : '',
  ].filter(Boolean).join(' &nbsp;·&nbsp; ');
  const kicker = obsah.nadtitulek
    ? `<p style="margin:0 0 10px;font-family:${PISMO};font-size:11.5px;letter-spacing:0.19em;text-transform:uppercase;color:${b.akcentText}">${esc(obsah.nadtitulek)}</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${esc(obsah.predmet)}</title>
</head>
<body style="margin:0;padding:0;background:${PALETA.podklad}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${PALETA.podklad}" style="background:${PALETA.podklad};padding:28px 14px">
    <tr><td align="center">
    <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%">
      <tr><td style="padding:4px 6px 22px">
        <a href="${esc(web || '#')}" style="text-decoration:none;display:inline-block">${logo}</a>
      </td></tr>
      <tr><td bgcolor="${PALETA.karta}" style="background:${PALETA.karta};border-radius:28px;padding:34px 32px">
        ${kicker}
        <h1 style="margin:0 0 16px;font-family:${PISMO_NADPISU};font-size:28px;line-height:1.15;font-weight:500;color:${PALETA.text}">${esc(obsah.nadpis)}</h1>
      ${textNaHtml(obsah.text, brand)}
        <p style="margin:24px 0 0;font-family:${PISMO};font-size:12.5px;line-height:1.55;color:${PALETA.tlumeny}">${esc(proc)} <a href="${esc(odhlasitUrl)}" style="color:${PALETA.tlumeny};text-decoration:underline">Odhlásit se z těchto e-mailů</a>.</p>
      </td></tr>
      <tr><td style="padding:22px 6px 4px;font-family:${PISMO};font-size:12.5px;line-height:1.6;color:${PALETA.tlumeny}">
        ${brand.claim ? `<div>${esc(brand.claim)}</div>` : ''}
        ${kontakty ? `<div style="margin-top:4px">${kontakty}</div>` : ''}
        <div style="margin-top:10px;font-size:11.5px">${esc(radkaOdesilatele(brand, issuer))}</div>
      </td></tr>
    </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** Textová verze celého e-mailu. */
export function prostyTextRozesilky({ brand, issuer = {}, obsah, proc = '', odhlasitUrl = '' }) {
  return [
    obsah.nadpis,
    textNaProstyText(obsah.text, brand),
    `${proc} Odhlásit se z těchto e-mailů: ${odhlasitUrl}`,
    [brand.support_email, brand.support_phone, brand.url].filter(Boolean).join(' · '),
    radkaOdesilatele(brand, issuer),
  ].filter(Boolean).join('\n\n');
}

/** Co v obsahu chybí nebo přetéká; prázdné pole = jde odeslat. */
export function chybyObsahu(obsah) {
  const chyby = [];
  const delka = (k) => String(obsah?.[k] ?? '').trim().length;
  if (!delka('predmet')) chyby.push('Vyplňte předmět.');
  if (!delka('nadpis')) chyby.push('Vyplňte nadpis.');
  if (!delka('text')) chyby.push('Napište text e-mailu.');
  for (const [k, max] of Object.entries(LIMITY)) {
    if (delka(k) > max) chyby.push(`Pole ${k} je delší než ${max.toLocaleString('cs-CZ')} znaků.`);
  }
  return chyby;
}

/** Obsah z formuláře: jen známá pole, bez řídicích znaků, oříznutý na limity. */
export function obsahZFormulare(b = {}) {
  const jednoradkove = (v, max) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return {
    predmet: jednoradkove(b.predmet, LIMITY.predmet),
    nadtitulek: jednoradkove(b.nadtitulek, LIMITY.nadtitulek),
    nadpis: jednoradkove(b.nadpis, LIMITY.nadpis),
    text: String(b.text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').slice(0, LIMITY.text),
  };
}

// ── Příjemci ───────────────────────────────────────────────────

export function normalizujEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

/**
 * Segmenty příjemců. `prijemci` vrací [{ email, overeno }] bez odhlášených
 * (ty odečítá spustRozeslani), jeden řádek na adresu.
 */
export const SEGMENTY = {
  pletarky: {
    popis: 'Pletařky, které spolupracují',
    napoveda: 'Pletařky a pletaři e-shopu ve stavu Spolupracuje s aktivním účtem, bez Nespolupracuje a bez profilů po lhůtě smazání.',
    proc: (brand) => `Tento e-mail dostávají pletařky a pletaři, kteří spolupracují s e-shopem ${brand.name}.`,
    async prijemci(sql, shopId, now = new Date()) {
      return sql`
        SELECT DISTINCT ON (LOWER(TRIM(c.email))) LOWER(TRIM(c.email)) AS email, (p.email_overen_at IS NOT NULL) AS overeno
          FROM pletarky p
          JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
          JOIN crm_contacts c       ON c.id = p.contact_id
         WHERE p.shop_id = ${shopId} AND p.stav = 'spolupracuje' AND p.profil_smazan_at IS NULL
           AND p.smazat_po >= ${prazskeDatum(now)}::date
           AND cs.is_registered AND cs.active AND TRIM(COALESCE(c.email, '')) LIKE '%_@_%'
         ORDER BY LOWER(TRIM(c.email)), (p.email_overen_at IS NOT NULL) DESC`;
    },
  },
};

/** Odhlášené adresy e-shopu jako množina. */
async function odhlaseneAdresy(sql, shopId) {
  const radky = await sql`SELECT email FROM rozesilky_adresy WHERE shop_id = ${shopId} AND odhlaseno_at IS NOT NULL`;
  return new Set(radky.map((r) => r.email));
}

/** Počty pro stránku rozesílky: kolik jich segment má, kolik je odhlášených a kolik bez potvrzeného e-mailu. */
export async function prehledPrijemcu(sql, shopId, segment, now = new Date()) {
  const seg = SEGMENTY[segment];
  if (!seg) return { celkem: 0, odhlaseno: 0, neovereno: 0, budou: 0 };
  const [vsichni, odhlasene] = await Promise.all([seg.prijemci(sql, shopId, now), odhlaseneAdresy(sql, shopId)]);
  const budou = vsichni.filter((p) => !odhlasene.has(p.email));
  return {
    celkem: vsichni.length,
    odhlaseno: vsichni.length - budou.length,
    neovereno: budou.filter((p) => !p.overeno).length,
    budou: budou.length,
  };
}

// ── Odhlášení ──────────────────────────────────────────────────

const novyToken = () => crypto.randomBytes(24).toString('base64url');

/** Platný tvar tokenu (32 znaků base64url), ať se do databáze neptá s čímkoli. */
export const jeToken = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(t);

/** Token adresy pro odkaz na odhlášení; založí řádek, když ještě není. */
export async function tokenAdresy(sql, shopId, email) {
  const adresa = normalizujEmail(email);
  const [r] = await sql`
    INSERT INTO rozesilky_adresy (shop_id, email, token) VALUES (${shopId}, ${adresa}, ${novyToken()})
    ON CONFLICT (shop_id, email) DO UPDATE SET email = EXCLUDED.email
    RETURNING token`;
  return r.token;
}

/** j***@gmail.com: stránka odhlášení ukáže, o kterou adresu jde, ale celou ji neprozradí. */
export function maskujEmail(email) {
  const [jmeno, domena] = String(email ?? '').split('@');
  if (!domena) return '***';
  return `${jmeno.slice(0, 1)}***@${domena}`;
}

/** Stav adresy podle tokenu: { email (maskovaný), odhlaseno } nebo null. */
export async function stavTokenu(sql, shopId, token) {
  if (!jeToken(token)) return null;
  const [r] = await sql`SELECT email, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${shopId} AND token = ${token}`;
  return r ? { email: maskujEmail(r.email), odhlaseno: Boolean(r.odhlaseno_at) } : null;
}

/** Odhlášení odkazem z e-mailu. Vrací { email (maskovaný), uzOdhlaseno } nebo null. */
export async function odhlasitTokenem(sql, shopId, token) {
  if (!jeToken(token)) return null;
  const [r] = await sql`SELECT email, odhlaseno_at FROM rozesilky_adresy WHERE shop_id = ${shopId} AND token = ${token}`;
  if (!r) return null;
  if (!r.odhlaseno_at) {
    await sql`UPDATE rozesilky_adresy SET odhlaseno_at = NOW(), zdroj = 'odkaz'
              WHERE shop_id = ${shopId} AND token = ${token} AND odhlaseno_at IS NULL`;
  }
  return { email: maskujEmail(r.email), uzOdhlaseno: Boolean(r.odhlaseno_at) };
}

/** Odhlášení adresy z pokladny nebo ručně obsluhou; už odhlášenou nechá být. */
export async function odhlasitAdresu(sql, shopId, email, zdroj) {
  const adresa = normalizujEmail(email);
  if (!/^[^@\s]+@[^@\s]+$/.test(adresa)) return false;
  await sql`
    INSERT INTO rozesilky_adresy (shop_id, email, token, odhlaseno_at, zdroj)
    VALUES (${shopId}, ${adresa}, ${novyToken()}, NOW(), ${zdroj})
    ON CONFLICT (shop_id, email) DO UPDATE
      SET odhlaseno_at = NOW(), zdroj = EXCLUDED.zdroj
      WHERE rozesilky_adresy.odhlaseno_at IS NULL`;
  return true;
}

/** Zrušení odhlášení (obsluha, když si o to člověk napíše). */
export async function prihlasitAdresu(sql, shopId, email) {
  const { count } = await sql`
    UPDATE rozesilky_adresy SET odhlaseno_at = NULL, zdroj = ''
     WHERE shop_id = ${shopId} AND email = ${normalizujEmail(email)} AND odhlaseno_at IS NOT NULL`;
  return count > 0;
}

// ── Sestavení a odeslání ───────────────────────────────────────

async function vystavovatel(sql) {
  const [issuer] = await sql`SELECT name, ico, address, city, zip FROM company_settings LIMIT 1`;
  return issuer || {};
}

/** Náhled bez zápisu do databáze (odkaz na odhlášení vede na #). */
export function nahledEmailu({ brand, issuer, obsah, proc }) {
  return obalkaRozesilky({ brand, issuer, obsah, proc, odhlasitUrl: '#' });
}

/**
 * Zpráva pro sendEmailRozesilky: HTML, text a odkazy na odhlášení s tokenem
 * adresy. Založí řádek adresy, když ještě není (`sql` může být transakce).
 */
export async function sestavEmail({ sql, brand, issuer, obsah, proc, email, predmet = obsah.predmet }) {
  const token = await tokenAdresy(sql, brand.id, email);
  const web = String(brand.url).replace(/\/$/, '');
  const odhlasitUrl = `${web}/odhlaseni?t=${token}`;
  const odhlasitPost = `${web}/api/odhlaseni?t=${token}`;
  return {
    brand, to: normalizujEmail(email), subject: predmet,
    html: obalkaRozesilky({ brand, issuer, obsah, proc, odhlasitUrl }),
    text: prostyTextRozesilky({ brand, issuer, obsah, proc, odhlasitUrl }),
    odhlasitUrl, odhlasitPost,
  };
}

export class ChybaRozesilky extends Error {
  constructor(kod, zprava) {
    super(zprava || kod);
    this.name = 'ChybaRozesilky';
    this.kod = kod;
  }
}

/** Testovací e-mail: stejný obsah, v předmětu „[Test]“, odhlášení příjemce neřeší. */
export async function posliTest(sql, { shopId, obsah, proc, adresa, odeslat = sendEmailRozesilky }) {
  const email = normalizujEmail(adresa);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ChybaRozesilky('adresa', 'Neplatná adresa pro test');
  const chyby = chybyObsahu(obsah);
  if (chyby.length) throw new ChybaRozesilky('obsah', chyby.join(' '));
  const brand = await shopBrand(shopId);
  const zprava = await sestavEmail({ sql, brand, issuer: await vystavovatel(sql), obsah, proc, email, predmet: `[Test] ${obsah.predmet}` });
  return odeslat(zprava);
}

/** Poslal si někdo test uložené verze (po posledním uložení)? */
export const testAktualni = (r) => Boolean(r?.posledni_test_at && r.posledni_test_at >= r.upraveno_at);

/**
 * Spustí rozesílku: zapíše příjemce (segment bez odhlášených) a přepne stav
 * na odesila_se. Samotné odeslání dělá dorucCekajici(). Vrací { pocet }.
 * `jenPoTestu`: bez testu uložené verze neprojde (tlačítko Rozeslat); hlídá
 * se pod zámkem řádku, ať uložení mezi kontrolou a spuštěním neproklouzne.
 */
export async function spustRozeslani(sql, rozesilkaId, { userId = null, now = new Date(), jenPoTestu = false } = {}) {
  return sql.begin(async (tx) => {
    const [r] = await tx`SELECT * FROM rozesilky WHERE id = ${rozesilkaId} FOR UPDATE`;
    if (!r) throw new ChybaRozesilky('nenalezena');
    if (r.stav !== 'koncept') throw new ChybaRozesilky('uz-spustena', 'Rozesílka už byla spuštěna');
    if (jenPoTestu && !testAktualni(r)) throw new ChybaRozesilky('bez-testu', 'Chybí test uložené verze');
    const chyby = chybyObsahu(r);
    if (chyby.length) throw new ChybaRozesilky('obsah', chyby.join(' '));
    const seg = SEGMENTY[r.segment];
    if (!seg) throw new ChybaRozesilky('segment', 'Neznámý segment');
    await shopBrand(r.shop_id); // neúplná značka vyhodí BrandIncompleteError dřív, než se cokoli zapíše

    const odhlasene = await odhlaseneAdresy(tx, r.shop_id);
    const adresy = (await seg.prijemci(tx, r.shop_id, now)).map((p) => p.email).filter((e) => !odhlasene.has(e));
    if (!adresy.length) throw new ChybaRozesilky('bez-prijemcu', 'Segment nemá žádného příjemce');

    await tx`
      INSERT INTO rozesilky_prijemci (rozesilka_id, email)
      SELECT ${r.id}, e FROM unnest(${adresy}::text[]) AS e
      ON CONFLICT (rozesilka_id, email) DO NOTHING`;
    await tx`
      UPDATE rozesilky SET stav = 'odesila_se', rozeslal = ${userId}, rozeslano_at = ${now}, upraveno_at = NOW()
       WHERE id = ${r.id}`;
    return { pocet: adresy.length };
  });
}

/** Chybné řádky zpátky do fronty (tlačítko Zkusit znovu). Vrací počet. */
export async function zkusitZnovu(sql, rozesilkaId) {
  return sql.begin(async (tx) => {
    const [r] = await tx`SELECT stav FROM rozesilky WHERE id = ${rozesilkaId} FOR UPDATE`;
    if (!r || r.stav === 'koncept') return 0;
    const { count } = await tx`
      UPDATE rozesilky_prijemci SET stav = 'ceka', chyba = '' WHERE rozesilka_id = ${rozesilkaId} AND stav = 'chyba'`;
    if (count) await tx`UPDATE rozesilky SET stav = 'odesila_se', dokonceno_at = NULL WHERE id = ${rozesilkaId}`;
    return count;
  });
}

/**
 * Pošle jednomu čekajícímu příjemci. Vrací null, když nikdo nečeká, jinak
 * { vysledek: 'odeslano' | 'chyba' | 'vynechano', rozesilkaId }.
 */
export async function dorucJednomu(sql, { odeslat = sendEmailRozesilky, issuer = null, rozesilkaId = null } = {}) {
  return sql.begin(async (tx) => {
    const [p] = await tx`
      SELECT p.id, p.email, r.id AS rozesilka_id, r.shop_id, r.segment, r.predmet, r.nadtitulek, r.nadpis, r.text
        FROM rozesilky_prijemci p
        JOIN rozesilky r ON r.id = p.rozesilka_id
       WHERE p.stav = 'ceka' AND r.stav = 'odesila_se'
         ${rozesilkaId ? tx`AND r.id = ${rozesilkaId}` : tx``}
       ORDER BY p.id
       LIMIT 1
       FOR UPDATE OF p SKIP LOCKED`;
    if (!p) return null;

    const [odhlasena] = await tx`
      SELECT 1 FROM rozesilky_adresy WHERE shop_id = ${p.shop_id} AND email = ${p.email} AND odhlaseno_at IS NOT NULL`;
    if (odhlasena) {
      await tx`UPDATE rozesilky_prijemci SET stav = 'vynechano', chyba = 'Adresa se mezitím odhlásila' WHERE id = ${p.id}`;
      return { vysledek: 'vynechano', rozesilkaId: p.rozesilka_id };
    }

    try {
      const brand = await shopBrand(p.shop_id);
      const zprava = await sestavEmail({
        sql: tx, brand, issuer: issuer ?? await vystavovatel(tx), obsah: p, proc: SEGMENTY[p.segment].proc(brand), email: p.email,
      });
      const { id } = await odeslat(zprava);
      await tx`UPDATE rozesilky_prijemci SET stav = 'odeslano', resend_id = ${id || ''}, odeslano_at = NOW() WHERE id = ${p.id}`;
      return { vysledek: 'odeslano', rozesilkaId: p.rozesilka_id };
    } catch (err) {
      await tx`UPDATE rozesilky_prijemci SET stav = 'chyba', chyba = ${String(err.message).slice(0, 500)} WHERE id = ${p.id}`;
      return { vysledek: 'chyba', rozesilkaId: p.rozesilka_id, chyba: err.message };
    }
  });
}

/** Rozesílky, kterým už nikdo nečeká, přepne na odeslana. */
export async function uzavriHotove(sql) {
  return sql`
    UPDATE rozesilky r SET stav = 'odeslana', dokonceno_at = NOW()
     WHERE r.stav = 'odesila_se'
       AND NOT EXISTS (SELECT 1 FROM rozesilky_prijemci p WHERE p.rozesilka_id = r.id AND p.stav = 'ceka')
    RETURNING r.id`;
}

const pockej = (ms) => new Promise((res) => setTimeout(res, ms));

let bezi = false;

/**
 * Pošle čekající příjemce všech rozesílek, nejvýš `limit` za běh, s pauzou
 * mezi e-maily (Resend pouští 2 požadavky za sekundu na tým a One SEIL
 * posílá i jinou poštu). Běh je v procesu jen jeden.
 */
export async function dorucCekajici(log, {
  sql = getDb(), odeslat = sendEmailRozesilky, pauzaMs = 600, limit = 1000, rozesilkaId = null,
} = {}) {
  if (bezi) return { preskoceno: 'bezi' };
  bezi = true;
  const vysledek = { odeslano: 0, chyb: 0, vynechano: 0 };
  try {
    const issuer = await vystavovatel(sql);
    for (let i = 0; i < limit; i++) {
      const v = await dorucJednomu(sql, { odeslat, issuer, rozesilkaId });
      if (!v) break;
      if (v.vysledek === 'odeslano') vysledek.odeslano++;
      else if (v.vysledek === 'chyba') {
        vysledek.chyb++;
        log?.error?.({ rozesilka: v.rozesilkaId, chyba: v.chyba }, 'Rozesílka: e-mail neodešel');
      } else vysledek.vynechano++;
      if (pauzaMs) await pockej(pauzaMs);
    }
    const hotove = await uzavriHotove(sql);
    for (const { id } of hotove) log?.info?.({ rozesilka: id }, 'Rozesílka dokončena');
    return vysledek;
  } finally {
    bezi = false;
  }
}

/** Plánovač: dožene rozesílky po restartu nebo nasazení (spuštění samo volá dorucCekajici hned). */
export function startRozesilkyScheduler(log) {
  const tik = () => dorucCekajici(log).catch((err) => log?.error?.({ err }, 'rozesílky tick error'));
  setTimeout(tik, 60_000);
  setInterval(tik, 60_000);
}

/** Počty příjemců rozesílky podle stavu. */
export async function poctyPrijemcu(sql, rozesilkaId) {
  const radky = await sql`SELECT stav, COUNT(*)::int AS pocet FROM rozesilky_prijemci WHERE rozesilka_id = ${rozesilkaId} GROUP BY stav`;
  const pocty = { ceka: 0, odeslano: 0, chyba: 0, vynechano: 0 };
  for (const r of radky) pocty[r.stav] = r.pocet;
  pocty.celkem = pocty.ceka + pocty.odeslano + pocty.chyba + pocty.vynechano;
  return pocty;
}
