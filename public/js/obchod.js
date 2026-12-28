// Obchod → Katalog: šipky pořadí v editoru řádků (parametry, obsah sady),
// zvětšení fotky a náhled při najetí myší (katalog i sortiment).
//
// Šipky: pořadí řádků určuje index v názvu pole (parametr_3_nazev), proto se
// neprohazují řádky tabulky, ale hodnoty jejich polí. Bez JavaScriptu se
// pořadí mění přepsáním hodnot.
(function () {
  document.addEventListener('click', function (e) {
    const tlacitko = e.target.closest && e.target.closest('[data-radek-nahoru], [data-radek-dolu]');
    if (!tlacitko) return;
    const radek = tlacitko.closest('tr');
    const soused = tlacitko.hasAttribute('data-radek-nahoru') ? radek.previousElementSibling : radek.nextElementSibling;
    if (!soused) return;
    const a = radek.querySelectorAll('input, textarea, select');
    const b = soused.querySelectorAll('input, textarea, select');
    for (let i = 0; i < a.length && i < b.length; i++) {
      const v = a[i].value;
      a[i].value = b[i].value;
      b[i].value = v;
    }
    // Fokus jde s hodnotou, aby šlo šipkou posouvat opakovaně.
    const stejne = soused.querySelector(tlacitko.hasAttribute('data-radek-nahoru') ? '[data-radek-nahoru]' : '[data-radek-dolu]');
    if (stejne) stejne.focus();
  });
})();

// Zvětšení fotky: odkaz s data-zvetsit (miniatura před názvem, fotky na
// záložce) otevře obrázek v dialogu nad stránkou; Esc, klik mimo obrázek
// nebo ✕ ho zavře. Bez JavaScriptu (a s Ctrl/⌘) odkaz otevře obrázek sám.
(function () {
  let dialog = null;
  function zalozDialog() {
    dialog = document.createElement('dialog');
    dialog.className = 'zvetseni';
    dialog.setAttribute('aria-label', 'Zvětšená fotka');
    const zavrit = document.createElement('button');
    zavrit.type = 'button';
    zavrit.className = 'zvetseni-zavrit';
    zavrit.setAttribute('aria-label', 'Zavřít');
    zavrit.textContent = '✕';
    const obrazek = document.createElement('img');
    obrazek.alt = '';
    obrazek.referrerPolicy = 'no-referrer';
    const popisek = document.createElement('p');
    popisek.className = 'zvetseni-popisek';
    dialog.append(zavrit, obrazek, popisek);
    document.body.append(dialog);
    dialog.addEventListener('click', function (e) {
      if (e.target === dialog || e.target.closest('.zvetseni-zavrit')) dialog.close();
    });
    // Esc zavře jen dialog: režim úprav na stránce (upravy.js) ho nemá brát jako Zrušit.
    dialog.addEventListener('keydown', function (e) { if (e.key === 'Escape') e.stopPropagation(); });
    dialog.addEventListener('close', function () { obrazek.removeAttribute('src'); });
  }
  document.addEventListener('click', function (e) {
    const odkaz = e.target.closest && e.target.closest('a[data-zvetsit]');
    if (!odkaz || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (typeof HTMLDialogElement !== 'function') return;
    e.preventDefault();
    if (!dialog) zalozDialog();
    const popisek = odkaz.dataset.popisek || '';
    const obrazek = dialog.querySelector('img');
    obrazek.src = odkaz.href;
    obrazek.alt = popisek;
    dialog.querySelector('.zvetseni-popisek').textContent = popisek;
    dialog.showModal();
  });
})();

// Náhled při najetí myší (seznam katalogu a sortimentu): prvek s data-nahled
// ukáže větší obrázek vedle sebe. Obrázek plave nad stránkou (position:
// fixed), ať ho neořízne posuvný obal tabulky. Jen zařízení s myší.
(function () {
  if (!window.matchMedia || !window.matchMedia('(hover: hover)').matches) return;
  const VELIKOST = 260;
  let nahled = null;
  let zdroj = null;
  function skryj() {
    if (nahled) nahled.remove();
    nahled = null;
    zdroj = null;
  }
  function ukaz(prvek) {
    skryj();
    zdroj = prvek;
    nahled = document.createElement('img');
    nahled.className = 'nahled-plovouci';
    nahled.alt = '';
    nahled.referrerPolicy = 'no-referrer';
    nahled.src = prvek.dataset.nahled;
    const r = prvek.getBoundingClientRect();
    let vlevo = r.right + 12;
    if (vlevo + VELIKOST > window.innerWidth - 8) vlevo = Math.max(8, r.left - 12 - VELIKOST);
    const nahore = Math.min(Math.max(8, r.top + r.height / 2 - VELIKOST / 2), window.innerHeight - VELIKOST - 8);
    nahled.style.left = vlevo + 'px';
    nahled.style.top = nahore + 'px';
    document.body.append(nahled);
  }
  document.addEventListener('mouseover', function (e) {
    const prvek = e.target.closest && e.target.closest('[data-nahled]');
    if (prvek && prvek !== zdroj) ukaz(prvek);
  });
  document.addEventListener('mouseout', function (e) {
    const prvek = e.target.closest && e.target.closest('[data-nahled]');
    if (prvek && !prvek.contains(e.relatedTarget)) skryj();
  });
  window.addEventListener('scroll', skryj, { passive: true, capture: true });
})();

// Cena na trhu (Katalog Dílny a Toneráčku): po najetí myší, zaměření nebo
// klepnutí ukáže ceny po obchodech ze šablony vedle tlačítka. Okénko plave
// nad stránkou, ať ho neořízne posuvný obal tabulky, a dá se do něj najet.
(function () {
  let okno = null;
  let zdroj = null;
  let casovac = 0;
  function skryj() {
    clearTimeout(casovac);
    if (okno) okno.remove();
    if (zdroj) zdroj.setAttribute('aria-expanded', 'false');
    okno = null;
    zdroj = null;
  }
  function ukaz(prvek) {
    clearTimeout(casovac);
    if (prvek === zdroj) return;
    skryj();
    zdroj = prvek;
    okno = document.createElement('div');
    okno.className = 'trh-okno';
    okno.append(prvek.parentElement.querySelector('template').content.cloneNode(true));
    // Hned za tlačítkem, ať se na odkazy dostane i klávesnice.
    prvek.after(okno);
    prvek.setAttribute('aria-expanded', 'true');
    const r = prvek.getBoundingClientRect();
    const nahore = r.bottom + 4 + okno.offsetHeight > window.innerHeight - 8 ? r.top - 4 - okno.offsetHeight : r.bottom + 4;
    okno.style.left = Math.max(8, Math.min(r.right - okno.offsetWidth, window.innerWidth - okno.offsetWidth - 8)) + 'px';
    okno.style.top = Math.max(8, nahore) + 'px';
  }
  const cil = (e) => e.target.closest && e.target.closest('[data-trh-cena], .trh-okno');
  document.addEventListener('mouseover', function (e) {
    const prvek = cil(e);
    if (!prvek) return;
    if (prvek === okno) clearTimeout(casovac);
    else ukaz(prvek);
  });
  document.addEventListener('mouseout', function (e) {
    if (cil(e) && okno) { clearTimeout(casovac); casovac = setTimeout(skryj, 250); }
  });
  for (const udalost of ['focusin', 'click']) {
    document.addEventListener(udalost, function (e) {
      const prvek = cil(e);
      if (!prvek) skryj();
      else if (prvek !== okno) ukaz(prvek);
    });
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') skryj(); });
  window.addEventListener('scroll', skryj, { passive: true, capture: true });
})();
