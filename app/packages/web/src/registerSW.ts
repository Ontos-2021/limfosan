/** Registra el SW solo en build de producción (en dev rompería el HMR de Vite). */
export function registerSW(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err: unknown) => {
      console.warn('No se pudo registrar el service worker', err);
    });
  });
}
