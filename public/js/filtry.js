// Filtry seznamů: okamžité filtrování a zapamatované filtry.
//
// Filtr je formulář GET s třídou filtr-lista nebo s atributem data-filtr.
// Tlačítko Filtrovat nemá (jen v <noscript>), stránka se načte znovu sama:
//   – výběr v rozbalovací nabídce, zaškrtnutí nebo přepnutí: hned,
//   – psaní do textového pole: po krátké pauze, když má aspoň MIN_ZNAKU znaků
//     nebo je prázdné (zrušení hledání); Enter hledá hned i s kratším textem,
//   – datum: po pauze, aby se nehledalo uprostřed psaní roku.
// Adresa se skládá stejně jako při odeslání formuláře a nahrazuje tu současnou
// (location.replace): Zpět z detailu vrátí seznam s filtrem, ale v historii
// nezůstává každý mezikrok psaní. Kurzor se po načtení vrátí do pole, kde
// člověk psal. Když během načítání píše dál, rozjeté načtení se zastaví
// a hledá se znovu s celým textem.
//
// Zapamatované filtry: stránka s filtrem si v sessionStorage (pro tenhle panel
// prohlížeče) uloží svůj dotaz, tedy pole filtru, stránku a velikost stránky.
// Když se na seznam člověk vrátí odjinud bez filtru v adrese (menu, „← Zpět“,
// odkaz z detailu), skript v hlavičce base.ejs adresu ještě před vykreslením
// doplní. Odkaz na tutéž stránku (Zrušit filtr, záložka, položka menu, na které
// člověk právě je) filtr nedoplní: tak se filtr ruší.
//
// Rozepsaný formulář jinde na stránce (výběr řádků) by nové načtení zahodilo,
// proto se filtr v tom případě nejdřív zeptá. Stránka, která ukládá průběžně,
// dá window.seilUlozRozepsane() → Promise<boolean> (true = všechno uložené).
//
// data-filtr-bez-pameti: formulář filtruje okamžitě, ale nic si nepamatuje
// (hledání uvnitř detailu).
(function () {
  'use strict';

  const MIN_ZNAKU = 3;
  const PRODLEVA_TEXT_MS = 450;
  const PRODLEVA_DATUM_MS = 800;
  const KLIC_STAVU = 'seil-filtr:';
  const KLIC_FOKUSU = 'seil-filtr-fokus';
  const VYBER = 'form.filtr-lista, form[data-filtr]';

  const jeFiltr = f => f instanceof HTMLFormElement && f.method === 'get' && f.matches(VYBER);
  const TEXTOVE = ['text', 'search', 'email', 'tel', 'url', 'number'];
  const jeTextove = el => el instanceof HTMLInputElement && TEXTOVE.includes(el.type);

  function cti(klic) { try { return sessionStorage.getItem(klic); } catch { return null; } }
  function zapis(klic, hodnota) { try { if (hodnota === null) sessionStorage.removeItem(klic); else sessionStorage.setItem(klic, hodnota); } catch {} }

  const formy = () => [...document.querySelectorAll(VYBER)].filter(jeFiltr);
  const poOdeslani = document.documentElement.hasAttribute('data-po-odeslani');

  // ── Uložení stavu seznamu ─────────────────────────────────
  // Jen parametry, které k seznamu patří: pole filtrů, stránka a co nese
  // patička stránkování (řazení, záložka). Jednorázové saved nebo error se
  // neukládají, jinak by se hláška ukazovala při každém návratu.
  function ulozStav() {
    if (poOdeslani) return;
    const vlastni = formy().filter(f => !f.hasAttribute('data-filtr-bez-pameti')
      && new URL(f.action, location.href).pathname === location.pathname);
    if (!vlastni.length) return;
    const klice = new Set(['page', 'velikost']);
    vlastni.forEach(f => { for (const el of f.elements) if (el.name) klice.add(el.name); });
    const patka = document.querySelector('.strankovani[data-seznam]');
    if (patka) {
      const u = new URL(patka.dataset.seznam, location.href);
      if (u.pathname === location.pathname) u.searchParams.forEach((_, k) => klice.add(k));
    }
    const dotaz = new URLSearchParams();
    new URLSearchParams(location.search).forEach((v, k) => { if (klice.has(k)) dotaz.append(k, v); });
    zapis(KLIC_STAVU + location.pathname, JSON.stringify({ d: dotaz.toString(), k: [...klice] }));
  }

  // ── Návrat kurzoru po načtení ─────────────────────────────
  function vratFokus() {
    const z = cti(KLIC_FOKUSU);
    if (!z) return;
    zapis(KLIC_FOKUSU, null);
    let f;
    try { f = JSON.parse(z); } catch { return; }
    if (f.cesta !== location.pathname || Date.now() - f.cas > 15000) return;
    const form = formy()[f.form];
    const pole = form && [...form.elements].find(el => el.name === f.pole && jeTextove(el));
    if (!pole) return;
    pole.focus({ preventScroll: true });
    const konec = pole.value.length;
    try { pole.setSelectionRange(konec, konec); } catch { /* number nemá výběr */ }
  }

  // ── Rozepsané formuláře jinde na stránce ──────────────────
  const rozepsane = new Set();
  const oznacRozepsane = e => {
    const f = e.target?.form;
    if (!f || jeFiltr(f) || f.method !== 'post' || e.target.matches?.('.stav-vyber')) return;
    rozepsane.add(f);
  };
  document.addEventListener('input', oznacRozepsane, true);
  document.addEventListener('change', oznacRozepsane, true);
  document.addEventListener('submit', e => rozepsane.delete(e.target), true);
  document.addEventListener('reset', e => rozepsane.delete(e.target), true);

  // ── Odeslání filtru ───────────────────────────────────────
  let casovac = null;
  let nacita = false;   // location.replace už běží
  let pta = false;      // otázka na rozepsané je otevřená

  function zastavRozjete() {
    clearTimeout(casovac);
    if (nacita) { nacita = false; try { window.stop(); } catch {} }
  }

  function adresa(form) {
    const u = new URL(form.action, location.href);
    u.search = new URLSearchParams(new FormData(form)).toString();
    return u; // kotvu z action (#crm) nechává i prohlížeč
  }

  // Zpět v otázce na rozepsané vrátí výběr nebo zaškrtnutí filtru, ať neukazuje,
  // co seznam neukazuje. Text zůstává, ten se dopíše nebo smaže.
  function vratPole(pole) {
    if (pole instanceof HTMLSelectElement) {
      const puvodni = [...pole.options].find(o => o.defaultSelected) || pole.options[0];
      if (puvodni) pole.value = puvodni.value;
    } else if (pole && (pole.type === 'checkbox' || pole.type === 'radio')) {
      pole.checked = pole.defaultChecked;
    }
  }

  async function odesli(form, pole) {
    if (pta || !form.isConnected) return;
    // Stránka s průběžným ukládáním (inventura) nejdřív doukládá; ptá se, jen když to nejde.
    let neulozene = false;
    if (typeof window.seilUlozRozepsane === 'function') {
      pta = true;
      neulozene = !(await window.seilUlozRozepsane());
      pta = false;
    }
    if ((neulozene || [...rozepsane].some(f => f.isConnected)) && typeof window.seilPotvrdit === 'function') {
      pta = true;
      const ok = await window.seilPotvrdit('Změna filtru načte stránku znovu a vyplněné údaje nebo vybrané řádky se ztratí.', {
        nadpis: 'Zahodit rozepsané?', ano: 'Zahodit a filtrovat', nebezpecne: true,
      });
      pta = false;
      if (!ok) { vratPole(pole); return; }
      rozepsane.clear();
    }
    const u = adresa(form);
    if (pole && jeTextove(pole)) {
      zapis(KLIC_FOKUSU, JSON.stringify({ cesta: u.pathname, form: formy().indexOf(form), pole: pole.name, cas: Date.now() }));
    }
    nacita = true;
    location.replace(u.href);
  }

  function naplanuj(form, pole, prodleva) {
    zastavRozjete();
    casovac = setTimeout(() => odesli(form, pole), prodleva);
  }

  document.addEventListener('input', e => {
    const pole = e.target;
    if (!jeTextove(pole) || !jeFiltr(pole.form)) return;
    zastavRozjete();
    const hodnota = pole.value.trim();
    if (hodnota === pole.defaultValue.trim()) return; // vrácené na to, co stránka ukazuje
    if (pole.type !== 'number' && hodnota.length > 0 && hodnota.length < MIN_ZNAKU) return;
    naplanuj(pole.form, pole, PRODLEVA_TEXT_MS);
  });

  document.addEventListener('change', e => {
    const pole = e.target;
    const form = pole?.form;
    if (!jeFiltr(form) || jeTextove(pole)) return;
    if (pole.type === 'date' || pole.type === 'month') { naplanuj(form, null, PRODLEVA_DATUM_MS); return; }
    // Období dokladů: Vlastní rozsah jen ukáže pole s daty, rychlé období je vymaže a filtruje.
    if (pole.matches('[data-filtr-obdobi]')) {
      const rozsah = form.querySelector('[data-filtr-rozsah]');
      if (rozsah) {
        const vlastni = pole.value === 'vlastni';
        rozsah.hidden = !vlastni;
        if (vlastni) { rozsah.querySelector('input')?.focus(); return; }
        rozsah.querySelectorAll('input').forEach(d => { d.value = ''; });
      }
    }
    if (pole instanceof HTMLSelectElement || pole.type === 'checkbox' || pole.type === 'radio') naplanuj(form, pole, 0);
  });

  // Enter v textovém poli hledá hned, i s kratším textem. Formulář se dvěma
  // textovými poli a bez tlačítka by se jinak Enterem neodeslal vůbec.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing || !jeTextove(e.target) || !jeFiltr(e.target.form)) return;
    e.preventDefault();
    zastavRozjete();
    odesli(e.target.form, e.target);
  });

  // Odeslání jinou cestou (tlačítko v <noscript> nebo skript) jde stejnou cestou.
  document.addEventListener('submit', e => {
    if (!jeFiltr(e.target) || e.defaultPrevented) return;
    e.preventDefault();
    zastavRozjete();
    odesli(e.target, document.activeElement?.form === e.target ? document.activeElement : null);
  });

  // Návrat tlačítkem Zpět (bfcache): rozjeté načtení už neplatí.
  window.addEventListener('pageshow', () => { nacita = false; pta = false; });

  ulozStav();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', vratFokus);
  else vratFokus();
})();
