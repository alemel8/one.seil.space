// Převod skladových karet z Airtable (Dílna Vlněnka, Toneráček) před
// vypnutím Airtable na konci roku 2026. Spouští ho
// scripts/import-skladove-karty-airtable.js, popis v docs/moduly.md.
//
// Karta je fyzické zboží:
//  - Dílna: karta na každou variantu (SKU), kód dodavatele z varianty.
//  - Toneráček: karta na položku dodavatele (ID Dodavatele = kód TOP).
//    SKU se stejným kódem dodavatele dostanou jednu kartu a každé svou
//    vazbu; multipack (MC/MT) se váže na karty svých náplní.
//  - Balíčky Dílny jen s pevnými položkami se převedou na vazby, jen když
//    se o to výslovně požádá (záleží na tom, jak je web posílá v objednávce).
//
// Plán je čistá funkce nad záznamy Airtable (pole podle ID, jak je vrací
// REST API s returnFieldsByFieldId). Zápis je idempotentní: existující
// karta se převezme (podle vazby SKU nebo kódu karty), nic se nepřepisuje,
// jen se doplní prázdný kód dodavatele. Co nesedí, je konflikt ve výpisu
// a nezapíše se. Stav zásoby se nepřevádí: start skladu je inventura
// (pro Dílnu seznam „kód;počet“ z pole Skladem).

import { kodKarty, skuVazby, vyresProblemy } from './sklad.js';
import { POMOCNE_SKU } from './katalog.js';

export const AIRTABLE = Object.freeze({
  dilna: Object.freeze({
    base: 'appvGZ7FkCrmJXYvg', slug: 'dilnavlnenka', nazev: 'Dílna Vlněnka',
    varianty: { tabulka: 'tblfht602pmjPq1g8', pole: { sku: 'fld4wBUWMPORM8jvj', produkt: 'fld7qWEBDDkL4R6KH', nazev: 'fldBEw1MoS7NWX1K2', web: 'fldlEqoMLu4PPpp9D', kodDodavatele: 'fldOvWBJ179hgcaj1', skladem: 'fldiaLrRVvGG48u0i', ukazka: 'fldVnYMDLWyK8xThG' } },
    produkty: { tabulka: 'tblcwggSmsIAo4uj1', pole: { nazev: 'fldGfSsrpYZ7QAYdJ', ukazka: 'fldOFSFkkqOsVXpxm' } },
    balicky: { tabulka: 'tbleNeOjo9Jqs6CNJ', pole: { nazev: 'fldLlWG0j7aOBNIex', sku: 'fldOTtge9j0r0XtyK', web: 'fld8Rdvp2gdSwwolz', ukazka: 'fldMUKJo2TxmEWTFw' } },
    polozkyBalicku: { tabulka: 'tblCQDKL84c7po7ce', pole: { mnozstvi: 'fld0u2kN8xkRaQNrQ', balicek: 'fldJKeM5gnJdmjcxw', varianta: 'fldNTC1UB2tQkLh3O', produkt: 'fldJ125cjIH01i1sD', ukazka: 'fldBXgorOZKXkDHSS' } },
  }),
  toneracek: Object.freeze({
    base: 'appCbWGm1qExXCRqQ', slug: 'toneracek', nazev: 'Toneráček',
    produkty: { tabulka: 'tbl79vovxHhBA7pmw', pole: { nazev: 'fldNU5a9ftUowThJf', web: 'fldtgoNvtOxptABgF', sku: 'fldWwTW6XQqbCwH8j', kodDodavatele: 'fldCmLHPL30bq7pvO', dodavatel: 'fldzwxdZeBbjGezzc' } },
    multipacky: { tabulka: 'tblgCHtz6xflIK1TN', pole: { nazev: 'fldWnhfdOjS8EwTgw', web: 'flde2Nuy7xQZdl3d4', sku: 'fld5Z51awGoVK9jFA', produkty: 'fldK1rvkjBO66urKI' } },
    dodavatele: { tabulka: 'tblo04JVKEfPlA6X5', pole: { id: 'fldtK03SH6scL6066' } },
  }),
});

const KOD_OK = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
const text = (v) => (typeof v === 'string' ? v.replace(/\0/g, '').trim() : '');
const prvniRadek = (v) => text(v).split(/\r?\n/)[0].trim();
const odkazy = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const nazevKarty = (...casti) => casti.map(text).filter(Boolean).join(' – ').slice(0, 200).trim();

/**
 * Plán Dílny: { skupiny, slozene, vynechano, inventura, balicky }.
 * `balickyNaVazby` = převést balíčky s pevnými položkami na vazby.
 */
export function planDilna({ varianty = [], produkty = [], balicky = [], polozkyBalicku = [] }, { balickyNaVazby = false } = {}) {
  const P = AIRTABLE.dilna;
  const produktPodleId = new Map(produkty.map((r) => [r.id, r.fields ?? {}]));
  const skupiny = [];
  const vynechano = [];
  const inventura = [];
  const kodVarianty = new Map(); // id záznamu varianty → kód karty
  const videnaSku = new Set();
  const videneKody = new Set();

  for (const r of varianty) {
    const f = r.fields ?? {};
    const v = P.varianty.pole;
    const sku = skuVazby(f[v.sku]);
    const produkt = produktPodleId.get(odkazy(f[v.produkt])[0]) ?? {};
    const nazev = nazevKarty(produkt[P.produkty.pole.nazev], f[v.nazev]) || sku;
    if (f[v.ukazka] || produkt[P.produkty.pole.ukazka]) { vynechano.push({ sku, nazev, duvod: 'ukázková data' }); continue; }
    if (!sku) { vynechano.push({ sku: text(f[v.sku]), nazev, duvod: 'bez SKU' }); continue; }
    const kod = kodKarty(sku);
    if (!KOD_OK.test(kod)) { vynechano.push({ sku, nazev, duvod: 'SKU nejde použít jako kód karty' }); continue; }
    if (videnaSku.has(sku)) { vynechano.push({ sku, nazev, duvod: 'SKU je v Airtable víckrát' }); continue; }
    if (videneKody.has(kod)) { vynechano.push({ sku, nazev, duvod: `kód karty ${kod} už má jiné SKU` }); continue; }
    videnaSku.add(sku);
    videneKody.add(kod);
    kodVarianty.set(r.id, kod);
    skupiny.push({
      kod, nazev, kodDodavatele: text(f[v.kodDodavatele]).slice(0, 60), aktivni: Boolean(f[v.web]), skus: [sku], zdroj: r.id,
    });
    const skladem = Number(f[v.skladem]);
    if (Number.isInteger(skladem) && skladem > 0) inventura.push({ kod, pocet: skladem });
  }

  // Balíčky: pevné položky (Varianta × Množství) jdou převést, výběr odstínu ne.
  const slozene = [];
  const prehledBalicku = [];
  const B = P.balicky.pole;
  const PB = P.polozkyBalicku.pole;
  for (const b of balicky) {
    const f = b.fields ?? {};
    if (f[B.ukazka]) continue;
    const sku = skuVazby(f[B.sku]);
    const nazev = text(f[B.nazev]) || sku;
    const polozky = polozkyBalicku.filter((p) => !p.fields?.[PB.ukazka] && odkazy(p.fields?.[PB.balicek]).includes(b.id));
    const slozky = new Map();
    let vyber = false;
    let chyba = '';
    for (const p of polozky) {
      const pf = p.fields ?? {};
      const varianta = odkazy(pf[PB.varianta])[0];
      if (!varianta) { if (odkazy(pf[PB.produkt]).length) vyber = true; else chyba = 'položka bez varianty i produktu'; continue; }
      const kod = kodVarianty.get(varianta);
      const pocet = Number(pf[PB.mnozstvi] ?? 1);
      if (!kod) { chyba = 'položka s variantou, která se nepřevádí'; continue; }
      if (!Number.isInteger(pocet) || pocet < 1 || pocet > 1000) { chyba = 'neplatné množství'; continue; }
      slozky.set(kod, (slozky.get(kod) ?? 0) + pocet);
    }
    const radek = { sku, nazev, aktivni: Boolean(f[B.web]), slozky: [...slozky].map(([kod, pocet]) => ({ kod, pocet })), vyber, chyba };
    prehledBalicku.push(radek);
    if (!sku) { vynechano.push({ sku: text(f[B.sku]), nazev, duvod: 'balíček bez SKU' }); continue; }
    if (videnaSku.has(sku)) { vynechano.push({ sku, nazev, duvod: 'SKU balíčku je i u varianty' }); continue; }
    if (!balickyNaVazby) { vynechano.push({ sku, nazev, duvod: 'balíček (převádí se jen na vyžádání)' }); continue; }
    if (vyber) { vynechano.push({ sku, nazev, duvod: 'balíček s výběrem odstínu nejde svázat pevně' }); continue; }
    if (chyba || !radek.slozky.length) { vynechano.push({ sku, nazev, duvod: `balíček: ${chyba || 'bez položek'}` }); continue; }
    videnaSku.add(sku);
    slozene.push({ sku, nazev, slozky: radek.slozky });
  }
  return { skupiny, slozene, vynechano, inventura, balicky: prehledBalicku };
}

/**
 * Plán Toneráčku: { skupiny, slozene, vynechano, inventura: [] }.
 * Stav skladu v Airtable je sklad dodavatele (feed TOP), nepřevádí se.
 */
export function planToneracek({ produkty = [], multipacky = [], dodavatele = [] }) {
  const T = AIRTABLE.toneracek;
  const v = T.produkty.pole;
  const idDodavatele = new Map(dodavatele.map((r) => [r.id, text(r.fields?.[T.dodavatele.pole.id])]));
  const vynechano = [];
  const videnaSku = new Set();
  const skupinyPodleKlice = new Map();
  const klicProduktu = new Map(); // id záznamu produktu → klíč skupiny

  const serazene = [...produkty].sort((a, b) =>
    Number(Boolean(b.fields?.[v.web])) - Number(Boolean(a.fields?.[v.web]))
    || String(a.createdTime ?? '').localeCompare(String(b.createdTime ?? ''))
    || text(a.fields?.[v.sku]).localeCompare(text(b.fields?.[v.sku])));
  for (const r of serazene) {
    const f = r.fields ?? {};
    const sku = skuVazby(f[v.sku]);
    const nazev = prvniRadek(f[v.nazev]).slice(0, 200) || sku;
    if (!sku) { vynechano.push({ sku: text(f[v.sku]), nazev, duvod: 'bez SKU' }); continue; }
    if (/^COUPON/.test(sku)) { vynechano.push({ sku, nazev, duvod: 'kupon, ne zboží' }); continue; }
    if (videnaSku.has(sku)) { vynechano.push({ sku, nazev, duvod: 'SKU je v Airtable víckrát' }); continue; }
    const kodDodavatele = (text(f[v.kodDodavatele]) || idDodavatele.get(odkazy(f[v.dodavatel])[0]) || '').slice(0, 60);
    const klic = kodDodavatele ? `dod:${kodDodavatele.toUpperCase()}` : `sku:${sku}`;
    let s = skupinyPodleKlice.get(klic);
    if (!s) {
      const kod = kodKarty(sku);
      if (!KOD_OK.test(kod)) { vynechano.push({ sku, nazev, duvod: 'SKU nejde použít jako kód karty' }); continue; }
      s = { kod, nazev, kodDodavatele, aktivni: false, skus: [], zdroj: r.id };
      skupinyPodleKlice.set(klic, s);
    }
    videnaSku.add(sku);
    s.skus.push(sku);
    s.aktivni ||= Boolean(f[v.web]);
    klicProduktu.set(r.id, klic);
  }
  const skupiny = [...skupinyPodleKlice.values()];
  // Dvě skupiny se stejným kódem karty (jiný kód dodavatele, podobné SKU po úpravě) by se slily.
  const kody = new Map();
  for (const s of skupiny) kody.set(s.kod, (kody.get(s.kod) ?? 0) + 1);
  const cisteSkupiny = skupiny.filter((s) => {
    if (kody.get(s.kod) === 1) return true;
    for (const sku of s.skus) vynechano.push({ sku, nazev: s.nazev, duvod: `kód karty ${s.kod} by měly dvě položky dodavatele` });
    return false;
  });
  const kodSkupiny = new Map(cisteSkupiny.map((s) => [s, s.kod]));
  const kodPodleKlice = new Map([...skupinyPodleKlice].filter(([, s]) => kodSkupiny.has(s)).map(([k, s]) => [k, s.kod]));

  const slozene = [];
  const m = T.multipacky.pole;
  for (const r of multipacky) {
    const f = r.fields ?? {};
    const sku = skuVazby(f[m.sku]);
    const nazev = prvniRadek(f[m.nazev]).slice(0, 200) || sku;
    if (!sku) { vynechano.push({ sku: text(f[m.sku]), nazev, duvod: 'multipack bez SKU' }); continue; }
    if (videnaSku.has(sku)) { vynechano.push({ sku, nazev, duvod: 'SKU multipacku je i u produktu' }); continue; }
    const slozky = new Map();
    let chybi = false;
    for (const id of odkazy(f[m.produkty])) {
      const kod = kodPodleKlice.get(klicProduktu.get(id));
      if (!kod) { chybi = true; break; }
      slozky.set(kod, (slozky.get(kod) ?? 0) + 1);
    }
    if (chybi || !slozky.size) { vynechano.push({ sku, nazev, duvod: chybi ? 'multipack: náplň bez karty' : 'multipack bez náplní' }); continue; }
    videnaSku.add(sku);
    slozene.push({ sku, nazev, slozky: [...slozky].map(([kod, pocet]) => ({ kod, pocet })) });
  }
  return { skupiny: cisteSkupiny, slozene, vynechano, inventura: [], balicky: [] };
}

/**
 * Porovná plán s databází (uvnitř transakce). Vrací, co se založí,
 * doplní a sváže, co už sedí a co je v konfliktu (nezapíše se).
 * Reference karty: { id } existující, nebo { kod } nově zakládaná.
 */
export async function porovnej(db, shopId, plan) {
  const karty = await db`SELECT id, kod, nazev, kod_dodavatele FROM sklad_polozky`;
  const vazby = await db`SELECT shop_id, sku, sklad_polozka_id, pocet FROM sklad_vazby`;
  const kartaPodleKodu = new Map(karty.map((k) => [k.kod, k]));
  const kartaPodleId = new Map(karty.map((k) => [k.id, k]));
  const vazbySku = new Map();
  const eshopyKarty = new Map();
  for (const v of vazby) {
    if (v.shop_id === shopId) {
      const seznam = vazbySku.get(v.sku) ?? [];
      seznam.push(v);
      vazbySku.set(v.sku, seznam);
    }
    const e = eshopyKarty.get(v.sklad_polozka_id) ?? new Set();
    e.add(v.shop_id);
    eshopyKarty.set(v.sklad_polozka_id, e);
  }

  const r = {
    noveKarty: [], doplnitKod: [], noveVazby: [], konflikty: [], upozorneni: [],
    kartyBezeZmeny: 0, vazbyBezeZmeny: 0, slozenychBezeZmeny: 0,
  };
  const refPodleKodu = new Map(); // kód z plánu → reference karty

  for (const s of plan.skupiny) {
    const kandidati = new Set();
    for (const sku of s.skus) for (const v of vazbySku.get(sku) ?? []) kandidati.add(v.sklad_polozka_id);
    for (const sku of s.skus) { const k = kartaPodleKodu.get(kodKarty(sku)); if (k) kandidati.add(k.id); }
    if (kandidati.size > 1) {
      r.konflikty.push({ druh: 'víc karet', skus: s.skus, text: `SKU ${s.skus.join(', ')} už patří k ${kandidati.size} kartám (${[...kandidati].map((id) => kartaPodleId.get(id)?.kod).join(', ')})` });
      continue;
    }
    let ref;
    if (kandidati.size === 1) {
      const k = kartaPodleId.get([...kandidati][0]);
      const cizi = [...(eshopyKarty.get(k.id) ?? [])].filter((e) => e !== shopId);
      if (cizi.length) {
        r.konflikty.push({ druh: 'karta jiného e-shopu', skus: s.skus, text: `karta ${k.kod} už je svázaná s jiným e-shopem` });
        continue;
      }
      ref = { id: k.id };
      if (!k.kod_dodavatele && s.kodDodavatele) r.doplnitKod.push({ id: k.id, kod: k.kod, kodDodavatele: s.kodDodavatele });
      else if (s.kodDodavatele && k.kod_dodavatele.toUpperCase() !== s.kodDodavatele.toUpperCase()) {
        r.upozorneni.push(`karta ${k.kod}: kód dodavatele v One SEIL ${k.kod_dodavatele}, v Airtable ${s.kodDodavatele} (ponechán)`);
        r.kartyBezeZmeny += 1;
      } else r.kartyBezeZmeny += 1;
    } else {
      ref = { kod: s.kod };
      r.noveKarty.push({ kod: s.kod, nazev: s.nazev, kodDodavatele: s.kodDodavatele, aktivni: s.aktivni, zdroj: s.zdroj });
    }
    refPodleKodu.set(s.kod, ref);
    for (const sku of s.skus) {
      const ma = vazbySku.get(sku) ?? [];
      if (!ma.length) r.noveVazby.push({ sku, ref, pocet: 1 });
      else if (ma.length === 1 && ref.id === ma[0].sklad_polozka_id && ma[0].pocet === 1) r.vazbyBezeZmeny += 1;
      else r.konflikty.push({ druh: 'SKU jinde', skus: [sku], text: `SKU ${sku} je svázané jinak (${ma.map((v) => `${kartaPodleId.get(v.sklad_polozka_id)?.kod} ×${v.pocet}`).join(', ')})` });
    }
  }

  for (const z of plan.slozene) {
    const slozky = z.slozky.map((x) => ({ ...x, ref: refPodleKodu.get(x.kod) }));
    if (slozky.some((x) => !x.ref)) {
      r.konflikty.push({ druh: 'složka v konfliktu', skus: [z.sku], text: `${z.sku}: některá náplň nemá kartu (konflikt výš)` });
      continue;
    }
    const ma = vazbySku.get(z.sku) ?? [];
    if (!ma.length) {
      for (const x of slozky) r.noveVazby.push({ sku: z.sku, ref: x.ref, pocet: x.pocet });
      continue;
    }
    const stejne = ma.length === slozky.length && slozky.every((x) => x.ref.id && ma.some((v) => v.sklad_polozka_id === x.ref.id && v.pocet === x.pocet));
    if (stejne) r.slozenychBezeZmeny += 1;
    else r.konflikty.push({ druh: 'SKU jinde', skus: [z.sku], text: `${z.sku} je svázané jinak než v Airtable` });
  }
  return r;
}

/**
 * Zapíše rozdíl z porovnej() (ve stejné transakci). Založí karty, doplní
 * prázdné kódy dodavatele, připraví e-shopu sklad (Vypnuto, když ještě
 * nemá), sváže SKU a vyřeší problémy „neznámé SKU“ těch SKU.
 */
export async function zapis(tx, shopId, r, { poznamka = '' } = {}) {
  const idPodleKodu = new Map();
  if (r.noveKarty.length) {
    const k = r.noveKarty;
    const vlozene = await tx`
      INSERT INTO sklad_polozky (kod, nazev, kod_dodavatele, aktivni, poznamka)
      SELECT * FROM unnest(${k.map((x) => x.kod)}::text[], ${k.map((x) => x.nazev)}::text[],
                           ${k.map((x) => x.kodDodavatele)}::text[], ${k.map((x) => (x.aktivni ? 't' : 'f'))}::text[]::boolean[],
                           ${k.map((x) => `${poznamka} (${x.zdroj})`.trim().slice(0, 2000))}::text[])
      ON CONFLICT (kod) DO NOTHING RETURNING id, kod`;
    for (const x of vlozene) idPodleKodu.set(x.kod, x.id);
    const chybi = k.map((x) => x.kod).filter((kod) => !idPodleKodu.has(kod));
    if (chybi.length) {
      for (const x of await tx`SELECT id, kod FROM sklad_polozky WHERE kod = ANY(${chybi}::text[])`) idPodleKodu.set(x.kod, x.id);
    }
  }
  if (r.doplnitKod.length) {
    await tx`
      UPDATE sklad_polozky p SET kod_dodavatele = u.kd, modified_at = now()
        FROM unnest(${r.doplnitKod.map((x) => x.id)}::int[], ${r.doplnitKod.map((x) => x.kodDodavatele)}::text[]) AS u(id, kd)
       WHERE p.id = u.id AND p.kod_dodavatele = ''`;
  }
  let vazeb = 0;
  if (r.noveVazby.length) {
    await tx`INSERT INTO shop_sklad (shop_id) VALUES (${shopId}) ON CONFLICT (shop_id) DO NOTHING`;
    const v = r.noveVazby.map((x) => ({ ...x, kartaId: x.ref.id ?? idPodleKodu.get(x.ref.kod) }));
    const bez = v.filter((x) => !x.kartaId);
    if (bez.length) throw new Error(`import: karta nenalezena pro ${bez.map((x) => x.sku).join(', ')}`);
    const vlozene = await tx`
      INSERT INTO sklad_vazby (shop_id, sku, sklad_polozka_id, pocet)
      SELECT ${shopId}, * FROM unnest(${v.map((x) => x.sku)}::text[], ${v.map((x) => x.kartaId)}::int[], ${v.map((x) => x.pocet)}::int[])
      ON CONFLICT (shop_id, sku, sklad_polozka_id) DO NOTHING RETURNING sku`;
    vazeb = vlozene.length;
    await vyresProblemy(tx, { druhy: ['neznamy-sku'], predmety: [...new Set(v.map((x) => `sku:${shopId}:${x.sku}`))], jak: 'rucne' });
  }
  return { karet: idPodleKodu.size, doplnenoKodu: r.doplnitKod.length, vazeb };
}

/**
 * Prodaná SKU e-shopu (položky objednávek) bez karty i po převodu: nejsou
 * v plánu ani nemají vazbu. Plus kolikrát se v objednávkách objevilo SKU
 * balíčku (rozhoduje o --balicky: posílá-li web balíček, nebo jeho kusy).
 */
export async function prodanaBezKarty(db, shopId, plan) {
  const prodana = await db`
    SELECT upper(btrim(i.sku)) AS sku, count(*)::int AS radku, max(i.name) AS nazev
      FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id
     WHERE o.shop_id = ${shopId} AND btrim(i.sku) <> ''
     GROUP BY 1`;
  const vazby = new Set((await db`SELECT DISTINCT sku FROM sklad_vazby WHERE shop_id = ${shopId}`).map((v) => v.sku));
  const vPlanu = new Set([...plan.skupiny.flatMap((x) => x.skus), ...plan.slozene.map((x) => x.sku)]);
  const balicky = new Set(plan.balicky.map((b) => b.sku));
  const bez = prodana.filter((x) => !POMOCNE_SKU.includes(x.sku) && !vPlanu.has(x.sku) && !vazby.has(x.sku) && !balicky.has(x.sku));
  return {
    prodanych: prodana.filter((x) => !POMOCNE_SKU.includes(x.sku)).length,
    bezKarty: bez,
    balickyVObjednavkach: prodana.filter((x) => balicky.has(x.sku)),
  };
}
