// Zaplacení zálohové faktury objednávky: kdy ho One SEIL zapsal a kolik
// z ní platby pokryly. Sdílejí ho automatiky po zaplacení zálohovky (třeba
// balík po zaplacení v src/balik-po-zaplaceni.js) i faktura po zaplacení
// u nabídek (src/vyrizeni-objednavky.js). Modul nesmí importovat nic z One
// SEIL: volá ho háček po zaplacení i vyřízení objednávky a cyklus importů by
// se snadno uzavřel.

/**
 * SQL podmínka: One SEIL zálohovku (`alias` tabulky accounting_invoices
 * v okolním dotazu) uznal za zaplacenou od okamžiku `od` (SQL výraz typu
 * timestamptz, poslední zapnutí přepínače automatu, třeba
 * sql`s.balik_po_zaplaceni_od`).
 *
 * Párování pohybu zapíše matched_at (zlikvidujPohyb v src/banka.js), ruční
 * stav na detailu dokladu, ruční párování i import výpisu z CSV přepíšou
 * modified_at. Zálohovka se spárovaným příjmem se tedy řídí posledním
 * spárováním. Bez něj (ruční stav Zaplacena) posledním zápisem dokladu, ale
 * jen s dnem platby (paid_date) ne před pražským dnem `od`: modified_at
 * přepíše i zápis, který s platbou nesouvisí (úprava, odeslání e-mailem,
 * přiřazení projektu), a ruční úhrada zapsaná před zapnutím by po něm
 * automat spustila.
 *
 * Sdílejí ji automatiky po zaplacení zálohovky: balík po zaplacení
 * (kandidatAutomatuSql v src/balik-po-zaplaceni.js) a potvrzení platby
 * (najdiKPotvrzeniPlatby v src/potvrzeni-platby.js). Den platby si navíc
 * každá hlídá oknem „ne starší než N dní“, aby dodatečně spárovaná nebo
 * importovaná stará platba nic nespustila.
 */
export function zaplacenoOdSql(sql, alias, od) {
  const z = sql(alias);
  return sql`(COALESCE(
      (SELECT MAX(t.matched_at) FROM accounting_bank_transactions t
        WHERE t.matched_invoice_id = ${z}.id AND t.type = 'credit'),
      CASE WHEN ${z}.paid_date >= (${od} AT TIME ZONE 'Europe/Prague')::date THEN ${z}.modified_at END
    ) >= ${od})`;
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
