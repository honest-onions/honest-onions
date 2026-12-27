import { createContext, useContext, useLayoutEffect, useMemo, useState } from "react";

export type Transcript = {
  readonly id: number;
  readonly screen: symbol | undefined;
  readonly text: string;
};

type Receiver = {
  screen: symbol;
  receive: (event: Transcript) => void;
};

/** A local recognition source. Capture identifies the screen before delivery can be delayed. */
export function createFocusInput() {
  let issued = 0;
  let handled = 0;
  let active: Receiver | undefined;

  const capture = (text: string): Transcript => ({
    id: ++issued,
    screen: active?.screen,
    text,
  });

  const send = (event: Transcript) => {
    if (active === undefined || event.screen !== active.screen) return;
    if (event.id <= handled || event.id > issued) return;
    handled = event.id;
    active.receive(event);
  };

  return {
    capture,
    send,
    connect(receiver: Receiver) {
      active = receiver;
      return () => {
        if (active === receiver) active = undefined;
      };
    },
    claim(event: Transcript) {
      if (active === undefined || active.screen !== event.screen || handled !== event.id) {
        return false;
      }
      // Also discard recognitions already captured before the action or cancellation.
      handled = issued;
      active = undefined;
      return true;
    },
  };
}

type Input = ReturnType<typeof createFocusInput>;

/** Focus mode receives simulated recognition only when a provider supplies it. */
export const FocusInput = createContext<Input | null>(null);

type Target = {
  node: string;
  text: string;
  run: () => void;
};

type Props = {
  scope: string;
  saving: boolean;
  current: Target | undefined;
  starts: readonly Target[];
  stops: readonly Target[];
};

type Command = "next" | "start" | "stop" | "start-current" | "stop-current" | "cancel";

function commandOf(text: string): Command | undefined {
  switch (
    text
      .trim()
      .toLowerCase()
      .replace(/\s+/gu, " ")
      .replace(/[.!?]$/u, "")
  ) {
    case "next":
    case "next step":
      return "next";
    case "start timer":
    case "start the timer":
      return "start";
    case "stop timer":
    case "stop the timer":
      return "stop";
    case "start current timer":
      return "start-current";
    case "stop current timer":
      return "stop-current";
    case "cancel":
      return "cancel";
    default:
      return undefined;
  }
}

type Prompt = {
  event: Transcript;
  kind: "start" | "stop";
};

type Feedback = {
  message: string;
  prompt?: Prompt;
};

/** Resolve recognition against the controls available on the committed Cook screen. */
export function FocusTranscript({ scope, saving, current, starts, stops }: Props) {
  const input = useContext(FocusInput);
  const session = useMemo(() => ({ input, screen: Symbol(scope), saving }), [input, scope, saving]);
  const [feedback, setFeedback] = useState<Feedback>();

  const perform = (event: Transcript, target: Target, action: string) => {
    if (saving || input === null || !input.claim(event)) return;
    setFeedback({ message: `Heard “${event.text}”. ${action} — ${target.text}` });
    target.run();
  };

  const cancel = (event: Transcript) => {
    if (input === null || !input.claim(event)) return;
    setFeedback({ message: "Command cancelled." });
  };

  // Refresh the callbacks after every commit without changing the screen on clock ticks.
  useLayoutEffect(() => {
    if (session.input === null || session.saving) return;

    return session.input.connect({
      screen: session.screen,
      receive(event) {
        const command = commandOf(event.text);
        const heard = `Heard “${event.text}”.`;

        if (command === "cancel") {
          cancel(event);
          return;
        }

        if (command === undefined) {
          setFeedback({ message: `${heard} Say next step, start timer, or stop timer.` });
          return;
        }

        if (command === "next") {
          if (current === undefined) {
            setFeedback({ message: `${heard} No current step.` });
          } else {
            perform(event, current, "Next step");
          }
          return;
        }

        const kind = command === "start" || command === "start-current" ? "start" : "stop";
        const candidates = kind === "start" ? starts : stops;
        const targets =
          command === "start-current" || command === "stop-current"
            ? candidates.filter((target) => target.node === current?.node)
            : candidates;
        const first = targets[0];

        if (first === undefined) {
          setFeedback({ message: `${heard} No matching timer.` });
        } else if (targets.length === 1) {
          perform(event, first, kind === "start" ? "Start timer" : "Stop timer");
        } else {
          setFeedback({ message: heard, prompt: { event, kind } });
        }
      },
    });
  });

  if (input === null || feedback === undefined) return null;
  const prompt = feedback.prompt;
  if (prompt !== undefined && prompt.event.screen !== session.screen) return null;

  const choices = prompt?.kind === "start" ? starts : stops;
  const action = prompt?.kind === "start" ? "Start timer" : "Stop timer";

  return (
    <section aria-label="Voice commands">
      <p role="status">{feedback.message}</p>
      {prompt === undefined ? null : (
        <fieldset disabled={saving}>
          <legend>Which timer?</legend>
          {choices.map((target) => (
            <button
              type="button"
              key={target.node}
              onClick={() => {
                perform(prompt.event, target, action);
              }}
            >
              {action} — {target.text} ({target.node})
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              cancel(prompt.event);
            }}
          >
            Cancel
          </button>
        </fieldset>
      )}
    </section>
  );
}
