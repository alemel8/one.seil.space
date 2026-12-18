// Potvrzovací okno ve vzhledu One SEIL místo systémového confirm().
//
// Deklarativně: atribut data-potvrdit s otázkou na formuláři, na tlačítku
// formuláře nebo na odkazu. Odeslání (i Enterem) nebo klik se zastaví, ukáže
// se okno a teprve po potvrzení formulář odejde se stejným tlačítkem (jeho
// name a value), případně se otevře odkaz. Otázka na tlačítku má přednost
// před otázkou formuláře; prázdný atribut se neptá.
//
//   <form method="post" action="…/smazat" data-potvrdit="Smazat poznámku?">
//   <button name="akce" value="skryt" data-potvrdit="Skrýt vybrané záznamy?">
//
// Ze skriptu: seilPotvrdit(otazka, volby) vrátí Promise<boolean>.
//   volby.nadpis       vlastní nadpis (jinak se odvodí z otázky)
//   volby.ano          popisek potvrzovacího tlačítka (jinak z tlačítka, které
//                      akci spustilo, nebo „Potvrdit“)
//   volby.nebezpecne   červené tlačítko (jinak podle třídy btn-danger a slov
//                      jako smazat, zrušit, odebrat)
//   volby.prvek        tlačítko nebo odkaz, který akci spustil
//   volby.volba        zaškrtávátko formuláře (input type=checkbox), nebo pole
//                      zaškrtávátek: okno je ukáže pod textem se stejným
//                      popiskem (aria-label nebo <label>) a stavem, po
//                      potvrzení stav zapíše zpět, po Zpět ho nechá
// Atributy data-potvrdit-nadpis a data-potvrdit-ano dělají totéž v šabloně.
//
// Výběr: <select data-potvrdit-zmenu> ve formuláři se po změně volby zeptá
// otázkou z vybrané volby a po potvrzení formulář odešle (requestSubmit);
// Zpět vrátí výběr na volbu, se kterou se stránka načetla (selected).
// Volba nese data-potvrdit (vysvětlení, smí být prázdné), data-potvrdit-nadpis,
// data-potvrdit-ano, data-potvrdit-nebezpecne (červené tlačítko) a
// data-potvrdit-volba (jméno zaškrtávátka formuláře pro volby.volba, víc jmen
// oddělených mezerou, třeba e-mail o stornu a dobropis). Bez
// data-potvrdit na volbě platí hodnota data-potvrdit-zmenu; volba bez otázky
// i nadpisu odejde hned. Rozepsané úpravy na stránce (upravy.js) okno zmíní
// i u volby bez otázky a po potvrzení se prohlížeč na odchod už neptá. Po
// odeslání (data formuláře jsou v tu chvíli sestavená) se výběr vypne
// s popiskem „Ukládám…“; když stránka do ZAMEK_MS neodejde (Stop, spadlá
// síť), vrátí se na volbu ze serveru.
//
//   <select name="status" data-potvrdit-zmenu>
//     <option value="Stornována" data-potvrdit="Faktura zůstane." data-potvrdit-nadpis="Stornovat objednávku?"
//             data-potvrdit-ano="Stornovat" data-potvrdit-nebezpecne data-potvrdit-volba="send_email">
//
// Nadpis a text: otázka „Smazat šablonu? Už vystavené faktury zůstanou.“ dá
// nadpis „Smazat šablonu?“ a pod ním vysvětlení. „Objednávka se zařadí do
// expedice. Pokračovat?“ dá nadpis „Pokračovat?“. Jiné tvary zůstanou celé
// v nadpisu.
//
// Odeslání se zastavuje ve fázi zachycení na dokumentu, takže inline onsubmit
// formuláře (zamknutí tlačítka) a ostatní posluchače proběhnou až po potvrzení.
// Okno je <dialog> v horní vrstvě: leží i nad otevřeným modalem a stránka pod
// ním nejde ovládat. Esc a klik vedle okna akci zruší a Esc se nedostane
// k modalům ani k režimu úprav.
(function () {
  'use strict';

  const NEBEZPECNA_SLOVA = /smaz|odstran|odebr|vymaz|zruš|zahod|odpoj|ukonč|deaktiv|vypn|zastav|přepsat|přepiš/i;

  let okno = null;
  let prvky = null;
  let vysledek = null;   // resolve čekajícího slibu
  let predtimFokus = null;
  let cileVolby = [];    // [zaškrtávátko formuláře, zaškrtávátko okna]: po potvrzení se zapíše stav okna
  // Okno otevřené právě teď: Esc, který ho otevřel (Zrušit úpravy klávesou,
  // upravy.js), by ho prohlížeč po doběhnutí události hned zavřel jako cancel.
  let cerstve = false;

  function zalozOkno() {
    okno = document.createElement('dialog');
    okno.className = 'potvrzeni';
    okno.setAttribute('role', 'alertdialog');
    okno.setAttribute('aria-modal', 'true');
    okno.setAttribute('aria-labelledby', 'potvrzeniNadpis');
    okno.setAttribute('aria-describedby', 'potvrzeniText');

    const obsah = document.createElement('div');
    obsah.className = 'potvrzeni-obsah';
    const ikona = document.createElement('span');
    ikona.className = 'potvrzeni-ikona';
    ikona.setAttribute('aria-hidden', 'true');
    const texty = document.createElement('div');
    texty.className = 'potvrzeni-texty';
    const nadpis = document.createElement('h2');
    nadpis.className = 'potvrzeni-nadpis';
    nadpis.id = 'potvrzeniNadpis';
    const text = document.createElement('p');
    text.className = 'potvrzeni-text';
    text.id = 'potvrzeniText';
    texty.append(nadpis, text);
    obsah.append(ikona, texty);

    // Volba v okně (volby.volba): mimo .potvrzeni-tlacitka, poslední tlačítko je potvrzení.
    const volba = document.createElement('label');
    volba.className = 'potvrzeni-volba';
    volba.hidden = true;
    const volbaPole = document.createElement('input');
    volbaPole.type = 'checkbox';
    const volbaText = document.createElement('span');
    volbaText.id = 'potvrzeniVolba';
    volba.append(volbaPole, volbaText);

    const tlacitka = document.createElement('div');
    tlacitka.className = 'potvrzeni-tlacitka';
    const ne = document.createElement('button');
    ne.type = 'button';
    ne.className = 'btn btn-outline';
    ne.textContent = 'Zpět';
    const ano = document.createElement('button');
    ano.type = 'button';
    ano.className = 'btn btn-primary';
    tlacitka.append(ne, ano);

    okno.append(obsah, volba, tlacitka);
    document.body.append(okno);
    prvky = { ikona, nadpis, text, volba, volbaPole, volbaText, dalsiVolby: [], ne, ano };

    ne.addEventListener('click', () => zavri(false));
    ano.addEventListener('click', () => zavri(true));
    // Klik na pozadí (::backdrop patří k dialogu), ne do okna. Cíl je dialog
    // i u kliku do okraje uvnitř okna (vedle zaškrtávátka volby), proto rozhodují
    // souřadnice mimo obdélník okna.
    okno.addEventListener('click', e => {
      if (e.target !== okno) return;
      const r = okno.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) zavri(false);
    });
    // Esc: dialog by se zavřel sám (událost cancel), výsledek ale musí dostat slib.
    okno.addEventListener('cancel', e => { e.preventDefault(); if (!cerstve) zavri(false); });
    // Tab obíhá volbu (když je vidět) a obě tlačítka, Shift+Tab opačně
    // (showModal fokus z okna nepustí do stránky, ale do adresního řádku ano).
    okno.addEventListener('keydown', e => {
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const poradi = [...(volba.hidden ? [] : [volbaPole]), ...prvky.dalsiVolby.map(v => v.pole), ne, ano];
      const i = poradi.indexOf(document.activeElement);
      const dalsi = e.shiftKey ? (i <= 0 ? poradi.length - 1 : i - 1) : (i + 1) % poradi.length;
      poradi[dalsi].focus();
    });
  }

  // Esc v otevřeném okně nesmí dojít k modalům (app.js) ani k režimu úprav (upravy.js).
  // Podržený Enter (opakování stisku, kterým se formulář odeslal) okno nepotvrdí.
  window.addEventListener('keydown', e => {
    if (!okno?.open) return;
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (e.key !== 'Escape') return;
    e.stopImmediatePropagation();
    e.preventDefault();
    zavri(false);
  }, true);

  function zavri(ok) {
    if (!okno?.open) return;
    okno.close();
    // Volba okna patří formuláři jen po potvrzení; dřív, než slib pustí odeslání.
    if (ok) cileVolby.forEach(([pole, vOkne]) => { if (pole.isConnected) pole.checked = vOkne.checked; });
    cileVolby = [];
    const r = vysledek;
    vysledek = null;
    if (predtimFokus?.isConnected) predtimFokus.focus({ preventScroll: true });
    predtimFokus = null;
    r?.(ok);
  }

  /** Nadpis a vysvětlení z jedné otázky (viz hlavička souboru). */
  function rozdel(otazka) {
    const t = String(otazka || '').replace(/\s+/g, ' ').trim();
    const prvni = t.indexOf('? ');
    if (prvni > 0) return { nadpis: t.slice(0, prvni + 1), text: t.slice(prvni + 2) };
    const m = /^(.*[.!])\s+(\p{Lu}[^.?!]*\?)$/u.exec(t);
    if (m) return { nadpis: m[2], text: m[1] };
    return { nadpis: t, text: '' };
  }

  /** Popisek tlačítka, které akci spustilo, bez ikon na začátku; dlouhý nebo bez slov se nepoužije. */
  function popisekPrvku(el) {
    if (!el || el.tagName === 'FORM') return '';
    // Tlačítko jen s ikonou (✕, ■) má popisek v aria-label nebo title.
    for (const surovy of [el.getAttribute('data-potvrdit-ano'), el.textContent, el.value, el.getAttribute('aria-label'), el.title]) {
      const t = String(surovy || '').replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+/u, '');
      if (t && t.length <= 32 && /\p{L}{2,}/u.test(t)) return t;
    }
    return '';
  }

  /** Popisek zaškrtávátka formuláře pro volbu v okně. */
  function popisekVolby(pole) {
    return String(pole.getAttribute('aria-label') || pole.labels?.[0]?.textContent || pole.name || '').replace(/\s+/g, ' ').trim();
  }

  // Jména zaškrtávátek formuláře z data-potvrdit-volba (oddělená mezerou).
  function jmenaVoleb(prvek) {
    return String(prvek?.getAttribute?.('data-potvrdit-volba') || '').split(/\s+/).filter(Boolean);
  }

  function seilPotvrdit(otazka, volby = {}) {
    if (typeof HTMLDialogElement !== 'function') return Promise.resolve(window.confirm(otazka));
    if (!okno) zalozOkno();
    if (okno.open) return Promise.resolve(false); // druhá otázka během první se nepoloží

    const { prvek } = volby;
    const casti = rozdel(otazka);
    const vlastniNadpis = volby.nadpis || prvek?.getAttribute?.('data-potvrdit-nadpis') || '';
    const nadpis = vlastniNadpis || casti.nadpis;
    const text = vlastniNadpis ? String(otazka || '').trim() : casti.text;
    const ano = volby.ano || popisekPrvku(prvek) || 'Potvrdit';
    const nebezpecne = volby.nebezpecne ?? (
      !!prvek?.classList?.contains('btn-danger') || /danger/.test(prvek?.getAttribute?.('style') || '')
      || NEBEZPECNA_SLOVA.test(`${nadpis} ${volby.ano || popisekPrvku(prvek)}`)
    );

    prvky.nadpis.textContent = nadpis;
    prvky.text.textContent = text;
    prvky.text.hidden = !text;
    prvky.ano.textContent = ano;
    prvky.ano.className = `btn ${nebezpecne ? 'btn-danger' : 'btn-primary'}`;
    okno.classList.toggle('potvrzeni-nebezpecne', nebezpecne);
    prvky.ikona.textContent = nebezpecne ? '!' : '?';

    // Zaškrtávátka formuláře: první do stálé volby okna, další (dobropis
    // u storna) do voleb založených pro toto okno pod ní.
    const pole = (Array.isArray(volby.volba) ? volby.volba : [volby.volba])
      .filter(p => p instanceof HTMLInputElement && p.type === 'checkbox');
    prvky.dalsiVolby.forEach(v => v.label.remove());
    prvky.dalsiVolby = pole.slice(1).map((p, i) => {
      const label = document.createElement('label');
      label.className = 'potvrzeni-volba';
      const vOkne = document.createElement('input');
      vOkne.type = 'checkbox';
      vOkne.checked = p.checked;
      const popisek = document.createElement('span');
      popisek.id = `potvrzeniVolba${i + 2}`;
      popisek.textContent = popisekVolby(p);
      label.append(vOkne, popisek);
      return { label, pole: vOkne, id: popisek.id };
    });
    prvky.dalsiVolby.forEach(v => okno.insertBefore(v.label, prvky.ne.parentElement));
    prvky.volba.hidden = !pole.length;
    if (pole.length) {
      prvky.volbaText.textContent = popisekVolby(pole[0]);
      prvky.volbaPole.checked = pole[0].checked;
    }
    cileVolby = pole.map((p, i) => [p, i === 0 ? prvky.volbaPole : prvky.dalsiVolby[i - 1].pole]);
    // Popis okna pro čtečku: vysvětlení i volby (e-mail o stornu, dobropis), co je vidět.
    const popis = [text && 'potvrzeniText', pole.length && 'potvrzeniVolba', ...prvky.dalsiVolby.map(v => v.id)].filter(Boolean).join(' ');
    if (popis) okno.setAttribute('aria-describedby', popis); else okno.removeAttribute('aria-describedby');

    predtimFokus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    okno.showModal();
    prvky.ano.focus();
    cerstve = true;
    setTimeout(() => { cerstve = false; }, 0);
    return new Promise(resolve => { vysledek = resolve; });
  }
  window.seilPotvrdit = seilPotvrdit;

  // ── Formuláře s data-potvrdit ─────────────────────────────
  const potvrzene = new WeakSet(); // formulář smí jednou projít bez otázky
  const otazkaPrvku = el => (el && el.getAttribute?.('data-potvrdit')) || '';

  document.addEventListener('submit', e => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const tlacitko = e.submitter || null;
    const otazka = otazkaPrvku(tlacitko) || otazkaPrvku(form);
    if (!otazka) return;
    if (potvrzene.has(form)) { potvrzene.delete(form); return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    const prvek = otazkaPrvku(tlacitko) ? tlacitko : (tlacitko || form.querySelector('button:not([type=button]):not([type=reset]), input[type=submit]') || form);
    const zdroj = otazkaPrvku(tlacitko) ? tlacitko : form;
    seilPotvrdit(otazka, {
      prvek,
      nadpis: zdroj.getAttribute('data-potvrdit-nadpis') || undefined,
      ano: zdroj.getAttribute('data-potvrdit-ano') || undefined,
    }).then(ok => {
      if (!ok || !form.isConnected) return;
      potvrzene.add(form);
      if (tlacitko && tlacitko.isConnected && tlacitko.form === form) form.requestSubmit(tlacitko);
      else form.requestSubmit();
      // Neplatný formulář událost submit nevyvolá: povolení nesmí zůstat na další pokus.
      potvrzene.delete(form);
    });
  }, true);

  // ── Výběr s data-potvrdit-zmenu ───────────────────────────
  // Formulář, který právě odchází: výběr je vypnutý a odeslaná volba nese
  // popisek „Ukládám…“ (ukáže ho i ovládání vyber.js), dokud stránka
  // neodejde. Data formuláře sestaví requestSubmit hned, vypnutí po něm je už
  // nezmění. Když odchod nedoběhne (Stop, spadlá síť), vrátí se výběr po
  // ZAMEK_MS na volbu ze serveru; vyřízení s podáním balíku a fakturou umí
  // trvat přes půl minuty.
  const odchazi = new WeakMap();   // form → { select, volba, popisek, casovac }
  const ZAMEK_MS = 60000;
  const UKLADAM = 'Ukládám…';
  const ROZEPSANO = 'Rozepsané úpravy se neuloží.';
  const puvodniVolba = select => Array.from(select.options).find(o => o.defaultSelected) || select.options[0] || null;
  // Přiřazení .value srovná i ovládání z vyber.js (přepisuje setter selectu).
  const nastavVyber = (select, hodnota) => { if (select.value !== hodnota) select.value = hodnota; };

  /** Konec odchodu: výběr znovu zapnutý, s volbou ze serveru a jejím popiskem. */
  function uvolni(form) {
    const z = odchazi.get(form);
    if (!z) return;
    odchazi.delete(form);
    clearTimeout(z.casovac);
    form.removeAttribute('aria-busy');
    if (z.popisek === null) z.volba.removeAttribute('label'); else z.volba.setAttribute('label', z.popisek);
    z.select.disabled = false;
    const puvodni = puvodniVolba(z.select);
    if (puvodni) nastavVyber(z.select, puvodni.value);
  }

  function odesli(form, select, puvodni) {
    let udalost = null;
    const zachyt = e => { udalost = e; };
    form.addEventListener('submit', zachyt);
    try { form.requestSubmit(); } finally { form.removeEventListener('submit', zachyt); }
    // Neplatný formulář nebo zastavené odeslání: nic neodešlo, výběr zpět.
    if (!udalost || udalost.defaultPrevented) { nastavVyber(select, puvodni.value); return; }
    // Okno už řeklo, že se rozepsané úpravy neuloží: prohlížeč se na odchod
    // neptá (upravy.js). Navigace formuláře přijde až po návratu z requestSubmit.
    window.upravyPustOdchod?.();
    const volba = select.selectedOptions[0];
    if (!volba) return;
    odchazi.set(form, { select, volba, popisek: volba.getAttribute('label'), casovac: setTimeout(() => uvolni(form), ZAMEK_MS) });
    volba.setAttribute('label', UKLADAM);
    select.disabled = true;
    form.setAttribute('aria-busy', 'true');
  }

  document.addEventListener('change', e => {
    const select = e.target;
    if (!(select instanceof HTMLSelectElement) || !select.hasAttribute('data-potvrdit-zmenu')) return;
    const form = select.form;
    const puvodni = puvodniVolba(select);
    if (!form || !puvodni) return;
    // Během odchodu je výběr vypnutý, změnu skriptem jen vrátí.
    const zamek = odchazi.get(form);
    if (zamek) { nastavVyber(select, zamek.volba.value); return; }
    const volba = select.selectedOptions[0];
    if (!volba || volba === puvodni) return;

    let otazka = volba.hasAttribute('data-potvrdit') ? volba.getAttribute('data-potvrdit') : select.getAttribute('data-potvrdit-zmenu');
    let nadpis = volba.getAttribute('data-potvrdit-nadpis') || '';
    const rozepsano = Boolean(window.upravyRozepsano?.());
    if (!String(otazka || '').trim() && !nadpis && !rozepsano) { odesli(form, select, puvodni); return; }
    if (rozepsano) {
      // Odeslání načte jinou stránku a rozepsané úpravy zahodí: věta na konec vysvětlení.
      if (!nadpis) { const c = rozdel(otazka); nadpis = c.nadpis || 'Pokračovat?'; otazka = c.text; }
      otazka = [String(otazka || '').trim(), ROZEPSANO].filter(Boolean).join(' ');
    }
    const pole = jmenaVoleb(volba).map(j => form.elements.namedItem(j)).filter(p => p instanceof HTMLInputElement);
    seilPotvrdit(otazka, {
      nadpis: nadpis || undefined,
      ano: volba.getAttribute('data-potvrdit-ano') || undefined,
      nebezpecne: volba.hasAttribute('data-potvrdit-nebezpecne') ? true : undefined,
      volba: pole,
    }).then(ok => {
      if (!select.isConnected) return;
      if (!ok || !form.isConnected) { nastavVyber(select, puvodni.value); return; }
      odesli(form, select, puvodni);
    });
  }, true);

  // Načtení i návrat tlačítkem Zpět (bfcache): výběr a volby oken jako ze
  // serveru, zapnutý a bez „Ukládám…“. Prohlížeč může obnovit rozepsaný stav
  // formuláře, ten ale ještě nikam neodešel.
  window.addEventListener('pageshow', () => {
    document.querySelectorAll('select[data-potvrdit-zmenu]').forEach(select => {
      const form = select.form;
      if (form) { uvolni(form); form.removeAttribute('aria-busy'); }
      const puvodni = puvodniVolba(select);
      if (puvodni) nastavVyber(select, puvodni.value);
      Array.from(select.options).forEach(o => {
        jmenaVoleb(o).forEach(jmeno => {
          const pole = form ? form.elements.namedItem(jmeno) : null;
          if (pole instanceof HTMLInputElement) pole.checked = pole.defaultChecked;
        });
      });
    });
  });

  // ── Odkazy s data-potvrdit ────────────────────────────────
  document.addEventListener('click', e => {
    const odkaz = e.target.closest?.('a[data-potvrdit]');
    if (!odkaz || !otazkaPrvku(odkaz) || e.defaultPrevented || e.button !== 0) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    seilPotvrdit(otazkaPrvku(odkaz), {
      prvek: odkaz,
      nadpis: odkaz.getAttribute('data-potvrdit-nadpis') || undefined,
      ano: odkaz.getAttribute('data-potvrdit-ano') || undefined,
    }).then(ok => {
      if (!ok) return;
      if (odkaz.target === '_blank' || e.metaKey || e.ctrlKey) window.open(odkaz.href, '_blank', 'noopener');
      else window.location.href = odkaz.href;
    });
  }, true);
})();
