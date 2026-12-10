// Obchod → Sklad: návrhy karet do pole Karta (příjem, oprava).
//
// Karet jsou tisíce, proto formulář nenese jejich seznam. Pole
// [data-karta-hledat] je obyčejný text (kód karty nebo kód dodavatele,
// server ho najde i bez JavaScriptu) a k němu sdílený <datalist>, který
// se plní podle psaní z /obchod/sklad/karty/hledat. Hodnota návrhu je kód
// karty, popisek název a kód dodavatele.
(function () {
  'use strict';

  const ADRESA = '/obchod/sklad/karty/hledat?q=';
  const PRODLEVA_MS = 200;
  const NEJMENE_ZNAKU = 2;

  let casovac = null;
  let posledni = '';
  let rizeni = null;

  function naplnNavrhy(seznam, karty) {
    while (seznam.firstChild) seznam.removeChild(seznam.firstChild);
    karty.forEach(function (k) {
      const o = document.createElement('option');
      o.value = k.kod;
      o.label = k.kodDodavatele && k.kodDodavatele !== k.kod ? k.nazev + ' · ' + k.kodDodavatele : k.nazev;
      seznam.appendChild(o);
    });
  }

  function hledej(pole) {
    const seznam = pole.list;
    const q = pole.value.trim();
    if (!seznam || q.length < NEJMENE_ZNAKU || q === posledni) return;
    posledni = q;
    if (rizeni) rizeni.abort();
    rizeni = new AbortController();
    fetch(ADRESA + encodeURIComponent(q), { credentials: 'same-origin', signal: rizeni.signal, headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : { karty: [] }; })
      .then(function (data) { naplnNavrhy(seznam, data.karty || []); })
      .catch(function () { /* přerušeno dalším psaním nebo bez spojení: pole funguje i bez návrhů */ });
  }

  document.addEventListener('input', function (e) {
    const pole = e.target;
    if (!(pole instanceof HTMLInputElement) || !pole.hasAttribute('data-karta-hledat')) return;
    clearTimeout(casovac);
    casovac = setTimeout(function () { hledej(pole); }, PRODLEVA_MS);
  });

  // Jiný řádek začíná s prázdnými návrhy, ať nenabízí karty z předchozího.
  document.addEventListener('focusin', function (e) {
    const pole = e.target;
    if (!(pole instanceof HTMLInputElement) || !pole.hasAttribute('data-karta-hledat')) return;
    posledni = '';
  });
})();
