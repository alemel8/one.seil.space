// Naposledy otevřené stránky: dlaždice rychlého přístupu na domovské stránce.
//
// Rozhodnutí majitele 14. 12. 2026: rychlé odkazy na domovské stránce byly
// pevný výčet (Účtenky, Coolify, Trade SEIL, Claude Console) a člověk
// s menšími právy (Ondřej Šindel) v nich viděl i místa, kam nesmí. Místo
// nich jsou dlaždice ze stránek, které člověk sám naposledy otevřel,
// tolik, kolik se jich vejde na jeden řádek (POCET_DLAZDIC, domov.css).
//
// Stránka je to, co svítí v levém menu (src/menu.js): list katalogu
// přístupů nebo odkaz menu s vlastní adresou (Zálohové faktury). Detail
// záznamu patří ke svému seznamu (/ucetnictvi/prijate-faktury/<id> jsou
// Přijaté faktury). Adresa mimo menu se počítá ke své položce katalogu:
// Trade SEIL, vedlejší adresy z extraPaths (/crm/smlouvy → Firmy).
// Domovská stránka sama dlaždicí není, profil a hledání v katalogu nejsou.
//
// Zápis: po zobrazení stránky prohlížečem (GET, 200, HTML, ne fetch)
// v src/server.js, jeden řádek na člověka a stránku (user_naposledy,
// migrace 091). Práva se hlídají při čtení, ne při zápisu: kdo o právo
// přijde, dlaždici hned ztratí, a kdo ho dostane zpátky, najde ji znovu.

import { ACCESS_SECTIONS, druhUzlu, isAllowed, matchAccessItem } from './access.js';
import { ikonaSekce } from './ikony-sekci.js';
import { sestavMenu } from './menu.js';

/** Dlaždic je tolik, kolik má řádek .dod na široké obrazovce (domov.css). */
export const POCET_DLAZDIC = 4;

/**
 * Stránky, které můžou být dlaždicí: klíč → { klic, pravo, nazev, popis,
 * href, sekce }. Popis je sekce, u Účetnictví i se skupinou (Faktury);
 * u samostatné sekce (Projekty) by opakoval název, proto prázdný.
 */
const STRANKY = new Map();
for (const section of ACCESS_SECTIONS) {
  const pridej = (uzel, skupina) => {
    const druh = druhUzlu(uzel);
    if (druh === 'skupina') {
      for (const vnitrni of uzel.items) pridej(vnitrni, uzel.label);
      return;
    }
    if (druh !== 'list' && druh !== 'odkaz') return;
    const klic = druh === 'odkaz' ? uzel.odkaz : uzel.key;
    if (klic === 'home.prehled') return;
    const popis = [section.label, skupina].filter(Boolean).join(' · ');
    STRANKY.set(klic, {
      klic,
      pravo: druh === 'odkaz' ? uzel.pravo : uzel.key,
      nazev: uzel.label,
      popis: popis === uzel.label ? '' : popis,
      href: uzel.path,
      sekce: section.key,
    });
  };
  for (const uzel of section.strom ?? section.items) pridej(uzel, null);
}

/**
 * Klíč stránky, ke které adresa patří, nebo null (domovská stránka, profil,
 * hledání, API). Napřed stránka, která pro člověka svítí v menu (stránka
 * schovaná pod jinou svítí jako ta druhá, src/menu.js), jinak položka
 * katalogu podle adresy včetně extraPaths.
 * @param {object} user  request.user
 * @param {string} url   request.url, smí nést ?… a #…
 */
export function strankaAdresy(user, url) {
  const klic = sestavMenu(user, url).aktivniKlic ?? matchAccessItem(url)?.key ?? null;
  return klic && STRANKY.has(klic) ? klic : null;
}

/**
 * Patří odpověď mezi otevřené stránky? Jen celá stránka HTML, kterou si
 * prohlížeč načetl jako dokument: fetch() z prohlížeče posílá
 * Sec-Fetch-Dest: empty, iframe náhledu iframe. Bez hlavičky (starší
 * prohlížeč, testy) se počítá.
 */
export function jeZobrazeniStranky({ method, statusCode, contentType, secFetchDest }) {
  if (method !== 'GET' || statusCode !== 200) return false;
  if (!String(contentType ?? '').startsWith('text/html')) return false;
  return !secFetchDest || secFetchDest === 'document';
}

/** Zapíše otevření stránky (klíč ze strankaAdresy). */
export async function zapamatujStranku(sql, userId, stranka) {
  await sql`
    INSERT INTO user_naposledy (user_id, stranka) VALUES (${userId}, ${stranka})
    ON CONFLICT (user_id, stranka) DO UPDATE SET otevreno = NOW()
  `;
}

/** Smí uživatel právo? Jako menu: user.can, bez něj isAllowed; výjimka = ne. */
function smi(user, pravo) {
  try {
    return Boolean(typeof user?.can === 'function' ? user.can(pravo) : isAllowed(user, pravo));
  } catch {
    return false;
  }
}

/**
 * Dlaždice z klíčů stránek od nejnovější: jen známé stránky, které člověk
 * teď smí, nejvýš `pocet`.
 * @returns {Array<{ href, nazev, popis, sekce, ikona }>}
 */
export function vyberDlazdice(user, klice, pocet = POCET_DLAZDIC) {
  const dlazdice = [];
  for (const klic of klice) {
    const s = STRANKY.get(klic);
    if (!s || !smi(user, s.pravo)) continue;
    dlazdice.push({ href: s.href, nazev: s.nazev, popis: s.popis, sekce: s.sekce, ikona: ikonaSekce(s.sekce) });
    if (dlazdice.length >= pocet) break;
  }
  return dlazdice;
}

/** Dlaždice naposledy otevřených stránek přihlášeného člověka. */
export async function naposledyOtevrene(sql, user, pocet = POCET_DLAZDIC) {
  if (!user?.id) return [];
  const radky = await sql`
    SELECT stranka FROM user_naposledy WHERE user_id = ${user.id} ORDER BY otevreno DESC, stranka
  `;
  return vyberDlazdice(user, radky.map(r => r.stranka), pocet);
}
