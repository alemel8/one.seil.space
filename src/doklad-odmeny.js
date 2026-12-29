// Doklad, který patří k odměně pletařky: co se s ním v účetnictví smí.
//
// Náklad odměny nese účtenka nebo přijatá faktura, ukazuje na ni
// pletarky_odmeny.receipt_id nebo invoice_id. Podle odměny je doklad buď
//
//   • 'nas'       – Doklad o odměně nebo vyúčtování, vystavil ho systém
//     (src/pletarky-odmeny.js) a má ho i pletařka. Zamčený je napořád, i zrušený:
//     číslo, příjemce, částka, datum, měna, úhrada ani PDF se nemění a smazat
//     nejde. Jde předkontace, členění DPH a poznámka, u účtenky, která není
//     zrušená, i stav Nezaúčtována a Zaúčtována. Ruší se jen v Odměnách;
//   • 'prirazeny' – vlastní faktura pletařky a doklad z Už vyplaceno. Dokud
//     u odměny je, nejde smazat, stornovat ani mu změnit částku nebo měnu,
//     zbytek jako u každého dokladu;
//   • null        – s odměnou nemá nic společného, platí pro něj to co dřív.
//
// Zvlášť a bez dovozů, protože se ptají účtenky, přijaté faktury, projekty,
// náklady, schránka dokladů, doklady z Google Disku i import z POHODY.
//
// Kdo doklad mění, ptá se až pod jeho zámkem (vazbaUctenky(), vazbaFaktury()):
// odměna ho zamyká, než si ho přiřadí, a podmínka v samotném UPDATE by po čekání
// na zámek pracovala s odměnami z doby před ním.

/** Proč doklad změnit nebo smazat nejde, podle toho, čím je u odměny. */
export const VETY_DOKLADU_ODMENY = Object.freeze({
  nas: 'Doklad patří k odměně pletařky. Změnit ho jde v Účetnictví → Odměny pletařkám.',
  prirazeny: 'Doklad patří k odměně pletařky. Nejdřív ho odpojte v Účetnictví → Odměny pletařkám.',
});

/** Kód chyby do adresy stránky (?error=) a k mazání, podle toho, čím doklad u odměny je. */
export const KODY_DOKLADU_ODMENY = Object.freeze({ nas: 'odmena', prirazeny: 'odmena-prirazena' });

/** Kategorie účtenky, kterou je Doklad o odměně. */
export const KATEGORIE_ODMEN = 'Odměny pletařkám';

/** Stavy, které jde účtence od Dokladu o odměně nastavit ručně. Storno jen zrušením odměny. */
export const STAVY_UCTENKY_ODMENY = Object.freeze(['Nezaúčtována', 'Zaúčtována']);

const vazbaSql = (sql, podminka) => sql`(
  SELECT CASE WHEN odm.druh IN ('doklad', 'vyuctovani') THEN 'nas' ELSE 'prirazeny' END
    FROM pletarky_odmeny odm
   WHERE ${podminka} AND (odm.druh IN ('doklad', 'vyuctovani') OR odm.stav = 'schvalena')
   ORDER BY 1 LIMIT 1)`;

/** Čím je účtenka u odměny ('nas', 'prirazeny', NULL), sloupec do dotazu. `id` = její id nebo kus SQL. */
export const vazbaUctenkySql = (sql, id) => vazbaSql(sql, sql`odm.receipt_id = ${id}`);
/** Totéž u přijaté faktury. */
export const vazbaFakturySql = (sql, id) => vazbaSql(sql, sql`odm.invoice_id = ${id}`);

/**
 * Symbol, pod kterým se platí Doklad o odměně, u jiné účtenky NULL. Sloupec
 * `vs_odmeny` pro XML do POHODY (src/pohoda.js): ve vybraném exportu účtenek
 * i v měsíční uzávěrce musí být stejný, jinak by platba z banky nesedla.
 */
export const symbolOdmenySql = (sql, id) => sql`(SELECT odm.vs FROM pletarky_odmeny odm WHERE odm.receipt_id = ${id} AND odm.druh = 'doklad')`;

/** Čím je účtenka u odměny. V transakci, která účtenku napřed zamkla, to do jejího konce platí. */
export async function vazbaUctenky(sql, id) {
  const [{ vazba }] = await sql`SELECT ${vazbaUctenkySql(sql, id)} AS vazba`;
  return vazba;
}
/** Totéž u přijaté faktury. */
export async function vazbaFaktury(sql, id) {
  const [{ vazba }] = await sql`SELECT ${vazbaFakturySql(sql, id)} AS vazba`;
  return vazba;
}

/**
 * Je to číslo Dokladu o odměně, i zrušeného? Ten je v účtenkách, přijatá faktura
 * z jeho kopie nevzniká. Bez ohledu na mezery, pomlčky a velikost písmen.
 */
export async function jeDokladOOdmene(sql, cislo) {
  const klic = String(cislo || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (!klic) return false;
  const [radek] = await sql`
    SELECT 1 FROM pletarky_odmeny
     WHERE druh = 'doklad' AND regexp_replace(upper(cislo), '[^0-9A-Z]', '', 'g') = ${klic} LIMIT 1`;
  return Boolean(radek);
}

/** Jak daleko zpátky se hledá odměna, ke které by přijatá faktura mohla být druhým dokladem. */
const DRUHY_DOKLAD_DNU = 60;

/**
 * Odměna, kterou pletařka s IČO z přijaté faktury už má, když faktura k žádné
 * přiřazená není: { public_id, cislo (z Už vyplaceno bez dokladu null),
 * poptavka_cislo }, nebo null. Detail faktury se podle ní zeptá, jestli nejde
 * o tutéž práci, jinak by se mohla zaplatit dvakrát. Hledá se ve schválených za
 * posledních DRUHY_DOKLAD_DNU dnů, přednost má ta na stejnou částku, jinak
 * poslední. Stornovaná faktura se neplatí, u té se neptá.
 *
 * `faktura` je řádek accounting_invoices a k němu vazba_odmeny z vazbaFakturySql().
 */
export async function odmenaDodavatele(sql, faktura) {
  if (faktura.vazba_odmeny || faktura.status === 'Storno') return null;
  const [odm] = await sql`
    SELECT odm.public_id, odm.cislo, odm.poptavka_cislo
      FROM pletarky_odmeny odm JOIN pletarky p ON p.id = odm.pletarka_id
     WHERE odm.stav = 'schvalena' AND odm.schvaleno_at > NOW() - make_interval(days => ${DRUHY_DOKLAD_DNU})
       AND ico_klic(p.ico) = ico_klic(${faktura.supplier_ico})
     ORDER BY odm.k_vyplate = ${faktura.total_amount} DESC NULLS LAST, odm.schvaleno_at DESC, odm.id DESC
     LIMIT 1`;
  return odm ?? null;
}

/**
 * Stornovaný doklad zrušené odměny. Do nákladů nepatří: žádný náklad nebyl
 * a nové schválení vystaví nový doklad. Jen tenhle, ostatní stornované doklady
 * se počítají dál. Podmínka do dotazu, `f` je přijatá faktura, `r` účtenka.
 */
export const zrusenaOdmenaSql = Object.freeze({
  faktura: (sql) => sql`(f.status = 'Storno' AND EXISTS (SELECT 1 FROM pletarky_odmeny odm WHERE odm.invoice_id = f.id))`,
  uctenka: (sql) => sql`(r.status = 'Storno' AND EXISTS (SELECT 1 FROM pletarky_odmeny odm WHERE odm.receipt_id = r.id))`,
});

const halere = (castka) => Math.round(Number(castka) * 100);

/**
 * Sahá úprava přiřazeného dokladu na něco, co se u něj měnit nesmí? `ted` je
 * uložený řádek, `nove` nové hodnoty: amount, vat_amount, total_amount,
 * currency, status. Částky se porovnají na haléř.
 */
export const meniZamcene = (ted, nove) => nove.status === 'Storno' || nove.currency !== ted.currency
  || ['amount', 'vat_amount', 'total_amount'].some((pole) => halere(nove[pole]) !== halere(ted[pole]));
