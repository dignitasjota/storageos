# Guion de la demo: remesas SEPA, banco y asesoría

Para enseñar a un operador que viene de otro programa (SpaceManager o similar) y
cobra por domiciliación cómo trabaja TrasterOS con su banco (BBVA u otro) y con
su gestoría. Unos 15 minutos.

**Antes de empezar**: en el panel admin → Equipo comercial, pulsa **«Reiniciar»**
en la cuenta de demostración (o espera al reinicio de la noche) y ábrela con
**«Abrir la demo»**. Todo lo que se cuenta aquí lo siembra el reinicio; si se
toca durante la demo, el siguiente reinicio lo deja como estaba. La demo **no
envía ningún correo**.

Los nombres de los inquilinos, los importes y los números de factura cambian en
cada reinicio; lo que se describe aquí siempre está.

Ficheros de ejemplo para subir en directo (en esta carpeta, `docs/demo/`):

- `ejemplo-extracto-n43.txt`: extracto Norma 43 de la cuenta del negocio con tres
  transferencias por los importes de las cuotas de la demo, una comisión y un
  recibo de luz.
- `ejemplo-respuesta-banco-pain002.xml`: respuesta del banco a la remesa de este
  mes que rechaza su segundo adeudo por saldo insuficiente (AM04).

---

## 1. Remesas SEPA: el fichero para el banco y los mandatos

**Dónde**: Facturación y cobros → Cobros → **Remesas SEPA**.

1. **Lista de remesas**: las de los tres últimos meses ya cobradas y la de este
   mes «Pendiente del banco». Cuenta que cada mes se genera con un clic (o sola,
   con la remesa automática).
2. Abre la **remesa de este mes** (`Remesa <mes> <año>`):
   - fecha de cobro (respeta los 7 días de preaviso pactados con los inquilinos),
     total y nº de adeudos, columna **Preaviso** («Preaviso enviado»: cada
     inquilino recibió el aviso con importe, fecha y referencia del mandato);
   - **«Fichero para el banco»**: descarga el XML **pain.008.001.02** (cuaderno
     AEB 19.14, el que se sube a BBVA net cash en «Ficheros → Adeudos»). Ábrelo
     y enseña el identificador de acreedor, los mandatos y los importes;
   - **«Subir respuesta del banco»** con `ejemplo-respuesta-banco-pain002.xml`:
     el adeudo `E2E-DEMO-0002` queda «Rechazado · AM04 · Saldo insuficiente» y
     ya no se cobrará al confirmar.
   - Registrar el resultado (confirmar la remesa) solo se puede a partir del día
     del cargo: explícalo (el banco aún no ha cobrado).
3. Abre la **remesa del mes pasado** («Cobrada»): 13-15 cobrados y **2 devueltos**
   (AM04 «Saldo insuficiente» y MD06 «El titular pidió la devolución»), con su
   motivo en la fila. **CSV** de la remesa = el listado para la gestoría.
4. **Mandatos**: abre la ficha de un inquilino de la remesa → pestaña
   **«Métodos de pago»** → «Mandato SEPA»:
   - los inquilinos antiguos tienen el mandato **migrado del programa anterior**
     («Firmado en papel», referencia `SM-000…` y su fecha de firma original): se
     conservan tal cual, no hay que volver a firmarlos;
   - los nuevos lo **firmaron online** («Firmado»): enseña el documento firmado.
   - En Configuración → Cobros está el acreedor (identificador `ES97ZZZB12345678`,
     IBAN de BBVA y preaviso de 7 días).

**Recibo devuelto a mano** (sin extracto): en la remesa del mes pasado →
«Preavisos y devoluciones» → en un adeudo cobrado, «El banco lo devolvió» → día y
código (AM04…) → «Registrar la devolución». La factura vuelve a deberse y entra
en la siguiente remesa.

## 2. Conciliación bancaria con un Norma 43

**Dónde**: Cobros → **Conciliación bancaria**.

1. El extracto **`BBVA_N43_<mes pasado>`** ya está subido. Ábrelo → «Todos»:
   - **abono de la remesa** conciliado con la remesa de una vez (no factura a
     factura);
   - las **dos devoluciones** (cargos «DEVOLUCION ADEUDO SEPA AM04/MD06…»)
     conciliadas como devolución: el cobro dejó de contar y salen en Recibos
     devueltos;
   - **transferencias de inquilinos** conciliadas; una con la marca
     **«Automática»** (el número de factura iba en el concepto);
   - en «Sin revisar»: una **transferencia pendiente** con sus sugerencias
     («por el ordenante», «mismo importe»: pulsa la factura para conciliarla) y
     la **comisión del banco** con «Es un gasto…».
2. **En directo**: «Subir extracto» con `ejemplo-extracto-n43.txt` → las tres
   transferencias proponen facturas del mes por su importe; la comisión y el
   recibo de luz se pasan a gasto.
3. **Recibos devueltos** (Cobros → Recibos devueltos): las dos devoluciones con su
   código, lo que sigue sin cobrar y el CSV. La AM04 lleva su **factura de gastos
   por recibo devuelto** (3,50 €) y vuelve a presentarse en la remesa de este
   mes; la MD06 se anuló con su **rectificativa** («Rectificada»).

## 3. Exportaciones para la gestoría

**Dónde**: **Fiscalidad** → pestaña **«Asesoría»**.

1. Pon el periodo del **mes pasado** (del 1 al último día) y **«Descargar Excel»**:
   cuatro hojas
   - **Facturas**: una fila por factura y tipo de IVA, con NIF y domicilio; la
     anulada sale «Anulada (abono R/…)» y su **rectificativa R4** en negativo;
   - **Cobros**: por forma de cobro (domiciliación SEPA, transferencia, tarjeta,
     efectivo) y las **devoluciones en negativo**;
   - **Fianzas**: recibidas y devueltas (no son ingresos);
   - **Gastos**: facturas recibidas del mes.
2. Los mismos datos en **CSV por tabla** («CSV de facturas», «CSV de cobros»…)
   para el programa de la gestoría (A3, Sage…).
3. **Las remesas por separado**: desde cada remesa, **CSV** (Remesas SEPA → la
   remesa → CSV) y el XML que se subió al banco.
4. **«Enviar a tu asesoría»**: el email de la gestoría (`asesoria@example.com` en
   la demo) y el envío automático mensual o trimestral (en la demo está en «No
   enviar»).

## 4. Saldos pendientes y migración

Ya está en la demo de antes: Configuración → **Migrar desde otro programa**
(trasteros, inquilinos, contratos, mandatos con su referencia original, saldos
pendientes e histórico de facturación del programa anterior).
