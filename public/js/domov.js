// Domovská stránka (views/pages/home.ejs): Finance a Monitoring.
//
// Data přijdou vložená ve stránce (#domovData), změna období si je stáhne
// z /api/prehled/finance a monitoring se obnovuje sám každou minutu.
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
      for (let i = 0; i < n; i++) {
        const v = hodnoty[i];
        if (v == null || budouci[i]) continue;
        const vyska = Math.max(v > 0 ? 2 : 0, h - pad - y(v));
        svg.appendChild(svgEl('rect', {
          x: xBodu(i) - sirka / 2, y: h - pad - vyska, width: sirka, height: vyska, rx: Math.min(2, sirka / 2), fill: barva, opacity: 0.85,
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
    for (const f of $$('[data-filtry]')) f.hidden = f.dataset.filtry !== nova;
    zavriPanely();
    posunUkazatel();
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
    const F = data.finance;
    if (F && F.obdobi.obdobi !== 'tento-mesic') {
      p.set('obdobi', F.obdobi.obdobi);
      if (F.obdobi.obdobi === 'vlastni') { p.set('od', F.obdobi.od); p.set('do', F.obdobi.do); }
    }
    if (strana !== 'prehled') p.set('strana', strana);
    if (oknoDetailu !== 24) p.set('okno', String(oknoDetailu));
    const q = p.toString();
    history.replaceState(history.state, '', q ? `/?${q}` : '/');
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
  const KLIC_ZDROJU = 'seil-domov-vypnute-zdroje';
  const vypnute = new Set(nacti(KLIC_ZDROJU, []));
  let rezimGrafu = nacti('seil-domov-rezim-grafu', 'kroky') === 'kumulativne' ? 'kumulativne' : 'kroky';

  const zapnuty = (z) => !vypnute.has(z.id);
  const soucet = (pole, f) => pole.reduce((s, x) => s + (f(x) || 0), 0);
  const souctyRad = (zdroje, kroky) => kroky.map((_, i) => soucet(zdroje, z => z.rada[i]));

  function spocitej() {
    const F = data.finance;
    const prijmy = F.zdroje.filter(z => z.druh === 'prijem' && zapnuty(z));
    const naklady = F.zdroje.filter(z => z.druh === 'naklad' && zapnuty(z));
    const eshopy = prijmy.filter(z => z.objednavky);
    const budouci = F.kroky.map(k => k.budouci);
    const radaPrijmu = souctyRad(prijmy, F.kroky);
    const radaNakladu = souctyRad(naklady, F.kroky);
    return {
      F, prijmy, naklady, eshopy, budouci,
      trzby: soucet(prijmy, z => z.celkem), predTrzby: soucet(prijmy, z => z.predchozi),
      nakl: soucet(naklady, z => z.celkem), predNakl: soucet(naklady, z => z.predchozi),
      radaPrijmu, radaNakladu,
      radaZisku: radaPrijmu.map((v, i) => v - radaNakladu[i]),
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
  function zmena(e, ted, predtim, rustJeDobry, popisPredtim) {
    e.className = 'dk-zmena';
    e.removeAttribute('title');
    if (!predtim && !ted) { e.replaceChildren(); return; }
    if (!predtim) {
      e.textContent = 'nové';
      e.title = `V období ${data.finance.predchozi.rozsah} nic`;
      return;
    }
    const pct = ((ted - predtim) / Math.abs(predtim)) * 100;
    const nahoru = pct >= 0;
    e.innerHTML = nahoru ? SIPKA_NAHORU : SIPKA_DOLU;
    e.appendChild(document.createTextNode(`${Math.abs(pct) >= 1000 ? '>999' : DES1.format(Math.abs(pct)).replace(/,0$/, '')} %`));
    if (Math.abs(pct) >= 0.5) e.classList.add(nahoru === rustJeDobry ? 'dobre' : 'spatne');
    e.title = `Proti ${data.finance.predchozi.rozsah}: ${popisPredtim(predtim)}`;
  }

  function nastavKpi(klic, hodnota, format, popis, predtim, rustJeDobry, formatPred, spark) {
    const k = $(`[data-kpi="${klic}"]`);
    if (!k) return;
    const h = $('[data-hodnota]', k);
    if (hodnota == null) { h.textContent = '–'; h._hodnota = 0; } else pocitej(h, hodnota, format);
    h.classList.toggle('zaporne', hodnota != null && hodnota < 0);
    const p = $('[data-popis]', k);
    p.textContent = popis.text || ' ';
    p.classList.toggle('varovani', Boolean(popis.varovani));
    p.title = popis.text || '';
    zmena($('[data-zmena]', k), hodnota || 0, predtim, rustJeDobry, formatPred);
    if (hodnota == null) $('[data-zmena]', k).replaceChildren();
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

  function popisKroku(k) {
    const F = data.finance;
    if (F.krok === 'day') return `${k.popis} ${k.klic.slice(0, 4)}`;
    if (F.krok === 'week') return `Týden od ${k.popis}`;
    return `${MESICE[Number(k.klic.slice(5, 7)) - 1]} ${k.klic.slice(0, 4)}`;
  }

  // ── Hlavní graf: tržby a náklady ─────────────────────────────
  function kumulativne(rada, budouci) {
    let s = 0;
    return rada.map((v, i) => (budouci[i] ? null : (s += v)));
  }
  function datasetyFinanci(s) {
    const F = s.F;
    const bez = (rada) => rada.map((v, i) => (s.budouci[i] ? null : v));
    if (rezimGrafu === 'kumulativne') {
      const plocha = (barva) => (ctx) => {
        const { chart } = ctx;
        if (!chart.chartArea) return sPruhlednosti(barva, 0.12);
        const g = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
        g.addColorStop(0, sPruhlednosti(barva, 0.28));
        g.addColorStop(1, sPruhlednosti(barva, 0));
        return g;
      };
      return [
        { type: 'line', label: 'Tržby', data: kumulativne(s.radaPrijmu, s.budouci), borderColor: B.prijmy, backgroundColor: plocha(B.prijmy), fill: 'origin', tension: 0.35, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, pointHoverBorderWidth: 2, pointHoverBorderColor: B.plocha, pointHoverBackgroundColor: B.prijmy, order: 2 },
        { type: 'line', label: 'Náklady', data: kumulativne(s.radaNakladu, s.budouci), borderColor: B.naklady, backgroundColor: 'transparent', fill: false, tension: 0.35, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, pointHoverBorderWidth: 2, pointHoverBorderColor: B.plocha, pointHoverBackgroundColor: B.naklady, order: 3 },
        { type: 'line', label: 'Zisk', data: kumulativne(s.radaZisku, s.budouci), borderColor: B.zisk, borderDash: [5, 4], backgroundColor: 'transparent', fill: false, tension: 0.35, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, pointHoverBorderWidth: 2, pointHoverBorderColor: B.plocha, pointHoverBackgroundColor: B.zisk, order: 1 },
      ];
    }
    const sloupec = { type: 'bar', borderRadius: { topLeft: 4, topRight: 4, bottomLeft: 4, bottomRight: 4 }, borderSkipped: false, barPercentage: 0.86, categoryPercentage: F.kroky.length > 20 ? 0.8 : 0.62, maxBarThickness: 22 };
    return [
      Object.assign({ label: 'Tržby', data: bez(s.radaPrijmu), backgroundColor: B.prijmy, hoverBackgroundColor: B.prijmy, order: 2 }, sloupec),
      Object.assign({ label: 'Náklady', data: bez(s.radaNakladu), backgroundColor: B.naklady, hoverBackgroundColor: B.naklady, order: 3 }, sloupec),
    ];
  }

  function renderGrafFinanci(s) {
    const canvas = document.getElementById('grafFinanci');
    if (!canvas) return;
    const F = s.F;
    const tl = $('[data-rezim="kroky"]');
    if (tl) tl.textContent = nazvyKroku[F.krok];
    for (const b of $$('[data-rezim]')) b.setAttribute('aria-pressed', String(b.dataset.rezim === rezimGrafu));

    const legenda = $('[data-legenda]');
    if (legenda) {
      legenda.replaceChildren();
      for (const [nazev, barva, cara, hodnota] of [
        ['Tržby', B.prijmy, rezimGrafu === 'kumulativne', s.trzby], ['Náklady', B.naklady, rezimGrafu === 'kumulativne', s.nakl], ['Zisk', B.zisk, true, s.trzby - s.nakl],
      ]) {
        if (nazev === 'Zisk' && rezimGrafu !== 'kumulativne') {
          const span = el('span', null, 'Zisk ');
          span.appendChild(el('b', null, kcKratce(hodnota)));
          legenda.appendChild(span);
          continue;
        }
        const span = el('span');
        const i = el('i', cara ? 'cara' : '');
        i.style.setProperty('--barva', barva);
        span.append(i, document.createTextNode(`${nazev} `), el('b', null, kcKratce(hodnota)));
        legenda.appendChild(span);
      }
    }
    renderTabulkuFinanci(s);
    if (!maChart) return;

    const popisky = F.kroky.map(k => k.popis);
    const datasety = datasetyFinanci(s);
    if (grafy.finance && grafy.finance._rezim === rezimGrafu) {
      grafy.finance.data.labels = popisky;
      grafy.finance.data.datasets.forEach((d, i) => { d.data = datasety[i].data; Object.assign(d, datasety[i]); });
      grafy.finance.options.scales.y = osaY(kcKratce);
      grafy.finance.options.scales.x = osaX();
      grafy.finance.update();
      return;
    }
    if (grafy.finance) grafy.finance.destroy();
    grafy.finance = new Chart(canvas, {
      type: 'bar',
      data: { labels: popisky, datasets: datasety },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: klid ? false : { duration: 650, easing: 'easeOutQuart' },
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 4 } },
        scales: { x: osaX(), y: osaY(kcKratce) },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: vnejsiTip((i) => {
              const sNyni = spocitej();
              const kum = rezimGrafu === 'kumulativne';
              const hodnota = (rada) => (sNyni.budouci[i] ? '–' : kc(kum ? kumulativne(rada, sNyni.budouci)[i] : rada[i]));
              return {
                nadpis: popisKroku(data.finance.kroky[i]) + (kum ? ' · od začátku období' : ''),
                radky: [
                  { barva: B.prijmy, nazev: 'Tržby', hodnota: hodnota(sNyni.radaPrijmu) },
                  { barva: B.naklady, nazev: 'Náklady', hodnota: hodnota(sNyni.radaNakladu) },
                  { barva: B.zisk, nazev: 'Zisk', hodnota: hodnota(sNyni.radaZisku) },
                ],
              };
            }),
          },
        },
      },
      plugins: [krizPlugin],
    });
    grafy.finance._rezim = rezimGrafu;
    canvas.addEventListener('pointerleave', skryjTip);
  }

  function renderTabulkuFinanci(s) {
    const t = $('[data-tabulka-financi]');
    if (!t) return;
    t.replaceChildren();
    t.appendChild(el('caption', null, `Tržby a náklady, ${data.finance.obdobi.rozsah}`));
    const hlava = el('tr');
    for (const n of ['Krok', 'Tržby', 'Náklady', 'Zisk']) hlava.appendChild(el('th', null, n));
    t.appendChild(hlava);
    data.finance.kroky.forEach((k, i) => {
      if (k.budouci) return;
      const r = el('tr');
      r.append(el('td', null, popisKroku(k)), el('td', null, kc(s.radaPrijmu[i])), el('td', null, kc(s.radaNakladu[i])), el('td', null, kc(s.radaZisku[i])));
      t.appendChild(r);
    });
  }

  for (const b of $$('[data-rezim]')) {
    b.addEventListener('click', () => {
      rezimGrafu = b.dataset.rezim;
      uloz('seil-domov-rezim-grafu', rezimGrafu);
      renderGrafFinanci(spocitej());
    });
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
    const info = $('[data-finance-info]');
    if (info) info.textContent = `${data.finance.obdobi.rozsah} · srovnání s ${data.finance.predchozi.rozsah}`;
    const nazev = $('[data-obdobi-nazev]');
    if (nazev) nazev.textContent = data.finance.obdobi.nazev;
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
    const o = data.finance.obdobi;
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
    const o = data.finance.obdobi;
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

  let rizeni = null;
  async function nactiFinance(parametry) {
    zavriPanely();
    if (rizeni) rizeni.abort();
    rizeni = new AbortController();
    const q = new URLSearchParams(parametry);
    koren.classList.add('nacita');
    try {
      const odpoved = await fetch(`/api/prehled/finance?${q}`, { signal: rizeni.signal, headers: { accept: 'application/json' } });
      if (!odpoved.ok) throw new Error(`HTTP ${odpoved.status}`);
      data.finance = await odpoved.json();
      renderFinance();
      zapisAdresu();
    } catch (e) {
      if (e.name === 'AbortError') return;
      const info = $('[data-finance-info]');
      if (info) info.textContent = 'Období se nepodařilo načíst, zkuste to znovu.';
    } finally {
      koren.classList.remove('nacita');
    }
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
    const r = await fetch(`/api/prehled/monitoring?okno=${okno}`, { headers: { accept: 'application/json' } });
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
  //  START, TÉMA, VELIKOST
  // ════════════════════════════════════════════════════════════
  renderFinance();
  renderMonitoring();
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
    renderMonitoring();
    if (strana === 'monitoring') kresliMonitoringDetail();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
