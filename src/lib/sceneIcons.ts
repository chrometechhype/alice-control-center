import type { Component } from 'vue';
import {
  Clapperboard,
  Moon,
  PartyPopper,
  Sparkles,
  Sunrise,
  Target,
  VolumeX,
} from '@lucide/vue';

/** Server scenes carry an icon name as a plain string; the panel owns the actual glyph. */
const SCENE_ICONS: Record<string, Component> = {
  sunrise: Sunrise,
  moon: Moon,
  clapperboard: Clapperboard,
  'party-popper': PartyPopper,
  'volume-x': VolumeX,
  target: Target,
};

export function sceneIcon(name: string): Component {
  return SCENE_ICONS[name] ?? Sparkles;
}
