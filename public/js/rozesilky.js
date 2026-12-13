// Marketing → Rozesílky: živý náhled e-mailu v editoru a obnovení stránky,
// dokud rozesílka odchází (src/routes/marketing-rozesilky.js).
(function () {
  const form = document.querySelector('[data-rozesilka-editor]');
  const iframe = document.querySelector('[data-rozesilka-nahled]');
  if (form && iframe) {
    let casovac = null;
    let poradi = 0;
    const neulozeno = document.querySelector('[data-neulozeno]');
    const escapuj = (t) => String(t).replace(/[&<>"]/g, (z) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[z]));

    const obnov = async () => {
      const cislo = ++poradi;
      const data = Object.fromEntries(new FormData(form));
      try {
        const res = await fetch('/marketing/rozesilky/nahled', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data),
        });
        const html = await res.text();
        if (cislo !== poradi) return;
        iframe.srcdoc = res.ok ? html : `<p style="font-family:sans-serif;padding:24px;color:#b3412f">${escapuj(html)}</p>`;
      } catch {
        // Bez sítě zůstane poslední náhled.
      }
    };

    form.addEventListener('input', () => {
      if (neulozeno) neulozeno.hidden = false;
      clearTimeout(casovac);
      casovac = setTimeout(obnov, 500);
    });
  }

  if (document.querySelector('[data-obnovit-stranku]')) {
    setTimeout(() => window.location.reload(), 5000);
  }
})();
