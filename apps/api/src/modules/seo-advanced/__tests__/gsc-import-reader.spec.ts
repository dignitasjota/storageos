import JSZip from 'jszip';

import { readGscExport } from '../gsc-import.reader';

describe('lector de los .zip de Search Console', () => {
  it('cuenta los bytes reales al descomprimir y lee un .zip normal', async () => {
    const zip = new JSZip();
    const rows = ['Fecha,Clics,Impresiones,CTR,Posición'];
    for (let i = 0; i < 5000; i++) rows.push(`2026-01-01,${i},${i * 10},1%,3.2`);
    zip.file('Fechas.csv', rows.join('\n'));
    zip.file('Consultas.csv', 'Consultas principales,Clics\ntrasteros,4');
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const res = await readGscExport(buffer);
    expect(res.format).toBe('zip');
    expect(res.sheets.map((s) => s.name).sort()).toEqual(['Consultas.csv', 'Fechas.csv']);
    expect(res.sheets.find((s) => s.name === 'Fechas.csv')?.rows).toHaveLength(5001);
  });
});
