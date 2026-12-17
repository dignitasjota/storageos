# Lista de compra del local (hardware) — TrasterOS

> Lista **accionable** para pedir al distribuidor (By Demes / Visiotech / Dahua Iberia).
> El **porqué** de cada elección y la arquitectura están en
> [`HARDWARE_DAHUA.md`](HARDWARE_DAHUA.md) (accesos + cámaras + alarma),
> [`HARDWARE_ESP32.md`](HARDWARE_ESP32.md) (alternativa low-cost por puerta) y
> [`HARDWARE_CANCELA.md`](HARDWARE_CANCELA.md) (cancela de vehículos).
> Precios orientativos de calle 2026, **IVA e instalación aparte**.

Recomendación: **empezar por el KIT PILOTO** (1 puerta + 2 cámaras + alarma
mínima) para validar en campo los `VERIFY` del software (recno, solo-PIN, QR,
facial, agente Bridge) antes de equipar el local completo.

---

## ⚠️ Verificar ANTES de pedir

- [x] **Controladora ASC4202C-D — integración por HTTP CGI de terceros**
      (`recordUpdater.cgi` / `accessControl.cgi` / `recordFinder.cgi` /
      `eventManager.cgi`), no solo NetSDK/DSS. Es lo que usa nuestro adapter Dahua.
      **Confirmado con el kit (2026-08-17)**: `curl --digest` a
      `magicBox.cgi?action=getSystemInfo` responde correctamente — CGI operativa
      con Digest, tal y como usa el adapter. ⚠️ **Corrección de modelo**: el
      equipo real es el **ASC4202C-D** (no ASC4201C-D como se escribió al
      comprar), confirmado por el propio `deviceType` que devuelve la CGI — por
      la convención de nombres, probablemente la **variante de 2 puertas**.
- [ ] **Lector ASR2101A con teclado (PIN)** además de tarjeta (confirmado por
      manual oficial, `docs/HARDWARE_DAHUA.md` §A.12) → el inquilino abre con
      tarjeta **o** con su PIN del portal. (Estos lectores **no leen QR**; el
      facial necesitaría un terminal ASI, no este lector.)
- [ ] **Cifrado por sectores de las tarjetas Mifare** — de fábrica las tarjetas
      IC **no van cifradas y se clonan con cualquier móvil con NFC** (confirmado
      por el manual oficial del lector). Exigir al instalador/proveedor de
      tarjetas que active el cifrado por sectores (tarjeta + lector programados a
      juego) **antes** de emitir credenciales RFID a inquilinos reales — no es
      algo que se pueda arreglar después desde el software.
- [ ] **NVR compatible con AirShield**: que el modelo de NVR lleve **menú IoT** y
      admita enlazar el **Alarm Hub AirShield** (para el timeline unificado
      alarma+vídeo). Si no, la alarma va por su cuenta.

---

## 🧪 KIT PILOTO (primera compra, ~700–1.000 € + IVA)

Objetivo: 1 puerta peatonal con accesos + facial + 2 cámaras + alarma de 1–2 zonas

- el agente on-site. Suficiente para cerrar todos los `VERIFY` del software.

### Accesos (1 puerta) — **configuración elegida: controladora + lector (Patrón B, anti-vandálico)**

> El «cerebro» (controladora) va **dentro, en caja/rack protegido**; a la intemperie
> solo queda el **lector metálico**. La controladora valida en local → **funciona sin
> internet**. Tarjeta + PIN (ambos sincronizados por nuestro adapter); el PIN es el
> «tu móvil es la llave» (el portal se lo muestra al inquilino). **QR y facial NO**
> con este lector — para facial haría falta un terminal ASI6214S/7214 en esa puerta.

- [x] **1× Controladora de accesos Dahua ASC4202C-D** (variante de **2 puertas** — el modelo real comprado, no ASC4201C-D como se anotó originalmente; ver nota arriba —, red, Patrón B; **API HTTP CGI de terceros confirmada con el kit**) — _va en armario protegido_ · 100–180 €
- [ ] **1× Lector Dahua ASR2101A** (tarjeta + **teclado/PIN**, metálico anti-vandálico, Wiegand/RS-485) · 60–120 €
- [ ] 1× Abrepuertas eléctrico **fail-secure** 12 V (Dorcas/CDVI) · 30–60 €
- [ ] 1× Cerradura mecánica + **bombín amaestrado** (llave maestra del staff, último recurso) · 40–80 €
- [ ] 1× Fuente 12 V 3–5 A con hueco de batería + **1× batería 12 V 7 Ah AGM** («SAI de la puerta») · 55–95 €
- [ ] 1× **Botón de salida (REX)** o barra antipánico con contacto (la controladora necesita petición de salida) · 10–30 € — va probablemente a **`PH1` + `GND`** del bloque «Exit Button or Door Detector» (por puerta) de la ASC4202C-D — **verificar con multímetro/estado en la web antes de dar el cableado por bueno** (⚠️ ver nota abajo)
- [ ] 1× Contacto magnético de puerta (ACK abierta/cerrada, 2 hilos — p. ej. OEM MC-RMMC) · 5–15 € — **sensor de estado, no cierra nada** (no confundir con el abrepuertas); va probablemente a **`SR1` + `GND`** del **mismo bloque «Exit Button or Door Detector»** que el REX (3 pines por puerta: `SR1`/`PH1`/`GND`, `GND` común a los dos circuitos), **distinto** del puerto **«Lock Power»** que alimenta el abrepuertas — ⚠️ el diagrama del manual (Fig. 2-7) no deja 100% claro si el detector va a `SR1`+`GND` o `SR1`+`PH1`; confirmar en la instalación probando el estado en tiempo real desde la web de la controladora al abrir/cerrar la puerta
- [ ] 1× Manilla/barra **antipánico mecánica** interior (evacuación sin corriente) · 60–150 €
- [ ] 1× Tarjetas/llaveros RFID Mifare (pack para repartir a inquilinos) · 1–2 €/ud
- [ ] Cableado: Cat6 a la controladora + RS-485/Wiegand controladora↔lector + 2×1 mm² a la cerradura + canaleta · 40–70 €

> **Alternativa** (si en alguna puerta se quiere **cara + QR**): terminal todo-en-uno
> **ASI6214S** (PIN+tarjeta+QR+cara) en lugar de controladora+lector — es donde se
> prueba el add-on `facial_access`.

### Cámaras (mínimo para probar la ingesta)

- [ ] **1× NVR Dahua PoE 4 canales** (serie NVR4x04-P, _con menú IoT — ver arriba_) · 120–200 €
- [ ] 1× Disco WD Purple 2 TB · 60–90 €
- [ ] **2× Cámara IP PoE 4 MP con IA** (IPC-HDW2441 domo / IPC-HFW2441 bullet): 1 entrada + 1 recepción · 60–120 €/ud

### Alarma (mínima)

- [ ] **1× Alarm Hub AirShield ARC3800H** (batería integrada) · 150–250 €
- [ ] 1–2× Detector PIR inalámbrico (o **PIR-Cam** con foto de verificación) · 30–120 €/ud
- [ ] 1× Sirena interior inalámbrica AirShield · 50–90 €

### Infraestructura on-site (el «cerebro» del local)

- [ ] **1× Gateway**: Raspberry Pi (o mini-PC) + fuente — _aquí corre el TrasterOS Gateway (repositorio `trasteros-gateway`)_ · 80–150 €
- [ ] 1× Switch PoE 8 puertos (terminal ASI + cámaras) · 60–100 €
- [ ] 1× SAI/UPS 600–1000 VA (router + switch + NVR + agente) · 80–150 €

---

## 🏢 AMPLIACIÓN a LOCAL COMPLETO (tras validar el piloto)

Local mediano de referencia: 1 puerta + pasillos + (opcional) cancela, ~6 cámaras,
alarma de 4 zonas. Suma sobre el piloto.

### Accesos

- [ ] Terminal adicional por cada **puerta peatonal** extra (repetir el bloque de accesos del piloto)
- [ ] **Cancela de vehículos** (opcional): motor con **desbloqueo manual por llave** + relé accionado por el terminal o 2º lector — ver `HARDWARE_CANCELA.md`

### Cámaras (hasta 6–8)

- [ ] Ampliar a **NVR 8 canales** si superas 4 cámaras (serie NVR4x08-P) · 200–300 €
- [ ] Disco WD Purple 4 TB (si grabas 24/7) · +30–60 €
- [ ] **+4 cámaras IP PoE 4 MP con IA** (1/pasillo · muelle · cancela) · 60–120 €/ud
- [ ] Cable UTP Cat6 por cámara · 50–100 €

### Alarma (4 zonas)

- [ ] Ampliar a **1 PIR por zona** (recepción, pasillos, muelle) · 30–120 €/ud
- [ ] Contactos magnéticos inalámbricos en puertas de acceso/emergencia · 25–40 €/ud
- [ ] **Sirena exterior** inalámbrica · 50–90 €
- [ ] Teclado/mando de armado (opcional; normalmente se arma por app/horario) · 30–60 €

### Red / rack

- [ ] **Router con failover 4G/LTE** (Teltonika RUT241/RUT906): si cae la fibra, el push y el sync siguen por 4G · 150–250 €
- [ ] Armario/caja rack **con llave** · 60–120 €
- [ ] Config: **VLAN de dispositivos** (cámaras/terminal sin salida a internet salvo el push)

---

## 💶 Presupuesto orientativo

| Configuración                                                      | Rango (hardware, IVA aparte)            |
| ------------------------------------------------------------------ | --------------------------------------- |
| **Kit piloto** (1 puerta + 2 cámaras + alarma mínima + agente)     | **~700–1.000 €**                        |
| **Local completo** (1 puerta + 6–8 cámaras + alarma 4 zonas + red) | **~2.200–3.700 €**                      |
| + puerta peatonal adicional                                        | +500–800 €/ud                           |
| + cancela de vehículos                                             | según motor (ver `HARDWARE_CANCELA.md`) |

Instalación (electricista/instalador de seguridad) aparte.

---

## Notas legales / operativas

- **CRA (despacho a policía):** requiere **contrato con una Central Receptora de
  Alarmas homologada** + instalación por empresa de seguridad autorizada
  (RD 2364/1994). Sin CRA, AirShield **avisa a la app/DMSS y hace sonar la
  sirena**, pero no despacha a la policía. Es un contrato del operador, no de
  nuestra app.
- **Resiliencia (por diseño):** sin internet, los inquilinos **siguen entrando**
  (Patrón B: el terminal valida en local con las credenciales sincronizadas);
  sin luz, el **SAI** mantiene el terminal + cerradura, y como último recurso está
  el **bombín mecánico** del staff. La alarma tiene batería de respaldo.
- **Facial (add-on):** se prueba con el ASI6214S del piloto; es la funcionalidad
  premium `facial_access` que ya se vende desde el panel.
