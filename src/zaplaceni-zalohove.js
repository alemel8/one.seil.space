// Zaplacení zálohové faktury objednávky: kdy ho One SEIL zapsal a kolik
// z ní platby pokryly. Sdílejí ho automatiky po zaplacení zálohovky (třeba
// balík po zaplacení v src/balik-po-zaplaceni.js) i faktura po zaplacení
// u nabídek (src/vyrizeni-objednavky.js). Modul nesmí importovat nic z One
// SEIL: volá ho háček po zaplacení i vyřízení objednávky a cyklus importů by
// se snadno uzavřel.

/**
 * SQL výraz s okamžikem, kdy One SEIL zálohovku uznal za zaplacenou;
 * `alias` je alias tabulky accounting_invoices v okolním dotazu.
 *
 * Párování pohybu zapíše matched_at (zlikvidujPohyb v src/banka.js), ruční
 * stav na detailu dokladu, ruční párování i import výpisu z CSV přepíšou
 * modified_at. Zálohovka se spárovaným příjmem se tedy řídí posledním
 * spárováním, bez něj posledním zápisem dokladu.
 *
 * Automatiky po zaplacení se tím omezují na platby zapsané po zapnutí
 * přepínače e-shopu. Den platby (paid_date, den pohybu na účtu) si navíc
 * každá hlídá oknem „ne starší než N dní“, aby dodatečně spárovaná nebo
 * importovaná stará platba nic nespustila. modified_at přepíše i zápis, který
 * s platbou nesouvisí (úprava, odeslání e-mailem); balík po zaplacení proto
 * bez spárovaného příjmu bere zápis jen u platby ze dne zapnutí a pozdější
 * (kandidatAutomatuSql v src/balik-po-zaplaceni.js).
 */
export function okamzikZaplaceniSql(sql, alias = 'i') {
  const z = sql(alias);
  return sql`COALESCE(
      (SELECT MAX(t.matched_at) FROM accounting_bank_transactions t
        WHERE t.matched_invoice_id = ${z}.id AND t.type = 'credit'),
      ${z}.modified_at)`;
}

/**
 * Kolik ze zálohovky pokryly platby: součet příchozích pohybů spárovaných
 * k ní v její měně (pohyb v jiné měně ani odchozí pohyb se nepočítá).
 * Doplatek spárovaný ručně se tak započítá. Zálohovka Zaplacena bez jediného
 * spárovaného pohybu (ruční stav) je rozhodnutí obsluhy a bere se jako celá
 * částka; omylem spárovaný odchozí pohyb to není (počítá se do pohybů, ne do
 * součtu). Zrušené párování zálohovku objednávky bez jiného spárovaného
 * pohybu a bez konečné faktury vrací na Nezaplacena (poZruseniParovani
 * v src/nabidky-po-zaplaceni.js), takže se z něj ruční úhrada nestane.
 * Rozdíl do 1 Kč (1 jednotky měny) je pokrytý.
 *
 * `proforma` potřebuje id, total_amount a currency.
 */
export async function pokrytiZalohove(sql, proforma) {
  const mena = proforma.currency || 'CZK';
  const [r] = await sql`
    SELECT COUNT(*)::int AS pohybu,
           COALESCE(SUM(amount) FILTER (WHERE type = 'credit' AND currency = ${mena}), 0) AS zaplaceno
      FROM accounting_bank_transactions
     WHERE matched_invoice_id = ${proforma.id}
  `;
  const castka = Number(proforma.total_amount);
  if (!r.pohybu) return { pokryto: true, zaplaceno: castka, castka, bezPohybu: true };
  const zaplaceno = Number(r.zaplaceno);
  return { pokryto: zaplaceno >= castka - 1, zaplaceno, castka, bezPohybu: false };
}
