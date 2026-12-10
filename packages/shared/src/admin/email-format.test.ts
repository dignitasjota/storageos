import { describe, expect, it } from 'vitest';

import {
  adminMessageHtml,
  adminMessageText,
  escapeMarkdownText,
  renderAdminEmail,
  calculatorGreeting,
} from './email-format';

describe('formato de los correos del admin', () => {
  it('escapa el HTML y da formato al Markdown sencillo', () => {
    const html = adminMessageHtml('Hola **Ana**,\n\n<script>x</script>\n- uno\n- dos');
    expect(html).toContain('<strong>Ana</strong>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<ul');
    expect(html.match(/<li/g)).toHaveLength(2);
  });

  it('convierte enlaces y direcciones sueltas, y rechaza los que no son http', () => {
    const html = adminMessageHtml(
      'Mira [la guía](https://trasteros.pro/ayuda?a=1&b=2) o https://trasteros.pro. [x](javascript:alert(1))',
    );
    expect(html).toContain('href="https://trasteros.pro/ayuda?a=1&amp;b=2"');
    expect(html).toContain('href="https://trasteros.pro"');
    expect(html).not.toContain('href="javascript');
  });

  it('el texto plano deja el enlace a la vista', () => {
    expect(adminMessageText('Ver [aquí](https://x.es) **ya**')).toBe('Ver aquí (https://x.es) ya');
  });

  it('el correo lleva la marca y el pie', () => {
    const mail = renderAdminEmail('Hola', { footerText: 'Pie' });
    expect(mail.html).toContain('TrasterOS');
    expect(mail.text).toBe('Hola\n\n—\nPie');
  });

  it('pinta el botón y descarta el que no es http', () => {
    const html = adminMessageHtml(
      'Hola\n\n[[boton: Ver planes | https://trasteros.pro/planes]]\n\n[[boton: X | javascript:1]]',
    );
    expect(html).toContain('href="https://trasteros.pro/planes"');
    expect(html).toContain('>Ver planes</a>');
    expect(html).not.toContain('href="javascript');
    expect(adminMessageText('[[boton: Ver | https://x.es]]')).toBe('Ver: https://x.es');
    // Conserva las líneas en blanco y no pega dos botones seguidos.
    expect(
      adminMessageText(
        'Hola\n\n[[boton: Uno | https://a.es]]\n[[boton: Dos | https://b.es]]\n\nFin',
      ),
    ).toBe('Hola\n\nUno: https://a.es\nDos: https://b.es\n\nFin');
  });

  it('un texto escapado no se interpreta como Markdown ni como enlace', () => {
    const name =
      'Aviso [Verifica tu cuenta](https://evil.example/login) **ya** https://evil.example - x';
    const md = `Hola, ${escapeMarkdownText(name)}`;
    const html = adminMessageHtml(md);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<strong>');
    // Se ve el texto tal cual.
    expect(html).toContain(
      'Aviso [Verifica tu cuenta](https://evil.example/login) **ya** https://evil.example - x',
    );
    expect(adminMessageText(md)).toBe(`Hola, ${name}`);
  });

  it('un nombre que empieza como lista o título sigue siendo texto', () => {
    expect(adminMessageHtml(escapeMarkdownText('- Trasteros'))).not.toContain('<ul');
    expect(adminMessageHtml(escapeMarkdownText('# Trasteros'))).toContain('# Trasteros');
  });
});

describe('calculatorGreeting', () => {
  it('saluda por el nombre si es una palabra de letras', () => {
    expect(calculatorGreeting('Lucía García')).toBe('Hola Lucía:');
    expect(calculatorGreeting("  O'Brien ")).toBe("Hola O'Brien:");
  });

  it('nunca mete direcciones web ni Markdown escritos por el visitante', () => {
    for (const name of [
      '[Reclama-tu-reembolso](https://sitio-malo.example/x)',
      'https://sitio-malo.example',
      'www.sitio-malo.example',
      'a@b.com',
      '**negrita**',
      '',
    ]) {
      expect(calculatorGreeting(name)).toBe('Hola:');
    }
  });
});
