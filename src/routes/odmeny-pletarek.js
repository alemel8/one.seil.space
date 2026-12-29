// Účetnictví → Odměny pletařkám: přehled, schválení, přiřazení faktury, zápis
// už zaplacené odměny a detail s QR kódem k zaplacení.
//
// Pravidla a zápisy jsou v src/pletarky-odmeny.js, co stránky čtou navíc,
// v src/odmeny-prehled.js. Tady je jen to, co patří k obrazovkám: co přišlo
// z formuláře, hláška a kam dál.
//
// Právo ucetnictvi.odmeny-pletarek, předem vypnuté i správci, hlídá strážce
// matice podle cesty (src/access.js). Detail má v adrese veřejné ID odměny
// (src/verejne-adresy.js), schválení číslo oslovení, protože odměna ještě není.
//
// ## Dvakrát, ze staré stránky, po návratu zpět
//
// Formulář nese, co na stránce bylo: verzi údajů, druh dokladu, IČO, cenu,
// částku faktury, den platby, verzi nesouhlasu. Když se to mezitím změnilo,
// nezapíše se nic a stránka se ukáže znovu s dnešními údaji. Druhé odeslání
// najde odměnu hotovou a skončí na jejím detailu. Stránky se neukládají
// (no-store): po návratu zpět se načtou znovu a zaplacená odměna neukáže starý
// QR kód.
//
// Údaje k výplatě jsou jen na stránce schválení, číslo účtu i na detailu, ale
// jen dokud se podle něj má platit. Do adresy, hlášky ani do logu nejdou.

import path from 'node:path';
import { getDb } from '../db.js';
import { MEDIA_DIR, attachmentMissing, mimeForFile } from '../attachments.js';
import { ctiUcet, konecUctu } from '../cislo-uctu.js';
import { prazskeDatum } from '../prazsky-cas.js';
import { parametr } from '../strankovani.js';
import { PRAVO_POPTAVKY, poptavkaViditelna } from '../poptavky.js';
import { qrPlatbaDataUri } from '../qr-platba.js';
import { fakturaDo } from '../pletarky-vyplata.js';
import { jmenoPletarky } from '../pletarky-zakazky.js';
import { VETY_ZIVNOSTI } from '../pletarky-zivnost.js';
import {
  bezOdmeny, dokladOdesel, dokoncitDoklad, nabidkaDokladu, podkladySchvaleni, priraditFakturu, procOdmenaNejde, schvalitOdmenu,
  uzVyplaceno, vyriditNesouhlas, vzitPlatbuZpet, zapsatPlatbu, zrusitOdmenu,
} from '../pletarky-odmeny.js';
import {
  VETY_NEPLATIT, coSOdmenou, datum, kc, nactiOdmenu, odkazDoBanky, odmenyKVyplate, pevne, platbyNavic, platbyZaZrusene, procNeplatit, ukonceneOdmeny,
  vetaJinehoUctu, vetaPlateb, vetaPlatebZaZrusene, vetaPrehledu, vyplaceneOdmeny, zakazkyKeSchvaleni, zaplaceneSNesouhlasem, zpravaPlatby,
} from '../odmeny-prehled.js';
import { posliSoubor } from './documents.js';

const CESTA = '/ucetnictvi/odmeny-pletarek';
/** Detail odměny (veřejné ID nebo id) s kódem hlášky. */
const adresa = (id, dotaz = '') => `${CESTA}/${encodeURIComponent(id)}${dotaz && `?${dotaz}`}`;
const adresaSchvaleni = (osloveniId, zbytek = '') => `${CESTA}/schvalit/${osloveniId}${zbytek}`;

/** Co je u pole špatně, podle kódu ze zápisu. */
const CHYBY_POLI = Object.freeze({
  castka: { povinne: 'Napište částku v korunách.', neplatne: 'Částku napište v celých korunách, třeba 800.', 'mimo-rozsah': 'Tahle částka je mimo rozsah. Zkontrolujte ji.' },
  naUcet: { povinne: 'Napište, kolik pletařka dostala.', neplatne: 'Částku napište v korunách, třeba 800 nebo 800,50.' },
  bezDph: { povinne: 'Napište, kolik z toho je bez DPH.', neplatne: 'Částka bez DPH musí být v korunách a nejvýš tolik, kolik pletařka dostala.' },
  duvod: { povinne: 'Napište důvod.', neplatne: 'Napište důvod jako text.', dlouhe: 'Důvod je moc dlouhý, zkraťte ho na 500 znaků.' },
  dne: { povinne: 'Vyplňte den.', neplatne: 'Vyplňte skutečný den, nejpozději dnešní.' },
});

/** Čím se vysvětlí zakázka, kterou teď schválit nejde: kód z coSOdmenou() → důvod pro procOdmenaNejde(). */
const PROC_NEJDE = Object.freeze({ predani: 'chybi', udaje: 'chybi', ceka: 'brzy', platce: 'platce-dph' });

/** Druh dokladu do jména staženého souboru. */
const SOUBORY = Object.freeze({ doklad: 'Doklad-o-odmene', vyuctovani: 'Vyuctovani', faktura: 'Faktura' });

/** Chyby akcí bez formuláře, kód z ?error=. Věty jsou ze zápisu odměny. */
const CHYBY = {
  __proto__: null,
  bezi: procOdmenaNejde({ chyba: 'bezi' }),
  ...Object.fromEntries(['zmeneno', 'stav', 'drive', 'nesouhlas'].map((duvod) => [duvod, procOdmenaNejde({ chyba: 'konflikt', duvod })])),
  neodeslano: 'Doklad se ani teď nepodařilo odeslat. Zkuste to za chvíli, nebo ho pošlete pletařce sami.',
  pdf: 'PDF se nepodařilo vytvořit. Zkuste to za chvíli znovu.',
};

/**
 * Hláška po zápisu, kód z ?saved=: [tón, text], nebo null. Adresu jde otevřít
 * kdykoli později, řekne proto jen to, co u odměny pořád platí.
 */
function hlaska(kod, odm) {
  const plati = odm.stav === 'schvalena';
  const zrusena = odm.stav === 'storno';
  const odeslani = {
    odesel: 'Doklad pletařce odešel e-mailem.', posila: 'Doklad se pletařce právě posílá.', mozna: 'E-mail s dokladem možná neodešel, podívejte se níž.',
    neodesel: 'E-mail s dokladem ale neodešel, podívejte se níž.',
  }[odm.odeslani];
  const uz = odm.stav === 'neni' ? 'Tahle zakázka už je zapsaná bez odměny.' : plati && `Odměna za tuhle zakázku už je ${odm.zaplaceno ? 'vyplacená' : 'schválená'}.`;
  switch (kod) {
    case 'schvaleno': return plati && ['ok', `Odměna je schválená. ${odeslani ?? ''}`.trim()];
    case 'prirazeno': return plati && ['ok', 'Faktura je přiřazená a odměna schválená. Pletařce se nic neposílalo.'];
    case 'vyplaceno': return plati && ['ok', 'Odměna je zapsaná jako vyplacená. Nic se neplatí ani neposílá.'];
    case 'bez': return odm.stav === 'neni' && ['ok', 'Zapsáno, zakázka je bez odměny.'];
    case 'uz': return uz && ['info', `${uz} Podruhé se nic nezapsalo.`];
    case 'vyrizeno': return plati && ['ok', 'Zapsáno, doklad platí.'];
    case 'jinak': return plati && odm.zaplaceno && ['ok', 'Zapsáno, odměna je zaplacená.'];
    case 'zpet': return plati && odm.vyplaceno_dne === null && ['ok', odm.zaplaceno ? 'Vráceno. Odměna je dál vyplacená, platí podle platby v bance.' : 'Vráceno, odměna je zase k zaplacení.'];
    case 'odeslano': return odm.odeslani === 'odesel' && ['ok', 'Doklad pletařce odešel e-mailem.'];
    case 'odeslano-driv': return odm.odeslani === 'odesel' && ['info', 'Doklad pletařce odešel už dřív, znovu se neposílal.'];
    case 'pdf': return ['ok', 'PDF dokladu je vytvořené. E-mail se neposílal.'];
    case 'zruseno': return zrusena && ['ok', 'Zrušeno. Pletařce se nic neposílalo.'];
    case 'zruseno-email': return zrusena && ['ok', 'Doklad je zrušený. Pletařce odešel e-mail, že neplatí.'];
    case 'zruseno-bez-emailu': return zrusena && ['varovani', `Doklad je zrušený, ale e-mail pletařce neodešel. Napište jí, že doklad ${odm.cislo} neplatí.`];
    case 'zruseno-driv': return zrusena && ['info', 'Zrušené už to bylo dřív, nic dalšího se nestalo.'];
    default: return null;
  }
}

/**
 * Doklad dokončí hned po schválení. Spadnout nesmí: odměna už schválená je
 * a chyba 500 by sváděla schválit ji znovu. Na detailu je vidět, že doklad
 * neodešel, a zkusí to i plánovač.
 */
async function dokonci(sql, id, volby) {
  try {
    return await dokoncitDoklad(sql, id, volby);
  } catch (err) {
    volby.log?.error?.({ odmena: Number(id), chyba: err?.code || err?.name }, 'Doklad odměny pletařky se nepodařilo dokončit');
    return { chyba: 'neodeslano' };
  }
}

export default async function odmenyPletarekRoutes(fastify) {
  const sql = getDb();

  const stranka = (request, reply, sablona, nadpis, data) => reply.header('Cache-Control', 'no-store').view(`pages/accounting/${sablona}.ejs`, {
    pageTitle: nadpis, currentPath: CESTA, user: request.user, kc, ceskeDatum: datum, dnes: prazskeDatum(new Date()), ...data,
  }, { layout: 'layouts/base.ejs' });

  /** Kam smí odkaz na zakázku: jen kdo poptávku vidí, jinak ''. */
  const odkazZakazky = async (request, poptavkaId) => (request.user.can(PRAVO_POPTAVKY) && await poptavkaViditelna(sql, request.user, poptavkaId)
    ? `/ucetnictvi/poptavky/${encodeURIComponent(poptavkaId)}#pletarky` : '');
  const odkazKarty = (request, pletarkaId) => (request.user.can('crm.pletarky') ? `/crm/pletarky/${encodeURIComponent(pletarkaId)}` : '');
  /** Upozornění na platby v bance: věta a odkaz, který vidí jen ten, kdo smí do Banky. Bez věty null. */
  const upozorneniNaPlatby = (request, platby, text) => text && { text, odkaz: request.user.can('ucetnictvi.banka') ? odkazDoBanky(platby) : '' };
  /** Totéž za zrušené odměny zakázky, u nové odměny a při jejím schválení. */
  async function platbyZrusenych(request, osloveniId) {
    const platby = await platbyZaZrusene(sql, osloveniId);
    return upozorneniNaPlatby(request, platby, vetaPlatebZaZrusene(platby));
  }

  // ── Přehled ────────────────────────────────────────────────

  fastify.get('/ucetnictvi/odmeny-pletarek', async (request, reply) => {
    const dnes = prazskeDatum(new Date());
    const [kSchvaleni, kVyplate, vyplacene, ukoncene, nesouhlasy] = await Promise.all([
      zakazkyKeSchvaleni(sql, dnes), odmenyKVyplate(sql), vyplaceneOdmeny(sql, { rok: Number(parametr(request.query.rok)) }), ukonceneOdmeny(sql), zaplaceneSNesouhlasem(sql),
    ]);
    return stranka(request, reply, 'odmeny-pletarek', 'Odměny pletařkám', {
      kSchvaleni, kVyplate, vyplacene, ukoncene, nesouhlasy, veta: vetaPrehledu({ kSchvaleni, kVyplate, dnes }), VETY_NEPLATIT,
    });
  });

  // ── Schválení ──────────────────────────────────────────────

  /**
   * Zakázka pro stránku schválení a obě stránky s doklady, s tím, co potřebují
   * všechny. Když ji není o čem ukázat, odpoví a vrátí null: zakázka není, nebo
   * už odměnu má (i zapsaná jako „bez odměny“).
   */
  async function podklady(request, reply) {
    const p = await podkladySchvaleni(sql, request.params.osloveniId);
    if (!p) { reply.callNotFound(); return null; }
    if (p.z.odmena) { reply.redirect(adresa(p.z.odmena.public_id, 'saved=uz')); return null; }
    const [jmenoUctu, zakazka] = await Promise.all([jmenoPletarky(sql, p.z.pletarka_id), odkazZakazky(request, p.z.poptavka_id)]);
    return {
      ...p, co: coSOdmenou(p, prazskeDatum(new Date())), jmeno: p.udaje.jmeno || jmenoUctu, jmenoUctu,
      odkazy: { zakazka, karta: odkazKarty(request, p.z.pletarka_id), schvaleni: adresaSchvaleni(p.z.osloveni_id) },
    };
  }

  /** Stránka schválení. `poChybe` = formulář, který neprošel: { co, chyba, hodnoty, chyby }. */
  async function vykresliSchvaleni(request, reply, poChybe = null) {
    const p = await podklady(request, reply);
    if (!p) return reply;
    if (poChybe) reply.code(422);
    const zivnost = p.ares?.veta;
    return stranka(request, reply, 'odmena-schvaleni', 'Schválit odměnu', {
      p, poChybe, CHYBY_POLI, fakturaDo: fakturaDo(p.z),
      // Účty se můžou lišit jen předčíslím, konec by potom vypadal stejně.
      stejnyKonec: p.ucetPosledne !== null && konecUctu(ctiUcet(p.udaje.ucet)) === p.ucetPosledne,
      zivnost: zivnost ? `${zivnost} ${zivnost === VETY_ZIVNOSTI.nezjisteno ? 'Schválit jde i tak.' : 'Než schválíte, zeptejte se na to pletařky.'}` : '',
      proc: PROC_NEJDE[p.co] ? pevne(procOdmenaNejde({
        chyba: 'konflikt', duvod: PROC_NEJDE[p.co], chybi: p.chybi.filter((pole) => pole !== 'faktura'), schvalitOd: p.schvalitOd,
      })) : '',
      platbyZrusenych: await platbyZrusenych(request, p.z.osloveni_id),
    });
  }

  /** Zápis nové odměny neprošel: druhé odeslání skončí na detailu té, která už je, jinak se stránka ukáže znovu. */
  function novaNeprosla(reply, v, znovu) {
    if (v.chyba === 'nenalezeno') return reply.callNotFound();
    if (v.duvod === 'odmena') return reply.redirect(adresa(v.odmena.publicId, 'saved=uz'));
    return znovu({ chyba: procOdmenaNejde(v), chyby: v.chyby ?? {} });
  }

  fastify.get(`${CESTA}/schvalit/:osloveniId`, async (request, reply) => vykresliSchvaleni(request, reply));

  fastify.post(`${CESTA}/schvalit/:osloveniId`, async (request, reply) => {
    const b = request.body || {};
    // Domluvená cena přijde v poli `cena` tak, jak byla na stránce, jiná částka v `castka` i s důvodem.
    const domluvena = b.cena !== undefined;
    const hodnoty = { castka: parametr(b.castka), duvod: parametr(b.duvod) };
    const v = await schvalitOdmenu(sql, {
      osloveniId: request.params.osloveniId, castka: domluvena ? b.cena : b.castka, duvod: domluvena ? '' : b.duvod,
      druh: b.druh, zmeneno: String(b.zmeneno ?? ''), ico: String(b.ico ?? ''), uzivatelId: request.user.id, log: request.log,
    });
    if (v.ok) {
      await dokonci(sql, v.id, { uzivatelId: request.user.id, log: request.log });
      return reply.redirect(adresa(v.publicId, 'saved=schvaleno'));
    }
    // Bez vlastní částky není co opravovat: domluvená cena se od zobrazení stránky změnila.
    const proc = domluvena && v.chyba === 'neplatna-data' ? { chyba: 'konflikt', duvod: 'zmeneno' } : v;
    return novaNeprosla(reply, proc, (chyba) => vykresliSchvaleni(request, reply, { co: domluvena ? 'cena' : 'jina', hodnoty, ...chyba }));
  });

  fastify.post(`${CESTA}/schvalit/:osloveniId/bez-odmeny`, async (request, reply) => {
    const b = request.body || {};
    const v = await bezOdmeny(sql, { osloveniId: request.params.osloveniId, duvod: b.duvod, uzivatelId: request.user.id, log: request.log });
    if (v.ok) return reply.redirect(adresa(v.publicId, 'saved=bez'));
    return novaNeprosla(reply, v, (chyba) => vykresliSchvaleni(request, reply, { co: 'bez', hodnoty: { duvod: parametr(b.duvod) }, ...chyba }));
  });

  // ── Přiřadit fakturu, Už vyplaceno ─────────────────────────

  /**
   * Výběr dokladu k odměně. `ucel` = 'faktura' (faktura, podle které se teprve
   * zaplatí) nebo 'vyplaceno' (doklad, kterým už zaplacená je). `poChybe` =
   * formulář, který neprošel: { doklad ('typ:id'), chyba, hodnoty, chyby }.
   */
  async function vykresliDoklady(request, reply, ucel, { hledat = parametr(request.query.hledat), poChybe = null } = {}) {
    const p = await podklady(request, reply);
    if (!p) return reply;
    const vyplaceno = ucel === 'vyplaceno';
    const dnes = prazskeDatum(new Date());
    // Co brání jen přiřazení faktury: k ní stačí číslo účtu, jméno a adresu nese sama. Už vyplaceno chce jen nárok.
    const chybi = [!p.udaje.ucet && 'ucet', !p.schvalitOd && 'predani'].filter(Boolean);
    const prekazka = !p.narok ? { duvod: 'narok' } : vyplaceno ? null
      : !p.z.ico ? { duvod: 'bez-ico' } : chybi.length ? { duvod: 'chybi', chybi } : p.schvalitOd > dnes ? { duvod: 'brzy', schvalitOd: p.schvalitOd } : null;
    if (poChybe) reply.code(422);
    return stranka(request, reply, 'odmena-doklady', vyplaceno ? 'Už vyplaceno' : 'Přiřadit fakturu', {
      p, ucel, hledat, poChybe, CHYBY_POLI, NEUHRAZENA: procOdmenaNejde({ chyba: 'konflikt', duvod: 'neuhrazena' }), UHRAZENA: procOdmenaNejde({ chyba: 'konflikt', duvod: 'uhrazena' }),
      doklady: prekazka ? [] : await nabidkaDokladu(sql, p.z.osloveni_id, { uctenky: vyplaceno, hledat }),
      prekazka: prekazka && pevne(procOdmenaNejde({ chyba: 'konflikt', ...prekazka })),
      smi: { faktura: request.user.can('ucetnictvi.prijate-faktury'), uctenka: request.user.can('ucetnictvi.uctenky') },
    });
  }

  fastify.get(`${CESTA}/schvalit/:osloveniId/faktura`, async (request, reply) => vykresliDoklady(request, reply, 'faktura'));

  fastify.post(`${CESTA}/schvalit/:osloveniId/faktura`, async (request, reply) => {
    const b = request.body || {};
    const invoiceId = parametr(b.id);
    const v = await priraditFakturu(sql, {
      osloveniId: request.params.osloveniId, invoiceId, potvrzeno: b.potvrzeno === '1', duvod: b.duvod, celkem: b.celkem, rozdily: b.rozdily,
      zmeneno: String(b.zmeneno ?? ''), uzivatelId: request.user.id, log: request.log,
    });
    if (v.ok) return reply.redirect(adresa(v.publicId, 'saved=prirazeno'));
    return novaNeprosla(reply, v, (chyba) => vykresliDoklady(request, reply, 'faktura', {
      hledat: parametr(b.hledat), poChybe: { doklad: `faktura:${invoiceId}`, hodnoty: { duvod: parametr(b.duvod) }, ...chyba },
    }));
  });

  fastify.get(`${CESTA}/schvalit/:osloveniId/vyplaceno`, async (request, reply) => vykresliDoklady(request, reply, 'vyplaceno'));

  fastify.post(`${CESTA}/schvalit/:osloveniId/vyplaceno`, async (request, reply) => {
    const b = request.body || {};
    const [typ, id] = [parametr(b.typ), parametr(b.id)];
    const v = await uzVyplaceno(sql, {
      osloveniId: request.params.osloveniId, receiptId: typ === 'uctenka' ? id : null, invoiceId: typ === 'faktura' ? id : null,
      // Doklad bez DPH má na stránce jediné pole, částka bez DPH je tatáž.
      castka: b.castka ?? b.k_vyplate, kVyplate: b.k_vyplate, vyplacenoDne: b.dne, uzivatelId: request.user.id, log: request.log,
    });
    if (v.ok) return reply.redirect(adresa(v.publicId, 'saved=vyplaceno'));
    return novaNeprosla(reply, v, (chyba) => vykresliDoklady(request, reply, 'vyplaceno', {
      hledat: parametr(b.hledat),
      poChybe: { doklad: `${typ}:${id}`, hodnoty: { castka: parametr(b.castka), k_vyplate: parametr(b.k_vyplate), dne: parametr(b.dne) }, ...chyba },
    }));
  });

  // ── Detail ─────────────────────────────────────────────────

  /** Detail odměny. `poChybe` = formulář, který neprošel: { co, chyba, hodnoty, chyby }. */
  async function vykresliDetail(request, reply, poChybe = null) {
    const odmena = await nactiOdmenu(sql, request.params.id);
    if (!odmena) return reply.callNotFound();
    const { prijemce, protiucet, soubor, ...odm } = odmena;
    const kZaplaceni = odm.stav === 'schvalena' && !odm.zaplaceno;
    const [navic, zaZrusene, zakazka] = await Promise.all([
      platbyNavic(sql, odm.id), kZaplaceni ? platbyZrusenych(request, odm.osloveni_id) : null, odkazZakazky(request, odm.poptavka_id),
    ]);
    const neplatit = kZaplaceni ? procNeplatit({ ...odm, platba_v_bance: navic.length > 0 || zaZrusene !== null }) : [];
    // Účet a QR kód dostane šablona, jen když se podle nich platit smí. Na jiný účet nebo podruhé se platit nesmí.
    const platba = kZaplaceni && !neplatit.some((kod) => kod === 'ucet' || kod === 'zaplacena') ? {
      ucet: prijemce.ucet, vs: odm.vs, zprava: zpravaPlatby(odm),
      qr: await qrPlatbaDataUri({ iban: prijemce.iban, amount: odm.k_vyplate, variableSymbol: odm.vs, message: zpravaPlatby(odm) }),
    } : null;
    if (poChybe) reply.code(422);
    const nas = odm.druh === 'doklad' || odm.druh === 'vyuctovani';
    const chybiPdf = Boolean(soubor) && attachmentMissing(soubor);
    // Už vyplaceno a „bez odměny“ svoje číslo nemají, poznají se podle zakázky.
    const nadpis = nas || (odm.druh === 'faktura' && odm.cislo) ? `Odměna ${odm.cislo}` : `Odměna za ${odm.poptavka_cislo}`;
    return stranka(request, reply, 'odmena', nadpis, {
      odm, nadpis, platba, neplatit, poChybe, CHYBY_POLI, VETY_NEPLATIT, kZaplaceni, nas,
      jmeno: prijemce.jmeno, platceDph: Boolean(prijemce.platceDph),
      doklad: { soubor: Boolean(soubor) && !chybiPdf && Boolean(SOUBORY[odm.druh]), obnovit: nas && chybiPdf && (odm.odeslano_at !== null || odm.stav === 'storno') },
      odesel: nas && dokladOdesel(odm),
      hlaska: (!poChybe && hlaska(parametr(request.query.saved), odm)) || null,
      chyba: poChybe ? poChybe.chyba : CHYBY[parametr(request.query.error)] ?? '',
      platbyNavic: upozorneniNaPlatby(request, navic, vetaPlateb(navic, kZaplaceni ? 'nezaplacena' : odm.stav === 'storno' ? 'zrusena' : 'zaplacena')), platbyZrusenych: zaZrusene,
      jinyProtiucet: odm.zaplaceno && odm.vBance ? vetaJinehoUctu(protiucet, prijemce.ucet) : null,
      odkazy: {
        zakazka, karta: odm.bezRegistrace ? '' : odkazKarty(request, odm.pletarka_id), schvaleni: adresaSchvaleni(odm.osloveni_id),
        banka: request.user.can('ucetnictvi.banka') ? '/ucetnictvi/banka' : '',
        doklad: odm.invoice_id && request.user.can('ucetnictvi.prijate-faktury') ? `/ucetnictvi/prijate-faktury/${encodeURIComponent(odm.invoice_id)}`
          : odm.receipt_id && request.user.can('ucetnictvi.uctenky') ? `/ucetnictvi/uctenky/${odm.receipt_id}` : '',
      },
    });
  }

  fastify.get(`${CESTA}/:id`, async (request, reply) => vykresliDetail(request, reply));

  // Doklad odměny pod právem na Odměny: Doklad o odměně nese datum narození a adresu.
  fastify.get(`${CESTA}/:id/soubor`, async (request, reply) => {
    const odm = await nactiOdmenu(sql, request.params.id);
    if (!odm?.soubor || !SOUBORY[odm.druh] || attachmentMissing(odm.soubor)) return reply.callNotFound();
    const jmeno = path.basename(odm.soubor);
    return posliSoubor(reply, {
      full: path.join(MEDIA_DIR, jmeno), mime: mimeForFile(jmeno), cache: 'private, no-store',
      name: `${SOUBORY[odm.druh]}-${String(odm.cislo ?? '').replace(/[^\p{L}\p{N}._-]+/gu, '-')}${path.extname(jmeno)}`,
    });
  });

  /** Akce s formulářem: zápis neprošel, stránka se ukáže znovu i s tím, co obsluha napsala. */
  const detailNeprosel = (request, reply, v, co, pole) => {
    if (v.chyba === 'nenalezeno') return reply.callNotFound();
    const b = request.body || {};
    return vykresliDetail(request, reply, {
      co, chyba: procOdmenaNejde(v), chyby: v.chyby ?? {}, hodnoty: Object.fromEntries(pole.map((k) => [k, parametr(b[k])])),
    });
  };
  /** Akce bez formuláře: zpátky na detail s hláškou. */
  const naDetail = (request, reply, v, saved) => {
    if (v.chyba === 'nenalezeno') return reply.callNotFound();
    return reply.redirect(adresa(request.params.id, v.ok ? `saved=${saved}` : `error=${v.duvod ?? v.chyba}`));
  };

  fastify.post(`${CESTA}/:id/vyrizeno`, async (request, reply) => {
    const v = await vyriditNesouhlas(sql, { id: request.params.id, videno: String(request.body?.videno ?? ''), uzivatelId: request.user.id, log: request.log });
    return naDetail(request, reply, v, 'vyrizeno');
  });

  fastify.post(`${CESTA}/:id/zaplaceno-jinak`, async (request, reply) => {
    const b = request.body || {};
    const v = await zapsatPlatbu(sql, { id: request.params.id, dne: b.dne, duvod: b.duvod, uzivatelId: request.user.id, log: request.log });
    if (v.ok) return naDetail(request, reply, v, 'jinak');
    return detailNeprosel(request, reply, v, 'jinak', ['dne', 'duvod']);
  });

  fastify.post(`${CESTA}/:id/zaplaceno-zpet`, async (request, reply) => {
    // Stará stránka by vzala zpět i platbu, kterou mezitím zapsal někdo jiný.
    const odm = await nactiOdmenu(sql, request.params.id);
    if (!odm) return reply.callNotFound();
    if (odm.vyplaceno_dne !== null && odm.vyplaceno_dne !== request.body?.dne) return naDetail(request, reply, { chyba: 'konflikt', duvod: 'zmeneno' });
    const v = await vzitPlatbuZpet(sql, { id: request.params.id, uzivatelId: request.user.id, log: request.log });
    return naDetail(request, reply, v, 'zpet');
  });

  fastify.post(`${CESTA}/:id/zrusit`, async (request, reply) => {
    const v = await zrusitOdmenu(sql, { id: request.params.id, duvod: request.body?.duvod, uzivatelId: request.user.id, log: request.log });
    if (!v.ok) return detailNeprosel(request, reply, v, 'zrusit', ['duvod']);
    return naDetail(request, reply, v, v.bezeZmeny ? 'zruseno-driv' : { true: 'zruseno-email', false: 'zruseno-bez-emailu', null: 'zruseno' }[v.email]);
  });

  fastify.post(`${CESTA}/:id/znovu`, async (request, reply) => {
    const pred = await nactiOdmenu(sql, request.params.id);
    if (!pred) return reply.callNotFound();
    if (pred.stav !== 'schvalena') return naDetail(request, reply, { chyba: 'konflikt', duvod: 'stav' });
    // U odeslaného by „znovu“ jen vytvořilo chybějící PDF, e-mail se podruhé neposílá.
    if (pred.odeslani === 'odesel') return naDetail(request, reply, { ok: true }, 'odeslano-driv');
    const v = await dokonci(sql, request.params.id, { znovu: true, uzivatelId: request.user.id, log: request.log });
    // Odměna tu před chvílí byla. Že ji dokončení nenašlo, znamená, že ji mezitím někdo zrušil.
    if (v.chyba === 'nenalezeno') return naDetail(request, reply, { chyba: 'konflikt', duvod: 'stav' });
    return naDetail(request, reply, v, v.bezeZmeny ? 'odeslano-driv' : 'odeslano');
  });

  fastify.post(`${CESTA}/:id/pdf-znovu`, async (request, reply) => {
    const pred = await nactiOdmenu(sql, request.params.id);
    if (!pred) return reply.callNotFound();
    // Neodeslaný doklad by „znovu“ i poslalo, k tomu je Zkusit znovu. Kde PDF je, není co vytvářet.
    if (pred.stav === 'schvalena' && pred.odeslani !== 'odesel') return naDetail(request, reply, { chyba: 'konflikt', duvod: 'zmeneno' });
    if (pred.soubor && !attachmentMissing(pred.soubor)) return naDetail(request, reply, { ok: true }, 'pdf');
    const v = await dokonci(sql, request.params.id, { znovu: true, uzivatelId: request.user.id, log: request.log });
    return naDetail(request, reply, v.chyba === 'neodeslano' ? { chyba: 'pdf' } : v, 'pdf');
  });
}

