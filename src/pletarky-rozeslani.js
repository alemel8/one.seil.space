// Rozeslání poptávek pletařkám (etapa 2, migrace 066) – jádro bez Fastify.
//
// Poptávka „Upleteme za vás“ z e-shopu s výrobními kroky (Dílna) odejde
// e-mailem každé pletařce, která může zakázku vzít (kandidati): profil
// Spolupracuje, potvrzený e-mail, neprošlá lhůta uchování, žádný záznam po
// odvolání a aktivní registrovaný účet TÉHOŽ e-shopu, která tuto poptávku
// ještě nedostala. Dostane jen zadání bez údajů zákazníka
// (src/pletarky-zadani.js) a odpovídá na e-mail cenou za práci a termínem.
// Oslovení jsou řádky poptavky_pletarky, příznaky rozeslání poptavky_rozeslani.
//
// ## Kdy
//
//   • hned po přijetí: POST /api/eshop/poptavky zavolá poPrijetiPoptavky()
//     u nové poptávky s automatikou, na pozadí po odpovědi e-shopu;
//   • plánovač každých 5 minut (startRozeslaniScheduler) dožene, co
//     nedoběhlo: rozeslat AND rozeslano_at IS NULL, přijatá za posledních
//     STARI_DNI dní, ne hotová ani zrušená, bez vybrané pletařky;
//   • automatika jen od OD_HODINY do DO_HODINY pražského času a jen se
//     zapnutým přepínačem e-shopu (shop_poptavky.pletarky_automaticky) i jeho
//     výrobními kroky: vypnutý přepínač zastaví i poptávky, které na
//     rozeslání ještě čekají;
//   • ručně tlačítkem na kartě poptávky (rucne: true, rozeslatNaPozadi):
//     kdykoli, i pro poptávky bez automatiky a opakovaně pro pletařky
//     registrované později. Chybějící řádek poptavky_rozeslani založí
//     s rozeslat = FALSE a predloha_pletarkam = FALSE. Jen tlačítko osloví
//     znovu i pletařky, jejichž oslovení je zrusena (poptávka zrušená nebo
//     hotová bez výběru a vrácená do práce, rozhodnutí majitele 7. 12. 2026),
//     a když vybraný nikdo není, i nevybrana (výběr skončil zrušením
//     poptávky): řádek se vrátí na odeslano se stejným id, bez odpovědi, bez
//     fotek hotového kusu a jako nový. Zakázku se závazným potvrzením nebo s důvodem výměny ne,
//     nové zadání by přepsalo smlouvu; tu vrací src/pletarky-vraceni.js.
//     Automatika oslovuje jen pletařky bez řádku oslovení.
//
// ## Souběh: krátké transakce pod zámkem řádku poptávky
//
// Při nasazení chvíli tikají dva kontejnery a ruční rozeslání může běžet
// souběžně s automatikou. Každá pletařka je proto samostatný krok v krátké
// transakci: zámek řádku poptávky (P, FOR NO KEY UPDATE) → zámek profilu
// pletařky (K, FOR SHARE) → nová kontrola (poptávka není hotová ani zrušená
// a nemá vybranou pletařku, pletařka pořád splňuje podmínky a řádek oslovení
// pro ni ještě není, u ručního rozeslání nanejvýš uzavřený, který smí dostat
// zadání znovu, zadaniZnovuSql) → e-mail → INSERT řádku oslovení (u uzavřeného
// UPDATE s toutéž podmínkou) ve STEJNÉ transakci → commit. Dvojklik tlačítka
// tak zrušenou pletařku osloví jednou: druhý průchod po zámku P najde řádek
// odeslano.
// Společná upřesnění do zadání se čtou až pod zámkem P, který bere i odpověď
// všem (src/pletarky-otazky.js): pletařka je má buď v zadání, nebo už je
// oslovená a dostane je zvlášť. I odeslano_at je čas po zámku
// (clock_timestamp), aby co přišlo v zadání, nebylo v účtu nové.
// Dvojímu e-mailu brání zámek s novou kontrolou, UNIQUE jen dvojímu řádku;
// pád mezi e-mailem a commitem zopakuje nejvýš jeden e-mail. Řádek se
// píše tímtéž spojením: kontrola cizího klíče z jiného spojení by čekala na
// zámek, který drží tahle transakce. V pořadí P, potom K na profil sahá
// i vrácení výběru a výměna (src/pletarky-vraceni.js) a přes cizí klíč
// schválení nabídky s doručením Pletařce a štítek Zásilkovny; kód, který
// zamyká profil pletařky (nastavStav, smazání, odvolání, souhlas
// s podmínkami), poptávku nezamyká. Nový advisory zámek se nepřidává.
//
// Konec průchodu pod týmž zámkem překlopí rozeslano_at (UPDATE … WHERE
// rozeslano_at IS NULL RETURNING). Událost historie „pletarky“ zapíše jen
// ten, kdo překlopil (za všechna oslovení poptávky), ruční rozeslání navíc
// vždy, když někomu poslalo nebo selhalo. V detailu události jsou jen id
// pletařek a počty, jména se doplní při vykreslení.
//
// ## E-mail
//
// Odesílatel je jen značka e-shopu (audience customer), nikdy SEIL; bez
// skryté kopie a s jedinou adresou (sendEmailPletarce v src/email.js).
// Neúplná značka (BrandIncompleteError, prázdné Reply-To, adresa @seil.cz)
// = nerozesílá se nikomu, karta a push řeknou proč (jednou, ne každý tik).
// E-maily odcházejí po jednom s odstupem ODSTUP_MS: zbytek projektu hromadné
// odesílání nemá a 600 ms drží tempo pod výchozím limitem API Resendu
// (2 požadavky za sekundu). Chyba odeslání = řádek ve stavu chyba a push;
// znovu se sám neposílá, na kartě je „Poslat znovu“ (poslatZnovu).
//
// ## Osobní údaje
//
// Do logu, historie a pushe jen id, čísla poptávek, počty a kódy. Text chyby
// v řádku oslovení je očištěný od adres a telefonů (textChyby).

import { getDb } from './db.js';
import { isAllowed } from './access.js';
import { BrandIncompleteError, brandReplyTo, brandSender, shopBrand } from './brand.js';
import { sendEmailPletarce } from './email.js';
import { sendPushOpravnenym } from './push.js';
import { deleteAttachment, loadSharp } from './attachments.js';
import { prazskeDatum, prazskyCas } from './prazsky-cas.js';
import { PRAVO_POPTAVKY, vyberPrijemcuPoptavky, zapisUdalost } from './poptavky.js';
import { UZAVRENE, jinaVybranaSql } from './pletarky-podminky.js';
import {
  zadaniProPletarku, emailZadaniPletarce, odkazDoUctu, odkazNaPodminky, predlohaProPletarky, predlohyPoptavky, upresneniPoptavky,
  vycistiText,
} from './pletarky-zadani.js';

/** Okno automatiky v pražském čase: od 8:00 do 19:59 (rozhodnutí v plánu). */
export const OD_HODINY = 8;
export const DO_HODINY = 20;

/** Starší poptávky automatika nechává obsluze (tlačítko na kartě). */
export const STARI_DNI = 7;

/** Odstup mezi e-maily pletařkám. */
export const ODSTUP_MS = 600;

const TIK_MS = 5 * 60_000;

/** Stavy oslovení (CHECK v migraci 066) a popisky pro kartu. */
export const STAVY_OSLOVENI = Object.freeze([
  ['odeslano', 'Odesláno'],
  ['chyba', 'Neodešlo'],
  ['nabidla', 'Nabídla'],
  ['odmitla', 'Odmítla'],
  ['vybrana', 'Vybraná'],
  ['nevybrana', 'Nevybraná'],
  ['zrusena', 'Zrušeno'],
]);
export const popisStavuOsloveni = (stav) => (STAVY_OSLOVENI.find(([k]) => k === stav) || [, stav])[1];

/** Proč rozeslání (nebo „Poslat znovu“) neproběhlo: kód → věta pro kartu. */
export const DUVODY_ROZESLANI = Object.freeze({
  nenalezena: 'Poptávka neexistuje.',
  'bez-pletarek': 'E-shop poptávky nemá výrobní kroky, pletařky se mu neobesílají.',
  uzavrena: 'Poptávka je hotová nebo zrušená.',
  vybrana: 'Pletařka už je vybraná.',
  'mimo-okno': 'Automatika rozesílá jen od 8 do 20 h.',
  'neni-k-rozeslani': 'Poptávka na automatické rozeslání nečeká.',
  znacka: 'E-shop nemá vyplněnou identitu e-mailů (Nastavení → Eshopy), pletařkám nic neodešlo.',
  pletarka: 'Pletařka už nesplňuje podmínky (spolupracuje, potvrzený e-mail, platný účet).',
  'neni-chyba': 'E-mail už odešel, nebo oslovení skončilo.',
  bezi: 'Rozeslání té poptávky už běží.',
});

export function jeCasRozesilat(now = new Date()) {
  const { hodina } = prazskyCas(now);
  return hodina >= OD_HODINY && hodina < DO_HODINY;
}

const pockej = (ms) => new Promise((res) => setTimeout(res, ms));

// ── Komu ───────────────────────────────────────────────────────

/** Podmínky „Komu“ nad aliasy p (pletarky), cs (crm_contact_shops), c (crm_contacts). */
const podminkyPletarky = (sql, dnes) => sql`
  p.stav = 'spolupracuje' AND p.email_overen_at IS NOT NULL AND p.profil_smazan_at IS NULL
  AND p.smazat_po >= ${dnes}::date AND cs.is_registered AND cs.active AND COALESCE(c.email, '') <> ''`;

/**
 * Smí uzavřené oslovení (alias o) dostat zadání znovu? Zrušené, a když není
 * vybraná jiná, i nevybrané. Se závazným potvrzením, s důvodem výměny, s kusem,
 * který už předala, a s odměnou nikdy. Jediné místo s tou podmínkou: seznam,
 * kontrola pod zámkem i UPDATE.
 */
const zadaniZnovuSql = (sql) => sql`(o.potvrzeno_at IS NULL AND o.duvod_zruseni = ''
  AND o.predano_at IS NULL AND o.doruceno_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM pletarky_odmeny odm WHERE odm.osloveni_id = o.id AND odm.stav <> 'storno')
  AND (o.stav = 'zrusena' OR (o.stav = 'nevybrana' AND NOT ${jinaVybranaSql(sql)})))`;

/**
 * Pletařky, kterým poptávka může odejít a ještě neodešla: [{ id, znovu }] od
 * nejstarší registrace. Bez zámku (počet na kartě, seznam průchodu); každá se
 * před odesláním kontroluje znovu pod zámkem. E-shop poptávky musí mít
 * výrobní kroky, jinak nikdo. `now` určuje pražské datum lhůty smazat_po.
 * `vcetneZrusenych` (jen ruční rozeslání tlačítkem): i pletařky s uzavřeným
 * oslovením, které smí dostat zadání znovu (zadaniZnovuSql), ty mají znovu = true.
 */
export async function kandidati(sql, poptavkaId, { now = new Date(), vcetneZrusenych = false } = {}) {
  return sql`
    SELECT p.id, (o.id IS NOT NULL) AS znovu
      FROM poptavky q
      JOIN shop_poptavky sp     ON sp.shop_id = q.shop_id AND sp.vyrobni_kroky
      JOIN pletarky p           ON p.shop_id = q.shop_id
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      JOIN crm_contacts c       ON c.id = p.contact_id
      LEFT JOIN poptavky_pletarky o ON o.poptavka_id = q.id AND o.pletarka_id = p.id
     WHERE q.id = ${String(poptavkaId)} AND ${podminkyPletarky(sql, prazskeDatum(now))}
       AND (o.id IS NULL OR (${Boolean(vcetneZrusenych)}::boolean AND ${zadaniZnovuSql(sql)}))
     ORDER BY p.registrovana_at, p.id
  `;
}

/**
 * Zámek řádku poptávky (P), kterým se řadí rozeslání, výběr, odpovědi,
 * zrušení i „Poslat znovu“. Volat v transakci. Vrací { id, cislo, stav,
 * shop_id, vyrizuje }, nebo null.
 */
export async function zamkniPoptavku(tx, poptavkaId) {
  const [p] = await tx`
    SELECT id, cislo, stav, shop_id, vyrizuje FROM poptavky WHERE id = ${String(poptavkaId)} FOR NO KEY UPDATE
  `;
  return p ?? null;
}

/** Profil pletařky pod zámkem FOR SHARE (K), jen když pořád splňuje „Komu“: { id, ico, email }, nebo null. */
async function zamkniPletarku(tx, pletarkaId, shopId, dnes) {
  const [k] = await tx`
    SELECT p.id, p.ico, c.email
      FROM pletarky p
      JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      JOIN crm_contacts c       ON c.id = p.contact_id
     WHERE p.id = ${String(pletarkaId)} AND p.shop_id = ${shopId} AND ${podminkyPletarky(tx, dnes)}
       FOR SHARE OF p
  `;
  return k ?? null;
}

/** Proč poptávku už nerozesílat (pod zámkem P): 'nenalezena' | 'uzavrena' | 'vybrana' | null. */
async function prekazka(tx, p) {
  if (!p) return 'nenalezena';
  if (UZAVRENE.includes(p.stav)) return 'uzavrena';
  const [v] = await tx`SELECT 1 FROM poptavky_pletarky WHERE poptavka_id = ${p.id} AND stav = 'vybrana' LIMIT 1`;
  return v ? 'vybrana' : null;
}

// ── Značka e-shopu ─────────────────────────────────────────────

/**
 * Značka e-shopu pro e-maily pletařkám. Vrací { brand }, nebo { duvod: 'znacka',
 * chybi: [sloupce] }, když chybí identita (BrandIncompleteError), adresa pro
 * odpovědi (pletařka odpovídá na e-mail) nebo by odesílatel byl z @seil.cz.
 * Náhradní identita SEIL se nepoužije. `nacti` = loader značky (test).
 */
export async function znackaProPletarky(shopId, { nacti = shopBrand } = {}) {
  let brand;
  try {
    brand = await nacti(shopId);
  } catch (err) {
    if (err instanceof BrandIncompleteError || err?.name === 'BrandIncompleteError') {
      return { duvod: 'znacka', chybi: [...(err.missing || [])] };
    }
    throw err;
  }
  if (!brand) return { duvod: 'znacka', chybi: ['shop'] };
  if (!brandReplyTo(brand)) return { duvod: 'znacka', chybi: ['email_reply_to'] };
  if (/@seil\.cz>?\s*$/i.test(brandSender(brand))) return { duvod: 'znacka', chybi: ['email_from_address'] };
  return { brand };
}

// ── Push obsluze ───────────────────────────────────────────────

/**
 * Komu jde push o pletařkách k poptávce: tomu, kdo ji vyřizuje
 * (poptavky.vyrizuje, aktivní s právem Poptávky); jinak člověku systému
 * (vyberPrijemcuPoptavky) a když ani ten, těm, kdo vidí všechny systémy.
 * Vrací { kdo: 'vyrizujici' | 'system' | 'vsichni', vyber } pro sendPushOpravnenym.
 */
export async function vyberPrijemcePushe(sql, { vyrizuje = null, shop_id: shopId = null } = {}) {
  if (vyrizuje) {
    const [u] = await sql`
      SELECT u.id, u.is_admin,
             COALESCE((SELECT jsonb_object_agg(a.access_key, a.allowed)
                         FROM user_access a WHERE a.user_id = u.id), '{}'::jsonb) AS access
        FROM users u
       WHERE u.id = ${vyrizuje} AND u.is_active
    `;
    if (u && isAllowed(u, PRAVO_POPTAVKY)) return { kdo: 'vyrizujici', vyber: (x) => x.id === u.id };
  }
  const { vyrizujici, vyber } = await vyberPrijemcuPoptavky(sql, shopId);
  return { kdo: vyrizujici ? 'system' : 'vsichni', vyber };
}

/**
 * Push obsluze k poptávce (chyba rozeslání, neúplná značka, odpověď pletařky
 * v src/pletarky-zakazky.js) s předvolbou nova_poptavka. V payloadu jen číslo
 * poptávky a odkaz na ni, nikdy jméno zákazníka ani pletařky.
 *
 * poptavka: { id, cislo, vyrizuje, shop_id }; zprava: { body } (věta bez jmen);
 * krome: id uživatele, který push nedostane (zapsal odpověď sám).
 * Nikdy nevyhodí; vrací { odeslano, selhalo, duvod, kdo }.
 */
export async function pushObsluze(sql, poptavka, { body = '' } = {}, { log = null, odeslat = sendPushOpravnenym, krome = null } = {}) {
  try {
    const { kdo, vyber } = await vyberPrijemcePushe(sql, poptavka);
    const payload = {
      title: `Pletařky – ${poptavka.cislo}`,
      body,
      url: `/ucetnictvi/poptavky/${encodeURIComponent(poptavka.id)}`,
    };
    const v = await odeslat({ pravo: PRAVO_POPTAVKY, pref: 'nova_poptavka', krome, vyber }, payload);
    if (!v?.odeslano) log?.warn?.({ poptavka: poptavka.id, kdo, selhalo: v?.selhalo, duvod: v?.duvod }, 'Push o pletařkách neodešel');
    return { odeslano: v?.odeslano ?? 0, selhalo: v?.selhalo ?? 0, duvod: v?.duvod ?? '', kdo };
  } catch (err) {
    log?.error?.({ err, poptavka: poptavka?.id }, 'Push o pletařkách selhal');
    return { odeslano: 0, selhalo: 0, duvod: 'chyba', kdo: null };
  }
}

/**
 * Po zrušení registrace z účtu e-shopu: push ke každé poptávce, u které tím
 * zmizela nabídka nebo dotaz bez odpovědi, nebo od které má pletařka naši přízi.
 * `poptavky` vrací smazatPletarku() (src/pletarky.js). Nikdy nevyhodí; vrací počet
 * poptávek, ke kterým push šel.
 */
export async function pushZrusenaRegistrace(sql, poptavky = [], { push = pushObsluze, log = null } = {}) {
  const dotcene = poptavky.filter((p) => p.nabidka || p.dotaz || p.prize);
  for (const p of dotcene) {
    await push(sql, p, {
      body: p.prize ? 'Pletařka zrušila registraci a naši přízi má ještě u sebe.' : 'Pletařka zrušila registraci, její nabídka nebo dotaz u zakázky už neplatí.',
    }, { log });
  }
  return dotcene.length;
}

// ── Pomocné ────────────────────────────────────────────────────

/** Text chyby odeslání do řádku oslovení a logu: bez adres a telefonů, nejvýš 300 znaků. */
export function textChyby(err) {
  const text = vycistiText(String(err?.message || err || '')).replace(/\s+/g, ' ').trim();
  return text.slice(0, 300) || 'neznámá chyba';
}

const tvarPletarek = (n) => (n === 1 ? 'pletařce' : 'pletařkám');
const neodeslo = (m) => (m === 1 ? '1 e-mail neodešel' : m < 5 ? `${m} e-maily neodešly` : `${m} e-mailů neodešlo`);

/**
 * Text a detail události rozeslání z řádků [{ pletarka_id, stav }]. `znovu`
 * = kolik z toho tlačítko oslovilo znovu po zrušení (jen počet do detailu
 * a závorky textu; id jsou v pletarka_ids).
 */
function udalostRozeslani(radky, { dalsi = false, predloha = null, znovu = 0 } = {}) {
  const chyby = radky.filter((r) => r.stav === 'chyba').length;
  const odeslano = radky.length - chyby;
  let text;
  if (!radky.length) text = dalsi ? 'Žádná další pletařka ke spolupráci' : 'Žádná pletařka ke spolupráci';
  else if (!odeslano) text = `Rozeslání pletařkám: ${neodeslo(chyby)}`;
  else text = `Rozesláno ${odeslano} ${tvarPletarek(odeslano)}${chyby ? `, ${neodeslo(chyby)}` : ''}`;
  if (radky.length && znovu) text += ` (znovu po zrušení: ${znovu})`;
  const detail = { pletarka_ids: radky.map((r) => r.pletarka_id), odeslano, chyby };
  if (znovu) detail.znovu = znovu;
  if (predloha) detail.predloha = predloha;
  return { text, detail };
}

/** Stav poptávky pro rozhodnutí bez zámku (zámek a nová kontrola až u každé pletařky). */
async function nactiStav(sql, poptavkaId) {
  const [s] = await sql`
    SELECT q.id, q.cislo, q.stav, q.shop_id, q.vyrizuje, q.prijato_at,
           COALESCE(sp.vyrobni_kroky, FALSE) AS vyrobni_kroky,
           COALESCE(sp.pletarky_automaticky, FALSE) AS pletarky_automaticky,
           COALESCE(r.rozeslat, FALSE) AS rozeslat,
           COALESCE(r.predloha_pletarkam, FALSE) AS predloha_pletarkam,
           r.rozeslano_at,
           EXISTS (SELECT 1 FROM poptavky_pletarky o WHERE o.poptavka_id = q.id AND o.stav = 'vybrana') AS ma_vybranou
      FROM poptavky q
      LEFT JOIN shop_poptavky sp      ON sp.shop_id = q.shop_id
      LEFT JOIN poptavky_rozeslani r  ON r.poptavka_id = q.id
     WHERE q.id = ${String(poptavkaId)}
  `;
  return s ?? null;
}

/** Čeká poptávka na automatiku (vedle okna, které kontroluje volající)? */
function cekaNaAutomatiku(s, now) {
  const prijato = new Date(s.prijato_at).getTime();
  return s.rozeslat && !s.rozeslano_at && s.pletarky_automaticky
    && prijato >= now.getTime() - STARI_DNI * 86_400_000 && prijato <= now.getTime();
}

/**
 * Zadání a přílohy e-mailu pletařkám, jednou za průchod a předem: převod
 * předlohy trvá nejdéle. Přikládá se jen u poptávky s predloha_pletarkam.
 * Se zadáním odejdou i společná upřesnění poptávky, ať je má i pletařka
 * oslovená později, tlačítko do účtu, když ho e-shop má (odkazDoUctu),
 * a podmínky spolupráce (odkazNaPodminky). `email(tx, pletarka)` proto složí
 * předmět a HTML až v transakci se zámkem poptávky a profilu.
 */
async function pripravObsah(sql, poptavkaId, { brand, povolena, nacti }) {
  const [poptavka] = await sql`
    SELECT id, cislo, shop_id, jmeno, email, telefon, firma, ico, zprava, udaje FROM poptavky WHERE id = ${poptavkaId}
  `;
  const polozky = await sql`SELECT nazev, pocet FROM poptavky_polozky WHERE poptavka_id = ${poptavkaId} ORDER BY poradi, id`;
  const zadani = zadaniProPletarku(poptavka, polozky);
  const predloha = povolena
    ? await predlohaProPletarky(sql, poptavkaId, { nacti })
    : { pocet: (await predlohyPoptavky(sql, poptavkaId)).length, prilohy: [], vynechano: [] };
  const odkaz = await odkazDoUctu(sql, poptavka.shop_id);
  const podminkyOdkaz = await odkazNaPodminky(sql, poptavka.shop_id);
  return {
    email: async (tx, pletarka) => emailZadaniPletarce({
      brand, zadani, predloha: { ...predloha, povolena }, odkaz, doplneni: await upresneniPoptavky(tx, poptavkaId),
      podminkyOdkaz, bezIco: !pletarka.ico,
    }),
    prilohy: predloha.prilohy,
    // predloha_odeslana: pletařka dostala celou předlohu (část B ji vybrané už neposílá).
    kompletni: povolena && predloha.pocet > 0 && predloha.prilohy.length === predloha.pocet,
    predloha: { pocet: predloha.pocet, prilozeno: predloha.prilohy.length, vynechano: predloha.vynechano.map((v) => v.duvod) },
  };
}

/**
 * Neúplná značka: událost a push jen jednou za sebou (plánovač to zkouší
 * každých 5 minut). Pod zámkem P, ať dva průchody nezapíší dvakrát.
 */
async function oznamZnacku(sql, s, z, { push, log, uzivatelId }) {
  const zapsano = await sql.begin(async (tx) => {
    const p = await zamkniPoptavku(tx, s.id);
    if (!p) return false;
    const [posledni] = await tx`
      SELECT detail->>'duvod' AS duvod FROM poptavky_udalosti
       WHERE poptavka_id = ${s.id} AND druh = 'pletarky' ORDER BY created_at DESC, id DESC LIMIT 1
    `;
    if (posledni?.duvod === 'znacka') return false;
    await zapisUdalost(tx, s.id, 'pletarky', 'Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů',
      { duvod: 'znacka', chybi: z.chybi || [] }, uzivatelId);
    return true;
  });
  log?.warn?.({ poptavka: s.id, chybi: z.chybi }, 'Rozeslání pletařkám: neúplná značka e-shopu');
  if (zapsano) await push(sql, s, { body: 'Pletařkám nic neodešlo: e-shop nemá vyplněnou identitu e-mailů.' }, { log });
}

// ── Rozeslání ──────────────────────────────────────────────────

/**
 * Rozešle poptávku pletařkám (postup v hlavičce modulu).
 *
 * Volby: now (okno, lhůty), rucne (tlačítko na kartě: bez okna a přepínače,
 * založí chybějící řádek rozeslání), uzivatelId (autor události u ručního),
 * posli (odesílatel e-mailu, výchozí sendEmailPletarce), push (výchozí
 * pushObsluze), znacka (výchozí znackaProPletarky), nacti (loader sharpu),
 * log, odstupMs a cekej (pauza mezi e-maily).
 *
 * Vrací { vysledek, duvod, odeslano, chyby, pletarkaIds, prekloplo, predloha }:
 *   vysledek 'rozeslano' (prošel seznam, i s chybami), 'nikdo' (žádná
 *   pletařka), 'znacka' (neúplná značka, nikomu nic), 'stop' (duvod z
 *   DUVODY_ROZESLANI), 'nenalezena'. odeslano/chyby/pletarkaIds jsou za tento
 *   průchod; predloha { pocet, prilozeno, vynechano: [důvody] } nebo null.
 * Výjimku (databáze, pád) pustí dál; co do ní odešlo, má řádek oslovení.
 */
export async function rozeslatPoptavku(sql, poptavkaId, {
  now = new Date(), rucne = false, uzivatelId = null,
  posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky, nacti = loadSharp,
  log = null, odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  const id = String(poptavkaId);
  const vysledek = (v, duvod = null, dalsi = {}) => ({
    vysledek: v, duvod, odeslano: 0, chyby: 0, pletarkaIds: [], prekloplo: false, predloha: null, ...dalsi,
  });

  const s = await nactiStav(sql, id);
  if (!s) return vysledek('nenalezena', 'nenalezena');
  if (!s.vyrobni_kroky) return vysledek('stop', 'bez-pletarek');
  if (UZAVRENE.includes(s.stav)) return vysledek('stop', 'uzavrena');
  if (s.ma_vybranou) return vysledek('stop', 'vybrana');
  if (!rucne && !jeCasRozesilat(now)) return vysledek('stop', 'mimo-okno');
  if (!rucne && !cekaNaAutomatiku(s, now)) return vysledek('stop', 'neni-k-rozeslani');

  const seznam = await kandidati(sql, id, { now, vcetneZrusenych: rucne });
  let brand = null;
  let obsah = null;
  if (seznam.length) {
    const z = await znacka(s.shop_id);
    if (z.duvod) {
      await oznamZnacku(sql, s, z, { push, log, uzivatelId });
      return vysledek('znacka', 'znacka', { chybi: z.chybi || [] });
    }
    brand = z.brand;
    obsah = await pripravObsah(sql, id, { brand, povolena: s.predloha_pletarkam, nacti });
  }

  const dnes = prazskeDatum(now);
  // Až tady: ten modul bere zámek poptávky a push odsud.
  const { odesilaSePotvrzeni, zacniZnovu } = await import('./pletarky-postup.js');
  const moje = [];
  let zastaveno = null;
  for (const [i, k] of seznam.entries()) {
    const krok = await sql.begin(async (tx) => {
      const p = await zamkniPoptavku(tx, id);
      const proc = await prekazka(tx, p);
      if (proc) return { stop: proc };
      const pletarka = await zamkniPletarku(tx, k.id, p.shop_id, dnes);
      if (!pletarka) return {};
      const [uz] = await tx`
        SELECT o.id, ${zadaniZnovuSql(tx)} AS znovu FROM poptavky_pletarky o WHERE o.poptavka_id = ${id} AND o.pletarka_id = ${k.id}
      `;
      // Řádek oslovení už je: znovu jen tlačítkem a jen uzavřené, které smí. Potvrzení, které
      // se právě posílá, z něj za chvíli udělá smlouvu.
      if (uz && !(rucne && uz.znovu && !await odesilaSePotvrzeni(tx, uz.id))) return {};

      const { subject, html } = await obsah.email(tx, pletarka);
      let chyba = '';
      try {
        await posli({ brand, to: pletarka.email, subject, html, attachments: obsah.prilohy });
      } catch (err) {
        chyba = textChyby(err);
      }
      if (uz) {
        // Stejné id (:rid v API), odpověď, rozhodnutí i průběh zakázky (zacniZnovu) se nulují: pletařka začíná znovu.
        const [radek] = await tx`
          UPDATE poptavky_pletarky o
             SET stav = ${chyba ? 'chyba' : 'odeslano'}, chyba = ${chyba},
                 odeslano_at = CASE WHEN ${Boolean(chyba)}::boolean THEN NULL ELSE clock_timestamp() END,
                 predloha_odeslana = ${!chyba && obsah.kompletni},
                 cena_prace = NULL, termin = NULL, zprava = '', odpoved_at = NULL, rozhodnuto_at = NULL, zapsal = NULL,
                 podminky_verze = NULL, plati_do = NULL, potvrdit_samo = TRUE, zivnost = NULL
           WHERE o.id = ${uz.id} AND ${zadaniZnovuSql(tx)}
          RETURNING o.pletarka_id, o.stav
        `;
        const fotky = radek ? await zacniZnovu(tx, uz.id) : [];
        return { pokus: true, radek: radek ? { ...radek, znovu: true } : null, chyba, fotky };
      }
      const [radek] = await tx`
        INSERT INTO poptavky_pletarky (poptavka_id, pletarka_id, stav, predloha_odeslana, odeslano_at, chyba)
        VALUES (${id}, ${k.id}, ${chyba ? 'chyba' : 'odeslano'}, ${!chyba && obsah.kompletni},
                CASE WHEN ${Boolean(chyba)}::boolean THEN NULL ELSE clock_timestamp() END, ${chyba})
        ON CONFLICT (poptavka_id, pletarka_id) DO NOTHING
        RETURNING pletarka_id, stav
      `;
      return { pokus: true, radek, chyba };
    });
    if (krok.stop) {
      zastaveno = krok.stop;
      break;
    }
    if (!krok.pokus) continue;
    for (const soubor of krok.fotky ?? []) await deleteAttachment(soubor);
    if (krok.radek) moje.push(krok.radek);
    else log?.warn?.({ poptavka: id, pletarka: k.id }, 'Oslovení pletařky už mezitím zapsal jiný průchod');
    if (krok.chyba) log?.warn?.({ poptavka: id, pletarka: k.id, chyba: krok.chyba }, 'E-mail pletařce neodešel');
    if (i < seznam.length - 1) await cekej(odstupMs);
  }

  // Konec průchodu: překlopení a událost pod týmž zámkem.
  const konec = await sql.begin(async (tx) => {
    const p = await zamkniPoptavku(tx, id);
    if (!p) return null;
    const predloha = moje.length && s.predloha_pletarkam ? { pocet: obsah.predloha.pocet, prilozeno: obsah.predloha.prilozeno } : null;
    const znovu = moje.filter((r) => r.znovu).length;
    if (zastaveno) {
      if (moje.length) {
        const u = udalostRozeslani(moje, { predloha, znovu });
        await zapisUdalost(tx, id, 'pletarky', u.text, u.detail, uzivatelId);
      }
      return { prekloplo: false };
    }
    if (rucne) await tx`INSERT INTO poptavky_rozeslani (poptavka_id) VALUES (${id}) ON CONFLICT (poptavka_id) DO NOTHING`;
    const [prekloplo] = await tx`
      UPDATE poptavky_rozeslani SET rozeslano_at = NOW()
       WHERE poptavka_id = ${id} AND rozeslano_at IS NULL
      RETURNING poptavka_id
    `;
    if (prekloplo) {
      const vsechna = await tx`SELECT pletarka_id, stav FROM poptavky_pletarky WHERE poptavka_id = ${id} ORDER BY id`;
      const u = udalostRozeslani(vsechna, { predloha, znovu });
      await zapisUdalost(tx, id, 'pletarky', u.text, u.detail, uzivatelId);
    } else if (rucne) {
      const u = udalostRozeslani(moje, { dalsi: true, predloha, znovu });
      await zapisUdalost(tx, id, 'pletarky', u.text, u.detail, uzivatelId);
    }
    return { prekloplo: Boolean(prekloplo) };
  });

  const chyby = moje.filter((r) => r.stav === 'chyba').length;
  if (chyby) await push(sql, s, { body: `${neodeslo(chyby)} pletařkám, pošlete ho znovu na kartě poptávky.` }, { log });
  log?.info?.({ poptavka: id, odeslano: moje.length - chyby, chyby, prekloplo: Boolean(konec?.prekloplo), zastaveno }, 'Rozeslání poptávky pletařkám');

  return {
    vysledek: !konec ? 'nenalezena' : zastaveno ? 'stop' : seznam.length ? 'rozeslano' : 'nikdo',
    duvod: !konec ? 'nenalezena' : zastaveno,
    odeslano: moje.length - chyby,
    chyby,
    pletarkaIds: moje.map((r) => r.pletarka_id),
    znovu: moje.filter((r) => r.znovu).length,
    prekloplo: Boolean(konec?.prekloplo),
    predloha: obsah && s.predloha_pletarkam ? obsah.predloha : null,
  };
}

/**
 * „Poslat znovu“ u oslovení ve stavu chyba (tlačítko na kartě). Pod zámkem
 * poptávky a profilu pletařky znovu ověří, že poptávka není hotová, zrušená
 * ani nemá vybranou, pletařka pořád splňuje podmínky a řádek je pořád chyba.
 * `poptavkaId` (z adresy karty) musí sedět, jinak 'nenalezeno'.
 *
 * Vrací { vysledek: 'odeslano' | 'chyba' | 'stop' | 'znacka' | 'nenalezeno', duvod }.
 */
export async function poslatZnovu(sql, osloveniId, {
  poptavkaId = null, now = new Date(), uzivatelId = null,
  posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky, nacti = loadSharp, log = null,
} = {}) {
  const oid = Number(osloveniId);
  if (!Number.isSafeInteger(oid) || oid <= 0) return { vysledek: 'nenalezeno', duvod: null };
  const [o] = await sql`
    SELECT o.id, o.poptavka_id, o.pletarka_id, o.stav, q.cislo, q.shop_id, q.vyrizuje,
           COALESCE(r.predloha_pletarkam, FALSE) AS predloha_pletarkam
      FROM poptavky_pletarky o
      JOIN poptavky q ON q.id = o.poptavka_id
      LEFT JOIN poptavky_rozeslani r ON r.poptavka_id = o.poptavka_id
     WHERE o.id = ${oid}
  `;
  if (!o || (poptavkaId != null && o.poptavka_id !== String(poptavkaId))) return { vysledek: 'nenalezeno', duvod: null };
  if (o.stav !== 'chyba') return { vysledek: 'stop', duvod: 'neni-chyba' };

  const z = await znacka(o.shop_id);
  if (z.duvod) return { vysledek: 'znacka', duvod: 'znacka', chybi: z.chybi || [] };
  const obsah = await pripravObsah(sql, o.poptavka_id, { brand: z.brand, povolena: o.predloha_pletarkam, nacti });

  const krok = await sql.begin(async (tx) => {
    const p = await zamkniPoptavku(tx, o.poptavka_id);
    const proc = await prekazka(tx, p);
    if (proc) return { stop: proc };
    const pletarka = await zamkniPletarku(tx, o.pletarka_id, p.shop_id, prazskeDatum(now));
    if (!pletarka) return { stop: 'pletarka' };
    const [radek] = await tx`SELECT id FROM poptavky_pletarky WHERE id = ${oid} AND stav = 'chyba' FOR UPDATE`;
    if (!radek) return { stop: 'neni-chyba' };

    const { subject, html } = await obsah.email(tx, pletarka);
    let chyba = '';
    try {
      await posli({ brand: z.brand, to: pletarka.email, subject, html, attachments: obsah.prilohy });
    } catch (err) {
      chyba = textChyby(err);
    }
    if (chyba) {
      await tx`UPDATE poptavky_pletarky SET chyba = ${chyba} WHERE id = ${oid}`;
    } else {
      await tx`
        UPDATE poptavky_pletarky
           SET stav = 'odeslano', chyba = '', odeslano_at = clock_timestamp(), predloha_odeslana = ${obsah.kompletni}
         WHERE id = ${oid}
      `;
    }
    await zapisUdalost(tx, o.poptavka_id, 'pletarky',
      chyba ? 'E-mail pletařce znovu neodešel' : 'E-mail pletařce odeslán znovu',
      { pletarka_ids: [o.pletarka_id], odeslano: chyba ? 0 : 1, chyby: chyba ? 1 : 0, znovu: true }, uzivatelId);
    return { chyba };
  });

  if (krok.stop) return { vysledek: 'stop', duvod: krok.stop };
  if (krok.chyba) {
    log?.warn?.({ poptavka: o.poptavka_id, pletarka: o.pletarka_id, chyba: krok.chyba }, 'E-mail pletařce znovu neodešel');
    await push(sql, { id: o.poptavka_id, cislo: o.cislo, vyrizuje: o.vyrizuje, shop_id: o.shop_id },
      { body: '1 e-mail pletařce znovu neodešel.' }, { log });
    return { vysledek: 'chyba', duvod: null };
  }
  return { vysledek: 'odeslano', duvod: null };
}

// ── Na pozadí a plánovač ───────────────────────────────────────

// Poptávky, které tenhle proces právě rozesílá (okamžité rozeslání, tlačítko,
// plánovač). Druhý průchod téže poptávky v jednom procesu by jen čekal na
// zámky; mezi kontejnery řadí zámek řádku poptávky.
const rozpracovane = new Set();

/**
 * Rozesílá teď tenhle proces poptávku pletařkám? Odpověď všem
 * (src/pletarky-otazky.js) proto počká: její e-maily by odcházely souběžně se
 * zadáním a překročily by tempo ODSTUP_MS. Kdo má upřesnění v zadání a komu
 * jde zvlášť, rozhoduje zámek řádku poptávky, i mezi dvěma kontejnery.
 */
export const rozesilaSe = (poptavkaId) => rozpracovane.has(String(poptavkaId));

/**
 * Rozeslání na pozadí (tlačítko na kartě s rucne: true, okamžité rozeslání po
 * přijetí). Nikdy nevyhodí: chybu zapíše do logu. Vrací promise s výsledkem
 * rozeslatPoptavku() (pro testy), nebo { vysledek: 'stop', duvod: 'bezi' }.
 */
export function rozeslatNaPozadi(sql, poptavkaId, volby = {}) {
  const id = String(poptavkaId);
  if (rozpracovane.has(id)) return Promise.resolve({ vysledek: 'stop', duvod: 'bezi' });
  rozpracovane.add(id);
  return rozeslatPoptavku(sql, id, volby)
    .catch((err) => {
      volby.log?.error?.({ err, poptavka: id }, 'Rozeslání poptávky pletařkám selhalo');
      return { vysledek: 'chyba', duvod: null };
    })
    .finally(() => rozpracovane.delete(id));
}

/**
 * Po přijetí poptávky z API e-shopu: nová poptávka s automatikou (`p.rozeslat`
 * ze zalozPoptavku) v okně odejde hned, na pozadí po odpovědi e-shopu. Mimo
 * okno ji ráno vezme plánovač. Nikdy nevyhodí; vrací true, když rozeslání
 * naplánovala.
 */
export function poPrijetiPoptavky(sql, p, { now = new Date(), log = null, spust = rozeslatNaPozadi } = {}) {
  try {
    if (!p?.nova || !p.rozeslat || !jeCasRozesilat(now)) return false;
    setImmediate(() => {
      Promise.resolve()
        .then(() => spust(sql, p.id, { now, log }))
        .catch((err) => log?.error?.({ err, poptavka: p.id }, 'Rozeslání poptávky pletařkám selhalo'));
    });
    return true;
  } catch (err) {
    log?.error?.({ err, poptavka: p?.id }, 'Rozeslání poptávky pletařkám se nenaplánovalo');
    return false;
  }
}

/**
 * Poptávky, které čekají na automatiku: rozeslat a ještě nerozeslané,
 * přijaté za posledních STARI_DNI dní (vůči now a ne později), ne hotové ani
 * zrušené, bez vybrané pletařky, u e-shopu se zapnutými výrobními kroky
 * i přepínačem. `shopId` zúží výběr (testy ve sdílené databázi).
 * Vrací [{ id, cislo }] od nejstarší.
 */
export async function najdiKRozeslani(sql, { now = new Date(), shopId = null } = {}) {
  const od = new Date(now.getTime() - STARI_DNI * 86_400_000);
  return sql`
    SELECT q.id, q.cislo
      FROM poptavky_rozeslani r
      JOIN poptavky q      ON q.id = r.poptavka_id
      JOIN shop_poptavky sp ON sp.shop_id = q.shop_id
     WHERE r.rozeslat AND r.rozeslano_at IS NULL
       AND sp.vyrobni_kroky AND sp.pletarky_automaticky
       AND q.prijato_at >= ${od} AND q.prijato_at <= ${now}
       AND q.stav <> ALL(${UZAVRENE})
       AND NOT EXISTS (SELECT 1 FROM poptavky_pletarky o WHERE o.poptavka_id = q.id AND o.stav = 'vybrana')
       ${shopId ? sql`AND q.shop_id = ${shopId}` : sql``}
     ORDER BY q.prijato_at, q.id
  `;
}

let bezi = false;

/** Jeden tik plánovače. Závislosti jdou podstrčit kvůli testům; v provozu se volá jen s `log`. */
export async function tikRozeslani(log, {
  sql = getDb(), now = new Date(), posli = sendEmailPletarce, push = pushObsluze, znacka = znackaProPletarky,
  nacti = loadSharp, shopId = null, odstupMs = ODSTUP_MS, cekej = pockej,
} = {}) {
  if (bezi) return { preskoceno: 'bezi' };
  if (!jeCasRozesilat(now)) return { preskoceno: 'mimo-cas' };
  bezi = true;
  try {
    const cekajici = await najdiKRozeslani(sql, { now, shopId });
    const vysledky = [];
    for (const p of cekajici) {
      const v = await rozeslatNaPozadi(sql, p.id, { now, posli, push, znacka, nacti, log, odstupMs, cekej });
      vysledky.push({ id: p.id, vysledek: v.vysledek, odeslano: v.odeslano ?? 0, chyby: v.chyby ?? 0 });
    }
    return { kandidatu: cekajici.length, vysledky };
  } finally {
    bezi = false;
  }
}

let beziZakazky = false;

/**
 * Jeden tik nad zakázkami vybraných pletařek (zpracujZakazky()
 * v src/pletarky-postup.js): co přinese jen čas (další pokus o zprávu, prošlá
 * nabídka, uběhlý termín) a co po změně nedoběhlo. Běží v každou hodinu, okno
 * pro připomínky si hlídá sám. `volby` pro testy. Import až tady: ten modul
 * bere zámek poptávky a push odsud.
 */
export async function tikZakazek(log, { sql = getDb(), ...volby } = {}) {
  if (beziZakazky) return;
  beziZakazky = true;
  try {
    const { zpracujZakazky } = await import('./pletarky-postup.js');
    await zpracujZakazky(sql, { ...volby, log });
  } finally {
    beziZakazky = false;
  }
}

export function startRozeslaniScheduler(log) {
  const tik = async () => {
    await tikRozeslani(log).catch((err) => log?.error?.({ err }, 'rozeslání pletařkám tick error'));
    await tikZakazek(log).catch((err) => log?.error?.({ err }, 'zakázky pletařek tick error'));
    // Import až tady: odměny berou zámek poptávky odsud.
    await import('./pletarky-odmeny.js').then(({ tikOdmen }) => tikOdmen(log)).catch((err) => log?.error?.({ err }, 'odměny pletařkám tick error'));
  };
  setTimeout(tik, 120_000);
  setInterval(tik, TIK_MS);
}

// ── Data pro kartu poptávky (část C) ───────────────────────────

/** Řádek poptavky_rozeslani: { rozeslat, predloha_pletarkam, rozeslano_at, created_at }, nebo null. */
export async function rozeslaniPoptavky(sql, poptavkaId) {
  const [r] = await sql`
    SELECT rozeslat, predloha_pletarkam, rozeslano_at, created_at
      FROM poptavky_rozeslani WHERE poptavka_id = ${String(poptavkaId)}
  `;
  return r ?? null;
}

/**
 * Oslovení poptávky pro kartu, v pořadí odeslání. `jmeno` je z účtu e-shopu
 * nebo kontaktu (jako jinde v CRM), u záznamu po odvolání null.
 * `pletarka_stav` je stav profilu: pletařce, která už nespolupracuje, karta
 * nenabídne odpověď, výběr ani Poslat znovu. Cenu a termín, které platí po
 * závazném potvrzení, vezme z řádku platnaDohoda(), platnost nabídky platiDo()
 * (src/pletarky-dohoda.js).
 */
export async function osloveniPoptavky(sql, poptavkaId) {
  return sql`
    SELECT o.id, o.pletarka_id, o.stav, o.cena_prace, o.termin, o.zprava, o.predloha_odeslana,
           o.odeslano_at, o.odpoved_at, o.rozhodnuto_at, o.zapsal, o.chyba, o.created_at,
           o.podminky_verze, o.plati_do, o.zivnost, o.potvrzeni, o.potvrzeno_at, o.zmeny, o.prize_prijata_dne,
           o.duvod_zruseni, o.prize_zpet_at,
           p.profil_smazan_at, p.stav AS pletarka_stav, p.ico,
           CASE WHEN p.profil_smazan_at IS NULL THEN
             NULLIF(TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')), '')
           END AS jmeno
      FROM poptavky_pletarky o
      JOIN pletarky p                ON p.id = o.pletarka_id
      LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      LEFT JOIN crm_contacts c       ON c.id = p.contact_id
     WHERE o.poptavka_id = ${String(poptavkaId)}
     ORDER BY o.id
  `;
}
