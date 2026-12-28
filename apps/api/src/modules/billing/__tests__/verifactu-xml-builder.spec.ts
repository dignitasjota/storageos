import {
  breakdownFromItems,
  VerifactuXmlBuilder,
  escapeXml,
  formatSpanishDate,
  formatTimestampWithMadridTimezone,
  type BuildRegistroAltaArgs,
} from '../aeat-client/verifactu-xml-builder';

/**
 * Args base: primera factura de la serie F, IVA 21%, cliente con NIF
 * espanol. Cada test puede override parcialmente con `withInvoice` /
 * `withRecipient`.
 */
function baseArgs(): BuildRegistroAltaArgs {
  return {
    tenant: {
      name: 'Trasteros Demo SL',
      taxId: 'B12345678',
    },
    system: { installationNumber: '20261108153000-01a1bb39', multipleTaxpayers: false },
    invoice: {
      series: 'F',
      invoiceNumber: 'F-2026-0001',
      issueDate: new Date('2026-05-20T00:00:00.000Z'),
      description: 'Alquiler trastero T-12 mes mayo 2026',
      invoiceType: 'F1',
      breakdown: [{ taxRate: 21, base: 100, cuota: 21, category: 'S1' }],
      taxAmount: 21.0,
      total: 121.0,
      recordTimestamp: '2026-05-20T10:00:00+02:00',
      hash: 'A'.repeat(64),
      previousHash: null,
    },
    recipient: {
      taxId: '12345678Z',
      name: 'Juan Perez Garcia',
    },
  };
}

/**
 * Verifica que el XML esta bien formado (well-formed) sin depender de un
 * parser externo. Comprueba:
 *  - Cabecera `<?xml ... ?>`.
 *  - Cada tag se abre antes de cerrarse (stack balanceado).
 *  - El stack queda vacio al final.
 *
 * No verifica conformidad con XSD (eso lo hara la AEAT) ni resuelve
 * entidades, pero es suficiente para detectar errores groseros como tags
 * cruzados o sin cerrar.
 */
function assertWellFormedXml(xml: string): void {
  expect(xml.startsWith('<?xml ')).toBe(true);

  // Strip declaracion XML y comentarios para simplificar el parser.
  const body = xml.replace(/^<\?xml[^?]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');

  // Captura tags: <name ...>, </name>, <name .../> (self-closed).
  const tagRe = /<\/?([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null = tagRe.exec(body);
  while (match !== null) {
    const full = match[0];
    const name = match[1] ?? '';
    const selfClose = match[3] === '/';
    const isClose = full.startsWith('</');
    if (isClose) {
      const last = stack.pop();
      expect(last).toBe(name);
    } else if (!selfClose) {
      stack.push(name);
    }
    match = tagRe.exec(body);
  }
  expect(stack).toEqual([]);
}

// --------------------------------------------------------------------------
// Tests
// --------------------------------------------------------------------------

describe('VerifactuXmlBuilder', () => {
  describe('buildRegistroAlta', () => {
    it('emite un primer registro (cadena vacia) con todos los campos clave', () => {
      const builder = new VerifactuXmlBuilder();
      const xml = builder.buildRegistroAlta(baseArgs());

      // Es well-formed.
      assertWellFormedXml(xml);

      // Cabecera SOAP + namespaces.
      expect(xml).toContain('<soapenv:Envelope');
      expect(xml).toContain('xmlns:sum="https://www2.agenciatributaria.gob.es');
      expect(xml).toContain('xmlns:sum1="https://www2.agenciatributaria.gob.es');
      expect(xml).toContain('<sum:RegFactuSistemaFacturacion>');
      // RegistroAlta es un elemento de SuministroInformacion.xsd (sum1), dentro
      // de RegistroFactura de SuministroLR.xsd (sum).
      expect(xml).toContain('<sum:RegistroFactura>\n        <sum1:RegistroAlta>');
      expect(xml).not.toContain('<sum:RegistroAlta>');

      // Obligado emision.
      expect(xml).toContain('<sum1:NombreRazon>Trasteros Demo SL</sum1:NombreRazon>');
      expect(xml).toContain('<sum1:NIF>B12345678</sum1:NIF>');

      // Identificacion factura.
      expect(xml).toContain('<sum1:NumSerieFactura>F-2026-0001</sum1:NumSerieFactura>');
      expect(xml).toContain(
        '<sum1:FechaExpedicionFactura>20-05-2026</sum1:FechaExpedicionFactura>',
      );
      expect(xml).toContain('<sum1:TipoFactura>F1</sum1:TipoFactura>');
      expect(xml).toContain(
        '<sum1:DescripcionOperacion>Alquiler trastero T-12 mes mayo 2026</sum1:DescripcionOperacion>',
      );

      // Destinatario.
      expect(xml).toContain('<sum1:NombreRazon>Juan Perez Garcia</sum1:NombreRazon>');
      expect(xml).toContain('<sum1:NIF>12345678Z</sum1:NIF>');

      // Desglose IVA.
      expect(xml).toContain('<sum1:Impuesto>01</sum1:Impuesto>');
      expect(xml).toContain('<sum1:ClaveRegimen>01</sum1:ClaveRegimen>');
      expect(xml).toContain('<sum1:CalificacionOperacion>S1</sum1:CalificacionOperacion>');
      expect(xml).toContain('<sum1:TipoImpositivo>21.00</sum1:TipoImpositivo>');
      expect(xml).toContain(
        '<sum1:BaseImponibleOimporteNoSujeto>100.00</sum1:BaseImponibleOimporteNoSujeto>',
      );
      expect(xml).toContain('<sum1:CuotaRepercutida>21.00</sum1:CuotaRepercutida>');
      expect(xml).toContain('<sum1:CuotaTotal>21.00</sum1:CuotaTotal>');
      expect(xml).toContain('<sum1:ImporteTotal>121.00</sum1:ImporteTotal>');

      // Primer registro: sin encadenado anterior.
      expect(xml).toContain('<sum1:PrimerRegistro>S</sum1:PrimerRegistro>');
      expect(xml).not.toContain('<sum1:RegistroAnterior>');

      // Sistema informatico: el fabricante y el sistema, como en la declaración.
      const sistema = xml.slice(
        xml.indexOf('<sum1:SistemaInformatico>'),
        xml.indexOf('</sum1:SistemaInformatico>'),
      );
      expect(sistema).toContain('<sum1:NombreRazon>Urbanbox Soluciones SL</sum1:NombreRazon>');
      expect(sistema).toContain('<sum1:NIF>B05691886</sum1:NIF>');
      expect(sistema).toContain(
        '<sum1:NombreSistemaInformatico>TrasterOS</sum1:NombreSistemaInformatico>',
      );
      expect(sistema).toContain('<sum1:IdSistemaInformatico>01</sum1:IdSistemaInformatico>');
      expect(sistema).toContain('<sum1:Version>1.0</sum1:Version>');
      expect(sistema).toContain(
        '<sum1:NumeroInstalacion>20261108153000-01a1bb39</sum1:NumeroInstalacion>',
      );
      expect(sistema).toContain(
        '<sum1:TipoUsoPosibleSoloVerifactu>S</sum1:TipoUsoPosibleSoloVerifactu>',
      );
      expect(sistema).toContain('<sum1:TipoUsoPosibleMultiOT>S</sum1:TipoUsoPosibleMultiOT>');
      expect(sistema).toContain('<sum1:IndicadorMultiplesOT>N</sum1:IndicadorMultiplesOT>');

      // Huella en mayusculas, tipo 01 (SHA-256).
      expect(xml).toContain('<sum1:TipoHuella>01</sum1:TipoHuella>');
      expect(xml).toContain(`<sum1:Huella>${'A'.repeat(64)}</sum1:Huella>`);
    });

    it('encadena con RegistroAnterior cuando hay previousHash', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.previousHash = 'b'.repeat(64);
      args.invoice.previousInvoiceNumber = 'F-2026-0000';
      args.invoice.previousInvoiceDate = new Date('2026-04-30T00:00:00.000Z');
      args.invoice.previousEmitterNif = 'B12345678';

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      expect(xml).toContain('<sum1:RegistroAnterior>');
      expect(xml).toContain('<sum1:IDEmisorFactura>B12345678</sum1:IDEmisorFactura>');
      expect(xml).toContain('<sum1:NumSerieFactura>F-2026-0000</sum1:NumSerieFactura>');
      expect(xml).toContain(
        '<sum1:FechaExpedicionFactura>30-04-2026</sum1:FechaExpedicionFactura>',
      );
      // El previousHash se serializa en mayusculas aunque venga en minusculas.
      expect(xml).toContain(`<sum1:Huella>${'B'.repeat(64)}</sum1:Huella>`);
      expect(xml).not.toContain('<sum1:PrimerRegistro>');
    });

    it('escapa caracteres XML peligrosos en nombres y descripciones', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.recipient!.name = 'Juan & Maria <test>';
      args.invoice.description = 'Comilla " y apostrofe \' en descripcion';
      args.tenant.name = 'Trasteros & Co <SL>';

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      // Los caracteres peligrosos NO deben aparecer crudos dentro del XML
      // en posicion de contenido (excepto por las propias declaraciones de
      // namespace, que solo contienen `<`/`>` en el wrapping de tags).
      // Verificamos las versiones escapadas presentes:
      expect(xml).toContain('Juan &amp; Maria &lt;test&gt;');
      expect(xml).toContain('Trasteros &amp; Co &lt;SL&gt;');
      expect(xml).toContain('Comilla &quot; y apostrofe &apos; en descripcion');

      // Y que las versiones crudas NO estan en los campos inyectados.
      expect(xml).not.toContain('Juan & Maria');
      expect(xml).not.toContain('Trasteros & Co');
    });

    it('emite TipoFactura R1 + TipoRectificativa I + FacturasRectificadas para una rectificativa', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.invoiceType = 'R1';
      args.invoice.correctionMethod = 'I';
      args.invoice.rectifies = [
        {
          emitterTaxId: 'B12345678',
          invoiceNumber: 'FA/2026/00001',
          issueDate: new Date('2026-05-10T00:00:00.000Z'),
        },
      ];

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      expect(xml).toContain('<sum1:TipoFactura>R1</sum1:TipoFactura>');
      expect(xml).toContain('<sum1:TipoRectificativa>I</sum1:TipoRectificativa>');
      expect(xml).toContain('<sum1:FacturasRectificadas>');
      expect(xml).toContain('<sum1:IDFacturaRectificada>');
      expect(xml).not.toContain('IDFacturaAnterior');
      expect(xml).toContain('<sum1:NumSerieFactura>FA/2026/00001</sum1:NumSerieFactura>');
      expect(xml).toContain(
        '<sum1:FechaExpedicionFactura>10-05-2026</sum1:FechaExpedicionFactura>',
      );
      // Orden de RegistroFacturacionAltaType: TipoFactura, TipoRectificativa,
      // FacturasRectificadas, DescripcionOperacion, Destinatarios, Desglose.
      const order = [
        '<sum1:TipoFactura>',
        '<sum1:TipoRectificativa>',
        '<sum1:FacturasRectificadas>',
        '<sum1:DescripcionOperacion>',
        '<sum1:Destinatarios>',
        '<sum1:Desglose>',
      ].map((tag) => xml.indexOf(tag));
      expect(order.every((idx) => idx > -1)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it('emite TipoRectificativa S cuando correctionMethod=S (sustitucion)', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.invoiceType = 'R4';
      args.invoice.correctionMethod = 'S';
      args.invoice.rectifies = [
        {
          emitterTaxId: 'B12345678',
          invoiceNumber: 'FA/2026/00001',
          issueDate: new Date('2026-05-10T00:00:00.000Z'),
        },
      ];

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);
      expect(xml).toContain('<sum1:TipoFactura>R4</sum1:TipoFactura>');
      expect(xml).toContain('<sum1:TipoRectificativa>S</sum1:TipoRectificativa>');
    });

    it('rectificativa sin lista de facturas anteriores omite FacturasRectificadas', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.invoiceType = 'R5';
      args.invoice.correctionMethod = 'I';
      args.invoice.rectifies = [];

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);
      expect(xml).toContain('<sum1:TipoFactura>R5</sum1:TipoFactura>');
      expect(xml).toContain('<sum1:TipoRectificativa>I</sum1:TipoRectificativa>');
      expect(xml).not.toContain('<sum1:FacturasRectificadas>');
    });

    it('F2 sin destinatario emite FacturaSinIdentifDestinatarioArt61d y omite Destinatarios', () => {
      const builder = new VerifactuXmlBuilder();
      const base = baseArgs();
      // F2 simplificada sin destinatario identificado: construimos los
      // args sin `recipient`.
      const args: BuildRegistroAltaArgs = {
        tenant: base.tenant,
        system: base.system,
        invoice: { ...base.invoice, invoiceType: 'F2' },
      };

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      expect(xml).toContain('<sum1:TipoFactura>F2</sum1:TipoFactura>');
      expect(xml).toContain(
        '<sum1:FacturaSinIdentifDestinatarioArt61d>S</sum1:FacturaSinIdentifDestinatarioArt61d>',
      );
      expect(xml).not.toContain('<sum1:Destinatarios>');
      expect(xml).not.toContain('<sum1:IDDestinatario>');
    });

    it.each(['F2', 'R5'] as const)(
      '%s con un cliente identificado: tampoco lleva Destinatarios (la AEAT no lo admite)',
      (invoiceType) => {
        const args = baseArgs();
        args.invoice.invoiceType = invoiceType;
        const xml = new VerifactuXmlBuilder().buildRegistroAlta(args);
        assertWellFormedXml(xml);
        expect(xml).not.toContain('<sum1:Destinatarios>');
        expect(xml).toContain('<sum1:FacturaSinIdentifDestinatarioArt61d>S<');
      },
    );

    it('una completa sin identificación del cliente no lleva un IDOtro vacío ni el indicador de simplificada', () => {
      const args = baseArgs();
      args.recipient = { name: 'Ana', otherId: { country: 'ES', idType: '06', id: ' ' } };
      const xml = new VerifactuXmlBuilder().buildRegistroAlta(args);
      assertWellFormedXml(xml);
      expect(xml).not.toContain('IDOtro');
      expect(xml).not.toContain('<sum1:Destinatarios>');
      expect(xml).not.toContain('FacturaSinIdentifDestinatarioArt61d');
    });

    it('rectificativa por sustitucion emite ImporteRectificacion con totales originales', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.invoiceType = 'R1';
      args.invoice.correctionMethod = 'S';
      args.invoice.rectifies = [
        {
          emitterTaxId: 'B12345678',
          invoiceNumber: 'FA/2026/00001',
          issueDate: new Date('2026-05-10T00:00:00.000Z'),
        },
      ];
      args.invoice.originalAmounts = {
        baseRectificada: 100,
        cuotaRectificada: 21,
      };

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      expect(xml).toContain('<sum1:TipoRectificativa>S</sum1:TipoRectificativa>');
      expect(xml).toContain('<sum1:ImporteRectificacion>');
      expect(xml).toContain('<sum1:BaseRectificada>100.00</sum1:BaseRectificada>');
      expect(xml).toContain('<sum1:CuotaRectificada>21.00</sum1:CuotaRectificada>');
      expect(xml).toContain('<sum1:CuotaRecargoRectificado>0.00</sum1:CuotaRecargoRectificado>');

      // El bloque va DESPUES de FacturasRectificadas y ANTES de DescripcionOperacion.
      const idxFacturas = xml.indexOf('<sum1:FacturasRectificadas>');
      const idxImporte = xml.indexOf('<sum1:ImporteRectificacion>');
      const idxDescripcion = xml.indexOf('<sum1:DescripcionOperacion>');
      expect(idxFacturas).toBeGreaterThan(-1);
      expect(idxImporte).toBeGreaterThan(idxFacturas);
      expect(idxImporte).toBeLessThan(idxDescripcion);
    });

    it('rectificativa por sustitucion sin originalAmounts no emite ImporteRectificacion', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.invoiceType = 'R1';
      args.invoice.correctionMethod = 'S';
      args.invoice.rectifies = [
        {
          emitterTaxId: 'B12345678',
          invoiceNumber: 'FA/2026/00001',
          issueDate: new Date('2026-05-10T00:00:00.000Z'),
        },
      ];
      // Sin originalAmounts: el XML sigue valido pero omite el bloque.

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      expect(xml).toContain('<sum1:TipoRectificativa>S</sum1:TipoRectificativa>');
      expect(xml).not.toContain('<sum1:ImporteRectificacion>');
    });

    it('rectificativa por diferencias NUNCA emite ImporteRectificacion aunque vengan originalAmounts', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.invoice.invoiceType = 'R1';
      args.invoice.correctionMethod = 'I';
      args.invoice.rectifies = [
        {
          emitterTaxId: 'B12345678',
          invoiceNumber: 'FA/2026/00001',
          issueDate: new Date('2026-05-10T00:00:00.000Z'),
        },
      ];
      args.invoice.originalAmounts = { baseRectificada: 100, cuotaRectificada: 21 };

      const xml = builder.buildRegistroAlta(args);
      assertWellFormedXml(xml);

      expect(xml).toContain('<sum1:TipoRectificativa>I</sum1:TipoRectificativa>');
      expect(xml).not.toContain('<sum1:ImporteRectificacion>');
    });

    it('con varias facturaciones en el negocio, IndicadorMultiplesOT=S', () => {
      const builder = new VerifactuXmlBuilder();
      const args = baseArgs();
      args.system = {
        installationNumber: '20261108153000-01a1bb39-7e35a2b1',
        multipleTaxpayers: true,
      };
      const xml = builder.buildRegistroAlta(args);
      expect(xml).toContain(
        '<sum1:NumeroInstalacion>20261108153000-01a1bb39-7e35a2b1</sum1:NumeroInstalacion>',
      );
      expect(xml).toContain('<sum1:IndicadorMultiplesOT>S</sum1:IndicadorMultiplesOT>');
    });
  });

  describe('representante', () => {
    it('añade <Representante> tras el obligado solo si lo hay', () => {
      const builder = new VerifactuXmlBuilder();
      const sin = builder.buildRegistroAlta(baseArgs());
      expect(sin).not.toContain('Representante');

      const xml = builder.buildRegistroAlta({
        ...baseArgs(),
        representative: { name: 'Gestoría & Asesores SL', taxId: 'B87654321' },
      });
      assertWellFormedXml(xml);
      const obligado = xml.indexOf('</sum1:ObligadoEmision>');
      const rep = xml.indexOf('<sum1:Representante>');
      expect(rep).toBeGreaterThan(obligado);
      expect(rep).toBeLessThan(xml.indexOf('</sum:Cabecera>'));
      expect(xml).toContain('<sum1:NombreRazon>Gestoría &amp; Asesores SL</sum1:NombreRazon>');
      expect(xml).toContain('<sum1:NIF>B87654321</sum1:NIF>');
    });
  });

  describe('buildConsultaFactu', () => {
    it('sigue ConsultaLR.xsd: cabecera con el obligado, periodo de imputación y fecha', () => {
      const builder = new VerifactuXmlBuilder();
      const xml = builder.buildConsultaFactu({
        emitterName: 'Trasteros & Co',
        emitterTaxId: 'B12345678',
        invoiceNumber: 'F-2026-0001',
        issueDate: new Date('2026-05-20T00:00:00.000Z'),
      });

      assertWellFormedXml(xml);
      expect(xml).toContain('<con:ConsultaFactuSistemaFacturacion>');
      expect(xml).toContain('xmlns:sum1="https://www2.agenciatributaria.gob.es');
      // Cabecera obligatoria antes del filtro.
      expect(xml.indexOf('<con:Cabecera>')).toBeLessThan(xml.indexOf('<con:FiltroConsulta>'));
      expect(xml).toContain('<sum1:IDVersion>1.0</sum1:IDVersion>');
      expect(xml).toContain('<sum1:NombreRazon>Trasteros &amp; Co</sum1:NombreRazon>');
      expect(xml).toContain('<sum1:NIF>B12345678</sum1:NIF>');
      expect(xml).not.toContain('IndicadorRepresentante');
      expect(xml).not.toContain('IDEmisorFactura');
      expect(xml).toContain('<sum1:Ejercicio>2026</sum1:Ejercicio>');
      expect(xml).toContain('<sum1:Periodo>05</sum1:Periodo>');
      expect(xml).toContain('<con:NumSerieFactura>F-2026-0001</con:NumSerieFactura>');
      expect(xml).toMatch(
        /<con:FechaExpedicionFactura>\s*<sum1:FechaExpedicionFactura>20-05-2026<\/sum1:FechaExpedicionFactura>\s*<\/con:FechaExpedicionFactura>/,
      );

      const xml2 = builder.buildConsultaFactu({
        emitterName: 'X',
        emitterTaxId: 'B12345678',
        invoiceNumber: 'F&2026/0001',
        issueDate: new Date('2026-05-20T00:00:00.000Z'),
        asRepresentative: true,
      });
      expect(xml2).toContain('<con:NumSerieFactura>F&amp;2026/0001</con:NumSerieFactura>');
      expect(xml2).toContain('<sum1:IndicadorRepresentante>S</sum1:IndicadorRepresentante>');
    });
  });

  describe('helpers', () => {
    describe('formatSpanishDate', () => {
      it('formatea en DD-MM-YYYY usando componentes UTC', () => {
        expect(formatSpanishDate(new Date('2026-05-20T00:00:00.000Z'))).toBe('20-05-2026');
        expect(formatSpanishDate(new Date('2026-01-01T23:59:59.000Z'))).toBe('01-01-2026');
        expect(formatSpanishDate(new Date('2026-12-31T12:00:00.000Z'))).toBe('31-12-2026');
      });
    });

    describe('formatTimestampWithMadridTimezone', () => {
      it('en invierno (CET) emite offset +01:00', () => {
        // 15 enero 2026 12:00 UTC -> 13:00 Madrid +01:00
        const ts = formatTimestampWithMadridTimezone(new Date('2026-01-15T12:00:00.000Z'));
        expect(ts).toBe('2026-01-15T13:00:00+01:00');
      });

      it('en verano (CEST) emite offset +02:00', () => {
        // 15 julio 2026 12:00 UTC -> 14:00 Madrid +02:00
        const ts = formatTimestampWithMadridTimezone(new Date('2026-07-15T12:00:00.000Z'));
        expect(ts).toBe('2026-07-15T14:00:00+02:00');
      });
    });

    describe('escapeXml', () => {
      it('escapa los cinco caracteres especiales', () => {
        expect(escapeXml('a & b')).toBe('a &amp; b');
        expect(escapeXml('<tag>')).toBe('&lt;tag&gt;');
        expect(escapeXml('say "hi"')).toBe('say &quot;hi&quot;');
        expect(escapeXml("it's")).toBe('it&apos;s');
      });

      it('escapa el ampersand primero (no doble escape)', () => {
        expect(escapeXml('&amp;')).toBe('&amp;amp;');
      });
    });
  });
});

describe('VerifactuXmlBuilder — auditoría de facturación (PR 5)', () => {
  const builder = new VerifactuXmlBuilder();

  it('una línea de desglose por tipo; el 0 % va como no sujeta (N1) sin tipo ni cuota', () => {
    const args = baseArgs();
    args.invoice.breakdown = [
      { taxRate: 21, base: 100, cuota: 21, category: 'S1' },
      { taxRate: 0, base: 50, cuota: 0, category: 'N1' },
    ];
    args.invoice.total = 171;
    const xml = builder.buildRegistroAlta(args);
    expect(xml.match(/<sum1:DetalleDesglose>/g)).toHaveLength(2);
    expect(xml).toContain('<sum1:CalificacionOperacion>N1</sum1:CalificacionOperacion>');
    expect(xml).toContain('<sum1:TipoImpositivo>21.00</sum1:TipoImpositivo>');
    expect(xml).not.toContain('<sum1:TipoImpositivo>14');
    expect(xml).toContain('<sum1:ImporteTotal>171.00</sum1:ImporteTotal>');
  });

  it('una línea exenta (alquiler de vivienda) va como OperacionExenta E1, sin calificación ni cuota', () => {
    const args = baseArgs();
    args.invoice.breakdown = [
      { taxRate: 21, base: 100, cuota: 21, category: 'S1' },
      { taxRate: 0, base: 700, cuota: 0, category: 'E1' },
      { taxRate: 0, base: 50, cuota: 0, category: 'N1' },
    ];
    args.invoice.total = 871;
    const xml = builder.buildRegistroAlta(args);
    expect(xml.match(/<sum1:DetalleDesglose>/g)).toHaveLength(3);
    const exempt = xml.split('<sum1:DetalleDesglose>').find((b) => b.includes('E1'))!;
    expect(exempt).toContain('<sum1:OperacionExenta>E1</sum1:OperacionExenta>');
    expect(exempt).toContain(
      '<sum1:BaseImponibleOimporteNoSujeto>700.00</sum1:BaseImponibleOimporteNoSujeto>',
    );
    expect(exempt).not.toContain('CalificacionOperacion');
    expect(exempt).not.toContain('TipoImpositivo');
    expect(exempt).not.toContain('CuotaRepercutida');
    expect(xml).toContain('<sum1:CalificacionOperacion>N1</sum1:CalificacionOperacion>');
  });

  it('usa la FechaHoraHusoGenRegistro guardada al emitir (la misma de la huella)', () => {
    const xml = builder.buildRegistroAlta(baseArgs());
    expect(xml).toContain(
      '<sum1:FechaHoraHusoGenRegistro>2026-05-20T10:00:00+02:00</sum1:FechaHoraHusoGenRegistro>',
    );
  });

  it('destinatario sin NIF español → IDOtro con país y tipo', () => {
    const args = baseArgs();
    args.recipient = {
      name: 'John Smith',
      otherId: { country: 'GB', idType: '03', id: 'X1234567' },
    };
    const xml = builder.buildRegistroAlta(args);
    expect(xml).toContain('<sum1:CodigoPais>GB</sum1:CodigoPais>');
    expect(xml).toContain('<sum1:IDType>03</sum1:IDType>');
    expect(xml).toContain('<sum1:ID>X1234567</sum1:ID>');
    expect(xml).not.toContain('<sum1:NIF></sum1:NIF>');
  });
});

describe('breakdownFromItems', () => {
  it('agrupa por tipo en céntimos y marca el 0 % como no sujeto', () => {
    expect(
      breakdownFromItems([
        { taxRate: 21, taxAmount: 21, total: 121 },
        { taxRate: 21, taxAmount: 2.1, total: 12.1 },
        { taxRate: 0, taxAmount: 0, total: 50 },
      ]),
    ).toEqual([
      { taxRate: 21, base: 110, cuota: 23.1, category: 'S1' },
      { taxRate: 0, base: 50, cuota: 0, category: 'N1' },
    ]);
  });

  it('separa exentas y no sujetas aunque las dos vayan al 0 %', () => {
    expect(
      breakdownFromItems([
        { taxRate: 0, taxAmount: 0, total: 700, taxCategory: 'E1' },
        { taxRate: 0, taxAmount: 0, total: 50, taxCategory: 'N1' },
        { taxRate: 0, taxAmount: 0, total: 20 },
      ]),
    ).toEqual([
      { taxRate: 0, base: 700, cuota: 0, category: 'E1' },
      { taxRate: 0, base: 70, cuota: 0, category: 'N1' },
    ]);
  });

  it('rectificativa de abono: importes negativos', () => {
    expect(breakdownFromItems([{ taxRate: 21, taxAmount: -21, total: -121 }])).toEqual([
      { taxRate: 21, base: -100, cuota: -21, category: 'S1' },
    ]);
  });
});
