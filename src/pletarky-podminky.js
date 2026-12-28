// Podmínky nad oslovením pletařky (poptavky_pletarky, migrace 066) na jednom
// místě, pro dotaz do databáze i pro řádek v JS:
//
//   • ve hře: zakázka se ještě řeší a pletařka se k ní smí ptát. Poptávka
//     není hotová ani zrušená a oslovení je vybrané, nebo se o něm teprve
//     rozhoduje (odesláno, nabídla, odmítla), nikdo není vybraný a pletařka
//     spolupracuje. Vybraná zůstává ve hře, i když ji obsluha přepnula na
//     Nespolupracuje: zakázku dokončí. Rozhoduje o zápisu dotazu, odpovědi na
//     něj, dotazu zákazníkovi, e-mailech, počtech i štítku v seznamu;
//   • viditelné: které zakázky pletařka v účtu e-shopu najde;
//   • rozhodnuté a zúžené: co z nich dostane celé a co jen jako výsledek;
//   • nová odpověď: co si pletařka u svých dotazů ještě nezobrazila.
//
// Podoba pro SQL počítá s aliasy o (poptavky_pletarky), q (poptavky),
// p (pletarky) a t (poptavky_otazky). Podoba pro JS bere řádek
// { stav, stav_poptavky, jina_vybrana, pletarka_stav, profil_smazan_at }.
// Že se obě shodují, hlídá test/pletarky-podminky.test.js.
//
// Bez importů: modul si berou src/pletarky.js, src/pletarky-otazky.js
// i src/pletarky-zakazky.js a jinak by vznikl kruh.

/** Uzavřená poptávka: hotová nebo zrušená. */
export const UZAVRENE = Object.freeze(['hotova', 'zrusena']);
/** Na tyhle stavy oslovení jde odpovědět (a odpověď změnit), dokud nikdo není vybraný. */
export const LZE_ODPOVEDET = Object.freeze(['odeslano', 'nabidla', 'odmitla']);
/** Stavy, kterými se o oslovení rozhodlo. */
const ROZHODNUTE = Object.freeze(['vybrana', 'nevybrana', 'zrusena']);

/** Id oslovení nebo přílohy z adresy či formuláře: jen kladné celé číslo zapsané číslicemi, jinak null. */
export function ciselneId(hodnota) {
  const s = String(hodnota ?? '');
  return /^[1-9]\d{0,14}$/.test(s) ? Number(s) : null;
}

/** Je u poptávky vybraná jiná pletařka než tahle? */
export const jinaVybranaSql = (sql) => sql`EXISTS (
  SELECT 1 FROM poptavky_pletarky v WHERE v.poptavka_id = o.poptavka_id AND v.stav = 'vybrana' AND v.id <> o.id)`;

// ── Ve hře ─────────────────────────────────────────────────────

/**
 * Proč oslovení není ve hře: 'uzavrena' (poptávka hotová nebo zrušená),
 * 'nespolupracuje' (i zrušená registrace), 'vybrana' (vybraná je jiná),
 * 'stav' (nevybraná, zrušené, e-mail neodešel). Null = je ve hře.
 */
export function procNeniVeHre(r) {
  if (UZAVRENE.includes(r.stav_poptavky)) return 'uzavrena';
  if (r.stav === 'vybrana') return null;
  if (r.pletarka_stav !== 'spolupracuje' || r.profil_smazan_at) return 'nespolupracuje';
  if (r.jina_vybrana) return 'vybrana';
  return LZE_ODPOVEDET.includes(r.stav) ? null : 'stav';
}

/** Je oslovení ve hře? */
export const jeVeHre = (r) => procNeniVeHre(r) === null;

export const veHreSql = (sql) => sql`(q.stav <> ALL(${UZAVRENE}) AND (o.stav = 'vybrana' OR (
  o.stav = ANY(${LZE_ODPOVEDET}) AND p.stav = 'spolupracuje' AND p.profil_smazan_at IS NULL AND NOT ${jinaVybranaSql(sql)})))`;

/**
 * Čeká u poptávky dotaz pletařky na odpověď (jen oslovení ve hře)?
 * `poptavkaId` je výraz vnějšího dotazu, třeba sql`p.id` u seznamu poptávek.
 * Schválně IN, ne EXISTS: uvnitř znamená p pletařku a vnější p by zakryla.
 */
export const cekaDotazSql = (sql, poptavkaId) => sql`(${poptavkaId} IN (
  SELECT t.poptavka_id
    FROM poptavky_otazky t
    JOIN poptavky_pletarky o ON o.id = t.osloveni_id
    JOIN poptavky q          ON q.id = o.poptavka_id
    JOIN pletarky p          ON p.id = o.pletarka_id
   WHERE t.odpoved_at IS NULL AND ${veHreSql(sql)}))`;

// ── Zakázky v účtu pletařky ────────────────────────────────────

/** Plný přístup k zakázkám v účtu: pletařka spolupracuje a má potvrzenou adresu. */
export const maPlnyPristup = (p) => p?.stav === 'spolupracuje' && Boolean(p.email_overen_at);
export const plnyPristupSql = (sql) => sql`(p.stav = 'spolupracuje' AND p.email_overen_at IS NOT NULL)`;

/**
 * Najde pletařka zakázku v účtu? E-mail se zadáním jí musel odejít a bez
 * plného přístupu vidí jen rozpracovanou vybranou. `plny` je výraz SQL
 * z plnyPristupSql(), nebo hodnota maPlnyPristup().
 */
export const viditelnaSql = (sql, plny) => sql`(o.odeslano_at IS NOT NULL
  AND (${plny} OR (o.stav = 'vybrana' AND q.stav <> ALL(${UZAVRENE}))))`;

/** Rozhodnuto: pletařka vybraná, nevybraná nebo zrušená, vybraná je jiná, nebo je poptávka uzavřená. */
export const jeRozhodnuto = (r) => ROZHODNUTE.includes(r.stav) || r.jina_vybrana
  || UZAVRENE.includes(r.stav_poptavky);
export const rozhodnutoSql = (sql) => sql`(o.stav = ANY(${ROZHODNUTE}) OR ${jinaVybranaSql(sql)} OR q.stav = ANY(${UZAVRENE}))`;

/** Po rozhodnutí nevybraná (i odmítnutá a zrušená) dostane jen číslo, druh a výsledek. Ostatní zakázky jsou plné. */
export const jeZuzena = (r) => r.stav !== 'vybrana' && jeRozhodnuto(r);
export const zuzenaSql = (sql) => sql`(o.stav <> 'vybrana' AND ${rozhodnutoSql(sql)})`;

// ── Dotazy a odpovědi ──────────────────────────────────────────

/** Čeká oslovení na odpověď Dílny: má aspoň jeden vlastní dotaz bez odpovědi. */
export const cekaNaDilnuSql = (sql) => sql`EXISTS (
  SELECT 1 FROM poptavky_otazky d WHERE d.osloveni_id = o.id AND d.odpoved_at IS NULL)`;

/**
 * Patří řádek t k oslovení o? Vlastní dotazy a společná upřesnění poptávky.
 * Upřesnění, které vzniklo z jejího dotazu, ne: tutéž odpověď má u dotazu.
 */
export const dotazOsloveniSql = (sql) => sql`(t.osloveni_id = o.id OR (
  t.osloveni_id IS NULL AND t.poptavka_id = o.poptavka_id
  AND NOT EXISTS (SELECT 1 FROM poptavky_otazky w WHERE w.osloveni_id = o.id AND w.spolecna_id = t.id)))`;

/**
 * Je odpověď v řádku t (z dotazOsloveniSql) pro oslovení o nová? U vlastního
 * dotazu, dokud si ji pletařka nezobrazila. Společné upřesnění jen když
 * přišlo po zadání (dřívější v něm už dostala) a jen u oslovení, které
 * pletařka neodmítla.
 */
export const novaOdpovedSql = (sql) => sql`((t.odpoved_at IS NOT NULL AND CASE WHEN t.osloveni_id IS NULL
  THEN o.stav IN ('odeslano', 'nabidla', 'vybrana') AND t.odpoved_at > GREATEST(o.otazky_videno_at, o.odeslano_at)
  ELSE o.otazky_videno_at IS NULL OR t.odpoved_at > o.otazky_videno_at END) IS TRUE)`;
