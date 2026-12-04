// Upozornění podle projektu: push odpovědné osobě projektu (projects.owner_id,
// bez ní autorovi projektu).
//
//   výpadek aplikace          hned z healthcheck workeru, nejvýš jednou za hodinu
//   nepovedené nasazení       hned z webhooku Coolify (src/nasazeni.js)
//   další krok (follow-up)    ráno, souhrn za člověka, dokud není hotový
//   faktura po splatnosti     ráno, každá faktura jednou
//   konec / výpověď smlouvy   ráno, po milnících 30, 7 a 1 den
//   expirace domény           ráno, po milnících; doména bez projektu jde do
//                             kanálů v Monitoringu (událost domain_expiring)
//   konec SSL certifikátu     ráno, po milnících; bez projektu ssl_expiring
//
// Denní část běží v pětiminutovém tiku workeru (server.js), ale odešle se
// jednou za pražský den a až od 8:00 – stejně jako lhůta daňových dokladů.
// Kdo upozornění nechce, vypne si je v Můj profil → Notifikace
// (user_notification_prefs.notify_projekty). Duplicity hlídá notification_log.

import { sendPushToUser } from './push.js';
import { prazskyCas, pridejDny, ceskeDatum, jenDatum } from './prazsky-cas.js';
import { smlouvyKUpozorneni, prodlouzitSmlouvy, milnik } from './smlouvy.js';
import { domenyKUpozorneni, stavDomeny, synchronizovatDomeny, wedosNastaven, dniDo } from './domeny.js';

export const HODINA_DENNICH = 8;
export const SSL_VAROVANI_DNI = 14;

/** Komu upozornění o projektu patří: odpovědná osoba, jinak autor; jen aktivní účet. */
export async function prijemceProjektu(sql, projektId) {
  if (!projektId) return null;
  const [r] = await sql`
    SELECT u.id FROM projects p
      JOIN users u ON u.id = COALESCE(p.owner_id, p.created_by) AND u.is_active = TRUE
     WHERE p.id = ${projektId}`;
  return r?.id ?? null;
}

async function uzOdeslano(sql, typ, klic, cooldownMs = null) {
  const [r] = await sql`
    SELECT 1 FROM notification_log
     WHERE event_type = ${typ} AND event_key = ${String(klic)}
       ${cooldownMs ? sql`AND sent_at > NOW() - ${`${Math.round(cooldownMs / 1000)} seconds`}::interval` : sql``}
     LIMIT 1`;
  return Boolean(r);
}

async function zapsat(sql, typ, klic, zprava) {
  await sql`INSERT INTO notification_log (event_type, event_key, channel_id, message) VALUES (${typ}, ${String(klic)}, NULL, ${zprava})`;
}

async function chceUpozorneni(sql, userId) {
  const [p] = await sql`SELECT notify_projekty FROM user_notification_prefs WHERE user_id = ${userId}`;
  return p ? p.notify_projekty !== false : true;
}

/**
 * Pošle push jednomu člověku, když ho ještě nedostal (klic) a nemá je vypnuté.
 * Zapíše se i odeslání bez zařízení: jinak by se worker o totéž pokoušel
 * každých pět minut. Vrací { odeslano } nebo { preskoceno: důvod }.
 */
export async function upozornit(sql, { userId, typ, klic, title, body, url, cooldownMs = null, odeslat = sendPushToUser }) {
  if (!userId) return { preskoceno: 'bez příjemce' };
  if (await uzOdeslano(sql, typ, klic, cooldownMs)) return { preskoceno: 'už odesláno' };
  if (!(await chceUpozorneni(sql, userId))) return { preskoceno: 'vypnuto v profilu' };
  const vysledek = await odeslat(userId, { title, body, url });
  await zapsat(sql, typ, klic, `${title}\n${body}`);
  return { odeslano: vysledek?.odeslano ?? 0, duvod: vysledek?.duvod ?? '' };
}

/** Výpadek healthchecku → odpovědným osobám projektů, které ho používají. */
export async function upozornitNaVypadek(sql, check, chyba, { odeslat } = {}) {
  const projekty = await sql`
    SELECT DISTINCT p.id, p.name FROM project_items pi JOIN projects p ON p.id = pi.project_id
     WHERE pi.healthcheck_id = ${check.id}`;
  for (const p of projekty) {
    await upozornit(sql, {
      userId: await prijemceProjektu(sql, p.id), typ: 'projekt_vypadek', klic: `${p.id}:${check.id}`, cooldownMs: 3_600_000,
      title: `🔴 ${p.name}: aplikace neodpovídá`, body: `${check.name} (${check.url}) – ${chyba}`, url: `/projekty/${p.id}?tab=podprojekty`, odeslat,
    });
  }
  return projekty.length;
}

/** Událost bez projektu do kanálů Monitoringu (Discord, e-mail, push všem podle pravidel). */
async function doKanalu(typ, klic, zprava, opts) {
  const { dispatchAlert } = await import('./healthcheck-worker.js');
  return dispatchAlert(typ, klic, zprava, opts);
}

/**
 * Ranní upozornění. Vrací souhrn, co se stalo (pro log a testy). `vynutit`
 * přeskočí kontrolu hodiny a „dnes už proběhlo“ (testy).
 */
export async function denniUpozorneni(sql, { now = new Date(), odeslat, vynutit = false, log } = {}) {
  const { datum: dnes, hodina } = prazskyCas(now);
  if (!vynutit) {
    if (hodina < HODINA_DENNICH) return null;
    if (await uzOdeslano(sql, 'projekty_denni', dnes)) return null;
    await zapsat(sql, 'projekty_denni', dnes, 'ranní upozornění projektů');
  }
  const souhrn = { kroky: 0, faktury: 0, smlouvy: 0, prodlouzeno: 0, domeny: 0, ssl: 0, wedos: null, chyby: [] };
  // Každý krok zvlášť: chyba v jednom (např. smlouvy) nesmí zastavit ostatní
  // a značka „dnes proběhlo“ je zapsaná, takže by se do zítřka nespustil nikdo.
  const krok = async (nazev, fn) => {
    try { await fn(); } catch (err) { souhrn.chyby.push(nazev); log?.error?.({ err }, `Ranní upozornění projektů: ${nazev} selhalo`); }
  };

  // Smlouvy s automatickým prodloužením posunout dřív, než se hlídají termíny.
  await krok('prodloužení smluv', async () => {
    for (const s of await prodlouzitSmlouvy(sql, dnes)) {
      souhrn.prodlouzeno++;
      await upozornit(sql, {
        userId: (await prijemceProjektu(sql, s.project_id)) ?? null, typ: 'smlouva_prodlouzena', klic: `${s.id}:${s.end_date}`,
        title: `Smlouva se prodloužila: ${s.title || 'bez názvu'}`, body: `Nový konec ${ceskeDatum(s.end_date)}.`,
        url: s.project_id ? `/projekty/${s.project_id}?tab=smlouvy` : `/crm/smlouvy/${s.id}`, odeslat,
      });
    }
  });

  // Domény z WEDOS jednou denně; chyba synchronizace nezastaví zbytek.
  if (wedosNastaven()) {
    try { souhrn.wedos = await synchronizovatDomeny(sql, { now }); } catch (err) { souhrn.wedos = { chyba: err.message }; log?.warn?.({ err }, 'Synchronizace domén z WEDOS selhala'); }
  }

  // Další kroky: souhrn za člověka.
  await krok('další kroky', async () => {
    const kroky = await sql`
      SELECT i.id, i.subject, i.kind, i.follow_up_date, i.project_id, i.company_id, i.created_by,
             p.name AS project_name, c.name AS company_name, COALESCE(p.owner_id, p.created_by) AS project_owner
        FROM crm_interactions i
        JOIN crm_companies c ON c.id = i.company_id
        LEFT JOIN projects p ON p.id = i.project_id
       WHERE i.follow_up_date IS NOT NULL AND NOT i.follow_up_done AND i.follow_up_date <= ${dnes}
       ORDER BY i.follow_up_date`;
    const podleLidi = new Map();
    for (const k of kroky) {
      const komu = k.project_owner ?? k.created_by;
      if (!komu) continue;
      if (!podleLidi.has(komu)) podleLidi.set(komu, []);
      podleLidi.get(komu).push(k);
    }
    for (const [userId, seznam] of podleLidi) {
      const prvni = seznam[0];
      const r = await upozornit(sql, {
        userId, typ: 'projekt_krok', klic: `${userId}:${dnes}`,
        title: seznam.length === 1 ? `Ozvat se: ${prvni.company_name}` : `Ozvat se klientům: ${seznam.length}`,
        body: seznam.slice(0, 4).map(k => `${k.company_name}: ${k.subject || 'další krok'}${jenDatum(k.follow_up_date) !== dnes ? ` (od ${ceskeDatum(k.follow_up_date)})` : ''}`).join('\n'),
        url: prvni.project_id ? `/projekty/${prvni.project_id}?tab=interakce` : `/crm/firmy/${prvni.company_id}?tab=interakce`, odeslat,
      });
      if (r.odeslano !== undefined) souhrn.kroky += seznam.length;
    }
  });

  // Faktury projektů po splatnosti: každá jednou, za člověka jedna zpráva.
  await krok('faktury po splatnosti', async () => {
    const faktury = await sql`
      SELECT f.id, f.number, f.client_name, f.total_amount, f.currency, f.due_date, f.project_id, p.name AS project_name
        FROM accounting_invoices f JOIN projects p ON p.id = f.project_id
       WHERE f.type = 'issued' AND f.status = 'Po splatnosti'
         AND NOT EXISTS (SELECT 1 FROM notification_log l WHERE l.event_type = 'projekt_faktura' AND l.event_key = f.id)`;
    const fakturyPodleLidi = new Map();
    for (const f of faktury) {
      const komu = await prijemceProjektu(sql, f.project_id);
      if (!komu) continue;
      if (!fakturyPodleLidi.has(komu)) fakturyPodleLidi.set(komu, []);
      fakturyPodleLidi.get(komu).push(f);
    }
    for (const [userId, seznam] of fakturyPodleLidi) {
      const r = await upozornit(sql, {
        userId, typ: 'projekt_faktury', klic: `${userId}:${dnes}`,
        title: seznam.length === 1 ? `Po splatnosti: ${seznam[0].number}` : `Po splatnosti: ${seznam.length} faktur projektů`,
        body: seznam.slice(0, 4).map(f => `${f.project_name}: ${f.number} – ${Number(f.total_amount).toLocaleString('cs-CZ')} ${f.currency}, splatná ${ceskeDatum(f.due_date)}`).join('\n'),
        url: seznam.length === 1 ? `/ucetnictvi/vydane-faktury/${seznam[0].id}` : `/projekty/${seznam[0].project_id}?tab=fakturace`, odeslat,
      });
      if (r.odeslano !== undefined) {
        for (const f of seznam) await zapsat(sql, 'projekt_faktura', f.id, f.number);
        souhrn.faktury += seznam.length;
      }
    }
  });

  // Smlouvy: výpověď nebo konec do 30 dní.
  await krok('smlouvy', async () => {
    for (const { smlouva: s, stav, milnik: m } of await smlouvyKUpozorneni(sql, dnes)) {
      const r = await upozornit(sql, {
        userId: (await prijemceProjektu(sql, s.project_id)) ?? s.created_by ?? null,
        typ: 'smlouva_termin', klic: `${s.id}:${stav.termin}:${m}`,
        title: `Smlouva ${s.title || 'bez názvu'}: ${stav.dni === 0 ? 'dnes' : `za ${stav.dni} dní`}`,
        body: `${s.company_name || ''}${s.project_name ? ` · ${s.project_name}` : ''}\n${stav.text}`,
        url: `/crm/smlouvy/${s.id}`, odeslat,
      });
      if (r.odeslano !== undefined) souhrn.smlouvy++;
    }
  });

  // Domény.
  await krok('domény', async () => {
    for (const d of await domenyKUpozorneni(sql, dnes)) {
      const stav = stavDomeny(d, dnes);
      const klic = `${d.id}:${d.expires_on instanceof Date ? d.expires_on.toISOString().slice(0, 10) : d.expires_on}:${milnik(Math.max(0, stav.dni))}`;
      const title = `Doména ${d.name}: ${stav.text.toLowerCase()}`;
      const komu = await prijemceProjektu(sql, d.project_id);
      if (komu) {
        const r = await upozornit(sql, { userId: komu, typ: 'domena_expirace', klic, title, body: d.project_name ? `Projekt ${d.project_name}` : '', url: `/projekty/${d.project_id}?tab=podprojekty`, odeslat });
        if (r.odeslano !== undefined) souhrn.domeny++;
      } else if (!(await uzOdeslano(sql, 'domain_expiring', klic))) {
        await doKanalu('domain_expiring', klic, `⚠️ **${title}**`, { title, url: '/monitoring/domeny' });
        await zapsat(sql, 'domain_expiring', klic, title);
        souhrn.domeny++;
      }
    }
  });

  // SSL certifikáty z healthchecků.
  await krok('SSL', async () => {
    const certy = await sql`
      SELECT h.id, h.name, h.url, h.ssl_expires_at,
             (SELECT array_agg(DISTINCT pi.project_id) FROM project_items pi WHERE pi.healthcheck_id = h.id) AS projekty
        FROM healthchecks h
       WHERE h.active AND h.ssl_expires_at IS NOT NULL AND h.ssl_expires_at < ${pridejDny(dnes, SSL_VAROVANI_DNI + 1)}::date`;
    for (const h of certy) {
      const dni = dniDo(h.ssl_expires_at, dnes);
      const klic = `${h.id}:${h.ssl_expires_at.toISOString().slice(0, 10)}:${milnik(Math.max(0, dni))}`;
      const title = dni < 0 ? `SSL certifikát vypršel: ${h.name}` : `SSL certifikát ${h.name} vyprší za ${dni} dní`;
      const projekty = (h.projekty || []).filter(Boolean);
      if (projekty.length) {
        for (const pid of projekty) {
          const r = await upozornit(sql, { userId: await prijemceProjektu(sql, pid), typ: 'ssl_expirace', klic: `${pid}:${klic}`, title, body: h.url, url: `/projekty/${pid}?tab=podprojekty`, odeslat });
          if (r.odeslano !== undefined) souhrn.ssl++;
        }
      } else if (!(await uzOdeslano(sql, 'ssl_expiring', klic))) {
        await doKanalu('ssl_expiring', klic, `⚠️ **${title}**\n${h.url}`, { title, url: '/nastaveni/healthchecky' });
        await zapsat(sql, 'ssl_expiring', klic, title);
        souhrn.ssl++;
      }
    }
  });

  return souhrn;
}
