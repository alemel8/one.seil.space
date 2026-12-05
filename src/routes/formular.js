/**
 * Veřejný formulář poptávky pro statické stránky: POST /api/formular/:klic.
 *
 * Stránka bez serveru (Isvana na isvana.seil.cz) sem posílá formulář přímo
 * z prohlížeče. Klíč v adrese je veřejný (stojí v action formuláře), proto
 * o přijetí rozhoduje i origin a limity. Je to jediný vstup do One SEIL bez
 * přihlášení a bez tajného klíče:
 *
 *  • klíč z Nastavení → Eshopy → Poptávky a zapnutý formulář, jinak 404;
 *  • Origin přesně z povolených domén (chybějící nebo „null“ = cizí), jinak 403;
 *  • jen application/x-www-form-urlencoded do 64 KiB (415, 413), a to dřív,
 *    než se tělo čte: JSON by v prohlížeči spouštěl preflight a multipart by
 *    globální @fastify/multipart načetl bez ohledu na bodyLimit;
 *  • past na roboty (pole _honey a web): předstírá úspěch a nic neuloží;
 *  • validace (400 s `pole`), potom limit na IP (5 za hodinu) a strop
 *    formuláře (200 za den), oba 429 (src/formular-limity.js).
 *
 * Po uložení bez čekání push oprávněným a e-mail s celou poptávkou do
 * schránky obchodu (Reply-To je zákazník). Odpověď je JSON pro fetch
 * (Accept: application/json), jinak malá stránka CZ/EN. Chyba nikdy nevrací
 * err.message. Kontrakt v docs/api.md.
 */

import { getDb } from '../db.js';
import { prazskeDatum } from '../prazsky-cas.js';
import { poptavkaZFormulare, zalozPoptavku, pushNovaPoptavka, zapisUdalost, radek } from '../poptavky.js';
import { sendPoptavkaZWebuEmail } from '../email.js';
import { esc } from '../email-templates.js';
import { vytvorLimity, ipKlienta } from '../formular-limity.js';

const BODY_LIMIT = 64 * 1024;
const KLIC = /^[A-Za-z0-9_-]{16,64}$/;
const KONTAKT = 'info@seil.cz';

const TEXTY = {
  cs: {
    ok: 'Děkujeme, poptávku jsme přijali. Ozveme se vám co nejdříve.',
    400: 'Zkontrolujte prosím vyplněná pole.',
    403: 'Formulář jde odeslat jen ze stránky, na které je umístěný.',
    404: 'Formulář nenalezen.',
    413: 'Formulář je příliš dlouhý.',
    415: 'Formulář nepřišel ve správném tvaru.',
    429: 'Příliš mnoho pokusů, zkuste to prosím později.',
    500: 'Poptávku se nepodařilo uložit.',
    titulek: 'Poptávka',
    nadpisChyba: 'Poptávka neodešla',
    pole: 'Týká se to polí:',
    kontakt: 'Napište nám prosím na',
    zpet: 'Zpět na stránku',
    nazvyPoli: { email: 'e-mail', souhlas: 'souhlas se zpracováním údajů', jmeno: 'jméno', telefon: 'telefon',
      firma: 'firma', ico: 'IČO', zprava: 'zpráva', typ: 'typ poptávky' },
  },
  en: {
    ok: 'Thank you, we have received your inquiry. We will get back to you soon.',
    400: 'Please check the fields you filled in.',
    403: 'This form can only be sent from the page it belongs to.',
    404: 'Form not found.',
    413: 'The form is too long.',
    415: 'The form was not sent in the expected format.',
    429: 'Too many attempts, please try again later.',
    500: 'We could not save your inquiry.',
    titulek: 'Inquiry',
    nadpisChyba: 'Your inquiry was not sent',
    pole: 'Fields concerned:',
    kontakt: 'Please email us at',
    zpet: 'Back to the page',
    nazvyPoli: { email: 'email', souhlas: 'consent to data processing', jmeno: 'name', telefon: 'phone',
      firma: 'company', ico: 'company ID', zprava: 'message', typ: 'inquiry type' },
  },
};

/**
 * Jazyk odpovědi: pole `jazyk` z formuláře, jinak první jazyk z Accept-Language;
 * jen CZ a EN. Česky i bez údaje nebo s „*“ (posílá ho třeba fetch v Node).
 */
function jazykOdpovedi(request) {
  const zTela = typeof request.body?.jazyk === 'string' ? request.body.jazyk : '';
  const kod = (zTela || String(request.headers['accept-language'] || '')).trim().toLowerCase().slice(0, 2);
  return /^[a-z]{2}$/.test(kod) && kod !== 'cs' && kod !== 'sk' ? 'en' : 'cs';
}

const chceJson = (request) => String(request.headers.accept || '').includes('application/json');

/** Stránka pro odeslání bez JavaScriptu. Všechno, co přišlo zvenku, jde přes esc(). */
function stranka({ jazyk, ok, zprava, pole, zpet }) {
  const t = TEXTY[jazyk];
  const nadpis = ok ? zprava : t.nadpisChyba;
  const seznamPoli = pole?.length ? `<p>${esc(t.pole)} ${pole.map((p) => esc(t.nazvyPoli[p] || p)).join(', ')}.</p>` : '';
  return `<!DOCTYPE html>
<html lang="${jazyk}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(t.titulek)}</title>
<style>body{margin:0;padding:48px 16px;background:#f1f5f9;color:#0f172a;font-family:system-ui,-apple-system,sans-serif}
main{max-width:480px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px}
h1{font-size:20px;margin:0 0 12px}p{font-size:15px;line-height:1.55;color:#334155;margin:0 0 10px}a{color:#2563eb}</style>
</head><body><main>
<h1>${esc(nadpis)}</h1>
${ok ? '' : `<p>${esc(zprava)}</p>${seznamPoli}<p>${esc(t.kontakt)} <a href="mailto:${KONTAKT}">${KONTAKT}</a>.</p>`}
${zpet ? `<p><a href="${esc(zpet)}">${esc(t.zpet)}</a></p>` : ''}
</main></body></html>`;
}

/** Jednotná odpověď: { ok } / { ok: false, error, pole } pro fetch, jinak stránka. */
function odpovez(request, reply, kod, { pole } = {}) {
  const jazyk = jazykOdpovedi(request);
  const t = TEXTY[jazyk];
  const ok = kod < 400;
  const zprava = ok ? t.ok : (t[kod] ?? (kod < 500 ? t[400] : t[500]));
  reply.header('Cache-Control', 'no-store');
  if (chceJson(request)) {
    return reply.code(kod).send(ok ? { ok: true } : { ok: false, error: zprava, ...(pole ? { pole } : {}) });
  }
  return reply.code(kod)
    .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
    .type('text/html; charset=utf-8')
    .send(stranka({ jazyk, ok, zprava, pole, zpet: request.povolenyOrigin }));
}

/** E-mail s poptávkou do schránky obchodu a zápis do historie; chyba jen do logu a historie. */
async function poslatUpozorneni(sql, { formular, p, data, origin, prijatoAt, log }) {
  const adresa = formular.email_upozorneni;
  try {
    const [issuer = {}] = await sql`SELECT * FROM company_settings LIMIT 1`;
    const { id } = await sendPoptavkaZWebuEmail({
      issuer, to: adresa, eshop: formular.eshop,
      poptavka: { ...data, id: p.id, cislo: p.cislo, zdrojUrl: origin, prijatoAt },
    });
    log.info({ poptavka: p.id, zprava: id || null }, 'E-mail s poptávkou z webu odeslán');
    await zapisUdalost(sql, p.id, 'prijata', `E-mail s poptávkou odešel na ${adresa}`, {});
  } catch (err) {
    log.error({ err, poptavka: p.id }, 'E-mail s poptávkou z webu neodešel');
    await zapisUdalost(sql, p.id, 'upozorneni', `E-mail s poptávkou na ${adresa} neodešel, vyřiďte ji odsud.`, {})
      .catch((e) => log.error({ err: e, poptavka: p.id }, 'Zápis do historie poptávky selhal'));
  }
}

export default async function formularRoutes(fastify) {
  const sql = getDb();
  const limity = vytvorLimity();

  // Jen pro tenhle plugin: obecný text v jazyce odesílatele, nikdy err.message.
  fastify.setErrorHandler(async (err, request, reply) => {
    const kod = err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (kod === 500) request.log.error({ err, shop: request.formular?.shop_id }, 'Poptávka z veřejného formuláře se neuložila');
    return odpovez(request, reply, kod);
  });

  // CORS jen pro povolený origin, i na chybách: stránka má z odpovědi přečíst, co se stalo.
  fastify.addHook('onSend', async (request, reply, payload) => {
    if (request.povolenyOrigin) reply.header('Access-Control-Allow-Origin', request.povolenyOrigin);
    reply.header('Vary', 'Origin');
    return payload;
  });

  fastify.post('/api/formular/:klic', {
    schema: { hide: true },
    bodyLimit: BODY_LIMIT,
    // Klíč, origin a typ těla se ověří dřív, než se tělo čte.
    onRequest: async (request, reply) => {
      const klic = String(request.params?.klic || '');
      const [formular] = KLIC.test(klic)
        ? await sql`
            SELECT sp.shop_id, sp.povolene_domeny, sp.email_upozorneni, s.name AS eshop
              FROM shop_poptavky sp JOIN shops s ON s.id = sp.shop_id
             WHERE sp.formular_klic = ${klic} AND sp.formular_aktivni
          `
        : [];
      if (!formular) return odpovez(request, reply, 404);

      const origin = String(request.headers.origin || '');
      if (!origin || origin === 'null' || !(formular.povolene_domeny || []).includes(origin)) {
        request.log.warn({ shop: formular.shop_id }, 'Veřejný formulář: cizí origin');
        return odpovez(request, reply, 403);
      }
      request.formular = formular;
      request.povolenyOrigin = origin;

      const typ = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (typ !== 'application/x-www-form-urlencoded') return odpovez(request, reply, 415);
    },
  }, async (request, reply) => {
    const { formular, povolenyOrigin: origin } = request;
    const telo = request.body && typeof request.body === 'object' ? request.body : {};

    // Past na roboty: pole, které člověk na stránce nevidí. Robot dostane „úspěch“.
    if (radek(telo._honey) || radek(telo.web)) {
      request.log.info({ shop: formular.shop_id }, 'Veřejný formulář: past na roboty');
      return odpovez(request, reply, 200);
    }

    const vstup = poptavkaZFormulare(telo);
    if (vstup.pole) return odpovez(request, reply, 400, { pole: vstup.pole });

    const ted = new Date();
    if (!limity.povolIp(ipKlienta(request), ted.getTime())) {
      request.log.warn({ shop: formular.shop_id }, 'Veřejný formulář: limit poptávek z jedné adresy');
      return odpovez(request, reply, 429);
    }
    const strop = limity.povolFormular(formular.shop_id, prazskeDatum(ted));
    if (!strop.povoleno) {
      if (strop.prave) request.log.error({ shop: formular.shop_id }, 'Veřejný formulář dosáhl denního stropu poptávek');
      return odpovez(request, reply, 429);
    }

    const { data, externiId, upozorneni } = vstup;
    const p = await zalozPoptavku(sql, {
      ...data, zdrojUrl: origin, prijatoAt: ted, shopId: formular.shop_id, zdroj: 'formular', externiId,
      udalost: `Poptávka přijata z formuláře na ${origin}`,
    }, { upozorneni, log: request.log });

    // Do logu jen identifikátory, nikdy jméno ani e-mail zákazníka.
    request.log.info({ poptavka: p.id, cislo: p.cislo, shop: formular.shop_id, nova: p.nova }, 'Poptávka z veřejného formuláře');
    if (p.nova) {
      pushNovaPoptavka(sql, p, { shopId: formular.shop_id, eshop: formular.eshop, kdo: data.jmeno || data.firma || data.email, typ: data.typ, log: request.log });
      if (formular.email_upozorneni) {
        poslatUpozorneni(sql, { formular, p, data, origin, prijatoAt: ted, log: request.log });
      }
    }
    return odpovez(request, reply, 200);
  });
}
