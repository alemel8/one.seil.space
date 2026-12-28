/**
 * Párování stránek konkurence s naším sortimentem (src/konkurence.js), bez
 * sítě a databáze. Raději nic než špatná cena:
 *
 *  - Dílna: stejný EAN a k tomu řada nebo odstín v názvu (obchody mívají jeden
 *    EAN u všech odstínů, nebo i u jiné příze); jinak stejná značka, řada
 *    a číslo odstínu, mezi kterými není jiná řada („Alize Puffy 161“, ne
 *    „Alize Puffy Fine 161“; Camillu vyrábí Vlna-Hep i YarnArt).
 *  - Toneráček: kód originální náplně v názvu (CF283A, TN-2420) a jen
 *    kompatibilní náplň. Originály, multipacky, čipy, prášky a refill ne.
 *    Kód, který máme u víc barev, chce i stejnou barvu; název s jinou
 *    značkou tiskárny neplatí (TN-321C má Brother i Konica Minolta).
 */

const bezDiakritiky = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
export const slova = (s) => bezDiakritiky(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const slepene = (s) => slova(s).join('');

/** Slova adresy (cesta bez domény), i s %-kódy. */
export function slovaAdresy(url) {
  try {
    const u = new URL(url);
    let cesta = u.pathname;
    try { cesta = decodeURIComponent(cesta); } catch { /* cesta zůstane, jak je */ }
    return slova(cesta);
  } catch { return []; }
}

/** Spojení 1 až `n` sousedních slov: „tn“, „2420“ → „tn2420“. */
function* spojeni(s, n = 3) {
  for (let i = 0; i < s.length; i++) {
    let x = '';
    for (let j = i; j < Math.min(s.length, i + n); j++) yield (x += s[j]);
  }
}

/* ── Toneráček ──────────────────────────────────────────────── */

const BARVY = Object.freeze({
  cerna: /^(cern|black|bk$|schwarz)/, azurova: /^(azur|cyan|modr)/, purpurova: /^(purpur|magenta|cerven)/, zluta: /^(zlut|yellow)/,
});
/** Barva z názvu, null = žádná nebo víc barev. */
export function barvaNazvu(nazev) {
  const s = slova(nazev);
  const nalezene = Object.keys(BARVY).filter((b) => s.some((x) => BARVY[b].test(x)));
  return nalezene.length === 1 ? nalezene[0] : null;
}

/** Tvar kódu náplně: aspoň 5 znaků, 3 číslice; čistě číselný aspoň 7 (OKI 44059108). */
const jeKod = (x) => x.length >= 5 && (x.match(/\d/g) ?? []).length >= 3 && (/[a-z]/.test(x) || x.length >= 7);
/** Krátký kód od číslice (301XL) a TN-321 mají různí výrobci: chce i značku v názvu. */
const slabyKod = (x) => (/^\d/.test(x) && x.length < 7) || /^tn\d{3}[a-z]?$/.test(x);

const ZNACKY_TISKAREN = ['brother', 'canon', 'dell', 'develop', 'epson', 'hp', 'konica', 'minolta', 'kyocera', 'lexmark', 'oki', 'olivetti', 'panasonic', 'ricoh', 'samsung', 'sharp', 'toshiba', 'utax', 'xerox'];
const znackyV = (text) => slova(text).filter((x) => ZNACKY_TISKAREN.includes(x));

/** Kódy originální náplně z označení a začátku názvu (před první čárkou). */
export function kodyNaplne(pole) {
  const vyrobce = new Set(slova(pole.manufacturer));
  const kody = new Set();
  for (const text of [pole.designation, String(pole.name ?? '').split(/,|\n/)[0]]) {
    const s = slova(text).filter((x) => !vyrobce.has(x));
    for (let i = 0; i < s.length; i++) {
      if (jeKod(s[i])) kody.add(s[i]);
      // „TN 2420“, „LC 1240“: krátká písmena a hned číslo.
      if (/^[a-z]{1,4}$/.test(s[i]) && /^\d/.test(s[i + 1] ?? '') && jeKod(s[i] + s[i + 1])) kody.add(s[i] + s[i + 1]);
    }
  }
  return [...kody];
}

const VALEC = /\b(valec|fotovalec|drum|zobrazovaci)\b/;
// „4x toner“ je sada, „203X“ a „42X“ jsou označení HP.
const JINE_ZBOZI = /\b(cip|cipy|chip|prasek|refill|plnici|plneni|multipack|multipacky|pack|sada|sady|set|dvojbaleni|odpadni|papir|[2-9] ?x|x ?[2-9]|\d+ ?ks|cmyk)\b/;

/** Kompatibilní náplň k porovnání? `domena`: vlastní značka obchodu (TisknuLevne.cz) je kompatibilní. */
export function jeKompatibilni(nazev, domena = '') {
  const text = slova(nazev).join(' ');
  if (JINE_ZBOZI.test(text)) return false;
  if (/kompat|komatib|alternativ|renovovan|neorigin/.test(text)) return true;
  if (/origin/.test(text)) return false;
  const znacka = slepene(domena.split('.')[0]);
  return Boolean(znacka) && text.replaceAll(' ', '').includes(znacka);
}

function rejstrikToneracku(tabulky) {
  const kody = new Map();
  for (const z of tabulky.produkty ?? []) {
    const p = z.pole;
    // Multipacky a kupóny vedené mezi produkty nejsou jedna náplň.
    if (/multipack|kup[oó]n/i.test(p.category ?? '')) continue;
    const zaznam = { id: z.id, barva: barvaNazvu(p.color) ?? barvaNazvu(p.name), znacky: new Set(znackyV(`${p.manufacturer ?? ''} ${p.name ?? ''}`)), valec: VALEC.test(slova(p.name).join(' ')) };
    for (const k of kodyNaplne(p)) {
      if (!kody.has(k)) kody.set(k, []);
      kody.get(k).push(zaznam);
    }
  }
  return {
    adresa: (url) => {
      const s = slovaAdresy(url);
      const text = s.join(' ');
      if (/multipack|prasek|\bcip\b/.test(text) || (/origin/.test(text) && !/kompatib/.test(text))) return 0;
      for (const x of spojeni(s)) if (kody.has(x)) return 1;
      return 0;
    },
    stranka({ nazev }, domena) {
      if (!jeKompatibilni(nazev, domena)) return [];
      const s = slova(nazev);
      const znacky = znackyV(nazev);
      const barva = barvaNazvu(nazev);
      const valec = VALEC.test(s.join(' '));
      const nalezene = new Set();
      for (const x of spojeni(s)) {
        const nase = kody.get(x);
        if (!nase) continue;
        const vicBarev = new Set(nase.map((n) => n.barva)).size > 1;
        for (const n of nase) {
          if (n.valec !== valec) continue;
          if (vicBarev && (!barva || n.barva !== barva)) continue;
          if (znacky.length ? !znacky.some((y) => n.znacky.has(y)) : slabyKod(x)) continue;
          nalezene.add(n.id);
        }
      }
      return [...nalezene].map((id) => ({ id, zpusob: 'kod' }));
    },
  };
}

/* ── Dílna ──────────────────────────────────────────────────── */

const eanCisty = (v) => String(v ?? '').replace(/\D/g, '').replace(/^0+(?=\d{12}$)/, '');

function rejstrikDilny(tabulky) {
  const znacky = new Map((tabulky.znacky ?? []).map((z) => [z.id, z.pole.nazev ?? '']));
  const produkty = new Map((tabulky.produkty ?? []).map((z) => {
    const znacka = znacky.get(z.pole.znacka?.[0]) ?? '';
    const vZnacce = new Set(slova(znacka));
    return [z.id, { znacka: slepene(znacka), rada: slova(z.pole.nazev).filter((x) => !vZnacce.has(x)) }];
  }));
  const eany = new Map();
  const odstiny = new Map();
  const rady = new Map();
  for (const z of tabulky.varianty ?? []) {
    const p = produkty.get(z.pole.produkt?.[0]);
    if (!p?.rada.length) continue;
    const ean = eanCisty(z.pole.ean);
    if (ean) eany.set(ean, [...(eany.get(ean) ?? []), z.id]);
    const klic = p.rada.join(' ');
    rady.set(klic, p.rada);
    // Číslo odstínu: vlastní pole, jinak poslední číslo názvu varianty.
    const cislo = slova(z.pole.cisloOdstinu).join('') || slova(z.pole.nazev).filter((x) => /^\d{2,}$/.test(x)).pop();
    if (!cislo || !/\d{2}/.test(cislo)) continue;
    if (!odstiny.has(cislo)) odstiny.set(cislo, []);
    odstiny.get(cislo).push({ id: z.id, ...p });
  }
  const seznamRad = [...rady.values()];
  // Slova, která odlišují řady (puffy × puffy fine): mezi řadou a odstínem být nesmí.
  const slovaRad = new Set([...seznamRad.flat(), 'fine', 'color', 'batik', 'ombre', 'simli', 'mini', 'maxi', 'xl', 'plus', 'lux', 'new', 'crazy']);
  const variantyPodleId = new Map([...odstiny].flatMap(([cislo, v]) => v.map((x) => [x.id, { ...x, cislo }])));
  return {
    // 1 = řada i odstín v adrese, 2 = jen řada (odstín slovem, pozná ho EAN).
    adresa(url) {
      const s = slovaAdresy(url);
      const mnozina = new Set(s);
      const sedi = (rada) => rada.every((x) => mnozina.has(x));
      if (s.some((x) => odstiny.get(x)?.some((v) => sedi(v.rada)))) return 1;
      return seznamRad.some(sedi) ? 2 : 0;
    },
    stranka({ nazev, znacka = '', ean = '' }) {
      const e = eanCisty(ean);
      const s = slova(nazev);
      const podleEan = (e ? eany.get(e) ?? [] : []).filter((id) => {
        const v = variantyPodleId.get(id);
        return !v || v.rada.some((x) => s.includes(x)) || s.includes(v.cislo);
      });
      if (podleEan.length) return podleEan.map((id) => ({ id, zpusob: 'ean' }));
      const cely = slepene(`${znacka} ${nazev}`);
      const nalezene = new Set();
      s.forEach((x, i) => {
        for (const v of odstiny.get(x) ?? []) {
          if (!v.znacka || !cely.includes(v.znacka)) continue;
          // Poslední výskyt celé řady před odstínem.
          let od = -1;
          for (let j = 0; j + v.rada.length <= i; j++) if (v.rada.every((y, k) => s[j + k] === y)) od = j;
          if (od < 0) continue;
          const mezi = [...s.slice(0, od), ...s.slice(od + v.rada.length, i)];
          if (!mezi.some((y) => slovaRad.has(y))) nalezene.add(v.id);
        }
      });
      // Jedna stránka je jeden odstín; víc shod je nejasno.
      return nalezene.size === 1 ? [...nalezene].map((id) => ({ id, zpusob: 'nazev' })) : [];
    },
  };
}

const REJSTRIKY = { dilna: rejstrikDilny, toneracek: rejstrikToneracku };

/** Tabulky sortimentu, které rejstřík potřebuje. */
export const TABULKY_PAROVANI = Object.freeze({ dilna: ['znacky', 'produkty', 'varianty'], toneracek: ['produkty'] });

/**
 * Rejstřík našeho zboží: `adresa(url)` → 0 (určitě není naše), 1 nebo 2
 * (pořadí čtení), `stranka(produkt, domena)` → [{ id, zpusob }].
 */
export const rejstrikSortimentu = (schemaWebu, tabulky) => REJSTRIKY[schemaWebu](tabulky);
