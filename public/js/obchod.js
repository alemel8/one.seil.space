// Obchod → Katalog: šipky pořadí v editoru řádků (parametry, obsah sady).
// Pořadí řádků určuje index v názvu pole (parametr_3_nazev), proto se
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
