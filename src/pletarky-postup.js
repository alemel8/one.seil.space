// Zakázky pletařek: co se má u které stát, kdo to má vědět a co se má poslat.
//
// Jediné místo, které to ví. nactiZakazky() přečte všechno, co o zakázce
// rozhoduje, dalsiKrok() z toho řekne obsluze jednu věc (karta a seznam
// poptávek), krokProPletarku() totéž účtu v e-shopu a zpracujZakazky() podle
// téhož kroku pošle zprávu pletařce nebo připomínku obsluze. Volá se po každé
// změně, která mohla zakázku posunout (platba, výběr, souhlas, prodloužení
// nabídky, dohoda). Co přinese jen čas (uběhlý termín, nepřevzatý balík, další
// pokus po chybě), najde tikZakazek() v src/pletarky-rozeslani.js.
//
// ## Zprávy, které musí odejít právě jednou
//
// Závazným potvrzením vzniká smlouva (bod 2.5 podmínek), takže nesmí přijít
// dvakrát a uložený snímek musí říkat totéž co e-mail. Zpráva se proto nejdřív
// celá zapíše do pletarky_zpravy (data) a zabere k odeslání, e-mail se složí jen
// z ní a snímek se k oslovení uloží, až když odešel. Když proces mezitím
// skončí, zábor po 10 minutách propadne a pošle se totéž se stejným klíčem
// opakování (Resend ho drží 24 hodin, podruhé e-mail nepřijde). Po třetím
// neúspěchu se zpráva sama neposílá a ví o ní obsluha.
//
// Zpráva s číslem zásilky nese podací štítek. Stahuje se až při odesílání, mimo
// transakci, a pokaždé může být trochu jiný, proto má každý pokus vlastní klíč
// opakování a po nejistém výsledku může přijít i dvakrát. „Poslat číslo znovu“
// pokračuje ve stejném řádku (poslatCisloZnovu).
//
// Co a kdy odejde, řekne dalsiKrok(). Druh bez šablony (SABLONY_ZPRAV
// v src/pletarky-emaily.js) se nezapisuje ani nezabírá.
//
// ## Odměna
//
// Co s ní teď udělat, řekne krokOdmeny(), i u hotové a zrušené zakázky, u které už
// dalsiKrok() nic neříká. Kroky odměny proto zprávu ani připomínku nenesou, posílá
// je tikOdmen() v src/pletarky-odmeny.js.
//
// ## Zámky
//
// Poptávka (zamkniPoptavku) → oslovení FOR UPDATE → pletarky_zpravy, stejně jako
// v src/pletarky-smlouva.js. Pod zámkem se zakázka přečte znovu a rozhoduje až
// to. E-mail odchází mimo transakci a výsledek se zapíše jen pod týmž záborem
// (pokus_at): propadlou zprávu mohl mezitím zabrat někdo jiný.
//
// ## Vypínač
//
// Zakázky má jen e-shop s výrobními kroky (shop_poptavky.vyrobni_kroky). Bez
// adresy podmínek (podminky_odkaz) závazné potvrzení nemá na co odkázat, proto
// neodejde ono ani zpráva, že k němu zbývá jedna věc.
//
// Do logu, historie a připomínek jen id, čísla, kódy, cena a termín, nikdy jméno,
// e-mail ani text člověka.

import { createHash } from 'node:crypto';
import { volneSoubory } from './attachments.js';
import { sendEmailPletarce } from './email.js';
import { ceskeDatum, jenDatum, prazskeDatum, pridejDny, pridejPracovniDny } from './prazsky-cas.js';
import { VYROBNI_STAVY, zapisUdalost } from './poptavky.js';
import { VETA_BEZ_POUCENI, jePraceSql } from './na-miru.js';
import { formatujCisloZasilky, jePseudoPolozka, normalizujCisloZasilky, posledniZalohova, prekazkaBalikuSql } from './expedice.js';
import { CEKANI_PO_TIMEOUTU_MIN, textPrekazky } from './balik-po-zaplaceni.js';
import { STAVY_KONECNE, STAVY_ZPET, jePrevzataDopravcem, podaciStitek } from './packeta.js';
import { STAVY_PLATNEHO_STITKU } from './stitky-pletarek.js';
import { UZAVRENE, ciselneId, dotazOsloveniSql } from './pletarky-podminky.js';
import {
  PRIZE_DORAZI_DNU, REZERVA_PLETENI_DNU, denZeVstupu, kc, maSouhlas, odstoupitOd, platiDo, platnaDohoda, stavPodminek,
  verzeSmlouvySql, vyporadani,
} from './pletarky-dohoda.js';
import { VETY_NEPLATIT, chybiUdaje, druhDokladu, kVyplate, platbaVBanceSql, vyplacenoSql } from './pletarky-vyplata.js';
import {
  ODSTUP_MS, jeCasRozesilat, pushObsluze, textChyby, zamkniPoptavku, znackaProPletarky,
} from './pletarky-rozeslani.js';
import { poleTextu, zkontrolujTexty, zneniProPletarku } from './pletarky-otazky.js';
import { adresaStranky, citliveUdaje, jednoradkove, vycistiText, zadaniProPletarku } from './pletarky-zadani.js';
import { SABLONY_ZPRAV } from './pletarky-emaily.js';

export { PRIZE_DORAZI_DNU, REZERVA_PLETENI_DNU };

/** Nejdelší příze, kterou obsluha napíše do závazného potvrzení (znaky). */
export const MAX_PRIZE = 1000;

/** Odměna: 14 dnů od převzetí zákazníkem, nejpozději 30 dnů od předání dopravci (bod 6.2 podmínek). */
const ODMENA_PO_PREVZETI_DNU = 14;
const ODMENA_PO_PREDANI_DNU = 30;
/** Balík, který zákazník ani tolik dnů po předání nepřevzal, se připomene obsluze. */
const NEDORUCENY_PO_DNECH = 16;
/** Balík, který ani tolik dnů po odeslání čísla zásilky pletařce nemá dopravce, se připomene obsluze. */
const NEPODANY_PO_DNECH = 7;
/** Doplnění, které ani tolik dnů po vrácení kusu nepřišlo, se připomene obsluze. */
const NEDOPLNENO_PO_DNECH = 7;
/** Kolik dnů před koncem platnosti nabídky to obsluha uvidí. */
const PLATNOST_BRZY_DNU = 7;
/** Kolik dnů před tím, než má příze dorazit, se neodeslaná připomene podruhé, a s připraveným štítkem poprvé. */
const PRIZE_ZNOVU_DNU = 4;
/** Do kolika pracovních dnů slibujeme odpověď na fotky (bod 5.2 podmínek). */
const ODPOVED_NA_FOTKY_DNU = 2;

/** Kolikrát se zpráva sama zkusí poslat. */
export const MAX_POKUSU = 3;
/** Zpráva, která se odesílá déle, už se neodesílá: proces mezitím skončil. */
const ZABOR_MINUT = 10;
export const ZABOR_PLATI = `${ZABOR_MINUT} minutes`;
/** Tak dlouho po výběru nechává plánovač zakázku na něm: potvrzení nesmí předběhnout e-mail o výběru. */
const VYBER_MINUT = 2;

/** Druh záznamu v notification_log: jedna připomínka na zakázku a klíč. */
const UDALOST_PRIPOMINKY = 'pletarky_zakazka';
/** Totéž pro připomínky k odměně, posílá je tikOdmen() v src/pletarky-odmeny.js. */
export const UDALOST_ODMENY = 'pletarky_odmena';

const STORNO = 'Stornována';
const VYRIZENA = 'Vyřízena';
const ELIPSA = '…';

/** Stavy poptávky, ze kterých hotový kus smí k zákazníkovi: přepínají se na Poslat zákazníkovi. */
export const PRED_POSLANIM = Object.freeze(['objednana', 'prize_odeslana']);

/** Stavy poptávky, ve kterých hotový kus smí k zákazníkovi, nebo už u něj je. */
const PO_POSLANI = Object.freeze(['poslat_zakaznikovi', 'odeslana_zakaznikovi', 'hotova']);

/**
 * Fotky hotového kusu podle druhu: kategorie přílohy (KATEGORIE_FOTEK_KUSU
 * v src/poptavky.js) a kolik jich u jedné zakázky nejvýš je.
 */
export const FOTKY_KUSU = Object.freeze({
  kus: Object.freeze({ kategorie: 'hotovy-kus', nejvic: 6 }),
  stitek: Object.freeze({ kategorie: 'hotovy-stitek', nejvic: 2 }),
});
const DRUHY_FOTEK = new Map(Object.entries(FOTKY_KUSU).map(([druh, { kategorie }]) => [kategorie, druh]));

/** Událost „číslo zásilky zapsala obsluha“ (detail.akce) s číslem v detail.zasilka. */
export const AKCE_CISLO = 'cislo-zasilky';

const pockej = (ms) => new Promise((res) => setTimeout(res, ms));

// ── Čtení ──────────────────────────────────────────────────────

/** Řádky podle klíče: Map(klíč → [řádky]). */
function podle(radky, klic) {
  const skupiny = new Map();
  for (const r of radky) skupiny.set(r[klic], [...(skupiny.get(r[klic]) ?? []), r]);
  return skupiny;
}

/**
 * Příze z řádků nabídky zákazníkovi, bez práce, dopravy a slev: { text („název
 * × počet“, řádek na položku), kontrola }. `kontrola` = text musí nejdřív vidět
 * obsluha: příze v nabídce není, řádek nemá SKU (může to být cokoli) nebo
 * z názvu vypadl údaj zákazníka.
 */
function prizeZNabidky(radky, citlive) {
  const zbozi = radky.filter((r) => !jePseudoPolozka(r.sku))
    .map((r) => ({ sku: r.sku.trim(), nazev: jednoradkove(vycistiText(r.nazev, citlive)), pocet: r.pocet }));
  return {
    text: zbozi.map((r) => `${r.nazev} × ${r.pocet}`).join('\n'),
    kontrola: !zbozi.length || zbozi.some((r) => !r.sku || !r.nazev || r.nazev.includes(ELIPSA)),
  };
}

/**
 * Zakázky pro dalsiKrok(), krokProPletarku() a zpracujZakazky(). Jedno z:
 *   osloveniIds – ta oslovení, v jakémkoli stavu (i nabídka nebo zrušené);
 *   orderId     – zakázky objednávky e-shopu;
 *   poptavkaIds – zakázky těch poptávek;
 * bez ničeho zakázky všech otevřených poptávek.
 *
 * Řádek je vybraná pletařka poptávky. Zaplacená zakázka na míru bez vybrané je
 * taky řádek, s osloveni_id a pletarka_id null, s `iNezaplacene` i nezaplacená.
 * Jen e-shopy s výrobními kroky, s `iVypnute` všechny: smlouva platí, i když je
 * e-shop mezitím vypnul (src/pletarky-archiv.js).
 *
 * Sloupce poptávky, oslovení, profilu, schválené nabídky, objednávky a podání
 * balíku mají jména z dotazu níž, dny jsou 'YYYY-MM-DD', okamžiky Date. Navíc:
 *   zaplaceno_at – kdy zákazník zaplatil. Null i u převodu, jehož zálohová
 *                faktura už zaplacená není (platba se vrátila), jako u balíku;
 *   odkaz, podminky_odkaz, penezenka_odkaz – adresy e-shopu bez lomítka na konci, nebo '';
 *   verze      – znění podmínek pro smlouvu (verzeSmlouvySql());
 *   podminky   – hodnota ze stavPodminek();
 *   stav_pred  – stav poptávky před změnou, která vybranou zrušila (zrušená
 *                poptávka, výměna), jinak null;
 *   nabidka_chybi – co chybí v nabídce, kterou zákazník má a neschválil: 'prace'
 *                (řádek PRACE), 'pouceni' (odešla jako běžné zboží), nebo '';
 *   ma_stitek  – platný štítek s přízí pro tuhle pletařku a poptávku;
 *   stitek_poptavky – platný štítek k poptávce, po výměně i pro jinou pletařku;
 *   prekazka_baliku – kód z prekazkaBalikuSql() u Poslat zákazníkovi, jinak '';
 *   cislo_rucne – číslo zásilky objednávky zapsala obsluha na kartě poptávky;
 *   cislo_od   – od kdy ho objednávka má: poslední podání nebo ruční zápis, bez nich
 *                založení objednávky; null bez čísla;
 *   zadani     – { cislo, coUplest, velikost, poznamka } z bílého seznamu;
 *   zpravy     – její řádky pletarky_zpravy bez data;
 *   doklad     – jaký doklad by k odměně dostala dnes (druhDokladu()), bez
 *                pletařky null;
 *   udaje_chybi – co k němu v údajích k výplatě chybí (chybiUdaje());
 *   odmena     – její odměna, která není zrušená: { id, public_id, stav, druh,
 *                k_vyplate, splatnost, zaplaceno (den platby nebo null), jiny_ucet
 *                (v údajích k výplatě má jiné číslo účtu, než na jaké se odměna
 *                schválila), vedena_zaplacena (její faktura je Zaplacená, o platbě
 *                ale nic nevíme), platba_v_bance (u nezaplacené, platbaVBanceSql()),
 *                nesouhlas (píše, že v dokladu něco nesedí, a nikdo to ještě
 *                nevyřídil) }, jinak null;
 *   prize (prizeZNabidky()), doplneni ([{ dotaz, odpoved }]) a predlohy
 *   ({ pocet, otisky }) – jen u nepotvrzené se schválenou nabídkou, jinak null.
 * Údaje zákazníka se čtou jen kvůli čištění textů a ven nejdou, z údajů
 * k výplatě se řekne jen, co v nich chybí.
 */
export async function nactiZakazky(sql, {
  osloveniIds = null, orderId = null, poptavkaIds = null, iNezaplacene = false, iVypnute = false,
} = {}) {
  const vsechny = !osloveniIds && !orderId && !poptavkaIds;
  const zaplaceno = sql`CASE WHEN s.payment_method = 'Bankovní převod' AND f.status <> 'Zaplacena' THEN NULL ELSE n.zaplaceno_at END`;
  const radky = await sql`
    SELECT q.id AS poptavka_id, q.cislo, q.stav AS stav_poptavky, q.shop_id, q.vyrizuje,
           q.jmeno, q.email, q.telefon, q.firma, q.ico AS ico_zakaznika, q.zprava, q.udaje,
           e.pletarky_odkaz, e.podminky_odkaz, e.stitek_v_emailu, e.penezenka_odkaz, e.faktury_email,
           o.id AS osloveni_id, o.pletarka_id, o.stav, o.cena_prace, o.termin, o.plati_do, o.odpoved_at, o.rozhodnuto_at,
           o.potvrdit_samo, o.potvrzeni, o.potvrzeno_at, o.zmeny, o.prize_prijata_dne, o.upleteno_at, o.doplnit_text, o.doplnit_at,
           o.zasilka_cislo, o.predano_at, o.doruceno_at, o.duvod_zruseni, o.prize_zpet_at, ${verzeSmlouvySql(sql)} AS verze,
           (SELECT u.detail->>'z' FROM poptavky_udalosti u
             WHERE u.poptavka_id = q.id AND u.druh = 'stav' AND u.created_at = o.rozhodnuto_at
               AND (o.duvod_zruseni <> '' OR EXISTS (
                 SELECT 1 FROM poptavky_udalosti w
                  WHERE w.poptavka_id = q.id AND w.druh = 'pletarky' AND w.created_at = u.created_at AND w.detail->>'vybrana' = o.pletarka_id))
             LIMIT 1) AS stav_pred,
           p.stav AS pletarka_stav, p.profil_smazan_at, p.ico, p.platce_dph, p.contact_id,
           v.vyuctovani_at, v.vyuctovani_zruseno_at, jsonb_build_object('jmeno', v.jmeno, 'ulice', v.ulice, 'mesto', v.mesto,
             'psc', v.psc, 'narozeni', v.narozeni, 'ucet', v.ucet) AS vyplatni_udaje,
           CASE WHEN odm.id IS NOT NULL THEN jsonb_build_object('id', odm.id, 'public_id', odm.public_id, 'stav', odm.stav, 'druh', odm.druh,
             'k_vyplate', odm.k_vyplate, 'splatnost', odm.splatnost, 'zaplaceno', ${vyplacenoSql(sql)},
             'jiny_ucet', COALESCE(v.ucet <> '' AND v.ucet <> odm.prijemce->>'ucet', FALSE), 'nesouhlas', odm.nesouhlas_at IS NOT NULL,
             'vedena_zaplacena', odm.vyplaceno_dne IS NULL AND EXISTS (SELECT 1 FROM accounting_invoices i
               WHERE i.id = odm.invoice_id AND i.status = 'Zaplacena' AND i.bank_transaction_id IS NULL),
             'platba_v_bance', CASE WHEN odm.stav = 'schvalena' AND ${vyplacenoSql(sql)} IS NULL THEN ${platbaVBanceSql(sql)} ELSE FALSE END) END AS odmena,
           n.id AS nabidka_id, n.na_miru, n.doruceni, n.prijemce_pletarka_id, ${zaplaceno} AS zaplaceno_at,
           EXISTS (SELECT 1 FROM nabidky x WHERE x.poptavka_id = q.id AND x.stav = 'odeslana') AS nabidka_odeslana,
           (SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM nabidky_polozky y WHERE y.nabidka_id = x.id AND ${jePraceSql(sql, sql`y.sku`)}) THEN 'prace'
                        WHEN u.detail->>'na_miru' IS DISTINCT FROM 'true' THEN 'pouceni' ELSE '' END
              FROM nabidky x JOIN nabidky_udalosti u ON u.nabidka_id = x.id AND u.druh = 'odeslana'
             WHERE x.poptavka_id = q.id AND x.stav = 'odeslana' ORDER BY u.created_at DESC, u.id DESC LIMIT 1) AS nabidka_chybi,
           s.id AS order_id, s.order_number, s.status AS order_status, s.payment_method, s.tracking_number,
           s.packet_status, s.packet_status_at, s.packet_checked_at, s.doruceno_at AS prevzato_at,
           CASE WHEN btrim(s.tracking_number) <> '' THEN GREATEST(s.created_at, b.podano_at, b.posledni_pokus_at) END AS cislo_od,
           EXISTS (SELECT 1 FROM poptavky_udalosti c
             WHERE c.poptavka_id = q.id AND c.druh = 'pletarky' AND c.detail->>'akce' = ${AKCE_CISLO} AND c.detail->>'zasilka' = s.tracking_number) AS cislo_rucne,
           b.kod AS podani_kod, b.chyba AS podani_chyba, b.posledni_pokus_at AS podani_at,
           EXISTS (SELECT 1 FROM pletarky_stitky t
             WHERE t.poptavka_id = q.id AND t.pletarka_id = o.pletarka_id AND t.stav = ANY(${STAVY_PLATNEHO_STITKU})) AS ma_stitek,
           EXISTS (SELECT 1 FROM pletarky_stitky t
             WHERE t.poptavka_id = q.id AND t.stav = ANY(${STAVY_PLATNEHO_STITKU})) AS stitek_poptavky
      FROM poptavky q
      ${iVypnute ? sql`LEFT JOIN shop_poptavky e ON e.shop_id = q.shop_id` : sql`JOIN shop_poptavky e ON e.shop_id = q.shop_id AND e.vyrobni_kroky`}
      LEFT JOIN poptavky_pletarky o ON o.poptavka_id = q.id
            AND ${osloveniIds ? sql`o.id = ANY(${osloveniIds.map(String)})` : sql`o.stav = 'vybrana'`}
      LEFT JOIN pletarky p          ON p.id = o.pletarka_id
      LEFT JOIN pletarky_vyplatni_udaje v ON v.pletarka_id = p.id
      LEFT JOIN pletarky_odmeny odm ON odm.osloveni_id = o.id AND odm.stav <> 'storno'
      LEFT JOIN LATERAL (
        SELECT id, shop_order_id, na_miru, doruceni, prijemce_pletarka_id, zaplaceno_at
          FROM nabidky WHERE poptavka_id = q.id AND stav = 'schvalena'
         ORDER BY rozhodnuto_at DESC NULLS LAST, id DESC LIMIT 1
      ) n ON TRUE
      LEFT JOIN shop_orders s       ON s.id = COALESCE(n.shop_order_id, q.shop_order_id)
      LEFT JOIN podani_baliku b     ON b.order_id = s.id
      LEFT JOIN LATERAL (
        SELECT status FROM accounting_invoices WHERE order_id = s.id AND type = 'proforma'
         ORDER BY (status = 'Zaplacena') DESC, created_at DESC LIMIT 1
      ) f ON TRUE
     WHERE ${osloveniIds ? sql`o.id IS NOT NULL` : sql`(o.id IS NOT NULL OR (n.na_miru AND ${iNezaplacene ? sql`TRUE` : sql`${zaplaceno} IS NOT NULL`}))`}
       ${orderId ? sql`AND s.id = ${String(orderId)}` : sql``}
       ${poptavkaIds ? sql`AND q.id = ANY(${poptavkaIds.map(String)})` : sql``}
       ${vsechny ? sql`AND q.stav <> ALL(${UZAVRENE})` : sql``}
     ORDER BY q.created_at, q.id, o.id
  `;
  const osloveni = radky.filter((r) => r.osloveni_id).map((r) => r.osloveni_id);
  const nepotvrzene = radky.filter((r) => r.osloveni_id && !r.potvrzeno_at && r.nabidka_id);
  const kBaliku = radky.filter((r) => r.order_id && r.stav_poptavky === 'poslat_zakaznikovi').map((r) => r.order_id);

  const podminky = await stavPodminek(sql, radky.filter((r) => r.pletarka_id).map((r) => r.pletarka_id));
  const zpravy = podle(osloveni.length ? await sql`
    SELECT id, osloveni_id, druh, klic, pokusu, pokus_at, chyba, odeslano_at
      FROM pletarky_zpravy WHERE osloveni_id = ANY(${osloveni}) ORDER BY id
  ` : [], 'osloveni_id');
  const prekazky = new Map((kBaliku.length ? await sql`
    SELECT o.id, ${prekazkaBalikuSql(sql)} AS prekazka FROM shop_orders o ${posledniZalohova(sql)} WHERE o.id = ANY(${kBaliku})
  ` : []).map((r) => [r.id, r.prekazka]));
  const [polozky, otazky, predlohy] = nepotvrzene.length ? [
    podle(await sql`
      SELECT nabidka_id, sku, nazev, pocet FROM nabidky_polozky
       WHERE nabidka_id = ANY(${nepotvrzene.map((r) => r.nabidka_id)}) ORDER BY poradi, id
    `, 'nabidka_id'),
    podle(await sql`
      SELECT o.id AS osloveni_id, t.osloveni_id IS NOT NULL AS vlastni, t.text, t.z_uctu, t.odpoved
        FROM poptavky_pletarky o JOIN poptavky_otazky t ON ${dotazOsloveniSql(sql)}
       WHERE o.id = ANY(${nepotvrzene.map((r) => r.osloveni_id)}) AND t.odpoved_at IS NOT NULL
       ORDER BY t.odpoved_at, t.id
    `, 'osloveni_id'),
    podle(await sql`
      SELECT poptavka_id, sha256 FROM attachments
       WHERE poptavka_id = ANY(${nepotvrzene.map((r) => r.poptavka_id)}) AND category = 'predloha' ORDER BY sort_order, id
    `, 'poptavka_id'),
  ] : [];

  return radky.map(({
    jmeno, email, telefon, firma, ico_zakaznika: ico, zprava, udaje, pletarky_odkaz: odkaz, vyplatni_udaje: vyplatni, vyuctovani_at: vyuctovaniAt, ...z
  }) => {
    const citlive = citliveUdaje({ jmeno, email, telefon, firma, ico });
    // Termín a přízi v zadání si přál zákazník; s pletařkou platí to, co je v potvrzení.
    const { cislo, coUplest, velikost, poznamka } = zadaniProPletarku({ cislo: z.cislo, jmeno, email, telefon, firma, ico, zprava, udaje });
    const nepotvrzena = Boolean(z.osloveni_id && !z.potvrzeno_at && z.nabidka_id);
    const fotky = nepotvrzena ? predlohy.get(z.poptavka_id) ?? [] : [];
    const doklad = z.pletarka_id && druhDokladu({ ico: z.ico, platceDph: z.platce_dph, vyuctovaniAt });
    return {
      ...z,
      osloveni_id: z.osloveni_id && Number(z.osloveni_id),
      odkaz: adresaStranky(odkaz),
      podminky_odkaz: adresaStranky(z.podminky_odkaz),
      penezenka_odkaz: adresaStranky(z.penezenka_odkaz),
      termin: jenDatum(z.termin),
      plati_do: jenDatum(z.plati_do),
      prize_prijata_dne: jenDatum(z.prize_prijata_dne),
      podminky: podminky.get(z.pletarka_id) ?? null,
      prekazka_baliku: prekazky.get(z.order_id) ?? '',
      zadani: { cislo, coUplest, velikost, poznamka },
      zpravy: zpravy.get(z.osloveni_id) ?? [],
      doklad,
      udaje_chybi: doklad ? chybiUdaje(doklad, vyplatni) : [],
      prize: nepotvrzena ? prizeZNabidky(polozky.get(z.nabidka_id) ?? [], citlive) : null,
      doplneni: nepotvrzena
        ? (otazky.get(z.osloveni_id) ?? []).map((t) => ({ dotaz: t.vlastni ? zneniProPletarku(t, citlive) : t.text, odpoved: t.odpoved }))
        : null,
      predlohy: nepotvrzena ? { pocet: fotky.length, otisky: fotky.map((f) => f.sha256) } : null,
    };
  });
}

/**
 * Fotky hotového kusu u těchhle oslovení, v pořadí, jak přibývaly:
 * Map(id oslovení → [{ id (číslo přílohy), public_id, druh, path, created_at }]).
 */
export async function fotkyKusu(sql, osloveniIds) {
  const radky = osloveniIds.length ? await sql`
    SELECT osloveni_id, id, public_id, category, path, created_at FROM attachments
     WHERE osloveni_id = ANY(${osloveniIds.map(String)}) ORDER BY sort_order, id
  ` : [];
  const fotky = new Map();
  for (const { osloveni_id: osloveni, category, ...f } of radky) {
    fotky.set(Number(osloveni), [...(fotky.get(Number(osloveni)) ?? []), { ...f, druh: DRUHY_FOTEK.get(category) }]);
  }
  return fotky;
}

// ── Pravidla ───────────────────────────────────────────────────

/** Platné číslo zásilky objednávky e-shopu, nebo ''. Zrušená a vrácená zásilka se nepočítá. */
export const cisloObjednavky = (z) => (STAVY_KONECNE.includes(z.packet_status) ? '' : normalizujCisloZasilky(z.tracking_number));

/**
 * Jde v balíku objednávky hotový kus? U doručení Pletařce je v něm příze
 * a u nabídky, která není na míru, odešel dřív, než se pletařka vybrala. Totéž
 * co zakazkaPletarkySql() v src/expedice.js.
 */
export const balikNeseKus = (z) => Boolean(z.order_id) && z.na_miru === true && z.doruceni !== 'prijemce';

/** Podává se zrovna balík objednávky? Web ještě neodpověděl, číslo zásilky může za chvíli být. */
export const podavaSeBalik = (z, now) => z.podani_kod === 'bez-odpovedi' && now - z.podani_at < CEKANI_PO_TIMEOUTU_MIN * 60_000;

/** Má balík objednávky dopravce? Převzal ho, doručil, nebo ho veze zpátky. */
export const prevzalDopravce = (z) =>
  Boolean(z.prevzato_at) || jePrevzataDopravcem({ codeText: z.packet_status }) || STAVY_ZPET.includes(z.packet_status);

/** Jede už hotový kus k zákazníkovi? U Poslat zákazníkovi, jakmile balík s ním převzal dopravce. */
export const jeNaCeste = (z) => z.predano_at !== null || z.stav_poptavky === 'odeslana_zakaznikovi'
  || (z.stav_poptavky === 'poslat_zakaznikovi' && balikNeseKus(z) && cisloObjednavky(z) !== '' && prevzalDopravce(z));

/**
 * Odešel balík objednávky dřív, než byl kus hotový? Vznikl hned po zaplacení
 * a dopravce ho převzal, ale poptávka ještě není Poslat zákazníkovi. Dokud ho
 * dopravce nemá, je jeho číslo platné i pro hotový kus. Bez zpráv od dopravce
 * rozhodne vyřízená objednávka. Číslo, které zapsala obsluha, patří hotovému kusu.
 * Číslo, které už pletařka dostala, patří hotovému kusu taky.
 */
export const odeselDriv = (z) => balikNeseKus(z) && !z.cislo_rucne && cisloObjednavky(z) !== ''
  && z.stav_poptavky !== 'poslat_zakaznikovi' && !UZAVRENE.includes(z.stav_poptavky) && !jeNaCeste(z)
  && !z.zpravy?.some((m) => m.druh === 'kod' && m.klic === cisloObjednavky(z))
  && (prevzalDopravce(z) || (!z.packet_status && z.order_status === VYRIZENA));

/** Číslo zásilky, ve které jde hotový kus zákazníkovi, nebo ''. Když v balíku objednávky není, je to číslo zapsané obsluhou. */
export const cisloKusu = (z) => {
  if (!balikNeseKus(z)) return (z.zasilka_cislo ?? '').trim();
  return odeselDriv(z) ? '' : cisloObjednavky(z);
};

/**
 * Proč hotový kus nepojede v balíku, který podá One SEIL, a zásilku musí
 * založit člověk: kód z PREKAZKY_BALIKU (src/balik-po-zaplaceni.js), nebo ''.
 */
export function prekazkaKusu(z) {
  if (!z.order_id) return 'bez-objednavky';
  if (z.doruceni === 'prijemce') return 'jde-pletarce';
  if (!balikNeseKus(z)) return 'neni-zakazka';
  if (odeselDriv(z)) return 'odesel-driv';
  return normalizujCisloZasilky(z.tracking_number) && !cisloObjednavky(z) ? 'zasilka-zrusena' : '';
}

/**
 * Kdy zákazník kus převzal: zapsané u zakázky, jinak podle objednávky, když jel
 * v jejím balíku. Jinak null. U zrušené poptávky rozhoduje, jestli jel před
 * zrušením. Po výměně jede v balíku kus nové pletařky, té původní nic neříká.
 */
export const kdyPrevzal = (z) => z.doruceno_at
  ?? (jeNaCeste(z.stav === 'zrusena' ? { ...z, stav_poptavky: z.stav_pred } : z) && balikNeseKus(z) && !z.duvod_zruseni ? z.prevzato_at : null);

/**
 * Zásilka s hotovým kusem, jak ji vidí pletařka v účtu: { cislo, predano,
 * doruceno }, časy Date nebo null. Null, dokud kus nesmí k zákazníkovi:
 * u zakázek rozjetých před zavedením kontroly číslo vzniklo hned po zaplacení.
 * Číslo balíku s přízí to není nikdy (cisloKusu()). Zásilce, kterou už podala,
 * číslo zůstane, i když se vrátila.
 */
export function zasilkaKusu(z) {
  if (z.stav !== 'vybrana' || !PO_POSLANI.includes(z.stav_poptavky)) return null;
  const cislo = cisloKusu(z) || (z.predano_at && balikNeseKus(z) ? normalizujCisloZasilky(z.tracking_number) : '');
  return cislo ? { cislo, predano: z.predano_at, doruceno: kdyPrevzal(z) } : null;
}

/**
 * Smí se u zakázky teď zapsat, jak jde práce: příchod příze, fotky hotového
 * kusu a Mám upleteno? Jen vybraná pletařka se závazným potvrzením nebo
 * s rozjetou zakázkou, ke které už jde příze (krokProPletarku() „plete“), než
 * upletení ohlásí a než kus smí k zákazníkovi. Když mezitím přestala
 * spolupracovat, rozpletené dokončí. Totéž platí pro obsluhu, která to
 * zapisuje za ni.
 */
export const lzeHlasitPraci = (z) => z.stav === 'vybrana' && PRED_POSLANIM.includes(z.stav_poptavky) && !z.upleteno_at
  && Boolean(z.potvrzeno_at || z.stav_poptavky === 'prize_odeslana' || (!z.potvrdit_samo && maPrizi(z)));

/** Musí být k Mám upleteno i fotka štítku? Jen když jsme ho slíbili přibalit k přízi: závazné potvrzení s dnem, kdy dorazí. */
export const stitekPovinny = (z) => Boolean(z.potvrzeno_at && z.potvrzeni?.prizeDo);

/** Jde balík objednávky přímo k ní, takže je v něm příze? Po výměně pletařky ne, je na jméno té původní. */
const balikNesePrizi = (z) => z.doruceni === 'prijemce' && z.prijemce_pletarka_id === z.pletarka_id;

/** Jde příze k téhle pletařce? Platný štítek pro ni a tuhle poptávku, nebo číslo balíku objednávky, který jde přímo k ní. */
const maPrizi = (z) => z.ma_stitek || (balikNesePrizi(z) && cisloObjednavky(z) !== '');

/**
 * Odešla jí příze? Podle stavu poptávky, ve kterém zakázku měla, dne příchodu
 * nebo balíku objednávky. Vydaný štítek sám ještě ne, balík obsluha nemusela podat.
 */
export const prizeOdesla = (z, stav = z.stav_poptavky) =>
  VYROBNI_STAVY.has(stav) || z.prize_prijata_dne !== null || (balikNesePrizi(z) && cisloObjednavky(z) !== '');

/** Zakázka rozjetá bez závazného potvrzení: samo už neodejde, poslat ho může jen obsluha. */
export const jeRucne = (z) => !z.potvrzeno_at && (!z.potvrdit_samo || VYROBNI_STAVY.has(z.stav_poptavky));

const naDobirku = (z) => z.payment_method === 'Dobírka';

/** Kdy k pletařce nejpozději dorazí příze, když závazné potvrzení odejde dnes. */
const prizeDoPodle = (dnes) => pridejDny(dnes, PRIZE_DORAZI_DNU);

const chybiSouhlas = (z, dnes) => !maSouhlas(z.podminky, { ico: z.ico, dnes });
/** Co z toho chybí: souhlas samotný, nebo jen prohlášení (platí rok). */
const coChybi = (z) => (z.podminky ? 'prohlášení pletařky o práci bez IČO' : 'souhlas pletařky s podmínkami');
const vyprsela = (z, dnes) => platiDo(z) !== null && platiDo(z) < dnes;
/** Zbývá po přízi na pletení málo času? */
const terminNevychazi = (z, prizeDo) => z.termin < pridejDny(prizeDo, REZERVA_PLETENI_DNU);

/** Co závaznému potvrzení brání, v pořadí, ve kterém se to říká obsluze i pletařce (krokProPletarku()): [kód, platí?]. */
const PREKAZKY_POTVRZENI = [
  ['nabidka', (z) => !z.nabidka_id],
  ['ceka-zaplaceni', (z) => !z.zaplaceno_at],
  ['nespolupracuje', (z) => z.pletarka_stav !== 'spolupracuje' || z.profil_smazan_at !== null],
  ['nastaveni', (z) => !z.podminky_odkaz],
  ['termin', (z, dnes) => z.cena_prace === null || !z.termin || terminNevychazi(z, prizeDoPodle(dnes))],
  ['souhlas', chybiSouhlas],
  ['platnost', vyprsela],
  ['prize', (z) => Boolean(z.prize?.kontrola)],
];

/**
 * Co brání závaznému potvrzení: kód první překážky, nebo null. Čistá funkce nad
 * řádkem nactiZakazky(). Jestli je pletařka vybraná, neřeší: karta podle toho
 * předem řekne, co se po výběru stane. `krome` = kódy, které volající řeší jinak.
 */
export function prekazkaPotvrzeni(z, { now = new Date(), krome = [] } = {}) {
  const dnes = prazskeDatum(now);
  return PREKAZKY_POTVRZENI.find(([kod, plati]) => !krome.includes(kod) && plati(z, dnes))?.[0] ?? null;
}

/** Překážky, které obsluha při ručním poslání smí přejít, nebo je vyřeší ve formuláři. */
const RESI_OBSLUHA = ['nespolupracuje', 'termin', 'prize'];

/** Co e-mail o výběru řekne o nabídce a souhlasu: údaje pro emailRozhodnuti('vybrana'). Bere řádek nactiZakazky(). */
export function udajeVyberu(z, { now = new Date() } = {}) {
  const dnes = prazskeDatum(now);
  return {
    podminkyOdkaz: z.podminky_odkaz, zaplaceno: z.zaplaceno_at !== null, platiDo: platiDo(z),
    vyprsela: vyprsela(z, dnes), chybiSouhlas: chybiSouhlas(z, dnes), bezIco: !z.ico,
  };
}

/** Do kdy zaplatit odměnu (YYYY-MM-DD): co nastane dřív. Bez předání i převzetí null. */
export function splatnostOdmeny(z) {
  const dny = [];
  const prevzal = kdyPrevzal(z);
  if (prevzal) dny.push(pridejDny(prazskeDatum(prevzal), ODMENA_PO_PREVZETI_DNU));
  if (z.predano_at) dny.push(pridejDny(prazskeDatum(z.predano_at), ODMENA_PO_PREDANI_DNU));
  return dny.sort()[0] ?? null;
}

/** Mohlo jí touhle zprávou odejít číslo zásilky? I když o e-mailu nevíme jistě. Potom jí řekneme, že už neplatí. */
const mohloOdejitCislo = (m) => m.druh === 'kod' && (m.odeslano_at !== null || (m.pokus_at !== null && ['', NEJISTE].includes(m.chyba)));

/**
 * Jak zakázka skončila pletařce, která ji už nemá (zrušená poptávka, výměna):
 * vstup vyporadani() a k němu `potvrzeno`. Stejně z toho odpoví e-mail i účet.
 * Bere řádek nactiZakazky(). Poptávka se po rozhodnutí hýbe dál, proto
 * rozhoduje její stav před ním. Kus předala i ta, u které den předání nikdo
 * nezapsal, ale zákazník ho má nebo poptávka byla Odeslaná či Hotová. `doplnuje`
 * (jen když platí) = kus jsme jí vrátili k doplnění, i když číslo zásilky už
 * dostala. Obsluha ho pustila k zákazníkovi i bez nových fotek: už nedoplňuje.
 */
export function konecZakazky(z) {
  const stav = z.stav === 'vybrana' ? z.stav_poptavky : z.stav_pred;
  const smime = odstoupitOd(z);
  return {
    potvrzeno: z.potvrzeno_at !== null,
    duvod: z.duvod_zruseni,
    poLhute: smime !== null && z.rozhodnuto_at !== null && prazskeDatum(z.rozhodnuto_at) >= smime,
    kod: z.zpravy.some(mohloOdejitCislo),
    predano: z.predano_at !== null || z.doruceno_at !== null || ['odeslana_zakaznikovi', 'hotova'].includes(stav),
    upleteno: z.upleteno_at !== null,
    ...(z.doplnit_text && !z.upleteno_at && !PO_POSLANI.includes(stav) ? { doplnuje: true } : {}),
    prize: z.ma_stitek || prizeOdesla(z, stav),
  };
}

/** Má pletařka, která zakázku už nemá, u sebe přízi, na kterou čekáme? Stejně jí to řekne e-mail i účet. */
export const cekaSeNaPrizi = (z) => z.stav === 'zrusena' && !z.prize_zpet_at && vyporadani(konecZakazky(z)).vratitPrizi;

// ── Co teď: obsluha ────────────────────────────────────────────

const POSLAT_POTVRZENI = Object.freeze({ kod: 'poslat-potvrzeni', text: 'Poslat závazné potvrzení' });

/** Adresa zakázky v účtu pletařky, nebo ''. */
const adresaZakazky = (z) => (z.odkaz ? `${z.odkaz}/${z.osloveni_id}` : '');

/**
 * Co zpráva řekne o odměně: jaký doklad pletařka dostane, jestli chybí, kam peníze
 * poslat, a adresa Peněženky v účtu ('' = e-shop ji nemá a zpráva o ní nemluví).
 * Mění se nezávisle na zakázce, do snímku smlouvy proto nepatří (zapisVysledek()).
 */
const oVyplate = (z) => ({ doklad: z.doklad, udajeChybi: z.udaje_chybi.length > 0, penezenka: z.penezenka_odkaz });

const najdiZpravu = (z, druh, klic) => z.zpravy.find((m) => m.druh === druh && m.klic === klic);

/** Neprošla ani napotřetí, nebo třetí pokus skončil bez výsledku? Sama se zpráva už nepošle. */
const jeVycerpana = (m, now) => m.pokusu >= MAX_POKUSU && (m.chyba !== '' || now - m.pokus_at > ZABOR_MINUT * 60_000);

/** Dovětek kroku, ve kterém se čeká na pletařku: jestli o tom ví z e-mailu „zbývá jedna věc“. */
function vetaZbyva(z, klic, now) {
  const m = najdiZpravu(z, 'zbyva', klic);
  if (m?.odeslano_at) return ` Napsali jsme jí o tom ${ceskeDatum(prazskeDatum(m.odeslano_at))}.`;
  return m && jeVycerpana(m, now) ? ` E-mail o tom se jí nepodařilo poslat${m.chyba && ` (${m.chyba})`}, napište jí sami.` : '';
}

/** Jak zpráva dopadla: text, tlačítko po chybě a po posledním neúspěchu připomínka. `m` = její řádek, nebo nic. */
function stavZpravy(m, now, { ceka, chyba, tlacitko, pripominka }) {
  const vycerpana = Boolean(m) && jeVycerpana(m, now);
  if (!m?.chyba && !vycerpana) return { text: ceka };
  return {
    text: `${chyba}: ${m.chyba || 'poslední pokus skončil bez výsledku'}`,
    naliehave: vycerpana, tlacitko,
    ...(vycerpana ? { klicPripominky: `${m.druh}:${m.id}`, textPripominky: pripominka } : {}),
  };
}

/**
 * Zpráva „Zákazník zaplatil, zbývá jedna věc“, nebo null: už odešla, nebo je
 * pletařka vybraná až v zaplacené zakázce a ví to z e-mailu o výběru.
 */
function zpravaZbyva(z, duvod, klic) {
  if (!(z.rozhodnuto_at < z.zaplaceno_at) || najdiZpravu(z, 'zbyva', klic)?.odeslano_at) return null;
  const data = {
    duvod, cislo: z.cislo, coUplest: z.zadani.coUplest, cena: z.cena_prace, termin: z.termin, pletarkaPlatceDph: z.platce_dph,
    odkaz: adresaZakazky(z), podminkyOdkaz: z.podminky_odkaz, bezIco: !z.ico,
  };
  return { druh: 'zbyva', klic, data };
}

/**
 * Zpráva „Kam máme poslat odměnu?“, nebo null: na řadě není, už odešla, nebo
 * e-shop Peněženku nemá. O části odměny ani o té, na které se mají teprve
 * domluvit, nic neslibuje. Neposílá ji zpracujZakazky(), ale tikOdmen().
 */
export function zpravaUdaje(z, { now = new Date() } = {}) {
  if (!z.penezenka_odkaz || krokOdmeny(z, { now })?.kod !== 'odmena-udaje' || najdiZpravu(z, 'zbyva', 'udaje')?.odeslano_at) return null;
  return { druh: 'zbyva', klic: 'udaje', data: { duvod: 'udaje', cislo: z.cislo, coUplest: z.zadani.coUplest, ...oVyplate(z) } };
}

/** Co říct, dokud zákazník nezaplatil: jestli potvrzení odejde samo a co mu potom bude bránit. */
function textCekaZaplaceni(z, now) {
  const dnes = prazskeDatum(now);
  const potom = prekazkaPotvrzeni(z, { now, krome: ['ceka-zaplaceni'] });
  if (potom === 'nespolupracuje') return 'Čekáme na platbu. Pletařka už nespolupracuje, závazné potvrzení samo neodejde.';
  if (potom === 'nastaveni' || jeRucne(z)) return 'Čekáme na platbu.';
  if (potom === 'termin') {
    return `Čekáme na platbu. ${z.termin && z.cena_prace !== null
      ? `Termín ${ceskeDatum(z.termin)} ale už nevychází, domluvte nový a zapište ho.`
      : 'Chybí ale cena nebo termín pletařky, domluvte je a zapište.'}`;
  }
  const vety = [z.prize?.kontrola
    ? 'Čekáme na platbu. Závazné potvrzení potom pošlete ručně, nejdřív je potřeba zkontrolovat přízi.'
    : 'Čekáme na platbu. Závazné potvrzení potom odejde samo.'];
  if (chybiSouhlas(z, dnes)) vety.push(`Chybí ale ${coChybi(z)}.`);
  const plati = platiDo(z);
  if (vyprsela(z, dnes)) vety.push(`Nabídka pletařky vypršela ${ceskeDatum(plati)}.`);
  else if (plati !== null && plati <= pridejDny(dnes, PLATNOST_BRZY_DNU)) vety.push(`Nabídka pletařky platí jen do ${ceskeDatum(plati)}.`);
  return vety.join(' ');
}

/** Nabídka zákazníkovi, která ještě není schválená: poslat, opravit, nebo počkat. */
function textNabidky(z) {
  if (!z.nabidka_odeslana) return 'Pošlete zákazníkovi nabídku.';
  if (z.nabidka_chybi === 'prace') return 'V nabídce, kterou má zákazník, chybí řádek Práce pletařky. Doplňte ho a nabídku pošlete znovu.';
  if (z.nabidka_chybi === 'pouceni') return VETA_BEZ_POUCENI;
  return 'Nabídku má zákazník, čekáme na schválení.';
}

/**
 * Vybraná, které závazné potvrzení ještě neodešlo: co mu brání, nebo že se
 * posílá. Snímek smlouvy je v `zprava.data` a s ním adresa zakázky v účtu
 * a oVyplate().
 */
function krokPotvrzeni(z, now, krome = []) {
  const kod = prekazkaPotvrzeni(z, { now, krome });
  const prizeDo = prizeDoPodle(prazskeDatum(now));
  switch (kod) {
    case 'nabidka':
      return { kod, text: textNabidky(z) };
    case 'ceka-zaplaceni':
      return naDobirku(z)
        ? { kod, text: 'Zákazník platí dobírkou, závazné potvrzení pošlete ručně.', naliehave: true, tlacitko: POSLAT_POTVRZENI }
        : { kod, text: textCekaZaplaceni(z, now) };
    case 'nespolupracuje':
      return {
        kod, text: 'Pletařka už nespolupracuje. Když zakázku dokončí, pošlete jí potvrzení ručně. Jinak ji vyměňte.',
        naliehave: true, tlacitko: POSLAT_POTVRZENI, klicPripominky: kod,
      };
    case 'nastaveni':
      return {
        kod, text: 'V nastavení e-shopu chybí odkaz na podmínky spolupráce. Bez něj závazné potvrzení neodejde.',
        naliehave: true, tlacitko: { kod: 'nastaveni', text: 'Otevřít nastavení' }, klicPripominky: kod,
      };
    case 'souhlas': {
      const text = `${z.zaplaceno_at ? 'Zákazník zaplatil, chybí ale' : 'Chybí'} ${coChybi(z)}.`;
      return {
        kod, text: text + vetaZbyva(z, kod, now), textPripominky: text,
        naliehave: true, tlacitko: { kod: 'zapsat-souhlas', text: 'Zapsat souhlas z e-mailu' },
        zprava: zpravaZbyva(z, kod, kod), klicPripominky: kod,
      };
    }
    case 'platnost': {
      const klic = `${kod}:${platiDo(z)}`;
      const text = `Nabídka pletařky vypršela ${ceskeDatum(platiDo(z))}. Ověřte, že platí dál.`;
      return {
        kod, text: text + vetaZbyva(z, klic, now), textPripominky: text,
        naliehave: true, tlacitko: { kod: 'prodlouzit', text: 'Nabídka platí dál' },
        zprava: zpravaZbyva(z, kod, klic), klicPripominky: klic,
      };
    }
    case 'termin':
      return {
        kod, text: z.termin && z.cena_prace !== null
          ? `Termín ${ceskeDatum(z.termin)} nevychází, příze dorazí až ${ceskeDatum(prizeDo)}. Domluvte nový a zapište ho.`
          : 'Chybí cena nebo termín pletařky. Domluvte je a zapište.',
        naliehave: true, tlacitko: { kod: 'dohoda', text: 'Zapsat jinou cenu nebo termín' }, klicPripominky: `${kod}:${z.termin ?? ''}`,
      };
    case 'prize':
      return {
        kod, text: 'Zkontrolujte, jakou přízi pletařce potvrdíme.', naliehave: true, tlacitko: POSLAT_POTVRZENI, klicPripominky: kod,
      };
    default: {
      const snimek = {
        cislo: z.cislo, objednavka: z.order_number ?? '', cena: z.cena_prace, termin: z.termin, prize: z.prize.text, prizeDo,
        zadani: z.zadani, doplneni: z.doplneni, predlohy: z.predlohy, verze: z.verze, podminkyOdkaz: `${z.podminky_odkaz}/${z.verze}`,
        pletarkaPlatceDph: z.platce_dph, kdo: null,
      };
      return {
        kod: 'potvrzeni', zprava: { druh: 'potvrzeni', klic: '', data: { ...snimek, odkaz: adresaZakazky(z), ...oVyplate(z) } },
        ...stavZpravy(najdiZpravu(z, 'potvrzeni', ''), now, {
          ceka: 'Závazné potvrzení se posílá.', chyba: 'Nepodařilo se odeslat', tlacitko: POSLAT_POTVRZENI,
          pripominka: 'Závazné potvrzení pletařce se nepodařilo odeslat. Pošlete ho znovu.',
        }),
      };
    }
  }
}

/** Předání zapsala obsluha, ale dopravce balík nemá: zná jen data zásilky, nebo ji zrušil. */
const nemaDopravce = (z) => Boolean(z.osloveni_id) && balikNeseKus(z) && ['received data', 'cancelled'].includes(z.packet_status);

/** Vrací se hotový kus od zákazníka zpátky? */
const vraciSe = (z) => balikNeseKus(z) && STAVY_ZPET.includes(z.packet_status);

/** Na zásilku s kusem se dopravce ptáme a ještě nikdy neřekl, co s ní je: číslo nezná, nebo na něj neumí odpovědět. */
const neznaDopravce = (z) => Boolean(z.osloveni_id) && balikNeseKus(z) && cisloObjednavky(z) !== '' && Boolean(z.packet_checked_at)
  && ['', 'unknown'].includes(z.packet_status);

/** Krok zásilky, o které dopravce nic neví ani týden od `od` (pletařka dostala číslo, předání) a od zápisu čísla, nebo null. */
function krokNezname(z, kod, od, now) {
  const posledni = [od, z.cislo_od].filter(Boolean).map((d) => prazskeDatum(d)).sort().at(-1);
  if (!neznaDopravce(z) || !posledni || prazskeDatum(now) < pridejDny(posledni, NEPODANY_PO_DNECH)) return null;
  const cislo = cisloObjednavky(z);
  return {
    kod, text: `Zásilkovna o zásilce ${formatujCisloZasilky(cislo)} nic neví. Zkontrolujte číslo.`,
    naliehave: true, klicPripominky: `neznama-zasilka:${cislo}`,
  };
}

/** Klíč připomínky zrušené zásilky, jejíž číslo už pletařka má. */
const klicZrusene = (z) => `zrusena-zasilka:${normalizujCisloZasilky(z.tracking_number)}`;

/** Hotový kus jede k zákazníkovi a ještě ho nepřevzal; bez pletařky i když převzal, odměnu nikdo nečeká. */
function krokNaCeste(z, now) {
  const kod = 'na-ceste';
  if (kdyPrevzal(z)) return { kod, text: 'Zákazník balík převzal. Označte poptávku jako Hotovou.' };
  if (vraciSe(z)) {
    return {
      kod, text: 'Balík se od zákazníka vrací. Domluvte se s ním, a když kus pošlete znovu, zapište nové číslo zásilky.',
      naliehave: true, klicPripominky: `vraceny:${normalizujCisloZasilky(z.tracking_number)}`,
    };
  }
  if (nemaDopravce(z) && z.packet_status === 'cancelled') {
    return {
      kod, text: 'Zásilkovna zásilku zrušila. Když kus ještě neodešel, smažte den předání, vraťte poptávku na Poslat zákazníkovi a zapište číslo nové zásilky, pletařce odejde samo. Když ho poslala jinak, zapište na kartě, kdy ho zákazník převzal.',
      // V dřívějším stavu karta řádek Balík nemá a číslo zapsat nejde.
      naliehave: true, tlacitko: [...PRED_POSLANIM, 'poslat_zakaznikovi', 'odeslana_zakaznikovi'].includes(z.stav_poptavky) ? ZAPSAT_CISLO : null,
      klicPripominky: klicZrusene(z),
    };
  }
  const neznama = krokNezname(z, kod, z.predano_at, now);
  if (neznama) return neznama;
  // Den obsluha smazala, nebo ho sledování nemá odkud vzít. Dopravce, kterého se ještě nikdo nezeptal, ho doplnit může.
  if (z.osloveni_id && !z.predano_at && !(balikNeseKus(z) && cisloObjednavky(z) && !z.packet_status)) {
    return {
      kod, text: 'Chybí den, kdy pletařka kus předala. Zjistěte ho a zapište na kartě, podle něj se počítá, do kdy zaplatit odměnu. Když kus ještě neodešel, vraťte poptávku na Poslat zákazníkovi.',
      naliehave: true, klicPripominky: 'bez-predani',
    };
  }
  // Číslo zapsané až po předání (nová zásilka místo vrácené, opravený překlep) počítá znovu.
  const den = z.predano_at ?? (balikNeseKus(z) ? z.packet_status_at : null);
  const noveCislo = Boolean(den) && balikNeseKus(z) && z.cislo_od > den;
  const od = noveCislo ? z.cislo_od : den;
  const uz = (dnu) => Boolean(od) && prazskeDatum(now) >= pridejDny(prazskeDatum(od), dnu);
  if (nemaDopravce(z)) {
    const dlouho = uz(NEPODANY_PO_DNECH);
    return {
      kod, text: `Zásilkovna balík zatím nemá. ${noveCislo ? 'Podejte ho, nebo se zeptejte' : 'Zeptejte se'} pletařky, jestli ho podala. Když kus poslala jinak, zapište na kartě, kdy ho zákazník převzal.`,
      naliehave: dlouho, klicPripominky: dlouho && `nema:${cisloObjednavky(z)}`,
    };
  }
  if (uz(NEDORUCENY_PO_DNECH)) {
    return {
      kod, text: balikNeseKus(z) && (cisloObjednavky(z) || !z.osloveni_id) ? `Zákazník balík nepřevzal ani po ${NEDORUCENY_PO_DNECH} dnech.`
        : 'Zjistěte, jestli zákazník balík převzal, a zapište ten den na kartě.',
      naliehave: true, klicPripominky: ['nedoruceny', cisloKusu(z)].filter(Boolean).join(':'),
    };
  }
  // Zásilka založená místo vrácené nebo zrušené: dopravce o ní ještě nic neřekl a pletařce její číslo neodešlo.
  if (noveCislo && !z.packet_status) {
    return { kod, text: `Nové číslo zásilky je zapsané, čekáme, až balík převezme Zásilkovna.${z.osloveni_id ? ' Jestli ho podává pletařka, pošlete jí číslo i štítek.' : ''}` };
  }
  return { kod, text: 'Balík je na cestě k zákazníkovi.' };
}

/**
 * Krok na-ceste a za jeho větou odměna, jen pro toho, kdo ji vyřizuje: když je
 * na řadě (krokOdmeny()), její krok i s tlačítkem, u vracejícího se balíku do té
 * doby den, od kterého ji půjde schválit. Připomínka o odměně nemluví.
 */
function krokNaCesteSOdmenou(z, now, smiOdmeny) {
  const krok = krokNaCeste(z, now);
  if (!smiOdmeny) return krok;
  const pridej = ({ text, naliehave = false, tlacitko = null }) => ({
    ...krok, text: `${krok.text} ${text}`, textPripominky: krok.text, naliehave: krok.naliehave || naliehave, tlacitko: krok.tlacitko ?? tlacitko,
  });
  const odmena = krokOdmeny(z, { now });
  if (odmena) return odmena.kod === 'odmena-zaplacena' ? krok : pridej(odmena);
  const od = vraciSe(z) && schvalitOd(z);
  return od ? pridej({ text: `Odměnu dostane i tak, schválit ji půjde ${ceskeDatum(od)}.` }) : krok;
}

/** Web balík nepotvrdil a zásilka mohla vzniknout (podani_baliku.kod 'nejiste', po delší době i 'bez-odpovedi'). */
export const VETA_BALIK_NEJISTY = 'Balík mohl v Zásilkovně vzniknout. Než ho podáte znovu, podívejte se tam.';

const ZAPSAT_CISLO = Object.freeze({ kod: 'cislo-zasilky', text: 'Zapsat číslo zásilky' });
const ZKUSIT_ZNOVU = Object.freeze({ kod: 'podat-balik', text: 'Zkusit znovu' });

/** Proč zakázka u Poslat zákazníkovi nemá platné číslo zásilky a co s tím: { text, tlacitko? }. */
export function procNeniBalik(z, now = new Date()) {
  if (z.doruceni === 'prijemce') return { text: 'Zapište číslo zásilky zákazníkovi.', tlacitko: ZAPSAT_CISLO };
  const prekazka = prekazkaKusu(z) || ((z.tracking_number ?? '').trim() && 'neplatne-cislo');
  if (prekazka) return { text: textPrekazky(prekazka, z), tlacitko: ZAPSAT_CISLO };
  if (z.prekazka_baliku) return { text: textPrekazky(z.prekazka_baliku, z), tlacitko: ZKUSIT_ZNOVU };
  if (podavaSeBalik(z, now)) return { text: 'Balík zákazníkovi se právě podává. Za pár minut stránku obnovte.' };
  if (['bez-odpovedi', 'nejiste'].includes(z.podani_kod)) {
    return { text: `${VETA_BALIK_NEJISTY} Když tam není, zkontrolujte výdejní místo zákazníka, mohlo mezitím zaniknout.`, tlacitko: ZKUSIT_ZNOVU };
  }
  return { text: z.podani_chyba ? `Balík zákazníkovi se nepodal: ${z.podani_chyba}` : 'Balík zákazníkovi ještě nevznikl.', tlacitko: ZKUSIT_ZNOVU };
}

/** Hotový kus smí k zákazníkovi: balík, číslo zásilky pro pletařku, předání. */
function krokBaliku(z, now) {
  const cislo = cisloKusu(z);
  if (!cislo) {
    // Zrušit zásilku může dopravce i dny potom, co její číslo pletařka dostala.
    const zrusena = prekazkaKusu(z) === 'zasilka-zrusena' && z.zpravy.some(mohloOdejitCislo);
    return { kod: 'balik', naliehave: true, ...procNeniBalik(z, now), klicPripominky: zrusena && klicZrusene(z) };
  }
  const m = najdiZpravu(z, 'kod', cislo);
  if (m?.odeslano_at) {
    const neznama = krokNezname(z, 'podani', m.odeslano_at, now);
    if (neznama) return neznama;
    const dostala = prazskeDatum(m.odeslano_at);
    const dlouho = prazskeDatum(now) >= pridejDny(dostala, NEPODANY_PO_DNECH);
    const text = !balikNeseKus(z) ? 'Pletařka má číslo zásilky. Tuhle zásilku nesledujeme: zeptejte se jí, kdy balík podala, a zapište ten den na kartě.'
      : dlouho ? `Pletařka má číslo zásilky od ${ceskeDatum(dostala)} a balík ještě nepodala. Ozvěte se jí.` : 'Pletařka má číslo zásilky, čekáme, až balík podá.';
    return { kod: 'podani', text, naliehave: dlouho, klicPripominky: dlouho && `nepodano:${cislo}` };
  }
  const data = {
    cislo: z.cislo, coUplest: z.zadani.coUplest, zasilka: cislo, upleteno: z.upleteno_at !== null,
    stitek: z.stitek_v_emailu && balikNeseKus(z), bezIco: !z.ico, odkaz: adresaZakazky(z),
    jineCislo: z.zpravy.some((m) => m.klic.split('|')[0] !== cislo && mohloOdejitCislo(m)), ...oVyplate(z), fakturaKam: z.faktury_email,
  };
  return {
    kod: 'kod-neodesel', zprava: { druh: 'kod', klic: cislo, data },
    ...stavZpravy(m, now, {
      ceka: 'Pletařka ještě nemá číslo zásilky.', chyba: 'Číslo zásilky se zatím nepodařilo poslat',
      tlacitko: { kod: 'poslat-cislo', text: 'Poslat číslo znovu' },
      pripominka: 'Číslo zásilky se pletařce nepodařilo poslat. Pošlete ho znovu, nebo jí ho napište sami.',
    }),
  };
}

const OZNACIT_HOTOVOU = Object.freeze({ kod: 'hotova', text: 'Označit jako hotovou' });
const OTEVRIT_ODMENU = Object.freeze({ kod: 'odmena', text: 'Otevřít odměnu' });
const ZAPSAT_UDAJE = Object.freeze({ kod: 'udaje-vyplaty', text: 'Zapsat údaje za ni' });
const SCHVALIT_ODMENU = Object.freeze({ kod: 'schvalit-odmenu', text: 'Schválit odměnu' });
const PRIRADIT_FAKTURU = Object.freeze({ kod: 'schvalit-odmenu', text: 'Přiřadit fakturu' });

/** Jeden krok odměny. `bezCastky` = znění do připomínky, když se od věty na kartě liší. */
const krokSOdmenou = (kod, text, tlacitko, { bezCastky = text, naliehave = true } = {}) =>
  ({ kod, text, textPripominky: bezCastky, naliehave, tlacitko });

/** Co s odměnou, o které už je rozhodnuto. Dokud něco nesedí, k platbě nevybízí. */
function krokRozhodnute({
  stav, zaplaceno, k_vyplate: naUcet, splatnost, jiny_ucet: jinyUcet, vedena_zaplacena: vedenaZaplacena, platba_v_bance: platbaVBance, nesouhlas,
}) {
  if (stav === 'neni' || zaplaceno) {
    return krokSOdmenou('odmena-zaplacena',
      `${stav === 'neni' ? 'Zakázka je bez odměny.' : 'Odměna je zaplacená.'} Označte poptávku jako Hotovou.`, OZNACIT_HOTOVOU);
  }
  if (jinyUcet) return krokSOdmenou('odmena-ucet', VETY_NEPLATIT.ucet, OTEVRIT_ODMENU);
  // Fakturu mohl jako zaplacenou označit člověk nebo import, platba v bance se mohla nespárovat. K druhé platbě se nevybízí.
  if (vedenaZaplacena) return krokSOdmenou('odmena-overit', VETY_NEPLATIT.zaplacena, OTEVRIT_ODMENU);
  if (platbaVBance) return krokSOdmenou('odmena-overit', VETY_NEPLATIT.platba, OTEVRIT_ODMENU);
  const doKdy = ceskeDatum(splatnost);
  if (nesouhlas) {
    const nesedi = 'Pletařka píše, že v dokladu něco nesedí.';
    return krokSOdmenou('odmena-nesouhlas', `${nesedi} Domluvte se s ní, zaplatit máte do ${doKdy}.`, OTEVRIT_ODMENU, { bezCastky: nesedi });
  }
  return krokSOdmenou('odmena-platba', `Zaplaťte ${kc(naUcet)} do ${doKdy}. QR kód je u odměny.`, OTEVRIT_ODMENU,
    { bezCastky: `Zaplaťte odměnu do ${doKdy}. QR kód je u odměny.` });
}

/**
 * Co teď udělat s odměnou za zakázku: { kod, text, textPripominky, naliehave,
 * tlacitko }, první shoda vyhrává. Bere řádek nactiZakazky(), i hotové, zrušené
 * a vyměněné. Karta z něj skládá krok a tikOdmen() připomínky obsluze:
 * `textPripominky` je bez částky, upozornění svítí i na zamčeném telefonu.
 * Naléhavé je, co má udělat obsluha, jinak se čeká na pletařku.
 *
 * Null = odměna na řadě není: pletařka na ni nemá nárok, nebo ji ještě nejde
 * schválit (schvalitOd()). Když u otevřené zakázky chybí den předání nebo
 * dopravce balík nemá, říká to obsluze krok na-ceste.
 */
export function krokOdmeny(z, { now = new Date() } = {}) {
  if (z.odmena) return krokRozhodnute(z.odmena);
  const narok = narokNaOdmenu(z);
  if (!narok) return null;
  const od = schvalitOd(z);
  const otevrena = z.stav === 'vybrana' && !UZAVRENE.includes(z.stav_poptavky);
  if (!od && !otevrena) return krokSOdmenou('odmena-predani', 'Zapište, kdy pletařka kus předala, nebo kdy ho zákazník převzal.', SCHVALIT_ODMENU);
  if (!od || (!kdyPrevzal(z) && od > prazskeDatum(now))) return null;

  if (narok !== 'cela') return krokSOdmenou('odmena-cast', 'Domluvte se na části odměny a schvalte ji.', SCHVALIT_ODMENU);
  if (z.udaje_chybi.length) {
    const nevyplnila = 'Pletařka ještě nevyplnila, kam peníze poslat.';
    return krokSOdmenou('odmena-udaje', nevyplnila + vetaZbyva(z, 'udaje', now), ZAPSAT_UDAJE, { bezCastky: nevyplnila, naliehave: false });
  }
  const { cena } = platnaDohoda(z);
  if (z.doklad === 'faktura') {
    const naUcet = kVyplate(cena, z);
    const veta = (kolik) => `Čekáme na její fakturu${kolik}. Až přijde, přiřaďte ji.`;
    return krokSOdmenou('odmena-faktura', veta(naUcet === null ? '' : ` na ${kc(naUcet)}`), PRIRADIT_FAKTURU, { bezCastky: veta(''), naliehave: false });
  }
  const splatnost = splatnostOdmeny(z);
  const veta = (kolik) => `Schvalte odměnu${kolik}${splatnost ? `, zaplatit ji máte do ${ceskeDatum(splatnost)}` : ''}.`;
  return krokSOdmenou('odmena', veta(cena === null ? '' : ` ${kc(cena)}`), SCHVALIT_ODMENU, { bezCastky: veta('') });
}

/** Krok odměny na kartě. Kdo na odměny nemá právo, dozví se jen, že ji vyřizuje někdo jiný, a nakonec že je zaplacená. */
function krokOdmenyNaKarte(z, now, smiOdmeny) {
  const krok = krokOdmeny(z, { now });
  if (smiOdmeny) return krok;
  return krok.kod === 'odmena-zaplacena' ? { ...krok, tlacitko: null }
    : { kod: 'odmena-vyrizuje', text: 'Kus je předaný. Odměnu vyřizuje ten, kdo má na starosti účetnictví.' };
}

/** Závazně potvrzená zakázka, nebo rozjetá bez potvrzení: od příze po odměnu. */
function krokVyroby(z, now, smiOdmeny) {
  const dnes = prazskeDatum(now);
  if (kdyPrevzal(z)) return krokOdmenyNaKarte(z, now, smiOdmeny);
  if (jeNaCeste(z)) return krokNaCesteSOdmenou(z, now, smiOdmeny);
  if (z.stav_poptavky === 'poslat_zakaznikovi') return krokBaliku(z, now);
  if (z.upleteno_at) {
    const upleteno = prazskeDatum(z.upleteno_at);
    const podruhe = dnes >= pridejPracovniDny(upleteno, 1);
    return {
      kod: 'kontrola',
      text: `Prohlédněte si fotky. Když je kus v pořádku, pošlete ho zákazníkovi, jinak ho vraťte k doplnění. Pletařce jsme odpověď slíbili do ${ceskeDatum(pridejPracovniDny(upleteno, ODPOVED_NA_FOTKY_DNU))}.`,
      naliehave: true, klicPripominky: `kontrola:${z.upleteno_at.toISOString()}${podruhe ? ':znovu' : ''}`,
      // Dokud v balíku objednávky kus být nemůže, posun by neprošel: nejdřív číslo nové zásilky (řádek Balík na kartě).
      tlacitko: PRED_POSLANIM.includes(z.stav_poptavky) && !odeselDriv(z)
        ? { kod: 'poslat-zakaznikovi', text: 'Poslat zákazníkovi' } : null,
    };
  }
  if (z.doplnit_text) {
    const od = prazskeDatum(z.doplnit_at);
    return od && dnes >= pridejDny(od, NEDOPLNENO_PO_DNECH) ? {
      kod: 'doplnit', text: `Na doplnění čekáme už od ${ceskeDatum(od)}. Ozvěte se pletařce.`,
      naliehave: true, klicPripominky: `doplnit:${z.doplnit_at.toISOString()}`,
    } : { kod: 'doplnit', text: `Čekáme na doplnění: ${z.doplnit_text}` };
  }
  const { termin } = platnaDohoda(z);
  if (!VYROBNI_STAVY.has(z.stav_poptavky) && !z.prize_prijata_dne) {
    // Bez potvrzení není den, do kdy jsme přízi slíbili, ani od čeho počítat připomínky.
    const prizeDo = z.potvrzeni?.prizeDo;
    const spechat = Boolean(prizeDo) && dnes >= pridejDny(prizeDo, -PRIZE_ZNOVU_DNU);
    if (maPrizi(z)) {
      return {
        kod: 'odeslat-prizi', text: 'Štítek s přízí je připravený. Až přízi podáte, klepněte na Příze odeslaná.',
        naliehave: spechat, tlacitko: { kod: 'prize-odeslana', text: 'Příze odeslaná' }, klicPripominky: spechat && 'odeslat-prizi',
      };
    }
    return {
      kod: 'poslat-prizi', text: `Pošlete přízi${prizeDo ? `, ať dorazí do ${ceskeDatum(prizeDo)}` : ''}. Přibalte štítek na výrobek.`,
      naliehave: true, tlacitko: balikNesePrizi(z) ? null : { kod: 'stitek', text: 'Vytvořit štítek Zásilkovny' },
      klicPripominky: prizeDo && (spechat ? 'poslat-prizi:znovu' : 'poslat-prizi'),
    };
  }
  if (termin && termin < dnes) {
    return { kod: 'po-terminu', text: `Termín uběhl ${ceskeDatum(termin)}. Ozvěte se pletařce.`, naliehave: true, klicPripominky: `po-terminu:${termin}` };
  }
  return { kod: 'plete', text: `Pletařka plete${termin ? `, předat dopravci má do ${ceskeDatum(termin)}` : ''}.` };
}

/** Věta nad krokem zakázky rozjeté bez závazného potvrzení. '' = potvrzení nejde poslat, nebo už je kus pryč. */
function poznamkaRucne(z) {
  const jdePoslat = z.podminky_odkaz && z.nabidka_id && (z.zaplaceno_at || naDobirku(z)) && z.order_status !== STORNO;
  if (!z.osloveni_id || !jeRucne(z) || !jdePoslat || jeNaCeste(z) || z.doruceno_at) return '';
  return z.potvrdit_samo
    ? 'Závazné potvrzení neodešlo. Poslat ho můžete ručně.'
    : 'Zakázka běžela už před zavedením závazných potvrzení. Poslat ho můžete ručně.';
}

/**
 * Je zakázka za závazným potvrzením? I kus, na který pletařka má přízi, který dodělala
 * nebo předala: když obsluha vrátí stav na Objednaná, potvrzení se neposílá znovu.
 */
export const vyrabiSe = (z) => Boolean(z.potvrzeno_at || jeRucne(z) || z.prize_prijata_dne || z.upleteno_at || z.doplnit_text || z.predano_at || kdyPrevzal(z));

function najdiKrok(z, now, smiOdmeny) {
  if (z.order_status === STORNO) {
    return {
      kod: 'stornovana', text: `Objednávka je stornovaná. Zrušte i poptávku${z.osloveni_id && !z.upleteno_at ? ', jinak pletařka plete dál' : ''}.`,
      naliehave: true, tlacitko: { kod: 'zrusit-poptavku', text: 'Zrušit poptávku' }, klicPripominky: 'stornovana',
    };
  }
  if (!z.osloveni_id) {
    if (jeNaCeste(z)) return krokNaCeste(z, now);
    // Balík už jde k zákazníkovi, pletařku není komu vybírat.
    if (z.stav_poptavky === 'poslat_zakaznikovi' && balikNeseKus(z)) {
      const cislo = cisloKusu(z);
      if (!cislo) return { kod: 'balik', naliehave: true, ...procNeniBalik(z, now) };
      const od = prazskeDatum(z.cislo_od);
      return od && prazskeDatum(now) >= pridejDny(od, NEPODANY_PO_DNECH)
        ? { kod: 'podani', text: `Balík zákazníkovi je podaný od ${ceskeDatum(od)} a dopravce ho ještě nemá. Zkontrolujte, kde je.`, naliehave: true, klicPripominky: `nepodano:${cislo}` }
        : { kod: 'podani', text: 'Balík zákazníkovi je podaný, čekáme, až ho převezme dopravce.' };
    }
    return {
      kod: 'bez-pletarky', text: 'Zakázka je zaplacená a nemá pletařku. Vyberte ji, a když není z koho, poptávku rozešlete.',
      naliehave: true, klicPripominky: 'bez-pletarky',
    };
  }
  return vyrabiSe(z) ? krokVyroby(z, now, smiOdmeny) : krokPotvrzeni(z, now);
}

/**
 * Uzavřená poptávka, jejíž objednávka v e-shopu zůstala otevřená. U zrušené pořád
 * platí a zákazník čeká na kus, který nikdo neplete. Když je vyřízená nebo její
 * balík převzal, kus už mít může a storno by bylo omylem: rozhodne obsluha. Odměnu
 * u zrušené zakázky nic jiného nepřipomene. U hotové se objednávka sama nevyřídila,
 * protože kus jel mimo její balík, balík se vrací nebo není zaplacená, a příze
 * zůstává ve skladu rezervovaná. Jen říká, co udělat. Jinak null, je hotovo.
 */
function krokUzavrene(z) {
  if (!z.order_id || z.order_status === STORNO) return null;
  const vraciSe = balikNeseKus(z) && STAVY_ZPET.includes(z.packet_status);
  if (z.stav_poptavky === 'zrusena') {
    const muzeHoMit = !vraciSe && (z.order_status === VYRIZENA || (balikNeseKus(z) && z.prevzato_at));
    return {
      kod: 'objednavka-plati', naliehave: true,
      text: muzeHoMit ? `Když má zákazník kus u sebe, zkontrolujte, že pletařka dostala odměnu, a přepněte poptávku na Hotová. Když kus nemá, stornujte objednávku ${z.order_number} a vraťte mu, co zaplatil a ještě nemá zpátky.`
        : z.zaplaceno_at ? `Objednávka ${z.order_number} je zaplacená a pořád platí. Stornujte ji a vraťte zákazníkovi peníze.`
        : `Objednávka ${z.order_number} pořád platí. Stornujte ji.`,
    };
  }
  if (z.order_status === VYRIZENA) return null;
  // Platbu zná jen objednávka z nabídky, u připojené ručně je zaplaceno_at prázdné vždycky.
  const cekaNaPlatbu = z.nabidka_id && z.payment_method === 'Bankovní převod' && !z.zaplaceno_at;
  return {
    kod: 'objednavka-nevyrizena', naliehave: true,
    text: vraciSe ? `Balík objednávky ${z.order_number} se od zákazníka vrací. Domluvte se s ním, a když kus nechce, objednávku stornujte.`
      : cekaNaPlatbu ? `Objednávka ${z.order_number} čeká na platbu. Když zákazník zaplatil, přepněte její zálohovou fakturu na Zaplacena a objednávku na Vyřízena.`
      : `Objednávka ${z.order_number} ještě není vyřízená. Otevřete ji a přepněte na Vyřízena.`,
  };
}

/**
 * Co se má u zakázky stát teď. Čistá funkce nad řádkem nactiZakazky(), první
 * shoda vyhrává: storno, nikdo není vybraný, co brání závaznému potvrzení a po
 * něm (nebo u zakázky rozjeté bez něj) výroba od příze po odměnu. U uzavřené
 * poptávky jen objednávka, která zůstala otevřená: bez připomínky a bez tlačítka.
 *
 * Vrací null, když není co dělat, u nezaplacené bez vybrané a u pletařky, která
 * není vybraná, jinak
 *   kod        – krok (stornovana, bez-pletarky, nabidka, ceka-zaplaceni,
 *                nespolupracuje, nastaveni, souhlas, platnost, termin, prize,
 *                potvrzeni, na-ceste, balik, kod-neodesel, podani, kontrola,
 *                doplnit, poslat-prizi, odeslat-prizi, po-terminu, plete, po
 *                převzetí kroky odměny z krokOdmeny() a odmena-vyrizuje,
 *                u uzavřené objednavka-plati, objednavka-nevyrizena);
 *   text       – věta pro obsluhu;
 *   naliehave  – je na tahu obsluha (značka v seznamu poptávek);
 *   tlacitko   – { kod, text } hlavní akce, nebo null;
 *   poznamka   – věta nad krokem u zakázky rozjeté bez potvrzení, jinak '';
 *   zprava     – { druh, klic, data }, co má odejít pletařce, nebo null;
 *   pripominka – { klic, text }, co má jednou přijít obsluze, nebo null. Text
 *                nenese nic, co napsal člověk nebo vrátil cizí server.
 *
 * `smiOdmeny` = kdo se ptá, smí na Odměny pletařkám. Bez toho krok o odměně nenese
 * částku, den ani tlačítko.
 */
export function dalsiKrok(z, { now = new Date(), smiOdmeny = false } = {}) {
  const uzavrena = UZAVRENE.includes(z.stav_poptavky);
  if (z.osloveni_id ? z.stav !== 'vybrana' : !uzavrena && !z.zaplaceno_at) return null;
  const krok = uzavrena ? krokUzavrene(z) : najdiKrok(z, now, smiOdmeny);
  if (!krok) return null;
  const { kod, text, naliehave = false, tlacitko = null, zprava = null, klicPripominky, textPripominky = text } = krok;
  return {
    kod, text, naliehave, tlacitko, poznamka: uzavrena ? '' : poznamkaRucne(z), zprava,
    pripominka: klicPripominky ? { klic: klicPripominky, text: textPripominky } : null,
  };
}

/** Proč závazné potvrzení ještě neodešlo, dovětek za dvojtečku. */
function procNepotvrzeno(z, now) {
  if (!z.potvrdit_samo) return 'zakázka běžela už před zavedením závazných potvrzení';
  switch (prekazkaPotvrzeni(z, { now })) {
    case 'nespolupracuje': return 'pletařka už nespolupracuje';
    case 'nastaveni': return 'v nastavení e-shopu chybí odkaz na podmínky spolupráce';
    case 'souhlas': return `chybí ${coChybi(z)}`;
    case 'platnost': return `nabídka pletařky vypršela ${ceskeDatum(platiDo(z))}`;
    case 'termin': return z.termin && z.cena_prace !== null ? `termín ${ceskeDatum(z.termin)} nevychází` : 'chybí cena nebo termín pletařky';
    case 'prize': return 'zkontrolujte, jakou přízi pletařce potvrdíme';
    default: {
      if (jeRucne(z)) return 'pošlete ho ručně';
      const m = najdiZpravu(z, 'potvrzeni', '');
      return m && (m.chyba || jeVycerpana(m, now)) ? 'nepodařilo se ho odeslat' : 'právě se posílá';
    }
  }
}

/**
 * Upozornění u zaplacené zakázky bez závazného potvrzení, než obsluha pošle
 * přízi (štítek Zásilkovny, stav Příze odeslaná). '' = potvrzená, nezaplacená,
 * nebo pletařka není vybraná. Nic neblokuje.
 */
export function vetaBezPotvrzeni(z, { now = new Date() } = {}) {
  if (z.stav !== 'vybrana' || z.potvrzeno_at || !z.zaplaceno_at) return '';
  return `Závazné potvrzení ještě neodešlo: ${procNepotvrzeno(z, now)}.`;
}

/** Krátká značka naléhavého kroku do seznamu poptávek, podle kódu z dalsiKrok(). */
export const ZNACKY_KROKU = Object.freeze({
  stornovana: 'Objednávka stornovaná',
  'bez-pletarky': 'Vybrat pletařku',
  'ceka-zaplaceni': 'Poslat potvrzení',
  nespolupracuje: 'Pletařka nespolupracuje',
  nastaveni: 'Doplnit nastavení',
  souhlas: 'Chybí souhlas pletařky',
  platnost: 'Nabídka pletařky vypršela',
  termin: 'Domluvit termín',
  prize: 'Zkontrolovat přízi',
  potvrzeni: 'Potvrzení neodešlo',
  odmena: 'Schválit odměnu',
  'odmena-platba': 'Zaplatit odměnu',
  'odmena-ucet': 'Změněné číslo účtu',
  'odmena-overit': 'Ověřit platbu odměny',
  'odmena-nesouhlas': 'Doklad nesedí',
  'odmena-zaplacena': 'Označit jako hotovou',
  'na-ceste': 'Balík nepřevzatý',
  balik: 'Balík zákazníkovi',
  'kod-neodesel': 'Číslo zásilky neodešlo',
  podani: 'Balík nepodaný',
  kontrola: 'Zkontrolovat fotky',
  doplnit: 'Doplnění nepřišlo',
  'poslat-prizi': 'Poslat přízi',
  'odeslat-prizi': 'Odeslat přízi',
  'po-terminu': 'Po termínu',
  'objednavka-plati': 'Stornovat objednávku',
  'objednavka-nevyrizena': 'Vyřídit objednávku',
});

/** Kroky zakázky, jak jdou za sebou: [název, má ho za sebou?]. */
const KROKY_ZAKAZKY = [
  ['Rezervace', () => true],
  ['Závazně potvrzeno', (z) => z.potvrzeno_at !== null],
  ['Příze', (z) => prizeOdesla(z)],
  ['Upleteno', (z) => z.upleteno_at !== null || z.stav_poptavky === 'poslat_zakaznikovi' || jeNaCeste(z) || kdyPrevzal(z) !== null],
  ['Balík', (z) => jeNaCeste(z) || kdyPrevzal(z) !== null],
  ['Doručeno', (z) => kdyPrevzal(z) !== null],
];

/**
 * Kde zakázka je, pro pruh kroků na kartě: [{ nazev, stav: 'hotovo' | 'ted' |
 * 'ceka' }]. Teď je první nehotový krok za posledním hotovým, takže zakázka
 * rozjetá bez závazného potvrzení ukazuje výrobu. Bere řádek nactiZakazky().
 */
export function postupZakazky(z) {
  const hotove = KROKY_ZAKAZKY.map(([, maZaSebou]) => maZaSebou(z));
  const ted = hotove.lastIndexOf(true) + 1;
  return KROKY_ZAKAZKY.map(([nazev], i) => ({ nazev, stav: hotove[i] ? 'hotovo' : i === ted ? 'ted' : 'ceka' }));
}

/** Posílá se zrovna zpráva? Zábor mladší 10 minut bez výsledku, i u zprávy, která jednou odešla a posílá se znovu. */
const posilaSe = (m, now) => m.pokus_at !== null && (!m.odeslano_at || m.odeslano_at < m.pokus_at) && m.chyba === ''
  && now - m.pokus_at <= ZABOR_MINUT * 60_000;

/**
 * Co brání tomu, aby závazné potvrzení poslala obsluha sama (potvrditRucne), i
 * když vyplní všechno, co formulář chce: 'stav' (zakázka ho už má, není otevřená,
 * nebo se právě posílá), kód z prekazkaPotvrzeni(), nebo null. Termín, který už
 * uběhl nebo chybí, je 'termin': dřív než dnes přízi slíbit nejde.
 */
export function prekazkaRucne(z, { now = new Date() } = {}) {
  if (UZAVRENE.includes(z.stav_poptavky) || z.stav !== 'vybrana' || z.potvrzeno_at || z.order_status === STORNO) return 'stav';
  if (z.zpravy.some((m) => m.druh === 'potvrzeni' && posilaSe(m, now))) return 'stav';
  const krome = [...RESI_OBSLUHA, ...(naDobirku(z) ? ['ceka-zaplaceni'] : [])];
  return prekazkaPotvrzeni(z, { now, krome }) ?? (z.cena_prace === null || !z.termin || z.termin < prazskeDatum(now) ? 'termin' : null);
}

/**
 * Čím předvyplnit závazné potvrzení, které obsluha posílá sama, nebo null, když
 * ho poslat nejde (prekazkaRucne). Čistá funkce nad řádkem nactiZakazky():
 *   prize       – příze z nabídky zákazníkovi; prizeKontrola = musí ji nejdřív
 *                 zkontrolovat;
 *   prizeOd, prizeDo – kdy smí slíbit přízi: ode dneška nejdýl za 10 dnů, ne po termínu.
 *                 Když už příze odešla, je prizeDo null a den se nechce;
 *   terminTesny – po přízi zbývá na pletení málo času, chce políčko;
 *   dobirka     – zákazník platí dobírkou, chce políčko.
 */
export function podkladyPotvrzeni(z, { now = new Date() } = {}) {
  if (prekazkaRucne(z, { now })) return null;
  const dnes = prazskeDatum(now);
  const prizeDo = prizeOdesla(z) ? null : [prizeDoPodle(dnes), z.termin].sort()[0];
  return {
    prize: z.prize.text, prizeKontrola: z.prize.kontrola, prizeOd: dnes, prizeDo,
    terminTesny: prizeDo !== null && terminNevychazi(z, prizeDo), dobirka: !z.zaplaceno_at,
  };
}

// ── Co teď: pletařka ───────────────────────────────────────────

/**
 * Kód, podle kterého účet v e-shopu řekne pletařce, co se se zakázkou děje a co
 * má udělat. Čistá funkce nad řádkem nactiZakazky(). Null u oslovení, které
 * není vybrané, a u zrušeného bez závazného potvrzení.
 *
 * Před potvrzením: termin, souhlas, platnost, rezervace, ceka-potvrzeni. Potom
 * zavazna, plete, doplnit, kontrola, schvaleno, poslat, na-ceste, doruceno,
 * hotovo, zruseno. Souhlas a prodloužení může udělat jen ona, proto je vidí už
 * před zaplacením. Rozjetá zakázka bez potvrzení o souhlas nežádá.
 */
export function krokProPletarku(z, { now = new Date() } = {}) {
  if (z.stav === 'zrusena') return z.potvrzeno_at ? 'zruseno' : null;
  if (z.stav !== 'vybrana') return null;
  if (z.stav_poptavky === 'zrusena') return 'zruseno';
  if (z.stav_poptavky === 'hotova') return 'hotovo';
  if (kdyPrevzal(z)) return 'doruceno';
  if (jeNaCeste(z)) return 'na-ceste';
  if (z.stav_poptavky === 'poslat_zakaznikovi') return cisloKusu(z) ? 'poslat' : 'schvaleno';
  if (z.upleteno_at) return 'kontrola';
  if (z.doplnit_text) return 'doplnit';
  if (VYROBNI_STAVY.has(z.stav_poptavky) || z.prize_prijata_dne) return 'plete';
  if (z.potvrzeno_at) return 'zavazna';
  // Rozjetá před zavedením potvrzení: jakmile jde příze, plete se i bez něj.
  if (!z.potvrdit_samo) return maPrizi(z) ? 'plete' : 'ceka-potvrzeni';
  const dnes = prazskeDatum(now);
  if (z.termin && (z.termin < dnes || (z.zaplaceno_at && terminNevychazi(z, prizeDoPodle(dnes))))) return 'termin';
  if (z.podminky_odkaz && chybiSouhlas(z, dnes)) return 'souhlas';
  if (vyprsela(z, dnes)) return 'platnost';
  return z.zaplaceno_at ? 'ceka-potvrzeni' : 'rezervace';
}

// ── Zprávy ─────────────────────────────────────────────────────

/**
 * Zamkne poptávku a pak její oslovení a přečte zakázku znovu. Null, když už
 * není, nebo se u zakázky bez vybrané pletařky mezitím někdo vybral.
 */
async function zamkniZakazku(tx, { poptavka_id: poptavkaId, osloveni_id: osloveniId }) {
  if (!await zamkniPoptavku(tx, poptavkaId)) return null;
  if (osloveniId) await tx`SELECT 1 FROM poptavky_pletarky WHERE id = ${osloveniId} FOR UPDATE`;
  const [z] = await nactiZakazky(tx, osloveniId ? { osloveniIds: [osloveniId] } : { poptavkaIds: [poptavkaId] });
  return z?.osloveni_id === osloveniId ? z : null;
}

/** Odesílá se k oslovení (id, nebo pole) zrovna závazné potvrzení? Volat pod zámkem poptávky nebo oslovení, jinak může začít hned potom. */
export async function odesilaSePotvrzeni(tx, osloveni) {
  const [m] = await tx`
    SELECT 1 FROM pletarky_zpravy
     WHERE osloveni_id = ANY(${[osloveni].flat().map(String)}) AND druh = 'potvrzeni' AND odeslano_at IS NULL AND chyba = ''
       AND pokus_at > NOW() - ${ZABOR_PLATI}::interval
  `;
  return Boolean(m);
}

/**
 * Zapomene, co k oslovení odešlo a co čekalo, i připomínky obsluze. Jinak by po
 * dalším výběru „zbývá jedna věc“ ani připomínka nepřišla a potvrzení, které
 * napotřetí neprošlo, by samo neodešlo.
 */
async function zapomenZpravy(tx, osloveniId) {
  await tx`DELETE FROM pletarky_zpravy WHERE osloveni_id = ${osloveniId}`;
  await tx`DELETE FROM notification_log WHERE event_type = ${UDALOST_PRIPOMINKY} AND event_key LIKE ${`zakazka:${osloveniId}:%`}`;
  await zapomenPripominkyOdmeny(tx, osloveniId);
}

/** Klíč připomínky k odměně za zakázku (event_key), `co` = konec klíče. */
export const klicPripominkyOdmeny = (osloveniId, co) => `odmena:${osloveniId}:${co}`;

/** Zapomene, co se obsluze k odměně za zakázku připomnělo, ať to přijde znovu. */
export async function zapomenPripominkyOdmeny(tx, osloveniId) {
  await tx`DELETE FROM notification_log WHERE event_type = ${UDALOST_ODMENY} AND event_key LIKE ${klicPripominkyOdmeny(osloveniId, '%')}`;
}

/**
 * Oslovení začíná znovu (nové zadání, vrácení mezi nabídky): zapomene zprávy
 * a připomínky, průběh výroby (příze, upleteno, co doplnit, zásilka) i fotky
 * hotového kusu. Volat pod zámkem poptávky a jen u oslovení, které nemá závazné
 * potvrzení a ani se mu neposílá (odesilaSePotvrzeni).
 *
 * Vrací soubory fotek, na které už nic neukazuje: volající je smaže z disku
 * (deleteAttachment()), až se transakce potvrdí.
 */
export async function zacniZnovu(tx, osloveniId) {
  await zapomenZpravy(tx, osloveniId);
  await tx`
    UPDATE poptavky_pletarky
       SET prize_prijata_dne = NULL, prize_zpet_at = NULL, upleteno_at = NULL, doplnit_text = '', doplnit_at = NULL,
           zasilka_cislo = '', predano_at = NULL, doruceno_at = NULL
     WHERE id = ${osloveniId}
  `;
  const fotky = await tx`DELETE FROM attachments WHERE osloveni_id = ${osloveniId} RETURNING path`;
  return volneSoubory(tx, fotky.map((x) => x.path));
}

/**
 * Zapíše zprávu a zabere ji k odeslání (pod zámkem oslovení). Zapsaná se
 * nemění, opakování pošle totéž. Výjimka je neodeslané potvrzení s jinou cenou
 * nebo termínem (zakázka se vrátila a zadala znovu) a potvrzení starší než den
 * (neseděl by den, do kdy dorazí příze): složí se nové.
 *
 * Vrací { id, druh, klic, data, pokusu, zabor }, nebo null: právě ji posílá
 * někdo jiný, už odešla, nebo se po třetím neúspěchu sama neposílá.
 */
async function zaberZpravu(tx, osloveniId, { druh, klic, data }) {
  if (druh === 'potvrzeni') {
    await tx`
      DELETE FROM pletarky_zpravy
       WHERE osloveni_id = ${osloveniId} AND druh = ${druh} AND klic = ${klic} AND odeslano_at IS NULL
         AND (chyba <> '' OR pokus_at <= NOW() - ${ZABOR_PLATI}::interval)
         AND (data->>'cena' IS DISTINCT FROM ${String(data.cena)} OR data->>'termin' IS DISTINCT FROM ${data.termin}
              OR (pokusu < ${MAX_POKUSU} AND created_at < NOW() - INTERVAL '1 day'))
    `;
  }
  await tx`
    INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data) VALUES (${osloveniId}, ${druh}, ${klic}, ${tx.json(data)})
    ON CONFLICT (osloveni_id, druh, klic) DO NOTHING
  `;
  const [m] = await tx`
    UPDATE pletarky_zpravy SET pokus_at = clock_timestamp(), pokusu = pokusu + 1, chyba = ''
     WHERE osloveni_id = ${osloveniId} AND druh = ${druh} AND klic = ${klic} AND odeslano_at IS NULL AND pokusu < ${MAX_POKUSU}
       AND (pokus_at IS NULL OR chyba <> '' OR pokus_at <= NOW() - ${ZABOR_PLATI}::interval)
    RETURNING id, druh, klic, data, pokusu, pokus_at::text AS zabor
  `;
  return m ?? null;
}

/** Chyba, po které nevíme, jestli zpráva odešla: pošta neodpověděla nebo selhala u sebe a e-mail mohla i tak přijmout. */
export const NEJISTE = 'pošta neodpověděla, e-mail možná odešel';
export const jeNejiste = (err) => err?.resendName !== undefined && (err.statusCode === null || err.statusCode >= 500);

/** Otisk adresy do klíče opakování: po opravě adresy musí zpráva odejít znovu. */
export const otiskAdresy = (email) => createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 12);

/** Podací štítek jako příloha e-mailu. Volat mimo transakci, stahuje se od Zásilkovny. */
async function prilohaStitku(cislo, { stitek, log }) {
  try {
    return { attachments: [{ filename: `stitek-${cislo}.pdf`, content: (await stitek(cislo, { log })).toString('base64') }] };
  } catch (err) {
    throw new Error(`podací štítek se nepodařilo stáhnout (${textChyby(err)})`);
  }
}

/** Složí e-mail ze zapsaných dat a pošle ho. Vrací text chyby, nebo '' (odešel). Nevyhodí. */
async function odesli(sql, z, m, { posli, znacka, sablony, stitek = podaciStitek, log }) {
  try {
    const { brand, duvod } = await znacka(z.shop_id);
    if (duvod) return 'e-shop nemá vyplněnou identitu e-mailů';
    const jeKod = m.druh === 'kod';
    const email = {
      ...await sablony[m.druh]({ brand, ...m.data }), ...(jeKod && m.data.stitek ? await prilohaStitku(m.data.zasilka, { stitek, log }) : {}),
    };
    // Štítek se stahuje i desítky sekund: zakázku mezitím mohl někdo zrušit, vrátit, opravit jí číslo nebo pletařce adresu.
    if (jeKod) {
      const [ted] = await nactiZakazky(sql, { osloveniIds: [z.osloveni_id] });
      if (!ted || !jdePoslatCislo(dalsiKrok(ted)) || cisloKusu(ted) !== m.data.zasilka) return 'zakázka se mezitím změnila';
    }
    const [pletarka] = await sql`
      SELECT c.email, p.profil_smazan_at FROM pletarky p JOIN crm_contacts c ON c.id = p.contact_id WHERE p.id = ${z.pletarka_id}
    `;
    if (pletarka?.profil_smazan_at) return 'pletařka zrušila registraci';
    if (!pletarka?.email) return 'pletařka nemá e-mail';
    // Štítek se příště může lišit a týž klíč s jiným obsahem by Resend odmítl. Poslané znovu by pod ním neodešlo vůbec.
    const klic = `pletarka-zprava-${m.id}-${otiskAdresy(pletarka.email)}${jeKod ? `-${m.pokusu}` : ''}`;
    await posli({ brand, to: pletarka.email, ...email, idempotencyKey: klic });
    return '';
  } catch (err) {
    return jeNejiste(err) ? NEJISTE : textChyby(err);
  }
}

/**
 * Zapíše, jak zabraná zpráva dopadla, jen když ji mezitím nezabral někdo jiný.
 * S prvním odeslaným potvrzením vzniká smlouva: k oslovení se uloží snímek
 * a znění podmínek, i když zakázku mezitím někdo zrušil. E-mail už odešel.
 * Čas záboru jde jako text a převede ho až databáze: parametr typu
 * timestamptz by postgres.js poslal přes Date a usekl mikrosekundy.
 *
 * Vrací { pozde }: potvrzení odešlo pletařce, která už zakázku nemá.
 */
async function zapisVysledek(sql, z, m, { chyba, kdo }) {
  return sql.begin(async (tx) => {
    const p = await zamkniPoptavku(tx, z.poptavka_id);
    const [o] = await tx`SELECT stav FROM poptavky_pletarky WHERE id = ${z.osloveni_id} FOR UPDATE`;
    const [zapsano] = await tx`
      UPDATE pletarky_zpravy SET chyba = ${chyba}, odeslano_at = CASE WHEN ${chyba === ''}::boolean THEN clock_timestamp() ELSE odeslano_at END
       WHERE id = ${m.id} AND pokus_at = ${m.zabor}::text::timestamptz AND (odeslano_at IS NULL OR odeslano_at < pokus_at)
      RETURNING id
    `;
    if (!zapsano || chyba || m.druh !== 'potvrzeni') return { pozde: false };
    const { odkaz, doklad, udajeChybi, penezenka, ...snimek } = m.data;
    const [poprve] = await tx`
      UPDATE poptavky_pletarky o
         SET potvrzeni = ${tx.json(snimek)}, potvrzeno_at = m.odeslano_at, podminky_verze = COALESCE(o.podminky_verze, ${snimek.verze}::date)
        FROM pletarky_zpravy m
       WHERE o.id = ${z.osloveni_id} AND o.potvrzeno_at IS NULL AND m.id = ${m.id}
      RETURNING o.id
    `;
    await zapisUdalost(tx, z.poptavka_id, 'pletarky',
      `Závazné potvrzení pletařce odesláno${poprve ? '' : ' znovu'}: ${kc(snimek.cena)} za práci, termín ${ceskeDatum(snimek.termin)}`,
      { akce: 'potvrzeni', pletarka_ids: [z.pletarka_id], podminky: snimek.verze, znovu: !poprve }, kdo);
    return { pozde: o.stav !== 'vybrana' || UZAVRENE.includes(p.stav) };
  });
}

const upozorniObsluhu = (sql, z, body, { push, log }) =>
  push(sql, { id: z.poptavka_id, cislo: z.cislo, vyrizuje: z.vyrizuje, shop_id: z.shop_id }, { body }, { log });

/** Pošle zabranou zprávu a zapíše výsledek. `kdo` = uživatel, který ji poslal. Vrací text chyby, nebo '' (odešla). */
async function posliZabranou(sql, z, m, { kdo = m.data.kdo ?? null, posli, push, znacka, sablony, stitek, log }) {
  const chyba = await odesli(sql, z, m, { posli, znacka, sablony, stitek, log });
  const { pozde } = await zapisVysledek(sql, z, m, { chyba, kdo });
  const zaznam = { poptavka: z.poptavka_id, osloveni: z.osloveni_id, druh: m.druh, pokus: m.pokusu };
  if (chyba) log?.warn?.({ ...zaznam, chyba }, 'Zpráva pletařce o zakázce neodešla');
  else log?.info?.(zaznam, 'Zpráva pletařce o zakázce odeslána');
  if (pozde) await upozorniObsluhu(sql, z, 'Potvrzení odešlo těsně před zrušením, napište pletařce.', { push, log });
  return chyba;
}

// ── Připomínky ─────────────────────────────────────────────────

const klicZaznamu = (z, { klic }) => (z.osloveni_id ? `zakazka:${z.osloveni_id}:${klic}` : `poptavka:${z.poptavka_id}:${klic}`);

/** Které z připomínek (event_key v notification_log) už obsluha dostala. `udalost` = event_type. */
export async function poslanePripominky(sql, klice, { udalost = UDALOST_PRIPOMINKY } = {}) {
  const radky = klice.length ? await sql`
    SELECT DISTINCT event_key FROM notification_log WHERE event_type = ${udalost} AND event_key = ANY(${klice})
  ` : [];
  return new Set(radky.map((r) => r.event_key));
}

/** Zapíše připomínku pod zámkem poptávky, jen poprvé: true = poslat. */
export async function zapisPripominku(tx, klic, text, { udalost = UDALOST_PRIPOMINKY } = {}) {
  if ((await poslanePripominky(tx, [klic], { udalost })).has(klic)) return false;
  await tx`INSERT INTO notification_log (event_type, event_key, message) VALUES (${udalost}, ${klic}, ${text.slice(0, 500)})`;
  return true;
}

// ── Zpracování ─────────────────────────────────────────────────

/** Vybraná před kratší dobou: napřed jí musí přijít e-mail o výběru a zakázku po něm zpracuje výběr sám. */
const jePraveVybrana = (z, now) => z.rozhodnuto_at !== null && now - z.rozhodnuto_at < VYBER_MINUT * 60_000;

/** Zakázky, u kterých má něco odejít. Bez zámku; co přesně, rozhodne nové čtení pod ním. */
async function najdiKVyrizeni(sql, dotaz, { now, sablony }) {
  const vsechny = !dotaz.osloveniIds && !dotaz.orderId;
  const zakazky = (await nactiZakazky(sql, dotaz)).filter((z) => !vsechny || !jePraveVybrana(z, now));
  const kroky = zakazky.map((z) => {
    const { zprava, pripominka } = dalsiKrok(z, { now }) ?? {};
    return { z, zprava: Boolean(sablony[zprava?.druh]), klic: pripominka && jeCasRozesilat(now) ? klicZaznamu(z, pripominka) : null };
  });
  const poslane = await poslanePripominky(sql, kroky.filter((k) => k.klic).map((k) => k.klic));
  return kroky.filter((k) => k.zprava || (k.klic && !poslane.has(k.klic))).map((k) => k.z);
}

/**
 * Jedna zakázka: pod zámkem se zapíše připomínka a zabere zpráva, po commitu se
 * pošlou. Jediná cesta, kterou zprávy odcházejí samy. Vrací, jestli šel e-mail.
 *
 * Co je na řadě, řekne rozhodni(tx, z) nad řádkem znovu přečteným pod zámkem:
 * { zprava: { druh, klic, data }, pripominka }, obojí může chybět. Připomínku
 * sama zapíše (zapisPripominku()) a vrátí jen tu, kterou má upozorni(z, pripominka)
 * poslat obsluze.
 */
export async function zpracujZakazku(sql, kandidat, {
  rozhodni, upozorni, posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky, sablony = SABLONY_ZPRAV, stitek = podaciStitek, log = null,
}) {
  const krok = await sql.begin(async (tx) => {
    const z = await zamkniZakazku(tx, kandidat);
    const { zprava, pripominka } = (z && await rozhodni(tx, z)) ?? {};
    return { z, pripominka, zabrana: sablony[zprava?.druh] ? await zaberZpravu(tx, z.osloveni_id, zprava) : null };
  });
  if (krok.pripominka) await upozorni(krok.z, krok.pripominka);
  if (krok.zabrana) await posliZabranou(sql, krok.z, krok.zabrana, { posli, push, znacka, sablony, stitek, log });
  return Boolean(krok.zabrana);
}

/**
 * Pošle, co má u zakázek teď odejít: zprávu pletařce (každou jednou, po chybě
 * nejvýš třikrát) a připomínku obsluze (každou jednou, jen od 8 do 20 h).
 *
 * Volby: osloveniIds nebo orderId (jinak všechny otevřené zakázky), now, posli
 * (sendEmailPletarce), push (pushObsluze), znacka (znackaProPletarky), sablony
 * (SABLONY_ZPRAV), stitek (podaciStitek), log, odstupMs a cekej (pauza mezi e-maily).
 *
 * Volat až po commitu změny. Nevyhodí: chyba jedné zakázky jde do logu a další
 * pokračují, zbytek dožene plánovač.
 */
export async function zpracujZakazky(sql, {
  osloveniIds = null, orderId = null, now = new Date(),
  posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky, sablony = SABLONY_ZPRAV, stitek = podaciStitek, log = null,
  odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  const rozhodni = async (tx, z) => {
    const { zprava, pripominka } = dalsiKrok(z, { now }) ?? {};
    return { zprava, pripominka: pripominka && jeCasRozesilat(now) && await zapisPripominku(tx, klicZaznamu(z, pripominka), pripominka.text) && pripominka };
  };
  const upozorni = (z, pripominka) => upozorniObsluhu(sql, z, pripominka.text, { push, log });
  let zakazky = [];
  try {
    zakazky = await najdiKVyrizeni(sql, { osloveniIds, orderId }, { now, sablony });
  } catch (err) {
    log?.error?.({ chyba: textChyby(err) }, 'Zakázky pletařek nejde načíst');
  }
  for (const [i, z] of zakazky.entries()) {
    try {
      const psalo = await zpracujZakazku(sql, z, { rozhodni, upozorni, posli, push, znacka, sablony, stitek, log });
      if (psalo && i < zakazky.length - 1) await cekej(odstupMs);
    } catch (err) {
      log?.error?.({ poptavka: z.poptavka_id, osloveni: z.osloveni_id, chyba: textChyby(err) }, 'Zakázku pletařky nejde zpracovat');
    }
  }
}

// ── Potvrzení ručně ────────────────────────────────────────────

/** Obsah ručního potvrzení: { data }, nebo proč poslat nejde. Volat pod zámkem oslovení. */
async function slozRucne(tx, z, { prize, prizeDo, terminOveren, dobirka, potvrzeno, uzivatelId, now }) {
  if (z.order_status === STORNO) return { chyba: 'prekazka', duvod: 'stornovana', text: najdiKrok(z, now).text };
  const krome = [...RESI_OBSLUHA, ...(dobirka === true && naDobirku(z) ? ['ceka-zaplaceni'] : [])];
  const { kod, text, zprava } = krokPotvrzeni(z, now, krome);
  if (kod === 'ceka-zaplaceni' && naDobirku(z)) return { chyba: 'dobirka' };
  if (kod !== 'potvrzeni') return { chyba: 'prekazka', duvod: kod, text };

  const dnes = prazskeDatum(now);
  const chyby = {};
  // Příze, která už odešla: není co slibovat, ve smlouvě žádný den není.
  const odesla = prizeOdesla(z);
  const dorazi = odesla ? null : prizeDo ? denZeVstupu(prizeDo) : prizeDoPodle(dnes);
  if (!odesla && (!dorazi || dorazi < dnes || dorazi > prizeDoPodle(dnes))) chyby.prizeDo = 'neplatne';
  // Bez pole platí příze z nabídky. Prázdné pole obsluha smazala, bez příze potvrzení nejde.
  const { hodnota: napsana, chyba: chybaPrize } = prize === null ? { chyba: z.prize.kontrola ? 'povinne' : '' } : poleTextu(prize, MAX_PRIZE);
  if (chybaPrize && chybaPrize !== 'povinne') chyby.prize = chybaPrize;
  if (Object.keys(chyby).length) return { chyba: 'neplatna-data', chyby };

  if (z.cena_prace === null || !z.termin || z.termin < (dorazi ?? dnes)) return { chyba: 'termin' };
  if (!odesla && terminNevychazi(z, dorazi) && terminOveren !== true) return { chyba: 'termin-tesny' };
  if (chybaPrize) return { chyba: 'prize' };
  if (napsana && (z.prize.kontrola || napsana !== z.prize.text)) {
    const [zakaznik] = await tx`SELECT jmeno, email, telefon, firma, ico FROM poptavky WHERE id = ${z.poptavka_id}`;
    const nalez = zkontrolujTexty({ prize: napsana }, [zakaznik], potvrzeno);
    if (nalez) return nalez;
  }
  return { data: { ...zprava.data, prize: napsana ?? z.prize.text, prizeDo: dorazi, kdo: uzivatelId } };
}

/**
 * Obsluha pošle závazné potvrzení sama (karta poptávky, „Poslat závazné
 * potvrzení“). Brání mu totéž co tomu, které odchází samo, jen obsluha smí:
 *   prize        – napsat přízi (null = příze z nabídky, ale jen když ji z ní
 *                  jde poznat); text projde stejnou kontrolou jako odpověď
 *                  na dotaz;
 *   prizeDo      – slíbit přízi dřív než za 10 dnů (YYYY-MM-DD, nejdřív dnes);
 *                  u příze, která už odešla, se nebere;
 *   terminOveren – přejít termín, po kterém na pletení zbývá méně než 7 dnů;
 *   dobirka      – potvrdit, že zákazník starší zakázky platí dobírkou;
 *   poslat ho i zakázce rozjeté před zavedením potvrzení nebo ve výrobě
 *   a pletařce, která přestala spolupracovat.
 * Neodeslané potvrzení nahradí. Jen když o něm nevíme, jestli odešlo, a obsah je
 * stejný, pošle ho pod stejným klíčem opakování.
 *
 * Už potvrzené zakázce ho pošle znovu jen se `znovu` („Poslat znovu“): ze
 * stejného snímku, nic nepřepíše a po domluvené změně k němu připíše, co platí.
 * Bez něj nepošle nic, potvrzení mezitím odešlo samo nebo prvním ze dvou klepnutí.
 *
 * Dál poptavkaId (karta: musí sedět), potvrzeno (nálezy v textu příze obsluha
 * viděla), uzivatelId, now, posli, push, znacka, sablony, log.
 *
 * Vrací { ok: true, znovu, bezeZmeny } nebo { chyba }:
 *   'nenalezeno', 'konflikt' (duvod 'uzavrena' | 'stav'),
 *   'bezi' (potvrzení se právě posílá),
 *   'prekazka' (duvod = kód kroku, text = věta pro obsluhu),
 *   'dobirka', 'termin-tesny' (chybí políčko), 'termin' (chybí, nebo je dřív než příze),
 *   'prize' (napište ji), 'neplatna-data' (chyby: prizeDo 'neplatne', prize 'dlouhe' | 'neplatne'),
 *   'kontakt' (pole), 'zkontrolujte' (nalezy, navrh) jako u odpovědi na dotaz,
 *   'email' (text = proč neodešel).
 */
export async function potvrditRucne(sql, osloveniId, {
  poptavkaId = null, prize = null, prizeDo = null, terminOveren = false, dobirka = false, potvrzeno = false, znovu = false, uzivatelId = null,
  now = new Date(), posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky, sablony = SABLONY_ZPRAV, log = null,
} = {}) {
  const oid = ciselneId(osloveniId);
  const [kandidat] = oid ? await nactiZakazky(sql, { osloveniIds: [oid] }) : [];
  if (!kandidat || (poptavkaId != null && kandidat.poptavka_id !== String(poptavkaId))) return { chyba: 'nenalezeno' };

  const krok = await sql.begin(async (tx) => {
    const z = await zamkniZakazku(tx, kandidat);
    if (!z) return { chyba: 'nenalezeno' };
    if (UZAVRENE.includes(z.stav_poptavky)) return { chyba: 'konflikt', duvod: 'uzavrena' };
    if (z.stav !== 'vybrana') return { chyba: 'konflikt', duvod: 'stav' };
    if (await odesilaSePotvrzeni(tx, z.osloveni_id)) return { chyba: 'bezi' };
    if (z.potvrzeno_at) {
      if (znovu !== true) return { bezeZmeny: true };
      const [{ poradi }] = await tx`SELECT COUNT(*)::int + 1 AS poradi FROM pletarky_zpravy WHERE osloveni_id = ${z.osloveni_id} AND druh = 'potvrzeni'`;
      const data = { ...z.potvrzeni, odkaz: adresaZakazky(z), ...oVyplate(z), ...(z.zmeny.length ? { dohoda: platnaDohoda(z) } : {}) };
      return { z, znovu: true, zabrana: await zaberZpravu(tx, z.osloveni_id, { druh: 'potvrzeni', klic: String(poradi), data }) };
    }
    const slozeno = await slozRucne(tx, z, { prize, prizeDo, terminOveren, dobirka, potvrzeno, uzivatelId, now });
    if (slozeno.chyba) return slozeno;
    // Když předchozí pokus skončil bez jasného výsledku, jde týž obsah pod stejným klíčem: co pošta přijala, podruhé nepřijde.
    // Co mezitím vyplnila k výplatě, smlouvu nemění, e-mail zůstane, jaký byl.
    const mimoSmlouvu = ['kdo', ...Object.keys(oVyplate(z))];
    const [stejne] = await tx`
      UPDATE pletarky_zpravy SET pokusu = 0, pokus_at = NULL, chyba = '', data = data || ${tx.json({ kdo: uzivatelId })}::jsonb
       WHERE osloveni_id = ${z.osloveni_id} AND druh = 'potvrzeni' AND klic = '' AND odeslano_at IS NULL
         AND chyba IN ('', ${NEJISTE}) AND data - ${mimoSmlouvu}::text[] = ${tx.json(slozeno.data)}::jsonb - ${mimoSmlouvu}::text[]
      RETURNING id
    `;
    if (!stejne) await tx`DELETE FROM pletarky_zpravy WHERE osloveni_id = ${z.osloveni_id} AND druh = 'potvrzeni' AND odeslano_at IS NULL`;
    return { z, znovu: false, zabrana: await zaberZpravu(tx, z.osloveni_id, { druh: 'potvrzeni', klic: '', data: slozeno.data }) };
  });
  if (krok.chyba) return krok;
  if (krok.bezeZmeny) return { ok: true, znovu: false, bezeZmeny: true };
  const chyba = await posliZabranou(sql, krok.z, krok.zabrana, { kdo: uzivatelId, posli, push, znacka, sablony, log });
  return chyba ? { chyba: 'email', text: chyba } : { ok: true, znovu: krok.znovu, bezeZmeny: false };
}

// ── Číslo zásilky znovu ────────────────────────────────────────

/** Kroky, ve kterých má pletařka dostat číslo zásilky, nebo už ho má: jen v nich ho jde poslat znovu. */
export const jdePoslatCislo = (krok) => ['kod-neodesel', 'podani'].includes(krok?.kod);

/**
 * Obsluha pošle pletařce číslo zásilky znovu (karta poptávky, „Poslat číslo
 * znovu“): po chybě, i napotřetí, po nejistém výsledku, nebo když e-mail
 * s číslem ztratila. Pokračuje ve stejném řádku pletarky_zpravy, jen z dnešních
 * údajů: obsluha mohla mezitím opravit nastavení e-shopu nebo profil.
 *
 * Dál poptavkaId (karta: musí sedět), now, posli, push, znacka, sablony, stitek, log.
 *
 * Vrací { ok: true } nebo { chyba }: 'nenalezeno', 'konflikt' (zakázka číslo
 * zásilky poslat nemá), 'bezi' (právě se posílá), 'email' (text = proč neodešel).
 */
export async function poslatCisloZnovu(sql, osloveniId, {
  poptavkaId = null, now = new Date(),
  posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky, sablony = SABLONY_ZPRAV, stitek = podaciStitek, log = null,
} = {}) {
  const oid = ciselneId(osloveniId);
  const [kandidat] = oid ? await nactiZakazky(sql, { osloveniIds: [oid] }) : [];
  if (!kandidat || (poptavkaId != null && kandidat.poptavka_id !== String(poptavkaId))) return { chyba: 'nenalezeno' };

  const krok = await sql.begin(async (tx) => {
    const z = await zamkniZakazku(tx, kandidat);
    if (!z) return { chyba: 'nenalezeno' };
    if (!jdePoslatCislo(dalsiKrok(z, { now }))) return { chyba: 'konflikt' };
    const cislo = cisloKusu(z);
    const zapsana = najdiZpravu(z, 'kod', cislo);
    if (zapsana && posilaSe(zapsana, now)) return { chyba: 'bezi' };
    // Zpráva se složí jako poprvé: krok ji u čísla, které už odešlo, nevydává.
    const { zprava } = krokBaliku({ ...z, zpravy: z.zpravy.filter((m) => m !== zapsana) }, now);
    if (!zapsana) return { z, zabrana: await zaberZpravu(tx, z.osloveni_id, zprava) };
    const [zabrana] = await tx`
      UPDATE pletarky_zpravy SET pokus_at = clock_timestamp(), pokusu = pokusu + 1, chyba = '', data = ${tx.json(zprava.data)}
       WHERE id = ${zapsana.id}
      RETURNING id, druh, klic, data, pokusu, pokus_at::text AS zabor
    `;
    return { z, zabrana };
  });
  if (krok.chyba) return krok;
  const chyba = await posliZabranou(sql, krok.z, krok.zabrana, { posli, push, znacka, sablony, stitek, log });
  return chyba ? { chyba: 'email', text: chyba } : { ok: true };
}

// ── Odměna ─────────────────────────────────────────────────────

/**
 * Na jakou odměnu má pletařka ze zakázky nárok: 'cela', 'cast' (podle hotové
 * části), 'dohoda' (jak se domluvili), nebo null. Čistá funkce nad řádkem
 * nactiZakazky(). Druh dokladu, částka ani to, jestli už odměnu má, tu nerozhodují.
 *
 * Vybraná od chvíle, kdy kus předala nebo ho zákazník má, u Hotové poptávky
 * vždycky. Po zrušení a výměně ta, která měla závazné potvrzení nebo kus
 * předala (konecZakazky()), podle vyporadani().
 */
export function narokNaOdmenu(z) {
  if (z.stav === 'zrusena') {
    const konec = konecZakazky(z);
    return konec.potvrzeno || konec.predano ? vyporadani(konec).odmena : null;
  }
  return ['na-ceste', 'doruceno', 'hotovo'].includes(krokProPletarku(z)) ? 'cela' : null;
}

/**
 * Od kterého dne jde odměnu schválit (YYYY-MM-DD). Vybrané od převzetí, bez
 * něj od 16. dne po předání: převzetí do té doby by zkrátilo splatnost, která
 * už stojí na dokladu. Bez obojího null, den předání se napřed zapíše. Null je
 * i tehdy, když den předání zapsaný je, ale dopravce balík nemá: karta se na něj
 * ptá a o odměně taky mlčí. U Hotové už se nikdo ptát nebude. Po zrušení
 * a výměně hned. Jestli má pletařka nárok, řekne narokNaOdmenu().
 */
export function schvalitOd(z) {
  if (z.stav === 'zrusena') return prazskeDatum(z.rozhodnuto_at);
  const prevzal = kdyPrevzal(z);
  if (prevzal) return prazskeDatum(prevzal);
  if (!z.predano_at || (z.stav_poptavky !== 'hotova' && nemaDopravce(z))) return null;
  return pridejDny(prazskeDatum(z.predano_at), NEDORUCENY_PO_DNECH);
}
