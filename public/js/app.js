/* ============================================================
   ONE.SEIL.SPACE – Main app JS
   ============================================================ */

document.addEventListener('DOMContentLoaded', () => {

  // ── Theme toggle ─────────────────────────────────────────
  const html = document.documentElement;
  const savedTheme = localStorage.getItem('seil-theme') || 'light';
  applyTheme(savedTheme);

  document.querySelectorAll('[data-set-theme]').forEach(btn => {
    btn.addEventListener('click', () => {
      const theme = btn.getAttribute('data-set-theme');
      applyTheme(theme);
      localStorage.setItem('seil-theme', theme);
    });
  });

  // Aktivní tlačítko přepínače stylují selektory podle data-theme
  // (layout.css), takže stačí nastavit atribut.
  function applyTheme(theme) {
    html.setAttribute('data-theme', theme);
  }

  // ── Sidebar – sbalený pruh na desktopu ────────────────────
  // Stav drží <html data-sidebar="collapsed"> (nastavuje ho inline skript
  // v base.ejs ještě před vykreslením) a localStorage 'seil-sidebar'.
  // Hranice 768 px je stejná jako mobilní blok v layout.css.
  const mqMobil = window.matchMedia('(max-width: 768px)');
  const jeSbaleno = () => html.getAttribute('data-sidebar') === 'collapsed';

  // ── Sidebar nav – accordion ───────────────────────────────
  // Název sekce i skupiny třetí úrovně je obyčejný odkaz na první
  // podstránku (jako v GrapeNetu), rozbaluje a sbaluje jen šipka vedle něj.
  // Ve sbaleném pruhu je šipka skrytá a sekce je jen ikona s odkazem.
  // Šipka sekce zavírá jen ostatní sekce, šipka skupiny jen ostatní skupiny
  // téže sekce. Skupin v zavírané sekci se nedotkne: otevřenou schová CSS
  // spolu se sekcí a po znovuotevření sekce je cesta k aktivní stránce
  // zase vidět. Selektory jdou přes :scope >, aby šipka skupiny nepřepnula
  // sekci, ve které leží, a šipka sekce její skupiny.
  const sipkaPolozky = item => item.querySelector(':scope > .nav-skupina > [data-toggle="sub"]');
  const otevriPolozku = (item, otevrit) => {
    item.classList.toggle('open', otevrit);
    sipkaPolozky(item)?.setAttribute('aria-expanded', String(otevrit));
  };
  document.querySelectorAll('.sidebar-nav [data-toggle="sub"]').forEach(sipka => {
    sipka.addEventListener('click', () => {
      const item = sipka.closest('.nav-item');
      const otevrit = !item.classList.contains('open');
      const sekce = item.parentElement.closest('.nav-item');
      const sourozenci = sekce
        ? sekce.querySelectorAll(':scope > .nav-obal > .nav-sub > .nav-item')
        : item.closest('.sidebar-nav').querySelectorAll(':scope > .nav-section > .nav-item');
      sourozenci.forEach(el => { if (el !== item && el.classList.contains('open')) otevriPolozku(el, false); });
      otevriPolozku(item, otevrit);
    });
  });

  // Cesta k aktivní stránce je otevřená až nahoru. Šablona ji otevírá taky
  // (src/menu.js), tady se k tomu srovná aria-expanded všech šipek.
  document.querySelectorAll('.sidebar-nav [aria-current="page"]').forEach(odkaz => {
    for (let item = odkaz.closest('.nav-obal')?.closest('.nav-item'); item; item = item.parentElement.closest('.nav-item')) {
      item.classList.add('open');
    }
  });
  document.querySelectorAll('.sidebar-nav .nav-item').forEach(item => {
    sipkaPolozky(item)?.setAttribute('aria-expanded', String(item.classList.contains('open')));
  });

  // ── Záložky detailu – aktivní do zorného pole ─────────────
  // Šest záložek detailu e-shopu je přes 600 px; na telefonu by aktivní
  // zůstala za okrajem a uživatel by nevěděl, kde je.
  document.querySelector('.tabs .tab.active')?.scrollIntoView({ inline: 'center', block: 'nearest' });

  // ── Návrat ze záznamu ─────────────────────────────────────
  // „← Zpět“ (data-zpet) vede tam, odkud člověk na záznam přišel, i se stránkou
  // a filtrem: ze seznamu, hledání nebo jiného záznamu. Adresa se drží v
  // sessionStorage, aby přežila uložení detailu, po kterém referrer míří na detail.
  // Bez původu (odkaz z notifikace) vede na poslední stránku seznamu z patičky
  // (data-seznam), bez sessionStorage na začátek seznamu.
  try {
    const seznam = document.querySelector('[data-seznam]');
    if (seznam) sessionStorage.setItem(`seil-seznam:${location.pathname}`, seznam.dataset.seznam);

    const odkud = document.referrer ? new URL(document.referrer) : null;
    // Návrat přes Zpět není nový původ: ze seznamu → A → B → Zpět na A by A jinak vedlo zpět na B.
    const zNavratu = odkud && sessionStorage.getItem('seil-zpet-z') === odkud.pathname;
    sessionStorage.removeItem('seil-zpet-z');

    const klic = `seil-zpet:${location.pathname}`;
    const odkazy = document.querySelectorAll('a[data-zpet]');
    if (odkazy.length && odkud && !zNavratu && odkud.origin === location.origin
        && odkud.pathname !== location.pathname && odkud.pathname !== '/prihlasit') {
      for (const k of ['saved', 'error', 'sent', 'formError', 'upravit', 'emailSent', 'emailError', 'expedice', 'behu']) odkud.searchParams.delete(k);
      sessionStorage.setItem(klic, odkud.pathname + odkud.search);
    }
    odkazy.forEach(a => {
      const cesta = new URL(a.href).pathname;
      const zSeznamu = sessionStorage.getItem(`seil-seznam:${cesta}`);
      const cil = sessionStorage.getItem(klic) ?? (zSeznamu?.startsWith(cesta) ? zSeznamu : null);
      if (cil) a.href = cil;
      a.addEventListener('click', () => { try { sessionStorage.setItem('seil-zpet-z', location.pathname); } catch {} });
    });
  } catch {}

  // ── Pozice po akci v řádku ────────────────────────────────
  // Změna stavu nebo smazání v řádku vrací na tutéž stránku; ať člověk zůstane
  // u řádku a nemusí ho hledat od začátku seznamu.
  const zapamatujPozici = e => {
    if (!e.target.closest?.('tr')) return;
    try { sessionStorage.setItem('seil-pozice', JSON.stringify({ cesta: location.pathname, y: window.scrollY, cas: Date.now() })); } catch {}
  };
  // Ve fázi zachycení: inline onchange formulář odešle a událost submit nevznikne.
  document.addEventListener('change', e => { if (e.target.matches?.('.stav-vyber')) zapamatujPozici(e); }, true);
  document.addEventListener('submit', zapamatujPozici, true);
  try {
    const pozice = JSON.parse(sessionStorage.getItem('seil-pozice') || 'null');
    sessionStorage.removeItem('seil-pozice');
    if (pozice?.cesta === location.pathname && Date.now() - pozice.cas < 15000) window.scrollTo(0, pozice.y);
  } catch {}

  // ── Řádek tabulky jako odkaz ──────────────────────────────
  // Skutečný odkaz leží v buňce (klávesnice, nový panel), tohle jen zvětšuje
  // plochu kliku. Ovládací prvky v řádku a označování textu klik nepřebírá.
  document.addEventListener('click', e => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const radek = e.target.closest?.('[data-href]');
    if (!radek || e.target.closest('a, button, input, select, textarea, label, summary, [data-bez-prokliku]')) return;
    if (window.getSelection?.().toString()) return;
    window.location.href = radek.dataset.href;
  });

  // ── Hledání v liště ───────────────────────────────────────
  const hledaniPole = document.getElementById('hledaniPole');
  const hledaniForm = hledaniPole?.closest('form');
  hledaniPole?.addEventListener('input', () => hledaniForm.classList.toggle('ma-text', hledaniPole.value.length > 0));
  hledaniForm?.querySelector('.topbar-hledani-zrusit')?.addEventListener('click', () => {
    hledaniPole.value = '';
    hledaniForm.classList.remove('ma-text');
    hledaniPole.focus();
  });
  // ⌘K / Ctrl+K fokusuje pole; na telefonu je skryté, tam vede na stránku.
  document.addEventListener('keydown', e => {
    if (e.isComposing || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    if (String(e.key).toLowerCase() !== 'k') return;
    e.preventDefault();
    if (hledaniPole && hledaniPole.offsetParent !== null) { hledaniPole.focus(); hledaniPole.select(); }
    else window.location.href = '/hledat';
  });

  // ── User dropdown ─────────────────────────────────────────
  const userDropdown = document.getElementById('userDropdown');
  const userDropdownMenu = document.getElementById('userDropdownMenu');

  if (userDropdown && userDropdownMenu) {
    userDropdown.addEventListener('click', e => {
      e.stopPropagation();
      userDropdownMenu.classList.toggle('open');
    });
    document.addEventListener('click', () => {
      userDropdownMenu?.classList.remove('open');
    });
  }

  // ── Modals ────────────────────────────────────────────────
  document.querySelectorAll('[data-modal-open]').forEach(btn => {
    btn.addEventListener('click', () => openModal(btn.getAttribute('data-modal-open')));
  });

  document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });

  document.querySelectorAll('[data-modal-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-modal-close')));
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      const open = document.querySelector('.modal-backdrop.open');
      if (open) closeModal(open.id);
    }
  });

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) { el.classList.add('open'); document.body.style.overflow = 'hidden'; }
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) { el.classList.remove('open'); document.body.style.overflow = ''; }
  }

  // Některé šablony zavírají modal inline onclick (classList.remove('open')),
  // který overflow těla nevrátí – stránka pak po zavření křížkem nejde
  // scrollovat. Inline obsluha proběhne dřív než tenhle posluchač na dokumentu.
  // Hlídá se jen klik uvnitř modalu: tělo zamyká i otevřené menu na mobilu
  // a náhled dokladu, ty se klikem jinam odemknout nesmí.
  // .modal-overlay se přepíná inline stylem display, poznává se podle něj.
  const otevrenyOverlay = () => [...document.querySelectorAll('.modal-overlay')].some(m => m.style.display && m.style.display !== 'none');
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('.modal-backdrop, .modal-overlay') && !document.querySelector('.modal-backdrop.open') && !otevrenyOverlay()) {
      document.body.style.overflow = '';
    }
  });

  // ── Sidebar – přepínač (desktop sbalí pruh, mobil otevře drawer) ──
  const sidebarToggle = document.getElementById('sidebarToggle');
  const sidebar = document.getElementById('sidebar');
  const sidebarOverlay = document.getElementById('sidebarOverlay');

  function openSidebar() {
    sidebar?.classList.add('open');
    sidebarOverlay?.classList.add('visible');
    document.body.style.overflow = 'hidden';
    synchronizujTlacitko();
  }

  function closeSidebar() {
    sidebar?.classList.remove('open');
    sidebarOverlay?.classList.remove('visible');
    document.body.style.overflow = '';
    synchronizujTlacitko();
  }

  // Popisek a stav tlačítka podle toho, co právě ovládá: na mobilu drawer,
  // na desktopu sbalení pruhu. Natvrdo v šabloně by před spuštěním skriptu
  // lhal (menu je na desktopu rozbalené).
  function synchronizujTlacitko() {
    if (!sidebarToggle) return;
    if (mqMobil.matches) {
      const otevreno = sidebar?.classList.contains('open') ?? false;
      sidebarToggle.setAttribute('aria-label', otevreno ? 'Zavřít menu' : 'Otevřít menu');
      sidebarToggle.setAttribute('aria-expanded', String(otevreno));
    } else {
      sidebarToggle.setAttribute('aria-label', jeSbaleno() ? 'Rozbalit menu' : 'Sbalit menu');
      sidebarToggle.setAttribute('aria-expanded', String(!jeSbaleno()));
    }
  }

  // Tooltipy jen ve sbaleném stavu – v rozbaleném menu by překážely.
  // Zároveň dají odkazu přístupný název, když je jeho popisek skrytý.
  function nastavSidebar(sbalit) {
    if (sbalit) html.setAttribute('data-sidebar', 'collapsed');
    else html.removeAttribute('data-sidebar');
    sidebar?.querySelectorAll('.nav-link').forEach(a => {
      const text = a.querySelector('.nav-label')?.textContent.trim();
      if (sbalit && text) a.setAttribute('title', text); else a.removeAttribute('title');
    });
    const user = sidebar?.querySelector('.sidebar-user');
    if (user) {
      const jmeno = user.querySelector('.sidebar-user-name')?.textContent.trim();
      const role  = user.querySelector('.sidebar-user-role')?.textContent.trim();
      if (sbalit && jmeno) user.setAttribute('title', role ? `${jmeno} · ${role}` : jmeno);
      else user.removeAttribute('title');
    }
    synchronizujTlacitko();
  }

  sidebarToggle?.addEventListener('click', () => {
    if (mqMobil.matches) {
      sidebar?.classList.contains('open') ? closeSidebar() : openSidebar();
      return;
    }
    const sbalit = !jeSbaleno();
    nastavSidebar(sbalit);
    try { localStorage.setItem('seil-sidebar', sbalit ? 'collapsed' : 'expanded'); } catch {}
  });
  sidebarOverlay?.addEventListener('click', closeSidebar);
  // Přechod přes hranici: zavřít drawer i overlay (jinak by po zvětšení
  // okna zůstal overlay přes obsah) a srovnat popisek tlačítka.
  mqMobil.addEventListener('change', closeSidebar);
  nastavSidebar(jeSbaleno());

  // Na mobilu drawer zavře klik na kterýkoli odkaz menu, i na samostatnou
  // položku a ve třetí úrovni: po návratu zpět (bfcache) by jinak zůstal
  // otevřený přes stránku. Šipky jsou tlačítka, drawer nechají otevřený.
  sidebar?.querySelector('.sidebar-nav')?.addEventListener('click', e => {
    if (mqMobil.matches && e.target.closest('a')) closeSidebar();
  });

  // Filtr dokladů: rychlé období se použije hned, Vlastní rozsah ukáže pole s daty.
  document.querySelectorAll('[data-filtr-obdobi]').forEach(vyber => {
    const rozsah = vyber.form.querySelector('[data-filtr-rozsah]');
    vyber.addEventListener('change', () => {
      const vlastni = vyber.value === 'vlastni';
      rozsah.hidden = !vlastni;
      if (vlastni) { rozsah.querySelector('input').focus(); return; }
      rozsah.querySelectorAll('input').forEach(pole => { pole.value = ''; });
      vyber.form.requestSubmit();
    });
  });

});
