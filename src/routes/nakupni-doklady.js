// Nákupní doklady: Vydané poptávky (Účetnictví → Poptávky → Vydané poptávky)
// a Přijaté nabídky (Účetnictví → Nabídky → Přijaté nabídky). Seznam se
// záložkami, založení z modálu, detail s úpravami tužkou, přílohy, smazání
// a „Vytvořit přijatou nabídku“ z vydané poptávky.
//
// Jádro (druhy, parser řádků, dotazy, zámky) je v src/nakupni-doklady.js.
// Obě agendy sdílejí obsluhu, cesty jsou ale zapsané doslova (strážce i test
// katalogu je hledají v registracích).
//
// Právo na agendu hlídá strážce matice podle cesty. Každá routa s :id nese
// v config druh dokladu, který id označuje; preHandler ověří, že doklad
// toho druhu existuje, jinak 404. Id přijaté nabídky pod adresou vydaných
// poptávek je tak nenalezené, ne doklad z jiné agendy.

import { randomBytes } from 'node:crypto';
import { getDb } from '../db.js';
import { rezimUprav } from '../upravy.js';
import { prazskeDatum, jenDatum } from '../prazsky-cas.js';
import { parametr, strankovani } from '../strankovani.js';
import { zalozka } from '../zalozky.js';
import { radek, typSouboru } from '../poptavky.js';
import { addAttachment, removeAttachment, deleteAttachment } from '../attachments.js';
import { firmaVRozsahu, jeOmezeny, vidiEshop, vRozsahu } from '../rozsah-eshopu.js';
import {
  DRUHY_NAKUPU, MENY, LIMITY_NAKUPU, PREKAZKY_NABIDKY_Z_POPTAVKY, PROC_NELZE_SMAZAT_NAKUP,
  konfiguraceNakupu, smiNakup, popisStavuNakupu, jePoPlatnostiNakupu, penize, mnozstvi,
  radkyNakupu, zapisRadkyNakupu, zapisUdalostNakupu, hlavickaNakupu,
  poctyZalozekNakupu, nakupPrehled, nakupDetail, nakupExistuje, zalozNakup,
  vytvorPrijatouNabidku, prekazkaSmazaniNakupu, smazNakup,
} from '../nakupni-doklady.js';

const VP = 'vydana_poptavka';
const PN = 'prijata_nabidka';

// Text hlášky nikdy nejde z adresy, jen kód.
const CHYBY = {
  __proto__: null,
  nazev: 'Vyplňte předmět.',
  dlouhe: 'Některý údaj je příliš dlouhý.',
  datum: 'Datum musí být skutečný kalendářní den.',
  mena: 'Vyberte měnu ze seznamu.',
  vyber: 'Výběr firmy, kontaktu nebo systému nemá platný tvar.',
  firma: 'Vybraná firma v CRM už není. Vyberte jinou, nebo nechte bez dodavatele.',
  system: 'Vybraný systém už neexistuje. Vyberte jiný, nebo SEIL.',
  stav: 'Tento stav nejde nastavit ručně.',
  polozky: 'Řádek musí mít kladný počet (nejvýš tři desetinná místa) a cenu nejvýš se dvěma desetinnými místy.',
  polozek: `Doklad může mít nejvýš ${LIMITY_NAKUPU.polozek} řádků.`,
  soubor: 'Vyberte aspoň jeden soubor.',
  pravoPoptavky: 'Přijatou nabídku z poptávky smí vytvořit jen ten, kdo má přístup k Vydaným poptávkám.',
  ...PREKAZKY_NABIDKY_Z_POPTAVKY,
};

const ULOZENO = {
  __proto__: null,
  1: 'Uloženo',
  zalozen: 'Založeno. Doplňte dodavatele, řádky a termín a uložte.',
  nabidka: 'Přijatá nabídka založena z poptávky. Doplňte ceny, platnost a číslo nabídky dodavatele.',
  nabidkaUz: 'K poptávce už přijatá nabídka je, otevřeli jsme ji.',
  prilohy: 'Přílohy nahrány',
  priloha: 'Příloha smazána',
};

/** Druh a cesta podle adresy routy (config.druh), pro preHandler. */
function druhRouty(request) {
  return request.routeOptions?.config?.druh ?? null;
}

export default async function nakupniDokladyRoutes(fastify) {
  const sql = getDb();

  // Každá routa s :id musí v config říct, jakého druhu je doklad v :id.
  // Chybějící druh je chyba v kódu, ne v adrese: raději 500 než doklad bez
  // kontroly druhu.
  fastify.addHook('preHandler', async (request, reply) => {
    const id = request.params?.id;
    if (id === undefined) return;
    const druh = druhRouty(request);
    if (!druh) throw new Error(`Routa ${request.routeOptions?.url} nemá v config druh nákupního dokladu`);
    // Právo druhu dřív než existence: kdo agendu nevidí, nesmí z 404 a 403
    // poznat, které id existuje (z-poptavky leží pod adresou druhé agendy).
    if (!smiNakup(request.user, druh)) {
      return reply.code(403).send(`Nemáte přístup k agendě ${konfiguraceNakupu(druh).seznam}.`);
    }
    if (!(await nakupExistuje(sql, druh, id))) {
      return reply.code(404).send(`${konfiguraceNakupu(druh).nazev} nenalezena`);
    }
  });

  const adresa = (druh, id, dotaz = '') =>
    `${konfiguraceNakupu(druh).cesta}/${encodeURIComponent(id)}${dotaz ? '?' + dotaz : ''}`;

  // Omezený na e-shopy (src/rozsah-eshopu.js) vybírá jen ze svých e-shopů
  // a firem, které k nim patří; doklad bez e-shopu nezaloží.
  const systemy = (user) => sql`SELECT id, name, active FROM shops WHERE ${vRozsahu(sql, user, sql`id`)} ORDER BY id`;
  const firmyKVyberu = (user) => sql`SELECT co.id, co.name, co.ico FROM crm_companies co WHERE ${firmaVRozsahu(sql, user)} ORDER BY co.name, co.id`;

  async function nactiFormular(request) {
    if (!request.isMultipart()) return { fields: request.body || {}, soubory: [] };
    const fields = {};
    const soubory = [];
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        const buf = await part.toBuffer();
        if (buf.length) soubory.push({ buf, mime: typSouboru(buf) || part.mimetype || 'application/octet-stream', originalName: part.filename });
      } else if (!(part.fieldname in fields)) {
        fields[part.fieldname] = part.value;
      }
    }
    return { fields, soubory };
  }

  /** Firma a systém z formuláře existují? Vrací null, nebo kód chyby. */
  async function overVyber(firmaId, systemId, user) {
    if (firmaId) {
      const [f] = await sql`SELECT 1 FROM crm_companies co WHERE co.id = ${firmaId} AND ${firmaVRozsahu(sql, user)}`;
      if (!f) return 'firma';
    }
    if (systemId) {
      const [s] = await sql`SELECT 1 FROM shops WHERE id = ${systemId}`;
      if (!s || !vidiEshop(user, systemId)) return 'system';
    } else if (jeOmezeny(user)) {
      return 'system';
    }
    return null;
  }

  // ── Seznam ───────────────────────────────────────────────────
  async function seznam(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const vychozi = cfg.zalozky[0][0];
    const vsechnySystemy = await systemy(request.user);
    const systemText = parametr(request.query.system);
    const system = systemText === 'seil' || vsechnySystemy.some(s => String(s.id) === systemText) ? systemText : '';
    const filtry = { q: parametr(request.query.q).slice(0, 200), system, uzivatel: request.user };
    const tab = zalozka(cfg.zalozky, parametr(request.query.tab));
    const pocty = await poctyZalozekNakupu(sql, druh, filtry);
    const strany = strankovani({
      cesta: cfg.cesta, query: request.query, celkem: pocty[tab], zachovat: ['q', 'system', 'tab'],
    });
    const [doklady, firmy] = await Promise.all([
      nakupPrehled(sql, druh, filtry, { zalozka: tab, limit: strany.naStranku, offset: strany.offset }),
      firmyKVyberu(request.user),
    ]);
    const kodChyby = parametr(request.query.error);
    return reply.view('pages/accounting/nakup.ejs', {
      pageTitle: cfg.seznam, currentPath: cfg.cesta,
      user: request.user, cfg, doklady, filtry, tab, pocty, strany, vychozi,
      systemy: vsechnySystemy, firmy, MENY, dnes: prazskeDatum(new Date()),
      smazano: parametr(request.query.smazano) === '1',
      error: CHYBY[kodChyby] || null,
      popisStavuNakupu, penize, jePoPlatnostiNakupu,
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/ucetnictvi/vydane-poptavky', (request, reply) => seznam(VP, request, reply));
  fastify.get('/ucetnictvi/prijate-nabidky', (request, reply) => seznam(PN, request, reply));

  // ── Založení z modálu seznamu ────────────────────────────────
  // Předmět je povinný, ostatní se doplní na detailu (otevře se v úpravách).
  async function vytvorit(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const b = request.body || {};
    const chyba = kod => reply.redirect(`${cfg.cesta}?error=${kod}`);
    const nazev = radek(b.nazev);
    if (!nazev) return chyba('nazev');
    if (nazev.length > LIMITY_NAKUPU.nazev) return chyba('dlouhe');
    const firmaId = parametr(b.firma);
    const systemText = parametr(b.system);
    if ((firmaId && !/^[\w-]{1,64}$/.test(firmaId)) || (systemText && !/^\d{1,9}$/.test(systemText))) return chyba('vyber');
    const shopId = systemText ? Number(systemText) : null;
    const terminText = parametr(b.termin);
    const termin = terminText ? jenDatum(terminText) : null;
    if (terminText && !termin) return chyba('datum');
    const mena = parametr(b.mena).toUpperCase() || 'CZK';
    if (!MENY.includes(mena)) return chyba('mena');
    const kodVyberu = await overVyber(firmaId, shopId, request.user);
    if (kodVyberu) return chyba(kodVyberu);

    const { id, cislo } = await zalozNakup(sql, druh, { nazev, firmaId: firmaId || null, shopId, termin, mena }, { uzivatelId: request.user.id });
    request.log.info({ nakup: id, cislo, druh, userId: request.user.id }, 'nákupní doklad založen');
    return reply.redirect(adresa(druh, id, 'upravit=1&saved=zalozen'));
  }

  fastify.post('/ucetnictvi/vydane-poptavky/vytvorit', (request, reply) => vytvorit(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/vytvorit', (request, reply) => vytvorit(PN, request, reply));

  // ── Detail ───────────────────────────────────────────────────
  async function detail(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const data = await nakupDetail(sql, druh, request.params.id);
    if (!data) return reply.code(404).send(`${cfg.nazev} nenalezena`);
    const d = data.doklad;
    const [vsechnySystemy, firmy, kontakty] = await Promise.all([
      systemy(request.user),
      firmyKVyberu(request.user),
      d.crm_company_id
        ? sql`SELECT id, first_name, last_name, email FROM crm_contacts WHERE company_id = ${d.crm_company_id} ORDER BY last_name, first_name, id`
        : [],
    ]);
    // Poptávka s nabídkou je Zodpovězená, dokud nabídka existuje: stav se
    // ručně nemění. Jinak stavy z cfg.rucne a ten současný.
    const stavZamceny = druh === VP && Boolean(d.navazany_id);
    const stavyKVyberu = cfg.stavy.filter(([k]) => cfg.rucne.includes(k) || k === d.stav);
    const kodChyby = parametr(request.query.error);
    const kodSmazani = parametr(request.query.smazatError);
    const prekazkaSmazani = prekazkaSmazaniNakupu(d, { maNabidku: stavZamceny });
    // Navázaný doklad druhé agendy: odkaz jen s jejím právem.
    const navazanyDruh = d.navazany_druh ?? null;
    const navazany = d.navazany_id ? {
      id: d.navazany_id, cislo: d.navazany_cislo, stav: d.navazany_stav, druh: navazanyDruh,
      nazev: konfiguraceNakupu(navazanyDruh).nazev,
      stavText: popisStavuNakupu(navazanyDruh, d.navazany_stav),
      url: smiNakup(request.user, navazanyDruh) ? adresa(navazanyDruh, d.navazany_id) : null,
      datum: d.navazany_datum, soucet: d.navazany_soucet, mena: d.navazany_mena,
    } : null;
    // „Vytvořit přijatou nabídku“ ukáže jen poptávka bez nabídky tomu, kdo smí do Přijatých nabídek.
    const vytvoritNabidku = druh === VP && !navazany && smiNakup(request.user, PN)
      ? { prekazka: d.stav === 'zrusena' ? PREKAZKY_NABIDKY_Z_POPTAVKY.zrusena : null }
      : null;

    return reply.view('pages/accounting/nakup-detail.ejs', {
      pageTitle: `${cfg.nazev} ${d.cislo}`, currentPath: cfg.cesta,
      user: request.user, cfg, ...data, systemy: vsechnySystemy, firmy, kontakty, MENY,
      stavZamceny, stavyKVyberu, navazany, vytvoritNabidku,
      prekazkaSmazani: prekazkaSmazani ? PROC_NELZE_SMAZAT_NAKUP[prekazkaSmazani] : null,
      chybaSmazani: PROC_NELZE_SMAZAT_NAKUP[kodSmazani] || null,
      poPlatnosti: jePoPlatnostiNakupu(d),
      popisStavuNakupu, penize, mnozstvi,
      ulozeno: ULOZENO[parametr(request.query.saved)] || null,
      error: CHYBY[kodChyby] || null,
      rezimUprav: rezimUprav(request.query),
    }, { layout: 'layouts/base.ejs' });
  }

  fastify.get('/ucetnictvi/vydane-poptavky/:id', { config: { druh: VP } }, (request, reply) => detail(VP, request, reply));
  fastify.get('/ucetnictvi/prijate-nabidky/:id', { config: { druh: PN } }, (request, reply) => detail(PN, request, reply));

  // ── Uložení (hlavička a řádky naráz) ─────────────────────────
  // Jeden režim úprav pro celý doklad. Doklad jde upravit v každém stavu
  // (evidence, nic se z něj neposílá). Stav: poptávka s nabídkou zůstává
  // Zodpovězená, jinak jen ruční stavy druhu nebo ten současný.
  async function ulozit(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const id = request.params.id;
    const b = request.body || {};
    const chyba = kod => reply.redirect(adresa(druh, id, `error=${kod}&upravit=1`));

    const radky = radkyNakupu(b, { sCenami: cfg.sCenami });
    if (radky.chyba) return chyba(radky.chyba);

    const vysledek = await sql.begin(async tx => {
      const [d] = await tx`SELECT * FROM nakupni_doklady WHERE id = ${id} AND druh = ${druh} FOR UPDATE`;
      if (!d) return { nenalezen: true };
      const hlavicka = hlavickaNakupu(b, druh, { puvodniMena: d.mena });
      if (hlavicka.chyba) return { chyba: hlavicka.chyba };
      const h = hlavicka.data;

      // Poptávka zamčená výš: nabídka k ní vzniká jen pod jejím zámkem.
      const [nabidka] = druh === VP ? await tx`SELECT 1 FROM nakupni_doklady WHERE predchozi_id = ${d.id}` : [null];
      let stav = h.stav || d.stav;
      if (nabidka) stav = d.stav;
      else if (stav !== d.stav && !cfg.rucne.includes(stav)) return { chyba: 'stav' };

      if (h.firma && h.firma !== d.crm_company_id) {
        const [f] = await tx`SELECT 1 FROM crm_companies co WHERE co.id = ${h.firma} AND ${firmaVRozsahu(tx, request.user)}`;
        if (!f) return { chyba: 'firma' };
      }
      if (h.system !== null && h.system !== d.shop_id) {
        const [s] = await tx`SELECT 1 FROM shops WHERE id = ${h.system}`;
        if (!s || !vidiEshop(request.user, h.system)) return { chyba: 'system' };
      }
      // Omezený doklad nepřesune mimo svůj rozsah ani do SEIL bez e-shopu.
      if (!vidiEshop(request.user, h.system)) return { chyba: 'system' };
      // Kontakt beze změny zůstane i z jiné firmy (starší vazba), pokud se
      // nezměnila firma. Nový kontakt musí patřit vybrané firmě. Bez firmy
      // není ani kontakt.
      let kontakt = h.kontakt;
      if (!h.firma) kontakt = null;
      else if (kontakt && !(kontakt === d.crm_contact_id && h.firma === d.crm_company_id)) {
        const [k] = await tx`SELECT 1 FROM crm_contacts WHERE id = ${kontakt} AND company_id = ${h.firma}`;
        if (!k) kontakt = null;
      }

      await tx`
        UPDATE nakupni_doklady SET ${tx({
          nazev: h.nazev, datum: h.datum, [cfg.termin]: h[cfg.termin], mena: h.mena, text: h.text, poznamka: h.poznamka,
          ...(cfg.sCenami ? { cislo_dodavatele: h.cislo_dodavatele, ceny_s_dph: h.ceny_s_dph } : {}),
          crm_company_id: h.firma, crm_contact_id: kontakt, shop_id: h.system, stav,
          modified_by: request.user.id,
        })}, modified_at = NOW()
         WHERE id = ${d.id}
      `;
      await zapisRadkyNakupu(tx, d.id, radky.polozky);
      if (stav !== d.stav) {
        await zapisUdalostNakupu(tx, d.id, 'stav', `${popisStavuNakupu(druh, d.stav)} → ${popisStavuNakupu(druh, stav)}`,
          { z: d.stav, na: stav }, request.user.id);
      }
      return { ok: true };
    });
    if (vysledek.nenalezen) return reply.code(404).send(`${cfg.nazev} nenalezena`);
    if (vysledek.chyba) return chyba(vysledek.chyba);
    return reply.redirect(adresa(druh, id, 'saved=1'));
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id', { config: { druh: VP } }, (request, reply) => ulozit(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id', { config: { druh: PN } }, (request, reply) => ulozit(PN, request, reply));

  // ── Přílohy ──────────────────────────────────────────────────
  // Soubor pod náhodným jménem: /media/ i /doklady/soubor/ ho vydají podle
  // jména každému přihlášenému, ceník dodavatele se nesmí dát uhodnout.
  async function nahratPrilohy(druh, request, reply) {
    const id = request.params.id;
    const { soubory } = await nactiFormular(request);
    if (!soubory.length) return reply.redirect(adresa(druh, id, 'error=soubor') + '#prilohy');
    let ulozeno = 0;
    for (const s of soubory) {
      try {
        await addAttachment(sql, 'nakupni_doklad', id, {
          ...s, baseName: `nakup-${randomBytes(8).toString('hex')}`,
          uploadedBy: request.user.id, archive: false, log: request.log,
        });
        ulozeno++;
      } catch (err) {
        request.log.error({ err, nakup: id }, 'přílohu nákupního dokladu se nepodařilo uložit');
      }
    }
    if (ulozeno) {
      await zapisUdalostNakupu(sql, id, 'priloha', ulozeno === 1 ? 'Nahrána příloha' : `Nahráno příloh: ${ulozeno}`,
        { pocet: ulozeno }, request.user.id);
    }
    return reply.redirect(adresa(druh, id, 'saved=prilohy') + '#prilohy');
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id/prilohy', { config: { druh: VP } }, (request, reply) => nahratPrilohy(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id/prilohy', { config: { druh: PN } }, (request, reply) => nahratPrilohy(PN, request, reply));

  async function smazatPrilohu(druh, request, reply) {
    const id = request.params.id;
    const pid = Number(request.params.pid);
    if (!Number.isInteger(pid) || pid <= 0) return reply.code(400).send('Neplatné ID přílohy.');
    const [priloha] = await sql`SELECT id, original_name FROM attachments WHERE id = ${pid} AND nakupni_doklad_id = ${id}`;
    if (!priloha) return reply.code(404).send('Příloha nenalezena');
    await removeAttachment(sql, pid);
    await zapisUdalostNakupu(sql, id, 'priloha', `Smazána příloha ${priloha.original_name}`, { prilohaId: pid }, request.user.id);
    request.log.info({ nakup: id, prilohaId: pid, userId: request.user.id }, 'příloha nákupního dokladu smazána');
    return reply.redirect(adresa(druh, id, 'saved=priloha') + '#prilohy');
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id/prilohy/:pid/smazat', { config: { druh: VP } }, (request, reply) => smazatPrilohu(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id/prilohy/:pid/smazat', { config: { druh: PN } }, (request, reply) => smazatPrilohu(PN, request, reply));

  // ── Smazání ──────────────────────────────────────────────────
  // Poptávka jen bez nabídky, nabídka jen ve stavu Nová (poptávka se pak
  // vrátí na Odeslanou). Soubory příloh až po úspěšném zápisu.
  async function smazat(druh, request, reply) {
    const cfg = konfiguraceNakupu(druh);
    const id = request.params.id;
    const v = await smazNakup(sql, druh, id, { uzivatelId: request.user.id });
    if (!v) return reply.code(404).send(`${cfg.nazev} nenalezena`);
    if (v.prekazka) return reply.redirect(adresa(druh, id, `smazatError=${v.prekazka}`) + '#smazani');
    for (const cesta of v.soubory) await deleteAttachment(cesta);
    request.log.info({ nakup: id, cislo: v.d.cislo, druh, priloh: v.priloh, userId: request.user.id }, 'nákupní doklad smazán');
    return reply.redirect(`${cfg.cesta}?smazano=1`);
  }

  fastify.post('/ucetnictvi/vydane-poptavky/:id/smazat', { config: { druh: VP } }, (request, reply) => smazat(VP, request, reply));
  fastify.post('/ucetnictvi/prijate-nabidky/:id/smazat', { config: { druh: PN } }, (request, reply) => smazat(PN, request, reply));

  // ── Vytvořit přijatou nabídku z vydané poptávky ──────────────
  // Pod adresou přijatých nabídek: strážce hlídá právo Přijaté nabídky. Routa
  // poptávku čte a zamyká, proto navíc chce právo Vydané poptávky. :id je
  // id poptávky (config druh), preHandler ji ověří.
  fastify.post('/ucetnictvi/prijate-nabidky/z-poptavky/:id', { config: { druh: VP } }, async (request, reply) => {
    const poptavkaId = request.params.id;
    if (!smiNakup(request.user, VP)) return reply.code(403).send(CHYBY.pravoPoptavky);
    const v = await vytvorPrijatouNabidku(sql, poptavkaId, { uzivatelId: request.user.id });
    if (v.nenalezena) return reply.code(404).send(`${DRUHY_NAKUPU[VP].nazev} nenalezena`);
    if (v.chyba) return reply.redirect(adresa(VP, poptavkaId, `error=${v.chyba}`) + '#navazane');
    if (!v.existovala) request.log.info({ nakup: v.id, cislo: v.cislo, poptavka: poptavkaId, userId: request.user.id }, 'přijatá nabídka z poptávky');
    return reply.redirect(adresa(PN, v.id, v.existovala ? 'saved=nabidkaUz' : 'upravit=1&saved=nabidka'));
  });
}
