import { Resend } from 'resend';
import { brandReplyTo, brandSender } from './brand.js';
import {
  banner, cta, emailShell, esc, infoBlock, infoRow, note,
  paymentBlock, sectionLabel, trackingBlock,
} from './email-templates.js';
import { zobrazeniUhrady } from './danovy-doklad.js';
import { ceskeDatum } from './prazsky-cas.js';
import { rozdelAdresy } from './fakturacni-email.js';

let resend = null;
function getResend() {
  if (!resend) resend = new Resend(process.env.RESEND_API_KEY);
  return resend;
}

// Odesílatel firemní pošty (faktury mimo e-shop, upomínky B2B). Zákaznické
// e-maily e-shopů si odesílatele berou ze značky v `shops` – viz src/brand.js.
//
//   MAIL_FROM      – plná adresa včetně jména; v Coolify "SEIL s.r.o. <noreply@seil.cz>"
//   MAIL_REPLY_TO  – kam mají chodit odpovědi; z noreply schránky se neodpovídá
//   INVOICE_BCC    – skrytá kopie každé firemní faktury a upomínky (výchozí obchod@seil.cz,
//                    prázdná = vypnuto; invoice@seil.cz je jen pro přijaté); víc adres čárkou
const FIREMNI_ADRESA = 'noreply@seil.cz';
const MAIL_FROM     = process.env.MAIL_FROM || `SEIL s.r.o. <${FIREMNI_ADRESA}>`;
const MAIL_REPLY_TO = process.env.MAIL_REPLY_TO || '';

export function companySenderFor(issuer) {
  if (process.env.MAIL_FROM) return process.env.MAIL_FROM;
  // Jméno bereme z nastavení firmy, adresu drží noreply
  return issuer?.name ? `${issuer.name} <${FIREMNI_ADRESA}>` : MAIL_FROM;
}

/**
 * Skrytá kopie firemních faktur a upomínek: výchozí obchod@seil.cz (přání
 * majitele 5. 12. 2026, u upomínek týž den). Nikdy invoice@seil.cz – ta schránka je jen pro přijaté faktury
 * a vydaná by se v ní načetla jako přijatá. INVOICE_BCC ji přebije, prázdná
 * hodnota kopii vypne (náhledový skript). Čte se při každém odeslání, ať jde
 * změnit bez restartu testů.
 */
export function skrytaKopieFaktur() {
  return process.env.INVOICE_BCC ?? 'obchod@seil.cz';
}

export function companyReplyToFor(issuer) {
  return MAIL_REPLY_TO || issuer?.email || undefined;
}

/**
 * Adresy v doménách vyhrazených RFC 2606 nemohou existovat. Odeslat na ně jde
 * – Resend zprávu přijme a teprve pak nahlásí hard bounce, který jde na účet
 * reputace naší domény. Osm takových bounces z `noreply@seil.cz` nadělal test
 * `test/invoices.test.js`, který posílá na `test@example.invalid` proti
 * běžícímu serveru s ostrým klíčem v prostředí. Levnější je odmítnout je tady
 * než ve všech volajících.
 */
function isUndeliverable(to) {
  const address = (String(to).match(/<([^>]*)>/)?.[1] ?? String(to)).trim().toLowerCase();
  const domain = address.split('@')[1] ?? '';
  return /(^|\.)(test|example|invalid|localhost)$/.test(domain)
      || /(^|\.)example\.(com|net|org)$/.test(domain);
}

/**
 * Jediné hrdlo, kterým prochází veškeré odesílání.
 *
 * `audience: 'customer'` znamená zákazníka e-shopu – takový e-mail nesmí
 * odejít z domény SEILu ani omylem. Dřív se to stávalo tiše: volající
 * nepředal odesílatele, `senderFor()` spadl na firemní adresu a zákazník
 * Toneráčku dostal fakturu od SEIL s.r.o. Druhá pojistka je CHECK constraint
 * v migraci 030.
 */
/**
 * Skrytá kopie. Dva nezávislé zdroje, schválně se nemíchají:
 *
 * `explicit` je adresa od volajícího a patří ke konkrétnímu e-mailu –
 * kopie ranní expedice visí na e-shopu (`shops.warehouse_email_bcc`), ne
 * v prostředí, aby šla zapnout jednomu e-shopu a druhému ne.
 *
 * `EMAIL_BCC` je **dočasná** kopie zákaznické pošty pro dobu ladění; prázdná
 * nebo chybějící hodnota znamená vypnuto, takže se to dá zhasnout bez zásahu
 * do kódu. Po odladění tuhle proměnnou smaž – chodí do ní kopie veškeré
 * zákaznické pošty včetně faktur, tedy osobní údaje. Firemních e-mailů
 * (`audience: 'company'`) se netýká; ty si o kopii musí říct samy.
 *
 * Oba zdroje smějí nést víc adres oddělených čárkou nebo středníkem. Resend
 * bere v `bcc` jednu adresu na položku pole – celý řetězec
 * „a@x.cz,b@y.cz“ jako jedna položka doručil kopii jen na první adresu.
 */
export function bccFor(audience, to, explicit) {
  const seznam = String(explicit ?? process.env.EMAIL_BCC ?? '');
  if (!explicit && audience !== 'customer') return undefined;
  // Ať nechodí dvakrát, když adresátem je zrovna jedna z kopií.
  const videne = new Set(rozdelAdresy(Array.isArray(to) ? to.join(',') : to).map(holaAdresa));
  const kopie = seznam.split(/[,;]/).map((a) => a.trim()).filter((a) => {
    const klic = holaAdresa(a);
    if (!klic || videne.has(klic)) return false;
    videne.add(klic);
    return true;
  });
  return kopie.length ? kopie : undefined;
}

/** Adresa bez zobrazovaného jména, malými písmeny – pro porovnání. */
function holaAdresa(adresa) {
  return (String(adresa).match(/<([^>]*)>/)?.[1] ?? String(adresa)).trim().toLowerCase();
}

/**
 * `idempotencyKey` (volitelný) jde Resendu jako hlavička Idempotency-Key:
 * opakované odeslání se stejným klíčem a stejným obsahem do 24 hodin Resend
 * podruhé nepošle, vrátí původní odpověď. Smí ho dát jen e-mail se stálým
 * obsahem (bez „teď“), jinak Resend opakování se změněným tělem odmítne.
 * Chyba z Resendu nese `resendName` a `statusCode` (třeba 'validation_error'
 * u neplatné adresy), ať volající rozliší trvalou chybu od přechodné.
 */
async function deliver({ audience, from, replyTo, to, bcc: skrytaKopie, subject, html, text, headers, attachments, idempotencyKey }) {
  if (audience === 'customer' && /@seil\.cz>?\s*$/i.test(from)) {
    throw new Error(`Zákaznický e-mail se pokusil odejít z firemní adresy: ${from}`);
  }

  // Fakturační e-mail může nést víc adres („a@x.cz, b@y.cz“), Resend je chce jako pole.
  const prijemci = rozdelAdresy(to);
  const nedorucitelna = prijemci.find(isUndeliverable);
  if (nedorucitelna) {
    throw new Error(`Adresa nemůže existovat, neodesílám: ${nedorucitelna}`);
  }

  if (!process.env.RESEND_API_KEY) {
    console.log(`[DEV EMAIL] To: ${to} | From: ${from} | Subject: ${subject}`);
    return '';
  }

  if (!prijemci.length) throw new Error('Chybí adresa příjemce');
  const bcc = bccFor(audience, prijemci, skrytaKopie);

  const { data, error } = await getResend().emails.send({
    from, to: prijemci, subject, html,
    ...(replyTo ? { replyTo } : {}),
    ...(bcc ? { bcc } : {}),
    ...(attachments ? { attachments } : {}),
    ...(text ? { text } : {}),
    ...(headers ? { headers } : {}),
  }, idempotencyKey ? { idempotencyKey } : undefined);

  if (error) {
    throw Object.assign(new Error(`Resend error: ${error.message}`), {
      resendName: error.name ?? null, statusCode: error.statusCode ?? null,
    });
  }
  // Ranní expedice si id zprávy ukládá k běhu – bez něj nejde dohledat,
  // co přesně skladu odešlo.
  return data?.id ?? '';
}

function pdfAttachment(invoice, pdfBuffer) {
  if (!pdfBuffer) return undefined;
  return [{
    filename: `faktura-${invoice.number}.pdf`,
    content: Buffer.from(pdfBuffer).toString('base64'),
  }];
}

const money = (amount, currency) =>
  `${Number(amount).toLocaleString('cs-CZ', { minimumFractionDigits: 2 })} ${currency || 'Kč'}`;

// Splatnost (sloupec DATE) stejně jako v PDF v příloze: toLocaleDateString()
// by ji v pásmu západně od UTC ukázal o den dřív, než ji tiskne doklad.
const czDate = (value) => ceskeDatum(value) || 'neuvedeno';

/** Odkaz na sledování zásilky Packety; čísla bez písmene na začátku mají prefix Z. */
export function packetaTrackingUrl(trackingNumber) {
  const id = String(trackingNumber).replace(/\s+/g, '');
  return `https://tracking.packeta.com/cs/${/^[A-Za-z]/.test(id) ? id : 'Z' + id}`;
}

/**
 * Adresa obrázku s QR platbou (SPAYD).
 *
 * Generuje ji e-shop na `/api/qr`, ne Seil: QR musí být veřejně dostupný
 * obrázek, protože Gmail zahazuje `data:` v `<img>`, a e-shop takový endpoint
 * už má a drží doménu, ze které e-mail odchází. Pro e-shop bez `/api/qr` se
 * prostě nevykreslí – proto jen doplněk pod platebními údaji, nikdy jediná
 * cesta k zaplacení.
 */
export function qrPaymentImageUrl(brand, { iban, amount, variableSymbol, message }) {
  if (!brand?.url || !iban || !amount || !variableSymbol) return undefined;
  const params = new URLSearchParams({
    amount: Number(amount).toFixed(2),
    vs: String(variableSymbol),
    acc: String(iban),
    format: 'png',
  });
  if (message) params.set('message', message);
  return `${brand.url}/api/qr?${params.toString()}`;
}

// ── Storno objednávky ────────────────────────────────────────
//
// Jediný e-mail, který posílá ruční změna stavu objednávky. „Objednávka se
// zpracovává" duplikovala děkovný e-mail z e-shopu – a přicházela z druhé
// identity o pár minut později, což byla ta nejviditelnější stopa „dva
// systémy". Větev „Vyřízena" byla nedosažitelná (volající ten stav
// přeskakuje), protože vyřízení hlásí sendInvoiceEmail spolu s fakturou
// a sledovacím číslem.
//
// Od 16. 12. 2026 posílá One SEIL ještě potvrzení přijaté platby převodem
// (potvrzeniPlatby() níž, src/potvrzeni-platby.js). Nezdvojuje děkovný
// e-mail webu: jde jen k převodu a QR platbě, až když peníze dorazí, a nese
// jen to, co web nemůže vědět (platba je na účtu, objednávka se vyřizuje).

export async function sendOrderCancelledEmail({ brand, issuer, orderNumber, email, customerName }) {
  // Bez značky raději neposlat než poslat od cizí firmy – viz deliver().
  if (!brand) throw new Error(`Objednávka #${orderNumber} nemá značku e-shopu, storno e-mail se neodesílá`);

  const subject = `Objednávka #${orderNumber} byla stornována`;

  const contact = brand.support_email
    ? `Máte dotazy? Napište nám na <a href="mailto:${esc(brand.support_email)}" style="color:${brand.color_primary};text-decoration:none">${esc(brand.support_email)}</a>`
    : '';

  const html = emailShell({
    brand, issuer, title: `Objednávka #${orderNumber}`,
    bannerHtml: banner({
      tone: 'red', icon: '❌',
      title: `Objednávka #${orderNumber} byla stornována`,
      subtitle: 'Nic vám nebude účtováno',
    }),
    body: `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den, <strong>${esc(customerName || 'zákazníku')}</strong>,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">
          Vaši objednávku jsme stornovali. Pokud jste už zaplatili, peníze vám vrátíme zpět.
        </p>
        ${cta(brand, `${brand.url}/produkty`, 'Zpět do e-shopu →')}
        ${contact ? note(contact) : ''}`,
  });

  await deliver({
    audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
    to: email, subject, html,
  });
}

// ── Upomínky ─────────────────────────────────────────────────
//
// Tři stupně důrazu. Upomínku vždy odesílá člověk z UI, worker ji jen
// připraví – proto tu není žádná automatika, jen text podle stupně.
//
// U zákazníka e-shopu se používá mírnější dvoustupňová varianta: předžalobní
// výzva spotřebiteli kvůli neuhrazené zálohové faktuře za toner je právně
// neobratná a pověsti e-shopu neprospěje. Nezaplacená záloha se u B2C řeší
// stornem objednávky.

const REMINDER_LEVELS_B2B = {
  1: {
    subject: (n) => `Upozornění na neuhrazenou fakturu ${n}`,
    heading: 'Upozornění na neuhrazenou fakturu',
    body: 'dovolujeme si Vás upozornit, že níže uvedená faktura je po splatnosti. Pokud jste ji už uhradili, považujte prosím tuto zprávu za bezpředmětnou.',
    color: '#d97706',
  },
  2: {
    subject: (n) => `Upomínka k neuhrazené faktuře ${n}`,
    heading: 'Upomínka k úhradě',
    body: 'evidujeme, že níže uvedená faktura zůstává i přes naše upozornění neuhrazena. Prosíme o její úhradu v nejbližším možném termínu.',
    color: '#ea580c',
  },
  3: {
    subject: (n) => `Předžalobní výzva k úhradě faktury ${n}`,
    heading: 'Předžalobní výzva k úhradě',
    body: 'níže uvedená faktura je i přes opakované výzvy neuhrazena. Vyzýváme Vás k úhradě dlužné částky. Nebude-li uhrazena, budeme nuceni pohledávku vymáhat soudní cestou včetně příslušenství a nákladů řízení.',
    color: '#dc2626',
  },
};

const REMINDER_LEVELS_B2C = {
  1: {
    subject: (n) => `Připomínáme platbu k objednávce`,
    heading: 'Objednávka čeká na platbu',
    body: 'vaši objednávku máme připravenou, ale platba nám zatím nedorazila. Pokud jste ji už poslali, považujte prosím tuto zprávu za bezpředmětnou.',
    color: '#d97706',
  },
  2: {
    subject: (n) => `Poslední připomenutí platby`,
    heading: 'Poslední připomenutí',
    body: 'platba k vaší objednávce nám stále nedorazila. Pokud o zboží už nemáte zájem, nemusíte nic dělat, objednávku po čase stornujeme.',
    color: '#ea580c',
  },
};

export function reminderLevelConfig(level, isShopCustomer = false) {
  const table = isShopCustomer ? REMINDER_LEVELS_B2C : REMINDER_LEVELS_B2B;
  return table[level] || table[2] || table[1];
}

/**
 * Předmět a HTML upomínky k jedné faktuře, bez odeslání: sdílí je odeslání
 * (sendReminderEmail) a náhled (scripts/nahled-upominky.js).
 */
export function upominkaFaktury({ invoice, issuer, brand, pdfBuffer, level = 2, daysOverdue = 0, paymentDetails }) {
  const cfg = reminderLevelConfig(level, Boolean(brand));
  const subject = cfg.subject(invoice.number);

  // Zákazník e-shopu platí z mobilu, takže pod údaji dostane i QR kód.
  // Firemní klient dostává upomínku do účtárny, kde se platí z výpisu.
  const payment = paymentDetails && brand
    ? {
        ...paymentDetails,
        qrImageUrl: qrPaymentImageUrl(brand, {
          iban: paymentDetails.iban,
          amount: invoice.total_amount,
          variableSymbol: paymentDetails.variableSymbol,
          message: `Faktura ${invoice.number}`,
        }),
      }
    : paymentDetails;

  const rows = [
    infoRow('Číslo faktury', esc(invoice.number)),
    infoRow('Splatnost', czDate(invoice.due_date)),
    infoRow('Po splatnosti', `<span style="color:${cfg.color};font-weight:600">${daysOverdue} dní</span>`),
    infoRow('Dlužná částka', `<strong>${money(invoice.total_amount, invoice.currency)}</strong>`),
  ].join('');

  const body = `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">${esc(cfg.body)}</p>
        ${infoBlock('Faktura', rows)}
        ${payment ? paymentBlock(payment) : ''}
        ${pdfBuffer ? note('Fakturu přikládáme znovu v příloze.') : ''}`;

  // Zákazník e-shopu vidí značku e-shopu, firemní klient SEIL.
  if (brand) {
    const html = emailShell({
      brand, issuer, title: subject,
      bannerHtml: banner({ tone: 'amber', icon: '⏳', title: cfg.heading, subtitle: `Faktura ${invoice.number}` }),
      body,
    });
    return { subject, html };
  }

  const html = `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:${cfg.color};border-radius:14px 14px 0 0;padding:24px 32px;text-align:center">
    <div style="font-size:20px;font-weight:700;color:#fff">${esc(cfg.heading)}</div>
    <div style="font-size:14px;color:rgba(255,255,255,0.85);margin-top:6px">Faktura ${esc(invoice.number)}</div>
  </div>
  <div style="background:#fff;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 14px 14px;padding:28px 32px">
${body}
    <p style="font-size:14px;color:#334155;margin:16px 0 0">${esc(issuer?.name || '')}</p>
  </div>
</div>
</body></html>`;
  return { subject, html };
}

/** `predmet` jen pro náhled („NÁHLED – …“), jinak předmět podle stupně. */
export async function sendReminderEmail({
  invoice, issuer, brand, email, pdfBuffer, level = 2, daysOverdue = 0, paymentDetails, predmet,
}) {
  const zprava = upominkaFaktury({ invoice, issuer, brand, pdfBuffer, level, daysOverdue, paymentDetails });
  const subject = predmet || zprava.subject;
  const attachments = pdfAttachment(invoice, pdfBuffer);
  if (brand) {
    await deliver({
      audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
      to: email, subject, html: zprava.html, attachments,
    });
    return { subject };
  }
  await deliver({ ...firemniUpominka({ issuer, subject, html: zprava.html }), to: email, attachments });
  return { subject };
}

/**
 * Hlavičky upomínky firemnímu klientovi: táž obálka jako u firemní faktury
 * (noreply@ se jménem firmy, odpovědi na firmu) a táž skrytá kopie na
 * obchod@seil.cz, ať obchod vidí i to, čím se klientovi připomínala platba.
 * Upomínka zákazníkovi e-shopu kopii nemá, stejně jako jeho faktura.
 */
export function firemniUpominka({ issuer, subject, html }) {
  return {
    audience: 'company', from: companySenderFor(issuer), replyTo: companyReplyToFor(issuer),
    bcc: skrytaKopieFaktur() || undefined, subject, html,
  };
}

// ── Souhrnná upomínka ────────────────────────────────────────
//
// Víc faktur po splatnosti téhož zákazníka (stejná adresa, stejný e-shop
// nebo SEIL) v jednom e-mailu: hromadné odeslání upomínek ze seznamu
// vydaných faktur. Texty stupňů jako u jedné faktury, jen v množném čísle.
// Platební údaje bez QR kódu: každá faktura se platí pod vlastním
// variabilním symbolem, ten je v tabulce.

const SOUHRN_B2B = {
  1: {
    subject: (s) => `Upozornění na neuhrazené faktury ${s}`,
    heading: 'Upozornění na neuhrazené faktury',
    body: 'dovolujeme si Vás upozornit, že níže uvedené faktury jsou po splatnosti. Pokud jste je už uhradili, považujte prosím tuto zprávu za bezpředmětnou.',
    color: '#d97706',
  },
  2: {
    subject: (s) => `Upomínka k neuhrazeným fakturám ${s}`,
    heading: 'Upomínka k úhradě faktur',
    body: 'evidujeme, že níže uvedené faktury zůstávají i přes naše upozornění neuhrazeny. Prosíme o jejich úhradu v nejbližším možném termínu.',
    color: '#ea580c',
  },
  3: {
    subject: (s) => `Předžalobní výzva k úhradě faktur ${s}`,
    heading: 'Předžalobní výzva k úhradě',
    body: 'níže uvedené faktury jsou i přes opakované výzvy neuhrazeny. Vyzýváme Vás k úhradě dlužné částky. Nebude-li uhrazena, budeme nuceni pohledávku vymáhat soudní cestou včetně příslušenství a nákladů řízení.',
    color: '#dc2626',
  },
};

const SOUHRN_B2C = {
  1: {
    subject: () => 'Připomínáme platbu dokladů',
    heading: 'Doklady čekají na platbu',
    body: 'platby k níže uvedeným dokladům nám zatím nedorazily. Pokud jste je už poslali, považujte prosím tuto zprávu za bezpředmětnou.',
  },
  2: {
    subject: () => 'Poslední připomenutí plateb',
    heading: 'Poslední připomenutí',
    body: 'platby k níže uvedeným dokladům nám stále nedorazily. Prosíme o jejich úhradu v nejbližším možném termínu.',
  },
};

/** Číslo faktury nebo VS na porovnání: jen číslice bez úvodních nul. */
const klicCislaFaktury = (v) => String(v ?? '').replace(/\D/g, '').replace(/^0+/, '');

/** Čísla faktur do předmětu: nejvýš pět, pak výpustka (celý seznam je v těle). */
function cislaDoPredmetu(cisla) {
  return cisla.length <= 5 ? cisla.join(', ') : `${cisla.slice(0, 5).join(', ')}, …`;
}

/**
 * Předmět a HTML souhrnné upomínky, bez odeslání: sdílí je odeslání
 * (sendSouhrnnaUpominka) a náhled (scripts/nahled-upominky.js).
 * `faktury`: [{ invoice, variableSymbol, daysOverdue }], seřazené podle
 * splatnosti. `paymentDetails`: { bankAccount, iban }.
 */
export function souhrnnaUpominka({ faktury, issuer, brand, level = 2, paymentDetails }) {
  const tabulka = brand ? SOUHRN_B2C : SOUHRN_B2B;
  const cfg = tabulka[level] || tabulka[2] || tabulka[1];
  const barva = SOUHRN_B2B[level]?.color || SOUHRN_B2B[2].color;
  const subject = cfg.subject(cislaDoPredmetu(faktury.map(f => f.invoice.number)));

  // Tři sloupce, ať se tabulka vejde i na telefon: variabilní symbol jen
  // pod číslem faktury, kde se od něj liší (zálohovka platí číslem objednávky),
  // dny po splatnosti pod datem splatnosti.
  const bunka = 'padding:7px 8px 7px 0;font-size:13px;color:#18181b;border-bottom:1px solid #e4e4e7;vertical-align:top';
  const hlavicka = 'padding:0 8px 6px 0;font-size:11px;color:#71717a;text-align:left;font-weight:600;border-bottom:1px solid #d4d4d8';
  const drobne = 'font-size:12px;font-weight:400;margin-top:2px';
  const jinyVs = faktury.some(f => klicCislaFaktury(f.variableSymbol) !== klicCislaFaktury(f.invoice.number));
  const radky = faktury.map(({ invoice, variableSymbol, daysOverdue }) => `<tr>
      <td style="${bunka};font-weight:600">${esc(invoice.number)}${klicCislaFaktury(variableSymbol) !== klicCislaFaktury(invoice.number) ? `<div style="${drobne};color:#71717a">VS ${esc(variableSymbol)}</div>` : ''}</td>
      <td style="${bunka};white-space:nowrap">${czDate(invoice.due_date)}<div style="${drobne};color:${barva};font-weight:600">${daysOverdue} dní po splatnosti</div></td>
      <td style="${bunka};text-align:right;white-space:nowrap;font-weight:600;padding-right:0">${money(invoice.total_amount, invoice.currency)}</td>
    </tr>`).join('');
  // Součet zvlášť za každou měnu: faktury v CZK a EUR se nesčítají.
  const soucty = new Map();
  for (const { invoice } of faktury) {
    const mena = invoice.currency || 'CZK';
    soucty.set(mena, (soucty.get(mena) ?? 0) + Number(invoice.total_amount));
  }
  const celkem = [...soucty].map(([mena, castka]) => `<tr>
      <td colspan="2" style="padding:10px 8px 0 0;font-size:14px;font-weight:700;color:#18181b">Celkem k úhradě${soucty.size > 1 ? ` (${esc(mena)})` : ''}</td>
      <td style="padding:10px 0 0;font-size:14px;font-weight:700;color:#18181b;text-align:right;white-space:nowrap">${money(castka, mena)}</td>
    </tr>`).join('');
  const tabulkaFaktur = `
        <div style="background:#f4f4f5;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          ${sectionLabel(brand ? 'Neuhrazené doklady' : 'Neuhrazené faktury')}
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr><th style="${hlavicka}">Faktura</th><th style="${hlavicka}">Splatnost</th><th style="${hlavicka};text-align:right;padding-right:0">Částka</th></tr>
            ${radky}${celkem}
          </table>
        </div>`;
  const platba = paymentDetails && (paymentDetails.bankAccount || paymentDetails.iban)
    ? infoBlock('Platební údaje', [
        paymentDetails.bankAccount ? infoRow('Číslo účtu', esc(paymentDetails.bankAccount)) : '',
        paymentDetails.iban ? infoRow('IBAN', esc(paymentDetails.iban)) : '',
        infoRow('Variabilní symbol', jinyVs ? 'u každé platby ten, který je u faktury v tabulce' : 'číslo faktury, kterou platíte'),
      ].join(''))
    : '';

  const body = `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">${esc(cfg.body)}</p>
        ${tabulkaFaktur}
        ${platba}
        ${note('Faktury přikládáme znovu v příloze.')}`;

  if (brand) {
    const html = emailShell({
      brand, issuer, title: subject,
      bannerHtml: banner({ tone: 'amber', icon: '⏳', title: cfg.heading, subtitle: `${faktury.length} ${faktury.length <= 4 ? 'doklady' : 'dokladů'} po splatnosti` }),
      body,
    });
    return { subject, html };
  }

  const html = `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:${barva};border-radius:14px 14px 0 0;padding:24px 32px;text-align:center">
    <div style="font-size:20px;font-weight:700;color:#fff">${esc(cfg.heading)}</div>
    <div style="font-size:14px;color:rgba(255,255,255,0.85);margin-top:6px">${faktury.length} ${faktury.length <= 4 ? 'faktury' : 'faktur'} po splatnosti</div>
  </div>
  <div style="background:#fff;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 14px 14px;padding:28px 32px">
${body}
    <p style="font-size:14px;color:#334155;margin:16px 0 0">${esc(issuer?.name || '')}</p>
  </div>
</div>
</body></html>`;
  return { subject, html };
}

/**
 * Odešle souhrnnou upomínku: firemnímu klientovi z firemní adresy se
 * skrytou kopií jako u jedné upomínky, zákazníkovi e-shopu za značku
 * e-shopu. `faktury` nesou i `pdfBuffer` každé faktury (příloha).
 */
export async function sendSouhrnnaUpominka({ faktury, issuer, brand, email, level, paymentDetails, predmet }) {
  const zprava = souhrnnaUpominka({ faktury, issuer, brand, level, paymentDetails });
  const subject = predmet || zprava.subject;
  const { html } = zprava;
  const attachments = faktury.flatMap(f => pdfAttachment(f.invoice, f.pdfBuffer) ?? []);
  if (brand) {
    await deliver({
      audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
      to: email, subject, html, attachments: attachments.length ? attachments : undefined,
    });
  } else {
    await deliver({ ...firemniUpominka({ issuer, subject, html }), to: email, attachments: attachments.length ? attachments : undefined });
  }
  return { subject };
}

// ── Připomínka platby převodem ───────────────────────────────
//
// Zákazník e-shopu objednal s platbou převodem a za PRIPOMENOUT_PO_DNECH dní
// peníze nedorazily (src/pripominka-platby.js). Není to upomínka: zálohovka
// ještě nemusí být po splatnosti a zákazník nic nedluží, jen mu připomínáme
// objednávku. Proto jiný text než REMINDER_LEVELS_B2C: co si objednal,
// platební údaje s QR kódem a cesta ven, když o zboží už nestojí.

/** Částka pro zákazníka: celé koruny bez haléřů, jinak dvě desetinná místa. */
export function castkaProZakaznika(amount, currency) {
  const n = Number(amount);
  const mena = !currency || currency === 'CZK' ? 'Kč' : currency;
  const cislo = Number.isInteger(n)
    ? n.toLocaleString('cs-CZ')
    : n.toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${cislo} ${mena}`;
}

/**
 * Blok „Vaše objednávka“: položky s množstvím a cenou a řádek Celkem.
 * Sdílí ho připomínka platby i potvrzení přijaté platby. `items` jsou řádky
 * shop_order_items (název, množství, cena za kus), `celkem` částka zálohovky.
 *
 * Název vlevo, cena vpravo: infoRow() má popisek v úzkém sloupci a dlouhý
 * název příze by se v něm lámal po slovech.
 */
function souhrnObjednavky(items, celkem, mena) {
  const radky = items.map((i) => {
    const ks = Number(i.quantity);
    return `<tr>
    <td style="padding:4px 12px 4px 0;font-size:13px;color:#18181b">${esc(i.name)}${ks > 1 ? ` <span style="color:#71717a">× ${ks}</span>` : ''}</td>
    <td style="padding:4px 0;font-size:13px;color:#18181b;text-align:right;white-space:nowrap">${castkaProZakaznika(Number(i.price) * ks, mena)}</td>
  </tr>`;
  }).join('');
  const radekCelkem = `<tr>
    <td style="padding:10px 12px 0 0;font-size:14px;font-weight:700;color:#18181b;border-top:1px solid #e4e4e7">Celkem</td>
    <td style="padding:10px 0 0;font-size:14px;font-weight:700;color:#18181b;text-align:right;white-space:nowrap;border-top:1px solid #e4e4e7">${castkaProZakaznika(celkem, mena)}</td>
  </tr>`;
  return `<div style="background:#f4f4f5;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          ${sectionLabel('Vaše objednávka')}
          <table cellpadding="0" cellspacing="0" width="100%">${radky}${radekCelkem}</table>
        </div>`;
}

/**
 * Předmět a HTML připomínky, bez odeslání: sdílí je odeslání
 * (sendPaymentReminderEmail) a náhled (scripts/nahled-pripominky-platby.js).
 * `items` jsou řádky shop_order_items (název, množství, cena za kus),
 * `paymentDetails` tytéž údaje, jaké nese zálohovka. `zNabidky` (objednávka
 * ze schválené nabídky, zakázka na míru) mění větu o tom, co bude po platbě.
 */
export function pripominkaPlatby({ brand, issuer, order, items = [], proforma, paymentDetails, zNabidky = false }) {
  const subject = `Připomínka platby k objednávce #${order.order_number}`;
  const mena = proforma.currency || order.currency;

  const payment = {
    ...paymentDetails,
    amount: castkaProZakaznika(proforma.total_amount, mena),
    qrImageUrl: qrPaymentImageUrl(brand, {
      iban: paymentDetails?.iban,
      amount: proforma.total_amount,
      variableSymbol: paymentDetails?.variableSymbol,
      message: `Zálohová faktura ${proforma.number}`,
    }),
  };

  const kontakt = brand.support_email
    ? `<a href="mailto:${esc(brand.support_email)}" style="color:${brand.color_primary};text-decoration:none">${esc(brand.support_email)}</a>`
    : '';

  const html = emailShell({
    brand, issuer, title: subject,
    bannerHtml: banner({
      tone: 'amber', icon: '⏳',
      title: 'Objednávka čeká na platbu',
      subtitle: `Objednávka #${order.order_number} z ${ceskeDatum(proforma.issue_date)}`,
    }),
    body: `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">
          děkujeme za vaši objednávku č. <strong>${esc(order.order_number)}</strong>. Platba převodem nám k ní zatím nedorazila,
          proto vám posíláme platební údaje ještě jednou. ${zNabidky ? 'Jakmile platba dorazí, pustíme se do vaší zakázky.' : 'Jakmile peníze přijdou, objednávku vám připravíme k odeslání.'}
        </p>
        ${souhrnObjednavky(items, proforma.total_amount, mena)}
        ${paymentBlock(payment)}
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 12px">
          Pokud jste už zaplatili, děkujeme a tuto zprávu prosím neberte v úvahu, platba a e-mail se nejspíš minuly.
        </p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">
          Pokud o objednávku už nemáte zájem, stačí odpovědět na tento e-mail a objednávku zrušíme.
        </p>
        ${note(`Zálohovou fakturu ${esc(proforma.number)} přikládáme znovu v příloze.${kontakt ? ` Máte dotaz? Napište nám na ${kontakt}.` : ''}`)}`,
  });

  return { subject, html };
}

/**
 * Odešle připomínku platby zákazníkovi e-shopu se zálohovkou v příloze.
 * Bez značky e-shopu se neposílá, stejně jako storno: zákazník by dostal
 * e-mail od SEIL s.r.o. místo od obchodu, kde nakoupil.
 */
export async function sendPaymentReminderEmail({ brand, email, pdfBuffer, subject: jinyPredmet, ...zprava }) {
  if (!brand) throw new Error(`Objednávka #${zprava.order?.order_number} nemá značku e-shopu, připomínka platby se neodesílá`);
  const { html, ...vychozi } = pripominkaPlatby({ brand, ...zprava });
  // Jiný předmět jen pro náhled („NÁHLED – …“), zákazník dostane výchozí.
  const subject = jinyPredmet || vychozi.subject;
  const attachments = pdfBuffer ? [{
    filename: `zalohova-faktura-${zprava.proforma.number}.pdf`,
    content: Buffer.from(pdfBuffer).toString('base64'),
  }] : undefined;
  await deliver({
    audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
    to: email, subject, html, attachments,
  });
  return { subject };
}

// ── Potvrzení přijaté platby ─────────────────────────────────
//
// Zákazník zaplatil převodem nebo QR platbou (v One SEIL obojí „Bankovní
// převod“) a platba pokryla zálohovou fakturu (src/potvrzeni-platby.js).
// Dřív se to dozvěděl až z e-mailu s fakturou při odeslání zásilky, a tak
// volal. E-mail nesmí působit jako druhé potvrzení objednávky (viz storno
// výš): jen že peníze dorazily, kolik a kdy, co si objednal a co bude dál.
// Obsah je stálý (žádné „teď“): opakovaný pokus nese týž klíč idempotence
// a Resend by změněné tělo odmítl.

/**
 * Předmět a HTML potvrzení přijaté platby, bez odeslání: sdílí je odeslání
 * (sendPaymentReceivedEmail) a náhled (scripts/nahled-potvrzeni-platby.js).
 * `items` jsou řádky shop_order_items, `proforma` zaplacená zálohová faktura
 * (číslo, částka, měna), `denPlatby` den připsání na účet (sloupec DATE nebo
 * „YYYY-MM-DD“).
 */
export function potvrzeniPlatby({ brand, issuer, order, items = [], proforma, denPlatby }) {
  const subject = `Platbu za objednávku #${order.order_number} jsme přijali`;
  const mena = proforma.currency || order.currency;
  const den = ceskeDatum(denPlatby);
  const radky = [
    infoRow('Objednávka', `#${esc(order.order_number)}`),
    infoRow('Zaplaceno', `<strong>${esc(castkaProZakaznika(proforma.total_amount, mena))}</strong>`),
    den ? infoRow('Připsáno na účet', den) : '',
  ].join('');

  // Odpověď dojde jen s adresou pro odpovědi (brandReplyTo), jinak by šla
  // na noreply odesílatele.
  const kontakt = brand.support_email
    ? `<a href="mailto:${esc(brand.support_email)}" style="color:${brand.color_primary};text-decoration:none">${esc(brand.support_email)}</a>`
    : '';
  const dotaz = kontakt
    ? `Máte dotaz? Napište nám na ${kontakt}, nebo stačí odpovědět na tento e-mail.`
    : brandReplyTo(brand) ? 'Máte dotaz? Stačí odpovědět na tento e-mail.' : '';

  const html = emailShell({
    brand, issuer, title: subject,
    bannerHtml: banner({
      tone: 'green', icon: '✅',
      title: 'Platba přijata',
      subtitle: `Objednávka #${order.order_number}`,
    }),
    body: `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">
          děkujeme, vaše platba za objednávku č. <strong>${esc(order.order_number)}</strong> k nám dorazila. Objednávku teď začínáme vyřizovat.
        </p>
        ${infoBlock('Platba', radky)}
        ${items.length ? souhrnObjednavky(items, proforma.total_amount, mena) : ''}
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">
          Jakmile zásilku předáme dopravci, pošleme vám e-mail s fakturou a číslem zásilky, podle kterého ji budete moct sledovat.
        </p>
        ${dotaz ? note(dotaz) : ''}`,
  });

  return { subject, html };
}

/**
 * Odešle potvrzení přijaté platby zákazníkovi e-shopu. Bez značky e-shopu se
 * neposílá, stejně jako storno a připomínka. `idempotencyKey` jde Resendu
 * (deliver): opakovaný pokus po chybě zákazníkovi nepošle druhý e-mail,
 * kdyby první Resend přece jen přijal. Bez přílohy a bez QR kódu, skrytá
 * kopie jen EMAIL_BCC jako u ostatní zákaznické pošty. Náhled posílá jiný
 * předmět a klíč nedává. Vrací { subject, resendId }.
 */
export async function sendPaymentReceivedEmail({ brand, email, subject: jinyPredmet, idempotencyKey, ...zprava }) {
  if (!brand) throw new Error(`Objednávka #${zprava.order?.order_number} nemá značku e-shopu, potvrzení platby se neodesílá`);
  const { html, ...vychozi } = potvrzeniPlatby({ brand, ...zprava });
  // Jiný předmět jen pro náhled („NÁHLED – …“), zákazník dostane výchozí.
  const subject = jinyPredmet || vychozi.subject;
  const resendId = await deliver({
    audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
    to: email, subject, html, idempotencyKey,
  });
  return { subject, resendId };
}

// ── Faktury ──────────────────────────────────────────────────

/**
 * Řádky souhrnu faktury v e-mailu. Řídí se týmž rozhodnutím o úhradě jako
 * přiložené PDF (`uhrada` ze zobrazeniUhrady()), ať si e-mail a doklad
 * neodporují: zaplacená faktura není „k úhradě“ a dobírka nemá splatnost –
 * platí se při převzetí zásilky.
 */
export function invoiceSummaryRows(invoice, uhrada) {
  const cislo = infoRow('Číslo faktury', esc(invoice.number));
  const castka = `<strong>${money(invoice.total_amount, invoice.currency)}</strong>`;

  if (uhrada?.zaplaceno) {
    return [cislo, infoRow('Celkem', castka), infoRow('Stav', 'Zaplaceno')].join('');
  }
  if (uhrada?.dobirka) {
    return [cislo, infoRow('K úhradě při převzetí', castka)].join('');
  }
  return [
    cislo,
    infoRow('Celkem k úhradě', castka),
    invoice.due_date ? infoRow('Splatnost', czDate(invoice.due_date)) : '',
  ].filter(Boolean).join('');
}

/**
 * Faktura zákazníkovi. `brand` je povinný u dokladů e-shopu (invoice.shop_id) –
 * bez něj by e-mail o vyřízené objednávce odešel jako SEIL s.r.o., což byl
 * největší identitní únik v celém toku. Faktury mimo e-shop (ruční, opakované)
 * `brand` nemají a firemní identita je u nich správně.
 *
 * `paid` a `paymentMethod` znamenají totéž co u renderInvoicePdf() – souhrn
 * v e-mailu musí o úhradě říkat totéž co PDF v příloze.
 */
export async function sendInvoiceEmail({
  invoice, issuer, brand, email, pdfBuffer, subject, intro, paymentDetails, trackingNumber,
  paid = false, paymentMethod = '',
}) {
  const emailSubject = subject || predmetFaktury({ invoice, brand });
  const emailIntro = intro || `v příloze zasíláme fakturu č. <strong>${esc(invoice.number)}</strong>.`;
  const attachments = pdfAttachment(invoice, pdfBuffer);

  // Doklad k úhradě od e-shopu nese QR kód: zákazník platí z mobilu a
  // přepisovat IBAN a variabilní symbol ručně je nejčastější cesta k platbě,
  // kterou pak nejde spárovat.
  const payment = paymentDetails && brand
    ? {
        ...paymentDetails,
        qrImageUrl: qrPaymentImageUrl(brand, {
          iban: paymentDetails.iban,
          amount: paymentDetails.amount ?? invoice.total_amount,
          variableSymbol: paymentDetails.variableSymbol,
          message: `${invoice.type === 'proforma' ? 'Zálohová faktura' : 'Faktura'} ${invoice.number}`,
        }),
      }
    : paymentDetails;

  const summary = invoiceSummaryRows(invoice, zobrazeniUhrady({ invoice, paid, paymentMethod }));

  const body = `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">${emailIntro}</p>
        ${infoBlock('Faktura', summary)}
        ${payment ? paymentBlock(payment) : ''}
        ${trackingNumber ? trackingBlock(brand ?? { color_primary: '#0891b2' }, trackingNumber, packetaTrackingUrl(trackingNumber)) : ''}
        ${note('Fakturu naleznete v příloze tohoto e-mailu.')}`;

  if (brand) {
    const html = emailShell({
      brand, issuer, title: emailSubject,
      bannerHtml: banner({
        tone: trackingNumber ? 'blue' : 'green',
        icon: trackingNumber ? '📦' : '🧾',
        title: emailSubject,
        subtitle: trackingNumber ? 'Zásilka je na cestě' : undefined,
      }),
      body,
    });
    await deliver({
      audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
      to: email, subject: emailSubject, html, attachments,
    });
    return;
  }

  await deliver({
    ...firemniEmailFaktury({ invoice, issuer, subject: emailSubject, intro, payment, summary }),
    to: email, attachments,
  });
}

/**
 * Předmět e-mailu s fakturou. Firemní faktura jen „Faktura č. <číslo>“
 * (zálohová „Zálohová faktura č. …“), e-shopová nese i jméno obchodu,
 * protože zákazník e-shop od SEIL s.r.o. nezná.
 */
export function predmetFaktury({ invoice, brand = null }) {
  if (brand) return `Faktura ${invoice.number} od ${brand.name}`;
  return `${invoice.type === 'proforma' ? 'Zálohová faktura' : 'Faktura'} č. ${invoice.number}`;
}

/**
 * Předmět e-mailu s dobropisem. Jako u faktury: e-shopový nese jméno obchodu.
 */
export function predmetDobropisu({ dobropis, faktura, brand = null }) {
  const zaklad = `Opravný daňový doklad ${dobropis.number} k faktuře ${faktura.number}`;
  return brand ? `${zaklad} od ${brand.name}` : zaklad;
}

/**
 * Dobropis zákazníkovi s PDF v příloze (src/dobropisy.js). Stejné identity
 * jako faktura: e-shop jménem obchodu (kopie EMAIL_BCC), firma z noreply@
 * s kopií INVOICE_BCC. `vraceni` je zpusobVraceni() z src/dobropisy.js.
 */
export async function sendDobropisEmail({ dobropis, faktura, issuer, brand, email, pdfBuffer, vraceni, duvod, pdfDokladu = null }) {
  const subject = predmetDobropisu({ dobropis, faktura, brand });
  const castka = Math.abs(Number(dobropis.total_amount));
  const vraceno = dobropis.status === 'Zaplacena';
  const uvod = `v příloze zasíláme opravný daňový doklad (dobropis) č. <strong>${esc(dobropis.number)}</strong>`
    + ` k ${faktura.doklad_k_platbe ? 'daňovému dokladu k přijaté platbě' : 'faktuře'} č. <strong>${esc(faktura.number)}</strong>.${pdfDokladu ? ' Přikládáme i ten.' : ''}`;
  const souhrn = [
    infoRow('Číslo dokladu', esc(dobropis.number)),
    infoRow(faktura.doklad_k_platbe ? 'K dokladu' : 'K faktuře', esc(faktura.number)),
    duvod ? infoRow('Důvod opravy', esc(duvod)) : '',
    infoRow(vraceni?.kod === 'zapocet' ? 'Částka dobropisu' : vraceno ? 'Vráceno' : 'Částka k vrácení', `<strong>${money(castka, dobropis.currency)}</strong>`),
    vraceni ? infoRow('Způsob vrácení', esc(vraceni.text)) : '',
  ].filter(Boolean).join('');
  const attachments = pdfBuffer ? [{
    filename: `dobropis-${dobropis.number}.pdf`,
    content: Buffer.from(pdfBuffer).toString('base64'),
  }, ...(pdfDokladu ? [{
    filename: `doklad-k-platbe-${faktura.number}.pdf`,
    content: Buffer.from(pdfDokladu).toString('base64'),
  }] : [])] : undefined;

  if (brand) {
    const html = emailShell({
      brand, issuer, title: subject,
      bannerHtml: banner({ tone: 'blue', icon: '🧾', title: subject }),
      body: `
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">${uvod}</p>
        ${infoBlock('Dobropis', souhrn)}
        ${note(vraceni ? `${esc(vraceni.pdf)} Doklad naleznete v příloze tohoto e-mailu.` : 'Doklad naleznete v příloze tohoto e-mailu.')}`,
    });
    await deliver({
      audience: 'customer', from: brandSender(brand), replyTo: brandReplyTo(brand),
      to: email, subject, html, attachments,
    });
    return { subject };
  }

  const html = `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px">
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">${uvod}</p>
        ${infoBlock('Dobropis', souhrn)}
    <p style="font-size:14px;color:#334155;line-height:1.6;margin:20px 0 0">S pozdravem<br><strong>${esc(issuer?.name || '')}</strong></p>
  </div>
</div>
</body></html>`;
  await deliver({
    audience: 'company', from: companySenderFor(issuer), replyTo: companyReplyToFor(issuer),
    bcc: skrytaKopieFaktur() || undefined, to: email, subject, html, attachments,
  });
  return { subject };
}

/**
 * Firemní faktura (mimo e-shop): odesílatel noreply@seil.cz se jménem firmy,
 * odpovědi na e-mail firmy, skrytá kopie na INVOICE_BCC a zdvořilý text
 * (bez přívlastku „pravidelná měsíční“ a bez věty o dotazech – přání majitele 4. 12. 2026).
 * Vrací hlavičky a HTML bez příjemce a příloh – samostatně kvůli testům
 * a náhledu (scripts/nahled-faktury-emailem.js).
 */
export function firemniEmailFaktury({ invoice, issuer, subject, intro, payment, summary }) {
  const replyTo = companyReplyToFor(issuer);
  const druh = invoice.type === 'proforma' ? 'zálohovou fakturu' : 'fakturu';
  const uvod = intro || `v příloze Vám zasíláme ${druh} č. <strong>${esc(invoice.number)}</strong>.`;
  const odstavec = (text, okraj = '0 0 12px') =>
    `<p style="font-size:14px;color:#475569;line-height:1.6;margin:${okraj}">${text}</p>`;

  const html = `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px">
        <p style="font-size:15px;color:#334155;margin:0 0 16px">Dobrý den,</p>
        ${odstavec(uvod, '0 0 20px')}
        ${infoBlock(invoice.type === 'proforma' ? 'Zálohová faktura' : 'Faktura', summary)}
        ${payment ? paymentBlock(payment) : ''}
        ${odstavec('Děkujeme Vám za důvěru a spolupráci.', '20px 0 12px')}
    <p style="font-size:14px;color:#334155;line-height:1.6;margin:20px 0 0">S pozdravem<br><strong>${esc(issuer?.name || '')}</strong></p>
  </div>
</div>
</body></html>`;

  return {
    audience: 'company', from: companySenderFor(issuer), replyTo,
    bcc: skrytaKopieFaktur() || undefined, subject, html,
  };
}

// ── Expedice do skladu ───────────────────────────────────────

/**
 * Strop příloh jednoho e-mailu v bajtech: Resend bere nejvýš 40 MB, rezerva je
 * na kódování a tělo. Platí pro štítky expedice i předlohy pletařkám
 * (src/pletarky-zadani.js), které se nad strop nepřikládají.
 */
export const STROP_PRILOH_B = 35 * 1024 * 1024;

/**
 * Interní e-mail skladu se seznamem zásilek a štítky v příloze.
 *
 * Firemní identita je tu správně – sklad je náš dodavatel, ne zákazník
 * e-shopu, takže `emailShell()` se značkou e-shopu se nepoužije a obálka je
 * stejná jako u firemních faktur.
 *
 * Vrací id zprávy z Resendu, aby se dalo uložit k běhu expedice.
 */
export async function sendExpediceEmail({ issuer, to, bcc, subject, html, attachments }) {
  const velikost = (attachments ?? []).reduce((soucet, a) => soucet + (a.content?.length ?? 0), 0);
  if (velikost > STROP_PRILOH_B) {
    throw new Error('Štítky v příloze přesahují limit Resendu (40 MB) – rozděl expedici na víc běhů');
  }

  const document = `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px">
${html}
    <p style="font-size:14px;color:#334155;margin:16px 0 0">${esc(issuer?.name || '')}</p>
  </div>
</div>
</body></html>`;

  const id = await deliver({
    audience: 'company', from: companySenderFor(issuer), replyTo: companyReplyToFor(issuer),
    to, bcc, subject, html: document, attachments,
  });
  return { id: id || '' };
}

// ── Poptávka z veřejného formuláře ───────────────────────────

const CAS_POPTAVKY = new Intl.DateTimeFormat('cs-CZ', {
  timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/** Hodnota do e-mailu: escapovaná, zalomení řádků zůstanou. */
const escRadky = (hodnota) => esc(hodnota).replace(/\r?\n/g, '<br>');

/** Adresa One SEIL pro odkazy v e-mailech (APP_URL, výchozí produkce). */
export function adresaAplikace() {
  return String(process.env.APP_URL || 'https://one.seil.space').replace(/\/+$/, '');
}

/**
 * Předmět a tělo e-mailu s celou poptávkou z veřejného formuláře
 * (POST /api/formular/:klic). Čistá funkce, odesílá sendPoptavkaZWebuEmail().
 *
 * Nahrazuje FormSubmit: obchod má mít v poště všechno, co zákazník vyplnil,
 * a odpovědět rovnou z ní (Reply-To je zákazník). Každá hodnota jde přes
 * esc(), formulář vyplnil kdokoli z internetu.
 *
 * poptavka: { id, cislo, jmeno, email, telefon, firma, ico, typ, jazyk, zprava,
 *             udaje, zdrojUrl, souhlasText, prijatoAt }
 */
export function emailPoptavkyZWebu({ poptavka: p, eshop }) {
  const jednoradkove = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const udaje = Array.isArray(p.udaje) ? p.udaje : [];
  const model = udaje.find((u) => u.klic === 'model')?.hodnota;
  const co = jednoradkove(model || p.typ);
  const kdo = jednoradkove(p.jmeno || p.email);
  const jazyk = String(p.jazyk || 'cs').toLowerCase();
  const nazevEshopu = jednoradkove(eshop) || 'SEIL';
  const subject = `Poptávka z webu ${nazevEshopu}${co ? `: ${co}` : ''} (${kdo})${jazyk !== 'cs' ? ` (${jazyk.toUpperCase()})` : ''}`
    .slice(0, 250);

  const odkaz = `${adresaAplikace()}/ucetnictvi/poptavky/${encodeURIComponent(p.id)}`;
  const prijato = p.prijatoAt ? CAS_POPTAVKY.format(new Date(p.prijatoAt)) : '';
  const radek = (popisek, hodnota) => (hodnota ? infoRow(popisek, hodnota) : '');

  const zakaznik = [
    radek('Jméno', p.jmeno && esc(p.jmeno)),
    radek('E-mail', p.email && `<a href="mailto:${esc(p.email)}" style="color:#2563eb">${esc(p.email)}</a>`),
    radek('Telefon', p.telefon && `<a href="tel:${esc(String(p.telefon).replace(/[^\d+]/g, ''))}" style="color:#2563eb">${esc(p.telefon)}</a>`),
    radek('Firma', p.firma && esc(p.firma)),
    radek('IČO', p.ico && esc(p.ico)),
  ].join('');

  const vyplneno = [
    radek('Typ', p.typ && esc(p.typ)),
    ...udaje.map((u) => radek(u.popisek || u.klic || 'Údaj', u.hodnota && escRadky(u.hodnota))),
    radek('Jazyk stránky', jazyk !== 'cs' && esc(jazyk.toUpperCase())),
  ].join('');

  const zprava = p.zprava
    ? `<div style="background:#f4f4f5;border-radius:10px;padding:16px 20px;margin-bottom:20px">
          ${sectionLabel('Zpráva')}
          <div style="font-size:14px;color:#18181b;line-height:1.55">${escRadky(p.zprava)}</div>
        </div>`
    : '';

  const odkud = [
    radek('Číslo', esc(p.cislo)),
    radek('Přijato', prijato && esc(prijato)),
    radek('Stránka', p.zdrojUrl && `<a href="${esc(p.zdrojUrl)}" style="color:#2563eb">${esc(p.zdrojUrl)}</a>`),
    radek('Souhlas', p.souhlasText ? escRadky(p.souhlasText) : 'zaškrtnutý'),
  ].join('');

  const html = `<!DOCTYPE html>
<html lang="cs"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px">
    <h1 style="font-size:18px;color:#0f172a;margin:0 0 6px">Nová poptávka z webu ${esc(nazevEshopu)}</h1>
    <p style="font-size:13px;color:#64748b;margin:0 0 20px">Odpověď na tento e-mail půjde přímo zákazníkovi${p.email ? ` (${esc(p.email)})` : ''}.</p>
    ${infoBlock('Zákazník', zakaznik)}
    ${vyplneno ? infoBlock('Vyplnil ve formuláři', vyplneno) : ''}
    ${zprava}
    ${infoBlock('Poptávka', odkud)}
    <div style="text-align:center;margin:24px 0 4px">
      <a href="${esc(odkaz)}" style="display:inline-block;padding:12px 28px;background:#0f172a;color:#fff;border-radius:10px;text-decoration:none;font-weight:700;font-size:14px">Otevřít v One SEIL</a>
    </div>
  </div>
</div>
</body></html>`;

  return { subject, html };
}

/**
 * Pošle poptávku z veřejného formuláře do schránky obchodu. Firemní pošta
 * (audience company, odesílatel SEIL), Reply-To = zákazník, aby odpověď z pošty
 * šla rovnou jemu. Vrací id zprávy z Resendu.
 */
export async function sendPoptavkaZWebuEmail({ issuer, to, poptavka, eshop }) {
  const { subject, html } = emailPoptavkyZWebu({ poptavka, eshop });
  const id = await deliver({
    audience: 'company', from: companySenderFor(issuer), replyTo: poptavka.email || companyReplyToFor(issuer),
    to, subject, html,
  });
  return { id: id || '' };
}

// ── Vydaná nabídka ───────────────────────────────────────────

/** Den sloupce DATE jako „YYYY-MM-DD“ (Date z postgres.js je půlnoc UTC). */
const isoDen = (d) => {
  const s = d instanceof Date ? (Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)) : String(d ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
};

const TEXTY_NABIDKY = {
  cs: {
    predmet: (cislo, poptavka, od) => `Nabídka ${cislo} k poptávce ${poptavka} (${od})`,
    nadpis: 'Nabídka', pozdrav: 'Dobrý den,', uvod: 'děkujeme za poptávku, posíláme nabídku.',
    polozka: 'Položka', celkem: 'Celkem', soucet: 'Celkem s DPH',
    platnost: (d) => `Nabídka platí do ${d}.`, odpoved: 'Na tento e-mail můžete rovnou odpovědět.',
    dodani: (d) => `Hotový kus vám dodáme nejpozději do ${d}.`,
    naMiru: 'Kus zhotovíme podle vašich požadavků, proto u něj nejde do 14 dnů odstoupit od smlouvy bez udání důvodu. Práva z vad vám zůstávají.',
    priloha: 'Platí pro něj část 11 přiložených obchodních podmínek. Poučení a formulář k odstoupení v příloze se týkají zboží z e-shopu, ne tohoto kusu.',
    kc: (n) => `${Number(n).toLocaleString('cs-CZ')} Kč`,
    datum: (d) => ceskeDatum(isoDen(d)),
  },
  en: {
    predmet: (cislo, poptavka, od) => `Quote ${cislo} for your inquiry ${poptavka} (${od})`,
    nadpis: 'Quote', pozdrav: 'Hello,', uvod: 'thank you for your inquiry, please find our quote below.',
    polozka: 'Item', celkem: 'Total', soucet: 'Total incl. VAT',
    platnost: (d) => `This quote is valid until ${d}.`, odpoved: 'You can reply directly to this email.',
    dodani: (d) => `We will deliver the finished piece by ${d}.`,
    naMiru: 'The piece is made to your specifications, so you cannot withdraw from the contract for it within 14 days without giving a reason. Your rights in case of defects remain unaffected.',
    priloha: 'Section 11 of the attached terms applies to it. The withdrawal instructions and form in the attachment concern goods from the shop, not this piece.',
    kc: (n) => `CZK ${Number(n).toLocaleString('en-GB')}`,
    datum: (d) => {
      const den = isoDen(d);
      return den ? new Date(`${den}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
    },
  },
};

/** Jazyk e-mailu nabídky: čeština (i pro slovenštinu), jinak angličtina. */
export function jazykNabidky(jazyk) {
  return ['cs', 'sk'].includes(String(jazyk || 'cs').toLowerCase()) ? 'cs' : 'en';
}

/**
 * Předmět a tělo vydané nabídky. Čistá funkce, odesílá sendNabidkaEmail(),
 * náhled ji vykreslí beze změny. Číslo nabídky (Q26-0001) je v předmětu
 * i v záhlaví, v předmětu i číslo poptávky, na kterou zákazník odpovídá.
 *
 * S `brand` (e-shop s vyplněnou identitou) je to zákaznický e-mail v obálce
 * e-shopu, bez ní prostý firemní e-mail podepsaný vystavovatelem (poptávka
 * bez e-shopu nebo e-shop bez identity, třeba Isvana před spuštěním).
 * Ceny s DPH v celých korunách, stejně jako objednávka, která z nabídky vznikne.
 * Rozpis má dva sloupce (počet × cena za kus je pod názvem), aby se vešel
 * i na telefon. Vyplněný text nabídky nahrazuje celý úvod včetně oslovení.
 *
 * nabidka: { cislo, poptavka_cislo, jazyk, text, plati_do, dodani_do }
 * polozky:  [{ nazev, pocet, cena_za_kus, poznamka }]
 * naMiru:   zakázka na míru (src/na-miru.js, rozhodl volající): pod platnost
 *           přidá termín dodání a poučení, že od smlouvy nejde odstoupit
 * priloha:  k zakázce na míru jdou přiložené obchodní podmínky
 */
export function emailNabidky({ nabidka: n, polozky, brand = null, issuer = {}, naMiru = false, priloha = false }) {
  const jazyk = jazykNabidky(n.jazyk);
  const t = TEXTY_NABIDKY[jazyk];
  const od = brand?.name || issuer?.name || 'SEIL';
  const subject = t.predmet(n.cislo, n.poptavka_cislo, od);
  const barva = brand?.color_primary || '#0f172a';

  const radky = (polozky || []).map((r) => {
    const pocet = Number(r.pocet);
    const cena = Number(r.cena_za_kus ?? r.cenaZaKus ?? 0);
    return { nazev: r.nazev, poznamka: r.poznamka || '', pocet, cena, celkem: pocet * cena };
  });
  const soucet = radky.reduce((s, r) => s + r.celkem, 0);
  const bunka = 'padding:9px 0;border-bottom:1px solid #f1f5f9;font-size:14px;color:#18181b;vertical-align:top';
  const hlavicka = 'padding:0 0 6px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#71717a;font-weight:600;text-transform:uppercase;letter-spacing:0.05em';
  const cislo = (n) => n.toLocaleString(jazyk === 'cs' ? 'cs-CZ' : 'en-GB');
  const tabulka = `
        <table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:0 0 20px">
          <tr>
            <th align="left" style="${hlavicka}">${esc(t.polozka)}</th>
            <th align="right" style="${hlavicka};padding-left:16px">${esc(t.celkem)}</th>
          </tr>
          ${radky.map((r) => `<tr>
            <td style="${bunka}">${esc(r.nazev)}${r.pocet !== 1 ? `<div style="font-size:13px;color:#475569;margin-top:2px">${esc(`${cislo(r.pocet)} × ${t.kc(r.cena)}`)}</div>` : ''}${r.poznamka ? `<div style="font-size:12px;color:#94a3b8;margin-top:2px">${esc(r.poznamka)}</div>` : ''}</td>
            <td align="right" style="${bunka};padding-left:16px;white-space:nowrap">${esc(t.kc(r.celkem))}</td>
          </tr>`).join('')}
          <tr>
            <td align="right" style="padding:12px 0 0;font-size:14px;font-weight:700;color:#18181b">${esc(t.soucet)}</td>
            <td align="right" style="padding:12px 0 0 16px;font-size:15px;font-weight:700;color:${esc(barva)};white-space:nowrap">${esc(t.kc(soucet))}</td>
          </tr>
        </table>`;

  const text = String(n.text || '').trim();
  const platiDo = n.plati_do ? t.datum(n.plati_do) : '';
  const zakazka = naMiru ? `${n.dodani_do ? `
        <p style="font-size:14px;color:#334155;margin:0 0 12px"><strong>${esc(t.dodani(t.datum(n.dodani_do)))}</strong></p>` : ''}
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 12px">${esc(priloha ? `${t.naMiru} ${t.priloha}` : t.naMiru)}</p>` : '';
  const uvod = text
    ? `<p style="font-size:15px;color:#334155;line-height:1.6;margin:0 0 20px">${escRadky(text)}</p>`
    : `<p style="font-size:15px;color:#334155;margin:0 0 16px">${esc(t.pozdrav)}</p>
        <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 20px">${esc(t.uvod)}</p>`;
  const body = `
        ${uvod}
        ${tabulka}
        ${platiDo ? `<p style="font-size:14px;color:#334155;margin:0 0 12px"><strong>${esc(t.platnost(platiDo))}</strong></p>` : ''}${zakazka}
        <p style="font-size:13px;color:#64748b;margin:0">${esc(t.odpoved)}</p>`;

  if (brand) {
    const html = emailShell({
      brand, issuer, title: subject,
      bannerHtml: banner({ tone: 'blue', icon: '📝', title: `${t.nadpis} ${n.cislo}` }),
      body,
    });
    return { subject, html: jazyk === 'cs' ? html : html.replace('<html lang="cs">', `<html lang="${jazyk}">`), jazyk };
  }

  const html = `<!DOCTYPE html>
<html lang="${jazyk}"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,-apple-system,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:32px 16px">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px 32px">
    <h1 style="font-size:18px;color:#0f172a;margin:0 0 18px">${esc(t.nadpis)} ${esc(n.cislo)}</h1>
${body}
    <p style="font-size:14px;color:#334155;margin:20px 0 0">${esc(issuer?.name || '')}</p>
  </div>
</div>
</body></html>`;
  return { subject, html, jazyk };
}

/**
 * Pošle nabídku zákazníkovi za odesílatele z odesilatelNabidky()
 * (src/nabidky-odeslani.js): e-shop jako zákaznickou poštu, SEIL jako
 * firemní. Skrytá kopie jde do schránky, kam chodí odpovědi. `priloha` je
 * { filename, content: Buffer }, nebo null.
 * Vrací { id, subject }.
 */
export async function sendNabidkaEmail({ nabidka, polozky, odesilatel, naMiru = false, priloha = null }) {
  const { subject, html } = emailNabidky({
    nabidka, polozky, brand: odesilatel.brand, issuer: odesilatel.issuer, naMiru, priloha: Boolean(priloha),
  });
  const id = await deliver({
    audience: odesilatel.audience, from: odesilatel.from, replyTo: odesilatel.replyTo || undefined,
    to: nabidka.email, bcc: odesilatel.bcc || undefined, subject, html,
    attachments: priloha ? [{ filename: priloha.filename, content: priloha.content.toString('base64') }] : undefined,
  });
  return { id: id || '', subject };
}

// ── Dotaz zákazníkovi k poptávce (src/pletarky-otazky.js) ────

const TEXTY_DOTAZU = {
  cs: {
    nadpis: 'Dotaz k vaší poptávce', pozdrav: 'Dobrý den,', uvod: 'k vaší poptávce potřebujeme upřesnit:',
    zaver: 'Odpovězte prosím na tento e-mail. Vaše upřesnění předáme těm, kterým zakázku nabízíme, bez vašeho jména a kontaktu.',
  },
  en: {
    nadpis: 'A question about your request', pozdrav: 'Hello,', uvod: 'we need to clarify one thing about your request:',
    zaver: 'Please reply to this e-mail. We will pass your answer on to the people we offer the job to, without your name or contact details.',
  },
};

/**
 * Předmět a tělo dotazu, kterým si obchod nechá od zákazníka upřesnit
 * poptávku. Čistá funkce, odesílá sendDotazZakaznikovi(). Že se ptá
 * pletařka, se zákazník nedozví, jen že upřesnění půjde bez jeho jména
 * a kontaktu dál. Jazyk podle poptávky jako u nabídky (jazykNabidky).
 *
 * poptavka: { cislo, jazyk }; text = znění od obsluhy.
 */
export function emailDotazuZakaznikovi({ brand, issuer = {}, poptavka, text }) {
  const jazyk = jazykNabidky(poptavka?.jazyk);
  const t = TEXTY_DOTAZU[jazyk];
  const subject = `${t.nadpis} ${poptavka?.cislo ?? ''}`.trim();
  const html = emailShell({
    brand, issuer, title: subject,
    bannerHtml: banner({ tone: 'blue', icon: '💬', title: t.nadpis, subtitle: poptavka?.cislo ?? '' }),
    body: `
        <p style="font-size:15px;color:#334155;margin:0 0 12px">${esc(t.pozdrav)}</p>
        <p style="font-size:14px;color:#334155;line-height:1.6;margin:0 0 16px">${esc(t.uvod)}</p>
        <div style="background:#f4f4f5;border-radius:10px;padding:16px 20px;margin-bottom:20px;font-size:14px;color:#18181b;line-height:1.6">${escRadky(String(text ?? '').trim())}</div>
        <p style="font-size:14px;color:#334155;line-height:1.6;margin:0">${esc(t.zaver)}</p>`,
  });
  return { subject, html: jazyk === 'cs' ? html : html.replace('<html lang="cs">', `<html lang="${jazyk}">`), jazyk };
}

/**
 * Parametry pro deliver() u dotazu zákazníkovi. Čistá funkce kvůli testům.
 *
 * Zákaznická pošta za značku e-shopu, nikdy za SEIL (bez identity e-shopu
 * chyba, náhradní odesílatel jako u nabídky tu není). Odpověď i skrytá kopie
 * jdou do schránky obchodu, ať v ní obsluha vedle odpovědi zákazníka vidí
 * i to, na co se ho ptala. Vždy jediná adresa.
 */
export function zpravaDotazuZakaznikovi({ brand, issuer, poptavka, text }) {
  if (!brand?.email_from_address) throw new Error('Dotaz zákazníkovi: chybí značka e-shopu');
  const replyTo = brandReplyTo(brand);
  if (!replyTo) throw new Error('Dotaz zákazníkovi: e-shop nemá adresu pro odpovědi');
  const prijemci = rozdelAdresy(poptavka?.email);
  if (prijemci.length !== 1) throw new Error('Dotaz zákazníkovi jde vždy na jedinou adresu');
  const { subject, html } = emailDotazuZakaznikovi({ brand, issuer, poptavka, text });
  return { audience: 'customer', from: brandSender(brand), replyTo, to: prijemci[0], bcc: replyTo, subject, html };
}

/** Pošle dotaz zákazníkovi (zpravaDotazuZakaznikovi). Vrací { id, subject }. */
export async function sendDotazZakaznikovi(zprava) {
  const parametry = zpravaDotazuZakaznikovi(zprava);
  const id = await deliver(parametry);
  return { id: id || '', subject: parametry.subject };
}

// ── Kus na míru je na cestě (src/pletarky-na-ceste.js) ───────

const TEXTY_NA_CESTE = {
  cs: {
    nadpis: 'Váš kus je na cestě', objednavka: 'Objednávka', pozdrav: 'Dobrý den,',
    uvod: 'kus, který jste si u nás nechali uplést na míru, je hotový a Zásilkovna ho už převzala. O doručení vám dá vědět přímo ona.',
    zaver: 'Kdyby s ním cokoli nebylo v pořádku, odpovězte na tento e-mail.',
    sledovani: { nadpis: 'Sledování zásilky', cislo: 'Číslo zásilky', odkaz: 'Sledovat zásilku' },
  },
  en: {
    nadpis: 'Your piece is on its way', objednavka: 'Order', pozdrav: 'Hello,',
    uvod: 'the piece you had us knit for you is finished and Packeta has already picked it up. They will let you know about the delivery themselves.',
    zaver: 'If anything is wrong with it, please reply to this e-mail.',
    sledovani: { nadpis: 'Parcel tracking', cislo: 'Parcel number', odkaz: 'Track the parcel' },
  },
};

/**
 * Předmět a tělo e-mailu zákazníkovi, že dopravce převzal balík s jeho kusem.
 * Čistá funkce, odesílá sendKusNaCeste(). Kdo ho upletl, v něm není.
 * objednavka: { cislo }; zasilka = číslo zásilky, jak se ukazuje.
 */
export function emailKusNaCeste({ brand, issuer = {}, objednavka, jazyk: chce, zasilka }) {
  const jazyk = jazykNabidky(chce);
  const t = TEXTY_NA_CESTE[jazyk];
  const cislo = `${t.objednavka} ${objednavka.cislo}`;
  const html = emailShell({
    brand, issuer, title: t.nadpis,
    bannerHtml: banner({ tone: 'green', icon: '📦', title: t.nadpis, subtitle: cislo }),
    body: `
        <p style="font-size:15px;color:#334155;margin:0 0 12px">${esc(t.pozdrav)}</p>
        <p style="font-size:14px;color:#334155;line-height:1.6;margin:0 0 20px">${esc(t.uvod)}</p>
        ${trackingBlock(brand, zasilka, packetaTrackingUrl(zasilka).replace('/cs/', `/${jazyk}/`), t.sledovani)}
        <p style="font-size:14px;color:#334155;line-height:1.6;margin:0">${esc(t.zaver)}</p>`,
  });
  return {
    subject: `${t.nadpis} (${t.objednavka.toLowerCase()} ${objednavka.cislo})`,
    html: jazyk === 'cs' ? html : html.replace('<html lang="cs">', `<html lang="${jazyk}">`),
  };
}

/**
 * Parametry pro deliver() u e-mailu, že je kus na cestě. Čistá funkce kvůli testům.
 * Jen za značku e-shopu a na jedinou adresu, odpověď jde obchodu.
 */
export function zpravaKusNaCeste({ brand, objednavka, idempotencyKey, ...obsah }) {
  if (!brand?.email_from_address) throw new Error('Kus na cestě: chybí značka e-shopu');
  const replyTo = brandReplyTo(brand);
  if (!replyTo) throw new Error('Kus na cestě: e-shop nemá adresu pro odpovědi');
  const prijemci = rozdelAdresy(objednavka?.email);
  if (prijemci.length !== 1) throw new Error('E-mail o kusu na cestě jde vždy na jedinou adresu');
  return {
    audience: 'customer', from: brandSender(brand), replyTo, to: prijemci[0],
    ...emailKusNaCeste({ brand, objednavka, ...obsah }), idempotencyKey,
  };
}

/** Pošle zákazníkovi, že je jeho kus na cestě (zpravaKusNaCeste). */
export const sendKusNaCeste = (zprava) => deliver(zpravaKusNaCeste(zprava));

// ── Pletařky (src/pletarky-rozeslani.js) ─────────────────────

/**
 * Parametry pro deliver() u e-mailu pletařce. Čistá funkce, ať jde v testu
 * ověřit, co přesně odchází (deliver není exportovaný).
 *
 * Pletařka je pro e-shop dodavatelka, ale e-mail jde za značku e-shopu
 * (audience customer, deliver tak odmítne odesílatele z @seil.cz) a nikdy
 * za SEIL. bcc: '' vypne EMAIL_BCC (bccFor bere prázdný řetězec jako
 * výslovně žádnou kopii): e-maily pletařkám do schránky obchodu nechodí,
 * záznam o odeslání je na kartě poptávky. Adresa je vždy jedna, ať pletařky
 * nevidí jedna druhou. Reply-To je obchod ze značky, odpověď pletařky jde tam.
 * `idempotencyKey` (nepovinný) dostane deliver(): opakovaný pokus téže zprávy
 * jí nepřijde dvakrát.
 */
export function zpravaPletarce({ brand, to, subject, html, attachments, idempotencyKey }) {
  if (!brand?.email_from_address) throw new Error('E-mail pletařce: chybí značka e-shopu');
  const replyTo = brandReplyTo(brand);
  if (!replyTo) throw new Error('E-mail pletařce: e-shop nemá adresu pro odpovědi');
  const prijemci = rozdelAdresy(to);
  if (prijemci.length !== 1) throw new Error('E-mail pletařce jde vždy na jedinou adresu');
  const velikost = (attachments ?? []).reduce((soucet, a) => soucet + (a.content?.length ?? 0), 0);
  if (velikost > STROP_PRILOH_B) throw new Error('Přílohy e-mailu pletařce přesahují limit Resendu');
  return {
    audience: 'customer', from: brandSender(brand), replyTo,
    to: prijemci[0], bcc: '', subject, html,
    attachments: attachments?.length ? attachments : undefined,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

/**
 * Pošle e-mail pletařce (zadání poptávky, později výběr a zrušení, část B).
 * Obsah staví volající (src/pletarky-zadani.js). Vrací { id, subject }.
 */
export async function sendEmailPletarce(zprava) {
  const parametry = zpravaPletarce(zprava);
  const id = await deliver(parametry);
  return { id: id || '', subject: parametry.subject };
}

/**
 * Parametry pro deliver() u marketingového e-mailu (rozesílka, e-mail po
 * objednávce, src/rozesilky.js). Čistá funkce kvůli testům.
 *
 * Jako e-mail pletařce: za značku e-shopu (audience customer), na jedinou
 * adresu a bez EMAIL_BCC (bcc ''), jinak by se rozesílka stovkám lidí
 * zkopírovala do schránky obchodu stokrát. Navíc textová verze a hlavičky
 * List-Unsubscribe (RFC 8058), bez nich Gmail i Seznam řadí hromadnou poštu
 * přísněji a odhlášení lidé nahradí tlačítkem „spam“.
 */
export function zpravaRozesilky({ brand, to, subject, html, text, odhlasitUrl, odhlasitPost }) {
  if (!brand?.email_from_address) throw new Error('Rozesílka: chybí značka e-shopu');
  const replyTo = brandReplyTo(brand);
  if (!replyTo) throw new Error('Rozesílka: e-shop nemá adresu pro odpovědi');
  const prijemci = rozdelAdresy(to);
  if (prijemci.length !== 1) throw new Error('Rozesílka jde vždy na jedinou adresu');
  if (!odhlasitUrl || !odhlasitPost) throw new Error('Rozesílka bez odkazu na odhlášení neodejde');
  const hola = holaAdresa(replyTo);
  return {
    audience: 'customer', from: brandSender(brand), replyTo,
    to: prijemci[0], bcc: '', subject, html, text,
    headers: {
      'List-Unsubscribe': `<${odhlasitPost}>, <mailto:${hola}?subject=Odhlasit>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

/** Pošle marketingový e-mail (zpravaRozesilky). Vrací { id, subject }. */
export async function sendEmailRozesilky(zprava) {
  const parametry = zpravaRozesilky(zprava);
  const id = await deliver(parametry);
  return { id: id || '', subject: parametry.subject };
}
