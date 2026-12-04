// ARES ve Firmách: IČO → údaje firmy (GET /api/ares/:ico, src/ares.js).
//
// Formulář s atributem data-ares má pole IČO (name="ico"), tlačítko
// [data-ares-nacist] a místo pro výsledek [data-ares-stav]. Načtení vyplní
// pole formuláře podle jmen sloupců (name, dic, address, …); co formulář nemá
// (dialog nové firmy: právní forma, spisová značka), doplní při uložení server.
// Pole, které mělo jinou hodnotu, se zvýrazní a pod ním zůstane „Dříve: …“
// s tlačítkem Ponechat, které původní hodnotu vrátí. Prázdný údaj z ARES pole
// nemění: neplátce DPH nemá v ARES DIČ, firma mimo OR spisovou značku.
// Nic se neukládá samo, uloží až tlačítko formuláře.
//
//   data-ares="nova"    dialog Přidat firmu: načte se samo po osmi číslicích
//                       (i Enterem) a když firma s IČO v CRM už je, zakládání
//                       zablokuje a odkáže na ni.
//   data-ares="uprava"  detail firmy v režimu úprav: načte se tlačítkem a do
//                       adresy formuláře přidá ?ares=IČO, aby server zapsal
//                       datum ověření. data-ares-krome = id firmy (duplicity).
//
// [data-ares-aktualizovat] v hlavičce detailu otevře úpravy tužkou a načte.
// Mimo záložku Základní informace je to odkaz na ni s ?upravit=1&ares=1 a
// načtení proběhne po načtení stránky.
(function () {
  const POLE = ['name', 'ico', 'dic', 'legal_form', 'company_status', 'registration_info',
    'founded_date', 'address', 'city', 'zip', 'country'];
  const BEZ_MEZER = new Set(['ico', 'dic', 'zip']);
  const posledni = new WeakMap(); // formulář → IČO posledního načtení
  const casovace = new WeakMap();

  const cislice = (v) => String(v ?? '').replace(/\D/g, '');
  const porovnej = (jmeno, v) => {
    const s = String(v ?? '').trim().replace(/\s+/g, ' ');
    return BEZ_MEZER.has(jmeno) ? s.replace(/\s/g, '').toUpperCase() : s;
  };
  const datum = (v) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    return m ? `${Number(m[3])}. ${Number(m[2])}. ${m[1]}` : v;
  };
  const popisek = (el) => (el.closest('.form-group')?.querySelector('.form-label')?.textContent || el.name).trim();

  function stav(form, ton, obsah) {
    const el = form.querySelector('[data-ares-stav]');
    if (!el) return;
    // Prvek zůstává ve stránce (aria-live), prázdný ho schová CSS (.ares-stav:empty).
    el.replaceChildren(...obsah);
    el.dataset.ton = ton;
  }

  function zablokuj(form, ano) {
    if (form.dataset.ares !== 'nova') return;
    form.querySelectorAll('[type="submit"]').forEach(b => { b.disabled = ano; });
  }

  function zrusZvyrazneni(form) {
    form.querySelectorAll('.ares-zmena').forEach(g => g.classList.remove('ares-zmena'));
    form.querySelectorAll('.ares-puvodni').forEach(h => h.remove());
  }

  function zvyrazni(el, puvodni) {
    const skupina = el.closest('.form-group');
    if (!skupina) return;
    skupina.classList.add('ares-zmena');
    if (puvodni === null) return;
    const hint = document.createElement('small');
    hint.className = 'form-hint ares-puvodni';
    const ponechat = document.createElement('button');
    ponechat.type = 'button';
    ponechat.className = 'btn-odkaz';
    ponechat.textContent = 'Ponechat';
    ponechat.addEventListener('click', () => {
      el.value = puvodni;
      skupina.classList.remove('ares-zmena');
      hint.remove();
      el.focus();
    });
    hint.append('Dříve: ', el.type === 'date' ? datum(puvodni) : puvodni, ' · ', ponechat);
    skupina.append(hint);
  }

  function vypln(form, data) {
    zrusZvyrazneni(form);
    const uprava = form.dataset.ares === 'uprava';
    const zmenena = [], doplnena = [];
    for (const jmeno of POLE) {
      const el = form.elements.namedItem(jmeno);
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.type === 'hidden') continue;
      const nova = String(data[jmeno] ?? '').trim();
      if (!nova || porovnej(jmeno, el.value) === porovnej(jmeno, nova)) continue;
      const puvodni = el.value.trim();
      el.value = nova;
      if (puvodni) { zvyrazni(el, puvodni); zmenena.push(popisek(el)); }
      else if (uprava) { zvyrazni(el, null); doplnena.push(popisek(el)); }
    }
    return { zmenena, doplnena };
  }

  // Adresa formuláře s ?ares=IČO; původní si formulář drží pro reset.
  function oznacAres(form, ico) {
    if (form.dataset.aresAkce === undefined) form.dataset.aresAkce = form.getAttribute('action') || '';
    const akce = form.dataset.aresAkce;
    form.setAttribute('action', `${akce}${akce.includes('?') ? '&' : '?'}ares=${encodeURIComponent(ico)}`);
  }

  function odkazyNaFirmy(firmy) {
    const casti = [];
    firmy.forEach((f, i) => {
      if (i) casti.push(', ');
      const a = document.createElement('a');
      a.href = '/crm/firmy/' + encodeURIComponent(f.id);
      a.textContent = f.name || '(bez názvu)';
      casti.push(a);
    });
    return casti;
  }

  async function nacti(form) {
    const pole = form.elements.namedItem('ico');
    const ico = cislice(pole?.value);
    if (!ico) {
      stav(form, 'chyba', ['Vyplňte IČO, podle něj se údaje načtou.']);
      pole?.focus();
      return;
    }
    clearTimeout(casovace.get(form));
    posledni.set(form, ico);
    const tlacitka = form.querySelectorAll('[data-ares-nacist]');
    tlacitka.forEach(b => { b.disabled = true; });
    stav(form, 'info', ['Načítám z ARES…']);

    let res = null, data = null;
    try {
      const krome = form.dataset.aresKrome;
      res = await fetch(`/api/ares/${encodeURIComponent(ico)}${krome ? `?krome=${encodeURIComponent(krome)}` : ''}`,
        { headers: { Accept: 'application/json' } });
      data = await res.json();
    } catch { /* síť nebo vypršelé přihlášení (HTML místo JSON) */ }
    tlacitka.forEach(b => { b.disabled = false; });
    if (cislice(pole.value) !== ico) return; // IČO se mezitím změnilo, platí novější načtení

    if (!res?.ok || !data?.ico) {
      posledni.delete(form);
      stav(form, 'chyba', [data?.error ? `ARES: ${data.error}.` : 'Údaje z ARES se nepodařilo načíst. Zkuste to znovu, případně se přihlaste znovu.']);
      return;
    }

    const { zmenena, doplnena } = vypln(form, data);
    posledni.set(form, cislice(data.ico));
    const uprava = form.dataset.ares === 'uprava';
    let ton = 'ok';
    const obsah = [`Načteno z ARES: ${[data.name, data.legal_form].filter(Boolean).join(', ')}.`];
    if (data.company_status && data.company_status !== 'Aktivní') {
      ton = 'varovani';
      obsah.push(` Pozor, stav v ARES: ${data.company_status}.`);
    }
    if (uprava) {
      if (zmenena.length) obsah.push(` Změněno: ${zmenena.join(', ')}.`);
      if (doplnena.length) obsah.push(` Doplněno: ${doplnena.join(', ')}.`);
      obsah.push(zmenena.length || doplnena.length
        ? ' Zkontrolujte údaje a uložte.'
        : ' Údaje odpovídají ARES, uložením se zapíše datum ověření.');
      oznacAres(form, data.ico);
    }
    const vCrm = Array.isArray(data.vCrm) ? data.vCrm : [];
    if (vCrm.length) {
      ton = 'varovani';
      obsah.push(uprava ? ' Stejné IČO má v CRM i firma ' : ' Firma s tímto IČO už v CRM je: ', ...odkazyNaFirmy(vCrm), '.');
      if (!uprava) obsah.push(' Druhou nezakládejte, otevřete tu existující.');
    }
    zablokuj(form, vCrm.length > 0);
    stav(form, ton, obsah);
  }

  document.addEventListener('click', (e) => {
    // Otevření dialogu nové firmy: kurzor rovnou do IČO. Dialog se ukazuje
    // přechodem visibility, fokus jde až po něm.
    const otevrit = e.target.closest('[data-modal-open]');
    const ico = otevrit && document.getElementById(otevrit.dataset.modalOpen)?.querySelector('form[data-ares="nova"] [name="ico"]');
    if (ico) setTimeout(() => ico.focus(), 60);

    const tlacitko = e.target.closest('[data-ares-nacist]');
    if (tlacitko) {
      const form = tlacitko.form || tlacitko.closest('form');
      if (form?.dataset.ares) { e.preventDefault(); nacti(form); }
      return;
    }
    const aktualizovat = e.target.closest('[data-ares-aktualizovat]');
    if (!aktualizovat || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    const form = document.querySelector('form[data-ares="uprava"]');
    const obal = form?.closest('[data-rezim]');
    const tuzka = obal?.querySelector('[data-upravit-otevrit]');
    if (!tuzka) return; // jiná záložka: odkaz otevře Základní informace s ?ares=1
    e.preventDefault();
    if (obal.dataset.rezim !== 'upravy') tuzka.click();
    if (obal.dataset.rezim === 'upravy') nacti(form);
  });

  // Dialog nové firmy: osm číslic stačí, načte se samo.
  document.addEventListener('input', (e) => {
    const pole = e.target;
    if (pole.name !== 'ico' || pole.form?.dataset.ares !== 'nova') return;
    const form = pole.form;
    const ico = cislice(pole.value);
    clearTimeout(casovace.get(form));
    if (ico === posledni.get(form)) return;
    posledni.delete(form);
    zablokuj(form, false);
    stav(form, '', []);
    if (ico.length === 8) casovace.set(form, setTimeout(() => nacti(form), 300));
  });

  // Enter v IČO nové firmy načte, dokud firma není načtená; potom odešle.
  document.addEventListener('keydown', (e) => {
    const pole = e.target;
    if (e.key !== 'Enter' || e.isComposing || pole.name !== 'ico' || pole.form?.dataset.ares !== 'nova') return;
    if (cislice(pole.value) && cislice(pole.value) === posledni.get(pole.form)) return;
    e.preventDefault();
    nacti(pole.form);
  });

  // Zrušit v režimu úprav volá form.reset(): pryč se zvýrazněním i s ?ares.
  document.addEventListener('reset', (e) => {
    const form = e.target;
    if (!form.dataset?.ares) return;
    zrusZvyrazneni(form);
    stav(form, '', []);
    posledni.delete(form);
    zablokuj(form, false);
    if (form.dataset.aresAkce !== undefined) form.setAttribute('action', form.dataset.aresAkce);
  }, true);

  // Příchod z jiné záložky přes „Aktualizovat z ARES“ (?upravit=1&ares=1).
  const parametry = new URLSearchParams(location.search);
  if (parametry.get('ares') === '1') {
    parametry.delete('ares');
    const zbytek = parametry.toString();
    history.replaceState(history.state, '', location.pathname + (zbytek ? `?${zbytek}` : '') + location.hash);
    // Až po upravy.js: snímek formuláře pro hlídání změn musí vzniknout před vyplněním.
    const spust = () => {
      const form = document.querySelector('form[data-ares="uprava"]');
      if (form?.closest('[data-rezim]')?.dataset.rezim === 'upravy') nacti(form);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', spust);
    else setTimeout(spust, 0);
  }
})();
