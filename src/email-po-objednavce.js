/**
 * Automatický e-mail po objednávce (migrace 088, Marketing → Emailing →
 * Automatické e-maily).
 *
 * Zhruba měsíc po nákupu (`dni`, výchozí 30) dostane zákazník e-mail. Výchozí
 * text je podle e-shopu (vychoziPro): Dílna zve, ať se zákazník pochlubí, co
 * ze zboží vytvořil, Toneráček se ptá, jestli už nedochází náplň. Rozhodnutí majitele
 * Dílny z 13. 12. 2026: všem zákazníkům, kteří to v pokladně neodmítli
 * (§ 7 odst. 3 zákona 480/2004 Sb.), s odkazem na odhlášení v každém
 * e-mailu. Text upravuje obsluha ve stejném formátu jako rozesílky
 * (src/rozesilky.js), bez uloženého řádku platí VYCHOZI a e-mail je vypnutý.
 *
 * ## Komu
 *
 * Objednávka e-shopu se zapnutým e-mailem, která:
 *   • vznikla po posledním zapnutí (`zapnuto_od`), ať zapnutí nerozešle
 *     e-maily ke starým objednávkám, u kterých zákazník nemohl odmítnout;
 *   • je stará `dni` až `dni + OKNO_DNI` dní (starší, které nevyšly, už
 *     nikdy: třeba když zákazník dostal e-mail k jiné objednávce);
 *   • je Vyřízená a zásilka se nevrátila ani nezrušila;
 *   • není ze schválené nabídky (zakázka na míru: zákazník dostal hotový
 *     kus od pletařky, ne zboží, ze kterého by sám tvořil);
 *   • má adresu, která se neodhlásila a za posledních ROZESTUP_DNI dní
 *     tenhle e-mail nedostala (kdo nakupuje často, nedostane ho po každé
 *     objednávce).
 *
 * ## Kdy a jak
 *
 * Tik každých 15 minut, posílá se jen od OD_HODINY do DO_HODINY pražského
 * času, nejvýš DAVKA e-mailů za tik. Odeslání drží advisory lock na e-shop
 * a adresu (dvě objednávky téže adresy ani dva kontejnery při nasazení
 * nepošlou dva e-maily), pod ním podmínky ověří znovu a výsledek zapíše do
 * emaily_po_objednavce ve stejné transakci. Chyba se znovu nezkouší.
 */

import { getDb } from './db.js';
import { shopBrand } from './brand.js';
import { sendEmailRozesilky } from './email.js';
import { prazskyCas } from './prazsky-cas.js';
import { ZPRAVA_BEZ_ODHLASENI, chybyObsahu, maOdhlaseniNaWebu, sestavEmail } from './rozesilky.js';

export const DRUH = 'po_objednavce';
export const OKNO_DNI = 14;
export const ROZESTUP_DNI = 60;
export const OD_HODINY = 9;
export const DO_HODINY = 20;
export const DAVKA = 20;
const TIK_MS = 15 * 60_000;

/** První klíč advisory locku, jmenný prostor „e-mail po objednávce“ (52_001 vyřízení, 52_002 připomínka platby). */
const ZAMEK = 52_003;

/** Stavy zásilky, po kterých zboží k zákazníkovi nedorazilo (src/packeta.js). */
const ZASILKA_NEDORUCENA = ['cancelled', 'returned', 'posted back', 'rejected by recipient', 'reverse packet arrived'];

/** Výchozí text pro e-shop, který ho ještě neuložil (Dílna a e-shopy bez vlastního). */
export const VYCHOZI = Object.freeze({
  zapnuto: false,
  dni: 30,
  predmet: 'Pochlubíte se, co vám vzniklo?',
  nadtitulek: 'Z vaší dílny',
  nadpis: 'Co vám vzniklo pod rukama?',
  text: [
    'Dobrý den,',
    '',
    'je to zhruba měsíc, co jste u nás nakupovali. Doufáme, že se vám dobře plete a že už pod rukama vzniká něco krásného, nebo je to dokonce hotové.',
    '',
    'Moc rádi bychom to viděli. **Pošlete nám fotku svého výtvoru** odpovědí na tento e-mail. Může to být hotová čepice, rozpletený svetr i prvních pár řad na jehlicích.',
    '',
    '> Když napíšete, že můžeme, ukážeme vaši fotku i ostatním na našem webu nebo sociálních sítích. Bez vašeho svolení ji nikde nezveřejníme.',
    '',
    '[[Poslat fotku|mailto:{email}?subject=M%C5%AFj%20v%C3%BDtvor]]',
    '',
    'Chystáte další projekt? Přízi, návody i balíčky najdete na [našem webu]({web}).',
    '',
    'Děkujeme, že tvoříte s námi.',
    '**{eshop}**',
  ].join('\n'),
});

/**
 * Výchozí text Toneráčku: připomínka, že náplň může docházet. Zatím bez
 * jmenovitě objednaného zboží (personalizace je v plánu Emailingu).
 */
export const VYCHOZI_TONERACEK = Object.freeze({
  zapnuto: false,
  dni: 30,
  predmet: 'Nedochází vám už náplň?',
  nadtitulek: 'Připomínka náplně',
  nadpis: 'Ať vám náplň nedojde zrovna, když tisknete',
  text: [
    'Dobrý den,',
    '',
    'je to zhruba měsíc, co jste u nás objednali náplň do tiskárny. Podle toho, kolik tisknete, se může blížit chvíle, kdy začne docházet.',
    '',
    '**Znáte to: potřebujete rychle něco vytisknout a náplň je prázdná.** S jednou náhradní v zásobě se vám to nestane.',
    '',
    '!> Objednávky skladem odesíláme do 24 hodin. Registrovaní zákazníci mají slevu 5 % na všechno.',
    '',
    '[[Vybrat náplň|{web}/?utm_source=email&utm_medium=email&utm_campaign=pripominka-naplne]]',
    '',
    'Kód náplně najdete na staré kazetě. Registrovaní ho uvidí i ve svém účtu v [Moje objednávky]({web}/moje-objednavky?utm_source=email&utm_medium=email&utm_campaign=pripominka-naplne). Nevíte si rady? Odpovězte na tento e-mail a pomůžeme vám.',
    '',
    'Děkujeme, že tisknete s námi.',
    '**{eshop}**',
  ].join('\n'),
});

const VYCHOZI_PODLE_ESHOPU = Object.freeze({ toneracek: VYCHOZI_TONERACEK });

/** Výchozí nastavení e-shopu podle slugu. */
export const vychoziPro = (slug) => VYCHOZI_PODLE_ESHOPU[slug] ?? VYCHOZI;

export function jeCasPosilat(now = new Date()) {
  const { hodina } = prazskyCas(now);
  return hodina >= OD_HODINY && hodina < DO_HODINY;
}

/** Věta „proč tenhle e-mail přišel“ nad odkazem na odhlášení. */
export const procPoObjednavce = (brand) => `Tento e-mail posíláme zákazníkům e-shopu ${brand.name} jednou po nákupu.`;

/** Nastavení e-shopu: uložený řádek, nebo výchozí hodnoty e-shopu (vypnuto). */
export async function nastaveniPoObjednavce(sql, shopId) {
  const [r] = await sql`SELECT * FROM automaticke_emaily WHERE shop_id = ${shopId} AND druh = ${DRUH}`;
  if (r) return { ...r, ulozeno: true };
  const [shop] = await sql`SELECT slug FROM shops WHERE id = ${shopId}`;
  return { ...vychoziPro(shop?.slug), shop_id: shopId, druh: DRUH, zapnuto_od: null, ulozeno: false };
}

/**
 * Uloží nastavení. Zapnutí (z vypnutého) nastaví zapnuto_od na teď, vypnutí
 * ho nechá být (e-mail se podle něj řídí jen zapnutý). Zapnout jde jen
 * s úplným textem. Vrací uložený řádek.
 */
export async function ulozNastaveni(sql, shopId, { zapnuto, dni, obsah }, { userId = null, now = new Date() } = {}) {
  const pocetDni = Math.round(Number(dni));
  if (!Number.isInteger(pocetDni) || pocetDni < 7 || pocetDni > 120) throw new RangeError('Počet dní musí být od 7 do 120');
  if (zapnuto && chybyObsahu(obsah).length) throw new RangeError('Zapnout jde jen s vyplněným předmětem, nadpisem a textem');
  if (zapnuto && !(await maOdhlaseniNaWebu(sql, shopId))) throw new RangeError(ZPRAVA_BEZ_ODHLASENI);
  const [r] = await sql`
    INSERT INTO automaticke_emaily (shop_id, druh, zapnuto, zapnuto_od, dni, predmet, nadtitulek, nadpis, text, upraveno_at, upravil)
    VALUES (${shopId}, ${DRUH}, ${Boolean(zapnuto)}, ${zapnuto ? now : null}, ${pocetDni},
            ${obsah.predmet}, ${obsah.nadtitulek}, ${obsah.nadpis}, ${obsah.text}, NOW(), ${userId})
    ON CONFLICT (shop_id, druh) DO UPDATE SET
      zapnuto = EXCLUDED.zapnuto,
      zapnuto_od = CASE WHEN EXCLUDED.zapnuto AND NOT automaticke_emaily.zapnuto THEN EXCLUDED.zapnuto_od
                        ELSE automaticke_emaily.zapnuto_od END,
      dni = EXCLUDED.dni, predmet = EXCLUDED.predmet, nadtitulek = EXCLUDED.nadtitulek,
      nadpis = EXCLUDED.nadpis, text = EXCLUDED.text, upraveno_at = NOW(), upravil = EXCLUDED.upravil
    RETURNING *`;
  return r;
}

/**
 * Objednávky, kterým je čas poslat e-mail. Podmínky viz hlavička. `shopId`
 * a `orderId` zúží výběr (testy, kontrola pod zámkem).
 */
export async function najdiKOdeslani(sql, { now = new Date(), shopId = null, orderId = null, limit = DAVKA } = {}) {
  return sql`
    SELECT o.id, o.order_number, o.shop_id, LOWER(TRIM(o.email)) AS email, o.created_at
      FROM shop_orders o
      JOIN automaticke_emaily a ON a.shop_id = o.shop_id AND a.druh = ${DRUH} AND a.zapnuto AND a.zapnuto_od IS NOT NULL
      -- Bez stránky pro odhlášení na webu (migrace 089) neodejde ani už zapnutý e-mail.
      JOIN shops s ON s.id = o.shop_id AND s.odhlaseni_na_webu
     WHERE o.status = 'Vyřízena'
       AND TRIM(o.email) LIKE '%_@_%'
       AND o.created_at >= a.zapnuto_od
       AND o.created_at <= ${now}::timestamptz - make_interval(days => a.dni)
       AND o.created_at >  ${now}::timestamptz - make_interval(days => a.dni + ${OKNO_DNI})
       AND o.packet_status <> ALL(${ZASILKA_NEDORUCENA}::text[])
       ${shopId ? sql`AND o.shop_id = ${shopId}` : sql``}
       ${orderId ? sql`AND o.id = ${orderId}` : sql``}
       AND NOT EXISTS (SELECT 1 FROM emaily_po_objednavce e WHERE e.order_id = o.id)
       AND NOT EXISTS (SELECT 1 FROM nabidky n WHERE n.shop_order_id = o.id)
       AND NOT EXISTS (
         SELECT 1 FROM rozesilky_adresy r
          WHERE r.shop_id = o.shop_id AND r.email = LOWER(TRIM(o.email)) AND r.odhlaseno_at IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM emaily_po_objednavce e
          WHERE e.shop_id = o.shop_id AND LOWER(e.email) = LOWER(TRIM(o.email)) AND e.stav = 'odeslano'
            AND e.created_at > ${now}::timestamptz - make_interval(days => ${ROZESTUP_DNI}))
     ORDER BY o.created_at, o.id
     LIMIT ${limit}`;
}

/**
 * Pošle e-mail k jedné objednávce. Pod zámkem adresy znovu ověří podmínky.
 * Vrací { vysledek: 'odeslano' | 'preskoceno' | 'chyba', chyba? }.
 */
export async function odesliPoObjednavce(sql, kandidat, { now = new Date(), odeslat = sendEmailRozesilky, issuer = {} } = {}) {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ZAMEK}, hashtext(${`${kandidat.shop_id}:${kandidat.email}`}))`;
    const [porad] = await najdiKOdeslani(tx, { now, shopId: kandidat.shop_id, orderId: kandidat.id, limit: 1 });
    if (!porad) return { vysledek: 'preskoceno' };

    const zapis = (stav, { chyba = '', resendId = '' } = {}) => tx`
      INSERT INTO emaily_po_objednavce (order_id, shop_id, email, stav, chyba, resend_id, created_at)
      VALUES (${porad.id}, ${porad.shop_id}, ${porad.email}, ${stav}, ${String(chyba).slice(0, 500)}, ${resendId}, ${now})`;
    try {
      const nastaveni = await nastaveniPoObjednavce(tx, porad.shop_id);
      const brand = await shopBrand(porad.shop_id);
      const zprava = await sestavEmail({ sql: tx, brand, issuer, obsah: nastaveni, proc: procPoObjednavce(brand), email: porad.email });
      const { id } = await odeslat(zprava);
      await zapis('odeslano', { resendId: id || '' });
      return { vysledek: 'odeslano' };
    } catch (err) {
      await zapis('chyba', { chyba: err.message });
      return { vysledek: 'chyba', chyba: err.message };
    }
  });
}

let bezi = false;

/** Jeden průchod. Závislosti jdou podstrčit kvůli testům. */
export async function tikPoObjednavce(log, {
  sql = getDb(), now = new Date(), odeslat = sendEmailRozesilky, shopId = null, pauzaMs = 600,
} = {}) {
  if (bezi) return { preskoceno: 'bezi' };
  if (!jeCasPosilat(now)) return { preskoceno: 'mimo-cas' };
  bezi = true;
  try {
    const kandidati = await najdiKOdeslani(sql, { now, shopId });
    if (!kandidati.length) return { kandidatu: 0, odeslane: [] };
    const [issuer] = await sql`SELECT name, ico, address, city, zip FROM company_settings LIMIT 1`;
    const odeslane = [];
    for (const k of kandidati) {
      const v = await odesliPoObjednavce(sql, k, { now, odeslat, issuer: issuer || {} });
      if (v.vysledek === 'odeslano') odeslane.push(k.order_number);
      else if (v.vysledek === 'chyba') log?.error?.({ order: k.order_number, chyba: v.chyba }, 'E-mail po objednávce neodešel');
      if (pauzaMs && v.vysledek !== 'preskoceno') await new Promise((res) => setTimeout(res, pauzaMs));
    }
    if (odeslane.length) log?.info?.({ objednavky: odeslane }, 'E-maily po objednávce odeslány');
    return { kandidatu: kandidati.length, odeslane };
  } finally {
    bezi = false;
  }
}

export function startPoObjednavceScheduler(log) {
  const tik = () => tikPoObjednavce(log).catch((err) => log?.error?.({ err }, 'e-mail po objednávce tick error'));
  setTimeout(tik, 180_000);
  setInterval(tik, TIK_MS);
}

/** Přehled pro stránku: odesláno a chyb za 30 dní, posledních 20 záznamů, kolik čeká na řadu. */
export async function prehledPoObjednavce(sql, shopId, { now = new Date() } = {}) {
  const [pocty] = await sql`
    SELECT COUNT(*) FILTER (WHERE stav = 'odeslano')::int AS odeslano,
           COUNT(*) FILTER (WHERE stav = 'chyba')::int AS chyb
      FROM emaily_po_objednavce
     WHERE shop_id = ${shopId} AND created_at > ${now}::timestamptz - INTERVAL '30 days'`;
  const posledni = await sql`
    SELECT e.order_id, o.order_number, e.email, e.stav, e.chyba, e.created_at
      FROM emaily_po_objednavce e
      LEFT JOIN shop_orders o ON o.id = e.order_id
     WHERE e.shop_id = ${shopId}
     ORDER BY e.created_at DESC
     LIMIT 20`;
  return { ...pocty, posledni };
}
