/**
 * Fixed quick actions for the chat.
 *
 * The local 2B model is slow at choosing tools and often picks the wrong one or
 * calls a tool twice. These buttons send one fixed, known-good question, so the
 * small model has a clear single intent and the agent needs one tool round.
 */
import { CloudSun, Flame, Activity, Satellite, Search, Layers } from 'lucide-react';

export interface QuickAction {
  id: string;
  label: string;
  icon: React.ReactNode;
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

export function QuickActions({
  onPick,
  disabled = false,
}: {
  onPick: (prompt: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="chat-quick-actions" role="group" aria-label="Quick actions">
      {QUICK_ACTIONS.map(action => (
        <button
          key={action.id}
          type="button"
          className="chat-quick-action"
          onClick={() => onPick(action.prompt)}
          disabled={disabled}
          title={action.prompt}
        >
          {action.icon}
          <span>{action.label}</span>
        </button>
      ))}
    </div>
  );
}

export default QuickActions;
