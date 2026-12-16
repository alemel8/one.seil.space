// ============================================================
// Kontrola dodávky k přijaté faktuře: „Dorazilo“ (etapa R2)
// ============================================================
//
// Rozhodnutí majitele 14. 12. 2026 (.claude/plany/sklad-dilny-z-vydanych-
// objednavek.md): fyzicky se naskladňuje až při navázání přijaté faktury na
// vydanou objednávku zboží (VO), kde se zkontroluje, že všechno dorazilo.
// Ve stejném kroku se vydají kusy navázaným přijatým objednávkám a ve skladu
// zůstane jen zbytek balení. Naskladňuje se po každé faktuře zvlášť (VO
// fakturovaná po částech, víc VO jednou fakturou). Platí i pro Toneráček
// (VO z expedice → faktura TOP): co se nakoupí, to se prodá, stav zůstane 0.
//
// **Jedna transakce** (S.transakceSkladu) na celou fakturu:
//  1. VO faktury zamčené FOR UPDATE (podle id), VO bez uloženého rozpadu ho
//     dostane z návrhu (src/rozpad-nakupu.js);
//  2. poradní zámky objednávek z rozpadu (podle id), pak karty: stejné
//     pořadí jako výdejka k faktuře a vratka (objednávka → karty);
//  3. za každou VO příjemka PR (`nakupni_doklad_id` = VO, `faktura_id`,
//     klíč `dodavka:<VO>:<faktura>`): stejná VO s toutéž fakturou se podruhé
//     nenaskladní;
//  4. dorazivší kusy řádku jdou objednávkám od nejstarší (nejvýš kolik jim
//     rozpad dává a kolik jim ještě nikdo nevydal), zbytek do skladu. Výdej je
//     pohyb `vydej` s `order_id` pod příjemkou. Objednávka se sledováním
//     (Souběh, Ostrý) výdej nedostane, kryje ji příjem rezervací;
//  5. VO, ke které dorazilo všechno, nebo kterou majitel uzavře („zbytek
//     nedorazí“), přejde na Dodanou. Uzavřením se rozpad zkrátí na to, co
//     objednávky dostaly: chybějící kusy jdou tak nejdřív na vrub zbytku do
//     skladu, pak nejmladší objednávce (rozhodnutí 4). Vznikne problém
//     `dodavka-chybi` a objednávka s chybějícími kusy půjde objednat znovu.

import * as S from './sklad.js';
import { kartyKodu, navrhRozpadu, radkyPodleKodu, ulozRozpad, STAVY_BEZ_ROZPADU } from './rozpad-nakupu.js';
import { STAVY_BEZ_PRODEJE } from './sortiment-sklad.js';
import { zapisUdalostNakupu, cisloPrijateFaktury, popisStavuNakupu } from './nakupni-doklady.js';

const MAX_KUSU = 100_000;
const zivy = (status) => Boolean(status) && !STAVY_BEZ_PRODEJE.includes(status);
export const klicDodavky = (voId, fakturaId) => `dodavka:${voId}:${fakturaId}`;

/** Chyby potvrzení řečí obsluhy (route je vypíše). */
export const CHYBY_DODAVKY = Object.freeze({
  faktura: 'Přijatou fakturu nenacházíme.',
  bezObjednavek: 'Faktura nemá žádnou vydanou objednávku zboží e-shopu. Přiřaďte ji na detailu faktury, nebo naskladněte ručně příjemkou.',
  pocet: 'Počet kusů musí být celé číslo od 0 do počtu, který ještě zbývá dodat.',
  nic: 'Nic k naskladnění: zadejte aspoň jeden dorazivší kus, nebo objednávku uzavřete.',
  karta: 'Některý řádek nemá skladovou kartu. Založte ji (Sklad → Nová karta) s kódem dodavatele z řádku, nebo řádek naskladněte ručně.',
  vedlejsi: 'Vedlejší náklady musí být nezáporná částka a aspoň jeden řádek musí mít cenu.',
  soubeh: 'Dodávku mezitím potvrdil někdo jiný. Načtěte stránku znovu.',
});

export class ChybaDodavky extends Error {
  constructor(kod, detail = {}) {
    super(`dodavka: ${kod}`);
    this.kod = kod;
    this.detail = detail;
  }
}

// ── Podklady pro formulář ──────────────────────────────────────

/**
 * Řádky VO pro dodávku: karty řádku (známé podle kódu, jinak z rozpadu
 * s násobkem 1), přijato a zbývá v jednotkách řádku, cena za jednotku bez
 * DPH v Kč (jen u VO bez DPH v CZK), rozpad řádku.
 */
async function radkyVo(db, vo, rozpad, pohyby) {
  const { radky, bezKodu } = await radkyPodleKodu(db, vo.id);
  const ceny = new Map((await db`
    SELECT upper(btrim(kod)) AS kod, MIN(cena_za_jednotku) AS cena, MAX(cena_za_jednotku) AS max
      FROM nakupni_doklady_polozky WHERE doklad_id = ${vo.id} AND btrim(kod) <> '' GROUP BY 1`)
    .map((r) => [r.kod, r.cena !== null && Number(r.cena) === Number(r.max) ? Number(r.cena) : null]));
  const sCenou = !vo.ceny_s_dph && (vo.mena || 'CZK') === 'CZK';
  const vystup = [];
  for (const r of radky) {
    const moje = rozpad.filter((z) => z.kod === r.kod);
    let karty = await kartyKodu(db, vo.shop_id, r.kod);
    const znamaKarta = karty.length > 0;
    if (!znamaKarta) karty = [...new Set(moje.map((z) => z.kartaId))].map((kartaId) => ({ kartaId, nasobek: 1 }));
    const prijatoKusu = karty.reduce((s, k) => s + (pohyby.prijato.get(k.kartaId) ?? 0), 0);
    // Kusů karet na jednotku řádku: známá karta podle násobků (multipack), karta z rozpadu 1.
    const nasobku = znamaKarta ? karty.reduce((s, k) => s + k.nasobek, 0) || 1 : 1;
    // Přijato v jednotkách řádku: u známé karty podle prvního násobku, jinak součet karet.
    const prijato = znamaKarta ? Math.floor((pohyby.prijato.get(karty[0].kartaId) ?? 0) / karty[0].nasobek) : prijatoKusu;
    const cenaRadku = sCenou ? ceny.get(r.kod) ?? null : null;
    vystup.push({
      ...r, karty, znamaKarta, rozpad: moje, prijato, kusuNaJednotku: nasobku,
      zbyva: r.kusu ? Math.max(0, r.kusu - prijato) : 0,
      cenaZaKus: cenaRadku === null ? null : Math.round((cenaRadku / nasobku) * 10_000) / 10_000,
    });
  }
  return { radky: vystup, bezKodu };
}

/** Přijaté a vydané kusy z příjemek VO: { prijato: Map karta → n, vydano: Map `${karta}|${order}` → n, prijemky }. */
async function pohybyVo(db, voId) {
  const radky = await db`
    SELECT d.id AS doklad_id, d.cislo, d.faktura_id, p.sklad_polozka_id AS karta, p.druh, p.order_id, SUM(p.mnozstvi)::int AS n
      FROM sklad_doklady d LEFT JOIN sklad_pohyby p ON p.doklad_id = d.id AND p.druh IN ('prijem', 'vydej')
     WHERE d.druh = 'prijem' AND d.nakupni_doklad_id = ${voId}
     GROUP BY 1, 2, 3, 4, 5, 6`;
  const prijato = new Map();
  const vydano = new Map();
  const prijemky = new Map();
  for (const r of radky) {
    prijemky.set(r.doklad_id, { id: r.doklad_id, cislo: r.cislo, fakturaId: r.faktura_id });
    if (r.druh === 'prijem') prijato.set(r.karta, (prijato.get(r.karta) ?? 0) + r.n);
    else if (r.druh === 'vydej' && r.order_id) vydano.set(`${r.karta}|${r.order_id}`, (vydano.get(`${r.karta}|${r.order_id}`) ?? 0) - r.n);
  }
  return { prijato, vydano, prijemky: [...prijemky.values()] };
}

/** Rozpad VO: uložený, jinak návrh. [{ kod, kartaId, orderId, pocet }]. */
async function rozpadVo(db, vo) {
  if (!vo.rozpad_at) return (await navrhRozpadu(db, vo)).radky;
  return (await db`
    SELECT kod, sklad_polozka_id AS karta_id, order_id, pocet FROM nakupni_doklady_rozpad WHERE doklad_id = ${vo.id}`)
    .map((r) => ({ kod: r.kod, kartaId: r.karta_id, orderId: r.order_id, pocet: r.pocet }));
}

/**
 * Podklady formuláře Dorazilo k přijaté faktuře: VO zboží e-shopů přiřazené
 * k faktuře (bez zrušených) s řádky, rozpadem a tím, co už dorazilo.
 * `hotova` = s touto fakturou už potvrzená (příjemka s klíčem dodávky).
 */
export async function podkladyDodavky(db, fakturaId) {
  const [faktura] = await db`
    SELECT id, number, internal_number, supplier_number, supplier, amount, currency
      FROM accounting_invoices WHERE id = ${String(fakturaId)} AND type = 'received'`;
  if (!faktura) return null;
  const vos = await db`
    SELECT d.id, d.cislo, d.stav, d.shop_id, d.mena, d.ceny_s_dph, d.rozpad_at, s.name AS eshop
      FROM nakupni_doklady_faktury v
      JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka'
      LEFT JOIN shops s ON s.id = d.shop_id
     WHERE v.invoice_id = ${faktura.id} AND d.shop_id IS NOT NULL AND d.stav <> ALL(${STAVY_BEZ_ROZPADU}::text[])
     ORDER BY d.datum, d.cislo`;
  const objednavky = [];
  for (const vo of vos) {
    const rozpad = await rozpadVo(db, vo);
    const pohyby = await pohybyVo(db, vo.id);
    const { radky, bezKodu } = await radkyVo(db, vo, rozpad, pohyby);
    const orderIds = [...new Set(rozpad.map((z) => z.orderId).filter(Boolean))];
    const cisla = new Map((orderIds.length ? await db`SELECT id, order_number, status FROM shop_orders WHERE id = ANY(${orderIds}::text[])` : [])
      .map((o) => [o.id, o]));
    for (const r of radky) {
      r.objednavky = r.rozpad.filter((z) => z.orderId && zivy(cisla.get(z.orderId)?.status))
        .map((z) => ({ cislo: cisla.get(z.orderId)?.order_number, pocet: z.pocet, vydano: pohyby.vydano.get(`${z.kartaId}|${z.orderId}`) ?? 0 }));
    }
    const [hotova] = await db`SELECT id, cislo FROM sklad_doklady WHERE idempotentni_klic = ${klicDodavky(vo.id, faktura.id)}`;
    // Dodaná VO, která už dodávku měla, nic nečeká: předvyplnit 0 (ruční Dodaná ze staré cesty zbývá).
    const uzavrena = vo.stav === 'dodana' && pohyby.prijemky.length > 0;
    for (const r of radky) r.predvyplneno = uzavrena ? 0 : r.zbyva;
    objednavky.push({ ...vo, radky, bezKodu, hotova: hotova ?? null, uzavrena, prijemky: pohyby.prijemky });
  }
  const rucni = await db`
    SELECT id, cislo FROM sklad_doklady WHERE druh = 'prijem' AND faktura_id = ${faktura.id} AND nakupni_doklad_id IS NULL ORDER BY id`;
  return { faktura: { ...faktura, cislo: cisloPrijateFaktury(faktura) }, objednavky, rucniPrijemky: rucni };
}

/**
 * Kusy, které objednávce chyběly, když majitel v Dorazilo uzavřel její
 * vydanou objednávku bez části zboží (problém `dodavka-chybi`, předmět
 * `vo:<id>`, `detail.chybi` [{ orderId, cislo, kod, kusu }], viz
 * potvrdDodavku). Jen otevřené problémy vydaných objednávek, na které je
 * objednávka pořád navázaná; problém se uzavírá jen ručně (Obchod → Sklad →
 * Problémy → Vyřešeno). Vrací [{ kod, kusu, vo }] pro řádek Sklad na detailu
 * objednávky (popisSkladuDetail v src/stav-skladu.js).
 */
export async function chybejiciKObjednavce(db, orderId) {
  const id = String(orderId);
  const radky = await db`
    SELECT p.detail
      FROM obchod_problemy p
     WHERE p.druh = 'dodavka-chybi' AND p.vyresen_at IS NULL
       AND p.predmet IN (SELECT 'vo:' || v.doklad_id FROM nakupni_doklady_objednavky v WHERE v.order_id = ${id})
     ORDER BY p.vznikl_at, p.id`;
  return radky.flatMap((r) => (Array.isArray(r.detail?.chybi) ? r.detail.chybi : [])
    .filter((c) => String(c?.orderId ?? '') === id && Number(c.kusu) > 0)
    .map((c) => ({ kod: String(c.kod ?? ''), kusu: Number(c.kusu), vo: String(r.detail?.vo ?? '') })));
}

// ── Potvrzení ──────────────────────────────────────────────────

/**
 * Rozdělí dorazivší kusy karty mezi řádky rozpadu: objednávky od nejstarší
 * (nejvýš zbývající rozpad a zbývající potřeba objednávky), zbytek do
 * skladu. Čistá funkce. `objednavky`: [{ orderId, zbyva, potreba }] v pořadí.
 * Vrací { vydat: Map orderId → n, doSkladu }.
 */
export function rozdelKusy(kusu, objednavky) {
  const vydat = new Map();
  let zbyva = kusu;
  for (const o of objednavky) {
    if (zbyva <= 0) break;
    const n = Math.min(zbyva, Math.max(0, o.zbyva), Math.max(0, o.potreba));
    if (n > 0) {
      vydat.set(o.orderId, (vydat.get(o.orderId) ?? 0) + n);
      zbyva -= n;
    }
  }
  return { vydat, doSkladu: zbyva };
}

/**
 * Potvrdí dodávku k faktuře. `dodano`: Map voId → Map kod → jednotek řádku,
 * `uzavrit`: Set voId („zbytek nedorazí“), `vedlejsi`: Kč bez DPH za celou
 * fakturu. Vrací { vysledky: [{ voId, cislo, prijemka, prijato, vydano,
 * doSkladu, dodana, chybi: [text], opakovani }] }; chyby jako ChybaDodavky
 * nebo S.ChybaSkladu.
 */
export async function potvrdDodavku(sql, { fakturaId, dodano, uzavrit = new Set(), vedlejsi = 0, uzivatelId = null }) {
  return S.transakceSkladu(sql, async (tx) => {
    const [faktura] = await tx`
      SELECT id, number, internal_number, supplier_number, supplier FROM accounting_invoices
       WHERE id = ${String(fakturaId)} AND type = 'received' FOR SHARE`;
    if (!faktura) throw new ChybaDodavky('faktura');
    const cisloFaktury = cisloPrijateFaktury(faktura);
    const vos = await tx`
      SELECT d.id, d.cislo, d.stav, d.shop_id, d.mena, d.ceny_s_dph, d.rozpad_at
        FROM nakupni_doklady_faktury v
        JOIN nakupni_doklady d ON d.id = v.doklad_id AND d.druh = 'vydana_objednavka'
       WHERE v.invoice_id = ${faktura.id} AND d.shop_id IS NOT NULL AND d.stav <> ALL(${STAVY_BEZ_ROZPADU}::text[])
       ORDER BY d.id FOR UPDATE OF d`;
    if (!vos.length) throw new ChybaDodavky('bezObjednavek');

    // Rozpad (uložený nebo návrh uložit), řádky a co už dorazilo.
    const plan = [];
    for (const vo of vos) {
      const [uz] = await tx`SELECT id, cislo FROM sklad_doklady WHERE idempotentni_klic = ${klicDodavky(vo.id, faktura.id)}`;
      if (uz) { plan.push({ vo, opakovani: uz }); continue; }
      if (!vo.rozpad_at) {
        const navrh = await navrhRozpadu(tx, vo);
        await ulozRozpad(tx, vo.id, navrh.radky, { uzivatelId });
        vo.rozpad_at = new Date();
      }
      const rozpad = await rozpadVo(tx, vo);
      const pohyby = await pohybyVo(tx, vo.id);
      const { radky } = await radkyVo(tx, vo, rozpad, pohyby);
      const chce = dodano.get(vo.id) ?? new Map();
      for (const r of radky) {
        const n = chce.get(r.kod) ?? 0;
        if (!Number.isInteger(n) || n < 0 || n > r.zbyva || n > MAX_KUSU) throw new ChybaDodavky('pocet', { vo: vo.cislo, kod: r.kod });
        if (n > 0 && !r.karty.length) throw new ChybaDodavky('karta', { vo: vo.cislo, kod: r.kod });
        r.dorazilo = n;
      }
      plan.push({ vo, rozpad, pohyby, radky });
    }
    const nove = plan.filter((p) => !p.opakovani);
    if (nove.length && !nove.some((p) => p.radky.some((r) => r.dorazilo > 0)) && !nove.some((p) => uzavrit.has(p.vo.id))) {
      throw new ChybaDodavky('nic');
    }

    // Zámky: objednávky z rozpadu (podle id), pak karty (podle id).
    const orderIds = [...new Set(nove.flatMap((p) => p.rozpad.map((z) => z.orderId)).filter(Boolean))].sort();
    for (const id of orderIds) await S.zamkniObjednavku(tx, id);
    await S.zamkniKarty(tx, nove.flatMap((p) => p.radky.flatMap((r) => r.karty.map((k) => k.kartaId))));
    const objednavky = new Map((orderIds.length ? await tx`
      SELECT o.id, o.order_number, o.status, o.shop_id, o.created_at, (so.order_id IS NOT NULL) AS sledovana
        FROM shop_orders o LEFT JOIN sklad_objednavky so ON so.order_id = o.id
       WHERE o.id = ANY(${orderIds}::text[])` : []).map((o) => [o.id, o]));
    // Kolik objednávce na kartě ještě nikdo nevydal (výdejka, dřívější dodávky, vratky).
    const vydanoCelkem = new Map((orderIds.length ? await tx`
      SELECT order_id, sklad_polozka_id AS karta, (-SUM(mnozstvi))::int AS n
        FROM sklad_pohyby WHERE order_id = ANY(${orderIds}::text[]) AND druh IN ('vydej', 'vratka')
       GROUP BY 1, 2` : []).map((r) => [`${r.karta}|${r.order_id}`, r.n]));
    const potreby = new Map();
    for (const id of orderIds) {
      const o = objednavky.get(id);
      if (o) potreby.set(id, await S.potrebyObjednavky(tx, o.shop_id, id));
    }
    const potreba = (orderId, karta) => (potreby.get(orderId)?.get(karta) ?? 0) - (vydanoCelkem.get(`${karta}|${orderId}`) ?? 0);

    // Vedlejší náklady po VO podle hodnoty dorazivších řádků s cenou.
    const hodnoty = nove.map((p) => p.radky.reduce((s, r) => s + (r.cenaZaKus === null ? 0 : r.dorazilo * r.kusuNaJednotku * r.cenaZaKus), 0));
    const vedlejsiKc = Number(vedlejsi) || 0;
    if (!(vedlejsiKc >= 0 && vedlejsiKc < 10_000_000) || (vedlejsiKc > 0 && !hodnoty.some((h) => h > 0))) throw new ChybaDodavky('vedlejsi');
    const podily = S.rozpocitejNaklady(vedlejsiKc, hodnoty);

    const vysledky = plan.filter((p) => p.opakovani).map((p) => ({ voId: p.vo.id, cislo: p.vo.cislo, prijemka: p.opakovani, opakovani: true }));
    for (const [i, p] of nove.entries()) {
      const { vo, radky, pohyby } = p;
      const prijem = new Map(); // karta → { pocet, cena }
      const vydat = new Map();  // `${karta}|${order}` → { orderId, kartaId, n }
      // Výdej se započte hned, aby další řádek (a další VO téže faktury) viděl, co objednávka už dostala.
      const zapocti = (orderId, kartaId, n) => {
        const k = `${kartaId}|${orderId}`;
        const x = vydat.get(k) ?? { orderId, kartaId, n: 0 };
        x.n += n;
        vydat.set(k, x);
        pohyby.vydano.set(k, (pohyby.vydano.get(k) ?? 0) + n);
        vydanoCelkem.set(k, (vydanoCelkem.get(k) ?? 0) + n);
      };
      for (const r of radky) {
        if (!r.dorazilo) continue;
        // Kusy karet: známá karta podle násobku, jinak (kód TOP pro víc karet) po řádcích rozpadu.
        const kusyKaret = r.znamaKarta
          ? r.karty.map((k) => ({ kartaId: k.kartaId, kusu: r.dorazilo * k.nasobek }))
          : null;
        const radkyObjednavek = (kartaId) => r.rozpad
          .filter((z) => z.orderId && (kartaId === null || z.kartaId === kartaId))
          .map((z) => ({ ...z, o: objednavky.get(z.orderId) }))
          .filter((z) => z.o && zivy(z.o.status) && !z.o.sledovana)
          .sort((a, b) => a.o.created_at - b.o.created_at || String(a.orderId).localeCompare(String(b.orderId)))
          .map((z) => ({
            orderId: z.orderId, kartaId: z.kartaId,
            zbyva: z.pocet - (pohyby.vydano.get(`${z.kartaId}|${z.orderId}`) ?? 0),
            potreba: potreba(z.orderId, z.kartaId),
          }));
        const pridejPrijem = (kartaId, n) => {
          const x = prijem.get(kartaId) ?? { pocet: 0, cena: r.cenaZaKus };
          x.pocet += n;
          if (x.cena !== r.cenaZaKus) x.cena = null;
          prijem.set(kartaId, x);
        };
        if (kusyKaret) {
          for (const { kartaId, kusu } of kusyKaret) {
            const ro = radkyObjednavek(kartaId);
            const { vydat: v } = rozdelKusy(kusu, ro);
            for (const [orderId, n] of v) zapocti(orderId, kartaId, n);
            pridejPrijem(kartaId, kusu);
          }
        } else {
          // Karta jen z rozpadu: kusy jdou po řádcích objednávek, zbytek na jedinou kartu skladu.
          let zbyva = r.dorazilo;
          for (const z of radkyObjednavek(null)) {
            const n = Math.min(zbyva, Math.max(0, z.zbyva), Math.max(0, z.potreba));
            if (n > 0) { zapocti(z.orderId, z.kartaId, n); pridejPrijem(z.kartaId, n); zbyva -= n; }
            if (!zbyva) break;
          }
          if (zbyva > 0) {
            const kartySkladu = [...new Set(r.rozpad.map((z) => z.kartaId))];
            if (kartySkladu.length !== 1) throw new ChybaDodavky('karta', { vo: vo.cislo, kod: r.kod });
            pridejPrijem(kartySkladu[0], zbyva);
          }
        }
      }

      let prijemka = null;
      if (prijem.size) {
        prijemka = await S.prijem(tx, {
          radky: [...prijem].map(([kartaId, x]) => ({ kartaId, pocet: x.pocet, cena: x.cena })),
          vedlejsiNaklady: podily[i] / 100, dodavatel: faktura.supplier ?? '', nakupniDokladId: vo.id, fakturaId: faktura.id,
          poznamka: `Dorazilo k faktuře ${cisloFaktury}, objednávka ${vo.cislo}`, klic: klicDodavky(vo.id, faktura.id), uzivatelId,
        });
        if (prijemka.opakovani) throw new ChybaDodavky('soubeh', { vo: vo.cislo });
        for (const v of vydat.values()) {
          await tx`
            INSERT INTO sklad_pohyby (sklad_polozka_id, druh, mnozstvi, doklad_id, order_id, idempotentni_klic, poznamka, created_by)
            VALUES (${v.kartaId}, 'vydej', ${-v.n}, ${prijemka.id}, ${v.orderId}, ${`dodavka-vydej:${prijemka.id}:${v.orderId}:${v.kartaId}`},
                    ${`Dodávka ${vo.cislo} → objednávka #${objednavky.get(v.orderId)?.order_number ?? v.orderId}`.slice(0, 500)}, ${uzivatelId})
`;
        }
      }

      // Stav VO: všechno dorazilo, nebo majitel uzavřel.
      const prijatoPo = (r) => r.prijato + r.dorazilo;
      const vse = radky.every((r) => !r.kusu || prijatoPo(r) >= r.kusu);
      const zavrit = vse || uzavrit.has(vo.id);
      const chybi = [];
      if (zavrit) {
        // Rozpad zkrátit na to, co objednávky dostaly (zaniklé a sledované jdou do skladu).
        const rozpad = await tx`
          SELECT z.kod, z.sklad_polozka_id AS karta, z.order_id, z.pocet
            FROM nakupni_doklady_rozpad z WHERE z.doklad_id = ${vo.id} AND z.order_id IS NOT NULL`;
        for (const z of rozpad) {
          const dostala = pohyby.vydano.get(`${z.karta}|${z.order_id}`) ?? 0;
          if (dostala >= z.pocet) continue;
          const o = objednavky.get(z.order_id);
          // Objednávce chybí, jen když je živá, nesledovaná a pořád něco potřebuje.
          const chybiKusu = Math.min(z.pocet - dostala, potreba(z.order_id, z.karta));
          if (o && zivy(o.status) && !o.sledovana && chybiKusu > 0) {
            chybi.push({ orderId: z.order_id, cislo: o.order_number, kod: z.kod, kusu: chybiKusu });
          }
          if (dostala > 0) {
            await tx`UPDATE nakupni_doklady_rozpad SET pocet = ${dostala} WHERE doklad_id = ${vo.id} AND kod = ${z.kod} AND sklad_polozka_id = ${z.karta} AND order_id = ${z.order_id}`;
          } else {
            await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${vo.id} AND kod = ${z.kod} AND sklad_polozka_id = ${z.karta} AND order_id = ${z.order_id}`;
          }
        }
        // Zbytek do skladu = co dorazilo na kartu minus kusy objednávek.
        const prijatoKaret = new Map((await tx`
          SELECT p.sklad_polozka_id AS karta, SUM(p.mnozstvi)::int AS n
            FROM sklad_pohyby p JOIN sklad_doklady d ON d.id = p.doklad_id AND d.druh = 'prijem' AND d.nakupni_doklad_id = ${vo.id}
           WHERE p.druh = 'prijem' GROUP BY 1`).map((r) => [r.karta, r.n]));
        const zbytky = await tx`SELECT kod, sklad_polozka_id AS karta FROM nakupni_doklady_rozpad WHERE doklad_id = ${vo.id} AND order_id IS NULL`;
        const proObjednavky = new Map((await tx`
          SELECT sklad_polozka_id AS karta, SUM(pocet)::int AS n FROM nakupni_doklady_rozpad WHERE doklad_id = ${vo.id} AND order_id IS NOT NULL GROUP BY 1`)
          .map((r) => [r.karta, r.n]));
        const karty = new Set([...prijatoKaret.keys(), ...zbytky.map((z) => z.karta)]);
        for (const k of karty) {
          const zbytek = Math.max(0, (prijatoKaret.get(k) ?? 0) - (proObjednavky.get(k) ?? 0));
          const kod = zbytky.find((z) => z.karta === k)?.kod ?? radky.find((r) => r.karty.some((x) => x.kartaId === k))?.kod;
          await tx`DELETE FROM nakupni_doklady_rozpad WHERE doklad_id = ${vo.id} AND sklad_polozka_id = ${k} AND order_id IS NULL`;
          if (zbytek > 0 && kod) {
            await tx`INSERT INTO nakupni_doklady_rozpad (doklad_id, kod, sklad_polozka_id, order_id, pocet, created_by)
                     VALUES (${vo.id}, ${kod}, ${k}, NULL, ${zbytek}, ${uzivatelId})`;
          }
        }
        if (vo.stav !== 'dodana') {
          await tx`UPDATE nakupni_doklady SET stav = 'dodana', modified_by = ${uzivatelId}, modified_at = NOW() WHERE id = ${vo.id}`;
          await zapisUdalostNakupu(tx, vo.id, 'stav', `${popisStavuNakupu('vydana_objednavka', vo.stav)} → ${popisStavuNakupu('vydana_objednavka', 'dodana')} (kontrola dodávky k faktuře ${cisloFaktury})`,
            { z: vo.stav, na: 'dodana', fakturaId: faktura.id }, uzivatelId);
        }
        if (chybi.length) {
          const text = `Objednávka ${vo.cislo} uzavřena bez části zboží (faktura ${cisloFaktury}). Chybí: `
            + chybi.map((c) => `#${c.cislo} ${c.kusu} ks ${c.kod}`).join(', ')
            + '. Objednávky půjde objednat znovu v Přijatých objednávkách (Objednat u dodavatele).';
          await S.zapisProblem(tx, {
            druh: 'dodavka-chybi', predmet: `vo:${vo.id}`, shopId: vo.shop_id, orderId: chybi[chybi.length - 1].orderId,
            text, detail: { vo: vo.cislo, faktura: cisloFaktury, chybi },
          });
        }
      }

      const prijato = [...prijem.values()].reduce((s, x) => s + x.pocet, 0);
      const vydano = [...vydat.values()].reduce((s, v) => s + v.n, 0);
      if (prijemka) {
        await zapisUdalostNakupu(tx, vo.id, 'navazani',
          `Dorazilo k faktuře ${cisloFaktury}: přijato ${prijato} ks (příjemka ${prijemka.cislo}), objednávkám vydáno ${vydano} ks, do skladu ${prijato - vydano} ks`,
          { fakturaId: faktura.id, prijemka: prijemka.cislo, prijato, vydano }, uzivatelId);
      }
      const karty = [...prijem.keys()];
      if (karty.length) {
        await S.srovnejKryti(tx, karty);
        await S.overKryti(tx, karty);
      }
      vysledky.push({
        voId: vo.id, cislo: vo.cislo, prijemka, prijato, vydano, doSkladu: prijato - vydano,
        dodana: zavrit, chybi, opakovani: false,
      });
    }
    return { vysledky, faktura: { id: faktura.id, cislo: cisloFaktury } };
  });
}
