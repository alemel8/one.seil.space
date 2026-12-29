// Fotky a dny, které obsluha zapisuje k zakázce pletařky (views/includes/pletarky-zakazka.ejs
// a pletarky-den.ejs, karta Pletařky na poptávce).
//
// Chybu řekne hned u pole. U fotek hotového kusu hlídá počet (data-nejvic = kolik se jich
// vejde), typ, velikost a rozměr a jménem řekne, která neprošla a proč: server by až po
// nahrání všech řekl jen, že některá. U dnů hlídá, že zákazník kus nepřevzal dřív, než ho
// pletařka předala (data-ne-pred, data-ne-po). Dokud je co opravit, formulář neodejde.
// Totéž kontroluje i server (src/pletarky-kus.js).
(function () {
  const TYPY = ['image/jpeg', 'image/png', 'image/webp'];
  const MAX_MB = 20;             // src/server.js
  const MAX_MEGAPIXELU = 50;     // src/pletarky-fotky.js

  /** Kolik má obrázek milionů pixelů; 0 = prohlížeč ho neotevře. */
  const megapixelu = (soubor) => new Promise((hotovo) => {
    const adresa = URL.createObjectURL(soubor);
    const obrazek = new Image();
    const konec = (kolik) => { URL.revokeObjectURL(adresa); hotovo(kolik); };
    obrazek.onload = () => konec(obrazek.naturalWidth * obrazek.naturalHeight / 1e6);
    obrazek.onerror = () => konec(0);
    obrazek.src = adresa;
  });

  /** Proč fotku nejde nahrát, '' = jde. */
  async function procNejde(soubor) {
    if (!TYPY.includes(soubor.type)) return 'není to JPG, PNG ani WebP. Uložte ji jako JPG.';
    if (soubor.size > MAX_MB * 1024 * 1024) return `je moc velká, nejvýš může mít ${MAX_MB} MB.`;
    const kolik = await megapixelu(soubor);
    if (!kolik) return 'nejde otevřít, nejspíš je poškozená.';
    return kolik > MAX_MEGAPIXELU ? `má ${Math.ceil(kolik)} megapixelů, nejvýš jich může mít ${MAX_MEGAPIXELU}. Zmenšete ji.` : '';
  }

  function hlidejFotky(pole) {
    const hlaska = document.getElementById(pole.getAttribute('aria-describedby'));
    const nejvic = Number(pole.dataset.nejvic);
    let vyber = 0;
    pole.addEventListener('change', async () => {
      const tenhle = ++vyber;
      const soubory = [...pole.files];
      const chyby = [];
      if (soubory.length > nejvic) chyby.push(`Vybrali jste jich ${soubory.length}, vejde se jich sem ${nejvic}. Vyberte jich méně.`);
      else {
        pole.setCustomValidity('Fotky se ještě kontrolují, zkuste to za chvíli.');
        for (const soubor of soubory) {
          const proc = await procNejde(soubor);
          if (proc) chyby.push(`${soubor.name}: ${proc}`);
        }
        if (tenhle !== vyber) return;   // mezitím jsou vybrané jiné
      }
      const text = chyby.join('\n');
      pole.setCustomValidity(text);
      hlaska.textContent = text;
      hlaska.hidden = !text;
    });
  }

  function hlidejPoradi(pole) {
    const { nePred, nePo } = pole.dataset;
    pole.addEventListener('input', () => {
      const spatne = pole.value && ((nePred && pole.value < nePred) || (nePo && pole.value > nePo));
      pole.setCustomValidity(spatne ? 'Zákazník nemohl kus převzít dřív, než ho pletařka předala. Zkontrolujte oba dny.' : '');
    });
  }

  document.querySelectorAll('input[type="file"][data-nejvic]').forEach(hlidejFotky);
  document.querySelectorAll('input[data-ne-pred], input[data-ne-po]').forEach(hlidejPoradi);
})();
