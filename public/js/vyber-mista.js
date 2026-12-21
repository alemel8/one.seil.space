// Výdejní místo Zásilkovny z mapy (views/includes/vyber-mista.ejs).
//
// Tlačítko „Vybrat na mapě“ načte widget Zásilkovny (v6) až na požádání
// a otevře ho s klíčem z data-klic. Vybrané místo zapíše do dvou skrytých
// polí jen ke čtení (číslo a název) a ukáže ho; ručně se nezadává. Nabízí
// výdejní místa i Z-BOXy Zásilkovny v Česku, cizí dopravce ne: takové místo
// by Zásilkovna s naším podáním nepřijala (stejně jako web Dílny,
// src/app/pokladna/packeta.ts v jeho repu).
//
// Název místa má tvar jako registrace pletařky na webu Dílny:
// „Z-BOX Praha 7, Dělnická 213/12 (Trafika)“.
//
// Povinné místo (data-povinne) bez výběru formulář nepustí: kontrola běží
// na window ve fázi zachycení, tedy před potvrzovacím oknem (potvrzeni.js
// poslouchá na document), takže se nejdřív vybírá místo, pak potvrzuje.
// Skrytá pole ve vypnuté sadě (fieldset disabled) se nekontrolují.
//
// Pole jsou type=text (ne hidden): upravy.js je pak umí vrátit z rozepsaných
// úprav a porovnání při Uložit čte jejich defaultValue ze serveru, ne
// hodnotu nastavenou skriptem. Změnu hodnoty zvenku (rozepsané úpravy,
// reset formuláře) skript zachytí přes change a překreslí popis.
(function () {
  'use strict';

  const URL_WIDGETU = 'https://widget.packeta.com/v6/www/js/library.js';
  const LIMIT_NACTENI_MS = 15000;
  let nacitani = null;

  /** Načte skript widgetu; false = nenačetl se včas (blokovač, výpadek). Další pokus zkusí znovu. */
  function nactiWidget() {
    if (window.Packeta && window.Packeta.Widget) return Promise.resolve(true);
    if (nacitani) return nacitani;
    nacitani = new Promise((hotovo) => {
      const skript = document.createElement('script');
      let casovac = null;
      const konec = (ok) => {
        clearTimeout(casovac);
        if (!ok) { nacitani = null; skript.onload = skript.onerror = null; skript.remove(); }
        hotovo(ok);
      };
      casovac = setTimeout(() => konec(false), LIMIT_NACTENI_MS);
      skript.src = URL_WIDGETU;
      skript.async = true;
      skript.onload = () => konec(Boolean(window.Packeta && window.Packeta.Widget));
      skript.onerror = () => konec(false);
      document.head.appendChild(skript);
    });
    return nacitani;
  }

  /** Jaká místa widget nabídne: výdejní místa a Z-BOXy Zásilkovny v Česku. */
  function moznosti(obal) {
    const druh = obal.dataset.druh || 'jakekoli';
    const vendors = druh === 'z-box' ? [{ country: 'cz', group: 'zbox' }]
      : druh === 'misto' ? [{ country: 'cz' }]
        : [{ country: 'cz' }, { country: 'cz', group: 'zbox' }];
    return { language: 'cs', appIdentity: 'one.seil.space', vendors };
  }

  const text = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

  /** Odpověď widgetu → { id, nazev }, nebo null (místo cizího dopravce, bez čísla). */
  function prevod(misto) {
    if (!misto) return null;
    const id = text(misto.id);
    if (!/^\d+$/.test(id)) return null;
    if (misto.pickupPointType && misto.pickupPointType !== 'internal') return null;
    const jmeno = text(misto.name) || [text(misto.street), text(misto.city)].filter(Boolean).join(', ');
    const zbox = text(misto.group) === 'zbox';
    const predpona = zbox && !/^z-?box\b/i.test(jmeno) ? 'Z-BOX ' : '';
    const provozovna = text(misto.place);
    const nazev = `${predpona}${jmeno}${provozovna && provozovna !== jmeno ? ` (${provozovna})` : ''}`;
    return { id, nazev: nazev || `Výdejní místo ${id}` };
  }

  const pole = (obal) => ({
    id: obal.querySelector('[data-vyber-mista-id]'),
    nazev: obal.querySelector('[data-vyber-mista-nazev]'),
  });

  function chyba(obal, zprava) {
    const el = obal.querySelector('[data-vyber-mista-chyba]');
    obal.classList.toggle('je-chyba', Boolean(zprava));
    if (!el) return;
    el.textContent = zprava || '';
    el.hidden = !zprava;
  }

  /** Popis a tlačítka podle hodnot polí. */
  function prekresli(obal) {
    const { id, nazev } = pole(obal);
    if (!id || !nazev) return;
    const popis = obal.querySelector('[data-vyber-mista-popis]');
    const vybrano = Boolean(id.value || nazev.value);
    if (popis) {
      popis.textContent = '';
      if (vybrano) {
        popis.append(nazev.value || '(bez názvu)');
        if (id.value) {
          const cislo = document.createElement('span');
          cislo.className = 'vyber-mista-cislo';
          cislo.textContent = `ID ${id.value}`;
          popis.append(' ', cislo);
        }
      } else {
        const prazdne = document.createElement('span');
        prazdne.className = 'sekundarni';
        prazdne.textContent = 'Zatím nevybráno';
        popis.append(prazdne);
      }
    }
    const otevrit = obal.querySelector('[data-vyber-mista-otevrit]');
    if (otevrit) otevrit.textContent = vybrano ? 'Změnit na mapě' : 'Vybrat na mapě';
    const odebrat = obal.querySelector('[data-vyber-mista-odebrat]');
    if (odebrat) odebrat.hidden = !vybrano;
    if (vybrano) chyba(obal, '');
  }

  function nastav(obal, id, nazev) {
    const p = pole(obal);
    if (!p.id || !p.nazev) return;
    p.id.value = id;
    p.nazev.value = nazev;
    // input + change: rozepsané úpravy (upravy.js) i skripty stránek změnu uvidí.
    [p.id, p.nazev].forEach((el) => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    prekresli(obal);
  }

  async function otevri(obal, tlacitko) {
    const klic = obal.dataset.klic;
    if (!klic) return;
    chyba(obal, '');
    tlacitko.disabled = true;
    tlacitko.setAttribute('aria-busy', 'true');
    const puvodni = tlacitko.textContent;
    tlacitko.textContent = 'Načítám mapu…';
    let ok = false;
    try {
      ok = await nactiWidget();
    } finally {
      tlacitko.disabled = false;
      tlacitko.removeAttribute('aria-busy');
      tlacitko.textContent = puvodni;
    }
    if (!ok) {
      chyba(obal, 'Mapu Zásilkovny se nepodařilo načíst. Zkontrolujte připojení a zkuste to znovu.');
      return;
    }
    window.Packeta.Widget.pick(klic, (misto) => {
      if (!misto) { tlacitko.focus(); return; } // zavřeno bez výběru
      const vybrane = prevod(misto);
      if (!vybrane) {
        chyba(obal, 'Tohle místo Zásilkovna s naším podáním nepřijme (jiný dopravce). Vyberte výdejní místo nebo Z-BOX Zásilkovny.');
      } else {
        nastav(obal, vybrane.id, vybrane.nazev);
      }
      tlacitko.focus();
    }, moznosti(obal));
  }

  document.addEventListener('click', (e) => {
    const otevrit = e.target.closest && e.target.closest('[data-vyber-mista-otevrit]');
    if (otevrit) {
      const obal = otevrit.closest('[data-vyber-mista]');
      if (obal) { e.preventDefault(); otevri(obal, otevrit); }
      return;
    }
    const odebrat = e.target.closest && e.target.closest('[data-vyber-mista-odebrat]');
    if (odebrat) {
      const obal = odebrat.closest('[data-vyber-mista]');
      if (obal) {
        e.preventDefault();
        nastav(obal, '', '');
        const tl = obal.querySelector('[data-vyber-mista-otevrit]');
        if (tl) tl.focus();
      }
    }
  });

  // Hodnota změněná zvenku (vrácené rozepsané úpravy, předvyplnění skriptem stránky).
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || !el.matches('[data-vyber-mista-id], [data-vyber-mista-nazev]')) return;
    const obal = el.closest('[data-vyber-mista]');
    if (obal) prekresli(obal);
  });
  // Reset formuláře vrátí hodnoty ze serveru až po události.
  document.addEventListener('reset', (e) => {
    const form = e.target;
    setTimeout(() => {
      document.querySelectorAll('[data-vyber-mista]').forEach((obal) => {
        const { id } = pole(obal);
        if (id && id.form === form) prekresli(obal);
      });
    }, 0);
  });

  // Povinné místo: před potvrzovacím oknem i před odesláním.
  window.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const chybi = Array.from(document.querySelectorAll('[data-vyber-mista][data-povinne]')).find((obal) => {
      const { id } = pole(obal);
      return id && id.form === form && !id.matches(':disabled') && !id.value;
    });
    if (!chybi) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    chyba(chybi, 'Vyberte výdejní místo na mapě Zásilkovny.');
    const tl = chybi.querySelector('[data-vyber-mista-otevrit]');
    chybi.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (tl) tl.focus({ preventScroll: true });
  }, true);

  // Veřejně pro skripty stránek (předvyplnění ze zakázky apod.).
  window.seilVyberMista = { nastav, prevod };
})();
