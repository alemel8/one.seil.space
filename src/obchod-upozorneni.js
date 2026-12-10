// Upozornění obchodu (outbox): problém katalogu nebo skladu vznikne
// v transakci jen jako řádek obchod_problemy s `push = TRUE`. Po COMMITu ho
// pošle odesliUpozorneni() – volá ji volající bez čekání a tik dorovnání
// každou minutu jako pojistku. Při ROLLBACKu řádek zmizí a nic neodejde.
//
//  1. V krátké vlastní transakci si vezme dávku (FOR UPDATE SKIP LOCKED)
//     a označí ji jako odeslanou: dva souběžní odesílači (i dva kontejnery
//     při nasazení) pošlou každý problém nejvýš jednou.
//  2. Mimo transakci vybere příjemce: aktivní lidé se zařízením a výslovně
//     povoleným právem `obchod.sklad`, u problémů katalogu `obchod.katalog`
//     (obě práva jsou defaultDeny: bez uloženého práva nic nedostane ani
//     správce).
//  3. Pošle přes sendPushToUser; na každé volání čeká nejvýš 10 s.
//
// Text problému nese jen číslo objednávky a název zboží, nikdy jméno zákazníka.
import { limityTransakce } from './katalog.js';
import { sendPushToUser as pushUzivateli } from './push.js';

export const DAVKA_UPOZORNENI = 20;
const LIMIT_MS = 10_000;

/** Problémy katalogu jdou lidem s právem katalogu, ostatní lidem se skladem. */
const PRAVO_DRUHU = Object.freeze({
  'objednavka-mimo-pokladnu': 'obchod.katalog',
  'soucet-nesouhlasi': 'obchod.katalog',
});
export const pravoProblemu = (druh) => PRAVO_DRUHU[druh] ?? 'obchod.sklad';

const NADPISY = Object.freeze({
  'nekryta-rezervace': 'Sklad: objednávka bez zboží',
  'zaplaceno-bez-zbozi': 'Sklad: zaplaceno, ale zboží chybí',
  'storno-po-vydeji': 'Sklad: storno po odeslání',
  'vracena-z-vyrizene': 'Sklad: objednávka vrácena z Vyřízena',
  'objednavka-mimo-pokladnu': 'Katalog: objednávka mimo pokladnu',
  'soucet-nesouhlasi': 'Katalog: nesouhlasí součet objednávky',
  'neznamy-sku': 'Sklad: zboží bez skladové karty',
  'zaporny-stav': 'Sklad: záporný stav',
  invarianty: 'Sklad: denní kontrola našla chybu',
  'dorovnani-selhalo': 'Sklad: dorovnání objednávky selhalo',
});

/** Kam push vede: problémy katalogu do katalogu, ostatní do skladu. */
const adresa = (p) => (pravoProblemu(p.druh) === 'obchod.katalog' ? '/obchod/katalog?tab=problemy' : '/obchod/sklad?tab=problemy');

/** Id příjemců s výslovně povoleným právem a registrovaným zařízením. */
export async function prijemciUpozorneni(sql, pravo) {
  const r = await sql`
    SELECT u.id FROM users u
     WHERE u.is_active
       AND EXISTS (SELECT 1 FROM user_access a WHERE a.user_id = u.id AND a.access_key = ${pravo} AND a.allowed)
       AND EXISTS (SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = u.id)
     ORDER BY u.id`;
  return r.map((x) => x.id);
}

/** Slib s časovým limitem (push nesmí tik ani odesílání zdržet). */
export function sLimitem(slib, ms) {
  let casovac;
  const limit = new Promise((_, ne) => {
    casovac = setTimeout(() => ne(new Error(`push nedoběhl do ${ms} ms`)), ms);
    casovac.unref?.();
  });
  return Promise.race([slib, limit]).finally(() => clearTimeout(casovac));
}

/**
 * Pošle čekající upozornění. Nikdy nevolat uvnitř transakce. Vrací
 * { problemu, odeslano, selhalo }. `sendPushToUser` a `limitMs` jdou
 * předat (test).
 */
export async function odesliUpozorneni(sql, log, { sendPushToUser = pushUzivateli, limitMs = LIMIT_MS, maxDavek = 10 } = {}) {
  const vysledek = { problemu: 0, odeslano: 0, selhalo: 0 };
  for (let kolo = 0; kolo < maxDavek; kolo++) {
    const davka = await sql.begin(async (tx) => {
      await limityTransakce(tx);
      return tx`
        UPDATE obchod_problemy SET push_odeslan_at = now()
         WHERE id IN (SELECT id FROM obchod_problemy
                       WHERE push AND push_odeslan_at IS NULL
                       ORDER BY id LIMIT ${DAVKA_UPOZORNENI}
                       FOR UPDATE SKIP LOCKED)
        RETURNING id, druh, text, order_id`;
    });
    if (!davka.length) break;
    vysledek.problemu += davka.length;

    const prijemci = new Map();
    for (const p of davka) {
      const pravo = pravoProblemu(p.druh);
      if (!prijemci.has(pravo)) prijemci.set(pravo, await prijemciUpozorneni(sql, pravo));
    }
    for (const p of davka.sort((a, b) => Number(a.id) - Number(b.id))) {
      const payload = { title: NADPISY[p.druh] ?? 'Obchod: problém', body: p.text, url: adresa(p) };
      for (const uid of prijemci.get(pravoProblemu(p.druh))) {
        try {
          const r = await sLimitem(Promise.resolve().then(() => sendPushToUser(uid, payload)), limitMs);
          if (r?.odeslano) vysledek.odeslano += 1;
          else vysledek.selhalo += 1;
        } catch (err) {
          vysledek.selhalo += 1;
          log?.warn?.({ err, problem: p.id, uzivatel: uid }, 'obchod: upozornění neodešlo');
        }
      }
    }
    if (davka.length < DAVKA_UPOZORNENI) break;
  }
  return vysledek;
}
