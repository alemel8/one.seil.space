// Malé platné PDF se stejným zápisem stránky, jaký posílá Zásilkovna
// (TCPDF, A6 na výšku, `/Rotate 0 /Group …`, ověřeno na štítcích z listopadu
// a prosince 2026).

export function stitekPdf({ sirka = 297.637795, vyska = 419.527559, natoceni = 0, text = 'stitek' } = {}) {
  const obsah = `BT /F1 20 Tf 40 200 Td (${text}) Tj ET`;
  const objekty = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0.000000 0.000000 ${sirka.toFixed(6)} ${vyska.toFixed(6)}] /Contents 4 0 R /Rotate ${natoceni} /Group << /Type /Group /S /Transparency /CS /DeviceRGB >> /PZ 1 >>`,
    `<< /Length ${obsah.length} >> stream\n${obsah}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.7\n';
  const pozice = objekty.map((o, i) => {
    const kde = pdf.length;
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return kde;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objekty.length + 1}\n0000000000 65535 f \n${pozice.map(p => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`
    + `trailer\n<< /Size ${objekty.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
