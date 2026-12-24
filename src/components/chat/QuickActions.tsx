/**
 * Fixed quick actions for the chat.
 *
 * The local 2B model is slow at choosing tools and often picks the wrong one or
 * calls a tool twice. These buttons send one fixed, known-good question, so the
 * small model has a clear single intent and the agent needs one tool round.
 */
import { QUICK_ACTIONS } from './quickActionData';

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
