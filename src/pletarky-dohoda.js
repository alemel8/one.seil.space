// Dohoda s pletařkou: co odsouhlasila, do kdy platí její nabídka a jaká cena
// a termín platí teď. Jen čtení a pravidla, bez zápisu, e-mailu a Fastify.
//
// Zápisy (souhlas, prodloužení nabídky, jiná cena nebo termín) jsou
// v src/pletarky-smlouva.js, který tenhle modul zároveň vyváží dál. Zvlášť je
// kvůli těm, kdo potřebují jen pravidlo: src/pletarky-zakazky.js by s ním tvořil
// kruh a src/ekonomika-objednavky.js by si natáhl databázi i e-maily.
//
// ## Souhlas
//
// Každý souhlas s Podmínkami spolupráce je řádek pletarky_podminky, řádky se
// jen připisují. Platí poslední. Pletařka bez IČO k němu dává prohlášení
// (bod 13.2 podmínek) a to platí rok. Které znění je zrovna platné, ví jen web:
// porovnává se proto s tím, které web pošle (souhlasPlati). K závaznému
// potvrzení stačí jakékoli odsouhlasené znění (maSouhlas).
//
// ## Dohoda
//
// Nabídka → závazné potvrzení (snímek potvrzeni) → změny domluvené po něm
// (zmeny). Cenu a termín vždy číst přes platnaDohoda(), ne ze sloupců
// cena_prace a termin: po potvrzení už nemusí platit.

import { jenDatum, prazskeDatum, pridejDny } from './prazsky-cas.js';
import { rozdilDni } from './marketing/obdobi.js';

/** Kolik dnů ode dne odpovědi platí nabídka pletařky (bod 2.3 podmínek). */
export const PLATNOST_NABIDKY_DNU = 30;
/** Kolik dnů po termínu na kus čekáme, než smíme od smlouvy odstoupit (bod 8.2 podmínek). */
export const CEKANI_PO_TERMINU_DNU = 14;
/** Do kolika dnů od potvrzení příze k pletařce nejpozději dorazí. */
export const PRIZE_DORAZI_DNU = 10;
/** Kolik dnů na pletení musí po přízi zbýt, aby potvrzení odešlo samo. */
export const REZERVA_PLETENI_DNU = 7;

/** Den z formuláře nebo API: skutečné datum YYYY-MM-DD a nic za ním (jenDatum() bere jen začátek), jinak null. */
export function denZeVstupu(hodnota) {
  const s = typeof hodnota === 'string' ? hodnota.trim() : '';
  return s.length === 10 ? jenDatum(s) : null;
}

// ── Souhlas s podmínkami ───────────────────────────────────────

/**
 * Souhlasy pletařek: Map(id → { verze, potvrzeno, prohlaseni, prohlaseniDo } | null).
 *   verze        – odsouhlasené znění (YYYY-MM-DD) z posledního souhlasu
 *   potvrzeno    – kdy ho dala (Date)
 *   prohlaseni   – bylo u něj i prohlášení pletařky bez IČO?
 *   prohlaseniDo – dokdy platí poslední prohlášení (YYYY-MM-DD, rok od něj),
 *                  i z dřívějšího souhlasu; null = žádné
 * V mapě je každé id, null = ještě nic neodsouhlasila.
 */
export async function stavPodminek(sql, pletarkaIds = []) {
  const ids = [...new Set(pletarkaIds.map(String))];
  const stavy = new Map(ids.map((id) => [id, null]));
  if (!ids.length) return stavy;
  const radky = await sql`
    SELECT DISTINCT ON (s.pletarka_id) s.pletarka_id, s.verze::text AS verze, s.potvrzeno_at, s.prohlaseni,
           (SELECT ((MAX(d.potvrzeno_at) AT TIME ZONE 'Europe/Prague')::date + INTERVAL '12 months')::date::text
              FROM pletarky_podminky d WHERE d.pletarka_id = s.pletarka_id AND d.prohlaseni) AS prohlaseni_do
      FROM pletarky_podminky s
     WHERE s.pletarka_id = ANY(${ids})
     ORDER BY s.pletarka_id, s.potvrzeno_at DESC, s.id DESC
  `;
  for (const r of radky) {
    stavy.set(r.pletarka_id, { verze: r.verze, potvrzeno: r.potvrzeno_at, prohlaseni: r.prohlaseni, prohlaseniDo: r.prohlaseni_do });
  }
  return stavy;
}

/** Znění podmínek, která už některá pletařka e-shopu odsouhlasila v účtu, od nejnovějšího: ['YYYY-MM-DD', …]. */
export async function zneniZUctu(sql, shopId) {
  const radky = await sql`
    SELECT DISTINCT s.verze::text AS verze
      FROM pletarky_podminky s JOIN pletarky p ON p.id = s.pletarka_id
     WHERE p.shop_id = ${shopId} AND s.zdroj = 'ucet'
     ORDER BY verze DESC
  `;
  return radky.map((r) => r.verze);
}

/**
 * Má pletařka souhlas, se kterým jde zakázku závazně potvrdit? S IČO stačí
 * jakýkoli, bez IČO k němu musí ještě platit prohlášení. `stav` je hodnota ze
 * stavPodminek(), `dnes` pražské datum.
 */
export function maSouhlas(stav, { ico = '', dnes }) {
  if (!stav) return false;
  return Boolean(ico) || (stav.prohlaseniDo !== null && stav.prohlaseniDo >= dnes);
}

/** Totéž a k tomu s tímhle zněním: může s ním poslat nabídku? */
export const souhlasPlati = (stav, { verze, ico = '', dnes }) => maSouhlas(stav, { ico, dnes }) && stav.verze === verze;

/**
 * Souhlas pro účet pletařky v e-shopu, vždycky objekt, bez souhlasu s null
 * a false. Jestli stačí k nabídce, posoudí web: jen on zná platné znění.
 * `p` = profil { ico, platce_dph }, `stav` hodnota ze stavPodminek().
 */
export const podminkyProApi = (p, stav) => ({
  verze: stav?.verze ?? null,
  potvrzeno: stav ? stav.potvrzeno.toISOString() : null,
  prohlaseni: stav?.prohlaseni ?? false,
  prohlaseniDo: stav?.prohlaseniDo ?? null,
  bezIco: !p.ico,
  platceDph: p.platce_dph,
});

/**
 * SQL výraz: znění podmínek, kterým se zakázka řídí (text YYYY-MM-DD, NULL bez
 * souhlasu). Alias `o` = poptavky_pletarky.
 *
 * Uložené u nabídky. Bez něj poslední odsouhlasené nejpozději ve chvíli
 * odpovědi, a když tehdy ještě nic odsouhlaseného nebylo, první pozdější:
 * první souhlas platí i pro nabídky, které u nás už jsou (bod 15.1 podmínek).
 */
export const verzeSmlouvySql = (sql) => sql`
  COALESCE(
    o.podminky_verze,
    (SELECT s.verze FROM pletarky_podminky s
      WHERE s.pletarka_id = o.pletarka_id AND s.potvrzeno_at <= o.odpoved_at
      ORDER BY s.potvrzeno_at DESC, s.id DESC LIMIT 1),
    (SELECT s.verze FROM pletarky_podminky s
      WHERE s.pletarka_id = o.pletarka_id
      ORDER BY s.potvrzeno_at, s.id LIMIT 1)
  )::text`;

/** Znění podmínek jedné zakázky (YYYY-MM-DD), nebo null bez souhlasu. `osloveni` stačí s id. */
export async function verzeSmlouvy(sql, osloveni) {
  const [r] = await sql`SELECT ${verzeSmlouvySql(sql)} AS verze FROM poptavky_pletarky o WHERE o.id = ${osloveni.id}`;
  return r?.verze ?? null;
}

// ── Nabídka a dohoda ───────────────────────────────────────────

/** Částka pro lidi: celé koruny bez haléřů, jiná (odměna s DPH) na dvě místa. */
export const kc = (castka) => `${castka.toLocaleString('cs-CZ', Number.isInteger(castka) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;

/**
 * Do kdy nabídka pletařky platí (YYYY-MM-DD, ten den ještě ano). Null, když
 * neodpověděla. Bere řádek oslovení s plati_do a odpoved_at.
 */
export function platiDo(o) {
  const den = jenDatum(o?.plati_do);
  if (den) return den;
  const odpoved = prazskeDatum(o?.odpoved_at);
  return odpoved ? pridejDny(odpoved, PLATNOST_NABIDKY_DNU) : null;
}

/**
 * Cena a termín, které s pletařkou platí teď: { cena, termin, posunuty }.
 * Poslední změna domluvená po potvrzení, jinak závazné potvrzení, jinak její
 * nabídka.
 *
 * Termín z potvrzení se posune o tolik dnů, o kolik příze dorazila později, než
 * v něm stojí (bod 4.1 podmínek), a `posunuty` je true. Dokud den příchodu
 * příze není zapsaný, platí beze změny. Termín domluvený po potvrzení už
 * o přízi ví a neposouvá se. Změna jen ceny ho nechá, jak byl.
 *
 * Bere řádek oslovení s cena_prace, termin, potvrzeni, zmeny a prize_prijata_dne.
 */
export function platnaDohoda(o) {
  const zmena = o.zmeny?.at(-1);
  const prijata = jenDatum(o.prize_prijata_dne);
  // Změna jen ceny, zapsaná dřív, než příze dorazila, o termínu nic nedomluvila.
  const jenCena = zmena?.termin === o.potvrzeni?.termin && prijata && prazskeDatum(zmena?.kdy) < prijata;
  if (zmena && !jenCena) return { cena: zmena.cena, termin: zmena.termin, posunuty: false };
  if (!o.potvrzeni) return { cena: o.cena_prace, termin: jenDatum(o.termin), posunuty: false };
  const { termin, prizeDo } = o.potvrzeni;
  const cena = zmena?.cena ?? o.potvrzeni.cena;
  const pozdeji = prijata && prizeDo ? rozdilDni(prizeDo, prijata) : 0;
  return pozdeji > 0 ? { cena, termin: pridejDny(termin, pozdeji), posunuty: true } : { cena, termin, posunuty: false };
}

// ── Zakázka skončila jinak než předáním ────────────────────────

/** Od kterého dne smíme pro prodlení odstoupit (YYYY-MM-DD), bez termínu null. Bere řádek jako platnaDohoda(). */
export function odstoupitOd(o) {
  const { termin } = platnaDohoda(o);
  return termin ? pridejDny(termin, CEKANI_PO_TERMINU_DNU + 1) : null;
}

/**
 * Má pletařka hotový kus? Oznámila, že má upleteno, nebo od nás dostala číslo
 * zásilky. Kus, který jsme jí potom vrátili k doplnění, hotový zase není.
 * Bere totéž co vyporadani().
 */
export const maHotovyKus = ({ kod = false, upleteno = false, doplnuje = false }) => upleteno || (kod && !doplnuje);

/**
 * Na čem jsme s pletařkou, když závazně potvrzená zakázka skončí výměnou nebo
 * zrušením: { odmena, vratitPrizi }.
 *   odmena      – 'cela' (kus je hotový: má upleteno, má číslo zásilky nebo ho
 *                 předala), 'cast' (podle toho, jakou část kusu má hotovou, bod
 *                 7.1), 'dohoda' (jak jsme se domluvili), null (odstoupení pro
 *                 prodlení, podmínky odměnu neslibují, bod 8.2). Dohodu ani
 *                 odstoupení samo Upleteno nepřebije, číslo zásilky a předání ano,
 *                 číslo jen dokud jsme jí kus nevrátili k doplnění;
 *   vratitPrizi – má nám poslat zpátky přízi a co z ní je; po předání nikdy.
 *                 Hotový kus od rozpracovaného rozliší maHotovyKus().
 *
 * duvod    – důvod výměny, '' = zrušená poptávka
 * poLhute  – uběhlo už CEKANI_PO_TERMINU_DNU dnů od termínu?
 * kod      – odešlo jí číslo zásilky pro zákazníka?
 * predano  – předala kus dopravci?
 * upleteno – oznámila, že má upleteno?
 * doplnuje – vrátili jsme jí kus k doplnění a znovu Mám upleteno zatím neoznámila?
 * prize    – odešla jí příze?
 */
export function vyporadani({
  duvod = '', poLhute = false, kod = false, predano = false, upleteno = false, doplnuje = false, prize = false,
} = {}) {
  let odmena = 'cast';
  if (predano || (kod && !doplnuje)) odmena = 'cela';
  else if (duvod === 'vratila' || duvod === 'dohoda') odmena = 'dohoda';
  else if (duvod === 'neozyva' && poLhute) odmena = null;
  else if (upleteno) odmena = 'cela';
  return { odmena, vratitPrizi: !predano && (prize || kod || upleteno) };
}
