// Volání /api/eshop jako z webu e-shopu: vlastní klíč e-shopu testu a hlavičky,
// které web posílá vždycky, i bez těla. Klíč zmizí s e-shopem.
//
//   const api = await apiEshopu(sql, shop);
//   const { status, telo } = await api.get(`/pletarky/${userId}/penezenka`);

import { vygenerujKlic } from '../../src/eshop-klice.js';
import { BASE } from './server.js';

/** { get, post, patch } pro e-shop. Odpověď je { status, hlavicky, telo }: JSON přečtený, jiný obsah jako Buffer. */
export async function apiEshopu(sql, shop) {
  const { klic, hash } = vygenerujKlic();
  await sql`INSERT INTO eshop_api_keys (shop_id, key_hash, label) VALUES (${shop.id}, ${hash}, 'test')`;
  const volej = (method) => async (cesta, telo) => {
    const res = await fetch(`${BASE}/api/eshop${cesta}`, {
      method, headers: { authorization: `Bearer ${klic}`, 'content-type': 'application/json' }, body: telo === undefined ? undefined : JSON.stringify(telo),
    });
    const obsah = Buffer.from(await res.arrayBuffer());
    const json = /^application\/json/.test(res.headers.get('content-type') ?? '');
    return { status: res.status, hlavicky: res.headers, telo: json ? JSON.parse(obsah.toString()) : obsah };
  };
  return { get: volej('GET'), post: volej('POST'), patch: volej('PATCH') };
}
