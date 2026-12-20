declare const __APP_VERSION__: string | undefined;

export const APP_VERSION: string =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()
    ? __APP_VERSION__.trim()
    : '1.2.0';

export function formatVersionDisplay(version?: string | null): string {
  const clean = (version && version.trim()) || APP_VERSION;
  return clean.startsWith('v') ? clean : `v${clean}`;
}

export function isBetaVersion(version?: string | null): boolean {
  const clean = ((version && version.trim()) || APP_VERSION).toLowerCase();
  return clean.includes('beta');
}
