// Souhlas pletařky s Podmínkami spolupráce, platnost její nabídky a dohoda
// o ceně a termínu – jádro bez Fastify.
//
// Souhlas dá pletařka v účtu e-shopu, nebo e-mailem a zapíše ho obsluha
// (ulozSouhlas). Nabídka platí 30 dnů a jde prodloužit (prodlouzitNabidku).
// Jinou cenu nebo termín, na kterých se s vybranou domluví, zapíše obsluha
// (zapsatDohodu): do závazného potvrzení přepíše nabídku, potom už jen přidá
// změnu ke snímku smlouvy. Pravidla, která k tomu patří, jsou
// v src/pletarky-dohoda.js. Volá to karta poptávky, CRM i API e-shopu.
//
// Každá z těch změn může uvolnit cestu závaznému potvrzení, proto po commitu
// následuje zpracujZakazky() (src/pletarky-postup.js).
//
// ## Zámky
//
// Souhlas zamyká profil pletařky (K) a nic dalšího. Do oslovení ani do historie
// poptávky v téže transakci nezapisuje a nic z nich nečte pod zámkem: schválení
// nabídky drží poptávku a oslovení a kvůli cizímu klíči sahá na profil, takže
// opačné pořadí by se s ním zablokovalo. Její vybrané zakázky se hledají až po
// commitu. Smazání profilu zamyká také nejdřív K: buď souhlas zmizí s ním, nebo
// profil už není (pletarka-nenalezena).
//
// Prodloužení a dohoda: poptávka (zamkniPoptavku) → oslovení FOR UPDATE → zpráva
// (pletarky_zpravy). Totéž pořadí má odesílání potvrzení, proto se dohoda
// s rozjetým odesláním potká na poptávce a pozná ho podle posledního pokusu.
//
// Do logu a historie jen id, čísla, kódy, cena a termín, nikdy jméno, e-mail
// ani znění souhlasu.

import { sendEmailPletarce } from './email.js';
import { esc } from './email-templates.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { zapisUdalost } from './poptavky.js';
import { prodluzLhutu } from './pletarky.js';
import { UZAVRENE, ciselneId } from './pletarky-podminky.js';
import { textChyby, zamkniPoptavku, znackaProPletarky } from './pletarky-rozeslani.js';
import { normalizujOdpoved, nactiZadani, udalostPoCommitu, zakazkaDetailProApi } from './pletarky-zakazky.js';
import { obalkaEmailuPletarce, odkazDoUctu, odkazNaPodminky, odstavec, predmetZakazky, tlacitkoDoUctu } from './pletarky-zadani.js';
import { emailKopieSouhlasu } from './pletarky-emaily.js';
import { jeNaCeste, nactiZakazky, odesilaSePotvrzeni, zpracujZakazky } from './pletarky-postup.js';
import { PLATNOST_NABIDKY_DNU, denZeVstupu, kc, platiDo, platnaDohoda, stavPodminek } from './pletarky-dohoda.js';

export {
  PLATNOST_NABIDKY_DNU, maSouhlas, platiDo, platnaDohoda, souhlasPlati, stavPodminek, verzeSmlouvy,
} from './pletarky-dohoda.js';

/** Po commitu: co čekalo jen na tuhle změnu, může odejít. Nevyhodí, změna už platí. */
async function pokracuj(sql, osloveniIds, { zpracuj, now, log }) {
  if (!osloveniIds.length) return;
  try {
    await zpracuj(sql, { osloveniIds, now, log });
  } catch (err) {
    log?.error?.({ osloveni: osloveniIds, chyba: err?.code || err?.name }, 'Zakázky pletařky po změně nejde zpracovat');
  }
}

// ── Souhlas s podmínkami ───────────────────────────────────────

/** Pošle pletařce kopii souhlasu, který zapsala obsluha (bod 16.2 podmínek). Vrací, jestli odešla. Nevyhodí. */
async function posliKopiiSouhlasu(sql, p, { den, verze, prohlaseni }, { posli, znacka, log }) {
  let chyba;
  try {
    const { brand, duvod } = await znacka(p.shop_id);
    if (duvod) chyba = duvod;
    else {
      const podminkyOdkaz = await odkazNaPodminky(sql, p.shop_id);
      await posli({ brand, to: p.email, ...emailKopieSouhlasu({ brand, den, verze, podminkyOdkaz, prohlaseni }) });
    }
  } catch (err) {
    chyba = textChyby(err);
  }
  if (chyba) log?.warn?.({ pletarka: p.id, chyba }, 'Kopie souhlasu pletařce neodešla');
  return !chyba;
}

/**
 * Uloží souhlas pletařky s Podmínkami spolupráce (nový řádek
 * pletarky_podminky) se jménem, e-mailem a IČO z téhle chvíle a posune lhůtu
 * profilu. Souhlasy se nemění ani nemažou, opakovat jde kdykoli.
 *
 * `pletarka` stačí s id. Vstup { verze (YYYY-MM-DD), podminky, vlastnictvi,
 * prohlaseni }: políčka musí být true, prohlášení jen u pletařky bez IČO (u ní
 * s IČO se uloží FALSE, i kdyby přišlo).
 *
 * Volby: zdroj 'ucet' | 'email', zapsal (id uživatele u e-mailu), kdy (den
 * e-mailu YYYY-MM-DD, výchozí dnes), now, posli, znacka, zpracuj, log.
 *
 * Vrací { ok: true, podminky (hodnota ze stavPodminek), pozadi, kopie } nebo { chyba }:
 *   'pletarka-nenalezena' – profil není, nebo je smazaný;
 *   'neplatna-data' (chyby: podminky, vlastnictvi, prohlaseni 'povinne'; verze
 *     'neplatne' i pro den po souhlasu; kdy 'neplatne' i pro budoucí den).
 *
 * `pozadi` je promise zpracování jejích vybraných zakázek bez závazného
 * potvrzení, nikdy nevyhodí. Souhlas z účtu na něj nečeká, zapsaný obsluhou ano.
 * `kopie`: odešla pletařce kopie souhlasu zapsaného obsluhou? Neodeslaná
 * souhlas neruší. U souhlasu z účtu null, tam ji posílá web.
 */
export async function ulozSouhlas(sql, pletarka, { verze, podminky, vlastnictvi, prohlaseni } = {}, {
  zdroj, zapsal = null, kdy = null, now = new Date(),
  posli = sendEmailPletarce, znacka = znackaProPletarky, zpracuj = zpracujZakazky, log = null,
} = {}) {
  const dnes = prazskeDatum(now);
  const den = kdy === null ? dnes : denZeVstupu(kdy);
  const zneni = denZeVstupu(verze);
  const chyby = {};
  if (podminky !== true) chyby.podminky = 'povinne';
  if (vlastnictvi !== true) chyby.vlastnictvi = 'povinne';
  if (!den || den > dnes) chyby.kdy = 'neplatne';
  if (!zneni || zneni > (chyby.kdy ? dnes : den)) chyby.verze = 'neplatne';

  const krok = await sql.begin(async (tx) => {
    const [p] = await tx`
      SELECT p.id, p.shop_id, p.ico, COALESCE(c.email, '') AS email,
             TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')) AS jmeno
        FROM pletarky p
        LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
        LEFT JOIN crm_contacts c       ON c.id = p.contact_id
       WHERE p.id = ${String(pletarka.id)} AND p.profil_smazan_at IS NULL
         FOR UPDATE OF p
    `;
    if (!p) return { chyba: 'pletarka-nenalezena' };
    if (!p.ico && prohlaseni !== true) chyby.prohlaseni = 'povinne';
    if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };

    await tx`
      INSERT INTO pletarky_podminky (pletarka_id, verze, potvrzeno_at, zdroj, zapsal, vlastnictvi, prohlaseni, ico, jmeno, email)
      VALUES (${p.id}, ${zneni}, ${den === dnes ? now : tx`((${den}::date + TIME '12:00') AT TIME ZONE 'Europe/Prague')`},
              ${zdroj}, ${zapsal}, TRUE, ${!p.ico}, ${p.ico}, ${p.jmeno}, ${p.email})
    `;
    // Ode dne souhlasu: ten z e-mailu mohla obsluha zapsat až po čase.
    await prodluzLhutu(tx, p.id, { now: new Date(`${den}T12:00:00Z`) });
    return { p, podminky: (await stavPodminek(tx, [p.id])).get(p.id) };
  });
  if (krok.chyba) return krok;
  log?.info?.({ pletarka: pletarka.id, verze: zneni, zdroj, userId: zapsal }, 'Souhlas pletařky s podmínkami uložen');
  const obsluha = zdroj === 'email';
  const kopie = obsluha
    ? await posliKopiiSouhlasu(sql, krok.p, { den, verze: zneni, prohlaseni: !krok.p.ico }, { posli, znacka, log })
    : null;

  const cekaji = await sql`
    SELECT id FROM poptavky_pletarky WHERE pletarka_id = ${String(pletarka.id)} AND stav = 'vybrana' AND potvrzeno_at IS NULL ORDER BY id
  `;
  const pozadi = pokracuj(sql, cekaji.map((o) => Number(o.id)), { zpracuj, now, log });
  if (obsluha) await pozadi;
  return { ok: true, podminky: krok.podminky, pozadi, kopie };
}

// ── Oslovení pod zámkem ────────────────────────────────────────

/**
 * Oslovení k prodloužení nebo dohodě. Vrací řádek s poptávkou a e-shopem, nebo
 * null: není, nebo nepatří k poptávce z karty či k pletařce z účtu.
 */
async function najdiOsloveni(sql, { osloveniId, poptavkaId = null, pletarkaId = null }) {
  const oid = ciselneId(osloveniId);
  const [o] = oid ? await sql`
    SELECT o.id, o.poptavka_id, o.pletarka_id, q.shop_id
      FROM poptavky_pletarky o JOIN poptavky q ON q.id = o.poptavka_id WHERE o.id = ${oid}
  ` : [];
  if (!o || (poptavkaId != null && o.poptavka_id !== String(poptavkaId))
      || (pletarkaId != null && o.pletarka_id !== String(pletarkaId))) return null;
  return o;
}

/** Zamkne poptávku a pak její oslovení. Vrací { p, r }, nebo { chyba, duvod? }. */
async function zamkni(tx, o) {
  const p = await zamkniPoptavku(tx, o.poptavka_id);
  if (!p) return { chyba: 'nenalezeno' };
  if (UZAVRENE.includes(p.stav)) return { chyba: 'konflikt', duvod: 'uzavrena' };
  const [r] = await tx`
    SELECT id, pletarka_id, stav, cena_prace, termin, odpoved_at, plati_do, potvrzeni, potvrzeno_at, zmeny, prize_prijata_dne, predano_at
      FROM poptavky_pletarky WHERE id = ${o.id} FOR UPDATE
  `;
  return r ? { p, r } : { chyba: 'nenalezeno' };
}

// ── Platnost nabídky ───────────────────────────────────────────

/**
 * Nabídka pletařky platí dál: ode dneška dalších 30 dnů. Klepne na to ona
 * v účtu (pletarkaId), nebo obsluha podle jejího e-mailu (poptavkaId
 * a uzivatelId). Jde u odeslané nabídky a u vybrané, dokud nemá závazné
 * potvrzení. Den odpovědi, cena ani termín se nemění a delší platnost, na
 * které se domluvila obsluha, se nezkrátí.
 *
 * Vrací { ok: true, platiDo, bezeZmeny, pozadi } nebo { chyba: 'nenalezeno' }
 * | { chyba: 'termin-uplynul' } | { chyba: 'konflikt', duvod: 'uzavrena' | 'stav' }.
 * Druhé klepnutí tentýž den je `bezeZmeny` a do historie nic nepíše.
 *
 * `pozadi` je zpracování vybrané zakázky (jako v ulozSouhlas): pletařka na něj
 * nečeká, obsluha ano.
 */
export async function prodlouzitNabidku(sql, {
  osloveniId, poptavkaId = null, pletarkaId = null, uzivatelId = null, now = new Date(), zpracuj = zpracujZakazky, log = null,
} = {}) {
  const o = await najdiOsloveni(sql, { osloveniId, poptavkaId, pletarkaId });
  if (!o) return { chyba: 'nenalezeno' };
  const dnes = prazskeDatum(now);
  const nova = pridejDny(dnes, PLATNOST_NABIDKY_DNU);

  const krok = await sql.begin(async (tx) => {
    const zamceno = await zamkni(tx, o);
    if (zamceno.chyba) return zamceno;
    const { p, r } = zamceno;
    const plati = r.stav === 'nabidla' || (r.stav === 'vybrana' && !r.potvrzeno_at);
    if (!plati || r.cena_prace === null || r.termin === null) return { chyba: 'konflikt', duvod: 'stav' };
    if (jenDatum(r.termin) < dnes) return { chyba: 'termin-uplynul' };
    if (platiDo(r) >= nova) return { r, do: platiDo(r), bezeZmeny: true };
    await tx`UPDATE poptavky_pletarky SET plati_do = ${nova} WHERE id = ${r.id}`;
    const obsluha = uzivatelId !== null;
    await zapisUdalost(tx, p.id, 'pletarky', `Pletařka potvrdila, že nabídka platí dál${obsluha ? ', zapsala obsluha' : ''}`,
      { akce: 'prodlouzeni', pletarka_ids: [r.pletarka_id], plati_do: nova, zapsala_obsluha: obsluha }, uzivatelId);
    return { r, do: nova, bezeZmeny: false };
  });
  if (krok.chyba) return krok;
  log?.info?.({ poptavka: o.poptavka_id, osloveni: Number(o.id), platiDo: krok.do, bezeZmeny: krok.bezeZmeny, userId: uzivatelId }, 'Nabídka pletařky platí dál');
  const pozadi = pokracuj(sql, krok.r.stav === 'vybrana' ? [Number(o.id)] : [], { zpracuj, now, log });
  if (uzivatelId !== null) await pozadi;
  return { ok: true, platiDo: krok.do, bezeZmeny: krok.bezeZmeny, pozadi };
}

/**
 * „Nabídka platí dál“ z účtu pletařky (POST …/:rid/prodlouzit). Zakázku musí
 * v účtu vidět. Vrací { ok: true, zakazka: detail } | chyby prodlouzitNabidku().
 */
export async function prodlouzitZApi(sql, p, shopId, rid, { now = new Date(), log = null } = {}) {
  const videna = await zakazkaDetailProApi(sql, p, shopId, rid, { now });
  if (!videna) return { chyba: 'nenalezeno' };
  const v = await prodlouzitNabidku(sql, { osloveniId: videna.id, pletarkaId: p.id, now, log });
  if (v.chyba) return v;
  const zakazka = await zakazkaDetailProApi(sql, p, shopId, rid, { now });
  return zakazka ? { ok: true, zakazka } : { chyba: 'nenalezeno' };
}

// ── Jiná cena nebo termín ──────────────────────────────────────

const NAZEV_ZMENY = 'Změna zakázky';

/**
 * E-mail pletařce o změně domluvené po závazném potvrzení. Čistá funkce.
 * `platceDph`: cena je bez DPH, jako v potvrzení. Bez `odkaz` (e-shop stránky
 * pro pletařky nemá) bez tlačítka. Vrací { subject, html }.
 */
export function emailZmenyZakazky({ brand, zadani = {}, cena, termin, platceDph = false, odkaz = '', osloveniId = null }) {
  const subject = predmetZakazky(NAZEV_ZMENY, zadani);
  const telo = [
    odstavec('Dobrý den,', 'font-size:15px;color:#334155;margin:0 0 12px'),
    odstavec(`podle naší domluvy platí: cena <strong>${esc(kc(cena))}${platceDph ? ' bez DPH' : ''}</strong>, předat dopravci nejpozději <strong>${esc(ceskeDatum(termin))}</strong>. Ostatní zůstává podle závazného potvrzení.`),
    ...(odkaz ? [tlacitkoDoUctu(brand, `${odkaz}/${osloveniId}`, 'Otevřít zakázku')] : []),
    odstavec('Když něco nesedí, stačí odepsat na tento e-mail.'),
  ].join('\n');
  return { subject, html: obalkaEmailuPletarce({ brand, subject, nadpis: NAZEV_ZMENY, podnadpis: zadani.cislo, telo, ton: 'blue' }) };
}

/** Pošle e-mail o změně. Vrací text chyby, nebo '' (odešel). Nevyhodí. */
async function posliZmenu(sql, o, { brand, dohoda, poradi, platceDph, posli }) {
  try {
    const [pletarka] = await sql`SELECT c.email FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id WHERE p.id = ${o.pletarka_id}`;
    const nacteno = await nactiZadani(sql, o.poptavka_id);
    if (!pletarka?.email || !nacteno) return 'pletařka nemá e-mail';
    const osloveniId = Number(o.id);
    await posli({
      brand, to: pletarka.email,
      ...emailZmenyZakazky({ brand, zadani: nacteno.zadani, ...dohoda, platceDph, odkaz: await odkazDoUctu(sql, o.shop_id), osloveniId }),
      idempotencyKey: `pletarka-zmena-${osloveniId}-${poradi}`,
    });
    return '';
  } catch (err) {
    return textChyby(err);
  }
}

/**
 * Obsluha zapíše jinou cenu nebo termín, na kterých se s vybranou pletařkou
 * domluvila (karta poptávky, „Zapsat jinou cenu nebo termín“).
 *
 * Před závazným potvrzením je to její nová nabídka: přepíše cenu a termín, den
 * odpovědi je teď a platí dalších 30 dnů. Potvrzení, které ještě neodešlo, se
 * smaže (neslo starou cenu) a po commitu se složí nové. Právě odesílané smazat
 * nejde: 'bezi', za chvíli to půjde zapsat jako změnu.
 *
 * Po potvrzení se připíše ke změnám (zmeny), snímek smlouvy se nemění
 * a pletařka dostane e-mail „Změna zakázky“. Tatáž dohoda podruhé nic
 * nepřipíše, jen zkusí poslat e-mail, který neodešel (stejný klíč, do 24 hodin
 * dvakrát nepřijde).
 *
 * Jakmile kus jede k zákazníkovi (jeNaCeste v src/pletarky-postup.js), nemění
 * se už nic: 'predano'.
 *
 * Parametry: osloveniId, poptavkaId (karta: musí sedět), cena, termin (jako
 * v odpovědi pletařky), videna (karta: „cena|termín“, které ukazovala; když
 * mezitím platí jiné, je to 'zmenena' a nic se nezapíše), uzivatelId, now, posli,
 * znacka, zpracuj, log.
 *
 * Vrací { ok: true, bezeZmeny, poPotvrzeni, email (odešel? null = neposílá se) } nebo
 * { chyba: 'neplatna-data', chyby } | { chyba: 'nenalezeno' } | { chyba: 'bezi' }
 * | { chyba: 'znacka', chybi } (jen po potvrzení, bez e-mailu se dohoda nezapíše)
 * | { chyba: 'konflikt', duvod: 'uzavrena' | 'stav' | 'zmenena' | 'predano' }.
 */
export async function zapsatDohodu(sql, {
  osloveniId, poptavkaId = null, cena, termin, videna, uzivatelId = null, now = new Date(),
  posli = sendEmailPletarce, znacka = znackaProPletarky, zpracuj = zpracujZakazky, log = null,
} = {}) {
  const { data, chyby } = normalizujOdpoved({ zajem: true, cena, termin }, { now });
  if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };
  const o = await najdiOsloveni(sql, { osloveniId, poptavkaId });
  if (!o) return { chyba: 'nenalezeno' };
  const z = await znacka(o.shop_id);
  const dnes = prazskeDatum(now);
  const dohoda = { cena: data.cena, termin: data.termin };
  const popis = `${kc(dohoda.cena)} za práci, termín ${ceskeDatum(dohoda.termin)}`;

  const krok = await sql.begin(async (tx) => {
    const zamceno = await zamkni(tx, o);
    if (zamceno.chyba) return zamceno;
    const { p, r } = zamceno;
    if (r.stav !== 'vybrana') return { chyba: 'konflikt', duvod: 'stav' };
    const plati = platnaDohoda(r);
    const tataz = plati.cena === dohoda.cena && plati.termin === dohoda.termin;
    // Stará karta má předvyplněnou dřívější cenu i termín, přepsala by novější. Dvojklik projde, zapsal už totéž.
    if (videna !== undefined && videna !== `${plati.cena ?? ''}|${plati.termin ?? ''}` && !tataz) return { chyba: 'konflikt', duvod: 'zmenena' };
    const [zakazka] = await nactiZakazky(tx, { osloveniIds: [r.id] });
    if (r.predano_at || (zakazka && jeNaCeste(zakazka))) return { chyba: 'konflikt', duvod: 'predano' };

    if (!r.potvrzeno_at) {
      if (r.cena_prace === dohoda.cena && jenDatum(r.termin) === dohoda.termin && platiDo(r) >= dnes) return { bezeZmeny: true };
      if (await odesilaSePotvrzeni(tx, r.id)) return { chyba: 'bezi' };
      await tx`DELETE FROM pletarky_zpravy WHERE osloveni_id = ${r.id} AND druh = 'potvrzeni' AND odeslano_at IS NULL`;
      await tx`
        UPDATE poptavky_pletarky
           SET cena_prace = ${dohoda.cena}, termin = ${dohoda.termin}, odpoved_at = NOW(), plati_do = ${pridejDny(dnes, PLATNOST_NABIDKY_DNU)}
         WHERE id = ${r.id}
      `;
      await zapisUdalost(tx, p.id, 'pletarky', `Domluvená jiná cena nebo termín: ${popis}`,
        { akce: 'dohoda', pletarka_ids: [r.pletarka_id], po_potvrzeni: false }, uzivatelId);
      return { bezeZmeny: false };
    }

    if (z.duvod) return { chyba: 'znacka', chybi: z.chybi || [] };
    const stejna = tataz && !plati.posunuty;
    const smlouva = { poPotvrzeni: true, bezeZmeny: stejna, platceDph: Boolean(r.potvrzeni?.pletarkaPlatceDph) };
    if (stejna) return { ...smlouva, poradi: r.zmeny.length };
    await tx`
      UPDATE poptavky_pletarky
         SET zmeny = zmeny || ${tx.json([{ kdy: now.toISOString(), kdo: uzivatelId, ...dohoda }])}::jsonb
       WHERE id = ${r.id}
    `;
    await zapisUdalost(tx, p.id, 'pletarky', `Domluvená změna po závazném potvrzení: ${popis}`,
      { akce: 'dohoda', pletarka_ids: [r.pletarka_id], po_potvrzeni: true, poradi: r.zmeny.length + 1 }, uzivatelId);
    return { ...smlouva, poradi: r.zmeny.length + 1 };
  });
  if (krok.chyba) return krok;
  log?.info?.({
    poptavka: o.poptavka_id, osloveni: Number(o.id), poPotvrzeni: Boolean(krok.poPotvrzeni), bezeZmeny: krok.bezeZmeny, userId: uzivatelId,
  }, 'Dohoda s pletařkou zapsána');

  if (!krok.poPotvrzeni) {
    await pokracuj(sql, [Number(o.id)], { zpracuj, now, log });
    return { ok: true, bezeZmeny: krok.bezeZmeny, poPotvrzeni: false, email: null };
  }
  // Stejně jako v potvrzení a beze změny po něm: není o čem psát.
  if (!krok.poradi) return { ok: true, bezeZmeny: true, poPotvrzeni: true, email: null };
  const chyba = await posliZmenu(sql, o, { brand: z.brand, dohoda, poradi: krok.poradi, platceDph: krok.platceDph, posli });
  if (chyba) {
    log?.warn?.({ poptavka: o.poptavka_id, osloveni: Number(o.id), chyba }, 'E-mail pletařce o změně zakázky neodešel');
    await udalostPoCommitu(sql, o.poptavka_id, `E-mail pletařce neodešel: ${NAZEV_ZMENY}`,
      { akce: 'email', druh: 'zmena', pletarka_ids: [o.pletarka_id], chyby: 1 }, uzivatelId, log);
  }
  return { ok: true, bezeZmeny: krok.bezeZmeny, poPotvrzeni: true, email: !chyba };
}
