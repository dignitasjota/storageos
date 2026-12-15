import { describe, expect, it } from 'vitest';

import { similarAreaPages, textSimilarity } from './area-similarity';

const base =
  'Alquila un trastero seguro en %s, a pocos minutos del centro, con acceso fácil para tu coche, ' +
  'vigilancia y horario amplio. Reserva online y recibe tu código de acceso en el móvil el mismo día.';

describe('similarAreaPages', () => {
  it('detecta dos páginas que solo cambian el nombre del lugar', () => {
    const pages = [
      { name: 'Manises', intro: base.replace('%s', 'Manises') },
      { name: 'Paterna', intro: base.replace('%s', 'Paterna') },
    ];
    expect(similarAreaPages(pages)).toHaveLength(1);
  });
  it('no avisa si el texto es propio de cada zona', () => {
    const pages = [
      {
        name: 'Manises',
        intro:
          'A cinco minutos del aeropuerto y junto a los polígonos industriales, el centro es cómodo para empresas de cerámica que necesitan guardar muestras entre ferias.',
      },
      {
        name: 'Xirivella',
        intro:
          'Pensado para familias de Xirivella que se mudan de piso: aparcamiento para la furgoneta, carros de transporte y un trastero pequeño para las cajas de temporada.',
      },
    ];
    expect(similarAreaPages(pages)).toHaveLength(0);
  });
  it('ignora las páginas sin texto y los textos muy cortos', () => {
    expect(
      similarAreaPages([
        { name: 'A', intro: null },
        { name: 'B', intro: '' },
      ]),
    ).toEqual([]);
    expect(textSimilarity('uno dos', 'uno dos')).toBe(0);
  });
});
