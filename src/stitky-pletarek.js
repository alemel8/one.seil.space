// Štítky Zásilkovny na kartě pletařky v CRM (migrace 101): balík s přízí
// a materiálem od e-shopu pletařce (rozhodnutí majitele 21. 12. 2026; balík
// od pletařky zákazníkovi dává objednávka z nabídky). Zásilka jde od
// odesílatele e-shopu pletařky (Dílna), bez dobírky. Příjemce a výdejní místo
// formulář předvyplní z profilu pletařky (vychoziHodnotyStitku), obsluha je
// smí přepsat; místo vždy z mapy Zásilkovny. PDF jako u přijatých objednávek
// (A6 na šířku, otevře se v novém okně).
//
// Zakázka (poptávka, u které je pletařka vybraná, poptavky_pletarky.stav =
// 'vybrana', jen s právem k Poptávkám a v rozsahu uživatele, rozsahPoptavek,
// jako karta Oslovení) jen spojí štítek s poptávkou a dá mu číslo objednávky
// u Zásilkovny; příjemce nemění.
//
// Souběh a jistota: řádek vzniká před voláním Zásilkovny (stav podava_se)
// s jednorázovým klíčem formuláře, takže dvojí odeslání druhou zásilku
// nezaloží. Odmítnutí Zásilkovnou řádek smaže, nejistý výsledek (odpověď
// nepřišla) ho nechá jako nejista: jestli zásilka vznikla, ukáže klientská
// sekce Zásilkovny podle čísla objednávky, záznam pak člověk zahodí (zůstane
// skrytý jako zahozena a drží své číslo). Vzniklá zásilka se ze záznamu
// nikdy nesmaže. Volání Zásilkovny neběží v transakci ani pod zámkem řádku.
//
// Osobní údaje: do logu jen id, nikdy jméno, e-mail ani telefon.

import { randomUUID } from 'node:crypto';
import { PRAVO_POPTAVKY, platnyEmail, radek, rozsahPoptavek } from './poptavky.js';
import { ChybaZasilky, fetchPacketLabelPdf, fetchPacketStatus, otocStitekNaSirku, vytvorZasilku, zrusZasilku } from './packeta.js';

export const LIMITY_STITKU = Object.freeze({
  jmeno: 100, prijmeni: 100, email: 254, telefon: 50, mistoId: 12, mistoNazev: 300,
  hodnotaMax: 1_000_000, hmotnostMax: 30,
});

/** Výchozí hmotnost v kg: svetr nebo šála s obalem. */
export const VYCHOZI_HMOTNOST = 1;

/** Formát PDF ze Zásilkovny: stránka A6 (na šířku ji otočí pdfStitku). */
export const FORMAT_STITKU = 'A6 on A6';

/** Za jak dlouho se rozběhnuté podání (stav podava_se) považuje za nejisté: server mezitím spadl. */
const PODAVANI_NEJISTE_PO_MS = 2 * 60_000;

export const STAVY_STITKU = Object.freeze([
  ['podava_se', 'Zakládá se'],
  ['vytvorena', 'Vytvořena'],
  ['nejista', 'Nejisté'],
  ['zrusena', 'Zrušena'],
  ['zahozena', 'Zahozena'],
]);

/** Stavy štítku, se kterým příze k pletařce jde nebo může jít. Zrušený a zahozený se nepočítá. */
export const STAVY_PLATNEHO_STITKU = Object.freeze(['podava_se', 'vytvorena', 'nejista']);

/**
 * Výchozí formulář štítku: příjemcem je pletařka. Jméno, příjmení a telefon
 * z účtu e-shopu (jinak z kontaktu, jak je dává pletarkaDetail), e-mail
 * z kontaktu, výdejní místo z profilu, jen když je platné.
 */
export function vychoziHodnotyStitku(p = {}) {
  const mistoId = radek(p.vydejni_misto_id);
  const mistoNazev = radek(p.vydejni_misto);
  const misto = new RegExp(`^\\d{1,${LIMITY_STITKU.mistoId}}$`).test(mistoId) && mistoNazev;
  return {
    jmeno: radek(p.jmeno), prijmeni: radek(p.prijmeni), email: radek(p.email), telefon: radek(p.telefon),
    misto_id: misto ? mistoId : '', misto_nazev: misto ? mistoNazev : '',
    hmotnost: VYCHOZI_HMOTNOST,
  };
}

/** Nový jednorázový klíč formuláře. */
export const novyKlic = () => randomUUID();

/** Rozběhnuté podání, které už nedoběhne (server spadl během volání)? */
export function jeNejisty(stitek, now = new Date()) {
  if (stitek.stav === 'nejista') return true;
  return stitek.stav === 'podava_se' && now - new Date(stitek.created_at) > PODAVANI_NEJISTE_PO_MS;
}

/**
 * Označení odesílatele u Zásilkovny pro e-shop: host adresy e-shopu bez www
 * („dilnavlnenka.cz“, „toneracek.cz“). Stejné mají weby e-shopů v createPacket
 * (pole eshop), takže zásilky i jejich vyúčtování spadnou k témuž odesílateli.
 */
export function odesilatelEshopu(shop) {
  try {
    return new URL(String(shop?.url ?? '')).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Číslo objednávky pro Zásilkovnu z čísla poptávky: jen písmena a číslice
 * (PacketAttributes.number je „1-36 alphanumeric“), pořadí od druhého
 * štítku téže poptávky za S. Prázdné, když z čísla nic nezbude.
 */
export function cisloProZasilkovnu(cisloPoptavky, poradi = 1) {
  const zaklad = String(cisloPoptavky ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (!zaklad) return '';
  const pripona = poradi > 1 ? `S${poradi}` : '';
  return zaklad.slice(0, 36 - pripona.length) + pripona;
}

/** Číslo z formuláře (desetinná čárka i tečka, mezery v tisících), jinak NaN. */
function cislo(hodnota) {
  const s = radek(hodnota).replace(/\s+/g, '').replace(',', '.');
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

const TELEFON = /^\+?[\d\s()/-]{9,}$/;

/**
 * Údaje štítku z formuláře: { udaje } nebo { chyba: kód }.
 * Kódy: klic, dlouhe, jmeno, kontakt, email, telefon, misto, hodnota, hmotnost.
 */
export function udajeStitkuZFormulare(b = {}) {
  const u = {
    klic: radek(b.klic),
    poptavka_id: radek(b.poptavka_id),
    jmeno: radek(b.jmeno), prijmeni: radek(b.prijmeni),
    email: radek(b.email), telefon: radek(b.telefon),
    misto_id: radek(b.misto_id), misto_nazev: radek(b.misto_nazev),
  };
  if (!/^[0-9a-f-]{16,64}$/i.test(u.klic)) return { chyba: 'klic' };
  const L = LIMITY_STITKU;
  if (u.jmeno.length > L.jmeno || u.prijmeni.length > L.prijmeni || u.email.length > L.email
    || u.telefon.length > L.telefon || u.misto_nazev.length > L.mistoNazev || u.poptavka_id.length > 64) return { chyba: 'dlouhe' };
  if (!u.jmeno || !u.prijmeni) return { chyba: 'jmeno' };
  if (!u.email && !u.telefon) return { chyba: 'kontakt' };
  if (u.email && !platnyEmail(u.email)) return { chyba: 'email' };
  if (u.telefon && !(TELEFON.test(u.telefon) && u.telefon.replace(/\D/g, '').length >= 9)) return { chyba: 'telefon' };
  if (!new RegExp(`^\\d{1,${L.mistoId}}$`).test(u.misto_id) || !u.misto_nazev) return { chyba: 'misto' };
  const hodnota = cislo(b.hodnota);
  if (!(hodnota > 0 && hodnota <= L.hodnotaMax)) return { chyba: 'hodnota' };
  const hmotnost = cislo(b.hmotnost);
  if (!(hmotnost > 0 && hmotnost <= L.hmotnostMax)) return { chyba: 'hmotnost' };
  return {
    udaje: { ...u, hodnota: Math.round(hodnota * 100) / 100, hmotnost: Math.ceil(hmotnost * 1000) / 1000 },
  };
}

/**
 * Zakázky pletařky ke štítku: poptávky (ne zrušené), u kterých je vybraná,
 * v rozsahu uživatele. Bez práva k Poptávkám prázdné. Jméno zákazníka
 * (z fakturace objednávky, bez objednávky z poptávky) jen do popisku volby.
 */
export async function zakazkyProStitek(sql, pletarkaId, user) {
  if (!user?.can?.(PRAVO_POPTAVKY)) return [];
  const radky = await sql`
    SELECT p.id, p.cislo, p.stav, p.jmeno AS poptavka_jmeno, p.email AS poptavka_email, p.telefon AS poptavka_telefon,
           so.first_name, so.last_name, so.email AS order_email, so.phone AS order_phone, so.total_price
      FROM poptavky_pletarky o
      JOIN poptavky p ON p.id = o.poptavka_id
      LEFT JOIN shop_orders so ON so.id = p.shop_order_id
     WHERE o.pletarka_id = ${String(pletarkaId)} AND o.stav = 'vybrana' AND p.stav <> 'zrusena'
       AND ${rozsahPoptavek(sql, user)}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 100
  `;
  return radky.map((r) => {
    const cele = radek(r.poptavka_jmeno).includes('@') ? '' : radek(r.poptavka_jmeno);
    const [krestni = '', ...zbytek] = cele.split(/\s+/).filter(Boolean);
    const objednavka = Boolean(r.first_name || r.last_name);
    return {
      id: r.id, cislo: r.cislo, stav: r.stav,
      jmeno: objednavka ? radek(r.first_name) : krestni,
      prijmeni: objednavka ? radek(r.last_name) : zbytek.join(' '),
      email: radek(r.order_email || r.poptavka_email),
      telefon: radek(r.order_phone || r.poptavka_telefon),
      hodnota: r.total_price != null && Number(r.total_price) > 0 ? Number(r.total_price) : null,
    };
  });
}

/**
 * Štítky pletařky od nejnovějšího, s číslem poptávky (odkaz jen s právem,
 * rozhodne šablona). Zahozené záznamy ne: jsou jen pojistkou čísla objednávky.
 */
export async function stitkyPletarky(sql, pletarkaId) {
  return sql`
    SELECT s.id, s.public_id, s.poptavka_id, s.cislo, s.jmeno, s.prijmeni, s.misto_id, s.misto_nazev,
           s.hodnota, s.hmotnost, s.stav, s.packet_id, s.barcode, s.chyba, s.created_at, s.vytvorena_at, s.zrusena_at,
           p.cislo AS poptavka_cislo
      FROM pletarky_stitky s
      LEFT JOIN poptavky p ON p.id = s.poptavka_id
     WHERE s.pletarka_id = ${String(pletarkaId)} AND s.stav <> 'zahozena'
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT 200
  `;
}

/**
 * Založí zásilku a záznam štítku. Vrací:
 *  { ok: true, stitek } – zásilka vznikla;
 *  { nejiste: true, stitek } – odpověď nepřišla, záznam zůstal jako nejista;
 *  { duplicitni: true } – tentýž formulář už odešel (klíč), nic nového;
 *  { chyba: kód, zprava? } – nic nevzniklo. Kódy: nenalezena, profil-smazan,
 *    odesilatel, heslo, zakazka, zasilkovna (zprava = text Zásilkovny).
 */
export async function vytvorStitek(sql, { pletarkaId, udaje, user, fetchImpl, env = process.env, log = null }) {
  const [p] = await sql`
    SELECT pl.id, pl.shop_id, pl.profil_smazan_at, s.url
      FROM pletarky pl
      LEFT JOIN shops s ON s.id = pl.shop_id
     WHERE pl.id = ${String(pletarkaId)}
  `;
  if (!p) return { chyba: 'nenalezena' };
  if (p.profil_smazan_at) return { chyba: 'profil-smazan' };
  const odesilatel = odesilatelEshopu(p);
  if (!odesilatel) return { chyba: 'odesilatel' };
  if (!String(env.PACKETA_API_PASSWORD ?? '').trim()) return { chyba: 'heslo' };

  let poptavka = null;
  if (udaje.poptavka_id) {
    [poptavka] = user?.can?.(PRAVO_POPTAVKY) ? await sql`
      SELECT p.id, p.cislo
        FROM poptavky_pletarky o
        JOIN poptavky p ON p.id = o.poptavka_id
       WHERE o.pletarka_id = ${p.id} AND o.poptavka_id = ${udaje.poptavka_id} AND o.stav = 'vybrana'
         AND p.stav <> 'zrusena' AND ${rozsahPoptavek(sql, user)}
    ` : [];
    if (!poptavka) return { chyba: 'zakazka' };
  }

  // Záznam před voláním Zásilkovny. Číslo objednávky u Zásilkovny (number,
  // jen písmena a číslice, nejvýš 36 znaků): číslo poptávky bez pomlčky
  // (POP26-0003 → POP260003, druhý štítek téže poptávky POP260003S2), bez
  // zakázky PLET<id>. Pořadí jen roste: počítá se pod zámkem poptávky
  // z nejvyššího dosavadního a zahozené záznamy své číslo drží. Uvolní ho jen
  // řádek smazaný po odmítnutí, a taková zásilka u Zásilkovny nevznikla.
  const stitek = await sql.begin(async (tx) => {
    if (poptavka) {
      await tx`SELECT 1 FROM poptavky WHERE id = ${poptavka.id} FOR NO KEY UPDATE`;
      // Mezi čtením výš a zámkem mohla obsluha výběr vrátit, pletařku vyměnit nebo poptávku zrušit:
      // balík s přízí by šel té, která už zakázku nemá.
      const [vybrana] = await tx`
        SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${poptavka.id} AND pletarka_id = ${p.id} AND stav = 'vybrana'
      `;
      if (!vybrana) return { chyba: 'zakazka' };
    }
    // Profil, který se mezitím smazal, by jinak dostal zpátky štítek se jménem a telefonem.
    const [profil] = await tx`SELECT 1 FROM pletarky WHERE id = ${p.id} AND profil_smazan_at IS NULL FOR SHARE`;
    if (!profil) return { chyba: 'profil-smazan' };
    const [r] = await tx`
      INSERT INTO pletarky_stitky (pletarka_id, shop_id, poptavka_id, klic, odesilatel, jmeno, prijmeni, email, telefon,
                                   misto_id, misto_nazev, hodnota, hmotnost, created_by)
      VALUES (${p.id}, ${p.shop_id}, ${poptavka?.id ?? null}, ${udaje.klic}, ${odesilatel}, ${udaje.jmeno}, ${udaje.prijmeni},
              ${udaje.email}, ${udaje.telefon}, ${udaje.misto_id}, ${udaje.misto_nazev}, ${udaje.hodnota}, ${udaje.hmotnost},
              ${Number.isInteger(user?.id) ? user.id : null})
      ON CONFLICT (klic) DO NOTHING
      RETURNING id, public_id
    `;
    if (!r) return null;
    let cisloZasilky = `PLET${r.id}`;
    let poradi = null;
    if (poptavka) {
      [{ poradi }] = await tx`SELECT COALESCE(max(poradi), 0)::int + 1 AS poradi FROM pletarky_stitky WHERE poptavka_id = ${poptavka.id}`;
      cisloZasilky = cisloProZasilkovnu(poptavka.cislo, poradi) || cisloZasilky;
    }
    await tx`UPDATE pletarky_stitky SET cislo = ${cisloZasilky}, poradi = ${poradi} WHERE id = ${r.id}`;
    return { ...r, cislo: cisloZasilky };
  });
  if (!stitek) return { duplicitni: true };
  if (stitek.chyba) return stitek;

  let z;
  try {
    z = await vytvorZasilku({
      cislo: stitek.cislo, jmeno: udaje.jmeno, prijmeni: udaje.prijmeni, email: udaje.email, telefon: udaje.telefon,
      mistoId: udaje.misto_id, hodnota: udaje.hodnota, hmotnost: udaje.hmotnost, odesilatel,
    }, fetchImpl ? { fetchImpl } : {});
  } catch (err) {
    if (err instanceof ChybaZasilky && err.nejiste) {
      await sql`UPDATE pletarky_stitky SET stav = 'nejista', chyba = ${err.message.slice(0, 500)} WHERE id = ${stitek.id}`;
      log?.warn({ pletarka: p.id, stitek: stitek.id, err: err.message }, 'štítek pletařky: nejistý výsledek');
      return { nejiste: true, stitek };
    }
    // Odmítnutí Zásilkovnou, nebo chyba ještě před odesláním: zásilka nevznikla.
    await sql`DELETE FROM pletarky_stitky WHERE id = ${stitek.id} AND stav = 'podava_se'`;
    if (err instanceof ChybaZasilky) {
      log?.warn({ pletarka: p.id, err: err.message, pole: err.pole.map((x) => x.nazev) }, 'štítek pletařky: Zásilkovna odmítla');
      return { chyba: 'zasilkovna', zprava: popisOdmitnuti(err) };
    }
    throw err;
  }

  // Zásilka vznikla: od teď se záznam nesmaže, ani když zápis selže. Zkusí se
  // ještě jednou; když nevyjde ani to, zůstane podava_se a za dvě minuty se
  // ukáže jako nejistý (ID zásilky je v logu).
  const zapis = () => sql`
    UPDATE pletarky_stitky SET stav = 'vytvorena', packet_id = ${z.id}, barcode = ${z.barcode}, vytvorena_at = NOW(), chyba = ''
     WHERE id = ${stitek.id}
  `;
  try {
    await zapis().catch(() => zapis());
  } catch (err) {
    log?.error({ pletarka: p.id, stitek: stitek.id, packetId: z.id, barcode: z.barcode, err: err.message },
      'štítek pletařky: zásilka vznikla, ale záznam se nepodařilo uložit');
    return { nejiste: true, stitek };
  }
  log?.info({ pletarka: p.id, stitek: stitek.id, poptavka: poptavka?.id ?? null, packetId: z.id, userId: user?.id ?? null },
    'štítek pletařky: zásilka vytvořena');
  return { ok: true, stitek: { ...stitek, packet_id: z.id, barcode: z.barcode } };
}

/** Názvy polí Zásilkovny řečí formuláře. */
const POLE_ZASILKOVNY = {
  addressId: 'výdejní místo', name: 'jméno', surname: 'příjmení', email: 'e-mail', phone: 'telefon',
  value: 'hodnota zásilky', weight: 'hmotnost', eshop: 'odesílatel', number: 'číslo zásilky',
};

/** Text odmítnutí pro obsluhu: vadná pole, nebo text Zásilkovny. */
export function popisOdmitnuti(err) {
  const pole = (err.pole || []).map((x) => `${POLE_ZASILKOVNY[x.nazev] || x.nazev}: ${x.text}`);
  return (pole.length ? pole.join('; ') : err.message).slice(0, 500);
}

/** Štítek pletařky podle veřejného ID (nebo čísla řádku), jinak null. */
async function najdiStitek(db, pletarkaId, stitekId, { zamknout = false } = {}) {
  const sid = String(stitekId ?? '');
  const [s] = await db`
    SELECT id, public_id, stav, packet_id, barcode, created_at
      FROM pletarky_stitky
     WHERE pletarka_id = ${String(pletarkaId)}
       AND ${/^\d+$/.test(sid) ? db`id = ${Number(sid)}` : db`public_id = ${sid}`}
     ${zamknout ? db`FOR UPDATE` : db``}
  `;
  return s ?? null;
}

/** PDF štítku (A6 na šířku, `naSirku: false` = otočit nešlo). null = štítek není, nebo zásilka nevznikla či je zrušená. */
export async function pdfStitku(sql, pletarkaId, stitekId, { fetchImpl } = {}) {
  const s = await najdiStitek(sql, pletarkaId, stitekId);
  if (!s || s.stav !== 'vytvorena') return null;
  const stitek = otocStitekNaSirku(await fetchPacketLabelPdf(s.packet_id, FORMAT_STITKU, { fetchImpl }));
  return { ...stitek, barcode: s.barcode || `Z${s.packet_id}` };
}

/**
 * Je zásilka u Zásilkovny zrušená? true / false, null = nejde zjistit.
 * Rozhoduje po chybě cancelPacket: požadavek mohl projít a ztratit se jen
 * odpověď, nebo zásilku mezitím zrušilo souběžné kliknutí.
 */
async function zasilkaZrusena(packetId, fetchImpl) {
  try {
    return (await fetchPacketStatus(packetId, fetchImpl ? { fetchImpl } : {})).codeText === 'cancelled';
  } catch {
    return null;
  }
}

/**
 * Zruší zásilku u Zásilkovny a označí štítek jako zrušený. Vrací { ok } nebo
 * { chyba: nenalezen | stav | nejde-zrusit | zasilkovna | nejiste }.
 * Volání Zásilkovny běží mimo transakci (žádný zámek na desítky sekund);
 * zápis platí jen pro štítek, který je pořád vytvorena, takže souběžné
 * zrušení nic nezdvojí. Po chybě rozhodne stav zásilky u Zásilkovny:
 * zrušená se zapíše jako zrušená, nezjistitelný stav vrátí nejiste.
 */
export async function zrusitStitek(sql, pletarkaId, stitekId, { uzivatelId = null, fetchImpl, log = null } = {}) {
  const s = await najdiStitek(sql, pletarkaId, stitekId);
  if (!s) return { chyba: 'nenalezen' };
  if (s.stav !== 'vytvorena') return { chyba: 'stav' };
  try {
    await zrusZasilku(s.packet_id, fetchImpl ? { fetchImpl } : {});
  } catch (err) {
    const zrusena = await zasilkaZrusena(s.packet_id, fetchImpl);
    if (zrusena !== true) {
      log?.warn({ pletarka: String(pletarkaId), stitek: s.id, err: err.message, stavZjisten: zrusena !== null },
        'štítek pletařky: zrušení zásilky selhalo');
      if (err.nejdeZrusit) return { chyba: 'nejde-zrusit' };
      return { chyba: zrusena === null ? 'nejiste' : 'zasilkovna' };
    }
  }
  await sql`
    UPDATE pletarky_stitky SET stav = 'zrusena', zrusena_at = NOW(), zrusil = ${uzivatelId}
     WHERE id = ${s.id} AND stav = 'vytvorena'
  `;
  log?.info({ pletarka: String(pletarkaId), stitek: s.id, packetId: s.packet_id }, 'štítek pletařky: zásilka zrušena');
  return { ok: true };
}

/**
 * Zahodí záznam s nejistým výsledkem (obsluha v klientské sekci Zásilkovny
 * zjistila, že zásilka nevznikla, nebo ji tam zrušila). Jiný stav nezahodí.
 * Řádek zůstává jako zahozena (v seznamu skrytý), ať jeho číslo objednávky
 * nedostane další štítek téže zakázky.
 */
export async function zahoditStitek(sql, pletarkaId, stitekId, { uzivatelId = null, now = new Date() } = {}) {
  return sql.begin(async (tx) => {
    const s = await najdiStitek(tx, pletarkaId, stitekId, { zamknout: true });
    if (!s) return { chyba: 'nenalezen' };
    if (!jeNejisty(s, now)) return { chyba: 'stav' };
    await tx`UPDATE pletarky_stitky SET stav = 'zahozena', zahozena_at = NOW(), zahodil = ${uzivatelId} WHERE id = ${s.id}`;
    return { ok: true };
  });
}
