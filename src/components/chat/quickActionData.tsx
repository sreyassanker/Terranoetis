import type { ReactNode } from 'react';
import { CloudSun, Flame, Activity, Satellite, Search, Layers } from 'lucide-react';

export interface QuickAction {
  id: string;
  label: string;
  icon: ReactNode;
  prompt: string;
}

export const QUICK_ACTIONS: QuickAction[] = [
  {
    id: 'weather',
    label: 'Weather',
    icon: <CloudSun size={13} />,
    prompt: 'Give the current weather forecast for the area in the middle of the map.',
  },
  {
    id: 'fire',
    label: 'Fire',
    icon: <Flame size={13} />,
    prompt: 'Show active wildfires near the area in the middle of the map and list the closest ones.',
  },
  {
    id: 'quake',
    label: 'Quake',
    icon: <Activity size={13} />,
    prompt: 'List recent earthquakes near the area in the middle of the map.',
  },
  {
    id: 'imagery',
    label: 'Imagery',
    icon: <Satellite size={13} />,
    prompt: 'Describe the satellite imagery of the area in the middle of the map.',
  },
  {
    id: 'research',
    label: 'Research',
    icon: <Search size={13} />,
    prompt: 'Research the latest news about the area in the middle of the map in one short answer.',
  },
  {
    id: 'layers',
    label: 'Layers',
    icon: <Layers size={13} />,
    prompt: 'Which data layers are active now, and what does each one show?',
  },
];
