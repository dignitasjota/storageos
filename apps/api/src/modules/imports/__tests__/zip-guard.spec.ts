import ExcelJS from 'exceljs';
import JSZip from 'jszip';

import { loadWorkbook } from '../import-engine';

describe('tamaño descomprimido de un Excel', () => {
  it('rechaza un fichero pequeño que se expande por encima del tope', async () => {
    const zip = new JSZip();
    zip.file('xl/worksheets/sheet1.xml', Buffer.alloc(60 * 1024 * 1024, 'a'));
    const bomb = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(bomb.length).toBeLessThan(200 * 1024);

    await expect(loadWorkbook(bomb)).rejects.toMatchObject({
      response: { code: 'file_too_large' },
    });
  });

  it('abre un Excel normal', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Hoja').addRow(['nombre', 'email']);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    expect((await loadWorkbook(buffer)).worksheets).toHaveLength(1);
  });
});
