import { createContext, useContext, type ReactNode } from 'react';

/**
 * Barajas: moderna (ilustrada, de MMJ), propia (SVG original) y clásica (PNG
 * heredados).
 */
export type Skin = 'moderna' | 'svg' | 'png';

/**
 * Barajas disponibles, en el orden en que las recorre el botón del encabezado.
 * La clásica no tiene licencia verificada: solo existe en desarrollo (el build
 * tampoco publica sus archivos, ver vite.config.ts).
 */
const SKINS: readonly Skin[] = import.meta.env.DEV
  ? ['moderna', 'svg', 'png']
  : ['moderna', 'svg'];

export const SKIN_LABELS: Record<Skin, string> = {
  moderna: 'Moderna',
  svg: 'Propia',
  png: 'Clásica',
};

export const SKIN_STORAGE_KEY = 'mesa-skin';

/** Valida la preferencia guardada: lo que no esté disponible es moderna. */
export function parseSkin(value: string | null): Skin {
  return SKINS.find((skin) => skin === value) ?? 'moderna';
}

export function nextSkin(skin: Skin): Skin {
  return SKINS[(SKINS.indexOf(skin) + 1) % SKINS.length] ?? 'moderna';
}

const SkinContext = createContext<Skin>('moderna');

export function SkinProvider({
  value,
  children,
}: {
  value: Skin;
  children: ReactNode;
}) {
  return <SkinContext.Provider value={value}>{children}</SkinContext.Provider>;
}

export function useSkin(): Skin {
  return useContext(SkinContext);
}
