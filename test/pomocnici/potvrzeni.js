// Potvrzovací okno One SEIL (public/js/potvrzeni.js) v testech v prohlížeči.
//
// Okno je <dialog>, ne systémový confirm(), takže ho page.on('dialog') nevidí
// (ten dál chytá beforeunload). Pomocník se volá hned po newPage(), dřív než
// první page.goto: každá další stránka pak při otevření okna zavolá odpoved()
// s textem otázky a klikne podle výsledku na potvrzovací tlačítko ('accept')
// nebo na Zpět ('dismiss').
//
//   await odpovidatNaPotvrzeni(page, (otazka) => { dotazy.push(otazka); return 'accept'; });

export async function odpovidatNaPotvrzeni(page, odpoved) {
  await page.exposeFunction('__testPotvrzeni', async (otazka) => (await odpoved(otazka)) === 'dismiss' ? 'dismiss' : 'accept');
  await page.evaluateOnNewDocument(() => {
    const showModal = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () {
      showModal.call(this);
      if (!this.classList.contains('potvrzeni')) return;
      const okno = this;
      const otazka = [okno.querySelector('.potvrzeni-nadpis'), okno.querySelector('.potvrzeni-text')]
        .map(el => (el && !el.hidden ? el.textContent : '')).filter(Boolean).join(' ');
      window.__testPotvrzeni(otazka).then(volba => {
        if (!okno.open) return;
        okno.querySelector(volba === 'dismiss' ? '.potvrzeni-tlacitka .btn-outline' : '.potvrzeni-tlacitka .btn:last-child').click();
      });
    };
  });
}
