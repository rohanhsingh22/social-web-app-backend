import { HomeWorldTheme } from './home-world-types';

// The Home world is independent of the application's color mode.
export const DEFAULT_HIROTOLI_WORLD: HomeWorldTheme = {
  id: 'hirotoli-rooftop',
  name: 'HiRotoli Rooftop',
  version: 1,
  environment: {
    background: { url: 'color:#1b293d', kind: 'color' },
    sky: { url: '/hirotoli/home/rooftop-skyline.webp', kind: 'image' },
  },
  lighting: {
    ambient: { color: '#d4ddec', intensity: 0.5 },
    directional: { color: '#ffdbb6', intensity: 2.2, position: [-3, 5, 5] },
    pointLights: [
      { color: '#ffbb71', intensity: 15, position: [-3.5, 0.85, -3.9] },
      { color: '#ffbb71', intensity: 15, position: [3.5, 0.85, -3.9] },
    ],
  },
  atmosphere: {
    fog: { color: '#273548', near: 16, far: 42 },
    effects: [{ kind: 'contact-shadows', enabled: false }],
  },
  decorations: [],
  characterStage: { position: [0, 0, 0], rotation: [0, 0, 0], scale: 1 },
  camera: { position: [0, 1.34, 4.2], target: [0, 0.86, 0] },
};

// Pre-village technical stage (dark lobby). Retained ONLY for controlled
// rollback (spec Phase 11).
// Select via HOME_WORLD_ROLLBACK=1. Do not use as the default.
export const LEGACY_HIROTOLI_WORLD: HomeWorldTheme = {
  id: 'hirotoli-home-default',
  name: 'Hirotoli Home',
  version: 2,
  environment: {
    background: { url: 'color:#0a0b10', kind: 'color' },
    ground: { url: 'stage-circle', kind: 'procedural' },
  },
  lighting: {
    ambient: { color: '#ffffff', intensity: 0.5 },
    directional: {
      color: '#ffffff',
      intensity: 1.6,
      position: [4, 8, 5],
    },
    pointLights: [],
  },
  atmosphere: {
    fog: { color: '#0a0b10', near: 9, far: 26 },
    particles: [
      {
        kind: 'sparkles',
        count: 60,
        color: 'accent',
        size: 2,
        speed: 0.4,
        opacity: 0.5,
      },
    ],
    effects: [{ kind: 'contact-shadows', enabled: true }],
  },
  decorations: [],
  characterStage: {
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: 1,
  },
  camera: {
    position: [0, 1.5, 5],
    target: [0, 1.2, 0],
  },
};

export function getDefaultWorld(): HomeWorldTheme {
  if (process.env.HOME_WORLD_ROLLBACK === '1') {
    return LEGACY_HIROTOLI_WORLD;
  }
  return DEFAULT_HIROTOLI_WORLD;
}
