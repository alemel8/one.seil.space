// Přehledy v rámci domovské stránky: domovská stránka (views/pages/home.ejs,
// Finance a Monitoring), Finanční přehled (views/pages/accounting/prehled.ejs),
// Marketing (views/pages/marketing/prehled.ejs) a Přehledy sekcí Práce,
// Monitoring, CRM a Obchod (views/pages/prehledy/, data.sekce).
// Co na stránce není, se nekreslí – každá část hledá své prvky.
//
// Data přijdou vložená ve stránce (#domovData), změna období (a u Marketingu
// e-shopu) si je stáhne z adresy v data-api (/api/prehled/finance,
// /api/ucetnictvi/prehled, /api/marketing/prehled) a monitoring se obnovuje
// sám každou minutu (z adresy v data-api-monitoring, jinak /api/prehled/monitoring).
// Přehled sekce nemá zvláštní API: změna období načte stránku znovu.
// Filtr zdrojů se počítá tady: server pošle každý zdroj zvlášť i s řadou
// do grafu, takže zapnutí a vypnutí zdroje je okamžité. Vypnuté zdroje si
// prohlížeč pamatuje (localStorage), období je v adrese.
//
// Jména zdrojů a aplikací jsou data od uživatelů – do stránky jdou jen
// přes textContent, nikdy přes innerHTML.
(function () {
  'use strict';

  const koren = document.getElementById('domov');
  const zdrojDat = document.getElementById('domovData');
  if (!koren || !zdrojDat) return;

  let data;
  try { data = JSON.parse(zdrojDat.textContent); } catch (e) { return; }

  const klid = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Stejná podmínka jako v domov.css: jen na širokém a vysokém okně má přehled pevnou výšku.
  const pevnaVyska = window.matchMedia('(min-width: 1100px) and (min-height: 660px)');
  const maChart = typeof window.Chart === 'function';
  if (maChart) {
    Chart.defaults.font.family = "'Space Grotesk', sans-serif";
    Chart.defaults.font.size = 11;
  }

  // ── Formátování ───────────────────────────────────────────────
  const CELA = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 0 });
  const DES1 = new Intl.NumberFormat('cs-CZ', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const kc = (v) => CELA.format(Math.round(v || 0)) + ' Kč';
  const cele = (v) => CELA.format(Math.round(v || 0));
  function kcKratce(v) {
    const a = Math.abs(v);
    if (a >= 1e6) return DES1.format(v / 1e6).replace(/,0$/, '') + ' mil.';
    if (a >= 1e3) return CELA.format(Math.round(v / 1e3)) + ' tis.';
    return CELA.format(Math.round(v));
  }
  /** Popisky osy: mezi 1 a 10 tisíci s desetinou, jinak by se kroky 1,5 a 2 tis. jmenovaly stejně. */
  const kcOsa = (v) => (Math.abs(v) >= 1e3 && Math.abs(v) < 1e4 ? `${DES1.format(v / 1e3).replace(/,0$/, '')} tis.` : kcKratce(v));
  const tvar = (n, jeden, dva, pet) => (n === 1 ? jeden : n >= 2 && n <= 4 ? dva : pet);
  const nazvyKroku = { day: 'Po dnech', week: 'Po týdnech', month: 'Po měsících' };
  const MESICE = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
  const MESICE_KRATKE = ['led', 'úno', 'bře', 'dub', 'kvě', 'čvn', 'čvc', 'srp', 'zář', 'říj', 'lis', 'pro'];

  function casKratce(iso, okno) {
    const d = new Date(iso);
    const hod = d.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' });
    return okno > 24 ? `${d.getDate()}. ${d.getMonth() + 1}. ${hod}` : hod;
  }
  function pred(minut) {
    if (minut == null) return '–';
    if (minut < 1) return 'právě teď';
    if (minut < 60) return `před ${minut} min`;
    const h = Math.round(minut / 60);
    if (h < 48) return `před ${h} h`;
    return `před ${Math.round(h / 24)} dny`;
  }

  const el = (tag, trida, text) => {
    const e = document.createElement(tag);
    if (trida) e.className = trida;
    if (text != null) e.textContent = text;
    return e;
  };
  const $ = (sel, kde) => (kde || koren).querySelector(sel);
  const $$ = (sel, kde) => Array.from((kde || koren).querySelectorAll(sel));

  // Úložiště: v anonymním okně může chybět nebo házet.
  const uloz = (k, v) => { try { window.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* nic */ } };
  const nacti = (k, vychozi) => { try { const v = window.localStorage.getItem(k); return v ? JSON.parse(v) : vychozi; } catch (e) { return vychozi; } };

  // ── Barvy z CSS (canvas proměnným nerozumí) ──────────────────
  let B = {};
  function nactiBarvy() {
    const s = getComputedStyle(koren);
    const g = (n) => s.getPropertyValue(n).trim();
    B = {
      prijmy: g('--g-prijmy'), naklady: g('--g-naklady'), zisk: g('--g-zisk'),
      faktury: g('--g-faktury'), uctenky: g('--g-uctenky'), mzdy: g('--g-mzdy'),
      ram: g('--g-ram'), cpu: g('--g-cpu'), disk: g('--g-disk'),
      mrizka: g('--g-mrizka'), osa: g('--g-osa'), popisky: g('--g-popisky'), plocha: g('--g-plocha'),
      slate: g('--slate') || '#8A93A3',
      reklama: g('--g-reklama'),
      kanaly: Object.fromEntries(['google_ads', 'sklik', 'organic', 'heureka', 'meta', 'direct', 'ostatni', 'zbozi', 'neznamy']
        .map(k => [k, g(`--k-${k}`)])),
    };
  }
  nactiBarvy();
  const barvaZdroje = (z) => (z.eshop ? z.eshop.barva : z.id === 'fakturace' ? B.prijmy : B[z.id] || B.osa);
  function sPruhlednosti(hex, a) {
    const h = hex.replace('#', '');
    const p = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const n = parseInt(p, 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }

  // ── Popisek grafů (jeden pro celou stránku) ──────────────────
  const tip = el('div', 'domov-tip');
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  function ukazTip(x, y, nadpis, radky) {
    tip.replaceChildren();
    if (nadpis) tip.appendChild(el('div', 'domov-tip-nadpis', nadpis));
    for (const r of radky) {
      const radek = el('div', 'domov-tip-radek');
      const znacka = el('i');
      znacka.style.setProperty('--barva', r.barva || B.osa);
      radek.append(znacka, el('b', null, r.hodnota), el('span', null, r.nazev));
      tip.appendChild(radek);
    }
    tip.classList.add('viditelny');
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    let left = x + 14;
    let top = y - h - 10;
    if (left + w > window.innerWidth - 8) left = x - w - 14;
    if (top < 8) top = y + 14;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  }
  const skryjTip = () => tip.classList.remove('viditelny');

  // ── Dopočítání čísel ──────────────────────────────────────────
  function pocitej(e, cil, format) {
    const od = typeof e._hodnota === 'number' ? e._hodnota : 0;
    e._hodnota = cil;
    if (klid || od === cil) { e.textContent = format(cil); return; }
    const start = performance.now();
    const delka = 750;
    cancelAnimationFrame(e._snimek);
    const krok = (t) => {
      const p = Math.min(1, (t - start) / delka);
      const k = 1 - Math.pow(1 - p, 4);
      e.textContent = format(od + (cil - od) * k);
      if (p < 1) e._snimek = requestAnimationFrame(krok);
      else e.textContent = format(cil);
    };
    e._snimek = requestAnimationFrame(krok);
  }

  // ── Sparkline (SVG s popiskem po najetí) ─────────────────────
  // opts: { hodnoty, popisky, barva, format, nazev, typ: 'plocha'|'sloupce', budouci, min, max }
  let idGradientu = 0;
  const SVG = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  };
  function sparkline(kontejner, opts, bezAnimace) {
    kontejner._spark = opts;
    const w = kontejner.clientWidth;
    const h = kontejner.clientHeight;
    kontejner.replaceChildren();
    if (!w || !h || !opts.hodnoty.length) return;
    const hodnoty = opts.hodnoty;
    const n = hodnoty.length;
    const budouci = opts.budouci || [];
    const platne = hodnoty.filter((v, i) => v != null && !budouci[i]);
    const min = opts.min != null ? opts.min : Math.min(0, ...platne);
    let max = opts.max != null ? opts.max : Math.max(...platne, 0);
    if (max === min) max = min + 1;
    const pad = 3;
    const y = (v) => pad + (h - pad * 2) * (1 - (v - min) / (max - min));
    const svg = svgEl('svg', { class: 'spark', viewBox: `0 0 ${w} ${h}`, width: w, height: h, role: 'img', 'aria-label': opts.nazev || 'Vývoj' });
    const barva = opts.barva;

    let xBodu;
    if (opts.typ === 'sloupce') {
      const krok = w / n;
      const sirka = Math.max(1.5, Math.min(10, krok * 0.62));
      xBodu = (i) => krok * i + krok / 2;
      const nula = y(0);
      for (let i = 0; i < n; i++) {
        const v = hodnoty[i];
        if (v == null || budouci[i]) continue;
        const vyska = Math.max(v !== 0 ? 2 : 0, Math.abs(nula - y(v)));
        svg.appendChild(svgEl('rect', {
          x: xBodu(i) - sirka / 2, y: v >= 0 ? nula - vyska : nula, width: sirka, height: vyska, rx: Math.min(2, sirka / 2), fill: barva, opacity: v >= 0 ? 0.85 : 0.5,
        }));
      }
    } else {
      const krok = n > 1 ? w / (n - 1) : w;
      xBodu = (i) => (n > 1 ? krok * i : w / 2);
      const body = [];
      for (let i = 0; i < n; i++) if (hodnoty[i] != null && !budouci[i]) body.push([xBodu(i), y(hodnoty[i])]);
      if (body.length) {
        const id = `spark${++idGradientu}`;
        const defs = svgEl('defs', {});
        const grad = svgEl('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 });
        grad.append(svgEl('stop', { offset: '0%', 'stop-color': barva, 'stop-opacity': 0.32 }), svgEl('stop', { offset: '100%', 'stop-color': barva, 'stop-opacity': 0 }));
        defs.appendChild(grad);
        svg.appendChild(defs);
        const cesta = body.map((b, i) => `${i ? 'L' : 'M'}${b[0].toFixed(1)},${b[1].toFixed(1)}`).join(' ');
        const dno = h;
        if (body.length > 1) {
          svg.appendChild(svgEl('path', { class: 'plocha', d: `${cesta} L${body[body.length - 1][0].toFixed(1)},${dno} L${body[0][0].toFixed(1)},${dno} Z`, fill: `url(#${id})` }));
        }
        const cara = svgEl('path', { class: 'cara', d: cesta, stroke: barva });
        svg.appendChild(cara);
        if (!klid && !bezAnimace && cara.getTotalLength) {
          const delka = cara.getTotalLength();
          cara.style.strokeDasharray = delka;
          cara.style.strokeDashoffset = delka;
          cara.getBoundingClientRect();
          cara.style.transition = 'stroke-dashoffset 900ms cubic-bezier(.2,.8,.2,1)';
          cara.style.strokeDashoffset = 0;
          setTimeout(() => { cara.style.strokeDasharray = ''; cara.style.strokeDashoffset = ''; }, 950);
        }
      }
    }

    if (opts.prah != null) {
      const yp = y(opts.prah).toFixed(1);
      const cara = svgEl('line', { class: 'prah', x1: 0, x2: w, y1: yp, y2: yp });
      svg.insertBefore(cara, svg.firstChild);
      const popis = svgEl('text', { class: 'prah-popis', x: w - 6, y: Number(yp) - 4, 'text-anchor': 'end' });
      popis.textContent = `${opts.prah} %`;
      svg.insertBefore(popis, svg.firstChild);
    }
    const ukazatel = svgEl('line', { class: 'ukazatel', x1: 0, x2: 0, y1: 0, y2: h });
    const bod = svgEl('circle', { class: 'bod', cx: 0, cy: 0, r: 3.5, fill: barva });
    svg.append(ukazatel, bod);
    const zasah = svgEl('rect', { x: 0, y: 0, width: w, height: h, fill: 'transparent' });
    svg.appendChild(zasah);
    const najeti = (ev) => {
      const r = svg.getBoundingClientRect();
      const px = ev.clientX - r.left;
      const i = opts.typ === 'sloupce'
        ? Math.max(0, Math.min(n - 1, Math.floor(px / (w / n))))
        : Math.max(0, Math.min(n - 1, Math.round(n > 1 ? px / (w / (n - 1)) : 0)));
      const v = hodnoty[i];
      const x = xBodu(i);
      ukazatel.setAttribute('x1', x); ukazatel.setAttribute('x2', x);
      if (v != null && !budouci[i]) {
        bod.setAttribute('cx', x); bod.setAttribute('cy', opts.typ === 'sloupce' ? y(v) : y(v));
        bod.style.display = '';
      } else bod.style.display = 'none';
      svg.classList.add('aktivni');
      ukazTip(r.left + x, r.top + (v != null ? y(v) : h / 2), opts.popisky ? opts.popisky[i] : '', [{
        barva, nazev: opts.nazev || '', hodnota: v == null || budouci[i] ? '–' : opts.format(v),
      }]);
    };
    zasah.addEventListener('pointermove', najeti);
    zasah.addEventListener('pointerdown', najeti);
    zasah.addEventListener('pointerleave', () => { svg.classList.remove('aktivni'); skryjTip(); });
    kontejner.appendChild(svg);
  }
  // Přepočet sparklinů při změně velikosti karty.
  const sledovaniVelikosti = 'ResizeObserver' in window ? new ResizeObserver((zaznamy) => {
    for (const z of zaznamy) {
      const k = z.target;
      if (k._spark && (k._sirka !== k.clientWidth || k._vyska !== k.clientHeight)) {
        k._sirka = k.clientWidth; k._vyska = k.clientHeight;
        sparkline(k, k._spark, true);
      }
    }
  }) : null;
  function kresliSpark(kontejner, opts) {
    if (!kontejner) return;
    kontejner._sirka = kontejner.clientWidth; kontejner._vyska = kontejner.clientHeight;
    sparkline(kontejner, opts);
    if (sledovaniVelikosti && !kontejner._sledovano) { sledovaniVelikosti.observe(kontejner); kontejner._sledovano = true; }
  }

  // Svislá čára pod kurzorem v grafech Chart.js.
  const krizPlugin = {
    id: 'domovKriz',
    afterDatasetsDraw(chart) {
      const aktivni = chart.tooltip && chart.tooltip.getActiveElements ? chart.tooltip.getActiveElements() : [];
      if (!aktivni.length) return;
      const x = aktivni[0].element.x;
      const { top, bottom } = chart.chartArea;
      const c = chart.ctx;
      c.save();
      c.strokeStyle = B.osa;
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x, top); c.lineTo(x, bottom); c.stroke();
      c.restore();
    },
  };
  function vnejsiTip(sestav) {
    return (ctx) => {
      const t = ctx.tooltip;
      if (!t || t.opacity === 0 || !t.dataPoints || !t.dataPoints.length) { skryjTip(); return; }
      const r = ctx.chart.canvas.getBoundingClientRect();
      const { nadpis, radky } = sestav(t.dataPoints[0].dataIndex, t.dataPoints);
      ukazTip(r.left + t.caretX, r.top + t.caretY, nadpis, radky);
    };
  }
  const osaY = (format, extra) => Object.assign({
    beginAtZero: true,
    border: { display: false },
    grid: { color: B.mrizka, drawTicks: false },
    ticks: { color: B.popisky, padding: 8, maxTicksLimit: 5, callback: format },
  }, extra || {});
  const osaX = (extra) => Object.assign({
    border: { color: B.osa },
    grid: { display: false },
    ticks: { color: B.popisky, maxRotation: 0, autoSkip: true, autoSkipPadding: 12 },
  }, extra || {});

  // ════════════════════════════════════════════════════════════
  //  STRÁNKY
  // ════════════════════════════════════════════════════════════
  const taby = $$('.domov-tab');
  const ukazatelTabu = $('.domov-tab-ukazatel');
  let strana = koren.dataset.strana || 'prehled';

  function posunUkazatel() {
    const aktivni = taby.find(t => t.dataset.strana === strana);
    if (!aktivni || !ukazatelTabu) return;
    ukazatelTabu.style.width = `${aktivni.offsetWidth}px`;
    ukazatelTabu.style.transform = `translateX(${aktivni.offsetLeft}px)`;
  }

  function prepniStranu(nova, fokus) {
    if (!$(`#strana-${nova}`)) return;
    const poradi = taby.map(t => t.dataset.strana);
    const smer = poradi.indexOf(nova) >= poradi.indexOf(strana) ? 1 : -1;
    strana = nova;
    koren.dataset.strana = nova;
    for (const t of taby) {
      const ano = t.dataset.strana === nova;
      t.setAttribute('aria-selected', String(ano));
      t.tabIndex = ano ? 0 : -1;
      if (ano && fokus) t.focus();
    }
    for (const s of $$('.domov-strana')) {
      const ano = s.id === `strana-${nova}`;
      s.style.setProperty('--smer', ano ? -smer : smer);
      s.hidden = !ano;
      s.inert = !ano;
    }
    for (const f of $$('[data-filtry]')) f.hidden = !f.dataset.filtry.split(' ').includes(nova);
    zavriPanely();
    posunUkazatel();
    if (nova === 'navstevnost') obnovTedNaWebu();
    zapisAdresu();
    if (nova === 'monitoring') kresliMonitoringDetail();
    // Grafy na stránce, která byla skrytá (display: none na úzkém okně), neznají velikost.
    requestAnimationFrame(() => {
      for (const g of Object.values(grafy)) if (g) g.resize();
      for (const k of $$(`#strana-${nova} [data-spark]`)) if (k._spark) kresliSpark(k, k._spark);
      const s = $('[data-aplikace="prehled"]');
      if (s && nova === 'prehled') vejdiSe(s);
    });
  }

  taby.forEach((t, i) => {
    t.addEventListener('click', () => prepniStranu(t.dataset.strana));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const dalsi = taby[(i + (e.key === 'ArrowRight' ? 1 : taby.length - 1)) % taby.length];
      prepniStranu(dalsi.dataset.strana, true);
    });
  });
  for (const b of $$('[data-na-stranu]')) b.addEventListener('click', () => prepniStranu(b.dataset.naStranu));
  for (const s of $$('.domov-strana')) s.inert = s.hidden;

  // ── Adresa: období, stránka a okno přežijí obnovení stránky ────
  function zapisAdresu() {
    const p = new URLSearchParams();
    const F = obdobiData();
    if (F && F.obdobi.obdobi !== 'tento-mesic') {
      p.set('obdobi', F.obdobi.obdobi);
      if (F.obdobi.obdobi === 'vlastni') { p.set('od', F.obdobi.od); p.set('do', F.obdobi.do); }
    }
    if (data.marketing && data.marketing.eshop) p.set('eshop', data.marketing.eshop);
    if (taby.length && strana !== taby[0].dataset.strana) p.set('strana', strana);
    if (data.monitoring && oknoDetailu !== 24) p.set('okno', String(oknoDetailu));
    const q = p.toString();
    history.replaceState(history.state, '', q ? `${location.pathname}?${q}` : location.pathname);
  }

  // ── Vyskakovací panely ────────────────────────────────────────
  function zavriPanely(krome) {
    for (const v of $$('.domov-vyber')) {
      if (v === krome) continue;
      const panel = $('.domov-panel', v);
      const tl = $('[aria-haspopup]', v);
      if (panel && !panel.hidden) { panel.hidden = true; if (tl) tl.setAttribute('aria-expanded', 'false'); }
    }
  }
  for (const v of $$('.domov-vyber')) {
    const tl = $('[aria-haspopup]', v);
    const panel = $('.domov-panel', v);
    if (!tl || !panel) continue;
    tl.addEventListener('click', () => {
      const otevrit = panel.hidden;
      zavriPanely(v);
      panel.hidden = !otevrit;
      tl.setAttribute('aria-expanded', String(otevrit));
      if (otevrit) {
        if (v.id === 'vyberObdobi') pripravPanelObdobi();
        const prvni = panel.querySelector('[aria-checked="true"], input, button');
        if (prvni) prvni.focus({ preventScroll: true });
      }
    });
    v.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.hidden) { panel.hidden = true; tl.setAttribute('aria-expanded', 'false'); tl.focus(); }
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.domov-vyber')) zavriPanely();
  });

  // ════════════════════════════════════════════════════════════
  //  FINANCE
  // ════════════════════════════════════════════════════════════
  const grafy = {};
  /** Data, ke kterým patří výběr období: Finance, Marketing, nebo přehled sekce s obdobím. */
  const obdobiData = () => data.finance || data.marketing || (data.sekce && data.sekce.obdobi ? data.sekce : null);
  const KLIC_ZDROJU = 'seil-domov-vypnute-zdroje';
  const vypnute = new Set(nacti(KLIC_ZDROJU, []));
  // Režim každého grafu příjmů a výdajů zvlášť (tržby a náklady, pohyby na účtu).
  const KLICE_REZIMU = { finance: 'seil-domov-rezim-grafu', banka: 'seil-prehled-rezim-banky', marketing: 'seil-marketing-rezim-grafu' };
  const rezimy = {};
  for (const g of Object.keys(KLICE_REZIMU)) rezimy[g] = nacti(KLICE_REZIMU[g], 'kroky') === 'kumulativne' ? 'kumulativne' : 'kroky';

  const zapnuty = (z) => !vypnute.has(z.id);
  const soucet = (pole, f) => pole.reduce((s, x) => s + (f(x) || 0), 0);
  const souctyRad = (zdroje, kroky, klic = 'rada') => kroky.map((_, i) => soucet(zdroje, z => z[klic] && z[klic][i]));
  // Zdroj roku nese jen id; příjem je fakturace a každý e-shop.
  const jePrijem = (id) => id === 'fakturace' || id.startsWith('eshop:');

  function spocitej() {
    const F = data.finance;
    const prijmy = F.zdroje.filter(z => z.druh === 'prijem' && zapnuty(z));
    const naklady = F.zdroje.filter(z => z.druh === 'naklad' && zapnuty(z));
    const eshopy = prijmy.filter(z => z.objednavky);
    const budouci = F.kroky.map(k => k.budouci);
    const radaPrijmu = souctyRad(prijmy, F.kroky);
    const radaNakladu = souctyRad(naklady, F.kroky);
    const dphVystup = souctyRad(prijmy, F.kroky, 'radaDph');
    const dphVstup = souctyRad(naklady, F.kroky, 'radaDph');
    return {
      F, prijmy, naklady, eshopy, budouci,
      trzby: soucet(prijmy, z => z.celkem), predTrzby: soucet(prijmy, z => z.predchozi),
      nakl: soucet(naklady, z => z.celkem), predNakl: soucet(naklady, z => z.predchozi),
      radaPrijmu, radaNakladu,
      radaZisku: radaPrijmu.map((v, i) => v - radaNakladu[i]),
      dphVystup: soucet(prijmy, z => z.dph), dphVstup: soucet(naklady, z => z.dph),
      predDph: soucet(prijmy, z => z.predchoziDph) - soucet(naklady, z => z.predchoziDph),
      radaDph: dphVystup.map((v, i) => v - dphVstup[i]),
      objednavky: soucet(eshopy, z => z.objednavky.pocet), predObjednavky: soucet(eshopy, z => z.objednavky.predchozi),
      obrat: soucet(eshopy, z => z.objednavky.obrat),
      radaObjednavek: F.kroky.map((_, i) => soucet(eshopy, z => z.objednavky.rada[i])),
      ceka: soucet(eshopy, z => z.objednavky.ceka),
      poSplatnosti: soucet(prijmy, z => z.poSplatnosti),
      dokladyPrijmu: soucet(prijmy, z => z.pocet), dokladyNakladu: soucet(naklady, z => z.pocet),
      bezKurzu: soucet([...prijmy, ...naklady], z => z.bezKurzu),
    };
  }

  const SIPKA_NAHORU = '<svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M6 2l4 6H2z"/></svg>';
  const SIPKA_DOLU = '<svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M6 10L2 4h8z"/></svg>';
  /** Změna proti předchozímu období; rustJeDobry null = bez barvy (DPH). */
  function zmena(e, ted, predtim, rustJeDobry, popisPredtim, rozsah) {
    e.className = 'dk-zmena';
    e.removeAttribute('title');
    if (!predtim && !ted) { e.replaceChildren(); return; }
    if (!predtim) {
      e.textContent = 'nové';
      e.title = `V období ${rozsah} nic`;
      return;
    }
    const pct = ((ted - predtim) / Math.abs(predtim)) * 100;
    const nahoru = pct >= 0;
    e.innerHTML = nahoru ? SIPKA_NAHORU : SIPKA_DOLU;
    e.appendChild(document.createTextNode(`${Math.abs(pct) >= 1000 ? '>999' : DES1.format(Math.abs(pct)).replace(/,0$/, '')} %`));
    if (rustJeDobry !== null && Math.abs(pct) >= 0.5) e.classList.add(nahoru === rustJeDobry ? 'dobre' : 'spatne');
    e.title = `Proti ${rozsah}: ${popisPredtim(predtim)}`;
  }

  function nastavKpi(klic, hodnota, format, popis, predtim, rustJeDobry, formatPred, spark, rozsah) {
    const k = $(`[data-kpi="${klic}"]`);
    if (!k) return;
    const h = $('[data-hodnota]', k);
    if (hodnota == null) { h.textContent = '–'; h._hodnota = 0; } else pocitej(h, hodnota, format);
    h.classList.toggle('zaporne', hodnota != null && hodnota < 0);
    const p = $('[data-popis]', k);
    p.textContent = popis.text || ' ';
    p.classList.toggle('varovani', Boolean(popis.varovani));
    p.title = popis.text || '';
    zmena($('[data-zmena]', k), hodnota || 0, predtim, rustJeDobry, formatPred, rozsah || data.finance.predchozi.rozsah);
    if (hodnota == null || predtim == null) $('[data-zmena]', k).replaceChildren();
    kresliSpark($('[data-spark]', k), spark);
  }

  function renderKpi(s) {
    const F = s.F;
    const popisky = F.kroky.map(k => popisKroku(k));
    const varovani = s.bezKurzu ? `Bez kurzu ČNB, v součtu chybí: ${s.bezKurzu} ${tvar(s.bezKurzu, 'doklad', 'doklady', 'dokladů')}` : '';
    nastavKpi('trzby', s.prijmy.length ? s.trzby : null, kc,
      { text: !s.prijmy.length ? 'Žádný zdroj příjmů ve výběru' : `${cele(s.dokladyPrijmu)} ${tvar(s.dokladyPrijmu, 'vydaná faktura', 'vydané faktury', 'vydaných faktur')}` },
      s.predTrzby, true, kc,
      { hodnoty: s.radaPrijmu, popisky, budouci: s.budouci, barva: B.prijmy, format: kc, nazev: 'Tržby' });
    nastavKpi('naklady', s.naklady.length ? s.nakl : null, kc,
      varovani ? { text: varovani, varovani: true } : { text: !s.naklady.length ? 'Žádný zdroj nákladů ve výběru' : `${cele(s.dokladyNakladu)} ${tvar(s.dokladyNakladu, 'doklad', 'doklady', 'dokladů')}` },
      s.predNakl, false, kc,
      { hodnoty: s.radaNakladu, popisky, budouci: s.budouci, barva: B.naklady, format: kc, nazev: 'Náklady' });
    const zisk = s.trzby - s.nakl;
    nastavKpi('zisk', zisk, kc,
      { text: s.trzby > 0 ? `Marže ${DES1.format((zisk / s.trzby) * 100)} %` : 'Tržby − náklady' },
      s.predTrzby - s.predNakl, true, kc,
      { hodnoty: s.radaZisku, popisky, budouci: s.budouci, barva: '#14E6E6', format: kc, nazev: 'Hrubý zisk' });
    nastavKpi('dph', s.dphVystup - s.dphVstup, kc,
      { text: `Výstup ${kcKratce(s.dphVystup)} · vstup ${kcKratce(s.dphVstup)}` },
      s.predDph, null, kc,
      { hodnoty: s.radaDph, popisky, budouci: s.budouci, barva: B.slate, format: kc, nazev: 'DPH k odvodu' });
    nastavKpi('objednavky', s.eshopy.length ? s.objednavky : null, cele,
      { text: s.eshopy.length ? `Obrat ${kc(s.obrat)} s DPH` : 'Žádný e-shop ve výběru' },
      s.predObjednavky, true, (v) => `${cele(v)} ${tvar(v, 'objednávka', 'objednávky', 'objednávek')}`,
      { hodnoty: s.radaObjednavek, popisky, budouci: s.budouci, barva: B.prijmy, format: (v) => `${cele(v)} ${tvar(Math.round(v), 'objednávka', 'objednávky', 'objednávek')}`, nazev: 'Objednávky', typ: 'sloupce' });

    // Odkaz Objednávek vede na jediný vybraný e-shop rovnou.
    const odkaz = $('[data-kpi="objednavky"]');
    if (odkaz) odkaz.href = s.eshopy.length === 1 ? `/ucetnictvi/objednavky?eshop=${encodeURIComponent(s.eshopy[0].eshop.slug)}` : '/ucetnictvi/objednavky';

    const ukol = (klic, n) => {
      const u = $(`[data-ukol="${klic}"]`);
      if (!u) return;
      pocitej($('[data-pocet]', u), n, cele);
      u.classList.remove('chyba', 'ceka', 'info');
      if (n > 0) u.classList.add(u.dataset.ton);
    };
    ukol('poSplatnosti', s.poSplatnosti);
    ukol('upominky', F.upominky);
    ukol('objednavky', s.ceka);
  }

  function popisKroku(k, krok = data.finance.krok) {
    if (krok === 'day') return `${k.popis} ${k.klic.slice(0, 4)}`;
    if (krok === 'week') return `Týden od ${k.popis}`;
    return `${MESICE[Number(k.klic.slice(5, 7)) - 1]} ${k.klic.slice(0, 4)}`;
  }

  // ── Graf příjmů a výdajů (tržby a náklady, pohyby na účtu) ────
  // r = { kroky, krok, budouci, prijmy, vydaje, nazvy: [příjmy, výdaje, rozdíl], rozsah }
  function kumulativne(rada, budouci) {
    let s = 0;
    return rada.map((v, i) => (budouci[i] ? null : (s += v)));
  }
  const rozdilRad = (r) => r.prijmy.map((v, i) => v - r.vydaje[i]);

  function datasetyGrafu(graf, r) {
    const bez = (rada) => rada.map((v, i) => (r.budouci[i] ? null : v));
    const [nP, nV, nR] = r.nazvy;
    if (rezimy[graf] === 'kumulativne') {
      const plocha = (barva) => (ctx) => {
        const { chart } = ctx;
        if (!chart.chartArea) return sPruhlednosti(barva, 0.12);
        const g = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
        g.addColorStop(0, sPruhlednosti(barva, 0.28));
        g.addColorStop(1, sPruhlednosti(barva, 0));
        return g;
      };
      const cara = { type: 'line', tension: 0.35, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, pointHoverBorderWidth: 2, pointHoverBorderColor: B.plocha };
      return [
        Object.assign({ label: nP, data: kumulativne(r.prijmy, r.budouci), borderColor: B.prijmy, backgroundColor: plocha(B.prijmy), fill: 'origin', pointHoverBackgroundColor: B.prijmy, order: 2 }, cara),
        Object.assign({ label: nV, data: kumulativne(r.vydaje, r.budouci), borderColor: B.naklady, backgroundColor: 'transparent', fill: false, pointHoverBackgroundColor: B.naklady, order: 3 }, cara),
        Object.assign({ label: nR, data: kumulativne(rozdilRad(r), r.budouci), borderColor: B.zisk, borderDash: [5, 4], backgroundColor: 'transparent', fill: false, pointHoverBackgroundColor: B.zisk, order: 1 }, cara),
      ];
    }
    const sloupec = { type: 'bar', borderRadius: { topLeft: 4, topRight: 4, bottomLeft: 4, bottomRight: 4 }, borderSkipped: false, barPercentage: 0.86, categoryPercentage: r.kroky.length > 20 ? 0.8 : 0.62, maxBarThickness: 22 };
    return [
      Object.assign({ label: nP, data: bez(r.prijmy), backgroundColor: B.prijmy, hoverBackgroundColor: B.prijmy, order: 2 }, sloupec),
      Object.assign({ label: nV, data: bez(r.vydaje), backgroundColor: B.naklady, hoverBackgroundColor: B.naklady, order: 3 }, sloupec),
    ];
  }

  function kresliGraf(graf, canvasId, r) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const rezim = rezimy[graf];
    const kum = rezim === 'kumulativne';
    for (const b of $$(`[data-rezim][data-graf="${graf}"]`)) {
      if (b.dataset.rezim === 'kroky') b.textContent = nazvyKroku[r.krok];
      b.setAttribute('aria-pressed', String(b.dataset.rezim === rezim));
    }
    const soucetP = soucet(r.prijmy, v => v);
    const soucetV = soucet(r.vydaje, v => v);
    const legenda = $(`[data-legenda="${graf}"]`);
    if (legenda) {
      legenda.replaceChildren();
      for (const [nazev, barva, hodnota, maZnacku] of [
        [r.nazvy[0], B.prijmy, soucetP, true], [r.nazvy[1], B.naklady, soucetV, true], [r.nazvy[2], B.zisk, soucetP - soucetV, kum],
      ]) {
        const span = el('span');
        if (maZnacku) {
          const i = el('i', kum ? 'cara' : '');
          i.style.setProperty('--barva', barva);
          span.appendChild(i);
        }
        span.append(document.createTextNode(`${nazev} `), el('b', null, kcKratce(hodnota)));
        legenda.appendChild(span);
      }
    }
    const t = $(`[data-tabulka="${graf}"]`);
    if (t) {
      t.replaceChildren(el('caption', null, `${r.nazvy[0]} a ${r.nazvy[1].toLowerCase()}, ${r.rozsah}`));
      const hlava = el('tr');
      for (const n of ['Krok', ...r.nazvy]) hlava.appendChild(el('th', null, n));
      t.appendChild(hlava);
      r.kroky.forEach((k, i) => {
        if (k.budouci) return;
        const radek = el('tr');
        radek.append(el('td', null, popisKroku(k, r.krok)), el('td', null, kc(r.prijmy[i])), el('td', null, kc(r.vydaje[i])), el('td', null, kc(r.prijmy[i] - r.vydaje[i])));
        t.appendChild(radek);
      });
    }
    if (!maChart) return;

    const popisky = r.kroky.map(k => k.popis);
    const datasety = datasetyGrafu(graf, r);
    const g = grafy[graf];
    if (g && g._rezim === rezim) {
      g._r = r;
      g.data.labels = popisky;
      g.data.datasets.forEach((d, i) => Object.assign(d, datasety[i]));
      g.options.scales.y = osaY(kcOsa);
      g.options.scales.x = osaX();
      g.update();
      return;
    }
    if (g) g.destroy();
    const novy = new Chart(canvas, {
      type: 'bar',
      data: { labels: popisky, datasets: datasety },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: klid ? false : { duration: 650, easing: 'easeOutQuart' },
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 4 } },
        scales: { x: osaX(), y: osaY(kcOsa) },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              const R = grafy[graf]._r;
              const k = rezimy[graf] === 'kumulativne';
              const hodnota = (rada) => (R.budouci[i] ? '–' : kc(k ? kumulativne(rada, R.budouci)[i] : rada[i]));
              return {
                nadpis: popisKroku(R.kroky[i], R.krok) + (k ? ' · od začátku období' : ''),
                radky: [
                  { barva: B.prijmy, nazev: R.nazvy[0], hodnota: hodnota(R.prijmy) },
                  { barva: B.naklady, nazev: R.nazvy[1], hodnota: hodnota(R.vydaje) },
                  { barva: B.zisk, nazev: R.nazvy[2], hodnota: hodnota(rozdilRad(R)) },
                ],
              };
            }),
          },
        },
      },
      plugins: [krizPlugin],
    });
    novy._rezim = rezim;
    novy._r = r;
    grafy[graf] = novy;
    canvas.addEventListener('pointerleave', skryjTip);
  }

  function renderGrafFinanci(s) {
    kresliGraf('finance', 'grafFinanci', {
      kroky: s.F.kroky, krok: s.F.krok, budouci: s.budouci, prijmy: s.radaPrijmu, vydaje: s.radaNakladu,
      nazvy: ['Tržby', 'Náklady', 'Zisk'], rozsah: s.F.obdobi.rozsah,
    });
  }

  for (const b of $$('[data-rezim][data-graf]')) {
    b.addEventListener('click', () => {
      const graf = b.dataset.graf;
      rezimy[graf] = b.dataset.rezim;
      uloz(KLICE_REZIMU[graf], rezimy[graf]);
      if (graf === 'banka') renderBanka();
      else if (graf === 'marketing') renderGrafMarketingu();
      else renderGrafFinanci(spocitej());
    });
  }

  // ── Finanční přehled: souhrn roku ────────────────────────────
  function renderRok() {
    const R = data.finance.rok;
    if (!R || !$('[data-kpi="rok-trzby"]')) return;
    const vybrane = (prijem) => R.zdroje.filter(z => jePrijem(z.id) === prijem && !vypnute.has(z.id));
    const P = vybrane(true);
    const N = vybrane(false);
    const budouci = R.kroky.map(k => k.budouci);
    const popisky = R.kroky.map(k => popisKroku(k, 'month'));
    const rP = souctyRad(P, R.kroky);
    const rN = souctyRad(N, R.kroky);
    const rDph = souctyRad(P, R.kroky, 'radaDph').map((v, i) => v - souctyRad(N, R.kroky, 'radaDph')[i]);
    const t = soucet(P, z => z.celkem);
    const n = soucet(N, z => z.celkem);
    const pt = soucet(P, z => z.predchozi);
    const pn = soucet(N, z => z.predchozi);
    const dph = soucet(P, z => z.dph) - soucet(N, z => z.dph);
    const pdph = soucet(P, z => z.predchoziDph) - soucet(N, z => z.predchoziDph);
    const mesicu = budouci.filter(b => !b).length || 1;
    const sloupce = (hodnoty, barva, nazev, format) => ({ hodnoty, popisky, budouci, barva, format, nazev, typ: 'sloupce' });
    const srovnani = R.predchozi.rozsah;
    const procento = (v) => `${DES1.format(v)} %`;

    nastavKpi('rok-trzby', t, kc, { text: `průměr ${kcKratce(t / mesicu)} měsíčně` }, pt, true, kc, sloupce(rP, B.prijmy, 'Tržby', kc), srovnani);
    nastavKpi('rok-naklady', n, kc, { text: `průměr ${kcKratce(n / mesicu)} měsíčně` }, pn, false, kc, sloupce(rN, B.naklady, 'Náklady', kc), srovnani);
    nastavKpi('rok-zisk', t - n, kc, { text: `průměr ${kcKratce((t - n) / mesicu)} měsíčně` }, pt - pn, true, kc,
      sloupce(rP.map((v, i) => v - rN[i]), B.zisk, 'Hrubý zisk', kc), srovnani);
    const marze = t > 0 ? ((t - n) / t) * 100 : null;
    const predMarze = pt > 0 ? ((pt - pn) / pt) * 100 : null;
    nastavKpi('rok-marze', marze, procento,
      { text: predMarze != null ? `loni ${DES1.format(predMarze)} %` : 'zisk / tržby' }, null, true, procento,
      sloupce(rP.map((v, i) => (v > 0 ? ((v - rN[i]) / v) * 100 : null)), B.zisk, 'Marže', procento), srovnani);
    nastavKpi('rok-dph', dph, kc, { text: 'výstup − vstup' }, pdph, null, kc, sloupce(rDph, B.slate, 'DPH k odvodu', kc), srovnani);

    const nazev = $('[data-rok-nazev]');
    if (nazev) nazev.textContent = `Rok ${R.rok}`;
    const info = $('[data-rok-info]');
    if (info) info.textContent = `${R.rozsah} · srovnání s ${R.predchozi.rozsah}`;
  }

  // ── Finanční přehled: banka ──────────────────────────────────
  function renderBanka() {
    const F = data.finance;
    const Bk = F.banka;
    if (!Bk || !$('[data-kpi="banka-prijmy"]')) return;
    const budouci = F.kroky.map(k => k.budouci);
    const popisky = F.kroky.map(k => popisKroku(k));
    const plateb = (n) => `${cele(n)} ${tvar(n, 'platba', 'platby', 'plateb')}`;
    const rTok = Bk.radaPrijmu.map((v, i) => v - Bk.radaVydaju[i]);
    nastavKpi('banka-prijmy', Bk.prijmy, kc, { text: plateb(Bk.pocetPrijmu) }, Bk.predchoziPrijmy, true, kc,
      { hodnoty: Bk.radaPrijmu, popisky, budouci, barva: B.prijmy, format: kc, nazev: 'Příjmy na účet' });
    nastavKpi('banka-vydaje', Bk.vydaje, kc, { text: plateb(Bk.pocetVydaju) }, Bk.predchoziVydaje, false, kc,
      { hodnoty: Bk.radaVydaju, popisky, budouci, barva: B.naklady, format: kc, nazev: 'Výdaje z účtu' });
    nastavKpi('banka-tok', Bk.prijmy - Bk.vydaje, kc,
      Bk.bezKurzu ? { text: `Bez kurzu ČNB, v součtu chybí: ${Bk.bezKurzu} ${tvar(Bk.bezKurzu, 'pohyb', 'pohyby', 'pohybů')}`, varovani: true } : { text: 'Příjmy − výdaje' },
      Bk.predchoziPrijmy - Bk.predchoziVydaje, true, kc,
      { hodnoty: rTok, popisky, budouci, barva: '#14E6E6', format: kc, nazev: 'Čistý tok' });

    kresliGraf('banka', 'grafBanky', {
      kroky: F.kroky, krok: F.krok, budouci, prijmy: Bk.radaPrijmu, vydaje: Bk.radaVydaju,
      nazvy: ['Příjmy', 'Výdaje', 'Čistý tok'], rozsah: F.obdobi.rozsah,
    });

    for (const [klic, pohyby] of [['prijmy', Bk.nejvetsiPrijmy], ['vydaje', Bk.nejvetsiVydaje]]) {
      const seznam = $(`[data-pohyby="${klic}"]`);
      if (!seznam) continue;
      seznam.replaceChildren();
      if (!pohyby.length) { seznam.appendChild(el('li', 'prazdne', 'V období nic')); continue; }
      for (const p of pohyby) {
        const li = el('li');
        const nazev = el('b', null, p.nazev);
        nazev.title = p.zprava ? `${p.nazev} · ${p.zprava}` : p.nazev;
        const castka = el('span', 'castka', p.czk != null ? kc(p.czk) : '–');
        // Rok jen u období přes víc let, jinak by datum zbytečně rostlo.
        const viceLet = F.obdobi.od.slice(0, 4) !== F.obdobi.do.slice(0, 4);
        const datum = p.datum ? `${Number(p.datum.slice(8))}. ${Number(p.datum.slice(5, 7))}.${viceLet ? ` ${p.datum.slice(0, 4)}` : ''}` : '';
        li.append(nazev, castka, el('small', null, [datum, p.zprava].filter(Boolean).join(' · ')),
          el('small', 'mena', p.mena !== 'CZK' ? `${p.castka.toLocaleString('cs-CZ')} ${p.mena}` : ''));
        seznam.appendChild(li);
      }
    }
    const info = $('[data-banka-info]');
    if (info) info.textContent = `${F.obdobi.rozsah} · srovnání s ${F.predchozi.rozsah}`;
  }

  // ── Zdroje: seznam příjmů, kolač nákladů ─────────────────────
  function znackaZdroje(z) {
    if (z.eshop) {
      const s = el('span', 'domov-znacka iniciala', z.eshop.iniciala);
      s.style.background = z.eshop.barva;
      if (z.eshop.logo) {
        s.className = 'domov-znacka logo';
        s.textContent = '';
        s.style.setProperty('--barva', z.eshop.barva);
        s.style.background = '';
        const img = el('img');
        img.alt = '';
        img.src = z.eshop.logo;
        img.decoding = 'async';
        img.addEventListener('error', () => {
          img.remove();
          s.className = 'domov-znacka iniciala';
          s.textContent = z.eshop.iniciala;
          s.style.background = z.eshop.barva;
        });
        s.appendChild(img);
      }
      return s;
    }
    const s = el('span', 'domov-znacka');
    s.style.setProperty('--barva', barvaZdroje(z));
    return s;
  }

  function prepniZdroj(id, zapnout) {
    if (zapnout) vypnute.delete(id); else vypnute.add(id);
    uloz(KLIC_ZDROJU, [...vypnute]);
    renderFinance();
  }

  function polozkaZdroje(z, celkem, sPruhem) {
    const li = el('li');
    const b = el('button', 'dz-polozka');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(zapnuty(z)));
    b.title = `${z.popis}${zapnuty(z) ? ' – klikem vyřadíte z přehledu' : ' – klikem zařadíte do přehledu'}`;
    const podil = celkem > 0 && zapnuty(z) ? (z.celkem / celkem) * 100 : 0;
    const castka = el('span', 'dz-castka', kcKratce(z.celkem));
    if (sPruhem && zapnuty(z) && celkem > 0) castka.appendChild(el('small', null, `${Math.round(podil)} %`));
    if (zapnuty(z) && celkem > 0) b.title = `${z.nazev}: ${kc(z.celkem)}, ${Math.round(podil)} % · ${b.title}`;
    b.append(znackaZdroje(z), el('span', 'dz-nazev', z.nazev), castka);
    if (sPruhem) {
      const pruh = el('span', 'dz-pruh');
      const vypln = el('span');
      vypln.style.setProperty('--barva', barvaZdroje(z));
      vypln.style.width = '0%';
      pruh.appendChild(vypln);
      b.appendChild(pruh);
      requestAnimationFrame(() => requestAnimationFrame(() => { vypln.style.width = `${Math.max(podil, zapnuty(z) && z.celkem > 0 ? 2 : 0)}%`; }));
    }
    b.addEventListener('click', () => prepniZdroj(z.id, !zapnuty(z)));
    li.appendChild(b);
    return li;
  }

  function renderZdroje(s) {
    const F = s.F;
    const prijmy = F.zdroje.filter(z => z.druh === 'prijem');
    const naklady = F.zdroje.filter(z => z.druh === 'naklad');

    const seznamP = $('[data-seznam="prijem"]');
    if (seznamP) {
      seznamP.replaceChildren(...prijmy.map(z => polozkaZdroje(z, s.trzby, true)));
      $('[data-soucet="prijem"]').textContent = kc(s.trzby);
    }
    const seznamN = $('[data-seznam="naklad"]');
    if (seznamN) seznamN.replaceChildren(...naklady.map(z => polozkaZdroje(z, s.nakl, false)));
    const stred = $('[data-soucet="naklad"]');
    if (stred) pocitej(stred, s.nakl, kcKratce);

    const canvas = document.getElementById('kolacNakladu');
    if (!canvas || !maChart) return;
    const hodnoty = naklady.map(z => (zapnuty(z) ? Math.max(0, z.celkem) : 0));
    const prazdny = hodnoty.every(v => v === 0);
    const dataKolace = prazdny ? [1] : hodnoty;
    const barvyKolace = prazdny ? [B.mrizka] : naklady.map(z => barvaZdroje(z));
    if (grafy.kolac) {
      grafy.kolac.data.datasets[0].data = dataKolace;
      grafy.kolac.data.datasets[0].backgroundColor = barvyKolace;
      grafy.kolac.data.datasets[0].borderColor = B.plocha;
      grafy.kolac._prazdny = prazdny;
      grafy.kolac.update();
      return;
    }
    grafy.kolac = new Chart(canvas, {
      type: 'doughnut',
      data: { labels: naklady.map(z => z.nazev), datasets: [{ data: dataKolace, backgroundColor: barvyKolace, borderColor: B.plocha, borderWidth: 2, hoverOffset: 4, borderRadius: 3 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '74%',
        animation: klid ? false : { duration: 700, easing: 'easeOutQuart' },
        layout: { padding: 4 },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              if (grafy.kolac._prazdny) return { nadpis: '', radky: [{ barva: B.osa, nazev: 'Žádné náklady ve výběru', hodnota: '–' }] };
              const sNyni = spocitej();
              const z = data.finance.zdroje.filter(x => x.druh === 'naklad')[i];
              const podil = sNyni.nakl > 0 ? Math.round((z.celkem / sNyni.nakl) * 100) : 0;
              return { nadpis: z.nazev, radky: [{ barva: barvaZdroje(z), nazev: `${podil} % nákladů`, hodnota: kc(z.celkem) }] };
            }),
          },
        },
      },
    });
    grafy.kolac._prazdny = prazdny;
    canvas.addEventListener('pointerleave', skryjTip);
  }

  // ── Panel zdrojů v liště ─────────────────────────────────────
  function renderPanelZdroju() {
    const panel = document.getElementById('panelZdroju');
    if (!panel) return;
    const F = data.finance;
    panel.replaceChildren();
    for (const [druh, nazev] of [['prijem', 'Příjmy'], ['naklad', 'Náklady']]) {
      const zdroje = F.zdroje.filter(z => z.druh === druh);
      const oddil = el('div', 'domov-panel-oddil');
      const hlava = el('div', 'domov-panel-nadpis');
      const vse = zdroje.every(zapnuty);
      const prepinac = el('button', null, vse ? 'Vypnout vše' : 'Zapnout vše');
      prepinac.type = 'button';
      prepinac.addEventListener('click', () => {
        for (const z of zdroje) if (vse) vypnute.add(z.id); else vypnute.delete(z.id);
        uloz(KLIC_ZDROJU, [...vypnute]);
        renderFinance();
        renderPanelZdroju();
        prepinacFokus(druh);
      });
      prepinac.dataset.druh = druh;
      hlava.append(document.createTextNode(nazev), prepinac);
      oddil.appendChild(hlava);
      for (const z of zdroje) {
        const radek = el('label', 'domov-zdroj-volba');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = zapnuty(z);
        box.addEventListener('change', () => { prepniZdroj(z.id, box.checked); renderPanelZdroju(); fokusZdroje(z.id); });
        box.dataset.zdroj = z.id;
        const text = el('span', 'domov-zdroj-text');
        text.append(el('span', null, z.nazev), el('small', null, z.popis));
        radek.append(box, znackaZdroje(z), text, el('span', 'domov-volba-vedle', kc(z.celkem)));
        oddil.appendChild(radek);
      }
      panel.appendChild(oddil);
    }
  }
  const fokusZdroje = (id) => { const b = document.querySelector(`#panelZdroju [data-zdroj="${CSS.escape(id)}"]`); if (b) b.focus(); };
  const prepinacFokus = (druh) => { const b = document.querySelector(`#panelZdroju button[data-druh="${druh}"]`); if (b) b.focus(); };

  function renderTlacitkoZdroju() {
    const F = data.finance;
    const popis = $('[data-zdroje-popis]');
    if (!popis) return;
    const zap = F.zdroje.filter(zapnuty).length;
    popis.textContent = zap === F.zdroje.length ? 'všechny' : `${zap} z ${F.zdroje.length}`;
    const tl = popis.closest('.domov-tlacitko');
    if (tl) tl.style.borderColor = zap === F.zdroje.length ? '' : 'var(--petrol)';
  }

  function renderFinance() {
    if (!data.finance) return;
    const s = spocitej();
    renderKpi(s);
    renderGrafFinanci(s);
    renderZdroje(s);
    renderTlacitkoZdroju();
    renderRok();
    renderBanka();
    // Odkaz na Finanční přehled si nese zvolené období.
    const q = new URLSearchParams();
    if (data.finance.obdobi.obdobi !== 'tento-mesic') {
      q.set('obdobi', data.finance.obdobi.obdobi);
      if (data.finance.obdobi.obdobi === 'vlastni') { q.set('od', data.finance.obdobi.od); q.set('do', data.finance.obdobi.do); }
    }
    for (const a of $$('a[data-s-obdobim]')) a.href = q.toString() ? `${a.dataset.sObdobim}?${q}` : a.dataset.sObdobim;
    const info = $('[data-finance-info]');
    if (info) info.textContent = `${data.finance.obdobi.rozsah} · srovnání s ${data.finance.predchozi.rozsah}`;
    renderObdobi();
  }

  /** Název období v liště a dostupnost posunu dopředu (Finance i Marketing). */
  function renderObdobi() {
    if (!obdobiData()) return;
    const nazev = $('[data-obdobi-nazev]');
    if (nazev) nazev.textContent = obdobiData().obdobi.nazev;
    const dalsi = $('[data-posun="1"]');
    if (dalsi) dalsi.disabled = posunuteObdobi(1) === null;
  }

  // ── Období ────────────────────────────────────────────────────
  const pridejDny = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const posledniDen = (d) => pridejDny(`${pridejDny(`${d.slice(0, 7)}-01`, 32).slice(0, 7)}-01`, -1);
  const rozdil = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
  const mesicPosun = (ym, n) => { let [r, m] = ym.split('-').map(Number); m += n; while (m < 1) { m += 12; r--; } while (m > 12) { m -= 12; r++; } return `${r}-${String(m).padStart(2, '0')}`; };

  /** Parametry sousedního období (smer ±1), null když by začínalo v budoucnu. */
  function posunuteObdobi(smer) {
    const o = obdobiData().obdobi;
    const dnes = o.dnes;
    let p;
    if (o.od.endsWith('-01') && o.do === posledniDen(o.od)) {
      const m = mesicPosun(o.od.slice(0, 7), smer);
      p = { obdobi: m === dnes.slice(0, 7) ? 'tento-mesic' : m, od: `${m}-01`, do: posledniDen(`${m}-01`) };
    } else if (o.od.endsWith('-01-01') && o.do === `${o.od.slice(0, 4)}-12-31`) {
      const r = Number(o.od.slice(0, 4)) + smer;
      const rokNyni = Number(dnes.slice(0, 4));
      const nazev = r === rokNyni ? 'tento-rok' : r === rokNyni - 1 ? 'minuly-rok' : 'vlastni';
      p = { obdobi: nazev, od: `${r}-01-01`, do: `${r}-12-31` };
    } else {
      const delka = rozdil(o.od, o.do) + 1;
      p = { obdobi: 'vlastni', od: pridejDny(o.od, smer * delka), do: pridejDny(o.do, smer * delka) };
    }
    if (p.od > dnes) return null;
    if (p.obdobi !== 'vlastni') return { obdobi: p.obdobi };
    return p;
  }

  function pripravPanelObdobi() {
    const o = obdobiData().obdobi;
    for (const b of $$('[data-obdobi]')) b.setAttribute('aria-checked', String(b.dataset.obdobi === o.obdobi));
    const mesice = $('[data-mesice]');
    if (mesice) {
      mesice.replaceChildren();
      const ted = o.dnes.slice(0, 7);
      for (let n = 0; n < 12; n++) {
        const m = mesicPosun(ted, -n);
        const b = el('button', 'domov-mesic');
        b.type = 'button';
        b.setAttribute('role', 'radio');
        const vybrany = o.od === `${m}-01` && o.do === posledniDen(`${m}-01`);
        b.setAttribute('aria-checked', String(vybrany));
        b.append(document.createTextNode(MESICE_KRATKE[Number(m.slice(5)) - 1]), el('small', null, m.slice(0, 4)));
        b.setAttribute('aria-label', `${MESICE[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`);
        b.addEventListener('click', () => nactiFinance({ obdobi: n === 0 ? 'tento-mesic' : m }));
        mesice.appendChild(b);
      }
    }
    const f = $('[data-vlastni]');
    if (f) { f.elements.od.value = o.od; f.elements.do.value = o.do; }
  }
  for (const b of $$('[data-obdobi]')) b.addEventListener('click', () => nactiFinance({ obdobi: b.dataset.obdobi }));
  const formVlastni = $('[data-vlastni]');
  if (formVlastni) {
    formVlastni.addEventListener('submit', (e) => {
      e.preventDefault();
      const od = formVlastni.elements.od.value;
      const doDne = formVlastni.elements.do.value;
      if (od && doDne) nactiFinance({ obdobi: 'vlastni', od, do: doDne });
    });
  }
  for (const b of $$('[data-posun]')) {
    b.addEventListener('click', () => {
      const p = posunuteObdobi(Number(b.dataset.posun));
      if (p) nactiFinance(p);
    });
  }

  // Období se načítá pro data stránky: Finance (domov, Finanční přehled), nebo
  // Marketing, kde nese i zvolený e-shop (a změna e-shopu zase období).
  let rizeni = null;
  async function nactiFinance(parametry) {
    zavriPanely();
    // Přehled sekce: tabulky a dlaždice kreslí server, nové období = nová stránka.
    if (!data.finance && !data.marketing && data.sekce) {
      const q = new URLSearchParams(parametry);
      if (q.get('obdobi') === 'tento-mesic') q.delete('obdobi');
      if (taby.length && strana !== taby[0].dataset.strana) q.set('strana', strana);
      koren.classList.add('nacita');
      location.assign(q.toString() ? `${location.pathname}?${q}` : location.pathname);
      return;
    }
    if (rizeni) rizeni.abort();
    rizeni = new AbortController();
    const q = new URLSearchParams(parametry);
    if (data.marketing) {
      const o = data.marketing.obdobi;
      if (!('obdobi' in parametry)) {
        q.set('obdobi', o.obdobi);
        if (o.obdobi === 'vlastni') { q.set('od', o.od); q.set('do', o.do); }
      }
      if (!('eshop' in parametry) && data.marketing.eshop) q.set('eshop', data.marketing.eshop);
    }
    koren.classList.add('nacita');
    try {
      const odpoved = await fetch(`${koren.dataset.api || '/api/prehled/finance'}?${q}`, { signal: rizeni.signal, headers: { accept: 'application/json' } });
      if (!odpoved.ok) throw new Error(`HTTP ${odpoved.status}`);
      const nova = await odpoved.json();
      if (data.marketing) { data.marketing = nova; renderMarketing(); } else { data.finance = nova; renderFinance(); }
      zapisAdresu();
    } catch (e) {
      if (e.name === 'AbortError') return;
      const info = $('[data-finance-info]') || $('[data-mk-info]');
      if (info) info.textContent = 'Období se nepodařilo načíst, zkuste to znovu.';
    } finally {
      koren.classList.remove('nacita');
    }
  }

  // ════════════════════════════════════════════════════════════
  //  MARKETING
  // ════════════════════════════════════════════════════════════
  // Stránka Marketing (views/pages/marketing/prehled.ejs): data.marketing ze
  // src/marketing/stranka.js. Všechna čísla jsou hotová ze serveru, tady se
  // jen kreslí; změna e-shopu i období si stáhne nová data celá.
  const DES2 = new Intl.NumberFormat('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const kc2 = (v) => (v == null ? '–' : `${DES2.format(v)} Kč`);
  const pct1 = (v) => (v == null ? '–' : `${DES1.format(v)} %`);
  const pct2 = (v) => (v == null ? '–' : `${DES2.format(v)} %`);
  const nasobek = (v) => (v == null ? '–' : `${DES2.format(v)}×`);
  const podilPct = (a, b) => (b > 0 ? (a / b) * 100 : null);
  /** Doba v sekundách: „45 s“, „1 min 5 s“. */
  const doba = (s) => (s == null ? '–' : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`);
  const barvaKanalu = (id) => B.kanaly[id] || B.osa;
  const datumKratce = (d) => `${Number(d.slice(8))}. ${Number(d.slice(5, 7))}. ${d.slice(0, 4)}`;
  const mesicNazev = (m) => `${MESICE[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
  /** Měsíc v tabulce: celým názvem, na telefonu krátce („11/26“). */
  function mesicBunka(m) {
    const td = el('td', 'mk-mesic');
    td.append(el('span', 'mk-mesic-dlouhy', mesicNazev(m)), el('span', 'mk-mesic-kratky', `${Number(m.slice(5, 7))}/${m.slice(2, 4)}`));
    td.title = mesicNazev(m);
    return td;
  }

  /** Změna v procentních bodech (PNO, CTR, konverzní poměr): relativní procenta by u podílů mátla. */
  function zmenaBody(e, ted, predtim, rustJeDobry, rozsah) {
    e.className = 'dk-zmena';
    e.removeAttribute('title');
    if (ted == null || predtim == null) { e.replaceChildren(); return; }
    const rozdil = ted - predtim;
    e.innerHTML = rozdil >= 0 ? SIPKA_NAHORU : SIPKA_DOLU;
    e.appendChild(document.createTextNode(`${DES1.format(Math.abs(rozdil)).replace(/,0$/, '')} p. b.`));
    if (Math.abs(rozdil) >= 0.05) e.classList.add((rozdil >= 0) === rustJeDobry ? 'dobre' : 'spatne');
    e.title = `Proti ${rozsah}: ${DES2.format(predtim)} %`;
  }
  function kpiPodil(klic, hodnota, popis, predtim, rustJeDobry, spark, rozsah) {
    nastavKpi(klic, hodnota, pct2, popis, null, rustJeDobry, pct2, spark, rozsah);
    const k = $(`[data-kpi="${klic}"]`);
    if (k) zmenaBody($('[data-zmena]', k), hodnota, predtim, rustJeDobry, rozsah);
  }

  // ── Tabulky (jména kampaní, dotazů a dodavatelů jdou jen přes textContent) ──
  function bunka(tag, text, trida, titulek) {
    const c = el(tag, trida || null, text);
    if (titulek) c.title = titulek;
    return c;
  }
  const num = (text, titulek, trida) => bunka('td', text, `num${trida ? ` ${trida}` : ''}`, titulek);
  function znacka(barva) {
    const z = el('span', 'domov-znacka');
    z.style.setProperty('--barva', barva);
    return z;
  }
  function nazevSeZnackou(barva, text, pod) {
    const td = el('td');
    const obal = el('span', 'mk-nazev');
    obal.append(znacka(barva), el('span', 'mk-nazev-text', text));
    if (pod) obal.appendChild(el('small', null, pod));
    td.appendChild(obal);
    td.title = pod ? `${text} · ${pod}` : text;
    return td;
  }
  /** Tabulka: hlavička [text, num?, skryt na mobilu?], řádky jako pole <td>, patička, prázdný stav. */
  function vyplnTabulku(tabulka, hlavicka, radky, prazdne, paticka) {
    if (!tabulka) return;
    tabulka.replaceChildren();
    const thead = el('thead');
    const tr = el('tr');
    // Třetí položka hlavičky: 1 = bez sloupce na telefonu, 2 = i pod 1400 px, 3 = i pod 1600 px.
    const skryti = (m) => [m >= 1 && 'hide-mobile', m >= 2 && 'mk-siroke', m >= 3 && 'mk-velke'].filter(Boolean);
    for (const [text, cislo, mobil, titulek] of hlavicka) tr.appendChild(bunka('th', text, [cislo ? 'num' : '', ...skryti(mobil)].filter(Boolean).join(' '), titulek));
    thead.appendChild(tr);
    const tbody = el('tbody');
    if (!radky.length) {
      const r = el('tr');
      const td = el('td', 'mk-prazdne', prazdne);
      td.colSpan = hlavicka.length;
      r.appendChild(td);
      tbody.appendChild(r);
    }
    for (const bunky of radky) {
      const r = el('tr');
      bunky.forEach((td, i) => { if (hlavicka[i]) td.classList.add(...skryti(hlavicka[i][2])); r.appendChild(td); });
      tbody.appendChild(r);
    }
    tabulka.append(thead, tbody);
    if (paticka && radky.length > 1) {
      const tfoot = el('tfoot');
      const r = el('tr');
      paticka.forEach((td, i) => { if (hlavicka[i]) td.classList.add(...skryti(hlavicka[i][2])); r.appendChild(td); });
      tfoot.appendChild(r);
      tabulka.appendChild(tfoot);
    }
  }

  // ── Výkon ────────────────────────────────────────────────────
  function renderVykon(M, sp) {
    const S = M.souhrn;
    const P = M.pred;
    const R = M.rady;
    const rozsah = P.rozsah;
    nastavKpi('mk-trzby', S.trzby, kc,
      { text: `z toho zaplaceno ${kcKratce(S.zaplaceno)}` },
      P.trzby, true, kc, sp(R.trzby, B.prijmy, kc, 'Tržby bez DPH'), rozsah);

    const casti = [['API', S.nakladyApi], ['ručně', S.nakladyRucni], ['faktury', S.nakladyFaktury]].filter(([, v]) => v > 0);
    nastavKpi('mk-naklady', S.naklady, kc,
      { text: casti.length ? casti.map(([n, v]) => `${n} ${kcKratce(v)}`).join(' · ') : 'Žádné náklady v období' },
      P.naklady, false, kc, sp(R.naklady, B.naklady, kc, 'Náklady na reklamu'), rozsah);

    const radaPno = R.naklady.map((v, i) => (R.trzby[i] > 0 ? (v / R.trzby[i]) * 100 : null));
    const nadPrahem = M.prahPno != null && S.pno != null && S.pno > M.prahPno;
    nastavKpi('mk-pno', S.pno, pct1,
      { text: `ROAS ${nasobek(S.roas)}${M.prahPno != null ? ` · práh ${DES1.format(M.prahPno).replace(/,0$/, '')} %` : ''}`, varovani: nadPrahem },
      null, false, pct1, Object.assign(sp(radaPno, '#14E6E6', pct1, 'PNO'), { prah: M.prahPno }), rozsah);
    const kPno = $('[data-kpi="mk-pno"]');
    if (kPno) zmenaBody($('[data-zmena]', kPno), S.pno, P.pno, false, rozsah);

    nastavKpi('mk-objednavky', S.objednavky, cele,
      { text: `CPA ${S.cpa == null ? '–' : kc(S.cpa)} · průměr ${S.prumerna == null ? '–' : kc(S.prumerna)}` },
      P.objednavky, true, (v) => `${cele(v)} ${tvar(v, 'objednávka', 'objednávky', 'objednávek')}`,
      Object.assign(sp(R.objednavky, B.prijmy, (v) => `${cele(v)} obj.`, 'Objednávky'), { typ: 'sloupce' }), rozsah);

    const rk = S.reklama;
    const maReklamu = rk.zobrazeni > 0 || rk.kliky > 0;
    const sReklamou = M.platformy.filter(p => p.zobrazeni > 0).map(p => p.popis);
    nastavKpi('mk-zobrazeni', maReklamu ? rk.zobrazeni : null, cele,
      { text: maReklamu ? (sReklamou.join(', ') || 'placené platformy') : 'Bez dat z reklamních platforem' },
      P.zobrazeni, true, cele, sp(R.zobrazeni, B.reklama, cele, 'Zobrazení reklam'), rozsah);
    nastavKpi('mk-kliky', maReklamu ? rk.kliky : null, cele,
      { text: maReklamu ? `cena za klik ${kc2(rk.cpc)}` : 'Bez dat z reklamních platforem' },
      P.kliky, true, cele, sp(R.kliky, B.reklama, cele, 'Kliky'), rozsah);
    kpiPodil('mk-ctr', rk.ctr,
      { text: maReklamu ? `${cele(rk.kliky)} kliků z ${cele(rk.zobrazeni)} zobrazení` : 'Bez dat z reklamních platforem' },
      podilPct(P.klikyZ, P.zobrazeni), true,
      sp(R.klikyZ.map((v, i) => podilPct(v, R.zobrazeni[i])), B.reklama, pct2, 'CTR'), rozsah);

    const maGa = M.ga4.ma;
    nastavKpi('mk-navstevy', maGa ? S.navstevy : null, cele,
      { text: maGa ? `${cele(S.uzivatele)} ${tvar(S.uzivatele, 'uživatel', 'uživatelé', 'uživatelů')}` : 'Bez dat z Google Analytics' },
      P.navstevy, true, cele, sp(R.navstevy, B.prijmy, cele, 'Návštěvy'), rozsah);
    kpiPodil('mk-konverze', maGa ? S.konverzniPomer : null,
      { text: maGa ? `${cele(S.objednavky)} obj. z ${cele(S.navstevy)} návštěv` : 'Bez dat z Google Analytics' },
      podilPct(P.objednavky, P.navstevy), true,
      sp(R.objednavky.map((v, i) => podilPct(v, R.navstevy[i])), B.prijmy, pct2, 'Konverzní poměr'), rozsah);

    // K řešení
    const U = M.upozorneni;
    const nenapojeno = M.varovani.some(v => v.typ === 'nenastaveno');
    for (const [klic, n] of [['chybyZdroju', U.chybyZdroju], ['zamitnute', U.zamitnute], ['bezVysledku', U.bezVysledku], ['kosiky', U.kosiky]]) {
      const u = $(`[data-mk-ukol="${klic}"]`);
      if (!u) continue;
      const pocet = $('[data-pocet]', u);
      u.classList.remove('chyba', 'ceka', 'info');
      if (klic === 'chybyZdroju' && !n && nenapojeno) {
        pocet._hodnota = 0;
        pocet.textContent = 'nenapojeno';
        u.classList.add('ceka');
        continue;
      }
      pocitej(pocet, n || 0, cele);
      if (n > 0) u.classList.add(u.dataset.ton);
    }
    const chyby = $('[data-mk-ukol="chybyZdroju"]');
    if (chyby) chyby.title = M.varovani.map(v => (v.eshopNazev && !M.eshop ? `${v.eshopNazev}: ${v.text}` : v.text)).join('\n') || 'Všechny napojené platformy mají čerstvá data';

    renderKanaly(M);
  }

  function renderGrafMarketingu() {
    const M = data.marketing;
    if (!M) return;
    kresliGraf('marketing', 'grafMarketingu', {
      kroky: M.kroky, krok: M.krok, budouci: M.kroky.map(k => k.budouci),
      prijmy: M.rady.trzby, vydaje: M.rady.naklady,
      nazvy: ['Tržby', 'Náklady na reklamu', 'Po reklamě'], rozsah: M.obdobi.rozsah,
    });
  }

  // ── Odkud chodí objednávky: prstenec objednávek a seznam kanálů ──
  // Seznam je zároveň legenda prstence (stejné barvy kanálů); řádek nese
  // počet objednávek, tržby a podíl na tržbách jako podbarvení.
  function renderKanaly(M) {
    const seznam = $('[data-mk-kanaly]');
    if (!seznam) return;
    const trzby = M.souhrn.trzby;
    const skupiny = M.skupiny.filter(s => s.pocet > 0 || s.trzby > 0);
    seznam.replaceChildren();
    if (!skupiny.length) seznam.appendChild(el('li', 'mk-prazdne-radek', 'V období nejsou objednávky'));
    for (const s of [...skupiny].sort((a, b) => b.trzby - a.trzby || b.pocet - a.pocet)) {
      const podil = trzby > 0 ? (s.trzby / trzby) * 100 : 0;
      const li = el('li', 'mk-kanal');
      li.style.setProperty('--barva', barvaKanalu(s.id));
      li.style.setProperty('--podil', `${podil.toFixed(1)}%`);
      li.append(znacka(barvaKanalu(s.id)), el('span', 'mk-kanal-nazev', s.nazev), el('b', null, cele(s.pocet)),
        el('span', null, kcKratce(s.trzby)), el('small', null, `${Math.round(podil)} %`));
      const pno = s.naklady > 0 && s.trzby > 0 ? `, náklady ${kc(s.naklady)}, PNO ${pct1((s.naklady / s.trzby) * 100)}` : '';
      li.title = `${s.nazev}${s.nazev !== s.popis ? ` (${s.popis})` : ''}: ${s.pocet} ${tvar(s.pocet, 'objednávka', 'objednávky', 'objednávek')}, ${kc(s.trzby)} bez DPH${pno}`;
      seznam.appendChild(li);
    }
    const stred = $('[data-mk-soucet="objednavky"]');
    if (stred) pocitej(stred, M.souhrn.objednavky, cele);
    const pokryti = $('[data-mk-pokryti]');
    if (pokryti) pokryti.textContent = M.souhrn.objednavky ? `zdroj zná ${Math.round(M.pokryti * 100)} % objednávek` : '';

    const tabulka = $('[data-mk-tabulka-kanalu]');
    if (tabulka) {
      tabulka.replaceChildren(el('caption', null, `Objednávky podle kanálu, ${M.obdobi.rozsah}`));
      const hlava = el('tr');
      for (const n of ['Kanál', 'Objednávky', 'Tržby bez DPH']) hlava.appendChild(el('th', null, n));
      tabulka.appendChild(hlava);
      for (const s of skupiny) {
        const r = el('tr');
        r.append(el('td', null, s.nazev), el('td', null, cele(s.pocet)), el('td', null, kc(s.trzby)));
        tabulka.appendChild(r);
      }
    }

    const canvas = document.getElementById('kolacKanalu');
    if (!canvas || !maChart) return;
    const hodnoty = M.skupiny.map(s => s.pocet);
    const prazdny = hodnoty.every(v => v === 0);
    const dataKolace = prazdny ? [1] : hodnoty;
    const barvy = prazdny ? [B.mrizka] : M.skupiny.map(s => barvaKanalu(s.id));
    if (grafy.kanaly) {
      Object.assign(grafy.kanaly.data.datasets[0], { data: dataKolace, backgroundColor: barvy, borderColor: B.plocha });
      grafy.kanaly._prazdny = prazdny;
      grafy.kanaly.update();
      return;
    }
    grafy.kanaly = new Chart(canvas, {
      type: 'doughnut',
      data: { labels: M.skupiny.map(s => s.nazev), datasets: [{ data: dataKolace, backgroundColor: barvy, borderColor: B.plocha, borderWidth: 2, hoverOffset: 4, borderRadius: 3 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '74%',
        animation: klid ? false : { duration: 700, easing: 'easeOutQuart' },
        layout: { padding: 4 },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              if (grafy.kanaly._prazdny) return { nadpis: '', radky: [{ barva: B.osa, nazev: 'V období nejsou objednávky', hodnota: '–' }] };
              const Mn = data.marketing;
              const s = Mn.skupiny[i];
              const podil = Mn.souhrn.objednavky > 0 ? Math.round((s.pocet / Mn.souhrn.objednavky) * 100) : 0;
              return { nadpis: s.nazev, radky: [{ barva: barvaKanalu(s.id), nazev: `${podil} % objednávek`, hodnota: `${cele(s.pocet)} obj.` }] };
            }),
          },
        },
      },
    });
    grafy.kanaly._prazdny = prazdny;
    canvas.addEventListener('pointerleave', skryjTip);
  }

  // ── Kampaně ──────────────────────────────────────────────────
  function stat(klic, hodnota, pod) {
    const h = $(`[data-mk-stat="${klic}"] [data-hodnota]`);
    if (!h) return;
    h.replaceChildren(document.createTextNode(`${hodnota} `));
    if (pod) h.appendChild(el('small', null, pod));
  }

  function renderKampane(M) {
    const S = M.souhrn;
    const rk = S.reklama;
    stat('naklady', kc(S.naklady), S.nakladyApi > 0 && S.nakladyApi !== S.naklady ? `z API ${kcKratce(S.nakladyApi)}` : '');
    stat('cpc', kc2(rk.cpc), rk.kliky ? `${cele(rk.kliky)} kliků` : '');
    stat('ctr', pct2(rk.ctr), rk.zobrazeni ? `${cele(rk.zobrazeni)} zobrazení` : '');
    stat('konverze', rk.konverze ? DES1.format(rk.konverze).replace(/,0$/, '') : '–', rk.hodnota ? `hodnota ${kcKratce(rk.hodnota)}` : '');
    stat('roas', nasobek(S.nakladyApi > 0 && rk.hodnota > 0 ? rk.hodnota / S.nakladyApi : null), 'hodnota konverzí / náklady z API');
    stat('cpa', S.cpa == null ? '–' : kc(S.cpa), `${cele(S.objednavky)} ${tvar(S.objednavky, 'objednávka', 'objednávky', 'objednávek')}`);

    // Platformy
    const soucetP = (k) => M.platformy.reduce((s, p) => s + (p[k] || 0), 0);
    const nakladyTitulek = (p) => [['z API', p.api], ['ručně', p.rucni], ['z faktur', p.faktury]].filter(([, v]) => v > 0).map(([n, v]) => `${n} ${kc(v)}`).join(' · ');
    vyplnTabulku($('[data-mk-platformy]'), [
      ['Platforma'], ['Zobrazení', 1, 1], ['Kliky', 1, 1], ['CTR', 1, 1], ['CPC', 1, 1], ['Náklady', 1], ['Konverze', 1, 1, 'Konverze podle platformy'],
      ['Hodnota konverzí', 1, 2], ['Obj.', 1, 0, 'Objednávky podle atribuce Seilu (poslední dotyk)'], ['Tržby', 1, 2, 'Tržby bez DPH z objednávek kanálu'], ['PNO', 1, 0, 'Náklady / tržby bez DPH'],
    ], M.platformy.map(p => [
      nazevSeZnackou(barvaKanalu(p.platform), p.popis),
      num(p.zobrazeni ? cele(p.zobrazeni) : '–'), num(p.kliky ? cele(p.kliky) : '–'), num(pct2(p.ctr)), num(kc2(p.cpc)),
      num(p.naklady > 0 ? kc(p.naklady) : '–', nakladyTitulek(p), 'silne'),
      num(p.konverze ? DES1.format(p.konverze).replace(/,0$/, '') : '–'), num(p.hodnota ? kc(p.hodnota) : '–'),
      num(cele(p.objednavky)), num(p.trzby ? kc(p.trzby) : '–'), num(pct1(p.pno), p.trzby ? `${kc(p.naklady)} / ${kc(p.trzby)} tržeb` : null),
    ]), 'Žádná data z reklamních platforem ani náklady v období.', [
      bunka('td', 'Celkem'), num(cele(soucetP('zobrazeni'))), num(cele(soucetP('kliky'))), num(pct2(rk.ctr)), num(kc2(rk.cpc)),
      num(kc(soucetP('naklady'))), num(DES1.format(soucetP('konverze')).replace(/,0$/, '')), num(kc(soucetP('hodnota'))),
      num(cele(soucetP('objednavky'))), num(kc(soucetP('trzby'))),
      num(pct1(soucetP('trzby') > 0 ? (soucetP('naklady') / soucetP('trzby')) * 100 : null)),
    ]);

    // Kampaně
    const viceEshopu = !M.eshop && M.eshopy.length > 1;
    const nazevEshopu = (slug) => (M.eshopy.find(e => e.slug === slug) || {}).nazev || slug;
    vyplnTabulku($('[data-mk-kampane]'), [
      ['Kampaň'], ['Náklady', 1], ['Kliky', 1, 1], ['CTR', 1, 2], ['CPC', 1, 3], ['Konverze', 1], ['Hodnota', 1, 3], ['ROAS', 1, 0, 'Hodnota konverzí / náklady podle platformy'],
    ], M.kampane.map(c => [
      nazevSeZnackou(barvaKanalu(c.platform), c.nazev || '(bez názvu)', viceEshopu ? `${c.popis} · ${nazevEshopu(c.eshop)}` : c.popis),
      num(kc(c.naklady), null, 'silne'), num(cele(c.kliky)), num(pct2(c.ctr)), num(kc2(c.cpc)),
      num(c.konverze ? DES1.format(c.konverze).replace(/,0$/, '') : '–'), num(c.hodnota ? kc(c.hodnota) : '–'), num(nasobek(c.roas)),
    ]), 'Platformy zatím neposlaly kampaně (Google Ads, Sklik a Meta je posílají po napojení).');

    renderGrafPlatforem(M);
  }

  // Vrstvy sloupce odspodu. Pořadí ověřené validátorem palety: sousední
  // barvy se odliší i pro barvoslepé ve světlém i tmavém režimu, i když
  // některá platforma chybí (Sklik se Zbožím vedle sebe jsou v pořádku).
  // Menší platformy dole u osy, kde jdou přečíst.
  const VRSTVY_NAKLADU = ['heureka', 'meta', 'google_ads', 'sklik', 'zbozi', 'ostatni'];
  const poradiVrstvy = (p) => { const i = VRSTVY_NAKLADU.indexOf(p.platform); return i < 0 ? VRSTVY_NAKLADU.length : i; };

  function renderGrafPlatforem(M) {
    const popisky = M.kroky.map(k => k.popis);
    const budouci = M.kroky.map(k => k.budouci);
    const platformy = M.platformy.filter(p => p.naklady > 0).sort((a, b) => poradiVrstvy(a) - poradiVrstvy(b));
    const legenda = $('[data-legenda="platformy"]');
    if (legenda) {
      legenda.replaceChildren();
      if (!platformy.length) legenda.appendChild(el('span', null, 'V období žádné náklady'));
      for (const p of platformy) {
        const span = el('span');
        const i = el('i');
        i.style.setProperty('--barva', barvaKanalu(p.platform));
        span.append(i, document.createTextNode(`${p.popis} `), el('b', null, kcKratce(p.naklady)));
        legenda.appendChild(span);
      }
    }
    const t = $('[data-tabulka="platformy"]');
    if (t) {
      t.replaceChildren(el('caption', null, `Náklady po platformách, ${M.obdobi.rozsah}`));
      const hlava = el('tr');
      for (const n of ['Krok', ...platformy.map(p => p.popis)]) hlava.appendChild(el('th', null, n));
      t.appendChild(hlava);
      M.kroky.forEach((k, i) => {
        if (k.budouci) return;
        const r = el('tr');
        r.appendChild(el('td', null, popisKroku(k, M.krok)));
        for (const p of platformy) r.appendChild(el('td', null, kc(p.rada[i])));
        t.appendChild(r);
      });
    }
    const canvas = document.getElementById('grafPlatforem');
    if (!canvas || !maChart) return;
    // Mezera 2 px v barvě plochy mezi díly sloupce, ať se sousední barvy nespojí.
    const datasety = platformy.map(p => ({
      type: 'bar', label: p.popis, data: p.rada.map((v, i) => (budouci[i] ? null : v)),
      backgroundColor: barvaKanalu(p.platform), hoverBackgroundColor: barvaKanalu(p.platform),
      borderColor: B.plocha, borderWidth: { top: 2, bottom: 0, left: 0, right: 0 }, borderRadius: 3, borderSkipped: 'start',
      stack: 'naklady', barPercentage: 0.86, categoryPercentage: M.kroky.length > 20 ? 0.8 : 0.62, maxBarThickness: 22,
    }));
    if (grafy.platformy) grafy.platformy.destroy();
    grafy.platformy = new Chart(canvas, {
      type: 'bar',
      data: { labels: popisky, datasets: datasety },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: klid ? false : { duration: 650, easing: 'easeOutQuart' },
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 4 } },
        scales: { x: osaX({ stacked: true }), y: osaY(kcOsa, { stacked: true }) },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              const Mn = data.marketing;
              const pl = Mn.platformy.filter(p => p.naklady > 0).sort((a, b) => poradiVrstvy(b) - poradiVrstvy(a));
              const radky = pl.map(p => ({ barva: barvaKanalu(p.platform), nazev: p.popis, hodnota: kc(p.rada[i]) }));
              radky.push({ barva: B.osa, nazev: 'Celkem', hodnota: kc(pl.reduce((s, p) => s + p.rada[i], 0)) });
              return { nadpis: popisKroku(Mn.kroky[i], Mn.krok), radky };
            }),
          },
        },
      },
      plugins: [krizPlugin],
    });
    canvas.addEventListener('pointerleave', skryjTip);
  }

  // ── Návštěvnost ──────────────────────────────────────────────
  function renderNavstevnost(M, sp) {
    const S = M.souhrn;
    const P = M.pred;
    const R = M.rady;
    const rozsah = P.rozsah;
    const maGa = M.ga4.ma;
    const bezGa = { text: 'Bez dat z Google Analytics 4' };
    nastavKpi('mk-ga-navstevy', maGa ? S.navstevy : null, cele,
      maGa ? { text: `${cele(S.uzivatele)} ${tvar(S.uzivatele, 'uživatel', 'uživatelé', 'uživatelů')}` } : bezGa,
      P.navstevy, true, cele, sp(R.navstevy, B.prijmy, cele, 'Návštěvy'), rozsah);
    // Noví uživatelé a zapojení (migrace 084) jen ze dnů s měřením, viz src/marketing/stranka.js.
    const popisUzivatelu = S.podilNovych != null
      ? `${cele(S.noviUzivatele)} ${tvar(S.noviUzivatele, 'nový', 'noví', 'nových')} (${pct1(S.podilNovych)})`
      : S.uzivatele ? `${DES1.format(S.navstevy / S.uzivatele)} návštěvy na uživatele` : '';
    nastavKpi('mk-ga-uzivatele', maGa ? S.uzivatele : null, cele,
      maGa ? { text: popisUzivatelu } : bezGa,
      P.uzivatele, true, cele, sp(R.uzivatele, B.prijmy, cele, 'Uživatelé'), rozsah);
    const pokryti = S.zapojeniPokryti != null && S.zapojeniPokryti < 100 ? ` · měřeno u ${pct1(S.zapojeniPokryti)} návštěv` : '';
    kpiPodil('mk-ga-zapojeni', maGa ? S.zapojeni : null,
      !maGa ? bezGa
        : S.zapojeni == null ? { text: 'Zapojení zatím bez měření – doplní synchronizace GA4' }
          : { text: `průměrně ${doba(S.prumernaDoba)} na návštěvu${pokryti}` },
      P.zapojeni, true,
      sp(R.zapojene.map((v, i) => podilPct(v, R.navstevyMereno[i])), B.prijmy, pct2, 'Míra zapojení'), rozsah);
    kpiPodil('mk-ga-konverze', maGa ? S.konverzniPomer : null,
      maGa ? { text: `${cele(S.objednavky)} obj. Seilu, ${cele(M.ga4.nakupyGa4)} nákupů v GA4` } : bezGa,
      podilPct(P.objednavky, P.navstevy), true,
      sp(R.objednavky.map((v, i) => podilPct(v, R.navstevy[i])), B.prijmy, pct2, 'Konverzní poměr'), rozsah);
    const maSc = M.organika.ma;
    const bezSc = { text: 'Bez dat ze Search Console' };
    nastavKpi('mk-org-kliky', maSc ? S.organika.kliky : null, cele,
      maSc ? { text: `neplacené z Googlu · CTR ${pct2(S.organika.ctr)}` } : bezSc,
      P.orgKliky, true, cele, sp(R.orgKliky, barvaKanalu('organic'), cele, 'Kliky z vyhledávání'), rozsah);
    nastavKpi('mk-org-zobrazeni', maSc ? S.organika.zobrazeni : null, cele,
      maSc ? { text: `ve vyhledávání · pozice ${S.organika.pozice == null ? '–' : DES1.format(S.organika.pozice)}` } : bezSc,
      P.orgZobrazeni, true, cele, sp(R.orgZobrazeni, barvaKanalu('organic'), cele, 'Zobrazení ve vyhledávání'), rozsah);

    // Cesta zákazníka: pruhy proti návštěvám, u každého kroku podíl z předchozího.
    const trychtyr = $('[data-mk-trychtyr]');
    if (trychtyr) {
      trychtyr.replaceChildren();
      if (!maGa) trychtyr.appendChild(el('li', 'mk-prazdne-radek', 'Bez dat z Google Analytics 4 za toto období.'));
      else {
        const prvni = M.ga4.kroky[0].hodnota;
        M.ga4.kroky.forEach((k, i) => {
          const li = el('li', i === M.ga4.kroky.length - 1 ? 'mk-krok posledni' : 'mk-krok');
          const predchozi = i > 0 ? M.ga4.kroky[i - 1].hodnota : null;
          const hlava = el('div', 'mk-krok-hlava');
          hlava.append(el('span', 'mk-krok-nazev', k.nazev), el('b', null, cele(k.hodnota)));
          if (predchozi != null) hlava.appendChild(el('small', null, predchozi > 0 ? `${pct1((k.hodnota / predchozi) * 100)} z předchozího` : '–'));
          const pruh = el('span', 'mk-krok-pruh');
          const vypln = el('span');
          vypln.style.width = '0%';
          pruh.appendChild(vypln);
          li.append(hlava, pruh);
          li.title = `${k.nazev}: ${cele(k.hodnota)}${prvni > 0 ? ` (${pct2((k.hodnota / prvni) * 100)} návštěv)` : ''}`;
          trychtyr.appendChild(li);
          requestAnimationFrame(() => requestAnimationFrame(() => { vypln.style.width = `${prvni > 0 ? Math.max((k.hodnota / prvni) * 100, k.hodnota > 0 ? 1 : 0) : 0}%`; }));
        });
        const pozn = el('li', 'mk-krok-pozn', `Objednávky v Seilu: ${cele(S.objednavky)} – GA4 nevidí nákupy bez souhlasu s měřením.`);
        trychtyr.appendChild(pozn);
      }
    }

    // Buňka s pruhem podílu návštěv (kanály, kampaně, stránky, země, zařízení).
    const podilBunka = (hodnota, celkem, barva) => {
      const td = el('td', 'mk-podil-bunka');
      const podil = celkem > 0 ? (hodnota / celkem) * 100 : 0;
      const p = el('span', 'mk-podil');
      const pr = el('span', 'mk-podil-pruh');
      const v = el('span');
      v.style.width = `${Math.min(100, Math.max(podil, hodnota > 0 ? 2 : 0))}%`;
      v.style.setProperty('--barva', barva);
      pr.appendChild(v);
      p.append(pr, el('span', 'mk-podil-cislo', podil > 0 && podil < 1 ? '< 1 %' : `${Math.round(podil)} %`));
      td.appendChild(p);
      return td;
    };
    const bezGaTabulka = 'Bez dat z Google Analytics 4 za toto období.';
    const bezRozpadu = (co) => (maGa ? `GA4 za období neposlalo ${co}.` : bezGaTabulka);
    const ZAPOJENI = 'Zapojené návštěvy / návštěvy (GA4: aspoň 10 s, dvě stránky nebo konverze)';

    const navstevy = M.ga4.kanaly.reduce((s, k) => s + k.navstevy, 0);
    vyplnTabulku($('[data-mk-ga-kanaly]'), [
      ['Kanál'], ['Návštěvy', 1], ['Podíl'], ['Zapojení', 1, 1, ZAPOJENI], ['Nákupy', 1, 1], ['Konv. míra', 1, 1, 'Nákupy GA4 / návštěvy kanálu'], ['Tržby GA4', 1, 2],
    ], M.ga4.kanaly.map(k => [
      nazevSeZnackou(barvaKanalu(k.skupina), k.popis), num(cele(k.navstevy), null, 'silne'), podilBunka(k.navstevy, navstevy, barvaKanalu(k.skupina)),
      num(pct1(k.zapojeni)), num(cele(k.nakupy)), num(pct2(k.konverzniPomer)), num(k.trzby ? kc(k.trzby) : '–'),
    ]), maGa ? 'GA4 neposlalo rozpad podle kanálů.' : bezGaTabulka);

    const vsechnyNavstevy = S.navstevy;
    vyplnTabulku($('[data-mk-ga-kampane]'), [
      ['Kampaň'], ['Návštěvy', 1], ['Podíl', 0, 0, 'Podíl ze všech návštěv v období'], ['Zapojení', 1, 1, ZAPOJENI], ['Nákupy', 1, 1], ['Konv. míra', 1, 1, 'Nákupy GA4 / návštěvy z kampaně'], ['Tržby GA4', 1, 2],
    ], M.ga4.kampane.map(c => [
      nazevSeZnackou(barvaKanalu(c.skupina), c.nazev || '(bez názvu)', c.zdroj), num(cele(c.navstevy), null, 'silne'),
      podilBunka(c.navstevy, vsechnyNavstevy, barvaKanalu(c.skupina)),
      num(pct1(c.zapojeni)), num(cele(c.nakupy)), num(pct2(c.konverzniPomer)), num(c.trzby ? kc(c.trzby) : '–'),
    ]), bezRozpadu('kampaně'));

    vyplnTabulku($('[data-mk-ga-stranky]'), [
      ['Stránka'], ['Návštěvy', 1], ['Podíl', 0, 0, 'Podíl ze všech návštěv v období'], ['Zapojení', 1, 1, ZAPOJENI], ['Nákupy', 1, 1], ['Konv. míra', 1, 1, 'Nákupy GA4 / návštěvy začínající na stránce'],
    ], M.ga4.stranky.map(st => [
      bunka('td', st.stranka, 'mk-dotaz mk-cesta', st.stranka), num(cele(st.navstevy), null, 'silne'),
      podilBunka(st.navstevy, vsechnyNavstevy, B.prijmy),
      num(pct1(st.zapojeni)), num(cele(st.nakupy)), num(pct2(st.konverzniPomer)),
    ]), bezRozpadu('vstupní stránky'));

    vyplnTabulku($('[data-mk-ga-zeme]'), [
      ['Země'], ['Návštěvy', 1], ['Podíl', 0, 0, 'Podíl ze všech návštěv v období'], ['Nákupy', 1, 1], ['Konv. míra', 1, 1, 'Nákupy GA4 / návštěvy ze země'],
    ], M.ga4.zeme.map(z => [
      bunka('td', z.nazev, null, z.kod), num(cele(z.navstevy), null, 'silne'),
      podilBunka(z.navstevy, vsechnyNavstevy, B.prijmy),
      num(cele(z.nakupy)), num(pct2(z.konverzniPomer)),
    ]), bezRozpadu('země'));

    vyplnTabulku($('[data-mk-ga-zarizeni]'), [
      ['Zařízení'], ['Návštěvy', 1], ['Podíl', 0, 0, 'Podíl ze všech návštěv v období'], ['Zapojení', 1, 0, ZAPOJENI],
      ['Prům. doba', 1, 1, 'Průměrná doba zapojení na návštěvu'], ['Noví uživatelé', 1, 2], ['Nákupy', 1, 1],
      ['Konv. míra', 1, 1, 'Nákupy GA4 / návštěvy ze zařízení'], ['Tržby GA4', 1, 2],
    ], M.ga4.zarizeni.map(z => [
      bunka('td', z.nazev, null, z.kod), num(cele(z.navstevy), null, 'silne'),
      podilBunka(z.navstevy, vsechnyNavstevy, B.prijmy),
      num(pct1(z.zapojeni)), num(doba(z.prumernaDoba)), num(cele(z.noviUzivatele)), num(cele(z.nakupy)),
      num(pct2(z.konverzniPomer)), num(z.trzby ? kc(z.trzby) : '–'),
    ]), bezRozpadu('rozpad podle zařízení'));

    vyplnTabulku($('[data-mk-dotazy]'), [
      ['Dotaz'], ['Kliky', 1], ['Zobrazení', 1, 1], ['CTR', 1, 1], ['Pozice', 1, 0, 'Průměrná pozice ve výsledcích Google'],
    ], M.organika.dotazy.map(d => [
      bunka('td', d.dotaz, 'mk-dotaz', d.dotaz), num(cele(d.kliky), null, 'silne'), num(cele(d.zobrazeni)), num(pct2(d.ctr)),
      num(d.pozice == null ? '–' : DES1.format(d.pozice)),
    ]), maSc ? 'Search Console neposlala dotazy (anonymní dotazy Google neukazuje).' : 'Bez dat ze Search Console za toto období.');

    const cisla = (dl, polozky, prazdne) => {
      if (!dl) return;
      dl.replaceChildren();
      if (!polozky) { dl.appendChild(el('div', 'mk-prazdne-radek', prazdne)); return; }
      for (const [nazev, hodnota, ton] of polozky) {
        const box = el('div', ton ? `mk-cislo ${ton}` : 'mk-cislo');
        box.append(el('dt', null, nazev), el('dd', null, hodnota));
        dl.appendChild(box);
      }
    };
    const Me = M.merchant;
    cisla($('[data-mk-merchant]'), Me.ma ? [
      ['Kliky', cele(Me.kliky)], ['Zobrazení', cele(Me.zobrazeni)],
      ['Schválené produkty', cele(Me.schvalene), 'ok'], ['Zamítnuté produkty', cele(Me.zamitnute), Me.zamitnute > 0 ? 'chyba' : ''],
    ] : null, 'Bez dat z Merchant Center za toto období.');
    const mp = $('[data-mk-merchant-pozn]');
    if (mp) mp.textContent = Me.ma && Me.den ? `stav produktů k ${datumKratce(Me.den)}` : '';
    const E = M.eshopStat;
    cisla($('[data-mk-eshop]'), E.ma ? [
      ['Hledání', cele(E.hledani)],
      ['Bez výsledku', `${cele(E.bezVysledku)}${E.hledani > 0 ? ` (${Math.round((E.bezVysledku / E.hledani) * 100)} %)` : ''}`, E.bezVysledku > 0 ? 'varovani' : ''],
      ['Opuštěné košíky', cele(E.kosiky)], ['Hodnota košíků', kc(E.kosikyHodnota)],
    ] : null, 'Bez statistik z e-shopu za toto období.');
  }

  // ── Náklady ──────────────────────────────────────────────────
  const STAV_FAKTURY = {
    zapocteno: ['Započteno', 'ok', 'Základ je v nákladech na reklamu'],
    api: ['Kontrola', 'info', 'Za měsíc jsou náklady z API platformy, faktura slouží ke kontrole'],
    rucne: ['Kontrola', 'neutral', 'Měsíc kryje ruční náklad, faktura slouží ke kontrole'],
    'bez-kurzu': ['Bez kurzu', 'varovani', 'Cizí měna bez kurzu ČNB, v nákladech chybí'],
  };
  const ROZPOCET_FAKTURY = {
    mesic: 'podle nákladů z API v měsíci DUZP',
    historie: 'podle nákladů z API za celou dobu (měsíc DUZP data z API nemá)',
  };
  // Proč faktura nepatří žádnému e-shopu (src/marketing/faktury.js).
  const BEZ_ESHOPU = {
    nikdo: 'Platformu nepoužívá žádný aktivní e-shop',
    'pred-vznikem': 'V měsíci DUZP ještě nefungoval žádný e-shop, který platformu používá',
    'bez-api': 'Platformu používá víc e-shopů a žádný z nich nemá náklady z API, podle kterých by se faktura rozpočítala',
  };

  function renderNaklady(M, sp) {
    const S = M.souhrn;
    const P = M.pred;
    const R = M.rady;
    const rozsah = P.rozsah;
    const F = M.faktury;
    nastavKpi('mk-n-celkem', S.naklady, kc, { text: `PNO ${pct1(S.pno)} · ROAS ${nasobek(S.roas)}` },
      P.naklady, false, kc, sp(R.naklady, '#14E6E6', kc, 'Náklady celkem'), rozsah);
    const sApi = M.platformy.filter(p => p.api > 0).map(p => p.popis);
    nastavKpi('mk-n-api', S.nakladyApi, kc, { text: sApi.length ? sApi.join(', ') : 'Žádná platforma neposlala náklady' },
      P.nakladyApi, false, kc, sp(R.nakladyApi, B.naklady, kc, 'Z API'), rozsah);
    nastavKpi('mk-n-rucni', S.nakladyRucni, kc, { text: 'rozpočítané po dnech období' },
      P.nakladyRucni, false, kc, sp(R.nakladyRucni, B.naklady, kc, 'Ručně'), rozsah);
    const zapoctene = F.polozky.filter(f => f.stav === 'zapocteno').length;
    nastavKpi('mk-n-faktury', S.nakladyFaktury, kc,
      { text: `${cele(zapoctene)} ${tvar(zapoctene, 'faktura', 'faktury', 'faktur')} · měsíc DUZP po dnech` },
      P.nakladyFaktury, false, kc, sp(R.nakladyFaktury, B.naklady, kc, 'Z faktur'), rozsah);

    for (const [klic, n] of [
      ['fZapocteno', zapoctene],
      ['fKontrola', F.polozky.filter(f => f.stav === 'api' || f.stav === 'rucne').length],
      ['fNepriradene', F.nepriradene],
    ]) {
      const u = $(`[data-mk-ukol="${klic}"]`);
      if (!u) continue;
      pocitej($('[data-pocet]', u), n, cele);
      u.classList.remove('chyba', 'ceka', 'info');
      if (n > 0) u.classList.add(u.dataset.ton);
    }

    const tabulkaFaktur = $('[data-mk-faktury]');
    const sOdkazy = tabulkaFaktur && tabulkaFaktur.hasAttribute('data-odkazy');
    const nazevEshopu = (slug) => (M.eshopy.find(e => e.slug === slug) || {}).nazev || slug || '?';
    // Faktura víc e-shopů patří tomu, jehož náklad z API odpovídá částce,
    // jinak je rozpočtená podle jejich nákladů z API.
    const eshopFaktury = (f) => {
      if (f.eshop) {
        return bunka('td', nazevEshopu(f.eshop), null,
          f.rozpocet === 'castka' ? 'Platformu používá víc e-shopů, částka faktury odpovídá nákladu z API tohoto e-shopu v měsíci DUZP' : null);
      }
      if (!f.podily.length) {
        return bunka('td', 'jen v součtu', 'sekundarni', `${BEZ_ESHOPU[f.bezEshopu] || BEZ_ESHOPU['bez-api']}: faktura se počítá jen do součtu všech e-shopů`);
      }
      const rozpis = `${f.podily.map(p => `${nazevEshopu(p.eshop)} ${pct1(p.podil * 100)}`).join(' · ')} – ${ROZPOCET_FAKTURY[f.rozpocet] || ''}`;
      return M.eshop ? bunka('td', `podíl ${pct1(f.podil * 100)}`, null, rozpis) : bunka('td', 'rozpočteno', null, rozpis);
    };
    vyplnTabulku(tabulkaFaktur, [
      ['DUZP', 0, 1], ['Dodavatel'], ['Platforma', 0, 1], ['E-shop', 0, 1], ['Základ', 1], ['Stav'],
    ], F.polozky.map(f => {
      const dodavatel = el('td');
      const obal = el('span', 'mk-nazev');
      const jmeno = sOdkazy ? el('a', 'mk-nazev-text', f.dodavatel) : el('span', 'mk-nazev-text', f.dodavatel);
      if (sOdkazy) jmeno.href = `/ucetnictvi/prijate-faktury/${encodeURIComponent(f.id)}`;
      obal.append(jmeno, el('small', null, f.cislo));
      dodavatel.appendChild(obal);
      dodavatel.title = `${f.dodavatel} · ${f.cislo}`;
      const [text, ton, vysvetleni] = STAV_FAKTURY[f.stav] || [f.stav, 'neutral', ''];
      const stav = el('td');
      const badge = el('span', `badge badge-${ton}`, text);
      badge.title = vysvetleni;
      stav.appendChild(badge);
      const cizi = f.mena && f.mena !== 'CZK' ? `${DES2.format(f.zakladMena)} ${f.mena}` : '';
      return [
        bunka('td', datumKratce(f.duzp), 'mk-datum'), dodavatel,
        nazevSeZnackou(barvaKanalu(f.platform), f.popis), eshopFaktury(f),
        num(f.zaklad == null ? cizi || '–' : kc(f.zaklad),
          [f.podil < 1 ? `${pct1(f.podil * 100)} z ${kc(f.zakladCely)}` : '', cizi ? `${cizi} kurzem ČNB` : ''].filter(Boolean).join(' · ') || null, 'silne'), stav,
      ];
    }), 'V období nejsou faktury od Googlu, Seznamu, Mety ani Heureky.');

    vyplnTabulku($('[data-mk-mesice]'), [
      ['Měsíc'], ['Platforma'], ['Z API', 1, 1], ['Ručně', 1, 1], ['Fakturováno', 1], ['Rozdíl', 1],
    ], M.mesice.map(r => {
      const rozdil = num(r.rozdil == null ? '–' : `${r.rozdil > 0 ? '+' : ''}${kc(r.rozdil)}`,
        r.rozdil == null ? 'Rozdíl se ukáže, když je za měsíc faktura i náklad z API nebo ručně' : 'Fakturováno − (API + ručně)');
      const zaklad = r.api + r.rucni;
      if (r.rozdil != null && zaklad > 0 && Math.abs(r.rozdil) / zaklad > 0.1) rozdil.classList.add('mk-odchylka');
      return [
        mesicBunka(r.mesic), nazevSeZnackou(barvaKanalu(r.platform), r.popis),
        num(r.api ? kc(r.api) : '–'), num(r.rucni ? kc(r.rucni) : '–'), num(r.faktury ? kc(r.faktury) : '–', null, 'silne'), rozdil,
      ];
    }), 'V měsících období nejsou náklady ani faktury.');
  }

  // ── Upozornění nad stránkami ─────────────────────────────────
  function renderVarovani(M) {
    const box = $('[data-mk-varovani]');
    if (!box) return;
    const seznam = M.varovani;
    box.hidden = !seznam.length;
    if (!seznam.length) return;
    const chyb = seznam.filter(v => v.typ !== 'nenastaveno').length;
    box.classList.toggle('chyba', chyb > 0);
    const jenNapojeni = seznam.every(v => ['chyba', 'bez-dat', 'zastarale', 'nenastaveno'].includes(v.typ));
    $('summary', box).textContent = chyb
      ? `${chyb} ${tvar(chyb, 'upozornění', 'upozornění', 'upozornění')} ${jenNapojeni ? 'k napojení platforem' : 'k datům Marketingu'}`
      : 'Platformy nejsou napojené – čísla jsou jen z objednávek, ručních nákladů a faktur';
    const ul = $('ul', box);
    ul.replaceChildren(...seznam.map(v => el('li', null, v.eshopNazev && !M.eshop && M.eshopy.length > 1 ? `${v.eshopNazev}: ${v.text}` : v.text)));
  }

  // ── E-shop ───────────────────────────────────────────────────
  function renderEshop(M) {
    for (const b of $$('#panelEshopu [data-eshop]')) b.setAttribute('aria-checked', String((b.dataset.eshop || null) === (M.eshop || null)));
    const vybrany = $(`#panelEshopu [data-eshop="${M.eshop ? CSS.escape(M.eshop) : ''}"]`);
    const nazev = $('[data-eshop-nazev]');
    if (nazev) nazev.textContent = M.eshop && vybrany ? $('[data-nazev]', vybrany).textContent : 'všechny';
    const znak = $('[data-eshop-znak]');
    const logo = vybrany && $('.eshop-logo', vybrany);
    if (znak && logo) znak.replaceChildren(logo.cloneNode(true));
    for (const a of $$('a[data-s-eshopem]')) a.href = M.eshop ? `${a.dataset.sEshopem}?eshop=${encodeURIComponent(M.eshop)}` : a.dataset.sEshopem;
    const zvoleny = M.eshopy.find(e => e.slug === M.eshop);
    for (const a of $$('a[data-napojeni]')) a.href = zvoleny ? `/nastaveni/eshopy/${encodeURIComponent(zvoleny.id)}?tab=marketing` : '/nastaveni/eshopy';
    const obj = $('[data-kpi="mk-objednavky"]');
    if (obj) obj.href = M.eshop ? `/ucetnictvi/objednavky?eshop=${encodeURIComponent(M.eshop)}` : '/ucetnictvi/objednavky';
  }
  for (const b of $$('#panelEshopu [data-eshop]')) b.addEventListener('click', () => nactiFinance({ eshop: b.dataset.eshop }));

  function renderMarketing() {
    const M = data.marketing;
    if (!M) return;
    const popisky = M.kroky.map(k => popisKroku(k, M.krok));
    const budouci = M.kroky.map(k => k.budouci);
    const sp = (hodnoty, barva, format, nazev) => ({ hodnoty, popisky, budouci, barva, format, nazev });
    renderVykon(M, sp);
    renderGrafMarketingu();
    renderKampane(M);
    renderNavstevnost(M, sp);
    renderNaklady(M, sp);
    renderVarovani(M);
    renderEshop(M);
    for (const info of $$('[data-mk-info]')) info.textContent = `${M.obdobi.rozsah} · srovnání s ${M.predchozi.rozsah}`;
    renderObdobi();
    obnovTedNaWebu();
  }

  // ── Teď na webu (GA4 Realtime, src/marketing/ted-na-webu.js) ──
  // Jen na Návštěvnosti a při viditelném okně: realtime kvóta GA4 je drahá.
  // Server drží výsledek e-shopu minutu, tady se ptá nejvýš jednou za minutu
  // a hned po změně e-shopu.
  const tedKarta = $('[data-mk-ted]');
  let tedEshop = null;
  let tedCas = 0;
  async function obnovTedNaWebu() {
    if (!tedKarta || !data.marketing || document.hidden || strana !== 'navstevnost') return;
    const eshop = data.marketing.eshop || '';
    if (eshop === tedEshop && Date.now() - tedCas < 55_000) return;
    tedEshop = eshop;
    tedCas = Date.now();
    let T;
    try {
      const r = await fetch(`/api/marketing/ted-na-webu${eshop ? `?eshop=${encodeURIComponent(eshop)}` : ''}`, { headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      T = await r.json();
    } catch (e) {
      T = { ma: false, duvod: 'Bez spojení se serverem' };
    }
    if ((data.marketing.eshop || '') === eshop) renderTedNaWebu(T);
  }
  function renderTedNaWebu(T) {
    const ma = T.ma === true;
    tedKarta.classList.toggle('zive', ma && T.celkem > 0);
    tedKarta.classList.toggle('bez-dat', !ma);
    const celkem = $('[data-mk-ted-celkem]', tedKarta);
    if (celkem) celkem.textContent = ma ? cele(T.celkem) : '–';
    const popis = $('[data-mk-ted-popis]', tedKarta);
    if (popis) popis.textContent = ma ? `${tvar(T.celkem, 'člověk', 'lidé', 'lidí')} na webu` : T.duvod || 'Bez dat z GA4';
    const pozn = $('[data-mk-ted-pozn]', tedKarta);
    if (pozn) {
      const cas = ma && T.cas ? ` · ${new Date(T.cas).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}` : '';
      const chyby = ma && T.chyby && T.chyby.length ? ` · bez ${T.chyby.join(', ')}` : '';
      pozn.textContent = `GA4, posledních 30 minut${cas}${chyby}`;
    }

    // Zařízení (a e-shopy, když jich je víc) jako řádky s pruhem.
    const radkyPodilu = (ul, polozky, prazdne) => {
      if (!ul) return;
      ul.replaceChildren();
      if (!polozky.length) { ul.appendChild(el('li', 'mk-prazdne-radek', prazdne)); return; }
      const soucet = polozky.reduce((a, p) => a + p.uzivatele, 0);
      for (const p of polozky) {
        const li = el('li', 'mk-ted-radek');
        const hlava = el('div', 'mk-ted-hlava');
        const nazev = el('span', 'mk-nazev');
        if (p.barva) nazev.appendChild(znacka(p.barva));
        nazev.appendChild(el('span', 'mk-nazev-text', p.nazev));
        hlava.append(nazev, el('b', null, cele(p.uzivatele)));
        const pruh = el('span', 'mk-krok-pruh');
        const vypln = el('span');
        vypln.style.width = `${soucet > 0 ? Math.max((p.uzivatele / soucet) * 100, 2) : 0}%`;
        if (p.barva) vypln.style.background = p.barva;
        pruh.appendChild(vypln);
        li.append(hlava, pruh);
        li.title = `${p.nazev}: ${cele(p.uzivatele)}`;
        ul.appendChild(li);
      }
    };
    const viceEshopu = ma && T.eshopy && T.eshopy.length > 1;
    radkyPodilu($('[data-mk-ted-zarizeni]', tedKarta),
      ma ? (viceEshopu ? T.eshopy : T.zarizeni) : [],
      ma ? 'Nikdo' : '–');
    const nadpisZarizeni = $('[data-mk-ted-zarizeni-nadpis]', tedKarta);
    if (nadpisZarizeni) nadpisZarizeni.textContent = viceEshopu ? 'Podle e-shopu' : 'Podle zařízení';

    const ol = $('[data-mk-ted-stranky]', tedKarta);
    if (ol) {
      ol.replaceChildren();
      const stranky = ma ? T.stranky : [];
      if (!stranky.length) ol.appendChild(el('li', 'mk-prazdne-radek', ma ? 'Teď nikdo nic nečte.' : '–'));
      for (const st of stranky) {
        const li = el('li', 'mk-ted-stranka');
        const nazev = el('span', 'mk-nazev');
        if (st.barva) nazev.appendChild(znacka(st.barva));
        nazev.appendChild(el('span', 'mk-nazev-text', st.nazev));
        li.append(nazev, el('b', null, cele(st.uzivatele)));
        li.title = st.nazev;
        ol.appendChild(li);
      }
    }
  }
  if (tedKarta) {
    setInterval(obnovTedNaWebu, 60_000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) obnovTedNaWebu(); });
  }

  // ════════════════════════════════════════════════════════════
  //  MONITORING
  // ════════════════════════════════════════════════════════════
  let oknoDetailu = Number(new URLSearchParams(location.search).get('okno')) || 24;
  if (![24, 72, 168].includes(oknoDetailu)) oknoDetailu = 24;

  const PRAHY = { ram: [75, 90], cpu: [70, 90], disk: [70, 85] };
  const urovne = (klic, pct) => (pct == null ? '' : pct >= PRAHY[klic][1] ? 'kriticke' : pct >= PRAHY[klic][0] ? 'pozor' : '');
  const gb = (mb) => DES1.format(mb / 1024).replace(/,0$/, '');

  function renderZdrojeServeru(M) {
    const st = M.stav;
    const h = M.historie;
    const popisky = h.cas.map(c => casKratce(c, M.okno));
    for (const dlazdice of $$('[data-zdroj-serveru]')) {
      const klic = dlazdice.dataset.zdrojServeru;
      const z = st && st[klic];
      const pct = z ? z.pct : null;
      dlazdice.classList.remove('pozor', 'kriticke');
      const prazdne = $('.dm-prazdne', dlazdice);
      if (!z || pct == null) {
        if (!prazdne) dlazdice.appendChild(el('div', 'dm-prazdne', 'Server zatím neposlal data'));
        $('[data-pct]', dlazdice).textContent = '–';
        $('[data-stav]', dlazdice).textContent = '–';
        $('[data-detail]', dlazdice).textContent = '–';
        continue;
      }
      if (prazdne) prazdne.remove();
      const u = urovne(klic, pct);
      if (u) dlazdice.classList.add(u);
      pocitej($('[data-pct]', dlazdice), pct, (v) => `${Math.round(v)} %`);
      $('[data-stav]', dlazdice).textContent = st.zastarale ? 'staré' : u === 'kriticke' ? 'kritické' : u === 'pozor' ? 'vysoké' : 'OK';
      const prsten = $('.hodnota', dlazdice);
      if (prsten) prsten.style.strokeDashoffset = String(169.65 * (1 - Math.min(100, Math.max(0, pct)) / 100));
      const detail = $('[data-detail]', dlazdice);
      detail.replaceChildren();
      if (klic === 'ram') detail.append(document.createTextNode(`${gb(z.pouzito)} GB `), el('small', null, `z ${gb(z.celkem)} GB`));
      if (klic === 'disk') detail.append(document.createTextNode(`${DES1.format(z.pouzito).replace(/,0$/, '')} GB `), el('small', null, `z ${DES1.format(z.celkem).replace(/,0$/, '')} GB`));
      if (klic === 'cpu') {
        detail.append(document.createTextNode(`${z.zatez != null ? z.zatez.toLocaleString('cs-CZ', { maximumFractionDigits: 2 }) : '–'} `), el('small', null, z.jader ? `/ ${z.jader} ${tvar(z.jader, 'jádro', 'jádra', 'jader')}` : 'zátěž'));
        detail.title = 'Průměrná zátěž za minutu (load average) proti počtu jader';
      }
      const barva = B[klic];
      kresliSpark($('[data-spark]', dlazdice), {
        hodnoty: h[klic], popisky, barva, nazev: { ram: 'RAM', cpu: 'CPU', disk: 'Disk' }[klic],
        format: (v) => `${DES1.format(v)} %`, min: 0, max: 100, prah: PRAHY[klic][0],
      });
    }
    const info = $('[data-monitoring-info]');
    if (info) {
      info.textContent = st
        ? `posledních 24 h · data ze serveru ${pred(st.stariMinut)}${st.zastarale ? ' (collector možná neběží)' : ''}`
        : 'posledních 24 h · collector na serveru zatím neposlal data';
    }
  }

  /** Pruh dostupnosti zhuštěný na `policek` políček (sousední úseky se sloučí). */
  function zhustiPruh(pruh, policek) {
    if (pruh.length <= policek) return pruh;
    const k = pruh.length / policek;
    const vysledek = [];
    for (let i = 0; i < policek; i++) {
      const cast = pruh.slice(Math.round(i * k), Math.round((i + 1) * k)).filter(v => v != null);
      vysledek.push(cast.length ? cast.reduce((a, b) => a + b, 0) / cast.length : null);
    }
    return vysledek;
  }

  function radekAplikace(a, okno, policek, detail) {
    const li = el('li', 'da-radek');
    const tecka = el('span', `da-tecka${a.ok === true ? ' ok' : a.ok === false ? ' chyba' : ''}`);
    tecka.setAttribute('role', 'img');
    tecka.setAttribute('aria-label', a.ok === true ? 'v pořádku' : a.ok === false ? 'nedostupná' : 'bez měření');
    const nazev = el('span', 'da-nazev', a.nazev);
    nazev.title = a.url || a.nazev;
    if (a.chyba && detail) nazev.appendChild(el('small', null, a.chyba));
    if (a.chyba) nazev.title = `${a.url || a.nazev} · ${a.chyba}`;
    const pruh = el('span', 'da-pruh');
    const useky = zhustiPruh(a.pruh, policek);
    const delkaUseku = (okno * 60) / useky.length;
    useky.forEach((v, i) => {
      const bunka = el('i', v == null ? '' : v >= 0.999 ? 'ok' : v <= 0 ? 'chyba' : 'cast');
      const minutZpet = Math.round((useky.length - i) * delkaUseku);
      bunka.addEventListener('pointerenter', (e) => {
        const r = bunka.getBoundingClientRect();
        ukazTip(r.left + r.width / 2, r.top, `${a.nazev} · ${pred(minutZpet)}`, [{
          barva: v == null ? B.osa : v >= 0.999 ? '#22c55e' : v <= 0 ? '#ef4444' : '#f59e0b',
          nazev: 'dostupnost', hodnota: v == null ? 'bez měření' : `${Math.round(v * 100)} %`,
        }]);
      });
      bunka.addEventListener('pointerleave', skryjTip);
      pruh.appendChild(bunka);
    });
    const odezva = el('span', 'da-odezva', a.odezva != null ? `${a.odezva} ms` : '–');
    odezva.title = a.prumerOdezvy != null ? `Průměr v okně: ${a.prumerOdezvy} ms` : '';
    if (detail) {
      const dost = el('span', 'da-dostupnost', a.dostupnost != null ? `${DES1.format(a.dostupnost).replace(/,0$/, '')} %` : '–');
      if (a.dostupnost != null && a.dostupnost < 99) dost.classList.add(a.dostupnost < 95 ? 'chyba' : 'pozor');
      li.append(tecka, nazev, dost, odezva, pruh);
    } else {
      li.append(tecka, nazev, pruh, odezva);
    }
    return li;
  }

  function seradAplikace(apl) {
    // Nedostupné nahoru, jinak podle názvu.
    return apl.slice().sort((a, b) => ((b.ok === false) - (a.ok === false)) || a.nazev.localeCompare(b.nazev, 'cs'));
  }

  function souhrnAplikaci(apl) {
    if (!apl.length) return '';
    const spatne = apl.filter(a => a.ok === false).length;
    return spatne ? `${spatne} z ${apl.length} ${tvar(apl.length, 'nedostupná', 'nedostupné', 'nedostupných')}` : `${apl.length} z ${apl.length} v pořádku`;
  }

  function prazdneAplikace(seznam) {
    const li = el('li', 'da-prazdne', 'Žádné sledované aplikace. ');
    if (data.admin) {
      const a = el('a', null, 'Přidat');
      a.href = '/nastaveni/healthchecky';
      li.appendChild(a);
    }
    seznam.appendChild(li);
  }

  function renderAplikacePrehled(M) {
    const seznam = $('[data-aplikace="prehled"]');
    if (!seznam) return;
    const apl = seradAplikace(M.aplikace);
    seznam.replaceChildren();
    const souhrn = $('[data-aplikace-souhrn]');
    if (souhrn) souhrn.textContent = souhrnAplikaci(apl);
    if (!apl.length) { prazdneAplikace(seznam); return; }
    for (const a of apl) seznam.appendChild(radekAplikace(a, 24, 24, false));
    vejdiSe(seznam);
  }

  // Do karty se vejde jen tolik řádků, kolik dovolí výška; zbytek odkáže na Monitoring.
  function vejdiSe(seznam) {
    const radky = $$('.da-radek', seznam);
    $$('.da-vice', seznam).forEach(x => x.remove());
    radky.forEach(r => { r.hidden = false; });
    if (!pevnaVyska.matches) return;
    const vyska = seznam.clientHeight;
    if (!vyska || seznam.scrollHeight <= vyska + 1) return;
    let viditelne = radky.length;
    const vice = el('li', 'da-vice');
    const tl = el('button');
    tl.type = 'button';
    tl.addEventListener('click', () => prepniStranu('monitoring'));
    vice.appendChild(tl);
    seznam.appendChild(vice);
    while (viditelne > 1 && seznam.scrollHeight > vyska + 1) {
      radky[--viditelne].hidden = true;
      tl.textContent = `+ ${radky.length - viditelne} ${tvar(radky.length - viditelne, 'další', 'další', 'dalších')} na stránce Monitoring`;
    }
  }

  function renderStatistiky(M) {
    const st = M.stav;
    const dlazdice = (klic, hodnota, mala, ton) => {
      const d = $(`[data-stat="${klic}"]`);
      if (!d) return;
      d.classList.remove('ok', 'pozor', 'chyba');
      if (ton) d.classList.add(ton);
      const h = $('[data-hodnota]', d);
      h.replaceChildren(document.createTextNode(hodnota));
      if (mala) h.append(' ', el('small', null, mala));
    };
    if (!st) {
      for (const k of ['uptime', 'docker', 'postgres', 'zaloha', 'ssl']) dlazdice(k, '–', '', '');
      dlazdice('data', 'žádná', 'collector neběží', 'chyba');
      return;
    }
    dlazdice('uptime', st.uptime && st.uptime.dni != null ? `${st.uptime.dni} ${tvar(st.uptime.dni, 'den', 'dny', 'dní')}` : '–', st.hostitel, st.uptime ? 'ok' : '');
    if (st.docker) {
      const ton = st.docker.nezdrave.length ? 'chyba' : st.docker.bezi < st.docker.celkem ? 'pozor' : 'ok';
      dlazdice('docker', `${st.docker.bezi} / ${st.docker.celkem}`, st.docker.nezdrave.length ? `nezdravé: ${st.docker.nezdrave.join(', ')}` : 'běží', ton);
    } else dlazdice('docker', '–', '', '');
    dlazdice('postgres', st.postgres && st.postgres.mb != null ? `${cele(st.postgres.mb)} MB` : '–', st.postgres && st.postgres.spojeni != null ? `${st.postgres.spojeni} ${tvar(st.postgres.spojeni, 'spojení', 'spojení', 'spojení')}` : '', st.postgres ? 'ok' : '');
    if (st.zaloha) {
      const hod = st.zaloha.stariHodin;
      dlazdice('zaloha', pred(hod * 60), st.zaloha.mb != null ? `${cele(st.zaloha.mb)} MB` : '', hod <= 26 ? 'ok' : hod <= 50 ? 'pozor' : 'chyba');
    } else dlazdice('zaloha', 'nenalezena', '', 'pozor');
    if (st.ssl) {
      const dni = st.ssl.dni;
      dlazdice('ssl', dni < 0 ? 'vypršel' : `za ${dni} ${tvar(dni, 'den', 'dny', 'dní')}`, st.ssl.domena, dni > 14 ? 'ok' : dni > 7 ? 'pozor' : 'chyba');
    } else dlazdice('ssl', '–', 'bez certifikátů', '');
    dlazdice('data', pred(st.stariMinut), 'collector', st.zastarale ? 'pozor' : 'ok');
  }

  function renderGrafZateze(M) {
    const canvas = document.getElementById('grafZateze');
    const legenda = $('[data-legenda-zateze]');
    const pozn = $('[data-zatez-pozn]');
    const h = M.historie;
    if (pozn) pozn.textContent = h.cas.length ? `${h.cas.length} ${tvar(h.cas.length, 'měření', 'měření', 'měření')} · collector jednou za hodinu` : 'Za toto okno nejsou data';
    const rady = [['ram', 'RAM'], ['cpu', 'CPU'], ['disk', 'Disk']];
    if (legenda) {
      legenda.replaceChildren();
      for (const [k, n] of rady) {
        const posledni = [...h[k]].reverse().find(v => v != null);
        const span = el('span');
        const i = el('i', 'cara');
        i.style.setProperty('--barva', B[k]);
        span.append(i, document.createTextNode(`${n} `), el('b', null, posledni != null ? `${DES1.format(posledni).replace(/,0$/, '')} %` : '–'));
        legenda.appendChild(span);
      }
    }
    if (!canvas || !maChart) return;
    const popisky = h.cas.map(c => casKratce(c, M.okno));
    const datasety = rady.map(([k, n]) => ({
      label: n, data: h[k], borderColor: B[k], backgroundColor: B[k], borderWidth: 2, tension: 0.3,
      pointRadius: h.cas.length > 40 ? 0 : 2, pointHoverRadius: 4, pointBorderColor: B.plocha, pointBorderWidth: 1.5, spanGaps: true,
    }));
    if (grafy.zatez) {
      grafy.zatez.data.labels = popisky;
      grafy.zatez.data.datasets.forEach((d, i) => Object.assign(d, datasety[i]));
      grafy.zatez.options.scales.y = osaY((v) => `${v} %`, { max: 100, ticks: { color: B.popisky, padding: 8, stepSize: 25, callback: (v) => `${v} %` } });
      grafy.zatez.options.scales.x = osaX({ ticks: { color: B.popisky, maxRotation: 0, autoSkip: true, autoSkipPadding: 18 } });
      grafy.zatez.update();
      return;
    }
    grafy.zatez = new Chart(canvas, {
      type: 'line',
      data: { labels: popisky, datasets: datasety },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: klid ? false : { duration: 650, easing: 'easeOutQuart' },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: osaX({ ticks: { color: B.popisky, maxRotation: 0, autoSkip: true, autoSkipPadding: 18 } }),
          y: osaY((v) => `${v} %`, { max: 100, ticks: { color: B.popisky, padding: 8, stepSize: 25, callback: (v) => `${v} %` } }),
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              const H = monitoringDetailu().historie;
              return {
                nadpis: new Date(H.cas[i]).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }),
                radky: rady.map(([k, n]) => ({ barva: B[k], nazev: n, hodnota: H[k][i] != null ? `${DES1.format(H[k][i])} %` : '–' })),
              };
            }),
          },
        },
      },
      plugins: [krizPlugin],
    });
    canvas.addEventListener('pointerleave', skryjTip);
  }

  function renderAplikaceDetail(M) {
    const seznam = $('[data-aplikace="detail"]');
    if (!seznam) return;
    const apl = seradAplikace(M.aplikace);
    seznam.replaceChildren();
    const souhrn = $('[data-aplikace-souhrn-detail]');
    if (souhrn) souhrn.textContent = souhrnAplikaci(apl);
    if (!apl.length) { prazdneAplikace(seznam); return; }
    for (const a of apl) seznam.appendChild(radekAplikace(a, M.okno, 48, true));
  }

  const monitoringDetailu = () => (oknoDetailu === 24 ? data.monitoring : data.monitoringOkno || data.monitoring);
  function kresliMonitoringDetail() {
    if (!data.monitoring || !$('#strana-monitoring')) return;
    const M = monitoringDetailu();
    renderStatistiky(data.monitoring);
    renderGrafZateze(M);
    renderAplikaceDetail(M);
    for (const b of $$('[data-okno]')) b.setAttribute('aria-pressed', String(Number(b.dataset.okno) === oknoDetailu));
  }

  function renderMonitoring() {
    if (!data.monitoring) return;
    renderZdrojeServeru(data.monitoring);
    renderAplikacePrehled(data.monitoring);
    if (strana === 'monitoring') kresliMonitoringDetail();
  }

  async function stahniMonitoring(okno) {
    const r = await fetch(`${koren.dataset.apiMonitoring || '/api/prehled/monitoring'}?okno=${okno}`, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  const zive = $('[data-zive]');
  async function obnovMonitoring() {
    if (!data.monitoring || document.hidden) return;
    try {
      const [m24, mOkno] = await Promise.all([stahniMonitoring(24), oknoDetailu !== 24 ? stahniMonitoring(oknoDetailu) : null]);
      data.monitoring = m24;
      data.monitoringOkno = mOkno;
      renderMonitoring();
      if (zive) { zive.classList.remove('chyba'); zive.textContent = `živě · ${new Date().toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}`; }
    } catch (e) {
      if (zive) { zive.classList.add('chyba'); zive.textContent = 'bez spojení'; }
    }
  }
  for (const b of $$('[data-okno]')) {
    b.addEventListener('click', async () => {
      oknoDetailu = Number(b.dataset.okno);
      for (const x of $$('[data-okno]')) x.setAttribute('aria-pressed', String(x === b));
      zapisAdresu();
      if (oknoDetailu !== 24) {
        try { data.monitoringOkno = await stahniMonitoring(oknoDetailu); } catch (e) { return; }
      }
      kresliMonitoringDetail();
    });
  }
  if (data.monitoring) {
    setInterval(obnovMonitoring, 60_000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) obnovMonitoring(); });
    if (zive) zive.textContent = `živě · ${new Date(data.monitoring.ted).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}`;
  }

  // ════════════════════════════════════════════════════════════
  //  PŘEHLEDY SEKCÍ (Práce, Monitoring, CRM, Obchod)
  // ════════════════════════════════════════════════════════════
  // data.sekce ze src/prehledy-sekci.js (dataProSkript): období, kroky, KPI
  // { hodnota, predtim, format, rada, typ, barva, nazev, popis, varovani, rust }
  // a grafy { format, skladany, rady: [{ nazev, barva, data }] }. Tabulky
  // a dlaždice jsou hotové ze šablony, tady se kreslí jen čísla a grafy.
  const casHodin = (sekund) => {
    const m = Math.round(Math.max(0, sekund || 0) / 60);
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} h`;
  };
  const FORMATY_SEKCE = { kc, cele, ks: (v) => `${cele(v)} ks`, cas: casHodin };
  // Osa grafu: čas v hodinách (data jsou v sekundách), peníze zkráceně.
  const OSY_SEKCE = {
    kc: kcOsa,
    cas: (v) => `${DES1.format(v).replace(/,0$/, '')} h`,
    ks: (v) => `${cele(v)} ks`,
    cele: (v) => cele(v),
  };
  const barvaSekce = (token) => (token === 'zisk' ? '#14E6E6' : B[token] || B.osa);

  function renderSekce() {
    const S = data.sekce;
    if (!S) return;
    const kroky = S.kroky || [];
    const popisky = kroky.map(k => popisKroku(k, S.krok));
    const budouci = kroky.map(k => k.budouci);
    const rozsah = (S.predchozi && S.predchozi.rozsah) || ' ';
    for (const [klic, k] of Object.entries(S.kpi || {})) {
      const format = FORMATY_SEKCE[k.format] || cele;
      const spark = Array.isArray(k.rada)
        ? { hodnoty: k.rada, popisky, budouci, barva: barvaSekce(k.barva), format, nazev: k.nazev, typ: k.typ }
        : { hodnoty: [] };
      nastavKpi(klic, k.hodnota, format, { text: k.popis || '', varovani: k.varovani }, k.predtim, k.rust !== false, format, spark, rozsah);
    }
    for (const [klic, G] of Object.entries(S.grafy || {})) kresliGrafSekce(klic, G, S);
    if (S.obdobi && S.predchozi) {
      for (const info of $$('[data-sp-info]')) info.textContent = `${S.obdobi.rozsah} · srovnání s ${S.predchozi.rozsah}`;
    }
    renderObdobi();
  }

  function kresliGrafSekce(klic, G, S) {
    const canvas = $(`[data-sp-graf="${klic}"]`);
    if (!canvas) return;
    const format = FORMATY_SEKCE[G.format] || cele;
    const naOse = G.format === 'cas' ? (v) => v / 3600 : (v) => v;
    const kroky = S.kroky || [];
    const rady = G.rady || [];

    const legenda = $(`[data-sp-legenda="${klic}"]`);
    if (legenda) {
      legenda.replaceChildren();
      for (const r of rady) {
        const span = el('span');
        const i = el('i');
        i.style.setProperty('--barva', barvaSekce(r.barva));
        span.append(i, document.createTextNode(`${r.nazev} `), el('b', null, format(soucet(r.data, v => v))));
        legenda.appendChild(span);
      }
    }
    const krok = $(`[data-sp-krok="${klic}"]`);
    if (krok) krok.textContent = nazvyKroku[S.krok] || '';
    const t = $(`[data-sp-tabulka="${klic}"]`);
    if (t) {
      t.replaceChildren(el('caption', null, `${canvas.getAttribute('aria-label') || ''}, ${S.obdobi ? S.obdobi.rozsah : ''}`));
      const hlava = el('tr');
      for (const n of ['Krok', ...rady.map(r => r.nazev)]) hlava.appendChild(el('th', null, n));
      t.appendChild(hlava);
      kroky.forEach((k, i) => {
        if (k.budouci) return;
        const radek = el('tr');
        radek.appendChild(el('td', null, popisKroku(k, S.krok)));
        for (const r of rady) radek.appendChild(el('td', null, format(r.data[i])));
        t.appendChild(radek);
      });
    }
    if (!maChart) return;

    const id = `sp:${klic}`;
    const popisky = kroky.map(k => k.popis);
    const sloupec = {
      type: 'bar', borderRadius: G.skladany ? 3 : { topLeft: 4, topRight: 4, bottomLeft: 4, bottomRight: 4 }, borderSkipped: false,
      barPercentage: 0.86, categoryPercentage: kroky.length > 20 ? 0.8 : 0.62, maxBarThickness: G.skladany ? 26 : 22,
    };
    const datasety = rady.map((r, n) => Object.assign({
      label: r.nazev,
      data: r.data.map((v, i) => (kroky[i] && kroky[i].budouci ? null : naOse(v))),
      backgroundColor: barvaSekce(r.barva), hoverBackgroundColor: barvaSekce(r.barva), order: n + 1,
    }, sloupec));
    const osy = () => ({
      x: osaX({ stacked: Boolean(G.skladany) }),
      // Kusy a počty jen celými kroky, jinak by osa psala „0, 1, 1“.
      y: osaY(OSY_SEKCE[G.format] || OSY_SEKCE.cele, Object.assign({ stacked: Boolean(G.skladany) }, ['cele', 'ks'].includes(G.format)
        ? { suggestedMax: 1, ticks: { color: B.popisky, padding: 8, maxTicksLimit: 5, precision: 0, callback: OSY_SEKCE[G.format] } }
        : {})),
    });
    const g = grafy[id];
    if (g) {
      g._G = G; g._S = S;
      g.data.labels = popisky;
      g.data.datasets = datasety;
      g.options.scales = osy();
      g.update();
      return;
    }
    const novy = new Chart(canvas, {
      type: 'bar',
      data: { labels: popisky, datasets: datasety },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: klid ? false : { duration: 650, easing: 'easeOutQuart' },
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 4 } },
        scales: osy(),
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              const { _G: GG, _S: SS } = grafy[id];
              const f = FORMATY_SEKCE[GG.format] || cele;
              const radky = GG.rady.map(r => ({ barva: barvaSekce(r.barva), nazev: r.nazev, hodnota: f(r.data[i]) }));
              if (GG.skladany && GG.rady.length > 1) radky.push({ barva: B.osa, nazev: 'Celkem', hodnota: f(soucet(GG.rady, r => r.data[i])) });
              return { nadpis: popisKroku(SS.kroky[i], SS.krok), radky };
            }),
          },
        },
      },
      plugins: [krizPlugin],
    });
    novy._G = G; novy._S = S;
    grafy[id] = novy;
    canvas.addEventListener('pointerleave', skryjTip);
  }

  // ════════════════════════════════════════════════════════════
  //  START, TÉMA, VELIKOST
  // ════════════════════════════════════════════════════════════
  renderFinance();
  renderMarketing();
  renderMonitoring();
  renderSekce();
  if (data.finance) renderPanelZdroju();
  posunUkazatel();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(posunUkazatel);

  // Vybraný zdroj v panelu se promítne i do seznamu v kartě a naopak.
  const panelZdroju = document.getElementById('panelZdroju');
  if (panelZdroju) {
    const tl = document.querySelector('#vyberZdroju [aria-haspopup]');
    tl.addEventListener('click', renderPanelZdroju);
  }

  let casovac = null;
  window.addEventListener('resize', () => {
    clearTimeout(casovac);
    casovac = setTimeout(() => {
      posunUkazatel();
      const s = $('[data-aplikace="prehled"]');
      if (s) vejdiSe(s);
    }, 120);
  });

  // Přepnutí světlého a tmavého režimu: grafy si přečtou nové barvy.
  new MutationObserver(() => {
    nactiBarvy();
    for (const k of Object.keys(grafy)) { if (grafy[k]) grafy[k].destroy(); grafy[k] = null; }
    renderFinance();
    renderMarketing();
    renderMonitoring();
    renderSekce();
    if (strana === 'monitoring') kresliMonitoringDetail();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
