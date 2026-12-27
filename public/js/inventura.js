// Inventura (views/pages/obchod/sklad-inventura.ejs): každý napočítaný počet se
// hned uloží na server do rozpracované inventury. Ukládá se po krátké pauze
// v psaní, při opuštění pole a při zaškrtnutí balíku; prázdné pole uložení zruší.
//
// Řádek má nejvýš jeden běžící požadavek, změna během něj se pošle po něm, takže
// starší počet nikdy nepřepíše novější. Co se neuloží (výpadek sítě), zůstane
// označené, zkusí se znovu a odchod ze stránky se zeptá.
//
// Enter a šipky dolů a nahoru přecházejí mezi poli. seilUlozRozepsane() volá
// filtr (filtry.js), než stránku načte znovu.
(function () {
  'use strict';

  const tabulka = document.querySelector('[data-inventura-tabulka]');
  if (!tabulka) return;
  const PRODLEVA_MS = 700;
  const radky = [...tabulka.querySelectorAll('tr[data-karta]')];
  const stavy = new Map(radky.map(tr => [tr, { casovac: null, zmena: false, bezi: null, chyba: false }]));
  const formular = document.getElementById('zauctovani');
  const celkovy = document.querySelector('[data-ukladani]');
  const hotovo = document.querySelector('[data-hotovo]');
  const ulozenych = document.querySelector('[data-ulozenych]');

  const pole = tr => tr.querySelector('[data-napocitano]');
  const pocet = tr => pole(tr).value.replace(/\s/g, '');
  const zaskrtnute = tr => [...tr.querySelectorAll('[data-odeslane]:checked')];

  // ── Zobrazení ─────────────────────────────────────────────
  function popis(tr, text, druh = '') {
    const el = tr.querySelector('[data-radek-stav]');
    el.textContent = text;
    el.dataset.druh = druh;
    el.removeAttribute('title');
  }

  function rozdil(tr) {
    const text = pocet(tr);
    const el = tr.querySelector('[data-rozdil]');
    if (!/^\d+$/.test(text)) { el.textContent = ''; return; }
    const odeslo = zaskrtnute(tr).reduce((s, x) => s + Number(x.dataset.odeslane), 0);
    const n = Number(text) - (Number(tr.dataset.naSklade) - odeslo);
    el.textContent = n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0';
  }

  function prehled() {
    const vse = [...stavy.values()];
    const chyb = vse.filter(s => s.chyba).length;
    celkovy.textContent = chyb ? `Neuloženo: ${chyb}` : vse.some(s => s.bezi || s.zmena) ? 'Ukládám…' : '';
    celkovy.dataset.druh = chyb ? 'chyba' : '';
  }

  function nastavUlozeno(tr, ano) {
    if (tr.hasAttribute('data-ulozeno') === ano) return;
    tr.toggleAttribute('data-ulozeno', ano);
    const o = ano ? 1 : -1;
    hotovo.textContent = Number(hotovo.textContent) + o;
    const n = Number(ulozenych.textContent) + o;
    ulozenych.textContent = n;
    document.querySelectorAll('[data-zauctovat]').forEach(b => { b.disabled = n < 1; });
    formular.dataset.potvrdit = formular.dataset.potvrdit.replace(/\(\d+\)/, `(${n})`);
  }

  // ── Ukládání ──────────────────────────────────────────────
  async function posli(tr) {
    const s = stavy.get(tr);
    const napocitano = pocet(tr);
    const bezPoctu = napocitano === '' && zaskrtnute(tr).length > 0;
    popis(tr, 'Ukládám…');
    try {
      const r = await fetch('/obchod/sklad/inventura/karta', {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ karta: tr.dataset.karta, napocitano, znacka: tr.dataset.znacka, odeslane: zaskrtnute(tr).map(x => x.value) }),
      });
      // Vypršelé přihlášení přesměruje na stránku, ne na JSON.
      if (!(r.headers.get('content-type') || '').includes('json')) {
        throw new Error(r.redirected ? 'Neuloženo, přihlaste se znovu' : 'Neuloženo');
      }
      const d = await r.json();
      if (!r.ok) throw new Error(d.chyba || 'Neuloženo');
      s.chyba = false;
      // Další počet už čeká: ať se posoudí proti stavu, který člověk viděl.
      if (!s.zmena) tr.dataset.znacka = d.znacka;
      const puvodne = tr.dataset.naSklade;
      tr.dataset.naSklade = d.naSklade;
      tr.querySelector('[data-sklad]').textContent = d.naSklade;
      tr.toggleAttribute('data-zmeneno', d.zmeneno);
      tr.querySelector('[data-zmena]').hidden = !d.zmeneno;
      if (d.zmeneno) {
        tr.querySelector('[data-zmena-text]').textContent = puvodne !== String(d.naSklade)
          ? `Stav se mezitím změnil z ${puvodne} na ${d.naSklade} ks.` : 'U karty se mezitím změnily pohyby nebo rezervace.';
      }
      nastavUlozeno(tr, napocitano !== '');
      rozdil(tr);
      popis(tr, napocitano !== '' ? 'Uloženo ✓' : bezPoctu ? 'Doplňte počet' : '', bezPoctu ? 'chyba' : '');
    } catch (err) {
      s.chyba = true;
      popis(tr, err instanceof TypeError ? 'Neuloženo, výpadek spojení' : err.message, 'chyba');
    }
  }

  function uloz(tr) {
    const s = stavy.get(tr);
    clearTimeout(s.casovac);
    if (s.bezi) return s.bezi; // smyčka níž pošle i tuhle změnu
    if (!s.zmena && !s.chyba) return Promise.resolve();
    s.bezi = (async () => {
      do { s.zmena = false; await posli(tr); } while (s.zmena);
      s.bezi = null;
      prehled();
    })();
    prehled();
    return s.bezi;
  }

  function zmeneno(tr, prodleva) {
    const s = stavy.get(tr);
    s.zmena = true;
    clearTimeout(s.casovac);
    if (prodleva) s.casovac = setTimeout(() => uloz(tr), prodleva);
    else uloz(tr);
    prehled();
  }

  /** Doukládá všechno; true, když je uložené všechno. */
  async function ulozVse() {
    await Promise.all(radky.map(uloz));
    return ![...stavy.values()].some(s => s.chyba || s.zmena);
  }
  window.seilUlozRozepsane = ulozVse;

  tabulka.addEventListener('input', e => {
    if (!e.target.matches('[data-napocitano]')) return;
    const tr = e.target.closest('tr');
    rozdil(tr);
    zmeneno(tr, PRODLEVA_MS);
  });
  tabulka.addEventListener('change', e => {
    const tr = e.target.closest('tr[data-karta]');
    if (e.target.matches('[data-odeslane]')) { rozdil(tr); zmeneno(tr, 0); }
    else if (e.target.matches('[data-napocitano]')) uloz(tr);
  });
  tabulka.addEventListener('click', e => {
    if (e.target.closest('[data-plati]')) zmeneno(e.target.closest('tr'), 0);
  });
  tabulka.addEventListener('focusin', e => { if (e.target.matches('[data-napocitano]')) e.target.select(); });

  tabulka.addEventListener('keydown', e => {
    if (!e.target.matches('[data-napocitano]') || e.isComposing) return;
    const krok = { Enter: 1, ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!krok) return;
    e.preventDefault();
    uloz(e.target.closest('tr'));
    const cil = radky[radky.indexOf(e.target.closest('tr')) + krok];
    if (cil) pole(cil).focus();
    else e.target.blur();
  });

  // Zaúčtování bere jen to, co je na serveru: nejdřív doukládá, pak teprve otázka
  // (window ve fázi zachycení je před potvrzeni.js na dokumentu).
  let doulozeno = false;
  window.addEventListener('submit', async e => {
    if (e.target !== formular || doulozeno) return;
    const ceka = [...stavy.values()].some(s => s.zmena || s.bezi || s.chyba);
    if (!ceka) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!(await ulozVse())) {
      const tr = radky.find(x => stavy.get(x).chyba);
      if (tr) pole(tr).focus();
      return;
    }
    if (Number(ulozenych.textContent) < 1) return;
    doulozeno = true;
    try { formular.requestSubmit(); } finally { doulozeno = false; }
  }, true);

  window.addEventListener('online', () => { void ulozVse(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) void ulozVse(); });
  window.addEventListener('beforeunload', e => {
    const vse = [...stavy.values()];
    if (vse.some(s => s.zmena && !s.bezi)) void ulozVse();
    if (vse.some(s => s.chyba)) e.preventDefault();
  });
  // Zpět z mezipaměti prohlížeče by ukázalo staré počty.
  window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

  // ── Hlavička tabulky pod lištou ───────────────────────────
  const lista = document.querySelector('[data-inventura-lista]');
  const zmer = () => document.documentElement.style.setProperty('--inventura-lista', `${lista.offsetHeight}px`);
  zmer();
  new ResizeObserver(zmer).observe(lista);
})();
