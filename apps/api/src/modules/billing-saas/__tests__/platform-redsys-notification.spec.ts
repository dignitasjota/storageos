import { isApprovedDsResponse } from '../../payments/redsys/redsys-signature';
import { notificationMismatch } from '../platform-redsys/platform-redsys.service';

describe('aviso del TPV de la plataforma', () => {
  it('solo cuenta como cobrado un código de 4 cifras entre 0000 y 0099', () => {
    expect(isApprovedDsResponse('0000')).toBe(true);
    expect(isApprovedDsResponse('0099')).toBe(true);
    for (const raw of [
      '',
      ' ',
      '0x10',
      '1e1',
      '0',
      '00',
      '0100',
      '0190',
      '9915',
      undefined,
      null,
    ]) {
      expect(isApprovedDsResponse(raw)).toBe(false);
    }
  });

  it('el importe, el comercio, el terminal y la moneda tienen que cuadrar con la orden', () => {
    const cfg = { merchantCode: '999008881', terminal: '1' };
    expect(notificationMismatch({}, 7900, cfg)).toBeNull();
    expect(
      notificationMismatch(
        { Ds_Amount: '7900', Ds_MerchantCode: '999008881', Ds_Terminal: '001', Ds_Currency: '978' },
        7900,
        cfg,
      ),
    ).toBeNull();
    expect(notificationMismatch({ Ds_Amount: '1' }, 7900, cfg)).toMatch(/importe/);
    expect(notificationMismatch({ Ds_MerchantCode: '111111111' }, 7900, cfg)).toMatch(/comercio/);
    expect(notificationMismatch({ Ds_Terminal: '2' }, 7900, cfg)).toMatch(/terminal/);
    expect(notificationMismatch({ Ds_Currency: '840' }, 7900, cfg)).toMatch(/moneda/);
  });
});
