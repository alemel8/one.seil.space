// Živnost pletařek podle ARES na kartě poptávky (views/pages/accounting/poptavka.ejs).
//
// Karta na ARES nečeká. U pletařky s IČO má prázdné místo [data-zivnost]
// (= id oslovení) a na sobě adresu, kde se živnost zjistí: data-zivnost-adresa,
// GET …/pletarky/zivnost v src/routes/poptavky.js. Odpověď je { id oslovení:
// { stav, text, dph } }. Nic se neukládá a výběr na ni nečeká.
(function () {
  const karta = document.querySelector('[data-zivnost-adresa]');
  const mista = karta ? [...karta.querySelectorAll('[data-zivnost]')] : [];
  if (!mista.length) return;

  function napis(misto, text, varovani = false) {
    misto.textContent = text;
    misto.classList.toggle('pop-pletarky-chyba', varovani);
    misto.hidden = !text;
  }

  async function dopln() {
    for (const misto of mista) napis(misto, 'Ověřuji živnost podle ARES…');
    let zivnosti = null;
    try {
      const res = await fetch(karta.dataset.zivnostAdresa, { headers: { Accept: 'application/json' } });
      if (res.ok) zivnosti = await res.json();
    } catch { /* síť nebo vypršelé přihlášení (HTML místo JSON) */ }
    for (const misto of mista) {
      if (!zivnosti) { napis(misto, 'Živnost se teď nepodařilo ověřit.'); continue; }
      const z = zivnosti[misto.dataset.zivnost];
      // Bez záznamu: pletařka mezitím vzala nabídku zpět nebo má závazné potvrzení.
      napis(misto, z ? [z.text, z.dph].filter(Boolean).join(' ') : '', Boolean(z) && (['prerusena', 'zanikla', 'neni'].includes(z.stav) || Boolean(z.dph)));
    }
  }
  dopln();
})();
