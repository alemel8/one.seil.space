// Zakázka na míru: jediné místo s pravidlem. Čisté funkce, bez databáze.
//
// Zakázka na míru je nabídka e-shopu s výrobními kroky (shop_poptavky.vyrobni_kroky),
// jejíž kus plete vybraná pletařka nebo která má řádek PRACE. Podle toho se
// řídí text o odstoupení od smlouvy, příloha nabídky, dobírka i balík
// zákazníkovi. Jinému e-shopu se řádkem PRACE nic nemění.
//
// Před schválením se pravidlo počítá, po schválení platí jen zapsané
// nabidky.na_miru. Tutéž podmínku má UPDATE v migraci 112, shodu hlídá
// test/na-miru.test.js.

/** SKU řádku nabídky, který je práce pletařky. */
export const SKU_PRACE = 'PRACE';

/** Je řádek nabídky práce pletařky? Porovnává jako jePraceSql: bez krajních mezer a velikosti písmen. */
export const jePrace = (radek) => String(radek?.sku ?? '').replace(/^ +| +$/g, '').toUpperCase() === SKU_PRACE;

/** Totéž v SQL; `sku` je výraz se sloupcem, např. sql`r.sku`. */
export const jePraceSql = (sql, sku) => sql`upper(btrim(${sku})) = ${SKU_PRACE}`;

/**
 * Je nabídka zakázka na míru?
 *
 * nastaveni: nastaveniPoptavek() e-shopu poptávky; radky: řádky nabídky
 * (stačí sku); vybrana: vybraná pletařka poptávky, nebo jen ano/ne.
 */
export function jeNaMiru({ nastaveni, radky = [], vybrana = false } = {}) {
  return Boolean(nastaveni?.vyrobni_kroky) && (Boolean(vybrana) || radky.some(jePrace));
}

/** Zákazník má nabídku na běžné zboží, ale je z ní zakázka na míru. */
export const VETA_BEZ_POUCENI = 'Zákazník dostal nabídku bez termínu dodání a bez poučení, že od smlouvy nejde odstoupit. Pošlete mu ji znovu.';

/**
 * Věta pro obsluhu, když se od odeslání nabídky změnilo, jestli je zakázka na
 * míru (výběr pletařky, jeho vrácení, řádek PRACE), jinak ''. `snimek` je
 * detail poslední události 'odeslana', bez odeslání null.
 */
export function vetaNaMiru(naMiru, snimek) {
  if (!snimek || (snimek.na_miru === true) === naMiru) return '';
  return naMiru
    ? VETA_BEZ_POUCENI
    : 'Zákazník má v nabídce, že od smlouvy nejde odstoupit, zakázka na míru to ale teď není. Vyberte pletařku, nebo mu nabídku pošlete znovu.';
}
