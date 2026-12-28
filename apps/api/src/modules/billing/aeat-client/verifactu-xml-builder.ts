import { Injectable } from '@nestjs/common';
import {
  defaultTaxCategory,
  isExemptCategory,
  VERIFACTU_SYSTEM,
  type InvoiceTaxCategory,
} from '@storageos/shared';

/**
 * Construye el XML SOAP de un `RegistroAlta` Veri*Factu listo para enviar
 * al endpoint AEAT. Sigue la estructura definida en
 * `RegFactuSistemaFacturacion.xsd` v1.0 (RD 1007/2023).
 *
 * Notas de diseno:
 *
 * - Modo Veri*Factu (verificable), NO SII. Por tanto el bloque
 *   `<sum:Cabecera>` solo incluye `<sum1:ObligadoEmision>` y no hay
 *   firma XAdES obligatoria (la confianza viene del hash encadenado).
 * - El XML es construido por concatenacion controlada con escape
 *   exhaustivo (`escapeXml`) en TODOS los strings inyectados. Es la
 *   principal defensa contra XML injection: nombres, descripciones y
 *   NIFs del cliente pueden contener `<`, `>`, `&`, `"`, `'`.
 * - Los namespaces siguen los que publica AEAT en el WSDL:
 *   - `sum`  -> SuministroLR.xsd (envoltorio de "suministro" de
 *     registros)
 *   - `sum1` -> SuministroInformacion.xsd (tipos comunes y campos del
 *     registro en si)
 * - `FechaExpedicionFactura` va en formato `DD-MM-YYYY` segun spec AEAT
 *   (formato espanol, no ISO).
 * - `FechaHoraHusoGenRegistro` va en ISO 8601 con timezone Europe/Madrid
 *   explicito (`+01:00` o `+02:00` segun horario de verano), calculado
 *   con `Intl.DateTimeFormat`.
 * - `Huella` y `previousHash` se serializan en MAYUSCULAS por convencion
 *   AEAT (los XSD aceptan tanto mayus como minus pero la respuesta oficial
 *   siempre es en mayus).
 */
@Injectable()
export class VerifactuXmlBuilder {
  /** Un envío con un solo registro de alta. */
  buildRegistroAlta(args: BuildRegistroAltaArgs): string {
    return this.buildSubmission({
      issuer: args.tenant,
      representative: args.representative ?? null,
      records: [this.buildRegistroAltaRecord(args)],
    });
  }

  /**
   * El mensaje de un envío (`RegFactuSistemaFacturacion`): la cabecera del
   * obligado y hasta 1.000 registros suyos (`buildRegistroAltaRecord`,
   * `buildRegistroAnulacionRecord`), en el orden en que se generaron.
   *
   * `remision` va en `RemisionVoluntaria`: la renuncia a VERI*FACTU
   * (`FechaFinVeriFactu`, art. 17.3 de la Orden HAC/1177/2024) y la marca de
   * registros retrasados por una incidencia (`Incidencia`, art. 16.4).
   */
  buildSubmission(args: {
    issuer: { name: string; taxId: string };
    representative?: { name: string; taxId: string } | null;
    remision?: { fechaFinVerifactu?: Date | null; incidencia?: boolean } | null;
    records: readonly string[];
  }): string {
    const issuerName = escapeXml(clip(args.issuer.name, 120));
    const issuerNif = escapeXml(args.issuer.taxId);
    // Certificado de un representante (administrador, gestoría): va justo
    // después del obligado, como pide CabeceraType.
    const representanteBlock = args.representative
      ? `
        <sum1:Representante>
          <sum1:NombreRazon>${escapeXml(clip(args.representative.name, 120))}</sum1:NombreRazon>
          <sum1:NIF>${escapeXml(args.representative.taxId)}</sum1:NIF>
        </sum1:Representante>`
      : '';
    // RemisionVoluntaria va detrás del representante (CabeceraType) y solo si
    // lleva algo: FechaFinVeriFactu y después Incidencia.
    const fin = args.remision?.fechaFinVerifactu
      ? `
          <sum1:FechaFinVeriFactu>${formatSpanishDate(args.remision.fechaFinVerifactu)}</sum1:FechaFinVeriFactu>`
      : '';
    const incidencia = args.remision?.incidencia
      ? `
          <sum1:Incidencia>S</sum1:Incidencia>`
      : '';
    const remisionBlock =
      fin || incidencia
        ? `
        <sum1:RemisionVoluntaria>${fin}${incidencia}
        </sum1:RemisionVoluntaria>`
        : '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sum="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/SuministroLR.xsd" xmlns:sum1="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/SuministroInformacion.xsd">
  <soapenv:Header/>
  <soapenv:Body>
    <sum:RegFactuSistemaFacturacion>
      <sum:Cabecera>
        <sum1:ObligadoEmision>
          <sum1:NombreRazon>${issuerName}</sum1:NombreRazon>
          <sum1:NIF>${issuerNif}</sum1:NIF>
        </sum1:ObligadoEmision>${representanteBlock}${remisionBlock}
      </sum:Cabecera>
${args.records.join('\n')}
    </sum:RegFactuSistemaFacturacion>
  </soapenv:Body>
</soapenv:Envelope>`;
  }

  /** Un `RegistroFactura` con su registro de alta, para `buildSubmission`. */
  buildRegistroAltaRecord(args: BuildRegistroAltaArgs): string {
    const { tenant, invoice, recipient } = args;

    const tenantName = escapeXml(clip(tenant.name, 120));
    const tenantNif = escapeXml(tenant.taxId);
    // Para casar la línea de la respuesta con su factura.
    const refExterna = invoice.refExterna
      ? `
          <sum1:RefExterna>${escapeXml(clip(invoice.refExterna, 60))}</sum1:RefExterna>`
      : '';
    const invoiceNumber = escapeXml(invoice.invoiceNumber);
    const issueDate = formatSpanishDate(invoice.issueDate);
    const description = escapeXml(clip(invoice.description, 500));
    const invoiceType = escapeXml(invoice.invoiceType);
    // Alta de subsanación: corrige un registro anterior de la misma factura.
    // Con `X`, la AEAT no la tiene (el alta anterior se rechazó); con `S`, la
    // tiene y lo rechazado fue una subsanación (L17 de la Orden).
    const subsanacionBlock = invoice.subsanacion
      ? `
          <sum1:Subsanacion>S</sum1:Subsanacion>${
            invoice.rechazoPrevio
              ? `
          <sum1:RechazoPrevio>${invoice.rechazoPrevio}</sum1:RechazoPrevio>`
              : ''
          }`
      : '';

    // Simplificadas (F2) y sus rectificativas (R5): la AEAT no admite el bloque
    // `<Destinatarios>`, tampoco con un cliente identificado, y sí el indicador
    // `<FacturaSinIdentifDestinatarioArt61d>`, que solo vale en ellas. En las
    // demás, sin una identificación que poner no va ni lo uno ni lo otro
    // (nunca un `<IDOtro>` vacío).
    const destinatariosBlock = isSimplifiedInvoice(invoice.invoiceType)
      ? `
          <sum1:FacturaSinIdentifDestinatarioArt61d>S</sum1:FacturaSinIdentifDestinatarioArt61d>`
      : recipient && hasRecipientId(recipient)
        ? `
          <sum1:Destinatarios>
            <sum1:IDDestinatario>
              <sum1:NombreRazon>${escapeXml(clip(recipient.name, 120))}</sum1:NombreRazon>
${recipientIdBlock(recipient)}
            </sum1:IDDestinatario>
          </sum1:Destinatarios>`
        : '';

    const taxAmount = invoice.taxAmount.toFixed(2);
    const total = invoice.total.toFixed(2);
    const desglose = buildDesglose(invoice.breakdown);
    const huella = invoice.hash.toUpperCase();

    const encadenamiento = invoice.previousHash
      ? this.buildRegistroAnterior({
          previousHash: invoice.previousHash,
          previousInvoiceNumber: invoice.previousInvoiceNumber ?? '',
          previousInvoiceDate: invoice.previousInvoiceDate ?? null,
          previousEmitterNif: invoice.previousEmitterNif ?? tenant.taxId,
        })
      : `          <sum1:PrimerRegistro>S</sum1:PrimerRegistro>`;

    // Bloques especificos de rectificativas (R1-R5). Van justo detrás de
    // `TipoFactura` y antes de `DescripcionOperacion` (RegistroFacturacionAltaType
    // del XSD de la AEAT); en otro sitio la AEAT rechaza el envío.
    const isRectification = invoice.invoiceType.startsWith('R');
    const includeOriginalAmounts =
      invoice.correctionMethod === 'S' && invoice.originalAmounts !== undefined;
    const rectificationBlocks = isRectification
      ? this.buildRectificationBlocks({
          correctionMethod: invoice.correctionMethod ?? 'I',
          rectifies: invoice.rectifies ?? [],
          ...(includeOriginalAmounts ? { originalAmounts: invoice.originalAmounts! } : {}),
        })
      : '';

    // La misma fecha-hora que entró en la huella (se fija al emitir).
    const generadoEn = escapeXml(invoice.recordTimestamp);

    return `      <sum:RegistroFactura>
        <sum1:RegistroAlta>
          <sum1:IDVersion>1.0</sum1:IDVersion>
          <sum1:IDFactura>
            <sum1:IDEmisorFactura>${tenantNif}</sum1:IDEmisorFactura>
            <sum1:NumSerieFactura>${invoiceNumber}</sum1:NumSerieFactura>
            <sum1:FechaExpedicionFactura>${issueDate}</sum1:FechaExpedicionFactura>
          </sum1:IDFactura>${refExterna}
          <sum1:NombreRazonEmisor>${tenantName}</sum1:NombreRazonEmisor>${subsanacionBlock}
          <sum1:TipoFactura>${invoiceType}</sum1:TipoFactura>${rectificationBlocks}
          <sum1:DescripcionOperacion>${description}</sum1:DescripcionOperacion>${destinatariosBlock}
          <sum1:Desglose>
${desglose}
          </sum1:Desglose>
          <sum1:CuotaTotal>${taxAmount}</sum1:CuotaTotal>
          <sum1:ImporteTotal>${total}</sum1:ImporteTotal>
          <sum1:Encadenamiento>
${encadenamiento}
          </sum1:Encadenamiento>
${sistemaInformatico(args.system)}
          <sum1:FechaHoraHusoGenRegistro>${generadoEn}</sum1:FechaHoraHusoGenRegistro>
          <sum1:TipoHuella>01</sum1:TipoHuella>
          <sum1:Huella>${huella}</sum1:Huella>
        </sum1:RegistroAlta>
      </sum:RegistroFactura>`;
  }

  /**
   * Un `RegistroFactura` con el registro de anulación de una factura (art. 11
   * del RRSIF): la identifica por su emisor, número y fecha, y va en la misma
   * cadena que las altas. Con `sinRegistroPrevio`, la AEAT no tiene esa
   * factura (su alta se rechazó); con `rechazoPrevio`, se rechazó una anulación
   * anterior y esta la corrige.
   */
  buildRegistroAnulacionRecord(args: BuildRegistroAnulacionArgs): string {
    const refExterna = args.refExterna
      ? `
          <sum1:RefExterna>${escapeXml(clip(args.refExterna, 60))}</sum1:RefExterna>`
      : '';
    const sinRegistro = args.sinRegistroPrevio
      ? `
          <sum1:SinRegistroPrevio>S</sum1:SinRegistroPrevio>`
      : '';
    const rechazo = args.rechazoPrevio
      ? `
          <sum1:RechazoPrevio>S</sum1:RechazoPrevio>`
      : '';
    const encadenamiento = args.previous
      ? this.buildRegistroAnterior({
          previousHash: args.previous.hash,
          previousInvoiceNumber: args.previous.invoiceNumber,
          previousInvoiceDate: args.previous.issueDate,
          previousEmitterNif: args.previous.emitterTaxId,
        })
      : `          <sum1:PrimerRegistro>S</sum1:PrimerRegistro>`;
    return `      <sum:RegistroFactura>
        <sum1:RegistroAnulacion>
          <sum1:IDVersion>1.0</sum1:IDVersion>
          <sum1:IDFactura>
            <sum1:IDEmisorFacturaAnulada>${escapeXml(args.emitterTaxId)}</sum1:IDEmisorFacturaAnulada>
            <sum1:NumSerieFacturaAnulada>${escapeXml(args.invoiceNumber)}</sum1:NumSerieFacturaAnulada>
            <sum1:FechaExpedicionFacturaAnulada>${formatSpanishDate(args.issueDate)}</sum1:FechaExpedicionFacturaAnulada>
          </sum1:IDFactura>${refExterna}${sinRegistro}${rechazo}
          <sum1:Encadenamiento>
${encadenamiento}
          </sum1:Encadenamiento>
${sistemaInformatico(args.system)}
          <sum1:FechaHoraHusoGenRegistro>${escapeXml(args.recordTimestamp)}</sum1:FechaHoraHusoGenRegistro>
          <sum1:TipoHuella>01</sum1:TipoHuella>
          <sum1:Huella>${args.hash.toUpperCase()}</sum1:Huella>
        </sum1:RegistroAnulacion>
      </sum:RegistroFactura>`;
  }

  /**
   * Bloques especificos para facturas rectificativas (R1-R5):
   *
   *   <TipoRectificativa>I|S</TipoRectificativa>
   *   <FacturasRectificadas>
   *     <IDFacturaAnterior>
   *       <IDEmisorFactura>...</IDEmisorFactura>
   *       <NumSerieFactura>...</NumSerieFactura>
   *       <FechaExpedicionFactura>DD-MM-YYYY</FechaExpedicionFactura>
   *     </IDFacturaAnterior>
   *     ... (puede repetirse; MVP solo emite 1)
   *   </FacturasRectificadas>
   *   <ImporteRectificacion>  -- solo en sustitucion (S)
   *     <BaseRectificada>...</BaseRectificada>
   *     <CuotaRectificada>...</CuotaRectificada>
   *     <CuotaRecargoRectificado>...</CuotaRecargoRectificado>
   *   </ImporteRectificacion>
   *
   * NOTA: el `TipoFactura` (R1..R5) se emite siempre en el campo principal
   * del registro; aqui solo emitimos los bloques adicionales que solo
   * aplican a rectificativas. Si `rectifies` viene vacio el bloque
   * `FacturasRectificadas` se omite (XSD lo permite, AEAT puede aceptar
   * sin lista cuando no se identifican concretamente).
   *
   * En sustitucion (`correctionMethod='S'`) el campo
   * `<ImporteRectificacion>` lleva los totales ORIGINALES de la factura
   * rectificada (no los nuevos): asi AEAT sabe que estamos sustituyendo
   * esos importes por los del nuevo registro.
   */
  private buildRectificationBlocks(args: {
    correctionMethod: 'I' | 'S';
    rectifies: ReadonlyArray<{ emitterTaxId: string; invoiceNumber: string; issueDate: Date }>;
    originalAmounts?: { baseRectificada: number; cuotaRectificada: number; recargo?: number };
  }): string {
    const tipoRect = args.correctionMethod === 'S' ? 'S' : 'I';
    const items = args.rectifies
      .map((r) => {
        const nif = escapeXml(r.emitterTaxId);
        const num = escapeXml(r.invoiceNumber);
        const fecha = formatSpanishDate(r.issueDate);
        return `              <sum1:IDFacturaRectificada>
                <sum1:IDEmisorFactura>${nif}</sum1:IDEmisorFactura>
                <sum1:NumSerieFactura>${num}</sum1:NumSerieFactura>
                <sum1:FechaExpedicionFactura>${fecha}</sum1:FechaExpedicionFactura>
              </sum1:IDFacturaRectificada>`;
      })
      .join('\n');
    const facturasRectificadas = items
      ? `
            <sum1:FacturasRectificadas>
${items}
            </sum1:FacturasRectificadas>`
      : '';

    // `<ImporteRectificacion>` solo aplica en sustitucion. AEAT exige
    // BaseRectificada + CuotaRectificada; CuotaRecargoRectificado es
    // opcional (recargo de equivalencia). El bloque va DESPUES de
    // FacturasRectificadas y ANTES de DescripcionOperacion.
    let importeRectificacion = '';
    if (args.correctionMethod === 'S' && args.originalAmounts) {
      const base = args.originalAmounts.baseRectificada.toFixed(2);
      const cuota = args.originalAmounts.cuotaRectificada.toFixed(2);
      const recargo = (args.originalAmounts.recargo ?? 0).toFixed(2);
      importeRectificacion = `
            <sum1:ImporteRectificacion>
              <sum1:BaseRectificada>${base}</sum1:BaseRectificada>
              <sum1:CuotaRectificada>${cuota}</sum1:CuotaRectificada>
              <sum1:CuotaRecargoRectificado>${recargo}</sum1:CuotaRecargoRectificado>
            </sum1:ImporteRectificacion>`;
    }

    return `
          <sum1:TipoRectificativa>${tipoRect}</sum1:TipoRectificativa>${facturasRectificadas}${importeRectificacion}`;
  }

  /**
   * Construye el SOAP de consulta `ConsultaFactuSistemaFacturacion`. Se
   * usa para preguntar a AEAT el estado actual de una factura ya enviada
   * (post-MVP polling). Recibe NIF emisor + numero de factura + fecha de
   * expedicion; AEAT responde con `EstadoRegistro` y, si aplica, `CSV`.
   *
   * El namespace `con` apunta al XSD de consulta de la AEAT, distinto del
   * que usa el alta (`sum`/`sum1`). Mantenemos el mismo enfoque de escape
   * exhaustivo via `escapeXml` para todos los strings inyectados.
   */
  buildConsultaFactu(args: {
    emitterName: string;
    emitterTaxId: string;
    invoiceNumber: string;
    issueDate: Date;
    /** La consulta la hace un representante del emisor con su certificado. */
    asRepresentative?: boolean;
  }): string {
    const emitterName = escapeXml(args.emitterName);
    const emitterTaxId = escapeXml(args.emitterTaxId);
    const invoiceNumber = escapeXml(args.invoiceNumber);
    const issueDate = formatSpanishDate(args.issueDate);
    // Periodo de imputación (obligatorio en el filtro): año y mes de expedición.
    const year = String(args.issueDate.getUTCFullYear());
    const month = String(args.issueDate.getUTCMonth() + 1).padStart(2, '0');
    const indicador = args.asRepresentative
      ? `
        <sum1:IndicadorRepresentante>S</sum1:IndicadorRepresentante>`
      : '';

    // ConsultaLR.xsd: Cabecera (CabeceraConsultaSf) + FiltroConsulta; los
    // elementos de los tipos de SuministroInformacion van en su namespace.
    return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:con="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/ConsultaLR.xsd" xmlns:sum1="https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/SuministroInformacion.xsd">
  <soapenv:Header/>
  <soapenv:Body>
    <con:ConsultaFactuSistemaFacturacion>
      <con:Cabecera>
        <sum1:IDVersion>1.0</sum1:IDVersion>
        <sum1:ObligadoEmision>
          <sum1:NombreRazon>${emitterName}</sum1:NombreRazon>
          <sum1:NIF>${emitterTaxId}</sum1:NIF>
        </sum1:ObligadoEmision>${indicador}
      </con:Cabecera>
      <con:FiltroConsulta>
        <con:PeriodoImputacion>
          <sum1:Ejercicio>${year}</sum1:Ejercicio>
          <sum1:Periodo>${month}</sum1:Periodo>
        </con:PeriodoImputacion>
        <con:NumSerieFactura>${invoiceNumber}</con:NumSerieFactura>
        <con:FechaExpedicionFactura>
          <sum1:FechaExpedicionFactura>${issueDate}</sum1:FechaExpedicionFactura>
        </con:FechaExpedicionFactura>
      </con:FiltroConsulta>
    </con:ConsultaFactuSistemaFacturacion>
  </soapenv:Body>
</soapenv:Envelope>`;
  }

  private buildRegistroAnterior(args: {
    previousHash: string;
    previousInvoiceNumber: string;
    previousInvoiceDate: Date | null;
    previousEmitterNif: string;
  }): string {
    const num = escapeXml(args.previousInvoiceNumber);
    const nif = escapeXml(args.previousEmitterNif);
    const fecha = args.previousInvoiceDate ? formatSpanishDate(args.previousInvoiceDate) : '';
    const huella = args.previousHash.toUpperCase();
    return `          <sum1:RegistroAnterior>
            <sum1:IDEmisorFactura>${nif}</sum1:IDEmisorFactura>
            <sum1:NumSerieFactura>${num}</sum1:NumSerieFactura>
            <sum1:FechaExpedicionFactura>${fecha}</sum1:FechaExpedicionFactura>
            <sum1:Huella>${huella}</sum1:Huella>
          </sum1:RegistroAnterior>`;
  }
}

// --------------------------------------------------------------------------
// Tipos publicos
// --------------------------------------------------------------------------

export interface BuildRegistroAltaArgs {
  tenant: {
    /** Razon social del emisor. */
    name: string;
    /** NIF del emisor. */
    taxId: string;
  };
  /** Representante que envía con su certificado (administrador, gestoría). */
  representative?: { name: string; taxId: string } | null;
  /**
   * El sistema de este emisor dentro de TrasterOS. Cada facturación (el
   * negocio y cada propietario) es un sistema con su número de instalación,
   * que no se repite nunca; `multipleTaxpayers` = el negocio lleva más de una
   * facturación (FAQ de la AEAT a desarrolladores, n.º 4).
   */
  system: { installationNumber: string; multipleTaxpayers: boolean };
  invoice: {
    /** Serie de facturacion (ej. `F`). */
    series: string;
    /**
     * Dato libre que la AEAT devuelve en la línea de la respuesta (`RefExterna`,
     * 60 caracteres): el id de la factura, para casar cada resultado.
     */
    refExterna?: string;
    /** Numero completo (`F-2026-0001`). */
    invoiceNumber: string;
    issueDate: Date;
    /** Fecha de operacion si distinta a `issueDate`. Reservado para uso futuro. */
    operationDate?: Date;
    description: string;
    /**
     * F1 = factura completa, F2 = simplificada (post-MVP), R1-R5 =
     * rectificativa (RD 1619/2012 art. 13). Si `invoiceType` empieza por
     * `R`, el XML emite los bloques `<TipoRectificativa>` y opcionalmente
     * `<FacturasRectificadas>` con el contenido de `rectifies`.
     */
    invoiceType: 'F1' | 'F2' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
    /**
     * Lista de facturas originales que rectifica esta rectificativa. Solo
     * tiene sentido cuando `invoiceType` es R1..R5. En MVP `InvoicesService`
     * solo emite 1 entrada (no soportamos rectificativas multi-original).
     */
    rectifies?: ReadonlyArray<{
      emitterTaxId: string;
      invoiceNumber: string;
      issueDate: Date;
    }>;
    /**
     * Metodo de rectificacion: `I` por diferencias, `S` por sustitucion.
     * Default `I` cuando se omite.
     */
    correctionMethod?: 'I' | 'S';
    /**
     * Importes ORIGINALES de la factura rectificada. Solo se emite el
     * bloque `<ImporteRectificacion>` cuando `correctionMethod='S'` y
     * estos importes vienen presentes. `recargo` (recargo de
     * equivalencia) es opcional; default 0.
     */
    originalAmounts?: {
      baseRectificada: number;
      cuotaRectificada: number;
      recargo?: number;
    };
    /**
     * Desglose por tipo de IVA y tipo fiscal. `S1` lleva tipo y cuota; las
     * exentas (`E1`–`E6`, p. ej. alquiler de vivienda) y las no sujetas
     * (`N1`/`N2`: fianzas, indemnizaciones como el recargo por mora) solo base.
     */
    breakdown: ReadonlyArray<BreakdownLine>;
    taxAmount: number;
    total: number;
    /** FechaHoraHusoGenRegistro usada en la huella (se guarda al emitir). */
    recordTimestamp: string;
    /** SHA-256 hex (64 chars). Sera serializado en MAYUSCULAS. */
    hash: string;
    /** Huella del registro anterior del emisor (alta o anulación); `null` si es
     *  el primero (entonces el XML emite `<PrimerRegistro>S</PrimerRegistro>`). */
    previousHash: string | null;
    previousInvoiceNumber?: string;
    previousInvoiceDate?: Date;
    /** NIF del emisor de la factura anterior. Para tenants normales coincide
     *  con `tenant.taxId`. Lo dejamos parametrizable por si en el futuro se
     *  permiten facturas por terceros. */
    previousEmitterNif?: string;
    /** Alta de subsanación de un registro anterior de la misma factura. */
    subsanacion?: boolean;
    /** Con `subsanacion`: `X` si la AEAT no tiene la factura, `S` si sí. */
    rechazoPrevio?: 'S' | 'X' | null;
  };
  /**
   * Destinatario de la factura. Obligatorio para F1 y R1-R4. En F2 y R5 la
   * AEAT no lo admite: aunque venga, no se emite y va el indicador
   * `<FacturaSinIdentifDestinatarioArt61d>S</...>`.
   */
  recipient?: {
    name: string;
    /** NIF español válido → `<NIF>`. */
    taxId?: string;
    /** Identificación extranjera o sin NIF → `<IDOtro>`. */
    otherId?: { country: string; idType: '02' | '03' | '04' | '05' | '06'; id: string };
  };
}

/** Lo que necesita `buildRegistroAnulacionRecord`. */
export interface BuildRegistroAnulacionArgs {
  /** NIF del emisor de la factura anulada. */
  emitterTaxId: string;
  invoiceNumber: string;
  issueDate: Date;
  /** Para casar la línea de la respuesta con su registro. */
  refExterna?: string;
  sinRegistroPrevio?: boolean;
  rechazoPrevio?: boolean;
  system: BuildRegistroAltaArgs['system'];
  /** El registro anterior del emisor (null = primero de la cadena). */
  previous: { emitterTaxId: string; invoiceNumber: string; issueDate: Date; hash: string } | null;
  recordTimestamp: string;
  hash: string;
}

/** El bloque `SistemaInformatico`: el fabricante y el sistema, como en la declaración responsable. */
function sistemaInformatico(system: BuildRegistroAltaArgs['system']): string {
  return `          <sum1:SistemaInformatico>
            <sum1:NombreRazon>${escapeXml(VERIFACTU_SYSTEM.producerName)}</sum1:NombreRazon>
            <sum1:NIF>${escapeXml(VERIFACTU_SYSTEM.producerTaxId)}</sum1:NIF>
            <sum1:NombreSistemaInformatico>${escapeXml(VERIFACTU_SYSTEM.name)}</sum1:NombreSistemaInformatico>
            <sum1:IdSistemaInformatico>${escapeXml(VERIFACTU_SYSTEM.id)}</sum1:IdSistemaInformatico>
            <sum1:Version>${escapeXml(VERIFACTU_SYSTEM.version)}</sum1:Version>
            <sum1:NumeroInstalacion>${escapeXml(system.installationNumber)}</sum1:NumeroInstalacion>
            <sum1:TipoUsoPosibleSoloVerifactu>S</sum1:TipoUsoPosibleSoloVerifactu>
            <sum1:TipoUsoPosibleMultiOT>S</sum1:TipoUsoPosibleMultiOT>
            <sum1:IndicadorMultiplesOT>${system.multipleTaxpayers ? 'S' : 'N'}</sum1:IndicadorMultiplesOT>
          </sum1:SistemaInformatico>`;
}

/** Factura simplificada (F2) o rectificativa de una (R5). */
export function isSimplifiedInvoice(invoiceType: string): boolean {
  return invoiceType === 'F2' || invoiceType === 'R5';
}

function hasRecipientId(r: NonNullable<BuildRegistroAltaArgs['recipient']>): boolean {
  return Boolean(r.taxId?.trim() || r.otherId?.id.trim());
}

/** `<NIF>` o `<IDOtro>` del destinatario. */
function recipientIdBlock(r: NonNullable<BuildRegistroAltaArgs['recipient']>): string {
  if (r.taxId) return `              <sum1:NIF>${escapeXml(r.taxId)}</sum1:NIF>`;
  const o = r.otherId ?? { country: 'ES', idType: '06' as const, id: '' };
  return `              <sum1:IDOtro>
                <sum1:CodigoPais>${escapeXml(o.country)}</sum1:CodigoPais>
                <sum1:IDType>${o.idType}</sum1:IDType>
                <sum1:ID>${escapeXml(clip(o.id, 20))}</sum1:ID>
              </sum1:IDOtro>`;
}

/** Una línea del desglose de Veri*Factu. */
export interface BreakdownLine {
  taxRate: number;
  base: number;
  cuota: number;
  /** S1 con IVA · E1–E6 exenta · N1/N2 no sujeta. */
  category: InvoiceTaxCategory;
}

/** Una `<DetalleDesglose>` por tipo y tipo fiscal. */
function buildDesglose(lines: BuildRegistroAltaArgs['invoice']['breakdown']): string {
  return lines
    .map((l) =>
      isExemptCategory(l.category)
        ? `            <sum1:DetalleDesglose>
              <sum1:Impuesto>01</sum1:Impuesto>
              <sum1:ClaveRegimen>01</sum1:ClaveRegimen>
              <sum1:OperacionExenta>${l.category}</sum1:OperacionExenta>
              <sum1:BaseImponibleOimporteNoSujeto>${l.base.toFixed(2)}</sum1:BaseImponibleOimporteNoSujeto>
            </sum1:DetalleDesglose>`
        : l.category === 'S1'
          ? `            <sum1:DetalleDesglose>
              <sum1:Impuesto>01</sum1:Impuesto>
              <sum1:ClaveRegimen>01</sum1:ClaveRegimen>
              <sum1:CalificacionOperacion>S1</sum1:CalificacionOperacion>
              <sum1:TipoImpositivo>${l.taxRate.toFixed(2)}</sum1:TipoImpositivo>
              <sum1:BaseImponibleOimporteNoSujeto>${l.base.toFixed(2)}</sum1:BaseImponibleOimporteNoSujeto>
              <sum1:CuotaRepercutida>${l.cuota.toFixed(2)}</sum1:CuotaRepercutida>
            </sum1:DetalleDesglose>`
          : `            <sum1:DetalleDesglose>
              <sum1:Impuesto>01</sum1:Impuesto>
              <sum1:ClaveRegimen>01</sum1:ClaveRegimen>
              <sum1:CalificacionOperacion>${l.category}</sum1:CalificacionOperacion>
              <sum1:BaseImponibleOimporteNoSujeto>${l.base.toFixed(2)}</sum1:BaseImponibleOimporteNoSujeto>
            </sum1:DetalleDesglose>`,
    )
    .join('\n');
}

/**
 * Desglose a partir de las líneas: base = total − cuota de cada línea,
 * agrupado por tipo y tipo fiscal. Sin tipo fiscal (líneas antiguas), al 0 %
 * se toma como no sujeta (N1), como se declaraba antes.
 */
export function breakdownFromItems(
  items: ReadonlyArray<{
    taxRate: number;
    taxAmount: number;
    total: number;
    taxCategory?: InvoiceTaxCategory | string | null;
  }>,
): BreakdownLine[] {
  const groups = new Map<
    string,
    { rate: number; category: InvoiceTaxCategory; baseCents: number; cuotaCents: number }
  >();
  for (const it of items) {
    const rate = Math.round(it.taxRate * 100) / 100;
    const category = (it.taxCategory as InvoiceTaxCategory | null) ?? defaultTaxCategory(rate);
    const key = `${rate}|${category}`;
    const cur = groups.get(key) ?? { rate, category, baseCents: 0, cuotaCents: 0 };
    const totalCents = Math.round(it.total * 100);
    const taxCents = Math.round(it.taxAmount * 100);
    cur.baseCents += totalCents - taxCents;
    cur.cuotaCents += taxCents;
    groups.set(key, cur);
  }
  return [...groups.values()]
    .sort((a, b) => b.rate - a.rate || a.category.localeCompare(b.category))
    .map((v) => ({
      taxRate: v.rate,
      base: v.baseCents / 100,
      cuota: v.cuotaCents / 100,
      category: v.category,
    }));
}

// --------------------------------------------------------------------------
// Helpers internos
// --------------------------------------------------------------------------

/**
 * Devuelve la fecha en formato espanol `DD-MM-YYYY` que exige AEAT en el
 * registro Veri*Factu. Usa los componentes UTC para evitar saltos por
 * timezone del host (la fecha de expedicion es un campo de fecha pura,
 * sin hora).
 */
export function formatSpanishDate(d: Date): string {
  const day = String(d.getUTCDate()).padStart(2, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  return `${day}-${month}-${year}`;
}

/**
 * Devuelve un timestamp ISO 8601 con el offset explicito de Europe/Madrid
 * (`+01:00` en invierno, `+02:00` en verano). AEAT exige el huso horario en
 * el campo `FechaHoraHusoGenRegistro`.
 *
 * Se calcula el offset comparando la hora local de Madrid contra UTC con
 * `Intl.DateTimeFormat` para evitar depender de la timezone del host.
 */
export function formatTimestampWithMadridTimezone(d: Date): string {
  const tz = 'Europe/Madrid';
  // Partes de la fecha en zona Madrid.
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const lookup: Record<string, string> = {};
  for (const p of parts) {
    lookup[p.type] = p.value;
  }
  const year = lookup.year ?? '1970';
  const month = lookup.month ?? '01';
  const day = lookup.day ?? '01';
  // `en-GB` con hour12=false a veces devuelve `24` para medianoche; lo
  // normalizamos a `00` (la fecha ya estara en el dia correcto).
  const rawHour = lookup.hour ?? '00';
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = lookup.minute ?? '00';
  const second = lookup.second ?? '00';

  // Calculo del offset en minutos comparando "hora Madrid" (interpretada
  // como si fuese UTC) contra el timestamp real.
  const asUtcMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  const offsetMinutes = Math.round((asUtcMs - d.getTime()) / 60_000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMinutes);
  const offsetHH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offsetMM = String(absMin % 60).padStart(2, '0');

  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offsetHH}:${offsetMM}`;
}

/**
 * Escapa los cinco caracteres con significado especial en XML.
 *
 * Se aplica a TODOS los strings inyectados en el XML, sin excepcion. Es la
 * unica defensa contra XML injection en este builder (no usamos un DOM
 * builder real para mantener el output predecible y testeable byte a byte).
 */
/**
 * Recorta un texto al máximo que admite su campo en el esquema de la AEAT
 * (`TextMax120Type`…): un nombre más largo haría rechazar el envío entero.
 */
function clip(s: string, max: number): string {
  const t = s.trim();
  if (t.length <= max) return t;
  // Sin dejar medio carácter (un emoji ocupa dos posiciones).
  return t
    .slice(0, max)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
}

// Caracteres de control que XML 1.0 no admite ni escapados: uno solo (pegado
// desde otro programa en una descripción) deja ilegible el envío entero.
// eslint-disable-next-line no-control-regex
const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export function escapeXml(s: string): string {
  return s
    .replace(XML_FORBIDDEN, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
