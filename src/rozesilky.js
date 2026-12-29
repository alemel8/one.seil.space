/**
 * Rozesílky e-shopů (Marketing → Emailing, migrace 088 a 089).
 *
 * Obsluha napíše předmět, nadpis a text, pošle si test (výchozí na adresu
 * pro odpovědi e-shopu, u Dílny info@) a pak rozesílku spustí pro segment
 * příjemců (SEGMENTY): pletařky e-shopu ve stavu Spolupracuje, všichni
 * zákazníci, kontakty se souhlasem s novinkami (migrace 089, publikum
 * v src/emailing-publikum.js) a zákazníci s registrovanými účty bez
 * pletařek (migrace 102) nebo i s nimi (migrace 121).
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
 *   [[produkt|Název|popis|https://stránka|https://obrázek]]
 *                        karta produktu s obrázkem a tlačítkem (samostatný řádek)
 *   {web} {email} {eshop} adresa webu, adresa pro odpovědi a název e-shopu
 *
 * ## Odhlášení
 *
 * Každý marketingový e-mail nese odkaz na stránku e-shopu /odhlaseni
 * s tokenem adresy (rozesilky_adresy) a hlavičky List-Unsubscribe. Odhlášená
 * adresa nedostane rozesílku ani e-mail po objednávce
 * (src/email-po-objednavce.js), transakční pošta chodí dál.
 *
 * ## Odkud přišla objednávka
 *
 * Odkazy na web e-shopu dostanou při odeslání UTM značky se jménem rozesílky
 * (oznacOdkazy). Které objednávky k ní patří, počítá src/rozesilky-vysledky.js.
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

/**
 * Vzhled e-mailu podle e-shopu. Akcent (tlačítko, odkazy, zvýraznění) je vždy
 * z barev e-shopu (Nastavení → Eshopy), vzhled určuje podklad, písmo, tvar
 * tlačítka a obálku. Dílna (výchozí): teplý podklad, Figtree a EB Garamond,
 * oblé karty jako e-maily webu Dílny. Toneráček: šedomodrý podklad,
 * azurová hlavička s maskotem, Inter, tlačítko s přechodem jako potvrzení
 * objednávky a další e-maily webu Toneráčku (src/lib/email.ts e-shopu).
 */
const VZHLED_DILNA = Object.freeze({
  id: 'dilna',
  podklad: '#F7F2EA',
  karta: '#FFFFFF',
  text: '#2E2A26',
  textMekky: '#4A443E',
  tlumeny: '#6F665D',
  infoPodklad: '#F2F4EC',
  infoText: '#5F6B52',
  zvyraznenyPodklad: null, // null = světlý akcent e-shopu
  polomerBoxu: '16px',
  pismo: "Figtree,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
  pismoNadpisu: "'EB Garamond',Georgia,'Times New Roman',serif",
  velikostTextu: '15px',
  tlacitko: { polomer: '999px', pismo: 'nadpis', tucne: false, prechod: false, naStred: false, padding: '14px 30px', velikost: '16px' },
});

const VZHLED_TONERACEK = Object.freeze({
  id: 'toneracek',
  podklad: '#f1f5f9',
  karta: '#ffffff',
  ramecek: '#e2e8f0',
  text: '#0f172a',
  textMekky: '#334155',
  tlumeny: '#64748b',
  jemny: '#94a3b8',
  infoPodklad: '#f8fafc',
  infoText: '#475569',
  zvyraznenyPodklad: '#ecfeff',
  polomerBoxu: '12px',
  pismo: "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
  pismoNadpisu: "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif",
  velikostTextu: '15px',
  tlacitko: { polomer: '10px', pismo: 'text', tucne: true, prechod: true, naStred: true, padding: '14px 32px', velikost: '15px' },
});

/** Vzhled podle slugu e-shopu; e-shop bez vlastního vzhledu dostane vzhled Dílny. */
const VZHLEDY = Object.freeze({ toneracek: VZHLED_TONERACEK });

export function vzhledEmailu(brand) {
  return VZHLEDY[brand?.slug] ?? VZHLED_DILNA;
}

/** Barva podkladu náhledu v administraci (iframe), ať okraj splyne s e-mailem. */
export const podkladNahledu = (brand) => vzhledEmailu(brand).podklad;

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
  const akcent = hex(brand?.color_primary, '#334155');
  return {
    akcent,
    akcentText: hex(brand?.color_primary_dark, '#1e293b'),
    akcentJasny: hex(brand?.color_primary_light, akcent),
    akcentSvetly: hex(brand?.color_on_primary_soft, '#F1F5F9'),
  };
}

/** {web}, {email} a {eshop} v textu: adresa webu, adresa pro odpovědi a název e-shopu. */
export function dosad(text, brand) {
  const web = String(brand?.url ?? '').replace(/\/$/, '');
  const email = String(brand?.email_reply_to || brand?.support_email || '');
  return String(text ?? '').replace(/\{web\}/g, web).replace(/\{email\}/g, email).replace(/\{eshop\}/g, String(brand?.name ?? ''));
}

/** Karta produktu [[produkt|Název|popis|stránka|obrázek]], nebo null. Popis smí být prázdný. */
function produktZRadku(radek) {
  const m = radek.trim().match(/^\[\[produkt\|(.+)\]\]$/i);
  if (!m) return null;
  const casti = m[1].split('|').map((c) => c.trim());
  if (casti.length !== 4 || !casti[0]) return null;
  const [nazev, popis, adresa, obrazek] = casti;
  return { druh: 'produkt', nazev, popis, adresa, obrazek };
}

/**
 * Rozdělí text na bloky: odstavec, seznam, box, tlačítko, produkt. Box má uvnitř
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

    const produkt = produktZRadku(radek);
    if (produkt) {
      uzavri();
      vysledek.push(produkt);
      continue;
    }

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
export function radekNaHtml(radek, { odkaz = '#334155', tucne = VZHLED_DILNA.text } = {}) {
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

/** Tlačítko jako tabulka (Outlook nezná padding odkazu ani přechod; bgcolor je záloha). */
function tlacitkoHtml({ text, adresa, brand, posledni }) {
  const v = vzhledEmailu(brand);
  const b = barvy(brand);
  const t = v.tlacitko;
  const pozadi = t.prechod
    ? `background:${b.akcent};background-image:linear-gradient(135deg,${b.akcent},${b.akcentJasny})`
    : `background:${b.akcent}`;
  const pismo = t.pismo === 'nadpis' ? v.pismoNadpisu : v.pismo;
  const okraj = `${t.naStred ? '24px auto' : '22px 0'} ${posledni ? '0' : '18px'}`;
  return `<table role="presentation" cellpadding="0" cellspacing="0"${t.naStred ? ' align="center"' : ''} style="margin:${okraj}"><tr>
          <td bgcolor="${b.akcent}" style="border-radius:${t.polomer};${pozadi}">
            <a href="${adresa}" style="display:inline-block;padding:${t.padding};font-family:${pismo};font-size:${t.velikost};${t.tucne ? 'font-weight:700;letter-spacing:0.01em;' : ''}color:#ffffff;text-decoration:none;border-radius:${t.polomer}">${esc(text)}</a>
          </td>
        </tr></table>`;
}

/** Popisek tlačítka na kartě produktu; příze se vybírá podle odstínu. */
const TLACITKO_PRODUKTU = Object.freeze({ dilnavlnenka: 'Vybrat odstín' });

/** Karta produktu: obrázek vlevo, vedle název, popis a odkaz na stránku. Tabulka drží i v Outlooku a na mobilu. */
function produktHtml({ blok, brand, popisHtml }) {
  const v = vzhledEmailu(brand);
  const b = barvy(brand);
  const adresa = BEZPECNA_ADRESA.test(blok.adresa) ? esc(blok.adresa) : '#';
  // Obrázek jen přes https (pošta http obrázky blokuje); bez něj karta zůstane textová.
  const obrazek = /^https:\/\//i.test(blok.obrazek)
    ? `<td width="110" valign="middle" align="center" style="width:110px;padding:14px 0 14px 14px">
            <a href="${adresa}" style="text-decoration:none"><img src="${esc(blok.obrazek)}" alt="${esc(blok.nazev)}" width="96" style="display:block;width:96px;height:auto;border:0;outline:none;border-radius:10px"></a>
          </td>`
    : '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;border:1px solid ${v.ramecek ?? v.podklad};border-radius:${v.polomerBoxu};border-collapse:separate"><tr>
          ${obrazek}
          <td valign="middle" style="padding:16px 18px">
            <a href="${adresa}" style="font-family:${v.pismoNadpisu};font-size:20px;line-height:1.2;color:${v.text};text-decoration:none">${esc(blok.nazev)}</a>
            ${blok.popis ? `<p style="margin:6px 0 0;font-family:${v.pismo};font-size:14px;line-height:1.5;color:${v.textMekky}">${popisHtml}</p>` : ''}
            <p style="margin:12px 0 0"><a href="${adresa}" style="display:inline-block;padding:8px 18px;white-space:nowrap;border-radius:${v.tlacitko.polomer};background:${b.akcent};font-family:${v.pismo};font-size:14px;color:#ffffff;text-decoration:none">${esc(TLACITKO_PRODUKTU[brand?.slug] ?? 'Zobrazit produkt')}</a></p>
          </td>
        </tr></table>`;
}

/** Bloky do HTML s inline styly (pošta CSS třídy nezná). */
function blokyNaHtml(seznam, brand, { vBoxu = null } = {}) {
  const v = vzhledEmailu(brand);
  const b = barvy(brand);
  const barvaTextu = vBoxu === 'zvyrazneny' ? b.akcentText : vBoxu === 'info' ? v.infoText : v.textMekky;
  const tucne = vBoxu ? 'inherit' : v.text;
  const odkaz = vBoxu === 'info' ? v.infoText : v.id === 'toneracek' && !vBoxu ? b.akcent : b.akcentText;
  const pismo = `font-family:${v.pismo};font-size:${vBoxu ? '14.5px' : v.velikostTextu};line-height:1.6;color:${barvaTextu}`;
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
      const zvyrazneny = v.zvyraznenyPodklad ?? b.akcentSvetly;
      const styl = blok.ton === 'zvyrazneny'
        ? `background:${zvyrazneny};border:1px solid ${b.akcentSvetly};color:${b.akcentText}`
        : `background:${v.infoPodklad};color:${v.infoText}`;
      return `<div style="margin:18px 0 ${posledni ? '0' : '18px'};padding:16px 20px;border-radius:${v.polomerBoxu};${styl}">${blokyNaHtml(blok.bloky, brand, { vBoxu: blok.ton })}</div>`;
    }
    if (blok.druh === 'produkt') return produktHtml({ blok, brand, popisHtml: r(blok.popis) });
    if (blok.druh === 'tlacitko') {
      const adresa = BEZPECNA_ADRESA.test(blok.adresa) ? esc(blok.adresa) : '#';
      return tlacitkoHtml({ text: blok.text, adresa, brand, posledni });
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
    if (blok.druh === 'produkt') {
      return [blok.nazev, blok.popis && radekNaText(blok.popis), BEZPECNA_ADRESA.test(blok.adresa) && blok.adresa].filter(Boolean).join('\n');
    }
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

/** Kontakty do patičky (e-mail, telefon, web) v barvě akcentu. */
function kontaktyHtml(brand, barva) {
  const web = String(brand.url ?? '').replace(/\/$/, '');
  return [
    brand.support_email ? `<a href="mailto:${esc(brand.support_email)}" style="color:${barva};text-decoration:none">${esc(brand.support_email)}</a>` : '',
    brand.support_phone ? `<a href="tel:${esc(brand.support_phone_link || brand.support_phone)}" style="color:${barva};text-decoration:none">${esc(brand.support_phone)}</a>` : '',
    web ? `<a href="${esc(web)}" style="color:${barva};text-decoration:none">${esc(hostitel(web))}</a>` : '',
  ].filter(Boolean).join(' &nbsp;·&nbsp; ');
}

const hlavickaHtml = (predmet) => `<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${esc(predmet)}</title>
</head>`;

/**
 * Celý e-mail: obálka podle vzhledu e-shopu (vzhledEmailu), uvnitř nadtitulek,
 * nadpis a text, drobná věta proč e-mail přišel s odkazem na odhlášení
 * a patička s kontakty a odesílatelem. Barvy akcentu i logo jsou ze značky.
 */
export function obalkaRozesilky({ brand, issuer = {}, obsah, proc = '', odhlasitUrl = '#' }) {
  if (vzhledEmailu(brand).id === 'toneracek') return obalkaToneracek({ brand, issuer, obsah, proc, odhlasitUrl });
  const v = VZHLED_DILNA;
  const b = barvy(brand);
  const web = String(brand.url ?? '').replace(/\/$/, '');
  const logo = brand.logo_wordmark_url
    ? `<img src="${esc(brand.logo_wordmark_url)}" alt="${esc(brand.name)}" width="230" style="display:block;width:230px;max-width:100%;height:auto;border:0;outline:none">`
    : `<span style="font-family:${v.pismoNadpisu};font-size:24px;color:${v.text}">${esc(brand.name)}</span>`;
  const kontakty = kontaktyHtml(brand, b.akcentText);
  const kicker = obsah.nadtitulek
    ? `<p style="margin:0 0 10px;font-family:${v.pismo};font-size:11.5px;letter-spacing:0.19em;text-transform:uppercase;color:${b.akcentText}">${esc(obsah.nadtitulek)}</p>`
    : '';

  return `${hlavickaHtml(obsah.predmet)}
<body style="margin:0;padding:0;background:${v.podklad}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${v.podklad}" style="background:${v.podklad};padding:28px 14px">
    <tr><td align="center">
    <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%">
      <tr><td style="padding:4px 6px 22px">
        <a href="${esc(web || '#')}" style="text-decoration:none;display:inline-block">${logo}</a>
      </td></tr>
      <tr><td bgcolor="${v.karta}" style="background:${v.karta};border-radius:28px;padding:34px 32px">
        ${kicker}
        <h1 style="margin:0 0 16px;font-family:${v.pismoNadpisu};font-size:28px;line-height:1.15;font-weight:500;color:${v.text}">${esc(obsah.nadpis)}</h1>
      ${textNaHtml(obsah.text, brand)}
        <p style="margin:24px 0 0;font-family:${v.pismo};font-size:12.5px;line-height:1.55;color:${v.tlumeny}">${esc(proc)} <a href="${esc(odhlasitUrl)}" style="color:${v.tlumeny};text-decoration:underline">Odhlásit se z těchto e-mailů</a>.</p>
      </td></tr>
      <tr><td style="padding:22px 6px 4px;font-family:${v.pismo};font-size:12.5px;line-height:1.6;color:${v.tlumeny}">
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

/**
 * Obálka Toneráčku: azurová hlavička s názvem, maskotem a podtitulem
 * (tagline), bílá karta s rámečkem a patička s logem, sloganem a kontakty.
 * Stejná stavba jako potvrzení objednávky a další e-maily webu.
 */
function obalkaToneracek({ brand, issuer, obsah, proc, odhlasitUrl }) {
  const v = VZHLED_TONERACEK;
  const b = barvy(brand);
  const web = String(brand.url ?? '').replace(/\/$/, '');
  const maskot = brand.logo_mark_url
    ? `<img src="${esc(brand.logo_mark_url)}" alt="" width="86" style="display:block;width:86px;height:auto;margin:10px auto 0;border:0;outline:none">`
    : '';
  const logoPaticky = brand.logo_wordmark_url
    ? `<img src="${esc(brand.logo_wordmark_url)}" alt="${esc(brand.name)}" width="240" style="display:block;width:240px;max-width:100%;height:auto;margin:0 auto 8px;border:0;outline:none">`
    : `<div style="font-size:18px;font-weight:700;color:${v.text}">${esc(brand.name)}</div>`;
  const kontakty = kontaktyHtml(brand, b.akcent);
  const kicker = obsah.nadtitulek
    ? `<p style="margin:0 0 8px;font-family:${v.pismo};font-size:12px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:${b.akcent}">${esc(obsah.nadtitulek)}</p>`
    : '';

  return `${hlavickaHtml(obsah.predmet)}
<body style="margin:0;padding:0;background:${v.podklad};font-family:${v.pismo}">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${v.podklad}" style="background:${v.podklad};padding:32px 16px">
    <tr><td align="center">
    <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%">
      <tr><td align="center" bgcolor="${b.akcent}" style="background:${b.akcent};background-image:linear-gradient(135deg,${b.akcentText},${b.akcent},${b.akcentJasny});border-radius:14px 14px 0 0;padding:22px 32px;text-align:center">
        <a href="${esc(web || '#')}" style="text-decoration:none;display:inline-block"><span style="font-family:${v.pismo};font-size:28px;font-weight:700;color:#ffffff;letter-spacing:-0.5px">${esc(brand.name)}</span></a>
        ${maskot}
        ${brand.tagline ? `<div style="font-family:${v.pismo};font-size:16px;font-weight:600;color:${b.akcentSvetly};margin-top:8px">${esc(brand.tagline)}</div>` : ''}
      </td></tr>
      <tr><td bgcolor="${v.karta}" style="background:${v.karta};border:1px solid ${v.ramecek};border-top:none;border-radius:0 0 14px 14px;padding:28px 32px">
        ${kicker}
        <h1 style="margin:0 0 14px;font-family:${v.pismoNadpisu};font-size:24px;line-height:1.25;font-weight:700;color:${v.text}">${esc(obsah.nadpis)}</h1>
      ${textNaHtml(obsah.text, brand)}
        <p style="margin:26px 0 0;padding-top:16px;border-top:1px solid ${v.podklad};font-family:${v.pismo};font-size:12px;line-height:1.55;color:${v.jemny}">${esc(proc)} <a href="${esc(odhlasitUrl)}" style="color:${v.tlumeny};text-decoration:underline">Odhlásit se z těchto e-mailů</a>.</p>
      </td></tr>
      <tr><td align="center" style="text-align:center;padding:22px 0 8px;font-family:${v.pismo}">
        <a href="${esc(web || '#')}" style="text-decoration:none;display:inline-block">${logoPaticky}</a>
        ${brand.claim ? `<div style="font-size:13px;color:${v.tlumeny};margin-top:2px">${esc(brand.claim)}</div>` : ''}
        ${kontakty ? `<div style="font-size:12px;color:${v.jemny};margin-top:6px">${kontakty}</div>` : ''}
        <div style="font-size:11px;line-height:1.5;color:${v.jemny};margin-top:10px">${esc(radkaOdesilatele(brand, issuer))}</div>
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

/** Toneráček má účet a souhlasy přímo na kontaktu v CRM, ostatní e-shopy v crm_contact_shops (src/ucty-eshopu.js). */
const ESHOP_S_UCTEM_NA_KONTAKTU = 'toneracek';

/** Stav objednávky, která se nepočítá za nákup. */
const STORNO = 'Stornována';

/** Kdo u e-shopu nakoupil, a jeho registrované účty; `bezPletarek` vynechá každého s nesmazaným profilem pletařky. */
function zakazniciAUcty(sql, shopId, { bezPletarek }) {
  return sql`
    SELECT email, BOOL_AND(nahrany) AS nahrany, TRUE AS overeno FROM (
      SELECT LOWER(TRIM(o.email)) AS email, FALSE AS nahrany
        FROM shop_orders o
       WHERE o.shop_id = ${shopId} AND o.status <> ${STORNO} AND TRIM(o.email) LIKE '%_@_%'
      UNION ALL
      SELECT k.email, TRUE FROM emailing_kontakty k WHERE k.shop_id = ${shopId} AND k.objednavek > 0
      UNION ALL
      SELECT LOWER(TRIM(c.email)), FALSE
        FROM crm_contacts c
        JOIN shops s ON s.id = ${shopId} AND s.slug = ${ESHOP_S_UCTEM_NA_KONTAKTU}
       WHERE c.is_registered AND c.active AND TRIM(COALESCE(c.email, '')) LIKE '%_@_%'
      UNION ALL
      SELECT LOWER(TRIM(c.email)), FALSE
        FROM crm_contact_shops cs
        JOIN crm_contacts c ON c.id = cs.contact_id
        JOIN shops s ON s.id = cs.shop_id AND s.slug <> ${ESHOP_S_UCTEM_NA_KONTAKTU}
       WHERE cs.shop_id = ${shopId} AND cs.is_registered AND cs.active
         AND TRIM(COALESCE(c.email, '')) LIKE '%_@_%'
    ) x
    WHERE TRUE ${bezPletarek ? sql`AND NOT EXISTS (
      SELECT 1 FROM pletarky p JOIN crm_contacts pc ON pc.id = p.contact_id
       WHERE p.shop_id = ${shopId} AND p.profil_smazan_at IS NULL AND LOWER(TRIM(pc.email)) = x.email)` : sql``}
    GROUP BY email
    ORDER BY email`;
}

/**
 * Segmenty příjemců. `prijemci` vrací [{ email, overeno, nahrany }] bez
 * odhlášených (ty odečítá spustRozeslani), jeden řádek na adresu;
 * `nahrany` = adresa je jen z nahraného souboru (emailing_kontakty, migrace
 * 089), ne z objednávky nebo účtu v One SEIL.
 *
 * Komu smí obchodní sdělení (§ 7 zákona 480/2004 Sb.) hlídá obsluha při
 * výběru segmentu, nápověda to říká: se souhlasem vždy, zákazníkovi bez
 * souhlasu jen když při nákupu dostal možnost sdělení odmítnout.
 */
export const SEGMENTY = {
  pletarky: {
    popis: 'Pletařky, které spolupracují',
    napoveda: 'Pletařky a pletaři e-shopu ve stavu Spolupracuje s aktivním účtem, bez Nespolupracuje a bez profilů po lhůtě smazání.',
    proc: (brand) => `Tento e-mail dostávají pletařky a pletaři, kteří spolupracují s e-shopem ${brand.name}.`,
    async prijemci(sql, shopId, now = new Date()) {
      return sql`
        SELECT DISTINCT ON (LOWER(TRIM(c.email))) LOWER(TRIM(c.email)) AS email, (p.email_overen_at IS NOT NULL) AS overeno, FALSE AS nahrany
          FROM pletarky p
          JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
          JOIN crm_contacts c       ON c.id = p.contact_id
         WHERE p.shop_id = ${shopId} AND p.stav = 'spolupracuje' AND p.profil_smazan_at IS NULL
           AND p.smazat_po >= ${prazskeDatum(now)}::date
           AND cs.is_registered AND cs.active AND TRIM(COALESCE(c.email, '')) LIKE '%_@_%'
         ORDER BY LOWER(TRIM(c.email)), (p.email_overen_at IS NOT NULL) DESC`;
    },
  },
  zakaznici: {
    popis: 'Všichni zákazníci',
    napoveda: 'Kdo u e-shopu nakoupil: objednávky v One SEIL (bez stornovaných) a nahraní zákazníci s aspoň jednou objednávkou (Emailing → Publikum). '
      + 'Obchodní sdělení smí zákazníkovi jen se souhlasem, nebo když při nákupu dostal možnost je odmítnout (§ 7 odst. 3 zákona 480/2004 Sb.). '
      + 'Historickým zákazníkům bez souhlasu posílejte jen po rozhodnutí majitele.',
    proc: (brand) => `Tento e-mail dostáváte, protože jste nakupovali na ${hostitel(brand.url) || brand.name}.`,
    async prijemci(sql, shopId) {
      return sql`
        SELECT email, BOOL_AND(nahrany) AS nahrany, TRUE AS overeno FROM (
          SELECT LOWER(TRIM(o.email)) AS email, FALSE AS nahrany
            FROM shop_orders o
           WHERE o.shop_id = ${shopId} AND o.status <> ${STORNO} AND TRIM(o.email) LIKE '%_@_%'
          UNION ALL
          SELECT k.email, TRUE FROM emailing_kontakty k WHERE k.shop_id = ${shopId} AND k.objednavek > 0
        ) x
        GROUP BY email
        ORDER BY email`;
    },
  },
  zakaznici_a_ucty: {
    popis: 'Zákazníci a registrovaní, bez pletařek',
    napoveda: 'Kdo u e-shopu nakoupil (jako Všichni zákazníci) a všechny registrované účty e-shopu, i bez nákupu a bez souhlasu s novinkami. '
      + 'Bez pletařek a pletařů e-shopu (každý profil, který není smazaný), ti mají vlastní slevu. '
      + 'Registrovaným bez nákupu a bez souhlasu zásady e-shopu obchodní sdělení neslibují; segment vznikl na rozhodnutí majitele 23. 12. 2026.',
    proc: (brand) => `Tento e-mail dostáváte, protože jste nakupovali na ${hostitel(brand.url) || brand.name} nebo tam máte účet.`,
    prijemci: (sql, shopId) => zakazniciAUcty(sql, shopId, { bezPletarek: true }),
  },
  vsichni: {
    popis: 'Všichni: zákazníci, registrovaní i pletařky',
    napoveda: 'Kdo u e-shopu nakoupil (i bez registrace) a všechny registrované účty e-shopu včetně pletařek, i bez nákupu a bez souhlasu s novinkami. '
      + 'Registrovaným bez nákupu a bez souhlasu zásady e-shopu obchodní sdělení neslibují; segment vznikl na zadání majitele 29. 12. 2026.',
    proc: (brand) => `Tento e-mail dostáváte, protože jste nakupovali na ${hostitel(brand.url) || brand.name} nebo tam máte účet.`,
    prijemci: (sql, shopId) => zakazniciAUcty(sql, shopId, { bezPletarek: false }),
  },
  souhlas: {
    popis: 'Se souhlasem s novinkami',
    napoveda: 'Kdo dal souhlas se zasíláním novinek a nabídek: registrovaný účet e-shopu se zaškrtnutým souhlasem a nahrané kontakty se souhlasem (Emailing → Publikum). Kdo souhlas v účtu zrušil, mezi nimi není.',
    proc: (brand) => `Tento e-mail dostáváte, protože jste se přihlásili k odběru novinek ${hostitel(brand.url) || brand.name}.`,
    async prijemci(sql, shopId) {
      return sql`
        SELECT email, BOOL_AND(nahrany) AS nahrany, TRUE AS overeno FROM (
          SELECT LOWER(TRIM(c.email)) AS email, FALSE AS nahrany
            FROM crm_contacts c
            JOIN shops s ON s.id = ${shopId} AND s.slug = ${ESHOP_S_UCTEM_NA_KONTAKTU}
           WHERE c.is_registered AND c.active AND c.marketing_consent AND TRIM(COALESCE(c.email, '')) LIKE '%_@_%'
          UNION ALL
          SELECT LOWER(TRIM(c.email)), FALSE
            FROM crm_contact_shops cs
            JOIN crm_contacts c ON c.id = cs.contact_id
            JOIN shops s ON s.id = cs.shop_id AND s.slug <> ${ESHOP_S_UCTEM_NA_KONTAKTU}
           WHERE cs.shop_id = ${shopId} AND cs.is_registered AND cs.active AND cs.marketing_consent
             AND TRIM(COALESCE(c.email, '')) LIKE '%_@_%'
          UNION ALL
          SELECT k.email, TRUE FROM emailing_kontakty k WHERE k.shop_id = ${shopId} AND k.souhlas_at IS NOT NULL
        ) x
        GROUP BY email
        ORDER BY email`;
    },
  },
};

/**
 * Segmenty, které má smysl e-shopu nabízet: pletařky jen e-shopu, který
 * nějaké má (Dílna), zákazníci a souhlas všem. Vrací pole klíčů SEGMENTY;
 * `aktualni` (segment uložené rozesílky) v něm je vždy.
 */
export async function dostupneSegmenty(sql, shopId, aktualni = null) {
  const [{ pletarky }] = await sql`SELECT EXISTS (SELECT 1 FROM pletarky WHERE shop_id = ${shopId}) AS pletarky`;
  return Object.keys(SEGMENTY).filter((k) => k !== 'pletarky' || pletarky || k === aktualni);
}

/** Odhlášené adresy e-shopu jako množina. */
async function odhlaseneAdresy(sql, shopId) {
  const radky = await sql`SELECT email FROM rozesilky_adresy WHERE shop_id = ${shopId} AND odhlaseno_at IS NOT NULL`;
  return new Set(radky.map((r) => r.email));
}

/** Počty pro stránku rozesílky: kolik jich segment má, kolik je odhlášených, bez potvrzeného e-mailu a jen z nahraného souboru. */
export async function prehledPrijemcu(sql, shopId, segment, now = new Date()) {
  const seg = SEGMENTY[segment];
  if (!seg) return { celkem: 0, odhlaseno: 0, neovereno: 0, nahrano: 0, budou: 0 };
  const [vsichni, odhlasene] = await Promise.all([seg.prijemci(sql, shopId, now), odhlaseneAdresy(sql, shopId)]);
  const budou = vsichni.filter((p) => !odhlasene.has(p.email));
  return {
    celkem: vsichni.length,
    odhlaseno: vsichni.length - budou.length,
    neovereno: budou.filter((p) => !p.overeno).length,
    nahrano: budou.filter((p) => p.nahrany).length,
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

/** Začátek utm_content odkazů z rozesílky, za ním je její public_id. */
export const ZNACKA_ROZESILKY = 'rozesilka-';

/** Název kampaně do utm_campaign z předmětu: malá písmena bez diakritiky a spojovníky. */
export function nazevKampane(predmet) {
  return String(predmet ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '') || 'rozesilka';
}

/**
 * Adresa na web e-shopu s UTM značkami rozesílky; cizí adresa a odhlášení
 * beze změny. Zdroj, médium a kampaň napsané v textu mají přednost,
 * utm_content patří vždy One SEILu (podle něj se pozná rozesílka).
 */
function oznacAdresu(adresa, web, kampan) {
  let u;
  try {
    u = new URL(adresa);
  } catch {
    return adresa;
  }
  if (!/^https?:$/.test(u.protocol) || hostitel(u.href) !== hostitel(web) || /^\/(api\/)?odhlaseni\/?$/.test(u.pathname)) return adresa;
  const p = u.searchParams;
  if (!p.has('utm_source')) p.set('utm_source', 'email');
  if (!p.has('utm_medium')) p.set('utm_medium', 'email');
  if (!p.has('utm_campaign')) p.set('utm_campaign', kampan.nazev);
  p.set('utm_content', kampan.znacka);
  return u.toString();
}

/** UTM značky do všech odkazů hotového e-mailu (href v HTML, adresy v textu). Obrázky zůstanou. */
export function oznacOdkazy({ html, text }, web, kampan) {
  if (!kampan) return { html, text };
  return {
    html: html.replace(/href="([^"]+)"/g, (cele, h) => {
      const puvodni = h.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      const nova = oznacAdresu(puvodni, web, kampan);
      return nova === puvodni ? cele : `href="${esc(nova)}"`;
    }),
    text: text.replace(/https?:\/\/[^\s)]+/g, (a) => oznacAdresu(a, web, kampan)),
  };
}

/** Značky odkazů rozesílky; test má vlastní, ať se zkušební objednávka nepočítá. */
export const kampanRozesilky = (r, { test = false } = {}) => ({
  nazev: nazevKampane(r.predmet), znacka: `${test ? 'test-' : ''}${ZNACKA_ROZESILKY}${r.public_id}`,
});

/**
 * Zpráva pro sendEmailRozesilky: HTML, text a odkazy na odhlášení s tokenem
 * adresy. Založí řádek adresy, když ještě není (`sql` může být transakce).
 * `kampan` (kampanRozesilky) označí odkazy na web e-shopu.
 */
export async function sestavEmail({ sql, brand, issuer, obsah, proc, email, predmet = obsah.predmet, kampan = null }) {
  const token = await tokenAdresy(sql, brand.id, email);
  const web = String(brand.url).replace(/\/$/, '');
  const odhlasitUrl = `${web}/odhlaseni?t=${token}`;
  const odhlasitPost = `${web}/api/odhlaseni?t=${token}`;
  const { html, text } = oznacOdkazy({
    html: obalkaRozesilky({ brand, issuer, obsah, proc, odhlasitUrl }),
    text: prostyTextRozesilky({ brand, issuer, obsah, proc, odhlasitUrl }),
  }, web, kampan);
  return {
    brand, to: normalizujEmail(email), subject: predmet, html, text,
    odhlasitUrl, odhlasitPost,
  };
}

/**
 * Má web e-shopu stránku /odhlaseni a jednoklik /api/odhlaseni (shops.odhlaseni_na_webu,
 * migrace 089)? Bez nich odkaz na odhlášení v e-mailu nevede nikam, takže
 * rozesílka ani e-mail po objednávce nesmí odejít.
 */
export async function maOdhlaseniNaWebu(sql, shopId) {
  const [s] = await sql`SELECT odhlaseni_na_webu FROM shops WHERE id = ${shopId}`;
  return Boolean(s?.odhlaseni_na_webu);
}

export const ZPRAVA_BEZ_ODHLASENI = 'Web e-shopu zatím nemá stránku pro odhlášení z e-mailů';

export class ChybaRozesilky extends Error {
  constructor(kod, zprava) {
    super(zprava || kod);
    this.name = 'ChybaRozesilky';
    this.kod = kod;
  }
}

/** Testovací e-mail: stejný obsah, v předmětu „[Test]“, odhlášení příjemce neřeší. */
export async function posliTest(sql, { shopId, obsah, proc, adresa, kampan = null, odeslat = sendEmailRozesilky }) {
  const email = normalizujEmail(adresa);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ChybaRozesilky('adresa', 'Neplatná adresa pro test');
  const chyby = chybyObsahu(obsah);
  if (chyby.length) throw new ChybaRozesilky('obsah', chyby.join(' '));
  const brand = await shopBrand(shopId);
  const zprava = await sestavEmail({ sql, brand, issuer: await vystavovatel(sql), obsah, proc, email, predmet: `[Test] ${obsah.predmet}`, kampan });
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
    if (!(await maOdhlaseniNaWebu(tx, r.shop_id))) throw new ChybaRozesilky('bez-odhlaseni', ZPRAVA_BEZ_ODHLASENI);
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
      SELECT p.id, p.email, r.id AS rozesilka_id, r.public_id, r.shop_id, r.segment, r.predmet, r.nadtitulek, r.nadpis, r.text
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
        kampan: kampanRozesilky(p),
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
