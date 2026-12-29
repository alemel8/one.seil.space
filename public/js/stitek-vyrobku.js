// Štítek na výrobek k vytištění (views/pages/accounting/stitek-vyrobku.ejs): pole pro
// příze, výpočet složení, náhled ve skutečné velikosti a tisk na A4. Nic se neukládá ani
// neposílá. Značku a výrobce nese data-udaje, číslo zakázky je předvyplněné.
(function () {
  const stranka = document.getElementById('stitekVyrobku');
  if (!stranka) return;
  const { znacka, vyrobce } = JSON.parse(stranka.dataset.udaje);

  // Názvy vláken podle přílohy I nařízení (EU) č. 1007/2011. První je na štítek, druhý napovídá v seznamu.
  const VLAKNA = [
    ['vlna', 'vlna (i merino)'], ['alpaka', 'alpaka'], ['mohér', 'mohér'], ['kašmír', 'kašmír'], ['angora', 'angora'],
    ['jak', 'jak'], ['velbloud', 'velbloud'], ['hedvábí', 'hedvábí'], ['bavlna', 'bavlna'], ['len', 'len'], ['konopí', 'konopí'],
    ['viskóza', 'viskóza (i z bambusu)'], ['modal', 'modal'], ['lyocel', 'lyocel (Tencel)'], ['polyamid', 'polyamid (nylon)'],
    ['akryl', 'akryl'], ['polyester', 'polyester'], ['elastan', 'elastan'], ['metalizované vlákno', 'metalizované vlákno (lurex)'],
  ];
  const PECE = [
    'Perte ručně ve vlažné vodě.', 'Perte v pračce na program vlna, nejvýš 30 °C.', 'Perte v pračce nejvýš na 40 °C.',
    'Nebělte.', 'Nesušte v sušičce.', 'Sušte naplocho.', 'Žehlete na nízkou teplotu.', 'Nežehlete.', 'Nečistěte chemicky.',
  ];
  // Největší písmo, se kterým se text na štítek vejde. Pod 7 bodů by se špatně četl.
  const PISMA = ['9pt', '8.5pt', '8pt', '7.5pt', '7pt'];
  const NA_STRANCE = 16;

  const $ = (id) => document.getElementById(id);
  function prvek(tag, vlastnosti = {}, ...deti) {
    const p = Object.assign(document.createElement(tag), vlastnosti);
    p.append(...deti);
    return p;
  }

  // ── Formulář ─────────────────────────────────────────────────
  const prize = [[{ vlakno: '', procent: '' }], [{ vlakno: '', procent: '' }]];
  const vahy = ['', ''];
  const casti = ['Vrch', 'Podšívka'];
  const rezim = () => stranka.querySelector('input[name="rezim"]:checked').value;
  const pouzite = () => (rezim() === 'jedna' ? [0] : [0, 1]);

  function radekVlakna(i, j, popis) {
    const r = prize[i][j];
    const vyber = prvek('select', { id: `vlakno-${i}-${j}`, className: 'form-select', ariaLabel: `Název, ${popis}` },
      prvek('option', { value: '', textContent: 'Vyberte vlákno' }),
      ...VLAKNA.map(([v, napis]) => prvek('option', { value: v, textContent: napis, selected: v === r.vlakno })));
    vyber.addEventListener('change', () => { r.vlakno = vyber.value; obnov(); });
    const cislo = prvek('input', {
      type: 'number', id: `procent-${i}-${j}`, className: 'form-control', min: '1', max: '100', inputMode: 'numeric', value: r.procent, ariaLabel: `Procent, ${popis}`,
    });
    cislo.addEventListener('input', () => { r.procent = cislo.value; obnov(); });
    const pryc = prvek('button', {
      type: 'button', className: 'btn btn-ghost btn-ikona', textContent: '✕', title: 'Odebrat', ariaLabel: `Odebrat, ${popis}`, hidden: prize[i].length === 1,
    });
    pryc.addEventListener('click', () => {
      prize[i].splice(j, 1);
      vykresliPrizi(i);
      obnov();
      $(`vlakno-${i}-0`).focus();
    });
    return prvek('div', { className: 'stitek-vlakno' }, vyber, prvek('div', { className: 'stitek-procenta' }, cislo, prvek('span', { textContent: '%', ariaHidden: 'true' })), pryc);
  }

  function vykresliPrizi(i) {
    const jak = rezim();
    const nadpis = jak === 'casti' ? ['První část', 'Druhá část'][i] : ['První příze', 'Druhá příze'][i];
    const kam = $(`stitekPrize${i + 1}`);
    kam.className = 'stitek-cast';
    kam.replaceChildren();
    // Příze pletené dohromady se průměrují podle váhy, u oddělených částí je na štítku složení každé zvlášť.
    if (jak !== 'jedna') {
      const [id, popisek, kde, vlastnosti] = jak === 'casti'
        ? [`cast-${i}`, 'Jak se jí říká', casti, { type: 'text', maxLength: 24 }]
        : [`vaha-${i}`, 'Kolik gramů jí je v kusu', vahy, { type: 'number', min: '1', inputMode: 'numeric' }];
      const pole = prvek('input', { ...vlastnosti, id, className: 'form-control', value: kde[i] });
      pole.addEventListener('input', () => { kde[i] = pole.value; obnov(); });
      kam.append(prvek('h3', { textContent: nadpis }),
        prvek('div', { className: 'form-group' }, prvek('label', { className: 'form-label', htmlFor: id, textContent: popisek }), pole));
    }
    prize[i].forEach((r, j) => kam.append(radekVlakna(i, j, `${jak === 'jedna' ? '' : `${nadpis.toLowerCase()}, `}${j + 1}. vlákno`)));
    const dalsi = prvek('button', { type: 'button', className: 'btn btn-outline btn-sm', textContent: 'Přidat další vlákno' });
    dalsi.addEventListener('click', () => {
      prize[i].push({ vlakno: '', procent: '' });
      vykresliPrizi(i);
      obnov();
      $(`vlakno-${i}-${prize[i].length - 1}`).focus();
    });
    kam.append(dalsi, prvek('div', { id: `soucet-${i}` }));
  }

  PECE.forEach((text, i) => {
    const pole = prvek('input', { type: 'checkbox', id: `pece-${i}` });
    pole.addEventListener('change', () => obnov());
    $('stitekPece').append(prvek('label', { className: 'stitek-volba' }, pole, ` ${text}`));
  });

  // ── Výpočet ──────────────────────────────────────────────────
  const cele = (hodnota) => (/^\d{1,5}$/.test(String(hodnota).trim()) ? Number(hodnota) : 0);
  const soucet = (radky) => radky.reduce((s, r) => s + cele(r.procent), 0);

  /** Podíly vláken v celých procentech, od největšího. Součet je vždy 100. Bez váhy váží každá příze stejně. */
  function podily(ktere, vaha = () => 1) {
    const podil = new Map();
    const celkem = ktere.reduce((s, i) => s + vaha(i), 0);
    for (const i of ktere) {
      for (const r of prize[i]) podil.set(r.vlakno, (podil.get(r.vlakno) || 0) + (cele(r.procent) * vaha(i)) / celkem);
    }
    const radky = [...podil].map(([vlakno, presne]) => ({ vlakno, presne, procent: Math.max(1, Math.floor(presne + 1e-9)) }));
    let zbyva = 100 - radky.reduce((s, r) => s + r.procent, 0);
    // Zbytek po zaokrouhlení dolů dostanou vlákna s největší desetinnou částí. Když přebývá, ubere se největšímu.
    const desetiny = (r) => r.presne - Math.floor(r.presne);
    const poradi = [...radky].sort((a, b) => desetiny(b) - desetiny(a));
    for (let k = 0; zbyva > 0; k += 1, zbyva -= 1) poradi[k % poradi.length].procent += 1;
    for (; zbyva < 0; zbyva += 1) [...radky].sort((a, b) => b.procent - a.procent)[0].procent -= 1;
    return radky.sort((a, b) => b.procent - a.procent || b.presne - a.presne)
      .map((r) => `${r.procent}\u00a0%\u00a0${r.vlakno.replace(' ', '\u00a0')}`).join(', ');
  }

  /** Řádky složení na štítek: jeden za celý kus, nebo jeden za každou část. */
  const slozeni = () => (rezim() === 'casti'
    ? [0, 1].map((i) => `${casti[i].trim()}: ${podily([i])}`)
    : [podily(pouzite(), rezim() === 'dohromady' ? (i) => cele(vahy[i]) : undefined)]);

  /** Co ještě chybí: [id pole, věta]. */
  function chyby() {
    const seznam = [];
    const jak = rezim();
    for (const i of pouzite()) {
      const jmeno = { jedna: ['příze'], dohromady: ['první příze', 'druhé příze'], casti: ['první části', 'druhé části'] }[jak][i];
      if (jak === 'dohromady' && cele(vahy[i]) < 1) seznam.push([`vaha-${i}`, `Doplňte, kolik gramů ${jmeno} v kusu je.`]);
      if (jak === 'casti' && !casti[i].trim()) seznam.push([`cast-${i}`, `Doplňte název ${jmeno}.`]);
      const bez = prize[i].findIndex((r) => !r.vlakno);
      if (bez >= 0) seznam.push([`vlakno-${i}-${bez}`, `Vyberte vlákno u ${jmeno}.`]);
      const nula = prize[i].findIndex((r) => cele(r.procent) < 1);
      const s = soucet(prize[i]);
      if (nula >= 0 && s === 100) seznam.push([`procent-${i}-${nula}`, `Doplňte procenta u ${jmeno}.`]);
      if (s !== 100) seznam.push([`procent-${i}-0`, `Procenta u ${jmeno} dávají ${s}, musí jich být 100.`]);
    }
    if (!$('stitekZakazka').value.trim()) seznam.push(['stitekZakazka', 'Doplňte číslo zakázky.']);
    if (!PECE.some((_, i) => $(`pece-${i}`).checked)) seznam.push(['pece-0', 'Zaškrtněte, jak se má kus prát. Najdete to na obalu příze.']);
    return seznam;
  }

  // ── Štítek ───────────────────────────────────────────────────
  function stitek(hotoveSlozeni) {
    const odstavec = (popisek, ...text) => prvek('p', {}, prvek('strong', { textContent: `${popisek}: ` }), ...text);
    const radky = (texty) => texty.flatMap((t, i) => (i ? [prvek('br'), t] : [t]));
    const slozeniKusu = hotoveSlozeni ? slozeni() : ['…'];
    const pece = PECE.filter((_, i) => $(`pece-${i}`).checked).join(' ');
    return prvek('div', { className: 'stitek' }, ...[
      prvek('div', { className: 'stitek-svest' }),
      prvek('p', { className: 'stitek-znacka', textContent: znacka }),
      odstavec('Složení', ...radky(slozeniKusu.length > 1 ? ['', ...slozeniKusu] : slozeniKusu)),
      $('stitekZvirata').checked && prvek('p', { textContent: 'Obsahuje netextilní části živočišného původu.' }),
      pece && odstavec('Péče', pece),
      odstavec('Zakázka', $('stitekZakazka').value.trim() || '…'),
      odstavec('Výrobce', ...radky(vyrobce)),
    ].filter(Boolean));
  }
  const preteka = (p) => p.scrollHeight > p.clientHeight + 1;

  function obnov() {
    const spatne = chyby();
    for (const i of pouzite()) {
      const s = soucet(prize[i]);
      const kam = $(`soucet-${i}`);
      kam.textContent = s === 100 ? 'Součet 100 %, v pořádku.' : `Součet ${s} %, má být 100 %.`;
      kam.className = s > 100 ? 'pole-varovani' : 'sekundarni';
    }
    const novy = stitek(!spatne.some(([id]) => id !== 'stitekZakazka' && id !== 'pece-0'));
    novy.id = 'stitekUkazka';
    $('stitekUkazka').replaceWith(novy);
    for (const pismo of PISMA) {
      novy.style.fontSize = pismo;
      if (!preteka(novy)) break;
    }
    $('stitekPreteka').hidden = !preteka(novy);
    if (!$('stitekChyby').hidden) ukazChyby(spatne);
  }

  function ukazChyby(seznam) {
    stranka.querySelectorAll('[aria-invalid]').forEach((p) => p.removeAttribute('aria-invalid'));
    $('stitekChyby').hidden = seznam.length === 0;
    $('stitekChyby').replaceChildren(prvek('strong', { textContent: 'Ještě to doplňte:' }),
      prvek('ul', { className: 'stitek-prize' }, ...seznam.map(([, text]) => prvek('li', { textContent: text }))));
    for (const [id] of seznam) $(id).setAttribute('aria-invalid', 'true');
  }

  $('stitekRezim').addEventListener('change', () => {
    $('stitekPrize2').hidden = rezim() === 'jedna';
    pouzite().forEach(vykresliPrizi);
    obnov();
  });
  $('stitekZvirata').addEventListener('change', () => obnov());
  $('stitekZakazka').addEventListener('input', () => obnov());
  $('stitekFormular').addEventListener('submit', (e) => e.preventDefault());

  // Tiskne se jen obsah .stitek-tisk přímo v body, zbytek stránky je při tisku schovaný.
  const tisk = prvek('div', { className: 'stitek-tisk', ariaHidden: 'true' });
  document.body.append(tisk);
  /** Připraví arch podle formuláře. Když něco chybí, zůstane prázdný a vrátí false. */
  function pripravTisk() {
    tisk.replaceChildren();
    const spatne = chyby();
    ukazChyby(spatne);
    if (spatne.length || !$('stitekPreteka').hidden) return false;
    const kolik = Math.min(NA_STRANCE, Math.max(1, cele($('stitekPocet').value)));
    $('stitekPocet').value = String(kolik);
    tisk.replaceChildren(...Array.from({ length: kolik }, () => {
      const p = stitek(true);
      p.style.fontSize = $('stitekUkazka').style.fontSize;
      return p;
    }));
    return true;
  }
  $('stitekVytisknout').addEventListener('click', () => {
    if (pripravTisk()) { window.print(); return; }
    const [prvni] = chyby();
    if (prvni) $(prvni[0]).focus(); else $('stitekPreteka').scrollIntoView({ block: 'center' });
  });
  // Tisk z nabídky prohlížeče nebo Ctrl+P: stejný arch, ne prázdný ani starý.
  window.addEventListener('beforeprint', pripravTisk);

  pouzite().forEach(vykresliPrizi);
  obnov();
})();
