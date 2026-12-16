/**
 * Abre en otra pestaña una dirección que hay que pedir antes. Safari (iPhone)
 * bloquea un `window.open` posterior a una espera: la pestaña se abre en el
 * mismo clic y se le da la dirección cuando llega.
 */
export async function openLater(getUrl: () => Promise<string>): Promise<void> {
  const tab = window.open('', '_blank');
  try {
    const url = await getUrl();
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      // Sin permiso para abrir pestañas (app instalada, bloqueador).
      window.location.assign(url);
    }
  } catch (err) {
    tab?.close();
    throw err;
  }
}
