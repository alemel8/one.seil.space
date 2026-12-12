// Cíl přijaté faktury: e-shop, ke kterému faktura dodavatele patří
// (accounting_invoices.shop_id), nebo SEIL, když e-shop nemá.
//
// Rozhodnutí majitele 12. 12. 2026: nová přijatá faktura dostane cíl podle
// dodavatele. VLNA - HEP patří Dílně Vlněnce, zboží od TOP Distribution
// Toneráčku (jejich operativní leasing auta ne, ten zůstává SEILu), všechno
// ostatní SEILu. Dodavatele osami.cz a iSvany majitel doplní, až přijdou.
// Na každé faktuře jde cíl změnit v poli E-shop na detailu.
//
// Cíl se nastaví, jen když faktura vzniká: import z Google Disku, schránka
// invoice@ a ruční formulář s volbou „Podle dodavatele“. Připojení souboru
// k faktuře, která už v systému je, ani úprava faktury cíl nemění.
//
// Na cíli závisí, kdo fakturu uvidí: člověk omezený na vybrané e-shopy
// (src/rozsah-eshopu.js) vidí jen faktury svých e-shopů. Přehledy těch, kdo
// omezení nejsou, cíl přijaté faktury nemění.

import { normalizujIco } from './ares.js';

/**
 * Pravidla podle dodavatele: IČO (s DIČ CZ+IČO), název jen jako záloha pro
 * doklad bez IČO a DIČ, `eshop` je slug v shops. `krome` = text předmětu
 * plnění (poznámka, položky), se kterým faktura zůstane SEILu.
 */
export const PRAVIDLA_CILE = Object.freeze([
  Object.freeze({
    dodavatel: 'VLNA - HEP s.r.o.', ico: '18383254', nazev: /vlna\s*-?\s*hep/i,
    eshop: 'dilnavlnenka',
  }),
  Object.freeze({
    dodavatel: 'TOP Distribution s.r.o.', ico: '01546449', nazev: /top\s*distribution/i,
    eshop: 'toneracek',
    krome: /leasing|vozidl/i, kromePopis: 'leasing auta zůstává SEILu',
  }),
]);

function icoZDic(dic) {
  const m = /^CZ(\d{8})$/i.exec(String(dic ?? '').replace(/\s+/g, ''));
  return m ? m[1] : null;
}

/**
 * Pravidlo, podle kterého faktura patří e-shopu, nebo null (SEIL).
 * `text` je předmět plnění: poznámka, případně názvy položek.
 */
export function pravidloCile({ ico, dic, dodavatel, text } = {}) {
  const icoFaktury = normalizujIco(ico) ?? icoZDic(dic);
  const pravidlo = icoFaktury
    ? PRAVIDLA_CILE.find(p => p.ico === icoFaktury)
    : PRAVIDLA_CILE.find(p => p.nazev.test(String(dodavatel ?? '')));
  if (!pravidlo) return null;
  if (pravidlo.krome && pravidlo.krome.test(String(text ?? ''))) return null;
  return pravidlo;
}

/** E-shop (shops.id) nové přijaté faktury podle dodavatele, nebo null (SEIL). */
export async function cilPrijateFaktury(sql, udaje) {
  const pravidlo = pravidloCile(udaje);
  if (!pravidlo) return null;
  const [shop] = await sql`SELECT id FROM shops WHERE slug = ${pravidlo.eshop}`;
  return shop?.id ?? null;
}

/** Pravidla pro nápovědu ve formuláři: „VLNA - HEP s.r.o. → DílnaVlněnka.cz“. */
export function popisPravidel(eshopy) {
  return PRAVIDLA_CILE.map(p => {
    const shop = (eshopy ?? []).find(e => e.slug === p.eshop);
    return {
      dodavatel: p.dodavatel,
      eshop: shop?.name ?? p.eshop,
      poznamka: p.kromePopis ?? '',
    };
  });
}
