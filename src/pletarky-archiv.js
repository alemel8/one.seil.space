// Archiv smluv s pletařkami: co zůstane, když zmizí její profil nebo poptávka –
// jádro bez Fastify.
//
// ## Co se ukládá
//
// Jeden řádek pletarky_archiv na skutečnost: `smlouva` za zakázku se závazným
// potvrzením, `nabidka` a `odmitnuti` za ostatní odpovědi, `souhlas` za každý
// souhlas s Podmínkami spolupráce. Jen u pletařky, která podmínky odsouhlasila:
// ty říkají, co a jak dlouho držíme. Ostatním zásady slíbily, že s profilem zmizí
// všechno. Souhlas dokládá, čím se její smlouvy a nabídky řídí, bez nich se proto
// neukládá ani on.
//
// Řádek nese jméno, e-mail a IČO pletařky a údaje podle druhu. Nikdy text její
// zprávy, fotku ani údaj zákazníka: snímek smlouvy je to, co jí odešlo v závazném
// potvrzení, a tam kontakty na zákazníka nejsou.
//
// ## Kdy
//
//   • smazání profilu, celé i se zachovaným záznamem (smazatPletarku()
//     v src/pletarky.js): archivujProfil(). Záznam po smazaném profilu už údaje
//     nemá, proto se podruhé nic neukládá;
//   • smazání poptávky (src/routes/poptavky.js): archivujPoptavku(). Poptávka se
//     smlouvou smazat nejde, dokud smlouvu držíme (smlouvaPoptavkyDo()).
//
// Obojí v transakci mazání, dřív než se cokoli smaže, a s oslovením pod zámkem.
// Tabulka nemá cizí klíče, takže zápis do ní nic dalšího nezamyká.
//
// U záznamu vyřazené zůstane oslovení na kartě poptávky a obsluha u něj dál zapíše
// den předání a převzetí nebo přízi zpátky. Smlouvu v archivu po tom přepíše
// doplnSmlouvu(), jinak by do konce lhůty tvrdila něco jiného než poptávka.
//
// ## Jak dlouho
//
// Bod 14.2 podmínek: smlouvy 10 let od konce roku, ve kterém zakázka skončila,
// nabídky a odmítnutí 5 let od konce roku, ve kterém přišly. Souhlas tak dlouho
// jako to, co dokládá. Co má lhůtu za sebou, se už neuloží. Z archivu maže jen
// obsluha po lhůtě (smazatZArchivu()), samo z něj nezmizí nic.
//
// Do logu jen id a druh.

import { ceskeDatum, jenDatum, prazskeDatum } from './prazsky-cas.js';
import { escapujLike } from './hledani.js';
import { isAllowed } from './access.js';
import { vRozsahu } from './rozsah-eshopu.js';
import { PRAVO_POPTAVKY, rozsahPoptavek } from './poptavky.js';
import { adresaStranky } from './pletarky-zadani.js';
import { kc, platnaDohoda } from './pletarky-dohoda.js';
import { balikNeseKus, cekaSeNaPrizi, kdyPrevzal, nactiZakazky } from './pletarky-postup.js';
import { DUVODY_VYMENY } from './pletarky-vraceni.js';
import { VETY_ZIVNOSTI } from './pletarky-zivnost.js';

/** Kolik let od konce roku se co drží. */
const DRZI_SE_LET = Object.freeze({ smlouva: 10, nabidka: 5, odmitnuti: 5 });

/** Druhy řádků a jejich názvy na obrazovce. */
export const DRUHY_ARCHIVU = Object.freeze({
  smlouva: 'Smlouva', nabidka: 'Nabídka', odmitnuti: 'Odmítnutí', souhlas: 'Souhlas s podmínkami',
});

// ── Co se uloží ────────────────────────────────────────────────

const druhRadku = (z) => (z.potvrzeno_at ? 'smlouva' : z.cena_prace === null ? 'odmitnuti' : 'nabidka');

/** Kdy zakázka pletařce skončila zrušením nebo výměnou, jinak null. */
const kdyZrusena = (z) => (z.stav === 'zrusena' ? z.rozhodnuto_at : null);

/**
 * Kdy její kus převzal zákazník. U zrušené jen podle zápisu u ní: balíkem
 * objednávky mohl jet kus té, která ji vystřídala. U hotové i podle balíku, který
 * dopravce ohlásil až po ní, k zakázce se to už nezapisuje (zapsatStavZasilky()).
 */
const kdyPrevzalJeji = (z) => (z.stav === 'zrusena' ? z.doruceno_at : kdyPrevzal(z) ?? (balikNeseKus(z) ? z.prevzato_at : null));

/** Do kterého dne se smlouva nebo odpověď drží (YYYY-MM-DD). Bere řádek nactiZakazky(). */
function uchovatDo(z) {
  const druh = druhRadku(z);
  const okamziky = druh === 'smlouva' ? [z.potvrzeno_at, z.upleteno_at, z.predano_at, kdyPrevzalJeji(z), kdyZrusena(z)] : [z.odpoved_at];
  const roky = okamziky.filter(Boolean).map((kdy) => Number(prazskeDatum(kdy).slice(0, 4)));
  return `${Math.max(...roky) + DRZI_SE_LET[druh]}-12-31`;
}

/** Smlouva: snímek z potvrzení, co platilo naposled a jak zakázka skončila, i když ji potom dostala jiná. */
function dataSmlouvy(z, { vybrana, zivnost }) {
  const { cena, termin } = platnaDohoda(z);
  return {
    potvrzeni: z.potvrzeni, zmeny: z.zmeny, dohoda: { cena, termin }, vybrana, zivnost, objednavka: z.order_number ?? '',
    prizePrijata: z.prize_prijata_dne, upleteno: z.upleteno_at, predano: z.predano_at, prevzato: kdyPrevzalJeji(z),
    zruseno: kdyZrusena(z), duvod: z.duvod_zruseni, prizeZpet: z.prize_zpet_at, cekaSeNaPrizi: cekaSeNaPrizi(z),
  };
}

const DATA_ODPOVEDI = {
  nabidka: (z) => ({ cena: z.cena_prace, termin: z.termin }),
  odmitnuti: () => ({}),
};

/**
 * Podmínka nad aliasy o (poptavky_pletarky) a p (pletarky): co se z oslovení
 * ukládá. Odpověď nebo smlouva pletařky, která podmínky odsouhlasila (smlouva
 * bez souhlasu nevznikne) a profil ještě má.
 */
const ukladaSe = (sql) => sql`
  (o.odpoved_at IS NOT NULL OR o.potvrzeno_at IS NOT NULL) AND p.profil_smazan_at IS NULL
  AND (EXISTS (SELECT 1 FROM pletarky_podminky s WHERE s.pletarka_id = p.id)
       OR EXISTS (SELECT 1 FROM poptavky_pletarky x WHERE x.pletarka_id = p.id AND x.potvrzeno_at IS NOT NULL))
`;

/**
 * Uloží smlouvy, nabídky a odmítnutí z vybraných oslovení. `kde` = podmínka nad
 * aliasem o (poptavky_pletarky). Vrací, kolik řádků přibylo.
 */
async function ulozOdpovedi(tx, kde, dnes) {
  const osloveni = await tx`
    SELECT o.id, o.zivnost, p.id AS pletarka_id, p.shop_id, p.contact_id, p.ico, COALESCE(c.email, '') AS email,
           TRIM(COALESCE(cs.first_name, c.first_name, '') || ' ' || COALESCE(cs.last_name, c.last_name, '')) AS jmeno,
           (SELECT MAX(u.created_at) FROM poptavky_udalosti u
             WHERE u.poptavka_id = o.poptavka_id AND u.druh = 'pletarky' AND u.detail->>'akce' = 'vyber'
               AND u.detail->'pletarka_ids' @> to_jsonb(o.pletarka_id)) AS vybrana
      FROM poptavky_pletarky o
      JOIN pletarky p                ON p.id = o.pletarka_id
      LEFT JOIN crm_contact_shops cs ON cs.contact_id = p.contact_id AND cs.shop_id = p.shop_id
      LEFT JOIN crm_contacts c       ON c.id = p.contact_id
     WHERE ${kde} AND ${ukladaSe(tx)}
  `;
  if (!osloveni.length) return 0;
  const podleId = new Map(osloveni.map((o) => [Number(o.id), o]));
  const zakazky = await nactiZakazky(tx, { osloveniIds: [...podleId.keys()], iVypnute: true });
  const radky = zakazky.filter((z) => uchovatDo(z) >= dnes).map((z) => {
    const { zivnost, vybrana, ...o } = podleId.get(z.osloveni_id);
    const druh = druhRadku(z);
    return {
      druh, shop_id: o.shop_id, pletarka_id: o.pletarka_id, contact_id: o.contact_id, jmeno: o.jmeno, email: o.email, ico: o.ico,
      poptavka_cislo: z.cislo, kdy: z.potvrzeno_at ?? z.odpoved_at,
      data: tx.json(druh === 'smlouva' ? dataSmlouvy(z, { vybrana, zivnost }) : DATA_ODPOVEDI[druh](z)),
      uchovat_do: uchovatDo(z),
    };
  });
  if (radky.length) await tx`INSERT INTO pletarky_archiv ${tx(radky)}`;
  return radky.length;
}

/**
 * Uloží souhlasy pletařky, když v archivu dokládají smlouvu, nabídku nebo
 * odmítnutí, i uložené dřív, při smazání poptávky. Jméno, e-mail a IČO jsou
 * z chvíle souhlasu. Vrací, kolik řádků přibylo.
 */
async function ulozSouhlasy(tx, pletarkaId, dnes) {
  const ulozene = await tx`
    INSERT INTO pletarky_archiv (druh, shop_id, pletarka_id, contact_id, jmeno, email, ico, kdy, data, uchovat_do)
    SELECT 'souhlas', p.shop_id, p.id, p.contact_id, s.jmeno, s.email, s.ico, s.potvrzeno_at,
           jsonb_build_object('verze', s.verze, 'vlastnictvi', s.vlastnictvi, 'prohlaseni', s.prohlaseni, 'zdroj', s.zdroj, 'zapsal', s.zapsal),
           d.uchovat_do
      FROM pletarky_podminky s
      JOIN pletarky p ON p.id = s.pletarka_id AND p.profil_smazan_at IS NULL
      JOIN (SELECT MAX(uchovat_do) AS uchovat_do FROM pletarky_archiv WHERE pletarka_id = ${pletarkaId} AND druh <> 'souhlas') d
        ON d.uchovat_do >= ${dnes}::date
     WHERE s.pletarka_id = ${pletarkaId}
     ORDER BY s.id
    RETURNING id
  `;
  return ulozene.length;
}

/**
 * Před smazáním profilu: co z něj zůstane doložené. Volat v transakci mazání, když
 * jsou profil a jeho oslovení zamčené a ještě se nic nesmazalo. Vrací, jestli se
 * něco uložilo.
 */
export async function archivujProfil(tx, pletarkaId, { now = new Date() } = {}) {
  const dnes = prazskeDatum(now);
  const odpovedi = await ulozOdpovedi(tx, tx`o.pletarka_id = ${pletarkaId}`, dnes);
  const souhlasy = await ulozSouhlasy(tx, pletarkaId, dnes);
  return odpovedi + souhlasy > 0;
}

/**
 * Obsluha u zakázky po smazaném profilu změnila den předání nebo převzetí, nebo
 * zapsala přízi zpátky: totéž bude ve smlouvě a podle toho i do kdy držíme ji
 * a souhlasy, které ji dokládají. Volat v transakci zápisu, hned po něm.
 */
export async function doplnSmlouvu(tx, osloveniId) {
  const [z] = await nactiZakazky(tx, { osloveniIds: [osloveniId], iVypnute: true });
  if (!z.potvrzeno_at) return;
  // Že se čeká na přízi, se z oslovení už poznat nemusí: štítek a zprávy zmizely s profilem.
  const zmena = { predano: z.predano_at, prevzato: kdyPrevzalJeji(z), ...(z.prize_zpet_at && { prizeZpet: z.prize_zpet_at, cekaSeNaPrizi: false }) };
  await tx`
    UPDATE pletarky_archiv SET data = data || ${tx.json(zmena)}, uchovat_do = ${uchovatDo(z)}
     WHERE druh = 'smlouva' AND shop_id = ${z.shop_id} AND pletarka_id = ${z.pletarka_id} AND poptavka_cislo = ${z.cislo}
  `;
  await tx`
    UPDATE pletarky_archiv s SET uchovat_do = d.uchovat_do
      FROM (SELECT MAX(uchovat_do) AS uchovat_do FROM pletarky_archiv WHERE pletarka_id = ${z.pletarka_id} AND druh <> 'souhlas') d
     WHERE s.pletarka_id = ${z.pletarka_id} AND s.druh = 'souhlas' AND d.uchovat_do IS NOT NULL
  `;
}

/** Zůstane po smazání profilu něco v archivu? Pro otázku, jestli ho opravdu smazat. */
export async function zustaneVArchivu(sql, pletarkaId) {
  const [{ zustane }] = await sql`
    SELECT EXISTS (SELECT 1 FROM poptavky_pletarky o JOIN pletarky p ON p.id = o.pletarka_id WHERE p.id = ${pletarkaId} AND ${ukladaSe(sql)})
        OR EXISTS (SELECT 1 FROM pletarky_archiv WHERE pletarka_id = ${pletarkaId}) AS zustane
  `;
  return zustane;
}

/**
 * Před smazáním poptávky: odpovědi pletařek na ni. Souhlasy zůstávají
 * u profilů. Volat v transakci mazání pod zámkem poptávky a jejích oslovení.
 */
export async function archivujPoptavku(tx, poptavkaId, { now = new Date() } = {}) {
  await ulozOdpovedi(tx, tx`o.poptavka_id = ${String(poptavkaId)}`, prazskeDatum(now));
}

/**
 * Do kterého dne držíme smlouvu, která patří k poptávce ({ id, shop_id, cislo }),
 * jako YYYY-MM-DD. Hledá ji u oslovení i v archivu: tam je, když pletařka zrušila
 * registraci. Null, když žádná není nebo už má lhůtu za sebou.
 */
export async function smlouvaPoptavkyDo(sql, { id, shop_id: shopId, cislo }, { now = new Date() } = {}) {
  const potvrzene = await sql`SELECT id FROM poptavky_pletarky WHERE poptavka_id = ${id} AND potvrzeno_at IS NOT NULL`;
  const smlouvy = potvrzene.length ? await nactiZakazky(sql, { osloveniIds: potvrzene.map((o) => o.id), iVypnute: true }) : [];
  const [archiv] = await sql`
    SELECT MAX(uchovat_do) AS uchovat_do FROM pletarky_archiv WHERE druh = 'smlouva' AND shop_id = ${shopId} AND poptavka_cislo = ${cislo}
  `;
  const posledni = [...smlouvy.map(uchovatDo), jenDatum(archiv.uchovat_do)].filter(Boolean).sort().at(-1);
  return posledni >= prazskeDatum(now) ? posledni : null;
}

// ── Obrazovka CRM → Pletařky → Archiv smluv ────────────────────

const den = (kdy) => ceskeDatum(prazskeDatum(kdy));

const cenaATermin = ({ cena, termin }, bezDph) => `${kc(cena)}${bezDph ? ' bez DPH' : ''}, předat dopravci do ${ceskeDatum(termin)}`;

const zneni = (verze) => (verze ? `ve znění od ${ceskeDatum(verze)}` : '');

/** Údaje řádku k rozbalení podle druhu: [název, text, odkaz?]. Co je prázdné, se neukáže. */
const UDAJE = {
  smlouva({ data: d }) {
    const p = d.potvrzeni ?? {};
    const { coUplest, velikost, poznamka } = p.zadani ?? {};
    const bezDph = p.pletarkaPlatceDph;
    return [
      ['Cena a termín', cenaATermin(d.dohoda, bezDph)],
      // I bez změny od obsluhy: termín posune pozdní příze (platnaDohoda()).
      ['V závazném potvrzení', (d.zmeny.length > 0 || p.termin !== d.dohoda.termin) && cenaATermin(p, bezDph)],
      ['Změny po potvrzení', d.zmeny.map((z) => `${den(z.kdy)}: ${cenaATermin(z, bezDph)}`).join('\n')],
      ['Podmínky spolupráce', zneni(p.verze), adresaStranky(p.podminkyOdkaz)],
      ['Zadání', [coUplest, velikost && `Velikost: ${velikost}`, poznamka].filter(Boolean).join('\n')],
      ['Dotazy a odpovědi', (p.doplneni ?? []).map(({ dotaz, odpoved }) => `${dotaz}\n${odpoved}`).join('\n\n')],
      ['Předloh od zákazníka', p.predlohy?.pocet ? String(p.predlohy.pocet) : ''],
      ['Příze', p.prize],
      ['Příze dorazí do', ceskeDatum(p.prizeDo)],
      ['Objednávka', d.objednavka],
      ['Výběr pletařky', den(d.vybrana)],
      ['Živnost při výběru', VETY_ZIVNOSTI[d.zivnost?.stav]],
      ['Příze dorazila', ceskeDatum(d.prizePrijata)],
      ['Upleteno', den(d.upleteno)],
      ['Předáno dopravci', den(d.predano)],
      ['Převzato zákazníkem', den(d.prevzato)],
      ['Zrušeno', [den(d.zruseno), DUVODY_VYMENY[d.duvod]].filter(Boolean).join(', ')],
      ['Příze zpátky', d.cekaSeNaPrizi ? 'Při smazání profilu byla ještě u pletařky.' : den(d.prizeZpet)],
    ];
  },
  nabidka: ({ data: d }) => [['Cena a termín', cenaATermin(d)]],
  odmitnuti: () => [],
  souhlas: ({ data: d, podminky_odkaz: odkaz, zapsal }) => [
    ['Podmínky spolupráce', zneni(d.verze), adresaStranky(odkaz) && `${adresaStranky(odkaz)}/${d.verze}`],
    ['Potvrzeno', [
      d.vlastnictvi && 'Příze, rozpracovaný i hotový kus patří po celou dobu společnosti SEIL s.r.o. (bod 4.2).',
      d.prohlaseni && 'Prohlášení o práci bez IČO (bod 13.2).',
    ].filter(Boolean).join('\n')],
    ['Odkud', d.zdroj === 'ucet' ? 'Z účtu pletařky' : `Z e-mailu, zapsala obsluha${zapsal ? ` (${zapsal})` : ''}`],
  ],
};

/**
 * Podmínka seznamu: e-shopy v rozsahu uživatele a hledané jméno (u řádku bez jména
 * e-mail, který místo něj stránka ukazuje). Smlouvu a odpověď vidí jen ten, kdo smí
 * vidět jejich poptávku (rozsahPoptavek()): je v nich zadání a cena práce. Smazanou
 * poptávku už nikdo nevyřizuje, vidí ji ten, komu patří její systém.
 */
const vyberArchivu = (sql, { user, hledani = '' }) => sql`
  ${vRozsahu(sql, user, sql`a.shop_id`)}
  AND (a.druh = 'souhlas' OR ${isAllowed(user, PRAVO_POPTAVKY) ? sql`EXISTS (
    SELECT 1 FROM (SELECT a.shop_id, (SELECT q.vyrizuje FROM poptavky q WHERE q.shop_id = a.shop_id AND q.cislo = a.poptavka_cislo) AS vyrizuje) p
     WHERE ${rozsahPoptavek(sql, user)})` : sql`FALSE`})
  ${hledani ? sql`AND COALESCE(NULLIF(a.jmeno, ''), a.email) ILIKE ${`%${escapujLike(hledani)}%`}` : sql``}
`;

/** Kolik řádků má seznam archivu. `filtr` = { user, hledani }. */
export async function pocetArchivu(sql, filtr) {
  const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM pletarky_archiv a WHERE ${vyberArchivu(sql, filtr)}`;
  return n;
}

/**
 * Řádky archivu od naposled uložených: { public_id, druh, jmeno, cislo (poptávky,
 * nebo ''), kdy (Date), uchovatDo (YYYY-MM-DD), lzeSmazat, udaje: [{ nazev, text,
 * odkaz }] }. Co se uložilo najednou, je pohromadě.
 */
export async function seznamArchivu(sql, filtr, { limit, offset, now = new Date() }) {
  const dnes = prazskeDatum(now);
  const radky = await sql`
    SELECT a.public_id, a.druh, a.jmeno, a.email, a.ico, a.poptavka_cislo, a.kdy, a.uchovat_do, a.data, e.podminky_odkaz,
           TRIM(u.first_name || ' ' || u.last_name) AS zapsal
      FROM pletarky_archiv a
      LEFT JOIN shop_poptavky e ON e.shop_id = a.shop_id
      LEFT JOIN users u         ON u.id = (a.data->>'zapsal')::int
     WHERE ${vyberArchivu(sql, filtr)}
     ORDER BY a.created_at DESC, a.kdy DESC, a.id DESC
     LIMIT ${limit} OFFSET ${offset}
  `;
  return radky.map((r) => {
    const uchovat = jenDatum(r.uchovat_do);
    return {
      public_id: r.public_id, druh: r.druh, jmeno: r.jmeno || r.email, cislo: r.poptavka_cislo, kdy: r.kdy,
      uchovatDo: uchovat, lzeSmazat: uchovat < dnes,
      udaje: [['E-mail', r.email], ['IČO', r.ico], ...UDAJE[r.druh](r)]
        .filter(([, text]) => text).map(([nazev, text, odkaz = '']) => ({ nazev, text, odkaz })),
    };
  });
}

/**
 * Smaže řádek archivu, až když má lhůtu za sebou (`uchovat_do` je poslední den,
 * kdy to nejde). Vrací { ok: true, id, druh }, { chyba: 'lhuta' }, nebo null
 * (není).
 */
export async function smazatZArchivu(sql, publicId, { now = new Date() } = {}) {
  const [smazany] = await sql`
    DELETE FROM pletarky_archiv WHERE public_id = ${publicId} AND uchovat_do < ${prazskeDatum(now)}::date RETURNING id, druh
  `;
  if (smazany) return { ok: true, id: Number(smazany.id), druh: smazany.druh };
  const [je] = await sql`SELECT 1 FROM pletarky_archiv WHERE public_id = ${publicId}`;
  return je ? { chyba: 'lhuta' } : null;
}
