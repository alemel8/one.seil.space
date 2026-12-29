// Fotky a dny, které obsluha zapisuje k zakázce pletařky (views/includes/pletarky-zakazka.ejs
// a pletarky-den.ejs, karta Pletařky na poptávce).
//
// Chybu řekne hned u pole. U fotek hotového kusu hlídá počet (data-nejvic = kolik se jich
// vejde), typ, velikost a rozměr a jménem řekne, která neprošla a proč: server by až po
// nahrání všech řekl jen, že některá. U dnů hlídá, že zákazník kus nepřevzal dřív, než ho
// pletařka předala, a když obsluha vyplní oba dny a potvrdí jeden, pošle je oba (.pop-dny).
// Dokud je co opravit, formulář neodejde.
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

  function hlidejDny(obal) {
    const [predano, prevzato] = obal.querySelectorAll('input[type="date"]');
    if (!prevzato) return;
    const puvodne = new Map([predano, prevzato].map((pole) => [pole, pole.value]));
    const zmeneny = (pole) => Boolean(pole.value) && pole.value !== puvodne.get(pole);
    const skryte = (form, name, value) => {
      form.querySelector(`input[name="${name}"]`)?.remove();
      if (value !== null) form.append(Object.assign(document.createElement('input'), { type: 'hidden', name, value }));
    };
    const otazky = new Map([predano, prevzato].map((pole) => [pole, pole.form.dataset.potvrdit]));
    const srovnej = () => {
      const obracene = predano.value && prevzato.value && prevzato.value < predano.value;
      for (const [pole, druhy] of [[predano, prevzato], [prevzato, predano]]) {
        pole.setCustomValidity(obracene && (zmeneny(pole) || zmeneny(druhy)) ? 'Zákazník nemohl kus převzít dřív, než ho pletařka předala. Zkontrolujte oba dny.' : '');
        const oba = zmeneny(druhy);
        skryte(pole.form, 'druhy_dne', oba ? druhy.value : null);
        skryte(pole.form, 'druhy_videno', oba ? puvodne.get(druhy) : null);
        const otazka = otazky.get(pole);
        pole.form.dataset.potvrdit = oba ? `Zapsat oba dny?${otazka.slice(otazka.indexOf('?') + 1)}` : otazka;
        pole.form.querySelector('button[type="submit"]').textContent = oba ? 'Zapsat oba dny' : 'Zapsat den';
      }
    };
    obal.addEventListener('input', srovnej);
    // Druhý formulář už odchází s tímhle: ať se prohlížeč neptá, jestli rozepsaný zahodit.
    obal.addEventListener('submit', (e) => {
      const druhy = [predano, prevzato].find((pole) => pole.form !== e.target);
      if ([predano, prevzato].some((pole) => pole.form === e.target) && !e.defaultPrevented) druhy.value = puvodne.get(druhy);
    });
  }

  document.querySelectorAll('input[type="file"][data-nejvic]').forEach(hlidejFotky);
  document.querySelectorAll('.pop-dny').forEach(hlidejDny);
})();
