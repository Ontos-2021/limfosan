import { createContext, useContext, type ReactNode } from 'react';

/**
 * Barajas: moderna (ilustrada, de MMJ), propia (SVG original) y clásica (PNG
 * heredados).
 */
export type Skin = 'moderna' | 'svg' | 'png';

/** Orden en que el botón del encabezado recorre las barajas. */
const SKINS: readonly Skin[] = ['moderna', 'svg', 'png'];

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
