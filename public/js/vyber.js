// Rozbalovací nabídky s hledáním.
//
// Každý <select> v systému (kromě multiple, size > 1 a data-nativni) dostane
// vlastní ovládání: kliknutím nebo prvním napsaným znakem se otevře panel
// s polem „Hledat…“ a seznamem voleb. Psaní seznam filtruje bez ohledu na
// velikost písmen a diakritiku, víc slov se hledá každé zvlášť („seil sro“).
// Na počítači visí panel pod polem (nebo nad ním, když dole není místo), na
// telefonu (hranice 768 px jako zbytek layoutu) vyjede zespodu nad klávesnici.
// Klávesnice: šipky, PageUp/PageDown, Enter vybere, Esc zavře, Tab odejde.
//
// Nativní select zůstává ve formuláři, jen neviditelný pod ovládáním: nese
// hodnotu, name, required i form=, odesílá se a skripty stránek s ním dál
// pracují přímo. Výběr nastaví jeho hodnotu a vyvolá input a change (inline
// onchange, requestSubmit filtrů, přepočty faktur). Opačným směrem se
// ovládání srovná samo: přiřazení .value / .selectedIndex skriptem, change
// vyvolaný skriptem (puppeteer, doplnění rozepsaného), reset formuláře, změna
// voleb (MutationObserver) i selecty přidané do stránky později.
//
// Ovládání (.vyber) přebírá třídy a inline styl selectu, takže vypadá stejně
// (.form-select, .stav-vyber s barvou stavu) a platí pro něj i pravidla
// režimu úprav. Vykresluje se přes DOM API, ne innerHTML – volby nesou
// uživatelská data.
(function () {
  'use strict';

  const mqMobil = window.matchMedia('(max-width: 768px)');
  const proto = HTMLSelectElement.prototype;
  const popisValue = Object.getOwnPropertyDescriptor(proto, 'value');
  const popisIndex = Object.getOwnPropertyDescriptor(proto, 'selectedIndex');
  // Na telefonu se klávesnice otevře sama jen u delší nabídky; krátkou
  // (stavy, měny) by zakryla a hledat v ní není potřeba. Pole je tam i tak.
  const KLAVESNICE_OD = 10;
  // Atributy selectu, které se zrcadlí na ovládání.
  const ZRCADLENE = ['class', 'style', 'hidden', 'title', 'disabled', 'aria-label'];

  const stavy = new WeakMap();
  let citac = 0;

  // ── Hledání bez diakritiky ─────────────────────────────────
  const normalizuj = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  // Normalizovaný text s mapou zpět na znaky originálu – podle ní se zvýrazní
  // nalezený kus i v textu s háčky a čárkami.
  function sMapou(text) {
    let n = '';
    const mapa = [];
    for (let i = 0; i < text.length; i++) {
      const z = normalizuj(text[i]);
      for (let j = 0; j < z.length; j++) { n += z[j]; mapa.push(i); }
    }
    return { n, mapa };
  }

  // ── Sdílený panel (otevřený je vždy nejvýš jeden) ──────────
  let panel, pozadi, nadpis, hledat, seznam, prazdno;
  let otevreny = null;   // select, jehož panel je otevřený
  let volby = [];        // { el, option, text, n, mapa, skupina, zvyrazneno }
  let skupiny = [];
  let aktivni = -1;

  function vytvorPanel() {
    if (panel) return;
    pozadi = document.createElement('div');
    pozadi.className = 'vyber-pozadi';
    pozadi.hidden = true;
    pozadi.addEventListener('click', () => zavri(false));

    panel = document.createElement('div');
    panel.className = 'vyber-panel';
    panel.hidden = true;
    panel.tabIndex = -1;
    panel.setAttribute('role', 'dialog');

    const hlavicka = document.createElement('div');
    hlavicka.className = 'vyber-hlavicka';
    nadpis = document.createElement('div');
    nadpis.className = 'vyber-nadpis';
    nadpis.id = 'vyberNadpis';
    const zavrit = document.createElement('button');
    zavrit.type = 'button';
    zavrit.className = 'vyber-zavrit';
    zavrit.setAttribute('aria-label', 'Zavřít');
    zavrit.textContent = '×';
    zavrit.addEventListener('click', () => zavri(true));
    hlavicka.append(nadpis, zavrit);

    hledat = document.createElement('input');
    hledat.type = 'text';
    hledat.className = 'vyber-hledat';
    hledat.placeholder = 'Hledat…';
    hledat.autocomplete = 'off';
    hledat.spellcheck = false;
    hledat.setAttribute('autocapitalize', 'off');
    hledat.setAttribute('autocorrect', 'off');
    hledat.setAttribute('enterkeyhint', 'done');
    hledat.setAttribute('role', 'combobox');
    hledat.setAttribute('aria-autocomplete', 'list');
    hledat.setAttribute('aria-expanded', 'true');
    hledat.setAttribute('aria-controls', 'vyberSeznam');

    seznam = document.createElement('div');
    seznam.className = 'vyber-seznam';
    seznam.id = 'vyberSeznam';
    seznam.setAttribute('role', 'listbox');
    seznam.setAttribute('aria-labelledby', 'vyberNadpis');

    prazdno = document.createElement('div');
    prazdno.className = 'vyber-prazdno';
    prazdno.setAttribute('role', 'status');
    prazdno.hidden = true;

    panel.append(hlavicka, hledat, seznam, prazdno);
    document.body.append(pozadi, panel);

    hledat.addEventListener('input', filtruj);
    hledat.addEventListener('keydown', klavesaVHledani);
    // Klik do seznamu nesmí vzít fokus poli hledání (na telefonu by
    // zmizela klávesnice a s ní kus seznamu pod prstem).
    panel.addEventListener('mousedown', (e) => {
      if (e.target !== hledat && !e.target.closest('.vyber-zavrit')) e.preventDefault();
    });
    seznam.addEventListener('mousemove', (e) => {
      const i = indexVolby(e.target);
      if (i >= 0 && i !== aktivni && !volby[i].vypnuta) nastavAktivni(i, false);
    });
    seznam.addEventListener('click', (e) => {
      const i = indexVolby(e.target);
      if (i >= 0 && !volby[i].vypnuta) vyber(i);
    });
    // Panel na telefonu chytá i klávesy z fyzické klávesnice (Esc).
    panel.addEventListener('keydown', (e) => {
      if (e.target === hledat) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); zavri(true); }
    });
  }

  const indexVolby = (cil) => {
    const el = cil.closest?.('.vyber-volba');
    return el ? Number(el.dataset.i) : -1;
  };

  function popisek(select) {
    const label = select.labels?.[0];
    const text = (label?.textContent || select.getAttribute('aria-label')
      || select.closest('.form-group')?.querySelector('.form-label')?.textContent || '').trim();
    return text || 'Vyberte';
  }

  function postavSeznam(select) {
    seznam.replaceChildren();
    volby = [];
    skupiny = [];
    const frag = document.createDocumentFragment();
    let skupina = null, skupinaEl = null;
    Array.from(select.options).forEach((o) => {
      if (o.hidden) return;
      const g = o.parentElement?.tagName === 'OPTGROUP' ? o.parentElement : null;
      if (g !== skupina) {
        skupina = g;
        skupinaEl = null;
        if (g) {
          skupinaEl = document.createElement('div');
          skupinaEl.className = 'vyber-skupina';
          skupinaEl.setAttribute('role', 'presentation');
          skupinaEl.textContent = g.label;
          skupiny.push(skupinaEl);
          frag.append(skupinaEl);
        }
      }
      const i = volby.length;
      const el = document.createElement('div');
      el.className = 'vyber-volba';
      el.id = 'vyberVolba' + i;
      el.dataset.i = String(i);
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', 'false');
      const vypnuta = o.disabled || Boolean(g?.disabled);
      if (vypnuta) el.setAttribute('aria-disabled', 'true');
      if (o.selected) el.classList.add('vybrana');
      const text = o.label;
      el.textContent = text || ' ';
      volby.push({ el, option: o, text, ...sMapou(text), skupina: skupinaEl, vypnuta, zvyrazneno: false });
      frag.append(el);
    });
    seznam.append(frag);
  }

  function zvyrazni(v, rozsahy) {
    if (!rozsahy) {
      if (v.zvyrazneno) { v.el.textContent = v.text || ' '; v.zvyrazneno = false; }
      return;
    }
    rozsahy.sort((a, b) => a[0] - b[0]);
    const spojene = [];
    for (const r of rozsahy) {
      const posledni = spojene[spojene.length - 1];
      if (posledni && r[0] <= posledni[1]) posledni[1] = Math.max(posledni[1], r[1]);
      else spojene.push([r[0], r[1]]);
    }
    const casti = [];
    let od = 0;
    for (const [a, b] of spojene) {
      if (a > od) casti.push(document.createTextNode(v.text.slice(od, a)));
      const m = document.createElement('mark');
      m.textContent = v.text.slice(a, b);
      casti.push(m);
      od = b;
    }
    if (od < v.text.length) casti.push(document.createTextNode(v.text.slice(od)));
    v.el.replaceChildren(...casti);
    v.zvyrazneno = true;
  }

  function filtruj() {
    const slova = normalizuj(hledat.value).split(/\s+/).filter(Boolean);
    const viditelne = new Set();
    let pocet = 0;
    for (const v of volby) {
      const rozsahy = [];
      let shoda = true;
      for (const s of slova) {
        const i = v.n.indexOf(s);
        if (i < 0) { shoda = false; break; }
        rozsahy.push([v.mapa[i], v.mapa[i + s.length - 1] + 1]);
      }
      v.el.hidden = !shoda;
      if (!shoda) continue;
      pocet++;
      if (v.skupina) viditelne.add(v.skupina);
      zvyrazni(v, slova.length ? rozsahy : null);
    }
    skupiny.forEach((el) => { el.hidden = !viditelne.has(el); });
    prazdno.hidden = pocet > 0;
    prazdno.textContent = volby.length ? `Nic nenalezeno pro „${hledat.value.trim()}“` : 'Nabídka je prázdná';
    if (slova.length) {
      nastavAktivni(dalsi(-1, 1), true);
      seznam.scrollTop = 0;
    } else {
      const vybrana = volby.findIndex((v) => v.option.selected);
      nastavAktivni(vybrana >= 0 && !volby[vybrana].vypnuta ? vybrana : dalsi(-1, 1), true, true);
    }
  }

  const pouzitelna = (i) => !volby[i].el.hidden && !volby[i].vypnuta;
  // Další použitelná volba od i ve směru smer; na okraji zůstane na poslední nalezené.
  function dalsi(i, smer, kroku = 1) {
    let vysledek = -1;
    for (let j = i + smer, k = 0; j >= 0 && j < volby.length; j += smer) {
      if (!pouzitelna(j)) continue;
      vysledek = j;
      if (++k >= kroku) break;
    }
    return vysledek;
  }

  function nastavAktivni(i, posunout, naStred) {
    if (aktivni >= 0 && volby[aktivni]) volby[aktivni].el.setAttribute('aria-selected', 'false');
    aktivni = i;
    if (i < 0) { hledat.removeAttribute('aria-activedescendant'); return; }
    const el = volby[i].el;
    el.setAttribute('aria-selected', 'true');
    hledat.setAttribute('aria-activedescendant', el.id);
    if (!posunout) return;
    const nahore = el.offsetTop, dole = nahore + el.offsetHeight;
    if (naStred) seznam.scrollTop = nahore - (seznam.clientHeight - el.offsetHeight) / 2;
    else if (nahore < seznam.scrollTop) seznam.scrollTop = nahore;
    else if (dole > seznam.scrollTop + seznam.clientHeight) seznam.scrollTop = dole - seznam.clientHeight;
  }

  function klavesaVHledani(e) {
    if (e.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (e.altKey) break;
        nastavAktivni(aktivni < 0 ? dalsi(-1, 1) : (dalsi(aktivni, 1) >= 0 ? dalsi(aktivni, 1) : aktivni), true);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (e.altKey) { zavri(true); break; }
        if (aktivni >= 0 && dalsi(aktivni, -1) >= 0) nastavAktivni(dalsi(aktivni, -1), true);
        break;
      case 'PageDown':
        e.preventDefault();
        if (aktivni >= 0 && dalsi(aktivni, 1, 10) >= 0) nastavAktivni(dalsi(aktivni, 1, 10), true);
        break;
      case 'PageUp':
        e.preventDefault();
        if (aktivni >= 0 && dalsi(aktivni, -1, 10) >= 0) nastavAktivni(dalsi(aktivni, -1, 10), true);
        break;
      case 'Enter':
        e.preventDefault();       // Enter nesmí odeslat formulář pod panelem
        if (aktivni >= 0) vyber(aktivni);
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();      // nezavřít modal ani režim úprav
        zavri(true);
        break;
      case 'Tab':
        // Fokus se vrátí na ovládání a Tab z něj pokračuje na další pole.
        zavri(true);
        break;
    }
  }

  // ── Otevření, umístění, zavření ────────────────────────────
  function otevri(select, text) {
    const st = stavy.get(select);
    if (!st || jeVypnuty(select)) return;
    if (otevreny) zavri(false);
    vytvorPanel();
    obnov(select);
    otevreny = select;
    const mobil = mqMobil.matches;
    nadpis.textContent = popisek(select);
    panel.setAttribute('aria-labelledby', 'vyberNadpis');
    hledat.setAttribute('aria-label', 'Hledat: ' + nadpis.textContent);
    postavSeznam(select);
    hledat.value = text || '';
    panel.classList.toggle('vyber-panel-mobil', mobil);
    panel.hidden = false;
    pozadi.hidden = !mobil;
    document.documentElement.classList.toggle('vyber-zamceno', mobil);
    st.obal.setAttribute('aria-expanded', 'true');
    umisti();
    filtruj();
    if (!mobil || text || volby.length > KLAVESNICE_OD) {
      hledat.focus({ preventScroll: true });
      const konec = hledat.value.length;
      hledat.setSelectionRange(konec, konec);
    } else {
      panel.focus({ preventScroll: true });
    }
  }

  function umisti() {
    if (!otevreny) return;
    if (mqMobil.matches) {
      // Spodní okraj viditelné části stránky – nad klávesnicí, když je venku.
      const vv = window.visualViewport;
      const vyska = vv ? vv.height : window.innerHeight;
      const spodek = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      panel.style.left = panel.style.width = panel.style.top = '';
      panel.style.bottom = spodek + 'px';
      panel.style.maxHeight = Math.round(vyska * 0.85) + 'px';
      return;
    }
    const obal = stavy.get(otevreny).obal;
    const r = obal.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    // Pole odjelo z obrazovky (posun stránky) nebo zmizelo – panel nemá k čemu viset.
    if (r.bottom < 0 || r.top > vh || (r.width === 0 && r.height === 0)) { zavri(false); return; }
    const sirka = Math.min(Math.max(r.width, 240), vw - 16);
    panel.style.width = sirka + 'px';
    panel.style.left = Math.max(8, Math.min(r.left, vw - sirka - 8)) + 'px';
    panel.style.maxHeight = 'none';
    panel.style.top = '0px';
    panel.style.bottom = 'auto';
    const prirozena = Math.min(panel.offsetHeight, 360);
    const dole = vh - r.bottom - 12;
    const nahore = r.top - 12;
    const dolu = dole >= prirozena || dole >= nahore;
    panel.style.maxHeight = Math.max(Math.min(360, dolu ? dole : nahore), 120) + 'px';
    if (dolu) { panel.style.top = (r.bottom + 4) + 'px'; }
    else { panel.style.top = 'auto'; panel.style.bottom = (vh - r.top + 4) + 'px'; }
  }

  function zavri(vratitFokus) {
    if (!otevreny) return;
    const st = stavy.get(otevreny);
    otevreny = null;
    aktivni = -1;
    // Fokus pryč z panelu dřív, než zmizí – jinak by spadl na <body>.
    if (vratitFokus && st.obal.isConnected) st.obal.focus({ preventScroll: true });
    else if (panel.contains(document.activeElement)) document.activeElement.blur();
    panel.hidden = true;
    pozadi.hidden = true;
    document.documentElement.classList.remove('vyber-zamceno');
    st.obal.setAttribute('aria-expanded', 'false');
    seznam.replaceChildren();
    volby = [];
  }

  function vyber(i) {
    const select = otevreny;
    const o = volby[i].option;
    zavri(true);
    if (popisIndex.get.call(select) === o.index) return;   // jako nativní select: stejná volba change nevyvolá
    popisIndex.set.call(select, o.index);
    obnov(select);
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ── Ovládání u selectu ─────────────────────────────────────
  const jeVypnuty = (select) => select.matches(':disabled');

  // Srovná ovládání podle selectu: text vybrané volby, nejdelší volbu
  // (šířka jako u nativního selectu), vypnutí a zrcadlené atributy.
  function obnov(select) {
    const st = stavy.get(select);
    if (!st) return;
    const o = select.options[popisIndex.get.call(select)];
    st.text.textContent = o ? o.label : '';
    let nejdelsi = '';
    for (const x of select.options) if (!x.hidden && x.label.length > nejdelsi.length) nejdelsi = x.label;
    st.miska.textContent = nejdelsi;
    const vypnuto = jeVypnuty(select);
    st.obal.tabIndex = vypnuto ? -1 : 0;
    if (vypnuto) st.obal.setAttribute('aria-disabled', 'true');
    else st.obal.removeAttribute('aria-disabled');
    if (vypnuto && otevreny === select) zavri(false);
  }

  function zrcadli(select) {
    const st = stavy.get(select);
    const neplatne = st.obal.classList.contains('vyber-neplatne');
    st.obal.className = 'vyber ' + select.className;
    st.obal.classList.toggle('vyber-neplatne', neplatne);
    st.obal.style.cssText = select.style.cssText;
    st.obal.hidden = select.hidden;
    if (select.title) st.obal.title = select.title; else st.obal.removeAttribute('title');
    if (!st.label) {
      const aria = select.getAttribute('aria-label');
      if (aria) st.obal.setAttribute('aria-label', aria); else st.obal.removeAttribute('aria-label');
    }
  }

  function vylepsi(select) {
    // Select, který skript přesunul jinam, si ovládání vezme s sebou.
    const znamy = stavy.get(select);
    if (znamy) {
      if (select.parentNode && select.parentNode !== znamy.obal) { select.before(znamy.obal); znamy.obal.prepend(select); }
      return;
    }
    if (select.multiple || select.size > 1 || select.hasAttribute('data-nativni')) return;
    if (!select.parentNode || select.closest('template')) return;
    // Naklonované ovládání (cloneNode řádku) nemá posluchače – nahradí ho select.
    if (select.parentElement?.classList.contains('vyber')) select.parentElement.replaceWith(select);

    const obal = document.createElement('span');
    obal.setAttribute('role', 'combobox');
    obal.setAttribute('aria-haspopup', 'listbox');
    obal.setAttribute('aria-expanded', 'false');
    obal.setAttribute('aria-controls', 'vyberSeznam');
    // Klik na ovládání v řádku tabulky nesmí otevřít záznam (app.js, prehledy.js).
    obal.setAttribute('data-bez-prokliku', '');
    const text = document.createElement('span');
    text.className = 'vyber-text';
    const miska = document.createElement('span');
    miska.className = 'vyber-miska';
    miska.setAttribute('aria-hidden', 'true');
    const sipka = document.createElement('span');
    sipka.className = 'vyber-sipka';
    sipka.setAttribute('aria-hidden', 'true');

    // Popisek bez for= (modaly) je aspoň v témž .form-group.
    const label = select.labels?.[0]
      || (select.hasAttribute('aria-label') ? null : select.closest('.form-group')?.querySelector('.form-label'))
      || null;
    if (label) {
      if (!label.id) label.id = 'vyberPopisek' + (++citac);
      obal.setAttribute('aria-labelledby', label.id);
    }

    select.before(obal);
    obal.append(select, text, miska, sipka);
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    const st = { obal, text, miska, label, zValidace: false };
    stavy.set(select, st);
    zrcadli(select);
    obnov(select);

    // Hodnotu nastavenou skriptem (rcCurrency z AI vyčtení, doplnění
    // rozepsaného v upravy.js) ukáže ovládání hned.
    Object.defineProperty(select, 'value', {
      configurable: true,
      get() { return popisValue.get.call(this); },
      set(v) { popisValue.set.call(this, v); obnov(this); },
    });
    Object.defineProperty(select, 'selectedIndex', {
      configurable: true,
      get() { return popisIndex.get.call(this); },
      set(v) { popisIndex.set.call(this, v); obnov(this); },
    });

    select.addEventListener('change', () => { obal.classList.remove('vyber-neplatne'); obnov(select); });
    // Povinný select bez volby: bublina prohlížeče patří k selectu pod
    // ovládáním, proto fokus z validace zůstane na něm (viz focus níž).
    // Po dobu fokusu je select vidět i pro čtečku, ať hlášku validace přečte.
    select.addEventListener('invalid', () => {
      obal.classList.add('vyber-neplatne');
      select.removeAttribute('aria-hidden');
      st.zValidace = true;
      setTimeout(() => {
        st.zValidace = false;
        if (document.activeElement !== select) select.setAttribute('aria-hidden', 'true');   // fokus dostal jiný neplatný prvek
      }, 0);
    });
    select.addEventListener('blur', () => select.setAttribute('aria-hidden', 'true'));
    // label for=, upravy.js (první pole po otevření úprav) i skripty fokusují select.
    select.addEventListener('focus', () => { if (!st.zValidace) obal.focus({ preventScroll: true }); });
    // Select držící fokus po validaci: první klávesa patří ovládání.
    select.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') return;
      obal.focus({ preventScroll: true });
      klavesaNaObalu(e, select);
    });

    obal.addEventListener('click', (e) => {
      e.preventDefault();
      if (otevreny === select) zavri(true);
      else otevri(select, '');
    });
    obal.addEventListener('keydown', (e) => klavesaNaObalu(e, select));
    obal.addEventListener('focus', () => obnov(select));

    new MutationObserver((zaznamy) => {
      let zmenaVoleb = false;
      for (const z of zaznamy) {
        if (z.target === select && z.type === 'attributes') zrcadli(select);
        else zmenaVoleb = true;
      }
      obnov(select);
      if (zmenaVoleb && otevreny === select) { postavSeznam(select); filtruj(); }
    }).observe(select, {
      attributes: true, childList: true, subtree: true, characterData: true,
      attributeFilter: [...ZRCADLENE, 'label', 'selected', 'value'],
    });
  }

  function klavesaNaObalu(e, select) {
    if (e.isComposing || e.metaKey || (e.ctrlKey && !e.altKey)) return;
    const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Enter' || k === ' ' || k === 'F4') {
      e.preventDefault();
      otevri(select, '');
    } else if (k.length === 1 || k === 'Dead') {
      // První znak otevře panel a rovnou se podle něj hledá.
      e.preventDefault();
      otevri(select, k === 'Dead' ? '' : k);
    }
  }

  // ── Globální posluchače ────────────────────────────────────
  // Klik mimo zavře bez změny. Pozadí na telefonu zavírá až klikem (tam), jinak
  // by klepnutí po zmizení pozadí dopadlo na odkaz pod ním.
  document.addEventListener('pointerdown', (e) => {
    if (!otevreny) return;
    const st = stavy.get(otevreny);
    if (panel.contains(e.target) || pozadi.contains(e.target) || st.obal.contains(e.target)) return;
    zavri(false);
  }, true);
  window.addEventListener('scroll', (e) => {
    if (otevreny && !(e.target instanceof Node && panel.contains(e.target))) umisti();
  }, true);
  window.addEventListener('resize', umisti);
  window.visualViewport?.addEventListener('resize', umisti);
  window.visualViewport?.addEventListener('scroll', umisti);
  mqMobil.addEventListener('change', () => zavri(false));

  // Reset formuláře vrací hodnoty až po události reset.
  document.addEventListener('reset', (e) => {
    const form = e.target;
    setTimeout(() => {
      Array.from(form.elements || []).forEach((el) => { if (el.tagName === 'SELECT') obnov(el); });
    }, 0);
  }, true);
  // Prohlížeč může po návratu na stránku obnovit hodnoty formulářů bez událostí.
  window.addEventListener('pageshow', () => {
    zavri(false);
    document.querySelectorAll('.vyber > select').forEach(obnov);
  });

  document.querySelectorAll('select').forEach(vylepsi);
  // Selecty, které skript přidá později (řádky položek faktury, načtený obsah).
  new MutationObserver((zaznamy) => {
    for (const z of zaznamy) {
      for (const n of z.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'SELECT') vylepsi(n);
        else if (n.querySelector) n.querySelectorAll('select').forEach(vylepsi);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
})();
