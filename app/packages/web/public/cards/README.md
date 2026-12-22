# Barajas (moderna, propia y clásica)

El jugador elige con el botón del encabezado y la preferencia se guarda en su
navegador.

| Baraja      | Archivos                       | Derechos                   | Disponible           |
| ----------- | ------------------------------ | -------------------------- | -------------------- |
| **Moderna** | `moderna/*.webp` (16 + dorso)  | Propiedad de MMJ           | Siempre, por defecto |
| **Propia**  | ninguno: SVG de `src/deck.tsx` | Original del proyecto      | Siempre              |
| **Clásica** | `*.png` de esta carpeta (36)   | **Licencia no verificada** | Solo en desarrollo   |

- **Moderna:** arte ilustrado generado con IA para los 4 ases, las 12 figuras
  (10, 11 y 12) y el dorso. Las imágenes no traen número: `CardSvg` dibuja los
  índices de esquina encima. Del 2 al 7 se usa el SVG propio.
- **Propia:** el SVG paramétrico original, las 40 cartas.
- **Clásica:** los PNG heredados de `TallerAyDS/public/images/`. Son 36 cartas:
  faltan los dieces, que se dibujan con el SVG propio.

**La clásica no se publica.** La procedencia y licencia comercial de los PNG no
están verificadas; el propietario autorizó su uso solo para evaluación local
(2026-09-06). En producción no aparece en el botón, una preferencia guardada
`png` pasa a moderna (`src/skin.tsx`) y el build borra los PNG de `dist/cards/`
(`vite.config.ts`). `test/produccion.spec.ts` lo verifica. Para publicarla,
primero hay que verificar las licencias.
