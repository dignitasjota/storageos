import { isBankFileBodyPath } from '../bank-file-body';

describe('bank-file-body', () => {
  it('solo las respuestas del banco a las remesas, con o sin /v1', () => {
    expect(isBankFileBodyPath('POST', '/admin/platform-sepa/remittances/bank-response')).toBe(true);
    expect(
      isBankFileBodyPath('POST', '/v1/admin/platform-sepa/remittances/bank-response/preview'),
    ).toBe(true);
    expect(isBankFileBodyPath('POST', '/v1/sepa/remittances/bank-response?x=1')).toBe(true);
    expect(isBankFileBodyPath('GET', '/v1/sepa/remittances/bank-response')).toBe(false);
    expect(isBankFileBodyPath('POST', '/v1/admin/platform-sepa/remittances')).toBe(false);
    expect(isBankFileBodyPath('POST', '/v1/customers')).toBe(false);
  });
});
