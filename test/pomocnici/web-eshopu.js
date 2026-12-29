// Falešný web e-shopu pro testy balíků zakázek na míru: POST
// /api/orders/podat-balik jako skutečný, číslo zásilky zapíše k objednávce před
// odpovědí. Běží v procesu testu jen na 127.0.0.1 a One SEIL ho volá podle
// shops.url s tajemstvím z shops.webhook_secret. Zásilkovna se nevolá.
//
//   const web = await webEshopu(sql);
//   const shop = await zk.eshop({ vyrobni_kroky: true }, web.sloupce);
//   web.chovani.set(cisloObjednavky, NEJISTE);
//   after(() => web.konec());

import crypto from 'node:crypto';
import http from 'node:http';

/** Odpověď webu, když po pokusu o zásilku její číslo v One SEIL nevidí: mohla vzniknout (kód 'nejiste'). */
export const NEJISTE = Object.freeze({ status: 502, chyba: 'Balík se nepodařilo podat, podrobnosti jsou v alertu administrátorovi' });

/**
 * Vrací { sloupce (adresa a tajemství pro zk.eshop()), chovani, kolik, konec }.
 * `chovani` podle čísla objednávky: status a chyba odpovědi, zdrzeni v ms, `nez`
 * = co se stane, než web odpoví. `kolik(číslo)` = kolikrát o balík někdo žádal.
 */
export async function webEshopu(sql) {
  const tajemstvi = `tajemstvi-${crypto.randomUUID()}`;
  const volani = [];
  const chovani = new Map();
  const server = http.createServer(async (req, res) => {
    let telo = '';
    for await (const kus of req) telo += kus;
    const odpovez = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method !== 'POST' || req.url !== '/api/orders/podat-balik') return odpovez(404, { error: 'Nenalezeno' });
    if (req.headers['x-webhook-secret'] !== tajemstvi) return odpovez(401, { error: 'Unauthorized' });
    const cislo = String(JSON.parse(telo).orderNumber);
    volani.push(cislo);
    const { status = 200, chyba = '', zdrzeni = 0, nez = null } = chovani.get(cislo) ?? {};
    if (zdrzeni) await new Promise((hotovo) => setTimeout(hotovo, zdrzeni));
    await nez?.();
    if (status !== 200) return odpovez(status, { error: chyba });
    const tracking = `Z${crypto.randomInt(1e9, 9e9)}`;
    await sql`UPDATE shop_orders SET tracking_number = ${tracking}, modified_at = NOW() WHERE order_number = ${cislo} AND tracking_number = ''`;
    return odpovez(200, { ok: true, tracking, uzPodano: false });
  });
  await new Promise((hotovo) => server.listen(0, '127.0.0.1', hotovo));
  return {
    sloupce: { url: `http://127.0.0.1:${server.address().port}`, webhook_secret: tajemstvi },
    chovani,
    kolik: (cislo) => volani.filter((x) => x === cislo).length,
    konec: () => new Promise((hotovo) => { server.close(hotovo); server.closeAllConnections(); }),
  };
}
