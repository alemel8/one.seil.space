// Odměna a předání kusu dohromady: co se o téže zakázce dozví pletařka z e-mailu
// a z účtu, co vidí obsluha na kartě poptávky, co stojí v odměně a co v archivu
// smluv. Každé místo si to počítá samo a nesmí říct nic jiného než ostatní.
//
// Nad databází:
//   • dny předání a převzetí: balík doručený, vrácený, nedoručený, odeslaný dřív
//     než kus, dny zapsané ručně, po výměně pletařky a po zrušené poptávce;
//   • konec zakázky ve všech kombinacích důvodu, závazného potvrzení, předání,
//     upletení a čísla zásilky, od varování na kartě po schválení odměny;
//   • kus vrácený k doplnění a zakázka zrušená potom;
//   • snímek v odměně a archiv smlouvy; smazání profilu a poptávky odměnu, její
//     doklad ani PDF neztratí a jde celé najednou, nebo vůbec;
//   • náklad odměny schválené před automatickým vyřízením objednávky a po něm.
//
// Proti serveru věta o vrácení kusu na kartě a smazání poptávky. Odesílatel, ARES
// i Zásilkovna jsou podstrčené, nic neodchází. Všechno je smyšlené, po sobě uklidí.
//
//   DATABASE_URL=postgresql://…@127.0.0.1/… TEST_BASE_URL=http://127.0.0.1:3999 \
//   node --test test/pletarky-odmeny-predani.test.js

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import postgres from 'postgres';
import { PRESKOCIT, lokalniDatabaze, serverBezi } from './pomocnici/server.js';
import { sledovaniPoJednom } from './pomocnici/soubeh.js';
import { verejna } from './pomocnici/verejne.js';
import { DNES, ICO, NOW, S_VYUCTOVANIM, den, kdy, odmenyKTestu } from './pomocnici/odmeny.js';
import { MEDIA_DIR } from '../src/attachments.js';
import { closeAll } from '../src/db.js';
import { nactiEkonomikuObjednavky } from '../src/ekonomika-objednavky.js';
import { financePoZdrojich, naklady } from '../src/finance.js';
import { archivujProfil } from '../src/pletarky-archiv.js';
import { zakazkaNaKarte } from '../src/pletarky-karta.js';
import { vratitKDoplneni } from '../src/pletarky-kus.js';
import { dokoncitDoklad, keSchvaleni, priraditFakturu } from '../src/pletarky-odmeny.js';
import { nactiZakazky } from '../src/pletarky-postup.js';
import { osloveniPoptavky } from '../src/pletarky-rozeslani.js';
import { moznostiVyberu, vymenitPletarku } from '../src/pletarky-vraceni.js';
import { poZruseniPoptavky, zakazkaDetailProApi, zrusitOsloveni } from '../src/pletarky-zakazky.js';
import { pletarkaProEshop, smazatPletarku } from '../src/pletarky.js';
import { zapisUdalost } from '../src/poptavky.js';
import { ceskeDatum, prazskeDatum } from '../src/prazsky-cas.js';
import { dataFinanci } from '../src/prehled-domu.js';
import { tikSledovaniZasilek } from '../src/sledovani-zasilek.js';
import { vyridObjednavku } from '../src/vyrizeni-objednavky.js';

// Co by šlo skutečným odesílatelem, jen se zapíše do logu.
delete process.env.RESEND_API_KEY;
delete process.env.PACKETA_API_PASSWORD;

const PDF = Buffer.from('%PDF-1.4 zkouška');
const ok = (v) => { assert.equal(v?.ok, true, JSON.stringify(v)); return v; };
/** Text e-mailu bez značek a s obyčejnými mezerami. */
const cisty = (html) => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|\u00a0/g, ' ').replace(/\s+/g, ' ');

describe('odměna a předání kusu', { skip: PRESKOCIT }, () => {
  let sql; let od; let shop; let obsluha; let uvolnit;
  let poradi = 0;

  before(async () => {
    sql = postgres(lokalniDatabaze(), { max: 5, onnotice: () => {} });
    await serverBezi();
    od = odmenyKTestu(sql);
    shop = await od.eshop({ pletarky_odkaz: 'https://www.na-miru-test.cz/muj-ucet/zakazky' });
    obsluha = await od.clovek({ is_admin: true }, { 'ucetnictvi.poptavky-vse': true });
  });
  after(async () => {
    if (!sql) return;
    try {
      await od?.uklid();
    } finally {
      await uvolnit?.();
      await sql.end();
      await closeAll();
    }
  });

  // ── Stavba ───────────────────────────────────────────────────

  /** Ke zakázce `x` objednávka se schválenou nabídkou na míru, `balik` = sloupce objednávky. Vrací i její id. */
  async function sBalikem(x, balik = {}) {
    const id = `odpr-${od.r}-${++poradi}`;
    await sql`INSERT INTO shop_orders ${sql({
      id, shop_id: shop.id, order_number: id, status: 'Zaplaceno', payment_method: 'Platba kartou', email: `zakaznice-${id}@na-miru-test.cz`,
      total_price: 2500, currency: 'CZK', pickup_point_id: '12345', tracking_number: `Z27${od.r.replace(/\D/g, '0')}${poradi}`.slice(0, 11), created_at: kdy(-45), ...balik,
    })}`;
    await sql`INSERT INTO nabidky ${sql({
      id: `n-${id}`, cislo: `N-${id}`, poptavka_id: x.p.id, stav: 'schvalena', shop_order_id: id, na_miru: true, rozhodnuto_at: kdy(-43), zaplaceno_at: kdy(-42),
    })}`;
    return { ...x, objednavka: id };
  }

  /** Zákazník má číslo zásilky od pletařky: e-mail s ním jí odešel. */
  const poslaneCislo = (x) => sql`
    INSERT INTO pletarky_zpravy (osloveni_id, druh, klic, data, pokusu, pokus_at, odeslano_at) VALUES (${x.o}, 'kod', 'Z2700000001', '{}', 1, ${kdy(-7)}, ${kdy(-7)})`;

  /**
   * Zruší poptávku (`duvod` ''), nebo vymění pletařku, stejně jako obsluha z karty.
   * Zápis má čas databáze, tady se posune na `kdy(-5)`, i v historii: podle ní se
   * pozná stav, ve kterém zakázku měla. Vrací text e-mailu, který jí odešel.
   */
  async function ukonci(x, duvod = '') {
    const emaily = [];
    const volby = { posli: async ({ html }) => { emaily.push(cisty(html)); return { id: 'naoko' }; }, odstupMs: 0 };
    if (duvod) ok(await vymenitPletarku(sql, { poptavkaId: x.p.id, osloveniId: x.o, duvod, now: NOW, ...volby }));
    else {
      const zrusene = await sql.begin(async (tx) => {
        const [{ stav }] = await tx`SELECT stav FROM poptavky WHERE id = ${x.p.id} FOR UPDATE`;
        await tx`UPDATE poptavky SET stav = 'zrusena' WHERE id = ${x.p.id}`;
        await zapisUdalost(tx, x.p.id, 'stav', 'Stav: zrušená', { z: stav, na: 'zrusena' }, null);
        return zrusitOsloveni(tx, x.p.id);
      });
      await poZruseniPoptavky(sql, x.p.id, zrusene, volby);
    }
    await sql`
      WITH konec AS (SELECT rozhodnuto_at FROM poptavky_pletarky WHERE id = ${x.o}),
           historie AS (UPDATE poptavky_udalosti SET created_at = ${kdy(-5)} WHERE poptavka_id = ${x.p.id} AND created_at = (SELECT rozhodnuto_at FROM konec))
      UPDATE poptavky_pletarky SET rozhodnuto_at = ${kdy(-5)} WHERE id = ${x.o}`;
    assert.equal(emaily.length, 1, 'jeden e-mail');
    return emaily[0];
  }

  // ── Co kdo říká ──────────────────────────────────────────────

  const zakazkaZDb = async (x) => (await nactiZakazky(sql, { osloveniIds: [x.o] }))[0];
  /** Pletařka na kartě poptávky: vybraná, nebo ta, která už zakázku nemá. */
  async function naKarte(x) {
    const karta = await zakazkaNaKarte(sql, { poptavkaId: x.p.id, osloveni: await osloveniPoptavky(sql, x.p.id), limitBezIco: 2, now: NOW });
    return karta.vybrana?.id === x.o ? karta.vybrana : karta.pletarky[x.o];
  }
  const vUctu = async (x) => zakazkaDetailProApi(sql, await pletarkaProEshop(sql, shop.id, x.pl.contact_id), shop.id, x.o, { now: NOW });
  const vKeSchvaleni = async (x) => (await keSchvaleni(sql)).find((r) => r.z.osloveni_id === x.o) ?? null;
  /** Smlouva, jak by ji archiv uložil, kdyby se profil teď smazal: { kdy, data }. Nic se neuloží. */
  async function vArchivu(x) {
    const ZPET = Symbol('zpět');
    let radek;
    await sql.begin(async (tx) => {
      await archivujProfil(tx, x.pl.id, { now: NOW });
      [radek] = await tx`SELECT kdy, data FROM pletarky_archiv WHERE pletarka_id = ${x.pl.id} AND poptavka_cislo = ${x.p.cislo} AND druh = 'smlouva'`;
      throw ZPET;
    }).catch((err) => { if (err !== ZPET) throw err; });
    return radek;
  }

  // ── Dny ──────────────────────────────────────────────────────

  describe('dny předání a převzetí', () => {
    const PREDANA = { predano_at: kdy(-20), doruceno_at: null };
    const DORUCENY = { packet_status: 'delivered', packet_status_at: kdy(-16), doruceno_at: kdy(-16) };
    const predala = (n) => `Pletařka kus předala dopravci ${ceskeDatum(den(n))}.`;
    const prevzal = (n, podle = '') => `Zákazník ho převzal ${ceskeDatum(den(n))}${podle}.`;
    const ZASILKOVNA = ' podle Zásilkovny';

    /**
     * Ověří, co o dnech říká karta, seznam Ke schválení, účet, schválená odměna
     * a archiv. `od` = od kdy jde schválit, `do` = do kdy zaplatit, `predano`
     * a `prevzato` = dny do archivu (bez nich se tam nic neukládá, zakázka běží),
     * `naDokladu` a `splatnost` = dny na dokladu. Bez `od` schválit nejde.
     */
    async function over(x, { karta, narok = 'cela', od: odKdy, do: doKdy, predano, prevzato, naDokladu, splatnost }) {
      assert.equal((await naKarte(x)).dny.text, karta, 'karta');
      const r = await vKeSchvaleni(x);
      assert.deepEqual(r && { narok: r.narok, od: r.schvalitOd, do: r.splatnost }, narok && { narok, od: odKdy, do: doKdy }, 'nárok a splatnost');
      const z = await zakazkaZDb(x);
      if (z.stav === 'vybrana') assert.equal((await vUctu(x)).splatnost, doKdy, 'splatnost v účtu');
      if (predano !== undefined) {
        const { data } = await vArchivu(x);
        assert.deepEqual([data.predano, data.prevzato].map(prazskeDatum), [predano, prevzato], 'archiv');
      }
      const schvaleno = await od.schval(x, narok === 'cela' ? {} : { castka: 300, duvod: 'Hotová půlka' });
      if (!narok) assert.equal(schvaleno.duvod, 'narok');
      else if (!odKdy) assert.deepEqual([schvaleno.duvod, schvaleno.chybi], ['chybi', ['predani']]);
      else {
        const odmena = await od.odmena(ok(schvaleno).id);
        assert.deepEqual([odmena.predano, odmena.splatnost], [naDokladu, splatnost], 'odměna');
      }
    }

    test('doručený, vrácený, nedoručený a zapsaný ručně', async () => {
      const RADKY = [
        ['doručený podle Zásilkovny', PREDANA, DORUCENY, {
          karta: `${predala(-20)} ${prevzal(-16, ZASILKOVNA)}`, od: den(-16), do: den(-2), predano: den(-20), prevzato: den(-16), naDokladu: den(-20), splatnost: DNES,
        }],
        ['vrácený', PREDANA, { packet_status: 'returned' }, {
          karta: predala(-20), od: den(-4), do: den(10), predano: den(-20), prevzato: null, naDokladu: den(-20), splatnost: den(10),
        }],
        ['ještě nedoručený', PREDANA, { packet_status: 'departed' }, {
          karta: predala(-20), od: den(-4), do: den(10), predano: den(-20), prevzato: null, naDokladu: den(-20), splatnost: den(10),
        }],
        ['převzetí zapsané ručně, dopravce ho nehlásí', { predano_at: kdy(-20), doruceno_at: kdy(-10) }, { packet_status: 'departed' }, {
          karta: `${predala(-20)} ${prevzal(-10)}`, od: den(-10), do: den(4), predano: den(-20), prevzato: den(-10), naDokladu: den(-20), splatnost: den(4),
        }],
        ['ví se jen o převzetí', { predano_at: null, doruceno_at: null }, DORUCENY, {
          karta: `Zákazník kus převzal ${ceskeDatum(den(-16))}${ZASILKOVNA}.`, od: den(-16), do: den(-2), predano: null, prevzato: den(-16), naDokladu: den(-16), splatnost: DNES,
        }],
      ];
      for (const [popis, osloveni, balik, ceka] of RADKY) {
        await over(await sBalikem(await od.zakazka(shop, { osloveni }), balik), ceka).catch((err) => { err.message = `${popis}: ${err.message}`; throw err; });
      }
    });

    test('balík objednávky odešel dřív než kus: o kusu neříká nic, ani když ho zákazník dávno má', async () => {
      const drive = await sBalikem(
        await od.zakazka(shop, { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null } }),
        { packet_status: 'delivered', packet_status_at: kdy(-38), doruceno_at: kdy(-38) },
      );
      await over(drive, { karta: '', narok: null, do: null });
    });

    test('dopravce balík nemá: karta se na něj ptá, odměna počká na skutečné předání nebo převzetí', async () => {
      const x = await sBalikem(await od.zakazka(shop, { osloveni: PREDANA }), { packet_status: 'received data' });
      await over(x, { karta: predala(-20), od: null, do: den(10), predano: den(-20), prevzato: null });
      await sql`UPDATE poptavky_pletarky SET doruceno_at = ${kdy(-3)} WHERE id = ${x.o}`;
      await over(x, {
        karta: `${predala(-20)} ${prevzal(-3)}`, od: den(-3), do: den(10), predano: den(-20), prevzato: den(-3), naDokladu: den(-20), splatnost: den(10),
      });
    });

    test('po výměně: v balíku jede kus nové pletařky, u původní platí jen to, co je zapsané u ní', async () => {
      const VYMENA = { stav: 'zrusena', duvod_zruseni: 'dohoda', rozhodnuto_at: kdy(-12) };
      for (const [zapsano, ceka] of [
        [{ predano_at: null, doruceno_at: null }, { karta: '', narok: 'dohoda', od: den(-12), do: null, predano: null, prevzato: null, naDokladu: null, splatnost: den(14) }],
        [{ predano_at: null, doruceno_at: kdy(-14) }, {
          karta: `Zákazník kus převzal ${ceskeDatum(den(-14))}.`, od: den(-12), do: DNES, predano: null, prevzato: den(-14), naDokladu: den(-14), splatnost: DNES,
        }],
      ]) {
        const puvodni = await od.zakazka(shop, { osloveni: { ...VYMENA, ...zapsano } });
        const nova = await od.dalsi(puvodni, { osloveni: {
          potvrzeno_at: kdy(-11), potvrzeni: sql.json({ cena: 800, termin: den(5), prizeDo: null, pletarkaPlatceDph: false }), predano_at: kdy(-6), odpoved_at: kdy(-13), odeslano_at: kdy(-14),
        } });
        await sBalikem(puvodni, { packet_status: 'delivered', doruceno_at: kdy(-3) });
        await over(puvodni, ceka);
        await over(nova, {
          karta: `${predala(-6)} ${prevzal(-3, ZASILKOVNA)}`, od: den(-3), do: den(11), predano: den(-6), prevzato: den(-3), naDokladu: den(-6), splatnost: den(11),
        });
      }
    });

    test('zrušená poptávka, u které převzetí zná jen Zásilkovna: počítá se její kus', async () => {
      const x = await sBalikem(await od.zakazka(shop, { osloveni: PREDANA }), { packet_status: 'departed' });
      await ukonci(x);
      assert.equal((await naKarte(x)).dny.text, predala(-20));
      await sql`UPDATE shop_orders SET packet_status = 'delivered', doruceno_at = ${kdy(-2)} WHERE id = ${x.objednavka}`;
      await over(x, {
        karta: `${predala(-20)} ${prevzal(-2, ZASILKOVNA)}`, od: den(-5), do: den(10), predano: den(-20), prevzato: den(-2), naDokladu: den(-20), splatnost: den(10),
      });
    });

    test('hotová bez zapsaných dní: nárok má, den předání se napřed zapíše', async () => {
      const x = await od.zakazka(shop, { stav: 'hotova', osloveni: { predano_at: null, doruceno_at: null } });
      await over(x, { karta: '', od: null, do: null, predano: null, prevzato: null });
    });
  });

  // ── Konec zakázky ────────────────────────────────────────────

  describe('konec zakázky', () => {
    const SLIBY = {
      cela: 'Odměnu vám zaplatíme celou.', cast: 'Zaplatíme vám část odměny podle toho', dohoda: 'Odměna za hotovou část platí tak, jak jsme se domluvili.',
    };
    const ZPET = {
      kus: /Kus a zbytek příze nám prosím pošlete|Kus zákazníkovi už neposílejte, pošlete ho na naše náklady nám/,
      prize: /Přízi a rozpracovaný kus nám prosím pošlete zpět/,
      domluva: /domluvíme se, co dál/,
    };
    const VAROVANI = {
      cela: 'slíbíme celou odměnu', cast: 'slíbíme část odměny', dohoda: 'platí podle vaší domluvy',
    };
    const nazev = (texty, text) => Object.keys(texty).filter((k) => (texty[k] instanceof RegExp ? texty[k].test(text) : text.includes(texty[k])));
    const jeden = (nazvy) => { assert.ok(nazvy.length < 2, nazvy.join(' a ')); return nazvy[0] ?? null; };

    /** Co o konci říkají jednotlivá místa: odměna ('cela' | 'cast' | 'dohoda' | null) a co má poslat zpátky ('kus' | 'prize' | null). */
    async function coKdoRika(x, duvod) {
      const { varovani, varovaniDuvodu } = moznostiVyberu(await zakazkaZDb(x), { now: NOW });
      const text = await ukonci(x, duvod);
      const [karta, ucet, r] = [await naKarte(x), await vUctu(x), await vKeSchvaleni(x)];
      const schvaleno = await od.schval(x, r?.narok === 'cela' ? {} : { castka: 300, duvod: 'Podle hotové části' });
      if (!schvaleno.ok) assert.equal(schvaleno.duvod, 'narok');
      return {
        odmena: {
          email: jeden(nazev(SLIBY, text)), narok: r?.narok ?? null, schvaleni: schvaleno.ok ? r?.narok : null,
          ...(ucet.odmena === undefined ? {} : { ucet: ucet.odmena }),
          ...(duvod ? { predem: jeden(nazev(VAROVANI, varovaniDuvodu[duvod] ?? '')) } : {}),
        },
        zpet: {
          email: jeden(nazev(ZPET, text)), karta: karta.cekaNaPrizi ? (karta.cekaNaKus ? 'kus' : 'prize') : null,
          ...(duvod ? { predem: jeden(nazev({ kus: 'Kus už má upletený.', prize: 'Příze už k ní odešla.' }, varovani.join(' '))) } : {}),
        },
        ucetChceZpet: ucet.vratitPrizi, cisloNeplati: text.includes('už nepoužívejte'),
      };
    }

    test('e-mail, karta, účet i schválení odměny říkají totéž, ať zakázka skončila jakkoli', async () => {
      const pl = await od.pletarka(shop);
      const [DAVNO, DALEKO] = ['2026-01-15', '2099-01-15'];
      const KONCE = [['zrušená poptávka', ''], ['vrátila ji', 'vratila'], ['neozývá se', 'neozyva'], ['neozývá se, po lhůtě', 'neozyva', DAVNO],
        ['dohoda', 'dohoda'], ['naše chyba', 'chyba'], ['vzala nabídku zpět', 'vzala-zpet']];
      const ANO_NE = [true, false];
      const zkusit = [];
      for (const potvrzeno of ANO_NE) {
        for (const [konec, duvod, termin = DALEKO] of KONCE.filter(([, d]) => !potvrzeno || d !== 'vzala-zpet')) {
          for (const predano of ANO_NE) for (const upleteno of ANO_NE) for (const cislo of ANO_NE) for (const doplnuje of ANO_NE) {
            // Doplňuje jen ta, která kus nepředala a po vrácení znovu neoznámila, že má upleteno.
            if (!doplnuje || (!predano && !upleteno)) zkusit.push({ potvrzeno, konec, duvod, termin, predano, upleteno, cislo, doplnuje, prize: true });
          }
          if (potvrzeno && ['', 'chyba'].includes(duvod)) {
            zkusit.push({ potvrzeno, konec, duvod, termin, predano: false, upleteno: false, cislo: false, doplnuje: false, prize: false });
          }
        }
      }

      const rozpory = [];
      const pocty = {};
      for (const { konec, duvod, termin, ...z } of zkusit) {
        const popis = [konec, ...Object.entries(z).map(([co, plati]) => `${plati ? '' : 'ne'}${co}`)].join(', ');
        const stav = !z.prize ? 'objednana' : z.predano && !duvod ? 'odeslana_zakaznikovi' : z.predano || z.upleteno ? 'poslat_zakaznikovi' : 'prize_odeslana';
        const x = await sBalikem(await od.zakazka(shop, { pl, stav, osloveni: {
          termin, ...(z.potvrzeno ? { potvrzeni: sql.json({ cena: 800, termin, prizeDo: null, pletarkaPlatceDph: false }) } : { potvrzeno_at: null, potvrzeni: null }),
          // Vyměnit pletařku jde jen, dokud kus není na cestě: předala ho, a přitom o tom ví jen zápis převzetí.
          predano_at: z.predano && !duvod ? kdy(-20) : null, doruceno_at: z.predano && duvod ? kdy(-16) : null,
          upleteno_at: z.upleteno ? kdy(-22) : null, ...(z.doplnuje ? { doplnit_text: 'Chybí fotka štítku', doplnit_at: kdy(-6) } : {}),
        } }), { packet_status: z.predano && !duvod ? 'departed' : 'cancelled' });
        if (z.cislo) await poslaneCislo(x);

        const rika = await coKdoRika(x, duvod);
        const { narok } = rika.odmena;
        pocty[narok] = (pocty[narok] ?? 0) + 1;
        const zapis = (co, hodnoty) => { if (new Set(Object.values(hodnoty)).size > 1) rozpory.push(`${popis}: ${co} ${JSON.stringify(hodnoty)}`); };
        zapis('odměna', rika.odmena);
        // Bez smlouvy a předání se o přízi po zrušení teprve domluvíme, karta ale vidí, že u ní je.
        if (rika.zpet.email === 'domluva') zapis('domluva', { email: true, bezSmlouvy: !z.potvrzeno && !z.predano && !duvod });
        else zapis('co poslat zpátky', rika.zpet);
        if (z.potvrzeno) zapis('příze zpátky v účtu', { ucet: rika.ucetChceZpet, karta: rika.zpet.karta !== null });
        zapis('číslo zásilky neplatí', { email: rika.cisloNeplati, maBy: z.cislo && !z.predano });
        zapis('po předání nic zpátky', { email: rika.zpet.email === null || !z.predano, maBy: true });
      }
      assert.deepEqual(rozpory, []);
      // Podle podmínek (body 6.2, 7.1 a 8.2): předaný a hotový kus celá, bez smlouvy a předání nic.
      assert.deepEqual([zkusit.length, pocty], [132, { cela: 67, cast: 11, dohoda: 8, null: 46 }]);
    });

    test('kus vrácený k doplnění: zrušená potom je rozpracovaná, zrušená předtím hotová, i když už číslo zásilky má', async () => {
      for (const cislo of [false, true]) {
        const upletena = async () => {
          const x = await sBalikem(await od.zakazka(shop, {
            stav: cislo ? 'poslat_zakaznikovi' : 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null, upleteno_at: kdy(-8) },
          }), { packet_status: 'cancelled' });
          if (cislo) await poslaneCislo(x);
          return x;
        };
        const [predtim, potom] = [await upletena(), await upletena()];
        ok(await vratitKDoplneni(sql, potom.p.id, { osloveniId: potom.o, text: 'Pošlete prosím ještě fotku rubu.', now: NOW, posli: async () => ({ id: 'naoko' }), odstupMs: 0 }));
        const [hotova, rozpracovana] = [await coKdoRika(predtim, ''), await coKdoRika(potom, '')];
        assert.deepEqual([hotova.odmena, hotova.zpet], [{ email: 'cela', narok: 'cela', schvaleni: 'cela', ucet: 'cela' }, { email: 'kus', karta: 'kus' }], `číslo ${cislo}`);
        assert.deepEqual([rozpracovana.odmena, rozpracovana.zpet],
          [{ email: 'cast', narok: 'cast', schvaleni: 'cast', ucet: 'cast' }, { email: 'prize', karta: 'prize' }], `číslo ${cislo}`);
        assert.deepEqual([hotova.cisloNeplati, rozpracovana.cisloNeplati], [cislo, cislo]);
      }
    });

    test('karta řekne, na co se čeká: hotový kus a zbytek příze, nebo příze', async () => {
      for (const [upleteno, veta, otazka] of [
        [kdy(-8), 'Čeká se na kus a zbytek příze', 'Vrátila pletařka Marie Smyšlená kus a zbytek příze?'],
        [null, 'Čeká se na vrácení příze', 'Vrátila pletařka Marie Smyšlená přízi?'],
      ]) {
        const x = await od.zakazka(shop, { stav: 'prize_odeslana', osloveni: { predano_at: null, doruceno_at: null, upleteno_at: upleteno } });
        await ukonci(x);
        const res = await obsluha.get(await verejna(sql, `/ucetnictvi/poptavky/${x.p.id}`));
        const html = await res.text();
        assert.equal(res.status, 200);
        assert.deepEqual(html.match(/Čeká se na (?:kus a zbytek příze|vrácení příze)/g), [veta]);
        assert.ok(html.includes(`data-potvrdit="${otazka} `), otazka);
      }
    });
  });

  // ── Snímek a archiv ──────────────────────────────────────────

  test('snímek v odměně a archiv smlouvy mají tutéž cenu, termín, den smlouvy a znění podmínek', async () => {
    const potvrzeni = { cena: 800, termin: den(-10), prizeDo: den(-35), pletarkaPlatceDph: false, verze: '2026-12-28' };
    const SMLOUVY = [
      ['beze změny', {}, { cena: 800, termin: den(-10) }],
      ['příze dorazila později', { prize_prijata_dne: den(-31) }, { cena: 800, termin: den(-6) }],
      ['domluvená změna', { zmeny: sql.json([{ kdy: kdy(-30).toISOString(), cena: 900, termin: den(-3) }]) }, { cena: 900, termin: den(-3) }],
    ];
    const DOKLADY = { doklad: {}, vyuctovani: S_VYUCTOVANIM, faktura: { profil: { ico: ICO }, udaje: { narozeni: null } } };
    for (const [popis, osloveni, dohoda] of SMLOUVY) {
      for (const [druh, kdoJe] of Object.entries(DOKLADY)) {
        const x = await od.zakazka(shop, { ...kdoJe, osloveni: { potvrzeni: sql.json(potvrzeni), ...osloveni } });
        const { id } = ok(druh === 'faktura'
          ? await priraditFakturu(sql, { osloveniId: x.o, invoiceId: (await od.faktura({ amount: dohoda.cena, total_amount: dohoda.cena })).id, now: NOW })
          : await od.schval(x, { castka: dohoda.cena }));
        const odmena = await od.odmena(id);
        const archiv = await vArchivu(x);
        assert.equal(odmena.druh, druh);
        assert.deepEqual(odmena.prijemce.dohoda, { ...dohoda, verze: '2026-12-28' }, `${popis}, ${druh}`);
        assert.deepEqual(archiv.data.dohoda, dohoda, `${popis}, ${druh}: archiv`);
        assert.equal(archiv.data.potvrzeni.verze, odmena.prijemce.dohoda.verze);
        if (druh !== 'faktura') assert.deepEqual(odmena.prijemce.smlouva, { potvrzena: prazskeDatum(archiv.kdy) });
      }
    }
  });

  // ── Mazání ───────────────────────────────────────────────────

  describe('smazání profilu a poptávky', () => {
    /** Zaplacená odměna s PDF u hotové zakázky. Vrací, co po ní musí zůstat: řádek odměny, její doklad a soubor. */
    async function zaplacena(kdoJe = {}, osloveni = {}) {
      const x = await od.zakazka(shop, { ...kdoJe, stav: 'hotova', osloveni });
      const { id } = ok(await od.schval(x));
      ok(await dokoncitDoklad(sql, id, { pdf: async () => PDF, posli: async () => ({ id: 'naoko' }) }));
      const o = await od.odmena(id);
      await od.zaplat(o);
      return { x, zustane: await zaznam(id) };
    }
    async function zaznam(id) {
      const odmena = { ...await od.odmena(id) };
      const doklad = { ...(odmena.receipt_id ? await od.uctenkaPodleId(odmena.receipt_id) : await od.fakturaPodleId(odmena.invoice_id)) };
      return { odmena, doklad, soubor: existsSync(path.join(MEDIA_DIR, doklad.attachment_path)) };
    }
    const zbylo = async (x) => (await sql`
      SELECT (SELECT COUNT(*)::int FROM pletarky WHERE id = ${x.pl.id}) AS profil,
             (SELECT COUNT(*)::int FROM pletarky_vyplatni_udaje WHERE pletarka_id = ${x.pl.id}) AS udaje,
             (SELECT COUNT(*)::int FROM pletarky_archiv WHERE pletarka_id = ${x.pl.id} AND druh = 'smlouva') AS archiv`)[0];

    test('smazaný profil: odměna, její doklad, snímek i soubor zůstanou beze změny', async () => {
      for (const kdoJe of [{}, S_VYUCTOVANIM]) {
        const { x, zustane } = await zaplacena(kdoJe);
        assert.equal(zustane.soubor, true);
        ok(await smazatPletarku(sql, x.pl.id, { uplne: true, now: NOW }));
        assert.deepEqual(await zbylo(x), { profil: 0, udaje: 0, archiv: 1 });
        assert.deepEqual(await zaznam(zustane.odmena.id), zustane);
        assert.equal(zustane.odmena.prijemce.jmeno, 'Drahomíra Smyšlená');
      }
    });

    test('profil, údaje k výplatě a archiv jdou najednou: když se transakce nepotvrdí, nechybí ani nepřebývá nic', async () => {
      const { x, zustane } = await zaplacena();
      const VYPADEK = new Error('spojení spadlo při potvrzení');
      const spadne = new Proxy(sql, {
        get: (cil, co) => (co === 'begin' ? (prace) => cil.begin(async (tx) => { await prace(tx); throw VYPADEK; }) : cil[co]),
      });
      await assert.rejects(smazatPletarku(spadne, x.pl.id, { uplne: true, now: NOW }), VYPADEK);
      assert.deepEqual(await zbylo(x), { profil: 1, udaje: 1, archiv: 0 });
      assert.deepEqual(await zaznam(zustane.odmena.id), zustane);
    });

    test('smazaná poptávka: odměna, její doklad, snímek i soubor zůstanou beze změny', async () => {
      // Se závaznou smlouvou poptávku smazat nejde, dokud ji držíme. Tahle je z doby před ní.
      const { x, zustane } = await zaplacena({}, { potvrzeno_at: null, potvrzeni: null });
      const res = await obsluha.post(await verejna(sql, `/ucetnictvi/poptavky/${x.p.id}/smazat`));
      assert.deepEqual([res.status, res.headers.get('location')], [302, '/ucetnictvi/poptavky?smazano=1']);
      const [{ poptavek, osloveni }] = await sql`
        SELECT (SELECT COUNT(*)::int FROM poptavky WHERE id = ${x.p.id}) AS poptavek, (SELECT COUNT(*)::int FROM poptavky_pletarky WHERE id = ${x.o}) AS osloveni`;
      assert.deepEqual([poptavek, osloveni], [0, 0]);
      assert.deepEqual(await zaznam(zustane.odmena.id), zustane);
    });
  });

  // ── Náklad a vyřízení objednávky ─────────────────────────────

  test('náklad odměny je stejný, ať se schválila před automatickým vyřízením objednávky, nebo po něm', async () => {
    // Náklady se sčítají za celou firmu: rok, ve kterém nikdo jiný doklady nemá, a měsíc na každé pořadí.
    const ROK = 2066;
    uvolnit = await sledovaniPoJednom(sql);
    const naklad = async (mesic) => {
      const [prvni, posledni] = [`${mesic}-01`, `${mesic}-28`];
      const [n, zdroje, doma, cashflow] = await Promise.all([
        naklady(sql, prvni, posledni), financePoZdrojich(sql, prvni, posledni, 'day', [shop.id]),
        dataFinanci(sql, { obdobi: mesic }, new Date(`${posledni}T10:00:00Z`)), obsluha.get('/api/cashflow').then((res) => res.json()),
      ]);
      const castky = (z) => ['faktury', 'uctenky'].map((id) => z.find((r) => r.id === id)?.celkem ?? 0);
      return { celkem: n.celkem, pocty: n.pocty, eshop: castky(zdroje), doma: castky(doma.zdroje), cashflow: cashflow.find((m) => m.month === mesic)?.expense ?? 0 };
    };
    const ekonomika = async (x) => {
      const [order] = await sql`SELECT * FROM shop_orders WHERE id = ${x.objednavka}`;
      const items = await sql`SELECT * FROM shop_order_items WHERE order_id = ${x.objednavka}`;
      const { prace, celkem } = await nactiEkonomikuObjednavky(sql, { order, items, shop }, { smiPrace: true });
      return { stav: order.status, prace, celkem };
    };
    /** Dopravce kus převzal: sledování zásilek objednávku samo vyřídí. */
    const prevzalDopravce = async (x) => {
      const [{ tracking_number: cislo }] = await sql`UPDATE shop_orders SET packet_checked_at = NULL WHERE id = ${x.objednavka} RETURNING tracking_number`;
      const v = await tikSledovaniZasilek({ info() {}, warn() {}, error() {} }, {
        sql, now: NOW, notify: async () => {}, zpracuj: async () => {},
        nactiStav: async (c) => {
          if (c !== cislo) throw new Error('cizí zásilka');
          return { codeText: 'departed', statusText: 'na cestě', dateTime: kdy(-20), isReturning: false };
        },
        vyrid: (db, log, id, volby) => (id === x.objednavka ? vyridObjednavku(db, log, id, { ...volby, odesliFakturu: async () => {} }) : { vysledek: 'nic' }),
      });
      assert.ok(v.vyrizene.includes(x.objednavka), 'vyřídila se sama');
    };

    try {
      for (const [i, kdoJe] of [{}, S_VYUCTOVANIM].entries()) {
        const vysledky = [];
        for (const [j, schvalitDriv] of [true, false].entries()) {
          const mesic = `${ROK}-${String(1 + i * 2 + j).padStart(2, '0')}`;
          const x = await sBalikem(await od.zakazka(shop, { ...kdoJe, osloveni: { predano_at: kdy(-20), doruceno_at: kdy(-16) } }), { packet_status: 'received data', created_at: kdy(-30) });
          await sql`INSERT INTO shop_order_items (order_id, sku, supplier_code, name, quantity, price) VALUES (${x.objednavka}, 'PRACE', '', 'Práce pletařky', 1, 2500)`;
          const schval = async () => ok(await od.schval(x, { now: new Date(`${mesic}-10T10:00:00Z`) }));
          if (schvalitDriv) await schval();
          const [pred, zatim] = [await ekonomika(x), await naklad(mesic)];
          assert.deepEqual([pred.stav, zatim.celkem], ['Zaplaceno', schvalitDriv ? 800 : 0]);
          await prevzalDopravce(x);
          if (!schvalitDriv) {
            assert.deepEqual((await ekonomika(x)).prace, pred.prace, 'vyřízením se domluvená cena nemění');
            await schval();
          }
          const { stav, ...ekonom } = await ekonomika(x);
          assert.equal(stav, 'Vyřízena');
          assert.equal(ekonom.prace.nakup, 800);
          vysledky.push({ ...await naklad(mesic), ekonom });
        }
        assert.ok(isDeepStrictEqual(vysledky[0], vysledky[1]), JSON.stringify(vysledky));
        assert.deepEqual([vysledky[0].celkem, vysledky[0].cashflow], [800, 800]);
      }
    } finally {
      await sql`DELETE FROM interni_rady WHERE rok = ${ROK % 100} AND druh = 'OD'`;
      await uvolnit();
      uvolnit = null;
    }
  });
});
