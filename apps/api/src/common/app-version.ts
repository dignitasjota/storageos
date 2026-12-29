/**
 * El commit con el que se compiló la imagen (`APP_VERSION`, la pone la CI).
 * `null` en desarrollo o con una imagen antigua.
 */
export function appVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  return (env.APP_VERSION ?? '').trim() || null;
}
